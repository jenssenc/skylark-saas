/** 出入库记录中的退出单。仅投影受权字段，隐藏页面即撤下详情。URL 只提供原单件的定位。 */
import type { AssetExitAction, AssetExitKind, AssetExitListQuery, AssetExitSource, AssetExitStatus, AssetExitView } from "@rental-os/rental-core/clients/staff";
import { assetExit, assetExitPurchaseRefunds, assetExits, assetExitSource } from "../../api/assets";
import { currentLocationLabel } from "../../core/context";
import { describeError } from "../../core/errors";
import { ApiError } from "../../core/http";
import { can } from "../../core/session";
import { ROUTES, buildUrl, confirmDialog, navigate } from "../../core/ui";
import { emptyDraft, editorView, exitActions, exitTypes, makeExitCommand, mayEdit, newExitId, taxTypes, type ExitEdit } from "./exit-editor";
import { assetPageScopeKey, canPerformExit, canReadRefunds, canViewExits, captureExitOwner, exitUuid, type ExitNavigation, type ExitOwner } from "./exit-operation";
import { instant, issues, presentExit, refundRows, sourceRows, statuses, summary } from "./exit-record";

type Tap = WechatMiniprogram.TouchEvent;
type Change = { detail: { value: string | number }; currentTarget: { dataset: Record<string, string> } };
type State = {
  owner: ExitOwner;
  filters: AssetExitListQuery;
  cursors: Array<string | undefined>;
  next?: string | null;
  detail?: AssetExitView;
  selection?: Pick<ExitNavigation, "id" | "asOf" | "claimId" | "entry" | "cashEntry">;
  source?: AssetExitSource;
  edit?: ExitEdit;
  pending?: ReturnType<ExitOwner["pending"]>;
};
const states = new WeakMap<object, State>();
const current = (panel: object, state: State) => states.get(panel) === state && state.owner.current();
const statusCodes = Object.keys(statuses) as AssetExitStatus[];
function failure(error: unknown) {
  if (error instanceof ApiError) return describeError(error).message;
  return error instanceof Error ? error.message : "暂时无法核对，请重新读取";
}
function clearRecord() {
  return { rows: [] as ReturnType<typeof summary>[], source: [] as ReturnType<typeof sourceRows>, canPropose: false,
    detail: null as ReturnType<typeof presentExit> | null, refundClaim: "", refunds: [] as ReturnType<typeof refundRows>, refundNote: "",
    editor: null as ReturnType<typeof editorView> | null, draft: emptyDraft(), formError: "", sourceError: "", dirty: false,
    place: "", typeName: "", taxName: "", typeIndex: 0, taxIndex: 0, placeIndex: 0 };
}
function initial() {
  return { ...clearRecord(), busy: false, error: "", pending: "", canRecover: false, blocked: false, receipt: "", receiptId: "",
    page: 1, more: false, asOf: "", location: "", kind: "asset" as AssetExitKind, target: "", targetInput: "",
    kinds: [] as Array<{ code: AssetExitKind; name: string }>, statusIndex: 0, statuses: ["全部状态", ...statusCodes.map(code => statuses[code])] };
}

Component({
  options: { addGlobalClass: true },
  properties: { assetId: { type: String, value: "" }, resume: { type: Object, value: null } },
  data: initial(),
  lifetimes: {
    attached() {
      try {
        const owner = captureExitOwner();
        const kinds = (["asset", "lot"] as const).filter(kind => canViewExits(kind)).map(code => ({ code, name: code === "asset" ? "单件资产" : "经营批次" }));
        const resume = this.data.resume as ExitNavigation | null;
        const restore = resume && resume.scope === assetPageScopeKey() && kinds.some(row => row.code === resume.kind)
          && exitUuid.test(resume.id) && (!resume.asOf || Number.isFinite(Date.parse(resume.asOf)))
          && (!resume.claimId || exitUuid.test(resume.claimId)) && (!resume.entry || !!resume.claimId && exitUuid.test(resume.entry))
          && (!resume.cashEntry || !resume.claimId && !resume.entry && exitUuid.test(resume.cashEntry))
          && (!resume.status || statusCodes.includes(resume.status))
          && (!this.data.assetId || resume.kind === "asset" && resume.targetId === this.data.assetId) ? resume : undefined;
        const target = this.data.assetId || restore?.targetId || "";
        const kind = this.data.assetId ? "asset" : restore?.kind ?? kinds[0]?.code;
        if (!kind || !canViewExits(kind)) throw new Error("当前账号缺少对应经营对象读取权限");
        const status = restore?.status;
        states.set(this, { owner, cursors: [undefined], filters: { kind, targetId: target || undefined, status,
          locationId: owner.context.currentLocationId || undefined } });
        this.setData({ kinds, kind, target, targetInput: target, statusIndex: status ? statusCodes.indexOf(status) + 1 : 0, location: currentLocationLabel() });
        if (restore) void this.open(restore.id, restore.asOf, restore.claimId, restore.entry, restore.cashEntry);
        else this.search();
      } catch (error) { this.setData({ error: failure(error) }); }
    },
    detached() { states.delete(this); }
  },
  methods: {
    hasPendingEdit() { return !!this.data.editor || this.data.busy; },
    getNavigation(): ExitNavigation | undefined {
      const state = states.get(this), scope = assetPageScopeKey();
      if (!state || !scope || !current(this, state) || !state.selection || !state.filters.kind) return;
      return { ...state.selection, scope, kind: state.filters.kind, targetId: state.filters.targetId, status: state.filters.status };
    },
    withdraw() { states.delete(this); this.setData(initial()); },
    refreshPending() {
      const state = states.get(this);
      if (!state || !current(this, state)) return;
      try {
        const ref = state.owner.pending();
        state.pending = ref;
        const canRecover = !!ref && canPerformExit(ref.action);
        this.setData({ canRecover, blocked: !!ref, pending: ref ? canRecover ? exitActions[ref.action] + " · " + ref.operationId
          : "原操作待核，请由原员工恢复办理权限后核对" : "" });
      } catch {
        state.pending = undefined;
        this.setData({ canRecover: false, blocked: true, pending: "本机原操作暂不可读，请保留原记录并检查本机存储" });
      }
    },
    fail(error: unknown) {
      const state = states.get(this);
      if (!state || !current(this, state)) return;
      state.detail = undefined;
      state.selection = undefined;
      state.source = undefined;
      state.edit = undefined;
      this.setData({ ...clearRecord(), error: failure(error), busy: false, asOf: "", more: false });
      this.refreshPending();
    },
    chooseKind(event: Tap) {
      const kind = event.currentTarget.dataset.kind;
      if (this.data.busy || this.data.editor || this.data.assetId || !this.data.kinds.some(row => row.code === kind) || kind === this.data.kind) return;
      this.setData({ kind, targetInput: "" });
      this.search();
    },
    inputTarget(event: Change) { if (!this.data.busy && !this.data.editor && !this.data.assetId) this.setData({ targetInput: String(event.detail.value) }); },
    pickStatus(event: Change) {
      if (this.data.busy || this.data.editor) return;
      this.setData({ statusIndex: Number(event.detail.value) });
      this.search();
    },
    search() {
      const state = states.get(this);
      if (!state || !current(this, state) || this.data.busy || state.edit) return;
      const { kind, statusIndex } = this.data, target = this.data.assetId || this.data.targetInput.trim();
      if (target && !(kind === "lot" ? exitUuid.test(target) : /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,190}$/.test(target))) {
        this.fail(new Error("请核对原单件或经营批次编号"));
        return;
      }
      state.filters = { kind, targetId: target || undefined, locationId: state.owner.context.currentLocationId || undefined,
        status: statusCodes[statusIndex - 1] };
      this.setData({ target, targetInput: target, receipt: "", receiptId: "" });
      void this.list([undefined]);
    },
    page(event: Tap) {
      const state = states.get(this);
      if (!state || !current(this, state) || this.data.busy) return;
      if (event.currentTarget.dataset.prev && state.cursors.length > 1) void this.list(state.cursors.slice(0, -1));
      else if (state.next) void this.list([...state.cursors, state.next]);
    },
    backToList() { const state = states.get(this); if (state) void this.list(state.cursors); },
    async list(cursors: State["cursors"]) {
      const state = states.get(this);
      if (!state || !current(this, state) || this.data.busy || state.edit) return;
      state.detail = undefined;
      state.selection = undefined;
      state.source = undefined;
      state.next = null;
      const { owner, filters } = state;
      this.setData({ ...clearRecord(), busy: true, error: "", asOf: "", more: false });
      this.refreshPending();
      try {
        const result = await assetExits({ ...filters, after: cursors[cursors.length - 1] });
        if (!current(this, state)) return;
        const rows = result.rows.map(row => summary(row, owner, result.timeZone));
        state.cursors = cursors;
        state.next = result.nextAfter;
        this.setData({ rows, page: cursors.length, more: !!result.nextAfter, asOf: instant(result.observedAt, result.timeZone) + " · " + result.timeZone });
        if (filters.kind && filters.targetId && canPerformExit("propose")) {
          try {
            const source = await assetExitSource(filters.kind, filters.targetId);
            if (!current(this, state)) return;
            if (source.target.kind !== filters.kind || source.target.id !== filters.targetId
              || filters.locationId && source.target.locationId !== filters.locationId) {
              this.fail(new Error("经营对象或所在地点与原定位不符，请重新核对原件"));
              return;
            }
            state.source = source;
            this.setData({ source: sourceRows(source, owner), canPropose: mayEdit({ action: "propose", source }, owner) });
          } catch (error) {
            if (!current(this, state)) return;
            if (error instanceof ApiError && [401, 403].includes(error.status ?? 0)) throw error;
            this.setData({ sourceError: "无法核对申请来源 · " + failure(error) });
          }
        }
        this.setData({ busy: false });
      } catch (error) { if (current(this, state)) this.fail(error); }
    },
    openRow(event: Tap) {
      const { id } = event.currentTarget.dataset;
      if (this.data.rows.some(row => row.id === id) || id && this.data.receiptId === id) void this.open(id);
    },
    atEvent(event: Tap) {
      const view = states.get(this)?.detail;
      if (!view) return;
      const at = event.currentTarget.dataset.at;
      if (!at || view.history.some(row => row.recordedAt === at)) void this.open(view.record.id, at);
    },
    openReturn(event: Tap) {
      const view = states.get(this)?.detail;
      const { claim, entry } = event.currentTarget.dataset;
      const row = view?.origins?.find(origin => origin.claimId === claim)?.purchase?.entries.find(item => item.id === entry);
      const refund = this.data.refunds.find(item => item.returnId === entry);
      if (view && row && (!refund || refund.exitId === row.exitId))
        void this.open(row.exitId, view.historical ? view.observedAt : undefined, claim, row.id);
    },
    clearCashFocus() {
      const state = states.get(this), view = state?.detail;
      if (!state || !view || !current(this, state) || this.data.busy || !state.selection?.cashEntry) return;
      void this.open(view.record.id, view.historical ? view.observedAt : undefined);
    },
    async open(id: string, asOf?: string, claimId?: string, entry?: string, cashEntry?: string) {
      const state = states.get(this);
      if (!state || !current(this, state) || !exitUuid.test(id) || this.data.busy || state.edit) return;
      if (cashEntry && (claimId || entry || !exitUuid.test(cashEntry))) return;
      state.detail = undefined;
      state.selection = { id, asOf, claimId, entry, cashEntry };
      state.source = undefined;
      this.setData({ ...clearRecord(), busy: true, error: "", more: false, asOf: "" });
      try {
        const view = await assetExit(id, { claimId, asOf });
        if (!current(this, state)) return;
        if (view.record.id !== id || asOf && (!view.historical || Date.parse(view.observedAt) !== Date.parse(asOf))
          || !asOf && view.historical || claimId && !view.origins?.some(row => row.claimId === claimId)
          || cashEntry && (view.record.fields.target.kind !== state.filters.kind
            || state.filters.targetId && view.record.fields.target.id !== state.filters.targetId)
          || this.data.assetId && (view.record.fields.target.kind !== "asset" || view.record.fields.target.id !== this.data.assetId))
          throw new Error("退出单与原定位不符，请从当前清单重新核对");
        const detail = presentExit(view, state.owner, entry, cashEntry);
        state.detail = view;
        state.selection = { id, asOf: view.historical ? view.observedAt : undefined, claimId, entry, cashEntry };
        this.setData({ detail, busy: false });
        this.refreshPending();
      } catch (error) { if (current(this, state)) this.fail(error); }
    },
    onConflict(event: Tap) {
      const state = states.get(this);
      const row = state?.detail?.conflicts[Number(event.currentTarget.dataset.index)];
      if (!state || !current(this, state) || !row?.sourceId || this.data.busy) return;
      if (row.resource === "order" && can("rental-os:order:view")) navigate(buildUrl(ROUTES.order, { id: row.sourceId }));
      if (row.resource === "work_order" && can("rental-core:maintenance:view")) navigate(buildUrl(ROUTES.workOrder, { id: row.sourceId }));
    },
    async readRefunds(event: Tap) {
      const state = states.get(this), claimId = event.currentTarget.dataset.claim;
      const view = state?.detail;
      if (!state || !current(this, state) || !view || !canReadRefunds(view.record.fields.target.kind) || this.data.busy || state.edit
        || !view.origins?.some(row => row.claimId === claimId && row.purchase)) return;
      this.setData({ busy: true, refundClaim: claimId, refunds: [], refundNote: "", error: "" });
      try {
        // 同一截止时点复读采购与退出原件，避免把刚追加的退款拼到上一次实物核对中。
        const rows = await assetExitPurchaseRefunds(view.record.id, claimId, view.observedAt);
        if (!current(this, state) || state.detail !== view || !canReadRefunds(view.record.fields.target.kind)) return;
        this.setData({ refunds: rows ? refundRows(rows, view.timeZone) : [], busy: false,
          refundNote: !rows ? "当前无法核对原资金凭证" : rows.length ? "" : "截至该时点，本份额暂无关联退款" });
      } catch (error) {
        if (!current(this, state)) return;
        if (error instanceof ApiError && [401,403,404].includes(error.status ?? 0)) this.fail(error);
        else this.setData({ busy: false, refundNote: failure(error) });
      }
    },
    startEdit(event: Tap) {
      const state = states.get(this), { action, payment } = event.currentTarget.dataset as { action: AssetExitAction; payment?: string };
      if (!state || !current(this, state) || this.data.busy || state.edit || this.data.blocked
        || !Object.prototype.hasOwnProperty.call(exitActions, action)) return;
      let edit: ExitEdit;
      if (action === "propose" && state.source) edit = { action, source: state.source };
      else if (action !== "propose" && state.detail) {
        const original = state.detail.cash?.find(row => row.id === payment);
        if (payment && !original) return;
        edit = { action, view: state.detail, payment: original };
      } else return;
      if (!mayEdit(edit, state.owner)) { this.setData({ error: "原件、审批有效期或权限已变化，请重新核对" }); return; }
      state.edit = edit;
      const draft = emptyDraft();
      if (edit.action === "propose" && edit.source.target.kind === "asset") draft.quantity = "1";
      this.setData({ editor: editorView(edit, state.owner), draft, dirty: false, formError: "", error: "", place: "", typeName: "", taxName: "",
        typeIndex: 0, taxIndex: 0, placeIndex: 0 });
    },
    field(event: Change) {
      const { editor, draft } = this.data;
      if (this.data.busy || !editor) return;
      const field = event.currentTarget.dataset.field;
      const value = String(event.detail.value);
      if (field === "type" || field === "tax" || field === "place") {
        const choices = field === "type" ? editor.types : field === "tax" ? editor.taxChoices : editor.places;
        const choice = choices[Number(value)];
        if (!choice) return;
        if (field === "type") this.setData({ typeIndex: Number(value), typeName: choice.label, taxIndex: 0, taxName: "", "draft.tax": "", "draft.reference": "", "draft.amount": "" });
        if (field === "tax") this.setData({ taxIndex: Number(value), taxName: choice.label });
        if (field === "place") this.setData({ placeIndex: Number(value), place: choice.label });
        this.setData({ ["draft." + field]: choice.value });
      } else if (Object.prototype.hasOwnProperty.call(draft, field)) this.setData({ ["draft." + field]: value });
      this.setData({ dirty: true, formError: "" });
    },
    async dismiss() {
      const state = states.get(this), edit = state?.edit;
      if (!state || !edit || this.data.busy) return;
      if (this.data.dirty && !await confirmDialog({ title: "放弃本次编辑？", content: "已填写的内容将被清空。", confirmText: "放弃", cancelText: "继续编辑" })) return;
      if (!current(this, state) || state.edit !== edit || this.data.busy) return;
      state.edit = undefined;
      this.setData({ editor: null, draft: emptyDraft(), dirty: false, formError: "" });
    },
    async submit() {
      const state = states.get(this), edit = state?.edit;
      const { draft, editor } = this.data;
      if (!state || !current(this, state) || this.data.busy || !edit || !editor || this.data.blocked) return;
      this.setData({ busy: true, formError: "" });
      try {
        const command = makeExitCommand(edit, state.owner, draft);
        const summary = [editor.target, draft.type && exitTypes[draft.type], draft.quantity && "数量 " + draft.quantity,
          draft.amount && draft.amount + " " + editor.currency, draft.tax && taxTypes[draft.tax], draft.reference,
          draft.date && draft.date + " " + draft.time + ":" + (draft.second || "00").padStart(2, "0") + " · " + editor.zone, command.reason].filter(Boolean).join("\n");
        if (!await confirmDialog({ title: editor.title, content: summary, confirmText: "确认办理", danger: ["dispose", "reverse", "cancel", "reject"].includes(edit.action) })) return;
        const id = edit.action === "propose" ? await newExitId() : edit.view.record.id;
        if (!current(this, state) || state.edit !== edit || !mayEdit(edit, state.owner)) throw new Error("原件或办理条件已变化，请重新核对");
        const { operationId, expectedRevision } = command;
        const result = await state.owner.run({ id, action: edit.action, operationId, expectedRevision }, () => current(this, state) && state.edit === edit, command);
        if (current(this, state)) this.complete(result);
      } catch (error) {
        if (!current(this, state)) return;
        this.refreshPending();
        if (this.data.blocked || error instanceof ApiError) this.fail(error);
        else this.setData({ formError: failure(error) });
      } finally {
        if (current(this, state) && state.edit === edit) this.setData({ busy: false });
      }
    },
    async recover() {
      const state = states.get(this);
      if (!state || !current(this, state) || this.data.busy || state.edit) return;
      this.setData({ busy: true, error: "" });
      try {
        const ref = state.owner.pending();
        if (!ref || !this.data.canRecover || ref.id !== state.pending?.id || ref.action !== state.pending.action
          || ref.operationId !== state.pending.operationId || ref.expectedRevision !== state.pending.expectedRevision)
          throw new Error("待核操作已变化，请重新读取");
        const result = await state.owner.run(ref, () => current(this, state));
        if (current(this, state)) this.complete(result);
      } catch (error) { if (current(this, state)) this.fail(error); }
    },
    complete(result: Awaited<ReturnType<ExitOwner["run"]>>) {
      const state = states.get(this);
      if (!state || !current(this, state)) return;
      state.edit = undefined;
      const success = result.status === "committed";
      const detail = success ? statuses[result.exitStatus] + " · 修订 " + result.revision
        : [result.message, ...(result.conflictCodes?.map(code => issues[code]) ?? [])].join(" · ");
      this.setData({ ...clearRecord(), busy: false, receiptId: success ? result.id : "",
        receipt: [exitActions[result.action], success ? "已核实" : "已拒绝", detail, result.operationId].join(" · ") });
      this.refreshPending();
      if (success || result.action !== "propose") void this.open(result.id);
      else this.backToList();
    }
  }
});
