/** 原案件中的赔后合同核减。选项、限额及历史均取同版原件，不推算退款或代办资金。 */
import type { ClaimChargeReduction, ClaimReductionReview, InsuranceClaimDetail, RentalInsuranceView } from "@rental-os/rental-core/clients/staff";
import { claimInsurance, claims, insuranceClaims } from "../../api/claim-materials";
import { contextEvents } from "../../core/context";
import { describeError } from "../../core/errors";
import { ApiError } from "../../core/http";
import { newKey } from "../../core/keys";
import { formatMoney } from "../../core/money";
import { sessionEvents } from "../../core/session";
import { confirmDialog } from "../../core/ui";
import { assetPageScopeKey } from "../asset-ledger/exit-operation";
import { canReduceClaimCharge, captureChargeReductionOwner, chargeReductionReceiptText, type ChargeReductionReceipt } from "./charge-reduction-operation";
import { operationId } from "./operation";

export type ChargeReductionTarget = { scope: string; orderId: string; caseId: string; caseRevision: number };
type Runtime = { epoch: number; visible: boolean; target: ChargeReductionTarget | null;
  policies: RentalInsuranceView[]; detail?: InsuranceClaimDetail; offSession?: () => void; offContext?: () => void };
const states = new WeakMap<object, Runtime>();
const hash = /^[a-f0-9]{64}$/u;
const policyStates = { not_applied: "未申请", submitted: "已提交", insured: "已承保", rejected: "已拒绝",
  cancelling: "退保处理中", cancelled: "已退保", expired: "已失效" };
const money = (value: number | null | undefined, currency: string) => formatMoney(value, currency, { missing: "待核实" }) + " " + currency;
const sourceText = (source: ClaimChargeReduction["source"]) => "原检查 " + source.inspectionId + " · 异常 " + (source.exceptionIndex + 1);
const optionKey = (row: ClaimReductionReview["options"][number]) => JSON.stringify([row.source.inspectionId, row.source.exceptionIndex,
  row.inspectionRevision, row.transactionId, row.transactionVersion, row.currency, row.contractReference, row.currentCharge, row.maximum]);
const emptyReview = () => ({ loaded: false, available: false, facts: "", blocked: "", options: ["选择原合同及赔款"], optionIndex: 0,
  optionFacts: "", history: [] as Array<{ id: string; text: string }>, amount: "", reason: "" });
const initial = () => ({ ...emptyReview(), enabled: false, busy: false, error: "", policies: ["选择本单原保单"], policyIndex: 0,
  nextAfter: "", listLoaded: false, recoveryReady: false, pending: "", pendingPolicy: "", operation: "", receipt: "" });

function reviewFor(detail: InsuranceClaimDetail, target: ChargeReductionTarget, insuranceId: string) {
  if (detail.orderId !== target.orderId || detail.caseId !== target.caseId || detail.insuranceId !== insuranceId
    || detail.caseRevision !== target.caseRevision || !Number.isSafeInteger(detail.revision) || detail.revision < 0
    || !hash.test(detail.sourceVersion)) throw new Error("原案件或保险修订已变化，请重新读取原案件。");
  const review = detail.reconciliation?.sources?.chargeReductions;
  if (review === undefined || review === null) return;
  if (!hash.test(review.sourceVersion) || !Array.isArray(review.options) || !Array.isArray(review.history)
    || review.blocked !== null && typeof review.blocked !== "string"
    || review.options.some(row => !row.source || !hash.test(row.transactionVersion)
      || !Number.isSafeInteger(row.inspectionRevision) || row.inspectionRevision < 1
      || !row.transactionId?.trim() || !row.contractReference?.trim() || !row.currency
      || !Number.isFinite(row.currentCharge) || row.currentCharge < 0 || !Number.isFinite(row.maximum) || row.maximum < 0
      || detail.losses.filter(loss => loss.source.inspectionId === row.source.inspectionId
        && loss.source.exceptionIndex === row.source.exceptionIndex).length !== 1)
    || new Set(review.options.map(optionKey)).size !== review.options.length
    || review.history.some(row => row.orderId !== target.orderId || row.caseId !== target.caseId || row.insuranceId !== insuranceId))
    throw new Error("原合同核减依据待核，请重新读取原件。");
  return review;
}

Component({
  options: { addGlobalClass: true },
  properties: { locked: { type: Boolean, value: false }, target: { type: Object, value: null as ChargeReductionTarget | null,
    observer() { if (states.has(this)) this.openTarget(); } } },
  data: initial(),
  lifetimes: {
    attached() {
      const state: Runtime = { epoch: 0, visible: true, target: null, policies: [] };
      states.set(this, state);
      const changed = () => { if (state.target && !this.current()) this.withdraw(); };
      state.offSession = sessionEvents.on(changed); state.offContext = contextEvents.on(changed);
      this.openTarget();
    },
    detached() {
      const state = states.get(this);
      if (state) { state.visible = false; state.epoch++; state.offSession?.(); state.offContext?.(); }
      states.delete(this);
    }
  },
  pageLifetimes: {
    hide() { const state = states.get(this); if (state) { state.visible = false; this.withdraw(); } },
    show() { const state = states.get(this); if (state) { state.visible = true; this.openTarget(); } }
  },
  methods: {
    withdraw() {
      const state = states.get(this);
      if (state) { state.epoch++; state.target = null; state.policies = []; state.detail = undefined; }
      this.setData(initial());
    },
    current(epoch?: number) {
      const state = states.get(this), target = state?.target;
      return !!state?.visible && !!target && (epoch === undefined || state.epoch === epoch)
        && target === this.properties.target && target.scope === assetPageScopeKey() && canReduceClaimCharge();
    },
    openTarget() {
      this.withdraw();
      const state = states.get(this), target = this.properties.target as ChargeReductionTarget | null;
      if (!state?.visible || !target || target.scope !== assetPageScopeKey() || !canReduceClaimCharge()) return;
      state.target = target;
      this.setData({ enabled: true }); this.recovery();
    },
    recovery() {
      const target = states.get(this)?.target;
      this.setData({ recoveryReady: false });
      if (!target || !this.current()) return;
      try {
        const ref = captureChargeReductionOwner(target.orderId, target.caseId).pending();
        this.setData({ recoveryReady: true, pending: ref?.operationId ?? "", pendingPolicy: ref?.insuranceId ?? "",
          operation: ref?.operationId ?? this.data.operation });
      } catch (error) { this.setData({ error: describeError(error).message }); }
    },
    busy(value: boolean) { this.setData({ busy: value }); this.triggerEvent("busychange", { busy: value }); },
    failed(error: unknown, epoch: number) {
      if (!this.current(epoch)) return;
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
        this.withdraw(); this.triggerEvent("busychange", { busy: false });
        this.triggerEvent("unavailable");
        this.setData({ error: describeError(error).message });
        return;
      }
      const state = states.get(this)!;
      state.detail = undefined;
      this.setData({ ...emptyReview(), error: describeError(error).message }); this.recovery();
    },
    async readPolicies(event?: WechatMiniprogram.TouchEvent) {
      if (!this.current() || this.properties.locked || this.data.busy) return;
      const state = states.get(this)!, target = state.target!, epoch = state.epoch;
      const after = event?.currentTarget.dataset.more ? this.data.nextAfter : undefined;
      if (event?.currentTarget.dataset.more && !after) return;
      state.detail = undefined;
      if (!after) state.policies = [];
      this.setData({ ...emptyReview(), error: "", policyIndex: 0, listLoaded: false,
        ...(!after ? { policies: ["选择本单原保单"], nextAfter: "" } : {}) });
      this.busy(true);
      try {
        const result = await claimInsurance.list(target.orderId, after);
        if (!this.current(epoch)) return;
        const rows = [...state.policies, ...result.records];
        if (result.orderId !== target.orderId || rows.some(row => row.orderId !== target.orderId || !row.insuranceId)
          || new Set(rows.map(row => row.insuranceId)).size !== rows.length || result.nextAfter && result.nextAfter === after)
          throw new Error("原保单列表与当前订单不一致，请重新读取。");
        state.policies = rows;
        this.setData({ listLoaded: true, nextAfter: result.nextAfter ?? "", policies: ["选择本单原保单", ...rows.map(row =>
          (row.policy?.policyNo ?? "原保单待核") + " · " + (policyStates[row.state] ?? "状态待核") + " · " + row.insuranceId)] });
      } catch (error) { this.failed(error, epoch); }
      finally { if (this.current(epoch)) this.busy(false); }
    },
    async selectPolicy(event: WechatMiniprogram.PickerChange) {
      if (!this.current() || this.properties.locked || this.data.busy) return;
      const state = states.get(this)!, target = state.target!, epoch = state.epoch;
      const index = Number(event.detail.value), policy = state.policies[index - 1];
      state.detail = undefined;
      this.setData({ ...emptyReview(), error: "", policyIndex: Number.isSafeInteger(index) && policy ? index : 0 });
      if (!Number.isSafeInteger(index) || !policy) return;
      this.busy(true);
      try {
        const detail = await insuranceClaims.detail(target.orderId, target.caseId, policy.insuranceId);
        if (!this.current(epoch)) return;
        const review = reviewFor(detail, target, policy.insuranceId);
        state.detail = detail;
        this.setData({ loaded: true, available: !!review, blocked: review?.blocked ?? "",
          facts: review ? ["原保单 " + (detail.policy?.policyNo ?? "待核实"), "理赔修订 " + detail.revision,
            "案件修订 " + detail.caseRevision, "本次合同来源版本 " + review.sourceVersion].join("\n") : "",
          options: ["选择原合同及赔款", ...(review?.options ?? []).map(row => sourceText(row.source) + " · 赔款 " + row.transactionId)],
          history: (review?.history ?? []).map((row, i) => ({ id: JSON.stringify([row.inspectionRevision, row.sequence, row.transactionId, i]),
            text: [sourceText(row.source), "原赔款交易 " + row.transactionId, "原合同 " + row.contractReference,
              "本次核减 " + money(row.amount, row.currency), "原裁定 " + money(row.fromAmount, row.currency) + " → 裁定 " + money(row.toAmount, row.currency),
              "检查修订 " + row.inspectionRevision + " · 调整序号 " + row.sequence, "原登记时刻 " + row.recordedAt, row.reason].join("\n") })) });
      } catch (error) { this.failed(error, epoch); }
      finally { if (this.current(epoch)) this.busy(false); }
    },
    selectOption(event: WechatMiniprogram.PickerChange) {
      if (!this.current() || this.properties.locked || this.data.busy || this.data.pending) return;
      const index = Number(event.detail.value), row = states.get(this)?.detail?.reconciliation?.sources?.chargeReductions?.options[index - 1];
      this.setData({ optionIndex: Number.isSafeInteger(index) && row ? index : 0, amount: "", reason: "",
        optionFacts: row ? [sourceText(row.source) + " · 检查修订 " + row.inspectionRevision, "原赔款交易 " + row.transactionId,
          "原交易版本 " + row.transactionVersion, "原合同 " + row.contractReference,
          "当前裁定 " + money(row.currentCharge, row.currency), "本次最多可核减 " + money(row.maximum, row.currency)].join("\n") : "" });
    },
    field(event: WechatMiniprogram.Input) {
      if (!this.current() || this.properties.locked || this.data.busy || this.data.pending) return;
      const name = String(event.currentTarget.dataset.name), value = String(event.detail.value);
      if (name === "amount" || name === "reason" || name === "operation") this.setData({ [name]: value });
    },
    async complete(receipt: ChargeReductionReceipt) {
      this.setData({ receipt: chargeReductionReceiptText(receipt), operation: receipt.operationId, ...emptyReview() });
      this.recovery(); this.busy(false);
      this.triggerEvent("recorded", { receipt });
    },
    async submit() {
      if (!this.current() || this.properties.locked || this.data.busy || this.data.pending || !this.data.recoveryReady) return;
      const state = states.get(this)!, detail = state.detail, target = state.target!, epoch = state.epoch;
      const review = detail?.reconciliation?.sources?.chargeReductions, selected = review?.options[this.data.optionIndex - 1];
      if (!detail || !review || review.blocked || !selected) return;
      const amountText = this.data.amount.trim(), amount = Number(amountText), reason = this.data.reason.trim();
      if (!/^\d{1,10}(?:\.\d{1,2})?$/u.test(amountText) || !Number.isFinite(amount) || amount <= 0 || amount > selected.maximum
        || !reason || reason.length > 1000) {
        this.setData({ error: "请明确填写大于零且不超过原可核减额的本次核减金额和办理原因。" }); return;
      }
      const current = () => this.current(epoch) && state.detail === detail;
      this.busy(true); this.setData({ error: "" });
      try {
        const owner = captureChargeReductionOwner(target.orderId, target.caseId);
        const confirmed = await confirmDialog({ title: "核实赔后合同核减", confirmText: "核实并登记",
          content: this.data.optionFacts + "\n本次核减 " + money(amount, selected.currency) + "\n办理原因 " + reason
            + "\n本次登记只改变原费用裁定。原款收退须沿原订单余额和原笔另行办理。" });
        if (!confirmed || !current() || !owner.current()) return;
        const [book, fresh] = await Promise.all([claims.detail(target.orderId), insuranceClaims.detail(target.orderId, target.caseId, detail.insuranceId)]);
        if (!current() || !owner.current()) return;
        const originalCase = book.cases.filter(row => row.id === target.caseId);
        const next = reviewFor(fresh, target, detail.insuranceId);
        const option = next?.options.find(row => optionKey(row) === optionKey(selected));
        if (book.orderId !== target.orderId || originalCase.length !== 1 || originalCase[0].revision !== target.caseRevision
          || fresh.revision !== detail.revision || fresh.sourceVersion !== detail.sourceVersion || next?.sourceVersion !== review.sourceVersion
          || next.blocked || !option) throw new Error("原案件、合同或赔款版本已变化，请重新读取后核对，尚未提交。");
        const { currentCharge, maximum, ...fields } = option;
        const input: ClaimChargeReduction = { ...fields, amount, reason, expectedRevision: fresh.revision,
          caseRevision: fresh.caseRevision, sourceVersion: next.sourceVersion, confirmed: true, operationId: newKey("claim-reduce") };
        const receipt = await owner.run(current, detail.insuranceId, input);
        if (current()) await this.complete(receipt);
      } catch (error) { this.failed(error, epoch); }
      finally { if (this.current(epoch)) this.busy(false); }
    },
    async original() {
      if (!this.current() || this.properties.locked || this.data.busy || !this.data.recoveryReady || !operationId.test(this.data.operation.trim())) return;
      const state = states.get(this)!, target = state.target!, epoch = state.epoch;
      this.busy(true); this.setData({ error: "" });
      try {
        const owner = captureChargeReductionOwner(target.orderId, target.caseId);
        const ref = owner.pending(), insuranceId = ref?.insuranceId ?? state.policies[this.data.policyIndex - 1]?.insuranceId;
        if (!insuranceId) { this.setData({ error: "请选择原保单，或按本机保留的原核减操作核对。" }); return; }
        const receipt = await owner.run(() => this.current(epoch), insuranceId, undefined, this.data.operation.trim());
        if (this.current(epoch)) await this.complete(receipt);
      } catch (error) { this.failed(error, epoch); }
      finally { if (this.current(epoch)) this.busy(false); }
    }
  }
});
