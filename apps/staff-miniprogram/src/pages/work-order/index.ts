import type { RentalWorkOrder, RentalWorkOrderHistoryEntry } from "@rental-os/shared";
import { listItemGroups } from "../../api/context";
import { getAsset } from "../../api/assets";
import { getOrder } from "../../api/orders";
import { assignWorkOrder, getWorkOrder, reviewWorkOrder, startWorkOrder, submitWorkOrder, workOrderHistory } from "../../api/workOrders";
import { canReadMaintenance } from "../../api/preventive";
import { contextEvents, inCurrentLocation, loadContext, terms } from "../../core/context";
import { ApiError } from "../../core/http";
import { assetPageScopeKey } from "../asset-ledger/exit-operation";
import { describeError } from "../../core/errors";
import { resolveImage } from "../../core/images";
import { workOrderStatusLabel, workOrderStatusTone, workOrderTypeLabel } from "../../core/labels";
import { uploadStaffImage, staffUploadDownloadUrl } from "../../api/uploads";
import { blockedState, errorState, handleCommonViewAction, loadingState, readyState, type ViewState } from "../../core/page";
import { itemGroupCover, maskPhone } from "../../core/presenters";
import { can, currentSession, isSignedIn, sessionEvents } from "../../core/session";
import { themeBehavior } from "../../core/theme-behavior";
import { formatBusinessDateTime } from "../../core/time";
import { ROUTES, buildUrl, confirmDialog, navigate, promptDialog, relaunch, toast } from "../../core/ui";

interface WorkOrderData {
  view: ViewState;
  workNo: string;
  type: string;
  assetLabel: string;
  serialLabel: string;
  status: string;
  tone: string;
  createdAt: string;
  orderId: string;
  orderNo: string;
  customerName: string;
  customerPhone: string;
  reason: string;
  result: string;
  assignee: string;
  itemGroupId: string;
  itemName: string;
  assetNo: string;
  assetSerialNo: string;
  imagePath: string;
  photos: { id: string; path: string }[];
  evidenceToUpload: { id: string; path: string; size: number; fileName: string; mimeType: string; assetId?: string }[];
  locationId: string;
  locationName: string;
  quantity: number;
  progressStep: number;
  showProgress: boolean;
  progressLabels: string[];
  canClaim: boolean;
  canStart: boolean;
  canSubmit: boolean;
  canReview: boolean;
  canPreventive: boolean;
  canMaterials: boolean;
  busy: boolean;
  error: string;
  history: { id: string; action: string; detail: string; createdAt: string }[];
}
const initial = (): WorkOrderData => ({
  view: loadingState(), workNo: "", type: "", assetLabel: "物品", serialLabel: "序列号", status: "", tone: "neutral",
  createdAt: "", orderId: "", orderNo: "", customerName: "", customerPhone: "", reason: "", result: "", assignee: "", itemGroupId: "",
  itemName: "", assetNo: "", assetSerialNo: "", imagePath: "", photos: [],
  evidenceToUpload: [],
  locationId: "", locationName: "", quantity: 0, progressStep: 0, showProgress: true, progressLabels: ["待处理", "处理中", "待验收", "已完成"],
  canClaim: false, canStart: false, canSubmit: false, canReview: false, canPreventive: false, canMaterials: false, busy: false, error: "",
  history: []
});
Page({
  behaviors: [themeBehavior],
  data: { ...initial(), id: "" },
  visible: false, generation: 0, scope: "", choosing: false,
  offSession: undefined as (() => void) | undefined, offContext: undefined as (() => void) | undefined,
  workOrder: undefined as RentalWorkOrder | undefined,
  onLoad(query: Record<string, string>) { this.setData({ id: query.id ?? "" }); },
  onShow() {
    this.visible = true;
    if (!isSignedIn()) { this.withdraw(); relaunch(ROUTES.login); return; }
    if (!this.current()) void this.load();
  },
  onHide() {
    this.visible = false;
    // 原生相册可能临时隐藏页面。期间保留身份监听，回调再核同一份工单。
    if (!this.choosing) this.withdraw();
  },
  onUnload() { this.visible = false; this.withdraw(); },
  withdraw() {
    this.generation++; this.scope = ""; this.workOrder = undefined; this.choosing = false;
    this.offSession?.(); this.offContext?.(); this.offSession = undefined; this.offContext = undefined;
    this.setData(initial());
  },
  current(generation?: number) {
    return (this.visible || this.choosing) && (generation === undefined || generation === this.generation)
      && !!this.scope && this.scope === assetPageScopeKey() && can("rental-core:maintenance:view")
      && !!this.workOrder && this.workOrder.id === this.data.id && inCurrentLocation(this.workOrder.locationId);
  },
  fail(error: unknown, generation: number) {
    if (generation !== this.generation || !this.visible) return;
    if (!this.current() || error instanceof ApiError && (error.status === 403 || error.status === 401)) {
      this.withdraw(); this.setData({ view: errorState(error) });
    } else this.setData({ error: describeError(error).message, busy: false });
  },
  async load() {
    this.withdraw();
    const generation = this.generation;
    if (!can("rental-core:maintenance:view")) { this.setData({ view: blockedState("无工单查看权限", "请联系租户管理员") }); return; }
    if (!this.data.id) { this.setData({ view: blockedState("缺少工单编号", "请从工单列表重新进入") }); return; }
    this.setData({ view: loadingState() });
    try {
      const context = await loadContext();
      if (!this.visible || generation !== this.generation) return;
      const scope = assetPageScopeKey();
      if (!scope || !can("rental-core:maintenance:view")) throw new Error("工单读取范围已变化");
      this.scope = scope;
      const changed = () => {
        if (generation === this.generation && (assetPageScopeKey() !== scope || !can("rental-core:maintenance:view"))) {
          this.withdraw(); this.setData({ view: blockedState("工单范围已变化", "请按当前员工及地点重新读取", "重新读取", "retry") });
        }
      };
      this.offSession = sessionEvents.on(changed); this.offContext = contextEvents.on(changed);
      const workOrder = await getWorkOrder(this.data.id);
      if (!this.visible || generation !== this.generation || scope !== assetPageScopeKey()) return;
      if (!workOrder || workOrder.id !== this.data.id || !inCurrentLocation(workOrder.locationId)) {
        this.setData({ view: blockedState("工单不可用", "工单不存在或不在当前地点范围") }); return;
      }
      this.workOrder = workOrder;
      const [history, groups, linkedOrder, asset] = await Promise.all([
        workOrderHistory(workOrder.id).catch(error => {
          if (error instanceof ApiError && (error.status === 401 || error.status === 403)) throw error;
          return [] as RentalWorkOrderHistoryEntry[];
        }), listItemGroups().catch(() => []),
        workOrder.orderId && can("rental-os:order:view") ? getOrder(workOrder.orderId).catch(() => undefined) : undefined,
        workOrder.assetId && can("rental-core:asset:view", "rental-core:asset:manage") ? getAsset(workOrder.assetId).catch(() => undefined) : undefined
      ]);
      if (!this.current(generation)) return;
      const group = groups.find((row) => row.id === workOrder.itemGroupId);
      const mine = workOrder.assigneeId === currentSession()?.user.id;
      const location = context?.locations.find((row) => row.id === workOrder.locationId);
      const timeZone = location?.timezone ?? "Asia/Shanghai";
      const photoRows = workOrder.attachments.map((path, index) => ({ id: `${index}-${path}`, path: path.startsWith("http") ? path : "" }));
      this.setData({ view: readyState(), workNo: workOrder.workNo, type: workOrderTypeLabel(workOrder.type),
        assetLabel: terms().assetLabel, serialLabel: terms().serialLabel, status: workOrderStatusLabel(workOrder.status),
        tone: workOrderStatusTone(workOrder.status), createdAt: formatBusinessDateTime(workOrder.createdAt, timeZone),
        orderId: linkedOrder ? workOrder.orderId ?? "" : "", orderNo: linkedOrder?.orderNo ?? "", customerName: linkedOrder?.customerName ?? "",
        customerPhone: linkedOrder ? maskPhone(linkedOrder.contactPhone) : "", reason: workOrder.reason, result: workOrder.result ?? "",
        assignee: workOrder.assigneeName ?? "未领取", itemGroupId: workOrder.itemGroupId, itemName: group?.name ?? "",
        assetNo: asset?.assetNo ?? "", assetSerialNo: asset?.serialNo ?? "", imagePath: "", photos: photoRows,
        locationId: workOrder.locationId, locationName: location?.name ?? "—", quantity: workOrder.quantity,
        progressStep: ({ pending: 0, in_progress: 1, pending_review: 2, completed: 3 } as Record<string, number>)[workOrder.status] ?? 0,
        showProgress: workOrder.status !== "rejected" && workOrder.status !== "cancelled",
        canClaim: workOrder.status === "pending" && !workOrder.assigneeId && can("rental-core:maintenance:manage"),
        canStart: workOrder.status === "pending" && mine && can("rental-core:maintenance:manage"),
        canSubmit: workOrder.status === "in_progress" && mine && can("rental-core:maintenance:manage"),
        canReview: workOrder.status === "pending_review" && !workOrder.preventiveReview && can("rental-core:maintenance:review"),
        canMaterials: canReadMaintenance() && !!(workOrder.assetId || workOrder.dispositionId || workOrder.preventiveReview
          && can("rental-core:asset:batch:view", "rental-core:asset:batch:manage")),
        canPreventive: (workOrder.preventiveReview ?? !!workOrder.assetId) && !workOrder.dispositionId && !workOrder.orderId
          && (!!workOrder.assetId || can("rental-core:asset:batch:view", "rental-core:asset:batch:manage")) && canReadMaintenance(),
        history: history.map(row => ({ id: row.id, action: row.action, detail: row.detail, createdAt: formatBusinessDateTime(row.createdAt, timeZone) })) });
      const cover = itemGroupCover(group);
      if (cover) void resolveImage(cover).then(path => { if (path && this.current(generation)) this.setData({ imagePath: path }); }).catch(() => undefined);
      photoRows.forEach((_path, index) => {
        const source = workOrder.attachments[index];
        const resolved = source.startsWith("file_")
          ? staffUploadDownloadUrl(source).then((url) => resolveImage(url))
          : resolveImage(source);
        void resolved.then(path => { if (path && this.current(generation)) this.setData({ ["photos[" + index + "].path"]: path }); }).catch(() => undefined);
      });
    } catch (error) {
      if (generation === this.generation && this.visible) { this.withdraw(); this.setData({ view: errorState(error) }); }
    }
  },
  onResult(event: WechatMiniprogram.Input) {
    if (this.current() && this.data.canSubmit && !this.data.busy) this.setData({ result: String(event.detail.value ?? ""), error: "" });
  },
  onChooseEvidence() {
    if (!this.current() || this.choosing || this.data.busy || !this.data.canSubmit) return;
    const room = Math.max(0, 9 - this.data.evidenceToUpload.length);
    if (!room) return;
    const generation = this.generation;
    this.choosing = true;
    wx.chooseImage({ count: room, sizeType: ["compressed"], sourceType: ["album", "camera"], success: (result) => {
      if (!this.current(generation) || this.data.busy || !this.data.canSubmit) return;
      const additions = result.tempFiles.map((file, index) => {
        const path = file.path;
        const extension = path.split("?")[0]?.split(".").pop()?.toLowerCase() ?? "jpg";
        const mimeType = extension === "png" ? "image/png" : extension === "webp" ? "image/webp" : "image/jpeg";
        return { id: `${Date.now()}-${index}-${file.size}`, path, size: file.size, fileName: `work-order-${Date.now()}-${index}.${extension}`, mimeType };
      });
      this.setData({ evidenceToUpload: [...this.data.evidenceToUpload, ...additions], error: "" });
    }, complete: () => { if (generation === this.generation) this.choosing = false; } });
  },
  onRemoveEvidence(event: WechatMiniprogram.TouchEvent) {
    if (!this.current() || this.data.busy || !this.data.canSubmit) return;
    const index = Number(event.currentTarget.dataset.index);
    if (Number.isInteger(index)) this.setData({ evidenceToUpload: this.data.evidenceToUpload.filter((_item, itemIndex) => itemIndex !== index) });
  },
  async onClaim() {
    if (!this.current() || !this.data.canClaim || this.data.busy) return;
    const generation = this.generation;
    const assigneeId = currentSession()?.user.id;
    if (!assigneeId) return;
    this.setData({ busy: true, error: "" });
    try {
      await assignWorkOrder(this.data.id, { assigneeId });
      if (this.current(generation)) { toast("已领取工单", { icon: "success" }); await this.load(); }
    } catch (error) { this.fail(error, generation); }
  },
  async onStart() {
    if (!this.current() || !this.data.canStart || this.data.busy) return;
    const generation = this.generation;
    this.setData({ busy: true, error: "" });
    try {
      await startWorkOrder(this.data.id);
      if (this.current(generation)) { toast("已开始处理", { icon: "success" }); await this.load(); }
    } catch (error) { this.fail(error, generation); }
  },
  async onSubmit() {
    if (!this.current() || !this.data.canSubmit || this.data.busy || this.choosing) return;
    const generation = this.generation;
    const result = this.data.result.trim();
    if (!result) { this.setData({ error: "请填写处理结果" }); return; }
    this.setData({ busy: true, error: "" });
    try {
      const uploaded = [...this.data.evidenceToUpload];
      for (let index = 0; index < uploaded.length; index += 1) {
        if (uploaded[index].assetId) continue;
        const file = uploaded[index];
        const asset = await uploadStaffImage({ path: file.path, size: file.size, fileName: file.fileName, mimeType: file.mimeType, businessType: "rental_work_order", businessId: this.data.id, uploadScene: "work-order-evidence" });
        if (!this.current(generation)) return;
        uploaded[index] = { ...file, assetId: asset.id };
        this.setData({ evidenceToUpload: uploaded });
      }
      const attachments = [...(this.workOrder?.attachments ?? []), ...uploaded.map((file) => file.assetId).filter((id): id is string => Boolean(id))];
      await submitWorkOrder(this.data.id, { result, attachments });
      if (!this.current(generation)) return;
      this.setData({ evidenceToUpload: [] });
      toast("已提交验收", { icon: "success" });
      await this.load();
    }
    catch (error) { this.fail(error, generation); }
  },
  async onReview(event: WechatMiniprogram.TouchEvent) {
    if (!this.current() || !this.data.canReview || this.data.busy) return;
    const generation = this.generation;
    const decision = String(event.currentTarget.dataset.decision) === "approved" ? "approved" : "rejected";
    let reason: string;
    if (decision === "approved") {
      if (!await confirmDialog({ title: "验收通过", content: "确认处理结果符合要求？" })) return;
      reason = "现场验收通过";
    } else {
      const input = await promptDialog({ title: "驳回工单", placeholder: "请填写驳回原因与返工要求（必填）", confirmText: "驳回", danger: true });
      if (input === undefined || !this.current(generation)) return;
      if (!input) { this.setData({ error: "驳回原因不能为空" }); return; }
      reason = input;
    }
    if (!this.current(generation) || this.data.busy || !can("rental-core:maintenance:review")) return;
    this.setData({ busy: true, error: "" });
    try {
      await reviewWorkOrder(this.data.id, { decision, reason });
      if (this.current(generation)) { toast("已处理", { icon: "success" }); await this.load(); }
    } catch (error) { this.fail(error, generation); }
  },
  onOrder() {
    if (this.current() && !this.data.busy && this.data.orderId && this.data.orderId === this.workOrder?.orderId && can("rental-os:order:view"))
      navigate(buildUrl(ROUTES.order, { id: this.data.orderId }));
  },
  onMaterials() {
    if (this.current() && this.data.canMaterials && !this.data.busy && canReadMaintenance())
      navigate(buildUrl(ROUTES.workMaterials, { id: this.data.id }));
  },
  onPreventive() {
    if (!this.current() || !this.workOrder || this.data.busy || !this.data.canPreventive || !canReadMaintenance()) return;
    navigate(buildUrl(ROUTES.preventive, { workId: this.workOrder.id, locationId: this.workOrder.locationId }));
  },
  onViewAction() { if (!handleCommonViewAction(this.data.view, { redirect: buildUrl(ROUTES.workOrder, { id: this.data.id }) })) void this.load(); }
});
