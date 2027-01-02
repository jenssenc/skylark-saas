/** 承运原单观察与地图估计的正式合同。供应来源、采样和缺配随结果返回，原订单继续裁定交付及实收。 */
import { z } from "zod";
import { assetProfileId as id } from "./asset-operating-profile";

const text = (max: number) => z.string().trim().min(1).max(max);
export const dispatchExternalTime = z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)))
  .transform(value => new Date(value).toISOString());
export const dispatchExternalProvider = z.string().regex(/^[a-z][a-z0-9_-]{0,79}$/u);
export const DISPATCH_EXTERNAL_FAILURES = ["adapter_not_registered", "not_enabled", "original_not_registered",
  "provider_unavailable", "provider_timeout", "evidence_incomplete"] as const;
export type DispatchExternalFailure = typeof DISPATCH_EXTERNAL_FAILURES[number];
export type DispatchExternalAvailability =
  | { status: "available"; code: "adapter_ready"; provider: string; reason: string }
  | { status: "unavailable"; code: DispatchExternalFailure; provider: string | null; reason: string };

export const dispatchCarrierQuery = z.object({ orderId: id, direction: z.enum(["outbound", "collection"]),
  /** 后续查询可携带服务端已核的原申请摘要，当前绑定变化时须重新核对原件。 */
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/u).optional() }).strict();
export type DispatchCarrierQuery = z.infer<typeof dispatchCarrierQuery>;
export const DISPATCH_CARRIER_STATUSES = ["pending", "in_transit", "delivered", "exception", "cancelled", "unknown"] as const;
export const dispatchCarrierEvent = z.object({ eventId: text(191), status: z.enum(DISPATCH_CARRIER_STATUSES),
  occurredAt: dispatchExternalTime }).strict();
export type DispatchCarrierEvent = z.infer<typeof dispatchCarrierEvent>;
export const dispatchCarrierObservation = z.object({ observedAt: dispatchExternalTime,
  status: z.enum(DISPATCH_CARRIER_STATUSES), complete: z.boolean(), events: z.array(dispatchCarrierEvent).max(1000) }).strict();
export type DispatchCarrierObservation = z.infer<typeof dispatchCarrierObservation>;
export interface DispatchCarrierOriginal {
  externalOrderId: string; carrierName: string; trackingNumber: string; requestedAt: string;
}
export type DispatchCarrierQueryResult = DispatchCarrierQuery & {
  observedAt: string; fallback: "original_shipments";
  /** application 仅核到本方向原申请绑定，handover 还核到对应发运或交寄。旧响应可省略，签收和实收沿原检查。 */
  originalBasis?: "application" | "handover";
} & (
  | { status: "unavailable"; code: DispatchExternalFailure; provider: string | null; reason: string;
      /** 当前范围仍可核回同一申请时保留原号，服务恢复后沿 sourceHash 查询。 */
      original?: DispatchCarrierOriginal }
  | { status: "unknown"; code: "provider_result_unknown"; provider: string; original: DispatchCarrierOriginal }
  | { status: "observed"; provider: string; original: DispatchCarrierOriginal; observation: DispatchCarrierObservation }
);

export const dispatchRoutingQuery = z.object({ routeId: z.string().uuid(), revision: z.number().int().positive().max(2147483647) }).strict();
export type DispatchRoutingQuery = z.infer<typeof dispatchRoutingQuery>;
export const dispatchCoordinate = z.object({ latitude: z.number().finite().min(-90).max(90),
  longitude: z.number().finite().min(-180).max(180), system: z.enum(["WGS84", "GCJ02", "BD09"]),
  observedAt: dispatchExternalTime, source: z.enum(["verified_address", "measured"]), reference: text(191),
  accuracyMeters: z.number().finite().nonnegative().nullable() }).strict();
export type DispatchCoordinate = z.infer<typeof dispatchCoordinate>;
export interface DispatchRoutingPoint { stop: number; coordinate: DispatchCoordinate; handlingSeconds: number }
export const dispatchRoutingObservation = z.object({ observedAt: dispatchExternalTime, expiresAt: dispatchExternalTime,
  quality: z.enum(["live_traffic", "historical", "static"]),
  legs: z.array(z.object({ fromStop: z.number().int().min(0).max(100), toStop: z.number().int().min(1).max(101),
    distanceMeters: z.number().finite().nonnegative(), durationSeconds: z.number().finite().nonnegative(),
    estimatedArrivalAt: dispatchExternalTime }).strict()).min(1).max(101) }).strict();
export type DispatchRoutingObservation = z.infer<typeof dispatchRoutingObservation>;
export type DispatchRoutingQueryResult = DispatchRoutingQuery & { observedAt: string; fallback: "manual_schedule" } & (
  | { status: "unavailable"; code: DispatchExternalFailure; provider: string | null; reason: string }
  | { status: "unknown"; code: "provider_result_unknown"; provider: string }
  | { status: "observed"; provider: string; departureAt: string; points: DispatchRoutingPoint[];
      /** 已确认安排的修订及点序映射。sourceStops 中 0 为本安排起点，其余对应原路线，旧观察缺项沿原点序。 */
      sourceRevision?: number; sourceStops?: number[];
      observation: DispatchRoutingObservation }
);

/** 仅表示这一份已验签原事件的留据结果，原交付、计租及库存状态从各自原件读取。 */
export interface DispatchCarrierCallbackReceipt {
  status: "recorded"; receiptId: string; provider: string; eventId: string; orderId: string;
  direction: DispatchCarrierQuery["direction"]; receivedAt: string; review: "original_order";
}
export const dispatchCarrierCallbackLookup = z.union([
  z.object({ orderId: id, receiptId: z.string().regex(/^[a-f0-9]{64}$/u) }).strict(),
  z.object({ ...dispatchCarrierQuery.pick({ orderId: true, direction: true }).shape,
    provider: dispatchExternalProvider, eventId: text(191) }).strict()
]);
export type DispatchCarrierCallbackLookup = z.infer<typeof dispatchCarrierCallbackLookup>;
export type DispatchCarrierCallbackResult = (DispatchCarrierCallbackReceipt & { event: DispatchCarrierEvent })
  | (DispatchCarrierCallbackLookup & { status: "unknown" });
