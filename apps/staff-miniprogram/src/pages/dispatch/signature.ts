/** 回收现场签字绑定原订单及本次调度操作。只留原上传描述，无本地照片、上传地址或客户资料。 */
import type { DispatchRouteDetail } from "@rental-os/rental-core/clients/staff";
import { ownsTask, taskStorage } from "../../api/dispatch";
import { completeObservedStaffUpload, observeOriginalStaffUpload, uploadStaffImage } from "../../api/uploads";
import { newKey } from "../../core/keys";
import { can } from "../../core/session";
import { readRequiredStorage, removeStorage, writeRequiredStorage } from "../../core/storage";

type Signature = { operationId: string; uploadKey: string; size: number; fileName: string; orderId: string; fileId?: string };
export function canSignCollection() {
  return can("rental-os:order:return", "rental-os:order:pickup");
}
export function collectionSignature(route: DispatchRouteDetail, current: () => boolean) {
  const site = route.plan.locationId, stop = route.plan.stops[route.stop - 1];
  if (route.state !== "in_review" || route.action !== "arrive" || stop?.source.direction !== "collection")
    throw new Error("请先核对回收站点及到场记录");
  const orderId = stop.source.orderId;
  const key = taskStorage(site) + ":signature:" + JSON.stringify([route.routeId, route.revision]);
  const valid = () => current() && ownsTask(route, site, route.routeId) && canSignCollection();
  const check = () => { if (!valid()) throw new Error("请重新核对当前人员、原订单和签字权限"); };
  const read = () => {
    check();
    const row = readRequiredStorage(key) as Signature | undefined;
    if (row === undefined) return;
    if (!row || row.orderId !== orderId || !/^dispatch-[a-z0-9]+-[a-z0-9]{16}$/.test(row.operationId)
      || !/^dispatch-sign-[a-z0-9]+-[a-z0-9]{16}$/.test(row.uploadKey) || row.fileName !== row.uploadKey + ".png"
      || !Number.isSafeInteger(row.size) || row.size <= 0 || row.fileId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/.test(row.fileId))
      throw new Error("回收签字的原上传依据无法核对，请保留原记录");
    return row;
  };
  const describe = (row: Signature) => ({ businessModule: "rental-core" as const, businessType: "rental_order" as const,
    businessId: orderId, uploadScene: "handover-signature" as const, fileName: row.fileName, mimeType: "image/png",
    sizeBytes: row.size, metadata: { handoverStage: "return" as const, handoverBatchId: row.operationId } });
  const save = (row: Signature, fileId: string) => {
    if (JSON.stringify(read()) !== JSON.stringify(row)) throw new Error("本次签字引用已变化，请读取原上传");
    writeRequiredStorage(key, { ...row, fileId });
    return read();
  };
  async function upload(path: string, onAbort: (stop: (() => void) | null) => void) {
    check();
    const size = await new Promise<number>((resolve, reject) => wx.getFileSystemManager().getFileInfo({ filePath: path,
      success: file => resolve(file.size), fail: () => reject(new Error("签字图片无法读取，请重签")) }));
    if (read() || !size) throw new Error("请核对原签字，不能重复上传");
    const uploadKey = newKey("dispatch-sign");
    const row = { orderId, size, uploadKey, operationId: newKey("dispatch"), fileName: uploadKey + ".png" };
    writeRequiredStorage(key, row);
    const file = await uploadStaffImage({ ...describe(row), path, size }, { current: valid, operationKey: uploadKey, onAbort });
    return save(row, file.id);
  }
  async function recover() {
    const row = read();
    if (!row || row.fileId) throw new Error("原签字状态已变化，请重新核对");
    const observation = await observeOriginalStaffUpload({ reference: { idempotencyKey: row.uploadKey }, file: describe(row) }, { current: valid });
    check();
    if (observation.state !== "observed") throw new Error("原签字上传仍待核实，请保留原号，稍后再查");
    if (JSON.stringify(read()) !== JSON.stringify(row)) throw new Error("原签字已变化，请返回重新读取");
    if (observation.session.status === "failed") {
      removeStorage(key);
      throw new Error("原签字上传已确认失败，请重新现场签字");
    }
    const asset = await completeObservedStaffUpload(observation, { current: valid });
    return save(row, asset.id);
  }
  return { read, upload, recover };
}

// 仅在原调度收据已明确时清除其签字定位，页面中断或撤权保留原号。
export function finishCollection(site: string, routeId: string, revision: number, operationId: string) {
  const key = taskStorage(site) + ":signature:" + JSON.stringify([routeId, revision]);
  const row = readRequiredStorage(key) as Signature | undefined;
  if (row?.operationId === operationId) removeStorage(key);
}
