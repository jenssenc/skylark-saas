/** 当前员工及地点的预防养护。工作台、原资产与原工单复用同一入口，办理中断只保留原操作号。 */
import type { PreventiveDue, PreventiveList, PreventiveVersion, PreventiveView } from "@rental-os/rental-core/clients/staff";
import { canReadMaintenance, handleMaintenance, originalId, pendingMaintenance, planUuid, preventive, type StaffMaintenanceCommand } from "../../api/preventive";
import { contextEvents, currentLocation, inCurrentLocation, loadContext } from "../../core/context";
import { describeError } from "../../core/errors";
import { ApiError } from "../../core/http";
import { newKey } from "../../core/keys";
import { workOrderStatusLabel } from "../../core/labels";
import { can, isSignedIn, sessionEvents } from "../../core/session";
import { themeBehavior } from "../../core/theme-behavior";
import { buildUrl, confirmDialog, navigate, relaunch, ROUTES } from "../../core/ui";
import { assetPageScopeKey } from "../asset-ledger/exit-operation";
import { preventiveArrangementTarget } from "@rental-os/rental-core/clients/staff";
import { decisions, dueText, mayArrange, momentText, phases, planActions, progressText, projectText, versionText } from "./presentation";
import { decisionChoices, mayReview, readWorkBasis, reviewInput, reviewRows, type ReviewRow, type WorkBasis } from "./review";
import { controls, initialFilter, readSchedule, type Schedule } from "./schedule";

const phaseKeys = Object.keys(phases) as PreventiveDue["phase"][];
const phaseChoices = ["全部到期状态", ...phaseKeys.map(code => phases[code])];
const actionNames = { scan: "生成到期待办", arrange: "安排养护工单", review: "逐项验收" };
interface PreventivePageData {
  schedule: boolean;
  controls: typeof controls;
  filter: ReturnType<typeof initialFilter>;
  filtered: boolean;
  incomplete: boolean;
  more: boolean;
  back: boolean;
  items: Schedule["rows"];
  phaseChoices: typeof phaseChoices;
  decisionChoices: typeof decisionChoices;
  phaseIndex: number;
  page: number;
  pages: number;
  loaded: boolean;
  loading: boolean;
  busy: boolean;
  error: string;
  receipt: string;
  location: string;
  locationIndex: number;
  places: string[];
  manualLocation: string;
  directory: boolean;
  after: string;
  next: string;
  pending: string;
  pendingLabel: string;
  blocked: string;
  plan: string;
  active: string;
  projects: { id: string; text: string }[];
  observation: string;
  asset: string;
  canScan: boolean;
  hasPreview: boolean;
  plans: { id: string; title: string; text: string }[];
  rows: { id: string; title: string; text: string; workId: string; arrange: boolean; automatic: boolean;
    automaticText?: string; automaticWorkId?: string }[];
  work: string;
  workId: string;
  canReview: boolean;
  inspectionAllowed: boolean;
  entries: ReviewRow[];
  files: string[];
  reason: string;
}
const initial = (): PreventivePageData => ({
  schedule: false, controls, filter: initialFilter(), filtered: false, incomplete: false, more: false, back: false,
  items: [],
  phaseChoices, decisionChoices, phaseIndex: 0, page: 1, pages: 0, loaded: false, loading: false, busy: false, error: "", receipt: "",
  location: "", locationIndex: 0, places: ["请选择履约地点"], manualLocation: "", directory: false, after: "", next: "",
  pending: "", pendingLabel: "", blocked: "", plan: "", active: "", projects: [], observation: "", asset: "",
  canScan: false, hasPreview: false, plans: [],
  rows: [],
  work: "", workId: "", canReview: false, inspectionAllowed: false, entries: [], files: [], reason: ""
});
function projectList({ plan, basis }: PreventiveVersion) {
  return plan.projects.map(project => ({ id: project.id, text: projectText(project, basis.projects.find(row => row.id === project.id)?.conditions ?? [], basis.timeZone) }));
}
Page({
  behaviors: [themeBehavior], data: initial(),
  generation: 0, visible: false, scope: "", locationId: "", phaseIndex: 0, page: 1,
  query: {} as Record<string, string>, sites: [] as string[], view: undefined as PreventiveView | undefined,
  basis: undefined as WorkBasis | undefined, directory: undefined as PreventiveList | undefined,
  schedule: undefined as Schedule | undefined, scheduleScope: "", filter: initialFilter(), cursor: null as Schedule["next"],
  offSession: undefined as (() => void) | undefined, offContext: undefined as (() => void) | undefined,
  onLoad(query: Record<string, string>) { this.query = query; },
  onShow() { this.visible = true; void this.load(); },
  onHide() { this.visible = false; this.withdraw(); },
  onUnload() { this.visible = false; this.withdraw(); },
  withdraw() {
    this.schedule = undefined;
    this.generation++; this.scope = ""; this.locationId = ""; this.view = undefined; this.basis = undefined; this.directory = undefined; this.sites = [];
    this.offSession?.(); this.offContext?.(); this.offSession = undefined; this.offContext = undefined;
    this.setData(initial());
  },
  current(generation?: number) {
    return this.visible && (generation === undefined || generation === this.generation) && !!this.scope && this.scope === assetPageScopeKey() && canReadMaintenance();
  },
  recoverable() {
    try {
      const pending = pendingMaintenance();
      if (pending && (!inCurrentLocation(pending.locationId) || this.locationId && this.locationId !== pending.locationId)) {
        this.setData({ pending: "", pendingLabel: "", blocked: "另有养护操作待核，请回原地点读取原收据。" });
      } else this.setData({ pending: pending?.operationId ?? "", pendingLabel: pending ? actionNames[pending.action] : "", blocked: "" });
    } catch { this.setData({ pending: "", pendingLabel: "", blocked: "无法可靠读取本机原操作，请保留本机记录。" }); }
  },
  fail(error: unknown, generation: number) {
    if (!this.visible || generation !== this.generation) return;
    if (!this.current(generation) || error instanceof ApiError && (error.status === 401 || error.status === 403)) this.withdraw();
    else this.recoverable();
    this.setData({ loading: false, busy: false, error: error instanceof Error && !(error instanceof ApiError) ? error.message : describeError(error).message });
  },
  async load(receipt = "") {
    if (!this.visible || this.data.loading) return;
    this.withdraw();
    if (!isSignedIn()) { relaunch(ROUTES.login); return; }
    const generation = this.generation;
    this.setData({ loading: true });
    try {
      const context = await loadContext();
      if (generation !== this.generation || !this.visible) return;
      const scope = assetPageScopeKey();
      if (!scope || !canReadMaintenance()) throw new Error("缺少养护计划、资产或原工单读取权限");
      this.scope = scope;
      const changed = () => {
        if (!this.current(generation)) { this.withdraw(); this.setData({ error: "员工、经营空间或地点已变化，请按当前范围重读。" }); }
      };
      this.offSession = sessionEvents.on(changed); this.offContext = contextEvents.on(changed);
      const { planId, workId, assetId, after, revision } = this.query;
      const location = currentLocation();
      const site = this.query.locationId || location?.id || "";
      if (site && (!originalId.test(site) || !inCurrentLocation(site)) || assetId && !originalId.test(assetId) || planId && workId)
        throw new Error("请核对原地点与对象");
      this.locationId = site;
      this.sites = context.locations.filter(row => inCurrentLocation(row.id)).map(row => row.id);
      const places = ["请选择履约地点", ...this.sites.map(id => {
        const row = context.locations.find(item => item.id === id)!;
        return row.name + " · " + row.code;
      })];
      const locationIndex = this.sites.indexOf(site) + 1;
      this.setData({ location: locationIndex ? places[locationIndex] : site,
        locationIndex, places, asset: assetId || "", manualLocation: site, receipt });
      this.recoverable();
      if (workId !== undefined) {
        if (!originalId.test(workId)) throw new Error("请从原工单重新进入");
        const basis = await readWorkBasis(workId, () => this.current(generation));
        if (!this.current(generation)) return;
        if (site && site !== basis.work.locationId || assetId && basis.work.assetId !== assetId) throw new Error("原工单与地点或资产不符");
        this.locationId = basis.work.locationId;
        this.basis = basis; this.recoverable();
        const { work, projects, view } = basis, zone = projects[0].zone;
        const review = mayReview(basis) && canReadMaintenance("review");
        this.setData({ workId, work: [work.workNo + " · " + workOrderStatusLabel(work.status), "地点 " + work.locationId + " · " + zone,
          ...(view.lotProgress ? ["批次 " + view.lotProgress.lotId, "工单数量 " + work.quantity + " " + view.lotProgress.unit,
            progressText(view.lotProgress)] : ["单件 " + work.assetId]), "负责人 " + (work.assigneeName || work.assigneeId || "未指派"),
          ...(work.startedAt ? ["开始 " + momentText(work.startedAt, zone)] : []), ...(work.submittedAt ? ["提交 " + momentText(work.submittedAt, zone)] : []),
          ...(work.result ? ["处理结果 " + work.result] : []), ...(view.controlId ? ["原管控 " + view.controlId] : []),
          ...(view.deferral ? ["延期原因 " + view.deferral.reason, "管控开始 " + momentText(view.deferral.startAt, zone),
            "最晚开始 " + momentText(view.deferral.latestStartAt, zone),
            "原预计结束 " + (view.deferral.plannedEndAt ? momentText(view.deferral.plannedEndAt, zone) : "未设置"),
            "管控 " + view.deferral.typeCode + " · 修订 " + view.deferral.typeRevision + " · 验收后另行解除"] : []),
          ...(work.status === "pending_review" && !review ? ["当前仅可核对原件。须由非处理人持本次提交依据及验收权限办理。"] : [])].join("\n"),
          canReview: review, inspectionAllowed: can("rental-os:order:view"), entries: reviewRows(basis), files: ["请选择原工单附件", ...work.attachments] });
      } else if (planId !== undefined) {
        const version = revision === undefined ? undefined : Number(revision);
        if (!planUuid.test(planId) || version !== undefined && (!Number.isSafeInteger(version) || version < 1)) throw new Error("养护计划编号或修订无效");
        const view = await preventive.detail(planId, version);
        if (!this.current(generation)) return;
        const { latest, active, preview } = view;
        if (latest.planId !== planId || site && latest.plan.locationId !== site || !inCurrentLocation(latest.plan.locationId)
          || version !== undefined && version !== latest.revision || active && (active.action !== "activate" || active.planId !== planId
            || active.plan.locationId !== latest.plan.locationId) || version === undefined && !!active !== !!preview
          || preview && (preview.planId !== planId || preview.revision !== active?.revision || preview.rows.some(row => row.target.locationId !== latest.plan.locationId)
            || new Set(preview.rows.map(row => row.cycleId)).size !== preview.rows.length)) throw new Error("原计划、修订或地点已变化，请重新读取");
        this.locationId = latest.plan.locationId;
        this.view = view; this.recoverable();
        const visibleVersion = version ? latest : active ?? latest;
        this.setData({ plan: versionText(latest), active: version ? "历史修订仅供追溯" : active && active.revision !== latest.revision ? versionText(active) : "",
          projects: projectList(visibleVersion), hasPreview: !!preview, canScan: !version && !!active && !!preview && canReadMaintenance("scan"),
          observation: preview ? ["核对时点 " + momentText(preview.observedAt, preview.basis.timeZone) + " · " + preview.basis.timeZone,
            "适用对象 " + preview.targetCount + " · 缺基线 " + preview.missingBaselineCount, "到期提醒、工单进度和实际阻租分别核对。"].join("\n") : "" });
        this.showRows();
      } else if (this.query.schedule === "1") {
        const scheduleScope = JSON.stringify([scope, site, assetId]);
        if (this.scheduleScope !== scheduleScope) {
          this.cursor = null; this.page = 1; this.filter = initialFilter(); this.scheduleScope = scheduleScope;
        }
        this.setData({ schedule: true, filter: this.filter, back: !!this.cursor });
        const schedule = await readSchedule(site, assetId, this.filter, this.cursor);
        if (!this.current(generation)) return;
        this.schedule = schedule;
        this.showSchedule();
      } else {
        this.setData({ directory: true });
        if (site) {
          if (after && !planUuid.test(after)) throw new Error("计划目录页码无效");
          const list = await preventive.list({ locationId: site, ...(after && { after }) });
          if (!this.current(generation)) return;
          if (list.rows.some(row => row.locationId !== site || !planUuid.test(row.planId))
            || new Set(list.rows.map(row => row.planId)).size !== list.rows.length
            || list.nextAfter && (!planUuid.test(list.nextAfter) || list.nextAfter === after)) throw new Error("原目录与当前地点不符");
          this.directory = list;
          this.setData({ plans: list.rows.map(row => ({ id: row.planId, title: row.name,
            text: [row.planId, "最新修订 " + row.revision + " · " + planActions[row.action],
              row.activeRevision ? "生效版 " + row.activeRevision : "尚无生效版", row.recordedAt].join("\n") })), after: after ?? "", next: list.nextAfter ?? "" });
        }
      }
      this.setData({ loaded: true, loading: false });
    } catch (error) { this.fail(error, generation); }
  },
  showRows() {
    if (!this.current()) return;
    const preview = this.view?.preview, active = this.view?.active;
    if (!preview || !active) return;
    const filter = phaseKeys[this.phaseIndex - 1];
    const rows = preview.rows.filter(row => (!filter || (row.portions?.length ? row.portions : [row]).some(part => part.phase === filter))
      && (!this.query.assetId || row.target.kind === "asset" && row.target.id === this.query.assetId));
    const pages = Math.ceil(rows.length / 10);
    this.page = Math.max(1, Math.min(pages, this.page));
    this.setData({ phaseIndex: this.phaseIndex, page: this.page, pages, rows: rows.slice((this.page - 1) * 10, this.page * 10).map(row => ({
      id: row.cycleId, workId: row.workOrderId ?? "", automatic: !!row.automaticOperationId,
      title: [row.target.label + " × " + row.target.quantity + " " + row.target.unit,
        active.plan.projects.find(item => item.id === row.projectId)?.name ?? row.projectId, phases[row.phase]].join(" · "),
      text: dueText(row, preview.basis.timeZone), arrange: canReadMaintenance("arrange") && mayArrange(row)
    })) });
  },
  onReload() { if (!this.data.busy) void this.load(); },
  onSchedule() {
    if (!this.current() || !this.locationId || this.data.busy || this.data.loading) return;
    navigate(buildUrl(ROUTES.preventive, { locationId: this.locationId, assetId: this.query.assetId, schedule: "1" }));
  },
  showSchedule() {
    if (!this.current() || !this.schedule) return;
    const { rows, incomplete, next } = this.schedule;
    const pages = Math.ceil(rows.length / 10);
    this.page = Math.max(1, Math.min(this.page, pages));
    this.setData({ items: rows.slice((this.page - 1) * 10, this.page * 10), incomplete, more: !!next, pages, page: this.page });
  },
  onFilter(event: WechatMiniprogram.PickerChange | WechatMiniprogram.Input) {
    if (!this.current() || this.data.loading || !this.data.schedule || this.data.busy) return;
    const key = String(event.currentTarget.dataset.field);
    const value = String(event.detail.value).trim();
    const spec = controls.find(item => item.field === key);
    if (spec && spec.choices[Number(value)]) this.filter[spec.field] = Number(value);
    else if (key === "from" || key === "to" || key === "categoryCode") this.filter[key] = value;
    else return;
    this.schedule = undefined; this.cursor = null; this.page = 1;
    this.setData({ filter: this.filter, items: [], filtered: true, incomplete: false, error: "", pages: 0, more: false, back: false });
  },
  onReadSchedule(event: WechatMiniprogram.TouchEvent) {
    if (!this.current() || this.data.busy || this.data.loading || !this.data.schedule) return;
    const action = event.currentTarget.dataset.action;
    if (action === "next" && !this.schedule?.next) return;
    if (action === "reset") this.filter = initialFilter();
    this.cursor = action === "next" ? this.schedule!.next : null;
    this.page = 1; void this.load();
  },
  onScheduleLink(event: WechatMiniprogram.TouchEvent) {
    if (!this.current() || !this.schedule || this.data.loading || this.data.busy) return;
    const { cycle, work, action } = event.currentTarget.dataset;
    const row = this.data.items.find(item => item.id === cycle);
    if (!row) return;
    const scope = { locationId: this.locationId, assetId: row.assetId || undefined };
    if (work && (row.workId === work || row.origins.includes(work))) navigate(buildUrl(ROUTES.preventive, { ...scope, workId: work }));
    else if (action === "asset" && row.assetId) navigate(buildUrl(ROUTES.asset, { id: row.assetId }));
    else if (action === "plan" || action === "origin") navigate(buildUrl(ROUTES.preventive, { ...scope, planId: row.planId,
      revision: action === "origin" ? row.revision : undefined }));
  },
  async onAutomatic(event: WechatMiniprogram.TouchEvent) {
    const generation = this.generation;
    if (!this.current() || this.data.busy || this.data.loading) return;
    const id = event.currentTarget.dataset.id;
    const row = this.view?.preview?.rows.find(item => item.cycleId === id);
    if (!row?.automaticOperationId || row.target.locationId !== this.locationId || !inCurrentLocation(this.locationId)
      || !this.data.rows.some(item => item.id === id && item.automatic)) return;
    this.setData({ busy: true, error: "", rows: this.data.rows.map(item => item.id === id
      ? { ...item, automaticText: "", automaticWorkId: "" } : item) });
    try {
      const result = await preventive.automaticOriginal(row);
      if (!this.current(generation) || !this.data.rows.some(item => item.id === id)) return;
      const outcome = result.status === "committed" ? "自动创建的原工单 " + result.workOrderId
        : result.status === "rejected" ? "自动建单未通过 · " + result.message : "尚未查到确定结果，请按原号继续核对。";
      const automaticWorkId = result.status === "committed" && originalId.test(result.workOrderId) ? result.workOrderId : "";
      this.setData({ rows: this.data.rows.map(item => item.id === id ? { ...item, automaticText: outcome, automaticWorkId } : item) });
    } catch (error) { this.fail(error, generation); }
    finally { if (this.current(generation)) this.setData({ busy: false }); }
  },
  onLocation(event: WechatMiniprogram.PickerChange) {
    const site = this.sites[Number(event.detail.value) - 1];
    if (!this.current() || !site || this.data.busy || this.data.loading) return;
    this.query.locationId = site; delete this.query.after; void this.load();
  },
  onManual(event: WechatMiniprogram.Input) { this.setData({ manualLocation: String(event.detail.value) }); },
  onSearch() {
    if (!this.current() || !originalId.test(this.data.manualLocation.trim()) || this.data.busy || this.data.loading) return;
    this.query.locationId = this.data.manualLocation.trim(); delete this.query.after; void this.load();
  },
  onDirectoryPage(event: WechatMiniprogram.TouchEvent) {
    if (!this.current() || this.data.busy || this.data.loading || !this.directory) return;
    if (event.currentTarget.dataset.next) this.query.after = this.directory.nextAfter ?? "";
    else delete this.query.after;
    void this.load();
  },
  onOpenPlan(event: WechatMiniprogram.TouchEvent) {
    if (!this.current() || this.data.busy) return;
    const { id, revision } = event.currentTarget.dataset;
    if (revision ? !this.basis?.projects.some(row => row.item.planId === id && row.item.planRevision === Number(revision))
      : !this.directory?.rows.some(row => row.planId === id)) return;
    navigate(buildUrl(ROUTES.preventive, { planId: id, revision, locationId: this.locationId, assetId: this.query.assetId }));
  },
  onPhase(event: WechatMiniprogram.PickerChange) {
    this.phaseIndex = Number(event.detail.value); this.page = 1; this.showRows();
  },
  onPage(event: WechatMiniprogram.TouchEvent) {
    this.page += Number(event.currentTarget.dataset.delta);
    if (this.schedule) this.showSchedule(); else this.showRows();
  },
  onWork(event: WechatMiniprogram.TouchEvent) {
    if (!this.current() || this.data.busy) return;
    const id = event.currentTarget.dataset.id;
    if (this.basis && id === this.basis.work.id) navigate(buildUrl(ROUTES.workOrder, { id }));
    else if (id && this.data.rows.some(row => row.workId === id || row.automaticWorkId === id))
      navigate(buildUrl(ROUTES.preventive, { workId: id, locationId: this.locationId, assetId: this.query.assetId }));
  },
  onReason(event: WechatMiniprogram.Input) { if (!this.data.busy) this.setData({ reason: String(event.detail.value) }); },
  onField(event: WechatMiniprogram.PickerChange | WechatMiniprogram.Input) {
    if (!this.current() || this.data.busy || !this.data.canReview) return;
    const { id, file } = event.currentTarget.dataset;
    const field = String(event.currentTarget.dataset.field);
    const index = this.data.entries.findIndex(item => item.id === id && !item.passed);
    if (index < 0) return;
    const value = String(event.detail.value);
    const entries = this.data.entries.slice(), row = { ...entries[index] };
    if (field === "decision") { row.decision = Number(value); row.quantity = ""; }
    else if (field === "quantity" && row.remaining && row.decision === 1) row.quantity = value;
    else if (field === "file") row.files = row.files.map((item, i) => i === Number(file) ? { ...item, selection: Number(value) } : item);
    else if (field === "day" || field === "clock" || field === "seconds" || field === "description" || field === "inspectionId" || field === "inspectionRevision") row[field] = value;
    entries[index] = row; this.setData({ entries });
  },
  async onPerform(event: WechatMiniprogram.TouchEvent) {
    const generation = this.generation, { action, id } = event.currentTarget.dataset;
    if (!this.current() || this.data.busy || this.data.loading || this.data.blocked || this.data.pending) return;
    this.setData({ busy: true, error: "" });
    try {
      const reason = this.data.reason.trim();
      if (!reason) throw new Error("请填写本次办理原因");
      let input: StaffMaintenanceCommand, content: string;
      if (action === "review" && this.data.canReview && this.basis) {
        input = reviewInput(this.basis, this.data.entries, reason);
        content = [this.basis.work.workNo, ...input.results.map(item => this.basis!.projects.find(row => row.item.cycleId === item.cycleId)!.item.project.name
          + " · " + decisions[item.decision] + (item.quantity ? " " + item.quantity + " " + this.basis!.view.lotProgress!.unit : "")),
          "仅合格项目推进基线。独立限制及管控另行核对。"].join("\n");
      } else if (this.view?.active && this.view.preview && !this.query.revision) {
        const { active, latest } = this.view;
        const shared = { reason, confirmed: true as const, operationId: newKey("maintenance") };
        if (action === "scan" && this.data.canScan) {
          input = { ...shared, action: "scan", planId: active.planId, expectedRevision: latest.revision };
          content = active.plan.name + " · 生效版 " + active.revision + "\n只生成本计划到期待办。工单和阻租另行办理。";
        } else if (action === "arrange" && this.data.rows.some(row => row.id === id && row.arrange)) {
          const row = this.view.preview.rows.find(item => item.cycleId === id);
          if (!row || !row.pendingRevision || !mayArrange(row)) throw new Error("待办已变化，请重新核对");
          const version = active.revision === row.pendingRevision ? active : (await preventive.detail(active.planId, row.pendingRevision)).latest;
          if (!this.current(generation)) return;
          const project = version.plan.projects.find(item => item.id === row.projectId);
          if (!project || version.planId !== active.planId || version.revision !== row.pendingRevision || version.action !== "activate"
            || version.plan.locationId !== this.locationId) throw new Error("请重新核对原待办版本");
          const target = preventiveArrangementTarget(row, version.plan);
          if (!target) throw new Error("待办与原计划不符，请重新核对");
          const cycle = { cycleId: row.cycleId, expectedRevision: row.executionRevision, planId: active.planId, planRevision: version.revision };
          const arrange = { ...shared, action: "arrange" as const, assigneeId: version.plan.assigneeId, control: null, cycles: [cycle] };
          input = target.kind === "lot" ? { ...arrange, lot: target } : { ...arrange, assetId: target.assetId };
          content = [row.target.label + " · " + row.target.id, version.plan.name + " · 修订 " + version.revision, project.name,
            "负责人 " + (version.plan.assigneeId ?? "未指派"), ...(row.lotProgress ? [progressText(row.lotProgress), row.workStatus === "cancelled"
              ? "沿用原周期未验收的隔离余量。" : "仅隔离本期到期数量。"] : ["立即安排本件工单。需要指定阻租管控时请在管理端安排。"])].join("\n");
        } else return;
      } else return;
      if (!canReadMaintenance(input.action) || !await confirmDialog({ title: actionNames[input.action], content, confirmText: "确认办理" }) || !this.current(generation)) return;
      await this.perform(generation, { input, locationId: this.locationId, active: this.view?.active?.revision });
    } catch (error) { this.fail(error, generation); }
    finally { if (generation === this.generation && this.visible) this.setData({ busy: false }); }
  },
  async onRecover() {
    const generation = this.generation;
    if (!this.current() || this.data.busy || this.data.loading || !this.data.pending) return;
    this.setData({ busy: true, error: "" });
    try { await this.perform(generation, { recover: this.data.pending }); }
    catch (error) { this.fail(error, generation); }
    finally { if (generation === this.generation && this.visible) this.setData({ busy: false }); }
  },
  async perform(generation: number, request: Parameters<typeof handleMaintenance>[1]) {
    const result = await handleMaintenance(() => this.current(generation), request);
    if (!this.current(generation)) return;
    if (result.status === "rejected") {
      this.recoverable(); this.setData({ error: result.message, receipt: "原操作已明确拒绝 · " + result.operationId }); return;
    }
    const text = [actionNames[result.action as keyof typeof actionNames], result.operationId,
      "opened" in result ? "生效版 " + result.revision + " · 新增待办 " + result.opened : "原工单 " + result.workOrderId,
      ...("lotProgress" in result && result.lotProgress ? [
        ...(result.acceptedNow !== undefined ? ["本次通过 " + result.acceptedNow + " " + result.lotProgress.unit] : []),
        progressText(result.lotProgress)] : [])].join("\n");
    const origin = "recover" in request ? {} : { locationId: this.locationId, ...(this.query.assetId && { assetId: this.query.assetId }) };
    this.query = "planId" in result ? { ...origin, planId: result.planId } : { ...origin, workId: result.workOrderId };
    await this.load(text);
  }
});
