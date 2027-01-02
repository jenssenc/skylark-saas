/** 保险准备与实际申请分开确认。只按原订单、修订及冻结报价办理，结果未知仅读原操作。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { assetProfileId, insuranceCompareTime, insuranceTime, type RentalOrder } from "@rental-os/rental-core";
import { createRentalStaffInsuranceApi, type InsuranceCatalog, type InsuranceOperationReceipt, type InsurancePrepare,
  type InsuranceSourceReview, type InsuranceSubmit, type RentalInsuranceList, type RentalInsuranceView } from "@rental-os/rental-core/clients/staff";
import { rentalOrderSessionIdentity, rentalOrderSessionScope, useRentalOrderContext } from "./page-context";
import { useInsuranceText } from "./inspection-claim-insurance-messages";

export type InsuranceProps = { orderId: string; scope: string };
type Reference = { insuranceId: string; operationId: string; action: "prepare" | "submit"; expectedRevision: number; sourceVersion: string };
export type InsuranceReceipt = Exclude<InsuranceOperationReceipt, { status: "unknown" }> & { referenceCleanupPending?: true };
export type InsuranceEditorSource = { catalog: InsuranceCatalog; order: RentalOrder; insuranceId: string; original?: RentalInsuranceView };
const uuid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(value);
export const insuranceDigest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
function parseReference(value: unknown): Reference | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const ref = value as Reference;
  return Object.keys(ref).length === 5 && uuid(ref.insuranceId) && typeof ref.operationId === "string"
    && /^[A-Za-z0-9_-]{1,128}$/u.test(ref.operationId) && ["prepare", "submit"].includes(ref.action)
    && Number.isSafeInteger(ref.expectedRevision) && ref.expectedRevision >= 0 && insuranceDigest(ref.sourceVersion) ? ref : null;
}
function validView(value: RentalInsuranceView, orderId: string) {
  return value?.orderId === orderId && uuid(value.insuranceId) && Number.isSafeInteger(value.revision) && value.revision > 0
    && ["not_applied", "submitted", "insured", "rejected", "cancelling", "cancelled", "expired"].includes(value.state)
    && typeof value.sourceChanged === "boolean" && (value.draftSourceChanged === undefined || typeof value.draftSourceChanged === "boolean")
    && (value.sourceVersion === null || insuranceDigest(value.sourceVersion)) && Array.isArray(value.requests)
    && new Set(value.requests.map(row => row.id)).size === value.requests.length
    && value.requests.every(row => uuid(row.id) && insuranceDigest(row.requestHash) && insuranceDigest(row.offerVersion)
      && ["apply", "amend", "cancel"].includes(row.action) && ["prepared", "dispatching", "unknown", "observed"].includes(row.status));
}

/** 只绑定展示的原对照对象，草稿办理仍使用独立来源许可及提交前复读。 */
export function insuranceSourceReviewFor(value: RentalInsuranceView): InsuranceSourceReview | undefined {
  const review = value.sourceReview;
  if (!review || !["compared", "unavailable"].includes(review.status) || !["policy", "request", "draft"].includes(review.basis)
    || !insuranceDigest(review.originalSourceVersion) || review.currentSourceVersion !== value.sourceVersion
    || !Array.isArray(review.differences) || !Array.isArray(review.subjectChanges) || !Array.isArray(review.gaps)
    || !insuranceTime.safeParse(review.rentalPeriod?.original?.startAt).success
    || !insuranceTime.safeParse(review.rentalPeriod?.original?.endAt).success
    || review.rentalPeriod.current !== null && (!insuranceTime.safeParse(review.rentalPeriod.current?.startAt).success
      || !insuranceTime.safeParse(review.rentalPeriod.current?.endAt).success)
    || review.status === "compared" && (review.currentSourceVersion === null || review.rentalPeriod.current === null || review.gaps.length > 0))
    return undefined;
  if (review.basis === "draft") {
    return !value.policy && review.requestId === null && review.originalSourceVersion === value.draft?.offer.sourceVersion ? review : undefined;
  }
  const request = value.requests.find(row => row.id === review.requestId);
  if (!request || review.originalSourceVersion !== request.offer.sourceVersion) return undefined;
  if (review.basis === "request") return !value.policy && !value.draft ? review : undefined;
  const policy = value.policy, observed = request.observation;
  if (!policy || observed?.outcome !== "accepted" || !observed.policy || policy.policyNo !== observed.policy.policyNo
    || policy.policyVersion !== observed.policy.policyVersion || policy.sequence !== observed.policy.sequence
    || policy.externalApplicationId !== observed.policy.externalApplicationId) return undefined;
  return review;
}

export function useInspectionClaimInsurance({ orderId, scope }: InsuranceProps) {
  const context = useRentalOrderContext(), { t } = useInsuranceText(), { references, runtime } = context;
  const [page, setPage] = useState<RentalInsuranceList>(), [view, setView] = useState<RentalInsuranceView>();
  const [source, setSource] = useState<InsuranceEditorSource>(), [receipt, setReceipt] = useState<InsuranceReceipt>();
  const [problem, setProblem] = useState(""), [busy, setBusy] = useState(false), [, redraw] = useState(0);
  const active = useRef(false), generation = useRef(0), running = useRef<object | undefined>(undefined);
  const knownRevisions = useRef(new Map<string, number>());
  const snapshot = useRef(view), editorSource = useRef(source); snapshot.current = view; editorSource.current = source;
  const owner = rentalOrderSessionScope(context.session), key = owner ? "rental:insurance:v1:" + JSON.stringify([owner, orderId]) : "";
  let storage: Storage | undefined, locks: LockManager | undefined;
  try { storage = window.localStorage; locks = navigator.locks; } catch { /* 缺少原号持久化时保留只读。 */ }
  const saved = references.read(storage, key, parseReference);
  const allowed = () => {
    const session = context.getSession();
    return active.current && document.visibilityState !== "hidden" && assetProfileId.safeParse(orderId).success
      && session.sessionVerified && session.authenticated && !session.user?.isSaasAdmin
      && rentalOrderSessionIdentity(session, runtime.currentSessionEpoch()) === scope
      && ["rental-core:insurance:view", "rental-os:order:view"].every(code => session.hasPermission(code));
  };
  const current = () => { if (!allowed()) throw new DOMException("Aborted", "AbortError"); };
  const ticket = () => {
    const version = generation.current;
    return () => { current(); if (version !== generation.current) throw new DOMException("Aborted", "AbortError"); };
  };
  const api = createRentalStaffInsuranceApi({ request: (path, options) => context.requestOriginal(path, {
    method: options?.method === "POST" ? "post" : "get", data: options?.data, retryAuthentication: false,
    headers: options?.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : undefined
  }) });
  const clear = () => {
    generation.current++; running.current = undefined; snapshot.current = undefined; editorSource.current = undefined;
    knownRevisions.current.clear();
    setPage(undefined); setView(undefined); setSource(undefined); setReceipt(undefined); setBusy(false); setProblem("");
  };
  useLayoutEffect(() => { active.current = true; return () => { active.current = false; generation.current++; }; }, []);
  useEffect(() => { clear(); }, [orderId, scope]);
  useEffect(() => {
    const hidden = () => { if (document.visibilityState === "hidden") clear(); };
    const changed = (event: StorageEvent) => { if (event.key === null || event.key === key) { clear(); redraw(n => n + 1); } };
    document.addEventListener("visibilitychange", hidden); window.addEventListener("pagehide", clear); window.addEventListener("storage", changed);
    return () => {
      document.removeEventListener("visibilitychange", hidden); window.removeEventListener("pagehide", clear); window.removeEventListener("storage", changed);
    };
  }, [key]);
  const perform = async <T,>(work: (check: () => void) => Promise<T>) => {
    const check = ticket(); check();
    if (running.current) throw new Error(t("正在核对保险原件，请稍候。"));
    const request = {}; running.current = request; setBusy(true); setProblem("");
    try { return await work(check); }
    catch (error) {
      check(); snapshot.current = undefined; editorSource.current = undefined; setSource(undefined); setView(undefined); setPage(undefined);
      const failure = error as { response?: { status?: number }; status?: number } | undefined;
      const status = failure?.response?.status ?? failure?.status;
      if (status === 401 || status === 403 || status === 404) { knownRevisions.current.clear(); setReceipt(undefined); }
      setProblem(t("保险读取或办理待核，请核对当前权限、原订单和原操作号。")); throw error;
    } finally { if (running.current === request) { running.current = undefined; if (active.current) { setBusy(false); redraw(n => n + 1); } } }
  };
  const validCurrentView = (value: RentalInsuranceView) => validView(value, orderId)
    && value.revision >= (knownRevisions.current.get(value.insuranceId) ?? 0);
  const fetchView = async (insuranceId: string, check: () => void) => {
    const next = await api.detail(orderId, insuranceId); check();
    if (!validCurrentView(next) || next.insuranceId !== insuranceId) throw new Error(t("保险原件或修订不一致，请重新读取。"));
    knownRevisions.current.set(insuranceId, next.revision);
    return next;
  };
  const read = (insuranceId: string) => perform(async check => {
    snapshot.current = undefined; editorSource.current = undefined; setSource(undefined); setView(undefined);
    const next = await fetchView(insuranceId, check); snapshot.current = next; setView(next);
  });
  const list = (more = false) => perform(async check => {
    const after = more ? page?.nextAfter : undefined;
    if (more && !after) throw new Error(t("保险原件或修订不一致，请重新读取。"));
    snapshot.current = undefined; editorSource.current = undefined; setSource(undefined); setView(undefined); setPage(undefined);
    const next = await api.list(orderId, after ?? undefined); check();
    if (next.orderId !== orderId || !Array.isArray(next.records) || next.records.some(row => !validCurrentView(row))
      || new Set(next.records.map(row => row.insuranceId)).size !== next.records.length || next.nextAfter && (!uuid(next.nextAfter) || next.nextAfter === after))
      throw new Error(t("保险原件或修订不一致，请重新读取。"));
    for (const row of next.records) knownRevisions.current.set(row.insuranceId, row.revision);
    setPage(next);
  });
  const openEditor = (original?: RentalInsuranceView) => perform(async check => {
    if (original) { if (snapshot.current !== original) throw new DOMException("Aborted", "AbortError"); }
    editorSource.current = undefined; setSource(undefined);
    const catalog = await api.catalog(orderId); check();
    const order = await context.api.order(orderId); check();
    if (!insuranceDigest(catalog.sourceVersion) || !Array.isArray(catalog.products) || order.id !== orderId
      || order.tenantId !== context.getSession().tenant?.tenantId || !Array.isArray(order.lines) || !Array.isArray(order.allocations))
      throw new Error(t("保险原件或修订不一致，请重新读取。"));
    const next = original ? await fetchView(original.insuranceId, check) : undefined;
    if (next && (next.revision !== original!.revision || next.sourceVersion !== catalog.sourceVersion))
      throw new Error(t("保险原件或修订不一致，请重新读取。"));
    const result = { catalog, order, insuranceId: original?.insuranceId ?? crypto.randomUUID(), original: next };
    editorSource.current = result; setSource(result);
  });
  const execute = (submission?: { insuranceId: string; action: "prepare"; data: InsurancePrepare; source: InsuranceEditorSource }
    | { insuranceId: string; action: "submit"; data: InsuranceSubmit; view: RentalInsuranceView }, recoverQuote = false) => perform(async check => {
    if (!storage || !locks || !key || saved.blocked) throw new Error(t("无法可靠保存原操作号，当前仅可查阅。"));
    await locks.request(key, { ifAvailable: true }, async lock => {
      check(); const state = references.read(storage, key, parseReference);
      if (!lock || state.blocked) throw new Error(t("无法可靠保存原操作号，当前仅可查阅。"));
      let ref = state.pending;
      if (submission) {
        if (ref || !context.getSession().hasPermission(submission.action === "prepare" ? submission.data.plan.action === "apply"
          ? "rental-core:insurance:apply" : "rental-core:insurance:change" : submission.view.draft?.plan.action === "apply"
            ? "rental-core:insurance:apply" : "rental-core:insurance:change")) throw new Error(t("保险办理权限或原修订已变化。"));
        if (submission.action === "prepare") {
          if (editorSource.current !== submission.source || submission.data.sourceVersion !== submission.source.catalog.sourceVersion
            || submission.insuranceId !== submission.source.insuranceId || submission.data.expectedRevision !== (submission.source.original?.revision ?? 0)
            || submission.source.catalog.availability.status !== "available") throw new Error(t("保险办理权限或原修订已变化。"));
        } else {
          const fresh = await fetchView(submission.insuranceId, check), draft = submission.view.draft;
          if (snapshot.current !== submission.view || !draft || fresh.revision !== submission.view.revision
            || (fresh.draftSourceChanged ?? fresh.sourceChanged) || !fresh.draft
            || submission.data.expectedRevision !== submission.view.revision || submission.data.offerVersion !== draft.version
            || fresh.sourceVersion !== submission.data.sourceVersion || fresh.draft.version !== submission.data.offerVersion
            || draft.version !== fresh.draft.version || !insuranceTime.safeParse(fresh.draft.offer.expiresAt).success
            || !(insuranceCompareTime(new Date().toISOString(), fresh.draft.offer.expiresAt) < 0)
            || fresh.requests.some(row => row.status === "dispatching" || row.status === "unknown" || row.observation?.outcome === "pending"))
            throw new Error(t("保险办理权限或原修订已变化。"));
        }
        ref = { insuranceId: submission.insuranceId, operationId: submission.data.operationId, action: submission.action,
          expectedRevision: submission.data.expectedRevision, sourceVersion: submission.data.sourceVersion };
        if (!parseReference(ref)) throw new Error(t("保险办理权限或原修订已变化。"));
        references.retain(storage, key, ref); redraw(n => n + 1);
      } else if (!ref || ref.operationId !== saved.pending?.operationId) throw new Error(t("请核对原保险操作号。"));
      const reference = ref!;
      if (recoverQuote && (submission || reference.action !== "prepare")) throw new Error(t("请核对原保险操作号。"));
      const result = await (submission ? submission.action === "prepare" ? api.prepare(orderId, reference.insuranceId, submission.data)
        : api.submit(orderId, reference.insuranceId, submission.data)
        : recoverQuote ? api.queryQuote(orderId, reference.insuranceId, reference.operationId)
          : api.original(orderId, reference.insuranceId, reference.operationId)); check();
      if (result.status === "unknown" || result.orderId !== orderId || result.insuranceId !== reference.insuranceId
        || result.operationId !== reference.operationId || result.action !== reference.action || (result.status === "committed"
          ? result.revision !== reference.expectedRevision + 1 : result.expectedRevision !== reference.expectedRevision))
        throw new Error(t("原保险结果未知，仅读取原操作号。"));
      setReceipt(result); setPage(undefined);
      editorSource.current = undefined; setSource(undefined); snapshot.current = undefined; setView(undefined);
      if (result.status === "committed") {
        // 原收据先锁定已核修订，详情失联或旧快照不得恢复较早的冻结报价。
        knownRevisions.current.set(reference.insuranceId, Math.max(result.revision, knownRevisions.current.get(reference.insuranceId) ?? 0));
        try { const next = await fetchView(reference.insuranceId, check); snapshot.current = next; setView(next); }
        catch (error) {
          check();
          const failure = error as { response?: { status?: number }; status?: number } | undefined;
          const status = failure?.response?.status ?? failure?.status;
          if (status === 401 || status === 403 || status === 404) throw error;
          setProblem(t("原保险办理已记录，详情读取待核，请按原编号重读。"));
        }
      }
      try { references.clear(storage, key, reference); }
      catch { check(); setReceipt({ ...result, referenceCleanupPending: true }); }
      if (result.status === "rejected") throw new Error(t("原保险办理已明确拒绝，请核对原依据。"));
    });
  });
  const query = (original: RentalInsuranceView, requestId: string) => perform(async check => {
    if (snapshot.current !== original || !original.requests.some(row => row.id === requestId)) throw new DOMException("Aborted", "AbortError");
    snapshot.current = undefined; setView(undefined); setPage(undefined);
    const next = await api.query(orderId, original.insuranceId, requestId); check();
    if (!validCurrentView(next) || next.insuranceId !== original.insuranceId || next.revision < original.revision
      || !next.requests.some(row => row.id === requestId)) throw new Error(t("保险原件或修订不一致，请重新读取。"));
    knownRevisions.current.set(next.insuranceId, next.revision);
    snapshot.current = next; setView(next);
  });
  return { context, page, view, source, receipt, problem, busy, saved, list, read, openEditor, execute, query,
    queryQuote: () => execute(undefined, true),
    canWrite: !!storage && !!locks && !!key && !saved.pending && !saved.blocked,
    closeEditor() { current(); editorSource.current = undefined; setSource(undefined); },
    assertView(value: RentalInsuranceView) { current(); if (snapshot.current !== value) throw new DOMException("Aborted", "AbortError"); }
  };
}
export type InsuranceWork = ReturnType<typeof useInspectionClaimInsurance>;
