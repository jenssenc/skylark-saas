import type { RentalAsset, RentalAssetStatus, RentalAssetStatusHistory, RentalOrder } from "@rental-os/shared";
import { assetStatusHistory, listAssets, saveAsset } from "../../api/assets";
import { itemGroupImagePath, listItemGroups } from "../../api/context";
import { listOrders } from "../../api/orders";
import { canReadMaintenance } from "../../api/preventive";
import { categoryIcon, contextEvents, inCurrentLocation, loadContext, terms } from "../../core/context";
import { describeError } from "../../core/errors";
import { resolveImage } from "../../core/images";
import { assetStatusLabel, assetStatusTone, orderStatusLabel, orderStatusTone } from "../../core/labels";
import { blockedState, errorState, handleCommonViewAction, loadingState, readyState, type ViewState } from "../../core/page";
import { can, currentSession, isSignedIn, sessionEvents } from "../../core/session";
import { themeBehavior } from "../../core/theme-behavior";
import { formatBusinessDate, formatBusinessDateTime } from "../../core/time";
import { ROUTES, buildUrl, confirmDialog, copyText, navigate, relaunch, toast } from "../../core/ui";
import { assetPageScopeKey, canViewExits } from "../asset-ledger/exit-operation";
import { canReadPeriod, canReadTime } from "../asset-ledger/accounting-record";

/** 属性值展示：布尔转“是/否”，数值带上品类声明的单位；空值由调用方过滤掉。 */
function attrText(field: { type: string; unit?: string }, raw: unknown): string {
  if (raw === undefined || raw === null || raw === "") return "";
  if (field.type === "boolean") return raw ? "是" : "否";
  const text = String(raw).trim();
  if (!text) return "";
  return field.unit ? `${text} ${field.unit}` : text;
}

Page({
  behaviors: [themeBehavior],
  data: {
    view: loadingState() as ViewState,
    id: "",
    screenPad: "screen--flat",
    title: "",
    categoryName: "",
    status: "",
    tone: "neutral",
    images: [] as string[],
    imageCount: 0,
    imageLabel: "",
    albumLoop: false,
    placeholderIcon: "box",
    assetLabel: "物品",
    identifierLabel: "编号",
    statusBusy: false,
    serialLabel: "序列号",
    fulfillmentLabel: "",
    itemGroupLabel: "",
    assetNo: "",
    serialNo: "",
    locationName: "",
    entryTime: "",
    fields: [] as Array<{ label: string; value: string }>,
    modelFields: [] as Array<{ label: string; value: string }>,
    modelOpen: false,
    modelIcon: "chevron-right",
    orders: [] as Array<{ id: string; no: string; status: string; tone: string; customer: string; period: string }>,
    ordersMore: false,
    history: [] as Array<{ id: string; action: string; detail: string; date: string }>,
    canManage: false,
    canLedger: false,
    canExit: false,
    canPreventive: false,
    canAccounting: false,
    canWorkOrders: false,
    canScan: false,
    statusTarget: "",
    statusActionLabel: "",
    showBottomBar: false
  },
  asset: undefined as RentalAsset | undefined,
  version: 0,
  visible: false,
  currentAsset: () => false as boolean,
  offSession: undefined as (() => void) | undefined,
  offLocation: undefined as (() => void) | undefined,
  onLoad(query: Record<string, string>) { this.setData({ id: query.id ?? "" }); },
  onShow() { if (!isSignedIn()) { relaunch(ROUTES.login); return; } this.visible = true; void this.load(); },
  onHide() { this.visible = false; this.withdraw(loadingState()); },
  onUnload() { this.visible = false; this.version++; this.asset = undefined; this.offSession?.(); this.offLocation?.(); },
  withdraw(view: ViewState) {
    this.version++;
    this.offSession?.(); this.offLocation?.();
    this.currentAsset = () => false;
    this.asset = undefined;
    this.setData({ view, title: "", categoryName: "", status: "", tone: "neutral", assetNo: "", serialNo: "", locationName: "", entryTime: "",
      images: [], imageCount: 0, imageLabel: "", albumLoop: false, fields: [], modelFields: [], orders: [], ordersMore: false, history: [],
      canManage: false, canLedger: false, canExit: false, canAccounting: false, canWorkOrders: false, canPreventive: false, canScan: false, statusBusy: false,
      statusTarget: "", statusActionLabel: "", showBottomBar: false });
  },
  async load(force = false) {
    if (!this.visible) return;
    if (!this.data.id) { this.setData({ view: blockedState("缺少编号", "请从列表重新进入") }); return; }
    this.withdraw(loadingState());
    const attempt = this.version, id = this.data.id;
    try {
      const context = await loadContext(force);
      if (!this.visible || attempt !== this.version) return;
      const session = currentSession(), scope = assetPageScopeKey();
      const current = () => this.visible && attempt === this.version && id === this.data.id && isSignedIn()
        && !!scope && scope === assetPageScopeKey() && can("rental-core:asset:view", "rental-core:asset:manage");
      if (!current()) { this.withdraw(blockedState("当前范围无法读取资产", "请核对身份、空间和资产权限。", "重新读取", "retry")); return; }
      const changed = () => {
        if (!current()) this.withdraw(blockedState("本人、权限或地点已变化", "请按当前范围重新核对。", "重新读取", "retry"));
      };
      this.offSession = sessionEvents.on(changed);
      this.offLocation = contextEvents.on(changed);
      const asset = (await listAssets(true)).find(row => row.id === id);
      if (!current()) return;
      if (!asset || asset.tenantId !== session?.tenant.tenantId || !inCurrentLocation(asset.locationId)) {
        this.withdraw(blockedState("未找到记录", "该记录不在当前经营空间或地点范围，或已被移除。", "重新读取", "retry")); return;
      }
      this.asset = asset;
      const active = () => current() && this.asset === asset && inCurrentLocation(asset.locationId);
      this.currentAsset = active;
      const [history, orders, groups] = await Promise.all([
        assetStatusHistory(asset.id).catch(() => [] as RentalAssetStatusHistory[]),
        can("rental-os:order:view") ? listOrders().catch(() => [] as RentalOrder[]) : Promise.resolve([] as RentalOrder[]),
        listItemGroups().catch(() => [])
      ]);
      if (!active()) return;
      const t = terms();
      const group = groups.find((row) => row.id === asset.itemGroupId);
      const timeZone = context.locations.find((row) => row.id === asset.locationId)?.timezone ?? "Asia/Shanghai";
      // 资产字段动态渲染：scope=asset 直接落在资产上；scope=item_group 是型号参数，读型号主档属性。
      const fields = context.assetFields.filter((f) => f.scope === "asset" && f.code !== "serialNo").map((f) => ({ label: f.label, value: attrText(f, asset.attributes[f.code]) })).filter((row) => row.value);
      const modelFields = context.assetFields.filter((f) => f.scope === "item_group").map((f) => ({ label: f.label, value: attrText(f, group?.attributes[f.code]) })).filter((row) => row.value);
      const matched = orders.filter((order) => order.allocations.some((a) => a.assetId === asset.id));
      const statusValue: string = asset.status;
      const canManage = !asset.exit && can("rental-core:asset:manage");
      // 状态切换只开放非租用中的安全流转（占用中的资产必须走订单取还，不在此手工翻转）。
      let statusTarget = "";
      let statusActionLabel = "";
      if (canManage && !asset.exit && !asset.transfer) {
        if (statusValue === "available") { statusTarget = "maintenance"; statusActionLabel = "转为维护"; }
        else if (statusValue === "maintenance" || statusValue === "disabled" || statusValue === "inspection") { statusTarget = "available"; statusActionLabel = "转为闲置"; }
      }
      const canScan = can("rental-os:order:pickup", "rental-os:order:operate");
      this.setData({
        view: readyState(),
        screenPad: statusTarget || canScan ? "" : "screen--flat",
        title: asset.itemGroupName,
        categoryName: context.categoryName,
        status: asset.exit ? "已退出" : assetStatusLabel(asset.status),
        tone: assetStatusTone(asset.status),
        images: [], imageCount: 0, imageLabel: "", albumLoop: false, placeholderIcon: categoryIcon(context.categoryCode),
        assetLabel: t.assetLabel, identifierLabel: t.identifierLabel, serialLabel: asset.exit?.serialArchived ? "签退时序列号" : t.serialLabel,
        fulfillmentLabel: t.fulfillmentLabel, itemGroupLabel: t.itemGroupLabel,
        assetNo: asset.assetNo, serialNo: asset.serialNo ?? "", locationName: asset.locationName, entryTime: formatBusinessDateTime(asset.createdAt, timeZone),
        fields, modelFields, modelOpen: false, modelIcon: "chevron-right",
        orders: matched.slice(0, 5).map((order) => ({ id: order.id, no: order.orderNo, status: orderStatusLabel(order.status), tone: orderStatusTone(order.status), customer: order.customerName, period: `${formatBusinessDate(order.startAt, timeZone)} ~ ${formatBusinessDate(order.effectiveEndAt ?? order.endAt, timeZone)}` })),
        ordersMore: matched.length > 5,
        history: history.slice(0, 6).map((row) => ({ id: row.id, action: `${assetStatusLabel(row.fromStatus ?? "")} → ${assetStatusLabel(row.toStatus)}`, detail: row.reason, date: formatBusinessDateTime(row.createdAt, timeZone) })),
        canManage, canLedger: can("rental-core:asset:view", "rental-core:asset:manage"), canExit: canViewExits("asset"),
        canPreventive: canReadMaintenance(),
        canAccounting: canReadPeriod("asset") || canReadTime("asset"),
        canWorkOrders: can("rental-core:maintenance:view"), canScan,
        statusTarget, statusActionLabel, showBottomBar: Boolean(statusTarget) || canScan
      });
      // 相册：资产本身无独立图，取型号(itemGroup)的多图逐张解析；无图退化为品类图标占位。
      const sources = (group?.images ?? []).map((img) => img.url || itemGroupImagePath(group!.id, img.id));
      if (sources.length) {
        const paths = await Promise.all(sources.map((src) => resolveImage(src).catch(() => "")));
        const images = paths.filter((path) => Boolean(path));
        if (active()) this.setData({ images, imageCount: images.length, imageLabel: images.length > 1 ? `1/${images.length}` : "", albumLoop: images.length > 1 });
      }
    } catch (error) { if (attempt === this.version && this.visible) this.withdraw(errorState(error)); }
  },
  onSwiperChange(event: WechatMiniprogram.SwiperChange) {
    const current = Number(event.detail.current) || 0;
    this.setData({ imageLabel: this.data.imageCount > 1 ? `${current + 1}/${this.data.imageCount}` : "" });
  },
  onToggleModel() { const open = !this.data.modelOpen; this.setData({ modelOpen: open, modelIcon: open ? "chevron-down" : "chevron-right" }); },
  onCopy() { if (this.currentAsset() && this.data.assetNo) copyText(this.data.assetNo); },
  onEdit() { if (this.currentAsset() && this.asset && !this.asset.exit && can("rental-core:asset:manage")) navigate(buildUrl(ROUTES.assetNew, { id: this.data.id })); },
  onLedger() { if (this.currentAsset() && this.asset) navigate(buildUrl(ROUTES.assetLedger, { itemGroupId: this.asset.itemGroupId, assetId: this.asset.id })); },
  onExit() {
    if (this.currentAsset() && this.asset && canViewExits("asset"))
      navigate(buildUrl(ROUTES.assetLedger, { itemGroupId: this.asset.itemGroupId, assetId: this.asset.id, tab: "exits" }));
  },
  onAccounting() {
    if (this.currentAsset() && this.asset && (canReadPeriod("asset") || canReadTime("asset")))
      navigate(buildUrl(ROUTES.assetLedger, { itemGroupId: this.asset.itemGroupId, assetId: this.asset.id, tab: "accounting" }));
  },
  onWorkOrders() { if (this.currentAsset() && can("rental-core:maintenance:view")) navigate(ROUTES.workOrders); },
  onPreventive() {
    if (this.currentAsset() && this.asset && canReadMaintenance())
      navigate(buildUrl(ROUTES.preventive, { assetId: this.asset.id, locationId: this.asset.locationId }));
  },
  onScan() { if (this.currentAsset() && this.data.canScan) navigate(ROUTES.scanner); },
  onOrder(event: WechatMiniprogram.TouchEvent) {
    const id = String(event.currentTarget.dataset.id ?? "");
    if (this.currentAsset() && can("rental-os:order:view") && this.data.orders.some(row => row.id === id)) navigate(buildUrl(ROUTES.order, { id }));
  },
  onViewMoreOrders() { if (this.currentAsset() && can("rental-os:order:view")) navigate(ROUTES.orders); },
  async onStatusChange() {
    const target = this.data.statusTarget;
    if (!this.currentAsset() || !can("rental-core:asset:manage") || !target || !this.asset || this.data.statusBusy) return;
    const asset = this.asset;
    const active = this.currentAsset;
    this.setData({ statusBusy: true });
    try {
      const confirmed = await confirmDialog({ title: this.data.statusActionLabel, content: `确认将当前${this.data.assetLabel}状态调整为「${assetStatusLabel(target)}」？` });
      if (!confirmed || !active() || !can("rental-core:asset:manage")) return;
      const fresh = (await listAssets(true)).find(row => row.id === asset.id);
      if (!active() || !can("rental-core:asset:manage")) return;
      if (!fresh || fresh.updatedAt !== asset.updatedAt || fresh.exit || fresh.transfer || !inCurrentLocation(fresh.locationId)) {
        toast("原资产已变化，请重新核对"); void this.load(true); return;
      }
      await saveAsset({ id: asset.id, itemGroupId: asset.itemGroupId, assetNo: asset.assetNo, serialNo: asset.serialNo, locationId: asset.locationId, status: target as RentalAssetStatus, attributes: asset.attributes });
      if (!active()) return;
      toast("已更新", { icon: "success" });
      void this.load();
    } catch (error) { if (active()) toast(describeError(error).message); }
    finally { if (active()) this.setData({ statusBusy: false }); }
  },
  onViewAction() { if (!handleCommonViewAction(this.data.view, { redirect: buildUrl(ROUTES.asset, { id: this.data.id }) })) void this.load(true); }
});
