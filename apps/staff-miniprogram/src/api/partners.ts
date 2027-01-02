/** 合作实物接收由正式员工门面裁定。仅持久化可回查的原号与修订，离开原地点不展示原单。 */
import { createRentalStaffPartnerApi, type PartnerAgreement, type PartnerCommand } from "@rental-os/rental-core/clients/staff";
import { inCurrentLocation } from "../core/context";
import { request } from "../core/http";
import { can, contextVersion, currentSession } from "../core/session";
import { readRequiredStorage, removeStorage, STORAGE_KEYS, writeRequiredStorage } from "../core/storage";

export const partners = createRentalStaffPartnerApi({ request, contextVersion, staleContext: () => new Error("合作协议或员工范围已变化，请重新核对") });
export const partnerUuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
export const partnerReference = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/;
export const physicalActions = { receive: "关联实际接收", inspect: "核定到货验收", return: "登记合作方签收" };
export type PhysicalAction = keyof typeof physicalActions;
export type PhysicalInput = Extract<PartnerCommand, { action: PhysicalAction }>;
type Original = Pick<PhysicalInput, "action" | "operationId" | "expectedRevision"> & { id: string; locationId: string };
export function canReadPartners() {
  const session = currentSession();
  return !!session?.tenant.tenantId && !!session.currentWorkspaceId && !!session.user.id && !session.user.mustChangePassword
    && can("rental-core:partner:view") && can("rental-os:station:view");
}
export function canHandlePartner(action: PhysicalAction) {
  return canReadPartners() && can("rental-core:partner:receive") && can("rental-core:asset:manage")
    && (action === "return" || can("rental-core:catalog:view", "rental-core:catalog:manage"));
}
function key() {
  const session = currentSession();
  if (!session || !canReadPartners()) throw new Error("请先核对本人合作供给和地点权限");
  return STORAGE_KEYS.actionKeys + ":partner:" + JSON.stringify([session.tenant.tenantId, session.currentWorkspaceId, session.user.id]);
}
export function pendingPartner(): Original | undefined {
  const value = readRequiredStorage(key());
  if (value === undefined) return;
  const ref = value as Original;
  if (!ref || typeof ref !== "object" || Object.keys(ref).length !== 5 || !Object.prototype.hasOwnProperty.call(physicalActions, ref.action)
    || typeof ref.id !== "string" || !partnerUuid.test(ref.id) || typeof ref.operationId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(ref.operationId)
    || typeof ref.locationId !== "string" || !partnerReference.test(ref.locationId) || !Number.isSafeInteger(ref.expectedRevision) || ref.expectedRevision < 1)
    throw new Error("原合作操作记录无法核实，请保留本机记录");
  return ref;
}
export async function handlePartner(current: () => boolean, command: { view: PartnerAgreement; input: PhysicalInput } | { recover: string }) {
  const storage = key();
  const pending = pendingPartner();
  let ref: Original;
  if ("input" in command) {
    const { view, input } = command;
    if (pending || view.revision !== input.expectedRevision || !partnerUuid.test(view.id)) throw new Error("请先核对原操作和协议修订");
    ref = { id: view.id, locationId: view.locationId, expectedRevision: view.revision, action: input.action, operationId: input.operationId };
  } else {
    if (!pending || pending.operationId !== command.recover) throw new Error("已记录的原操作发生变化，请重新读取");
    ref = pending;
  }
  const check = () => {
    if (!current() || storage !== key() || !inCurrentLocation(ref.locationId) || !canHandlePartner(ref.action))
      throw new Error("当前本人、经营地点或合作交接权限已变化");
  };
  check();
  if ("input" in command) writeRequiredStorage(storage, ref);
  const result = "input" in command ? await partners.command(ref.id, command.input) : await partners.original(ref.id, ref.operationId);
  check();
  if (JSON.stringify(pendingPartner()) !== JSON.stringify(ref) || result.status === "unknown" || result.operationId !== ref.operationId
    || result.id !== ref.id || result.action !== ref.action || (result.status === "committed"
      ? result.revision !== ref.expectedRevision + 1 || !partnerUuid.test(result.eventId) : result.expectedRevision !== ref.expectedRevision))
    throw new Error("本次交接待核，请继续核对原操作");
  removeStorage(storage);
  if (pendingPartner()) throw new Error("已收到原收据，请重新核对本机原操作记录");
  return result;
}
