/** 我的配送与回收。隐藏即撤下任务内容，返回后用当前获派人、地点及路线修订重读。 */
import type { DispatchPage, DispatchRouteDetail } from "@rental-os/rental-core/clients/staff";
import { actionNames, canExecuteDispatch, canReadTask, canVisitSite, dispatch, handleDispatch, isTaskDriver, ownsTask, pendingDispatch,
  routeIdPattern, type TaskReceipt } from "../../api/dispatch";
import { getOrder } from "../../api/orders";
import { contextEvents, currentLocation, inCurrentLocation, loadContext } from "../../core/context";
import { describeError } from "../../core/errors";
import { ApiError } from "../../core/http";
import { can, currentSession, isSignedIn, principalVersion, sessionEvents } from "../../core/session";
import { themeBehavior } from "../../core/theme-behavior";
import { buildUrl, confirmDialog, navigate, relaunch, ROUTES } from "../../core/ui";
import { assetPageScopeKey } from "../asset-ledger/exit-operation";
import { buildTask, editTask, emptyEditor, type HandoverProof } from "./editor";
import { dispatchOrderSites, forgetHandovers, handoverReferences, rememberHandover, verifyHandover, type HandoverReference } from "./handover";
import { presentRoute, states, taskActions, time } from "./presentation";
import { canSignCollection, collectionSignature, finishCollection } from "./signature";
import { followUpMatches, followUpOptions, presentFollowUp } from "./follow-up";

const initial = () => ({ loading: false, busy: false, error: "", blocked: "", pending: "", pendingAction: "", receipt: "",
  places: [] as string[], siteIndex: 0, site: "", rows: [] as { id: string; title: string; facts: string }[],
  activeOnly: true, more: false, page: 1, loaded: false, viewing: false, orderNo: "",
  title: "", purpose: "", facts: "", incidentFacts: "", returnIncidentTitle: "", returnIncidentFacts: "", returnLoadFacts: "", reliefFacts: "",
  missingManifest: false, missingReturnLoad: false, missingReturnIncident: false,
  stops: [] as Array<ReturnType<typeof presentRoute>["stops"][number] & { followUps: ReturnType<typeof followUpOptions> }>,
  followUpView: null as ReturnType<typeof presentFollowUp> | null, followUpNotificationId: "",
  proofWarning: "",
  actions: [] as { value: string; name: string }[], canPickup: false, canReturn: false, editor: emptyEditor(),
  signatureWidth: 280, signatureDrawn: false, signatureId: "", uploadPending: "", incidentIndex: 0 });
type TaskLocation = { scope: string; id: string; site: string; revision: number; proofs: HandoverProof[]; received?: HandoverReference };
type CompletedTask = { scope: string; site: string; routeId: string; revision: number; text: string };
function entryIdentity() {
  const session = currentSession();
  return session ? JSON.stringify([principalVersion(), session.tenant.tenantId, session.currentWorkspaceId, session.user.id]) : "";
}
function receiptText(result: TaskReceipt) {
  const label = actionNames[result.action as keyof typeof actionNames];
  return (result.status === "committed" ? label + "已登记 · 修订 " + result.revision : label + "未通过 · " + result.message)
    + "\n原操作号 " + result.operationId
    + (result.referenceCleanupPending ? "\n原结果已核实，本机提交定位尚未清理。请保留原操作号并继续核对原结果。" : "");
}
function sameRevision(before: DispatchRouteDetail, after: DispatchRouteDetail, site: string) {
  // 计划摘要不能代替冻结物品、原预约与装载依据的逐项复核。变化后须回到重读的清单重新确认。
  return canReadTask(after, site, before.routeId) && before.revision === after.revision && before.planRevision === after.planRevision
    && before.stop === after.stop && before.state === after.state && before.action === after.action
    && JSON.stringify(before.plan) === JSON.stringify(after.plan) && JSON.stringify(before.preview) === JSON.stringify(after.preview)
    && JSON.stringify(before.execution) === JSON.stringify(after.execution) && JSON.stringify(before.relief) === JSON.stringify(after.relief)
    && JSON.stringify(before.returnLoad) === JSON.stringify(after.returnLoad) && JSON.stringify(before.incident) === JSON.stringify(after.incident)
    && JSON.stringify(before.returnIncident) === JSON.stringify(after.returnIncident);
}
Page({
  behaviors: [themeBehavior], data: initial(),
  visible: false, generation: 0, scope: "", selection: undefined as TaskLocation | undefined,
  task: undefined as DispatchRouteDetail | undefined, directory: undefined as DispatchPage | undefined,
  completed: undefined as CompletedTask | undefined,
  sites: [] as string[], selectedSite: "", activeOnly: true, cursors: [] as string[],
  orderFilter: undefined as { id: string; site: string } | undefined,
  entry: undefined as { id: string; site: string; identity: string } | undefined,
  offSession: undefined as (() => void) | undefined, offContext: undefined as (() => void) | undefined,
  canvas: undefined as WechatMiniprogram.CanvasContext | undefined, drawing: false, abort: undefined as (() => void) | undefined,
  onLoad(query: Record<string, string>) {
    const identity = entryIdentity(), id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/;
    if (identity && id.test(query.dispatchOrder ?? "") && id.test(query.dispatchSite ?? ""))
      this.entry = { id: query.dispatchOrder, site: query.dispatchSite, identity };
  },
  onShow() { this.visible = true; void this.load(); },
  onHide() { this.visible = false; this.withdraw(); },
  onUnload() { this.visible = false; this.withdraw(true); },
  withdraw(clear = false) {
    this.generation++;
    this.abort?.(); this.abort = undefined;
    this.offSession?.(); this.offContext?.(); this.offSession = undefined; this.offContext = undefined;
    this.task = undefined; this.directory = undefined; this.completed = undefined; this.sites = []; this.canvas = undefined; this.drawing = false;
    if (clear) { this.scope = ""; this.selection = undefined; this.cursors = []; this.selectedSite = ""; this.orderFilter = undefined; this.entry = undefined; }
    this.setData(initial());
  },
  current(generation?: number) {
    return this.visible && (generation === undefined || generation === this.generation) && !!this.scope
      && this.scope === assetPageScopeKey() && canExecuteDispatch();
  },
  ready() { return this.current() && !this.data.busy && !this.data.loading; },
  recovery() {
    if (!this.current() || !this.selectedSite) return;
    try {
      const ref = pendingDispatch(this.selectedSite);
      if (ref && this.data.editor.action) this.closePendingEditor();
      this.setData({ pending: ref?.operationId ?? "", pendingAction: ref ? actionNames[ref.action] : "", blocked: "" });
    } catch {
      this.closePendingEditor();
      this.setData({ pending: "", pendingAction: "", blocked: "本机原提交定位无法核实，请保留原记录。" });
    }
  },
  closePendingEditor() {
    this.canvas = undefined; this.drawing = false;
    this.setData({ editor: emptyEditor(), signatureDrawn: false, signatureId: "", uploadPending: "" });
  },
  fail(error: unknown, generation: number, notSubmitted = false) {
    if (!this.visible || this.generation !== generation) return;
    const denied = !this.current() || error instanceof ApiError && [401, 403, 404].includes(error.status);
    if (denied) this.withdraw(true);
    else this.recovery();
    const message = error instanceof Error && !(error instanceof ApiError) ? error.message : describeError(error).message;
    this.setData({ busy: false, loading: false, error: (notSubmitted ? "本次调度动作未提交。" : "") + message });
  },
  async load(completed?: CompletedTask) {
    if (!this.visible || this.data.loading) return;
    const original = completed ?? this.completed;
    const retained = original && this.current() && original.scope === this.scope && original.site === this.selectedSite
      && canVisitSite(original.site) && (!this.selection || this.selection.id === original.routeId) ? original : undefined;
    this.withdraw();
    if (!isSignedIn()) { this.withdraw(true); relaunch(ROUTES.login); return; }
    const generation = this.generation;
    this.completed = retained;
    this.setData({ loading: true, receipt: retained?.text ?? "" });
    const changed = () => {
      if (!this.current(generation)) { this.withdraw(true); this.setData({ error: "员工、经营空间或地点已变化，请重新读取任务。" }); }
    };
    // 原收据可在同主体刷新失联时回看，等待上下文期间也须立即响应撤权和换店。
    if (retained) {
      this.offSession = sessionEvents.on(changed); this.offContext = contextEvents.on(changed);
    }
    try {
      const context = await loadContext();
      if (!this.visible || generation !== this.generation) return;
      const scope = assetPageScopeKey();
      if (!scope || !canExecuteDispatch()) throw new Error("请核对调度查看、执行和原订单读取权限");
      if (scope !== this.scope) {
        this.selection = undefined; this.cursors = []; this.selectedSite = ""; this.orderFilter = undefined; this.activeOnly = true;
        this.completed = undefined; this.setData({ receipt: "" });
      }
      this.scope = scope;
      this.offSession?.(); this.offContext?.();
      this.offSession = sessionEvents.on(changed); this.offContext = contextEvents.on(changed);
      const entry = this.entry;
      if (entry) {
        this.entry = undefined;
        if (entry.identity !== entryIdentity() || !canVisitSite(entry.site))
          throw new Error("原订单入口与当前人员或地点不符，请从原订单重新进入");
        this.orderFilter = { id: entry.id, site: entry.site };
        this.selectedSite = entry.site; this.activeOnly = false; this.cursors = [];
      }
      const locations = context.locations.filter(row => inCurrentLocation(row.id));
      this.sites = locations.map(row => row.id);
      const recoverySite = !this.selectedSite && locations.find(row => {
        try { return !!pendingDispatch(row.id); }
        catch { return false; } // 无法核实的引用仍由原地点遮蔽办理，不能据此猜测任务。
      })?.id;
      const site = this.selectedSite || recoverySite || currentLocation()?.id || (locations.length === 1 ? locations[0].id : "");
      const siteIndex = this.sites.indexOf(site) + 1;
      if (this.completed && this.completed.site !== site) this.completed = undefined;
      this.setData({ places: ["请选择履约地点", ...locations.map(row => row.name + " · " + row.code)], siteIndex,
        site, activeOnly: this.activeOnly, page: this.cursors.length + 1, receipt: this.completed?.text ?? "" });
      if (!site) {
        if (!locations.length) throw new Error("暂无可核对的履约地点，请检查当前地点及读取权限。");
        return;
      }
      if (!siteIndex || !canVisitSite(site)) throw new Error("当前地点不可用，请重新选择");
      this.selectedSite = site;
      this.recovery();
      const filter = this.orderFilter;
      if (filter) {
        const order = await getOrder(filter.id);
        if (!this.current(generation)) return;
        if (filter.site !== site || order.id !== filter.id || !dispatchOrderSites(order).some(item => item.site === site)) {
          this.orderFilter = undefined; this.cursors = []; this.completed = undefined; this.setData({ receipt: "" });
          throw new Error("订单的履约地点已变化，请从原订单重新进入");
        }
        this.setData({ orderNo: order.orderNo });
      }
      const target = this.selection;
      const user = currentSession()!.user;
      if (target && target.scope === scope && target.site === site) {
        this.setData({ viewing: true });
        const route = await dispatch.route({ routeId: target.id });
        if (!this.current(generation)) return;
        if (!canReadTask(route, site, target.id) || filter && !route.plan.stops.some(stop => stop.source.orderId === filter.id)) {
          this.selection = undefined; this.completed = undefined; this.setData({ receipt: "" });
          throw new Error("当前任务已改派或来源、地点已变化，请回到任务清单");
        }
        if (this.completed?.routeId === route.routeId && route.revision < this.completed.revision)
          throw new Error("任务读取版本低于已核原收据，请重新读取最新任务。");
        if (target.revision !== route.revision) { target.proofs = []; delete target.received; }
        target.revision = route.revision;
        this.task = route;
        this.showTask(route, target);
        this.setData({ actions: taskActions(route).map(value => ({ value, name: actionNames[value] })),
          canPickup: can("rental-os:order:pickup"), canReturn: can("rental-os:order:return"), loaded: true });
        return;
      }
      this.selection = undefined;
      const after = this.cursors[this.cursors.length - 1];
      const page = await dispatch.routes({ locationId: site, driverId: user.id, activeOnly: this.activeOnly,
        ...(filter && { orderId: filter.id }), ...(after && { after }) });
      if (!this.current(generation)) return;
      if (!Array.isArray(page.rows) || page.rows.some(item => !routeIdPattern.test(item.routeId) || item.driverId !== user.id && item.offeredDriverId !== user.id
        || !Object.prototype.hasOwnProperty.call(states, item.state)) || page.nextAfter && !routeIdPattern.test(page.nextAfter))
        throw new Error("路线与当前获派人不一致，请重新读取");
      this.directory = page;
      const zone = locations[siteIndex - 1].timezone ?? "";
      this.setData({ loaded: true, more: !!page.nextAfter, rows: page.rows.map(item => ({ id: item.routeId,
        title: states[item.state] + " · 修订 " + item.revision + (item.offeredDriverId === user.id ? " · 待本人接管" : ""),
        facts: ["路线 " + item.routeId, "运力 " + item.capacityId, "计划 " + time(item.plannedStartAt, zone)
          + " 至 " + time(item.plannedEndAt, zone) + (zone ? " · " + zone : ""),
          ...(item.responsibilityStartAt ? ["当前责任开始 " + time(item.responsibilityStartAt, zone)] : [])].join("\n") })) });
    } catch (error) { this.fail(error, generation); }
    finally { if (this.visible && generation === this.generation) this.setData({ loading: false }); }
  },
  showTask(route: DispatchRouteDetail, target: TaskLocation) {
    const view = presentRoute(route);
    const stops = view.stops.map(row => ({ ...row, followUps: isTaskDriver(route) ? followUpOptions(route, row.number) : [] }));
    let saved: HandoverReference[] = [], proofWarning = "";
    try {
      if (!isTaskDriver(route)) { this.setData({ ...view, stops, proofWarning }); return; }
      if (target.received) {
        rememberHandover(route, target.received);
        delete target.received;
      }
      saved = handoverReferences(route);
    } catch {
      proofWarning = "本机无法保留或读取交接定位，请记下本站原操作号并按原单核对。";
    }
    this.setData({ ...view, proofWarning, stops: stops.map(row => {
      const proof = target.proofs.find(item => item.stop === row.number && item.orderId === row.orderId);
      if (proof) return { ...row, pickup: false, receive: false, facts: row.facts + "\n已读取原交接操作号 " + proof.operationKey + "，本站关联以调度核对为准。" };
      if (saved.some(item => item.stop === row.number)) return { ...row, pickup: false, receive: false, recoverable: true };
      return row;
    }) });
  },
  async onReadOriginal(event: WechatMiniprogram.TouchEvent) {
    const { generation, task, selection } = this, stop = Number(event.currentTarget.dataset.stop);
    if (!this.ready() || !task || !selection || this.data.editor.action || this.data.pending || this.data.blocked
      || !this.data.stops[stop - 1]?.recoverable) return;
    this.setData({ busy: true, error: "" });
    try {
      const fresh = await dispatch.route({ routeId: task.routeId });
      if (!this.current(generation)) return;
      if (!sameRevision(task, fresh, selection.site)) { await this.load(); return; }
      const proof = await verifyHandover(fresh, stop);
      if (!this.current(generation) || this.selection !== selection) return;
      selection.proofs = [...selection.proofs.filter(item => item.stop !== stop), proof];
      this.showTask(fresh, selection);
    } catch (error) { this.fail(error, generation); }
    finally { if (this.current(generation)) this.setData({ busy: false }); }
  },
  onReload() { if (!this.data.busy && !this.data.editor.action) void this.load(); },
  onSite(event: WechatMiniprogram.PickerChange) {
    const site = this.sites[Number(event.detail.value) - 1];
    if (!this.ready() || this.data.editor.action || !site || site === this.selectedSite || !canVisitSite(site)) return;
    this.orderFilter = undefined;
    this.selectedSite = site; this.cursors = []; this.selection = undefined; void this.load();
  },
  onClearOrder() {
    if (!this.ready() || this.data.editor.action) return;
    this.orderFilter = undefined; this.cursors = []; this.selection = undefined; void this.load();
  },
  onFilter() {
    if (!this.ready() || this.selection) return;
    this.activeOnly = !this.activeOnly; this.cursors = []; void this.load();
  },
  onPage(event: WechatMiniprogram.TouchEvent) {
    if (!this.ready() || !this.directory || this.selection) return;
    if (event.currentTarget.dataset.more) {
      if (!this.directory.nextAfter || this.cursors.includes(this.directory.nextAfter)) return;
      this.cursors.push(this.directory.nextAfter);
    } else if (this.cursors.length) this.cursors.pop();
    void this.load();
  },
  onOpen(event: WechatMiniprogram.TouchEvent) {
    if (!this.ready()) return;
    const row = this.directory?.rows.find(row => row.routeId === event.currentTarget.dataset.id);
    if (!row) return;
    this.selection = { scope: this.scope, site: this.selectedSite, id: row.routeId, revision: row.revision, proofs: [] };
    void this.load();
  },
  onList() {
    if (!this.ready() || this.data.editor.action) return;
    this.selection = undefined; void this.load();
  },
  onOrder(event: WechatMiniprogram.TouchEvent) {
    const route = this.task, stop = Number(event.currentTarget.dataset.stop);
    const source = route?.plan.stops[stop - 1]?.source;
    if (this.ready() && !this.data.editor.action && route && source && this.selection && canReadTask(route, this.selectedSite, this.selection.id))
      navigate(buildUrl(ROUTES.order, { id: source.orderId, dispatchRoute: route.routeId, dispatchRevision: route.revision, dispatchStop: stop }));
  },
  onFollowUp(event: WechatMiniprogram.TouchEvent) {
    void this.readFollowUp(Number(event.currentTarget.dataset.stop), Number(event.currentTarget.dataset.revision));
  },
  async readFollowUp(stop: number, incidentRevision: number, notificationId?: string) {
    const { task, selection, generation } = this;
    if (!this.ready() || !task || !selection || this.data.editor.action || !ownsTask(task, selection.site, selection.id)
      || !followUpOptions(task, stop).some(row => row.revision === incidentRevision)) return;
    const incident = [task.returnIncident, task.incident].find(row => row?.revision === incidentRevision);
    if (!incident) return;
    if (notificationId && !can("system:integration:manage")) {
      this.setData({ followUpView: null, followUpNotificationId: "", error: "当前原通知读取权限已变化，请重新读取任务。" });
      return;
    }
    if (notificationId && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/.test(notificationId)) {
      this.setData({ error: "原通知号格式不符，请核对已持有的原编号。" });
      return;
    }
    this.setData({ busy: true, error: "", followUpView: null, followUpNotificationId: notificationId ?? "" });
    try {
      const fresh = await dispatch.route({ routeId: task.routeId });
      if (!this.current(generation) || this.task !== task || this.selection !== selection) return;
      if (!sameRevision(task, fresh, selection.site)) { await this.load(); return; }
      const value = await dispatch.followUp({ routeId: task.routeId, revision: task.revision, incidentRevision, stop,
        ...(notificationId && { notificationId }) });
      if (!this.current(generation) || this.task !== task || this.selection !== selection) return;
      if (!followUpMatches(value, fresh, incident, stop, notificationId))
        throw new Error("异常后续原件与本修订不符，请重新读取路线。");
      this.setData({ followUpView: presentFollowUp(value, fresh.preview.timeZone) });
    } catch (error) { this.fail(error, generation); }
    finally { if (this.current(generation)) this.setData({ busy: false }); }
  },
  onFollowUpNotificationInput(event: WechatMiniprogram.Input) {
    const view = this.data.followUpView;
    if (!this.ready() || !view?.canReadNotification || !can("system:integration:manage")) return;
    this.setData({ followUpNotificationId: event.detail.value.trim(), error: "",
      followUpView: { ...view, notification: "原通知号已变化，请重新读取核对。" } });
  },
  onFollowUpNotification() {
    const view = this.data.followUpView, id = this.data.followUpNotificationId;
    if (!view?.canReadNotification || !id) return;
    void this.readFollowUp(view.stop, view.incidentRevision, id);
  },
  onCloseFollowUp() {
    if (this.ready()) this.setData({ followUpView: null, followUpNotificationId: "" });
  },
  onOriginal(event: WechatMiniprogram.TouchEvent) {
    const route = this.task, target = this.selection, stop = Number(event.currentTarget.dataset.stop);
    if (!this.ready() || !route || !target || this.data.editor.action || this.data.pending || this.data.blocked) return;
    const source = route.plan.stops[stop - 1]?.source;
    const row = this.data.stops[stop - 1];
    if (!source || !row || !row.pickup && !row.receive || !ownsTask(route, this.selectedSite, target.id)) return;
    const stage = source.direction === "outbound" ? "pickup" : "return";
    if (!can("rental-os:order:" + stage) || (stage === "pickup" ? route.state !== "in_review" || route.stop !== stop
      : route.state !== "returning" || route.stop <= stop)) return;
    const { orderId } = source, scope = this.scope;
    wx.navigateTo({ url: buildUrl(ROUTES[stage], { id: orderId, dispatchRoute: route.routeId, dispatchRevision: route.revision, dispatchStop: stop }),
      events: { verifiedHandover: (proof: Omit<HandoverReference, "stop">) => {
        if (this.selection !== target || scope !== assetPageScopeKey() || !canVisitSite(target.site) || !proof || proof.orderId !== orderId
          || proof.query?.stage !== stage || !proof.query.operationKey || proof.query.operationKey.length > 191) return;
        target.received = { orderId, stop, query: proof.query };
        target.proofs = [...target.proofs.filter(item => item.stop !== stop), { stage, orderId, stop, operationKey: proof.query.operationKey }];
      } }, fail: () => {
        if (this.current() && this.selection === target) this.setData({ error: "请返回任务清单重开本站，当前无法打开原交接。" });
      } });
  },
  onEdit(event: WechatMiniprogram.TouchEvent) {
    const route = this.task;
    if (!this.ready() || !route || this.data.pending || this.data.blocked || this.data.editor.action) return;
    const action = taskActions(route).find(value => value === event.currentTarget.dataset.action);
    if (!action) return;
    try {
      const editor = editTask(route, action, this.selection?.proofs ?? []);
      if (editor.collection && !canSignCollection()) throw new Error("本站回收须本人具备原现场签字上传权限，请联系调度人员。");
      const generation = this.generation;
      const row = editor.collection ? collectionSignature(route, () => this.current(generation)).read() : undefined;
      const signatureWidth = Math.max(180, wx.getSystemInfoSync().windowWidth - 80);
      this.completed = undefined;
      this.setData({ editor, followUpView: null, followUpNotificationId: "", signatureId: row?.fileId ?? "", uploadPending: row && !row.fileId ? row.uploadKey : "", signatureWidth,
        signatureDrawn: false, error: "", receipt: "", incidentIndex: 0 }, () => {
        if (!this.current(generation) || !this.data.editor.action) return;
        if (editor.collection) this.canvas = wx.createCanvasContext("collectionSignature", this);
        wx.pageScrollTo({ selector: "#task-editor", duration: 0 });
      });
    } catch (error) { this.fail(error, this.generation); }
  },
  onClose() {
    if (!this.ready()) return;
    this.closePendingEditor();
    this.setData({ error: "" });
  },
  onValue(event: WechatMiniprogram.Input | WechatMiniprogram.PickerChange) {
    const { field, index } = event.currentTarget.dataset;
    if (!this.ready() || !this.data.editor.action) return;
    const value = String(event.detail.value);
    if (field === "actual" && this.data.editor.checks[index]) this.setData({ ["editor.checks[" + index + "].actual"]: value });
    else if (field === "original" && this.data.editor.returns[index]) this.setData({ ["editor.returns[" + index + "].reference"]: value });
    else if (["reference", "reason", "contactAttempt", "custody", "positionReference", "date", "time", "seconds"].includes(field))
      this.setData({ ["editor." + field]: value });
  },
  onKind(event: WechatMiniprogram.PickerChange) {
    const index = Number(event.detail.value), row = this.data.editor.incidentChoices[index];
    if (this.ready() && row) this.setData({ incidentIndex: index, "editor.kind": row.value });
  },
  onCheck(event: WechatMiniprogram.SwitchChange) {
    const index = Number(event.currentTarget.dataset.index);
    if (this.ready() && this.data.editor.checks[index]) this.setData({ ["editor.checks[" + index + "].checked"]: !!event.detail.value });
  },
  onResetTime() { if (this.ready()) this.setData({ "editor.date": "", "editor.time": "", "editor.seconds": "" }); },
  onSignStart(event: WechatMiniprogram.TouchEvent) {
    const point = event.touches[0] as unknown as WechatMiniprogram.TouchCanvasDetail | undefined;
    if (!point || !this.ready() || !this.canvas || this.data.signatureId || this.data.uploadPending) return;
    this.drawing = true;
    this.canvas.beginPath(); this.canvas.setStrokeStyle("#202020"); this.canvas.setLineWidth(3);
    this.canvas.setLineCap("round"); this.canvas.setLineJoin("round"); this.canvas.moveTo(point.x, point.y);
  },
  onSignMove(event: WechatMiniprogram.TouchEvent) {
    const point = event.touches[0] as unknown as WechatMiniprogram.TouchCanvasDetail | undefined;
    if (!point || !this.ready() || !this.canvas || !this.drawing) return;
    this.canvas.lineTo(point.x, point.y); this.canvas.stroke(); this.canvas.draw(true);
    if (!this.data.signatureDrawn) this.setData({ signatureDrawn: true });
  },
  onSignEnd() { this.drawing = false; },
  onClearSign() {
    if (!this.ready() || !this.canvas || this.data.uploadPending || this.data.signatureId) return;
    this.canvas.clearRect(0, 0, this.data.signatureWidth, 160); this.canvas.draw(); this.setData({ signatureDrawn: false });
  },
  async onUpload() {
    const { task: route, generation } = this;
    if (!this.ready() || !route || !this.data.editor.collection || this.data.signatureId || this.data.pending) return;
    this.setData({ busy: true, error: "" });
    const current = () => this.current(generation) && this.task === route;
    try {
      const reader = collectionSignature(route, current);
      const saved = reader.read();
      if (!saved && !this.data.signatureDrawn) throw new Error("请先请客户完成现场签字");
      if (!saved) {
        const file = await new Promise<string>((resolve, reject) => wx.canvasToTempFilePath({ canvasId: "collectionSignature", fileType: "png",
          width: this.data.signatureWidth, height: 160, destWidth: this.data.signatureWidth, destHeight: 160,
          success: row => resolve(row.tempFilePath), fail: () => reject(new Error("无法导出签字，请重签")) }, this));
        if (!current()) return;
        const fresh = await dispatch.route({ routeId: route.routeId });
        if (!current()) return;
        if (!sameRevision(route, fresh, this.selectedSite)) { this.withdraw(true); this.setData({ error: "站点已变化，请重新读取" }); return; }
        await reader.upload(file, stop => { this.abort = stop ?? undefined; });
      } else if (!saved.fileId) await reader.recover();
    } catch (error) { this.fail(error, generation); }
    finally {
      if (current()) {
        try {
          const row = collectionSignature(route, current).read();
          this.setData({ busy: false, signatureId: row?.fileId ?? "", uploadPending: row && !row.fileId ? row.uploadKey : "" });
        } catch (error) { this.fail(error, generation); }
      }
    }
  },
  async onSubmit() {
    const { task: route, generation, selectedSite } = this;
    if (!this.ready() || this.data.pending || this.data.blocked || !route || !this.data.editor.action) return;
    const current = () => this.current(generation) && this.task === route;
    let handedOff = false;
    this.setData({ busy: true, error: "" });
    try {
      const editor = this.data.editor;
      const signature = editor.collection ? collectionSignature(route, current).read() : undefined;
      const original = buildTask(route, editor, signature);
      const confirmed = await confirmDialog({ title: editor.title, confirmText: "确认登记", danger: original.action === "incident" || original.action === "decline" || original.action === "relief_decline",
        content: ["路线 " + route.routeId + " · 修订 " + route.revision, time(original.occurredAt, route.preview.timeZone),
          ...(original.action === "relief_accept" ? ["原救援安排号 " + original.offerOperationId,
            "原故障位置依据 " + original.positionReference, "接管凭证 " + original.reference,
            ...editor.checks.map(row => row.title)] : []),
          ...(editor.orderId ? ["原订单 " + editor.orderId] : []), original.reason].join("\n") });
      if (!current() || !confirmed) return;
      const updated = await dispatch.route({ routeId: route.routeId });
      if (!current()) return;
      if (!sameRevision(route, updated, selectedSite)) {
        this.withdraw(true); this.setData({ error: "任务已变化，请重新读取原路线后办理。" }); return;
      }
      handedOff = true;
      const result = await handleDispatch(selectedSite, current, { command: original });
      if (current()) await this.finish(result, route.revision, route.routeId);
    } catch (error) { this.fail(error, generation, !handedOff); }
    finally { if (current()) { this.setData({ busy: false }); this.recovery(); } }
  },
  async onRecover() {
    const { generation, selectedSite } = this;
    if (!this.ready() || !this.data.pending) return;
    this.setData({ busy: true, error: "" });
    try {
      const ref = pendingDispatch(selectedSite);
      if (!ref || ref.operationId !== this.data.pending) throw new Error("请重新读取原操作");
      const result = await handleDispatch(selectedSite, () => this.current(generation), { recover: ref.operationId });
      if (this.current(generation)) await this.finish(result, ref.expectedRevision, ref.routeId);
    } catch (error) { this.fail(error, generation); }
    finally { if (this.current(generation)) { this.setData({ busy: false }); this.recovery(); } }
  },
  async finish(result: TaskReceipt, revision: number, id: string) {
    let cleanupWarning = "";
    try {
      if (result.action === "handover") finishCollection(this.selectedSite, id, revision, result.operationId);
      if (result.status === "committed") forgetHandovers(this.selectedSite, id, revision);
    } catch {
      // 原收据已明确，定位清理失败仍须显示原结果，不能让用户误以为本次未办理。
      cleanupWarning = "本机交接定位尚未清理，原结果已核实。请保留原操作号，后续办理以最新任务修订为准。";
    }
    if (result.status === "committed" && result.action === "relief_decline") this.selection = undefined;
    else if (result.status === "committed" || this.selection?.id !== id) {
      if (this.orderFilter && this.selection?.id !== id) { this.orderFilter = undefined; this.cursors = []; }
      this.selection = { scope: this.scope, site: this.selectedSite, id,
        revision: result.status === "committed" ? result.revision : revision, proofs: [] };
    }
    await this.load({ scope: this.scope, site: this.selectedSite, routeId: id,
      revision: result.status === "committed" ? result.revision : revision,
      text: [receiptText(result), "路线 " + id, cleanupWarning].filter(Boolean).join("\n") });
  }
});
