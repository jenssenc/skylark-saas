/** 案件只保存恢复所需的引用。属主、订单、原动作和修订全部核实后才解除写入互斥。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CLAIM_ACTIONS, CLAIM_MANAGE, CLAIM_VERIFY, CLAIM_VIEW, INSURANCE_VIEW } from "@rental-os/rental-core";
import { createRentalStaffClaimsApi, type InspectionClaimFundsView, type InspectionClaimInput, type InspectionClaimReceipt,
  type InspectionClaimsView } from "@rental-os/rental-core/clients/staff";
import { rentalOrderSessionIdentity, rentalOrderSessionScope, useRentalOrderContext } from "./page-context";
import { useInsuranceClaimCaseText } from "./insurance-claim-case-messages";
import type { AppliedReduction } from "./insurance-charge-reduction";

type Reference = Pick<InspectionClaimInput["command"], "operationId" | "expectedRevision" | "action"> & { caseId: string | null };
type Receipt = Exclude<InspectionClaimReceipt, { status: "unknown" }> & { referenceCleanupPending?: true };
function parse(value: unknown): Reference | null {
  const ref = value as Reference | null;
  if (!ref || Object.keys(ref).length !== 4 || !CLAIM_ACTIONS.includes(ref.action)
    || typeof ref.operationId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(ref.operationId)
    || !Number.isSafeInteger(ref.expectedRevision) || ref.expectedRevision > 2147483646) return null;
  if (ref.action === "register") return ref.expectedRevision === 0 && ref.caseId === null ? ref : null;
  return ref.expectedRevision > 0 && typeof ref.caseId === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/u.test(ref.caseId) ? ref : null;
}

export function useInspectionClaims(orderId: string, scope: string, parent: {
  matches(value: InspectionClaimFundsView): boolean;
  refreshOrder(): Promise<void>;
}) {
  const { t } = useInsuranceClaimCaseText();
  const { requestOriginal, session, getSession, runtime, references } = useRentalOrderContext();
  const owner = rentalOrderSessionScope(session);
  const key = owner && orderId ? "rental:inspection-claim:v1:" + owner + ":" + orderId : "";
  const active = useRef(false), running = useRef<object | undefined>(undefined), generation = useRef(0);
  const confirmedRevisions = useRef(new Map<string, number>());
  const [busy, setBusy] = useState(false), [, render] = useState(0);
  const [view, setView] = useState<InspectionClaimsView>();
  const [problem, setProblem] = useState<string>();
  const [receipt, setReceipt] = useState<Receipt>();
  const [applied, setApplied] = useState<AppliedReduction>();
  let storage: Storage | undefined, locks: LockManager | undefined;
  try { storage = window.localStorage; locks = navigator.locks; } catch { /* 无本地存储时仅可查看。 */ }
  const read = () => references.read(storage, key, parse);
  const { pending, blocked } = read();
  const api = createRentalStaffClaimsApi({ request: (path, options) => requestOriginal(path, {
    method: options?.method === "POST" ? "post" : "get", data: options?.data, retryAuthentication: false,
    headers: options?.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : undefined
  }) });
  const allowed = (write = false) => {
    const current = getSession();
    return !!key && document.visibilityState !== "hidden" && current.sessionVerified && current.authenticated && !current.user?.isSaasAdmin
      && rentalOrderSessionIdentity(current, runtime.currentSessionEpoch()) === scope
      && current.hasPermission("rental-os:order:view") && current.hasPermission(CLAIM_VIEW)
      && (!write || current.hasPermission(CLAIM_MANAGE));
  };
  const canReadFunds = () => allowed() && ["rental-os:finance:view", "rental-os:finance:reconcile"]
    .some(code => getSession().hasPermission(code));
  const canReadReduction = () => canReadFunds() && [CLAIM_VERIFY, INSURANCE_VIEW, "rental-os:order:fee-review"]
    .every(code => getSession().hasPermission(code));
  const readFunds = async (caseId: string) => {
    const ticket = generation.current, target = view?.cases.find(row => row.id === caseId);
    const current = () => active.current && ticket === generation.current && !running.current && canReadFunds();
    const stale = () => new Error(t("原操作已变化，请重新核对"));
    if (!current() || !view || !target) throw stale();
    const result = await api.funds(orderId, caseId);
    if (!current() || result.orderId !== orderId || result.caseId !== caseId || result.currency !== view.currency) throw stale();
    if (result.caseRevision !== target.revision || result.caseSourceVersion !== view.sourceVersion || !parent.matches(result)) {
      // 其他岗位可能已经复核、退押或关单。旧页的关单条件和新资金不能并列，刷新只走原查询。
      invalidate();
      const changed = t("原单、检查或资金已变化，请重新读取本单争议。");
      try { await parent.refreshOrder(); }
      finally { if (active.current && allowed()) setProblem(changed); }
      throw new Error(changed);
    }
    return result;
  };
  const invalidateView = () => {
    generation.current++; running.current = undefined; confirmedRevisions.current.clear();
    setView(undefined); setReceipt(undefined); setProblem(undefined); setBusy(false);
  };
  const invalidate = () => { invalidateView(); setApplied(undefined); };
  const onReduced = async (result: AppliedReduction) => {
    if (!active.current || !canReadReduction() || result.orderId !== orderId || !view?.cases.some(row => row.id === result.caseId))
      throw new DOMException("Aborted", "AbortError");
    // 原检查的重新读取会卸载各保单面板。上层只保留已核修订的结果，避免把旧应付与新裁定并列。
    invalidateView(); setApplied(result);
    try { await parent.refreshOrder(); }
    catch (error) {
      if (!active.current || !canReadReduction()) return;
      const failure = error as { response?: { status?: number }; status?: number } | undefined;
      const status = failure?.response?.status ?? failure?.status;
      if (status === 401 || status === 403 || status === 404) setApplied(undefined);
      setProblem(t("原收据已核，订单与检查刷新失败，请重新读取。"));
    }
  };
  useLayoutEffect(() => {
    active.current = true; invalidate();
    return () => { active.current = false; generation.current++; };
  }, [key, scope]);
  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key === key || event.key === null) { invalidate(); render(n => n + 1); }
    };
    const returned = () => { if (active.current) render(n => n + 1); };
    const hidden = () => { if (document.visibilityState === "hidden") invalidate(); else returned(); };
    window.addEventListener("storage", changed); window.addEventListener("pagehide", invalidate);
    window.addEventListener("pageshow", returned);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("storage", changed); window.removeEventListener("pagehide", invalidate);
      window.removeEventListener("pageshow", returned);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [key, scope]);
  const refresh = async () => {
    const ticket = ++generation.current;
    setProblem(undefined); setView(undefined);
    if (!allowed()) return;
    try {
      const next = await api.detail(orderId);
      if (next.orderId !== orderId || !Array.isArray(next.cases)) throw new Error(t("请核对原检查订单"));
      // 已核原收据是版本下限，刷新失联或读到旧版不能重新开放旧案办理。
      for (const [caseId, revision] of confirmedRevisions.current) {
        const entries = next.cases.filter(entry => entry.id === caseId);
        if (entries.length !== 1 || !Number.isSafeInteger(entries[0].revision) || entries[0].revision < revision)
          throw new Error(t("原单、检查或资金已变化，请重新读取本单争议。"));
      }
      if (active.current && ticket === generation.current && allowed()) setView(next);
    } catch (error) {
      if (active.current && ticket === generation.current && allowed()) {
        const failure = error as { status?: number; response?: { status?: number } } | undefined;
        const status = failure?.response?.status ?? failure?.status;
        if (status === 401 || status === 403 || status === 404) { confirmedRevisions.current.clear(); setReceipt(undefined); setApplied(undefined); }
        setProblem(t("争议记录暂不可读，请核对试点权益、原单与地点权限。"));
      }
      throw error;
    }
  };
  const run = async (input?: InspectionClaimInput) => {
    const unknown = () => new Error(t("办理结果待核，请查询原操作"));
    const stale = () => new Error(t("原操作已变化，请重新核对"));
    const ticket = generation.current;
    const check = () => { if (!active.current || !allowed(!!input) || generation.current !== ticket) throw stale(); };
    check();
    if (running.current || !storage || !locks || blocked) throw stale();
    const requestId = {}; running.current = requestId; setBusy(true); setReceipt(undefined);
    let verified: Receipt | undefined;
    try {
      const result: Receipt = await locks.request(key, { ifAvailable: true }, async lock => {
        check();
        const saved = read();
        const ref = input ? parse({ caseId: input.caseId, action: input.command.action, expectedRevision: input.command.expectedRevision,
          operationId: input.command.operationId }) : saved.pending;
        if (!lock || saved.blocked || !ref || (input ? !!saved.pending : JSON.stringify(pending) !== JSON.stringify(saved.pending))) throw stale();
        if (input) {
          const target = view?.cases.find(entry => entry.id === input.caseId);
          const cmd = input.command;
          if (!view || view.sourceVersion !== cmd.sourceVersion || (cmd.action === "register" ? !view.canRegister
            : !target || target.revision !== cmd.expectedRevision || !target.actions.includes(cmd.action))) throw stale();
          references.retain(storage, key, ref); render(n => n + 1);
        }
        const answer = await (input ? api.record(orderId, input) : api.original(orderId, ref.operationId));
        check();
        if (answer.status === "unknown" || answer.orderId !== orderId || answer.operationId !== ref.operationId
          || answer.action !== ref.action || !answer.caseId || ref.caseId && ref.caseId !== answer.caseId
          || (answer.status === "committed" ? answer.revision !== ref.expectedRevision + 1 || !Number.isFinite(Date.parse(answer.recordedAt))
            : answer.expectedRevision !== ref.expectedRevision)) throw unknown();
        if (answer.status === "committed") confirmedRevisions.current.set(answer.caseId,
          Math.max(confirmedRevisions.current.get(answer.caseId) ?? 0, answer.revision));
        try { references.clear(storage, key, ref); }
        catch { return { ...answer, referenceCleanupPending: true as const }; }
        return answer;
      });
      check();
      verified = result; setReceipt(result);
      // 已核结果与最新案情分别呈现，读取失败保留收据，失权仍撤去页内资料。
      const refreshedGeneration = generation.current + 1;
      await refresh().catch(() => undefined);
      if (active.current && generation.current === refreshedGeneration && allowed() && result.referenceCleanupPending)
        setProblem(previous => [previous, t("原结果已核实，本机引用尚未清理，请继续按原号核对。")].filter(Boolean).join(" · "));
      if (result.status === "rejected") throw new Error(result.message);
      return result;
    } catch (error) {
      if (active.current && generation.current === ticket && allowed() && !verified && read().pending) {
        setView(undefined); setProblem(unknown().message);
      }
      throw error;
    } finally {
      if (running.current === requestId) {
        running.current = undefined;
        if (active.current) { setBusy(false); render(n => n + 1); }
      }
    }
  };
  return { view, receipt, problem, pending, busy, refresh, run, invalidate, invalidateView, visible: allowed(), canReadFunds, readFunds,
    applied: canReadReduction() ? applied : undefined, onReduced,
    canWrite: allowed(true) && !!storage && !!locks && !blocked && !pending && !busy, blocked: blocked || !storage || !locks };
}
