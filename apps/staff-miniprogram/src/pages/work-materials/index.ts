/** 营运和员工共用正式材料接口。只把已经核过的来源展示给当前地点的处理人员。 */
import { materialOptions, type PartChoice, type PreventiveMaterialEntry, type PreventiveMaterialsView } from "@rental-os/rental-core/clients/staff";
import { listAcquisitions, listStockLedger } from "../../api/assets";
import { listItemGroups } from "../../api/context";
import { canReadMaintenance, originalId, preventive } from "../../api/preventive";
import { getWorkOrder } from "../../api/workOrders";
import { contextEvents, inCurrentLocation, loadContext } from "../../core/context";
import { describeError } from "../../core/errors";
import { ApiError } from "../../core/http";
import { newKey } from "../../core/keys";
import { can, sessionEvents } from "../../core/session";
import { themeBehavior } from "../../core/theme-behavior";
import { buildUrl, confirmDialog, navigate, ROUTES } from "../../core/ui";
import { assetPageScopeKey, canReadOrigins } from "../asset-ledger/exit-operation";
import { momentText } from "../preventive/presentation";
import { handleMaterial, pendingMaterial } from "./operation";

const names = { consume: "领用耗材", purchase: "采购配件", outsource: "委托外协", evidence: "补充凭证", void: "撤销关联" };
const states = { source_changed: "原材料凭证已变化", evidence_missing: "缺少有效附件", scope_limited: "原件读取受限", verified: "已核对" };
type Kind = keyof typeof names;
function details(entry: PreventiveMaterialEntry) {
  if (entry.kind === "void") return "撤销修订 " + entry.targetRevision;
  if (entry.kind === "outsource") return [entry.providerName, entry.providerId, entry.authorizationReference, entry.task].join(" · ");
  if (entry.kind === "evidence") return entry.purpose;
  return [entry.itemGroupId, entry.quantity + " " + entry.unit, entry.kind === "consume" ? entry.ledgerEntryId
    : [entry.acquisitionId, entry.revision, entry.lineId].join(" · ")].join(" · ");
}
interface WorkMaterialFormData {
  kind: Kind | "";
  source: number;
  quantity: string;
  project: number;
  files: string[];
  reason: string;
  providerId: string;
  providerName: string;
  task: string;
  purpose: string;
  document: string;
  authorizationReference: string;
  choices: string[];
  offset: number;
  next: number;
}
interface WorkMaterialsData extends WorkMaterialFormData {
  workNo: string;
  cost: string;
  zone: string;
  revision: number;
  error: string;
  result: string;
  busy: boolean;
  pending: string;
  other: string;
  blocked: string;
  mode: string;
  kinds: { kind: Kind; name: string }[];
  projects: string[];
  attachments: string[];
  history: { revision: number; title: string; detail: string; preview: boolean }[];
  before: number;
  older: number;
  preview: string;
}
const empty = (): WorkMaterialFormData => ({ kind: "", source: -1, quantity: "", project: -1, files: [], reason: "", providerId: "",
  providerName: "", task: "", purpose: "", document: "", authorizationReference: "", choices: [], offset: 0, next: 0 });
const initial = (): WorkMaterialsData => ({ ...empty(), workNo: "", cost: "", zone: "", revision: 0, error: "", result: "", busy: false, pending: "", other: "",
  blocked: "", mode: "loading", kinds: [], projects: [], attachments: [],
  history: [], before: 0, older: 0, preview: "" });

Page({
  behaviors: [themeBehavior], data: initial(), visible: false, generation: 0, scope: "", id: "", location: "",
  original: undefined as PreventiveMaterialsView | undefined, cycles: [] as string[], choices: [] as PartChoice[], targets: [] as number[],
  offSession: undefined as (() => void) | undefined, offContext: undefined as (() => void) | undefined,
  onLoad(query: Record<string, string>) { this.id = query.id ?? ""; },
  onShow() { this.visible = true; void this.load(); },
  onHide() { this.visible = false; this.clear(); },
  onUnload() { this.visible = false; this.clear(); },
  clear() {
    this.generation++; this.scope = ""; this.location = ""; this.original = undefined;
    this.cycles = []; this.choices = []; this.targets = [];
    this.offSession?.(); this.offContext?.(); this.offSession = undefined; this.offContext = undefined;
    this.setData(initial());
  },
  current(generation?: number) {
    return this.visible && (generation === undefined || generation === this.generation) && !!this.scope && this.scope === assetPageScopeKey()
      && canReadMaintenance() && (!this.location || inCurrentLocation(this.location));
  },
  fail(error: unknown, generation: number) {
    if (!this.visible || generation !== this.generation) return;
    if (!this.current() || !this.original || error instanceof ApiError && [401, 403, 404].includes(error.status)) {
      this.clear(); this.setData({ mode: "error", error: describeError(error).message }); return;
    }
    this.setData({ busy: false, error: describeError(error).message }); this.recovery();
  },
  recovery() {
    try {
      const ref = pendingMaterial();
      if (ref && (ref.locationId !== this.location || ref.workOrderId !== this.id)) {
        this.setData({ pending: "", blocked: "另有材料操作待核，请回原地点和原工单查询。", other: inCurrentLocation(ref.locationId) ? ref.workOrderId : "" });
      } else this.setData({ pending: ref?.operationId ?? "", blocked: "", other: "" });
    } catch { this.setData({ pending: "", blocked: "材料原号无法核实，请保留本机记录。" }); }
  },
  async load(before = 0, result = "") {
    const expected = this.original?.revision;
    this.clear(); const generation = this.generation;
    try {
      if (!originalId.test(this.id) || !canReadMaintenance()) throw new Error("请核对工单与养护读取范围");
      const context = await loadContext();
      if (generation !== this.generation || !this.visible) return;
      this.scope = assetPageScopeKey() || "";
      if (!this.current()) throw new Error("当前员工或地点已变化");
      const changed = () => {
        if (generation === this.generation && !this.current()) this.fail(new Error("请按当前员工和地点重新读取"), generation);
      };
      this.offSession = sessionEvents.on(changed); this.offContext = contextEvents.on(changed);
      const work = await getWorkOrder(this.id);
      if (!this.current(generation)) return;
      if (!work || work.id !== this.id || !inCurrentLocation(work.locationId)) throw new Error("原工单不在当前地点");
      this.location = work.locationId;
      const [view, linked] = await Promise.all([preventive.materials({ workOrderId: this.id, ...(before && { beforeRevision: before }) }),
        work.preventiveReview ? preventive.work(this.id) : undefined]);
      if (!this.current(generation)) return;
      if (view.workOrderId !== this.id || view.workOrderUpdatedAt !== work.updatedAt || before && view.revision !== expected
        || view.cost.status === "confirmed" && view.cost.workOrderId !== this.id
        || linked && (linked.workOrderId !== this.id || work.status !== linked.status || !linked.projects.length))
        throw new Error("工单或材料已变化，请重新读取");
      const zone = context?.locations.find(row => row.id === this.location)?.timezone || (await preventive.options(work.locationId)).timeZone;
      if (!this.current(generation)) return;
      const projects = linked?.projects ?? [], mayArrange = canReadMaintenance("arrange");
      const closed = ["cancelled", "rejected"].includes(work.status);
      const eligible = view.rows.filter(row => !row.voidedByRevision && row.state !== "scope_limited" && row.entry?.kind !== "void"
        && (row.entry?.kind !== "outsource" || mayArrange));
      this.targets = eligible.map(row => row.revision);
      const actions: Kind[] = [];
      if (can("rental-core:maintenance:manage")) {
        if (!closed) {
          actions.push("consume");
          if (canReadOrigins()) actions.push("purchase");
          if (mayArrange) actions.push("outsource");
          if (work.attachments.length) actions.push("evidence");
        }
        if (eligible.length) actions.push("void");
      }
      this.cycles = projects.map(p => p.cycleId); this.original = view;
      this.setData({ mode: "ready", result, zone, workNo: work.workNo, revision: view.revision, attachments: work.attachments,
        cost: view.cost.status === "confirmed" ? "已确认修订 " + view.cost.revision : view.cost.status === "restricted" ? "读取受限" : "未确认",
        kinds: actions.map(kind => ({ kind, name: names[kind] })), before, older: view.nextBeforeRevision ?? 0,
        projects: ["选择养护项目", ...projects.map(p => p.project.name + " · " + p.project.id + " · " + p.planId)],
        history: view.rows.map(({ entry, revision, state, recordedAt, reason, voidedByRevision }) => ({ revision,
          title: [revision, entry ? names[entry.kind] : states[state], voidedByRevision && "已由修订 " + voidedByRevision + " 撤销"].filter(Boolean).join(" · "),
          preview: entry?.kind === "outsource" && !voidedByRevision && mayArrange && !closed,
          detail: [momentText(recordedAt, zone), entry && "cycleId" in entry && projects.find(p => p.cycleId === entry.cycleId)?.project.name,
            entry && details(entry), entry && "fileIds" in entry && entry.fileIds.join(" · "), reason].filter(Boolean).join("\n") })) });
      this.recovery();
    } catch (error) { this.fail(error, generation); }
  },
  refresh() { if (!this.data.busy) void this.load(); },
  older() { if (!this.data.busy && this.data.older && this.current()) void this.load(this.data.older); },
  other() { if (this.current() && this.data.other && !this.data.busy) navigate(buildUrl(ROUTES.workMaterials, { id: this.data.other })); },
  choose(event: WechatMiniprogram.TouchEvent) {
    const kind = event.currentTarget.dataset.kind as Kind;
    if (!this.current() || this.data.busy || this.data.pending || this.data.blocked || this.data.kind === kind || !this.data.kinds.some(k => k.kind === kind)) return;
    this.choices = [];
    this.setData({ ...empty(), kind, files: kind === "void" ? [] : this.data.files, error: "", project: this.cycles.length === 1 ? 0 : -1,
      choices: kind === "void" ? ["选择撤销记录", ...this.targets.map(id => this.data.history.find(row => row.revision === id)!.title)] : [] });
    if (kind === "consume" || kind === "purchase") void this.options(0);
  },
  async options(offset: number) {
    const { kind, document, zone } = this.data, generation = this.generation;
    if (!this.current() || this.data.busy || kind !== "consume" && kind !== "purchase" || offset < 0 || offset > 100000) return;
    this.choices = []; this.setData({ source: -1, choices: [], quantity: "", busy: true, error: "", next: 0 });
    try {
      const page = await materialOptions({ itemGroups: listItemGroups, acquisitions: ({ offset }) => listAcquisitions(offset), stockLedger: listStockLedger },
        this.location, kind, offset, document.trim(), value => momentText(value, zone));
      if (!this.current(generation)) return;
      this.choices = page.rows;
      this.setData({ choices: ["选择原始凭证", ...page.rows.map(row => row.label)], offset, next: page.nextOffset ?? 0, busy: false });
    } catch (error) { this.fail(error, generation); }
  },
  onSearch() { void this.options(0); },
  onNext() { if (this.data.next) void this.options(this.data.next); },
  onField(event: WechatMiniprogram.Input | WechatMiniprogram.PickerChange) {
    if (!this.current() || this.data.busy || this.data.pending) return;
    const name = event.currentTarget.dataset.name as string, value = String(event.detail.value ?? "");
    // 选择器首项用于提示，业务引用仍按原始目录下标取值。
    if (name === "project") this.setData({ project: Number(value) - 1 });
    else if (name === "source") this.setData({ source: Number(value) - 1, quantity: "" });
    else if (name === "document") { this.choices = []; this.setData({ document: value, choices: [], source: -1, quantity: "" }); }
    else if (["quantity", "providerId", "providerName", "authorizationReference", "task", "reason", "purpose"].includes(name)) this.setData({ [name]: value });
  },
  onFiles(event: { detail: { value: string[] } }) {
    if (this.current() && !this.data.busy && !this.data.pending) this.setData({ files: event.detail.value });
  },
  entry(): PreventiveMaterialEntry {
    const { kind, project, source, files, attachments } = this.data;
    if (kind === "void") {
      const targetRevision = this.targets[source];
      if (!targetRevision) throw new Error("请选择要撤销的记录");
      return { kind, targetRevision };
    }
    const cycleId = this.cycles[project] ?? null;
    if (this.cycles.length && !cycleId) throw new Error("请选择此次实际办理的养护项目");
    if (files.length > 32 || new Set(files).size !== files.length || files.some(id => !originalId.test(id) || !attachments.includes(id)))
      throw new Error("请选择原工单上已提交的凭证，最多 32 份");
    const shared = { cycleId, fileIds: files };
    if (kind === "consume" || kind === "purchase") {
      const choice = this.choices[source], quantity = Number(this.data.quantity);
      if (!choice || choice.part.kind !== kind) throw new Error("请先选择该地点的原始凭证");
      if (!/^[1-9][0-9]*$/.test(this.data.quantity) || quantity > choice.maximum || quantity > 2147483647)
        throw new Error("实际用量须为正整数，且不得超过原单数量");
      return { ...shared, ...choice.part, quantity };
    }
    if (kind === "outsource") {
      const providerId = this.data.providerId.trim(), providerName = this.data.providerName.trim();
      const authorizationReference = this.data.authorizationReference.trim(), task = this.data.task.trim();
      if (!originalId.test(providerId) || !providerName || !authorizationReference || !task || !canReadMaintenance("arrange"))
        throw new Error("请核对服务商编号、名称、原委托单号和交办任务");
      return { ...shared, kind, providerId, providerName, authorizationReference, task };
    }
    const purpose = this.data.purpose.trim();
    if (kind !== "evidence" || !purpose || !files.length) throw new Error("请选择原工单附件并填写用途");
    return { ...shared, kind, purpose };
  },
  async preview(event: WechatMiniprogram.TouchEvent) {
    const revision = Number(event.currentTarget.dataset.revision), generation = this.generation;
    const entry = this.original?.rows.find(row => row.revision === revision && !row.voidedByRevision)?.entry;
    if (!this.current() || !canReadMaintenance("arrange") || this.data.busy || entry?.kind !== "outsource") return;
    this.setData({ busy: true, preview: "", error: "" });
    try {
      const task = await preventive.providerTask({ workOrderId: this.id, revision, providerId: entry.providerId });
      if (!this.current(generation)) return;
      if (!canReadMaintenance("arrange") || task.revision !== revision || task.providerId !== entry.providerId || task.providerName !== entry.providerName || task.task !== entry.task)
        throw new Error("请重新核对原委托");
      this.setData({ busy: false, preview: [task.providerName, task.providerId, task.task].join(" · ") });
    } catch (error) { this.fail(error, generation); }
  },
  async submit() {
    const generation = this.generation, view = this.original, { pending, blocked } = this.data;
    if (!this.current() || !view || this.data.busy || blocked) return;
    this.setData({ busy: true, error: "", result: "", preview: "" });
    try {
      const reason = this.data.reason.trim(), entry = pending ? undefined : this.entry();
      if (entry) {
        if (!reason) throw new Error("请填写办理原因");
        if (!await confirmDialog({ title: names[entry.kind], danger: entry.kind === "void",
          content: [this.data.workNo, entry.kind !== "void" && this.data.project >= 0 && this.data.projects[this.data.project + 1], details(entry),
            entry.kind !== "void" && entry.fileIds.length > 0 && entry.fileIds.length + " 份工单附件", reason,
            "本次只更改工单关联，库存和成本以原凭证为准。"].filter(Boolean).join("\n") })) {
          if (this.current(generation)) this.setData({ busy: false });
          return;
        }
      }
      if (!this.current(generation) || view !== this.original) return;
      const receipt = await handleMaterial(() => this.current(generation), this.id, this.location, entry ? {
        entry, reason, workOrderId: this.id, workOrderUpdatedAt: view.workOrderUpdatedAt, expectedRevision: view.revision,
        confirmed: true, operationId: newKey("work-material") } : pending);
      if (!this.current(generation)) return;
      await this.load(0, (receipt.status === "committed" ? "已登记，修订 " + receipt.revision : "未登记，" + receipt.message) + " · " + receipt.operationId);
    } catch (error) { this.fail(error, generation); }
  }
});
