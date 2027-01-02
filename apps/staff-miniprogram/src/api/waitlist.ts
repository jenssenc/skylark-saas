/** 当前员工与空间的原操作引用独立于短期草稿。变更另存原意向和修订，断线重进只读原收据。 */
import { createRentalStaffWaitlistApi, type WaitlistAction, type WaitlistDemand, type WaitlistIntent, type WaitlistReceipt } from "@rental-os/rental-core/clients/staff";
import { currentSession, contextVersion, can, canTenant } from "../core/session";
import { ApiError, request } from "../core/http";
import { newKey } from "../core/keys";
import { STORAGE_KEYS, readRequiredStorage, removeStorage, writeRequiredStorage } from "../core/storage";

export const waitlist = createRentalStaffWaitlistApi({ request });
const actions: WaitlistAction[] = ["register", "revise", "pause", "resume", "cancel"];
type IntentVersion = Pick<WaitlistIntent, "intentId" | "revision">;
export type Operation = { send(key: string): Promise<WaitlistReceipt> } & (
  { action: "register" } | { action: "revise" | "pause" | "resume" | "cancel"; target: IntentVersion });
type Pending = { action: WaitlistAction; operationId: string; target?: IntentVersion };
function validVersion(target: IntentVersion) {
  return !!target && typeof target.intentId === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,190}$/.test(target.intentId)
    && Number.isSafeInteger(target.revision) && target.revision > 0 && Object.keys(target).length === 2;
}
function scope() {
  const session = currentSession();
  if (!session || session.user.mustChangePassword || !session.currentWorkspaceId || !session.user.id || !session.tenant.tenantId
    || !can("rental-os:member:view") || !can("rental-core:waitlist:view")) return "";
  return JSON.stringify([session.tenant.tenantId, session.currentWorkspaceId, session.user.id]);
}
export function mayReadCustomerWaitlist() {
  return !!scope() && canTenant("rental-os:member:view", "rental-os:member:manage");
}
export function mayDelegate() {
  return mayReadCustomerWaitlist() && can("rental-core:waitlist:manage");
}

// 续期也可能收窄数据范围。页面和接待草稿要失效，原操作仍按原员工和空间取回。
function pageScope() {
  const user = currentSession()?.user;
  return JSON.stringify([scope(), contextVersion(), user?.dataScope, user?.tenantDataScope,
    mayReadCustomerWaitlist(), can("rental-core:waitlist:manage"), can("rental-core:catalog:view"),
    can("rental-core:catalog:manage"), can("rental-os:station:view"), can("rental-os:order:view"), can("rental-os:order:create")]);
}

// 接待页的姓名和一次性收件地址都不能证明会员身份。只暂存租赁条件，选定原客户后再取一次。
let booking: { key: string; scope: string; demand: WaitlistDemand } | undefined;
export function prepareWaitlistBooking(demand: WaitlistDemand) {
  if (!mayDelegate() || !can("rental-os:order:create")) throw new Error("请核对新建订单与候补代办权限");
  booking = { key: newKey("booking"), scope: pageScope(), demand };
  return booking.key;
}
export function currentWaitlistBooking(key: string) {
  return booking?.key === key && booking.scope === pageScope() && mayDelegate() && can("rental-os:order:create");
}
export function takeWaitlistBooking(key: string) {
  if (!currentWaitlistBooking(key)) return;
  const demand = booking?.demand;
  booking = undefined;
  return demand;
}
export function captureWaitlist() {
  const identity = scope(), access = pageScope();
  if (!identity) throw new Error("请核对客户查看、候补与代办权限");
  const key = STORAGE_KEYS.waitlist + ":" + identity;
  const current = () => access === pageScope();
  const pending = () => {
    const saved = readRequiredStorage(key) as Pending | undefined;
    if (saved === undefined) return;
    const valid = saved?.target === undefined ? !!saved && Object.keys(saved).length === 2
      : saved.action !== "register" && Object.keys(saved).length === 3 && validVersion(saved.target);
    if (!valid || !actions.includes(saved.action) || typeof saved.operationId !== "string"
      || !/^[a-zA-Z0-9_-]{1,128}$/.test(saved.operationId)) throw new Error("候补原操作引用暂时无法读取");
    return saved;
  };
  const run = async (visible: () => boolean, expected: string, operation?: Operation) => {
    const check = () => { if (!current() || !visible() || !mayDelegate()) throw new Error("页面或代办权限已变化"); };
    check();
    const saved = pending();
    if (operation && saved || !operation && (!saved || saved.operationId !== expected)) throw new Error("请先核对原候补操作");
    const target = operation && operation.action !== "register" ? operation.target : undefined;
    if (target && !validVersion(target)) throw new Error("请核对原候补修订");
    const ref: Pending | undefined = operation ? { operationId: newKey("wait"), action: operation.action, ...(target && { target }) } : saved;
    if (!ref || !actions.includes(ref.action)) throw new Error("请重新核对候补");
    if (operation) writeRequiredStorage(key, ref);
    const clear = () => {
      check();
      const original = pending();
      if (original?.operationId !== ref.operationId || original.action !== ref.action
        || original.target?.intentId !== ref.target?.intentId || original.target?.revision !== ref.target?.revision) throw new Error("原操作已变化");
      removeStorage(key);
      if (pending()) throw new Error("请继续核对原操作");
    };
    const response = operation ? operation.send(ref.operationId) : waitlist.original(ref.operationId);
    const value = await response.catch(error => {
      check();
      if (operation && error instanceof ApiError && [400, 403, 404, 409, 422].includes(error.status)) clear();
      throw error;
    });
    check();
    if (value.state !== "committed" || value.operationId !== ref.operationId || value.action !== ref.action) throw new Error("办理结果待核，请继续查询原操作");
    if (!value.intentId || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,190}$/.test(value.intentId) || !value.status
      || !Number.isSafeInteger(value.revision) || !(value.revision! > 0)
      || ref.target && (value.intentId !== ref.target.intentId || value.revision !== ref.target.revision + 1)
      || value.action === "pause" && value.status !== "paused" || value.action === "resume" && value.status !== "active"
      || value.action === "cancel" && value.status !== "cancelled") throw new Error("原收据与候补修订不符，请继续查询原操作");
    clear();
    return value;
  };
  return { current, pending, run };
}
