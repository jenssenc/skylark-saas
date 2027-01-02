/** 员工按当前地点核对原周期协议、账单与原单。本人确认保留在客户侧，财务字段按原投影展示。 */
import type { RentalCycleAgreement, RentalCyclePeriod, RentalCycleReceipt, RentalCycleReschedulePreview, RentalCycleTerminationReview } from "@rental-os/rental-core/clients/staff";
import { cycleBalanceText, cycleCashLabel, cycleFulfillment, cycleQuoteText, cycleReschedulePreview, currentCycleReschedule } from "@rental-os/rental-core/clients/staff";
import { canReadCycles, canPrepareCycleReschedule, canReviewCycleTermination, cycles } from "../../api/cycles";
import { serverNow } from "../../core/clock";
import { newKey } from "../../core/keys";
import { captureRescheduleOwner } from "./reschedule-operation";
import { captureTerminationOwner } from "./termination-operation";
import { presentTerminationReview, terminationHistory, terminationReviewMatches } from "./termination";
import { contextEvents, currentLocation, loadContext } from "../../core/context";
import { describeError } from "../../core/errors";
import { orderStatusLabel } from "../../core/labels";
import { can, isSignedIn, sessionEvents } from "../../core/session";
import { themeBehavior } from "../../core/theme-behavior";
import { buildUrl, confirmDialog, navigate, relaunch, ROUTES } from "../../core/ui";
import { assetPageScopeKey } from "../asset-ledger/exit-operation";
import { accountingMoney, accountingTime } from "../asset-ledger/accounting-record";

const statuses = { draft: "协议草稿", active: "协议已生效", withdrawn: "协议已撤回" };
const renewalStates = { pending_payment: "资金待核，尚未生效", effective: "续约已生效", cancelled: "续约已取消", expired: "续约已过期" };
const collections = { unknown: "收款待核", unpaid: "本期未收款", partial: "本期部分收款", settled: "本期已结清", excess: "本期超收待处理" };
const reviews = { original_changed: "原订单已变化，请核对原单", original_cancelled: "原单已撤，账期及收退记录继续保留",
  funding_pending: "原资金尚待核对", allocation_pending: "原款存在待分配份额" };
const idValid = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,191}$/u.test(value);
function rescheduleFacts(view: RentalCycleAgreement, offer: RentalCycleReschedulePreview) {
  const at = (value: string) => accountingTime(value, view.plan.timeZone);
  const money = (value: number | null | undefined) => accountingMoney(value, offer.currency);
  const period = (label: string, value: RentalCyclePeriod | null) => {
    if (value === null) return label + " 该版未排该期";
    if (!value) return label + " 待核实";
    return [label + " " + at(value.startAt) + " 至 " + at(value.endAt),
      "应付时点 " + at(value.dueAt), "本期金额 " + money(value.amount)].join("\n");
  };
  const issued = offer.issuedAdjustments;
  const adjustments = Array.isArray(issued) ? issued.map(row => [
    "已出账期 " + row.sequence + " · 账单编号 " + row.billId + " · 原出账修订 " + row.issuedRevision,
    "原出账金额 " + money(view.bills.find(bill => bill.billId === row.billId)?.issuedAmount),
    "本期当前金额 " + money(view.bills.find(bill => bill.billId === row.billId)?.amount),
    period("改期前", row.before), period("改期后", row.after), "本次账期差额 " + money(row.differenceAmount),
    ...(row.after === null ? ["本期停开，原账单与收退记录保留。"] : [])
  ].join("\n")) : view.bills.length ? ["本版未提供已出账期调整依据，请核对原账单。"] : [];
  return ["原订单 " + offer.orderId, "新报价 " + offer.quoteId,
    "原区间 " + at(offer.originalStartAt) + " 至 " + at(offer.originalEndAt), "新取还 " + at(offer.startAt) + " 至 " + at(offer.endAt),
    "本次截止 " + at(offer.expiresAt), "改期后租金 " + money(offer.payableAmount),
    "租金增加 " + money(offer.additionalAmount), "租金核减 " + money(offer.refundReviewAmount),
    ...adjustments,
    ...(issued?.length ? ["逐期明细用于核对本次整单租金增减，原账单与收退记录保留。"] : []),
    ...offer.periods.map(row => period("期次 " + row.sequence, row)),
    "实际待收、超收和可退金额请沿原订单当前余额核对。库存仍须客户确认时复核，经办准备须客户本人同意。"].join("\n");
}
const initial = () => ({ loading: false, error: "", title: "", facts: "", items: "", funding: "", balance: "", review: "", location: "", orderId: "",
  busy: false, pending: "", canPrepare: false, quoteId: "", reason: "", offerFacts: "", offerReady: false, preparedNote: "", preparedFacts: "", accepted: false,
  rows: [] as Array<{ id: string; title: string; text: string }>, periods: [] as Array<{ key: string; title: string; text: string }>,
  fulfillment: [] as ReturnType<typeof cycleFulfillment>,
  renewalNote: "", renewals: [] as Array<{ id: string; title: string; facts: string; periods: Array<{ key: string; title: string; text: string }> }>,
  rescheduleHistoryNote: "", reschedules: [] as Array<{ id: string; title: string; facts: string }>,
  bills: [] as Array<{ id: string; title: string; text: string }>, page: 1, pages: 0, loaded: false, canOrder: false,
  terminationHistory: "", canReviewTermination: false, terminationPending: "", terminationReady: false, terminationReceipt: "",
  terminationContract: false, terminationOutstanding: false,
  terminationSections: [] as ReturnType<typeof presentTerminationReview> });
Page({
  behaviors: [themeBehavior], data: initial(),
  query: {} as Record<string, string>, visible: false, generation: 0, scope: "",
  original: undefined as RentalCycleAgreement | undefined,
  owner: undefined as ReturnType<typeof captureRescheduleOwner> | undefined,
  terminationOwner: undefined as ReturnType<typeof captureTerminationOwner> | undefined,
  terminationReview: undefined as RentalCycleTerminationReview | undefined,
  completedTermination: undefined as { receipt: RentalCycleReceipt; scope: string } | undefined,
  offer: undefined as RentalCycleReschedulePreview | undefined,
  timer: undefined as ReturnType<typeof setTimeout> | undefined,
  proposalTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  offSession: undefined as (() => void) | undefined, offContext: undefined as (() => void) | undefined,
  onLoad(query: Record<string, string>) { this.query = query; },
  onShow() { this.visible = true; void this.load(); },
  onHide() { this.visible = false; this.withdraw(); },
  onUnload() { this.visible = false; this.withdraw(); },
  withdraw() {
    if (this.timer) clearTimeout(this.timer); this.timer = undefined; this.offer = undefined; this.owner = undefined;
    this.terminationOwner = undefined; this.terminationReview = undefined; this.completedTermination = undefined;
    if (this.proposalTimer) clearTimeout(this.proposalTimer); this.proposalTimer = undefined;
    this.generation++; this.scope = ""; this.original = undefined;
    this.offSession?.(); this.offContext?.(); this.offSession = undefined; this.offContext = undefined;
    this.setData(initial());
  },
  current(generation: number) { return this.visible && generation === this.generation && !!this.scope && this.scope === assetPageScopeKey() && canReadCycles(); },
  async load() {
    if (!this.visible || this.data.loading) return;
    const completed = this.completedTermination;
    this.withdraw();
    if (!isSignedIn()) { relaunch(ROUTES.login); return; }
    const generation = this.generation;
    this.setData({ loading: true });
    try {
      await loadContext();
      if (!this.visible || generation !== this.generation) return;
      const scope = assetPageScopeKey();
      if (!scope || !canReadCycles()) throw new Error("缺少周期协议或原业务读取权限");
      this.scope = scope;
      this.owner = captureRescheduleOwner();
      this.terminationOwner = canReviewCycleTermination() ? captureTerminationOwner() : undefined;
      if (!this.retained()) return;
      if (completed && completed.scope === scope && canReviewCycleTermination() && completed.receipt.agreementId === this.query.agreementId) {
        this.completedTermination = completed;
        const receipt = completed.receipt;
        this.setData({ terminationReceipt: ["已按原操作核实交回复核登记", "原操作 " + receipt.operationId,
          "原协议 " + receipt.agreementId + " · 登记修订 " + receipt.revision + " · 通知修订 " + receipt.noticeRevision,
          "原订单 " + receipt.orderId, "原登记时刻 " + receipt.occurredAt, "原来源摘要 " + receipt.sourceHash,
          "收退款、押金、预授权及企业债权继续沿原单办理。"].join("\n") });
      }
      const changed = () => { if (!this.current(generation)) { this.withdraw(); this.setData({ error: "本人、空间或地点已变化，请重新读取原协议。" }); } };
      this.offSession = sessionEvents.on(changed); this.offContext = contextEvents.on(changed);
      this.setData({ location: currentLocation()?.name ?? "全部受权地点" });
      if (this.query.agreementId !== undefined) {
        if (!idValid(this.query.agreementId)) throw new Error("原周期协议编号无效");
        const view = await cycles.detail(this.query.agreementId);
        if (!this.current(generation)) return;
        if (view.agreementId !== this.query.agreementId || view.planHash !== view.plan?.planHash || view.quoteId !== view.plan.terms.quoteId
          || view.currency !== view.plan.currency || !Object.prototype.hasOwnProperty.call(statuses, view.status)
          || currentLocation()?.id && view.locationId !== currentLocation()?.id) throw new Error("原周期协议不在当前对象或地点范围");
        const recorded = this.completedTermination?.receipt;
        if (recorded && (view.revision < recorded.revision || view.planHash !== recorded.planHash || view.orderId !== recorded.orderId))
          throw new Error("交回复核登记已核实，协议新版本尚未读回，请重新读取原协议");
        this.original = view; this.present(view);
      } else {
        const page = Number(this.query.page ?? 1), locationId = currentLocation()?.id;
        if (!Number.isSafeInteger(page) || page < 1 || page > 100000) throw new Error("周期协议页码无效");
        const result = await cycles.list({ page, pageSize: 20, ...(locationId && { locationId }) });
        if (!this.current(generation)) return;
        if (result.page !== page || result.pageSize !== 20 || !Number.isSafeInteger(result.total) || result.total < 0
          || !Array.isArray(result.items) || new Set(result.items.map(row => row.agreementId)).size !== result.items.length
          || result.items.some(row => !idValid(row.agreementId) || !Object.prototype.hasOwnProperty.call(statuses, row.status)
            || locationId && row.locationId !== locationId)) throw new Error("周期目录与当前地点范围不符");
        this.setData({ loaded: true, rows: result.items.map(row => ({ id: row.agreementId, title: statuses[row.status],
          text: [row.agreementId, row.startAt + " 至 " + row.endAt, accountingMoney(row.rent, row.currency)].join("\n") })), page, pages: Math.ceil(result.total / result.pageSize) });
      }
    } catch (error) {
      if (!this.visible || generation !== this.generation) return;
      this.original = undefined; this.setData({ ...initial(), terminationReceipt: this.data.terminationReceipt });
      this.fail(error);
      // 协议读取失联时仍可核对已保存的准备原号；失权由 fail 撤回整个页面范围。
      if (this.current(generation)) this.retained();
    } finally { if (this.visible && generation === this.generation) this.setData({ loading: false }); }
  },
  present(view: RentalCycleAgreement) {
    const { plan } = view, money = (value: number | null) => accountingMoney(value, view.currency), at = (value: string) => accountingTime(value, plan.timeZone);
    const pricing = cycleQuoteText(plan, money);
    const periods = (rows: RentalCyclePeriod[], currency: string) => rows.map(row => ({ key: String(row.sequence),
      title: "期次 " + row.sequence + " · " + accountingMoney(row.amount, currency),
      text: ["服务区间 " + at(row.startAt) + " 至 " + at(row.endAt), "原周期区间 " + at(row.periodStartAt) + " 至 " + at(row.periodEndAt),
        "服务天数／原周期天数 " + row.days + " / " + row.periodDays, "出账时点 " + at(row.issueAt), "应付时点 " + at(row.dueAt), "原尾差（分） " + row.roundingCent].join("\n") }));
    this.setData({ loaded: true, title: statuses[view.status], orderId: view.orderId ?? "", canOrder: can("rental-os:order:view"),
      terminationHistory: terminationHistory(view), canReviewTermination: view.status === "active" && !!view.orderId && canReviewCycleTermination(),
      canPrepare: canPrepareCycleReschedule() && view.status === "active" && !!view.orderId
        && (view.orderStatus === "reserved" || view.orderStatus === "ready_for_pickup"),
      preparedFacts: view.rescheduleProposal ? rescheduleFacts(view, view.rescheduleProposal.preview) : "",
      review: view.review ? reviews[view.review] : "",
      facts: ["协议编号 " + view.agreementId, "原协议修订 " + view.revision, "核对时点 " + at(view.observedAt), "营业时区 " + plan.timeZone,
        ...(plan.enterprisePayer ? ["企业合同及付款主体 " + plan.enterprisePayer.name + " · " + plan.enterprisePayer.noticeVersion] : []),
        ...(view.correction ? ["原变更编号 " + view.correction.changeId + " · 更正于 " + at(view.correction.recordedAt),
          "更正前后租金 " + money(view.correction.originalRent) + " → " + money(view.correction.revisedRent),
          ...view.correction.periods.map(row => "期次 " + row.sequence + " · " + money(row.originalAmount) + " → " + money(row.amount))] : []),
        "原报价 " + plan.quoteNo + " · " + view.quoteId, "原报价有效至 " + at(plan.expiresAt),
        "原协议租期 " + at(plan.startAt) + " 至 " + at(plan.endAt), "原领取地点 " + plan.locationId,
        ...(view.confirmedAt ? ["客户确认时间 " + at(view.confirmedAt)] : []),
        ...(view.orderId ? ["原订单 " + view.orderId, "原订单当前状态 " + (view.orderStatus ? orderStatusLabel(view.orderStatus) : "待核实")] : []),
        plan.terms.pricing === "installments" ? "整段租金分期收款" : "逐周期形成租金",
        plan.terms.proration === "whole_period" ? "不足整期按整期收费，须客户明确确认" : "按原周期实际天数折算",
        "责任约定 " + plan.terms.liability, "终止约定 " + plan.terms.termination,
        "周期计划租金 " + money(plan.rent), "原报价应付 " + money(plan.payable), "押金 " + money(plan.deposit), "预授权 " + money(plan.preauthorization)].join("\n"),
      items: [...pricing.lines.map(row => row.text), pricing.summary].join("\n\n"),
      balance: can("rental-os:finance:view") ? cycleBalanceText(view, money, at) : "",
      fulfillment: cycleFulfillment(view, at, false, can("rental-os:finance:view") ? money : undefined),
      funding: view.funding && can("rental-os:finance:view") ? ["原单累计实收 " + money(view.funding.collected), "原单累计实退 " + money(view.funding.refunded),
        "原单未付 " + money(view.funding.due), "原单持有押金 " + money(view.funding.depositHeld), "原单持有预授权 " + money(view.funding.preauthorizationHeld),
        view.funding.pending && "原资金尚待核对"].filter(Boolean).join("\n") : "",
      periods: periods(plan.periods, view.currency),
      rescheduleHistoryNote: view.status === "active" && !Array.isArray(view.reschedules) ? "改期历史待核，请查看原订单。" : "",
      reschedules: (view.reschedules ?? []).map(row => ({ id: row.changeId, title: "原单已生效改期 · " + at(row.appliedAt),
        facts: ["原变更 " + row.changeId, "原提案 " + row.proposalId, "生效协议修订 " + row.appliedRevision, rescheduleFacts(view, row)].join("\n") })),
      renewalNote: view.status !== "active" ? "" : !view.renewals ? "续约记录待核，请核对原订单。" : view.renewals.length ? "" : "截至核对时点暂无续约申请。",
      renewals: (view.renewals ?? []).map(row => ({ id: row.extensionId, title: renewalStates[row.status] ?? "续约状态待核",
        facts: ["原申请 " + row.extensionId, "申请确认时间 " + at(row.confirmedAt),
          row.status === "effective" && "续约生效时间 " + (row.effectiveAt ? at(row.effectiveAt) : "待核实"),
          "原到期 " + at(row.originalEndAt), "申请续至 " + at(row.newEndAt), "续约租金 " + accountingMoney(row.rentalAmount, row.currency),
          "续约申请金额 " + accountingMoney(row.payableAmount, row.currency), "增加押金 " + accountingMoney(row.depositDelta, row.currency),
          "增加预授权 " + accountingMoney(row.preAuthDelta, row.currency), row.status === "effective" ? "已接续账期" : "原申请试算账期"].filter(Boolean).join("\n"),
        periods: periods(row.periods, row.currency) })),
      bills: view.bills.map(row => ({ id: row.billId, title: "期次 " + row.sequence + " · " + collections[row.collection],
        text: ["账单编号 " + row.billId, "出账时点 " + at(row.issuedAt), "应付时点 " + at(row.dueAt), "本期当前金额 " + money(row.amount),
          "原出账金额 " + accountingMoney(row.issuedAmount, view.currency),
          ...(row.termination ? [row.termination === "stopped" ? "本期停开，原账单与收退记录保留。" : "期内结束，沿原单核费。"] : []),
          ...(row.collection === "excess" ? ["本期超收 " + money(row.excess ?? null)] : []),
          ...(row.corporateApplied == null ? [] : ["本期企业净核销 " + money(row.corporateApplied)]),
          "本期已核收款 " + money(row.collected), "本期已核退款 " + money(row.refunded), "本期未付 " + money(row.unpaid),
          row.overdue == null ? "逾期待核" : row.overdue ? "已逾期" : "截至时点未逾期",
          ...row.allocations.map(item => "原款 " + item.sourceId + " · " + cycleCashLabel(item, at) + " " + money(item.amount)
            + " · 归属编号 " + item.allocationId + " · 登记于 " + at(item.allocatedAt))].join("\n") }))
    });
    this.proposalDeadline(view);
  },
  proposalDeadline(view: RentalCycleAgreement) {
    if (this.proposalTimer) clearTimeout(this.proposalTimer);
    this.proposalTimer = undefined;
    const generation = this.generation;
    if (!this.current(generation) || this.original !== view) return;
    const proposal = currentCycleReschedule(view, serverNow());
    this.setData({ preparedNote: view.rescheduleProposal ? proposal
      ? "本次改期提案已准备，须由客户本人重新核对并明确确认；目前尚未改动原单或收退款。"
      : "改期提案已过期或待核，请沿原号核对，不能代客户确认。" : "" });
    if (proposal) this.proposalTimer = setTimeout(() => {
      if (this.current(generation) && this.original === view) this.proposalDeadline(view);
    }, Math.max(1, Math.min(2147483647, Date.parse(proposal.preview.expiresAt) - serverNow())));
  },
  retained() {
    try {
      const ref = this.owner?.pending();
      const termination = this.terminationOwner?.pending();
      this.setData({ pending: ref ? "原操作 " + ref.operationId + " · 原协议 " + ref.agreementId + " · 提交修订 " + ref.revision + "。只可查询原结果，不可另号重办。" : "",
        terminationPending: termination ? "原终止操作 " + termination.operationId + " · 原协议 " + termination.agreementId
          + " · 提交修订 " + termination.revision + " · 通知修订 " + termination.noticeRevision + "。请只查询原结果。" : "" });
      return true;
    } catch {
      this.withdraw();
      this.setData({ error: "周期原操作引用无法读取，请保留本机记录核对，不可重新办理。" });
      return false;
    }
  },
  clearOffer() {
    if (this.timer) clearTimeout(this.timer); this.timer = undefined; this.offer = undefined;
    this.setData({ offerFacts: "", offerReady: false, accepted: false });
  },
  clearTermination() {
    this.terminationReview = undefined;
    this.setData({ terminationSections: [], terminationReady: false, terminationContract: false, terminationOutstanding: false });
  },
  fail(error: unknown) {
    const problem = describeError(error);
    if (["UNAUTHENTICATED", "AUTH_REQUIRED", "AUTH_EXPIRED", "FORBIDDEN", "NOT_FOUND", "STALE_CONTEXT"].includes(problem.code)) this.withdraw();
    else { this.clearOffer(); this.clearTermination(); }
    this.setData({ error: problem.message });
  },
  onPrepareField(event: WechatMiniprogram.Input) {
    if (!this.current(this.generation) || this.data.busy || this.data.pending || this.data.terminationPending) return;
    const field = event.currentTarget.dataset.field;
    if (field !== "quoteId" && field !== "reason") return;
    this.clearOffer(); this.setData({ [field]: event.detail.value });
  },
  onAcceptPrepare(event: WechatMiniprogram.CheckboxGroupChange) {
    if (this.current(this.generation) && !this.data.busy && !this.data.pending && !this.data.terminationPending) this.setData({ accepted: event.detail.value.includes("prepare") });
  },
  async onPreparePreview() {
    const view = this.original, owner = this.owner, generation = this.generation, quoteId = this.data.quoteId.trim();
    if (!view || !owner || !this.current(generation) || this.data.busy || !canPrepareCycleReschedule()) return;
    if (!this.retained() || this.data.pending || this.data.terminationPending) return;
    this.clearOffer(); this.setData({ busy: true, error: "" });
    try {
      if (!idValid(quoteId) || quoteId === view.quoteId) throw new Error("请填写同原客户、商品及地点的新报价编号，不能复用初签报价");
      const offer = await cycles.reschedulePreview({ agreementId: view.agreementId, revision: view.revision, planHash: view.planHash, quoteId });
      if (!this.current(generation) || this.original !== view || this.owner !== owner) return;
      if (!cycleReschedulePreview(view, offer, serverNow()) || offer.quoteId !== quoteId) throw new Error("试算与原协议、新报价、期次或截止不符，请重读");
      this.offer = offer;
      this.setData({ offerReady: true, offerFacts: rescheduleFacts(view, offer) });
      this.timer = setTimeout(() => { if (this.current(generation) && this.offer === offer) { this.clearOffer(); this.setData({ error: "本次报价已到截止，请重新读取原报价。" }); } }, Math.max(1, Math.min(2147483647, Date.parse(offer.expiresAt) - serverNow())));
    } catch (error) { if (this.current(generation)) this.fail(error); }
    finally { if (this.current(generation)) this.setData({ busy: false }); }
  },
  async onPrepare() {
    const view = this.original, owner = this.owner, offer = this.offer, generation = this.generation, reason = this.data.reason.trim();
    if (!view || !owner || !offer || !this.current(generation) || this.data.busy || !this.data.accepted || !canPrepareCycleReschedule()) return;
    if (!this.retained() || this.data.pending || this.data.terminationPending) return;
    const live = () => this.current(generation) && this.original === view && this.owner === owner;
    this.setData({ busy: true, error: "" });
    try {
      if (!reason || reason.length > 400 || !cycleReschedulePreview(view, offer, serverNow())) throw new Error("请填写有效改期原因并重新核对未过期试算");
      if (!await confirmDialog({ title: "准备改期提案？", content: this.data.offerFacts + "\n原因：" + reason + "\n必须由客户本人另行确认。", confirmText: "准备提案" }) || !live()) return;
      const latest = await cycles.detail(view.agreementId);
      if (!live()) return;
      if (this.offer !== offer || !this.data.accepted || latest.revision !== view.revision || latest.planHash !== view.planHash
        || latest.orderId !== view.orderId || JSON.stringify(latest.plan) !== JSON.stringify(view.plan)
        || JSON.stringify(latest.bills) !== JSON.stringify(view.bills)
        || !cycleReschedulePreview(latest, offer, serverNow())) { this.clearOffer(); throw new Error("原件或报价已变化，请重新读取并试算"); }
      const result = await owner.run(live, { orderId: view.orderId!, input: { agreementId: view.agreementId, revision: view.revision,
        planHash: view.planHash, quoteId: offer.quoteId, sourceHash: offer.sourceHash, operationId: newKey("cyc-reschedule"), reason, operatorConfirmed: true } });
      if (live()) { this.query.agreementId = result.agreementId; this.setData({ busy: false }); await this.load(); }
    } catch (error) {
      if (live()) {
        this.fail(error);
        if (live()) this.retained();
      }
    }
    finally { if (this.current(generation)) this.setData({ busy: false }); }
  },
  async readTermination(view: RentalCycleAgreement) {
    if (!canReviewCycleTermination()) throw new Error("缺少终止复核或原单财务读取权限");
    const review = await cycles.terminationReview({ agreementId: view.agreementId, revision: view.revision, planHash: view.planHash });
    if (!terminationReviewMatches(view, review)) throw new Error("终止依据已变化或缺失，请重新读取协议");
    return review;
  },
  async onTerminationReview() {
    const view = this.original, owner = this.terminationOwner, generation = this.generation;
    if (!view || !owner || !this.current(generation) || this.data.busy || !this.data.canReviewTermination || !canReviewCycleTermination()) return;
    if (!this.retained() || this.data.pending || this.data.terminationPending) return;
    const live = () => this.current(generation) && this.original === view && this.terminationOwner === owner && owner.current();
    this.clearTermination(); this.clearOffer(); this.setData({ busy: true, error: "" });
    try {
      const review = await this.readTermination(view);
      if (!live()) return;
      this.terminationReview = review;
      this.setData({ terminationSections: presentTerminationReview(view, review), terminationReady: review.canRecord });
    } catch (error) { if (live()) this.fail(error); }
    finally { if (this.current(generation)) this.setData({ busy: false }); }
  },
  onTerminationAccept(event: WechatMiniprogram.CheckboxGroupChange) {
    if (!this.current(this.generation) || this.data.busy || this.data.pending || this.data.terminationPending || !this.data.terminationReady) return;
    this.setData({ terminationContract: event.detail.value.includes("contract"), terminationOutstanding: event.detail.value.includes("outstanding") });
  },
  async onTerminationRecord() {
    const view = this.original, owner = this.terminationOwner, review = this.terminationReview, generation = this.generation;
    if (!view || !owner || !review?.canRecord || !review.notice || !this.current(generation) || this.data.busy
      || !this.data.terminationContract || !this.data.terminationOutstanding || !canReviewCycleTermination()) return;
    if (!this.retained() || this.data.pending || this.data.terminationPending) return;
    const live = () => this.current(generation) && this.original === view && this.terminationOwner === owner && owner.current();
    this.setData({ busy: true, error: "" });
    try {
      const confirmed = await confirmDialog({ title: "登记原交回复核？", confirmText: "登记复核",
        content: "原协议 " + view.agreementId + " · 修订 " + view.revision + " · 通知修订 " + review.notice.revision
          + "\n整单归还登记 " + accountingTime(review.returnRecordedAt!, view.plan.timeZone)
          + "\n已核对冻结条款和原单未结事项。收退款、押金、预授权及企业债权继续沿原单办理。" });
      if (!confirmed || !live() || this.terminationReview !== review || !this.data.terminationContract || !this.data.terminationOutstanding) return;
      const latest = await this.readTermination(view);
      if (!live()) return;
      if (!latest.canRecord || latest.sourceHash !== review.sourceHash || latest.basisVersion !== review.basisVersion
        || latest.notice?.revision !== review.notice.revision) throw new Error("原交回、资金或通知已变化，请重新读取并核对");
      const result = await owner.run(live, { orderId: review.orderId, input: { agreementId: view.agreementId, revision: view.revision,
        planHash: view.planHash, operationId: newKey("cyc-termination"), noticeRevision: review.notice.revision, sourceHash: review.sourceHash,
        confirmContractReview: true, acknowledgeOutstanding: true } });
      if (live()) {
        this.completedTermination = { receipt: result, scope: this.scope };
        this.query.agreementId = result.agreementId; this.setData({ busy: false }); await this.load();
      }
    } catch (error) {
      if (live()) { this.fail(error); if (live()) this.retained(); }
    } finally { if (this.current(generation)) this.setData({ busy: false }); }
  },
  async onTerminationOriginal() {
    const owner = this.terminationOwner, generation = this.generation;
    if (!owner || !this.current(generation) || this.data.busy || !this.retained() || !this.data.terminationPending) return;
    const live = () => this.current(generation) && this.terminationOwner === owner && owner.current();
    this.clearTermination(); this.clearOffer(); this.setData({ busy: true, error: "" });
    try {
      const result = await owner.run(live);
      if (live()) {
        this.completedTermination = { receipt: result, scope: this.scope };
        this.query.agreementId = result.agreementId; this.setData({ busy: false }); await this.load();
      }
    } catch (error) {
      if (live()) { this.fail(error); if (live()) this.retained(); }
    } finally { if (this.current(generation)) this.setData({ busy: false }); }
  },
  async onOriginal() {
    const owner = this.owner, generation = this.generation;
    if (!owner || !this.current(generation) || this.data.busy || !this.retained() || !this.data.pending) return;
    const live = () => this.current(generation) && this.owner === owner;
    this.setData({ busy: true, error: "" });
    try { const result = await owner.run(live); if (live()) { this.query.agreementId = result.agreementId; this.setData({ busy: false }); await this.load(); } }
    catch (error) {
      if (live()) {
        this.fail(error);
        if (live()) this.retained();
      }
    }
    finally { if (this.current(generation)) this.setData({ busy: false }); }
  },
  onReload() { if (!this.data.busy) void this.load(); },
  onOpen(event: WechatMiniprogram.TouchEvent) {
    const id = event.currentTarget.dataset.id;
    if (this.current(this.generation) && !this.data.busy && this.data.rows.some(row => row.id === id)) navigate(buildUrl(ROUTES.cycles, { agreementId: id }));
  },
  onOrder() {
    if (this.current(this.generation) && !this.data.busy && idValid(this.original?.orderId) && can("rental-os:order:view")) navigate(buildUrl(ROUTES.order, { id: this.original!.orderId }));
  },
  onPage(event: WechatMiniprogram.TouchEvent) {
    const page = Number(event.currentTarget.dataset.page);
    if (!this.current(this.generation) || this.data.loading || this.data.busy || !Number.isSafeInteger(page) || page < 1 || page > this.data.pages) return;
    this.query.page = String(page); void this.load();
  }
});
