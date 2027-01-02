/** 分批验收和恢复沿原订单幂等事务。并发原键只回放原结论，业务拒绝在保存点回滚后保留原键。 */
import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { getRequestIdentity, getRequestLocationIds } from "@rental-os/platform-server/request-identity";
import { isDeepStrictEqual } from "node:util";
import type { RentalCleaningAction, RentalCleaningReceipt } from "./contracts";
import type { RentalHttpApplications } from "./http-applications";
import { assertCleaningKey, cleaningActor, cleaningNamespace, cleaningOriginal, parseCleaningCommand,
  type CleaningOriginal } from "./work-order-cleaning";

export class RentalWorkOrderCleaningApplication {
  constructor(private readonly core: RentalHttpApplications["core"], private readonly idempotent: RentalHttpApplications["idempotent"]) {}

  private async context(tenantId: string, actorId: string, id: string, action: RentalCleaningAction, operationId: string) {
    assertCleaningKey(id, action, operationId);
    const identity = structuredClone(getRequestIdentity()), locations = structuredClone(getRequestLocationIds());
    const workspaceId = identity?.workspaceId ?? "";
    const current = () => {
      if (cleaningActor(getRequestIdentity(), tenantId, workspaceId, action) !== actorId
        || !isDeepStrictEqual(identity, getRequestIdentity()) || !isDeepStrictEqual(locations, getRequestLocationIds()))
        throw new ForbiddenException("清洁工单办理期间身份、地点或权限发生变化");
    };
    current();
    const source = await this.core.cleaningSource(tenantId, id);
    current();
    const replay = async (value: unknown) => {
      current();
      const parsed = cleaningOriginal.safeParse(value);
      if (!parsed.success) return undefined;
      const { request, receipt } = parsed.data;
      if (request.actorId !== actorId || request.action !== action || request.input.operationId !== operationId
        || !isDeepStrictEqual(request.source, source) || receipt.workOrderId !== id || receipt.action !== action
        || receipt.operationId !== operationId || receipt.status === "rejected" && receipt.expectedRevision !== request.input.expectedRevision)
        return undefined;
      await this.core.cleaningSource(tenantId, id, parsed.data);
      current();
      return parsed.data;
    };
    return { current, source, original: { tenantId, orderId: source.orderId, action: cleaningNamespace, key: operationId, replay } };
  }

  async read(tenantId: string, actorId: string, id: string, action: RentalCleaningAction, operationId: string): Promise<RentalCleaningReceipt> {
    const { original, current } = await this.context(tenantId, actorId, id, action, operationId);
    const result = await this.idempotent.readReceipt(original);
    current();
    return result?.receipt ?? { status: "unknown" };
  }

  async execute(tenantId: string, actorId: string, operator: string, id: string, action: RentalCleaningAction, value: unknown): Promise<RentalCleaningReceipt> {
    const input = parseCleaningCommand(value);
    const { original, current, source } = await this.context(tenantId, actorId, id, action, input.operationId);
    const request = { source, actorId, action, input };
    const result = await this.idempotent.execute<CleaningOriginal>({ ...original, fallbackKey: input.operationId, request,
      run: async tx => {
        current();
        await tx.$executeRaw(sql`SAVEPOINT rental_cleaning_batch`);
        try {
          const receipt = await this.core.commandCleaning(request, operator, tx);
          current();
          await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_cleaning_batch`);
          return { request, receipt };
        } catch (error) {
          if (!(error instanceof ConflictException || error instanceof BadRequestException)) throw error;
          current();
          await tx.$executeRaw(sql`ROLLBACK TO SAVEPOINT rental_cleaning_batch`);
          await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_cleaning_batch`);
          return { request, receipt: { status: "rejected", workOrderId: id, action, operationId: input.operationId,
            expectedRevision: input.expectedRevision, message: error.message } };
        }
      }
    });
    current();
    return result.receipt;
  }
}
