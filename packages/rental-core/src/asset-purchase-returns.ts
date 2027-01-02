/** 采购退回只追加原件关联。实物从已交接的退出单读取，退款从原经营实付的 refund 读取。
 * GET /rental/v1/asset-purchase-returns 按 claimId、exitId 或 refundId 之一双向查询。
 * POST /rental/v1/asset-purchase-returns/:claimId/commands，按 action 各自的修订提交。
 * GET /rental/v1/asset-purchase-returns/:claimId/operations/:operationId?action=... 只读本人原结果。
 */
import { z } from "zod";
import { AcquisitionCommandSchema } from "./asset-acquisitions";
import type { RentalCurrency } from "./contracts";
import type { AssetExitKind } from "./asset-exit";

const uuid = z.string().uuid();
const revision = z.number().int().positive().max(2_000_000_000);
export const PURCHASE_RETURN_ACTIONS = ["handover", "refund"] as const;
export type PurchaseReturnAction = typeof PURCHASE_RETURN_ACTIONS[number];
export const PurchaseReturnQuerySchema = z.union([
  z.object({ claimId: uuid }).strict(), z.object({ exitId: uuid }).strict(), z.object({ refundId: uuid }).strict()
]);
export type PurchaseReturnQuery = z.infer<typeof PurchaseReturnQuerySchema>;
const source = AcquisitionCommandSchema.extend({ acquisitionId: uuid, acquisitionRevision: revision, lineId: uuid,
  evidenceReference: z.string().trim().min(1).max(1000) });
export const PurchaseReturnCommandSchema = z.discriminatedUnion("action", [
  source.extend({ action: z.literal("handover"), exitId: uuid, exitRevision: revision, rootId: uuid.nullable(),
    quantity: z.number().int().positive().max(10_000_000) }),
  source.extend({ action: z.literal("refund"), originalId: uuid, refundId: uuid, refundRevision: revision,
    /** 仅退款时填 null。随退货核对时引用本接收份额的返还记录。 */
    returnId: uuid.nullable() })
]);
export type PurchaseReturnCommand = z.infer<typeof PurchaseReturnCommandSchema>;

export interface PurchaseHandover {
  exitId: string; exitRevision: number; approvalRevision: number;
  kind: AssetExitKind; targetId: string; locationId: string; targetLocationId: string | null;
  rootId: string | null; physicalId: string; handedOverAt: string; disposedQuantity: number;
  type: "retire" | "return_to_owner"; recipient: string;
}
export interface PurchaseRefund {
  refundId: string; refundRevision: number; originalId: string; originalRevision: number;
  kind: AssetExitKind; targetId: string; originalTargetId: string;
  costRevision: number; classification: "capital" | "expense"; currency: RentalCurrency;
  originalAmount: number; originalReference: string; paidAt: string;
  amount: number; reference: string; occurredAt: string; recordedAt: string;
}
export interface PurchaseReturnEntry {
  id: string; revision: number; operationId: string; recordedAt: string; recordedBy: string;
  acquisitionId: string; acquisitionRevision: number; lineId: string; claimId: string;
  receiptId: string; reason: string; evidenceReference: string;
}
export interface PurchaseReturnClaim {
  acquisitionId: string; acquisitionRevision: number; lineId: string; claimId: string;
  receiptId: string; receiptType: "asset_onboarding" | "stock_receive"; itemGroupId: string; locationId: string;
  unit: string; supplierName: string; lineQuantity: number; receivedQuantity: number;
  /** 以下数量仅针对这一笔原接收关联。可追加数量还受每笔实物原件及拆并份额约束。 */
  claimQuantity: number; returnedQuantity: number; remainingQuantity: number;
  handovers: {
    revision: number; canLink: boolean;
    options: Array<PurchaseHandover & { availableQuantity: number }>;
    entries: Array<PurchaseReturnEntry & { handover: PurchaseHandover; quantity: number }>;
  };
  /** 缺少原成本或资金读取范围时为空。金额始终取原付款账，关联本身无现金效果。 */
  refunds: {
    revision: number; canLink: boolean; currency: RentalCurrency; linkedAmount: number;
    options: PurchaseRefund[];
    entries: Array<PurchaseReturnEntry & { refund: PurchaseRefund; returnId: string | null }>;
  } | null;
}
export interface PurchaseReturnView { claims: PurchaseReturnClaim[]; timeZone: string }
export type PurchaseReturnReceipt = { status: "unknown" } | ({ claimId: string; action: PurchaseReturnAction; operationId: string } & (
  { status: "committed"; id: string; revision: number } | { status: "rejected"; expectedRevision: number; message: string }
));
