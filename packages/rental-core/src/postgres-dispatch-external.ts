/** 运输外部观察先核原范围和原绑定，调用后再核同一来源。网络等待位于业务事务之外，查询结果只作原件证据。 */
import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { empty, sqltag as sql } from "@prisma/client/runtime/library";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import { assetProfileId } from "./asset-operating-profile";
import { requestFingerprint } from "./postgres-idempotency";
import { CARRIER_OBSERVATION_ACTION, coversCarrierReceipts } from "./postgres-dispatch-carrier-receipts";
import { dispatchClock, readDispatchRoute } from "./postgres-dispatch-storage";
import { readDispatchOrigin } from "./postgres-dispatch-source";
import { dispatchBackhaul } from "./transport-dispatch-relief";
import type { DispatchOrigin, DispatchPlan } from "./transport-dispatch";
import type { DispatchActor, DispatchServices, DispatchTx } from "./transport-dispatch-access";
import type { DispatchAdapterAvailability, DispatchCarrierBinding, DispatchExternalScope, DispatchProviderResult,
  DispatchRoutingBasis, DispatchRoutingSelection } from "./transport-dispatch-adapters";
import { DISPATCH_EXTERNAL_FAILURES, dispatchCarrierObservation, dispatchCoordinate, dispatchExternalProvider, dispatchExternalTime,
  dispatchRoutingObservation, type DispatchCarrierQuery, type DispatchCarrierQueryResult, type DispatchExternalAvailability,
  type DispatchExternalFailure, type DispatchCarrierObservation, type DispatchRoutingObservation,
  type DispatchRoutingQuery, type DispatchRoutingQueryResult } from "./transport-dispatch-external";

export type DispatchExternalRead = <T>(work: (tx: DispatchTx, actor: DispatchActor) => Promise<T>) => Promise<T>;
const text = z.string().trim().min(1).max(191);
export const dispatchCarrierBinding = z.object({ tenantId: assetProfileId, workspaceId: assetProfileId, locationId: assetProfileId,
  orderId: assetProfileId, direction: z.enum(["outbound", "collection"]), id: assetProfileId,
  revision: text, provider: dispatchExternalProvider, integrationId: text, originalOperationId: text,
  externalOrderId: text, carrierName: z.string().trim().min(1).max(120), trackingNumber: text, requestedAt: dispatchExternalTime }).strict();
const routingBasis = z.object({ tenantId: assetProfileId, workspaceId: assetProfileId, locationId: assetProfileId,
  provider: dispatchExternalProvider, revision: text, routeId: z.string().uuid(), planRevision: z.number().int().positive(),
  departureAt: dispatchExternalTime,
  points: z.array(z.object({ stop: z.number().int().min(0).max(101), coordinate: dispatchCoordinate,
    handlingSeconds: z.number().int().nonnegative().safe() }).strict()).min(2).max(102),
  sourceRevision: z.number().int().positive().max(2147483647).optional(),
  sourceStops: z.array(z.number().int().min(0).max(101)).min(2).max(102).optional(),
  positionReference: text.optional() }).strict();
const availability = z.discriminatedUnion("status", [
  z.object({ status: z.literal("available"), provider: dispatchExternalProvider }).strict(),
  z.object({ status: z.literal("unavailable"), code: z.enum(DISPATCH_EXTERNAL_FAILURES), provider: dispatchExternalProvider.nullable() }).strict()
]);
const reasons: Record<DispatchExternalFailure, string> = {
  adapter_not_registered: "当前宿主尚未装配此项运输适配，请沿原单或人工排程办理",
  not_enabled: "当前经营范围的原运输服务尚未启用，请核对配置及授权",
  original_not_registered: "尚未核到唯一原申请与外部单绑定，请沿原号核对",
  provider_unavailable: "原运输服务当前不可用，请保留原号核对",
  provider_timeout: "原运输服务查询超时，请继续核对同一原号",
  evidence_incomplete: "原运输服务的来源、采样或完整结果待核"
};
export function dispatchExternalUnavailable(code: DispatchExternalFailure, provider: string | null = null): Extract<DispatchExternalAvailability, { status: "unavailable" }> {
  return { status: "unavailable", code, provider, reason: reasons[code] };
}
export function dispatchExternalAvailability(value: DispatchAdapterAvailability): DispatchExternalAvailability {
  const current = availability.safeParse(value).data;
  if (!current) return dispatchExternalUnavailable("evidence_incomplete");
  return current.status === "available" ? { ...current, code: "adapter_ready", reason: "本次原范围已核到运输参加者，原单结果须逐次查询" }
    : dispatchExternalUnavailable(current.code, current.provider);
}

export class DispatchProviderTimeout extends Error {}
/** 固定一次只读调用预算。迟到结果失去本次消费权，unknown 后仍只查原号。 */
export async function dispatchProviderRead<T>(read: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController(), deadline = performance.now() + 5000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const assertPending = () => {
    controller.signal.throwIfAborted();
    if (performance.now() >= deadline) {
      const error = new DispatchProviderTimeout();
      controller.abort(error);
      throw error;
    }
  };
  try {
    const result = await Promise.race([new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new DispatchProviderTimeout();
        reject(error); controller.abort(error);
      }, Math.max(0, deadline - performance.now()));
    }), Promise.resolve().then(() => { assertPending(); return read(controller.signal); })]);
    // 事件循环阻塞时，完成微任务可能先于 timer；仍须在进入原对象事务或消费观察前核同一截止。
    assertPending();
    return result;
  } finally { if (timer !== undefined) clearTimeout(timer); controller.abort(); }
}

function assertScope(value: DispatchExternalScope, scope: DispatchExternalScope) {
  if (value.tenantId !== scope.tenantId || value.workspaceId !== scope.workspaceId || value.locationId !== scope.locationId)
    throw new ConflictException("运输原件的租户、经营空间或地点已变化，请重查原单");
}

export function dispatchCarrierMilestones(direction: DispatchCarrierQuery["direction"]) {
  return direction === "outbound"
    ? { startType: "outbound_dispatched", endType: "customer_signed" }
    : { startType: "customer_handoff", endType: "warehouse_received" };
}

/** 原申请可先于交接。先按方向查全部里程碑，再对运单，避免错单或缺凭据被当成尚未交接。 */
async function carrierQueryEvidence(tx: DispatchTx, origin: DispatchOrigin, binding: DispatchCarrierBinding,
  order: { actualRentalStartAt: Date | null; carrierRentalDueAt: Date | null }, now: number) {
  if (!origin.carrier || !(Date.parse(binding.requestedAt) <= now)) return;
  const { startType, endType } = dispatchCarrierMilestones(binding.direction);
  const events = origin.events.filter(event => event.type === startType || event.type === endType);
  const parcels = origin.carrier.parcels.filter(parcel => parcel.direction === binding.direction);
  if (events.length || parcels.length) {
    const handover = events.find(event => event.type === startType);
    const [parcel] = parcels;
    if (!handover || parcels.length !== 1 || parcel.carrierName !== binding.carrierName
      || parcel.trackingNumber !== binding.trackingNumber || parcel.eventIds.length !== events.length
      || events.some(event => !event.verified || !parcel.eventIds.includes(event.id) || !(Date.parse(event.occurredAt) <= now))) return;
    return { originalBasis: "handover" as const, handover };
  }

  // 返程申请可与去程同号。此时只容许已核的去程前序，已起租或已归还却缺整条履历的原单须待核。
  const sent = origin.events.find(event => event.type === "outbound_dispatched");
  if (origin.events.length) {
    if (binding.direction === "outbound" || !sent || origin.gaps.length || !["awaiting_signature", "started"].includes(origin.status)
      || origin.events.some(event => !event.verified || !(Date.parse(event.occurredAt) <= now))) return;
  } else if (origin.carrier.parcels.length || order.actualRentalStartAt !== null || order.carrierRentalDueAt !== null
    || !["draft", "reserved", "pickup_overdue", "ready_for_pickup", "cancelled", "no_show"].includes(origin.carrier.orderStatus)) return;

  // 手工发运、交寄与成功收据同事务留存，已验签回调也以交接原件为前提。孤立收据只能阻断，不能反推绑定。
  const priorOutbound = sent ? sql`AND (r.status='succeeded' AND (
    r.action='order.carrier-shipment-event' AND r.response->>'type'='outbound_dispatched'
      AND r.response->>'id'=${sent.id} AND r.response->>'orderId'=r."orderId"
    OR r.action=${CARRIER_OBSERVATION_ACTION} AND r.response#>>'{source,direction}'='outbound'
      AND r.response#>>'{receipt,direction}'='outbound' AND r.response#>>'{source,orderId}'=r."orderId"
      AND r.response#>>'{receipt,orderId}'=r."orderId")) IS NOT TRUE` : empty;
  const [unmatched] = await tx.$queryRaw<{ id: string }[]>(sql`SELECT r.id FROM rental_order_idempotency_records r
    WHERE r."tenantId"=${binding.tenantId} AND r."workspaceId"=${binding.workspaceId} AND r."orderId"=${binding.orderId}
      AND r.action IN ('order.carrier-shipment-event',${CARRIER_OBSERVATION_ACTION}) ${priorOutbound} LIMIT 1`);
  if (!unmatched) return { originalBasis: "application" as const, handover: null };
}

async function carrierSource(tx: DispatchTx, actor: DispatchActor, services: DispatchServices, input: DispatchCarrierQuery) {
  const origin = await readDispatchOrigin(tx, actor, services, { kind: "carrier", orderId: input.orderId });
  const order = await tx.rentalOrder.findFirst({ where: { tenantId: actor.tenantId, workspaceId: actor.workspaceId, id: input.orderId,
    AND: [actor.orderWhere] }, select: { fulfillmentLocationId: true, returnLocationId: true,
      actualRentalStartAt: true, carrierRentalDueAt: true } });
  if (!order) throw new ConflictException("原承运订单的当前范围已变化，请重查原单");
  const scope: DispatchExternalScope = { tenantId: actor.tenantId, workspaceId: actor.workspaceId,
    locationId: input.direction === "outbound" ? order.fulfillmentLocationId : order.returnLocationId ?? order.fulfillmentLocationId };
  const adapter = services.external?.carrier;
  if (!adapter) return { scope, availability: dispatchExternalUnavailable("adapter_not_registered"), binding: null };
  const raw = await adapter.original(tx, { ...scope }, { orderId: input.orderId, direction: input.direction });
  if (raw === null) return { scope, availability: dispatchExternalUnavailable("original_not_registered"), binding: null };
  const binding = dispatchCarrierBinding.safeParse(raw).data;
  if (!binding) throw new ServiceUnavailableException(reasons.evidence_incomplete);
  assertScope(binding, scope);
  if (binding.orderId !== input.orderId || binding.direction !== input.direction) throw new ConflictException("运输绑定与原单方向不符");
  const sourceHash = requestFingerprint(binding);
  if (input.sourceHash !== undefined && input.sourceHash !== sourceHash)
    throw new ConflictException("原承运申请或外部单绑定已变化，请沿已持有的原号核对");
  const observedAt = await dispatchClock(tx);
  const evidence = await carrierQueryEvidence(tx, origin, binding, order, Date.parse(observedAt));
  if (!evidence)
    return { scope, observedAt, availability: dispatchExternalUnavailable("evidence_incomplete", binding.provider), binding: null };
  const current = dispatchExternalAvailability(await adapter.availability(tx, scope, structuredClone(binding)));
  if (current.provider !== null && current.provider !== binding.provider) throw new ConflictException("原承运商与当前适配绑定不符");
  if (current.status === "unavailable" && current.code !== "provider_unavailable" && current.code !== "provider_timeout")
    return { scope, observedAt, availability: current, binding: null };
  const { externalOrderId, carrierName, trackingNumber, requestedAt } = binding;
  const reference = { sourceHash, originalBasis: evidence.originalBasis, original: { externalOrderId, carrierName, trackingNumber, requestedAt } };
  return { scope, observedAt, availability: current, binding, reference, handover: evidence.handover };
}

export async function queryDispatchCarrier(services: DispatchServices, read: DispatchExternalRead,
  input: DispatchCarrierQuery): Promise<DispatchCarrierQueryResult> {
  const prepared = await read((tx, actor) => carrierSource(tx, actor, services, input));
  const observedAt = prepared.observedAt ?? new Date().toISOString(), fallback = "original_shipments" as const;
  const subject = { orderId: input.orderId, direction: input.direction };
  if (prepared.availability.status === "unavailable") return { ...subject, observedAt, fallback,
    ...prepared.reference, ...prepared.availability };
  if (!prepared.binding) return { ...subject, observedAt, fallback, ...dispatchExternalUnavailable("evidence_incomplete") };
  const { binding } = prepared, provider = binding.provider;
  let result: DispatchProviderResult<DispatchCarrierObservation> | undefined;
  let failure: DispatchExternalFailure | undefined;
  try { result = await dispatchProviderRead(signal => services.external!.carrier!.query(structuredClone(binding), signal)); }
  catch (error) { failure = error instanceof DispatchProviderTimeout ? "provider_timeout" : "provider_unavailable"; }
  return read(async (tx, actor) => {
    const current = await carrierSource(tx, actor, services, { ...subject, sourceHash: prepared.reference.sourceHash });
    const now = current.observedAt ?? await dispatchClock(tx), common = { ...subject, observedAt: now, fallback };
    // 同一申请在查询期间可以发生交接，已核交接消失或被另一份原件替代时不能退回仅按申请读取。
    if (current.binding && prepared.handover && (current.handover?.id !== prepared.handover.id
      || current.handover.occurredAt !== prepared.handover.occurredAt))
      throw new ConflictException("查询期间原承运交接已变化，请沿原号重新核对");
    if (current.availability.status === "unavailable") return { ...common,
      ...current.reference, ...current.availability };
    if (!current.binding) return { ...common, ...dispatchExternalUnavailable("evidence_incomplete", provider) };
    const verified = { ...common, ...current.reference };
    if (failure || result?.status === "unavailable") return { ...verified, ...dispatchExternalUnavailable(failure ?? "provider_unavailable", provider) };
    if (result?.status === "unknown") return { ...verified, status: "unknown", code: "provider_result_unknown", provider };
    const observation = result?.status === "observed" && dispatchCarrierObservation.safeParse(result.observation).data;
    const through = Date.parse(now), requested = Date.parse(binding.requestedAt);
    if (!observation || result?.status !== "observed" || result.sourceHash !== prepared.reference.sourceHash || !observation.complete
      || Date.parse(observation.observedAt) > through || Date.parse(observation.observedAt) < requested
      || observation.events.some(row => Date.parse(row.occurredAt) > Date.parse(observation.observedAt) || Date.parse(row.occurredAt) < requested))
      return { ...verified, ...dispatchExternalUnavailable("evidence_incomplete", provider) };
    // 以返回前同一获权快照中的已验签原事件核完整性，乱序按事件号比对，不能拿早期样本覆盖已收到的事件。
    const events = new Map(observation.events.map(event => [event.eventId, event]));
    const latest = observation.events.reduce((at, event) => Math.max(at, Date.parse(event.occurredAt)), -Infinity);
    if (events.size !== observation.events.length || !events.size && !["pending", "unknown"].includes(observation.status)
      || observation.events.some(event => Date.parse(event.occurredAt) === latest && event.status !== observation.status)
      || current.handover && !await coversCarrierReceipts(tx, current.binding, events, through))
      return { ...verified, ...dispatchExternalUnavailable("evidence_incomplete", provider) };
    return { ...verified, status: "observed", provider, observation };
  });
}

type RoutingSource = { availability: DispatchExternalAvailability } & (
  | { basis: null }
  | { basis: DispatchRoutingBasis; selection: DispatchRoutingSelection; plannedDepartures: string[] }
);

async function routingSource(tx: DispatchTx, actor: DispatchActor, services: DispatchServices, input: DispatchRoutingQuery): Promise<RoutingSource> {
  const route = await readDispatchRoute(tx, actor, input.routeId);
  if (!route || route.revision !== input.revision) throw new ConflictException("原路线修订已变化，请核对当前安排");
  const scope = { tenantId: actor.tenantId, workspaceId: actor.workspaceId, locationId: route.plan.locationId };
  const adapter = services.external?.routing;
  if (!adapter) return { availability: dispatchExternalUnavailable("adapter_not_registered"), basis: null };
  const current = dispatchExternalAvailability(await adapter.availability(tx, { ...scope }));
  if (current.status === "unavailable") return { availability: current, basis: null };
  if (route.state === "incident" || dispatchBackhaul(route) && route.execution?.plan.mode !== "return")
    return { availability: dispatchExternalUnavailable("evidence_incomplete", current.provider), basis: null };
  const execution = route.execution;
  const plan: DispatchPlan = execution ? { ...route.plan, startsAt: execution.acceptedAt,
    driverId: execution.plan.driverId, driverRevision: execution.plan.driverRevision,
    capacityId: execution.plan.capacityId, capacityRevision: execution.plan.capacityRevision,
    loadingMinutes: execution.plan.handlingMinutes, returnMinutes: execution.plan.returnMinutes,
    unloadingMinutes: execution.plan.unloadingMinutes, manualTravelBasis: execution.plan.manualTravelBasis,
    manualTravelConfirmed: execution.plan.manualTravelConfirmed, stops: execution.plan.stops.map(({ stop, ...timing }) => ({
      ...route.plan.stops[stop - 1], ...timing
    })) } : route.plan;
  const selection: DispatchRoutingSelection = { sourceRevision: execution ? execution.offerRevision + 1 : route.planRevision,
    sourceStops: [0, ...(execution ? execution.plan.stops.map(stop => stop.stop) : route.plan.stops.map((_, index) => index + 1)),
      route.plan.stops.length + 1], ...(execution && { positionReference: execution.plan.positionReference }) };
  // 接管后原站号可能从中途开始。逐段沿已确认安排取时点，不能按新数组下标套回初次派单。
  const legs = (execution?.preview ?? route.preview).legs;
  if (!Array.isArray(legs) || legs.length !== selection.sourceStops.length - 1
    || legs.some((leg, index) => leg?.fromStop !== selection.sourceStops[index] || !Number.isFinite(Date.parse(leg.departAt))))
    return { availability: dispatchExternalUnavailable("evidence_incomplete", current.provider), basis: null };
  const plannedDepartures = legs.map(leg => leg.departAt);
  const raw = await adapter.original(tx, { ...scope }, structuredClone(plan), route.planRevision, structuredClone(selection));
  const basis = routingBasis.safeParse(raw).data;
  if (!basis) return { availability: dispatchExternalUnavailable(raw === null ? "original_not_registered" : "evidence_incomplete", current.provider), basis: null };
  assertScope(basis, scope);
  if (basis.sourceRevision !== undefined && basis.sourceRevision !== selection.sourceRevision
    || basis.sourceStops !== undefined && (basis.sourceStops.length !== selection.sourceStops.length
      || basis.sourceStops.some((stop, index) => stop !== selection.sourceStops[index]))
    || basis.positionReference !== undefined && basis.positionReference !== selection.positionReference)
    throw new ConflictException("地图采用的执行安排或原站号已变化，请核对原路线");
  if (execution && (basis.sourceRevision === undefined || basis.sourceStops === undefined
    || basis.positionReference !== selection.positionReference || basis.points[0].coordinate.reference !== selection.positionReference
    || Date.parse(basis.points[0].coordinate.observedAt) > Date.parse(execution.acceptedAt)))
    return { availability: dispatchExternalUnavailable("evidence_incomplete", current.provider), basis: null };
  if (basis.routeId !== route.routeId || basis.planRevision !== route.planRevision || basis.provider !== current.provider
    || Date.parse(basis.departureAt) !== Date.parse(plannedDepartures[0])
    || basis.points.length !== plan.stops.length + 2 || basis.points.some((point, index) => point.stop !== index)
    || basis.points.some((point, index) => point.handlingSeconds !== (index > 0 && index <= plan.stops.length
      ? plan.stops[index - 1].handlingMinutes * 60 : 0))
    || new Set(basis.points.map(point => point.coordinate.system)).size !== 1)
    throw new ConflictException("原路线站序、坐标来源或地图适配不符，请重查原件");
  const now = Date.parse(await dispatchClock(tx));
  if (basis.points.some(point => Date.parse(point.coordinate.observedAt) > now))
    return { availability: dispatchExternalUnavailable("evidence_incomplete", current.provider), basis: null };
  return { availability: current, basis, selection, plannedDepartures };
}

export async function queryDispatchRouting(services: DispatchServices, read: DispatchExternalRead,
  input: DispatchRoutingQuery): Promise<DispatchRoutingQueryResult> {
  const prepared = await read((tx, actor) => routingSource(tx, actor, services, input));
  const fallback = "manual_schedule" as const, observedAt = new Date().toISOString();
  if (prepared.availability.status === "unavailable") return { ...input, observedAt, fallback, ...prepared.availability };
  if (!prepared.basis) return { ...input, observedAt, fallback, ...dispatchExternalUnavailable("evidence_incomplete") };
  const { basis, selection, plannedDepartures } = prepared, provider = basis.provider;
  let result: DispatchProviderResult<DispatchRoutingObservation> | undefined;
  let failure: DispatchExternalFailure | undefined;
  try { result = await dispatchProviderRead(signal => services.external!.routing!.query(structuredClone(basis), signal, [...plannedDepartures])); }
  catch (error) { failure = error instanceof DispatchProviderTimeout ? "provider_timeout" : "provider_unavailable"; }
  return read(async (tx, actor) => {
    const current = await routingSource(tx, actor, services, input);
    const now = await dispatchClock(tx), common = { ...input, observedAt: now, fallback };
    if (current.availability.status === "unavailable") return { ...common, ...current.availability };
    if (!current.basis || requestFingerprint(current.basis) !== requestFingerprint(basis)
      || current.plannedDepartures.some((time, index) => time !== plannedDepartures[index]))
      throw new ConflictException("查询期间原路线或坐标依据已变化，请重新核对");
    if (failure || result?.status === "unavailable") return { ...common, ...dispatchExternalUnavailable(failure ?? "provider_unavailable", provider) };
    if (result?.status === "unknown") return { ...common, status: "unknown", code: "provider_result_unknown", provider };
    const observation = result?.status === "observed" && dispatchRoutingObservation.safeParse(result.observation).data;
    if (!observation || result?.status !== "observed" || result.sourceHash !== requestFingerprint(basis)
      || Date.parse(observation.observedAt) > Date.parse(now) || Date.parse(observation.expiresAt) <= Date.parse(now)
      || basis.points.some(point => Date.parse(point.coordinate.observedAt) > Date.parse(observation.observedAt))
      || Date.parse(observation.expiresAt) <= Date.parse(observation.observedAt) || observation.legs.length !== basis.points.length - 1
      || observation.legs.some((leg, index) => {
        // 前站早到不能提前越过预约等待，迟到则从实际估计到达时点留足本站装卸。
        const planned = Date.parse(plannedDepartures[index]);
        const departure = index === 0 ? planned : Math.max(planned,
          Date.parse(observation.legs[index - 1].estimatedArrivalAt) + basis.points[index].handlingSeconds * 1000);
        const earliest = departure + leg.durationSeconds * 1000;
        return leg.fromStop !== index || leg.toStop !== index + 1 || !Number.isFinite(earliest)
          || Date.parse(leg.estimatedArrivalAt) < earliest;
      }))
      return { ...common, ...dispatchExternalUnavailable("evidence_incomplete", provider) };
    return { ...common, status: "observed", provider, departureAt: basis.departureAt, points: basis.points,
      sourceRevision: selection.sourceRevision, sourceStops: selection.sourceStops, observation };
  });
}
