/** 个人服务内按原清单查货、管理提醒与委托。候选不锁货，每次成交须重读本人原报价。 */
import type { ClientCatalogResponse, RentalQuoteSnapshotV1 } from "@rental-os/shared";
import type { WaitlistDetail, WaitlistReceipt, WaitlistSearch, WaitlistMatch, WaitlistDemand, WaitlistLine, WaitlistNoticeReason, WaitlistQuoteSelection } from "@rental-os/rental-core/clients/miniprogram";
import { fetchCatalog, fetchQuote } from "../../api/catalog";
import { listAddresses } from "../../api/addresses";
import { fetchOrder } from "../../api/orders";
import { captureWaitlist, waitlist, type Operation } from "../../api/waitlist";
import { serverNow } from "../../core/clock";
import { isDeliveryMode } from "../../core/cart";
import { pricingOptionsFor } from "../../core/catalogStore";
import { currentService, currentSession, principalVersion, sessionEvents } from "../../core/session";
import { ensureServiceForOrder, readPersonalServices, resolveOrderService, verifyOrderService } from "../../core/flow";
import { ApiError } from "../../core/http";
import { newKey } from "../../core/keys";
import { allocationLabel, chargeLabel, fulfillmentLabel } from "../../core/labels";
import { formatMoney } from "../../core/money";
import { presentOrder } from "../../core/status";
import { formatBusinessDateTime, zoneSupported } from "../../core/time";
import { themeBehavior } from "../../core/theme-behavior";
import { back, buildUrl, confirmDialog, navigate, redirect, requireSignIn, ROUTES, toast } from "../../core/ui";
import { asTime, currencies, instant, labels, makeDraft, notices, readFields, repeatItems, seed, serviceClocks, serviceDraft, statuses, type Draft } from "./editor";
import { candidateServicesMatchQuote, compareCandidate, duplicateServiceIds } from "./comparison";
import { cancelledSearchDemand, orderSourceFacts, quoteSelectionFacts, readQuoteSelection } from "./order-source";

type Tap = WechatMiniprogram.TouchEvent;
type PickEvent = WechatMiniprogram.PickerChange;
type Input = WechatMiniprogram.Input;
const idOK = (input: unknown): input is string => typeof input === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,190}$/.test(input);
const quoteStages = { not_quoted: "本次修订尚未报价", unconsumed: "已报价，尚未用于下单", expired: "方案办理已截止", consumed: "报价已用于下单" };
const orderStates = { observed: "原单已核实", not_observed: "本次未观察到可核原单", unknown: "原单状态待核" };
const orderStateText = (state: WaitlistDetail["orderState"]) => state && orderStates[state] || "未提供原单核对状态";
function selectionDeadline(quoteExpiresAt?: string, selectionExpiresAt?: string) {
  const quoteEnd = Date.parse(quoteExpiresAt ?? ""), deadline = selectionExpiresAt ?? quoteExpiresAt;
  const end = Date.parse(deadline ?? "");
  if (Number.isFinite(quoteEnd) && Number.isFinite(end) && end <= quoteEnd) return deadline;
  return undefined;
}
function hasOrderResult(source: WaitlistQuoteSelection) {
  return source.stage === "consumed" || source.stage === "unknown" || !!source.orderId || !!source.associationPending;
}
function changeTarget(detail: WaitlistDetail) {
  return { kind: "intent" as const, id: detail.intentId, revision: detail.revision };
}
function editable(detail: WaitlistDetail) {
  return !detail.orderId && !detail.associationPending && detail.quoteStage !== "consumed" && detail.orderState !== "unknown" && detail.orderState !== "observed"
    && (detail.status === "active" || detail.status === "paused") && Date.parse(detail.expiresAt) > serverNow();
}
function ownsQuote(quote: RentalQuoteSnapshotV1, id: string, expiresAt: string, orderId?: string) {
  const customer = currentSession()?.customer;
  return customer?.customerType === "personal" && quote.id === id && quote.request?.customerType === "personal"
    && quote.request.customerId === customer.customerId && !quote.request.bookingIdentity?.corporateCustomerId
    && Array.isArray(quote.request.lines) && quote.request.lines.length > 0 && !!quote.currency && /^[A-Z]{3}$/.test(quote.currency)
    && Date.parse(quote.expiresAt) === Date.parse(expiresAt) && (quote.consumedOrderId ?? undefined) === orderId
    && (!!orderId || !quote.consumedAt) && [quote.payableAmount, quote.receivableAmount, quote.depositAmount, quote.preAuthAmount].every(Number.isFinite);
}
const plans = { original: "原清单方案", reschedule: "改期方案", location: "其他履约地点", substitute: "替代型号" };
const stockLabels = { satisfied: "库存已满足", blocked: "缺件受阻", unknown: "库存待核" };
function generalReasons({ reasons, shortages }: NonNullable<WaitlistDetail["lastObservation"]>) {
  return reasons.filter(reason => !shortages.some(pool => pool.recoveryReasons?.includes(reason)));
}
function latestMatch(row: Pick<WaitlistDetail, "lastMatch" | "lastMatchState" | "fields">) {
  if (row.lastMatchState === "not_observed") return "最近整单匹配 · 尚无整单匹配记录";
  const match = row.lastMatchState === "unknown" ? undefined : row.lastMatch;
  if (!match) return "最近整单匹配 · 状态待核";
  return ["最近整单匹配", statuses[match.status], formatBusinessDateTime(match.observedAt, row.fields.demand.timeZone),
    "原观察修订 " + match.revision, match.complete ? "本次匹配已查全" : "本次核对及展示范围受限", ...match.reasons].join(" · ");
}
const actions: Record<string, string> = { register: "登记", revise: "修订", pause: "暂停", resume: "恢复", cancel: "取消", expire: "到期", convert: "已转单", order: "已转单" };
const origins = { personal: "本人", delegated: "员工代办", system: "系统" };
const noticeReasons: Record<WaitlistNoticeReason, string> = {
  supply_lost: "整单已无法满足，请重新查货", supply_changed: "可选方案或报价已变化，请重新查货",
  invalid_source: "原提醒来源不一致，请查看本人候补", notice_unavailable: "暂时无法核实原提醒",
  authority_changed: "商户的提醒授权已变化", permission_unavailable: "暂时无法核实提醒权限",
  intent_changed: "候补条件已变化", opportunity_expired: "机会已过期", not_consented: "该次提醒依据为未同意短信",
  channel_unavailable: "短信渠道或模板未就绪", frequency_limited: "该次提醒依据为限频", contact_changed: "联系方式已变化",
  contact_unavailable: "联系方式不可用", channel_failed: "发送失败", delivery_unknown: "送达结果待核"
};
const initial = () => ({
  loading: true, busy: false, error: "", pending: "", mode: "list", zone: "", page: 1, more: false, switchTo: "",
  serviceName: "", serviceIndex: 0, switchingProduct: false, catalogMissing: false, workspaces: [] as Array<{ code: string; name: string }>,
  rows: [] as Array<{ id: string; title: string; status: string; summary: string }>,
  detail: null as WaitlistDetail | null, summary: "", linkedOrder: "", repeatOrder: "", returnToOrder: false, editable: false, deadlineReached: false, repeatable: false, quoteStatus: "", pastQuote: "",
  history: [] as string[], opportunities: [] as Array<{ id: string; text: string; open: boolean }>,
  grants: [] as Array<{ id: string; text: string; active: boolean }>, staff: "", grantPlace: "", grantPlaceIndex: 0, grantTime: { date: "", time: "", original: "" },
  draft: null as Draft | null, products: [] as Array<{ id: string; name: string }>, locations: [] as Array<{ id: string; name: string }>,
  addresses: [] as Array<{ id: string; name: string }>, address: "", addressIndex: 0, needsAddress: false,
  serviceOptions: [] as Array<{ id: string; name: string }>, serviceLabels: [] as Array<{ name: string; location: string; locationIndex: number }>, serviceIssue: "",
  units: [] as string[], usageLabel: "", currencyIndex: 0, fulfillmentModes: [] as string[],
  lines: [] as Array<{ id: string; name: string; quantity: number; parent: string; alternatives: string;
    option: string; pricingIndex: number; unit: string; unitIndex: number; usesAmount: boolean; usage: string; pricing: Array<{ id: string; name: string }>; specs: Array<{ key: string; name: string; active: boolean }> }>,
  places: [] as Array<{ key: string; mode: string; modeIndex: number; pickup: string; pickupIndex: number; back: string; returnIndex: number; pickups: string[]; returns: string[] }>,
  match: "", candidates: [] as Array<{ id: string; label: string; plan: string; comparison: ReturnType<typeof compareCandidate> }>,
  quote: "", quoteReady: false, quoteDeadline: "", quoteComparison: null as ReturnType<typeof compareCandidate> | null,
  canResumeQuote: false, orderRecovery: "", recoveryOrder: "",
  opportunity: "", note: "", pendingOrder: "",
  instantFacts: "", instantQuoteId: "", repeatQuote: false,
  outcome: "", outcomeIntent: "", outcomeGrant: false
});

Page({
  behaviors: [themeBehavior], data: { ...initial(), currencies: ["选择币种", ...currencies] },
  query: {} as Record<string, string>, generation: 0, visible: false, unsubscribe: undefined as (() => void) | undefined,
  owner: undefined as ReturnType<typeof captureWaitlist> | undefined,
  switchingTo: "",
  catalog: undefined as ClientCatalogResponse | undefined,
  observation: undefined as { source: WaitlistSearch; result: WaitlistMatch } | undefined,
  selection: undefined as WaitlistReceipt | undefined,
  instantSelection: undefined as WaitlistQuoteSelection | undefined,
  orderSelection: undefined as WaitlistQuoteSelection | undefined,
  quoteTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  quoteEvidence: "",
  onLoad(query: Record<string, string>) {
    this.query = query;
    this.unsubscribe = sessionEvents.on(event => {
      if (event.type === "refreshed" && this.owner?.current()) return;
      if (event.type === "service-changed" && event.serviceCode === this.switchingTo && this.visible && this.data.busy) {
        // 会话先换发，原清单随后才完成保护检查。这段时间立即撤下旧空间内容。
        this.quoteEvidence = "";
        this.setData({ ...initial(), busy: true });
        return;
      }
      this.invalidate(); this.setData({ ...initial(), loading: false, error: "会话已变化，请重新进入我的候补" });
    });
  },
  onShow() {
    this.visible = true;
    this.onRetryRead();
  },
  onRetryRead() {
    if (!this.visible || this.data.busy) return;
    // 页内切换意向和服务后，原始页面 options 已过时。只带回当前公开定位，重新读取本人原件。
    const { service, intent, fromOrder, opportunityId, opportunity, page, view, item, option, cart, quoteId } = this.query;
    if (!requireSignIn(buildUrl(ROUTES.waitlist, { service, intent, fromOrder, opportunityId: opportunityId ?? opportunity, page, view, item, option, cart, quoteId }))) return;
    void this.load();
  },
  onHide() { this.visible = false; this.invalidate(); this.setData(initial()); },
  onUnload() { this.visible = false; this.unsubscribe?.(); this.invalidate(); },
  invalidate() {
    if (this.quoteTimer !== undefined) clearTimeout(this.quoteTimer);
    this.quoteTimer = undefined;
    this.generation++; this.switchingTo = ""; this.owner = undefined; this.catalog = undefined; this.observation = undefined; this.selection = undefined;
    this.instantSelection = undefined;
    this.orderSelection = undefined;
    this.quoteEvidence = "";
  },
  current(generation: number) { return this.visible && this.generation === generation && !!this.owner?.current(); },
  at(iso: string) { return formatBusinessDateTime(iso, this.data.zone); },
  product(id?: string) { return this.data.products.find(item => item.id === id)?.name ?? (id ? "商品资料待核 · " + id : "待核"); },
  shortage(pool: WaitlistMatch["shortages"][number], lines?: Pick<WaitlistLine, "lineId" | "itemGroupId">[]) {
    const ids = pool.lineIds?.length ? pool.lineIds : lines?.length === 1 && lines[0].lineId === pool.lineId ? [pool.lineId] : [];
    const affected = (lines ?? []).flatMap((line, index) => ids.includes(line.lineId)
      ? ["第 " + (index + 1) + " 行 · " + this.product(line.itemGroupId)] : []);
    const references = ids.length > 0 && new Set(ids).size === ids.length && affected.length === ids.length
      ? affected.join("、") : "待核实";
    const basis = pool.recoveryReasons?.length ? "查货时 · " + pool.recoveryReasons.join(" · ") : "缺少预计恢复依据";
    return [this.product(pool.itemGroupId), "整池缺量 " + (pool.missingQuantity ?? "待核"), pool.reason, "涉及原清单行 " + references, basis].join(" · ");
  },
  place(id: string) { return this.data.locations.find(item => item.id === id)?.name ?? id; },
  plan(demand: WaitlistDemand | RentalQuoteSnapshotV1["request"] | WaitlistMatch["candidates"][number]["request"]) {
    return [demand.lines.map(line => [this.product(line.itemGroupId) + " × " + line.quantity,
      ("pricingGroupName" in line && line.pricingGroupName) || this.catalog?.pricingGroups.find(group => group.id === line.pricingGroupId)?.name || line.pricingGroupId,
      line.usageQuantity, this.catalog?.pricingUnits.find(unit => unit.code === line.pricingUnit)?.label ?? line.pricingUnit
    ].filter(value => value != null).join(" ")).join("、"),
      this.at(demand.startAt) + " 至 " + this.at(demand.endAt), fulfillmentLabel(demand.fulfillmentMode),
      this.place(demand.fulfillmentLocationId) + " → " + this.place(demand.returnLocationId ?? demand.fulfillmentLocationId),
      ...(demand.services ?? []).map(row => [(this.catalog?.services.find(s => s.id === row.serviceId)?.name ?? row.serviceId) + " × " + row.quantity,
        row.serviceLocationId && this.place(row.serviceLocationId), row.scheduledStartAt && row.scheduledEndAt &&
          this.at(row.scheduledStartAt) + " 至 " + this.at(row.scheduledEndAt)].filter(Boolean).join(" · "))].join(" · ");
  },
  async load() {
    this.invalidate(); this.setData(initial());
    const generation = this.generation;
    try {
      this.owner = captureWaitlist();
      const { intent, view, fromOrder, quoteId } = this.query;
      const repeatingOrder = view === "again" && !intent && !!fromOrder;
      const opportunity = this.query.opportunityId ?? this.query.opportunity;
      const page = Math.max(1, Math.min(100000, Number.parseInt(this.query.page, 10) || 1));
      if (intent && !idOK(intent)) throw new Error("候补编号无效");
      if (fromOrder && (!intent && !repeatingOrder || !idOK(fromOrder))
        || repeatingOrder && (opportunity || this.query.item || this.query.cart)) throw new Error("请从本人订单重新进入候补");
      if ((quoteId !== undefined || view === "quote") && (!idOK(quoteId) || !["quote", "new"].includes(view)
        || intent || fromOrder || opportunity || this.query.item || this.query.cart || this.query.option))
        throw new Error("请从本人的原报价重新进入");
      const owner = currentSession()!;
      if (this.query.service && this.query.service !== owner.serviceCode) {
        // 异空间的商品只能作为公开选择。购物车及其客户信息不经链接跨空间带入。
        const item = this.query.item;
        const productLink = item && idOK(item) && !intent && !opportunity && !view && (!this.query.option || idOK(this.query.option));
        const originalLink = !item && (intent || idOK(opportunity ?? "") || repeatingOrder || quoteId);
        // 登录可能选回默认服务。仅恢复当前页的公开定位，目标服务的清单和委托换发后重新读取。
        const sectionLink = !item && !this.query.option && !intent && !opportunity && (!view || ["list", "new", "grants"].includes(view));
        if (!idOK(this.query.service) || this.query.cart || !(productLink || originalLink || sectionLink))
          throw new Error("当前服务已变化，请从本人清单重新进入");
        const service = await resolveOrderService(this.query.service);
        if (!this.current(generation)) return;
        if (!service) throw new Error("已刷新服务列表，当前账号暂时无法进入该服务");
        this.setData({ mode: "switch", switchTo: service.name, switchingProduct: !!productLink, workspaces: [service] });
        return;
      }
      const bound = await verifyOrderService(owner.serviceCode);
      if (!this.current(generation)) return;
      if (!bound) throw new Error("暂时无法核实候补所属服务，请重新登录");
      const pending = this.owner.pending()?.operationId ?? "";
      this.showServices(owner.services.map(row => ({ code: row.code, name: row.name || row.code })));
      this.setData({ pending, opportunity: idOK(opportunity ?? "") ? opportunity : "", instantQuoteId: quoteId ?? "" });
      // 已绑定的服务可能停止发布。只在目录缺失时独立读取本人授权的原件，不能用其他服务的目录补齐。
      const catalog = await fetchCatalog().catch(error => {
        if (error instanceof ApiError && error.status === 404) return undefined;
        throw error;
      });
      if (!this.current(generation)) return;
      if (catalog && (catalog.tenantCode !== owner.tenantCode || catalog.workspace.workspaceCode !== owner.serviceCode || !zoneSupported(catalog.timeZone)))
        throw new Error("目录或营业时区暂时无法核对");
      this.catalog = catalog;
      // 原生选择器的 0 保留为空项，实际值按原标识回显。
      if (!catalog) this.setData({ catalogMissing: true });
      else this.setData({ zone: catalog.timeZone, products: [{ id: "", name: "选择商品" }, ...catalog.items.map(({ id, name, code }) => ({ id, name: name + " · " + (code?.trim() || id) }))],
        units: ["自动", ...catalog.pricingUnits.map(unit => unit.label)], usageLabel: catalog.terminology.usageMetricLabel || "使用量",
        serviceOptions: [{ id: "", name: "选择增值服务" }, ...catalog.services.filter(row => row.enabled).map(({ id, name }) => ({ id, name: name + " · " + id }))],
        locations: [{ id: "", name: "选择地点" }, ...catalog.locations.map(({ id, name }) => ({ id, name }))] });
      if (quoteId) {
        const source = await readQuoteSelection(quoteId);
        if (!this.current(generation)) return;
        if (!source || source.source !== "instant" || source.quote.quoteId !== quoteId || !zoneSupported(source.demand.timeZone))
          throw new Error("本人原选择暂不可核，请查看原记录");
        if (source.stage === "consumed" && idOK(source.orderId)) {
          redirect(buildUrl(ROUTES.order, { id: source.orderId, service: owner.serviceCode }));
          return;
        }
        if (view === "new") {
          if (!catalog || !["unconsumed", "expired"].includes(source.stage) || source.orderId || source.associationPending || this.owner.pending())
            throw new Error("请先核对原建单结果，当前选择暂不能用于新清单");
          this.setData({ instantQuoteId: quoteId, note: "已从本人原选择带回商品。请重新选择租期、地点、可接受的替代与提醒同意。" });
          await this.edit(makeDraft(catalog, repeatItems(source.demand)));
          return;
        }
        this.instantSelection = source;
        this.setData({ mode: "instant", zone: source.demand.timeZone, instantQuoteId: quoteId,
          instantFacts: quoteSelectionFacts(source, id => this.product(id), id => this.place(id))
            + (source.orderOperationId ? "\n原建单操作号 · " + source.orderOperationId : ""),
          repeatQuote: ["unconsumed", "expired"].includes(source.stage) && !source.orderId && !source.associationPending,
          note: source.stage === "unknown" || source.associationPending
            ? "原建单结果待核，请先核对原操作。" : "请核对原选择，重新找货需由本人确认。" });
        if (hasOrderResult(source)) await this.recoverSelectionOrder(generation, source);
        else if (source.stage === "unconsumed" && !this.owner.pending()) await this.resumeSelectedQuote(generation, source);
      } else if (view === "grants") {
        const grants = await waitlist.delegations({ page, pageSize: 10 });
        if (!this.current(generation)) return;
        this.setData({ mode: "grants", page, more: grants.length === 10, grants: grants.map(row => ({ id: row.delegationId, active: row.state === "active",
          text: [row.employeeId, this.place(row.locationId), catalog ? this.at(row.expiresAt) : row.expiresAt,
            { active: "有效", revoked: "已撤销", expired: "已到期" }[row.state]].join(" · ") })) });
      } else if (repeatingOrder && fromOrder) {
        if (!catalog) throw new Error("请在目录恢复后重新选择商品");
        const [order, source] = await Promise.all([fetchOrder(fromOrder), waitlist.orderSource(fromOrder)]);
        if (!this.current(generation)) return;
        const demand = order.id === fromOrder && cancelledSearchDemand(source, order);
        if (!demand) throw new Error("暂时无法核对已撤原订单的原始清单，请返回我的订单核对");
        this.setData({ repeatOrder: fromOrder, returnToOrder: true,
          note: "已从本人原订单复读原始清单。请核对商品、必带附件和服务，重新选择租期、地点、可接受的替代与短信提醒。" });
        await this.edit(makeDraft(catalog, repeatItems(demand)));
      } else if (intent) {
        const detail = await waitlist.detail(intent, { page, pageSize: 10 });
        if (!this.current(generation)) return;
        if (detail.intentId !== intent || detail.page !== page || detail.pageSize !== 10 || !zoneSupported(detail.fields.demand.timeZone))
          throw new Error("请核对原候补、页码与营业时区");
        if (fromOrder && detail.orderId !== fromOrder) throw new Error("暂时无法核对原订单与候补的关联，请返回我的订单核对");
        const d = detail.fields.demand;
        const repeatable = !!catalog && !detail.associationPending && detail.orderState !== "unknown" && ["expired", "cancelled", "converted"].includes(detail.status);
        if (view === "again" && repeatable && catalog) {
          this.setData({ note: "请核对原清单的商品、必带附件和服务，重新选择租期、地点、可接受的替代与短信提醒。" });
          await this.edit(makeDraft(catalog, repeatItems(d)));
          return;
        }
        this.setData({ mode: "detail", page, more: detail.moreHistory || detail.moreOpportunities, zone: d.timeZone, detail, returnToOrder: !!fromOrder,
          editable: editable(detail), repeatable });
        if (this.data.detail) this.watchDetailQuote(generation, this.data.detail);
        const observation = detail.lastObservation;
        this.setData({ summary: [labels[detail.status], "原单核对 · " + orderStateText(detail.orderState),
          detail.orderState === "unknown" && "原单依据缺失或当前不可见，请核对原操作。",
          detail.orderState === "not_observed" && "继续办理前，请沿原号核对已提交操作及原单结果。",
          this.plan(d), "候补截止 " + this.at(detail.expiresAt), "入队 " + this.at(detail.queuedAt),
          detail.fields.consent?.sms ? "已开启短信" + (detail.fields.consent.intervalHours ? " · 至少间隔 " + detail.fields.consent.intervalHours + " 小时" : "") : "未开启短信",
          d.budget ? "预算 " + d.budget.amount + " " + d.budget.currency : "",
          d.earliestStartAt || d.latestStartAt ? "弹性起租 " + this.at(d.earliestStartAt ?? d.startAt) + " 至 " + this.at(d.latestStartAt ?? d.startAt) : "",
          ...(d.alternativeLocations ?? []).map(p => "允许 " + fulfillmentLabel(p.fulfillmentMode) + " · " + this.place(p.fulfillmentLocationId) + " → " + this.place(p.returnLocationId ?? p.fulfillmentLocationId)),
          "登记清单行数 " + d.lines.length,
          ...d.lines.map((line, index) => {
            const parent = d.lines.findIndex(row => row.lineId === line.parentLineId);
            return ["第 " + (index + 1) + " 行", this.product(line.itemGroupId) + " × " + line.quantity,
              line.parentLineId && (parent < 0 ? "配套主行待核 · " + line.parentLineId : "配套于第 " + (parent + 1) + " 行 · " + this.product(d.lines[parent].itemGroupId)),
              ...(line.alternativeItemGroupIds ?? []).map(id => "备选 " + this.product(id)),
              ...Object.entries(line.requirements ?? {}).map(([k, v]) => k + " " + v)].filter(Boolean).join(" · ");
          }),
          latestMatch(detail),
          observation ? ["最近原样库存观察 · " + this.at(observation.observedAt), ...generalReasons(observation),
            ...observation.shortages.map(pool => this.shortage(pool, d.lines)),
            !observation.shortages.length && "本次原样观察未列缺件，当前整单可租性和资格仍须重新核对。"].filter(Boolean).join("\n")
            : "尚无原样库存观察"].filter(Boolean).join("\n"),
          history: detail.history.map(row => ["修订 " + row.revision, actions[row.action] ?? row.action, origins[row.source],
            "办理时间 " + this.at(row.occurredAt),
            "原入队时间 " + (row.queuedAt && Number.isFinite(Date.parse(row.queuedAt)) ? this.at(row.queuedAt) : "待核实")].join(" · ")),
          opportunities: detail.opportunities.map(row => ({ id: row.opportunityId, open: !!(row.deliveredAt || row.acceptedAt),
            text: [notices[row.status], "机会编号 " + row.opportunityId, "修订 " + row.revision, "观察于 " + this.at(row.observedAt),
              row.revision !== detail.revision && "该提醒对应其他修订，请核对当前候补条件。",
              "展示截止 " + this.at(row.expiresAt), Date.parse(row.expiresAt) <= serverNow() && "这次机会已过期，请查看最新候补",
              row.acceptedAt && "受理 " + this.at(row.acceptedAt), row.deliveredAt && "送达 " + this.at(row.deliveredAt),
              row.openedAt && "已打开 " + this.at(row.openedAt), row.reason && "该次提醒原因 · " + (noticeReasons[row.reason] ?? "提醒原因待核实")].filter(Boolean).join(" · ") })) });
        if (detail.orderState !== "unknown" && idOK(detail.orderId)) void this.readLinkedOrder(generation, detail.orderId);
      } else if (view === "new" || this.query.cart || this.query.item) {
        if (!catalog) throw new Error("请在目录恢复后重新选择商品");
        await this.edit(makeDraft(catalog, seed(catalog, this.query)));
      } else {
        const result = await waitlist.list({ page, pageSize: 12 });
        if (!this.current(generation)) return;
        if (result.page !== page || result.pageSize !== 12) throw new Error("候补分页已变化，请重新读取");
        this.setData({ page, more: page * result.pageSize < result.total, rows: result.items.map(row => ({ id: row.intentId,
          title: row.fields.demand.lines.map(line => this.product(line.itemGroupId) + " × " + line.quantity).join("、"),
          summary: [formatBusinessDateTime(row.fields.demand.startAt, row.fields.demand.timeZone) + " 至 " + formatBusinessDateTime(row.fields.demand.endAt, row.fields.demand.timeZone),
            row.fields.demand.timeZone, this.place(row.fields.demand.fulfillmentLocationId), "截止 " + formatBusinessDateTime(row.expiresAt, row.fields.demand.timeZone)]
            .join(" · ") + "\n原单核对 · " + orderStateText(row.orderState) + "\n" + latestMatch(row), status: labels[row.status] })) });
      }
    } catch (error) { if (this.visible && generation === this.generation) this.fail(error); }
    finally { if (this.visible && generation === this.generation) this.setData({ loading: false }); }
  },
  async readLinkedOrder(generation: number, id: string) {
    const current = () => this.current(generation) && this.data.detail?.orderState !== "unknown" && this.data.detail?.orderId === id;
    if (!current()) return;
    try {
      const [order, source] = await Promise.all([fetchOrder(id), waitlist.orderSource(id).catch(error => {
        if (error instanceof ApiError && [401, 403].includes(error.status)) throw error;
        return undefined;
      })]);
      if (!current()) return;
      if (order?.id !== id || !order.orderNo || !Array.isArray(order.lines) || !order.lines.length) throw new Error();
      const status = presentOrder({ status: order.status, startAt: order.startAt, endAt: order.endAt,
        effectiveEndAt: order.effectiveEndAt, currency: order.currency, now: serverNow() });
      const lines = new Map(order.lines.map(line => [line.id, line]));
      const allocations = order.allocations;
      const verified = Array.isArray(allocations)
        && new Set(allocations.map(row => row.id)).size === allocations.length
        && allocations.every(row => row.id && lines.has(row.orderLineId) && Number.isSafeInteger(row.quantity) && row.quantity > 0);
      this.setData({ linkedOrder: ["原订单 " + order.orderNo + " · " + status.label,
        order.lines.map(line => line.itemGroupName + " × " + line.quantity).join("、"),
        "下单约定租期 " + this.at(order.startAt) + " 至 " + this.at(order.endAt),
        order.effectiveEndAt && order.effectiveEndAt !== order.endAt && "约定归还 " + this.at(order.effectiveEndAt),
        ...(verified && allocations.length > 0 ? allocations.map(row => ["原订单行 " + lines.get(row.orderLineId)!.itemGroupName + " × " + row.quantity,
          allocationLabel(row.status), row.assetNo].filter(Boolean).join(" · ")
          + "\n原行号 " + row.orderLineId + " · 原分配 " + row.id) : [verified ? "尚无履约分配" : "履约明细待核实"]),
        source ? orderSourceFacts(source, order, value => this.at(value)) : "实际领取与归还时刻待核实。",
        order.status === "cancelled" && "订单已取消，原候补保留转单记录。仍有需要可按原清单重新找货。"
      ].filter(Boolean).join("\n") });
    } catch {
      if (current()) this.setData({ linkedOrder: "暂时无法读取原单，请到我的订单核对最新状态。" });
    }
  },
  showServices(workspaces: Array<{ code: string; name: string }>) {
    const code = this.owner?.serviceCode;
    if (!code) return;
    // 已绑定但已下架的服务可以保留本人入口，不能把列表第一项当成当前服务。
    if (!workspaces.some(row => row.code === code)) workspaces.unshift({ code, name: currentService()?.name || code });
    const serviceIndex = workspaces.findIndex(row => row.code === code);
    this.setData({ serviceName: workspaces[serviceIndex].name, serviceIndex, workspaces });
  },
  async onRefreshServices() {
    const generation = this.generation;
    if (!this.current(generation) || !["list", "denied"].includes(this.data.mode) || !this.data.serviceName
      || this.data.busy || this.data.loading || this.data.pending) return;
    this.setData({ busy: true });
    try {
      const services = await readPersonalServices();
      if (!this.current(generation)) return;
      if (!services) throw new Error("暂时无法核对服务列表，请重试");
      this.showServices(services);
      toast("已更新服务列表");
    } catch (error) { if (this.current(generation)) this.fail(error); }
    finally { if (this.current(generation)) this.setData({ busy: false }); }
  },
  onChooseService(event: PickEvent) {
    const selected = this.data.workspaces[Number(event.detail.value)];
    if (!selected || !["list", "denied"].includes(this.data.mode) || this.data.pending || this.data.loading || selected.code === this.owner?.serviceCode) return;
    void this.switchService(selected.code);
  },
  onSwitchService() {
    if (this.data.mode === "switch") void this.switchService(this.query.service);
  },
  async switchService(service: string) {
    const session = currentSession(), generation = this.generation;
    const target = this.data.workspaces.find(row => row.code === service);
    const principal = principalVersion();
    if (!this.current(generation) || this.data.busy || !session || !target) return;
    // 只有明确指向原空间的回跳可以携带意向。手动切换服务只保留旧提醒的机会定位。
    const destination: Record<string, string> = this.data.mode === "switch" ? { ...this.query, service, page: "1" }
      : { service, opportunityId: this.data.opportunity, page: "1" };
    this.switchingTo = service;
    this.setData({ busy: true, error: "" });
    try {
      const switched = await ensureServiceForOrder(service, target.name);
      if (!this.visible || generation !== this.generation) return;
      if (!switched && this.current(generation)) return;
      const next = currentSession();
      if (!switched || principalVersion() !== principal || next?.tenantCode !== session.tenantCode || next.customer.customerType !== "personal"
        || next.customer.customerId !== session.customer.customerId || next.serviceCode !== service)
        throw new Error("服务或本人身份已变化，请重新进入我的候补");
      this.query = destination;
      await this.load();
    } catch (error) {
      if (!this.visible || generation !== this.generation) return;
      if (this.owner?.current()) this.fail(error);
      else {
        this.invalidate();
        this.setData({ ...initial(), loading: false, mode: "denied", error: "服务或租赁清单已变化，请从候补清单重新进入。" });
      }
    } finally {
      if (this.visible && generation === this.generation) {
        this.switchingTo = "";
        this.setData({ busy: false });
      }
    }
  },
  fail(error: unknown) {
    if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
      this.observation = undefined; this.selection = undefined; this.catalog = undefined;
      this.instantSelection = undefined;
      this.orderSelection = undefined;
      this.quoteEvidence = "";
      const { workspaces, serviceIndex, serviceName, opportunity, pending, instantQuoteId } = this.data;
      const retainNavigation = error.status !== 401 && this.owner?.current();
      this.setData({ ...initial(), mode: "denied", loading: false, pending,
        ...(retainNavigation ? { workspaces, serviceIndex, serviceName, opportunity, instantQuoteId } : {}) });
    }
    this.setData({ error: error instanceof Error ? error.message : "读取失败，请重新核对" });
  },
  onNavigate(event: Tap) {
    if (this.data.busy) return;
    const { view, intent, page } = event.currentTarget.dataset;
    if (view === "order" || view === "pending-order" || view === "source-order") {
      const id = view === "order" ? this.data.detail?.orderId : view === "source-order" ? this.data.repeatOrder : this.data.pendingOrder;
      if (!this.owner?.current() || !id || !idOK(id) || view === "order" && this.data.detail?.orderState === "unknown") return;
      const service = this.owner.serviceCode;
      const url = buildUrl(ROUTES.order, { id, service });
      // 订单和候补反复往返时只复用同一空间的原单页。外部链接和登录回跳可能没有该上页。
      if (this.data.returnToOrder && this.query.fromOrder === id) {
        const pages = getCurrentPages();
        const previous = pages[pages.length - 2];
        const options = (previous as { options?: Record<string, string> } | undefined)?.options;
        if (previous?.route === ROUTES.order.slice(1) && options?.id === id && options.service === service) return back(url);
        return redirect(url);
      }
      navigate(url);
      return;
    }
    if (intent && !this.owner?.current()) return;
    const fromOrder = intent && intent === this.query.intent ? this.query.fromOrder : "";
    this.query = { view: String(view ?? ""), intent: String(intent ?? ""), page: String(page ?? "1"),
      service: currentSession()?.serviceCode ?? "", fromOrder: fromOrder ?? "" };
    this.onRetryRead();
  },
  watchDetailQuote(generation: number, detail: WaitlistDetail) {
    if (this.quoteTimer !== undefined) clearTimeout(this.quoteTimer);
    const deadline = selectionDeadline(detail.quoteExpiresAt, detail.selectionExpiresAt);
    const check = () => {
      if (!this.current(generation) || this.data.detail !== detail || this.selection) return;
      const now = serverNow();
      const remaining = Date.parse(deadline ?? "") - now;
      const intentRemaining = Date.parse(detail.expiresAt) - now;
      const open = detail.status === "active" || detail.status === "paused";
      if (open && !(intentRemaining > 0)) {
        this.observation = undefined;
        this.setData({ editable: false, deadlineReached: true, match: "", candidates: [] });
      }
      let stage = detail.quoteStage ? quoteStages[detail.quoteStage] : "报价阶段待核实";
      if (detail.orderState === "unknown") stage = "报价阶段待核实";
      else if (detail.quoteStage === "unconsumed") stage = !deadline || !editable(detail) ? "报价阶段待核实" : remaining <= 0 ? quoteStages.expired : quoteStages.unconsumed;
      this.setData({ canResumeQuote: !!(deadline && remaining > 0 && editable(detail) && detail.status === "active"
        && detail.quoteStage === "unconsumed" && idOK(detail.quoteId) && !this.orderSelection),
        quoteStatus: [stage, ...(detail.orderState === "unknown" ? [] : [detail.quoteId,
          detail.quoteExpiresAt && "报价有效至 " + this.at(detail.quoteExpiresAt),
          detail.selectionExpiresAt ? "方案办理截止 " + this.at(detail.selectionExpiresAt)
            : detail.quoteStage && detail.quoteStage !== "not_quoted" && "方案办理截止待核实"])].filter(Boolean).join(" · ") });
      const next = Math.min(open && intentRemaining > 0 ? intentRemaining : Infinity,
        detail.quoteStage === "unconsumed" && remaining > 0 ? remaining : Infinity);
      this.quoteTimer = Number.isFinite(next) ? setTimeout(check, Math.min(next, 2147483647)) : undefined;
    };
    check();
  },
  async recoverSelectionOrder(generation: number, source: WaitlistQuoteSelection) {
    if (!this.current(generation)) return;
    this.selection = undefined; this.observation = undefined; this.orderSelection = source;
    this.setData({ quote: "", quoteReady: false, quoteComparison: null, candidates: [], match: "", editable: false,
      repeatable: false, repeatQuote: false, canResumeQuote: false, recoveryOrder: source.stage === "consumed" && idOK(source.orderId) ? source.orderId : "",
      orderRecovery: (source.stage === "consumed" && idOK(source.orderId) ? "订单已成立，请核对原订单。" : "原建单结果待核，请先核对原操作。")
        + (source.associationPending ? "候补关联待补齐。" : "") + (source.orderOperationId ? "\n原建单操作号 · " + source.orderOperationId : "") });
    if (!source.orderOperationId) return;
    const result = await waitlist.original(source.orderOperationId);
    if (!this.current(generation) || this.orderSelection !== source || result.operationId !== source.orderOperationId) return;
    if (result.state === "committed" && result.action === "order" && idOK(result.orderId)) {
      if (source.orderId && source.orderId !== result.orderId) throw new Error("原选择与原订单暂不可核，请保留原编号");
      this.setData({ recoveryOrder: result.orderId, orderRecovery: "订单已成立，请核对原订单。"
        + (result.associationPending ? "候补关联待补齐。" : "") + "\n原建单操作号 · " + result.operationId });
    }
    else if (result.state === "rejected" && result.action === "order" && result.retryable === false && result.reason === "order_not_accepted")
      this.setData({ orderRecovery: "原建单已明确拒绝，请重新读取原选择，再核对最新库存与报价。" });
  },
  async onReadOriginalOrder() {
    const source = this.orderSelection, generation = this.generation;
    if (!source || !this.current(generation) || this.data.busy || this.data.loading) return;
    this.setData({ busy: true, error: "" });
    try {
      const latest = await readQuoteSelection(source.quote.quoteId);
      if (!this.current(generation) || this.orderSelection !== source) return;
      if (!latest || latest.quote.quoteId !== source.quote.quoteId || latest.quoteOperationId !== source.quoteOperationId
        || latest.orderOperationId !== source.orderOperationId) throw new Error("原选择与原操作暂不可核，请保留原编号");
      await this.recoverSelectionOrder(generation, latest);
    } catch (error) { if (this.current(generation)) this.fail(error); }
    finally { if (this.current(generation)) this.setData({ busy: false }); }
  },
  onRecoveryOrder() {
    if (this.owner?.current() && !this.data.busy && !this.data.loading && idOK(this.data.recoveryOrder))
      navigate(buildUrl(ROUTES.order, { id: this.data.recoveryOrder, service: this.owner.serviceCode }));
  },
  async edit(draft: Draft) {
    const generation = this.generation;
    this.observation = undefined; this.selection = undefined;
    this.setData({ mode: "edit", candidates: [], match: "", quote: "", quoteReady: false });
    this.renderDraft(draft);
    try {
      const rows = await listAddresses();
      if (this.current(generation) && this.data.mode === "edit") {
        const addresses = [{ id: "", name: "选择本人地址" }, ...rows.map(row => ({ id: row.id, name: row.city + " · " + row.detail + " · " + row.phoneMasked }))];
        const id = this.data.draft?.address;
        this.setData({ addresses, addressIndex: Math.max(0, addresses.findIndex(row => row.id === id)),
          address: id ? addresses.find(row => row.id === id)?.name ?? id : "" });
      }
    } catch (error) {
      if (this.current(generation) && this.data.mode === "edit") this.fail(error);
    }
  },
  onEdit() {
    const detail = this.data.detail;
    if (!this.catalog || !detail || this.data.busy || this.data.pending || !editable(detail)) return;
    void this.edit(makeDraft(this.catalog, {}, detail.fields));
  },
  renderDraft(draft: Draft) {
    this.observation = undefined; this.selection = undefined;
    const lines = draft.lines.map(line => {
      const item = this.catalog?.items.find(p => p.id === line.itemGroupId);
      const parents = line.parentLineId ? draft.lines.filter(row => row.lineId === line.parentLineId) : [];
      const parent = parents.length === 1 ? parents[0] : undefined;
      const pricing = this.catalog ? pricingOptionsFor(this.catalog, line.itemGroupId).map(({ id, name }) => ({ id, name })) : [];
      return { id: line.lineId, name: this.product(line.itemGroupId), quantity: line.quantity,
        pricing: [{ id: "", name: "不指定" }, ...pricing],
        pricingIndex: pricing.findIndex(group => group.id === line.pricingGroupId) + 1,
        option: pricing.find(group => group.id === line.pricingGroupId)?.name ?? line.pricingGroupId ?? "",
        unit: this.catalog?.pricingUnits.find(unit => unit.code === line.pricingUnit)?.label ?? line.pricingUnit ?? "自动",
        unitIndex: (this.catalog?.pricingUnits.findIndex(unit => unit.code === line.pricingUnit) ?? -1) + 1,
        usesAmount: line.pricingUnit === "usage" || line.usageQuantity != null, usage: line.usageQuantity?.toString() ?? "",
        parent: line.parentLineId ? parent ? "第 " + (draft.lines.indexOf(parent) + 1) + " 行 · " + this.product(parent.itemGroupId) + " · " + line.parentLineId
          : "行归属待核实 · " + line.parentLineId : "",
        alternatives: (line.alternativeItemGroupIds ?? []).map(id => this.product(id)).join("、"),
        specs: Object.entries({ ...item?.attributes, ...line.requirements }).filter(([key, value]) => ["string", "boolean", "number"].includes(typeof value)
          && !!key.trim() && key.length <= 64 && !!String(value).trim() && String(value).length <= 128 && !["__proto__", "constructor", "prototype"].includes(key))
          .map(([key, value]) => ({ key, name: (item?.attributeLabels?.[key] ?? key) + " · " + value, active: line.requirements?.[key] === String(value) })) };
    });
    const serviceLabels = draft.services.map(row => ({ name: this.data.serviceOptions.find(service => service.id === row.serviceId)?.name ?? row.serviceId,
      location: row.serviceLocationId ? this.place(row.serviceLocationId) : "不指定",
      locationIndex: Math.max(0, this.data.locations.findIndex(place => place.id === row.serviceLocationId)) }));
    const needsAddress = this.catalog?.fulfillment.deliveryDestination === "customer_address" && draft.places.some(place => isDeliveryMode(place.fulfillmentMode));
    const places = draft.places.map(place => ({
      key: place.key, mode: place.fulfillmentMode ? fulfillmentLabel(place.fulfillmentMode) : "",
      modeIndex: draft.modes.findIndex(mode => mode.value === place.fulfillmentMode) + 1,
      pickup: this.place(place.fulfillmentLocationId), back: this.place(place.returnLocationId),
      pickupIndex: this.placeOptions(place, "pickup").findIndex(item => item.id === place.fulfillmentLocationId) + 1,
      returnIndex: this.placeOptions(place, "return").findIndex(item => item.id === place.returnLocationId) + 1,
      pickups: ["选择履约地点", ...this.placeOptions(place, "pickup").map(item => item.name)],
      returns: ["同履约地点", ...this.placeOptions(place, "return").map(item => item.name)]
    }));
    this.setData({ draft, lines, serviceLabels, needsAddress, error: "", quote: "", quoteReady: false, candidates: [], match: "", places,
      serviceIssue: duplicateServiceIds(draft.services).length ? "同一增值服务在一次报价中只能出现一行，请核对时段与地点，移除重复行并用数量表达多份。" : "",
      fulfillmentModes: ["选择履约方式", ...draft.modes.map(mode => mode.name)], currencyIndex: currencies.findIndex(code => code === draft.currency) + 1,
      addressIndex: Math.max(0, this.data.addresses.findIndex(row => row.id === draft.address)),
      address: draft.address ? this.data.addresses.find(row => row.id === draft.address)?.name ?? draft.address : "" });
  },
  placeOptions(place: Draft["places"][number], field: "pickup" | "return") {
    const capability = field === "return" ? "return" : isDeliveryMode(place.fulfillmentMode) ? "delivery" : "pickup";
    return (this.catalog?.locations ?? []).filter(item => (!item.capabilities || item.capabilities.includes(capability))
      && (field === "pickup" || this.catalog?.fulfillment.allowDifferentReturnLocation || item.id === place.fulfillmentLocationId));
  },
  onUnit(event: PickEvent) {
    const draft = this.data.draft, line = draft?.lines[event.currentTarget.dataset.index];
    if (!draft || !line || this.data.busy || !this.catalog) return;
    const index = Number(event.detail.value);
    if (index === 0) delete line.pricingUnit;
    else if (this.catalog.pricingUnits[index - 1]) line.pricingUnit = this.catalog.pricingUnits[index - 1].code;
    else return;
    if (line.pricingUnit !== "usage") delete line.usageQuantity;
    this.renderDraft(draft);
  },
  onPricing(event: PickEvent) {
    const { index } = event.currentTarget.dataset, draft = this.data.draft;
    const option = this.data.lines[index]?.pricing[Number(event.detail.value)];
    if (!draft?.lines[index] || !option || this.data.busy) return;
    draft.lines[index].pricingGroupId = option.id || undefined;
    this.renderDraft(draft);
  },
  onService(event: PickEvent) {
    const draft = this.data.draft, { index, field, part } = event.currentTarget.dataset;
    if (!draft || this.data.busy) return;
    const selected = Number(event.detail.value), row = draft.services[index];
    if (field === "add") {
      const service = this.data.serviceOptions[selected];
      if (!service?.id || draft.services.length >= 50) return;
      if (draft.services.some(row => row.serviceId === service.id)) {
        this.setData({ error: "同一增值服务在一次报价中只能出现一行，请核对时段与地点，移除重复行并用数量表达多份。" }); return;
      }
      draft.services.push(serviceDraft({ serviceId: service.id, quantity: 1 }, draft.zone));
    } else if (row && field === "place") {
      const id = this.data.locations[selected]?.id;
      if (id) row.serviceLocationId = id;
      else delete row.serviceLocationId;
    } else if (row && (field === "date" || field === "time")) row.clocks[part][field as "date" | "time"] = String(event.detail.value);
    this.renderDraft(draft);
  },
  onClearService(event: Tap) {
    const draft = this.data.draft, { index, field } = event.currentTarget.dataset;
    if (!draft || this.data.busy || !draft.services[index]) return;
    if (field === "place") delete draft.services[index].serviceLocationId;
    else if (field === "time") draft.services[index].clocks = serviceClocks(draft.zone);
    else draft.services.splice(Number(index), 1);
    this.renderDraft(draft);
  },
  onProduct(event: PickEvent) {
    const draft = this.data.draft, item = this.data.products[Number(event.detail.value)];
    if (!draft || !item?.id || this.data.busy) return;
    const { index, kind } = event.currentTarget.dataset, line = draft.lines[Number(index)];
    if (kind === "alt" && line) {
      const ids = new Set(line.alternativeItemGroupIds);
      if (!ids.delete(item.id) && ids.size < 12 && line.itemGroupId !== item.id) ids.add(item.id);
      line.alternativeItemGroupIds = Array.from(ids);
    } else if (draft.lines.length < 100) {
      const row: WaitlistLine = { lineId: newKey("line"), itemGroupId: item.id, quantity: 1 };
      if (line) row.parentLineId = line.lineId;
      draft.lines.push(row);
    }
    this.renderDraft(draft);
  },
  onLine(event: Tap) {
    const draft = this.data.draft, { index, action, key } = event.currentTarget.dataset;
    const line = draft?.lines[Number(index)];
    if (!draft || !line || this.data.busy) return;
    if (action === "remove") {
      if (draft.lines.some(child => child.parentLineId === line.lineId)) return toast("请先移除配套附件");
      draft.lines.splice(Number(index), 1);
    } else if (action === "spec") {
      const spec = this.data.lines[index]?.specs.find(entry => entry.key === key);
      if (!spec) return;
      const next = { ...line.requirements };
      if (spec.active) delete next[key];
      else {
        if (Object.keys(next).length >= 32) return toast("最多选择 32 项必要规格");
        const value = this.catalog?.items.find(item => item.id === line.itemGroupId)?.attributes?.[key];
        if (value == null) return;
        next[key] = String(value);
      }
      line.requirements = Object.keys(next).length ? next : undefined;
    }
    this.renderDraft(draft);
  },
  onInput(event: Input) {
    const { field, index } = event.currentTarget.dataset, value = event.detail.value, draft = this.data.draft;
    if (this.data.busy) return;
    if (field === "staff") return this.setData({ staff: value });
    if (draft) {
      if (field === "usage" && draft.lines[index]) {
        if (value) draft.lines[index].usageQuantity = Number(value);
        else delete draft.lines[index].usageQuantity;
        // 输入小数时保留末尾小数点，任何用量改动都使上次方案失效。
        this.observation = undefined;
        this.selection = undefined;
        this.setData({ draft, ["lines[" + index + "].usage"]: value, quote: "", quoteReady: false, candidates: [], match: "", error: "" });
        return;
      }
      if (field === "quantity" && draft.lines[index]) draft.lines[index].quantity = Number(value);
      if (field === "serviceQuantity" && draft.services[index]) draft.services[index].quantity = Number(value);
      if (field === "hours" || field === "budget") draft[field as "budget" | "hours"] = value;
      this.renderDraft(draft);
    }
  },
  onClock(event: PickEvent) {
    const { index, field } = event.currentTarget.dataset, draft = this.data.draft;
    if (this.data.busy || field !== "date" && field !== "time") return;
    const input = draft ? draft.clocks[Number(index)] : this.data.grantTime;
    if (!input) return;
    input[field as "date" | "time"] = String(event.detail.value);
    if (draft) this.renderDraft(draft); else this.setData({ grantTime: input });
  },
  onClearClock(event: Tap) {
    const draft = this.data.draft, index = Number(event.currentTarget.dataset.index);
    if (!draft || index < 2 || this.data.busy) return;
    draft.clocks[index] = { ...draft.clocks[index], ...asTime(undefined, draft.zone) }; this.renderDraft(draft);
  },
  onPlace(event: PickEvent) {
    if (this.data.busy) return;
    const { index, field } = event.currentTarget.dataset, selected = Number(event.detail.value), draft = this.data.draft;
    const loc = this.data.locations[selected];
    if (field === "grant" && loc) return this.setData({ grantPlace: loc.id, grantPlaceIndex: selected });
    if (!draft) return;
    const place = draft.places[Number(index)];
    if (field === "currency") draft.currency = currencies[selected - 1];
    if (field === "address" && this.data.addresses[selected]) { draft.address = this.data.addresses[selected].id; this.setData({ address: this.data.addresses[selected].name }); }
    if (field === "mode" && place && (selected === 0 || draft.modes[selected - 1])) {
      place.fulfillmentMode = draft.modes[selected - 1]?.value;
      if (!place.fulfillmentMode || !this.placeOptions(place, "pickup").some(item => item.id === place.fulfillmentLocationId)) {
        place.fulfillmentLocationId = "";
        place.returnLocationId = "";
      }
    }
    if (place && (field === "pickup" || field === "return")) {
      const option = this.placeOptions(place, field)[selected - 1];
      if (selected !== 0 && !option) return;
      if (field === "return") place.returnLocationId = option?.id ?? "";
      else {
        place.fulfillmentLocationId = option?.id ?? "";
        if (!option || !this.catalog?.fulfillment.allowDifferentReturnLocation) place.returnLocationId = "";
      }
    }
    this.renderDraft(draft);
  },
  onAlternative(event: Tap) {
    const draft = this.data.draft, index = Number(event.currentTarget.dataset.index);
    if (!draft || this.data.busy) return;
    if (index > 0) draft.places.splice(index, 1);
    else if (draft.places.length < 9) draft.places.push({ key: newKey("place"), fulfillmentMode: undefined, fulfillmentLocationId: "", returnLocationId: "" });
    this.renderDraft(draft);
  },
  onConsent(event: WechatMiniprogram.SwitchChange) {
    const draft = this.data.draft;
    if (draft && !this.data.busy) this.renderDraft({ ...draft, sms: event.detail.value });
  },
  async search() {
    const generation = this.generation, { detail } = this.data;
    if (this.data.busy || this.data.pending || !this.catalog || !this.current(generation)) return;
    if (detail && (!editable(detail) || detail.status !== "active" || this.data.mode !== "detail")) return;
    this.setData({ busy: true, error: "", quote: "", pastQuote: "", quoteReady: false, match: "", candidates: [] });
    this.selection = undefined; this.observation = undefined;
    try {
      const source = detail ? { intentId: detail.intentId, expectedRevision: detail.revision }
        : { demand: this.currentFields().demand };
      const demand = detail?.fields.demand ?? source.demand!;
      if (duplicateServiceIds(demand.services).length) throw new Error("同一增值服务在一次报价中只能出现一行，请核对时段与地点，移除重复行并用数量表达多份。");
      const lines = demand.lines;
      const result = await waitlist.search(source);
      if (!this.current(generation) || detail && !editable(detail)) return;
      const inventory = lines.map((line, index) => {
        const matches = result.originalInventory?.filter(row => row.lineId === line.lineId) ?? [];
        const observed = matches.length === 1 && matches[0].itemGroupId === line.itemGroupId && matches[0].quantity === line.quantity
          ? matches[0] : undefined;
        return ["第 " + (index + 1) + " 行 · 原行 " + line.lineId,
          this.product(line.itemGroupId) + " × " + line.quantity + " " + (observed?.unit?.trim() || "单位待核"),
          observed ? stockLabels[observed.status] ?? stockLabels.unknown : stockLabels.unknown].join(" · ");
      });
      this.observation = { source, result };
      this.setData({ match: [statuses[result.status], this.at(result.observedAt), ...(!result.complete ? ["本次核对及展示范围受限，请核对原原因。"] : []), ...generalReasons(result),
        ...inventory,
        ...(!result.originalInventory?.length ? ["本次查货未提供原清单逐行库存，已满足行仍待核实"] : []),
        ...result.shortages.map(pool => this.shortage(pool, lines)),
        result.originalInventory?.length && "逐行库存以查货时点为准。下单时还会核对整单可租性和租赁资格。"].filter(Boolean).join("\n"),
        candidates: result.candidates.map(row => ({ id: row.candidateId, label: plans[row.kind], plan: this.plan(row.request),
          comparison: compareCandidate(demand, row, { product: id => this.product(id), place: id => this.place(id),
            at: value => formatBusinessDateTime(value, demand.timeZone), mode: fulfillmentLabel }) })) });
    } catch (error) { if (this.current(generation)) this.fail(error); }
    finally { if (this.current(generation)) this.setData({ busy: false }); }
  },
  async operate(operation?: Operation) {
    const generation = this.generation, owner = this.owner;
    if (!owner || !this.current(generation) || this.data.busy || operation && this.orderSelection) return;
    this.setData({ busy: true, error: "", outcome: "", outcomeIntent: "", outcomeGrant: false });
    try {
      const target = operation?.target ?? owner.pending()?.target;
      const result = await owner.run(() => this.current(generation), this.data.pending, operation);
      if (!this.current(generation)) return;
      if (result.state === "rejected") {
        const reason = result.action === "quote" ? "原方案已变化，报价未成立，请重新查货" : "本次建单未成立，请重新查货并核对最新报价";
        this.selection = undefined;
        this.observation = undefined;
        this.quoteEvidence = "";
        // 本地定位仅供原号明确拒绝后重新授权读取。旧引用缺定位时回本人清单核对。
        if (target || !operation) {
          this.query = { service: owner.serviceCode,
            ...(target?.kind === "intent" ? { intent: target.id } : target ? { view: "quote", quoteId: target.id } : {}) };
          await this.load();
          if (this.current(generation + 1)) this.setData({ note: target ? reason
            : reason + "。旧引用未提供原件定位，请从本人候补清单核对。" });
        } else this.setData({ quote: "", quoteReady: false, candidates: [], match: "", error: reason });
        return;
      }
      if (result.action === "quote" && result.quote) {
        if (!result.intentId) {
          this.query = { view: "quote", quoteId: result.quote.quoteId, service: owner.serviceCode };
          redirect(buildUrl(ROUTES.waitlist, this.query));
          return;
        }
        this.selection = result;
        this.observation = undefined;
        this.setData({ candidates: [], match: "", pastQuote: "", note: "", quote: "正在核对原报价", quoteReady: false });
        await this.verifyQuote(generation);
      } else if (result.action === "order" && result.orderId && idOK(result.orderId)) {
        this.selection = undefined;
        this.observation = undefined;
        this.setData({ quote: "", quoteReady: false, match: "", candidates: [], pendingOrder: result.associationPending ? result.orderId : "",
          ...(result.intentId && result.intentId === this.data.detail?.intentId ? { editable: false, quoteStatus: "" } : {}) });
        if (!result.associationPending) redirect(buildUrl(ROUTES.order, { id: result.orderId, service: owner.serviceCode }));
      } else {
        this.query = result.intentId ? { intent: result.intentId, service: owner.serviceCode } : { view: "grants", service: owner.serviceCode };
        await this.load();
        if (this.current(generation + 1) && this.data.mode !== "denied") {
          // 原收据已确认才回读详情。后续读取失败不把已办结果说成未知，也不重发原命令。
          this.setData({ outcome: [actions[result.action] ?? (result.action === "delegate" ? "员工委托" : "撤销委托"), "原操作已核实",
            result.intentId && "候补编号 " + result.intentId, result.revision && "修订 " + result.revision,
            result.status && "收据状态 " + labels[result.status], result.delegationId && "委托编号 " + result.delegationId,
            result.expiresAt && "原收据候补截止 " + (this.data.zone ? this.at(result.expiresAt) + " · " + this.data.zone : result.expiresAt),
            result.reserved === false && "候补不锁库存",
            result.duplicate && "已有相同有效候补，保留原排队时间",
            result.operationId].filter(Boolean).join(" · "), outcomeIntent: result.intentId ?? "", outcomeGrant: !!result.delegationId });
        }
      }
    } catch (error) { if (this.current(generation)) this.fail(error); }
    finally {
      if (this.current(generation)) {
        this.setData({ busy: false });
        try { this.setData({ pending: owner.pending()?.operationId ?? "" }); } catch (error) { this.fail(error); }
      }
    }
  },
  onRecover() {
    if (this.data.pending && !this.data.loading) void this.operate();
  },
  quoteAmounts(quote: RentalQuoteSnapshotV1) {
    const amount = (value: number) => Number.isFinite(value) ? formatMoney(value, quote.currency) + " " + quote.currency : "待核实";
    const charges = Array.isArray(quote.chargeLines) ? quote.chargeLines.filter(line => {
      if (line.type !== "deposit" && line.type !== "preauthorization") return true;
      const summary = line.type === "deposit" ? quote.depositAmount : quote.preAuthAmount;
      return line.amount !== summary || quote.chargeLines.filter(row => row.type === line.type).length !== 1;
    }) : undefined;
    return [this.plan(quote.request), "报价单 " + (quote.quoteNo || quote.id), "租赁应付 " + amount(quote.payableAmount),
      "押金 " + amount(quote.depositAmount), "应收含押金 " + amount(quote.receivableAmount), "预授权 " + amount(quote.preAuthAmount),
      "正式费用分项", ...(charges?.length ? charges.map(line => [line.name || chargeLabel(line.type), amount(line.amount), line.detail].filter(Boolean).join(" · "))
        : [charges ? "本次未列其他费用分项。" : "费用分项待核实。"])];
  },
  // 详情中的历史报价只读，不能代替本次选定方案的报价收据。
  async onPastQuote() {
    const generation = this.generation, { detail } = this.data;
    if (!this.current(generation) || this.data.busy || this.data.quote || !detail?.quoteId || detail.orderState === "unknown" || !detail.quoteStage
      || !detail.quoteExpiresAt || !idOK(detail.quoteId) || this.data.mode !== "detail") return;
    if (this.data.pastQuote) return this.setData({ pastQuote: "" });
    this.setData({ busy: true, error: "" });
    try {
      const [value, source] = await Promise.all([fetchQuote(detail.quoteId), readQuoteSelection(detail.quoteId)]);
      if (!this.current(generation) || this.data.detail !== detail) return;
      if (!ownsQuote(value, detail.quoteId, detail.quoteExpiresAt, detail.orderId)) throw new Error("报价或原订单已变化，请刷新候补核对");
      if (source && (source.source !== "intent" || source.intentId !== detail.intentId || source.quote.quoteId !== value.id
        || (source.orderId ?? undefined) !== (detail.orderId ?? undefined))) throw new Error("原选择与候补报价不一致，请重新核对");
      this.setData({ pastQuote: this.quoteAmounts(value).join("\n") + "\n"
        + (source ? quoteSelectionFacts(source, id => this.product(id), id => this.place(id)) : "原选择快照待核实。") });
    } catch (error) { if (this.current(generation)) this.fail(error); }
    finally { if (this.current(generation)) this.setData({ busy: false }); }
  },
  async onResumeQuote() {
    const generation = this.generation, detail = this.data.detail, owner = this.owner;
    if (!owner || !this.current(generation) || this.data.busy || this.data.pending || this.data.quote || !detail
      || !editable(detail) || !this.data.canResumeQuote || detail.status !== "active" || detail.quoteStage !== "unconsumed" || !idOK(detail.quoteId)) return;
    const deadline = selectionDeadline(detail.quoteExpiresAt, detail.selectionExpiresAt);
    if (!deadline || Date.parse(deadline) <= serverNow()) { this.watchDetailQuote(generation, detail); return; }
    this.setData({ busy: true, error: "" });
    try {
      if (owner.pending()) throw new Error("请先核对原操作，再继续办理");
      const source = await readQuoteSelection(detail.quoteId);
      if (!this.current(generation) || this.data.detail !== detail) return;
      if (source && source.source === "intent" && source.intentId === detail.intentId && source.quote.quoteId === detail.quoteId && hasOrderResult(source)) {
        await this.recoverSelectionOrder(generation, source); return;
      }
      if (!source || source.source !== "intent" || source.intentId !== detail.intentId || source.revision !== detail.revision
        || source.stage !== "unconsumed" || source.orderId || source.associationPending || source.quote.quoteId !== detail.quoteId
        || !(Date.parse(source.selectionExpiresAt ?? source.quote.expiresAt) > serverNow()))
        throw new Error("原选择已失效或暂不可核，请回原清单重新查货");
      await this.resumeSelectedQuote(generation, source);
    } catch (error) { if (this.current(generation)) this.fail(error); }
    finally { if (this.current(generation)) this.setData({ busy: false }); }
  },
  async resumeSelectedQuote(generation: number, source: WaitlistQuoteSelection) {
    if (!this.current(generation)) return;
    if (source.stage !== "unconsumed" || source.orderId || source.associationPending
      || !(Date.parse(source.selectionExpiresAt ?? source.quote.expiresAt) > serverNow()) || this.owner?.pending())
      throw new Error("原选择已失效或有操作待核，请回原清单核对");
    const result = await waitlist.original(source.quoteOperationId);
    if (!this.current(generation)) return;
    if (result.state !== "committed" || result.action !== "quote" || result.operationId !== source.quoteOperationId
      || (source.source === "intent" ? result.intentId !== source.intentId || result.revision !== source.revision : result.intentId !== undefined)
      || result.orderId || result.associationPending || result.quote?.quoteId !== source.quote.quoteId)
      throw new Error("原报价收据暂不可核，请查看原清单");
    if (this.owner?.pending()) throw new Error("请先核对原操作，再继续办理");
    this.selection = result; this.observation = undefined;
    this.setData({ candidates: [], match: "", pastQuote: "", note: "", quote: "正在核对原报价", quoteReady: false });
    await this.verifyQuote(generation);
  },
  async verifyQuote(generation: number) {
    const selected = this.selection, q = selected?.quote;
    if (!q || !this.current(generation)) return;
    this.quoteEvidence = "";
    if (this.quoteTimer !== undefined) clearTimeout(this.quoteTimer);
    this.quoteTimer = undefined;
    this.setData({ quoteReady: false, quoteDeadline: "", quoteComparison: null });
    try {
      const source = await readQuoteSelection(q.quoteId);
      if (!this.current(generation) || this.selection !== selected) return;
      if (source && (source.quote.quoteId !== q.quoteId || source.quoteOperationId !== selected.operationId
        || (selected.intentId ? source.source !== "intent" || source.intentId !== selected.intentId || source.revision !== selected.revision : source.source !== "instant")))
        throw new Error("原选择与报价不一致，请核对原记录");
      if (source && hasOrderResult(source)) { await this.recoverSelectionOrder(generation, source); return; }
      // 原操作可在其他候补页面恢复。沿原意向复核当前修订和选择，不能借用另一笔需求的状态。
      let zone = this.catalog?.timeZone ?? this.instantSelection?.demand.timeZone;
      let selectionExpiresAt: string | undefined;
      if (selected.intentId !== undefined) {
        if (!idOK(selected.intentId) || !Number.isSafeInteger(selected.revision) || !selected.revision) throw new Error("原候补修订待核");
        const source = await waitlist.detail(selected.intentId, { page: 1, pageSize: 1 });
        if (!this.current(generation) || this.selection !== selected) return;
        if (source.intentId !== selected.intentId || source.revision !== selected.revision || source.status !== "active"
          || !editable(source) || !["unconsumed", "expired"].includes(source.quoteStage ?? "") || source.quoteId !== q.quoteId
          || !source.quoteExpiresAt || Date.parse(source.quoteExpiresAt) !== Date.parse(q.expiresAt))
          throw new Error("候补或报价已变化，请回原清单核对后重新查货");
        if (duplicateServiceIds(source.fields.demand.services).length) throw new Error("同一增值服务在一次报价中只能出现一行，请核对时段与地点，移除重复行并用数量表达多份。");
        zone = source.fields.demand.timeZone;
        selectionExpiresAt = source.selectionExpiresAt;
      }
      if (!zone || !zoneSupported(zone)) throw new Error("请返回原清单核对营业时区");
      const original = await fetchQuote(q.quoteId);
      if (!this.current(generation) || this.selection !== selected) return;
      if (duplicateServiceIds(original.serviceSnapshots).length) throw new Error("同一增值服务在一次报价中只能出现一行，请核对时段与地点，移除重复行并用数量表达多份。");
      if (!candidateServicesMatchQuote(source?.candidate, original.serviceSnapshots))
        throw new Error("附加服务安排与原需求或报价清单不一致，请重新查货。");
      if (!ownsQuote(original, q.quoteId, q.expiresAt) || original.currency !== q.currency || original.payableAmount !== q.payableAmount
        || original.receivableAmount !== q.receivableAmount || original.depositAmount !== q.depositAmount || original.preAuthAmount !== q.preAuthAmount) {
        throw new Error("原报价已变化或失效，请返回清单重新查货");
      }
      if (source && (source.quoteOperationId !== selected.operationId || !["unconsumed", "expired"].includes(source.stage) || source.orderId || source.associationPending
        || source.quote.quoteId !== q.quoteId || source.quote.currency !== q.currency || source.quote.payableAmount !== q.payableAmount
        || source.quote.depositAmount !== q.depositAmount || source.quote.preAuthAmount !== q.preAuthAmount
        || source.quote.receivableAmount !== q.receivableAmount || Date.parse(source.quote.expiresAt) !== Date.parse(q.expiresAt)
        || (selected.intentId ? source.source !== "intent" || source.intentId !== selected.intentId || source.revision !== selected.revision : source.source !== "instant")))
        throw new Error("原选择、候补或报价已变化，请返回清单重新核对");
      if (source?.selectionExpiresAt !== undefined) {
        if (selectionExpiresAt !== undefined && Date.parse(selectionExpiresAt) !== Date.parse(source.selectionExpiresAt))
          throw new Error("原选择办理截止已变化，请回原清单核对");
        selectionExpiresAt = source.selectionExpiresAt;
      }
      if (selectionExpiresAt !== undefined && (!Number.isFinite(Date.parse(selectionExpiresAt))
        || Date.parse(selectionExpiresAt) > Date.parse(q.expiresAt))) throw new Error("原选择办理截止待核实");
      const quoteDeadline = selectionExpiresAt ?? q.expiresAt;
      const deadlineOpen = Date.parse(quoteDeadline) > serverNow();
      if (source) zone = source.demand.timeZone;
      if (!zoneSupported(zone)) throw new Error("原选择营业时区待核实");
      this.setData({ zone });
      const origin = selected.intentId ? "候补编号 " + selected.intentId + " · 修订 " + selected.revision : "当次找货";
      const quoteComparison = source ? compareCandidate(source.demand, source.candidate, {
        product: id => this.product(id), place: id => this.place(id),
        at: value => formatBusinessDateTime(value, source.demand.timeZone), mode: fulfillmentLabel
      }) : null;
      const quoteReady = deadlineOpen && (quoteComparison?.canContinue ?? true);
      // 确认比较原编号和原时刻，避免相同名称或格式化后的时刻掩盖方案变化。
      this.quoteEvidence = JSON.stringify({ zone, demand: source?.demand, candidate: source?.candidate,
        request: original.request, services: original.serviceSnapshots, charges: original.chargeLines });
      this.setData({ quoteReady, quoteDeadline, quoteComparison, quote: [origin, ...this.quoteAmounts(original),
        !source && "原选择快照待核实。",
        q.difference != null && q.comparedQuoteId ? "较原报价 " + q.comparedQuoteId + " 的应付差额 " + formatMoney(q.difference, q.currency) + " " + q.currency
          : "未提供可比应付差价，请按本次正式费用核对。",
        "报价有效至 " + this.at(q.expiresAt),
        selectionExpiresAt ? "方案办理截止 " + this.at(selectionExpiresAt) : "本版本未提供方案办理截止，下单时仍须重新核对办理资格。"].filter(Boolean).join("\n") });
      if (quoteReady) this.watchQuoteDeadline(generation, selected, quoteDeadline);
      else this.setData({ error: quoteComparison && !quoteComparison.canContinue
        ? quoteComparison.blockingReason : "方案办理已截止，原报价仅供查阅。请回原清单重新查货。" });
    } catch (failure) {
      if (!this.current(generation) || this.selection !== selected) return;
      this.setData({ quoteReady: false, quoteComparison: null, quote: "原报价暂未核实 · " + q.quoteId });
      this.fail(failure);
    }
  },
  watchQuoteDeadline(generation: number, selected: WaitlistReceipt, deadline: string) {
    const checkDeadline = () => {
      if (!this.current(generation) || this.selection !== selected || !this.data.quoteReady || this.data.quoteDeadline !== deadline) return;
      const remaining = Date.parse(deadline) - serverNow();
      if (Number.isFinite(remaining) && remaining > 0) {
        this.quoteTimer = setTimeout(checkDeadline, Math.min(remaining, 2147483647));
      } else {
        this.quoteTimer = undefined;
        this.setData({ quoteReady: false, error: this.data.pending
          ? "方案办理已截止，已提交的操作须按原操作号核对结果。" : "方案办理已截止，请回原清单重新查货。" });
      }
    };
    checkDeadline();
  },
  async onReloadQuote() {
    const generation = this.generation;
    if (!this.current(generation) || this.data.busy || this.data.pending || !this.selection) return;
    this.setData({ busy: true, error: "" });
    try { await this.verifyQuote(generation); }
    finally { if (this.current(generation)) this.setData({ busy: false }); }
  },
  onBackToDemand() {
    if (this.data.busy || this.data.pending) return;
    this.quoteEvidence = "";
    if (this.query.view === "quote" && idOK(this.query.quoteId) && this.owner?.current()) {
      this.query = { view: "new", quoteId: this.query.quoteId, service: this.owner.serviceCode };
      void this.load();
      return;
    }
    if (this.quoteTimer !== undefined) clearTimeout(this.quoteTimer);
    this.quoteTimer = undefined;
    const intent = this.selection?.intentId;
    this.selection = undefined;
    this.setData({ quote: "", quoteReady: false, error: "" });
    if (idOK(intent) && this.owner?.current()) {
      this.query = { intent, service: this.owner.serviceCode };
      void this.load();
    } else if (this.data.mode === "detail") void this.load();
  },
  onRepeatInstant() {
    const source = this.instantSelection;
    if (!this.current(this.generation) || this.data.busy || this.data.loading || this.data.pending
      || !source || !["unconsumed", "expired"].includes(source.stage) || source.orderId || source.associationPending
      || this.data.instantQuoteId !== source.quote.quoteId || !this.owner) return;
    this.query = { view: "new", quoteId: source.quote.quoteId, service: this.owner.serviceCode };
    void this.load();
  },
  onOriginalInstant() {
    if (!this.current(this.generation) || this.data.busy || !idOK(this.query.quoteId) || !this.owner) return;
    this.query = { view: "quote", quoteId: this.query.quoteId, service: this.owner.serviceCode };
    void this.load();
  },
  async onWithdrawAlerts() {
    const { detail, pending, busy } = this.data, version = this.generation;
    if (busy || pending || !detail?.fields.consent?.sms || !editable(detail)) return;
    if (!await confirmDialog({ title: "停止到货短信？", content: "保留原候补条件和排队时间。", confirmText: "停止短信" })) return;
    if (!this.current(version) || this.data.detail !== detail || !editable(detail)) return;
    void this.operate({ action: "revise", target: changeTarget(detail), send: operationId => waitlist.revise({ operationId, confirmed: true,
      fields: { ...detail.fields, consent: { sms: false } }, intentId: detail.intentId, expectedRevision: detail.revision }) });
  },
  currentFields() {
    if (!this.data.draft || !this.catalog || !this.current(this.generation)) throw new Error("请重新进入当前候补清单");
    const fields = readFields(this.data.draft, this.catalog);
    const addressId = fields.demand.deliveryAddressId;
    if (addressId && !this.data.addresses.some(row => row.id === addressId)) throw new Error("配送地址已变化，请重新选择本人地址");
    return fields;
  },
  onSave() {
    const { detail, draft } = this.data;
    if (!draft || !this.catalog || this.data.busy || this.data.pending || detail && !editable(detail)) return;
    try {
      const fields = this.currentFields();
      if (detail) void this.operate({ action: "revise", target: changeTarget(detail), send: operationId => waitlist.revise({ operationId, confirmed: true, fields, intentId: detail.intentId, expectedRevision: detail.revision }) });
      else void this.operate({ action: "register", send: operationId => waitlist.register({ operationId, confirmed: true, fields }) });
    } catch (error) { this.fail(error); }
  },
  async onControl(event: Tap) {
    const { action } = event.currentTarget.dataset, detail = this.data.detail, generation = this.generation;
    if (!detail || this.data.busy || this.data.pending || !editable(detail) || !["pause", "resume", "cancel"].includes(action)) return;
    if (action === "pause" && detail.status !== "active") return;
    if (action === "resume" && (!this.catalog || detail.status !== "paused" || !await confirmDialog({ title: "恢复候补？", content: "恢复后将按本次恢复时间重新排队。" }))) return;
    if (action === "cancel" && !await confirmDialog({ title: "取消这条候补？", content: "后续提醒将停止。", danger: true })) return;
    if (!this.current(generation) || this.data.detail !== detail || !editable(detail)) return;
    void this.operate({ action, target: changeTarget(detail), send: operationId => waitlist.control({ operationId, action, intentId: detail.intentId, expectedRevision: detail.revision, confirmed: true }) });
  },
  onOpen(event: Tap) {
    const opportunityId = String(event.currentTarget.dataset.id);
    if (idOK(opportunityId)) void this.operate({ action: "open", send: operationId => waitlist.open({ opportunityId, operationId, confirmed: true }) });
  },
  onQuote(event: Tap) {
    if (this.data.pending || this.data.busy || this.data.detail && !editable(this.data.detail)) return;
    const observed = this.observation, choice = observed?.result.candidates.find(row => row.candidateId === event.currentTarget.dataset.id);
    if (!choice || !observed || !(Date.parse(choice.expiresAt) > serverNow())) {
      this.observation = undefined;
      this.setData({ candidates: [], match: "", note: "方案已过期，请按原清单重新查货。" });
      return;
    }
    const comparison = this.data.candidates.find(row => row.id === choice.candidateId)?.comparison;
    if (!comparison?.canContinue) {
      this.setData({ error: comparison?.blockingReason || "请重新核对原清单和所选方案" }); return;
    }
    void this.operate({ action: "quote", target: "intentId" in observed.source ? { kind: "intent", id: observed.source.intentId } : undefined,
      send: operationId => waitlist.quote({ operationId, confirmed: true, source: observed.source,
      candidateId: choice.candidateId, observedAt: choice.observedAt }) });
  },
  async onOrder() {
    const selection = this.selection, generation = this.generation;
    if (!selection?.quote || !this.current(generation) || !this.data.quoteReady || !this.quoteEvidence || this.data.busy || this.data.pending) return;
    const deadline = this.data.quoteDeadline;
    if (!(Date.parse(deadline) > serverNow())) {
      this.setData({ quoteReady: false, error: "方案办理已截止，请回原清单重新查货。" });
      return;
    }
    const review = this.data.quote, comparison = JSON.stringify(this.data.quoteComparison);
    const evidence = this.quoteEvidence;
    if (!await confirmDialog({ title: "确认当前报价并下单？", content: review, confirmText: "确认下单" })) return;
    const quoteId = selection.quote.quoteId;
    if (!this.current(generation) || selection !== this.selection) return;
    this.setData({ busy: true, error: "" });
    try { await this.verifyQuote(generation); }
    finally { if (this.current(generation)) this.setData({ busy: false }); }
    if (!this.current(generation) || selection !== this.selection) return;
    if (!this.data.quoteReady) return;
    if (this.data.quoteDeadline !== deadline || this.data.quote !== review) return toast("原选择或办理截止已变化，请重新核对原报价");
    if (JSON.stringify(this.data.quoteComparison) !== comparison) return toast("取还或附加服务安排已变化，请重新核对原报价");
    if (this.quoteEvidence !== evidence) return toast("原清单、逐行拆配、取还安排或费用明细已变化，请重新核对原报价。");
    if (!(Date.parse(deadline) > serverNow())) { this.setData({ quoteReady: false, error: "方案办理已截止，原报价仅供查阅。" }); return; }
    void this.operate({ action: "order", target: selection.intentId ? { kind: "intent", id: selection.intentId } : { kind: "quote", id: quoteId },
      send: operationId => waitlist.order({ operationId, confirmed: true, quoteId, quoteOperationId: selection.operationId }) });
  },
  onDelegate() {
    if (!this.catalog || this.data.mode !== "grants") return;
    try {
      const employeeId = this.data.staff.trim(), locationId = this.data.grantPlace, expiresAt = instant(this.data.grantTime, this.data.zone);
      if (!idOK(employeeId) || !locationId || !expiresAt || Date.parse(expiresAt) <= serverNow()) throw new Error("请填写员工、地点和授权截止时间");
      void this.operate({ action: "delegate", send: operationId => waitlist.delegate({ operationId, employeeId, locationId, expiresAt, confirmed: true }) });
    } catch (error) { this.fail(error); }
  },
  onRevoke(event: Tap) {
    const delegationId = String(event.currentTarget.dataset.id);
    if (this.data.grants.some(row => row.id === delegationId && row.active)) void this.operate({ action: "revoke", send: operationId => waitlist.revoke({ delegationId, confirmed: true, operationId }) });
  }
});
