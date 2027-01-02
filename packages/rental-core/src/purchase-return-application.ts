/** 原操作同时绑定空间、本人、接收份额和完整意图。掉线后按原键核对，明确拒绝与成功均有收据。 */
import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import { getRequestIdentity, getRequestLocationIds } from "@rental-os/platform-server/request-identity";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { isDeepStrictEqual } from "node:util";
import type { RentalHttpApplications } from "./http-applications";
import { PurchaseReturnCommandSchema, type PurchaseReturnAction, type PurchaseReturnReceipt } from "./asset-purchase-returns";
import { requestFingerprint } from "./postgres-idempotency";
import { originalReturn, purchaseReturnAuthority, purchaseReturnNamespace, returnKey, type OriginalReturn } from "./purchase-return-policy";

export class RentalPurchaseReturnApplication {
  constructor(private readonly core: RentalHttpApplications["core"], private readonly idempotent: RentalHttpApplications["idempotent"]) {}

  private context(tenantId: string, actorId: string, claimId: string, action: PurchaseReturnAction, operationId: string) {
    if (!returnKey.safeParse({ claimId, action, operationId }).success) throw new BadRequestException("采购退回的原接收、动作或操作号无效");
    const identity = structuredClone(getRequestIdentity()), locations = structuredClone(getRequestLocationIds());
    const workspaceId = identity?.workspaceId ?? "";
    const current = () => {
      const { actor } = purchaseReturnAuthority(getRequestIdentity(), tenantId, workspaceId, action);
      if (actor !== actorId || !isDeepStrictEqual(identity, getRequestIdentity()) || !isDeepStrictEqual(locations, getRequestLocationIds()))
        throw new ForbiddenException("采购退回身份或地点范围已变化");
    };
    current();
    const replay = async (value: unknown): Promise<OriginalReturn | undefined> => {
      current();
      const parsed = originalReturn.safeParse(value);
      if (!parsed.success) return undefined;
      const original = parsed.data, { receipt, input } = original;
      if (original.tenantId !== tenantId || original.workspaceId !== workspaceId || original.actorId !== actorId
        || receipt.claimId !== claimId || receipt.action !== action || receipt.operationId !== operationId
        || input.action !== action || input.operationId !== operationId || !await this.core.verifyPurchaseReturnReceipt(tenantId, original))
        return undefined;
      current();
      return original;
    };
    return { workspaceId, current, replay, key: requestFingerprint([workspaceId, actorId, operationId]) };
  }

  async read(tenantId: string, actorId: string, claimId: string, action: PurchaseReturnAction, operationId: string): Promise<PurchaseReturnReceipt> {
    const { key, current, replay } = this.context(tenantId, actorId, claimId, action, operationId);
    const result = await this.idempotent.readReceipt({ tenantId, action: purchaseReturnNamespace, orderId: null, key, replay });
    current();
    return result?.receipt ?? { status: "unknown" };
  }

  async execute(tenantId: string, actorId: string, claimId: string, value: unknown): Promise<PurchaseReturnReceipt> {
    const parsed = PurchaseReturnCommandSchema.safeParse(value);
    if (!parsed.success) throw new BadRequestException("请核对原采购行、交接或退款原件、修订和确认信息");
    const input = parsed.data, { action, operationId, expectedRevision } = input;
    const { workspaceId, current, replay, key } = this.context(tenantId, actorId, claimId, action, operationId);
    const original = { tenantId, workspaceId, actorId, input }, reference = { claimId, action, operationId };
    const result = await this.idempotent.execute<OriginalReturn>({ tenantId, action: purchaseReturnNamespace, orderId: null,
      key, fallbackKey: key, request: { ...original, claimId }, replay, run: async tx => {
        current();
        await tx.$executeRaw(sql`SAVEPOINT rental_purchase_return`);
        try {
          const outcome = await this.core.commandPurchaseReturn(tenantId, claimId, input, tx);
          current();
          await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_purchase_return`);
          return { ...original, receipt: { ...reference, status: "committed", ...outcome } };
        } catch (error) {
          if (!(error instanceof ConflictException || error instanceof BadRequestException)) throw error;
          current();
          await tx.$executeRaw(sql`ROLLBACK TO SAVEPOINT rental_purchase_return`);
          await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_purchase_return`);
          return { ...original, receipt: { ...reference, status: "rejected", expectedRevision, message: error.message } };
        }
      } });
    current();
    return result.receipt;
  }
}
