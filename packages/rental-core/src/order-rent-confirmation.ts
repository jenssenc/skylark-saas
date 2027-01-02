import { z } from "zod";
import { assetProfileId } from "./asset-operating-profile";
import { RENTAL_CURRENCY_CODES } from "./contracts";
import { apportionAssetRent, ASSET_RENT_METHOD } from "./order-asset-rent";

export const RENTAL_REVENUE_CONFIRM = "rental-core:asset:revenue:confirm";
export const rentOperationId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const token = z.string().regex(/^[0-9a-f]{64}$/u);
const quoteLine = z.number().int().min(1).max(200);
const instant = z.string().datetime({ offset: true });
const money = z.number().min(0).max(9_999_999_999.99).refine(value => Math.round(value * 100) / 100 === value);

export const LOT_RENT_METHOD = "lot-possession-quantity-ms-v1";
const evidence = z.string().trim().min(1).max(1000);
const quantity = z.number().int().positive().max(10_000_000);
const lotId = z.string().uuid();
const revision = z.number().int().min(1).max(2);
const lotMapping = z.object({ evidence, portions: z.array(z.object({ allocationId: assetProfileId, lotId, revision, quantity })
  .strict()).min(1).max(400) }).strict().refine(({ portions }) =>
  new Set(portions.map(p => p.allocationId + "/" + p.lotId)).size === portions.length && new Set(portions.map(p => p.lotId)).size <= 30);
export const lotRentPreviewSchema = z.object({ quoteLine, lotMapping }).strict();
export type LotRentPreviewInput = z.infer<typeof lotRentPreviewSchema>;
const slice = z.object({
  allocationId: assetProfileId, startAt: instant, endAt: instant, quantity: z.literal(1),
  pickupBatchId: assetProfileId, returnId: z.string().min(1).max(191),
  returnKind: z.enum(["return_receipt", "carrier_handoff", "return_disposition"])
}).strict();
export const serialRentShare = z.object({
  assetId: assetProfileId, assetNo: z.string().max(191).nullable(),
  weightMillis: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  amount: money, roundingCent: z.union([z.literal(0), z.literal(1)]),
  slices: z.array(slice).min(1).max(400)
}).strict();

// 批次的原交接与计租区间分开冻结，便于复核提前领取、分次归还和同批次同期占用。
const lotShare = serialRentShare.extend({ lotId, lotRevision: revision, assetNo: z.null(),
  slices: z.array(slice.extend({ quantity, pickedUpAt: instant, returnedAt: instant })).min(1).max(400)
}).refine(row => row.assetId === "lot:" + row.lotId && new Set(row.slices.map(s => s.allocationId)).size === row.slices.length
  && row.slices.every(s => Date.parse(s.pickedUpAt) <= Date.parse(s.startAt) && Date.parse(s.startAt) < Date.parse(s.endAt)
    && Date.parse(s.endAt) <= Date.parse(s.returnedAt))
  && row.slices.reduce((n,s) => n + (Date.parse(s.endAt) - Date.parse(s.startAt)) * s.quantity, 0) === row.weightMillis);
const lotPreview = z.object({ quoteLine, previewToken: token, method: z.literal(LOT_RENT_METHOD), lotEvidence: evidence,
  amount: money, feeStartAt: instant, feeEndAt: instant, assets: z.array(lotShare).min(1).max(30) }).strict();
export type LotRentPreview = z.infer<typeof lotPreview>;

const confirmation = z.object({
  orderId: assetProfileId, orderLineId: assetProfileId, quoteId: assetProfileId, quoteLine,
  orderUpdatedAt: instant, previewToken: token,
  currency: z.string().refine(code => RENTAL_CURRENCY_CODES.some(value => value === code)),
  recordedAt: instant, actorId: assetProfileId, reason: z.string().trim().min(1).max(500)
}).strict();
export const confirmedRentSchema = z.discriminatedUnion("method", [
  confirmation.extend({ method: z.literal(ASSET_RENT_METHOD), amount: money, feeStartAt: instant, feeEndAt: instant,
    assets: z.array(serialRentShare).min(1).max(400) }), confirmation.extend(lotPreview.shape)
]).refine(record => {
  if (record.method !== LOT_RENT_METHOD) return true;
  const split = apportionAssetRent(record.amount, record.assets);
  return record.assets.reduce((sum,a) => sum + a.slices.length, 0) <= 400 && record.assets.every(a =>
    split?.get(a.assetId)?.amount === a.amount && split.get(a.assetId)?.roundingCent === a.roundingCent &&
    a.slices.every(s => Date.parse(s.startAt) === Math.max(Date.parse(s.pickedUpAt), Date.parse(record.feeStartAt))
      && Date.parse(s.endAt) === Math.min(Date.parse(s.returnedAt), Date.parse(record.feeEndAt))));
}).refine(record => new Set(record.assets.map(asset => asset.assetId)).size === record.assets.length
  && record.assets.reduce((sum, asset) => sum + Math.round(asset.amount * 100), 0) === Math.round(record.amount * 100));
export type ConfirmedRent = z.infer<typeof confirmedRentSchema>;

export const confirmRentSchema = z.object({ quoteLine, previewToken: token, operationId: rentOperationId, lotMapping: lotMapping.optional(),
  reason: z.string().trim().min(1).max(500), confirmed: z.literal(true) }).strict();
export type ConfirmRentInput = z.infer<typeof confirmRentSchema>;
export const rentConfirmationReceiptSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("unknown") }),
  z.object({ status: z.literal("committed"), orderId: assetProfileId, quoteLine, operationId: rentOperationId, previewToken: token }),
  z.object({ status: z.literal("rejected"), orderId: assetProfileId, quoteLine, operationId: rentOperationId, message: z.string().min(1).max(500) })
]);
export type RentConfirmationReceipt = z.infer<typeof rentConfirmationReceiptSchema>;
