/** 普通案件分款沿原客户资金和独立分款修订。只保存原号，未知仅读原收据，隐藏或失权撤下金额。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { formSnapshotFingerprint } from "@rental-os/platform-admin/forms";
import { CLAIM_VERIFY, claimFundReference, claimOperationId, insuranceHash, inspectionClaimFundLink,
  inspectionClaimFundLinks, inspectionClaimFundReceipt, type ClaimFundLink, type InsuranceClaimFundLine,
  type InspectionClaimFundLink, type InspectionClaimFundReceipt, type InspectionClaimFundsView, type InspectionClaimsView } from "@rental-os/rental-core";
import { createRentalStaffClaimsApi } from "@rental-os/rental-core/clients/staff";
import { matchClaimOrderSources } from "./InsuranceClaimFundSources";
import { rentalOrderSessionIdentity, rentalOrderSessionScope, useRentalOrderContext } from "./page-context";
import { useInsuranceClaimCaseText } from "./insurance-claim-case-messages";
import type { useInspectionClaims } from "./useInspectionClaims";
import { claimFundReturnSource } from "./claim-fund-return";

type Reference = { operationId: string; expectedRevision: number; sourceVersion: string };
type Receipt = InspectionClaimFundReceipt & { referenceCleanupPending?: true };
const same = (left: unknown, right: unknown) => formSnapshotFingerprint(left) === formSnapshotFingerprint(right);
const lossKey = (source: { inspectionId: string; exceptionIndex: number }) => JSON.stringify([source.inspectionId, source.exceptionIndex]);
function parseReference(value: unknown): Reference | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const ref = value as Reference;
  return Object.keys(ref).length === 3 && claimOperationId.safeParse(ref.operationId).success
    && Number.isSafeInteger(ref.expectedRevision) && ref.expectedRevision >= 0 && ref.expectedRevision < 2147483647
    && insuranceHash.safeParse(ref.sourceVersion).success ? ref : null;
}

function matchesFunds(view: InspectionClaimsView, funds: InspectionClaimFundsView) {
  const items = new Map(view.items.filter(item => item.caseId === funds.caseId).map(item => [lossKey(item), item]));
  for (const source of [funds.customerFunds, funds.partner, funds.allocation]) {
    if (!source) continue;
    const losses = source.losses;
    if (!items.size || !Array.isArray(losses) || losses.length !== items.size
      || new Set(losses.map(loss => lossKey(loss.source))).size !== items.size) return false;
    for (const loss of losses) {
      const item = items.get(lossKey(loss.source));
      if (!item || item.assessed !== loss.assessed || ("inspectionRevision" in loss
        && (loss.inspectionRevision !== item.revision || item.chargeNet !== loss.customerCharge))) return false;
    }
  }
  const allocation = funds.allocation;
  if (!allocation) return true;
  const links = inspectionClaimFundLinks.safeParse(allocation.links).data;
  if (allocation.orderId !== funds.orderId || allocation.caseId !== funds.caseId || allocation.caseRevision !== funds.caseRevision
    || allocation.currency !== funds.currency || !insuranceHash.safeParse(allocation.sourceVersion).success
    || !links || links.orderId !== funds.orderId || links.caseId !== funds.caseId
    || new Set(links.links.map(row => row.input.reference.eventId)).size !== links.links.length
    || links.links.some(row => row.revision > links.revision)
    || !Array.isArray(allocation.gaps) || !Array.isArray(allocation.allocations)) return false;
  const events = funds.customerFunds?.events ?? [];
  const ids = allocation.allocations.map(line => line.reference.kind === "customer_funding_event" ? line.reference.eventId : null);
  return new Set(ids).size === ids.length && allocation.allocations.every(line => {
    const ref = line.reference;
    return ref.kind === "customer_funding_event" && claimFundReference.safeParse(ref).success
      && line.currency === funds.currency && Number.isFinite(line.amount) && line.amount >= 0
      && events.some(event => event.id === ref.eventId && event.amount === line.amount && event.currency === line.currency
        // 同源投影沿原时刻原文核对，保留毫秒以下精度与冻结依据。
        && event.instrument === line.instrument && event.occurredAt === line.occurredAt)
      && Array.isArray(line.allocations) && new Set(line.allocations.map(row => JSON.stringify([lossKey(row.source), row.purpose]))).size === line.allocations.length
      && line.allocations.every(row => allocation.losses.some(loss => lossKey(loss.source) === lossKey(row.source)
        && loss.inspectionRevision === row.inspectionRevision));
  });
}

export function useInspectionClaimFundAllocation(operation: ReturnType<typeof useInspectionClaims>, caseId: string) {
  const context = useRentalOrderContext(), { t } = useInsuranceClaimCaseText();
  const { getSession, runtime, references } = context;
  const orderId = operation.view?.orderId ?? "";
  const scope = rentalOrderSessionIdentity(context.session, runtime.currentSessionEpoch());
  const owner = rentalOrderSessionScope(context.session);
  const key = owner && orderId ? "rental:inspection-claim-funds:v1:" + JSON.stringify([owner, orderId, caseId]) : "";
  const [funds, setFunds] = useState<InspectionClaimFundsView>(), [receipt, setReceipt] = useState<Receipt>();
  const [problem, setProblem] = useState(""), [busy, setBusy] = useState(false), [, redraw] = useState(0);
  const mounted = useRef(false), generation = useRef(0), running = useRef<object | undefined>(undefined);
  const snapshot = useRef(funds), latest = useRef(operation), minimumRevision = useRef(0);
  snapshot.current = funds; latest.current = operation;
  let storage: Storage | undefined, locks: LockManager | undefined;
  try { storage = window.localStorage; locks = navigator.locks; } catch { /* 保留原件读取。 */ }
  const saved = references.read(storage, key, parseReference);
  const permitted = (write = false) => {
    const session = getSession();
    return !!key && document.visibilityState !== "hidden" && latest.current.canReadFunds()
      && !latest.current.busy && session.sessionVerified && session.authenticated
      && rentalOrderSessionIdentity(session, runtime.currentSessionEpoch()) === scope
      && !!latest.current.view?.cases.some(row => row.id === caseId)
      && (!write || session.hasPermission(CLAIM_VERIFY));
  };
  const clear = () => {
    generation.current++; running.current = undefined; snapshot.current = undefined; minimumRevision.current = 0;
    setFunds(undefined); setReceipt(undefined); setProblem(""); setBusy(false);
  };
  useLayoutEffect(() => { mounted.current = true; clear(); return () => { mounted.current = false; generation.current++; }; }, [key, scope]);
  useEffect(() => {
    const hidden = () => { if (document.visibilityState === "hidden") clear(); };
    const changed = (event: StorageEvent) => { if (event.key === null || event.key === key) { clear(); redraw(n => n + 1); } };
    document.addEventListener("visibilitychange", hidden); window.addEventListener("pagehide", clear); window.addEventListener("storage", changed);
    return () => { document.removeEventListener("visibilitychange", hidden); window.removeEventListener("pagehide", clear); window.removeEventListener("storage", changed); };
  }, [key, scope]);
  const request: Parameters<typeof createRentalStaffClaimsApi>[0]["request"] = (path, options) => context.requestOriginal(path, {
    method: options?.method === "POST" ? "post" : "get", data: options?.data, retryAuthentication: false,
    headers: options?.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : undefined
  });
  const api = createRentalStaffClaimsApi({ request });
  const perform = async <T,>(work: (current: () => void) => Promise<T>, write = false) => {
    const version = generation.current;
    const current = () => {
      if (!mounted.current || generation.current !== version || !permitted(write)) throw new DOMException("Aborted", "AbortError");
    };
    current();
    if (running.current) throw new Error(t("正在核对原分款，请稍候。"));
    const requestId = {}; running.current = requestId; setBusy(true); setProblem("");
    try { return await work(current); }
    catch (error) {
      if (mounted.current && generation.current === version) {
        snapshot.current = undefined; setFunds(undefined);
        const failure = error as { status?: number; response?: { status?: number } } | undefined;
        const status = failure?.response?.status ?? failure?.status;
        if (!permitted(write) || status === 401 || status === 403 || status === 404) { minimumRevision.current = 0; setReceipt(undefined); }
        if (permitted()) setProblem(t("本案资金或分款待核，请刷新原件。办理失联仅查询原操作号。"));
      }
      throw error;
    } finally {
      if (running.current === requestId) { running.current = undefined; if (mounted.current) { setBusy(false); redraw(n => n + 1); } }
    }
  };
  const fetchFunds = async (current: () => void) => {
    const parent = latest.current.view;
    const next = await latest.current.readFunds(caseId); current();
    if (!parent || latest.current.view !== parent || !matchClaimOrderSources(next, next) || !matchesFunds(parent, next)
      || minimumRevision.current > 0 && (!next.allocation || next.allocation.links.revision < minimumRevision.current))
      throw new Error(t("本案资金或分款版本已变化，请重新读取。"));
    return next;
  };
  const read = () => perform(async current => {
    snapshot.current = undefined; setFunds(undefined);
    const next = await fetchFunds(current); snapshot.current = next; setFunds(next);
  });
  const assertView = (original: InspectionClaimFundsView) => {
    if (!mounted.current || !permitted() || snapshot.current !== original) throw new DOMException("Aborted", "AbortError");
  };
  const canLink = (original: InspectionClaimFundsView, line: InsuranceClaimFundLine) => {
    const allocation = original.allocation;
    return permitted(true) && snapshot.current === original && !!allocation?.allocations.includes(line)
      && line.reference.kind === "customer_funding_event" && line.verified && !!allocation.losses.length
      && allocation.losses.every(loss => loss.currency === line.currency) && !allocation.gaps.includes("fund_links_unverified")
      && (line.direction !== "recovery" && line.direction !== "refund" || !!claimFundReturnSource(line, allocation.allocations));
  };
  const execute = (submission?: { original: InspectionClaimFundsView; value: ClaimFundLink }) => perform(async current => {
    if (!storage || !locks || !key || saved.blocked) throw new Error(t("无法可靠保存原操作号，当前仅可查阅。"));
    return locks.request(key, { ifAvailable: true }, async lock => {
      current(); const state = references.read(storage, key, parseReference);
      if (!lock || state.blocked || (submission ? !!state.pending : !same(state.pending, saved.pending)))
        throw new Error(t("分款原操作已变化，请先核对原号。"));
      let ref = state.pending;
      let input: InspectionClaimFundLink | undefined;
      if (submission) {
        const { original, value } = submission, allocation = original.allocation;
        assertView(original);
        const parsed = inspectionClaimFundLink.safeParse(value).data;
        const line = allocation?.allocations.find(row => same(row.reference, value.reference));
        if (!parsed || !allocation || !line || !canLink(original, line) || parsed.currency !== original.currency
          || parsed.expectedRevision !== allocation.links.revision || parsed.sourceVersion !== allocation.sourceVersion
          || allocation.links.correctionRequired && !allocation.links.links.some(row => row.input.reference.eventId === parsed.reference.eventId))
          throw new Error(t("本案资金或分款版本已变化，请重新读取。"));
        const fresh = await fetchFunds(current); assertView(original);
        if (!same(fresh, original)) throw new Error(t("本案资金或分款版本已变化，请重新读取。"));
        input = parsed;
        ref = { operationId: input.operationId, expectedRevision: input.expectedRevision, sourceVersion: input.sourceVersion };
        references.retain(storage, key, ref); redraw(n => n + 1);
      }
      if (!ref) throw new Error(t("分款原操作已变化，请先核对原号。"));
      const original = ref;
      setReceipt(undefined);
      const response = await (input ? api.linkFunds(orderId, caseId, input) : api.fundLinkOriginal(orderId, caseId, ref.operationId));
      current();
      const result = inspectionClaimFundReceipt.safeParse(response).data;
      if (!result || result.orderId !== orderId || result.caseId !== caseId || result.operationId !== ref.operationId
        || (result.status === "committed" ? result.revision !== ref.expectedRevision + 1 : result.expectedRevision !== ref.expectedRevision))
        throw new Error(t("分款结果待核，请保留原号查询。"));
      if (result.status === "committed") minimumRevision.current = Math.max(minimumRevision.current, result.revision);
      setReceipt(result); snapshot.current = undefined; setFunds(undefined);
      try { references.clear(storage, key, original); }
      catch { current(); setReceipt({ ...result, referenceCleanupPending: true }); }
      try { const next = await fetchFunds(current); snapshot.current = next; setFunds(next); }
      catch (error) {
        current();
        const failure = error as { status?: number; response?: { status?: number } } | undefined;
        const status = failure?.response?.status ?? failure?.status;
        if (status === 401 || status === 403 || status === 404) throw error;
        setProblem(t("原分款收据已核实，最新资金明细待核，请重新读取。"));
      }
      return result;
    });
  }, true);
  const lookup = (operationId: string) => perform(async current => {
    if (!claimOperationId.safeParse(operationId).success) throw new Error(t("请核对分款原操作号。"));
    if (saved.pending) throw new Error(t("分款原操作已变化，请先核对原号。"));
    setReceipt(undefined);
    const response = await api.fundLinkOriginal(orderId, caseId, operationId); current();
    const result = inspectionClaimFundReceipt.safeParse(response).data;
    if (!result || result.orderId !== orderId || result.caseId !== caseId || result.operationId !== operationId)
      throw new Error(t("分款结果待核，请保留原号查询。"));
    if (result.status === "committed") minimumRevision.current = Math.max(minimumRevision.current, result.revision);
    snapshot.current = undefined; setFunds(undefined); setReceipt(result);
  }, true);
  return { t, funds, receipt, problem, busy, saved, read, execute, lookup, assertView, canLink, permitted,
    blocked: saved.blocked || !storage || !locks,
    canWrite: permitted(true) && !!storage && !!locks && !saved.blocked && !saved.pending && !busy };
}
