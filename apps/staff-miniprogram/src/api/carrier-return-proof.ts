/** 仓库实收附件沿原归还场景和交接批次上传。这里只保存原上传定位，实收仍由原检查办理。 */
import type { RentalOrder, StaffUploadObservationRequest } from "@rental-os/shared";
import { carrierId } from "./carrier-shipment";
import { completeObservedStaffUpload, observeOriginalStaffUpload, uploadStaffImage,
  type LocalStaffImage, type StaffUploadReference } from "./uploads";
import { isStaffUploadObservationRequest } from "../components/ai-native/inspection-wire";
import { newKey } from "../core/keys";
import { can, currentSession } from "../core/session";
import { readRequiredStorage, STORAGE_KEYS, writeRequiredStorage } from "../core/storage";

interface ProofLocator {
  orderUpdatedAt: string;
  file: StaffUploadObservationRequest["file"];
  reference: StaffUploadReference;
  fileAssetId: string | null;
}
type Proofs = Record<string, ProofLocator>;
function proofs(): Proofs {
  const value = readRequiredStorage(STORAGE_KEYS.carrierReturnProofs);
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("仓库实收原上传定位不可读");
  return value as Proofs;
}
export function carrierReturnProof(order: RentalOrder, batchId: string, visible: () => boolean) {
  const session = currentSession();
  if (!session || !carrierId(batchId) || order.tenantId !== session.tenant.tenantId || order.fulfillmentMode !== "carrier_shipping")
    throw new Error("本单原仓库验收批次不可核对");
  const key = JSON.stringify([session.tenant.tenantId, session.currentWorkspaceId, session.user.id, order.id, batchId]);
  const current = () => visible() && can("rental-os:order:view") && can("rental-os:order:return")
    && currentSession()?.tenant.tenantId === session.tenant.tenantId && currentSession()?.user.id === session.user.id
    && currentSession()?.currentWorkspaceId === session.currentWorkspaceId;
  const check = () => { if (!current()) throw new Error("仓库验收页面或当前权限已改变，请只核原上传"); };
  const read = (): ProofLocator | undefined => {
    check();
    const source = proofs()[key];
    if (source === undefined) return;
    if (!source || typeof source !== "object" || Object.keys(source).length !== 4 || !source.reference
      || !carrierId(source.reference.operationKey) || source.reference.sessionId !== null && !carrierId(source.reference.sessionId)
      || source.reference.fileAssetId !== null && !carrierId(source.reference.fileAssetId)
      || !["registering", "reading_file", "uploading", "verifying", "completed"].includes(source.reference.stage)
      || typeof source.orderUpdatedAt !== "string" || !Number.isFinite(Date.parse(source.orderUpdatedAt))
      || source.fileAssetId !== null && (!carrierId(source.fileAssetId) || source.fileAssetId !== source.reference.fileAssetId)
      || !isStaffUploadObservationRequest({ reference: { idempotencyKey: source.reference.operationKey }, file: source.file })
      || source.file.businessType !== "rental_order" || source.file.businessId !== order.id || source.file.uploadScene !== "return-evidence"
      || source.file.metadata?.handoverStage !== "return" || source.file.metadata?.handoverBatchId !== batchId)
      throw new Error("本批仓库实收原上传描述不可核对，请保留原定位");
    return source;
  };
  const save = (source: ProofLocator) => {
    check();
    const values = proofs(), existing = values[key];
    if (existing && (existing.reference.operationKey !== source.reference.operationKey
      || JSON.stringify(existing.file) !== JSON.stringify(source.file) || existing.orderUpdatedAt !== source.orderUpdatedAt))
      throw new Error("本批原上传定位已变化，请重新读取原号");
    writeRequiredStorage(STORAGE_KEYS.carrierReturnProofs, { ...values, [key]: source });
  };
  const observe = async () => {
    const source = read();
    if (!source) throw new Error("本批没有可查的仓库实收原上传号");
    const result = await observeOriginalStaffUpload({ reference: { idempotencyKey: source.reference.operationKey }, file: source.file }, { current });
    check();
    if (source.reference.sessionId && result.state === "observed" && result.session.sessionId !== source.reference.sessionId
      || source.reference.fileAssetId && result.state === "observed" && result.session.fileAssetId !== source.reference.fileAssetId)
      throw new Error("原上传号返回了不一致的文件或会话，请保留原定位");
    if (result.state === "observed" && result.session.status === "completed" && result.session.fileStatus === "active")
      save({ ...source, reference: { ...source.reference, sessionId: result.session.sessionId,
        fileAssetId: result.session.fileAssetId, stage: "completed" }, fileAssetId: result.session.fileAssetId });
    return result;
  };
  return {
    read,
    fileId() {
      const source = read();
      return source?.orderUpdatedAt === order.updatedAt ? source.fileAssetId ?? "" : "";
    },
    observe,
    async upload(file: LocalStaffImage, onAbort: (abort: (() => void) | null) => void) {
      check();
      if (read()) throw new Error("本批已有仓库实收上传定位，请先核原号，不另行上传");
      let source: ProofLocator = {
        orderUpdatedAt: order.updatedAt,
        file: { businessModule: "rental-core", businessType: "rental_order", businessId: order.id, fileName: file.fileName,
          mimeType: file.mimeType, sizeBytes: file.size, uploadScene: "return-evidence",
          metadata: { handoverStage: "return", handoverBatchId: batchId } },
        reference: { operationKey: newKey("warehouse-proof"), sessionId: null, fileAssetId: null, stage: "registering" },
        fileAssetId: null
      };
      save(source);
      const asset = await uploadStaffImage({ ...file, businessType: "rental_order", businessId: order.id,
        uploadScene: "return-evidence", metadata: source.file.metadata }, {
        operationKey: source.reference.operationKey, current, onAbort,
        onReference: reference => { source = { ...source, reference }; save(source); }
      });
      check();
      if (asset.id !== source.reference.fileAssetId || asset.status !== "active") throw new Error("仓库实收原文件尚未核验完成");
      save({ ...source, fileAssetId: asset.id });
    },
    async verify() {
      const observation = await observe();
      check();
      if (observation.state !== "observed" || observation.session.status === "failed"
        || !["pending_upload", "active"].includes(observation.session.fileStatus))
        throw new Error("原上传尚无可核验文件，保留原号，不重新上传");
      const asset = await completeObservedStaffUpload(observation, { current });
      check();
      const source = read();
      if (!source || asset.id !== observation.session.fileAssetId || asset.status !== "active")
        throw new Error("仓库实收原文件与原上传定位不一致");
      save({ ...source, reference: { ...source.reference, sessionId: observation.session.sessionId,
        fileAssetId: asset.id, stage: "completed" }, fileAssetId: asset.id });
    }
  };
}
