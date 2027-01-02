/** 员工养护只用原员工门面。原号按经营空间和经办人持久化，跨地点只提示回原范围核对。 */
import { createRentalStaffPreventiveApi, type PreventiveCommand, type PreventiveExecution, type PreventiveExecutionReceipt,
  type PreventiveReceipt } from "@rental-os/rental-core/clients/staff";
import { request } from "../core/http";
import { can, currentSession } from "../core/session";
import { inCurrentLocation } from "../core/context";
import { readRequiredStorage, removeStorage, STORAGE_KEYS, writeRequiredStorage } from "../core/storage";

export const preventive = createRentalStaffPreventiveApi({ request });
export const planUuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export const originalId = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,190}$/;
export type StaffMaintenanceCommand = Extract<PreventiveCommand, { action: "scan" }> | PreventiveExecution;
type Action = StaffMaintenanceCommand["action"];
type Reference = { operationId: string; locationId: string } & (
  { action: "scan"; planId: string; latest: number; active: number } |
  { action: "arrange" | "review"; workOrderId: string | null; cycles: Array<{ cycleId: string; expectedRevision: number }> });
const hash = /^[0-9a-f]{64}$/;
export function canReadMaintenance(action?: Action) {
  const session = currentSession();
  if (!session?.tenant.tenantId || !session.currentWorkspaceId || !session.user.id || session.user.mustChangePassword
    || !can("rental-core:preventive:view") || !can("rental-core:maintenance:view")
    || !can("rental-core:asset:view", "rental-core:asset:manage")) return false;
  if (!action) return true;
  if (action === "review") return can("rental-core:maintenance:review");
  return can("rental-core:preventive:arrange") && (action === "scan" || can("rental-core:maintenance:manage"));
}
function storageKey() {
  const session = currentSession();
  if (!session || !canReadMaintenance()) throw new Error("当前员工无权读取养护计划");
  return STORAGE_KEYS.actionKeys + ":preventive:" + JSON.stringify([session.tenant.tenantId, session.currentWorkspaceId, session.user.id]);
}
export function pendingMaintenance(): Reference | undefined {
  const value = readRequiredStorage(storageKey());
  if (value === undefined) return;
  const ref = value as Reference;
  if (!ref || typeof ref !== "object" || typeof ref.operationId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(ref.operationId)
    || typeof ref.locationId !== "string" || !originalId.test(ref.locationId)
    || (ref.action === "scan" ? !planUuid.test(ref.planId) || !Number.isSafeInteger(ref.active) || ref.active < 1
      || !Number.isSafeInteger(ref.latest) || ref.latest < ref.active
      : !["arrange", "review"].includes(ref.action) || (ref.action === "review" ? !ref.workOrderId || !originalId.test(ref.workOrderId) : ref.workOrderId !== null)
        || !Array.isArray(ref.cycles) || !ref.cycles.length || ref.cycles.length > 32
        || ref.cycles.some(row => !row || !hash.test(row.cycleId) || !Number.isSafeInteger(row.expectedRevision) || row.expectedRevision < 0)
        || new Set(ref.cycles.map(row => row.cycleId)).size !== ref.cycles.length)) throw new Error("养护原操作引用无法核实，请保留本机记录");
  return ref;
}
function matches(ref: Reference, result: PreventiveReceipt | PreventiveExecutionReceipt) {
  if (result.status === "unknown" || result.operationId !== ref.operationId || result.action !== ref.action) return false;
  if (ref.action === "scan") return "planId" in result && ref.planId === result.planId && (result.status === "rejected"
    ? result.expectedRevision === ref.latest : result.revision === ref.active && Number.isSafeInteger(result.opened) && result.opened >= 0);
  if (result.status === "rejected") return true;
  return "cycles" in result && originalId.test(result.workOrderId) && (!ref.workOrderId || result.workOrderId === ref.workOrderId)
    && Array.isArray(result.cycles) && result.cycles.length === ref.cycles.length && ref.cycles.every(item => result.cycles.some(row =>
      row.cycleId === item.cycleId && row.revision === item.expectedRevision + 1));
}
export async function handleMaintenance(current: () => boolean, request:
  { input: StaffMaintenanceCommand; locationId: string; active?: number } | { recover: string }) {
  const key = storageKey();
  const check = () => {
    if (!current() || key !== storageKey()) throw new Error("当前员工、地点或权限已变化，请重新核对");
  };
  check();
  const pending = pendingMaintenance();
  let ref: Reference, result: PreventiveReceipt | PreventiveExecutionReceipt;
  if ("input" in request) {
    const { input, locationId, active } = request;
    if (pending || !canReadMaintenance(input.action) || !originalId.test(locationId) || !inCurrentLocation(locationId))
      throw new Error("请先核对原操作、地点和办理权限");
    const { operationId } = input;
    if (input.action === "scan") {
      if (!active || active > input.expectedRevision) throw new Error("生效版与当前修订不符");
      ref = { locationId, operationId, action: input.action, planId: input.planId, active, latest: input.expectedRevision };
    } else {
      const cycles = input.action === "review" ? input.results : input.cycles;
      ref = { locationId, operationId, action: input.action, workOrderId: input.action === "review" ? input.workOrderId : null,
        cycles: cycles.map(({ cycleId, expectedRevision }) => ({ cycleId, expectedRevision })) };
    }
    writeRequiredStorage(key, ref);
    result = input.action === "scan" ? await preventive.command(input) : await preventive.execute(input);
  } else {
    if (!pending || pending.operationId !== request.recover || !inCurrentLocation(pending.locationId)) throw new Error("请在原地点核对原操作");
    ref = pending;
    result = ref.action === "scan" ? await preventive.original(ref.operationId) : await preventive.executionOriginal(ref.operationId);
  }
  check();
  if (JSON.stringify(pendingMaintenance()) !== JSON.stringify(ref) || result.status === "unknown" || !matches(ref, result))
    throw new Error("养护结果仍待核，请继续查询原操作");
  removeStorage(key);
  if (pendingMaintenance()) throw new Error("已收到原收据，请重新核对本机记录");
  return result;
}
