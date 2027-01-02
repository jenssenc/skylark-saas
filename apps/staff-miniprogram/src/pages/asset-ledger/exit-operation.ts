/** 退出办理复用员工门面。原键属于租户、经营空间和本人，换店、撤权或离页后只允许重读原收据。 */
import type { AssetExitAction, AssetExitCommand, AssetExitKind, AssetExitReceipt, AssetExitRecord, AssetExitStatus } from "@rental-os/rental-core/clients/staff";
import { assetExitReceipt, commandAssetExit } from "../../api/assets";
import { cachedContext } from "../../core/context";
import { can, contextVersion, currentSession, principalVersion } from "../../core/session";
import { readRequiredStorage, removeStorage, STORAGE_KEYS, writeRequiredStorage } from "../../core/storage";

const exitPermissions: Record<AssetExitAction, string> = {
  propose: "manage", check: "manage", cancel: "manage", approve: "approve", reject: "approve",
  dispose: "dispose", receive: "cash", refund: "cash", reverse: "cash"
};
export const exitUuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export function canViewExits(kind?: AssetExitKind) {
  const session = currentSession();
  if (!session?.user.id || session.user.mustChangePassword || !session.tenant.tenantId || !session.currentWorkspaceId
    || !can("rental-core:asset:exit:view", "rental-core:asset:exit:manage", "rental-core:asset:exit:approve",
      "rental-core:asset:exit:dispose", "rental-core:asset:exit:cash")) return false;
  const asset = can("rental-core:asset:view", "rental-core:asset:manage") && can("rental-core:asset:profile:view", "rental-core:asset:profile:manage");
  const lot = can("rental-core:asset:batch:view", "rental-core:asset:batch:manage");
  return kind === "asset" ? asset : kind === "lot" ? lot : asset || lot;
}
export function canReadExitCash() {
  return can("rental-core:asset:exit:view", "rental-core:asset:exit:cash") && can("rental-os:finance:view", "rental-os:finance:reconcile");
}
export function canReadOrigins() {
  return can("rental-core:asset:acquisition:view", "rental-core:asset:acquisition:manage", "rental-core:asset:acquisition:confirm");
}
export function canReadRefunds(kind: AssetExitKind) {
  return canViewExits(kind) && canReadOrigins() && canReadExitCash() && can("rental-core:asset:cost:view") && can("rental-core:asset:profit:view")
    && can("rental-core:asset:view", "rental-core:asset:manage")
    && (kind === "lot" || can("rental-core:asset:revenue:view") && can("rental-os:order:view") && can("rental-core:maintenance:view"));
}
export function canPerformExit(action: AssetExitAction) {
  return canViewExits() && can("rental-core:asset:exit:" + exitPermissions[action])
    && (action !== "dispose" || can("rental-core:asset:manage")) && (exitPermissions[action] !== "cash" || canReadExitCash());
}

type Pending = { id: string; action: AssetExitAction; expectedRevision: number; operationId: string };
export type ExitNavigation = {
  scope: string; id: string; asOf?: string; claimId?: string; entry?: string; cashEntry?: string;
  kind: AssetExitKind; targetId?: string; status?: AssetExitStatus;
};
/** 令牌轮换保持编辑。本人、实际权限和地点范围变化时，原页面与原操作回包立即失效。 */
export function assetPageScopeKey() {
  const session = currentSession(), context = cachedContext();
  if (!session || !context || context.workspaceId !== session.currentWorkspaceId) return;
  const { user, tenant, currentWorkspaceId } = session;
  return JSON.stringify([principalVersion(), contextVersion(), tenant.tenantId, user.id, currentWorkspaceId, user.mustChangePassword,
    [...user.permissions].sort(), user.dataScope, [...user.tenantPermissions].sort(), user.tenantDataScope,
    context.currentLocationId, context.locations.map(row => [row.id, row.status]).sort((a, b) => a[0].localeCompare(b[0]))]);
}
export type ExitOwner = ReturnType<typeof captureExitOwner>;
export function captureExitOwner() {
  const session = currentSession(), context = cachedContext(), scope = assetPageScopeKey();
  if (!session || !context || !scope || !canViewExits()) throw new Error("请核对当前空间和退出单读取权限");
  const { tenant, user, currentWorkspaceId } = session;
  const key = STORAGE_KEYS.actionKeys + ":asset-exit:" + JSON.stringify([tenant.tenantId, currentWorkspaceId, user.id]);
  const current = () => scope === assetPageScopeKey() && canViewExits();
  const check = () => { if (!current()) throw new Error("本人、空间或地点范围已变化，请重新核对"); };
  const checkRecord = (record: AssetExitRecord) => {
    check();
    if (record.tenantId !== tenant.tenantId || record.workspaceId !== currentWorkspaceId || !canViewExits(record.fields.target.kind)
      || context.currentLocationId && record.fields.target.locationId !== context.currentLocationId
      || record.funds && !canReadExitCash() || record.fields.sale && !canReadExitCash() && !canPerformExit("propose") && !canPerformExit("approve"))
      throw new Error("退出单与当前身份、地点或权限不符，请重新核对");
  };
  const pending = () => {
    check();
    const ref = readRequiredStorage(key) as Pending | undefined;
    if (ref === undefined) return;
    if (!ref || Object.keys(ref).length !== 4 || typeof ref.action !== "string" || !Object.prototype.hasOwnProperty.call(exitPermissions, ref.action)
      || typeof ref.id !== "string" || !exitUuid.test(ref.id) || typeof ref.operationId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(ref.operationId)
      || !Number.isSafeInteger(ref.expectedRevision) || (ref.action === "propose" ? ref.expectedRevision !== 0 : ref.expectedRevision < 1))
      throw new Error("无法读取退出原操作，请保留本机记录并核对原单");
    return ref;
  };
  const run = async (ref: Pending, visible: () => boolean, command?: AssetExitCommand) => {
    const { id, action, operationId, expectedRevision } = ref;
    const assertAccess = () => {
      check();
      if (!visible() || !canPerformExit(action)) throw new Error("退出操作权限或页面已变化，请回到原单核对");
    };
    assertAccess();
    const matches = (saved?: Pending) => saved?.id === id && saved.action === action && saved.operationId === operationId
      && saved.expectedRevision === expectedRevision;
    const saved = pending();
    if (command) {
      if (saved || command.operationId !== operationId || command.expectedRevision !== expectedRevision) throw new Error("请先核对原操作和原修订");
      writeRequiredStorage(key, ref);
    } else if (!matches(saved)) throw new Error("待核操作已变化，请重新读取");
    const receipt: AssetExitReceipt = command ? await commandAssetExit(id, action, command) : await assetExitReceipt(id, action, operationId);
    assertAccess();
    if (!matches(pending()) || receipt.status === "unknown" || receipt.id !== id || receipt.operationId !== operationId || receipt.action !== action
      || (receipt.status === "committed" ? receipt.revision !== expectedRevision + 1 : receipt.expectedRevision !== expectedRevision))
      throw new Error("办理结果待核，请查询原操作");
    removeStorage(key);
    if (pending()) throw new Error("原收据已返回，请重新核对本机操作记录");
    return receipt;
  };
  return { current, checkRecord, context, actorId: user.id, pending, run };
}
