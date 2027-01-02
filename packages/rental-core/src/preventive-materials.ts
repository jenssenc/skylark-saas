/** 原工单的实际用料、人工委托和文件引用。金额及归集只认已确认的原工单成本。 */
import { z } from "zod";
import { assetProfileId as id } from "./asset-operating-profile";
import { preventiveOperation } from "./preventive-maintenance";

const text = (max: number) => z.string().trim().min(1).max(max);
const positive = z.number().int().positive().max(2147483647);
const files = z.array(id).max(32).refine(ids => new Set(ids).size === ids.length, "材料文件不可重复");
const detail = { cycleId: z.string().regex(/^[0-9a-f]{64}$/u).nullable(), fileIds: files };
const part = { ...detail, itemGroupId: id, unit: text(191), quantity: positive };

// 独立领用由库存仓储生成 UUID。订单领取也写 consume/out，旧流水只有 consume:<订单号>，可缺 sourceOrderId。
export const preventiveStockOperationId = z.string().uuid();

export const preventiveMaterialEntry = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("consume"), ...part, ledgerEntryId: id }).strict(),
  z.object({ kind: z.literal("purchase"), ...part, acquisitionId: z.string().uuid(), revision: positive, lineId: z.string().uuid() }).strict(),
  z.object({ kind: z.literal("outsource"), ...detail, providerId: id, providerName: text(200), authorizationReference: text(191),
    task: text(500) }).strict(),
  z.object({ kind: z.literal("evidence"), ...detail, purpose: text(120), fileIds: files.refine(ids => ids.length > 0) }).strict(),
  z.object({ kind: z.literal("void"), targetRevision: positive }).strict()
]);
export type PreventiveMaterialEntry = z.infer<typeof preventiveMaterialEntry>;
export const preventiveMaterialCommand = z.object({ workOrderId: id, workOrderUpdatedAt: z.string().datetime({ offset: true }),
  operationId: preventiveOperation, expectedRevision: z.number().int().min(0).max(2147483646),
  confirmed: z.literal(true), reason: text(500), entry: preventiveMaterialEntry }).strict();
export type PreventiveMaterialCommand = z.infer<typeof preventiveMaterialCommand>;

export const preventiveMaterialsQuery = z.object({ workOrderId: id, beforeRevision: positive.optional() }).strict();
export type PreventiveMaterialsQuery = z.infer<typeof preventiveMaterialsQuery>;
export interface PreventiveMaterialRow {
  revision: number; recordedAt: string; recordedBy: string; voidedByRevision: number | null;
  state: "verified" | "source_changed" | "evidence_missing" | "scope_limited";
  entry: PreventiveMaterialEntry | null; reason: string | null;
}
export interface PreventiveMaterialsView {
  workOrderId: string; workOrderUpdatedAt: string; revision: number;
  rows: PreventiveMaterialRow[]; nextBeforeRevision: number | null;
  cost: { status: "confirmed"; workOrderId: string; revision: number } | { status: "unconfirmed" | "restricted" };
}
export const preventiveTaskQuery = z.object({ workOrderId: id, revision: positive, providerId: id }).strict();
export type PreventiveTaskQuery = z.infer<typeof preventiveTaskQuery>;
/** 仅供当前获权人员按单次委托核对交付内容。人工服务商编号不授予登录或文件权限。 */
export interface PreventiveTaskProjection {
  providerId: string; providerName: string; task: string; revision: number; recordedAt: string;
}
const receipt = z.object({ workOrderId: id, operationId: preventiveOperation }).strict();
export const preventiveMaterialRecord = z.discriminatedUnion("status", [
  receipt.extend({ status: z.literal("committed"), revision: positive }),
  receipt.extend({ status: z.literal("rejected"), expectedRevision: z.number().int().nonnegative(), message: text(500) })
]);
export type PreventiveMaterialReceipt = { status: "unknown" } | z.infer<typeof preventiveMaterialRecord>;
