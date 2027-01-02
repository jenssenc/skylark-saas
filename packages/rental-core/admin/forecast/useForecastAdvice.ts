/** 建议只沿正式版本办理。原号跨标签保留，准备与原业务执行分开，失联只读原收据。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { FORECAST_ADOPT, FORECAST_ADVISE, FORECAST_ADVICE_KINDS, FORECAST_VIEW, assetProfileId,
  type ForecastAdvice, type ForecastAdviceGenerateInput, type ForecastAdvicePage, type ForecastAdviceReceipt,
  type ForecastAdviceVersion, type ForecastAdvicePreparation, type ForecastAdviceHistoryPage } from "@rental-os/rental-core";
import { createRentalForecastClient } from "@rental-os/rental-core/clients/forecast";
import { rentalOrderSessionIdentity, rentalOrderSessionScope, type RentalOrderPageContext } from "../orders/page-context";
import { useAdviceText } from "./advice-messages";

type Action = ForecastAdviceReceipt["action"];
type Reference = { operationId: string; locationId: string } & (
  { action: "generate"; input: Omit<ForecastAdviceGenerateInput, "operationId"> }
  | { action: Exclude<Action, "generate">; input: ForecastAdviceVersion; preparationId?: string });
export type AdviceReceipt = ForecastAdviceReceipt & { referenceCleanupPending?: true };
const uuid = (value: unknown): value is string => typeof value === "string"
  && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(value);
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const at = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
const versioned = (value: ForecastAdviceVersion) => uuid(value?.adviceId) && Number.isSafeInteger(value.revision)
  && value.revision > 0 && hash(value.adviceHash);
const id = (value: unknown): value is string => assetProfileId.safeParse(value).success;
function isAdviceReadDenied(error: unknown) {
  const failure = error as { status?: number; response?: { status?: number } } | undefined;
  const status = failure?.response?.status ?? failure?.status;
  return status === 401 || status === 403 || status === 404;
}
function parseReference(value: unknown): Reference | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const ref = value as Reference;
  if (!uuid(ref.operationId) || !id(ref.locationId) || !ref.input || typeof ref.input !== "object") return null;
  if (ref.action === "generate") return uuid(ref.input.sourceRunId) && id(ref.input.itemGroupId)
    && FORECAST_ADVICE_KINDS.includes(ref.input.kind) && (!ref.input.evaluationRunId || uuid(ref.input.evaluationRunId))
    && (ref.input.transportCostId === undefined || ref.input.kind === "transfer" && uuid(ref.input.transportCostId))
    && (!ref.input.target || ["asset", "lot"].includes(ref.input.target.kind) && id(ref.input.target.id)) ? ref : null;
  return ["view", "ignore", "prepare", "observe"].includes(ref.action) && versioned(ref.input)
    && (ref.action !== "observe" || uuid(ref.preparationId)) ? ref : null;
}
function validPreparation(value: ForecastAdvicePreparation) {
  if (!uuid(value.preparationId) || !at(value.preparedAt) || !at(value.expiresAt) || !hash(value.sourceHash)
    || value.target?.requiresOriginalConfirmation !== true || typeof value.target.operationId !== "string") return false;
  const target = value.target;
  if (target.kind === "asset_exit.propose") return uuid(target.objectId) && target.expectedRevision === 0
    && !!target.prefill && id(target.prefill.target?.id) && ["asset", "lot"].includes(target.prefill.target.kind)
    && Number.isSafeInteger(target.prefill.quantity) && target.prefill.quantity > 0;
  if (target.kind === "partner.draft") return uuid(target.objectId) && target.prefill?.action === "draft"
    && Number.isSafeInteger(target.prefill.expectedRevision) && target.prefill.expectedRevision > 0 && !!target.prefill.terms;
  if (target.kind === "marketing.save_draft") return id(target.objectId) && target.prefill?.id === target.objectId
    && Number.isSafeInteger(target.prefill.expectedRevision) && target.prefill.expectedRevision > 0 && Array.isArray(target.prefill.rules);
  if (target.kind === "asset_transfer.dispatch") return id(target.objectId) && target.prefill?.assetId === target.objectId
    && id(target.prefill.fromLocationId) && id(target.prefill.toLocationId) && target.prefill.fromLocationId !== target.prefill.toLocationId
    && target.prefill.expectedRevision === 0 && (target.prefill.plannedArrivalAt === undefined || at(target.prefill.plannedArrivalAt));
  return target.kind === "preventive.arrange" && target.prefill?.action === "arrange" && id(target.prefill.assetId)
    && Array.isArray(target.prefill.cycles) && target.prefill.cycles.length > 0;
}
function validEffectTarget(preparation: ForecastAdvicePreparation, effect: NonNullable<ForecastAdvice["effect"]>) {
  const target = preparation.target;
  if (target.kind === "preventive.arrange") {
    if (effect.objectId !== null && !id(effect.objectId)
      || effect.workOrderId !== undefined && (!id(effect.workOrderId) || effect.workOrderId !== effect.objectId)
      || effect.controlId !== undefined && effect.controlId !== null && !id(effect.controlId)) return false;
    const control = effect.maintenanceControl;
    return control === undefined || control !== null && typeof control === "object" && id(effect.workOrderId) && id(effect.controlId)
      && ["active", "cancelled", "released"].includes(control.status)
      && Number.isSafeInteger(control.revision) && control.revision > 0 && at(control.updatedAt)
      && (control.endedAt === null || at(control.endedAt));
  }
  if (target.kind !== "asset_transfer.dispatch") return effect.objectId === target.objectId;
  // 调出准备的 objectId 是原资产，执行后 objectId 才是新产生的原调拨单。
  if (effect.objectId !== null && !id(effect.objectId)) return false;
  if (effect.transfer && (effect.objectId === null || effect.transfer.assetId !== target.prefill.assetId
    || effect.transfer.fromLocationId !== target.prefill.fromLocationId || effect.transfer.toLocationId !== target.prefill.toLocationId
    || !at(effect.transfer.dispatchedAt) || effect.transfer.endedAt !== null && !at(effect.transfer.endedAt))) return false;
  const costs = effect.transportCosts;
  return !costs || ["observed", "partial", "not_observed", "unavailable"].includes(costs.coverage)
    && costs.paymentObserved === false && Array.isArray(costs.records) && costs.records.every(row => uuid(row.costId)
      && Number.isSafeInteger(row.revision) && row.revision > 0 && typeof row.currency === "string" && !!row.currency.trim()
      && Number.isFinite(row.amount) && row.amount >= 0)
    && new Set(costs.records.map(row => row.costId)).size === costs.records.length;
}
function validIdleEvidence(value: ForecastAdvice["evidence"]["idleWindow"]) {
  if (value === undefined) return true;
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
  return !!value && at(value.startAt) && at(value.endAt) && Date.parse(value.startAt) < Date.parse(value.endAt)
    && (value.serviceStartedAt == null || at(value.serviceStartedAt))
    && typeof value.timeZone === "string" && !!value.timeZone && ["continuous", "interrupted", "unverified"].includes(value.status)
    && count(value.wholeBusinessDays) && count(value.remainingQuantity) && count(value.sourceRevision) && value.sourceRevision > 0
    && (value.minimumRegistered === null ? value.status === "unverified" : count(value.minimumRegistered))
    && (value.ledgerMonth === null || /^\d{4}-(?:0[1-9]|1[0-2])$/u.test(value.ledgerMonth))
    && typeof value.unit === "string" && !!value.unit && hash(value.evidenceHash);
}
function validTransferEvidence(value: ForecastAdvice["evidence"]["transfer"]) {
  if (!value) return true;
  const basis = value.costBasis;
  return uuid(value.comparisonRunId) && id(value.locationId) && at(value.sourceAsOf)
    && (!basis || uuid(basis.costId) && Number.isSafeInteger(basis.revision) && basis.revision > 0
      && id(basis.transferId) && at(basis.recordedAt) && basis.scope === "historical_same_route_model"
      && basis.paymentObserved === false);
}
function validMaintenanceCapacity(value: ForecastAdvice) {
  const effect = value.effect, capacity = effect?.maintenanceCapacity;
  if (capacity === undefined) return true;
  const original = value.evidence.maintenance, target = value.preparation?.target;
  if (!capacity || !effect || value.kind !== "maintenance" || !original || target?.kind !== "preventive.arrange") return false;
  const control = target.prefill.control;
  // 两次读数共用原完整窗口。管控预计结束只核覆盖，不充当容量窗口结束。
  return capacity.locationId === value.locationId && capacity.itemGroupId === value.itemGroupId
    && at(capacity.startAt) && at(capacity.endAt) && at(original.startAt) && at(original.plannedEndAt)
    && Date.parse(capacity.startAt) === Date.parse(original.startAt)
    && Date.parse(capacity.startAt) < Date.parse(original.plannedEndAt)
    && Date.parse(original.plannedEndAt) <= Date.parse(capacity.endAt)
    && !!control && control.startAt === original.startAt && control.plannedEndAt === original.plannedEndAt
    && at(capacity.baselineObservedAt) && at(original.capacityObservedAt) && at(capacity.observedAt) && at(effect.observedAt)
    && Date.parse(capacity.baselineObservedAt) === Date.parse(original.capacityObservedAt)
    && Date.parse(capacity.observedAt) === Date.parse(effect.observedAt)
    && Date.parse(capacity.baselineObservedAt) <= Date.parse(capacity.observedAt)
    && Date.parse(capacity.observedAt) < Date.parse(capacity.startAt)
    && Number.isSafeInteger(capacity.baselineQuantity) && capacity.baselineQuantity >= 0
    && capacity.baselineQuantity === value.evidence.availableQuantity
    && Number.isSafeInteger(capacity.availableQuantity) && capacity.availableQuantity >= 0;
}
export function validAdvice(value: ForecastAdvice, locationId: string) {
  return value?.version === "rental-forecast-advice-1" && versioned(value) && value.locationId === locationId
    && id(value.itemGroupId) && FORECAST_ADVICE_KINDS.includes(value.kind) && at(value.createdAt) && at(value.updatedAt)
    && at(value.expiresAt) && ["generated", "viewed", "prepared", "effective", "ignored", "expired"].includes(value.state)
    && ["ready", "needs_evidence", "no_action"].includes(value.readiness) && typeof value.reason === "string"
    && typeof value.expectedImpact === "string" && Array.isArray(value.assumptions) && Array.isArray(value.invalidation)
    && Array.isArray(value.actions) && value.actions.every(action => ["view", "ignore", "prepare", "observe"].includes(action))
    && uuid(value.evidence?.sourceRunId) && hash(value.evidence.inputSha256) && at(value.evidence.sourceAsOf)
    && at(value.evidence.observedAt) && Array.isArray(value.evidence.gaps)
    && (!value.evidence.evaluationRunId || uuid(value.evidence.evaluationRunId))
    && validTransferEvidence(value.evidence.transfer)
    && validIdleEvidence(value.evidence.idleWindow)
    && (!value.preparation || validPreparation(value.preparation))
    && validMaintenanceCapacity(value)
    && (!value.effect || value.effect.causalAttribution === false && at(value.effect.observedAt)
      && !!value.preparation && value.effect.operationId === value.preparation.target.operationId
      && validEffectTarget(value.preparation, value.effect)
      && ["unknown", "original_saved", "effective", "rejected", "cancelled"].includes(value.effect.state)
      && Array.isArray(value.effect.gaps));
}

export function useForecastAdvice(context: RentalOrderPageContext, scope: string, locationId: string, onShowAdvice: (id: string) => void) {
  const { t } = useAdviceText(), { references, runtime, getSession } = context;
  const [page, setPage] = useState<ForecastAdvicePage>(), [view, setView] = useState<ForecastAdvice>();
  const [receipt, setReceipt] = useState<AdviceReceipt>(), [problem, setProblem] = useState("");
  const [history, setHistory] = useState<{ view: ForecastAdvice; page: ForecastAdviceHistoryPage }>();
  const [busy, setBusy] = useState(false), [, render] = useState(0);
  const active = useRef(false), generation = useRef(0), running = useRef<object | undefined>(undefined), snapshot = useRef(view);
  const historySnapshot = useRef(history);
  historySnapshot.current = history;
  snapshot.current = view;
  const owner = rentalOrderSessionScope(context.session), key = owner ? "rental:forecast-advice:v1:" + owner : "";
  let storage: Storage | undefined, locks: LockManager | undefined;
  try { storage = window.localStorage; locks = navigator.locks; } catch { /* 原件仍可按权读取。 */ }
  const saved = references.read(storage, key, parseReference);
  const allowed = () => {
    const session = getSession(), places = session.user?.locationScope;
    return active.current && document.visibilityState !== "hidden" && session.sessionVerified && session.authenticated && !session.user?.isSaasAdmin
      && rentalOrderSessionIdentity(session, runtime.currentSessionEpoch()) === scope
      && [FORECAST_VIEW, "rental-os:report:view", "rental-os:order:view"].every(code => session.hasPermission(code))
      && (!places || places.mode !== "selected" || places.locationIds.includes(locationId));
  };
  const check = () => { if (!allowed()) throw new DOMException("Aborted", "AbortError"); };
  const ticket = () => {
    const version = generation.current;
    return () => { check(); if (version !== generation.current) throw new DOMException("Aborted", "AbortError"); };
  };
  const client = createRentalForecastClient({ request: (path, input) => context.requestOriginal(path, {
    method: input.method === "GET" ? "get" : "post", data: input.data, retryAuthentication: false,
    headers: input.idempotencyKey ? { "Idempotency-Key": input.idempotencyKey } : undefined
  }) });
  const api = client.advice;
  const clear = () => {
    generation.current++; running.current = undefined; snapshot.current = undefined;
    historySnapshot.current = undefined; setHistory(undefined);
    setBusy(false); setView(undefined); setPage(undefined); setReceipt(undefined); setProblem("");
  };
  useLayoutEffect(() => { active.current = true; return () => { active.current = false; generation.current++; }; }, []);
  useEffect(() => { clear(); }, [locationId]);
  useEffect(() => {
    const hidden = () => { if (document.visibilityState === "hidden") clear(); };
    const changed = (event: StorageEvent) => { if (event.key === null || event.key === key) { clear(); render(n => n + 1); } };
    document.addEventListener("visibilitychange", hidden); window.addEventListener("pagehide", clear); window.addEventListener("storage", changed);
    return () => {
      document.removeEventListener("visibilitychange", hidden); window.removeEventListener("pagehide", clear); window.removeEventListener("storage", changed);
    };
  }, [key]);
  const perform = async <T,>(work: (current: () => void) => Promise<T>) => {
    const current = ticket(); current();
    if (running.current) throw new Error(t("正在读取或办理建议，请稍候。"));
    const request = {}; running.current = request; setBusy(true); setProblem("");
    try { return await work(current); }
    catch (error) {
      current(); snapshot.current = undefined; setView(undefined); setPage(undefined);
      historySnapshot.current = undefined; setHistory(undefined);
      if (isAdviceReadDenied(error)) setReceipt(undefined);
      setProblem(t("建议或原结果读取失败，请核对当前权限与原操作号。")); throw error;
    } finally {
      if (running.current === request) { running.current = undefined; if (active.current) { setBusy(false); render(n => n + 1); } }
    }
  };
  const fetchView = async (adviceId: string, current: () => void) => {
    const next = await api.detail(adviceId); current();
    if (next.adviceId !== adviceId || !validAdvice(next, locationId)) throw new Error(t("建议原版本或范围不一致，请重新读取。"));
    return next;
  };
  const read = (adviceId: string) => perform(async current => {
    if (!uuid(adviceId)) throw new Error(t("建议原版本或范围不一致，请重新读取。"));
    snapshot.current = undefined; setView(undefined); historySnapshot.current = undefined; setHistory(undefined);
    const next = await fetchView(adviceId, current); snapshot.current = next; setView(next);
    onShowAdvice(next.adviceId);
  });
  const readHistory = (more = false) => perform(async current => {
    const original = snapshot.current, previous = historySnapshot.current;
    if (!original || more && (previous?.view !== original || !previous.page.nextBeforeRevision))
      throw new Error(t("请重新读取当前建议后核对原修订。"));
    const beforeRevision = more ? previous!.page.nextBeforeRevision! : undefined;
    historySnapshot.current = undefined; setHistory(undefined);
    const next = await api.history({ adviceId: original.adviceId, ...(beforeRevision ? { beforeRevision } : {}) }); current();
    if (snapshot.current !== original || !Array.isArray(next.rows) || next.rows.length > 20 || next.rows.some((row, index) => {
      const { receipt, advice } = row;
      const capacity = advice.effect?.maintenanceCapacity, currentCapacity = original.effect?.maintenanceCapacity;
      return !validAdvice(advice, locationId) || advice.adviceId !== original.adviceId || advice.itemGroupId !== original.itemGroupId
        || advice.kind !== original.kind || advice.actions.length !== 0 || !versioned(receipt) || receipt.state !== "committed"
        || advice.evidence.sourceRunId !== original.evidence.sourceRunId || advice.evidence.inputSha256 !== original.evidence.inputSha256
        || capacity && currentCapacity && (Date.parse(capacity.startAt) !== Date.parse(currentCapacity.startAt)
          || Date.parse(capacity.endAt) !== Date.parse(currentCapacity.endAt)
          || Date.parse(capacity.baselineObservedAt) !== Date.parse(currentCapacity.baselineObservedAt)
          || capacity.baselineQuantity !== currentCapacity.baselineQuantity)
        || !["generate", "view", "ignore", "prepare", "observe"].includes(receipt.action)
        || typeof receipt.operationId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(receipt.operationId) || !at(receipt.occurredAt)
        || receipt.adviceId !== advice.adviceId || receipt.revision !== advice.revision || receipt.adviceHash !== advice.adviceHash
        || receipt.preparationId !== undefined && receipt.preparationId !== advice.preparation?.preparationId
        || receipt.occurredAt !== advice.updatedAt || receipt.revision > original.revision
        || beforeRevision !== undefined && receipt.revision >= beforeRevision
        || index > 0 && receipt.revision >= next.rows[index - 1].receipt.revision;
    }) || next.nextBeforeRevision !== null && (!Number.isSafeInteger(next.nextBeforeRevision) || next.nextBeforeRevision < 1
      || next.nextBeforeRevision !== next.rows.at(-1)?.receipt.revision))
      throw new Error(t("建议历史与原收据不一致，请重新读取当前建议。"));
    const result = { view: original, page: next }; historySnapshot.current = result; setHistory(result);
  });
  const list = (kind?: ForecastAdvice["kind"], more = false) => perform(async current => {
    if (!id(locationId) || more && !page?.next) throw new Error(t("请选择地点"));
    const cursor = more ? page!.next : undefined;
    snapshot.current = undefined; setView(undefined); setPage(undefined); historySnapshot.current = undefined; setHistory(undefined);
    const next = await api.list({ locationId, ...(kind ? { kind } : {}), ...(cursor ? { before: cursor } : {}) }); current();
    if (!Array.isArray(next.rows) || new Set(next.rows.map(row => row.adviceId)).size !== next.rows.length
      || next.rows.some(row => !validAdvice(row, locationId) || kind && row.kind !== kind)
      || cursor && next.next?.adviceId === cursor.adviceId && next.next.createdAt === cursor.createdAt)
      throw new Error(t("建议原版本或范围不一致，请重新读取。"));
    setPage(next);
  });
  const execute = (action: Action | "original", input?: Omit<ForecastAdviceGenerateInput, "operationId">) => perform(async current => {
    if (!storage || !locks || !key || saved.blocked) throw new Error(t("无法可靠保存原操作号，当前仅可查阅。"));
    await locks.request(key, { ifAvailable: true }, async lock => {
      current(); const state = references.read(storage, key, parseReference);
      if (!lock || state.blocked) throw new Error(t("无法可靠保存原操作号，当前仅可查阅。"));
      let ref = state.pending;
      if (action === "original") {
        if (!ref || ref.operationId !== saved.pending?.operationId || ref.locationId !== locationId)
          throw new Error(t("请按原地点及原号核对建议结果。"));
      } else {
        if (ref) throw new Error(t("请先核对原建议操作。"));
        const operationId = crypto.randomUUID();
        if (action === "generate") {
          if (!input || !getSession().hasPermission(FORECAST_ADVISE)) throw new Error(t("建议操作权限或原版本已变化。"));
          if (!uuid(input.sourceRunId) || !id(input.itemGroupId) || !FORECAST_ADVICE_KINDS.includes(input.kind)
            || input.evaluationRunId && !uuid(input.evaluationRunId) || input.comparisonRunId && !uuid(input.comparisonRunId)
            || input.preventivePlanId && !uuid(input.preventivePlanId) || input.preventiveProjectId && !id(input.preventiveProjectId)
            || input.preventiveControlTypeCode && !id(input.preventiveControlTypeCode)
            || input.partnerAgreementId && !uuid(input.partnerAgreementId)
            || input.transportCostId !== undefined && !uuid(input.transportCostId)
            || input.marketingPlanId && !id(input.marketingPlanId)
            || input.pricingPlanId && !id(input.pricingPlanId) || input.kind === "asset_exit" && !input.target)
            throw new Error(t("请核对建议参数与原固定输入。"));
          if (input.pricingPlanId && input.marketingPlanId) throw new Error(t("原定价方案与原营销草稿请分别生成建议。"));
          if (input.target && (!["asset_exit", "transfer", "maintenance"].includes(input.kind)
              || !["asset", "lot"].includes(input.target.kind) || !id(input.target.id))
            || input.comparisonRunId && input.kind !== "transfer"
            || (input.preventivePlanId || input.preventiveProjectId || input.preventiveControlTypeCode) && input.kind !== "maintenance"
            || (input.pricingPlanId || input.marketingPlanId) && input.kind !== "pricing"
            || input.transportCostId !== undefined && input.kind !== "transfer"
            || input.partnerAgreementId && input.kind !== "replenish") throw new Error(t("请核对建议参数与原固定输入。"));
          const source = await client.detail(input.sourceRunId); current();
          if (source.algorithm !== "source-snapshot-1" || source.runId !== input.sourceRunId || source.input.locationId !== locationId
            || source.input.tenantId !== getSession().tenant?.tenantId || source.input.workspaceId !== getSession().currentWorkspaceId
            || !source.input.itemGroupIds.includes(input.itemGroupId) || source.inputSha256 !== source.input.inputSha256)
            throw new Error(t("请核对建议参数与原固定输入。"));
          if (input.evaluationRunId) {
            const evaluation = await client.detail(input.evaluationRunId); current();
            if (evaluation.runId !== input.evaluationRunId || evaluation.algorithm !== "rental-forecast-baseline-1"
              || evaluation.evaluation.sourceRunId !== source.runId || evaluation.inputSha256 !== source.inputSha256)
              throw new Error(t("请核对建议参数与原固定输入。"));
          }
          ref = { operationId, locationId, action, input: structuredClone(input) };
        } else {
          if (!view || snapshot.current !== view) throw new Error(t("建议操作权限或原版本已变化。"));
          const fresh = await fetchView(view.adviceId, current);
          if (fresh.revision !== view.revision || fresh.adviceHash !== view.adviceHash || !fresh.actions.includes(action)
            || (action === "prepare" || action === "observe") && !getSession().hasPermission(FORECAST_ADOPT)
            || action === "ignore" && !getSession().hasPermission(FORECAST_ADVISE))
            throw new Error(t("建议操作权限或原版本已变化。"));
          ref = { operationId, locationId, action, input: { adviceId: view.adviceId, revision: view.revision, adviceHash: view.adviceHash },
            ...(action === "observe" ? { preparationId: fresh.preparation?.preparationId } : {}) };
        }
        if (!parseReference(ref)) throw new Error(t("建议操作权限或原版本已变化。"));
        references.retain(storage, key, ref); render(n => n + 1);
      }
      const reference = ref!; current();
      const send = () => {
        if (reference.action === "generate") return api.generate({ ...reference.input, operationId: reference.operationId });
        const command = { ...reference.input, operationId: reference.operationId };
        switch (reference.action) {
          case "prepare": return api.prepare({ ...command, confirmed: true });
          case "observe": return api.observe({ ...command, preparationId: reference.preparationId! });
          case "view": return api.view(command);
          case "ignore": return api.ignore(command);
        }
      };
      setReceipt(undefined);
      const answer = await (action === "original" ? api.original(reference.operationId) : send()); current();
      if (answer.state !== "committed" || answer.operationId !== reference.operationId || answer.action !== reference.action
        || !versioned(answer) || !at(answer.occurredAt) || reference.action !== "generate"
        && (answer.adviceId !== reference.input.adviceId || answer.revision !== reference.input.revision + 1))
        throw new Error(t("请先核对原建议操作。"));
      setReceipt(answer); setPage(undefined);
      onShowAdvice(answer.adviceId);
      snapshot.current = undefined; setView(undefined); historySnapshot.current = undefined; setHistory(undefined);
      try {
        const next = await fetchView(answer.adviceId, current);
        if (next.revision < answer.revision || next.revision === answer.revision && next.adviceHash !== answer.adviceHash
          || reference.action === "generate" && (next.evidence.sourceRunId !== reference.input.sourceRunId
            || next.kind !== reference.input.kind || next.itemGroupId !== reference.input.itemGroupId
            || next.parameters?.transportCostId !== reference.input.transportCostId))
          throw new Error(t("建议原版本或范围不一致，请重新读取。"));
        snapshot.current = next; setView(next);
      } catch (error) {
        current();
        if (isAdviceReadDenied(error)) throw error;
        setProblem(t("建议操作已记录，原详情读取待核，请沿已核编号重读。")); return;
      }
      try { references.clear(storage, key, reference); }
      catch { current(); setReceipt({ ...answer, referenceCleanupPending: true }); }
    });
  });
  return { page, view, receipt, problem, busy, saved, read, list, execute, readHistory,
    history: history && history.view === view ? history.page : undefined,
    assertHistory(value: ForecastAdvice) {
      check();
      const original = historySnapshot.current;
      if (!original || snapshot.current !== original.view || !original.page.rows.some(row => row.advice === value))
        throw new DOMException("Aborted", "AbortError");
    },
    canWrite: !!storage && !!locks && !!key && !saved.blocked && !saved.pending,
    assertView(value: ForecastAdvice) { check(); if (snapshot.current !== value) throw new DOMException("Aborted", "AbortError"); },
    clear };
}
export type ForecastAdviceWork = ReturnType<typeof useForecastAdvice>;
