/** 一个合作操作键只对应本人和本空间的一次意图。原结果不可核时只返回未知，不自动重投。 */
import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import type { RentalHttpApplications } from "./http-applications";
import { requestFingerprint } from "./postgres-idempotency";
import { assetProfileId } from "./asset-operating-profile";
import { partnerActor, partnerIntent, partnerNamespace, partnerOperationKey } from "./postgres-partner-storage";
import { ownershipChanges } from "./postgres-partner-ownership";
import { PARTNER_ACTIONS, partnerCommand, partnerOperation, type PartnerOperation } from "./partner-assets";

const uuid = z.string().uuid();
const original = z.object({ id: uuid, action: z.enum(PARTNER_ACTIONS), operationId: partnerOperation }).strict();
const receipt = z.discriminatedUnion("status", [
  original.extend({ status: z.literal("committed"), revision: z.number().positive().int(), eventId: uuid, recordedAt: z.string().datetime() }),
  original.extend({ status: z.literal("rejected"), expectedRevision: z.number().nonnegative().int(), message: z.string().min(1),
    draftLocationIds: z.array(assetProfileId).min(1).max(101).optional(), ownershipReview: z.literal(true).optional(),
    rejectionFingerprint: z.string().regex(/^[a-f0-9]{64}$/u) })
]);
type Result = z.infer<typeof receipt>;
function publicReceipt(result: Result): PartnerOperation {
  if (result.status === "committed") return result;
  const { rejectionFingerprint: _internal, draftLocationIds: _scope, ownershipReview: _ownership, ...visible } = result;
  return visible;
}
export class RentalPartnerApplication {
  constructor(private readonly core: RentalHttpApplications["core"], private readonly idempotent: RentalHttpApplications["idempotent"]) {}
  private context(tenantId: string, id: string, operationId: string) {
    if (!uuid.safeParse(id).success || !partnerOperation.safeParse(operationId).success)
      throw new BadRequestException("合作协议或操作号无效");
    const actor = partnerActor(tenantId), repository = this.core.partnerAgreements(tenantId);
    const key = partnerOperationKey(actor, operationId);
    const replay = async (value: unknown): Promise<Result | undefined> => {
      actor.current();
      const decoded = receipt.safeParse(value);
      if (!decoded.success || decoded.data.id !== id || decoded.data.operationId !== operationId
        || !await repository.verify(tenantId, decoded.data)) return undefined;
      actor.current();
      return decoded.data;
    };
    return { actor, repository, key, replay };
  }
  async original(tenantId: string, id: string, operationId: string): Promise<PartnerOperation> {
    const { key, replay, actor } = this.context(tenantId, id, operationId);
    const result = await this.idempotent.readReceipt({ tenantId, action: partnerNamespace, orderId: null, key, replay });
    actor.current();
    return result ? publicReceipt(result) : { status: "unknown" };
  }
  async execute(tenantId: string, id: string, body: unknown): Promise<PartnerOperation> {
    const parsed = partnerCommand.safeParse(body);
    if (!parsed.success) throw new BadRequestException({ message: "合作办理字段无效",
      issues: parsed.error.issues.map(row => ({ field: row.path.join("."), message: row.message })) });
    const input = parsed.data, { operationId, action, expectedRevision } = input;
    const { actor, repository, key, replay } = this.context(tenantId, id, operationId);
    const writer = partnerActor(tenantId, action);
    const ownershipReview = ownershipChanges(input).length > 0;
    if (ownershipReview && !writer.canManage) throw new ForbiddenException("权属接续需要合作协议管理权限");
    if (input.action === "draft") writer.visible(input.terms, writer.userId);
    const request = partnerIntent(actor, id, input);
    const result = await this.idempotent.execute<Result>({ tenantId, action: partnerNamespace, orderId: null, key, fallbackKey: key,
      request, replay, run: async tx => {
        actor.current();
        await tx.$executeRaw(sql`SAVEPOINT rental_partner_command`);
        try {
          const response = await repository.command(tx, tenantId, id, input);
          actor.current();
          await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_partner_command`);
          return response;
        } catch (error) {
          if (!(error instanceof ConflictException || error instanceof BadRequestException)) throw error;
          await tx.$executeRaw(sql`ROLLBACK TO SAVEPOINT rental_partner_command`);
          await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_partner_command`);
          actor.current();
          // 首次建档遭拒时没有协议行。仅保留原地点供回查核权，同键并发仍由外层执行器比对请求并回放胜出收据。
          // 另一份协议的签收、计量和占用情况不能通过本协议的拒绝回执带出。
          let message = error.message;
          if (ownershipReview) message = "权属接续未通过，请核对原协议、交回与后继来源";
          if (input.action === "receive" && input.replacesAgreement)
            message = "跨协议替换未通过，请核对原协议修订、签退依据与本次接收";
          const rejected = { id, operationId, action, status: "rejected" as const, expectedRevision, message,
            ...(ownershipReview && { ownershipReview: true as const }),
            ...(input.action === "draft" && { draftLocationIds: [...new Set([input.terms.locationId, ...input.terms.returnLocationIds])] }) };
          return { ...rejected, rejectionFingerprint: requestFingerprint({ key, rejected, requestHash: requestFingerprint(request) }) };
        }
      } });
    actor.current();
    return publicReceipt(result);
  }
}
