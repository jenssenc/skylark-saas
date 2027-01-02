/** 采购实物与退款各自沿原权限办理。仅核对当前操作者，原件的对象和地点权限仍须在事务内复查。 */
import { ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import type { RequestIdentity } from "@rental-os/platform-server/request-identity";
import { z } from "zod";
import { ACQUISITION_READ_CODES } from "./asset-acquisitions";
import { ASSET_PERIOD_WRITES } from "./asset-accounting-period";
import { ASSET_EXIT_READ_CODES } from "./asset-exit";
import { assetProfileId, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import { PURCHASE_RETURN_ACTIONS, PurchaseReturnCommandSchema, type PurchaseReturnAction } from "./asset-purchase-returns";

export const purchaseReturnNamespace = "asset_purchase_return.command";
export const invalidReturn = () => new ServiceUnavailableException("采购退回与原取得行、实物或付款凭证不一致，请核对原件");
export const returnKey = z.object({ claimId: z.string().uuid(), action: z.enum(PURCHASE_RETURN_ACTIONS),
  operationId: z.string().regex(new RegExp(ASSET_PROFILE_OPERATION_PATTERN)) }).strict();
export const originalReturn = z.object({ tenantId: assetProfileId, workspaceId: assetProfileId, actorId: assetProfileId,
  input: PurchaseReturnCommandSchema, receipt: z.discriminatedUnion("status", [
    returnKey.extend({ status: z.literal("committed"), id: z.string().uuid(), revision: z.number().int().positive() }),
    returnKey.extend({ status: z.literal("rejected"), expectedRevision: z.number().int().nonnegative(), message: z.string().min(1).max(500) })
  ]) }).strict();
export type OriginalReturn = z.infer<typeof originalReturn>;

export function purchaseReturnAuthority(identity: Partial<RequestIdentity> | undefined, tenantId: string, workspaceId: string,
  action?: PurchaseReturnAction) {
  const has = (codes: readonly string[]) => !!identity?.permissions?.some(code => code === "*" || codes.includes(code));
  if (!workspaceId || !identity?.userId || identity.isSaasAdmin || identity.tenantId !== tenantId || identity.workspaceId !== workspaceId
    || !["operator", "staff"].includes(identity.audience ?? "") || !Array.isArray(identity.permissions)
    || !has(ACQUISITION_READ_CODES) || !has(ASSET_EXIT_READ_CODES)) throw new ForbiddenException("缺少取得凭证或退出原件读取权限");
  const handover = identity.audience === "operator" && has([ACQUISITION_READ_CODES[2]]);
  const refund = identity.audience === "operator" && has([ASSET_PERIOD_WRITES.refund]);
  if (action === "handover" && !handover || action === "refund" && !refund)
    throw new ForbiddenException("采购退货关联需要取得确认权限，退款关联需要原支出核验权限");
  return { actor: identity.userId, handover, refund };
}
