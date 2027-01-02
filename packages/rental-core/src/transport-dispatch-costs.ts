/** 已发生运输的实际费用凭证。确认和撤销只改变成本归集，实付、客户收费与实物交接沿原域办理。 */
import { z } from "zod";
import { assetProfileId as id } from "./asset-operating-profile";
import { acquisitionMoney } from "./asset-acquisitions";
import { RENTAL_CURRENCY_CODES } from "./contracts";
import { dispatchOperation } from "./transport-dispatch";
import { ReceiptCostFields, nextReceiptCostStatus, receiptCostWriteCode, type ReceiptCostAction } from "./receipt-costs";
import { WorkCostSourceLine, workCostSourceKey } from "./actual-cost-source";
import { sumMoney } from "./money";
import { RENTAL_CARRIER_PARCEL_VERSION } from "./carrier-parcel-contents";

const revision = z.number().int().min(1).max(2_000_000_000);
const instant = z.string().datetime({ offset: true });
const text = (max: number) => z.string().trim().min(1).max(max);
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
export const DISPATCH_COST_ACTIONS = ["save", "submit", "return_draft", "confirm", "correct", "reverse"] as const;
export const DISPATCH_CARRIER_CONTENTS_VERSION = "carrier-handover-1";
export type DispatchCostAction = typeof DISPATCH_COST_ACTIONS[number];
export const dispatchCostPermission = (action: DispatchCostAction) => receiptCostWriteCode(action === "reverse" ? "correct" : action);
export const dispatchCostTask = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("route"), routeId: z.string().uuid(), revision }).strict(),
  z.object({ kind: z.literal("carrier"), orderId: id, eventId: id,
    contentsVersion: z.literal(DISPATCH_CARRIER_CONTENTS_VERSION).optional() }).strict(),
  z.object({ kind: z.literal("transfer"), assetId: id, transferId: id, eventId: id }).strict()
]);
export type DispatchCostTask = z.infer<typeof dispatchCostTask>;
const good = z.object({ key: text(1000), orderId: id.nullable(), orderLineId: id.nullable(), allocationId: id.nullable(),
  itemGroupId: id, locationId: id, assetId: id.nullable(), quantity: z.number().int().positive().safe(),
  loadedAt: instant, unloadedAt: instant }).strict();
const parcelContents = z.object({ version: z.literal(DISPATCH_CARRIER_CONTENTS_VERSION), direction: z.enum(["outbound", "collection"]),
  eventId: id, receiptId: id, inspectionId: id, inspectedAt: instant, complete: z.boolean() }).strict();
const parcelManifest = z.object({ version: z.literal(RENTAL_CARRIER_PARCEL_VERSION), direction: z.enum(["outbound", "collection"]),
  eventId: id, receiptId: id, recordedAt: instant, hash }).strict();
export const dispatchCostBasis = z.object({ task: dispatchCostTask, hash, locationId: id, locationIds: z.array(id).min(1),
  startedAt: instant, throughAt: instant, goods: z.array(good), gaps: z.array(text(200)),
  parcelContents: parcelContents.optional(), parcelManifest: parcelManifest.optional() }).strict().superRefine((value, ctx) => {
  const from = Date.parse(value.startedAt), until = Date.parse(value.throughAt);
  if (from > until || !value.locationIds.includes(value.locationId) || new Set(value.locationIds).size !== value.locationIds.length
    || new Set(value.goods.map(row => row.key)).size !== value.goods.length
    || value.goods.some(row => !value.locationIds.includes(row.locationId) || Date.parse(row.loadedAt) < from
      || Date.parse(row.unloadedAt) > until || Date.parse(row.loadedAt) > Date.parse(row.unloadedAt))
    || value.parcelContents && (value.task.kind !== "carrier" || value.task.contentsVersion !== value.parcelContents.version
      || value.task.eventId !== value.parcelContents.eventId || !value.goods.length
      || value.parcelContents.complete && value.gaps.length > 0)
    || value.parcelManifest && (value.task.kind !== "carrier" || !value.task.contentsVersion
      || value.task.eventId !== value.parcelManifest.eventId || !value.goods.length || value.gaps.length > 0 || !!value.parcelContents))
    ctx.addIssue({ code: "custom", message: "运输实际区间、地点或分配原件不一致" });
});
export type DispatchCostBasis = z.infer<typeof dispatchCostBasis>;
export const dispatchCostFields = z.object({
  sourceKind: z.enum(["carrier_bill", "driver_voucher"]),
  currency: z.string().refine(value => RENTAL_CURRENCY_CODES.some(code => code === value)), lines: z.array(WorkCostSourceLine).min(1).max(30),
  classification: ReceiptCostFields, allocationMethod: z.enum(["actual_quantity_v1", "unassigned"])
}).strict().superRefine((value, ctx) => {
  if (new Set(value.lines.map(workCostSourceKey)).size !== value.lines.length)
    ctx.addIssue({ code: "custom", path: ["lines"], message: "费用凭证原行重复" });
  if (sumMoney(value.lines.map(line => line.amount)) !== sumMoney(value.classification.allocations.map(row => row.amount)))
    ctx.addIssue({ code: "custom", path: ["classification"], message: "分类金额合计须等于原费用凭证行总额" });
  if (!acquisitionMoney.safeParse(sumMoney(value.lines.map(line => line.amount))).success)
    ctx.addIssue({ code: "custom", path: ["lines"], message: "原费用总额超出支持的金额范围" });
});
export type DispatchCostFields = z.infer<typeof dispatchCostFields>;
const base = z.object({ id: z.string().uuid(), operationId: dispatchOperation, expectedRevision: revision.or(z.literal(0)),
  task: dispatchCostTask, basisHash: hash, reason: text(500), confirmed: z.literal(true) }).strict();
export const dispatchCostCommand = z.discriminatedUnion("action", [
  base.extend({ action: z.literal("save"), fields: dispatchCostFields }),
  base.extend({ action: z.literal("correct"), fields: dispatchCostFields }),
  ...(["submit", "return_draft", "confirm", "reverse"] as const).map(action => base.extend({ action: z.literal(action) }))
]);
export type DispatchCostCommand = z.infer<typeof dispatchCostCommand>;
const share = z.object({ kind: z.enum(["asset", "lot"]), id, itemGroupId: id, locationId: id, unit: text(191),
  quantity: z.number().int().positive().safe(), amount: acquisitionMoney, capital: acquisitionMoney, expense: acquisitionMoney,
  evidenceHash: hash }).strict();
export const dispatchCostRecord = z.object({ id: z.string().uuid(), tenantId: id, workspaceId: id, revision,
  status: z.enum(["draft", "pending_review", "confirmed", "reversed"]), source: dispatchCostBasis, fields: dispatchCostFields,
  shares: z.array(share), unassigned: z.object({ amount: acquisitionMoney, capital: acquisitionMoney,
    expense: acquisitionMoney, reasons: z.array(text(200)) }).strict(),
  createdBy: id, recordedBy: id, recordedAt: instant }).strict().superRefine((record, ctx) => {
  for (const classification of ["capital", "expense"] as const) {
    const expected = record.fields.classification.allocations.find(row => row.classification === classification)?.amount ?? 0;
    if (sumMoney([record.unassigned[classification], ...record.shares.map(row => row[classification])]) !== expected)
      ctx.addIssue({ code: "custom", message: "资产份额与待归集金额不守恒" });
  }
  if (new Set(record.shares.map(row => JSON.stringify([row.kind, row.id]))).size !== record.shares.length
    || record.shares.some(row => sumMoney([row.capital, row.expense]) !== row.amount)
    || sumMoney([record.unassigned.capital, record.unassigned.expense]) !== record.unassigned.amount)
    ctx.addIssue({ code: "custom", message: "运输成本资产份额重复或金额不一致" });
});
export type DispatchCostRecord = z.infer<typeof dispatchCostRecord>;
export interface DispatchCostEvent { action: DispatchCostAction; operationId: string; reason: string;
  before: DispatchCostRecord | null; after: DispatchCostRecord }
export interface DispatchCostView { record: DispatchCostRecord; history: DispatchCostEvent[]; historyTruncated: boolean }
export type DispatchCostReceipt = { status: "unknown" } | { status: "committed"; id: string; revision: number;
  operationId: string; action: DispatchCostAction } | { status: "rejected"; id: string; expectedRevision: number;
  operationId: string; action: DispatchCostAction; message: string };
export const dispatchCostList = z.object({ locationId: id, after: z.string().uuid().optional(), task: dispatchCostTask.optional() }).strict();
export type DispatchCostList = z.infer<typeof dispatchCostList>;
export interface DispatchCostPage { rows: DispatchCostRecord[]; nextAfter: string | null }
export const dispatchCostOriginal = z.object({ id: z.string().uuid(), operationId: dispatchOperation }).strict();
export type DispatchCostOriginal = z.infer<typeof dispatchCostOriginal>;
export function nextDispatchCostStatus(action: DispatchCostAction, before?: DispatchCostRecord["status"]) {
  if (action === "reverse") return before === "confirmed" ? "reversed" : null;
  if (before === "reversed") return null;
  return nextReceiptCostStatus(action as ReceiptCostAction, before);
}
