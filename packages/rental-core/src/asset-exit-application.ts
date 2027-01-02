/** 同一空间、本人、操作号只对应一次意图。冲突和业务拒绝回滚至保存点，未知结果只读原收据。 */
import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import { isDeepStrictEqual } from "node:util";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { getRequestIdentity, getRequestLocationIds } from "@rental-os/platform-server/request-identity";
import { z } from "zod";
import type { RentalHttpApplications } from "./http-applications";
import { ASSET_EXIT_ACTIONS, ASSET_EXIT_CONFLICTS, ASSET_EXIT_KINDS, ASSET_EXIT_STATUSES, type AssetExitAction, type AssetExitReceipt } from "./asset-exit";
import { exitAuthority, ExitBlocked, exitNamespace, exitOperationKey, parseExitCommand } from "./asset-exit-policy";
import { ASSET_PROFILE_OPERATION_PATTERN, assetProfileId } from "./asset-operating-profile";
import { requestFingerprint } from "./postgres-idempotency";

const operation = z.string().regex(new RegExp(ASSET_PROFILE_OPERATION_PATTERN));
const keyFields = { id: z.string().uuid(), action: z.enum(ASSET_EXIT_ACTIONS), operationId: operation };
const originalSchema = z.object({ tenantId: assetProfileId, workspaceId: assetProfileId, actorId: assetProfileId,
  rejectionFingerprint: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  proposal: z.object({ target: z.object({ kind: z.enum(ASSET_EXIT_KINDS), id: assetProfileId, locationId: assetProfileId,
    revision: z.number().int().positive() }).strict(), targetLocationId: assetProfileId.nullable() }).strict().nullable(),
  receipt: z.discriminatedUnion("status", [
    z.object({ ...keyFields, status: z.literal("committed"), revision: z.number().int().positive(), exitStatus: z.enum(ASSET_EXIT_STATUSES) }).strict(),
    z.object({ ...keyFields, status: z.literal("rejected"), expectedRevision: z.number().int().nonnegative(), message: z.string().min(1),
      conflictCodes: z.array(z.enum(ASSET_EXIT_CONFLICTS)).min(1).max(ASSET_EXIT_CONFLICTS.length).optional() }).strict()
  ]) }).strict();
type Original = z.infer<typeof originalSchema>;

export class RentalAssetExitApplication {
  constructor(private readonly core: RentalHttpApplications["core"], private readonly idempotent: RentalHttpApplications["idempotent"]) {}

  private context(tenantId: string, actorId: string, id: string, action: AssetExitAction, operationId: string) {
    if (!z.object(keyFields).safeParse({ id, action, operationId }).success) throw new BadRequestException("退出单、动作或原操作号无效");
    const identity = structuredClone(getRequestIdentity()), locations = structuredClone(getRequestLocationIds());
    const workspaceId = identity?.workspaceId ?? "";
    const current = () => {
      const access = exitAuthority(getRequestIdentity(), tenantId, workspaceId, action);
      if (access.actor !== actorId || !isDeepStrictEqual(getRequestIdentity(), identity) || !isDeepStrictEqual(getRequestLocationIds(), locations))
        throw new ForbiddenException("退出办理期间身份或可见范围发生变化");
    };
    current();
    const replay = async (value: unknown): Promise<Original | undefined> => {
      current();
      const decoded = originalSchema.safeParse(value);
      if (!decoded.success) return undefined;
      const original = decoded.data, { receipt } = original;
      if (original.tenantId !== tenantId || original.workspaceId !== workspaceId || original.actorId !== actorId
        || receipt.id !== id || receipt.operationId !== operationId || receipt.action !== action
        || (action === "propose") !== !!original.proposal
        || !(await this.core.verifyAssetExitReceipt(tenantId, receipt, original.proposal))) return undefined;
      current();
      return original;
    };
    const key = exitOperationKey(workspaceId, actorId, operationId);
    return { workspaceId, key, current, replay };
  }

  async read(tenantId: string, actorId: string, id: string, action: AssetExitAction, operationId: string): Promise<AssetExitReceipt> {
    const { key, current, replay } = this.context(tenantId, actorId, id, action, operationId);
    const result = await this.idempotent.readReceipt({ tenantId, action: exitNamespace, key, orderId: null, replay });
    current();
    return result?.receipt ?? { status: "unknown" };
  }

  async execute(tenantId: string, actorId: string, id: string, action: AssetExitAction, value: unknown): Promise<AssetExitReceipt> {
    const input = parseExitCommand(action, value), { operationId, expectedRevision } = input;
    const { key, workspaceId, current, replay } = this.context(tenantId, actorId, id, action, operationId);
    const proposal = "fields" in input ? { target: input.fields.target, targetLocationId: input.fields.targetLocationId } : null;
    const original = { tenantId, workspaceId, actorId, proposal };
    const request = { tenantId, workspaceId, actorId, id, action, input };
    const result = await this.idempotent.execute<Original>({ tenantId, action: exitNamespace, key, fallbackKey: key, orderId: null,
      request, replay,
      run: async tx => {
        current();
        await tx.$executeRaw(sql`SAVEPOINT rental_exit_command`);
        try {
          const { revision, status } = await this.core.commandAssetExit(tenantId, id, action, input, tx);
          current();
          await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_exit_command`);
          return { ...original, receipt: { status: "committed", id, action, operationId, revision, exitStatus: status } };
        } catch (error) {
          if (!(error instanceof ConflictException || error instanceof BadRequestException)) throw error;
          current();
          await tx.$executeRaw(sql`ROLLBACK TO SAVEPOINT rental_exit_command`);
          await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_exit_command`);
          const receipt: AssetExitReceipt = { status: "rejected", id, action, operationId, expectedRevision, message: error.message,
            ...(error instanceof ExitBlocked && { conflictCodes: error.conflictCodes }) };
          // 拒绝没有实物或收款事件。将原请求和拒绝结果一同绑定，避免把敏感表单再存进收据。
          const rejectionFingerprint = requestFingerprint({ ...original, receipt, requestHash: requestFingerprint(request) });
          return { ...original, receipt, rejectionFingerprint };
        }
      } });
    current();
    return result.receipt;
  }
}
