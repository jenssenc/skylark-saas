/** 承运原单查询和地图原路线估计的同源接口说明。Provider ingress 的原字节验签由受信宿主装配。 */
import { arrayOf, objectOf, type SchemaObject } from "./http-openapi-contract";
import { ASSET_PROFILE_ID_PATTERN } from "./asset-operating-profile";
import { DISPATCH_CARRIER_STATUSES, DISPATCH_EXTERNAL_FAILURES } from "./transport-dispatch-external";

const text: SchemaObject = { type: "string" };
const id: SchemaObject = { ...text, pattern: ASSET_PROFILE_ID_PATTERN };
const time: SchemaObject = { ...text, format: "date-time" };
const provider: SchemaObject = { ...text, pattern: "^[a-z][a-z0-9_-]{0,79}$" };
const bounded = (maxLength: number): SchemaObject => ({ ...text, minLength: 1, maxLength });
const values = (...items: string[]): SchemaObject => ({ ...text, enum: items });
const obj = (properties: Record<string, SchemaObject>, required = Object.keys(properties)) => objectOf(properties, required, false);
const list = (items: SchemaObject, maxItems: number, minItems = 0): SchemaObject => ({ ...arrayOf(items), maxItems, minItems });
const number: SchemaObject = { type: "number", minimum: 0 };
const stop: SchemaObject = { type: "integer", minimum: 0, maximum: 101 };
const source = { orderId: id, direction: values("outbound", "collection") };
const sourceHash = { ...text, pattern: "^[a-f0-9]{64}$",
  description: "服务端已核原申请及外部单绑定摘要。后续查询可带回此值核同一原件，旧响应缺项沿原运单核对。" };
const carrierResult = { ...source, observedAt: time, fallback: values("original_shipments") };
const route = { routeId: { ...text, format: "uuid" }, revision: { type: "integer", minimum: 1, maximum: 2147483647 } };
const unavailable = { status: values("unavailable"), code: values(...DISPATCH_EXTERNAL_FAILURES),
  provider: { ...provider, nullable: true }, reason: text };
const unknown = { status: values("unknown"), code: values("provider_result_unknown"), provider };
const event = obj({ eventId: bounded(191), status: values(...DISPATCH_CARRIER_STATUSES), occurredAt: time });
const original = obj({ externalOrderId: bounded(191), carrierName: bounded(120), trackingNumber: bounded(191), requestedAt: time });
const reference = { sourceHash, original, originalBasis: { ...values("application", "handover"),
  description: "application 仅核到本方向唯一原申请及外部单绑定，handover 还核到对应发运或交寄。旧响应可省略。签收和仓收以原检查为准。" } };
const callbackKey = { orderId: id, receiptId: { ...text, pattern: "^[a-f0-9]{64}$" } };
const callbackEventKey = { ...source, provider, eventId: bounded(191) };
const callbackReceiptFields = { ...callbackKey, status: values("recorded"), provider, eventId: bounded(191),
  direction: source.direction, receivedAt: time, review: values("original_order") };
const callbackReceipt = obj(callbackReceiptFields);
const coordinate = obj({ latitude: { type: "number", minimum: -90, maximum: 90 }, longitude: { type: "number", minimum: -180, maximum: 180 },
  system: values("WGS84", "GCJ02", "BD09"), observedAt: time, source: values("verified_address", "measured"), reference: bounded(191),
  accuracyMeters: { ...number, nullable: true } });

export function dispatchExternalCapability(fallback: "original_shipments" | "manual_schedule"): SchemaObject {
  const method = { fallback: values(fallback) };
  return { oneOf: [obj({ status: values("available"), code: values("adapter_ready"), provider, reason: text, ...method }),
    obj({ ...unavailable, ...method })] };
}

export const DISPATCH_EXTERNAL_SCHEMAS: Record<string, SchemaObject> = {
  DispatchCarrierQuery: obj({ ...source, sourceHash }, Object.keys(source)),
  DispatchCarrierCallbackLookup: { oneOf: [obj(callbackKey), obj(callbackEventKey)] },
  DispatchCarrierCallbackResult: { oneOf: [obj({ ...callbackReceiptFields, event }),
    obj({ ...callbackKey, status: values("unknown") }), obj({ ...callbackEventKey, status: values("unknown") })] },
  DispatchRoutingQuery: obj(route),
  DispatchCarrierQueryResult: { oneOf: [
    obj({ ...carrierResult, ...unavailable, ...reference }, [...Object.keys(carrierResult), ...Object.keys(unavailable)]),
    obj({ ...carrierResult, ...unknown, ...reference }, [...Object.keys(carrierResult), ...Object.keys(unknown), "original"]),
    obj({ ...carrierResult, status: values("observed"), provider, ...reference,
      observation: obj({ observedAt: time, status: values(...DISPATCH_CARRIER_STATUSES), complete: { type: "boolean", enum: [true] }, events: list(event, 1000) }) },
      [...Object.keys(carrierResult), "status", "provider", "original", "observation"])
  ] },
  DispatchRoutingQueryResult: { oneOf: [
    obj({ ...route, observedAt: time, fallback: values("manual_schedule"), ...unavailable }),
    obj({ ...route, observedAt: time, fallback: values("manual_schedule"), ...unknown }),
    obj({ ...route, observedAt: time, fallback: values("manual_schedule"), status: values("observed"), provider, departureAt: time,
      sourceRevision: { type: "integer", minimum: 1, maximum: 2147483647, description: "采用的原派单或实际救援接管修订" },
      sourceStops: { ...list(stop, 102, 2), description: "按 points 顺序对应，0 为本次安排起点，其余为原路线站号，末点为原站数加一的原仓归返点" },
      points: list(obj({ stop, coordinate, handlingSeconds: { type: "integer", minimum: 0 } }), 102, 2),
      observation: obj({ observedAt: time, expiresAt: time, quality: values("live_traffic", "historical", "static"),
        legs: list(obj({ fromStop: { ...stop, maximum: 100 }, toStop: { ...stop, minimum: 1 }, distanceMeters: number,
          durationSeconds: number, estimatedArrivalAt: time }), 101, 1) }) },
      [...Object.keys(route), "observedAt", "fallback", "status", "provider", "departureAt", "points", "observation"])
  ] },
  DispatchCarrierCallbackReceipt: callbackReceipt
};
