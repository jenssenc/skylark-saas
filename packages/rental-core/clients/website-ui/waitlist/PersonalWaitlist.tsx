/** 本人中心与预约共用同一份候补。查货、登记、报价和建单分别由客户发起。 */
import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { formatRentalMoney, type ClientDeliveryAddressView, type ClientOrderView, type RentalQuoteSnapshotV1 } from "@rental-os/shared";
import type { PublicCatalogResponse, WaitlistCandidate, WaitlistDelegation, WaitlistDemand, WaitlistDetail, WaitlistMatch,
  WaitlistNoticeReason, WaitlistPage, WaitlistReceipt, WaitlistSearch, WaitlistStatus, WaitlistQuote, WaitlistQuoteSelection } from "@rental-os/rental-core/clients/website";
import { useSite } from "../SiteContext";
import { allocationStatusLabel, orderStatusLabel } from "../i18n";
import { useAuth } from "../AuthContext";
import { orderPath, PersonalWorkspace, readPersonalWorkspaces, waitlistRenewPath } from "../components/PersonalWorkspace";
import { AuthError, captureCustomerHostSession, sessionApi, waitlistApi } from "../data/authClient";
import { knownMoney } from "../data/money";
import { originalBookingModeLabel } from "../features/ai-native/booking-handoff";
import { clientQuoteCatalogTimeZone } from "../features/ai-native/client-quote-time";
import { DemandEditor, readTime, wallTime } from "./DemandEditor";
import { candidateAllocationState, candidateServiceState, candidateServicesMatchQuote, duplicateServiceIds, CandidateComparison } from "./CandidateComparison";
import { OrderProgress } from "./OrderProgress";
import { productSeed, validId } from "./entry";
import { useWaitlistCommand, type Owner } from "./useWaitlistCommand";
import "./waitlist.css";

const states = { active: ["等待中", "Waiting"], paused: ["已暂停", "Paused"], expired: ["已到期", "Expired"], cancelled: ["已取消", "Cancelled"], converted: ["已转单", "Ordered"] };
const quoteStages = {
  not_quoted: ["本次修订尚未报价", "No quote for this revision yet"],
  unconsumed: ["已报价，尚未用于下单", "Quoted, no order placed with this quote"],
  expired: ["方案办理已截止", "Selection deadline passed"],
  consumed: ["报价已用于下单", "Quote used for an order"]
};
const orderStates = {
  observed: ["原单已核实", "Original order verified"], not_observed: ["本次未观察到可核原单", "No verifiable order observed in this read"],
  unknown: ["原单状态待核", "Original order status unverified"]
};
function selectionDeadline(quoteExpiresAt?: string, selectionExpiresAt?: string) {
  const quoteEnd = Date.parse(quoteExpiresAt ?? ""), deadline = selectionExpiresAt ?? quoteExpiresAt;
  const end = Date.parse(deadline ?? "");
  if (Number.isFinite(quoteEnd) && Number.isFinite(end) && end <= quoteEnd) return deadline;
  return undefined;
}
function hasOrderResult(source: WaitlistQuoteSelection) {
  return source.stage === "consumed" || source.stage === "unknown" || !!source.orderId || !!source.associationPending;
}
class SelectedOrderResult extends Error {
  constructor(readonly selection: WaitlistQuoteSelection) { super("original_order_result"); }
}
const phases = { accepted: ["渠道已受理", "Accepted by channel"], delivered: ["提醒已送达", "Alert delivered"], pending: ["提醒待处理", "Alert pending"], queued: ["提醒已入队", "Alert queued"],
  failed: ["提醒发送失败", "Alert delivery failed"], skipped: ["该次提醒已跳过", "This alert was skipped"], unknown: ["提醒结果待核", "Alert outcome unverified"] };
const matches = { available: ["有可选方案", "Available options"], shortage: ["整单缺货", "Items out of stock"], unsupported: ["条件不支持", "Unsupported request"],
  restricted: ["资格受限", "Eligibility restricted"], unavailable: ["暂时无法核实", "Unable to check"], incomplete: ["未查全", "Partial check"] };
const types = { original: ["原方案", "As requested"], reschedule: ["调整租期", "Different dates"], location: ["变更地点", "Other location"], substitute: ["替代型号", "Alternative product"] };
const stockLabels = { satisfied: ["库存已满足", "Stock sufficient"], blocked: ["缺件受阻", "Blocked by shortage"], unknown: ["库存待核", "Stock unverified"] };
const stockReasons = new Map([
  ["原样优先，同类依次比较偏好预算、改期幅度、换店以及调整的原行和件数，展示兼顾不同变更组合", "Original options are ranked first. Within each type, compare budget preferences, date shifts, location changes, and the original lines and quantities changed. The result includes different combinations of changes."],
  ["原样优先，同类依次比较同币种偏好预算、改期幅度、换店以及调整的原行和件数", "Original options are ranked first. Within each type, compare same-currency budget preferences, date shifts, location changes, and the original lines and quantities changed."],
  ["本次展示包含不同变更组合的已核实方案", "This result includes verified options with different combinations of changes."],
  ["可用方案超过本次展示上限，已保留不同类型的方案", "Available options exceed the display limit. The result includes different types of options."],
  ["已核实且仍有效的可用方案超过本次 8 条展示上限，部分候选未展示", "More verified, still-valid options exist than the 8 shown in this result. Some candidates are omitted."],
  ["本次展示保留已核实的原档期部分换型方案", "This result includes a verified partially substituted option for the original rental period."],
  ["仅核对了部分方案，尚未查全", "Only some options were checked. This search remains incomplete."],
  ["必要库存不足", "Insufficient stock for the required items"],
  ["实物归还或仓库验收尚待确认，恢复时间待核实", "Return or warehouse acceptance was pending. Restock time is unconfirmed."],
  ["部分库存仍在周转，恢复时间待核实", "Some items were in turnaround. Restock time is unconfirmed."],
  ["清洁库存仅部分恢复，剩余恢复时间待核实", "Only some items were back from cleaning. Restock time for the rest is unconfirmed."],
  ["部分库存尚未解除限制，恢复时间待核实", "Some items were restricted. Restock time is unconfirmed."],
  ["部分库存仍被预占，恢复时间待核实", "Some items were reserved. Restock time is unconfirmed."],
  ["当前可用库存不足，补足时间待核实", "Stock was insufficient. Restock time is unconfirmed."],
  ["部分方案仍需等待实物归还或承运验收，暂不能确认有货", "Some options still require a return or carrier inspection before availability can be confirmed."]
]);
const historyActions: Record<string, [string, string]> = { register: ["登记", "Register"], revise: ["修订", "Revise"],
  pause: ["暂停", "Pause"], resume: ["恢复", "Resume"], cancel: ["取消", "Cancel"], expire: ["到期", "Expired"], order: ["转单", "Ordered"] };
const historyOrigins = { personal: ["本人", "Customer"], delegated: ["员工代办", "Staff"], system: ["系统", "System"] };
const noticeReasons: Record<WaitlistNoticeReason, [string, string]> = {
  intent_changed: ["候补条件已变化", "The request changed"], opportunity_expired: ["机会已过期", "Opportunity expired"],
  not_consented: ["该次提醒依据为未同意短信", "This alert was evaluated without SMS consent"], channel_unavailable: ["短信渠道或模板未就绪", "SMS channel unavailable"],
  contact_changed: ["联系方式已变化", "Contact changed"], contact_unavailable: ["联系方式不可用", "Contact unavailable"],
  supply_lost: ["整单已无法满足，请重新查货", "The full request is no longer available. Check again."],
  supply_changed: ["可选方案或报价已变化，请重新查货", "Availability or pricing changed. Check again."],
  invalid_source: ["原提醒来源不一致，请查看本人候补", "The alert source does not match. Check your waitlist."],
  notice_unavailable: ["暂时无法核实原提醒", "Unable to verify this alert"],
  authority_changed: ["商户的提醒授权已变化", "The merchant’s alert authorization changed"],
  permission_unavailable: ["暂时无法核实提醒权限", "Unable to verify alert permissions"],
  frequency_limited: ["该次提醒依据为限频", "This alert was frequency-limited"], channel_failed: ["发送失败", "Delivery failed"],
  delivery_unknown: ["送达结果待核", "Delivery pending verification"]
};

type Snapshot = { catalog?: PublicCatalogResponse; addresses: ClientDeliveryAddressView[]; page?: WaitlistPage; detail?: WaitlistDetail;
  grants?: WaitlistDelegation[]; repeatedOrder?: string; instant?: WaitlistQuoteSelection };
type Observation = { source: WaitlistSearch; result: WaitlistMatch };

function latestMatch(row: Pick<WaitlistDetail, "lastMatch" | "lastMatchState">, en: boolean, at: (value: string) => string) {
  if (row.lastMatchState === "not_observed") return en ? "No full-request match recorded yet." : "尚无整单匹配记录。";
  const value = row.lastMatchState === "unknown" ? undefined : row.lastMatch;
  if (!value) return en ? "Full-request match status unverified." : "整单匹配状态待核。";
  return [matches[value.status][en ? 1 : 0], at(value.observedAt), (en ? "Observed revision " : "原观察修订 ") + value.revision,
    value.complete ? (en ? "This match was fully checked" : "本次匹配已查全") : (en ? "Check or display scope limited" : "本次核对及展示范围受限"),
    ...value.reasons.map(reason => en ? stockReasons.get(reason) ?? reason : reason)].join(" · ");
}

/** 原单独立核权。展示本人可见的原行、逐笔履约和约定时间，实际时刻缺失时保留待核。 */
function LinkedOrder({ owner, id, at }: { owner: Owner; id: string; at(value: string): string }) {
  const { language, t } = useSite(), en = language === "en";
  const [record, setOrder] = useState<{ order: Pick<ClientOrderView, "id" | "orderNo" | "status" | "startAt" | "endAt" | "effectiveEndAt" | "lines" | "allocations" | "updatedAt">;
    source?: Awaited<ReturnType<typeof waitlistApi.orderSource>> } | null>();
  useEffect(() => {
    if (!owner.current()) return;
    let active = true;
    setOrder(undefined);
    void Promise.all([sessionApi.order(id), waitlistApi.orderSource(id).catch(error => {
      if (error instanceof AuthError && [401, 403].includes(error.status)) throw error;
      return undefined;
    })]).then(([value, source]) => {
      if (!active || !owner.current()) return;
      if (value?.id !== id || !Array.isArray(value.lines) || !value.lines.length || !value.orderNo) throw new Error();
      if (source && source.orderId !== id) throw new Error();
      const { orderNo, status, startAt, endAt, effectiveEndAt, lines, allocations, updatedAt } = value;
      setOrder({ order: { id: value.id, orderNo, status, startAt, endAt, effectiveEndAt, lines, allocations, updatedAt }, source });
    }).catch(() => { if (active && owner.current()) setOrder(null); });
    return () => { active = false; };
  }, [owner.identity, id]);
  if (record === undefined) return <p role="status">{en ? "Checking the order…" : "正在核对原订单…"}</p>;
  if (!record) return <p role="status">{en ? "Check the latest status in My orders." : "暂时无法读取原单，请到我的订单核对最新状态。"}</p>;
  const { order, source } = record;
  const lines = new Map(order.lines.map(line => [line.id, line]));
  const allocations = order.allocations;
  const verified = Array.isArray(allocations)
    && new Set(allocations.map(row => row.id)).size === allocations.length
    && allocations.every(row => row.id && lines.has(row.orderLineId) && Number.isSafeInteger(row.quantity) && row.quantity > 0);
  return <div className="wait-item">
    <h4>{en ? "Original order" : "原订单"} · {order.orderNo} · {orderStatusLabel(order.status, t)}</h4>
    <p>{order.lines.map(line => line.itemGroupName + " × " + line.quantity).join(" · ")}</p>
    <p>{en ? "Dates at booking" : "下单约定租期"} · {at(order.startAt)} — {at(order.endAt)}</p>
    {order.effectiveEndAt && order.effectiveEndAt !== order.endAt && <p>{en ? "Return due" : "约定归还"} · {at(order.effectiveEndAt)}</p>}
    <h5>{en ? "Fulfillment records" : "原单履约记录"}</h5>
    {verified && allocations.length > 0 ? <ul>{allocations.map(row => <li key={row.id}>
      {en ? "Original order line" : "原订单行"} · {lines.get(row.orderLineId)!.itemGroupName} × {row.quantity}
      {" · "}{allocationStatusLabel(row.status, language)}
      {row.assetNo && " · " + row.assetNo}
      <br />{en ? "Original line ID" : "原行号"} · {row.orderLineId} · {en ? "Allocation" : "原分配"} · {row.id}
    </li>)}</ul> : <p>{verified
      ? (en ? "No fulfillment allocations yet." : "尚无履约分配。")
      : (en ? "Fulfillment records are pending verification." : "履约明细待核实。")}</p>}
    <OrderProgress source={source} order={order} at={at} />
    {order.status === "cancelled" && <p role="status">{en ? "Order cancelled. Use Find these items again to submit a new request."
      : "订单已取消，原候补保留转单记录。仍有需要可按原清单重新找货。"}</p>}
  </div>;
}

async function readOwnQuote(owner: Owner, id: string, expiresAt: string, orderId?: string) {
  if (!owner.current() || !validId(id)) throw new Error("quote_unavailable");
  const data = await sessionApi.getQuote(id) as unknown as RentalQuoteSnapshotV1;
  if (!owner.current() || data.id !== id || data.request?.customerId !== owner.customerId || data.request.customerType !== "personal"
    || data.request.bookingIdentity?.corporateCustomerId || !Array.isArray(data.request.lines) || !data.request.lines.length
    || !data.currency || !/^[A-Z]{3}$/.test(data.currency) || Date.parse(data.expiresAt) !== Date.parse(expiresAt)
    || (data.consumedOrderId ?? undefined) !== orderId || !orderId && data.consumedAt
    || ![data.payableAmount, data.receivableAmount, data.depositAmount, data.preAuthAmount].every(Number.isFinite))
    throw new Error("quote_changed");
  return data;
}

async function readSelection(quoteId: string) {
  try { return await waitlistApi.selection(quoteId); }
  catch (error) {
    if (error instanceof AuthError && error.status === 404) return undefined;
    throw error;
  }
}

/** 只恢复服务端已保存的选择和原收据，读取不产生新报价或新操作键。 */
async function readQuoteReceipt(owner: Owner, source: WaitlistQuoteSelection) {
  if (!owner.current() || source.stage !== "unconsumed" || source.orderId || source.associationPending
    || !(Date.parse(source.selectionExpiresAt ?? source.quote.expiresAt) > Date.now())) throw new Error("quote_changed");
  const result = await waitlistApi.original(source.quoteOperationId);
  if (!owner.current() || result.state !== "committed" || result.action !== "quote" || result.operationId !== source.quoteOperationId
    || (source.source === "intent" ? result.intentId !== source.intentId || result.revision !== source.revision : result.intentId !== undefined)
    || result.orderId || result.associationPending || result.quote?.quoteId !== source.quote.quoteId) throw new Error("quote_changed");
  return result;
}

/** 同空间的待核报价可从另一条候补恢复。确认只认原收据及其对应的有效修订。 */
async function readSelectedQuote(owner: Owner, receipt: WaitlistReceipt, catalog?: PublicCatalogResponse) {
  const { quote, intentId, revision } = receipt;
  if (!owner.current() || receipt.action !== "quote" || !quote) throw new Error("quote_changed");
  const source = await readSelection(quote.quoteId);
  if (!owner.current()) throw new Error("quote_changed");
  if (source && (source.quote.quoteId !== quote.quoteId || source.quoteOperationId !== receipt.operationId
    || (intentId ? source.source !== "intent" || source.intentId !== intentId || source.revision !== revision : source.source !== "instant")))
    throw new Error("quote_changed");
  if (source && hasOrderResult(source)) throw new SelectedOrderResult(source);
  if (source && candidateServiceState(source.demand, source.candidate) === "duplicate") throw new Error("duplicate_services");
  if (source && candidateAllocationState(source.demand, source.candidate) === "conflict") throw new Error("allocation_conflict");
  if (source && candidateServiceState(source.demand, source.candidate) === "conflict") throw new Error("service_conflict");
  let zone = catalog?.timeZone;
  let selectionExpiresAt: string | undefined;
  if (intentId !== undefined) {
    if (!validId(intentId) || !Number.isSafeInteger(revision) || !revision) throw new Error("quote_changed");
    const source = await waitlistApi.detail(intentId, { page: 1, pageSize: 1 });
    if (!owner.current() || source.intentId !== intentId || source.revision !== revision || source.status !== "active"
      || source.orderId || source.associationPending || source.orderState === "unknown" || source.orderState === "observed"
      || !["unconsumed", "expired"].includes(source.quoteStage ?? "") || source.quoteId !== quote.quoteId
      || !source.quoteExpiresAt || Date.parse(source.quoteExpiresAt) !== Date.parse(quote.expiresAt)) throw new Error("quote_changed");
    if (duplicateServiceIds(source.fields.demand.services).length) throw new Error("duplicate_services");
    zone = source.fields.demand.timeZone;
    selectionExpiresAt = source.selectionExpiresAt;
  }
  const data = await readOwnQuote(owner, quote.quoteId, quote.expiresAt);
  if (duplicateServiceIds(data.serviceSnapshots).length) throw new Error("duplicate_services");
  if (!candidateServicesMatchQuote(source?.candidate, data.serviceSnapshots)) throw new Error("service_conflict");
  if (data.currency !== quote.currency || data.payableAmount !== quote.payableAmount || data.depositAmount !== quote.depositAmount
    || data.receivableAmount !== quote.receivableAmount || data.preAuthAmount !== quote.preAuthAmount) throw new Error("quote_changed");
  if (!owner.current() || source && (source.quoteOperationId !== receipt.operationId || !["unconsumed", "expired"].includes(source.stage) || source.orderId || source.associationPending
    || source.quote.quoteId !== quote.quoteId || source.quote.currency !== quote.currency || source.quote.payableAmount !== quote.payableAmount
    || source.quote.depositAmount !== quote.depositAmount || source.quote.preAuthAmount !== quote.preAuthAmount
    || source.quote.receivableAmount !== quote.receivableAmount || Date.parse(source.quote.expiresAt) !== Date.parse(quote.expiresAt)
    || (intentId ? source.source !== "intent" || source.intentId !== intentId || source.revision !== revision : source.source !== "instant")))
    throw new Error("quote_changed");
  if (source?.selectionExpiresAt !== undefined) {
    if (selectionExpiresAt !== undefined && Date.parse(selectionExpiresAt) !== Date.parse(source.selectionExpiresAt))
      throw new Error("quote_changed");
    selectionExpiresAt = source.selectionExpiresAt;
  }
  if (selectionExpiresAt !== undefined && (!Number.isFinite(Date.parse(selectionExpiresAt))
    || Date.parse(selectionExpiresAt) > Date.parse(quote.expiresAt))) throw new Error("quote_changed");
  if (source) zone = source.demand.timeZone;
  else if (!zone) zone = clientQuoteCatalogTimeZone(await sessionApi.catalog(), { tenantCode: owner.tenantCode, serviceCode: owner.workspaceCode });
  if (!zone || !owner.current()) throw new Error("quote_changed");
  wallTime(quote.expiresAt, zone);
  return { data, zone, source, selectionExpiresAt };
}

// 旧意向只提供商品和必要条件。新登记重新选择租期、地点、允许的替代和提醒同意。
function repeatItems({ lines, services }: WaitlistDemand): Partial<WaitlistDemand> {
  const ids = new Map(lines.map(line => [line.lineId, crypto.randomUUID()]));
  if (!lines.length || ids.size !== lines.length || lines.some(line => line.parentLineId && !ids.has(line.parentLineId)))
    throw new Error("Invalid waitlist lines");
  return {
    lines: lines.map(line => ({
      lineId: ids.get(line.lineId)!, parentLineId: line.parentLineId ? ids.get(line.parentLineId) : undefined,
      itemGroupId: line.itemGroupId, quantity: line.quantity, pricingGroupId: line.pricingGroupId,
      pricingUnit: line.pricingUnit, usageQuantity: line.usageQuantity, requirements: line.requirements
    })),
    services: services?.map(({ serviceId, quantity }) => ({ serviceId, quantity }))
  };
}

function bookingSeed(input: unknown, owner: Owner, catalog: PublicCatalogResponse): WaitlistDemand | undefined {
  const data = input as (WaitlistDemand & { identity: string; itemGroupId: string; quantity: number }) | undefined;
  if (!data || data.identity !== owner.identity || !catalog.items.some(item => item.id === data.itemGroupId)
    || !Number.isSafeInteger(data.quantity) || data.quantity <= 0 || !catalog.fulfillment.enabledModes.includes(data.fulfillmentMode)
    || !catalog.locations.some(item => item.id === data.fulfillmentLocationId) || !Number.isFinite(Date.parse(data.startAt))
    || !Number.isFinite(Date.parse(data.endAt)) || data.returnLocationId && !validId(data.returnLocationId)
    || data.deliveryAddressId && !validId(data.deliveryAddressId)) return;
  return { startAt: data.startAt, endAt: data.endAt, timeZone: catalog.timeZone, fulfillmentMode: data.fulfillmentMode,
    fulfillmentLocationId: data.fulfillmentLocationId, returnLocationId: data.returnLocationId, deliveryAddressId: data.deliveryAddressId,
    lines: [{ lineId: crypto.randomUUID(), itemGroupId: data.itemGroupId, quantity: data.quantity }] };
}

export function PersonalWaitlist() {
  const { tenantCode, language, href } = useSite(), { session, workspaces } = useAuth();
  const [ready, setReady] = useState(false);
  const [verified, setVerified] = useState<{ identity: string; services: Services }>();
  const [lastChange, setLastChange] = useState<{ identity: string; receipt: WaitlistReceipt }>();
  const location = useLocation();
  useEffect(() => { setReady(true); }, []);
  if (!ready) return <p role="status">{language === "en" ? "Checking your service…" : "正在核对所属服务…"}</p>;
  const owner = captureCustomerHostSession();
  if (!owner || !owner.current() || owner.tenantCode !== tenantCode || owner.customerId !== session?.customer.customerId
    || owner.workspaceCode !== session.workspace?.workspaceCode) return <div className="wait-actions" role="status">
      {language === "en" ? "Sign in to a personal workspace." : "请以个人身份进入当前服务空间。"}
      <Link className="button button-dark" to={href(waitlistRenewPath(new URLSearchParams(location.search)))}>
        {language === "en" ? "Sign in again" : "重新登录"}</Link>
    </div>;
  const services = verified?.identity === owner.identity ? verified.services : workspaces;
  return <PersonalWorkspace services={services}>
    <Personal key={owner.identity + location.key} owner={owner} workspaces={services}
      lastChange={lastChange?.identity === owner.identity && lastChange.receipt.operationId === location.state?.waitlistOperationId
        ? lastChange.receipt : undefined}
      onChangeReceipt={receipt => setLastChange(receipt && { identity: owner.identity, receipt })}
      onServices={services => setVerified({ identity: owner.identity, services })} />
  </PersonalWorkspace>;
}

type Services = NonNullable<Awaited<ReturnType<typeof readPersonalWorkspaces>>>;

function Personal({ owner, workspaces, onServices, lastChange, onChangeReceipt }: {
  owner: Owner; workspaces: Services; onServices(value: Services): void;
  lastChange?: WaitlistReceipt; onChangeReceipt(receipt?: WaitlistReceipt): void;
}) {
  const { language, href } = useSite(), en = language === "en", index = en ? 1 : 0;
  const { currentWorkspace } = useAuth();
  const [params] = useSearchParams(), navigate = useNavigate(), location = useLocation();
  const intentId = params.get("intentId"), opportunity = params.get("opportunityId"), view = params.get("view");
  const quotedId = params.get("quoteId");
  const instantQuote = !intentId && view === "quote";
  const fromOrder = params.get("fromOrder");
  const repeatingOrder = view === "again" && !intentId && !!fromOrder;
  const repeating = view === "again" && !!intentId;
  const grants = !intentId && view === "grants", creating = repeating || repeatingOrder || (!intentId && view === "new"), editing = view === "edit" && !!intentId;
  const status = Object.keys(states).find(value => value === params.get("status")) as WaitlistStatus | undefined;
  const page = Math.max(1, Math.min(100000, Number.parseInt(params.get("page") ?? "1", 10) || 1));
  const [revision, update] = useState(0), [snapshot, setSnapshot] = useState<Snapshot>();
  const [observation, setObservation] = useState<Observation>(), [receipt, setReceipt] = useState<WaitlistReceipt>();
  const [error, setError] = useState(""), [reading, setReading] = useState(false), [searching, setSearching] = useState(false);
  const [servicesUpdated, setServicesUpdated] = useState(false);
  const [renew, setRenew] = useState(false);
  const [selection, setSelection] = useState<Awaited<ReturnType<typeof readSelectedQuote>>>();
  const [confirmed, setConfirmed] = useState(false);
  const [quoteExpired, setQuoteExpired] = useState(false);
  const [intentClosed, setIntentClosed] = useState(false);
  const [pastQuote, setPastQuote] = useState<{ data: RentalQuoteSnapshotV1; source?: WaitlistQuoteSelection }>();
  const [orderSelection, setOrderSelection] = useState<WaitlistQuoteSelection>();
  const [seed, setSeed] = useState<Partial<WaitlistDemand>>();
  const searchId = useRef(0);
  const route = (patch: Record<string, string | undefined> = {}) => {
    const query = new URLSearchParams({ section: "waitlist", service: owner.workspaceCode });
    if (validId(fromOrder) && intentId && patch.intentId === intentId) query.set("fromOrder", fromOrder);
    for (const [name, id] of Object.entries(patch)) if (id) query.set(name, id);
    return href("/account?" + query);
  };
  const reset = () => { searchId.current++; setObservation(undefined); setReceipt(undefined); setSelection(undefined); setPastQuote(undefined); setOrderSelection(undefined); setConfirmed(false); setSearching(false); };
  const denied = (status?: number) => {
    if (status) onChangeReceipt();
    reset(); setSnapshot(undefined); setReading(false); setRenew(status === 401);
  };
  const reload = () => { command.clearError(); denied(); update(n => n + 1); };
  const duplicateServiceError = en
    ? "Each service ID can appear only once in a quote. Review its times and location, remove duplicate rows and use quantity for multiple units."
    : "同一增值服务在一次报价中只能出现一行，请核对时段与地点，移除重复行并用数量表达多份。";
  const failure = (value: unknown) => {
    if (value instanceof AuthError && [401, 403].includes(value.status)) denied(value.status);
    setError(value instanceof Error && value.message === "duplicate_services" ? duplicateServiceError
      : value instanceof AuthError ? value.message : en ? "Unable to verify this request." : "暂时无法核对，请重试。");
  };
  const command = useWaitlistCommand(owner, en, result => {
    reset(); setError("");
    if (result.action === "order" && validId(result.orderId)) {
      if (result.associationPending) return setReceipt(result);
      return navigate(href(orderPath(result.orderId, owner.workspaceCode)));
    }
    if (result.action === "quote" && result.quote && !result.intentId)
      return navigate(route({ view: "quote", quoteId: result.quote.quoteId }), { replace: true });
    if (result.intentId && result.action !== "quote") {
      if (result.action !== "open") onChangeReceipt(result);
      return navigate(route({ intentId: result.intentId }), { replace: editing || creating,
        state: { waitlistOperationId: result.operationId } });
    }
    if (result.delegationId) { setSnapshot(undefined); update(n => n + 1); }
    setReceipt(result);
  }, denied, (target, recovered, action) => {
    // 只有原键的明确拒绝才清除选择。重新读取原意向，不能根据竞争失败推断仍在排队。
    reset();
    if (target) {
      const destination = target.kind === "intent" ? route({ intentId: target.id }) : route({ view: "quote", quoteId: target.id });
      navigate(destination, { replace: true, state: { waitlistRejection: action } });
    } else if (recovered) navigate(route(), { replace: true, state: { waitlistRejection: "source_missing" } });
  });
  const loadFailed = en ? "Details are unavailable. Check the original request." : "暂时无法读取，请核对原清单。";
  useEffect(() => {
    let stale = false;
    const current = () => !stale && owner.current();
    setReading(true); setError("");
    async function read() {
      if (!current() || intentId && !validId(intentId) || fromOrder !== null &&
        (!intentId && !repeatingOrder || !validId(fromOrder) || params.getAll("fromOrder").length !== 1)
        || repeatingOrder && (opportunity || params.has("item") || params.has("cart"))) throw new Error(loadFailed);
      if ((quotedId !== null || instantQuote) && (!validId(quotedId) || params.getAll("quoteId").length !== 1
        || intentId || opportunity || fromOrder || params.has("item") || params.has("cart") || !["quote", "new"].includes(view ?? "")))
        throw new Error(loadFailed);
      // 停止发布只会让目录消失。本人原件、委托及撤回同意仍由各自读口和命令单独复核。
      const result = await Promise.all([sessionApi.catalog().catch(error => {
        if (error instanceof AuthError && error.status === 404 && !creating && !editing) return undefined;
        throw error;
      }),
        (creating || editing) ? sessionApi.addresses().catch(failure => {
          if (failure instanceof AuthError && [401, 403].includes(failure.status)) throw failure;
          return null;
        }) : null,
        intentId ? waitlistApi.detail(intentId, { page, pageSize: 10 }) : undefined,
        !creating && !grants && !intentId && !instantQuote ? waitlistApi.list({ page, pageSize: 12, status }) : undefined,
        grants ? waitlistApi.delegations({ page, pageSize: 10 }) : undefined,
        repeatingOrder && fromOrder ? Promise.all([sessionApi.order(fromOrder), waitlistApi.orderSource(fromOrder)]) : undefined]);
      if (!current()) return;
      const [catalog, address, detail, rows, delegations, original] = result;
      if (intentId && (detail?.intentId !== intentId || detail.page !== page || detail.pageSize !== 10)
        || rows && (rows.page !== page || rows.pageSize !== 12)) throw new Error(loadFailed);
      // 跨服务往返只使用重新授权的意向详情核对原单。链接里的编号不能生成关联。
      if (fromOrder && !repeatingOrder && detail?.orderId !== fromOrder) {
        setError(en ? "The original order could not be matched. Check My orders." : "暂时无法核对原订单与候补的关联，请返回我的订单核对。");
        return;
      }
      if (catalog) clientQuoteCatalogTimeZone(catalog, { tenantCode: owner.tenantCode, serviceCode: owner.workspaceCode });
      else if (creating || editing) throw new Error(loadFailed);
      const addresses: ClientDeliveryAddressView[] = Array.isArray(address?.items) ? address.items : [];
      if (quotedId) {
        const source = await readSelection(quotedId);
        if (!current()) return;
        if (!source || source.source !== "instant" || source.quote.quoteId !== quotedId) throw new Error(loadFailed);
        if (source.stage === "consumed" && validId(source.orderId)) {
          navigate(href(orderPath(source.orderId, owner.workspaceCode)), { replace: true });
          return;
        }
        if (creating) {
          if (!catalog || !["unconsumed", "expired"].includes(source.stage) || source.orderId || source.associationPending || command.pending)
            throw new Error(loadFailed);
          setSeed(repeatItems(source.demand));
          setSnapshot({ catalog, addresses, instant: source });
          return;
        }
        setSnapshot({ catalog, addresses, instant: source });
        if (hasOrderResult(source)) setOrderSelection(source);
        if (!hasOrderResult(source) && source.stage === "unconsumed" && !command.pending) {
          const original = await readQuoteReceipt(owner, source);
          if (current()) setReceipt(original);
        } else if (source.stage === "unknown" && source.orderOperationId) {
          const original = await waitlistApi.original(source.orderOperationId);
          if (!current()) return;
          if (original.state === "committed" && original.action === "order" && original.operationId === source.orderOperationId
            && validId(original.orderId)) navigate(href(orderPath(original.orderId, owner.workspaceCode)), { replace: true });
        }
        return;
      }
      if (repeatingOrder) {
        const order = original?.[0], source = original?.[1], selected = source?.selection;
        // 深链接只携带原单定位，重读的本人订单和原选择共同提供新清单依据。
        if (!order || order.id !== fromOrder || order.status !== "cancelled" || !source || source.orderId !== order.id || source.source !== "instant"
          || !selected || selected.source !== "instant" || selected.stage !== "consumed" || selected.orderId !== order.id || selected.associationPending
          || !validId(selected.quote.quoteId)) throw new Error(loadFailed);
        setSeed(repeatItems(selected.demand));
      } else if (repeating) {
        if (!detail || detail.associationPending || detail.orderState === "unknown" || !["cancelled", "expired", "converted"].includes(detail.status)) throw new Error(loadFailed);
        setSeed(repeatItems(detail.fields.demand));
      } else if (creating && catalog) {
        const booking = location.state?.waitlistBooking;
        const initial = booking ? bookingSeed(booking, owner, catalog) : productSeed(params, catalog);
        if (booking && !initial) throw new Error(loadFailed);
        setSeed(initial);
      }
      setSnapshot({ catalog, addresses, detail: repeating ? undefined : detail, page: rows, grants: delegations,
        repeatedOrder: repeatingOrder ? original?.[0].id : undefined });
    }
    void read().catch(value => { if (current()) failure(value); }).finally(() => { if (current()) setReading(false); });
    return () => { stale = true; searchId.current++; };
  }, [revision, owner.identity]);
  const quote = receipt?.action === "quote" ? receipt.quote : undefined;
  const detailQuote = snapshot?.detail;
  const intentDeadline = detailQuote && (detailQuote.status === "active" || detailQuote.status === "paused") ? detailQuote.expiresAt : undefined;
  const quoteDeadline = quote ? selectionDeadline(quote.expiresAt, selection?.selectionExpiresAt)
    : selectionDeadline(detailQuote?.quoteExpiresAt, detailQuote?.selectionExpiresAt);
  const directory = !quote && !intentId && !grants && !creating && !instantQuote;
  const original = selection?.data;
  const pendingOrder = receipt?.associationPending && receipt.operationId === command.pending?.operationId ? receipt.orderId : undefined;
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const checkDeadline = () => {
      clearTimeout(timer);
      const now = Date.now();
      const remaining = Date.parse(quoteDeadline ?? "") - now;
      const untilIntent = Date.parse(intentDeadline ?? "") - now;
      const expired = !!quoteDeadline && !(remaining > 0);
      const closed = !!intentDeadline && !(untilIntent > 0);
      setIntentClosed(closed);
      setQuoteExpired(expired);
      if (expired || closed) setConfirmed(false);
      if (closed) setObservation(undefined);
      const next = Math.min(...[remaining, untilIntent].filter(value => value > 0));
      if (Number.isFinite(next)) timer = setTimeout(checkDeadline, Math.min(next, 2147483647));
    };
    checkDeadline();
    document.addEventListener("visibilitychange", checkDeadline);
    window.addEventListener("pageshow", checkDeadline);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", checkDeadline);
      window.removeEventListener("pageshow", checkDeadline);
    };
  }, [quoteDeadline, intentDeadline]);
  useEffect(() => {
    if (!quote || !receipt || !owner.current()) return;
    let stale = false;
    const generation = searchId.current;
    void readSelectedQuote(owner, receipt, snapshot?.catalog).then(result => {
      if (!stale && generation === searchId.current && owner.current()) setSelection(result);
    }).catch(value => {
      if (stale || generation !== searchId.current || !owner.current()) return;
      if (value instanceof SelectedOrderResult) {
        setConfirmed(false); setSelection(undefined); setOrderSelection(value.selection);
        return;
      }
      if (value instanceof Error && value.message === "quote_changed")
        setError(en ? "The request or quote changed. Review the original items before searching again." : "候补或报价已变化，请回原清单核对后重新查货。");
      else if (value instanceof Error && value.message === "allocation_conflict")
        setError(en ? "Line allocations conflict with the original or quoted items. Check availability again." : "逐行拆配份额与原清单或报价清单不一致，请重新查货。");
      else if (value instanceof Error && value.message === "service_conflict")
        setError(en ? "Service arrangements conflict with the original request or quoted items. Check availability again." : "附加服务安排与原需求或报价清单不一致，请重新查货。");
      else failure(value);
    });
    return () => { stale = true; };
  }, [receipt]);
  const search = async (source: WaitlistSearch) => {
    if (!owner.current() || command.busy || reading || searching || command.pending?.action === "order" || linkingOrder || orderSelection
      || snapshot?.detail?.orderState === "unknown" || snapshot?.detail?.orderState === "observed") return;
    reset(); command.clearError(); setError(""); setSearching(true);
    const generation = searchId.current;
    try {
      const demand = "demand" in source ? source.demand : snapshot?.detail?.fields.demand;
      if (duplicateServiceIds(demand?.services).length) throw new Error("duplicate_services");
      const result = await waitlistApi.search(source);
      if (generation === searchId.current && owner.current() && (!("intentId" in source)
        || Date.parse(intentDeadline ?? "") > Date.now())) setObservation({ source, result });
    } catch (e) { if (generation === searchId.current && owner.current()) failure(e); }
    finally { if (generation === searchId.current && owner.current()) setSearching(false); }
  };
  const choose = (candidate: WaitlistCandidate) => {
    if (!owner.current() || disabled) return;
    if (searchedDemand && candidateServiceState(searchedDemand, candidate) === "duplicate") return setError(duplicateServiceError);
    if (!searchedDemand || candidateAllocationState(searchedDemand, candidate) === "conflict") {
      setError(en ? "Line allocations conflict with the original or quoted items. Check availability again." : "逐行拆配份额与原清单或报价清单不一致，请重新查货。"); return;
    }
    if (candidateServiceState(searchedDemand, candidate) === "conflict") {
      setError(en ? "Service arrangements conflict with the original request or quoted items. Check availability again." : "附加服务安排与原需求或报价清单不一致，请重新查货。"); return;
    }
    if (!observation || !observation.result.candidates.includes(candidate) || !(Date.parse(candidate.expiresAt) > Date.now())
      || "intentId" in observation.source && !(Date.parse(intentDeadline ?? "") > Date.now())) {
      setError(en ? "Check availability again." : "方案已失效，请重新查货。"); return;
    }
    void command.run("quote", operationId => waitlistApi.quote({ source: observation.source, candidateId: candidate.candidateId,
      observedAt: candidate.observedAt, confirmed: true, operationId }), undefined,
      "intentId" in observation.source ? { kind: "intent", id: observation.source.intentId } : undefined);
  };
  const catalog = snapshot?.catalog, detail = snapshot?.detail, rows = snapshot?.page;
  const searchedDemand = observation && ("demand" in observation.source ? observation.source.demand : detail?.fields.demand);
  const searchedLines = searchedDemand?.lines;
  // 转单修订可晚于原建单收据。原操作待核期间不能将同一候补重新带入报价。
  const linkingOrder = detail?.associationPending || !!(pendingOrder && detail && receipt?.intentId === detail.intentId);
  const enteredOrder = linkingOrder || !!orderSelection || !!detail?.orderId || detail?.quoteStage === "consumed"
    || detail?.orderState === "unknown" || detail?.orderState === "observed";
  const active = !enteredOrder && !intentClosed && detail?.status === "active";
  const mutable = active || !enteredOrder && !intentClosed && detail?.status === "paused";
  const repeatable = detail && !linkingOrder && !orderSelection && detail.orderState !== "unknown" && ["cancelled", "expired", "converted"].includes(detail.status);
  const orderStateText = (state: WaitlistDetail["orderState"]) => state && orderStates[state]?.[index]
    || (en ? "Order verification state not provided" : "未提供原单核对状态");
  let quoteStatus = detail?.quoteStage && quoteStages[detail.quoteStage]?.[index] || (en ? "Quote status unverified" : "报价阶段待核实");
  if (detail?.orderState === "unknown" || detail?.quoteStage === "unconsumed" && (!quoteDeadline || enteredOrder))
    quoteStatus = en ? "Quote status unverified" : "报价阶段待核实";
  else if (detail?.quoteStage === "unconsumed" && (quoteExpired || quoteDeadline && Date.parse(quoteDeadline) <= Date.now()))
    quoteStatus = quoteStages.expired[index];
  const canResumeQuote = !!(active && detail?.quoteStage === "unconsumed" && detail.quoteId && quoteDeadline
    && !quoteExpired && Date.parse(quoteDeadline) > Date.now());
  const itemName = (id?: string) => {
    const item = catalog?.items.find(item => item.id === id);
    return item ? item.name + " · " + (item.code?.trim() || id) : (en ? "Product details unverified" : "商品资料待核") + (id ? " · " + id : "");
  };
  const reasonText = (reason: string) => en ? stockReasons.get(reason) ?? reason : reason;
  const generalReasons = ({ reasons, shortages }: NonNullable<WaitlistDetail["lastObservation"]>) => reasons
    .filter(reason => !shortages.some(pool => pool.recoveryReasons?.includes(reason))).map(reasonText);
  const shortage = (pool: WaitlistMatch["shortages"][number], lines?: Pick<WaitlistDemand["lines"][number], "lineId" | "itemGroupId">[]) => {
    const ids = pool.lineIds?.length ? pool.lineIds : lines?.length === 1 && lines[0].lineId === pool.lineId ? [pool.lineId] : [];
    const affected = (lines ?? []).flatMap((line, index) => ids.includes(line.lineId)
      ? [(en ? "Line " + (index + 1) : "第 " + (index + 1) + " 行") + " · " + itemName(line.itemGroupId)] : []);
    const references = ids.length > 0 && new Set(ids).size === ids.length && affected.length === ids.length
      ? affected.join(en ? ", " : "、") : (en ? "Pending verification" : "待核实");
    return <div key={pool.itemGroupId}>
      <p>{itemName(pool.itemGroupId)} · {en ? "Shortage in this stock pool" : "整池缺量"} {pool.missingQuantity ?? (en ? "Pending" : "待核")}
        {" · "}{reasonText(pool.reason)}</p>
      <p>{en ? "Affected original request lines" : "涉及原清单行"} · {references}</p>
      {pool.recoveryReasons?.length
        ? <p>{en ? "At the time of the check" : "查货时"} · {pool.recoveryReasons.map(reasonText).join(" · ")}</p>
        : <p>{en ? "No restock estimate was available for this item." : "本次查货缺少该商品的预计恢复依据。"}</p>}
    </div>;
  };
  const placeName = (id: string) => catalog?.locations.find(item => item.id === id)?.name ?? id;
  const zone = selection?.zone ?? detail?.fields.demand.timeZone ?? catalog?.timeZone ?? "UTC";
  const at = (value: string, timeZone = zone) => {
    try { return wallTime(value, timeZone).replace("T", " "); }
    catch { return en ? "Pending verification" : "待核实"; }
  };
  const open = (opportunityId: string) => void command.run("open", operationId => waitlistApi.open({ opportunityId, operationId, confirmed: true }));
  const busy = command.busy || searching || reading, disabled = command.disabled || searching || reading || !!orderSelection;
  // 历史价单只读。继续办理须另取原报价收据，再按当前候补和正式选择复核。
  const inspectQuote = async () => {
    if (!detail?.quoteId || detail.orderState === "unknown" || !detail.quoteExpiresAt || !quoteStatus || busy || quote || !owner.current()) return;
    const generation = ++searchId.current;
    setReading(true); setError(""); setPastQuote(undefined);
    try {
      const [value, source] = await Promise.all([readOwnQuote(owner, detail.quoteId, detail.quoteExpiresAt, detail.orderId), readSelection(detail.quoteId)]);
      if (source && (source.quote.quoteId !== value.id || source.source !== "intent" || source.intentId !== detail.intentId
        || source.orderId !== detail.orderId)) throw new Error("quote_changed");
      if (generation === searchId.current && owner.current()) setPastQuote({ data: value, source });
    } catch (e) { if (generation === searchId.current && owner.current()) failure(e); }
    finally { if (generation === searchId.current) setReading(false); }
  };
  const resumeQuote = async () => {
    if (!detail || !canResumeQuote || !detail.quoteId || !quoteDeadline || Date.parse(quoteDeadline) <= Date.now()
      || quote || disabled || !owner.current()) return;
    const generation = ++searchId.current;
    setReading(true); setError("");
    try {
      const source = await readSelection(detail.quoteId);
      if (generation !== searchId.current || !owner.current()) return;
      if (source && source.source === "intent" && source.intentId === detail.intentId && source.quote.quoteId === detail.quoteId && hasOrderResult(source)) {
        setOrderSelection(source); setConfirmed(false); return;
      }
      if (!source || source.source !== "intent" || source.intentId !== detail.intentId || source.revision !== detail.revision
        || source.stage !== "unconsumed" || source.orderId || source.associationPending || source.quote.quoteId !== detail.quoteId
        || !(Date.parse(source.selectionExpiresAt ?? source.quote.expiresAt) > Date.now())) throw new Error("quote_changed");
      const result = await readQuoteReceipt(owner, source);
      if (generation !== searchId.current || !owner.current()) return;
      reset(); setReading(false); setReceipt(result);
    } catch (value) {
      if (generation !== searchId.current || !owner.current()) return;
      if (value instanceof Error && value.message === "quote_changed") setError(en
        ? "The original selection is unavailable or has changed. Review the request and check availability again."
        : "原选择已失效或暂不可核，请回原清单重新查货。");
      else failure(value);
    } finally { if (generation === searchId.current) setReading(false); }
  };
  const recheckOrder = async () => {
    const source = orderSelection;
    if (!source || busy || !owner.current()) return;
    const generation = ++searchId.current;
    setReading(true); setError("");
    try {
      const latest = await readSelection(source.quote.quoteId);
      if (generation !== searchId.current || !owner.current()) return;
      if (!latest || latest.quote.quoteId !== source.quote.quoteId || latest.quoteOperationId !== source.quoteOperationId
        || latest.orderOperationId !== source.orderOperationId)
        throw new Error("quote_changed");
      setOrderSelection(latest);
      if (!source.orderOperationId) return;
      const result = await waitlistApi.original(source.orderOperationId);
      if (generation !== searchId.current || !owner.current() || result.operationId !== source.orderOperationId) return;
      if (result.state === "committed" && result.action === "order" && validId(result.orderId)) {
        if (source.orderId && source.orderId !== result.orderId) throw new Error("quote_changed");
        navigate(href(orderPath(result.orderId, owner.workspaceCode)));
      }
      else if (result.state === "rejected" && result.action === "order" && result.retryable === false && result.reason === "order_not_accepted") reload();
    } catch (value) { if (generation === searchId.current && owner.current()) failure(value); }
    finally { if (generation === searchId.current && owner.current()) setReading(false); }
  };
  const placeOrder = async () => {
    if (!quote || !receipt || !confirmed || disabled || !owner.current() || intentClosed) return;
    const generation = ++searchId.current;
    setError("");
    await command.run("order", operationId => waitlistApi.order({ operationId, confirmed: true,
      quoteId: quote.quoteId, quoteOperationId: receipt.operationId }), async () => {
      try {
        const latest = await readSelectedQuote(owner, receipt, catalog);
        if (generation !== searchId.current || !owner.current()) return false;
        const deadline = selectionDeadline(quote.expiresAt, latest.selectionExpiresAt);
        if (!deadline || Date.parse(deadline) <= Date.now()) {
          setQuoteExpired(true); setConfirmed(false); return false;
        }
        if (Date.parse(deadline) !== Date.parse(quoteDeadline ?? "")) {
          setSelection(latest); setConfirmed(false);
          setError(en ? "The selection deadline changed. Review the original quote again." : "方案办理截止已变化，请重新核对原报价。"); return false;
        }
        // 同一原号回读后，完整清单、逐行拆配及取还任一项变化都须重新确认。
        // 复核仍在原锁内，比较未通过时尚未分配建单操作号。
        const reviewed = selection && {
          zone: selection.zone, demand: selection.source?.demand, candidate: selection.source?.candidate,
          request: selection.data.request, services: selection.data.serviceSnapshots, charges: selection.data.chargeLines
        };
        const current = {
          zone: latest.zone, demand: latest.source?.demand, candidate: latest.source?.candidate,
          request: latest.data.request, services: latest.data.serviceSnapshots, charges: latest.data.chargeLines
        };
        if (JSON.stringify(reviewed) !== JSON.stringify(current)) {
          setSelection(latest); setConfirmed(false);
          setError(en ? "The original items, line allocations, collection or return arrangements, or charges changed. Review the quote again."
            : "原清单、逐行拆配、取还安排或费用明细已变化，请重新核对原报价。"); return false;
        }
        return true;
      } catch (value) {
        if (generation === searchId.current && owner.current()) {
          setConfirmed(false); setSelection(undefined);
          if (value instanceof SelectedOrderResult) setOrderSelection(value.selection);
          else if (value instanceof Error && value.message === "allocation_conflict")
            setError(en ? "Line allocations conflict with the original or quoted items. Check availability again." : "逐行拆配份额与原清单或报价清单不一致，请重新查货。");
          else if (value instanceof Error && value.message === "service_conflict")
            setError(en ? "Service arrangements conflict with the original request or quoted items. Check availability again." : "附加服务安排与原需求或报价清单不一致，请重新查货。");
          else failure(value);
        }
        return false;
      }
    }, receipt.intentId ? { kind: "intent", id: receipt.intentId } : { kind: "quote", id: quote.quoteId });
  };
  useEffect(() => {
    const recheck = () => {
      if (document.visibilityState === "hidden" || !owner.current() || busy || orderSelection) return;
      if (receipt?.action === "quote") {
        searchId.current++; setSelection(undefined); setConfirmed(false); setReceipt({ ...receipt });
      } else if (!creating && !editing) reload();
    };
    const restored = (event: PageTransitionEvent) => { if (event.persisted) recheck(); };
    window.addEventListener("focus", recheck);
    window.addEventListener("pageshow", restored);
    return () => { window.removeEventListener("focus", recheck); window.removeEventListener("pageshow", restored); };
  }, [receipt, busy, creating, editing, orderSelection]);
  const changeRequest = (action: "pause" | "resume" | "cancel" | "revise", send: (operationId: string) => Promise<WaitlistReceipt>) => {
    if (!mutable || !detail || disabled) return;
    void command.run(action, send, async () => {
      if (Date.parse(detail.expiresAt) > Date.now()) return true;
      setError(en ? "The waitlist deadline has passed. Read the request again." : "候补已到截止时间，请重新读取原候补。");
      return false;
    }, { kind: "intent", id: detail.intentId, revision: detail.revision });
  };
  const changeState = (action: "pause" | "resume" | "cancel") => {
    if (!mutable || !detail || action === "cancel" && !window.confirm(en ? "Cancel this request and its reminders?" : "取消这条候补和后续提醒？")) return;
    if (action === "resume" && !window.confirm(en ? "Resume and rejoin the queue at the new time?" : "恢复后将按本次恢复时间重新排队，确认恢复？")) return;
    changeRequest(action, operationId => waitlistApi.control({ action, intentId: detail.intentId, expectedRevision: detail.revision, confirmed: true, operationId }));
  };
  const refreshServices = async () => {
    if (!owner.current() || busy || command.pending) return;
    const generation = ++searchId.current;
    setServicesUpdated(false);
    setSearching(true);
    try {
      const available = await readPersonalWorkspaces(owner);
      if (!available) throw new Error(loadFailed);
      if (owner.current() && generation === searchId.current) {
        onServices(available);
        setServicesUpdated(true);
        if (snapshot) setError("");
      }
    } catch (e) { if (owner.current() && generation === searchId.current) failure(e); }
    finally { if (generation === searchId.current) setSearching(false); }
  };
  const chooseService = (service: string) => {
    if (!owner.current() || busy || command.pending || service === owner.workspaceCode || !workspaces.some(row => row.workspaceCode === service)) return;
    // 旧提醒只携带机会号。仅在本人选择的服务内尝试打开，切换本身不记打开记录。
    navigate(route({ service, opportunityId: validId(opportunity) ? opportunity : undefined }));
  };
  const plan = (request: WaitlistCandidate["request"] | RentalQuoteSnapshotV1["request"]) => <>
    <strong>{request.lines.map(item => [(item.itemGroupId ? itemName(item.itemGroupId) : item.pricingGroupId ?? (en ? "Item pending" : "型号待核")) + " × " + item.quantity,
      ("pricingGroupName" in item && item.pricingGroupName) || catalog?.pricingGroups.find(group => group.id === item.pricingGroupId)?.name || item.pricingGroupId,
      item.usageQuantity, catalog?.pricingUnits.find(unit => unit.code === item.pricingUnit)?.label ?? item.pricingUnit
    ].filter(value => value != null).join(" ")).join(" · ")}</strong>
    <p>{at(request.startAt)} — {at(request.endAt)} · {zone}</p>
    <p>{originalBookingModeLabel(request.fulfillmentMode, en)} · {placeName(request.fulfillmentLocationId)} → {placeName(request.returnLocationId ?? request.fulfillmentLocationId)}</p>
    {request.services?.map((service, i) => <p key={i}>{catalog?.services.find(item => item.id === service.serviceId)?.name ?? service.serviceId} × {service.quantity}
      {service.serviceLocationId && " · " + placeName(service.serviceLocationId)}
      {service.scheduledStartAt && service.scheduledEndAt && " · " + at(service.scheduledStartAt) + " — " + at(service.scheduledEndAt)}
    </p>)}
  </>;
  const amounts = (value: Pick<RentalQuoteSnapshotV1, "payableAmount" | "receivableAmount" | "depositAmount" | "preAuthAmount" | "currency">) => <div className="wait-grid">
    <p>{en ? "Rental payable" : "租赁应付"} · {formatRentalMoney(value.payableAmount, value.currency)} {value.currency}</p>
    <p>{en ? "Deposit" : "押金"} · {formatRentalMoney(value.depositAmount, value.currency)} {value.currency}</p>
    <p>{en ? "Total due incl. deposit" : "应收含押金"} · {formatRentalMoney(value.receivableAmount, value.currency)} {value.currency}</p>
    <p>{en ? "Preauthorization" : "预授权"} · {formatRentalMoney(value.preAuthAmount, value.currency)} {value.currency}</p>
  </div>;
  const charges = (value: RentalQuoteSnapshotV1) => {
    const lines = Array.isArray(value.chargeLines) ? value.chargeLines.filter(line => {
      if (line.type !== "deposit" && line.type !== "preauthorization") return true;
      const summary = line.type === "deposit" ? value.depositAmount : value.preAuthAmount;
      return line.amount !== summary || value.chargeLines.filter(row => row.type === line.type).length !== 1;
    }) : undefined;
    return <section className="wait-item">
      <h5>{en ? "Formal quote charges" : "正式费用分项"}</h5>
      {lines?.length ? <ul>{lines.map((line, index) => <li key={index}>
        {line.name || line.code || line.type} · {knownMoney(line.amount, value.currency) ?? (en ? "Pending verification" : "待核实")} {value.currency}
        {line.detail && <p>{line.detail}</p>}
      </li>)}</ul> : <p>{lines ? (en ? "No other charge lines were listed." : "本次未列其他费用分项。")
        : (en ? "Charge lines need verification." : "费用分项待核实。")}</p>}
    </section>;
  };
  const formalDifference = (value: WaitlistQuote) => value.comparedQuoteId && typeof value.difference === "number" && Number.isFinite(value.difference)
    ? <p>{en ? "Change from quote " + value.comparedQuoteId : "较原报价 " + value.comparedQuoteId + " 的应付差额"} · {formatRentalMoney(value.difference, value.currency)} {value.currency}</p>
    : <p>{en ? "A comparable payable difference was not provided. Review the formal charges."
      : "未提供可比应付差价，请按本次正式费用核对。"}</p>;
  return <div className="personal-waitlist">
    <nav className="wait-actions">
      {validId(fromOrder) && (detail?.orderId === fromOrder || snapshot?.repeatedOrder === fromOrder) && <Link className="button button-outline" to={href(orderPath(fromOrder, owner.workspaceCode))}>
        {en ? "Return to order" : "返回原订单"}</Link>}
      {fromOrder && !detail && !reading && error && <Link className="button button-outline" to={href("/orders")}>{en ? "My orders" : "我的订单"}</Link>}
      <Link className="button button-outline" to={route()}>{en ? "My requests" : "候补清单"}</Link>
      {catalog && <Link className="button button-dark" to={route({ view: "new" })}>{en ? "Find equipment" : "整单找货"}</Link>}
      <Link className="button button-outline" to={route({ view: "grants" })}>{en ? "Staff access" : "委托员工"}</Link>
    </nav>
    <div className="wait-actions">
      {directory && workspaces.some(row => row.workspaceCode !== owner.workspaceCode) ?
        <label>{en ? "Service" : "所属服务"}
          <select value={owner.workspaceCode} disabled={busy || !!command.pending} onChange={event => chooseService(event.target.value)}>
            {!workspaces.some(row => row.workspaceCode === owner.workspaceCode) &&
              <option value={owner.workspaceCode}>{currentWorkspace?.workspaceName || owner.workspaceCode}</option>}
            {workspaces.map(row => <option key={row.workspaceCode} value={row.workspaceCode}>{row.workspaceName || row.workspaceCode}</option>)}
          </select>
        </label> : <p>{en ? "Service" : "所属服务"} · {currentWorkspace?.workspaceName || owner.workspaceCode}</p>}
      {directory && <>
        <button type="button" className="button button-outline" disabled={busy || !!command.pending} onClick={refreshServices}>
          {en ? "Refresh services" : "刷新服务列表"}</button>
        {servicesUpdated && <small role="status">{en ? "Services updated" : "服务列表已更新"}</small>}
      </>}
    </div>
    {snapshot && !catalog && <div className="wait-actions" role="status">
      {en ? "Catalog unavailable. Item and location IDs are shown for existing requests." : "当前服务目录暂不可用，原候补按商品和地点编号显示。"}
      <button type="button" className="button button-outline" disabled={busy || !!quote} onClick={reload}>{en ? "Reload" : "重新读取"}</button>
    </div>}
    {command.blocked && <p role="alert">{en ? "Unable to retain operation references in this browser." : "浏览器无法可靠保存原操作。"}</p>}
    {command.pending && <div role="status" className="wait-item">
      {pendingOrder ? <>
        <strong>{en ? "Order placed. Waitlist link pending." : "订单已成立，候补关联待补齐。"}</strong>
        <Link to={href(orderPath(pendingOrder, owner.workspaceCode))}>{en ? "View original order" : "查看原订单"} · {pendingOrder}</Link>
      </> : <strong>{en ? "Result pending" : "结果待核"}</strong>}
      <small>{en ? "Original operation" : "原操作号"} · {command.pending.operationId}</small>
      <div><button type="button" className="button button-outline" disabled={busy || command.blocked} onClick={() => void command.run()}>
        {pendingOrder ? (en ? "Check waitlist link" : "核对候补关联") : (en ? "Check original" : "核对原操作")}
      </button></div>
    </div>}
    {!quote && validId(opportunity) && <div className="wait-actions">
      <button type="button" className="button button-outline" disabled={disabled} onClick={() => open(opportunity)}>
        {en ? "Open the latest request from this alert" : "从提醒打开最新候补"}</button>
    </div>}
    {location.state?.waitlistRejection === "quote" && <p role="status">{en
      ? "The original option changed and the quote was declined. Review the request and check availability again."
      : "原方案已变化，报价未成立。请核对原清单并重新查货。"}</p>}
    {location.state?.waitlistRejection === "order" && <p role="status">{en
      ? "The original order attempt was declined. Review the original selection, check availability and get a new quote."
      : "原建单未成立。请核对原选择，重新查货并核对最新报价。"}</p>}
    {location.state?.waitlistRejection === "source_missing" && <p role="status">{en
      ? "The original attempt was declined. This older reference has no source locator. Review your requests."
      : "原操作已明确拒绝。旧引用未提供原件定位，请从本人候补清单核对。"}</p>}
    {reading && <p role="status">{en ? "Loading…" : "正在读取…"}</p>}
    {renew && <Link className="button button-dark" to={href(waitlistRenewPath(params, owner.workspaceCode))}>
      {en ? "Sign in again and return" : "重新登录并返回候补"}</Link>}
    {(error || command.error) && <div role="alert">{error || command.error} <button type="button" disabled={busy} className="button button-outline" onClick={() => {
      if (receipt && quote && !command.pending) {
        command.clearError(); setError(""); setSelection(undefined); setConfirmed(false); setReceipt({ ...receipt });
      } else reload();
    }}>{en ? "Reload" : "重新读取"}</button></div>}
    {!quote && rows && <>
      <label>{en ? "Status" : "候补状态"}<select value={status ?? ""} onChange={e => navigate(route({ status: e.target.value }))}>
        <option value="">{en ? "All" : "全部"}</option>{Object.entries(states).map(([key, labels]) => <option key={key} value={key}>{labels[index]}</option>)}
      </select></label>
      {!rows.items.length && <p>{en ? "No requests here yet." : "当前没有候补记录。"}</p>}
      {rows.items.map(row => <Link className="wait-item" key={row.intentId} to={route({ intentId: row.intentId })}>
        <strong>{row.fields.demand.lines.map(line => itemName(line.itemGroupId) + " × " + line.quantity).join(" · ")}</strong>
        <span>{states[row.status][index]} · {placeName(row.fields.demand.fulfillmentLocationId)} · {at(row.fields.demand.startAt, row.fields.demand.timeZone)} — {at(row.fields.demand.endAt, row.fields.demand.timeZone)} · {row.fields.demand.timeZone}</span>
        <small>{en ? "Wait until" : "候补截止"} {at(row.expiresAt, row.fields.demand.timeZone)}</small>
        <small>{en ? "Original order verification" : "原单核对"} · {orderStateText(row.orderState)}</small>
        <small>{en ? "Latest full-request match" : "最近整单匹配"} · {latestMatch(row, en, value => at(value, row.fields.demand.timeZone))}</small>
      </Link>)}
      <div className="wait-actions">{page > 1 && <Link to={route({ status, page: String(page - 1) })}>{en ? "Previous" : "上一页"}</Link>}
        {page * rows.pageSize < rows.total && <Link to={route({ status, page: String(page + 1) })}>{en ? "Next" : "下一页"}</Link>}</div>
    </>}
    {instantQuote && !quote && snapshot?.instant && <section className="wait-item">
      <h3>{en ? "Original search selection" : "当次找货原选择"}</h3>
      <p role="status">{hasOrderResult(snapshot.instant)
        ? (en ? "The order result is pending. Recheck the original operation before continuing." : "原建单结果待核，请先核对原操作。")
        : (en ? "Review the original selection. A new search requires your confirmation." : "请核对原选择，重新找货需由本人确认。")}</p>
      <CandidateComparison demand={snapshot.instant.demand} candidate={snapshot.instant.candidate} catalog={catalog} />
      <h4>{en ? "Original formal quote" : "原正式报价"} · {snapshot.instant.quote.quoteId}</h4>
      <p>{en ? "Formal quote expires" : "正式报价有效至"} · {at(snapshot.instant.quote.expiresAt, snapshot.instant.demand.timeZone)} · {snapshot.instant.demand.timeZone}</p>
      {amounts(snapshot.instant.quote)}
      {formalDifference(snapshot.instant.quote)}
      {snapshot.instant.orderOperationId && <p>{en ? "Original order operation" : "原建单操作号"} · {snapshot.instant.orderOperationId}</p>}
      <button type="button" className="button button-outline" disabled={busy} onClick={reload}>{en ? "Recheck original result" : "重新核对原结果"}</button>
      {["unconsumed", "expired"].includes(snapshot.instant.stage) && !hasOrderResult(snapshot.instant) && !command.pending && <Link className="button button-dark"
        to={route({ view: "new", quoteId: snapshot.instant.quote.quoteId })}>{en ? "Find the original items again" : "按原清单重新找货"}</Link>}
    </section>}
    {creating && validId(quotedId) && <section className="wait-item">
      {snapshot?.instant && <p>{en ? "Items are restored from your original selection. Choose new dates, locations, alternatives and alert preferences."
        : "已从本人原选择带回商品。请重新选择租期、地点、可接受的替代与提醒同意。"}</p>}
      <Link to={route({ view: "quote", quoteId: quotedId })}>{en ? "Return to original selection" : "返回原选择"}</Link>
    </section>}
    {!quote && snapshot && (repeating || repeatingOrder) && <section className="wait-item">
      <h3>{en ? "Start a new request" : "按原清单重新找货"}</h3>
      <p>{en ? "Review the items, accessories and services. Choose new dates, locations, alternatives and alert preferences." : "请核对商品、必带附件和服务，重新选择租期、地点、可接受的替代与短信提醒。"}</p>
      {intentId && <Link to={route({ intentId })}>{en ? "Return to original request" : "返回原候补"} · {intentId}</Link>}
    </section>}
    {snapshot && catalog && (creating || editing && mutable) && <div hidden={!!quote}><DemandEditor catalog={catalog} addresses={snapshot.addresses} initial={seed}
      detail={editing ? detail : undefined} busy={busy} disabled={disabled} onChange={reset} onSearch={demand => void search({ demand })} onSave={fields => {
        if (editing && detail) changeRequest("revise", operationId => waitlistApi.revise({ operationId, confirmed: true, fields, intentId: detail.intentId, expectedRevision: detail.revision }));
        else if (creating) void command.run("register", operationId => waitlistApi.register({ operationId, confirmed: true, fields }));
      }} /></div>}
    {!quote && detail && (!editing || !mutable) && <>
      {lastChange && lastChange.intentId === detail.intentId && <div className="wait-item" role="status">
        <strong>{historyActions[lastChange.action]?.[index]} · {en ? "Original operation verified" : "原操作已核实"}</strong>
        <p>{lastChange.operationId} · {en ? "Revision" : "修订"} {lastChange.revision}
          {lastChange.status && " · " + states[lastChange.status][index]}</p>
        {lastChange.duplicate && <p>{en ? "An identical request already exists. Its queue time was kept." : "已找到相同的有效候补，保留原排队时间。"}</p>}
        {lastChange.expiresAt && <p>{en ? "Deadline on this receipt" : "原收据候补截止"} · {at(lastChange.expiresAt)} · {zone}</p>}
        <p>{en ? "Waitlisting does not reserve stock." : "候补不锁库存。"}</p>
      </div>}
      {intentClosed && !enteredOrder && <div className="wait-actions" role="status">
        {en ? "The waitlist deadline has passed. Read the request again." : "候补已到截止时间，请重新读取原候补。"}
        <button type="button" className="button button-outline" disabled={busy} onClick={reload}>{en ? "Reload" : "重新读取"}</button>
      </div>}
      <section className="wait-item">
        <h3>{states[detail.status][index]} · {en ? "Revision" : "修订"} {detail.revision}</h3>
        <p>{en ? "Request ID" : "候补编号"} · {detail.intentId}</p>
        <p>{en ? "Original order verification" : "原单核对"} · {orderStateText(detail.orderState)}</p>
        {detail.orderState === "unknown" && <p role="status">{en ? "The original order evidence is incomplete or unavailable. Recheck the original operation."
          : "原单依据缺失或当前不可见，请核对原操作。"}</p>}
        {detail.orderState === "not_observed" && <p>{en ? "Before continuing, check submitted operations and original order results by their original references."
          : "继续办理前，请沿原号核对已提交操作及原单结果。"}</p>}
        {detail.orderState !== "unknown" && validId(detail.orderId) && <LinkedOrder key={detail.orderId} owner={owner} id={detail.orderId} at={at} />}
        {linkingOrder && !pendingOrder && <p role="status">{en ? "Order placed. The waitlist link is pending. Check your original order." : "订单已成立，候补关联待补齐，请核对原订单。"}</p>}
        {quoteStatus && !quote && !pendingOrder && <p>{en ? "Quote status" : "报价阶段"} · {quoteStatus}
          {detail.orderState !== "unknown" && detail.quoteId && " · " + detail.quoteId}
          {detail.orderState !== "unknown" && detail.quoteExpiresAt && " · " + (en ? "Quote expires " : "报价有效至 ") + at(detail.quoteExpiresAt) + " · " + zone}</p>}
        {detail.orderState !== "unknown" && detail.selectionExpiresAt && !quote && !pendingOrder && <p>{en ? "Selection deadline" : "方案办理截止"} · {at(detail.selectionExpiresAt)} · {zone}</p>}
        {detail.orderState !== "unknown" && quoteStatus && detail.quoteId && detail.quoteExpiresAt && !quote && !pendingOrder && <>
          <button type="button" className="button button-outline" disabled={busy || reading}
            aria-expanded={!!pastQuote} onClick={() => pastQuote ? setPastQuote(undefined) : void inspectQuote()}>
            {pastQuote ? (en ? "Hide original quote" : "收起原报价") : (en ? "View original quote" : "查看原报价")}</button>
          {pastQuote && <div className="wait-item">
            {pastQuote.source ? <CandidateComparison demand={pastQuote.source.demand} candidate={pastQuote.source.candidate} catalog={catalog} />
              : <>{plan(pastQuote.data.request)}<p>{en ? "Original selection pending verification." : "原选择快照待核实。"}</p></>}
            <h4>{en ? "Original formal quote" : "原正式报价"} · {pastQuote.data.quoteNo || pastQuote.data.id}</h4>
            <p>{en ? "Formal quote expires" : "正式报价有效至"} · {at(pastQuote.data.expiresAt)} · {zone}</p>
            {amounts(pastQuote.data)}
            {charges(pastQuote.data)}
            {pastQuote.source && formalDifference(pastQuote.source.quote)}
          </div>}
        </>}
        {canResumeQuote && !quote && <button type="button"
          className="button button-dark" disabled={disabled} onClick={resumeQuote}>{en ? "Continue reviewing this quote" : "继续核对本次报价"}</button>}
        {mutable && <p>{en ? "Waitlisting does not reserve stock. Availability is checked again at checkout." : "候补不锁库存，提交订单时会再次核对整单可用性。"}</p>}
        {plan(detail.fields.demand)}
        <p>{en ? "Registered request lines" : "登记清单行数"} · {detail.fields.demand.lines.length}</p>
        {detail.fields.demand.lines.map((line, position) => {
          const parent = detail.fields.demand.lines.findIndex(row => row.lineId === line.parentLineId);
          const relation = parent < 0 ? (en ? "Parent line pending verification" : "配套主行待核") + " · " + line.parentLineId
            : (en ? "Accessory of line " : "配套于第 ") + (parent + 1) + (en ? "" : " 行") + " · " + itemName(detail.fields.demand.lines[parent].itemGroupId);
          return <div key={line.lineId}>
            {en ? "Line " + (position + 1) : "第 " + (position + 1) + " 行"} · {itemName(line.itemGroupId)} × {line.quantity}
            {line.parentLineId && <span> · {relation}</span>}
            {Object.entries(line.requirements ?? {}).map(([k, v]) => <span key={k}> · {k} {v}</span>)}
            {!!line.alternativeItemGroupIds?.length && <p>{en ? "Allowed alternatives" : "允许替代"} · {line.alternativeItemGroupIds.map(itemName).join("、")}</p>}
          </div>;
        })}
        {detail.fields.demand.alternativeLocations?.map((place, i) => <p key={i}>{originalBookingModeLabel(place.fulfillmentMode, en)} · {placeName(place.fulfillmentLocationId)} → {placeName(place.returnLocationId ?? place.fulfillmentLocationId)}</p>)}
        {(detail.fields.demand.earliestStartAt || detail.fields.demand.latestStartAt) && <p>{en ? "Flexible start" : "弹性起租"} · {at(detail.fields.demand.earliestStartAt ?? detail.fields.demand.startAt)} — {at(detail.fields.demand.latestStartAt ?? detail.fields.demand.startAt)}</p>}
        {detail.fields.demand.budget && <p>{en ? "Budget" : "偏好预算"} · {detail.fields.demand.budget.amount} {detail.fields.demand.budget.currency}</p>}
        <p>{en ? "Queued" : "入队"} {at(detail.queuedAt)} · {en ? "Wait until" : "候补截止"} {at(detail.expiresAt)}</p>
        <p>{detail.fields.consent?.sms ? (en ? "SMS enabled" : "已同意短信提醒") : (en ? "SMS off" : "未开启短信提醒")}
          {detail.fields.consent?.intervalHours && " · " + detail.fields.consent.intervalHours + (en ? " h" : " 小时")}</p>
        <p>{en ? "Latest full-request match" : "最近整单匹配"} · {latestMatch(detail, en, at)}</p>
        <h4>{en ? "Latest stock observation for the original items" : "最近原样库存观察"}</h4>
        {detail.lastObservation ? <>
          <p>{[at(detail.lastObservation.observedAt), ...generalReasons(detail.lastObservation)].join(" · ")}</p>
          {!detail.lastObservation.shortages.length && <p>{en
            ? "This original-stock observation lists no shortages. Full-request availability and eligibility still require a fresh check."
            : "本次原样观察未列缺件，当前整单可租性和资格仍须重新核对。"}</p>}
        </> : <p>{en ? "No stock observation for the original items yet." : "尚无原样库存观察。"}</p>}
        {detail.lastObservation?.shortages.map(pool => shortage(pool, detail.fields.demand.lines))}
        {catalog && active && !command.pending && <p>{en ? "Your request is still in the queue. Check all items again when an option expires or stock changes."
          : "原候补仍在排队。机会过期或库存变化后，可在这里重新核对整单。"}</p>}
        <div className="wait-actions">
          {catalog && active && <button className="button button-dark" disabled={busy || command.pending?.action === "order"} onClick={() => void search({ intentId: detail.intentId, expectedRevision: detail.revision })}>{en ? "Check now" : "立即查货"}</button>}
          {mutable && <>
            {catalog && <Link className="button button-outline" to={route({ intentId: detail.intentId, view: "edit" })}>{en ? "Edit" : "编辑与提醒"}</Link>}
            {detail.fields.consent?.sms && <button className="button button-outline" disabled={disabled} onClick={() => {
              if (!window.confirm(en ? "Stop SMS alerts and keep your place in the queue?" : "停止到货短信并保留原候补条件和排队时间？")) return;
              changeRequest("revise", operationId => waitlistApi.revise({ operationId, confirmed: true, intentId: detail.intentId,
                expectedRevision: detail.revision, fields: { ...detail.fields, consent: { sms: false } } }));
            }}>{en ? "Stop SMS alerts" : "停止到货短信"}</button>}
            {(active || catalog) && <button className="button button-outline" disabled={disabled} onClick={() => changeState(active ? "pause" : "resume")}>{active ? (en ? "Pause" : "暂停") : (en ? "Resume" : "恢复")}</button>}
            <button className="button button-outline" disabled={disabled} onClick={() => changeState("cancel")}>{en ? "Cancel" : "取消候补"}</button></>}
          {catalog && repeatable && !disabled && <Link className="button button-outline" to={route({ intentId: detail.intentId, view: "again" })}>
            {en ? "Find these items again" : "按原清单重新找货"}</Link>}
          {detail.orderState !== "unknown" && validId(detail.orderId) && detail.orderId !== pendingOrder && detail.orderId !== fromOrder && <Link className="button button-dark" to={href(orderPath(detail.orderId, owner.workspaceCode))}>{en ? "Order details" : "查看原订单"}</Link>}
          {linkingOrder && !pendingOrder && <button type="button" className="button button-outline" disabled={busy} onClick={reload}>{en ? "Refresh request" : "刷新候补"}</button>}
        </div>
      </section>
      {detail.opportunities.map(row => <section className="wait-item" key={row.opportunityId}>
        <strong>{phases[row.status][index]} · {at(row.observedAt)}</strong>
        <span>{en ? "Opportunity ID" : "机会编号"} · {row.opportunityId}</span>
        <span>{en ? "Opportunity ends" : "展示截止"} {at(row.expiresAt)} · {en ? "Revision" : "修订"} {row.revision}</span>
        {row.revision !== detail.revision && <span>{en ? "This alert refers to a different revision. Review the current request."
          : "该提醒对应其他修订，请核对当前候补条件。"}</span>}
        {Date.parse(row.expiresAt) <= Date.now() && <span>{en ? "This opportunity has expired. Check the latest request above." : "这次机会已过期，请以上方最新候补为准。"}</span>}
        {row.reason && <span>{en ? "Reason recorded for this alert" : "该次提醒原因"} · {noticeReasons[row.reason]?.[index] ?? (en ? "Reason pending verification" : "提醒原因待核实")}</span>}
        {row.acceptedAt && <span>{en ? "Accepted" : "受理"} {at(row.acceptedAt)}</span>}
        {row.deliveredAt && <span>{en ? "Delivered" : "送达"} {at(row.deliveredAt)}</span>}
        {row.openedAt && <span>{en ? "Opened" : "打开"} {at(row.openedAt)}</span>}
        {(row.acceptedAt || row.deliveredAt) && <button className="button button-outline" disabled={disabled} onClick={() => open(row.opportunityId)}>{en ? "Open latest" : "打开最新候补"}</button>}
      </section>)}
      <details open={page > 1}><summary>{en ? "History" : "修订履历"}</summary>{detail.history.map(row => <p key={row.revision}>
        {en ? "Revision" : "修订"} {row.revision} · {historyActions[row.action]?.[index] ?? row.action} · {historyOrigins[row.source][index]}
        {" · "}{en ? "Handled" : "办理时间"} {at(row.occurredAt)}<br />
        {en ? "Queue time on this revision" : "原入队时间"} · {row.queuedAt ? at(row.queuedAt) : (en ? "Pending verification" : "待核实")}
      </p>)}</details>
      {(page > 1 || detail.moreHistory || detail.moreOpportunities) && <nav className="wait-actions">
        {page > 1 && <Link to={route({ intentId: detail.intentId, page: String(page - 1) })}>{en ? "Previous" : "上一页"}</Link>}
        <span>{en ? "History page" : "履历页"} {page}</span>
        {(detail.moreHistory || detail.moreOpportunities) && page < 100000 && <Link to={route({ intentId: detail.intentId, page: String(page + 1) })}>{en ? "Next" : "下一页"}</Link>}
      </nav>}
    </>}
    {searching && <p role="status">{en ? "Checking all items…" : "正在核对整单…"}</p>}
    {observation && <section className="wait-item" aria-live="polite">
      <h3>{matches[observation.result.status][index]} · {at(observation.result.observedAt)}</h3>
      {!observation.result.complete && <p>{en ? "The scope of this check or displayed results is limited. Review the original reasons."
        : "本次核对及展示范围受限，请核对原原因。"}</p>}
      {generalReasons(observation.result).map(reason => <p key={reason}>{reason}</p>)}
      {!!searchedLines?.length && <>
        <h4>{en ? "Stock for your original items" : "原清单库存"}</h4>
        {searchedLines.map((line, position) => {
          const rows = observation.result.originalInventory?.filter(row => row.lineId === line.lineId) ?? [];
          const observed = rows.length === 1 && rows[0].itemGroupId === line.itemGroupId && rows[0].quantity === line.quantity
            ? rows[0] : undefined;
          return <p key={line.lineId + ":" + position}>
            {en ? "Line " + (position + 1) : "第 " + (position + 1) + " 行"}{" · "}{line.lineId}
            {" · "}{itemName(line.itemGroupId)} × {line.quantity} {observed?.unit?.trim() || (en ? "Unit pending" : "单位待核")}
            {" · "}{observed ? stockLabels[observed.status]?.[index] ?? stockLabels.unknown[index] : stockLabels.unknown[index]}</p>;
        })}
        <small>{en ? "Stock is checked at the time shown. We verify the full order and eligibility again at checkout."
          : "库存以本次查货时点为准。下单时还会核对整单可租性和租赁资格。"}</small>
      </>}
      {!observation.result.originalInventory?.length && <p>{en
        ? "This check did not provide stock by original request line. Satisfied items remain unverified."
        : "本次查货未提供原清单逐行库存，已满足行仍待核实。"}</p>}
      {observation.result.shortages.map(pool => shortage(pool, searchedLines))}
      {observation.result.candidates.map(candidate => <article className="wait-item" key={candidate.candidateId}>
        <h4>{types[candidate.kind][index]}</h4>
        {searchedDemand ? <CandidateComparison demand={searchedDemand} candidate={candidate} catalog={catalog} /> : plan(candidate.request)}
        <button className="button button-dark" disabled={disabled || !searchedDemand || candidateAllocationState(searchedDemand, candidate) === "conflict"
          || ["conflict", "duplicate"].includes(candidateServiceState(searchedDemand, candidate))
          || !(Date.parse(candidate.expiresAt) > Date.now())} onClick={() => choose(candidate)}>{en ? "Get a fresh quote" : "按此方案重新报价"}</button>
      </article>)}
    </section>}
    {orderSelection && <section className="wait-item" role="status">
      <h3>{orderSelection.stage === "consumed" && validId(orderSelection.orderId) ? (en ? "Order placed. Review the original order." : "订单已成立，请核对原订单。")
        : (en ? "The original order result is pending." : "原建单结果待核。")}</h3>
      {orderSelection.stage === "consumed" && validId(orderSelection.orderId) && <Link to={href(orderPath(orderSelection.orderId, owner.workspaceCode))}>
        {en ? "View original order" : "查看原订单"} · {orderSelection.orderId}</Link>}
      {orderSelection.associationPending && <p>{en ? "The waitlist link is pending." : "候补关联待补齐。"}</p>}
      {orderSelection.orderOperationId && <p>{en ? "Original order operation" : "原建单操作号"} · {orderSelection.orderOperationId}</p>}
      <button type="button" className="button button-outline" disabled={busy} onClick={() => void recheckOrder()}>
        {en ? "Recheck original result" : "重新核对原结果"}</button>
    </section>}
    {receipt && quote && !orderSelection && <section className="wait-item" role="status">
      <h3>{en ? "Review quote" : "核对报价"} · {quote.quoteId}</h3>
      <p>{receipt.intentId ? (en ? "Waitlist request " : "候补编号 ") + receipt.intentId + (en ? " · Revision " : " · 修订 ") + receipt.revision
        : (en ? "Instant search" : "当次找货")}</p>
      {!original && !error && <p>{en ? "Checking the original quote…" : "正在核对原报价…"}</p>}
      {original && (selection?.source ? <CandidateComparison demand={selection.source.demand} candidate={selection.source.candidate} catalog={catalog} />
        : <>{plan(original.request)}<p>{en ? "Original selection pending verification." : "原选择快照待核实。"}</p></>)}
      {original && <h4>{en ? "Formal quote" : "正式报价"}</h4>}
      {original && <p>{en ? "Formal quote expires" : "正式报价有效至"} {at(quote.expiresAt)} · {zone}</p>}
      {original && <p>{en ? "Selection deadline" : "方案办理截止"} · {selection?.selectionExpiresAt
        ? at(selection.selectionExpiresAt) + " · " + zone
        : (en ? "Unverified in this version. Eligibility is checked again when placing the order." : "本版本未提供，下单时仍须重新核对办理资格。")}</p>}
      {original && amounts(original)}
      {original && charges(original)}
      {original && formalDifference(quote)}
      {original && (!intentClosed && !quoteExpired && quoteDeadline && Date.parse(quoteDeadline) > Date.now() ? <>
        <label className="wait-check"><input type="checkbox" checked={confirmed} disabled={disabled} onChange={event => setConfirmed(event.target.checked)} />
          {en ? "I confirm these items, dates and current charges." : "我已确认本次商品、取还安排和最新费用。"}</label>
        <button className="button button-dark" disabled={disabled || !confirmed} onClick={() => {
          if (!(Date.parse(quoteDeadline) > Date.now())) {
            setQuoteExpired(true); setConfirmed(false);
            setError(en ? "The selection deadline has passed. Check availability again from the original items." : "方案办理已截止，请回原清单重新查货。"); return;
          }
          void placeOrder();
        }}>{en ? "Confirm and place order" : "确认并下单"}</button></> : <p role="status">{en
          ? "The selection deadline has passed. Check availability again from the original items." : "方案办理已截止，请回原清单重新查货。"}</p>)}
      <button className="button button-outline" disabled={busy} onClick={() => {
        if (validId(receipt.intentId)) navigate(route({ intentId: receipt.intentId }), { replace: true });
        else if (instantQuote) navigate(route({ view: "new", quoteId: quote.quoteId }), { replace: true });
        else { reset(); setError(""); }
      }}>{en ? "Back to request" : "返回原清单"}</button>
    </section>}
    {!quote && snapshot?.grants && <>
      {catalog && <form className="wait-form" onSubmit={e => {
        e.preventDefault(); const data = new FormData(e.currentTarget);
        try {
          const expiresAt = readTime(String(data.get("expiresAt")), zone), locationId = String(data.get("location")), employeeId = String(data.get("employee")).trim();
          if (!validId(employeeId) || Date.parse(expiresAt) <= Date.now()) throw new Error();
          void command.run("delegate", operationId => waitlistApi.delegate({ employeeId, locationId, expiresAt, confirmed: true, operationId }));
        } catch { setError(en ? "Check the employee ID and expiration time." : "请核对员工编号与授权截止时间。"); }
      }}><fieldset disabled={disabled}>
        <legend>{en ? "Authorize a staff member" : "授权员工代办候补"}</legend>
        <p>{en ? "Only for waitlist changes at this location. Only you can consent, quote or order." : "限该地点的候补代办。短信同意、报价与下单由本人办理。"}</p>
        <div className="wait-grid"><label>{en ? "Employee ID" : "员工编号"}<input required name="employee" maxLength={191} /></label>
          <label>{en ? "Location" : "地点"}<select name="location" required><option value="">—</option>{catalog.locations.map(loc => <option key={loc.id} value={loc.id}>{loc.name}</option>)}</select></label>
          <label>{en ? "Expires" : "授权截止"} · {zone}<input type="datetime-local" required name="expiresAt" /></label>
        </div><button className="button button-dark">{en ? "Confirm authorization" : "确认授权"}</button>
      </fieldset></form>}
      {!snapshot.grants.length && <p>{en ? "No authorizations on this page." : "本页暂无委托。"}</p>}
      {snapshot.grants.map(grant => <section className="wait-item" key={grant.delegationId}>
        <strong>{grant.employeeId} · {placeName(grant.locationId)}</strong><span>{en ? "Authorization ID" : "委托编号"} · {grant.delegationId}</span>
        <span>{at(grant.expiresAt)} · {zone} · {en ? grant.state : ({ active: "有效", expired: "已过期", revoked: "已撤销" })[grant.state]}</span>
        {grant.state === "active" && <button className="button button-outline" disabled={disabled}
          onClick={() => void command.run("revoke", operationId => waitlistApi.revoke({ operationId, confirmed: true, delegationId: grant.delegationId }))}>{en ? "Revoke" : "撤销授权"}</button>}
      </section>)}
      {(page > 1 || snapshot.grants.length === 10) && <nav className="wait-actions">
        {page > 1 && <Link to={route({ view: "grants", page: String(page - 1) })}>{en ? "Previous" : "上一页"}</Link>}
        {snapshot.grants.length === 10 && page < 100000 && <Link to={route({ view: "grants", page: String(page + 1) })}>{en ? "Next" : "下一页"}</Link>}
      </nav>}
    </>}
  </div>;
}
