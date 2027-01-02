/** 理赔沿原案件、保单及材料修订办理。只持久化原号，隐藏、换权和读取失败撤下原投影。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { formSnapshotFingerprint } from "@rental-os/platform-admin/forms";
import { CLAIM_SUBMIT, CLAIM_VERIFY, CLAIM_VIEW, INSURANCE_CLAIM_ACTIONS, INSURANCE_CLAIM_STATES, claimOperationId,
  type ClaimChargeReduction, type ClaimReductionResult,
  claimFundLink, claimFundLinkReceipt, insuranceClaimFundLinks, type ClaimFundLink, type InsuranceClaimFundLine, type InsuranceClaimFundReceipt,
  claimPaymentCheck, claimProviderEvidence, claimSubmission, coveredLoss, insuranceClaimPayment, insuranceHash, insuranceTime } from "@rental-os/rental-core";
import { createRentalStaffInsuranceApi, createRentalStaffInsuranceClaimsApi, type ClaimPaymentCheck, type ClaimSubmission,
  type InsuranceClaimAction, type InsuranceClaimDetail, type InsuranceClaimReceipt, type RentalInsuranceList } from "@rental-os/rental-core/clients/staff";
import { rentalOrderSessionIdentity, rentalOrderSessionScope, useRentalOrderContext } from "./page-context";
import { useInsuranceClaimCaseText } from "./insurance-claim-case-messages";
import { claimFundReturnSource } from "./claim-fund-return";
import { checkedReduction, matchingReduction, reductionReference, verifiedReductionView,
  type AppliedReduction, type ReductionOption, type ReductionReference } from "./insurance-charge-reduction";
import { insuranceCaseDecisionMatches, insuranceCaseObservation, insuranceCaseRequestObservation,
  insuranceCaseSubmission } from "./InsuranceClaimCaseFacts";

export type InsuranceClaimCaseProps = { orderId: string; caseId: string; scope: string; revision: number; orderCurrency?: string;
  onReduced(receipt: AppliedReduction): Promise<void> };
type Reference = ReductionReference | { insuranceId: string; operationId: string; action: InsuranceClaimAction | "link_funds"; expectedRevision: number;
  requestId: string | null; transactionId: string | null };
export type InsuranceCaseReceipt = (InsuranceClaimReceipt | (InsuranceClaimFundReceipt & { action: "link_funds" })
  | (ClaimReductionResult & { action: "reduce_charge" }))
  & { referenceCleanupPending?: true };
type Command = { action: "submit"; value: ClaimSubmission } | { action: "verify"; value: ClaimPaymentCheck }
  | { action: "link_funds"; value: ClaimFundLink } | { action: "reduce_charge"; value: ClaimChargeReduction };
const uuid = (value: unknown) => typeof value === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(value);
const same = (left: unknown, right: unknown) => formSnapshotFingerprint(left) === formSnapshotFingerprint(right);
const actions = [...INSURANCE_CLAIM_ACTIONS, "verify_payment", "link_funds"] as const;
function parseReference(value: unknown): Reference | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const ref = value as Reference;
  if (!uuid(ref.insuranceId) || !claimOperationId.safeParse(ref.operationId).success) return null;
  if (ref.action === "reduce_charge") return Object.keys(ref).length === 5 && insuranceHash.safeParse(ref.targetHash).success
    && insuranceHash.safeParse(ref.changeHash).success ? ref : null;
  if (Object.keys(ref).length !== 6 || !actions.includes(ref.action) || !Number.isSafeInteger(ref.expectedRevision) || ref.expectedRevision < 0) return null;
  if (ref.action === "verify_payment") {
    return uuid(ref.requestId) && typeof ref.transactionId === "string" && !!ref.transactionId.trim() ? ref : null;
  }
  return ref.requestId === null && ref.transactionId === null ? ref : null;
}
function validDetail(value: InsuranceClaimDetail, props: InsuranceClaimCaseProps, insuranceId: string) {
  return value?.orderId === props.orderId && value.caseId === props.caseId && value.insuranceId === insuranceId
    && Number.isSafeInteger(value.revision) && value.revision >= 0 && insuranceHash.safeParse(value.sourceVersion).success
    && Number.isSafeInteger(value.caseRevision) && value.caseRevision >= props.revision
    && Number.isSafeInteger(value.insuranceRevision) && value.insuranceRevision > 0
    && Array.isArray(value.allowed) && value.allowed.every(action => INSURANCE_CLAIM_ACTIONS.includes(action))
    && Array.isArray(value.gaps) && value.gaps.every(gap => typeof gap === "string")
    && Array.isArray(value.history) && value.history.every(row => row && typeof row === "object"
      && Number.isSafeInteger(row.revision) && row.revision > 0 && row.revision <= value.revision
      && insuranceTime.safeParse(row.recordedAt).success && uuid(row.requestId)
      && (row.state === undefined || INSURANCE_CLAIM_STATES.includes(row.state))
      && (row.evidenceReference === undefined || claimProviderEvidence.shape.evidenceReference.safeParse(row.evidenceReference).success)
      && (row.reason === undefined || claimProviderEvidence.shape.reason.safeParse(row.reason).success)
      && (row.observation === undefined || !!insuranceCaseObservation(row))
      && [...actions, "observation", "unknown"].includes(row.action))
    && new Set(value.history.map(row => row.revision)).size === value.history.length
    && Array.isArray(value.payments) && value.payments.every(row => row && insuranceClaimPayment.strip().safeParse(row).success
      && uuid(row.requestId) && insuranceHash.safeParse(row.transactionVersion).success
      && (row.conflict === undefined || typeof row.conflict === "boolean")
      && (row.verifiedAt === null || insuranceTime.safeParse(row.verifiedAt).success))
    && new Set(value.payments.map(row => row.transactionId)).size === value.payments.length
    && Array.isArray(value.losses) && value.losses.every(loss => coveredLoss.safeParse(loss).success)
    && Array.isArray(value.materials) && value.materials.every(row => row && insuranceHash.safeParse(row.materialId).success
      && insuranceHash.safeParse(row.contentHash).success && coveredLoss.shape.source.safeParse(row.source).success)
    && new Set(value.materials.map(row => row.materialId)).size === value.materials.length
    && (value.latestRequestId === null || uuid(value.latestRequestId)) && typeof value.canQuery === "boolean"
    && (value.queryableRequestIds === undefined || Array.isArray(value.queryableRequestIds)
      && value.queryableRequestIds.every(uuid) && new Set(value.queryableRequestIds).size === value.queryableRequestIds.length)
    && typeof value.canVerify === "boolean"
    && (value.decision === null || value.decision && claimProviderEvidence.pick({ externalClaimId: true, state: true,
      requirementId: true, approved: true, reason: true, observedAt: true, decisions: true }).safeParse(value.decision).success)
    && value.history.filter(row => row.observation?.currentDecision).length <= 1
    && value.history.every(row => !row.observation?.currentDecision || insuranceCaseDecisionMatches(value, row)
      && insuranceCaseRequestObservation(value.history, row.requestId).row === row);
}

export function useInsuranceClaimCase(props: InsuranceClaimCaseProps) {
  const context = useRentalOrderContext(), { t } = useInsuranceClaimCaseText();
  const { orderId, caseId, scope } = props, { references, runtime, getSession } = context;
  const [policies, setPolicies] = useState<RentalInsuranceList>();
  const [view, setView] = useState<InsuranceClaimDetail>(), [receipt, setReceipt] = useState<InsuranceCaseReceipt>();
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState(""), [, redraw] = useState(0);
  const mounted = useRef(false), generation = useRef(0), running = useRef<object | undefined>(undefined), snapshot = useRef(view);
  const knownClaimRevisions = useRef(new Map<string, number>());
  const confirmedFundRevisions = useRef(new Map<string, number>());
  snapshot.current = view;
  const owner = rentalOrderSessionScope(context.session);
  const key = owner ? "rental:insurance-claim:v1:" + JSON.stringify([owner, orderId, caseId]) : "";
  let storage: Storage | undefined, locks: LockManager | undefined;
  try { storage = window.localStorage; locks = navigator.locks; } catch { /* 原件仍可按权查阅。 */ }
  const saved = references.read(storage, key, parseReference);
  const permitted = () => {
    const session = getSession();
    return mounted.current && document.visibilityState !== "hidden" && session.sessionVerified && session.authenticated
      && !session.user?.isSaasAdmin && rentalOrderSessionIdentity(session, runtime.currentSessionEpoch()) === scope
      && [CLAIM_VIEW, "rental-os:order:view", "rental-core:insurance:view"].every(code => session.hasPermission(code));
  };
  const check = () => {
    if (permitted()) return;
    if (mounted.current) clear();
    throw new DOMException("Aborted", "AbortError");
  };
  const ticket = () => {
    const version = generation.current;
    return () => {
      if (version !== generation.current) throw new DOMException("Aborted", "AbortError");
      check();
    };
  };
  const request: Parameters<typeof createRentalStaffInsuranceClaimsApi>[0]["request"] = (path, options) => context.requestOriginal(path, {
    method: options?.method === "POST" ? "post" : "get", data: options?.data, retryAuthentication: false,
    headers: options?.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : undefined
  });
  const api = createRentalStaffInsuranceClaimsApi({ request }), insurance = createRentalStaffInsuranceApi({ request });
  const clear = () => {
    generation.current++; running.current = undefined; snapshot.current = undefined;
    knownClaimRevisions.current.clear();
    confirmedFundRevisions.current.clear();
    setView(undefined); setPolicies(undefined); setReceipt(undefined); setProblem(""); setBusy(false);
  };
  useLayoutEffect(() => {
    mounted.current = true; redraw(n => n + 1);
    return () => { mounted.current = false; generation.current++; };
  }, []);
  useEffect(() => {
    const hidden = () => { if (document.visibilityState === "hidden") clear(); };
    const changed = (event: StorageEvent) => { if (event.key === null || event.key === key) { clear(); redraw(n => n + 1); } };
    document.addEventListener("visibilitychange", hidden); window.addEventListener("pagehide", clear); window.addEventListener("storage", changed);
    return () => { document.removeEventListener("visibilitychange", hidden); window.removeEventListener("pagehide", clear); window.removeEventListener("storage", changed); };
  }, [key]);
  const perform = async <T,>(operation: (current: () => void) => Promise<T>) => {
    const current = ticket(); current();
    if (running.current) throw new Error(t("正在核对原理赔，请稍候。"));
    const requestId = {}; running.current = requestId; setBusy(true); setProblem("");
    try { return await operation(current); }
    catch (error) {
      current(); snapshot.current = undefined; setView(undefined); setPolicies(undefined);
      const status = (error as { status?: number; response?: { status?: number } } | undefined)?.response?.status
        ?? (error as { status?: number } | undefined)?.status;
      if (status === 401 || status === 403 || status === 404) {
        knownClaimRevisions.current.clear(); confirmedFundRevisions.current.clear(); setReceipt(undefined);
      }
      setProblem(t("理赔读取或办理待核，请核对原案件、保单、权限及原操作号。")); throw error;
    } finally { if (running.current === requestId) { running.current = undefined; if (mounted.current) { setBusy(false); redraw(n => n + 1); } } }
  };
  const checkDetail = (next: InsuranceClaimDetail, insuranceId: string) => {
    const claimRevision = knownClaimRevisions.current.get(insuranceId) ?? 0;
    const fundRevision = confirmedFundRevisions.current.get(insuranceId);
    const sources = next.reconciliation?.sources;
    // 两本原账分别核修订，已核分款不能被较旧的资金明细覆盖。
    if (!validDetail(next, props, insuranceId) || next.revision < claimRevision)
      throw new Error(t("理赔原件或来源修订已变化，请重新读取。"));
    if (fundAccess() && fundRevision !== undefined && (sources?.linkRevision === undefined
      || !Number.isSafeInteger(sources.linkRevision) || sources.linkRevision < fundRevision))
      throw new Error(t("资金关联与原案件不一致，请重新读取原理赔。"));
    // 查询旧轮申请也会推进理赔修订，切换保单后重读仍须守住各自已核版本。
    knownClaimRevisions.current.set(insuranceId, next.revision);
    // 可选历史清单缺证时整份撤下，原申请、观察及原号仍按各自获权范围保留。
    return { ...next, history: next.history.map(row => {
      const { submission: _submission, ...history } = row;
      const submission = insuranceCaseSubmission(next, row);
      return submission ? { ...history, submission } : history;
    }) };
  };
  const fetchDetail = async (insuranceId: string, current: () => void) => {
    const next = await api.detail(orderId, caseId, insuranceId); current();
    return checkDetail(next, insuranceId);
  };
  const list = (more = false) => perform(async current => {
    const after = more ? policies?.nextAfter : undefined;
    if (more && !after) throw new Error(t("请重新读取本单真实保险记录。"));
    snapshot.current = undefined; setView(undefined); setPolicies(undefined);
    const next = await insurance.list(orderId, after ?? undefined); current();
    if (next.orderId !== orderId || !Array.isArray(next.records) || next.records.some(row => row.orderId !== orderId || !uuid(row.insuranceId))
      || new Set(next.records.map(row => row.insuranceId)).size !== next.records.length || next.nextAfter && (!uuid(next.nextAfter) || next.nextAfter === after))
      throw new Error(t("请重新读取本单真实保险记录。"));
    setPolicies(next);
  });
  const read = (insuranceId: string) => perform(async current => {
    if (!policies?.records.some(row => row.insuranceId === insuranceId) && insuranceId !== snapshot.current?.insuranceId
      && insuranceId !== receipt?.insuranceId)
      throw new Error(t("请从本单真实保险记录选择原保单。"));
    snapshot.current = undefined; setView(undefined);
    const next = await fetchDetail(insuranceId, current); snapshot.current = next; setView(next);
  });
  const allowed = (action: InsuranceClaimAction, original: InsuranceClaimDetail) => permitted() && snapshot.current === original
    && getSession().hasPermission(action === "verify_payment" ? CLAIM_VERIFY : CLAIM_SUBMIT)
    && (action === "verify_payment" ? original.canVerify : !original.pending && original.allowed.includes(action));
  const canVerifyPayment = (original: InsuranceClaimDetail, row: InsuranceClaimDetail["payments"][number]) =>
    allowed("verify_payment", original) && original.payments.includes(row) && row.verifiedAt === null && !row.conflict
    && (row.originalTransactionId === null || original.payments.some(payment =>
      payment.transactionId === row.originalTransactionId && payment.direction === "payment" && !payment.conflict && payment.verifiedAt !== null));
  const assertView = (original: InsuranceClaimDetail) => { check(); if (snapshot.current !== original) throw new DOMException("Aborted", "AbortError"); };
  const fundAccess = () => permitted() && getSession().hasPermission(CLAIM_VERIFY)
    && ["rental-os:finance:view", "rental-os:finance:reconcile"].some(code => getSession().hasPermission(code));
  const reductionAccess = () => fundAccess() && getSession().hasPermission("rental-os:order:fee-review");
  const reductionView = (original: InsuranceClaimDetail) => reductionAccess() && snapshot.current === original
    ? verifiedReductionView(original, props.orderCurrency) : undefined;
  const canReduce = (original: InsuranceClaimDetail, option: ReductionOption) => {
    const review = reductionView(original);
    return !!review && !review.blocked && !original.pending && props.revision === original.caseRevision && review.options.includes(option);
  };
  const canLink = (original: InsuranceClaimDetail, line: InsuranceClaimFundLine) => {
    const sources = original.reconciliation?.sources;
    return fundAccess() && snapshot.current === original && !!sources?.allocations?.includes(line) && line.verified
      && !!sources.losses?.length && sources.losses.every(loss => loss.currency === line.currency)
      && Number.isSafeInteger(sources.linkRevision) && insuranceHash.safeParse(sources.linkSourceVersion).success
      && !sources.gaps.includes("fund_links_unverified") && (line.direction !== "recovery" && line.direction !== "refund"
        || !!claimFundReturnSource(line, sources.allocations));
  };
  const prepareLink = (original: InsuranceClaimDetail, line: InsuranceClaimFundLine) => perform(async current => {
    assertView(original);
    if (!canLink(original, line)) throw new Error(t("资金关联与原案件不一致，请重新读取原理赔。"));
    const links = insuranceClaimFundLinks.safeParse(await api.fundLinks(orderId, caseId, original.insuranceId)).data;
    current(); assertView(original);
    const sources = original.reconciliation!.sources!;
    if (!canLink(original, line) || !links || links.orderId !== orderId || links.caseId !== caseId || links.insuranceId !== original.insuranceId
      || links.revision !== sources.linkRevision || links.sourceVersion !== sources.linkSourceVersion
      || links.correctionRequired !== sources.correctionRequired)
      throw new Error(t("资金关联与原案件不一致，请重新读取原理赔。"));
    const ref = line.reference;
    const matches = links.links.filter(({ input: { reference: row } }) => row.kind === "insurance_transaction"
      ? ref.kind === row.kind && row.insuranceId === ref.insuranceId && row.transactionId === ref.transactionId
      : ref.kind === row.kind && row.eventId === ref.eventId);
    if (matches.length > 1 || (matches.length && (matches[0].revision > links.revision || matches[0].input.currency !== line.currency)))
      throw new Error(t("资金关联与原案件不一致，请重新读取原理赔。"));
    return matches[0] ?? null;
  });
  const lookupLink = (original: InsuranceClaimDetail, operationId: string) => perform(async current => {
    assertView(original);
    if (!fundAccess() || !claimOperationId.safeParse(operationId).success) throw new Error(t("请核对分款原操作号。"));
    const result = await api.fundLinkOriginal(orderId, caseId, original.insuranceId, operationId);
    current(); assertView(original);
    if (!fundAccess()) throw new DOMException("Aborted", "AbortError");
    if (result.status === "unknown" && result.retryable === false) return null;
    const checked = claimFundLinkReceipt.safeParse(result).data;
    if (!checked || checked.orderId !== orderId || checked.caseId !== caseId || checked.insuranceId !== original.insuranceId
      || checked.operationId !== operationId) throw new Error(t("请核对分款原操作号。"));
    if (checked.status === "committed") confirmedFundRevisions.current.set(checked.insuranceId,
      Math.max(confirmedFundRevisions.current.get(checked.insuranceId) ?? 0, checked.revision));
    setReceipt({ ...checked, action: "link_funds" }); snapshot.current = undefined; setView(undefined); setPolicies(undefined);
    try { const next = await fetchDetail(original.insuranceId, current); snapshot.current = next; setView(next); }
    catch (error) {
      current();
      const failure = error as { response?: { status?: number }; status?: number } | undefined;
      const status = failure?.response?.status ?? failure?.status;
      if (status === 401 || status === 403 || status === 404) throw error;
      setProblem(t("原分款收据已核实，最新资金明细待核，请重新读取。"));
    }
    return checked;
  });
  const lookupReduction = (original: InsuranceClaimDetail, operationId: string) => perform(async current => {
    assertView(original);
    if (!reductionAccess() || !claimOperationId.safeParse(operationId).success || saved.pending)
      throw new Error(t("请先核对原核减操作号和费用裁定权限。"));
    const { insuranceId } = original;
    const response = await api.reductionOriginal(orderId, caseId, insuranceId, operationId);
    current(); assertView(original);
    if (!reductionAccess()) throw new DOMException("Aborted", "AbortError");
    if (response.status === "unknown" && response.retryable === false) return null;
    const checked = await checkedReduction(response, orderId, caseId, { insuranceId, operationId });
    current(); assertView(original);
    if (!checked || !reductionAccess()) throw new Error(t("请先核对原核减操作号和费用裁定权限。"));
    setReceipt({ ...checked, action: "reduce_charge" });
    if (checked.status === "committed") await props.onReduced(checked);
    return checked;
  });
  const verifyCommand = (command: Command, original: InsuranceClaimDetail) => {
    assertView(original);
    if (command.action === "reduce_charge") {
      if (!reductionAccess() || props.revision !== original.caseRevision || !matchingReduction(original, command.value, props.orderCurrency))
        throw new Error(t("案件、原费用或实赔分款已变化，请重新核对"));
      return;
    }
    if (command.action === "link_funds") {
      const data = command.value, sources = original.reconciliation?.sources;
      const line = sources?.allocations?.find(row => same(row.reference, data.reference));
      if (!sources || !line || !canLink(original, line) || !claimFundLink.safeParse(data).success
        || data.expectedRevision !== sources.linkRevision || data.sourceVersion !== sources.sourceVersion || data.currency !== line.currency)
        throw new Error(t("资金关联与原案件不一致，请重新读取原理赔。"));
      return;
    }
    const value = command.value, action = command.action === "verify" ? "verify_payment" : command.value.action;
    if (!allowed(action, original) || value.expectedRevision !== original.revision || value.sourceVersion !== original.sourceVersion)
      throw new Error(t("理赔原件或来源修订已变化，请重新读取。"));
    if (command.action === "submit") {
      const data = command.value;
      if (!claimSubmission.safeParse(data).success || !original.recipient || data.recipient !== original.recipient.id
        || data.requirementId !== (data.action === "supplement" ? original.decision?.requirementId ?? null : null)
        || data.action === "supplement" && !original.decision?.requirementId
        || data.materials.some(row => !original.materials.some(item => item.materialId === row.materialId && item.contentHash === row.contentHash)))
        throw new Error(t("请核对原可用材料、接收方及对外授权。"));
    } else {
      const data = command.value, row = original.payments.find(item => item.transactionId === data.transactionId && item.requestId === data.requestId);
      if (!claimPaymentCheck.safeParse(data).success || !row || !canVerifyPayment(original, row) || row.transactionVersion !== data.transactionVersion)
        throw new Error(t("原交易已变化，请重新读取后逐笔核对。"));
    }
  };
  const execute = (submission?: { original: InsuranceClaimDetail; command: Command }) => perform(async current => {
    if (!storage || !locks || !key || saved.blocked) throw new Error(t("无法可靠保存原操作号，当前仅可查阅。"));
    return locks.request(key, { ifAvailable: true }, async lock => {
      current(); const state = references.read(storage, key, parseReference);
      if (!lock || state.blocked || (submission ? !!state.pending : !same(state.pending, saved.pending)))
        throw new Error(t("理赔原操作已变化，请先核对原号。"));
      let ref = state.pending;
      if (submission) {
        const { original, command } = submission; verifyCommand(command, original);
        const fresh = await fetchDetail(original.insuranceId, current);
        if (fresh.revision !== original.revision || fresh.sourceVersion !== original.sourceVersion || !same(fresh, original))
          throw new Error(t("理赔原件或来源修订已变化，请重新读取。"));
        verifyCommand(command, original);
        if (command.action === "reduce_charge") {
          const option = matchingReduction(original, command.value, props.orderCurrency)!;
          ref = await reductionReference(original, command.value, option);
          current(); verifyCommand(command, original);
        } else ref = { insuranceId: original.insuranceId, operationId: command.value.operationId, expectedRevision: command.value.expectedRevision,
          action: command.action === "verify" ? "verify_payment" : command.action === "link_funds" ? "link_funds" : command.value.action,
          requestId: command.action === "verify" ? command.value.requestId : null, transactionId: command.action === "verify" ? command.value.transactionId : null };
        references.retain(storage, key, ref); redraw(n => n + 1);
      }
      if (!ref) throw new Error(t("理赔原操作已变化，请先核对原号。"));
      const original = ref;
      setReceipt(undefined);
      let result: InsuranceCaseReceipt;
      const command = submission?.command;
      if (ref.action === "reduce_charge") {
        if (!reductionAccess() || command && command.action !== "reduce_charge") throw new DOMException("Aborted", "AbortError");
        const response = command ? await api.reduceCharge(orderId, caseId, ref.insuranceId, command.value)
          : await api.reductionOriginal(orderId, caseId, ref.insuranceId, ref.operationId);
        const checked = await checkedReduction(response, orderId, caseId, ref); current();
        if (!checked || !reductionAccess()) throw new Error(t("核减结果待核，请保留原号查询。"));
        result = { ...checked, action: "reduce_charge" };
      } else if (ref.action === "link_funds") {
        if (!fundAccess() || (command && command.action !== "link_funds")) throw new DOMException("Aborted", "AbortError");
        const response = command ? await api.linkFunds(orderId, caseId, ref.insuranceId, command.value)
          : await api.fundLinkOriginal(orderId, caseId, ref.insuranceId, ref.operationId);
        current();
        const checked = claimFundLinkReceipt.safeParse(response).data;
        if (!fundAccess() || !checked || checked.orderId !== orderId || checked.caseId !== caseId || checked.insuranceId !== ref.insuranceId
          || checked.operationId !== ref.operationId || (checked.status === "committed" ? checked.revision !== ref.expectedRevision + 1
            : checked.expectedRevision !== ref.expectedRevision)) throw new Error(t("理赔结果未知，仅读取原操作号。"));
        if (checked.status === "committed") confirmedFundRevisions.current.set(checked.insuranceId,
          Math.max(confirmedFundRevisions.current.get(checked.insuranceId) ?? 0, checked.revision));
        result = { ...checked, action: "link_funds" };
      } else {
        if (command?.action === "link_funds" || command?.action === "reduce_charge") throw new Error(t("理赔原操作已变化，请先核对原号。"));
        const response = await (command ? command.action === "submit"
          ? api.submit(orderId, caseId, ref.insuranceId, command.value) : api.verifyPayment(orderId, caseId, ref.insuranceId, command.value)
          : api.original(orderId, caseId, ref.insuranceId, ref.operationId)); current();
        if (response.status !== "committed" || response.orderId !== orderId || response.caseId !== caseId || response.insuranceId !== ref.insuranceId
          || response.operationId !== ref.operationId || response.action !== ref.action || response.revision !== ref.expectedRevision + 1
          || !uuid(response.requestId) || ref.requestId !== null && response.requestId !== ref.requestId || !Number.isFinite(Date.parse(response.recordedAt)))
          throw new Error(t("理赔结果未知，仅读取原操作号。"));
        result = response;
        knownClaimRevisions.current.set(response.insuranceId,
          Math.max(knownClaimRevisions.current.get(response.insuranceId) ?? 0, response.revision));
      }
      setReceipt(result); setPolicies(undefined); snapshot.current = undefined; setView(undefined);
      try { references.clear(storage, key, original); }
      catch { current(); result = { ...result, referenceCleanupPending: true }; setReceipt(result); }
      if (result.action === "reduce_charge" && result.status === "committed") {
        // 订单应付和原检查已换版，交由上层撤下旧案情、刷新订单，不能只更新理赔子页。
        await props.onReduced(result);
        return result;
      }
      try { const next = await fetchDetail(original.insuranceId, current); snapshot.current = next; setView(next); }
      catch (error) {
        current();
        const failure = error as { response?: { status?: number }; status?: number } | undefined;
        const status = failure?.response?.status ?? failure?.status;
        if (status === 401 || status === 403 || status === 404) throw error;
        setProblem(t("理赔原收据已核实，最新详情待核，请按原保单重读。"));
      }
      return result;
    });
  });
  const queryableRequests = (original: InsuranceClaimDetail) => {
    if (!permitted() || ![CLAIM_SUBMIT, CLAIM_VERIFY].some(code => getSession().hasPermission(code))) return [];
    // 显式空范围不回退到最新申请，旧接口仅沿原 canQuery 授权。
    return original.queryableRequestIds ?? (original.canQuery && original.latestRequestId ? [original.latestRequestId] : []);
  };
  const query = (original: InsuranceClaimDetail, requestId: string) => perform(async current => {
    assertView(original);
    if (!queryableRequests(original).includes(requestId))
      throw new Error(t("原申请查询范围或来源已变化，请重新读取原理赔。"));
    const latest = await fetchDetail(original.insuranceId, current);
    assertView(original);
    if (!queryableRequests(latest).includes(requestId) || latest.revision !== original.revision
      || latest.sourceVersion !== original.sourceVersion || latest.caseRevision !== original.caseRevision
      || latest.insuranceRevision !== original.insuranceRevision || latest.latestRequestId !== original.latestRequestId
      || !same(latest.queryableRequestIds, original.queryableRequestIds))
      throw new Error(t("原申请查询范围或来源已变化，请重新读取原理赔。"));
    snapshot.current = undefined; setView(undefined); setPolicies(undefined);
    const response = await api.query(orderId, caseId, original.insuranceId, requestId); current();
    const next = checkDetail(response, original.insuranceId);
    if (next.revision < latest.revision || next.caseRevision < latest.caseRevision || next.insuranceRevision < latest.insuranceRevision)
      throw new Error(t("理赔原件或来源修订已变化，请重新读取。"));
    snapshot.current = next; setView(next);
  });
  return { context, t, policies, view, receipt, busy, problem, saved, list, read, allowed, canVerifyPayment, assertView, execute, query,
    canLink, prepareLink, lookupLink, fundAccess, reductionAccess, reductionView, canReduce, lookupReduction, queryableRequests,
    canWrite: !!storage && !!locks && !!key && !saved.blocked && !saved.pending };
}
export type InsuranceClaimCaseWork = ReturnType<typeof useInsuranceClaimCase>;
