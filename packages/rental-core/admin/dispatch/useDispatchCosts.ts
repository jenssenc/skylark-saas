/** 原运输成本独立于调度执行。只保存本人原号，失联后读取原收据，身份或地点变化撤下投影。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { formSnapshotFingerprint } from "@rental-os/platform-admin/forms";
import {
  ACQUISITION_COST_VIEW, DISPATCH_COST_ACTIONS, assetProfileId, dispatchCostBasis, dispatchCostCommand,
  dispatchCostPermission, dispatchCostRecord, dispatchOperation, nextDispatchCostStatus,
  type DispatchCostAction, type DispatchCostBasis, type DispatchCostCommand, type DispatchCostPage,
  type DispatchCostReceipt, type DispatchCostRecord, type DispatchCostTask, type DispatchCostView
} from "@rental-os/rental-core";
import { rentalOrderSessionScope, useRentalOrderContext, type RentalOrderPageContext } from "../orders/page-context";
import { useDispatchCostText } from "./cost-messages";
import type { DispatchWork } from "./useDispatch";

type Reference = { id: string; operationId: string; action: DispatchCostAction; expectedRevision: number; locationId: string };
export type DispatchCostResult = Exclude<DispatchCostReceipt, { status: "unknown" }> & { referenceCleanupPending?: true };
export type DispatchCostEditorSource = { basis: DispatchCostBasis; original?: DispatchCostView; id: string; action: DispatchCostAction };
const same = (left: unknown, right: unknown) => formSnapshotFingerprint(left) === formSnapshotFingerprint(right);
const uuid = (value: unknown) => typeof value === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(value);
function parseReference(value: unknown): Reference | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const ref = value as Reference;
  return Object.keys(ref).length === 5 && uuid(ref.id) && dispatchOperation.safeParse(ref.operationId).success
    && DISPATCH_COST_ACTIONS.includes(ref.action) && Number.isSafeInteger(ref.expectedRevision) && ref.expectedRevision >= 0
    && assetProfileId.safeParse(ref.locationId).success ? ref : null;
}

export function readDispatchCostReference(context: RentalOrderPageContext) {
  const owner = rentalOrderSessionScope(context.getSession());
  const key = owner ? "rental:dispatch-cost:v1:" + owner : "";
  let storage: Storage | undefined;
  try { storage = window.localStorage; } catch { /* 无法读取时保持原引用不可用。 */ }
  return { key, ...context.references.read(storage, key, parseReference) };
}

export function useDispatchCosts(work: DispatchWork, locationId: string, task?: DispatchCostTask, requestedId?: string) {
  const context = useRentalOrderContext();
  const { t } = useDispatchCostText();
  const { references, getSession } = context;
  const [page, setPage] = useState<DispatchCostPage>();
  const [view, setView] = useState<DispatchCostView>();
  const [referencedRecord, setReferencedRecord] = useState<DispatchCostRecord>();
  const [basis, setBasis] = useState<DispatchCostBasis>();
  const [receipt, setReceipt] = useState<DispatchCostResult>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [, redraw] = useState(0);
  const mounted = useRef(false);
  const generation = useRef(0);
  const running = useRef<object | undefined>(undefined);
  const snapshot = useRef(view);
  const basisSnapshot = useRef(basis);
  snapshot.current = view;
  basisSnapshot.current = basis;
  let storage: Storage | undefined;
  let locks: LockManager | undefined;
  try { storage = window.localStorage; locks = navigator.locks; } catch { /* 只读原件不依赖本机操作引用。 */ }
  const saved = readDispatchCostReference(context);
  const key = saved.key;
  const check = () => {
    work.check();
    const session = getSession();
    const locations = session.user?.locationScope;
    if (!mounted.current || !assetProfileId.safeParse(locationId).success || !session.hasPermission(ACQUISITION_COST_VIEW)
      || locations?.mode === "selected" && !locations.locationIds.includes(locationId)) {
      throw new DOMException("Aborted", "AbortError");
    }
  };
  const clear = () => {
    generation.current++;
    running.current = undefined;
    snapshot.current = undefined;
    basisSnapshot.current = undefined;
    setPage(undefined); setView(undefined); setReferencedRecord(undefined); setBasis(undefined); setReceipt(undefined); setProblem(""); setBusy(false);
  };
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; generation.current++; }; }, []);
  useEffect(() => {
    const hidden = () => { if (document.visibilityState === "hidden") clear(); };
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key === key) { clear(); redraw(value => value + 1); }
    };
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pagehide", clear);
    window.addEventListener("storage", changed);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("pagehide", clear);
      window.removeEventListener("storage", changed);
    };
  }, [key]);
  const perform = async <T,>(operation: (current: () => void) => Promise<T>) => {
    const version = generation.current;
    const current = () => { check(); if (generation.current !== version) throw new DOMException("Aborted", "AbortError"); };
    current();
    if (running.current) throw new Error(t("正在核对运输成本，请稍候。"));
    const request = {};
    running.current = request; setBusy(true); setProblem("");
    try { return await work.protect(() => operation(current)); }
    catch (error) {
      current();
      snapshot.current = undefined; basisSnapshot.current = undefined;
      setView(undefined); setReferencedRecord(undefined); setBasis(undefined); setPage(undefined);
      const failure = error as { status?: number; response?: { status?: number } } | undefined;
      const status = failure?.response?.status ?? failure?.status;
      if (status === 401 || status === 403 || status === 404) setReceipt(undefined);
      setProblem(t("运输成本读取或办理待核，请核对原件、权限及原操作号。"));
      throw error;
    } finally {
      if (running.current === request) { running.current = undefined; if (mounted.current) { setBusy(false); redraw(value => value + 1); } }
    }
  };
  const validateRecord = (record: DispatchCostRecord) => {
    const session = getSession();
    return dispatchCostRecord.safeParse(record).success && record.tenantId === session.tenant?.tenantId
      && record.workspaceId === session.currentWorkspaceId && record.source.locationId === locationId
      // 同一承运事件目录含旧版待核成本；读取兼容版本，办理仍逐份核对该原件完整 task 和 basis。
      && (!task || same(task, record.source.task)
        || task.kind === "carrier" && record.source.task.kind === "carrier"
          && task.orderId === record.source.task.orderId && task.eventId === record.source.task.eventId);
  };
  const fetchView = async (id: string, current: () => void) => {
    const next = await work.api.cost(id);
    current();
    if (!next || !validateRecord(next.record) || next.record.id !== id || !Array.isArray(next.history)
      || typeof next.historyTruncated !== "boolean" || next.history.some(row => !validateRecord(row.after)
        || row.after.id !== id || row.before && (!validateRecord(row.before) || row.before.id !== id)
        || !DISPATCH_COST_ACTIONS.includes(row.action) || !dispatchOperation.safeParse(row.operationId).success)) {
      throw new Error(t("运输成本原件或修订已变化，请重新读取。"));
    }
    return next;
  };
  const read = (id: string, expectedRevision?: number) => perform(async current => {
    if (!page?.rows.some(row => row.id === id) && snapshot.current?.record.id !== id && receipt?.id !== id
      && !(uuid(requestedId) && requestedId === id))
      throw new Error(t("请从当前范围的原运输成本选择记录。"));
    snapshot.current = undefined; basisSnapshot.current = undefined; setView(undefined); setReferencedRecord(undefined); setBasis(undefined);
    const next = await fetchView(id, current);
    if (expectedRevision !== undefined) {
      const records = [next.record, ...next.history.flatMap(row => row.before ? [row.after, row.before] : [row.after])];
      const matches = records.filter(row => row.revision === expectedRevision);
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || !matches.length
        || matches.some(row => !same(row, matches[0])))
        throw new Error(t("本次未提供一致的原引用修订，请保留原编号核对历史记录。"));
      if (expectedRevision !== next.record.revision) setReferencedRecord(matches[0]);
    }
    snapshot.current = next; setView(next);
  });
  const list = (more = false) => perform(async current => {
    const after = more ? page?.nextAfter : undefined;
    if (more && !after) throw new Error(t("请重新读取运输成本目录。"));
    snapshot.current = undefined; basisSnapshot.current = undefined;
    setPage(undefined); setView(undefined); setReferencedRecord(undefined); setBasis(undefined);
    const next = await work.api.costs({ locationId, ...(task ? { task } : {}), ...(after ? { after } : {}) });
    current();
    if (!Array.isArray(next.rows) || next.rows.some(row => !validateRecord(row))
      || new Set(next.rows.map(row => row.id)).size !== next.rows.length
      || next.nextAfter !== null && (!uuid(next.nextAfter) || next.nextAfter === after))
      throw new Error(t("运输成本原件或修订已变化，请重新读取。"));
    setPage(next);
  });
  const readBasis = () => perform(async current => {
    if (!task) throw new Error(t("请先选择原运输执行记录。"));
    snapshot.current = undefined; basisSnapshot.current = undefined; setView(undefined); setReferencedRecord(undefined); setBasis(undefined);
    const next = await work.api.costBasis(task);
    current();
    if (!dispatchCostBasis.safeParse(next).success || !same(next.task, task) || next.locationId !== locationId)
      throw new Error(t("请在原运输费用所属地点核对实际执行依据。"));
    basisSnapshot.current = next; setBasis(next);
  });
  const allowed = (action: DispatchCostAction, record?: DispatchCostRecord) => work.current() && !referencedRecord
    && getSession().hasPermission(ACQUISITION_COST_VIEW) && getSession().hasPermission(dispatchCostPermission(action))
    && !!nextDispatchCostStatus(action, record?.status);
  const assertSource = (source: DispatchCostEditorSource) => {
    check();
    if (source.original ? snapshot.current !== source.original || source.original.record.id !== source.id
      : basisSnapshot.current !== source.basis || !uuid(source.id)) throw new DOMException("Aborted", "AbortError");
    if (!allowed(source.action, source.original?.record)) throw new Error(t("运输成本状态或授权已变化。"));
  };
  const run = (submission?: { command: DispatchCostCommand; source: DispatchCostEditorSource }) => perform(async current => {
    if (!storage || !locks || !key || saved.blocked) throw new Error(t("无法可靠保存运输成本原号，当前仅可查阅。"));
    return locks.request(key, { ifAvailable: true }, async lock => {
      current();
      const state = references.read(storage, key, parseReference);
      if (!lock || state.blocked || (submission ? !!state.pending : !same(state.pending, saved.pending)))
        throw new Error(t("运输成本原操作已变化，请先核对原号。"));
      let ref = state.pending;
      if (submission) {
        const { command, source } = submission;
        assertSource(source);
        if (!dispatchCostCommand.safeParse(command).success || command.id !== source.id || command.action !== source.action
          || command.expectedRevision !== (source.original?.record.revision ?? 0)
          || command.basisHash !== source.basis.hash || !same(command.task, source.basis.task))
          throw new Error(t("运输成本原件或修订已变化，请重新读取。"));
        const freshBasis = await work.api.costBasis(command.task);
        current(); assertSource(source);
        if (!same(freshBasis, source.basis)) throw new Error(t("运输成本原件或修订已变化，请重新读取。"));
        if (source.original) {
          const fresh = await fetchView(source.id, current);
          if (!same(fresh.record, source.original.record)) throw new Error(t("运输成本原件或修订已变化，请重新读取。"));
        }
        current(); assertSource(source);
        ref = { id: command.id, operationId: command.operationId, action: command.action, expectedRevision: command.expectedRevision, locationId };
        references.retain(storage, key, ref); redraw(value => value + 1);
      }
      if (!ref || ref.locationId !== locationId) throw new Error(t("请回原运输成本地点核对原操作。"));
      const original = ref;
      const result = await (submission ? work.api.costCommand(submission.command)
        : work.api.costOriginal({ id: ref.id, operationId: ref.operationId }));
      current();
      if (result.status === "unknown" || result.id !== ref.id || result.operationId !== ref.operationId || result.action !== ref.action
        || (result.status === "committed" ? result.revision !== ref.expectedRevision + 1
          : result.expectedRevision !== ref.expectedRevision || typeof result.message !== "string" || !result.message))
        throw new Error(t("运输成本结果未知，仅读取原操作号。"));
      setReceipt(result); snapshot.current = undefined; basisSnapshot.current = undefined;
      setPage(undefined); setView(undefined); setReferencedRecord(undefined); setBasis(undefined);
      try { references.clear(storage, key, original); }
      catch { current(); setReceipt({ ...result, referenceCleanupPending: true }); }
      if (result.status === "committed") {
        try { const next = await fetchView(original.id, current); snapshot.current = next; setView(next); }
        catch (error) {
          current();
          const failure = error as { response?: { status?: number }; status?: number } | undefined;
          const status = failure?.response?.status ?? failure?.status;
          if (status === 401 || status === 403 || status === 404) throw error;
          setProblem(t("运输成本原收据已核实，最新详情待核。"));
        }
      }
      return result;
    });
  });
  return { t, page, view, referencedRecord, basis, receipt, problem, busy, saved, read, list, readBasis, run, allowed, assertSource,
    assertBasis(original: DispatchCostBasis) { check(); if (basisSnapshot.current !== original) throw new DOMException("Aborted", "AbortError"); },
    assertView(original: DispatchCostView) { check(); if (snapshot.current !== original) throw new DOMException("Aborted", "AbortError"); },
    canWrite: !!storage && !!locks && !!key && !saved.blocked && !saved.pending && !referencedRecord };
}
export type DispatchCostsWork = ReturnType<typeof useDispatchCosts>;
