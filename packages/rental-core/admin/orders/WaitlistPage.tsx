/** 候补目录与原意向。只读观察不能登记、发通知或替客户选择。 */
import { useEffect, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import dayjs from "dayjs";
import { resolveCorePageLocation } from "@rental-os/core-contracts";
import { CoreList, CorePage, QueryState, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, Button, DataTableStatus, DataTableText, DatePicker, ListFilterItem, ListSection, Table,
  RecordDetailStack, RecordFacts, Select, Tabs, useCompactList } from "@rental-os/platform-admin/ui";
import { OriginalQuote, useWaitlistClient } from "./WaitlistOrderSource";
import { waitlistStatuses as status } from "./WaitlistInsightPanel";
import { WaitlistDelegation } from "./WaitlistDelegation";
import { WaitlistFulfillment } from "./WaitlistFulfillment";
import { WaitlistNoticeAssessment } from "./WaitlistNoticeAssessment";
import { generalMatchReasons, PoolRecoveryBasis } from "./WaitlistInventoryImpact";
import { timeSpanParts } from "./orderListPresentation";
import { RENTAL_PRICING_UNIT_LABELS, WAITLIST_STATUSES, type WaitlistIntent, type WaitlistStaffListQuery, type WaitlistStatus } from "@rental-os/rental-core";
import { isValidTimeZone } from "@rental-os/rental-core/business-day";
import { rentalOrderSessionIdentity, rentalRecordRead, useRentalOrderContext } from "./page-context";
import { detailFulfillmentLabels } from "./orderDetailPresentation";
import { RENTAL_ORDER_PAGES } from "./pages";
import { OrderMoney } from "./OrderDetailSummary";
import { WaitlistBatchPanel, WaitlistNotices, WaitlistStatisticsPanel } from "./WaitlistOperations";
import { waitlistMatchLabels as matches, waitlistOrderState, waitlistReason } from "./waitlist-messages";

const actions: Record<string, string> = { register: "登记", revise: "修订", pause: "暂停", resume: "恢复", cancel: "取消",
  quote: "报价", order: "转单", expire: "到期", convert: "转单", notify: "通知" };
const sources = { personal: "本人登记", delegated: "员工代办", system: "系统" };
const quoteStages = { not_quoted: "本次修订尚未报价", unconsumed: "已报价，尚未用于下单", expired: "方案办理已截止", consumed: "报价已用于下单" };
const keyOf = (wanted: string | null) => wanted && /^[A-Za-z0-9_.:-]{1,191}$/u.test(wanted) ? wanted : undefined;
const waiting = (row: WaitlistIntent) => row.status === "active" && !row.orderId && row.orderState !== "unknown" && row.orderState !== "observed";
function Badge({ value }: { value: WaitlistStatus }) {
  const { t } = useLocale();
  return <DataTableStatus variant="soft" tone={value === "converted" ? "success" : value === "active" ? "info" : "neutral"}>{t(status[value])}</DataTableStatus>;
}

function LatestMatch({ row, at, detailed = false }: { row: WaitlistIntent; at(value: string): string; detailed?: boolean }) {
  const { t } = useLocale();
  // 原样库存与整单匹配各有自己的原观察，缺整单依据时不能借库存状态代填。
  const match = row.lastMatchState === "unknown" || row.lastMatchState === "not_observed" ? undefined : row.lastMatch;
  if (!match) return <span>{t(row.lastMatchState === "not_observed" ? "尚无整单匹配记录" : "整单匹配状态待核")}</span>;
  const complete = t(match.complete ? "本次匹配已查全" : "本次核对及展示范围受限");
  if (!detailed) return <DataTableText primary={t(matches[match.status])}
    secondary={[at(match.observedAt), t("原观察修订") + " " + match.revision, complete].join(" · ")} />;
  return <RecordFacts items={[
    { key: "status", label: t("匹配状态"), value: t(matches[match.status]) },
    { key: "at", label: t("观察时间"), value: at(match.observedAt) },
    { key: "revision", label: t("原观察修订"), value: match.revision },
    { key: "complete", label: t("核对范围"), value: complete },
    { key: "reasons", label: t("原因"), value: match.reasons.map(reason => t(waitlistReason(reason))).join(" · ") || "—", wide: true }
  ]} />;
}

export function RentalWaitlistPage() {
  const context = useRentalOrderContext();
  const { intentId } = useParams<{ intentId: string }>();
  const [params] = useSearchParams();
  const { t } = useLocale();
  const customerId = keyOf(params.get("customerId"));
  const scope = rentalOrderSessionIdentity(context.session, context.runtime.currentSessionEpoch());
  if (params.has("customerId") && (!customerId || params.getAll("customerId").length !== 1))
    return <CorePage title={t("缺货候补")}><Alert type="warning" title={t("候补范围已变化")} /></CorePage>;
  return <Directory key={JSON.stringify([scope, intentId, customerId])} scope={scope} intentId={intentId} customerId={customerId} />;
}

function Directory({ scope, intentId, customerId }: { scope: string; intentId?: string; customerId?: string }) {
  const { t, locale } = useLocale(), host = useCorePageHost();
  const { api, session, getSession, runtime, navigation } = useRentalOrderContext();
  const [params, setParams] = useSearchParams();
  const [historyPage, setHistoryPage] = useState(1);
  const [expandedQuote, setExpandedQuote] = useState<string>();
  const can = (action: string) => session.authenticated && session.sessionVerified && session.hasPermission("rental-core:waitlist:" + action)
    && host.canAccess("rental", [{ resource: "waitlist", action }]);
  const canNotify = can("notify") && session.hasPermission("system:integration:manage") && session.user?.locationScope?.mode === "all"
    && (session.user.dataScope === "all" || session.user.dataScope === "store");
  const canAnalyze = can("analyze") && session.hasPermission("rental-os:order:view");
  const requested = customerId ? null : params.get("view");
  const tab = requested === "notify" && canNotify || requested === "statistics" && canAnalyze ? requested : "list";
  const setTab = (value: string) => {
    const next = new URLSearchParams(params);
    if (value === "list") next.delete("view");
    else next.set("view", value);
    setParams(next, { replace: true });
  };
  const client = useWaitlistClient();
  const statusFilter = WAITLIST_STATUSES.find(key => key === params.get("status"));
  const reason = Object.keys(matches).find(key => key === params.get("reason")) as WaitlistStaffListQuery["reason"];
  const page = Math.max(1, Math.min(100000, Number.parseInt(params.get("page") || "1", 10) || 1));
  const limit = Math.max(1, Math.min(50, Number.parseInt(params.get("size") || "20", 10) || 20));
  const from = params.get("from"), before = params.get("before");
  const dates = from && before && Date.parse(from) < Date.parse(before) ? { from, before } : undefined;
  const filters: WaitlistStaffListQuery = { page, pageSize: limit, customerId, status: statusFilter, reason, ...dates,
    itemGroupId: keyOf(params.get("itemGroupId")), locationId: keyOf(params.get("locationId")) };
  const change = (values: Record<string, string | undefined>) => {
    const next = new URLSearchParams(params);
    next.delete("page");
    for (const [key, value] of Object.entries(values)) value ? next.set(key, value) : next.delete(key);
    setParams(next, { replace: true });
  };
  const go = (id?: string) => {
    const page = id ? RENTAL_ORDER_PAGES.waitlistDetail : RENTAL_ORDER_PAGES.waitlist;
    if (!currentRead() || !host.canAccess("rental", page.permissions)) return;
    const path = resolveCorePageLocation(host.pages, { coreId: "rental", pageId: page.id, params: id ? { intentId: id } : {} });
    host.navigate(params.size ? path + "?" + params.toString() : path);
  };
  const prefix = ["rental-core", "waitlist", scope];
  const currentRead = () => {
    const current = getSession();
    return current.authenticated && current.sessionVerified && scope === rentalOrderSessionIdentity(current, runtime.currentSessionEpoch())
      && current.hasPermission("rental-core:waitlist:view") && current.hasPermission("rental-os:member:view")
      && host.canAccess("rental", RENTAL_ORDER_PAGES.waitlist.permissions);
  };
  const mayRead = currentRead();
  const catalog = ["rental-core:catalog:view", "rental-core:catalog:manage", "rental-os:order:view", "rental-os:order:create"]
    .some(permission => session.hasPermission(permission));
  const itemQuery = useQuery({ ...rentalRecordRead, queryKey: [...prefix, "items"],
    enabled: mayRead && catalog, queryFn: ({ signal }) => api.itemGroups({ signal }) });
  const placeQuery = useQuery({ ...rentalRecordRead, queryKey: [...prefix, "locations"],
    enabled: mayRead && session.hasPermission("rental-os:station:view"), queryFn: ({ signal }) => api.locations({ signal }) });
  const locations = mayRead && session.hasPermission("rental-os:station:view") && placeQuery.isSuccess && !placeQuery.isPlaceholderData ? placeQuery.data : [];
  const products = mayRead && catalog && itemQuery.isSuccess && !itemQuery.isPlaceholderData ? itemQuery.data : [];
  const places = locations.map(row => ({ value: row.id, label: row.name }));
  const items = products.map(row => ({ value: row.id, label: row.name + " · " + (row.code?.trim() || row.id) }));
  const place = (id: string) => places.find(place => place.value === id)?.label ?? id;
  const product = (id: string) => items.find(item => item.value === id)?.label ?? t("商品资料待核") + " · " + id;
  const date = (row: WaitlistIntent, value: string) => {
    const { timeZone } = row.fields.demand;
    if (!isValidTimeZone(timeZone) || !Number.isFinite(Date.parse(value))) return t("待核实");
    return new Intl.DateTimeFormat(locale, { timeZone, dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
  };
  const goods = (row: WaitlistIntent) => row.fields.demand.lines.map(line => product(line.itemGroupId) + " × " + line.quantity).join("、");
  const elapsed = (row: WaitlistIntent, readAt: number) => {
    if (!waiting(row)) return "—";
    const minutes = (readAt - Date.parse(row.queuedAt)) / 60_000;
    if (!Number.isFinite(minutes) || minutes < 0 || readAt >= Date.parse(row.expiresAt)) return t("待核实");
    return timeSpanParts(minutes).map(part => part.value + " " + t(part.unit)).join(" ") || t("不足 1 分钟");
  };
  const where = ({ fields: { demand } }: WaitlistIntent) => place(demand.fulfillmentLocationId) + " → " + place(demand.returnLocationId ?? demand.fulfillmentLocationId);
  const listKey = [...prefix, "list", filters];
  const list = useQuery({ ...rentalRecordRead, queryKey: listKey, enabled: mayRead && !intentId && tab === "list",
    queryFn: async ({ signal }) => {
      const result = await client.list(filters);
      if (signal.aborted || !currentRead()) throw new Error(t("候补范围已变化"));
      if (customerId && result.items.some(row => row.customerId !== customerId)) throw new Error(t("候补范围已变化"));
      if (result.page !== page || result.pageSize !== limit) throw new Error(t("候补分页已变化，请刷新"));
      return { rows: result.items, total: result.total };
    } });
  const read = useQuery({ ...rentalRecordRead, queryKey: [...prefix, "detail", intentId, historyPage, customerId], enabled: mayRead && !!intentId,
    queryFn: async ({ signal }) => {
      if (!intentId || !keyOf(intentId)) throw new Error(t("候补编号无效"));
      const item = await client.detail(intentId, { page: historyPage, pageSize: 10 });
      if (signal.aborted || !currentRead()) throw new Error(t("候补范围已变化"));
      if (customerId && item.customerId !== customerId) throw new Error(t("候补范围已变化"));
      if (item.intentId !== intentId) throw new Error(t("候补编号无效"));
      if (item.page !== historyPage || item.pageSize !== 10) throw new Error(t("候补分页已变化，请刷新"));
      return item;
    } });
  const row = read.isSuccess && !read.isPlaceholderData && read.fetchStatus === "idle" ? read.data : undefined;
  const [quoteNow, setQuoteNow] = useState(Date.now);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      clearTimeout(timer);
      const now = Date.now();
      setQuoteNow(now);
      const quote = row?.quoteStage === "unconsumed" ? Date.parse(row.selectionExpiresAt ?? row.quoteExpiresAt ?? "") : NaN;
      const intent = row && (row.status === "active" || row.status === "paused") ? Date.parse(row.expiresAt) : NaN;
      const next = Math.min(...[quote, intent].filter(at => at > now));
      if (Number.isFinite(next)) timer = setTimeout(check, Math.min(next - now, 2147483647));
    };
    check();
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => { clearTimeout(timer); window.removeEventListener("focus", check); document.removeEventListener("visibilitychange", check); };
  }, [row]);
  const demand = row?.fields.demand, last = row?.lastObservation;
  const mayReadOrder = () => currentRead() && getSession().hasPermission("rental-os:order:view")
    && host.canAccess("rental", RENTAL_ORDER_PAGES.orderDetail.permissions);
  const orderId = row?.orderState !== "unknown" && row?.orderId && mayReadOrder() ? keyOf(row.orderId) : undefined;
  let quoteStage = mayReadOrder() && row ? (row.quoteStage ? quoteStages[row.quoteStage] : "报价阶段待核实") : undefined;
  const quoteEnd = Date.parse(row?.quoteExpiresAt ?? ""), deadline = Date.parse(row?.selectionExpiresAt ?? row?.quoteExpiresAt ?? "");
  if (quoteStage && row?.orderState === "unknown") quoteStage = "报价阶段待核实";
  else if (quoteStage && row?.quoteStage === "unconsumed")
    quoteStage = !Number.isFinite(quoteEnd) || !Number.isFinite(deadline) || deadline > quoteEnd
      ? "报价阶段待核实" : deadline <= quoteNow ? quoteStages.expired : quoteStages.unconsumed;
  const quoteId = row?.orderState !== "unknown" && quoteStage && row?.quoteExpiresAt && row.quoteId ? keyOf(row.quoteId) : undefined;
  const delegated = <WaitlistDelegation scope={scope} client={client} row={row} detail={!!intentId} go={go} customerFilter={customerId}
    canManage={can("manage")}
    items={products.filter(item => item.status === "enabled").map(item => ({ label: product(item.id), value: item.id }))}
    places={locations.filter(item => item.status === "enabled")} />;
  const { compact, toggle } = useCompactList();
  const affectedLines = (pool: NonNullable<typeof last>["shortages"][number]) => pool.lineIds?.length
    ? pool.lineIds.join(" · ") : demand?.lines.length === 1 && demand.lines[0].lineId === pool.lineId ? pool.lineId : t("待核实");
  const specifications = (line: WaitlistIntent["fields"]["demand"]["lines"][number]) => Object.entries(line.requirements ?? {})
    .map(pair => pair.join(" · ")).join("、") || "—";
  const parentLine = (id: string) => {
    const lines = demand?.lines ?? [], matches = lines.filter(line => line.lineId === id);
    if (matches.length !== 1) return t("行归属待核实") + " · " + id;
    return t("第 {count} 行", { count: lines.indexOf(matches[0]) + 1 }) + " · " + product(matches[0].itemGroupId) + " · " + id;
  };
  if (!mayRead) return <CorePage title={t("缺货候补")}><Alert type="warning" title={t("候补读取受限")} /></CorePage>;
  if (intentId) return <CorePage title={t("候补详情")} summary={row?.intentId} actions={[
    { id: "list", kind: "open", label: { default: t(tab === "statistics" ? "返回转化统计" : tab === "notify" ? "返回到货通知" : "返回候补清单") },
      slot: "navigation", open: () => go() },
    { id: "reload", kind: "command", label: { default: t("刷新") }, disabled: read.isFetching, execute: () => read.refetch({ throwOnError: true }) }
  ]}>
    {delegated}
    <QueryState loading={read.isPending || read.isFetching} error={read.error} onRetry={() => read.refetch({ throwOnError: true })}>
      {row && demand && <RecordDetailStack>
        {(row.status === "active" || row.status === "paused") && Date.parse(row.expiresAt) <= quoteNow &&
          <Alert type="warning" title={t("候补已到截止时间，请刷新原候补。")} />}
        {orderId && row.associationPending && <Alert type="warning" title={t("订单已成立，候补关联待补齐")}
          description={t("请核对原订单和原操作，刷新后查看关联进度。")} />}
        <ListSection title={t("候补条件")} extra={<>{toggle}<Badge value={row.status} /></>}>
          <RecordFacts items={[
            { key: "created", label: t("登记时间"), value: date(row, row.createdAt) },
            { key: "customer", label: t("客户编号"), value: row.customerId ?? "—" },
            { key: "source", label: t("来源"), value: t(sources[row.source]) }, { key: "rev", label: t("修订"), value: row.revision },
            { key: "orderState", label: t("原单核对"), value: t(waitlistOrderState(row.orderState)) },
            { key: "queue", label: t("入队时间"), value: date(row, row.queuedAt) }, { key: "until", label: t("候补截止"), value: date(row, row.expiresAt) },
            ...(waiting(row) ? [{ key: "elapsed", label: t("入队至读取"), value: elapsed(row, read.dataUpdatedAt) }] : []),
            { key: "zone", label: t("时区"), value: demand.timeZone },
            { key: "range", label: t("租期"), value: date(row, demand.startAt) + " — " + date(row, demand.endAt) },
            { key: "window", label: t("可接受起租范围"), value: date(row, demand.earliestStartAt ?? demand.startAt) + " — " + date(row, demand.latestStartAt ?? demand.startAt) },
            { key: "locations", label: t("取还地点"), value: where(row) }, { key: "method", label: t("履约方式"), value: t(detailFulfillmentLabels[demand.fulfillmentMode]) },
            { key: "other", label: t("允许的其他地点"), value: demand.alternativeLocations?.map(p => place(p.fulfillmentLocationId) + " → " + place(p.returnLocationId ?? p.fulfillmentLocationId) + " · " + t(detailFulfillmentLabels[p.fulfillmentMode])).join("、") || "—" },
            { key: "budget", label: t("偏好预算"), value: demand.budget ? <OrderMoney value={demand.budget.amount} currency={demand.budget.currency} /> : "—" },
            { key: "notice", label: t("短信提醒"), value: t(row.fields.consent?.sms ? "已同意" : "未开启") },
            ...(row.fields.consent?.sms && row.fields.consent.intervalHours ? [{ key: "interval", label: t("客户提醒间隔（小时）"), value: row.fields.consent.intervalHours }] : []),
            ...(quoteStage ? [{ key: "quoteStage", label: t("报价阶段"), value: t(quoteStage) }] : []),
            ...(quoteId ? [{ key: "quote", label: t("报价单"), value: <>{quoteId} <Button type="link" aria-expanded={expandedQuote === quoteId}
              onClick={() => { if (mayReadOrder()) setExpandedQuote(expandedQuote === quoteId ? undefined : quoteId); }}>
              {t(expandedQuote === quoteId ? "收起原报价" : "查看原报价")}</Button></> }] : []),
            ...(row.orderState !== "unknown" && quoteStage && row.quoteExpiresAt ? [{ key: "quoteExpires", label: t("报价有效至"), value: date(row, row.quoteExpiresAt) }] : []),
            ...(row.orderState !== "unknown" && quoteStage && row.selectionExpiresAt ? [{ key: "selectionExpires", label: t("方案办理截止"), value: date(row, row.selectionExpiresAt) }] : []),
            ...(orderId ? [{ key: "order", label: t("关联订单"), wide: true, value: <>{compact && <div>{orderId}</div>}
              <Button onClick={() => { if (mayReadOrder()) navigation.openOrder(orderId); }}>{compact ? t("查看原订单") : orderId}</Button></> }] : [])
          ]} />
          {row.orderState === "unknown" && <Alert type="warning" title={t("原单依据缺失或当前不可见，请核对原操作。")} />}
          {row.orderState === "not_observed" && <p>{t("继续办理前，请沿原号核对已提交操作及原单结果。")}</p>}
          <Table rowKey="lineId" dataSource={demand.lines} pagination={false} scroll={{ x: "max-content" }}
            compactRow={compact ? line => <RecordFacts items={[
              { key: "item", label: t("商品"), value: product(line.itemGroupId) }, { key: "quantity", label: t("数量"), value: line.quantity },
              { key: "id", label: t("需求行"), value: line.lineId, wide: true },
              ...(line.parentLineId ? [{ key: "parent", label: t("附件所属行"), value: parentLine(line.parentLineId), wide: true }] : []),
              ...(line.pricingGroupId ? [{ key: "group", label: t("租赁选项"), value: line.pricingGroupId, wide: true }] : []),
              { key: "price", label: t("计价单位"), value: line.pricingUnit ? t(RENTAL_PRICING_UNIT_LABELS[line.pricingUnit]) : t("自动") },
              { key: "usage", label: t("使用量"), value: line.usageQuantity },
              { key: "spec", label: t("必要规格"), value: specifications(line), wide: true },
              { key: "alternative", label: t("可接受替代"), value: line.alternativeItemGroupIds?.map(product).join("、") || t("仅原型号"), wide: true }
            ]} /> : undefined} columns={[
            { title: t("需求行"), dataIndex: "lineId" }, { title: t("商品"), render: (_, line) => product(line.itemGroupId) },
            { title: t("数量"), dataIndex: "quantity" }, { title: t("附件所属行"), render: (_, line) => line.parentLineId ? parentLine(line.parentLineId) : "—" },
            { title: t("租赁选项"), render: (_, line) => line.pricingGroupId ?? "—" },
            { title: t("计价单位"), render: (_, line) => line.pricingUnit ? t(RENTAL_PRICING_UNIT_LABELS[line.pricingUnit]) : t("自动") },
            { title: t("使用量"), render: (_, line) => line.usageQuantity ?? "—" },
            { title: t("必要规格"), render: (_, line) => specifications(line) },
            { title: t("可接受替代"), render: (_, line) => line.alternativeItemGroupIds?.map(product).join("、") || t("仅原型号") }
          ]} />
          {demand.services?.map((service, index) => <p key={index}>{t("增值服务")} · {service.serviceId} × {service.quantity}
            {service.serviceLocationId && " · " + place(service.serviceLocationId)}
            {service.scheduledStartAt && service.scheduledEndAt && " · " + date(row, service.scheduledStartAt) + " — " + date(row, service.scheduledEndAt)}
          </p>)}
        </ListSection>
        {orderId && <WaitlistFulfillment client={client} detail={row} intentId={row.intentId} orderId={orderId} quoteId={quoteId}
          scope={scope} product={product} place={place} allowed={mayReadOrder} compact={compact} />}
        {quoteId && quoteId === expandedQuote && <OriginalQuote row={row} scope={scope} allowed={mayReadOrder}
          date={value => date(row, value)} timeZone={demand.timeZone} product={product} place={place} />}
        <ListSection title={t("最近整单匹配")}><LatestMatch row={row} at={value => date(row, value)} detailed /></ListSection>
        <ListSection title={t("匹配后为何未通知")}>
          <WaitlistNoticeAssessment row={row} at={value => date(row, value)} detailed compact={compact} />
        </ListSection>
        <ListSection title={t("最近原样库存观察")}>
          {last ? <><p>{[date(row, last.observedAt), ...generalMatchReasons(last).map(reason => t(waitlistReason(reason)))].join(" · ")}</p>
            {!last.shortages.length && <p className="muted">{t("本次原样观察未列缺件，当前整单可租性和资格仍须重新核对。")}</p>}
            {last.shortages.length > 0 && <Table rowKey={(shortage) => JSON.stringify([shortage.lineId, shortage.itemGroupId, shortage.reason])}
              dataSource={last.shortages} scroll={{ x: "max-content" }} pagination={false}
              compactRow={compact ? pool => <RecordFacts items={[
                { key: "goods", label: t("缺件商品"), value: product(pool.itemGroupId) },
                { key: "missing", label: t("整池缺量"), value: pool.missingQuantity ?? t("待核实") },
                { key: "lines", label: t("涉及需求行"), value: affectedLines(pool), wide: true },
                { key: "reason", label: t("原因"), value: t(pool.reason), wide: true },
                { key: "basis", label: t("预计恢复依据"), value: <PoolRecoveryBasis pool={pool} />, wide: true }
              ]} /> : undefined} columns={[
                { title: t("涉及需求行"), render: (_, pool) => affectedLines(pool) },
                { title: t("缺件商品"), render: (_, line) => product(line.itemGroupId) },
                { title: t("整池缺量"), render: (_, line) => line.missingQuantity ?? t("待核实") },
                { title: t("原因"), render: (_, line) => t(line.reason) },
                { title: t("预计恢复依据"), render: (_, pool) => <PoolRecoveryBasis pool={pool} /> }
              ]} />}
          </> : <p>{t("尚无原样库存观察")}</p>}
        </ListSection>
        <ListSection title={t("通知履历")}><WaitlistNotices compact={compact} rows={row.opportunities}
          currentRevision={row.revision} at={value => date(row, value)} /></ListSection>
        <ListSection title={t("修订履历")}><Table rowKey="revision" dataSource={row.history} pagination={false} scroll={{ x: "max-content" }}
          compactRow={compact ? entry => <RecordFacts items={[
            { key: "revision", label: t("修订"), value: entry.revision }, { key: "source", label: t("来源"), value: t(sources[entry.source]) },
            { key: "action", label: t("动作"), value: t(actions[entry.action] ?? entry.action) },
            { key: "time", label: t("办理时间"), value: date(row, entry.occurredAt) },
            { key: "queued", label: t("原入队时间"), value: entry.queuedAt ? date(row, entry.queuedAt) : t("待核实") }
          ]} /> : undefined} columns={[
          { title: t("修订"), dataIndex: "revision" }, { title: t("来源"), render: (_, entry) => t(sources[entry.source]) },
          { title: t("动作"), render: (_, entry) => t(actions[entry.action] ?? entry.action) },
          { title: t("办理时间"), render: (_, entry) => date(row, entry.occurredAt) },
          { title: t("原入队时间"), render: (_, entry) => entry.queuedAt ? date(row, entry.queuedAt) : t("待核实") }
        ]} /></ListSection>
        {(historyPage > 1 || row.moreOpportunities || row.moreHistory) && <div>
          <Button disabled={historyPage === 1} onClick={() => setHistoryPage(historyPage - 1)}>{t("上一页")}</Button>
          <span aria-live="polite"> {t("履历页")} {historyPage} </span>
          <Button disabled={historyPage >= 100000 || !(row.moreOpportunities || row.moreHistory)} onClick={() => setHistoryPage(historyPage + 1)}>{t("下一页")}</Button>
        </div>}
      </RecordDetailStack>}
    </QueryState>
  </CorePage>;
  const data = list.isSuccess && !list.isPlaceholderData && list.fetchStatus === "idle" ? list.data : undefined;
  const open = (row: WaitlistIntent) => { if (data?.rows.includes(row)) go(row.intentId); };
  const queue = <CoreList<WaitlistIntent> rowKey="intentId" queryKey={listKey} query={{ ...list, data }} toolbarAction={toggle}
    pagination={{ offset: (page - 1) * limit, limit, onChange: (offset, size) => change({ page: String(Math.floor(offset / size) + 1), size: String(Math.min(size, 50)) }) }}
    controls={<>
      <ListFilterItem><Select aria-label={t("候补状态")} allowClear placeholder={t("候补状态")} value={statusFilter}
        options={WAITLIST_STATUSES.map(value => ({ value, label: t(status[value]) }))} onChange={status => change({ status })} /></ListFilterItem>
      <ListFilterItem><Select aria-label={t("匹配状态")} allowClear placeholder={t("匹配状态")} value={reason}
        options={Object.entries(matches).map(([value, label]) => ({ value, label: t(label) }))} onChange={reason => change({ reason })} /></ListFilterItem>
      <ListFilterItem><Select aria-label={t("地点")} allowClear showSearch placeholder={t("全部地点")} value={filters.locationId}
        options={places} onChange={locationId => change({ locationId })} /></ListFilterItem>
      <ListFilterItem><Select aria-label={t("商品")} allowClear showSearch placeholder={t("全部商品")} value={filters.itemGroupId}
        options={items} onChange={itemGroupId => change({ itemGroupId })} /></ListFilterItem>
      <ListFilterItem width="dateRange" label={t("租期")} active={!!dates}><DatePicker.RangePicker showTime
        value={dates ? [dayjs(dates.from), dayjs(dates.before)] : null} onChange={range => change({ from: range?.[0]?.toISOString(), before: range?.[1]?.toISOString() })} /></ListFilterItem>
      <Button onClick={() => setParams(customerId ? { customerId } : {}, { replace: true })}>{t("清除筛选")}</Button>
    </>}
    compactRow={compact ? row => <RecordFacts items={[
      { key: "goods", label: t("商品"), value: goods(row) }, { key: "status", label: t("候补状态"), value: <Badge value={row.status} /> },
      { key: "orderState", label: t("原单核对"), value: t(waitlistOrderState(row.orderState)) },
      { key: "period", label: t("原候补租期"), value: date(row, row.fields.demand.startAt) + " — " + date(row, row.fields.demand.endAt) + " · " + row.fields.demand.timeZone, wide: true },
      { key: "match", label: t("最近整单匹配"), value: <LatestMatch row={row} at={value => date(row, value)} /> },
      { key: "notice", label: t("通知依据"), value: <WaitlistNoticeAssessment row={row} at={value => date(row, value)} />, wide: true },
      { key: "queued", label: t("入队时间"), value: date(row, row.queuedAt) },
      ...(waiting(row) ? [{ key: "elapsed", label: t("入队至读取"), value: elapsed(row, list.dataUpdatedAt) }] : []),
      { key: "place", label: t("取还地点"), value: where(row) }, { key: "expires", label: t("候补截止"), value: date(row, row.expiresAt) },
      { key: "id", label: t("候补编号"), value: row.intentId, wide: true },
      { key: "details", label: t("操作"), value: <Button onClick={() => open(row)}>{t("查看详情")}</Button> }
    ]} /> : undefined}
    columns={[
      { title: t("候补清单"), render: (_, row) => <DataTableText primary={goods(row)} secondary={row.intentId} /> },
      { title: t("取还地点"), render: (_, row) => where(row) },
      { title: t("租期"), render: (_, row) => <DataTableText primary={date(row, row.fields.demand.startAt)} secondary={date(row, row.fields.demand.endAt) + " · " + row.fields.demand.timeZone} /> },
      { title: t("候补状态"), render: (_, row) => <DataTableText primary={<Badge value={row.status} />} secondary={t(waitlistOrderState(row.orderState))} /> },
      { title: t("入队时间"), render: (_, row) => <DataTableText primary={date(row, row.queuedAt)}
        secondary={waiting(row) ? t("入队至读取") + " · " + elapsed(row, list.dataUpdatedAt) : undefined} /> },
      { title: t("候补截止"), render: (_, row) => date(row, row.expiresAt) },
      { title: t("最近整单匹配"), render: (_, row) => <LatestMatch row={row} at={value => date(row, value)} /> },
      { title: t("通知依据"), render: (_, row) => <WaitlistNoticeAssessment row={row} at={value => date(row, value)} /> },
      { title: t("操作"), render: (_, row) => <Button onClick={() => open(row)}>{t("查看详情")}</Button> }
    ]} />;
  if (customerId) return <CorePage title={t("候补清单")} summary={t("客户编号") + " · " + customerId} actions={[
    { id: "all", kind: "open", label: { default: t("查看全部候补") }, slot: "navigation", open: () => setParams({}) }
  ]}>
    {data && delegated}
    {queue}
  </CorePage>;
  return <CorePage title={t("缺货候补")}>
    {tab === "list" && delegated}
    <Tabs activeKey={tab} onChange={setTab} items={[
      { key: "list", label: t("候补清单"), children: queue },
      ...(canNotify ? [{ key: "notify", label: t("到货通知"), children: tab === "notify" && <WaitlistBatchPanel client={client} scope={scope}
        places={locations.filter(row => row.status === "enabled").map(row => ({ value: row.id, label: row.name }))} open={go} /> }] : []),
      ...(canAnalyze ? [{ key: "statistics", label: t("转化统计"), children: tab === "statistics" &&
        <WaitlistStatisticsPanel client={client} scope={scope} places={places} items={items} open={go} /> }] : [])
    ]} />
  </CorePage>;
}
