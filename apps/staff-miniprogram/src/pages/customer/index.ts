import type { SharedCustomerProfile } from "@rental-os/shared";
import { getCustomer } from "../../api/customers";
import { mayDelegate, mayReadCustomerWaitlist } from "../../api/waitlist";
import { listOrders } from "../../api/orders";
import { orderStatusLabel } from "../../core/labels";
import { blockedState, errorState, handleCommonViewAction, loadingState, readyState, type ViewState } from "../../core/page";
import { initialOf, maskPhone } from "../../core/presenters";
import { cachedContext, contextEvents } from "../../core/context";
import { formatBusinessDate } from "../../core/time";
import { can, canTenant, contextVersion, currentSession, isSignedIn, sessionEvents } from "../../core/session";
import { themeBehavior } from "../../core/theme-behavior";
import { ROUTES, buildUrl, callPhone, navigate, relaunch, toast } from "../../core/ui";

// 客户主档按租户读取，关联订单和候补则必须绑定打开时的员工、门店与权限。
function customerScope() {
  const session = currentSession();
  if (!session || session.user.mustChangePassword || !canTenant("rental-os:member:view", "rental-os:member:manage")) return "";
  return JSON.stringify([contextVersion(), session.tenant.tenantId, session.currentWorkspaceId, session.user.id,
    session.user.permissions, session.user.tenantPermissions, session.user.dataScope, session.user.tenantDataScope,
    cachedContext()?.currentLocationId]);
}
const empty = () => ({ view: loadingState() as ViewState, tab: "info", name: "", initial: "", phoneMasked: "",
  identityNoMasked: "", email: "", type: "", typeBadge: "", status: "", registeredAt: "", corporateName: "", address: "",
  canEdit: false, canCreateOrder: false, canWaitlist: false, canDelegate: false, cooperationCount: null as number | null,
  orders: [] as Array<{ id: string; orderNo: string; status: string }> });

Page({
  behaviors: [themeBehavior],
  data: { id: "", ...empty() },
  scope: "",
  generation: 0,
  stopSession: undefined as (() => void) | undefined,
  stopLocation: undefined as (() => void) | undefined,
  customer: undefined as SharedCustomerProfile | undefined,
  onLoad(query: Record<string, string>) {
    this.setData({ id: query.id ?? "" });
    const changed = () => {
      if (!this.scope || this.current()) return;
      this.withdraw();
      this.setData({ view: blockedState("客户范围已变化", "请重新核对当前客户及门店。", "重新读取", "retry") });
    };
    this.stopSession = sessionEvents.on(changed);
    this.stopLocation = contextEvents.on(changed);
  },
  current() { return !!this.scope && this.scope === customerScope(); },
  withdraw() {
    this.generation++;
    this.scope = "";
    this.customer = undefined;
    this.setData(empty());
  },
  onHide() { this.withdraw(); },
  onUnload() { this.stopSession?.(); this.stopLocation?.(); this.generation++; this.scope = ""; this.customer = undefined; },
  onShow() { if (!isSignedIn()) { relaunch(ROUTES.login); return; } void this.load(); },
  async load() {
    this.withdraw();
    this.scope = customerScope();
    const generation = this.generation;
    const current = () => generation === this.generation && this.current();
    if (!this.scope) { this.setData({ view: blockedState("无客户查看权限", "请联系租户管理员", "联系管理员", "contact") }); return; }
    if (!this.data.id) { this.setData({ view: blockedState("缺少客户编号", "请从客户列表重新进入") }); return; }
    try {
      const customer = await getCustomer(this.data.id);
      if (!current()) return;
      if (customer.id !== this.data.id) throw new Error("客户资料已变化，请从客户列表重新进入");
      const orders = can("rental-os:order:view") ? await listOrders().catch(() => undefined) : undefined;
      if (!current()) return;
      this.customer = customer;
      this.setData({ canWaitlist: customer.id === this.data.id && customer.customerType === "personal" && customer.status === "active"
        && mayReadCustomerWaitlist(), canDelegate: mayDelegate() });
      const customerOrders = orders?.filter(order => order.customerId === customer.id);
      this.setData({ view: readyState(), name: customer.name, initial: initialOf(customer.name),
        phoneMasked: customer.phoneMasked || maskPhone(customer.phone), identityNoMasked: customer.identityNoMasked ?? "", email: customer.email ?? "",
        type: customer.customerType === "corporate" ? "企业客户" : "个人客户", typeBadge: customer.customerType === "corporate" ? "企业客户" : "普通客户",
        status: customer.status === "active" ? "正常" : "已停用", registeredAt: formatBusinessDate(customer.createdAt, cachedContext()?.locations[0]?.timezone ?? "Asia/Shanghai"),
        corporateName: customer.corporateName ?? "", address: customer.region ?? "", canEdit: canTenant(customer.customerType === "corporate" ? "rental-os:corporate:manage" : "rental-os:member:manage"),
        canCreateOrder: can("rental-os:order:create"), cooperationCount: customerOrders?.length ?? null,
        orders: (customerOrders ?? []).slice(0, 5).map(order => ({ id: order.id, orderNo: order.orderNo, status: orderStatusLabel(order.status) })) });
    } catch (error) { if (current()) this.setData({ view: errorState(error) }); }
  },
  onWaitlist() {
    if (this.current() && this.customer?.id === this.data.id && this.customer.customerType === "personal" && this.customer.status === "active" && mayReadCustomerWaitlist())
      navigate(buildUrl(ROUTES.waitlist, { id: this.data.id, workspace: currentSession()?.currentWorkspaceId }));
  },
  onCall() {
    if (!this.current()) return;
    const phone = this.customer?.phone;
    // 无解密权限时服务端已把 phone 脱敏成含 * 的串（如 138****1234），无法直接拨号；提示而非静默失败。
    if (!phone || /[^\d+\-\s]/.test(phone)) { toast("该客户号码已脱敏，需在后台解密后再联系"); return; }
    callPhone(phone);
  },
  onTab(event: WechatMiniprogram.TouchEvent) { this.setData({ tab: String(event.currentTarget.dataset.tab ?? "info") }); },
  onNewOrder() { if (this.current() && this.data.canCreateOrder) navigate(ROUTES.orderNew); },
  onEdit() { if (this.current() && this.data.canEdit) navigate(buildUrl(ROUTES.customerEdit, { id: this.data.id })); },
  onOrder(event: WechatMiniprogram.TouchEvent) {
    const id = event.currentTarget.dataset.id;
    if (this.current() && can("rental-os:order:view") && this.data.orders.some(row => row.id === id)) navigate(buildUrl(ROUTES.order, { id }));
  },
  onViewAction() { if (!handleCommonViewAction(this.data.view, { redirect: buildUrl(ROUTES.customer, { id: this.data.id }) })) void this.load(); }
});
