/** 材料写入和上传分别保留本人原号。失应答后只观察原请求，完整正文和文件字节不写本地缓存。 */
import type { StaffUploadObservationRequest } from "@rental-os/shared";
import type { InspectionClaimMaterialCommand, InspectionClaimMaterialReceipt, InspectionClaimMaterialsView, LocalStaffImage } from "@rental-os/rental-core/clients/staff";
import { claimMaterials } from "../../api/claim-materials";
import { completeObservedStaffUpload, observeOriginalStaffUpload, uploadStaffImage } from "../../api/uploads";
import { isStaffUploadObservationRequest } from "../../components/ai-native/inspection-wire";
import { newKey } from "../../core/keys";
import { can, currentSession } from "../../core/session";
import { readRequiredStorage, removeStorage, STORAGE_KEYS, writeRequiredStorage } from "../../core/storage";

export const originalId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/u;
export const operationId = /^[A-Za-z0-9_-]{1,128}$/u;
const validId = (value: unknown): value is string => typeof value === "string" && originalId.test(value);
type Source = InspectionClaimMaterialsView["sources"][number];
type Subject = { orderId: string; caseId: string };
type Scope = Subject & { actor: string };
type Reference = { orderId: string; caseId: string; operationId: string; action: InspectionClaimMaterialCommand["action"];
  expectedRevision: number; fileAssetId?: string };
export type MaterialOperationReceipt = Exclude<InspectionClaimMaterialReceipt, { status: "unknown" }>
  & { referenceCleanupPending?: true; uploadSelectionRetained?: true };
type Upload = { orderId: string; caseId: string; source: Source; operationKey: string; file: StaffUploadObservationRequest["file"];
  sessionId: string | null; fileAssetId: string | null; completed: boolean };

export function canReadClaimMaterials() {
  const session = currentSession();
  return !!session?.tenant.tenantId && !!session.currentWorkspaceId && !session.user.mustChangePassword
    && can("rental-os:order:view") && can("rental-core:claim:view");
}

function owner() {
  const session = currentSession();
  if (!session || !canReadClaimMaterials()) throw new Error("请核对原订单及案件读取权限");
  return JSON.stringify([session.tenant.tenantId, session.currentWorkspaceId, session.user.id]);
}
function stored<T>(key: string) {
  const value = readRequiredStorage(key);
  if (value === undefined) return {} as Record<string, T>;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("原操作记录无法核对，请保留本机记录");
  return value as Record<string, T>;
}
function subjectScope(orderId: string, caseId: string): Scope {
  if (!validId(orderId) || !validId(caseId)) throw new Error("请先核对原订单和案件");
  return { actor: owner(), orderId, caseId };
}
const subjectKey = (scope: Scope) => JSON.stringify([scope.actor, scope.orderId, scope.caseId]);
function pending<T extends Subject>(key: string, orderId: string, caseId?: string): T | undefined {
  const actor = owner(), map = stored<T>(key);
  if (!validId(orderId) || caseId !== undefined && !validId(caseId)) throw new Error("请核对原订单和案件");
  const legacy = map[actor];
  if (legacy !== undefined && (!legacy || !validId(legacy.orderId) || !validId(legacy.caseId)))
    throw new Error("原操作记录无法核对，请保留本机记录");
  const ref = caseId ? map[subjectKey({ actor, orderId, caseId })]
    : Object.entries(map).find(([slot, row]) => row?.orderId === orderId && validId(row.caseId)
      && slot === subjectKey({ actor, orderId, caseId: row.caseId }))?.[1];
  if (ref && (ref.orderId !== orderId || caseId !== undefined && ref.caseId !== caseId))
    throw new Error("原操作与当前订单、案件不一致，请保留原号");
  if (legacy?.orderId !== orderId || caseId !== undefined && legacy.caseId !== caseId) return ref;
  // 存量单槽引用继续可读。同案存在两笔不同引用时保全两笔，拒绝覆盖。
  if (ref?.caseId === legacy.caseId && JSON.stringify(ref) !== JSON.stringify(legacy))
    throw new Error("本案存在不同的原操作引用，请保留原号核对");
  return legacy;
}
function save<T extends Subject>(key: string, scope: Scope, value: T | undefined) {
  const map = stored<T>(key);
  const slot = subjectKey(scope), legacy = map[scope.actor];
  if (value === undefined) delete map[slot];
  else map[slot] = value;
  if (legacy?.orderId === scope.orderId && legacy.caseId === scope.caseId) delete map[scope.actor];
  if (Object.keys(map).length) writeRequiredStorage(key, map);
  else removeStorage(key);
  if (JSON.stringify(pending<T>(key, scope.orderId, scope.caseId)) !== JSON.stringify(value))
    throw new Error("无法保留或清除原操作，请保留原号");
}
export function pendingMaterialOperation(orderId: string, caseId?: string) {
  const ref = pending<Reference>(STORAGE_KEYS.claimMaterials, orderId, caseId);
  if (ref === undefined) return;
  if (!ref || !validId(ref.orderId) || !validId(ref.caseId) || typeof ref.operationId !== "string" || !operationId.test(ref.operationId)
    || !["attach", "disclose", "withdraw"].includes(ref.action) || !Number.isSafeInteger(ref.expectedRevision)
    || ref.expectedRevision < 1 || Object.keys(ref).length !== (ref.fileAssetId === undefined ? 5 : 6)
    || ref.fileAssetId !== undefined && (ref.action !== "attach" || !validId(ref.fileAssetId)))
    throw new Error("材料原号无法核对，请保留本机记录");
  return ref;
}
export async function handleMaterialOperation(current: () => boolean, orderId: string, caseId: string,
  command: InspectionClaimMaterialCommand | string): Promise<MaterialOperationReceipt> {
  const scope = subjectScope(orderId, caseId);
  const check = () => { if (!current() || scope.actor !== owner()) throw new Error("本人或地点已变化，请回原案件核对"); };
  check();
  let ref = pendingMaterialOperation(orderId, caseId);
  if (typeof command !== "string") {
    if (ref || !can("rental-core:claim:manage") || command.action !== "attach" && !can("rental-core:claim:disclose"))
      throw new Error("请先核对材料办理权限和原号");
    ref = { orderId, caseId, operationId: command.operationId, action: command.action, expectedRevision: command.expectedRevision,
      ...(command.action === "attach" ? { fileAssetId: command.fileAssetId } : {}) };
    save(STORAGE_KEYS.claimMaterials, scope, ref);
  } else if (!operationId.test(command) || ref && (ref.orderId !== orderId || ref.caseId !== caseId || ref.operationId !== command)) {
    throw new Error("请回原订单和案件核对待查操作");
  }
  const id = typeof command === "string" ? command : command.operationId;
  const result = typeof command === "string" ? await claimMaterials.original(orderId, caseId, id)
    : await claimMaterials.record(orderId, caseId, command);
  check();
  if (result.status === "unknown") throw new Error("原材料结果仍未知，请保留原号继续核对");
  if (result.orderId !== orderId || result.caseId !== caseId || result.operationId !== id
    || !["attach", "disclose", "withdraw"].includes(result.action)
    || (result.status === "committed" ? !Number.isSafeInteger(result.revision) || result.revision < 1
      || !/^[a-f0-9]{64}$/u.test(result.materialId) || !Number.isFinite(Date.parse(result.recordedAt))
      : result.status !== "rejected" || !Number.isSafeInteger(result.expectedRevision) || result.expectedRevision < 1
        || typeof result.message !== "string" || !result.message.trim())
    || ref && (result.action !== ref.action || JSON.stringify(ref) !== JSON.stringify(pendingMaterialOperation(orderId, caseId))
      || (result.status === "committed" ? result.revision !== ref.expectedRevision + 1 : result.expectedRevision !== ref.expectedRevision)))
    throw new Error("原收据与待查操作不一致，请保留原号");
  try {
    let uploadSelectionRetained: true | undefined;
    const upload = result.status === "committed" && ref?.action === "attach" ? pendingMaterialUpload(orderId, caseId) : undefined;
    if (upload && ref) {
      // 旧引用缺少文件定位时保留上传选择，不能清除同案后来选择的另一份文件。
      if (ref.fileAssetId && upload.completed && upload.fileAssetId === ref.fileAssetId)
        finishMaterialUpload(orderId, caseId, ref.fileAssetId);
      else uploadSelectionRetained = true;
    }
    if (ref) save(STORAGE_KEYS.claimMaterials, scope, undefined);
    return { ...result, ...(uploadSelectionRetained ? { uploadSelectionRetained } : {}) };
  } catch {
    return { ...result, referenceCleanupPending: true };
  }
}

export function pendingMaterialUpload(orderId: string, caseId?: string) {
  const ref = pending<Upload>(STORAGE_KEYS.claimMaterialUploads, orderId, caseId);
  if (ref === undefined) return;
  if (!ref || Object.keys(ref).length !== 8 || !validId(ref.orderId) || !validId(ref.caseId) || !validId(ref.operationKey)
    || !validId(ref.source?.source?.inspectionId) || !Number.isSafeInteger(ref.source.source.exceptionIndex)
    || ref.source.source.exceptionIndex < 0 || !validId(ref.source.locationId) || !validId(ref.source.uploadBatchId)
    || !["pickup", "return"].includes(ref.source.stage) || typeof ref.completed !== "boolean"
    || ref.sessionId !== null && !validId(ref.sessionId) || ref.fileAssetId !== null && !validId(ref.fileAssetId)
    || ref.completed && (!ref.sessionId || !ref.fileAssetId)
    || !isStaffUploadObservationRequest({ reference: { idempotencyKey: ref.operationKey }, file: ref.file }))
    throw new Error("原上传引用无法核对，请保留本机记录");
  const binding = claimMaterials.uploadBinding(ref.orderId, ref.source);
  if (ref.file.businessType !== binding.businessType || ref.file.businessId !== binding.businessId
    || ref.file.uploadScene !== binding.uploadScene || JSON.stringify(ref.file.metadata) !== JSON.stringify(binding.metadata))
    throw new Error("原上传与案件来源不一致，请保留原号");
  return ref;
}

export async function uploadMaterial(current: () => boolean, orderId: string, caseId: string, source: Source, image: LocalStaffImage) {
  const scope = subjectScope(orderId, caseId);
  const check = () => { if (!current() || scope.actor !== owner() || !can("rental-core:claim:manage")) throw new Error("补件页面或权限已变化"); };
  check();
  if (pendingMaterialUpload(orderId, caseId) || pendingMaterialOperation(orderId, caseId)) throw new Error("请先核对本案原上传和材料原操作");
  const binding = claimMaterials.uploadBinding(orderId, source);
  const ref: Upload = { orderId, caseId, source, operationKey: newKey("claim-upload"), sessionId: null, fileAssetId: null, completed: false,
    file: { businessModule: "rental-core", ...binding, fileName: image.fileName, mimeType: image.mimeType, sizeBytes: image.size } };
  save(STORAGE_KEYS.claimMaterialUploads, scope, ref);
  const file = await uploadStaffImage({ ...image, ...binding }, { operationKey: ref.operationKey, current,
    onReference: original => {
      check();
      if (pendingMaterialUpload(orderId, caseId)?.operationKey !== ref.operationKey) throw new Error("原上传已变化，请核对原号");
      ref.sessionId = original.sessionId; ref.fileAssetId = original.fileAssetId; ref.completed = original.stage === "completed";
      save(STORAGE_KEYS.claimMaterialUploads, scope, ref);
    } });
  check();
  if (!ref.completed || file.id !== ref.fileAssetId) throw new Error("原上传结果尚不可核对");
  if (file.status !== "active" || file.storageProvider !== "s3_compatible") {
    ref.completed = false;
    save(STORAGE_KEYS.claimMaterialUploads, scope, ref);
    throw new Error("原存储未提供可核对的真实文件，请保留原上传号");
  }
  return ref;
}

export async function verifyMaterialUpload(current: () => boolean, orderId: string, caseId: string) {
  const scope = subjectScope(orderId, caseId), ref = pendingMaterialUpload(orderId, caseId);
  const check = () => {
    if (!current() || scope.actor !== owner()
      || JSON.stringify(ref) !== JSON.stringify(pendingMaterialUpload(orderId, caseId))) throw new Error("原上传或当前权限已变化");
  };
  check();
  if (!ref || ref.orderId !== orderId || ref.caseId !== caseId) throw new Error("请回原订单和案件核对上传");
  const observation = await observeOriginalStaffUpload({ reference: { idempotencyKey: ref.operationKey }, file: ref.file }, { current });
  check();
  if (observation.state !== "observed" || observation.session.mode !== "provider") throw new Error("尚无可核验的真实原上传，请保留原引用");
  if (ref.sessionId && ref.sessionId !== observation.session.sessionId || ref.fileAssetId && ref.fileAssetId !== observation.session.fileAssetId)
    throw new Error("原上传文件或会话不一致");
  // 已冻结或完成的原结果沿当前读权恢复，尚未冻结的办理仍须补件写权。
  if (observation.session.status === "pending_upload" && !can("rental-core:claim:manage"))
    throw new Error("原上传尚未冻结，缺少当前补件办理权限，请保留原号");
  const file = await completeObservedStaffUpload(observation, { current });
  check();
  if (file.id !== observation.session.fileAssetId || file.status !== "active" || file.storageProvider !== "s3_compatible")
    throw new Error("原文件核验结果或真实存储不可核对");
  const completed = { ...ref, sessionId: observation.session.sessionId, fileAssetId: file.id, completed: true };
  save(STORAGE_KEYS.claimMaterialUploads, scope, completed);
  return completed;
}
function finishMaterialUpload(orderId: string, caseId: string, fileAssetId: string) {
  const scope = subjectScope(orderId, caseId), ref = pendingMaterialUpload(orderId, caseId);
  if (!ref) return;
  if (ref.orderId !== orderId || ref.caseId !== caseId || !ref.completed || ref.fileAssetId !== fileAssetId)
    throw new Error("已核补件与本机上传引用不同，请保留原号核对");
  save(STORAGE_KEYS.claimMaterialUploads, scope, undefined);
}

/** 仅结束已核终态的本机待关联选择，原文件和服务端历史继续保留。未知上传不能换号。 */
export async function endMaterialUpload(current: () => boolean, orderId: string, caseId: string) {
  const scope = subjectScope(orderId, caseId), ref = pendingMaterialUpload(orderId, caseId);
  const check = () => {
    if (!current() || scope.actor !== owner() || pendingMaterialOperation(orderId, caseId)
      || JSON.stringify(ref) !== JSON.stringify(pendingMaterialUpload(orderId, caseId))) throw new Error("原上传或材料办理已变化");
  };
  check();
  if (!ref || ref.orderId !== orderId || ref.caseId !== caseId) throw new Error("请回原案件核对上传");
  const result = await observeOriginalStaffUpload({ reference: { idempotencyKey: ref.operationKey }, file: ref.file }, { current });
  check();
  if (result.state !== "observed" || !["completed", "failed"].includes(result.session.status))
    throw new Error("原上传仍待核，须继续保留原号");
  if (ref.sessionId && ref.sessionId !== result.session.sessionId || ref.fileAssetId && ref.fileAssetId !== result.session.fileAssetId)
    throw new Error("原上传文件或会话不一致");
  save(STORAGE_KEYS.claimMaterialUploads, scope, undefined);
}
