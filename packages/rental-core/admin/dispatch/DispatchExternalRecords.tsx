/** 按需读取原运输参加者的观察。同一原单、方向和路线修订绑定结果，查询不产生运输或改派。 */
import { useEffect, useState } from "react";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { QueryState } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, RecordDetailStack, RecordDisclosure, RecordFacts, Select, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { DISPATCH_EXTERNAL_FAILURES, dispatchCarrierObservation, dispatchCarrierQuery, dispatchCoordinate, dispatchExternalProvider, dispatchExternalTime,
  dispatchRoutingObservation, type DispatchCarrierOriginal, type DispatchCarrierQueryResult, type DispatchRouteDetail, type DispatchRoutingQueryResult } from "@rental-os/rental-core";
import { dispatchTime } from "./DispatchFacts";
import { DispatchCarrierCallbackRecord } from "./DispatchCarrierCallbackRecord";
import { carrierObservationLabels, externalCapabilityLabels } from "./messages";
import { useDispatchRead, type DispatchWork } from "./useDispatch";

type ExternalRead = DispatchCarrierQueryResult | DispatchRoutingQueryResult;
type CarrierReference = { sourceHash?: string; original: DispatchCarrierOriginal };
function sameCarrierReference(left: CarrierReference, right: CarrierReference) {
  return left.sourceHash === right.sourceHash && left.original.externalOrderId === right.original.externalOrderId
    && left.original.carrierName === right.original.carrierName && left.original.trackingNumber === right.original.trackingNumber
    && Date.parse(left.original.requestedAt) === Date.parse(right.original.requestedAt);
}
function validRead(value: ExternalRead) {
  if (!value || !dispatchExternalTime.safeParse(value.observedAt).success) return false;
  if (value.status === "unavailable") return DISPATCH_EXTERNAL_FAILURES.includes(value.code)
    && (value.provider === null || dispatchExternalProvider.safeParse(value.provider).success);
  return (value.status === "observed" || value.status === "unknown" && value.code === "provider_result_unknown")
    && dispatchExternalProvider.safeParse(value.provider).success;
}
function ReadStatus({ value }: { value: ExternalRead }) {
  const { t } = useLocale();
  if (value.status === "observed") return null;
  return <Alert type="warning" title={t(value.status === "unknown"
    ? "原运输查询结果未知，请继续核对同一原单。" : externalCapabilityLabels[value.code])} />;
}
export function DispatchCarrierRecord({ work, orderId, zone, initialDirection }: {
  work: DispatchWork; orderId: string; zone?: string; initialDirection?: "outbound" | "collection";
}) {
  const { t, locale } = useLocale(), { compact, toggle } = useCompactList();
  const cache = useQueryClient();
  const [direction, setDirection] = useState(initialDirection), [request, setRequest] = useState<string>();
  const identity = JSON.stringify([work.scope, orderId, direction]), requested = request === identity;
  const referenceKey = ["rental-core", "dispatch", work.scope, "carrier-original-reference", orderId, direction];
  // 宿主换身份会清除此缓存。跨页面仅保留原申请定位，观察与当前读权仍逐次读取。
  const reference = useQuery<CarrierReference>({ queryKey: referenceKey, queryFn: skipToken,
    gcTime: Infinity, meta: { liveRefresh: false } });
  const legacy = work.current() && !!reference.data && reference.data.sourceHash === undefined;
  const query = useDispatchRead(work, ["carrier-observation", orderId, direction], requested && !!direction, async () => {
    if (!direction) throw new Error(t("外部能力暂不可核对，请按原入口办理。"));
    const retained = cache.getQueryData<CarrierReference>(referenceKey);
    if (retained && retained.sourceHash === undefined)
      throw new Error(t("旧响应缺少原申请摘要，请按原回执号或供应方事件号核对。"));
    const next = await work.protect(() => work.api.carrierQuery({ orderId, direction,
      ...(retained && { sourceHash: retained.sourceHash }) }));
    if (!validRead(next) || next.orderId !== orderId || next.direction !== direction || next.fallback !== "original_shipments"
      || !dispatchCarrierQuery.safeParse({ orderId, direction, sourceHash: next.sourceHash }).success
      || next.sourceHash !== undefined && !next.original
      || next.originalBasis !== undefined && (!next.original || !next.sourceHash
        || next.originalBasis !== "application" && next.originalBasis !== "handover"))
      throw new Error(t("外部能力暂不可核对，请按原入口办理。"));
    if (next.original || next.status !== "unavailable") {
      const original = next.original;
      if (!original || ![original.externalOrderId, original.carrierName, original.trackingNumber]
        .every(value => typeof value === "string" && !!value.trim()) || !dispatchExternalTime.safeParse(original.requestedAt).success
        || next.status === "observed" && !dispatchCarrierObservation.safeParse(next.observation).success)
        throw new Error(t("外部能力暂不可核对，请按原入口办理。"));
      cache.setQueryData<CarrierReference>(referenceKey, previous => {
        const received = { sourceHash: next.sourceHash, original };
        if (previous && !sameCarrierReference(previous, received))
          throw new Error(t("原承运申请已变化，请保留原号核对。"));
        return previous ?? received;
      });
    }
    return next;
  });
  const view = query.value;
  const at = (value: string) => dispatchTime(value, zone, locale);
  return <RecordDisclosure title={t("查询原承运结果")}><RecordDetailStack>
    <Select aria-label={t("承运方向")} value={direction} placeholder={t("请选择承运方向")} disabled={query.loading}
      options={[{ value: "outbound", label: t("承运去程") }, { value: "collection", label: t("承运返程") }]}
      onChange={value => { work.check(); setRequest(undefined); setDirection(value); }} />
    <ActionButton label={t("查询原承运结果")} disabled={!direction || legacy} pending={query.loading} onAction={async () => {
      work.check(); setRequest(identity); await query.onRetry();
    }} />
    {legacy && <Alert type="warning" title={t("旧响应缺少原申请摘要，请按原回执号或供应方事件号核对。")} />}
    {requested && query.error && reference.data && work.current() && <Alert type="warning"
      title={t("本次未核回原申请，请保留原号继续核对。")} />}
    {requested && <QueryState {...query} onRetry={legacy ? undefined : query.onRetry}>{view && <>
      <ReadStatus value={view} /><RecordFacts items={[
        { key: "provider", label: t("原供应方"), value: view.provider ?? t("未提供") },
        { key: "queried", label: t("本次查询时点"), value: at(view.observedAt) }
      ]} />
      {view.original && <RecordFacts items={[
        { key: "original", label: t("原外部单号"), value: view.original.externalOrderId, wide: true },
        { key: "carrier", label: t("承运服务"), value: view.original.carrierName },
        { key: "tracking", label: t("运单号"), value: view.original.trackingNumber },
        { key: "requested", label: t("原申请时间"), value: at(view.original.requestedAt) },
        { key: "basis", label: t("实物交接依据"), wide: true, value: t(view.originalBasis === "handover"
          ? view.direction === "outbound" ? "已核对发运凭据" : "已核对客户交寄凭据"
          : view.originalBasis === "application" ? "仅核到承运申请，实物交接待核" : "旧记录未区分申请和交接，请核对原单") }
      ]} />}
      {view.status === "observed" && <>
        {!view.observation.complete && <Alert type="warning" title={t("本次承运事件未查全，未列事件仍待核。")} />}
        <RecordFacts items={[{ key: "status", label: t("承运观察状态"), value: t(carrierObservationLabels[view.observation.status]) },
          { key: "at", label: t("供应方采样时点"), value: at(view.observation.observedAt) }]} />{toggle}
        <Table rowKey="eventId" dataSource={view.observation.events} pagination={{ pageSize: 20 }} scroll={{ x: "max-content" }}
          compactRow={compact ? row => <RecordFacts items={[
            { key: "event", label: t("原事件号"), value: row.eventId, wide: true },
            { key: "status", label: t("承运观察状态"), value: t(carrierObservationLabels[row.status]) },
            { key: "at", label: t("发生时间"), value: at(row.occurredAt) }
          ]} /> : undefined} columns={[{ title: t("原事件号"), dataIndex: "eventId" },
            { title: t("承运观察状态"), render: (_, row) => t(carrierObservationLabels[row.status]) },
            { title: t("发生时间"), render: (_, row) => at(row.occurredAt) }]} />
      </>}
    </>}</QueryState>}
    <DispatchCarrierCallbackRecord key={JSON.stringify([work.scope, orderId, direction])}
      work={work} orderId={orderId} zone={zone} direction={direction} />
    <p>{t("承运观察沿原外部单核对，交付、计租和库存恢复仍由原订单及仓库验收确认。")}</p>
  </RecordDetailStack></RecordDisclosure>;
}

export function DispatchRoutingRecord({ work, route }: { work: DispatchWork; route: DispatchRouteDetail }) {
  const { t, locale } = useLocale(), { compact, toggle } = useCompactList(), [request, setRequest] = useState<string>();
  const identity = JSON.stringify([work.scope, route.routeId, route.revision]), requested = request === identity;
  const [clock, setClock] = useState(Date.now);
  // 接管后的地图点序只覆盖当前安排，客户站仍沿原路线站号定位。
  const sourceStops = [0, ...(route.execution ? route.execution.plan.stops.map(stop => stop.stop)
    : route.plan.stops.map((_, index) => index + 1)), route.plan.stops.length + 1];
  const sourceRevision = route.execution ? route.execution.offerRevision + 1 : route.planRevision;
  const query = useDispatchRead(work, ["routing-observation", route.routeId, route.revision], requested, async () => {
    const next = await work.api.routingQuery({ routeId: route.routeId, revision: route.revision });
    if (!validRead(next) || next.routeId !== route.routeId || next.revision !== route.revision || next.fallback !== "manual_schedule")
      throw new Error(t("外部能力暂不可核对，请按原入口办理。"));
    if (next.status === "observed" && (!dispatchExternalTime.safeParse(next.departureAt).success
      || next.sourceRevision !== undefined && next.sourceRevision !== sourceRevision
      || next.sourceStops !== undefined && (!Array.isArray(next.sourceStops) || next.sourceStops.length !== sourceStops.length
        || next.sourceStops.some((stop, index) => stop !== sourceStops[index]))
      || !!route.execution && (next.sourceRevision === undefined || next.sourceStops === undefined)
      || !Array.isArray(next.points) || next.points.length !== sourceStops.length
      || next.points.some((row, index) => row.stop !== index || !dispatchCoordinate.safeParse(row.coordinate).success
        || !Number.isSafeInteger(row.handlingSeconds) || row.handlingSeconds < 0)
      || !dispatchRoutingObservation.safeParse(next.observation).success
      || next.observation.legs.length !== sourceStops.length - 1
      || next.observation.legs.some((leg, index) => leg.fromStop !== index || leg.toStop !== index + 1)
      || Date.parse(next.observation.expiresAt) <= Date.parse(next.observation.observedAt)))
      throw new Error(t("外部能力暂不可核对，请按原入口办理。"));
    return next;
  });
  const view = query.value;
  const expiresAt = view?.status === "observed" ? Date.parse(view.observation.expiresAt) : undefined;
  const expired = expiresAt !== undefined && expiresAt <= Math.max(clock, Date.now());
  useEffect(() => {
    if (expiresAt === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      clearTimeout(timer);
      const now = Date.now();
      setClock(now);
      if (now < expiresAt) timer = setTimeout(check, Math.min(expiresAt - now + 1, 2147483647));
    };
    check();
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => { clearTimeout(timer); window.removeEventListener("focus", check); document.removeEventListener("visibilitychange", check); };
  }, [expiresAt]);
  const at = (value: string) => dispatchTime(value, (route.execution?.preview ?? route.preview).timeZone, locale);
  const stopName = (index: number) => index === 0 ? t(route.execution ? "接管出发点" : "调度出发点")
    : sourceStops[index] === route.plan.stops.length + 1 ? t("回仓") : t("第 {n} 站", { n: sourceStops[index] });
  return <RecordDisclosure title={t("查询本修订地图观察")}><RecordDetailStack>
    <ActionButton label={t("查询本修订地图观察")} pending={query.loading} onAction={async () => {
      work.check(); setRequest(identity); await query.onRetry();
    }} />
    {requested && <QueryState {...query}>{view && <>
      <ReadStatus value={view} /><RecordFacts items={[
        { key: "revision", label: t("路线编号"), value: view.routeId + " · " + t("修订") + " " + view.revision, wide: true },
        { key: "provider", label: t("原供应方"), value: view.provider ?? t("未提供") },
        { key: "at", label: t("本次查询时点"), value: at(view.observedAt) }
      ]} />
      {view.status === "observed" && <>
        {expired && <Alert type="warning" title={t("地图观察已过期，请重新核对本修订，并按已核人工缓冲保守排程。")} />}
        <RecordFacts items={[
          ...(view.sourceRevision === undefined ? [] : [{ key: "source-revision", label: t("地图所用安排修订"), value: view.sourceRevision }]),
          { key: "departure", label: t(route.execution ? "接管后路线出发时间" : "原路线出发时间"), value: at(view.departureAt) },
          { key: "observed", label: t("供应方采样时点"), value: at(view.observation.observedAt) },
          { key: "expires", label: t("观察有效期"), value: at(view.observation.expiresAt) },
          { key: "quality", label: t("地图时效来源"), value: t({ live_traffic: "实时交通", historical: "历史交通", static: "静态路网" }[view.observation.quality]) }]} />
        {toggle}<Table rowKey="fromStop" dataSource={view.observation.legs} pagination={false} scroll={{ x: "max-content" }}
          compactRow={compact ? row => <RecordFacts items={[
            { key: "leg", label: t("路线区间"), value: stopName(row.fromStop) + " → " + stopName(row.toStop), wide: true },
            { key: "distance", label: t("距离（米）"), value: row.distanceMeters },
            { key: "duration", label: t("行驶时间（秒）"), value: row.durationSeconds },
            { key: "arrival", label: t(expired ? "过期观察中的预计到达" : "地图预计到达"), value: at(row.estimatedArrivalAt), wide: true }
          ]} /> : undefined} columns={[
            { title: t("路线区间"), render: (_, row) => stopName(row.fromStop) + " → " + stopName(row.toStop) },
            { title: t("距离（米）"), dataIndex: "distanceMeters" }, { title: t("行驶时间（秒）"), dataIndex: "durationSeconds" },
            { title: t(expired ? "过期观察中的预计到达" : "地图预计到达"), render: (_, row) => at(row.estimatedArrivalAt) }]} />
        <RecordDisclosure title={t("原坐标依据")}>{view.points.map(row => <RecordFacts key={row.stop} items={[
          { key: "stop", label: t("地点"), value: stopName(row.stop) },
          { key: "coordinate", label: t("坐标与坐标系"), value: row.coordinate.latitude + ", " + row.coordinate.longitude + " · " + row.coordinate.system },
          { key: "source", label: t("位置来源"), value: t(row.coordinate.source === "verified_address" ? "已核地址" : "实际测量") },
          { key: "reference", label: t("位置依据"), value: row.coordinate.reference, wide: true },
          { key: "observed", label: t("坐标采样时间"), value: at(row.coordinate.observedAt) },
          { key: "accuracy", label: t("精度（米）"), value: row.coordinate.accuracyMeters ?? t("待核实") },
          { key: "handling", label: t("现场装卸（秒）"), value: row.handlingSeconds }
        ]} />)}</RecordDisclosure>
      </>}
    </>}</QueryState>}
    <p>{t("地图观察仅供本修订核对。原人工排程、交接状态和原单费用分别办理。")}</p>
    <p>{t("缺少有效地图观察时，请核对地点和时间，并沿原规则明确人工行驶缓冲。")}</p>
  </RecordDetailStack></RecordDisclosure>;
}
