/** 原案件的材料、原款与赔后合同核对。下载地址不落存储，各类未知结果分别查原号。 */
import type { InspectionClaimFundLink, InspectionClaimFundsView, InspectionClaimMaterialCommand, InspectionClaimMaterialsView, InspectionClaimsView } from "@rental-os/rental-core/clients/staff";
import { claimMaterials, claims } from "../../api/claim-materials";
import { cachedContext, contextEvents, loadContext } from "../../core/context";
import { describeError } from "../../core/errors";
import { ApiError } from "../../core/http";
import { newKey } from "../../core/keys";
import { can, sessionEvents } from "../../core/session";
import { themeBehavior } from "../../core/theme-behavior";
import { zoneSupported, zonedToInstant } from "../../core/time";
import { confirmDialog } from "../../core/ui";
import { assetPageScopeKey } from "../asset-ledger/exit-operation";
import { presentClaimFunds } from "./case-funds";
import { presentClaimCase } from "./case-record";
import type { ChargeReductionTarget } from "./charge-reductions";
import { canReduceClaimCharge, chargeReductionReceiptText, type ChargeReductionReceipt } from "./charge-reduction-operation";
import { claimFundInput, createClaimFundEditor, type ClaimFundEditor } from "./fund-editor";
import { canAllocateClaimFunds, captureClaimFundOwner, claimFundReceiptText, type ClaimFundReceipt } from "./fund-operation";
import { canReadClaimMaterials, endMaterialUpload, handleMaterialOperation, operationId, originalId,
  pendingMaterialOperation, pendingMaterialUpload, uploadMaterial, verifyMaterialUpload, type MaterialOperationReceipt } from "./operation";

const labels = { attach: "补件", disclose: "向订单本人披露", withdraw: "停止本人查看" };
const providers = ["employee", "customer", "third_party"] as const;
type Completed = { scope: string; receipt: MaterialOperationReceipt; minimumRevision: number };
type CompletedFunds = { scope: string; receipt: ClaimFundReceipt };
type CompletedReduction = { scope: string; receipt: ChargeReductionReceipt };
function receiptSummary(receipt: MaterialOperationReceipt) {
  return [labels[receipt.action] + (receipt.status === "committed" ? "已登记" : "原操作已拒绝"),
    "原订单 " + receipt.orderId, "原案件 " + receipt.caseId, "原操作号 " + receipt.operationId,
    receipt.status === "committed" ? "已登记修订 " + receipt.revision + "\n原登记时刻 " + receipt.recordedAt
      : "提交修订 " + receipt.expectedRevision + "\n" + receipt.message,
    receipt.referenceCleanupPending && "原结果已核实，本机待办清理未完成，请沿原号核对。",
    receipt.uploadSelectionRetained && "原补件与本机上传选择的关联待核。请核对上传终态后结束本次选择。"
  ].filter(Boolean).join("\n");
}
interface ClaimMaterialsData {
  loading: boolean;
  busy: boolean;
  error: string;
  result: string;
  receiptResult: string;
  uploadMustEnd: boolean;
  orderNo: string;
  revision: number;
  canReadMaterials: boolean;
  materialsNotice: string;
  canAttach: boolean;
  canDisclose: boolean;
  attachmentStorageUnavailable: boolean;
  cases: string[];
  caseIndex: number;
  caseRecord: ReturnType<typeof presentClaimCase> | null;
  caseExpanded: boolean;
  canReadFunds: boolean;
  funds: ReturnType<typeof presentClaimFunds> | null;
  fundsError: string;
  canAllocateFunds: boolean;
  fundRecoveryReady: boolean;
  fundPending: string;
  fundOperation: string;
  fundReceipt: string;
  fundEdit: ClaimFundEditor | null;
  chargeTarget: ChargeReductionTarget | null;
  reductionReceipt: string;
  sources: string[];
  sourceIndex: number;
  materials: { id: string; title: string; available: boolean; visible: boolean; hash: string; detail: string; history: string[] }[];
  providerLabels: string[];
  providerIndex: number;
  reason: string;
  retention: string;
  date: string;
  time: string;
  zone: string;
  preview: string;
  image: string;
  operation: string;
  pending: string;
  uploadKey: string;
  uploaded: string;
  uploadReady: boolean;
}
const initial = (): ClaimMaterialsData => ({ loading: true, busy: false, error: "", result: "", receiptResult: "", uploadMustEnd: false,
  orderNo: "", revision: 0, canReadMaterials: false, materialsNotice: "", canAttach: false, canDisclose: false,
  attachmentStorageUnavailable: false,
  cases: [], caseIndex: -1, caseRecord: null, caseExpanded: false, canReadFunds: false, funds: null, fundsError: "",
  canAllocateFunds: false, fundRecoveryReady: false, fundPending: "", fundOperation: "", fundReceipt: "", fundEdit: null,
  chargeTarget: null, reductionReceipt: "",
  sources: [], sourceIndex: -1, materials: [],
  providerLabels: ["员工", "客户提供", "第三方提供"], providerIndex: 0, reason: "", retention: "", date: "", time: "", zone: "",
  preview: "", image: "", operation: "", pending: "", uploadKey: "", uploaded: "", uploadReady: false });

Page({
  behaviors: [themeBehavior], data: initial(), id: "", caseId: "", shown: false, epoch: 0, scope: "",
  view: undefined as InspectionClaimMaterialsView | undefined, caseIds: [] as string[],
  book: undefined as InspectionClaimsView | undefined,
  fundsView: undefined as InspectionClaimFundsView | undefined,
  completed: undefined as Completed | undefined,
  completedFunds: undefined as CompletedFunds | undefined,
  completedReduction: undefined as CompletedReduction | undefined,
  offSession: undefined as (() => void) | undefined, offContext: undefined as (() => void) | undefined,
  onLoad(query: Record<string, string>) { this.id = query.id ?? ""; this.caseId = query.caseId ?? ""; },
  onShow() { this.shown = true; void this.load(); },
  onHide() { this.shown = false; this.clear(); },
  onUnload() { this.shown = false; this.clear(); },
  clear(keepReceipt = false) {
    const completed = keepReceipt && this.completed && this.completed.scope === assetPageScopeKey() && canReadClaimMaterials()
      && this.completed.receipt.orderId === this.id && this.completed.receipt.caseId === this.caseId ? this.completed : undefined;
    const completedFunds = keepReceipt && this.completedFunds && this.completedFunds.scope === assetPageScopeKey() && canAllocateClaimFunds()
      && this.completedFunds.receipt.orderId === this.id && this.completedFunds.receipt.caseId === this.caseId ? this.completedFunds : undefined;
    const completedReduction = keepReceipt && this.completedReduction && this.completedReduction.scope === assetPageScopeKey() && canReduceClaimCharge()
      && this.completedReduction.receipt.orderId === this.id && this.completedReduction.receipt.caseId === this.caseId ? this.completedReduction : undefined;
    this.clearImage();
    this.epoch++; this.scope = ""; this.view = undefined; this.book = undefined; this.fundsView = undefined; this.caseIds = [];
    this.completed = completed;
    this.completedFunds = completedFunds;
    this.completedReduction = completedReduction;
    this.offSession?.(); this.offContext?.(); this.offSession = undefined; this.offContext = undefined;
    this.setData({ ...initial(), receiptResult: completed ? receiptSummary(completed.receipt) : "",
      fundReceipt: completedFunds ? claimFundReceiptText(completedFunds.receipt) : "",
      reductionReceipt: completedReduction ? chargeReductionReceiptText(completedReduction.receipt) : "",
      uploadMustEnd: !!completed?.receipt.uploadSelectionRetained });
  },
  current(epoch?: number) {
    return this.shown && (epoch === undefined || epoch === this.epoch) && !!this.scope && this.scope === assetPageScopeKey() && canReadClaimMaterials();
  },
  recovery() {
    if (!this.caseId || !this.data.canReadMaterials) return;
    try {
      const ref = pendingMaterialOperation(this.id, this.caseId), upload = pendingMaterialUpload(this.id, this.caseId);
      this.setData({ pending: ref?.operationId ?? "", operation: ref?.operationId ?? this.data.operation,
        uploadKey: upload?.operationKey ?? "", uploaded: upload?.fileAssetId ?? "", uploadReady: !!upload?.completed });
      return { upload };
    } catch (error) {
      this.setData({ canAttach: false, canDisclose: false, uploadReady: false });
      throw error;
    }
  },
  fail(error: unknown, epoch: number) {
    if (!this.shown || epoch !== this.epoch) return;
    this.clearImage();
    const message = describeError(error).message;
    if (!this.current() || error instanceof ApiError && [401, 403, 404].includes(error.status)) {
      this.clear();
      this.setData({ loading: false, error: message });
      return;
    }
    this.setData({ busy: false, loading: false, error: message, preview: "", image: "" });
    try { this.recovery(); } catch { this.setData({ error: "原材料操作无法核对，请保留本机记录。" }); }
  },
  async load() {
    this.clear(true); const epoch = this.epoch;
    let chargeTarget: ChargeReductionTarget | null = null;
    try {
      if (!originalId.test(this.id) || !canReadClaimMaterials()) throw new Error("请从获权原订单进入检查材料");
      this.scope = assetPageScopeKey() ?? "";
      const changed = () => {
        if (this.scope && !this.current(epoch)) this.fail(new Error("本人或地点范围已变化，请重新读取"), epoch);
      };
      this.offSession = sessionEvents.on(changed); this.offContext = contextEvents.on(changed);
      await loadContext();
      if (!this.shown || epoch !== this.epoch) return;
      this.scope = assetPageScopeKey() ?? "";
      if (!this.current(epoch)) throw new Error("当前员工或经营范围已变化");
      if (this.completed && this.completed.scope !== this.scope) {
        this.completed = undefined; this.setData({ receiptResult: "", uploadMustEnd: false });
      }
      if (this.completedFunds && this.completedFunds.scope !== this.scope) {
        this.completedFunds = undefined; this.setData({ fundReceipt: "" });
      }
      if (this.completedReduction && this.completedReduction.scope !== this.scope) {
        this.completedReduction = undefined; this.setData({ reductionReceipt: "" });
      }
      const book = await claims.detail(this.id);
      if (!this.current(epoch)) return;
      if (book.orderId !== this.id || !Array.isArray(book.cases) || !Array.isArray(book.items)
        || new Set(book.cases.map(item => item.id)).size !== book.cases.length
        || new Set(book.items.map(item => JSON.stringify([item.inspectionId, item.exceptionIndex]))).size !== book.items.length)
        throw new Error("原订单案件无法核对");
      this.caseIds = book.cases.map(item => item.id);
      // 材料待办只定位原案件，本机引用失效不能挡住其他获权原件的读取。
      if (!this.caseId) {
        try {
          const original = pendingMaterialOperation(this.id) ?? pendingMaterialUpload(this.id);
          if (original) this.caseId = original.caseId;
        } catch (error) { this.setData({ error: describeError(error).message }); }
      }
      if (!this.caseId) this.caseId = this.caseIds[0] ?? "";
      const index = this.caseIds.indexOf(this.caseId);
      this.setData({ loading: false, orderNo: book.orderNo, caseIndex: index,
        cases: book.cases.map((item, i) => "案件 " + (i + 1) + " · " + (item.state === "open" ? "办理中" : "已结") + " · " + item.id) });
      if (index < 0) {
        this.completed = undefined; this.setData({ receiptResult: "", uploadMustEnd: false });
        this.completedFunds = undefined; this.setData({ fundReceipt: "" });
        this.completedReduction = undefined; this.setData({ reductionReceipt: "" });
        if (this.caseId) throw new Error("原案件不在当前可读范围，请核对案件编号");
        return;
      }
      const target = book.cases[index];
      if (!Number.isSafeInteger(target.revision) || target.revision < Math.max(1, this.completed?.minimumRevision ?? 1))
        throw new Error("最新案件修订落后于已核原收据，请重新读取。");
      const reduction = this.completedReduction?.receipt;
      if (reduction?.status === "committed") {
        const items = book.items.filter(item => item.inspectionId === reduction.source.inspectionId
          && item.exceptionIndex === reduction.source.exceptionIndex && item.caseId === this.caseId);
        if (items.length !== 1 || !Number.isSafeInteger(items[0].revision) || items[0].revision < reduction.inspectionRevision)
          throw new Error("最新检查修订尚未核到本次合同核减，请保留已核收据并重新读取。");
      }
      this.book = book;
      this.setData({ caseRecord: presentClaimCase(book, target),
        canReadFunds: can("rental-os:finance:view", "rental-os:finance:reconcile") });
      this.fundRecovery();
      chargeTarget = { scope: this.scope, orderId: this.id, caseId: this.caseId, caseRevision: target.revision };
      // 案件、财务和原检查材料分别核权，材料按本案实际检查阶段读取。
      const items = book.items.filter(item => item.caseId === this.caseId);
      const canReadMaterials = items.length > 0 && items.every(item =>
        (item.stage === "pickup" || item.stage === "return") && can("rental-os:order:" + item.stage));
      this.setData({ canReadMaterials, materialsNotice: canReadMaterials ? "" : items.length
        ? "当前缺少本案原检查阶段的材料读权。案件与原款可按各自权限核对。材料原操作保留，恢复权限后再查原号。"
        : "本案原检查阶段依据待核，暂不能读取材料。案件与原款可按各自权限核对。" });
      if (!canReadMaterials) return;
      let recovery: { upload: ReturnType<typeof pendingMaterialUpload> } | undefined;
      try { recovery = this.recovery(); }
      catch (error) { this.setData({ error: describeError(error).message }); }
      const view = await claimMaterials.detail(this.id, this.caseId);
      if (!this.current(epoch)) return;
      if (view.orderId !== this.id || view.caseId !== this.caseId) throw new Error("原案件材料范围已变化");
      if (!Number.isSafeInteger(view.revision) || view.revision < Math.max(1, this.completed?.minimumRevision ?? 1))
        throw new Error("最新材料修订落后于已核原收据，请重新读取后办理。");
      if (view.revision !== target.revision) {
        this.setData({ caseRecord: null });
        throw new Error("案件与材料修订已变化，请重新读取后核对。");
      }
      const upload = recovery?.upload;
      const sourceIndex = upload?.orderId === this.id && upload.caseId === this.caseId
        ? view.sources.findIndex(source => JSON.stringify(source) === JSON.stringify(upload.source)) : view.sources.length === 1 ? 0 : -1;
      if (upload?.orderId === this.id && upload.caseId === this.caseId && sourceIndex < 0)
        throw new Error("原上传对应的检查或地点已变化，请保留原上传号并核对案件");
      this.view = view;
      this.book = book;
      this.setData({ revision: view.revision, canAttach: !!recovery && view.canAttach && can("rental-core:claim:manage"),
        canReadFunds: can("rental-os:finance:view", "rental-os:finance:reconcile"),
        canDisclose: !!recovery && view.canDisclose && can("rental-core:claim:manage") && can("rental-core:claim:disclose"),
        attachmentStorageUnavailable: view.attachmentStorageUnavailable === true,
        sources: view.sources.map(item => (item.stage === "pickup" ? "领取" : "归还") + "检查 " + item.source.inspectionId
          + " · 异常 " + (item.source.exceptionIndex + 1)), sourceIndex,
        materials: view.materials.map((item, i) => ({ id: item.materialId, title: "材料 " + (i + 1) + " · " + (item.kind === "original" ? "原检查" : "补件"),
          available: item.available, visible: item.visibility === "order_customer", hash: item.contentHash ?? "",
          detail: [item.available ? "原件可核" : "原件待核", item.visibility === "order_customer" ? "已向订单本人披露" : "内部",
            "检查 " + item.source.inspectionId + " · 异常 " + (item.source.exceptionIndex + 1),
            item.uploadedAt && "上传 " + item.uploadedAt, item.occurredAt && "发生 " + item.occurredAt,
            item.retentionBasis && "保留依据 " + item.retentionBasis].filter(Boolean).join("\n"),
          history: item.history.map(row => "修订 " + row.revision + " · " + labels[row.action] + " · " + row.recordedAt + "\n" + row.reason) })) });
      this.sourceZone();
      if (recovery) this.recovery();
    } catch (error) { this.fail(error, epoch); }
    finally {
      // 合同核减另核原案件和保险依据，材料失联仍可沿已核案件查原号。
      if (this.current(epoch)) this.setData({ chargeTarget: canReduceClaimCharge() ? chargeTarget : null });
    }
  },
  async showReceipt(receipt: MaterialOperationReceipt) {
    this.completed = { scope: this.scope, receipt, minimumRevision: Math.max(this.completed?.minimumRevision ?? 1,
      receipt.status === "committed" ? receipt.revision : receipt.expectedRevision) };
    await this.load();
  },
  sourceZone() {
    const source = this.view?.sources[this.data.sourceIndex];
    this.setData({ zone: cachedContext()?.locations.find(item => item.id === source?.locationId)?.timezone ?? "" });
  },
  refresh() { if (!this.data.busy) void this.load(); },
  chargeReductionBusy(event: WechatMiniprogram.CustomEvent<{ busy: boolean }>) {
    if (this.current() && canReduceClaimCharge()) this.setData({ busy: event.detail.busy === true });
  },
  chargeReductionUnavailable() {
    if (!this.current()) return;
    this.completedReduction = undefined;
    this.setData({ reductionReceipt: "", busy: false });
  },
  async chargeReductionRecorded(event: WechatMiniprogram.CustomEvent<{ receipt: ChargeReductionReceipt }>) {
    const receipt = event.detail.receipt;
    if (!this.current() || !canReduceClaimCharge() || receipt.orderId !== this.id || receipt.caseId !== this.caseId
      || receipt.status !== "committed" && receipt.status !== "rejected") return;
    this.completedReduction = { scope: this.scope, receipt };
    await this.load();
    if (this.current() && this.book) await this.readFunds();
  },
  toggleCase() {
    if (this.current() && this.data.caseRecord && !this.data.busy)
      this.setData({ caseExpanded: !this.data.caseExpanded });
  },
  async readFunds() {
    const book = this.book, caseId = this.caseId;
    if (!this.current() || this.data.busy || !book
      || !can("rental-os:finance:view", "rental-os:finance:reconcile")) return;
    const epoch = this.epoch;
    this.fundsView = undefined;
    this.setData({ busy: true, funds: null, fundsError: "", fundEdit: null });
    try {
      const result = await claims.funds(this.id, caseId);
      if (!this.current(epoch) || this.book !== book || this.caseId !== caseId) return;
      if (!can("rental-os:finance:view", "rental-os:finance:reconcile")) throw new Error("原财务读取权限已变化");
      const funds = presentClaimFunds(book, caseId, result, canAllocateClaimFunds());
      const receipt = this.completedFunds?.receipt;
      if (receipt?.status === "committed" && (!result.allocation || result.allocation.links.revision < receipt.revision))
        throw new Error("最新分款修订落后于已核原收据，请重新读取。已核结果仍保留。");
      this.fundsView = result;
      this.setData({ funds });
      this.fundRecovery();
    } catch (error) { this.fundFailure(error, epoch); }
    finally { if (this.current(epoch)) this.setData({ busy: false }); }
  },
  hideFunds() {
    if (this.current() && !this.data.busy) {
      this.fundsView = undefined;
      this.setData({ funds: null, fundsError: "", fundEdit: null });
    }
  },
  fundRecovery() {
    const permitted = this.current() && !!this.caseId && canAllocateClaimFunds();
    this.setData({ canAllocateFunds: permitted, fundRecoveryReady: false });
    if (!permitted) return false;
    try {
      const ref = captureClaimFundOwner(this.id, this.caseId).pending();
      this.setData({ fundRecoveryReady: true, fundPending: ref?.operationId ?? "",
        fundOperation: ref?.operationId ?? this.data.fundOperation, ...(ref ? { fundEdit: null } : {}) });
      return true;
    } catch (error) { this.setData({ fundEdit: null, fundsError: describeError(error).message }); return false; }
  },
  fundFailure(error: unknown, epoch: number) {
    if (!this.shown || epoch !== this.epoch) return;
    if (!this.current(epoch) || error instanceof ApiError && [401, 403, 404].includes(error.status)) {
      this.fail(error, epoch);
      return;
    }
    this.fundsView = undefined;
    this.setData({ funds: null, fundEdit: null, fundsError: describeError(error).message });
    this.fundRecovery();
  },
  openFundEdit(event: WechatMiniprogram.TouchEvent) {
    const view = this.fundsView;
    if (!this.current() || this.data.busy || !view || !canAllocateClaimFunds() || !this.fundRecovery() || this.data.fundPending) return;
    const id = String(event.currentTarget.dataset.id ?? "");
    if (!this.data.funds?.allocations.some(row => row.id === id && row.canEdit)) return;
    try { this.setData({ fundEdit: createClaimFundEditor(view, id), fundsError: "" }); }
    catch (error) { this.setData({ fundsError: describeError(error).message }); }
  },
  closeFundEdit() { if (this.current() && !this.data.busy) this.setData({ fundEdit: null }); },
  fundField(event: WechatMiniprogram.Input) {
    if (!this.current() || this.data.busy || !canAllocateClaimFunds()) return;
    const name = String(event.currentTarget.dataset.name ?? ""), value = String(event.detail.value ?? "");
    if (name === "fundOperation") {
      if (!this.data.fundPending) this.setData({ fundOperation: value });
      return;
    }
    const editor = this.data.fundEdit;
    if (!editor || this.data.fundPending) return;
    if (name === "same_loss" || name === "independent_cost") {
      const id = String(event.currentTarget.dataset.id ?? "");
      this.setData({ fundEdit: { ...editor, parts: editor.parts.map(part => part.id === id ? { ...part, [name]: value } : part) } });
    } else if (name === "unrelatedAmount" || name === "contractReference" || name === "reason") {
      this.setData({ fundEdit: { ...editor, [name]: value } });
    }
  },
  async showFundReceipt(receipt: ClaimFundReceipt) {
    this.completedFunds = { scope: this.scope, receipt };
    this.fundsView = undefined;
    this.setData({ fundReceipt: claimFundReceiptText(receipt), fundOperation: receipt.operationId,
      funds: null, fundEdit: null, busy: false, fundsError: "" });
    this.fundRecovery();
    await this.readFunds();
  },
  async submitFund() {
    const view = this.fundsView, book = this.book, editor = this.data.fundEdit, caseId = this.caseId;
    if (!this.current() || this.data.busy || !view || !book || !editor || !canAllocateClaimFunds()
      || !this.fundRecovery() || this.data.fundPending) return;
    let input: InspectionClaimFundLink;
    try { input = claimFundInput(view, editor, newKey("claim-fund")); }
    catch (error) { this.setData({ fundsError: describeError(error).message }); return; }
    const epoch = this.epoch;
    const visible = () => this.current(epoch) && this.book === book && this.fundsView === view && this.caseId === caseId;
    this.setData({ busy: true, fundsError: "" });
    try {
      const owner = captureClaimFundOwner(this.id, caseId);
      const confirmed = await confirmDialog({ title: "登记原款归属", confirmText: "核实并登记", content:
        this.data.orderNo + "\n原案件 " + caseId + "\n" + editor.facts
        + "\n逐损失用途、明确不归本案金额及合同依据按本次填写登记。实际收退、押金和责任仍沿原业务核对。" });
      if (!confirmed || !visible() || !owner.current()) return;
      const fresh = await claims.funds(this.id, caseId);
      if (!visible() || !owner.current()) return;
      presentClaimFunds(book, caseId, fresh, true);
      if (fresh.sourceVersion !== view.sourceVersion || fresh.allocation?.sourceVersion !== view.allocation?.sourceVersion)
        throw new Error("原款、原损失或分款版本已变化，请重新读取后核对本次填写。");
      const checked = claimFundInput(fresh, editor, input.operationId);
      const result = await owner.run(visible, checked);
      if (visible()) await this.showFundReceipt(result);
    } catch (error) { this.fundFailure(error, epoch); }
    finally { if (this.current(epoch)) this.setData({ busy: false }); }
  },
  async originalFund() {
    if (!this.current() || this.data.busy || !canAllocateClaimFunds() || !operationId.test(this.data.fundOperation.trim())) return;
    const epoch = this.epoch, caseId = this.caseId, id = this.data.fundOperation.trim();
    const visible = () => this.current(epoch) && this.caseId === caseId;
    this.setData({ busy: true, fundsError: "", fundEdit: null });
    try {
      const result = await captureClaimFundOwner(this.id, caseId).run(visible, undefined, id);
      if (visible()) await this.showFundReceipt(result);
    } catch (error) { this.fundFailure(error, epoch); }
    finally { if (this.current(epoch)) this.setData({ busy: false }); }
  },
  selectCase(event: WechatMiniprogram.PickerChange) {
    if (!this.current() || this.data.busy) return;
    const selected = this.caseIds[Number(event.detail.value)];
    if (selected && selected !== this.caseId) { this.caseId = selected; void this.load(); }
  },
  field(event: WechatMiniprogram.Input | WechatMiniprogram.PickerChange) {
    if (!this.current() || this.data.busy) return;
    const name = String(event.currentTarget.dataset.name ?? ""), value = String(event.detail.value ?? "");
    if (name === "sourceIndex") {
      if (this.data.uploadKey || this.data.pending) return;
      const index = Number(value);
      if (this.view?.sources[index]) { this.setData({ sourceIndex: index, date: "", time: "" }); this.sourceZone(); }
    } else if (name === "providerIndex") {
      const index = Number(value);
      if (providers[index]) this.setData({ providerIndex: index });
    } else if (["reason", "retention", "date", "time", "operation"].includes(name)) this.setData({ [name]: value });
  },
  clearTime() { if (this.current() && !this.data.busy) this.setData({ date: "", time: "" }); },
  async preview(event: WechatMiniprogram.TouchEvent) {
    if (!this.current() || this.data.busy) return;
    const item = this.view?.materials.find(row => row.materialId === event.currentTarget.dataset.id && row.available);
    if (!item) return;
    const epoch = this.epoch, selected = this.data.preview === item.materialId;
    this.clearImage(); this.setData({ error: "" });
    if (selected) return;
    this.setData({ busy: true });
    try {
      const bytes = await claimMaterials.content(this.id, this.caseId, item.materialId);
      if (!this.current(epoch)) return;
      if (bytes.byteLength !== item.sizeBytes || !item.mediaType || !["image/png", "image/jpeg"].includes(item.mediaType))
        throw new Error("原材料格式或内容已变化");
      this.setData({ preview: item.materialId, image: wx.createBufferURL(bytes) });
    } catch (error) { this.fail(error, epoch); }
    finally { if (this.current(epoch)) this.setData({ busy: false }); }
  },
  clearImage() {
    if (this.data.image) wx.revokeBufferURL(this.data.image);
    this.setData({ image: "", preview: "" });
  },
  imageError() { this.clearImage(); this.setData({ error: "图片暂不可显示，请重新读取。" }); },
  async choosePhoto() {
    if (!this.current() || !this.data.canAttach || this.data.busy || this.data.pending || this.data.uploadKey) return;
    const source = this.view?.sources[this.data.sourceIndex];
    if (!source) { this.setData({ error: "请先选择本案原检查异常" }); return; }
    let epoch = this.epoch;
    const scope = this.scope, orderId = this.id, caseId = this.caseId;
    this.setData({ busy: true, error: "" });
    try {
      const chosen = await new Promise<WechatMiniprogram.ChooseImageSuccessCallbackResult>((resolve, reject) =>
        wx.chooseImage({ count: 1, sizeType: ["compressed"], sourceType: ["camera", "album"], success: resolve, fail: reject }));
      // 相机可能使页面隐藏。返回后须重读同一主体和原案件，才能继续原选择的上传。
      if (!this.shown || scope !== assetPageScopeKey() || orderId !== this.id || caseId !== this.caseId) return;
      if (!this.current(epoch)) { await this.load(); epoch = this.epoch; }
      if (!this.current(epoch)) return;
      if (!this.data.canAttach || !this.view?.sources.some(row => JSON.stringify(row) === JSON.stringify(source)))
        throw new Error("原异常或补件权限已变化，请重新选择");
      this.setData({ busy: true });
      const local = chosen.tempFiles[0];
      const info = await new Promise<WechatMiniprogram.GetImageInfoSuccessCallbackResult>((resolve, reject) =>
        wx.getImageInfo({ src: local.path, success: resolve, fail: reject }));
      if (!this.current(epoch)) return;
      const mediaType = info.type === "png" ? "image/png" : ["jpg", "jpeg"].includes(info.type) ? "image/jpeg" : "";
      if (!mediaType || local.size < 1 || local.size > 20971520) throw new Error("请选择不超过 20MB 的 PNG 或 JPEG 照片");
      await uploadMaterial(() => this.current(epoch), this.id, this.caseId, source, { path: local.path, size: local.size,
        fileName: "claim-material." + (mediaType === "image/png" ? "png" : "jpg"), mimeType: mediaType });
      if (this.current(epoch)) { this.recovery(); this.setData({ result: "原上传已完成，请核对来源和保留依据后关联本案。" }); }
    } catch (error) { this.fail(error, epoch); }
    finally { if (this.current(epoch)) this.setData({ busy: false }); }
  },
  async recoverUpload() {
    if (!this.current() || !this.data.canReadMaterials || this.data.busy || !this.data.uploadKey) return;
    const epoch = this.epoch; this.setData({ busy: true, error: "" });
    try {
      await verifyMaterialUpload(() => this.current(epoch), this.id, this.caseId);
      if (this.current(epoch)) { this.recovery(); this.setData({ result: this.data.canAttach
        ? "原上传已核验，可继续关联本案。" : "原上传已核验，请在原案件恢复补件条件后核对关联。" }); }
    } catch (error) { this.fail(error, epoch); }
    finally { if (this.current(epoch)) this.setData({ busy: false }); }
  },
  async endUpload() {
    if (!this.current() || !this.data.canReadMaterials || this.data.busy || this.data.pending || !this.data.uploadKey) return;
    const epoch = this.epoch;
    this.setData({ busy: true, error: "" });
    try {
      const confirmed = await confirmDialog({ title: "结束本次待关联选择", content: "先核原上传终态。原文件继续保留，本次结束后可重新选择材料。" });
      if (!confirmed || !this.current(epoch)) return;
      await endMaterialUpload(() => this.current(epoch), this.id, this.caseId);
      if (this.current(epoch)) {
        if (this.completed?.receipt.uploadSelectionRetained) {
          delete this.completed.receipt.uploadSelectionRetained;
          this.setData({ receiptResult: receiptSummary(this.completed.receipt), uploadMustEnd: false });
        }
        this.recovery(); this.setData({ result: "原上传终态已核对，本次待关联选择已结束。" });
      }
    } catch (error) { this.fail(error, epoch); }
    finally { if (this.current(epoch)) this.setData({ busy: false }); }
  },
  async submit(event: WechatMiniprogram.TouchEvent) {
    const view = this.view, action = event.currentTarget.dataset.action as InspectionClaimMaterialCommand["action"];
    if (!view || !this.current() || this.data.busy || this.data.pending
      || !(action === "attach" ? this.data.canAttach && !this.data.uploadMustEnd : this.data.canDisclose)) return;
    const reason = this.data.reason.trim();
    if (!reason) { this.setData({ error: "请填写本次办理原因" }); return; }
    const epoch = this.epoch;
    this.setData({ busy: true, error: "" });
    try {
      const common = { operationId: newKey("claim-material"), expectedRevision: view.revision, sourceVersion: view.sourceVersion, reason, confirmed: true as const };
      let command: InspectionClaimMaterialCommand;
      if (action === "attach") {
        const upload = pendingMaterialUpload(this.id, this.caseId), retentionBasis = this.data.retention.trim();
        if (!upload?.completed || !upload.fileAssetId || upload.orderId !== this.id || upload.caseId !== this.caseId || !retentionBasis)
          throw new Error("请先核验原上传并填写保留依据");
        const { date, time, zone } = this.data;
        if (!!date !== !!time || date && !zone) throw new Error("请完整选择发生日期、时间及原地点时区，缺证时可留空");
        if (date && !zoneSupported(zone)) throw new Error("当前设备不能核对该地点时区，请保留未核实时间并从支持的原入口办理");
        command = { ...common, action, source: upload.source.source, fileAssetId: upload.fileAssetId,
          providedBy: providers[this.data.providerIndex], retentionBasis, occurredAt: date ? zonedToInstant(date, time, zone) : null };
      } else {
        const item = view.materials.find(row => row.materialId === event.currentTarget.dataset.id);
        if (!this.data.canDisclose || !item || action !== "disclose" && action !== "withdraw") throw new Error("缺少该件材料的披露权限");
        if (action === "disclose" && (this.data.preview !== item.materialId || !this.data.image || !item.contentHash))
          throw new Error("请先查看这一件原图，核对将向订单本人披露的内容");
        command = action === "disclose" ? { ...common, action, materialId: item.materialId, contentHash: item.contentHash!, recipient: "order_customer" }
          : { ...common, action, materialId: item.materialId };
      }
      const confirmed = await confirmDialog({ title: labels[action], confirmText: "确认", content: this.data.orderNo + "\n"
        + (action === "attach" ? "补件仅关联本案，初始为内部可见。" : action === "disclose"
          ? "仅向原订单本人开放当前这一件材料。\n摘要 " + ("contentHash" in command ? command.contentHash : "") : "停止订单本人后续读取这一件材料。") + "\n" + reason });
      if (!confirmed || !this.current(epoch)) return;
      const receipt = await handleMaterialOperation(() => this.current(epoch), this.id, this.caseId, command);
      if (!this.current(epoch)) return;
      await this.showReceipt(receipt);
    } catch (error) { this.fail(error, epoch); }
    finally { if (this.current(epoch)) this.setData({ busy: false }); }
  },
  async original() {
    if (!this.current() || !this.data.canReadMaterials || this.data.busy || !operationId.test(this.data.operation.trim()) || !this.caseId) return;
    const epoch = this.epoch, id = this.data.operation.trim();
    this.setData({ busy: true, error: "" });
    try {
      const result = await handleMaterialOperation(() => this.current(epoch), this.id, this.caseId, id);
      if (!this.current(epoch)) return;
      await this.showReceipt(result);
    } catch (error) { this.fail(error, epoch); }
    finally { if (this.current(epoch)) this.setData({ busy: false }); }
  }
});
