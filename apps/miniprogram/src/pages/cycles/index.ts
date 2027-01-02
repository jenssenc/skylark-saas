/** 本人周期协议只在当前服务读取。确认前重读原版本，切店与旧回包立即失效。 */
import type { RentalCycleAgreement, RentalCycleReceipt, RentalCycleRenewalPreview } from "@rental-os/rental-core/clients/miniprogram";
import { cycleRenewalEnd as renewalEnd, currentCycleReschedule } from "@rental-os/rental-core/clients/miniprogram";
import { captureCycle, cycleId, cycles, type PersonalTermination } from "../../api/cycles";
import { serverNow } from "../../core/clock";
import { ensureServiceForOrder, resolveOrderService, verifyOrderService } from "../../core/flow";
import { ApiError } from "../../core/http";
import { currentService, currentSession, principalVersion, sessionEvents } from "../../core/session";
import { themeBehavior } from "../../core/theme-behavior";
import { buildUrl, confirmDialog, navigate, requireSignIn, ROUTES } from "../../core/ui";
import { splitInstant, zonedToInstant, zoneSupported } from "../../core/time";
import { cycleAt, cycleMoney, cycleStatuses, presentCycle, presentRenewal, presentReschedule } from "./presentation";

async function readPreview(view: RentalCycleAgreement, newEndAt: string) {
  const { agreementId, revision, planHash } = view;
  const offer = await cycles.renewal({ agreementId, revision, planHash, newEndAt });
  if (offer.agreementId !== agreementId || offer.revision !== revision || offer.planHash !== planHash || offer.orderId !== view.orderId
    || offer.currency !== view.currency || offer.originalEndAt !== renewalEnd(view) || offer.newEndAt !== newEndAt
    || !(Date.parse(offer.originalEndAt) > serverNow()) || !(Date.parse(newEndAt) > Date.parse(offer.originalEndAt))
    || !/^[a-f0-9]{64}$/.test(offer.previewHash) || typeof offer.paymentRequired !== "boolean"
    || ![offer.rentalAmount, offer.payableAmount, offer.depositDelta, offer.preAuthDelta].every(Number.isFinite)
    || !offer.periods?.length || offer.periods[0].startAt !== offer.originalEndAt
    || offer.periods[offer.periods.length - 1].endAt !== newEndAt) throw new Error("续约试算与原协议不符或办理时间已过，请重新核对原订单。");
  return offer;
}

const initial = () => ({ loading: false, busy: false, error: "", pending: "", pendingAgreement: "", switchTo: "", serviceName: "",
  directory: false, canRenew: false, renewalNote: "", renewalDate: "", renewalTime: "", renewalStart: "", currentEnd: "",
  offer: null as ReturnType<typeof presentRenewal> | null, requiresPayment: false,
  reschedule: null as ReturnType<typeof presentReschedule> | null, canReschedule: false, rescheduleNote: "",
  rows: [] as Array<{ id: string; title: string; text: string }>, detail: null as ReturnType<typeof presentCycle> | null,
  page: 1, pages: 0, orderId: "", canConfirm: false, confirmExpired: false, wholePeriod: false, accepted: false, acceptedWhole: false, acceptedEnterprise: false,
  terminationFacts: "", terminationTerms: "", terminationZone: "", terminationDate: "", terminationTime: "", terminationReason: "", terminationAccepted: false,
  canTerminationNotice: false, canTerminationWithdraw: false, terminationRevision: 0, terminationReceipt: "" });

function terminationView(view: RentalCycleAgreement) {
  const notices = view.termination?.notices;
  const valid = Array.isArray(notices) && notices.every(row => Number.isSafeInteger(row.revision) && row.revision >= 3 && row.revision <= view.revision)
    && new Set(notices.map(row => row.revision)).size === notices.length;
  const rows = valid ? notices : [];
  const active = rows.filter(row => !row.recorded && !row.withdrawn);
  const recorded = rows.some(row => row.recorded);
  const canNotice = valid && !recorded && active.length === 0 && view.status === "active" && !!view.orderId && !!view.confirmedAt
    && ["ready_for_pickup", "renting", "return_inspection", "settling", "completed"].includes(view.orderStatus ?? "") && !!view.progress?.effectiveEndAt;
  const canWithdraw = valid && !recorded && active.length === 1 && view.status === "active" && !!view.orderId;
  const at = (value: string | undefined) => value ? cycleAt(value, view.plan.timeZone) : "待核实";
  const facts = !valid || active.length > 1 ? "本版终止通知记录缺失或冲突，请重新读取协议。"
    : rows.length ? rows.map(row => ["通知修订 " + row.revision,
      row.recorded ? "已登记交回复核" : row.withdrawn ? "通知已撤回" : "通知待门店复核",
      "登记 " + at(row.notifiedAt), "申请交回 " + at(row.requestedReturnAt), row.reason,
      row.withdrawn && ("撤回修订 " + row.withdrawn.revision + " · " + at(row.withdrawn.recordedAt) + " · " + row.withdrawn.reason),
      row.recorded && ("复核登记修订 " + row.recorded.revision + " · " + at(row.recorded.recordedAt) + " · 整单归还 " + at(row.recorded.returnRecordedAt)),
      row.recorded && ("原来源摘要 " + (row.recorded.sourceHash ?? "待核实"))].filter(Boolean).join("\n")
    ).join("\n\n") : "截至核对时点暂无终止通知。";
  return { valid, rows, active, facts, canNotice, canWithdraw };
}

Page({
  behaviors: [themeBehavior], data: initial(),
  query: {} as Record<string, string>, visible: false, generation: 0,
  unsubscribe: undefined as (() => void) | undefined, timer: undefined as ReturnType<typeof setTimeout> | undefined,
  owner: undefined as ReturnType<typeof captureCycle> | undefined, original: undefined as RentalCycleAgreement | undefined,
  completedTermination: undefined as { receipt: RentalCycleReceipt; owner: ReturnType<typeof captureCycle> } | undefined,
  preview: undefined as RentalCycleRenewalPreview | undefined,
  onLoad(query: Record<string, string>) {
    this.query = query;
    this.unsubscribe = sessionEvents.on(event => {
      if (event.type === "refreshed" && this.owner?.current()) return;
      this.withdraw();
      this.setData({ error: "本人或服务已变化，请按当前范围重新读取。" });
    });
  },
  onShow() { this.visible = true; void this.load(); },
  onHide() { this.visible = false; this.withdraw(); },
  onUnload() { this.visible = false; this.withdraw(); this.unsubscribe?.(); },
  withdraw() {
    this.generation++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined; this.owner = undefined; this.original = undefined; this.preview = undefined;
    this.completedTermination = undefined; this.setData(initial());
  },
  current(generation: number) { return this.visible && generation === this.generation && !!this.owner?.current(); },
  retained() {
    try {
      const pending = this.owner?.pending();
      this.setData({ pending: pending?.operationId ?? "", pendingAgreement: pending?.agreementId ?? "" });
      return true;
    } catch {
      this.withdraw(); this.setData({ error: "周期原操作引用无法读取，请保留原记录并恢复本机存储。" });
      return false;
    }
  },
  fail(error: unknown) {
    if (error instanceof ApiError && [401, 403, 404].includes(error.status)) { this.withdraw(); this.setData({ error: error.message }); return; }
    this.setData({ error: error instanceof Error ? error.message : "暂时无法读取原周期协议" });
  },
  async load() {
    if (!this.visible || this.data.busy || this.data.loading) return;
    const completed = this.completedTermination;
    this.withdraw();
    const generation = this.generation;
    if (!requireSignIn(buildUrl(ROUTES.cycles, this.query))) return;
    try {
      const session = currentSession();
      if (!session || session.customer.customerType !== "personal") throw new Error("请使用本人个人账号查看周期协议");
      if (this.query.service && (!cycleId(this.query.service) || this.query.service !== session.serviceCode)) {
        if (!cycleId(this.query.service)) throw new Error("原服务定位无效");
        this.setData({ switchTo: this.query.service, error: "请核对并切换原服务后查看协议。" }); return;
      }
      this.owner = captureCycle();
      if (!this.retained()) return;
      this.setData({ loading: true, serviceName: currentService()?.name ?? session.serviceCode });
      if (!await verifyOrderService(session.serviceCode) || !this.current(generation)) throw new Error("本人服务绑定待核，请重新进入原服务");
      if (completed?.owner.current() && completed.receipt.agreementId === this.query.agreementId) {
        this.completedTermination = completed;
        const receipt = completed.receipt;
        this.setData({ terminationReceipt: [receipt.action === "termination_notice" ? "原通知已登记" : "原通知撤回已登记",
          "原操作 " + receipt.operationId, "原协议 " + receipt.agreementId + " · 登记修订 " + receipt.revision,
          "通知修订 " + receipt.noticeRevision, "原订单 " + receipt.orderId, "原发生时刻 " + receipt.occurredAt,
          "本结果已按原操作核实。最新协议、实际交回与收退请继续沿原件分别核对。"].join("\n") });
      }
      if (this.query.agreementId !== undefined) {
        if (!cycleId(this.query.agreementId)) throw new Error("周期协议原编号无效");
        const detail = await cycles.detail(this.query.agreementId);
        if (!this.current(generation)) return;
        if (detail.agreementId !== this.query.agreementId || detail.planHash !== detail.plan?.planHash || detail.quoteId !== detail.plan.terms.quoteId
          || detail.currency !== detail.plan.currency || !Object.prototype.hasOwnProperty.call(cycleStatuses, detail.status)) throw new Error("原周期协议不符，请重新读取");
        const recorded = this.completedTermination?.receipt;
        if (recorded && (detail.revision < recorded.revision || detail.planHash !== recorded.planHash || detail.orderId !== recorded.orderId))
          throw new Error("最新协议与已核原收据不符，请重新读取原件");
        this.original = detail;
        const termination = terminationView(detail);
        this.setData({ detail: presentCycle(detail), orderId: detail.orderId ?? "", wholePeriod: detail.plan.terms.proration === "whole_period",
          terminationFacts: termination.facts, terminationTerms: detail.plan.terms.termination, terminationZone: detail.plan.timeZone,
          canTerminationNotice: termination.canNotice, canTerminationWithdraw: termination.canWithdraw,
          terminationRevision: termination.active[0]?.revision ?? 0 });
        this.deadline();
      } else {
        const page = Number(this.query.page ?? 1);
        if (!Number.isSafeInteger(page) || page < 1 || page > 100000) throw new Error("周期协议页码无效");
        const list = await cycles.list({ page, pageSize: 20 });
        if (!this.current(generation)) return;
        if (list.page !== page || list.pageSize !== 20 || !Number.isSafeInteger(list.total) || list.total < 0
          || !Array.isArray(list.items) || new Set(list.items.map(row => row.agreementId)).size !== list.items.length) throw new Error("周期协议目录不符，请重新读取");
        this.setData({ directory: true, rows: list.items.map(row => ({ id: row.agreementId, title: cycleStatuses[row.status],
          text: row.agreementId + "\n" + row.startAt + " 至 " + row.endAt + "\n" + cycleMoney(row.rent, row.currency) })), page, pages: Math.ceil(list.total / list.pageSize) });
      }
    } catch (error) { if (this.visible && generation === this.generation) this.fail(error); }
    finally { if (this.visible && generation === this.generation) this.setData({ loading: false }); }
  },
  deadline() {
    if (this.timer) clearTimeout(this.timer);
    const original = this.original, generation = this.generation;
    if (!original) return;
    const end = renewalEnd(original), zone = original.plan.timeZone, proposal = currentCycleReschedule(original, serverNow());
    const deadline = original.rescheduleProposal ? proposal ? Date.parse(proposal.preview.expiresAt) : NaN
      : end ? Date.parse(end) : Math.min(Date.parse(original.plan.expiresAt), Date.parse(original.plan.startAt));
    const remaining = deadline ? deadline - serverNow() : NaN;
    const canConfirm = original?.status === "draft" && !original.orderId && remaining > 0;
    const canRenew = !!end && remaining > 0 && zoneSupported(zone);
    this.setData({ canConfirm, confirmExpired: original.status === "draft" && !original.orderId && !(remaining > 0), canRenew,
      canReschedule: !!proposal && remaining > 0, reschedule: proposal ? presentReschedule(proposal.preview, zone, original.bills) : null,
      rescheduleNote: original.rescheduleProposal && !proposal ? "改期提案已过期或原件待核，请联系门店重读，不可按旧排期确认。" : "",
      currentEnd: end ? cycleAt(end, zone) + " · " + zone : "", renewalStart: end && canRenew ? splitInstant(end, zone).date : "",
      renewalNote: !end || canRenew ? "" : remaining > 0 ? "设备无法核实营业时区，请使用官网办理。" : "续约办理时点已过，请核对原订单。" });
    if (canConfirm || canRenew || proposal) this.timer = setTimeout(() => {
      if (!this.current(generation) || this.original !== original) return;
      if (serverNow() >= deadline) this.clearPreview();
      this.deadline();
    }, Math.min(remaining, 2147483647));
  },
  clearPreview() {
    this.preview = undefined;
    this.setData({ offer: null, requiresPayment: false, accepted: false, acceptedWhole: false, acceptedEnterprise: false });
  },
  onTime(event: WechatMiniprogram.PickerChange) {
    if (!this.current(this.generation) || this.data.busy || this.data.pending) return;
    const field = event.currentTarget.dataset.field;
    if (field === "date" || field === "time") {
      if (!this.data.canRenew) return;
      this.clearPreview();
      if (field === "date") this.setData({ renewalDate: String(event.detail.value) });
      else this.setData({ renewalTime: String(event.detail.value) });
    } else if (field === "terminationDate") this.setData({ terminationDate: String(event.detail.value), terminationAccepted: false });
    else if (field === "terminationTime") this.setData({ terminationTime: String(event.detail.value), terminationAccepted: false });
  },
  onTerminationField(event: WechatMiniprogram.Input) {
    if (!this.current(this.generation) || this.data.busy || this.data.pending || !this.data.canTerminationNotice && !this.data.canTerminationWithdraw) return;
    this.setData({ terminationReason: event.detail.value, terminationAccepted: false });
  },
  onTerminationAccept(event: WechatMiniprogram.CheckboxGroupChange) {
    if (this.current(this.generation) && !this.data.busy && !this.data.pending)
      this.setData({ terminationAccepted: event.detail.value.includes("termination") });
  },
  async onTermination() {
    const original = this.original, owner = this.owner, generation = this.generation;
    if (!original || !owner || !this.current(generation) || this.data.busy || this.data.pending
      || !this.data.terminationAccepted || !this.data.terminationReason.trim()
      || !this.data.canTerminationNotice && !this.data.canTerminationWithdraw) return;
    const live = () => this.current(generation) && this.original === original && this.owner === owner;
    this.setData({ busy: true, error: "" });
    try {
      const reason = this.data.terminationReason.trim();
      if (reason.length > 400) throw new Error("终止原因最多400字");
      const termination: PersonalTermination = this.data.canTerminationWithdraw
        ? { action: "termination_withdraw", noticeRevision: this.data.terminationRevision, reason }
        : { action: "termination_notice", requestedReturnAt: zonedToInstant(this.data.terminationDate, this.data.terminationTime, original.plan.timeZone), reason };
      if (termination.action === "termination_notice"
        && !(Date.parse(termination.requestedReturnAt) >= Date.parse(original.confirmedAt ?? "")
          && Date.parse(termination.requestedReturnAt) < Date.parse(original.progress?.effectiveEndAt ?? "")))
        throw new Error("申请交回时间须从原确认时间起，且早于当前约定结束时间");
      const approved = await confirmDialog({ title: termination.action === "termination_notice" ? "提交提前终止通知？" : "撤回提前终止通知？",
        content: "按原协议归还，通知不等于已经归还或结清。请沿原订单核对交回、费用、退款、押金和企业债权。", confirmText: termination.action === "termination_notice" ? "提交通知" : "撤回通知" });
      if (!approved || !live()) return;
      const latest = await cycles.detail(original.agreementId);
      if (!live()) return;
      if (latest.agreementId !== original.agreementId || latest.status !== "active" || latest.revision !== original.revision
        || latest.planHash !== original.planHash || latest.orderId !== original.orderId
        || latest.orderStatus !== original.orderStatus || JSON.stringify(latest.plan) !== JSON.stringify(original.plan)
        || JSON.stringify(latest.termination) !== JSON.stringify(original.termination)
        || latest.progress?.effectiveEndAt !== original.progress?.effectiveEndAt) {
        this.withdraw();
        this.setData({ error: "原通知、条款或订单已变化，请重新读取并明确确认" });
        return;
      }
      const result = await owner.run(live, { view: original, wholePeriod: false, termination });
      if (live()) this.complete(result);
    } catch (error) {
      if (live()) { this.setData({ terminationAccepted: false }); this.fail(error); this.retained(); }
    } finally { if (this.current(generation)) this.setData({ busy: false }); }
  },
  async onPreview() {
    const original = this.original, generation = this.generation;
    if (!original || !this.current(generation) || !this.data.canRenew || this.data.busy || this.data.pending) return;
    this.clearPreview(); this.setData({ busy: true, error: "" });
    try {
      const end = renewalEnd(original), zone = original.plan.timeZone;
      if (!end || !zoneSupported(zone)) throw new Error("请核对当前到期时间和营业时区");
      const newEndAt = zonedToInstant(this.data.renewalDate, this.data.renewalTime, zone);
      if (!(Date.parse(newEndAt) > Date.parse(end))) throw new Error("续约时间须晚于当前到期时间");
      const offer = await readPreview(original, newEndAt);
      if (!this.current(generation) || this.original !== original || !this.data.canRenew) return;
      this.preview = offer;
      this.setData({ offer: presentRenewal(offer, zone), requiresPayment: offer.paymentRequired });
    } catch (error) { if (this.current(generation)) this.fail(error); }
    finally { if (this.current(generation)) this.setData({ busy: false }); }
  },
  onAccept(event: WechatMiniprogram.CheckboxGroupChange) {
    if (this.data.busy || this.data.pending || !this.current(this.generation)) return;
    this.setData({ accepted: event.detail.value.includes("terms"), acceptedWhole: event.detail.value.includes("whole"),
      acceptedEnterprise: event.detail.value.includes("enterprise") });
  },
  async onConfirm() {
    const original = this.original, owner = this.owner, generation = this.generation, renewal = this.preview;
    if (!original || !owner || !this.current(generation) || this.data.busy || this.data.pending || !this.data.accepted
      || original.plan.enterprisePayer && !this.data.acceptedEnterprise
      || this.data.wholePeriod && !this.data.acceptedWhole || !(renewal ? this.data.canRenew : this.data.canConfirm)) return;
    const live = () => this.current(generation) && this.original === original;
    this.setData({ busy: true, error: "" });
    try {
      const approved = await confirmDialog(renewal ? { title: "确认本次续约申请？", content: this.data.offer!.facts + "\n" + original.plan.timeZone, confirmText: "确认续约" }
        : { title: "确认周期协议并建立原订单？", content: "按已核原报价、有限租期和责任条款办理，原流程再次核对资源与资格。", confirmText: "确认协议" });
      if (!approved || !live() || this.preview !== renewal || !this.data.accepted || this.data.wholePeriod && !this.data.acceptedWhole) return;
      if (renewal) {
        const offer = await readPreview(original, renewal.newEndAt);
        if (!live() || this.preview !== renewal || !this.data.canRenew) return;
        if (offer.previewHash !== renewal.previewHash) throw new Error("续约依据已变化，请重新试算并确认。");
        const result = await owner.run(live, { view: original, wholePeriod: this.data.acceptedWhole, renewal });
        if (live()) this.complete(result);
        return;
      }
      const latest = await cycles.detail(original.agreementId);
      if (!this.current(generation) || this.original !== original) return;
      if (latest.agreementId !== original.agreementId || latest.revision !== original.revision || latest.planHash !== original.planHash
        || JSON.stringify(latest.plan) !== JSON.stringify(original.plan) || latest.status !== "draft" || latest.orderId
        || !(Math.min(Date.parse(latest.plan.expiresAt), Date.parse(latest.plan.startAt)) > serverNow())) {
        this.original = undefined; this.setData({ detail: null, accepted: false, acceptedWhole: false, canConfirm: false });
        throw new Error("原协议、报价或办理截止已变化，请重新读取并确认。");
      }
      const result = await owner.run(live, { view: original, wholePeriod: this.data.acceptedWhole, enterpriseAccepted: this.data.acceptedEnterprise });
      if (live()) this.complete(result);
    } catch (error) {
      if (!this.current(generation)) return;
      if (renewal) this.clearPreview();
      this.fail(error);
      if (this.current(generation)) this.retained();
    }
    finally { if (this.current(generation)) this.setData({ busy: false }); }
  },
  async onReschedule() {
    const original = this.original, owner = this.owner, generation = this.generation;
    const proposal = original && currentCycleReschedule(original, serverNow());
    if (!original || !owner || !proposal || !this.current(generation) || !this.data.canReschedule
      || this.data.busy || this.data.pending || !this.data.accepted || this.data.wholePeriod && !this.data.acceptedWhole
      || original.plan.enterprisePayer && !this.data.acceptedEnterprise) return;
    const live = () => this.current(generation) && this.original === original;
    this.setData({ busy: true, error: "" });
    try {
      const approved = await confirmDialog({ title: "接受本次周期改期？", content: this.data.reschedule!.facts + "\n" + original.plan.timeZone, confirmText: "确认改期" });
      if (!approved || !live() || !this.data.accepted || this.data.wholePeriod && !this.data.acceptedWhole
        || original.plan.enterprisePayer && !this.data.acceptedEnterprise) return;
      const latest = await cycles.detail(original.agreementId);
      if (!live()) return;
      const current = currentCycleReschedule(latest, serverNow());
      if (latest.agreementId !== original.agreementId || latest.revision !== original.revision || latest.planHash !== original.planHash
        || latest.orderId !== original.orderId || JSON.stringify(latest.plan) !== JSON.stringify(original.plan)
        || JSON.stringify(latest.bills) !== JSON.stringify(original.bills)
        || !current || JSON.stringify(current) !== JSON.stringify(proposal)) {
        this.original = undefined; this.setData({ detail: null, reschedule: null, canReschedule: false, canRenew: false, canConfirm: false });
        this.clearPreview(); throw new Error("改期提案、版本或截止已变化，请重新读取后确认。");
      }
      const result = await owner.run(live, { view: original, wholePeriod: this.data.acceptedWhole,
        enterpriseAccepted: this.data.acceptedEnterprise, reschedule: proposal });
      if (live()) this.complete(result);
    } catch (error) {
      if (!this.current(generation)) return;
      this.clearPreview(); this.fail(error);
      if (this.current(generation)) this.retained();
    } finally { if (this.current(generation)) this.setData({ busy: false }); }
  },
  async onOriginal() {
    const owner = this.owner, generation = this.generation, expected = this.data.pending;
    if (!owner || !expected || !this.current(generation) || this.data.busy) return;
    this.setData({ busy: true, error: "" });
    try {
      const result = await owner.run(() => this.current(generation), undefined, expected);
      if (!this.current(generation)) return;
      this.complete(result);
    } catch (error) {
      if (this.current(generation)) this.fail(error);
      if (this.current(generation) && this.retained() && !this.data.pending) {
        // 已核回原号拒绝，当前页仍可能是旧修订，重新读取后才能再次勾选。
        const message = this.data.error;
        this.withdraw();
        this.setData({ error: message });
      }
    }
    finally { if (this.current(generation)) this.setData({ busy: false }); }
  },
  complete(result: RentalCycleReceipt) {
    const owner = this.owner;
    if (!owner?.current()) return;
    if (result.action === "termination_notice" || result.action === "termination_withdraw") {
      this.withdraw(); this.query.agreementId = result.agreementId;
      this.completedTermination = { receipt: result, owner }; void this.load(); return;
    }
    if (!cycleId(result.orderId)) return;
    // 从目录或另一份协议核回原操作时，只跳该收据对应的订单。
    this.withdraw();
    navigate(buildUrl(ROUTES.order, { id: result.orderId, service: currentSession()?.serviceCode }));
  },
  onOrder() {
    if (this.current(this.generation) && !this.data.busy && this.original?.orderId === this.data.orderId && cycleId(this.data.orderId))
      navigate(buildUrl(ROUTES.order, { id: this.data.orderId, service: currentSession()?.serviceCode }));
  },
  onOpen(event: WechatMiniprogram.TouchEvent) {
    const id = event.currentTarget.dataset.id;
    if (this.current(this.generation) && !this.data.busy && this.data.rows.some(row => row.id === id)) navigate(buildUrl(ROUTES.cycles, { agreementId: id, service: currentSession()?.serviceCode }));
  },
  onPage(event: WechatMiniprogram.TouchEvent) {
    const page = Number(event.currentTarget.dataset.page);
    if (this.data.busy || !this.current(this.generation) || !Number.isSafeInteger(page) || page < 1 || page > this.data.pages) return;
    this.query.page = String(page); void this.load();
  },
  onReload() { void this.load(); },
  async onSwitchService() {
    const code = this.data.switchTo, owner = currentSession(), principal = principalVersion();
    if (!owner || !cycleId(code) || this.data.busy) return;
    this.setData({ busy: true });
    try {
      const target = await resolveOrderService(code);
      if (!target || !this.visible || principalVersion() !== principal) throw new Error("原服务暂不可进入，请核对本人账号");
      if (!await ensureServiceForOrder(target.code, target.name)) return;
      const latest = currentSession();
      if (!this.visible || principalVersion() !== principal || latest?.tenantCode !== owner.tenantCode
        || latest.customer.customerId !== owner.customer.customerId || latest.serviceCode !== code) return;
      this.setData({ busy: false }); await this.load();
    } catch (error) { if (this.visible && principalVersion() === principal) this.fail(error); }
    finally { if (this.visible && principalVersion() === principal) this.setData({ busy: false }); }
  }
});
