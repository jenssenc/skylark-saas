/** 从正式个人客户档案进入。只在受托地点查询和变更需求，短信同意、报价与下单留给本人。 */
import type { RentalCurrency, RentalFulfillmentMode } from "@rental-os/shared";
import type { WaitlistDetail, WaitlistFields, WaitlistIntent, WaitlistLine, WaitlistNoticeReason } from "@rental-os/rental-core/clients/staff";
import { listItemGroups } from "../../api/context";
import { getCustomer } from "../../api/customers";
import { getOrder } from "../../api/orders";
import { captureWaitlist, mayDelegate, mayReadCustomerWaitlist, takeWaitlistBooking, waitlist, type Operation } from "../../api/waitlist";
import { cachedContext, contextEvents, loadContext } from "../../core/context";
import { serverNow } from "../../core/clock";
import { can, currentSession, sessionEvents } from "../../core/session";
import { ApiError } from "../../core/http";
import { newKey } from "../../core/keys";
import { themeBehavior } from "../../core/theme-behavior";
import { allocationStatusLabel, fulfillmentModeLabel, orderStatusLabel } from "../../core/labels";
import { formatBusinessDateTime, splitInstant, zonedToInstant, zoneSupported } from "../../core/time";
import { back, buildUrl, confirmDialog, navigate, redirect, requireSignIn, ROUTES, toast } from "../../core/ui";
import { compareCandidate, duplicateServiceIds } from "./comparison";

type Pick = WechatMiniprogram.PickerChange;
type Tap = WechatMiniprogram.TouchEvent;
const statuses = { active: "等待中", paused: "已暂停", converted: "已转单", expired: "已到期", cancelled: "已取消" };
function editable(row: WaitlistDetail) {
  return !row.associationPending && !row.orderId && row.quoteStage !== "consumed" && row.orderState !== "unknown" && row.orderState !== "observed"
    && Date.parse(row.expiresAt) > serverNow()
    && (row.status === "active" || row.status === "paused");
}
const orderStates = { observed: "原单已核实", not_observed: "本次未观察到可核原单", unknown: "原单状态待核" };
const orderStateText = (state: WaitlistDetail["orderState"]) => state && orderStates[state] || "未提供原单核对状态";
const matches = { available: "有可选方案", incomplete: "尚未查全", shortage: "整单缺货", unsupported: "条件不支持", restricted: "资格受限", unavailable: "暂时无法核对" };
const plans = { original: "原清单方案", reschedule: "改期方案", location: "其他履约地点", substitute: "替代型号" };
const stockLabels = { satisfied: "库存已满足", blocked: "缺件受阻", unknown: "库存待核" };
function latestMatch(row: WaitlistIntent) {
  if (row.lastMatchState === "not_observed") return "最近整单匹配 · 尚无整单匹配记录";
  const match = row.lastMatchState === "unknown" ? undefined : row.lastMatch;
  if (!match) return "最近整单匹配 · 状态待核";
  return ["最近整单匹配", matches[match.status], formatBusinessDateTime(match.observedAt, row.fields.demand.timeZone),
    "原观察修订 " + match.revision, match.complete ? "本次匹配已查全" : "本次核对及展示范围受限", ...match.reasons].join(" · ");
}
const stages = { accepted: "渠道已受理", delivered: "提醒已送达", skipped: "该次提醒已跳过", pending: "提醒待处理", queued: "提醒已入队", failed: "提醒发送失败", unknown: "提醒结果待核" };
const actions: Record<string, string> = { register: "登记", revise: "修订", pause: "暂停", resume: "恢复", cancel: "取消", expire: "到期", convert: "转单", order: "转单" };
const origins = { personal: "本人", delegated: "员工代办", system: "系统" };
function locationScope() {
  const context = cachedContext();
  return context && JSON.stringify([context.workspaceId, context.currentLocationId,
    context.locations.map(row => [row.id, row.status]).sort((a, b) => a[0].localeCompare(b[0]))]);
}
const noticeReasons: Record<WaitlistNoticeReason, string> = {
  supply_lost: "整单已无法满足", supply_changed: "可选方案或报价依据已变化",
  invalid_source: "原提醒来源不一致", notice_unavailable: "原提醒依据暂不可用",
  authority_changed: "发送授权已变化", permission_unavailable: "暂时无法核实发送权限",
  intent_changed: "候补条件已变化", opportunity_expired: "机会已过期", not_consented: "该次提醒依据为未同意短信",
  channel_unavailable: "短信渠道或模板未就绪", frequency_limited: "该次提醒依据为限频", contact_changed: "联系方式已变化",
  contact_unavailable: "联系方式不可用", channel_failed: "发送失败", delivery_unknown: "送达结果待核"
};
type Specification = { key: string; value: string };
const currencies: RentalCurrency[] = ["CNY", "HKD", "MOP", "TWD", "SGD", "USD", "EUR"];
const clocks = (zone: string, fields?: WaitlistFields) => {
  const d = fields?.demand;
  return [d?.startAt, d?.endAt, d?.earliestStartAt, d?.latestStartAt, fields?.expiresAt].map((original, i) => ({
    label: ["起租", "归还", "最早起租", "最晚起租", "候补截止"][i], original: original ?? "", ...splitInstant(original, zone) }));
};
const fresh = () => ({
  busy: false, error: "", pending: "", customer: "", employee: "", delegation: "", page: 1, more: false, note: "", match: "", readOnly: false,
  rows: [] as Array<{ id: string; text: string }>, materials: [] as Array<{ id: string; name: string; specs: Specification[] }>,
  places: [] as Array<{ id: string; name: string; zone: string }>, modes: [] as Array<{ id: RentalFulfillmentMode; name: string }>,
  materialChoices: [] as string[], placeChoices: [] as string[], modeChoices: [] as string[], placeIndex: 0, modeIndex: 0, currencyIndex: 0,
  editing: false, place: "", placeName: "", mode: "", modeName: "", zone: "", clocks: [] as ReturnType<typeof clocks>,
  lines: [] as WaitlistLine[], descriptions: [] as string[], specs: [] as Specification[][], budget: "", currency: "",
  customerAddress: false, retained: "", serviceIssue: "", directoryIssue: "", canEditDemand: false, bookingPending: false,
  detail: null as WaitlistDetail | null, summary: "", history: [] as string[], notices: [] as Array<{ id: string; text: string }>,
  order: "", fulfillment: "", returnToOrder: false, single: false, editable: false, deadlineReached: false,
  candidates: [] as Array<{ id: string; label: string; plan: string; comparison: ReturnType<typeof compareCandidate> }>,
  receipt: null as { intentId: string; operationId: string; text: string } | null, receiptCustomer: "", receiptNote: ""
});
Page({
  behaviors: [themeBehavior], data: { ...fresh(), currencies: ["选择币种", ...currencies] },
  customerId: "", intent: "", focusIntent: "", booking: "", generation: 0, visible: false, unsubscribe: undefined as (() => void) | undefined,
  unsubscribeLocation: undefined as (() => void) | undefined, locationScope: undefined as string | undefined,
  sourceOrder: "", sourceWorkspace: "",
  owner: undefined as ReturnType<typeof captureWaitlist> | undefined,
  intentTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  clearDeadline() {
    if (this.intentTimer !== undefined) clearTimeout(this.intentTimer);
    this.intentTimer = undefined;
  },
  watchDeadline(version: number, row: WaitlistDetail) {
    if (row.status !== "active" && row.status !== "paused") return;
    const check = () => {
      if (!this.current(version) || this.data.detail !== row) return;
      const remaining = Date.parse(row.expiresAt) - serverNow();
      if (remaining > 0) this.intentTimer = setTimeout(check, Math.min(remaining, 2147483647));
      else this.setData({ deadlineReached: true, editable: false, candidates: [], match: "" });
    };
    check();
  },
  onLoad(query: Record<string, string>) {
    this.customerId = query.id;
    this.intent = query.intent ?? "";
    this.focusIntent = query.focus ?? "";
    this.sourceOrder = query.order ?? "";
    this.sourceWorkspace = query.workspace ?? "";
    this.booking = query.booking ?? "";
    this.unsubscribe = sessionEvents.on(event => {
      if (event.type === "refreshed" && this.owner?.current()) return;
      this.clearDeadline();
      this.generation++; this.owner = undefined;
      this.setData({ ...fresh(), error: "身份、空间或权限范围已变化，请重新核对客户" });
    });
    this.unsubscribeLocation = contextEvents.on(() => {
      if (!this.visible || !this.owner) return;
      const scope = locationScope();
      // 首次加载地点目录只补齐本次读取的范围，已有范围改变则丢弃旧清单和表单。
      if (this.locationScope === undefined) { this.locationScope = scope; return; }
      if (scope === this.locationScope) return;
      this.clearDeadline();
      this.generation++; this.owner = undefined;
      this.setData({ ...fresh(), error: "地点范围已变化，请重新核对客户和原候补" });
    });
  },
  onShow() { this.visible = true; this.onRetryRead(); },
  onRetryRead() {
    if (!this.visible || this.data.busy) return;
    const destination = buildUrl(ROUTES.waitlist, { id: this.customerId, intent: this.intent, focus: this.focusIntent,
      order: this.sourceOrder, workspace: this.sourceWorkspace, booking: this.booking });
    if (requireSignIn(destination)) void this.load();
  },
  onHide() { this.visible = false; this.clearDeadline(); this.generation++; this.owner = undefined; this.setData(fresh()); },
  onUnload() { this.visible = false; this.clearDeadline(); this.unsubscribe?.(); this.unsubscribeLocation?.(); this.generation++; this.owner = undefined; },
  current(version: number) {
    return this.visible && version === this.generation && !!this.owner?.current() && this.locationScope === locationScope();
  },
  fail(error: unknown) {
    if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
      this.clearDeadline();
      const pending = error.status !== 401 && this.owner?.current() ? this.data.pending : "";
      this.setData({ ...fresh(), pending });
    }
    this.setData({ error: error instanceof Error ? error.message : "读取失败，请重新核对" });
  },
  async load() {
    this.clearDeadline();
    const version = ++this.generation;
    this.locationScope = locationScope();
    this.setData({ ...fresh(), busy: true });
    try {
      this.owner = captureWaitlist();
      const workspace = currentSession()?.currentWorkspaceId;
      if (!workspace || this.sourceWorkspace && this.sourceWorkspace !== workspace)
        throw new Error("经营空间已变化，请在原空间重新进入候补");
      this.sourceWorkspace = workspace;
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,190}$/.test(this.customerId)) throw new Error("请从客户资料重新进入");
      // 原收据只带定位。普通客户清单的读取权和原客户校验仍在后续逐次执行。
      if (this.focusIntent && (this.intent || this.booking || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,190}$/.test(this.focusIntent)))
        throw new Error("原候补定位无效，请从原客户清单重新进入");
      if (this.intent) {
        if (!can("rental-os:order:view") || !/^[a-zA-Z0-9_.:-]{1,191}$/.test(this.intent)) throw new Error("请从订单重新打开原候补");
        this.setData({ readOnly: true });
      } else {
        if (!mayReadCustomerWaitlist()) throw new Error("请核对客户和候补查看权限");
        this.setData({ readOnly: !mayDelegate(), pending: mayDelegate() ? this.owner.pending()?.operationId ?? "" : "" });
        const customer = await getCustomer(this.customerId);
        if (!this.current(version)) return;
        if (customer.id !== this.customerId || customer.customerType !== "personal" || customer.status !== "active") throw new Error("请选择当前可办理的普通个人客户");
        this.setData({ customer: customer.name });
      }
      // 目录辅助辨认型号和地点，并供新条件选择。原意向、报价及取还依据仍沿原件读取。
      const [settings, catalog] = await Promise.allSettled([
        loadContext(),
        can("rental-core:catalog:view", "rental-core:catalog:manage", "rental-os:order:view", "rental-os:order:create")
          ? listItemGroups(true) : Promise.resolve([])
      ]);
      if (!this.current(version)) return;
      for (const result of [settings, catalog]) {
        if (result.status === "rejected" && result.reason instanceof ApiError && result.reason.status === 401) throw result.reason;
      }
      const context = settings.status === "fulfilled" ? settings.value : undefined;
      const products = catalog.status === "fulfilled" ? catalog.value.filter(row => row.status === "enabled") : [];
      const places = context?.locations.map(item => ({ id: item.id, name: item.name, zone: item.timezone ?? "" })) ?? [];
      const modes = context?.fulfillmentModes.map(id => ({ id, name: fulfillmentModeLabel(id) })) ?? [];
      const canEditDemand = !this.data.readOnly && !!products.length && !!modes.length && places.some(p => p.zone && zoneSupported(p.zone));
      // 原生选择器以空项起步，首个实际选项从索引 1 开始。
      this.setData({ employee: currentSession()!.user.id,
        places, modes, canEditDemand, bookingPending: !this.data.readOnly && !!this.booking,
        materialChoices: ["选择商品", ...products.map(row => row.name + " · " + (row.code?.trim() || row.id))],
        placeChoices: ["选择委托地点", ...places.map(row => row.name)], modeChoices: ["选择履约方式", ...modes.map(row => row.name)],
        directoryIssue: this.data.readOnly || canEditDemand ? "" : "暂时无法核对可办的型号、地点或履约方式。可查看原候补，登记或修改条件前请重新读取。",
        customerAddress: context?.deliveryDestination === "customer_address",
        materials: products.map(({ id, name, code, attributes }) => ({ id, name: name + " · " + (code?.trim() || id),
          specs: Object.entries(attributes ?? {}).filter(([key, value]) => ["string", "boolean", "number"].includes(typeof value)
            && !!key.trim() && key.length <= 64 && !!String(value).trim() && String(value).length <= 128
            && !["__proto__", "prototype", "constructor"].includes(key)).map(([key, value]) => ({ key, value: String(value) })) })) });
      if (this.intent) return await this.detail(this.intent);
      if (this.focusIntent) return await this.detail(this.focusIntent);
      if (this.data.readOnly) return await this.list(1);
      if (this.booking && !this.data.pending && canEditDemand) {
        const demand = takeWaitlistBooking(this.booking);
        this.booking = "";
        this.setData({ bookingPending: false });
        const place = this.data.places.find(p => p.id === demand?.fulfillmentLocationId);
        const mode = this.data.modes.find(m => m.id === demand?.fulfillmentMode);
        if (!demand || !place || !mode || place.zone !== demand.timeZone || !zoneSupported(place.zone)
          || demand.lines.some(line => !this.data.materials.some(item => item.id === line.itemGroupId)))
          throw new Error("原接待清单、营业时区或权限已变化，请返回订单核对");
        this.setData({ editing: true, place: place.id, placeName: place.name, placeIndex: places.findIndex(row => row.id === place.id) + 1,
          mode: mode.id, modeName: mode.name, modeIndex: modes.findIndex(row => row.id === mode.id) + 1,
          zone: place.zone, clocks: clocks(place.zone, { demand }), note: "已带入接待清单，请核对客户、委托地点和租期" });
        this.renderLines(demand.lines);
        return;
      }
      await this.list(1);
    } catch (error) { if (this.visible && version === this.generation) this.fail(error); }
    finally { if (this.visible && version === this.generation) this.setData({ busy: false }); }
  },
  product(id?: string) { return this.data.materials.find(item => item.id === id)?.name ?? (id ? "商品资料待核 · " + id : "待核"); },
  stockNotes({ reasons, shortages }: NonNullable<WaitlistDetail["lastObservation"]>, lines?: WaitlistLine[]) {
    const general = reasons.filter(reason => !shortages.some(pool => pool.recoveryReasons?.includes(reason)));
    return [...general, ...shortages.map(pool => {
      const ids = pool.lineIds?.length ? pool.lineIds : lines?.length === 1 && lines[0].lineId === pool.lineId ? [pool.lineId] : [];
      const affected = (lines ?? []).flatMap((line, index) => ids.includes(line.lineId)
        ? ["第 " + (index + 1) + " 行 · " + this.product(line.itemGroupId)] : []);
      const references = ids.length > 0 && new Set(ids).size === ids.length && affected.length === ids.length
        ? affected.join("、") : "待核实";
      const basis = pool.recoveryReasons?.length ? "查货时 · " + pool.recoveryReasons.join(" · ") : "缺少预计恢复依据";
      return [this.product(pool.itemGroupId), "整池缺量 " + (pool.missingQuantity ?? "待核"), pool.reason, "涉及原清单行 " + references, basis].join(" · ");
    })];
  },
  location(id: string) { return this.data.places.find(item => item.id === id)?.name ?? id; },
  services(rows: WaitlistFields["demand"]["services"], zone: string) {
    return (rows ?? []).map(row => ["增值服务 " + row.serviceId + " × " + row.quantity,
      row.serviceLocationId && this.location(row.serviceLocationId),
      row.scheduledStartAt && row.scheduledEndAt && formatBusinessDateTime(row.scheduledStartAt, zone) + " 至 " + formatBusinessDateTime(row.scheduledEndAt, zone)
    ].filter(Boolean).join(" · "));
  },
  async list(page: number) {
    const version = this.generation;
    if (!this.current(version) || !this.data.customer) return;
    this.clearDeadline();
    this.setData({ busy: true, error: "", match: "", candidates: [], detail: null, rows: [], editing: false, history: [], notices: [], order: "", fulfillment: "", summary: "", lines: [], descriptions: [], serviceIssue: "", deadlineReached: false });
    try {
      const result = await waitlist.list({ page, pageSize: 50, customerId: this.customerId });
      if (!this.current(version)) return;
      if (result.page !== page || result.pageSize !== 50 || result.items.some(row => row.customerId !== this.customerId))
        throw new Error("客户或分页范围已变化，请重新读取");
      this.setData({ page, more: result.pageSize * page < result.total, rows: result.items.map(row => ({
        id: row.intentId, text: [statuses[row.status], row.fields.demand.lines.map(line => this.product(line.itemGroupId) + " × " + line.quantity).join("、"),
          formatBusinessDateTime(row.fields.demand.startAt, row.fields.demand.timeZone), "原单核对 · " + orderStateText(row.orderState)].join(" · ") + "\n" + latestMatch(row) })) });
    } catch (error) { if (this.current(version)) this.fail(error); }
    finally { if (this.current(version)) this.setData({ busy: false }); }
  },
  async onPage(event: Tap) {
    const version = this.generation, page = Number(event.currentTarget.dataset.page) || 1;
    if (this.data.busy || !this.data.customer) return;
    if (this.data.editing && !await confirmDialog({ title: "放弃本次编辑？", content: "返回清单将丢弃未保存的候补条件。" })) return;
    if (this.current(version)) {
      this.focusIntent = "";
      this.setData({ note: "" });
      await this.list(page);
    }
  },
  onOpen(event: Tap) {
    const id = String(event.currentTarget.dataset.id);
    if (!this.data.busy && this.data.rows.some(row => row.id === id)) void this.detail(id);
  },
  onHistory(event: Tap) {
    const { detail, busy } = this.data;
    const page = Number(event.currentTarget.dataset.page);
    if (!busy && detail && Number.isInteger(page) && page > 0 && page <= 100000) void this.detail(detail.intentId, page);
  },
  async detail(id: string, page = 1) {
    const version = this.generation;
    if (!this.current(version)) return;
    this.clearDeadline();
    this.setData({ busy: true, error: "", match: "", candidates: [], detail: null, editing: false, order: "", fulfillment: "", summary: "", history: [], notices: [], receiptCustomer: "", receiptNote: "", deadlineReached: false });
    try {
      const row = await waitlist.detail(id, { page, pageSize: 10 });
      if (!this.current(version)) return;
      if (row.intentId !== id || row.page !== page || row.pageSize !== 10) throw new Error("请重新核对原候补和页码");
      if (row.customerId !== this.customerId) {
        if (this.data.receipt?.intentId !== id || !mayReadCustomerWaitlist() || !row.customerId
          || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,190}$/.test(row.customerId)) throw new Error("请重新选择原客户");
        this.setData({ receiptCustomer: row.customerId, receiptNote: "已核实的原操作属于另一位客户，请进入该客户的原候补核对。" });
        return;
      }
      if (this.sourceOrder && (!can("rental-os:order:view") || row.orderId !== this.sourceOrder))
        throw new Error("原订单与候补的关联暂时无法核实，请返回原订单核对");
      // 离开到原订单再回来仍复读选中的意向，不能悄悄退回客户清单第一页。
      if (!this.intent) this.focusIntent = id;
      const d = row.fields.demand;
      const at = (iso: string) => formatBusinessDateTime(iso, d.timeZone);
      const single = (!d.returnLocationId || d.returnLocationId === d.fulfillmentLocationId)
        && !d.alternativeLocations?.some(p => p.fulfillmentLocationId !== d.fulfillmentLocationId || p.returnLocationId && p.returnLocationId !== d.fulfillmentLocationId)
        && !d.services?.some(item => item.serviceLocationId && item.serviceLocationId !== d.fulfillmentLocationId);
      const order = can("rental-os:order:view") && row.orderState !== "unknown" ? row.orderId ?? "" : "";
      this.setData({ detail: row, single, order, returnToOrder: !!this.sourceOrder, editable: editable(row),
        serviceIssue: duplicateServiceIds(d.services).length ? "同一增值服务在一次报价中只能出现一行，请核对时段与地点，移除重复行并用数量表达多份。请由客户本人在原清单修正服务。" : "",
        summary: [statuses[row.status] + " · 修订 " + row.revision, "原单核对 · " + orderStateText(row.orderState),
          row.orderState === "unknown" && "原单依据缺失或当前不可见，请核对原操作。",
          row.orderState === "not_observed" && "继续办理前，请沿原号核对已提交操作及原单结果。",
          this.location(d.fulfillmentLocationId) + " → " + this.location(d.returnLocationId ?? d.fulfillmentLocationId),
          order && row.associationPending && "订单已成立，候补关联待补齐，请核对原订单。",
          fulfillmentModeLabel(d.fulfillmentMode), "原候补租期 " + at(d.startAt) + " 至 " + at(d.endAt) + " · " + d.timeZone, "截止 " + at(row.expiresAt),
          can("rental-os:order:view") && row.quoteExpiresAt && "报价有效至 " + at(row.quoteExpiresAt),
          can("rental-os:order:view") && row.selectionExpiresAt && "方案办理截止 " + at(row.selectionExpiresAt),
          "登记清单行数 " + d.lines.length, ...d.lines.map(line => this.describe(line, d.lines)), d.budget && "预算 " + d.budget.amount + " " + d.budget.currency,
          "入队 " + at(row.queuedAt), row.fields.consent?.sms ? "本人已同意提醒" : "未开启提醒",
          (d.earliestStartAt || d.latestStartAt) && "弹性起租 " + at(d.earliestStartAt ?? d.startAt) + " 至 " + at(d.latestStartAt ?? d.startAt),
          ...this.services(d.services, d.timeZone),
          ...(d.alternativeLocations ?? []).map(option => "备选 " + fulfillmentModeLabel(option.fulfillmentMode) + " · " + this.location(option.fulfillmentLocationId) + " → " + this.location(option.returnLocationId ?? option.fulfillmentLocationId)),
          latestMatch(row),
          row.lastObservation ? "最近原样库存观察 · " + at(row.lastObservation.observedAt) : "尚无原样库存观察",
          ...(row.lastObservation ? this.stockNotes(row.lastObservation, d.lines) : []),
          row.lastObservation && !row.lastObservation.shortages.length && "本次原样观察未列缺件，当前整单可租性和资格仍须重新核对。",
          "候补不锁库存，成交前由客户本人重新核对。"].filter(Boolean).join("\n"),
        history: row.history.map(event => ["修订 " + event.revision, origins[event.source], actions[event.action] ?? event.action,
          "办理时间 " + at(event.occurredAt),
          "原入队时间 " + (event.queuedAt && Number.isFinite(Date.parse(event.queuedAt)) ? at(event.queuedAt) : "待核实")].join(" · ")),
        notices: row.opportunities.map(notice => ({ id: notice.opportunityId, text: [stages[notice.status], "机会编号 " + notice.opportunityId,
          "修订 " + notice.revision, "观察于 " + at(notice.observedAt), "截止 " + at(notice.expiresAt),
          notice.revision !== row.revision && "该提醒对应其他修订，请核对当前候补条件。",
          Date.parse(notice.expiresAt) <= serverNow() && "该机会已过期",
          notice.reason && "该次提醒原因 · " + (noticeReasons[notice.reason] ?? "提醒原因待核实"), notice.acceptedAt && "受理 " + at(notice.acceptedAt),
          notice.deliveredAt && "送达 " + at(notice.deliveredAt), notice.openedAt && "已打开 " + at(notice.openedAt)].filter(Boolean).join(" · ") })) });
      this.watchDeadline(version, this.data.detail!);
      if (order) void this.readFulfillment(row, order, version);
    } catch (error) { if (this.current(version)) this.fail(error); }
    finally { if (this.current(version)) this.setData({ busy: false }); }
  },
  async readFulfillment(row: WaitlistDetail, id: string, version: number) {
    // 翻页后回到同一修订也已是新快照，旧履约请求不能覆盖重新读取的结果。
    const current = () => this.current(version) && can("rental-os:order:view") && this.data.order === id
      && this.data.detail === row && row.orderState !== "unknown";
    if (!current()) return;
    try {
      const [order, source] = await Promise.all([getOrder(id), waitlist.orderSource(id)]);
      if (!current()) return;
      if (order.id !== id || order.tenantId !== currentSession()?.tenant.tenantId || order.customerType !== "personal"
        || order.customerId !== row.customerId || (row.quoteId && row.quoteId !== order.quoteId) || source.orderId !== id
        || source.source !== "intent" || source.intentId !== row.intentId || !plans[source.kind]
        || source.revision !== (row.associationPending ? row.revision : row.revision - 1)) throw new Error();
      const zone = row.fields.demand.timeZone;
      const at = (iso?: string) => iso && Number.isFinite(Date.parse(iso)) ? formatBusinessDateTime(iso, zone) : "未提供";
      const due = order.carrierRentalDueAt ?? order.effectiveEndAt ?? order.endAt;
      // 拆批归还按原分配逐笔列出，缺少取还凭据的历史单不以预约时间代替。
      const handovers = order.allocations.filter(item => ["picked_up", "returned", "consumed"].includes(item.status)).map(item => {
        const line = order.lines.find(line => line.id === item.orderLineId);
        const pickup = item.metadata?.pickupReceipt, returned = item.metadata?.returnReceipt;
        if (item.orderId !== id || !line || pickup && pickup.orderLineId !== line.id || returned && returned.orderLineId !== line.id) throw new Error();
        return [item.metadata?.itemGroupName || item.itemGroupId || line.itemGroupName, "× " + item.quantity, allocationStatusLabel(item.status),
          "实际领取 " + at(pickup?.pickedUpAt), item.status === "returned" && "实际归还 " + at(returned?.returnedAt), returned?.batchId].filter(Boolean).join(" · ");
      });
      this.setData({ fulfillment: [order.orderNo + " · " + orderStatusLabel(order.status), plans[source.kind] + " · 修订 " + source.revision,
        "订单清单 " + order.lines.map(line => line.itemGroupName + " × " + line.quantity + (line.cancelledQuantity ? "（已取消 " + line.cancelledQuantity + "）" : "")).join("、"),
        "下单约定租期 " + at(order.startAt) + " 至 " + at(order.endAt) + " · " + zone,
        order.fulfillmentLocationName + " → " + (order.returnLocationName ?? order.fulfillmentLocationName),
        due !== order.endAt && "约定归还 " + at(due), ...handovers,
        order.status === "cancelled" && [order.cancellationReason || "已撤单", at(order.cancelledAt), "原候补保留转单记录，重新找货需客户本人确认。"].join(" · ")
      ].filter(Boolean).join("\n") });
    } catch {
      if (current()) this.setData({ fulfillment: "暂时无法核对成交与交接，请查看原订单。" });
    }
  },
  onOrder() {
    const workspace = currentSession()?.currentWorkspaceId, { detail, order } = this.data;
    if (!this.current(this.generation) || !workspace || !order || detail?.orderState === "unknown" || detail?.orderId !== order
      || detail.customerId !== this.customerId || !can("rental-os:order:view")) return;
    const url = buildUrl(ROUTES.order, { id: order, waitlistCustomer: this.customerId, waitlistWorkspace: workspace });
    if (this.sourceOrder === order && this.sourceWorkspace === workspace) {
      const pages = getCurrentPages();
      const previous = pages[pages.length - 2];
      const options = (previous as { options?: Record<string, string> } | undefined)?.options;
      if (previous?.route === ROUTES.order.slice(1) && options?.id === order) return back(url);
      return redirect(url);
    }
    navigate(url);
  },
  describe(line: WaitlistLine, lines: WaitlistLine[]) {
    const index = lines.findIndex(row => row.lineId === line.lineId), parent = lines.findIndex(row => row.lineId === line.parentLineId);
    return [index < 0 ? "需求行 " + line.lineId : "第 " + (index + 1) + " 行 · " + line.lineId, this.product(line.itemGroupId) + " × " + line.quantity,
      line.parentLineId && (parent < 0 ? "配套主行待核 · " + line.parentLineId : "配套于第 " + (parent + 1) + " 行 · " + this.product(lines[parent].itemGroupId) + " · " + line.parentLineId),
      line.pricingGroupId && "租赁选项 " + line.pricingGroupId, line.usageQuantity && "使用量 " + line.usageQuantity, line.pricingUnit,
      ...Object.entries(line.requirements ?? {}).map(([key, value]) => key + " " + value), ...(line.alternativeItemGroupIds ?? []).map(id => "可替代 " + this.product(id))].filter(Boolean).join(" · ");
  },
  onEdit() {
    if (this.data.busy || this.data.pending || this.data.readOnly || !this.data.canEditDemand || !this.current(this.generation) || !mayDelegate()) return;
    const row = this.data.detail, d = row?.fields.demand;
    if (row && (!this.data.single || !editable(row))) return;
    const place = this.data.places.find(p => p.id === d?.fulfillmentLocationId);
    const zone = d?.timeZone ?? place?.zone ?? "", lines = d ? d.lines.map(item => ({ ...item })) : [];
    if (row && (!zone || !zoneSupported(zone))) return toast("原营业时区不可用");
    this.setData({ editing: true, error: "", match: "", candidates: [], note: "", zone, place: d?.fulfillmentLocationId ?? "", placeName: place?.name ?? "",
      placeIndex: this.data.places.findIndex(row => row.id === d?.fulfillmentLocationId) + 1,
      modeIndex: this.data.modes.findIndex(row => row.id === d?.fulfillmentMode) + 1, currencyIndex: currencies.findIndex(code => code === d?.budget?.currency) + 1,
      mode: d?.fulfillmentMode ?? "", modeName: d ? fulfillmentModeLabel(d.fulfillmentMode) : "", clocks: zone ? clocks(zone, row?.fields) : [],
      retained: d ? [...this.services(d.services, zone), ...(d.alternativeLocations ?? []).map(p => "备选 " + fulfillmentModeLabel(p.fulfillmentMode))].join("\n") : "",
      serviceIssue: duplicateServiceIds(d?.services).length ? "同一增值服务在一次报价中只能出现一行，请核对时段与地点，移除重复行并用数量表达多份。请由客户本人在原清单修正服务。" : "",
      budget: d?.budget?.amount.toString() ?? "", currency: d?.budget?.currency ?? "" });
    this.renderLines(lines);
  },
  renderLines(lines: WaitlistLine[]) {
    const specs = lines.map(line => {
      const options = this.data.materials.find(item => item.id === line.itemGroupId)?.specs ?? [];
      const original = Object.entries(line.requirements ?? {}).map(([key, value]) => ({ key, value }));
      return [...original, ...options.filter(option => !original.some(item => item.key === option.key))];
    });
    // 候选只属于产生它的完整清单，编辑后须重新查货。
    this.setData({ lines, specs, descriptions: lines.map(line => this.describe(line, lines)), match: "", candidates: [] });
  },
  onSpec(event: Tap) {
    const { lines, busy, specs } = this.data;
    const { index, spec } = event.currentTarget.dataset;
    const line = lines[index], option = specs[index]?.[spec];
    if (busy || !line || !option) return;
    const next = { ...line.requirements };
    if (Object.prototype.hasOwnProperty.call(next, option.key)) delete next[option.key];
    else if (Object.keys(next).length < 32) next[option.key] = option.value;
    else return toast("每行最多选择 32 个必要规格");
    line.requirements = Object.keys(next).length ? next : undefined;
    this.renderLines(lines);
  },
  onClearClock(event: Tap) {
    const clocks = this.data.clocks, index = Number(event.currentTarget.dataset.index);
    if (this.data.busy || index < 2 || !clocks[index]) return;
    clocks[index] = { ...clocks[index], date: "", time: "" };
    this.setData({ clocks, match: "", candidates: [] });
  },
  onPick(event: Pick) {
    if (this.data.busy) return;
    const i = Number(event.detail.value), { field, index } = event.currentTarget.dataset;
    this.setData({ match: "", candidates: [] });
    if (field === "place" && !this.data.detail) {
      if (i === 0) return this.setData({ place: "", placeName: "", placeIndex: 0, zone: "", clocks: [] });
      const place = this.data.places[i - 1];
      if (!place?.zone || !zoneSupported(place.zone)) return toast("请核对营业时区");
      this.setData({ place: place.id, placeName: place.name, placeIndex: i, zone: place.zone, clocks: clocks(place.zone) });
    } else if (field === "mode") {
      const mode = this.data.modes[i - 1];
      if (i !== 0 && !mode) return;
      this.setData({ mode: mode?.id ?? "", modeName: mode?.name ?? "", modeIndex: i });
    } else if (field === "currency") this.setData({ currency: currencies[i - 1] ?? "", currencyIndex: i });
    else if (field === "date" || field === "time") {
      const values = this.data.clocks;
      if (!values[index]) return;
      values[index][field as "date" | "time"] = String(event.detail.value);
      this.setData({ clocks: values });
    } else if (field === "product" || field === "alt") {
      const lines = this.data.lines, parent = lines[index], id = this.data.materials[i - 1]?.id;
      if (!id) return;
      if (field === "alt" && parent) {
        const selected = new Set(parent.alternativeItemGroupIds);
        if (!selected.delete(id) && selected.size < 12 && id !== parent.itemGroupId) selected.add(id);
        parent.alternativeItemGroupIds = Array.from(selected);
      } else if (lines.length < 100) lines.push({ itemGroupId: id, quantity: 1, lineId: newKey("line"), ...(parent && { parentLineId: parent.lineId }) });
      this.renderLines(lines);
    }
  },
  onRemove(event: Tap) {
    const lines = this.data.lines, index = Number(event.currentTarget.dataset.index);
    if (!lines[index] || this.data.busy) return;
    if (lines.some(line => line.parentLineId === lines[index].lineId)) return toast("请先移除配套附件");
    lines.splice(index, 1);
    this.renderLines(lines);
  },
  onInput(event: WechatMiniprogram.Input) {
    if (this.data.busy) return;
    const { field, index } = event.currentTarget.dataset;
    if (field === "quantity" && this.data.lines[index]) {
      const lines = this.data.lines;
      lines[index].quantity = Number(event.detail.value);
      this.renderLines(lines);
    } else if (field === "delegation") this.setData({ delegation: event.detail.value, match: "", candidates: [] });
    else if (field === "budget") this.setData({ budget: event.detail.value, match: "", candidates: [] });
  },
  fields(): WaitlistFields {
    const { lines, clocks: inputs, zone, mode, place, budget, detail } = this.data;
    if (duplicateServiceIds(detail?.fields.demand.services).length) throw new Error("同一增值服务在一次报价中只能出现一行，请核对时段与地点，移除重复行并用数量表达多份。请由客户本人在原清单修正服务。");
    const fulfillmentMode = this.data.modes.find(option => option.id === mode)?.id;
    if (!place || !fulfillmentMode || !zoneSupported(zone) || !this.data.places.some(row => row.id === place && row.zone === zone)
      || !lines.length || lines.some(line => !Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > 100000))
      throw new Error("请核对委托地点、方式、商品和数量");
    const [startAt, endAt, earliestStartAt, latestStartAt, expiresAt] = inputs.map(item => {
      if (!item.date && !item.time) return undefined;
      const saved = splitInstant(item.original, zone);
      return item.original && saved.date === item.date && saved.time === item.time ? item.original : zonedToInstant(item.date, item.time, zone);
    });
    if (!startAt || !endAt || Date.parse(startAt) >= Date.parse(endAt) || Date.parse(earliestStartAt ?? startAt) > Date.parse(startAt)
      || Date.parse(latestStartAt ?? startAt) < Date.parse(startAt) || Date.parse(latestStartAt ?? startAt) - Date.parse(earliestStartAt ?? startAt) > 90 * 86400000)
      throw new Error("请核对租期，弹性范围须包含起租时间且最多 90 天");
    const delivery = [fulfillmentMode, ...detail?.fields.demand.alternativeLocations?.map(option => option.fulfillmentMode) ?? []]
      .some(option => option === "delivery" || option === "onsite_delivery");
    const deliveryAddressId = delivery ? detail?.fields.demand.deliveryAddressId : undefined;
    if (delivery && this.data.customerAddress && !deliveryAddressId) throw new Error("请由客户本人在原清单选择配送地址");
    const currency = currencies.find(value => value === this.data.currency);
    if (budget && (!currency || !/^\d+(?:\.\d{1,2})?$/.test(budget))) throw new Error("请核对预算与币种");
    return { demand: { ...detail?.fields.demand, lines, fulfillmentMode, fulfillmentLocationId: place, deliveryAddressId, startAt, endAt, timeZone: zone,
      earliestStartAt, latestStartAt, budget: budget && currency ? { amount: Number(budget), currency } : undefined }, expiresAt };
  },
  grant() {
    const delegationId = this.data.delegation.trim();
    if (this.data.readOnly || !mayDelegate() || !this.data.customer || !/^[a-zA-Z0-9_.:-]{1,191}$/.test(delegationId)) throw new Error("请输入客户本人签发的委托编号");
    return { customerId: this.customerId, delegationId };
  },
  async search() {
    const version = this.generation, row = this.data.detail;
    if (this.data.busy || this.data.pending || !this.current(version) || this.data.readOnly || !mayDelegate()) return;
    if (row && (!this.data.single || !editable(row)) || !this.data.editing && row?.status !== "active") return;
    this.setData({ busy: true, error: "", match: "", candidates: [] });
    try {
      const demand = this.data.editing ? this.fields().demand : row!.fields.demand;
      if (duplicateServiceIds(demand.services).length) throw new Error("同一增值服务在一次报价中只能出现一行，请核对时段与地点，移除重复行并用数量表达多份。请由客户本人在原清单修正服务。");
      const source = this.data.editing ? { demand } : { intentId: row!.intentId, expectedRevision: row!.revision };
      const result = await waitlist.search({ ...this.grant(), ...source });
      if (!this.current(version) || row && !editable(row)) return;
      const zone = this.data.editing ? this.data.zone : row!.fields.demand.timeZone;
      const at = (value: string) => formatBusinessDateTime(value, zone);
      const inventory = demand.lines.map((line, index) => {
        const rows = result.originalInventory?.filter(row => row.lineId === line.lineId) ?? [];
        const observed = rows.length === 1 && rows[0].itemGroupId === line.itemGroupId && rows[0].quantity === line.quantity
          ? rows[0] : undefined;
        return ["第 " + (index + 1) + " 行 · 原行 " + line.lineId,
          this.product(line.itemGroupId) + " × " + line.quantity + " " + (observed?.unit?.trim() || "单位待核"),
          observed ? stockLabels[observed.status] ?? stockLabels.unknown : stockLabels.unknown].join(" · ");
      });
      this.setData({ match: [matches[result.status], "观察于 " + at(result.observedAt) + " · " + zone,
        ...(!result.complete ? ["本次核对及展示范围受限，请核对原原因。"] : []),
        ...inventory,
        ...(!result.originalInventory?.length ? ["本次查货未提供原清单逐行库存，已满足行仍待核实"] : []),
        ...this.stockNotes(result, demand.lines),
        ...(result.originalInventory?.length ? ["逐行库存以查货时点为准。整单可租性和客户资格须在本人下单时重新核对。"] : [])].join("\n"),
        candidates: result.candidates.map(candidate => ({ id: candidate.candidateId, label: plans[candidate.kind], plan: [
          ...candidate.request.lines.map(item => [this.product(item.itemGroupId) + " × " + item.quantity, item.pricingGroupId, item.usageQuantity, item.pricingUnit].filter(value => value != null).join(" ")),
          ...this.services(candidate.request.services, zone)].join("\n"),
          comparison: compareCandidate(demand, candidate, { product: id => this.product(id), place: id => this.location(id), at, mode: fulfillmentModeLabel }) })) });
    } catch (error) { if (this.current(version)) this.fail(error); }
    finally { if (this.current(version)) this.setData({ busy: false }); }
  },
  async operate(command?: Operation) {
    const version = this.generation, owner = this.owner;
    if (!owner || this.data.busy || !this.current(version)) return;
    this.setData({ busy: true, error: "", ...(command ? { receipt: null, receiptCustomer: "", receiptNote: "" } : {}) });
    try {
      const receipt = await owner.run(() => this.current(version), this.data.pending, command);
      if (!this.current(version)) return;
      const id = receipt.intentId;
      if (!id) throw new Error("原收据缺少候补编号，请核对原操作");
      this.setData({ receipt: { intentId: id, operationId: receipt.operationId,
        text: [actions[receipt.action] ?? receipt.action, "原操作已核实", "候补编号 " + id, "修订 " + receipt.revision,
          receipt.status && "收据状态 " + statuses[receipt.status], receipt.expiresAt && "原收据候补截止 " + receipt.expiresAt,
          receipt.reserved === false && "候补不锁库存", receipt.operationId].filter(Boolean).join(" · ") },
        receiptCustomer: "", receiptNote: "", note: receipt.duplicate ? "已有相同有效需求，保留原排队时间" : "" });
      await this.detail(id);
    } catch (error) { if (this.current(version)) this.fail(error); }
    finally {
      if (this.current(version)) {
        this.setData({ busy: false });
        try { this.setData({ pending: owner.pending()?.operationId ?? "" }); } catch (error) { this.fail(error); }
      }
    }
  },
  onRecover() { if (this.data.pending && mayDelegate()) void this.operate(); },
  onReceipt() {
    const receipt = this.data.receipt, customerId = this.data.receiptCustomer;
    if (!receipt || !this.current(this.generation) || this.data.busy || this.data.pending || !mayReadCustomerWaitlist()) return;
    if (customerId && customerId !== this.customerId) {
      navigate(buildUrl(ROUTES.waitlist, { id: customerId, focus: receipt.intentId, workspace: currentSession()!.currentWorkspaceId }));
    } else void this.detail(receipt.intentId);
  },
  async onSave(event: Tap) {
    const action = String(event.currentTarget.dataset.action), row = this.data.detail, version = this.generation;
    if (this.data.busy || this.data.pending || this.data.readOnly || !mayDelegate() || !this.current(version)) return;
    if (row && (!this.data.single || !editable(row))) return;
    try {
      const grant = this.grant();
      if (action === "save") {
        const fields = this.fields();
        if (!await confirmDialog({ title: "确认受托办理？", content: "本次为 " + this.data.customer + " 办理候补。修改需求可能重新排队，提醒须客户本人另行确认。" })) return;
        if (!this.current(version) || this.data.delegation.trim() !== grant.delegationId || row !== this.data.detail || !this.data.editing) return;
        if (row && !editable(row)) return;
        if (row) await this.operate({ action: "revise", target: { intentId: row.intentId, revision: row.revision },
          send: operationId => waitlist.revise({ ...grant, fields, intentId: row.intentId, expectedRevision: row.revision, confirmed: true, operationId }) });
        else await this.operate({ action: "register", send: operationId => waitlist.register({ ...grant, fields, confirmed: true, operationId }) });
      } else if (row && (action === "cancel" || action === "pause" || action === "resume")) {
        if (action === "pause" && row.status !== "active" || action === "resume" && row.status !== "paused") return;
        const label = { pause: "暂停", resume: "恢复后按本次恢复时间重新排队", cancel: "取消候补并停止后续提醒" }[action];
        if (!await confirmDialog({ title: "确认受托变更？", content: this.data.customer + " · " + row.intentId + " · " + label })) return;
        if (!this.current(version) || this.data.detail !== row || !editable(row) || this.data.delegation.trim() !== grant.delegationId) return;
        await this.operate({ action, target: { intentId: row.intentId, revision: row.revision }, send: operationId => waitlist.control({
          ...grant, action, intentId: row.intentId, expectedRevision: row.revision, confirmed: true, operationId }) });
      }
    } catch (error) { if (this.current(version)) this.fail(error); }
  }
});
