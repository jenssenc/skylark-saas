/** 补件复用后台原文件上传及冻结完成。临时PUT只派发一次，恢复沿原键和原会话。 */
import { useLayoutEffect, useRef, useState } from "react";
import { formSnapshotFingerprint } from "@rental-os/platform-admin/forms";
import type { CreateFileUploadSessionRequest, FileAssetSummary, FileUploadSessionSummary } from "@rental-os/platform-contracts/files";
import { assetProfileId, claimMaterialHash, claimOperationId } from "@rental-os/rental-core";
import type { InspectionClaimMaterialsView } from "@rental-os/rental-core/clients/staff";
import { originalEvidencePutTarget } from "./original-exchange-inspection-media";
import { returnOperationHash } from "./return-operation-reference";
import type { ClaimMaterialsWork } from "./useInspectionClaimMaterials";
import type { RentalOrderReferenceJournal, RentalOrderReferenceStorage } from "./page-context";

type Source = InspectionClaimMaterialsView["sources"][number];
type UploadPhase = "create_attempted" | "registered" | "put_attempted" | "complete_attempted" | "completed";
type UploadReference = { operationId: string; source: Source; fileNameHash: string; mimeType: string; sizeBytes: number;
  checksum: string; phase: UploadPhase; sessionId: string | null; fileAssetId: string | null };
const phases: UploadPhase[] = ["create_attempted", "registered", "put_attempted", "complete_attempted", "completed"];
const same = (left: unknown, right: unknown) => formSnapshotFingerprint(left) === formSnapshotFingerprint(right);
export const materialSourceKey = (source: Source["source"]) => JSON.stringify([source.inspectionId, source.exceptionIndex]);
type Declaration = Pick<UploadReference, "operationId" | "fileNameHash" | "mimeType" | "sizeBytes" | "checksum">;
type PhaseReference = Pick<UploadReference, "operationId" | "phase" | "sessionId" | "fileAssetId">;

function parseDeclaration(value: unknown): Declaration | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Declaration;
  if (Object.keys(row).length !== 5 || !claimOperationId.safeParse(row.operationId).success
    || !claimMaterialHash.safeParse(row.checksum).success
    || !claimMaterialHash.safeParse(row.fileNameHash).success
    || !["image/jpeg", "image/png"].includes(row.mimeType) || !Number.isSafeInteger(row.sizeBytes)
    || row.sizeBytes < 1 || row.sizeBytes > 20 * 1024 * 1024) return null;
  return row;
}
function parseSource(value: unknown): Source | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = value as Source;
  if (Object.keys(source).length !== 4 || !assetProfileId.safeParse(source.source?.inspectionId).success
    || !Number.isSafeInteger(source.source.exceptionIndex)
    || source.source.exceptionIndex < 0 || !["pickup", "return"].includes(source.stage)
    || !assetProfileId.safeParse(source.locationId).success || !/^claim_material_[a-f0-9]{64}$/u.test(source.uploadBatchId)) return null;
  return source;
}
function parsePhase(value: unknown): PhaseReference | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as PhaseReference;
  if (Object.keys(row).length !== 4 || !claimOperationId.safeParse(row.operationId).success || !phases.slice(1).includes(row.phase)) return null;
  return assetProfileId.safeParse(row.sessionId).success && assetProfileId.safeParse(row.fileAssetId).success ? row : null;
}

// 公共引用仅允许原值写入。各阶段追加独立定位，避免覆盖未知上传或先删后写丢失原号。
function readUpload(references: RentalOrderReferenceJournal, storage: RentalOrderReferenceStorage | undefined,
  key: string): { pending: UploadReference | null; blocked: boolean } {
  const first = references.read(storage, key, parseDeclaration);
  if (first.blocked || !first.pending) return { pending: null, blocked: first.blocked };
  const original = first.pending;
  const source = references.read(storage, key + ":" + original.operationId + ":source", parseSource);
  if (source.blocked || !source.pending) return { pending: null, blocked: true };
  let pending: UploadReference = { ...original, source: source.pending, phase: "create_attempted", sessionId: null, fileAssetId: null };
  for (const phase of phases.slice(1)) {
    const state = references.read(storage, key + ":" + original.operationId + ":" + phase, parsePhase);
    if (state.blocked) return { pending: null, blocked: true };
    const next = state.pending;
    if (!next) continue;
    const predecessor = phase === "registered" ? pending.phase === "create_attempted"
      : phase === "put_attempted" ? pending.phase === "registered"
        : phase === "complete_attempted" ? pending.phase === "registered" || pending.phase === "put_attempted"
          : pending.phase === "complete_attempted";
    if (next.operationId !== original.operationId || next.phase !== phase || !predecessor || pending.sessionId !== null && pending.sessionId !== next.sessionId
      || pending.fileAssetId !== null && pending.fileAssetId !== next.fileAssetId) return { pending: null, blocked: true };
    pending = { ...pending, ...next };
  }
  return { pending, blocked: false };
}

export function clearAttachedMaterialUpload(work: {
  check(): void; key: string; references: RentalOrderReferenceJournal; storage: RentalOrderReferenceStorage | undefined;
}, fileAssetId: string | null) {
  if (!fileAssetId) return;
  work.check();
  const key = work.key + ":upload", state = readUpload(work.references, work.storage, key);
  if (state.blocked || state.pending?.phase !== "completed" || state.pending.fileAssetId !== fileAssetId) return;
  const first = work.references.read(work.storage, key, parseDeclaration);
  if (!first.pending) return;
  // 已核实关联后才解除原上传占用。旧阶段键按原操作号清理，不触及其他标签的新上传。
  work.references.clear(work.storage, key, first.pending);
  for (const phase of phases.slice(1)) {
    const phaseKey = key + ":" + first.pending.operationId + ":" + phase;
    const entry = work.references.read(work.storage, phaseKey, parsePhase);
    if (!entry.blocked && entry.pending) work.references.clear(work.storage, phaseKey, entry.pending);
  }
  const sourceKey = key + ":" + first.pending.operationId + ":source";
  const source = work.references.read(work.storage, sourceKey, parseSource);
  if (!source.blocked && source.pending) work.references.clear(work.storage, sourceKey, source.pending);
}

export function useInspectionClaimMaterialUpload(work: ClaimMaterialsWork, view: InspectionClaimMaterialsView) {
  const { t, storage, locks, references, context } = work, key = work.key + ":upload";
  const active = useRef<AbortController | null>(null), running = useRef(false);
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState("");
  const [, render] = useState(0);
  const read = () => readUpload(references, storage, key);
  const saved = read(), pending = saved.pending;
  useLayoutEffect(() => {
    const controller = new AbortController(); active.current = controller;
    return () => controller.abort();
  }, []);
  const canAttach = (fileId: string, source: Source) => !saved.blocked && (!pending
    || pending.phase === "completed" && pending.fileAssetId === fileId && same(pending.source, source));
  const run = async (source?: Source, file?: File, signal?: AbortSignal) => {
    const mounted = active.current, originalWork = work.ticket();
    if (!mounted || running.current || work.busy || work.pending || saved.blocked || !storage || !locks)
      throw new Error(t("原上传引用无法核实，已停止补件上传。"));
    const current = () => {
      originalWork();
      if (mounted.signal.aborted || signal?.aborted || !work.canWrite("attach", view)) throw new DOMException("Aborted", "AbortError");
    };
    current(); running.current = true; setBusy(true); setNotice("");
    try {
      await locks.request(work.key, { ifAvailable: true }, async lock => {
        current();
        if (!lock) throw new Error(t("原上传结果待核，请保留原上传号并核对。"));
        const state = read();
        if (state.blocked || !same(state.pending, saved.pending)) throw new Error(t("原上传引用无法核实，已停止补件上传。"));
        let ref = state.pending;
        const retain = (next: UploadReference) => {
          current();
          const before = read();
          if (before.blocked || !same(before.pending, ref)) throw new Error(t("原上传引用无法核实，已停止补件上传。"));
          if (next.phase === "create_attempted") {
            const sourceKey = key + ":" + next.operationId + ":source";
            references.retain(storage, sourceKey, next.source);
            try {
              const { operationId, fileNameHash, mimeType, sizeBytes, checksum } = next;
              references.retain(storage, key, { operationId, fileNameHash, mimeType, sizeBytes, checksum });
            } catch (error) {
              // 尚未派发上传，清除本次独占的未关联描述；原存储错误继续交给页面。
              references.clear(storage, sourceKey, next.source);
              throw error;
            }
          } else {
            const { operationId, phase, sessionId, fileAssetId } = next;
            references.retain(storage, key + ":" + operationId + ":" + phase, { operationId, phase, sessionId, fileAssetId });
          }
          const after = read();
          if (after.blocked || !same(after.pending, next)) throw new Error(t("原上传引用无法核实，已停止补件上传。"));
          ref = next; render(n => n + 1);
        };
        if (file) {
          if (!source || !view.sources.some(row => same(row, source)) || !["image/jpeg", "image/png"].includes(file.type)
            || !file.name.trim() || file.name.trim().length > 180 || /[\u0000-\u001f\u007f]/u.test(file.name)
            || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > 20 * 1024 * 1024)
            throw new Error(t("JPEG 或 PNG，最大 20 MiB。"));
          const checksum = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer())),
            byte => byte.toString(16).padStart(2, "0")).join("");
          const fileNameHash = await returnOperationHash(file.name.trim());
          current();
          if (ref && (!same(ref.source, source) || ref.fileNameHash !== fileNameHash || ref.mimeType !== file.type
            || ref.sizeBytes !== file.size || ref.checksum !== checksum)) throw new Error(t("原上传文件或检查绑定不同，请先核对原记录。"));
          if (!ref) retain({ operationId: crypto.randomUUID(), source, fileNameHash, mimeType: file.type,
            sizeBytes: file.size, checksum, phase: "create_attempted", sessionId: null, fileAssetId: null });
        }
        if (!ref || !view.sources.some(row => same(row, ref!.source))) throw new Error(t("原上传文件或检查绑定不同，请先核对原记录。"));
        if (ref.phase === "completed") return;
        const request = context.requestOriginal;
        let upload: FileUploadSessionSummary | undefined;
        if (ref.phase === "create_attempted" || ref.phase === "registered") {
          // 原创建失联时由本人重选同一文件恢复描述；浏览器不持久化名称或字节。
          if (!file) { setNotice(t("请重选同一份原文件，沿原上传号继续。")); return; }
          const binding = work.api.uploadBinding(view.orderId, ref.source);
          const declaration: CreateFileUploadSessionRequest = { businessModule: "rental-core", ...binding,
            fileName: file.name.trim(), mimeType: ref.mimeType, sizeBytes: ref.sizeBytes,
            idempotencyKey: "claim-material:" + ref.operationId,
            metadata: { ...binding.metadata, handoverLocationId: ref.source.locationId } };
          upload = await request<FileUploadSessionSummary>("/files/upload-sessions", { method: "post", data: declaration, retryAuthentication: false });
          current();
          if (upload.mode !== "provider" || upload.provider !== "s3_compatible" || !assetProfileId.safeParse(upload.sessionId).success
            || !assetProfileId.safeParse(upload.fileAssetId).success || !["pending_upload", "freeze_pending", "completed"].includes(upload.status)
            || ref.sessionId !== null && ref.sessionId !== upload.sessionId || ref.fileAssetId !== null && ref.fileAssetId !== upload.fileAssetId)
            throw new Error(t("原文件尚未完成真实归档，请核对存储配置与原上传。"));
          retain({ ...ref, phase: "registered", sessionId: upload.sessionId, fileAssetId: upload.fileAssetId });
        }
        if (ref.phase === "registered" && upload?.status === "pending_upload") {
          if (!file) { setNotice(t("请重选同一份原文件，沿原上传号继续。")); return; }
          if (!upload.uploadUrl || !upload.uploadHeaders || !(Date.parse(upload.expiresAt) > Date.now()))
            throw new Error(t("原上传结果待核，请保留原上传号并核对。"));
          const target = originalEvidencePutTarget(upload.uploadUrl, upload.uploadHeaders, ref.mimeType);
          retain({ ...ref, phase: "put_attempted" });
          const sent = await fetch(target.url, { method: "PUT", headers: target.headers, body: file,
            signal: AbortSignal.any([mounted.signal, context.runtime.currentSessionSignal(), ...(signal ? [signal] : [])]),
            credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" });
          current();
          if (!sent.ok) throw new Error(t("原上传结果待核，请保留原上传号并核对。"));
        }
        // 原complete端口在freeze_pending或已完成时只核原冻结目标，不重新PUT临时文件。
        retain({ ...ref, phase: "complete_attempted" });
        const complete = await request<FileAssetSummary>("/files/upload-sessions/" + encodeURIComponent(ref.sessionId!) + "/complete",
          { method: "post", data: { checksum: ref.checksum }, retryAuthentication: false });
        current();
        const completedName = await returnOperationHash(complete.fileName);
        current();
        if (complete.id !== ref.fileAssetId || complete.status !== "active" || complete.businessModule !== "rental-core"
          || complete.businessType !== "rental_order" || complete.businessId !== view.orderId
          || complete.uploadScene !== ref.source.stage + "-evidence" || complete.storageProvider !== "s3_compatible"
          || complete.mimeType !== ref.mimeType || completedName !== ref.fileNameHash || complete.sizeBytes !== ref.sizeBytes
          || complete.uploadedBy !== context.getSession().user?.id)
          throw new Error(t("原文件尚未完成真实归档，请核对存储配置与原上传。"));
        retain({ ...ref, phase: "completed" });
        setNotice(t("原上传已完成，待关联本案。"));
      });
    } catch (error) {
      if (!mounted.signal.aborted) {
        setNotice(t("原上传结果待核，请保留原上传号并核对。"));
        const status = error && typeof error === "object" && "response" in error
          ? (error.response as { status?: number } | undefined)?.status : undefined;
        if (status === 401 || status === 403 || status === 404) work.invalidate();
      }
      throw error;
    } finally { running.current = false; if (!mounted.signal.aborted) { setBusy(false); render(n => n + 1); } }
  };
  return { pending, busy, notice, blocked: saved.blocked || !storage || !locks, canAttach,
    start: (source: Source, file: File, signal: AbortSignal) => run(source, file, signal), recover: () => run() };
}
