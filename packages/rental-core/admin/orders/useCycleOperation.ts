/** 周期协议沿正式员工 SDK 和宿主原操作日志办理。断线只读原号，客户确认由本人端独立完成。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocale } from "@rental-os/platform-admin/locale";
import { createRentalStaffCycleApi, matchesCycleRefusal, cycleRescheduleProposalId, type RentalCycleOriginal, type RentalCycleReceipt } from "@rental-os/rental-core/clients/staff";
import { CYCLE_BILL, CYCLE_CONTACT, CYCLE_MANAGE, CYCLE_RECONCILE, CYCLE_VIEW } from "@rental-os/rental-core";
import { rentalOrderSessionIdentity, rentalOrderSessionScope, useRentalOrderContext } from "./page-context";

export type CycleAction = Extract<RentalCycleReceipt["action"], "draft" | "withdraw" | "issue" | "allocate" | "contact" | "correct" | "reschedule_prepare" | "termination_record">;
export type CycleReference = { action: CycleAction; operationId: string; planHash: string;
  agreementId?: string; revision?: number; sequence?: number; billId?: string; changeId?: string; orderId?: string; quoteId?: string; sourceHash?: string; noticeRevision?: number };
const actions: CycleAction[] = ["draft", "withdraw", "issue", "allocate", "contact", "correct", "reschedule_prepare", "termination_record"];
export const cycleId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_.:-]{1,191}$/u.test(id);
function parse(value: unknown): CycleReference | null {
  const ref = value as CycleReference | null;
  if (!ref || !actions.includes(ref.action) || typeof ref.operationId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(ref.operationId)
    || typeof ref.planHash !== "string" || !/^[a-f0-9]{64}$/u.test(ref.planHash)) return null;
  if (ref.action === "draft") return Object.keys(ref).length === 3 ? ref : null;
  if (!cycleId(ref.agreementId) || !Number.isSafeInteger(ref.revision) || !ref.revision || ref.revision < 1) return null;
  if (ref.action === "termination_record") return Object.keys(ref).length === 8 && cycleId(ref.orderId)
    && Number.isSafeInteger(ref.noticeRevision) && ref.noticeRevision! >= 3 && ref.noticeRevision! <= ref.revision
    && typeof ref.sourceHash === "string" && /^[a-f0-9]{64}$/u.test(ref.sourceHash) ? ref : null;
  if (ref.action === "reschedule_prepare") return Object.keys(ref).length === 8 && cycleId(ref.orderId) && cycleId(ref.quoteId)
    && typeof ref.sourceHash === "string" && /^[a-f0-9]{64}$/u.test(ref.sourceHash) ? ref : null;
  if (ref.action === "issue") return Object.keys(ref).length === 6 && Number.isSafeInteger(ref.sequence) && !!ref.sequence && ref.sequence > 0 ? ref : null;
  if (ref.action === "allocate" || ref.action === "contact") return Object.keys(ref).length === 6 && cycleId(ref.billId) ? ref : null;
  if (ref.action === "correct") return Object.keys(ref).length === 6 && cycleId(ref.changeId) ? ref : null;
  return Object.keys(ref).length === 5 ? ref : null;
}

export function useCycleOperation(scope: string, onDenied: () => void, canReceive: () => boolean) {
  const { t } = useLocale();
  const { session, getSession, runtime, requestOriginal, references } = useRentalOrderContext();
  const owner = rentalOrderSessionScope(session), key = owner ? "rental:cycle:v1:" + owner : "";
  const alive = useRef(false), inFlight = useRef(false), accessVersion = useRef(0);
  const [busy, setBusy] = useState(false), [, redraw] = useState(0);
  const denied = useRef(onDenied);
  denied.current = onDenied;
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    const changed = (event: StorageEvent) => { if (event.key === key || event.key === null) redraw(n => n + 1); };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [key]);
  const allowed = (action?: CycleAction) => {
    const current = getSession();
    if (!owner || !current.sessionVerified || !current.authenticated || current.user?.isSaasAdmin
      || rentalOrderSessionIdentity(current, runtime.currentSessionEpoch()) !== scope) return false;
    const required = [CYCLE_VIEW, "rental-os:order:view", "rental-os:member:view"];
    if (action === "draft" || action === "withdraw" || action === "reschedule_prepare") required.push(CYCLE_MANAGE, "rental-os:order:operate");
    if (action === "termination_record") required.push(CYCLE_MANAGE, "rental-os:order:operate", "rental-os:finance:view");
    if (action === "issue" || action === "allocate" || action === "correct") required.push("rental-os:finance:view", "rental-os:order:settle");
    if (action === "issue" || action === "correct") required.push(CYCLE_BILL);
    if (action === "allocate" || action === "correct") required.push(CYCLE_RECONCILE, "rental-os:finance:reconcile");
    if (action === "contact") required.push(CYCLE_CONTACT, "rental-os:finance:view", "rental-os:order:operate");
    return required.every(code => current.hasPermission(code));
  };
  const check = (action?: CycleAction) => {
    if (!alive.current || !allowed(action)) throw new DOMException(t("周期协议范围已变化"), "AbortError");
  };
  const protect = async <T,>(read: () => Promise<T>) => {
    check();
    const version = accessVersion.current;
    try {
      const value = await read();
      check();
      if (version !== accessVersion.current) throw new DOMException(t("周期协议范围已变化"), "AbortError");
      return value;
    } catch (error) {
      check();
      const failure = error as { status?: number; response?: { status?: number } } | null;
      const status = failure?.response?.status ?? failure?.status;
      if (status === 401 || status === 403) { accessVersion.current++; denied.current(); }
      throw error;
    }
  };
  const api = createRentalStaffCycleApi({ request: (path, options) => requestOriginal(path, {
    method: options?.method === "POST" ? "post" : "get", data: options?.data, params: options?.query, retryAuthentication: false,
    headers: options?.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : undefined
  }) });
  let storage: Storage | undefined, locks: LockManager | undefined;
  try { storage = window.localStorage; locks = navigator.locks; } catch { /* 无可靠原引用时保留只读。 */ }
  const read = () => references.read(storage, key, parse);
  const pending = read();
  const blocked = pending.blocked || !key || !storage || !locks;
  const run = async (submission?: { reference: CycleReference; check(): void; send(): Promise<RentalCycleOriginal> }) => {
    // 切到后台再返回时，旧请求也不能清除待核引用。只允许新页面按原操作号核对。
    const checkPage = (action?: CycleAction) => {
      check(action);
      if (!canReceive()) throw new DOMException(t("周期协议范围已变化"), "AbortError");
    };
    checkPage(submission?.reference.action);
    if (blocked || !locks || inFlight.current) throw new Error(t("无法可靠保存原操作"));
    inFlight.current = true; setBusy(true);
    try {
      return await locks.request(key, { ifAvailable: true }, async lock => {
        checkPage(submission?.reference.action);
        const saved = read(), ref = submission?.reference ?? saved.pending;
        if (!lock || saved.blocked || !ref || !parse(ref) || (submission ? !!saved.pending : JSON.stringify(ref) !== JSON.stringify(pending.pending)))
          throw new Error(t("原操作已变化，请重新核对"));
        checkPage(ref.action);
        if (submission) { submission.check(); references.retain(storage, key, ref); redraw(n => n + 1); }
        const result = await protect(() => submission ? submission.send() : api.original(ref.operationId));
        checkPage(ref.action);
        if (ref.action === "termination_record" && matchesCycleRefusal(result, {
          ...ref, action: ref.action, agreementId: ref.agreementId!, revision: ref.revision!, orderId: ref.orderId!,
          noticeRevision: ref.noticeRevision!, sourceHash: ref.sourceHash!
        })) {
          references.clear(storage, key, ref);
          throw new Error(t("本次终止复核未登记，请重新读取原通知与交回依据。"));
        }
        if (ref.action === "reschedule_prepare" && matchesCycleRefusal(result, {
          action: ref.action, operationId: ref.operationId, agreementId: ref.agreementId!, revision: ref.revision!, planHash: ref.planHash,
          orderId: ref.orderId!, quoteId: ref.quoteId!, sourceHash: ref.sourceHash!
        })) {
          references.clear(storage, key, ref);
          throw new Error(t("原操作已拒绝，未生成改期提案。请重新核对协议和报价。"));
        }
        if (ref.action === "contact" && result.state === "rejected" && result.action === "contact"
          && matchesCycleRefusal(result, { ...ref, action: "contact", agreementId: ref.agreementId!, revision: ref.revision!, billId: ref.billId! })) {
          references.clear(storage, key, ref);
          throw new Error(t({ revision_changed: "原协议修订已变化，未登记此次沟通。", bill_settled: "账单已结清，未登记此次沟通。",
            already_contacted: "本期已有沟通记录，未重复登记。" }[result.reason]));
        }
        if (result.state !== "committed" || result.operationId !== ref.operationId || result.action !== ref.action
          || !cycleId(result.agreementId) || result.planHash !== ref.planHash
          || result.revision !== (ref.action === "draft" ? 1 : ref.revision! + 1)
          || ref.agreementId && ref.agreementId !== result.agreementId || ref.sequence && ref.sequence !== result.sequence
          || ref.billId && ref.billId !== result.billId || ref.changeId && ref.changeId !== result.changeId
          || ref.action === "termination_record" && (result.orderId !== ref.orderId || result.noticeRevision !== ref.noticeRevision
            || result.sourceHash !== ref.sourceHash || !Number.isFinite(Date.parse(result.occurredAt)))
          || ref.action === "reschedule_prepare" && (ref.orderId !== result.orderId || result.sourceHash !== ref.sourceHash
            || result.quoteId !== ref.quoteId || !cycleRescheduleProposalId(result.proposalId)))
          throw new Error(t("办理结果待核，请查询原操作"));
        references.clear(storage, key, ref);
        return result;
      });
    } finally {
      inFlight.current = false;
      if (alive.current) { setBusy(false); redraw(n => n + 1); }
    }
  };
  const canViewFinance = () => allowed() && getSession().hasPermission("rental-os:finance:view");
  return { api, allowed, canViewFinance, check, protect, run, pending: pending.pending, busy, blocked };
}
