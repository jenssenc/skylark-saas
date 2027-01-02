/** 运输来源沿原分配和服务发生项读取、选站；主调度页可另行准备原单配送更正。承运与调拨独立回读。 */
import { useState } from "react";
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { QueryState, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, Button, DataTableText, Input, ListFilterBar, ListFilterItem, ListSection, RecordDetailStack, RecordFacts,
  Select, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { assetProfileId, dispatchRouteKey, dispatchSource, type DispatchLocal, type DispatchOrigin, type DispatchPendingList, type DispatchSource } from "@rental-os/rental-core";
import { RENTAL_CATALOG_PAGES } from "../catalog/pages";
import { detailFulfillmentLabels, detailStatusLabels, SERVICE_EXECUTION_STATUS_LABELS } from "../orders/orderDetailPresentation";
import { useRentalOrderContext } from "../orders/page-context";
import { DispatchGoods, DispatchOrder, dispatchTime } from "./DispatchFacts";
import { DispatchCarrierRecord } from "./DispatchExternalRecords";
import { DispatchEventCosts } from "./DispatchCosts";
import { DispatchAppointment } from "./DispatchAppointment";
import { directionLabels, originLabels, stateLabels } from "./messages";
import { type DispatchWork, useDispatchRead } from "./useDispatch";

export type LocalSource = DispatchOrigin & { source: DispatchLocal };
type EditingRoute = { routeId: string; revision: number };
type OpenRoutes = (orderId: string, routeId?: string) => void;

/** 原路线删除本站后可按同修订重新选入。不可把改派的许可复用为另开路线。 */
function canAdd(value: DispatchOrigin, editing?: EditingRoute) {
  const status = value.scheduling;
  if (!status || !Number.isFinite(Date.parse(status.observedAt))) return false;
  if (status.occupancy === "clear") return !status.currentRoute && status.newAssignment?.status === "review_required";
  const route = status.currentRoute;
  return !!editing && status.occupancy === "occupied" && route?.reassignment === "review_required"
    && route.routeId === editing.routeId && route.revision === editing.revision;
}
export function sameSource(left: DispatchSource, right: DispatchSource) {
  if (left.kind === "transfer") return right.kind === "transfer" && left.transferId === right.transferId && left.assetId === right.assetId;
  if (left.kind === "carrier") return right.kind === "carrier" && left.orderId === right.orderId;
  return right.kind === "local" && left.orderId === right.orderId && left.direction === right.direction && left.occurrenceId === right.occurrenceId;
}

function linkedSource(work: DispatchWork, params?: URLSearchParams) {
  const direction = params?.get("source");
  if (!params || !direction) return;
  if (direction === "transfer") {
    if (!work.transfers || params.has("sourceOrderId")) return;
    return dispatchSource.safeParse({ kind: "transfer", assetId: params.get("assetId"), transferId: params.get("transferId") }).data;
  }
  if (!work.orders || params.has("assetId") || params.has("transferId")) return;
  const orderId = params.get("sourceOrderId");
  const parsed = dispatchSource.safeParse(direction === "carrier" ? { kind: "carrier", orderId }
    : { kind: "local", orderId, direction, occurrenceId: null });
  if (parsed.success && parsed.data.kind !== "transfer") return parsed.data;
}

export function DispatchSources({ work, locationId, zone, choose, exclude = [], localOnly = false, params, routes, editing,
  allowAppointmentCorrection = false, appointmentTimeZone }: {
  work: DispatchWork; locationId: string; zone?: string; choose?(origin: LocalSource): void; exclude?: string[]; localOnly?: boolean;
  params?: URLSearchParams; routes?: OpenRoutes; editing?: EditingRoute;
  allowAppointmentCorrection?: boolean; appointmentTimeZone?: string;
}) {
  const { t, locale } = useLocale(), { compact, toggle } = useCompactList();
  const { api: orders } = useRentalOrderContext();
  const initial = localOnly ? undefined : linkedSource(work, params);
  const [mode, setMode] = useState<DispatchLocal["direction"] | "carrier" | "transfer">(
    initial?.kind === "local" ? initial.direction : initial?.kind ?? (work.orders ? "outbound" : "transfer"));
  const [id, setId] = useState(initial?.kind === "transfer" ? initial.transferId : initial?.orderId ?? "");
  const [identifier, setIdentifier] = useState<"orderNo" | "orderId">(initial ? "orderId" : "orderNo");
  const [lookup, setLookup] = useState<{ orderNo: string; page: number }>();
  const [assetId, setAssetId] = useState(initial?.kind === "transfer" ? initial.assetId : "");
  const [source, setSource] = useState<DispatchSource | undefined>(initial);
  const [cursors, setCursors] = useState<NonNullable<DispatchPendingList["after"]>[]>([]);
  const local = mode === "outbound" || mode === "collection";
  const pending: DispatchPendingList | undefined = work.manage && local && locationId ? { locationId, direction: mode, after: cursors.at(-1) } : undefined;
  const list = useDispatchRead(work, ["pending", pending], !!pending, async () => {
    const page = await work.api.pending(pending!);
    if (page.rows.some(row => row.source.kind !== "local" || row.source.direction !== mode)) throw new Error(t("调度范围已变化，请重新读取"));
    return page;
  });
  const byOrderNo = mode !== "transfer" && identifier === "orderNo";
  const matches = useDispatchRead(work, ["order-source-lookup", locationId, mode, lookup], !!lookup && byOrderNo && work.orders, async () => {
    if (!lookup) throw new Error(t("请核对订单号或原订单 ID。"));
    const page = await work.protect(() => orders.orderPage({ keyword: lookup.orderNo, locationId,
      page: lookup.page, pageSize: 20, ...(mode === "carrier" && { fulfillmentMode: "carrier_shipping" as const }) }));
    if (!page || !Array.isArray(page.items) || page.page !== lookup.page || page.pageSize !== 20
      || !Number.isSafeInteger(page.total) || page.total < page.items.length || page.items.length > 20
      || page.items.some(row => !assetProfileId.safeParse(row.id).success || typeof row.orderNo !== "string" || !row.orderNo.trim()
        || ![row.fulfillmentLocationId, row.returnLocationId].includes(locationId)
        || mode === "carrier" && row.fulfillmentMode !== "carrier_shipping"))
      throw new Error(t("订单定位结果无法核对，请重新查询。"));
    // 原列表可能同时命中商品或客户名。只列与输入订单号完全一致的原件，其他页继续显式翻查。
    return { total: page.total, rows: page.items.filter(row => row.orderNo === lookup.orderNo)
      .map(row => ({ id: row.id, orderNo: row.orderNo, mode: row.fulfillmentMode })) };
  });
  const typed = dispatchSource.safeParse(mode === "transfer" ? { kind: mode, assetId: assetId.trim(), transferId: id.trim() }
    : mode === "carrier" ? { kind: mode, orderId: id.trim() } : { kind: "local", direction: mode, orderId: id.trim(), occurrenceId: null });
  const origin = useDispatchRead(work, ["origin", locationId, source], !!source, async () => {
    const value = await work.api.origin(source!);
    if (!sameSource(value.source, source!) || !value.sourceHash || !value.locationIds.includes(locationId)
      || source?.kind === "local" && !value.local
      || source?.kind === "transfer" && value.transfer?.assetId !== source.assetId || source?.kind === "carrier" && !value.carrier)
      throw new Error(t("调度来源无法核对"));
    return value;
  });
  const read = (next: DispatchSource) => {
    work.check();
    if (next.kind === "transfer" ? !work.transfers : !work.orders) throw new Error(t("调度权限已变化"));
    setLookup(undefined);
    if (next.kind !== "transfer") { setId(next.orderId); setIdentifier("orderId"); }
    const nextMode = next.kind === "local" ? next.direction : next.kind;
    if (mode !== nextMode) setCursors([]);
    setMode(nextMode);
    if (source && sameSource(next, source)) void origin.onRetry().catch(() => undefined);
    else setSource(next);
  };
  const findSource = () => {
    work.check();
    if (byOrderNo) {
      if (!id.trim() || id.trim().length > 100) return;
      setSource(undefined);
      if (lookup?.orderNo === id.trim() && lookup.page === 1) void matches.onRetry().catch(() => undefined);
      else setLookup({ orderNo: id.trim(), page: 1 });
    } else if (typed.success) read(typed.data);
  };
  const clearSource = () => { work.check(); setSource(undefined); setLookup(undefined); };
  const carrierDirection = params?.get("carrierDirection");
  const at = (date: string) => dispatchTime(date, zone, locale);
  const next = list.value?.nextAfter;
  return <RecordDetailStack>
    {params?.has("source") && !initial && !source && <Alert type="warning" title={t("调度来源无法核对")} />}
    <ListFilterBar>
      <ListFilterItem label={t("运输方式")}><Select value={mode} aria-label={t("运输方式")} options={[
        ...(work.orders ? Object.entries(directionLabels).map(([value, label]) => ({ value, label: t(label) })) : []),
        ...(!localOnly && work.orders ? [{ value: "carrier", label: t("承运寄送") }] : []),
        ...(!localOnly && work.transfers ? [{ value: "transfer", label: t("门店调拨") }] : [])
      ]} onChange={value => { clearSource(); setMode(value); setIdentifier("orderNo"); setId(""); setAssetId(""); setCursors([]); }} /></ListFilterItem>
      {mode !== "transfer" && <ListFilterItem label={t("订单定位方式")}><Select aria-label={t("订单定位方式")} value={identifier}
        options={[{ value: "orderNo", label: t("按订单号查找") }, { value: "orderId", label: t("按原订单 ID 核对") }]}
        onChange={value => { clearSource(); setIdentifier(value); setId(""); }} /></ListFilterItem>}
      {mode === "transfer" && <ListFilterItem label={t("原资产 ID")} width="search"><Input value={assetId} maxLength={191}
        aria-label={t("原资产 ID")} placeholder={t("输入调拨原件中的资产 ID")}
        onChange={event => { clearSource(); setAssetId(event.target.value); }} /></ListFilterItem>}
      <ListFilterItem label={t(mode === "transfer" ? "原调拨 ID" : byOrderNo ? "订单号" : "原订单 ID")} width="search">
        <Input value={id} maxLength={byOrderNo ? 100 : 191} allowClear
          aria-label={t(mode === "transfer" ? "原调拨 ID" : byOrderNo ? "订单号" : "原订单 ID")}
          placeholder={t(mode === "transfer" ? "输入调拨原件中的调拨 ID" : byOrderNo ? "输入完整订单号，例如 RC2612310017" : "输入原订单 ID")}
          onPressEnter={event => { event.preventDefault(); event.stopPropagation(); findSource(); }}
          onChange={event => { clearSource(); setId(event.target.value); }} />
      </ListFilterItem>
      <Button disabled={(byOrderNo ? !id.trim() || id.trim().length > 100 : !typed.success) || origin.loading || matches.loading}
        onClick={findSource}>{t(byOrderNo ? "查找原订单" : "核对原件")}</Button>
    </ListFilterBar>
    {lookup && byOrderNo && <ListSection title={t("订单号定位结果")}><QueryState {...matches}>{matches.value && <>
      {matches.value.rows.length ? <Table rowKey="id" dataSource={matches.value.rows} pagination={false} scroll={{ x: "max-content" }} columns={[
        { title: t("原订单"), render: (_, row) => <DataTableText primary={row.orderNo} secondary={row.id} /> },
        { title: t("履约方式"), render: (_, row) => t(detailFulfillmentLabels[row.mode] ?? "待核实") },
        { title: t("操作"), render: (_, row) => row.mode === "carrier_shipping"
          ? !localOnly && <Button onClick={() => read({ kind: "carrier", orderId: row.id })}>{t("核对承运原件")}</Button>
          : ["delivery", "onsite_delivery"].includes(row.mode)
            ? <><Button onClick={() => read({ kind: "local", direction: "outbound", orderId: row.id, occurrenceId: null })}>{t("核对送出任务")}</Button>
              <Button onClick={() => read({ kind: "local", direction: "collection", orderId: row.id, occurrenceId: null })}>{t("核对回收任务")}</Button></>
            : <DispatchOrder id={row.id} label={t("查看原订单")} /> }
      ]} /> : <p>{t("本页未核到相同订单号，请检查输入或继续翻页。")}</p>}
      {matches.value.total > lookup.page * 20 && <Alert type="info" title={t("原查询仍有其他页，尚未核到的原单不能据此认定不存在。")} />}
      <Button disabled={lookup.page <= 1} onClick={() => { work.check(); setLookup({ ...lookup, page: lookup.page - 1 }); }}>{t("上一页")}</Button>
      <Button disabled={lookup.page >= 1000000 || lookup.page * 20 >= matches.value.total}
        onClick={() => { work.check(); setLookup({ ...lookup, page: lookup.page + 1 }); }}>{t("下一页")}</Button>
    </>}</QueryState></ListSection>}
    {source && <QueryState {...origin}>{origin.value && <SourceDetails key={JSON.stringify([work.scope, locationId, source])}
      work={work} value={origin.value} zone={zone}
      carrierDirection={initial?.kind === "carrier" && source.kind === "carrier" && initial.orderId === source.orderId
        && (carrierDirection === "outbound" || carrierDirection === "collection") ? carrierDirection : undefined}
      allowAppointmentCorrection={allowAppointmentCorrection} appointmentTimeZone={appointmentTimeZone}
      locationId={locationId} read={read} choose={choose} exclude={exclude} routes={routes} editing={editing} />}</QueryState>}
    {pending && <ListSection title={t("待派订单")} extra={toggle}>
      <QueryState {...list}>{list.value && <>
        <Table dataSource={list.value.rows} rowKey={row => row.source.orderId} pagination={false} scroll={{ x: "max-content" }}
          compactRow={compact ? row => <RecordFacts items={[
            { key: "order", label: t("原订单"), value: row.orderNo + " · " + row.source.orderId, wide: true },
            { key: "time", label: t("原预约时点"), value: at(row.appointmentAt) },
            { key: "mode", label: t("履约方式"), value: t(detailFulfillmentLabels[row.mode] ?? "待核实") },
            { key: "action", label: t("操作"), value: <Button onClick={() => read(row.source)}>{t("核对原件")}</Button> }
          ]} /> : undefined} columns={[
            { title: t("原订单"), render: (_, row) => <DataTableText primary={row.orderNo} secondary={row.source.orderId} /> },
            { title: t("原预约时点"), render: (_, row) => at(row.appointmentAt) },
            { title: t("履约方式"), render: (_, row) => t(detailFulfillmentLabels[row.mode] ?? "待核实") },
            { title: t("操作"), render: (_, row) => <Button onClick={() => read(row.source)}>{t("核对原件")}</Button> }
          ]} />
        <Button disabled={!cursors.length} onClick={() => { setSource(undefined); setCursors(cursors.slice(0, -1)); }}>{t("上一页")}</Button>
        <Button disabled={!next} onClick={() => { if (next) { setSource(undefined); setCursors([...cursors, next]); } }}>{t("下一页")}</Button>
      </>}</QueryState>
    </ListSection>}
  </RecordDetailStack>;
}

function SourceDetails({ work, value, zone, locationId, read, choose, exclude, routes, editing, allowAppointmentCorrection, appointmentTimeZone, carrierDirection }: {
  work: DispatchWork; value: DispatchOrigin; zone?: string; locationId: string; read(source: DispatchSource): void;
  choose?(origin: LocalSource): void; exclude: string[]; routes?: OpenRoutes; editing?: EditingRoute;
  allowAppointmentCorrection: boolean; appointmentTimeZone?: string;
  carrierDirection?: "outbound" | "collection";
}) {
  const { t, locale } = useLocale(), host = useCorePageHost();
  const { source, transfer, local, carrier, items, occurrences, events, gaps } = value;
  const at = (date?: string | null) => dispatchTime(date, zone, locale);
  const transferPage = RENTAL_CATALOG_PAGES.transfers;
  const transferVisible = () => host.pages.has(corePageKey("rental", transferPage.id)) && host.canAccess("rental", transferPage.permissions);
  const openTransfer = () => {
    work.check();
    if (source.kind === "transfer" && transferVisible())
      host.navigate(resolveCorePageLocation(host.pages, { coreId: "rental", pageId: transferPage.id })
        + "?" + new URLSearchParams({ assetId: source.assetId, transferId: source.transferId }));
  };
  const localSource = source.kind === "local" ? source : undefined;
  const scheduling = localSource && value.scheduling;
  const occupied = scheduling?.occupancy === "occupied";
  const route = occupied ? scheduling?.currentRoute : undefined;
  const current = route && dispatchRouteKey.safeParse({ routeId: route.routeId, revision: route.revision }).success
    && Object.prototype.hasOwnProperty.call(stateLabels, route.state) ? route : undefined;
  const add = canAdd(value, editing);
  const reasons = Array.from(new Set([scheduling?.newAssignment, scheduling?.appointmentChange]
    .flatMap(check => check && check.status !== "review_required" && Array.isArray(check.reasons) ? check.reasons : [])));
  const status = (code: string) => t(detailStatusLabels[code as keyof typeof detailStatusLabels] ?? originLabels[code] ?? "待核实");
  return <ListSection title={t("运输来源")} extra={localSource && local?.locationId === locationId && routes &&
    <Button onClick={() => { work.check(); routes(localSource.orderId); }}>{t("本单路线与修订")}</Button>}>
    <RecordDetailStack>
      <RecordFacts items={[
        { key: "source", label: t(source.kind === "transfer" ? "调拨编号" : "原订单"), value: source.kind === "transfer"
          ? transferVisible() ? <Button type="link" onClick={openTransfer}>{source.transferId}</Button> : source.transferId
          : <DispatchOrder id={source.orderId} /> },
        { key: "status", label: t(carrier ? "承运计租阶段" : "原件状态"), value: status(value.status) },
        ...(carrier ? [{ key: "order", label: t("订单状态"), value: status(carrier.orderStatus) }] : []),
        ...(transfer ? [{ key: "asset", label: t("单件资产"), value: transfer.assetId + " · " + transfer.itemGroupId },
          { key: "revision", label: t("修订"), value: transfer.revision },
          { key: "locations", label: t("调出与接收地点"), value: transfer.fromLocationId + " → " + transfer.toLocationId, wide: true }] : []),
        ...(local ? [{ key: "location", label: t("履约地点"), value: local.locationId },
          { key: "category", label: t("货类"), value: local.categoryCode },
          { key: "appointment", label: t("原预约时点"), value: at(local.appointmentAt) },
          { key: "destination", label: t("目的地"), value: t(!local.hasDestination ? "待核实" : local.destinationKind === "tenant_location" ? "履约据点" : "客户地址已核") }] : []),
        ...(!carrier ? [{ key: "range", label: t(transfer ? "调出及预计到达" : "原预约窗"), value: at(value.windowStart) + " — " + at(value.windowEnd), wide: true }] : [])
      ]} />
      {localSource && <>
        <RecordFacts items={[
          { key: "occupancy", label: t("本方向排车"), value: t(occupied ? "已有安排" : scheduling?.occupancy === "clear" ? "当前无排车" : "待核实") },
          { key: "checked", label: t("排车核对时点"), value: at(scheduling?.observedAt) },
          ...(current ? [{ key: "route", label: t("路线编号"), value: current.routeId, wide: true },
            { key: "state", label: t("路线状态"), value: t(stateLabels[current.state]) },
            { key: "revision", label: t("修订"), value: current.revision }] : [])
        ]} />
        {occupied ? <Alert type="info" title={t(add ? "本次改派可重新选入原站点，仍须重新试排。"
          : current?.reassignment === "review_required" ? "请在原路线办理改派。" : "当前安排仍有效，请沿原任务核对。")}
          description={add ? undefined : reasons.map(message => t(message)).join(" · ")}
          action={current && routes && local?.locationId === locationId && <Button onClick={() => {
            work.check(); routes(localSource.orderId, current.routeId);
          }}>{t("查看当前路线")}</Button>} />
          : (!add || scheduling?.appointmentChange?.status === "unverified") && work.manage && <Alert type="warning"
            title={t("排车依据待核，请重新核对原件。")}
            description={reasons.filter(message => !gaps.includes(message)).map(message => t(message)).join(" · ")} />}
      </>}
      {gaps.length > 0 && <Alert type="warning" title={t("原件待核")} description={gaps.map(message => t(message)).join(" · ")} />}
      {localSource && occurrences.map(item => <ListSection key={item.occurrenceId} title={item.name}>
        <RecordFacts items={[
          { key: "occurrence", label: t("配送发生项"), value: item.occurrenceId, wide: true },
          { key: "source", label: t("原始来源"), value: [t(originLabels[item.origin ?? ""] ?? "待核实"), item.extensionId, item.exchangeId].filter(Boolean).join(" · ") },
          { key: "location", label: t("履约地点"), value: item.locationId },
          { key: "done", label: t("已执行 / 原服务份数"), value: (item.executedQuantity ?? t("待核实")) + " / " + item.quantity },
          { key: "status", label: t("服务状态"), value: t(SERVICE_EXECUTION_STATUS_LABELS[item.executionStatus as keyof typeof SERVICE_EXECUTION_STATUS_LABELS] ?? "待核实") },
          { key: "window", label: t("服务时段"), value: at(item.startAt) + " — " + at(item.endAt), wide: true }
        ]} />
        <Button disabled={localSource.occurrenceId === item.occurrenceId || !["not_started", "in_progress"].includes(item.executionStatus)}
          onClick={() => read({ ...localSource, occurrenceId: item.occurrenceId })}>{t(localSource.occurrenceId === item.occurrenceId ? "已选发生项" : "核对该发生项")}</Button>
      </ListSection>)}
      {localSource?.occurrenceId && <Button onClick={() => read({ ...localSource, occurrenceId: null })}>{t("返回原单约定")}</Button>}
      {carrier?.parcels.map(parcel => {
        const { contents, direction, eventIds } = parcel;
        const verified = contents && eventIds.includes(contents.eventId) && events.some(event => event.verified
          && event.id === contents.eventId && event.type === (direction === "outbound" ? "outbound_dispatched" : "customer_handoff"));
        return <RecordDetailStack key={JSON.stringify([direction, parcel.carrierName, parcel.trackingNumber])}>
          <RecordFacts items={[
            { key: "carrier", label: t(direction === "outbound" ? "承运去程" : "承运返程"), value: parcel.carrierName },
            { key: "tracking", label: t("运单号"), value: parcel.trackingNumber },
            { key: "ids", label: t("关联事件"), value: eventIds.join(" · "), wide: true }
          ]} />
          {verified && contents.items?.length ? <DispatchGoods items={contents.items} />
            : <Alert type="info" title={t("该方向的原包裹清单待核，无法按当前分配确认寄送数量。")} />}
        </RecordDetailStack>;
      })}
      {source.kind === "carrier" && carrier && <>
        <Alert type="info" title={t("承运返程的交寄凭证与仓库实收分别核对，库存恢复仍须原验收和处置。")} />
        <DispatchOrder id={source.orderId} label={t("回原订单核对承运、归还检查与仓库验收")} />
        <DispatchCarrierRecord key={source.orderId} work={work} orderId={source.orderId} zone={zone} initialDirection={carrierDirection} />
      </>}
      {events.map(event => <DataTableText key={event.id} primary={[t(originLabels[event.type] ?? "待核实"), at(event.occurredAt),
        t(event.verified ? "已核实" : "待核实")].join(" · ")} secondary={event.id} />)}
      {source.kind !== "local" && <DispatchEventCosts work={work} origin={value} locationId={locationId} zone={zone ?? "UTC"} />}
      {localSource && allowAppointmentCorrection && <DispatchAppointment key={JSON.stringify([work.scope, localSource.orderId,
        value.sourceHash, appointmentTimeZone, scheduling?.occupancy, scheduling?.appointmentChange?.status])}
        work={work} orderId={localSource.orderId} zone={appointmentTimeZone} origin={value} refreshSource={() => read(localSource)} />}
      {localSource && items.length > 0 && <DispatchGoods items={items} />}
      {choose && localSource && local && (local.locationId !== locationId ? <Alert type="warning" title={t("请选择原交接地点后排程")} />
        : add && <Button type="primary" disabled={!!gaps.length || !items.length || !value.windowStart || !value.windowEnd || exclude.includes(localSource.orderId)}
          onClick={() => { work.check(); choose({ ...value, source: localSource }); }}>{t(exclude.includes(localSource.orderId) ? "本路线已含该订单" : "加入排程")}</Button>)}
    </RecordDetailStack>
  </ListSection>;
}
