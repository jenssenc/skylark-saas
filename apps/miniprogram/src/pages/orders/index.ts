import { themeBehavior } from "../../core/theme-behavior";
import type { MyOrderIndex } from "@rental-os/shared";
import { fetchMyOrders, fetchOrder } from "../../api/orders";
import { CartLocked, addLine, cartLocked, clearCart, getCart } from "../../core/cart";
import { cachedCatalog, loadCatalog, pricingOptionsFor } from "../../core/catalogStore";
import { serverNow } from "../../core/clock";
import { describeError } from "../../core/errors";
import { ensureServiceForOrder, resolveOrderService, verifyOrderService } from "../../core/flow";
import { isApiError } from "../../core/http";
import { resolveImage } from "../../core/images";
import { categoryIcon } from "../../core/labels";
import { emptyState, errorState, handleCommonViewAction, loadingState, readyState, type ViewState } from "../../core/page";
import { ORDER_FILTERS, matchesFilter, presentOrder, type OrderFilterKey, type OrderPresentation } from "../../core/status";
import { contextVersion, currentSession, currentServiceCode, isSignedIn, principalVersion, sessionEvents } from "../../core/session";
import { formatBusinessDateTime } from "../../core/time";
import { ROUTES, buildUrl, confirmDialog, navigate, toast } from "../../core/ui";
import { ensureCurrentZone, zoneOf } from "../../core/zones";

/**
 * P07 我的订单（V2 设计稿）：Tab 全部/待支付/待取货/租赁中/已完成；卡片含缩略图、名称、状态、单号、租期、金额、
 * “查看详情 / 再次下单”。索引只含本人订单，不跨币种合计。
 * 缩略图只在订单属于当前服务时从目录缓存解析（图片接口按当前空间鉴权），其他服务显示品类图标。
 */
interface OrderRow {
  rowKey: string;
  orderId: string;
  orderNo: string;
  serviceCode: string;
  serviceName: string;
  needsRefresh: boolean;
  icon: string;
  itemName: string;
  itemExtra: string;
  firstItemGroupId: string;
  imagePath: string;
  period: string;
  amount: number;
  currency: string;
  presentation: OrderPresentation;
  canReorder: boolean;
}

interface OrdersData {
  view: ViewState;
  filters: typeof ORDER_FILTERS;
  filter: OrderFilterKey;
  rows: OrderRow[];
  visible: OrderRow[];
  page: number;
  hasMore: boolean;
  loadingMore: boolean;
  refreshing: boolean;
  moreError: string;
  signedIn: boolean;
}

const PAGE_SIZE = 20;
const orderRowKey = (item: MyOrderIndex) => JSON.stringify([item.workspaceCode, item.orderId]);

Page({
  behaviors: [themeBehavior],
  data: { view: loadingState(), filters: ORDER_FILTERS, filter: "all", rows: [], visible: [], page: 0, hasMore: false, loadingMore: false, refreshing: false, moreError: "", signedIn: false } as OrdersData,
  unsubscribe: undefined as (() => void) | undefined,
  loadVersion: 0,
  busy: false,
  shown: false,

  onLoad(options: Record<string, string | undefined>) {
    const filter = String(options.filter ?? "all") as OrderFilterKey;
    if (ORDER_FILTERS.some((row) => row.key === filter)) this.setData({ filter });
    this.unsubscribe = sessionEvents.on((event) => {
      if (event.type === "service-changed") {
        // 本人索引仍可用，图片授权随服务变更立即撤下。
        this.setData({ rows: this.data.rows.map(row => ({ ...row, imagePath: "" })) });
        if (this.data.rows.length) this.applyFilter();
      } else if (event.type === "signed-in" || event.type === "signed-out") {
        this.loadVersion++;
        this.setData({ rows: [], visible: [], page: 0, hasMore: false, loadingMore: false, refreshing: false, moreError: "" });
        if (this.shown) void this.load(true);
      }
    });
  },

  onUnload() {
    this.shown = false;
    this.loadVersion++;
    this.unsubscribe?.();
  },

  onHide() { this.shown = false; this.loadVersion++; },

  onShow() {
    this.shown = true;
    this.setData({ signedIn: isSignedIn() });
    void this.load(true);
  },

  onPullDownRefresh() {
    this.load(true).finally(() => wx.stopPullDownRefresh());
  },

  onReachBottom() {
    if (!this.data.moreError) void this.onLoadMore();
  },

  async load(reset: boolean) {
    if (!isSignedIn()) {
      this.setData({ view: emptyState("登录后查看订单", "你在本商户所有服务的订单都会显示在这里。", "去登录", "", "login"), rows: [], visible: [], page: 0, hasMore: false, loadingMore: false, refreshing: false, moreError: "" });
      return;
    }
    const token = ++this.loadVersion;
    this.setData({ loadingMore: false, refreshing: true, moreError: "" });
    if (reset && !this.data.rows.length) this.setData({ view: loadingState() });
    try {
      const [response] = await Promise.all([fetchMyOrders(1, PAGE_SIZE), ensureCurrentZone()]);
      if (token !== this.loadVersion) return;
      if (response.page !== 1 || response.pageSize !== PAGE_SIZE) throw new Error("本人订单分页已变化");
      const rows = response.items.map((item) => this.toRow(item));
      this.setData({ rows, page: 1, hasMore: response.total > rows.length && response.items.length > 0, refreshing: false });
      this.applyFilter();
      void this.ensureFilterFilled();
      this.hydrate(rows);
    } catch (error) {
      if (token !== this.loadVersion || isApiError(error, "STALE_CONTEXT")) return;
      if (this.withdrawUnauthorized(error)) return;
      if (!this.data.rows.length) this.setData({ view: errorState(error) });
      else toast("刷新失败，已保留之前加载的订单");
    } finally {
      if (token === this.loadVersion) this.setData({ refreshing: false });
    }
  },

  withdrawUnauthorized(error: unknown) {
    if (!isApiError(error) || ![401, 403].includes(error.status)) return false;
    this.loadVersion++;
    this.setData({ rows: [], visible: [], page: 0, hasMore: false, loadingMore: false, refreshing: false, moreError: "", view: errorState(error) });
    return true;
  },

  async loadMore() {
    if (!this.shown || !isSignedIn() || !this.data.page || !this.data.hasMore || this.data.loadingMore || this.data.refreshing) return false;
    this.setData({ loadingMore: true, moreError: "" });
    const token = this.loadVersion;
    try {
      const next = this.data.page + 1;
      const response = await fetchMyOrders(next, PAGE_SIZE);
      if (token !== this.loadVersion) return false;
      if (response.page !== next || response.pageSize !== PAGE_SIZE) throw new Error("本人订单分页已变化");
      const existing = new Set(this.data.rows.map((row) => row.rowKey));
      const added = response.items.filter((item) => !existing.has(orderRowKey(item))).map((item) => this.toRow(item));
      const rows = [...this.data.rows, ...added];
      this.setData({ rows, page: next, hasMore: response.total > next * PAGE_SIZE && response.items.length > 0 });
      this.applyFilter();
      this.hydrate(added);
      return true;
    } catch (error) {
      if (token !== this.loadVersion || isApiError(error, "STALE_CONTEXT") || this.withdrawUnauthorized(error)) return false;
      this.setData({ moreError: describeError(error).message });
      if (!this.data.visible.length) this.setData({ view: errorState(error) });
      return false;
    } finally {
      if (token === this.loadVersion) this.setData({ loadingMore: false });
    }
  },

  toRow(item: MyOrderIndex): OrderRow {
    if (item.tenantCode !== currentSession()?.tenantCode || !item.orderId || !item.workspaceCode) throw new Error("本人订单与当前商户不一致");
    const serviceZone = zoneOf(item.workspaceCode);
    const zone = serviceZone ?? "UTC";
    const presentation = presentOrder({ status: item.status, startAt: item.startAt, endAt: item.endAt, effectiveEndAt: item.effectiveEndAt, currency: item.currency, now: serverNow() });
    const summary = item.itemSummary;
    const rowKey = orderRowKey(item);
    const previous = this.data.rows.find((row) => row.rowKey === rowKey && row.firstItemGroupId === summary?.firstItemGroupId);
    return {
      rowKey,
      orderId: item.orderId,
      orderNo: item.orderNo,
      serviceCode: item.workspaceCode,
      serviceName: item.workspaceName || item.workspaceCode,
      needsRefresh: currentServiceCode() !== item.workspaceCode && !currentSession()?.services.some(service => service.code === item.workspaceCode),
      icon: categoryIcon(item.categoryCode),
      itemName: summary?.firstItemName ?? item.workspaceName,
      itemExtra: summary ? (summary.itemCount > 1 ? `等 ${summary.itemCount} 种 · 共 ${summary.totalQuantity} 件` : summary.totalQuantity > 1 ? `共 ${summary.totalQuantity} 件` : "") : "",
      firstItemGroupId: summary?.firstItemGroupId ?? "",
      imagePath: item.workspaceCode === currentServiceCode() && previous?.serviceCode === item.workspaceCode ? previous.imagePath : "",
      period: `${formatBusinessDateTime(item.startAt, zone)} - ${formatBusinessDateTime(item.effectiveEndAt ?? item.endAt, zone)}${serviceZone ? "" : "（按 " + zone + " 显示）"}`,
      amount: item.finalPayableAmount,
      currency: item.currency,
      presentation,
      canReorder: Boolean(summary)
    };
  },

  /** 缩略图：仅当前服务的订单能读目录图片；其他服务保留品类图标。 */
  hydrate(rows: OrderRow[]) {
    const serviceCode = currentServiceCode();
    const generation = this.loadVersion, context = contextVersion();
    const catalog = cachedCatalog(serviceCode);
    const resolveFromCatalog = (catalogToUse: NonNullable<typeof catalog>) => {
      // 异步取目录期间可能已换服务。旧目录里的图片不能交给新会话下载。
      if (!this.shown || this.loadVersion !== generation || context !== contextVersion() || currentServiceCode() !== serviceCode
        || catalogToUse.tenantCode !== currentSession()?.tenantCode || catalogToUse.workspace.workspaceCode !== serviceCode) return;
      for (const row of rows) {
        if (row.serviceCode !== serviceCode || row.imagePath || !row.firstItemGroupId) continue;
        const image = catalogToUse.items.find((item) => item.id === row.firstItemGroupId)?.images?.[0]?.url;
        if (!image) continue;
        resolveImage(image).then((path) => {
          if (this.loadVersion !== generation || context !== contextVersion() || currentServiceCode() !== serviceCode) return;
          const index = this.data.rows.findIndex((current) => current.orderId === row.orderId && current.serviceCode === serviceCode
            && current.firstItemGroupId === row.firstItemGroupId);
          if (!path || index < 0) return;
          this.setData({ [`rows[${index}].imagePath`]: path });
          this.applyFilter();
        });
      }
    };
    if (catalog) resolveFromCatalog(catalog);
    else if (serviceCode) loadCatalog(serviceCode, false).then(resolveFromCatalog).catch(() => undefined);
  },

  applyFilter() {
    const visible = this.data.rows.filter((row) => matchesFilter(row.presentation, this.data.filter));
    const empty = this.data.rows.length
      ? emptyState("该分类下没有订单", "", "查看全部", "", "none")
      : emptyState("还没有订单", "去挑选要租的设备吧。", "去租设备", "", "none");
    if (this.data.rows.length && this.data.hasMore) {
      Object.assign(empty, { title: "暂未找到该分类订单", message: "后续分页尚未查完，请继续查找。", actionText: "继续查找" });
    }
    this.setData({
      visible,
      view: visible.length ? readyState() : empty
    });
  },

  /**
   * 分类 Tab 是客户端按展示状态过滤（服务端只按创建顺序分页）。窄分类下匹配项可能落在后续分页，
   * 且短列表触底不触发：不足一屏且仍有更多时自动续拉，直到本页凑够或再无更多，避免误显“该分类没有订单”。
   */
  async ensureFilterFilled() {
    const token = this.loadVersion;
    while (this.shown && token === this.loadVersion && this.data.filter !== "all" && this.data.visible.length < PAGE_SIZE
      && this.data.hasMore && !this.data.loadingMore && !this.data.refreshing && !this.data.moreError) {
      if (!await this.loadMore()) break;
    }
  },

  async onLoadMore() {
    if (await this.loadMore()) await this.ensureFilterFilled();
  },

  onFilterTap(event: WechatMiniprogram.TouchEvent) {
    const filter = String(event.currentTarget.dataset.key ?? "all") as OrderFilterKey;
    this.setData({ filter });
    this.applyFilter();
    void this.ensureFilterFilled();
  },

  async enterOrderService(row: OrderRow) {
    const before = currentSession(), principal = principalVersion(), version = this.loadVersion;
    if (!this.shown || before?.customer.customerType !== "personal" || !this.data.rows.some(item => item.orderId === row.orderId && item.serviceCode === row.serviceCode)) return;
    if (before.serviceCode !== row.serviceCode) {
      const initialContext = contextVersion();
      const target = await resolveOrderService(row.serviceCode);
      if (!this.shown || version !== this.loadVersion || principalVersion() !== principal || contextVersion() !== initialContext) return;
      if (!target) {
        toast("已刷新服务列表，当前账号暂时无法进入该服务");
        return;
      }
      if (!await ensureServiceForOrder(target.code, target.name)) return;
    } else if (!await verifyOrderService(row.serviceCode)) {
      toast("暂时无法核实订单所属服务，请重新登录");
      return;
    }
    const context = contextVersion();
    const current = () => {
      const after = currentSession();
      return this.shown && version === this.loadVersion && contextVersion() === context && principalVersion() === principal && after?.tenantCode === before.tenantCode
        && after.customer.customerType === "personal" && after.customer.customerId === before.customer.customerId
        && after.serviceCode === row.serviceCode;
    };
    return current() ? current : undefined;
  },

  async onOpen(event: WechatMiniprogram.TouchEvent) {
    if (this.busy) return;
    const row = this.data.visible.find(item => item.rowKey === event.currentTarget.dataset.key);
    if (!row) return;
    this.busy = true;
    try {
      const current = await this.enterOrderService(row);
      if (!current?.()) return;
      navigate(buildUrl(ROUTES.order, { id: row.orderId, service: row.serviceCode }));
    } catch (error) {
      toast(isApiError(error) ? error.message : "无法打开该订单，请稍后重试或联系商户", { duration: 3000 });
    } finally {
      this.busy = false;
    }
  },

  /** 再次下单：只复制商品与数量的选择意图，价格、优惠券与租期由本次报价重新决定。 */
  async onReorder(event: WechatMiniprogram.TouchEvent) {
    if (this.busy) return;
    const row = this.data.visible.find(item => item.rowKey === event.currentTarget.dataset.key);
    if (!row?.canReorder) return;
    const id = row.orderId;
    this.busy = true;
    try {
      if (cartLocked()) throw new CartLocked();
      const current = await this.enterOrderService(row);
      if (!current?.()) return;
      const [order, catalog] = await Promise.all([fetchOrder(id), loadCatalog(row.serviceCode, true)]);
      if (!current() || order.id !== id || catalog.tenantCode !== currentSession()?.tenantCode || catalog.workspace.workspaceCode !== row.serviceCode) return;
      // 先核对整单，不能用旧选项套用新型号，也不能清掉提交结果待核的清单。
      const skipped: string[] = [];
      const available = order.lines.flatMap(line => {
        const item = catalog.items.find((candidate) => candidate.id === line.itemGroupId);
        const option = line.pricingGroupId ? pricingOptionsFor(catalog, line.itemGroupId).find(group => group.id === line.pricingGroupId) : undefined;
        if (!item || (line.pricingGroupId && !option) || !Number.isSafeInteger(line.quantity) || line.quantity <= 0) {
          skipped.push(line.itemGroupName);
          return [];
        }
        return [{ item, option, quantity: line.quantity }];
      });
      if (!available.length) {
        toast("原设备或租赁选项已不可用，请重新选择", { duration: 3000 });
        return;
      }
      const existing = getCart();
      if (existing?.submission) throw new CartLocked();
      const replacing = !!existing?.lines.length;
      if (replacing || skipped.length) {
        const content = [skipped.length ? skipped.join("、") + " 的原选择已不可用。只加入其余设备？" : "",
          replacing ? "确认后将清空本次租赁清单，改用原订单中可用的选择。" : ""].join("");
        const confirmed = await confirmDialog({ title: "再次下单", content, confirmText: replacing ? "清空并重选" : "仅加可用项", cancelText: "取消", danger: replacing });
        if (!confirmed || !current()) return;
        if (cartLocked()) throw new CartLocked();
        if (getCart() !== existing) return toast("清单已变化，请重新核对");
        if (replacing) clearCart();
      }
      for (const { item, option, quantity } of available) {
        addLine(row.serviceCode, row.serviceName, { itemGroupId: item.id, itemName: item.name, pricingGroupId: option?.id,
          pricingGroupName: option?.name, inventoryMode: item.inventoryMode, imageSource: item.images?.[0]?.url ?? "" }, quantity);
      }
      navigate(ROUTES.checkout);
    } catch (error) {
      toast(error instanceof CartLocked ? error.message : describeError(error).message, { duration: 3000 });
    } finally {
      this.busy = false;
    }
  },

  onViewAction() {
    if (handleCommonViewAction(this.data.view, { redirect: ROUTES.orders })) return;
    if (this.data.moreError || this.data.view.actionText === "继续查找") {
      void this.onLoadMore();
      return;
    }
    if (this.data.view.actionText === "查看全部") {
      this.setData({ filter: "all" });
      this.applyFilter();
    } else if (this.data.view.actionText === "去租设备") wx.switchTab({ url: ROUTES.home });
    else void this.load(true);
  }
});
