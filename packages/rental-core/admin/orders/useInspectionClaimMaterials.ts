/** 材料沿原案件修订和原号办理。只保留恢复定位，换身份、隐藏及读取失败均撤去旧原件。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { formSnapshotFingerprint } from "@rental-os/platform-admin/forms";
import { CLAIM_DISCLOSE, CLAIM_MANAGE, CLAIM_VIEW, assetProfileId, claimMaterialHash, claimOperationId,
  inspectionClaimMaterialCommand } from "@rental-os/rental-core";
import { createRentalStaffClaimMaterialsApi, type InspectionClaimMaterialCommand, type InspectionClaimMaterialReceipt,
  type InspectionClaimMaterialsView } from "@rental-os/rental-core/clients/staff";
import { rentalOrderSessionIdentity, rentalOrderSessionScope, useRentalOrderContext } from "./page-context";
import { useClaimMaterialText } from "./inspection-claim-material-messages";
import { clearAttachedMaterialUpload } from "./useInspectionClaimMaterialUpload";

export type ClaimMaterialsProps = { orderId: string; caseId: string; scope: string; revision: number };
type Reference = { operationId: string; action: InspectionClaimMaterialCommand["action"]; expectedRevision: number;
  materialId: string | null; fileAssetId: string | null };
export type MaterialReceipt = Exclude<InspectionClaimMaterialReceipt, { status: "unknown" }> & { referenceCleanupPending?: true };
const same = (left: unknown, right: unknown) => formSnapshotFingerprint(left) === formSnapshotFingerprint(right);

function isMaterialReadDenied(error: unknown) {
  const failure = error as { response?: { status?: number }; status?: number } | undefined;
  const status = failure?.response?.status ?? failure?.status;
  return status === 401 || status === 403 || status === 404;
}

function parseReference(value: unknown): Reference | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Reference;
  if (Object.keys(row).length !== 5 || !claimOperationId.safeParse(row.operationId).success
    || !Number.isInteger(row.expectedRevision) || row.expectedRevision < 1 || row.expectedRevision > 2147483646) return null;
  if (row.action === "attach") return row.materialId === null && assetProfileId.safeParse(row.fileAssetId).success ? row : null;
  return (row.action === "disclose" || row.action === "withdraw") && row.fileAssetId === null
    && claimMaterialHash.safeParse(row.materialId).success ? row : null;
}

function validView(view: InspectionClaimMaterialsView, props: ClaimMaterialsProps) {
  return view?.orderId === props.orderId && view.caseId === props.caseId && Number.isSafeInteger(view.revision)
    && view.revision >= props.revision && claimMaterialHash.safeParse(view.sourceVersion).success
    && Array.isArray(view.sources) && Array.isArray(view.materials)
    && new Set(view.sources.map(row => JSON.stringify(row.source))).size === view.sources.length
    && view.sources.every(row => assetProfileId.safeParse(row.source?.inspectionId).success
      && Number.isSafeInteger(row.source.exceptionIndex) && row.source.exceptionIndex >= 0
      && ["pickup", "return"].includes(row.stage) && assetProfileId.safeParse(row.locationId).success
      && /^claim_material_[a-f0-9]{64}$/u.test(row.uploadBatchId))
    && new Set(view.materials.map(row => row.materialId)).size === view.materials.length
    && view.materials.every(row => claimMaterialHash.safeParse(row.materialId).success
      && view.sources.some(source => same(source.source, row.source))
      && ["original", "supplement"].includes(row.kind) && ["internal", "order_customer"].includes(row.visibility)
      && Array.isArray(row.history) && row.history.every(step => ["attach", "disclose", "withdraw"].includes(step.action)
        && Number.isSafeInteger(step.revision) && step.revision > 0 && Number.isFinite(Date.parse(step.recordedAt))
        && typeof step.reason === "string") && (!row.available || claimMaterialHash.safeParse(row.contentHash).success
        && ["image/jpeg", "image/png"].includes(row.mediaType ?? "") && Number.isSafeInteger(row.sizeBytes)
        && row.sizeBytes! > 0 && row.sizeBytes! <= 20 * 1024 * 1024));
}

export function useInspectionClaimMaterials(props: ClaimMaterialsProps) {
  const context = useRentalOrderContext(), t = useClaimMaterialText();
  const { orderId, caseId, scope } = props, { session, getSession, runtime, references, requestOriginal } = context;
  const owner = rentalOrderSessionScope(session);
  const key = owner && "rental:claim-material:v1:" + JSON.stringify([owner, orderId, caseId]);
  const active = useRef(false), shown = useRef(document.visibilityState !== "hidden"), generation = useRef(0);
  const running = useRef<object | undefined>(undefined);
  const [view, setView] = useState<InspectionClaimMaterialsView>();
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState("");
  const [receipt, setReceipt] = useState<MaterialReceipt>();
  const confirmedRevision = useRef(props.revision);
  const [, render] = useState(0), snapshot = useRef(view);
  snapshot.current = view;
  let storage: Storage | undefined, locks: LockManager | undefined;
  try { storage = window.localStorage; locks = navigator.locks; } catch { /* 只读入口仍可用。 */ }
  const read = () => references.read(storage, key, parseReference);
  const saved = read();
  const visible = () => {
    const now = getSession();
    return !!key && now.sessionVerified && now.authenticated && !now.user?.isSaasAdmin
      && rentalOrderSessionIdentity(now, runtime.currentSessionEpoch()) === scope
      && now.hasPermission(CLAIM_VIEW) && now.hasPermission("rental-os:order:view")
      && now.hasPermission("system:integration:manage");
  };
  const check = () => {
    if (!active.current || !shown.current || !visible()) throw new DOMException(t("材料范围已变化，请重新读取。"), "AbortError");
  };
  const ticket = () => {
    check();
    const version = generation.current;
    return () => { check(); if (generation.current !== version) throw new DOMException("Aborted", "AbortError"); };
  };
  const api = createRentalStaffClaimMaterialsApi({
    request: (path, options) => requestOriginal(path, { method: options?.method === "POST" ? "post" : "get",
      data: options?.data, retryAuthentication: false,
      headers: options?.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : undefined }),
    readBytes: async (path, options) => {
      const current = ticket();
      if (!context.readClaimMaterial) throw new Error(t("本宿主尚未提供案件原图读取。"));
      const bytes = await context.readClaimMaterial(path, options);
      current();
      return bytes;
    }
  });
  const clear = (message = "") => {
    generation.current++;
    snapshot.current = undefined;
    setView(undefined); setProblem(message);
  };
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; generation.current++; };
  }, []);
  useEffect(() => {
    const withdraw = (message: string) => {
      // 离页后允许重新读取，旧请求仍由代次、原号和同一把锁约束，不能结束后来请求的忙碌状态。
      clear(message); running.current = undefined; setBusy(false); setReceipt(undefined); confirmedRevision.current = props.revision;
    };
    const leave = () => { shown.current = false; withdraw(t("页面返回后请重新读取案件材料。")); };
    const returned = () => { shown.current = document.visibilityState !== "hidden"; };
    const hidden = () => {
      shown.current = document.visibilityState !== "hidden";
      if (!shown.current) leave();
    };
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key === key || event.key === key + ":upload" || event.key.startsWith(key + ":upload:")) {
        withdraw(t("材料或案件修订已变化，请重新读取后办理。")); render(n => n + 1);
      }
    };
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", returned);
    window.addEventListener("storage", changed);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", returned);
      window.removeEventListener("storage", changed);
    };
  }, [key]);
  const fetchView = async () => {
    const current = ticket(), next = await api.detail(orderId, caseId);
    current();
    if (!validView(next, props) || next.revision < confirmedRevision.current)
      throw new Error(t("材料或案件修订已变化，请重新读取后办理。"));
    return next;
  };
  const refresh = async () => {
    check();
    if (running.current) return;
    const request = {};
    running.current = request; setBusy(true); clear();
    const current = ticket();
    try { const next = await fetchView(); current(); snapshot.current = next; setView(next); }
    catch (error) {
      if (running.current !== request) throw new DOMException("Aborted", "AbortError");
      if (isMaterialReadDenied(error)) { setReceipt(undefined); confirmedRevision.current = props.revision; }
      if (active.current && visible() && shown.current)
        setProblem(t("材料读取失败，请核对案件、文件及地点权限后重新读取。"));
      throw error;
    } finally {
      if (running.current === request) { running.current = undefined; if (active.current) setBusy(false); }
    }
  };
  const canWrite = (action: InspectionClaimMaterialCommand["action"], original = view) => visible()
    && !!original && original === snapshot.current && getSession().hasPermission(CLAIM_MANAGE)
    && (action === "attach" ? original.canAttach : original.canDisclose && getSession().hasPermission(CLAIM_DISCLOSE));
  const verifyCommand = (command: InspectionClaimMaterialCommand, original: InspectionClaimMaterialsView) => {
    if (!canWrite(command.action, original) || command.expectedRevision !== original.revision || command.sourceVersion !== original.sourceVersion)
      throw new Error(t("材料或案件修订已变化，请重新读取后办理。"));
    if (command.action === "attach") {
      if (!original.sources.some(row => same(row.source, command.source))) throw new Error(t("未找到本案原检查异常"));
    } else {
      const item = original.materials.find(row => row.materialId === command.materialId);
      if (!item || (command.action === "disclose"
        ? !item.available || item.visibility !== "internal" || item.contentHash !== command.contentHash : item.visibility !== "order_customer"))
        throw new Error(t("请核对原文件摘要、订单本人和现有披露状态"));
    }
  };
  const run = async (command?: InspectionClaimMaterialCommand, original?: InspectionClaimMaterialsView) => {
    const current = ticket();
    if (running.current || !storage || !locks || saved.blocked) throw new Error(t("材料原操作保存不可用，当前仅可查阅。"));
    const request = {};
    running.current = request; setBusy(true); setReceipt(undefined); setProblem("");
    try {
      const result = await locks.request(key, { ifAvailable: true }, async lock => {
        current();
        const state = read(), ref: Reference | null = command ? parseReference({ operationId: command.operationId, action: command.action,
          expectedRevision: command.expectedRevision, materialId: command.action === "attach" ? null : command.materialId,
          fileAssetId: command.action === "attach" ? command.fileAssetId : null }) : state.pending;
        if (!lock || state.blocked || !ref || (command ? !!state.pending : !same(state.pending, saved.pending)))
          throw new Error(t("材料办理结果待核，请保留原操作号。"));
        if (command) {
          if (!original || !inspectionClaimMaterialCommand.safeParse(command).success) throw new Error(t("请核对原检查、材料及办理依据。"));
          verifyCommand(command, original);
          const latest = await fetchView(); current();
          if (latest.revision !== original.revision || latest.sourceVersion !== original.sourceVersion) {
            clear(t("材料或案件修订已变化，请重新读取后办理。"));
            throw new Error(t("材料或案件修订已变化，请重新读取后办理。"));
          }
          verifyCommand(command, original);
          references.retain(storage, key, ref);
          render(n => n + 1);
        } else if (ref.action !== "attach" && !getSession().hasPermission(CLAIM_DISCLOSE)) {
          throw new Error(t("当前账号缺少案件原材料读取权限。"));
        }
        current();
        const answer = await (command ? api.record(orderId, caseId, command) : api.original(orderId, caseId, ref.operationId));
        current();
        if (answer.status === "unknown" || answer.orderId !== orderId || answer.caseId !== caseId || answer.action !== ref.action
          || answer.operationId !== ref.operationId || (answer.status === "committed"
            ? answer.revision !== ref.expectedRevision + 1 || !claimMaterialHash.safeParse(answer.materialId).success
              || !!ref.materialId && answer.materialId !== ref.materialId || !Number.isFinite(Date.parse(answer.recordedAt))
            : answer.status !== "rejected" || answer.expectedRevision !== ref.expectedRevision
              || typeof answer.message !== "string" || !answer.message.trim())) throw new Error(t("材料办理结果待核，请保留原操作号。"));
        try {
          // 同一原号锁内核销已关联上传。清理失败时保留材料原号，供下次复读收据后继续清理。
          if (answer.status === "committed" && ref.action === "attach")
            clearAttachedMaterialUpload({ check, key, storage, references }, ref.fileAssetId);
          references.clear(storage, key, ref);
          return answer;
        } catch {
          return { ...answer, referenceCleanupPending: true as const };
        }
      });
      current(); setReceipt(result); snapshot.current = undefined; setView(undefined);
      if (result.status === "committed") confirmedRevision.current = Math.max(confirmedRevision.current, result.revision);
      try { const next = await fetchView(); current(); snapshot.current = next; setView(next); }
      catch (error) {
        current();
        if (isMaterialReadDenied(error)) throw error;
        setProblem(t("原操作结果已核实，最新材料清单读取失败，请重新读取。"));
      }
      return result;
    } catch (error) {
      if (running.current !== request) throw new DOMException("Aborted", "AbortError");
      if (isMaterialReadDenied(error)) { setReceipt(undefined); confirmedRevision.current = props.revision; }
      if (active.current && visible() && shown.current) {
        const retained = read();
        clear(t(retained.pending || retained.blocked ? "材料办理结果待核，请保留原操作号。" : "材料或案件修订已变化，请重新读取后办理。"));
      }
      throw error;
    } finally {
      if (running.current === request) {
        running.current = undefined; if (active.current) { setBusy(false); render(n => n + 1); }
      }
    }
  };
  return { context, api, t, key, storage, locks, references, view, snapshot, busy, problem, receipt,
    pending: saved.pending, blocked: saved.blocked || !storage || !locks, visible: visible(), canWrite, check, ticket, refresh, run,
    invalidate: () => { clear(t("材料读取失败，请核对案件、文件及地点权限后重新读取。")); setReceipt(undefined); } };
}

export type ClaimMaterialsWork = ReturnType<typeof useInspectionClaimMaterials>;
