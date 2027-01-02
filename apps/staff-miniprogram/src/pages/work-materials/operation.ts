/** 员工领料与撤销沿原工单修订登记。结果未知时仅凭当前员工、空间和原号查回收据。 */
import type { PreventiveMaterialCommand } from "@rental-os/rental-core/clients/staff";
import { canReadMaintenance, originalId, preventive } from "../../api/preventive";
import { inCurrentLocation } from "../../core/context";
import { can, currentSession } from "../../core/session";
import { readRequiredStorage, removeStorage, STORAGE_KEYS, writeRequiredStorage } from "../../core/storage";

type Ref = Pick<PreventiveMaterialCommand, "workOrderId" | "expectedRevision" | "operationId"> & { locationId: string };
function key() {
  const session = currentSession();
  if (!session || !canReadMaintenance()) throw new Error("当前员工无法查看养护材料");
  return STORAGE_KEYS.actionKeys + ":preventive-material:" + JSON.stringify([session.tenant.tenantId, session.currentWorkspaceId, session.user.id]);
}
export function pendingMaterial(): Ref | undefined {
  const value = readRequiredStorage(key());
  if (value === undefined) return;
  const ref = value as Ref;
  if (!ref || typeof ref !== "object" || Object.keys(ref).length !== 4 || typeof ref.workOrderId !== "string" || !originalId.test(ref.workOrderId)
    || typeof ref.locationId !== "string" || !originalId.test(ref.locationId) || typeof ref.operationId !== "string"
    || !/^[a-zA-Z0-9_-]{1,128}$/.test(ref.operationId) || !Number.isSafeInteger(ref.expectedRevision)
    || ref.expectedRevision < 0 || ref.expectedRevision >= 2147483647) throw new Error("材料原操作无法核实，请保留本机记录");
  return ref;
}
export async function handleMaterial(current: () => boolean, workOrderId: string, locationId: string, request: PreventiveMaterialCommand | string) {
  const storage = key();
  const check = () => {
    if (!current() || key() !== storage || !inCurrentLocation(locationId)) throw new Error("当前员工或地点已变化");
  };
  check();
  let ref = pendingMaterial();
  if (typeof request === "string") {
    if (!ref || ref.workOrderId !== workOrderId || ref.operationId !== request || ref.locationId !== locationId) throw new Error("请回原工单核对材料");
  } else {
    if (ref || request.workOrderId !== workOrderId || !can("rental-core:maintenance:manage")
      || request.entry.kind === "outsource" && !canReadMaintenance("arrange")) throw new Error("请核对办理权限和原操作");
    ref = { locationId, workOrderId, operationId: request.operationId, expectedRevision: request.expectedRevision };
    writeRequiredStorage(storage, ref);
  }
  const result = typeof request === "string" ? await preventive.materialOriginal(request) : await preventive.recordMaterial(request);
  check();
  if (result.status === "unknown" || result.workOrderId !== workOrderId || result.operationId !== ref.operationId
    || (result.status === "committed" ? result.revision !== ref.expectedRevision + 1
      : result.status !== "rejected" || result.expectedRevision !== ref.expectedRevision)
    || JSON.stringify(ref) !== JSON.stringify(pendingMaterial())) throw new Error("材料结果待核，请查询原操作");
  removeStorage(storage);
  if (pendingMaterial()) throw new Error("请保留原收据并重新核对本机记录");
  return result;
}
