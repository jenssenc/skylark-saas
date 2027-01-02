/** 配送更正沿原订单版本准备和确认。跨标签保留阶段及原号，失联后按原阶段回读。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { formSnapshotFingerprint } from "@rental-os/platform-admin/forms";
import { DISPATCH_MANAGE, assetProfileId, dispatchAppointmentConfirmation, dispatchAppointmentOriginal,
  dispatchAppointmentPreparation, type DispatchAppointmentPreparation, type DispatchAppointmentPreview,
  type DispatchAppointmentReceipt, type RentalOrder } from "@rental-os/rental-core";
import { rentalOrderSessionScope, useRentalOrderContext } from "../orders/page-context";
import { useDispatchAppointmentText } from "./appointment-messages";
import type { DispatchWork } from "./useDispatch";

type OriginalReference = { orderId: string; operationId: string; expectedUpdatedAt: string };
type Reference = OriginalReference & ({ phase: "prepare" } | { phase: "apply"; preparedOperationId: string; previewHash: string });
type Edits = Pick<DispatchAppointmentPreparation, "deliveryAddressDraft" | "deliveryAddressId" | "services" | "collectionAt">;
type KnownReceipt = Exclude<DispatchAppointmentReceipt, { status: "unknown" }>;
const same = (left: unknown, right: unknown) => formSnapshotFingerprint(left) === formSnapshotFingerprint(right);
const instant = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
const validUntil = (value: DispatchAppointmentPreview) => Math.min(Date.parse(value.expiresAt),
  value.collectionAt === undefined ? Infinity : Date.parse(value.collectionAt));

function parseReference(value: unknown): Reference | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const ref = value as Reference;
  if (!dispatchAppointmentOriginal.safeParse({ orderId: ref.orderId, operationId: ref.operationId, phase: ref.phase }).success
    || !instant(ref.expectedUpdatedAt)) return null;
  if (ref.phase === "prepare") return Object.keys(ref).length === 4 ? ref : null;
  return Object.keys(ref).length === 6 && dispatchAppointmentConfirmation.safeParse({ orderId: ref.orderId,
    operationId: ref.operationId, preparedOperationId: ref.preparedOperationId, previewHash: ref.previewHash,
    customerConfirmed: true, confirmationReference: "original", reason: "original"
  }).success ? ref : null;
}

function validPreview(value: DispatchAppointmentPreview, ref: Reference) {
  return ref.phase === "prepare" && value.expectedUpdatedAt === ref.expectedUpdatedAt
    && /^[a-f0-9]{64}$/u.test(value.previewHash) && instant(value.expiresAt)
    && (value.collectionAt === undefined || instant(value.collectionAt))
    && typeof value.currency === "string" && !!value.currency && value.differenceAmount === 0
    && [value.payableAmount, value.depositAmount, value.preAuthAmount].every(amount => Number.isFinite(amount) && amount >= 0)
    && value.confirmationChannel === "admin_recorded" && value.inventory === "recheck_on_confirm"
    && Array.isArray(value.services) && new Set(value.services.map(row => row.occurrenceId)).size === value.services.length
    && value.services.every(row => !!row.occurrenceId && assetProfileId.safeParse(row.serviceId).success
      && Number.isSafeInteger(row.quantity) && row.quantity > 0 && instant(row.scheduledStartAt)
      && instant(row.scheduledEndAt) && Date.parse(row.scheduledEndAt) > Date.parse(row.scheduledStartAt)
      && assetProfileId.safeParse(row.serviceLocationId).success && typeof row.changed === "boolean");
}

export function useDispatchAppointment(work: DispatchWork, orderId: string) {
  const context = useRentalOrderContext(), { t } = useDispatchAppointmentText();
  const [order, setOrder] = useState<RentalOrder>(), [preview, setPreview] = useState<DispatchAppointmentPreview>();
  const [receipt, setReceipt] = useState<KnownReceipt>(), [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false), [, redraw] = useState(0);
  const mounted = useRef(false), generation = useRef(0), running = useRef<object | undefined>(undefined);
  const original = useRef(order), prepared = useRef(preview);
  original.current = order; prepared.current = preview;
  const owner = rentalOrderSessionScope(context.session);
  const key = owner ? "rental:dispatch-appointment:v1:" + JSON.stringify([owner, orderId]) : "";
  let storage: Storage | undefined, locks: LockManager | undefined;
  try { storage = window.localStorage; locks = navigator.locks; } catch { /* 原订单仍可按权读取。 */ }
  const parse = (value: unknown) => {
    const ref = parseReference(value);
    return ref?.orderId === orderId ? ref : null;
  };
  const saved = context.references.read(storage, key, parse);
  const canManage = () => work.current() && [DISPATCH_MANAGE, "rental-os:order:operate", "rental-os:order:view"]
    .every(code => context.getSession().hasPermission(code));
  const check = () => {
    work.check();
    if (!mounted.current || !context.getSession().hasPermission("rental-os:order:view"))
      throw new DOMException("Aborted", "AbortError");
  };
  const clear = () => {
    generation.current++; running.current = undefined; original.current = undefined; prepared.current = undefined;
    setOrder(undefined); setPreview(undefined); setReceipt(undefined); setProblem(""); setBusy(false);
  };
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; generation.current++; }; }, []);
  useEffect(() => {
    const changed = (event: StorageEvent) => { if (event.key === null || event.key === key) { clear(); redraw(n => n + 1); } };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [key]);
  useEffect(() => {
    if (!preview) return;
    const remaining = validUntil(preview) - Date.now();
    if (remaining <= 0) return;
    const timer = window.setTimeout(() => redraw(n => n + 1), Math.min(remaining + 1, 2147483647));
    return () => window.clearTimeout(timer);
  }, [preview]);
  const perform = async <T,>(operation: (current: () => void) => Promise<T>) => {
    check();
    if (running.current) throw new Error(t("正在核对配送更正，请稍候。"));
    const version = generation.current, request = {};
    const current = () => { check(); if (version !== generation.current) throw new DOMException("Aborted", "AbortError"); };
    running.current = request; setBusy(true); setProblem("");
    try { return await work.protect(() => operation(current)); }
    catch (error) {
      current();
      const failure = error as { status?: number; response?: { status?: number } } | undefined;
      if ([401, 403, 404].includes(failure?.response?.status ?? failure?.status ?? 0)) {
        original.current = undefined; prepared.current = undefined; setOrder(undefined); setPreview(undefined); setReceipt(undefined);
      }
      setProblem(error instanceof Error ? t(error.message) : t("配送更正待核，请按原操作号读取。"));
      throw error;
    } finally {
      if (running.current === request) { running.current = undefined; if (mounted.current) { setBusy(false); redraw(n => n + 1); } }
    }
  };
  const readOrder = async (current: () => void) => {
    const value = await context.api.order(orderId); current();
    if (value.id !== orderId || value.tenantId !== context.getSession().tenant?.tenantId || !instant(value.updatedAt))
      throw new Error(t("原配送订单已变化，请重新读取。"));
    return value;
  };
  const load = () => perform(async current => {
    original.current = undefined; setOrder(undefined);
    const value = await readOrder(current); original.current = value; setOrder(value);
  });
  const accept = (result: DispatchAppointmentReceipt, ref: Reference, current: () => void) => {
    current();
    if (result.status === "unknown" || result.orderId !== orderId || result.operationId !== ref.operationId
      || result.status === "prepared" && !validPreview(result, ref)
      || result.status === "committed" && (ref.phase !== "apply" || !assetProfileId.safeParse(result.changeId).success || !instant(result.updatedAt))
      || result.status === "rejected" && (result.phase !== ref.phase || !result.message))
      throw new Error(t("配送更正结果未知，仅读取原操作号。"));
    setReceipt(result);
    if (result.status === "prepared") { prepared.current = result; setPreview(result); }
    else {
      prepared.current = undefined; setPreview(undefined);
      if (result.status === "committed") { original.current = undefined; setOrder(undefined); }
      try { context.references.clear(storage, key, ref); }
      catch { setProblem(t("原结果已核实，本机原号暂未清理，请继续核对原号。")); }
    }
    return result;
  };
  const locked = async <T,>(current: () => void, operation: (ref: Reference | null) => Promise<T>) => {
    if (!key || !storage || !locks || saved.blocked) throw new Error(t("无法可靠保存原操作号，当前仅可查阅。"));
    return locks.request(key, { ifAvailable: true }, async lock => {
      current();
      const state = context.references.read(storage, key, parse);
      if (!lock || state.blocked || !same(state.pending, saved.pending)) throw new Error(t("配送原操作已变化，请先核对原号。"));
      return operation(state.pending);
    });
  };
  const recover = () => perform(current => locked(current, async ref => {
    if (!ref) throw new Error(t("配送原操作已变化，请先核对原号。"));
    prepared.current = undefined; setPreview(undefined); setReceipt(undefined);
    const result = await work.api.appointmentOriginal({ orderId, operationId: ref.operationId, phase: ref.phase });
    return accept(result, ref, current);
  }));
  const prepare = (before: RentalOrder, edits: Edits) => perform(current => locked(current, async ref => {
    if (ref || !canManage() || original.current !== before) throw new Error(t("请重新读取原单后准备配送更正。"));
    const fresh = await readOrder(current);
    if (fresh.updatedAt !== before.updatedAt) { original.current = fresh; setOrder(fresh); throw new Error(t("原配送订单已变化，请重新读取。")); }
    if (!canManage() || original.current !== before) throw new DOMException("Aborted", "AbortError");
    const parsed = dispatchAppointmentPreparation.safeParse({ ...edits, orderId, expectedUpdatedAt: before.updatedAt, operationId: crypto.randomUUID() });
    if (!parsed.success) throw new Error(t(parsed.error.issues.find(issue => issue.code === "custom")?.message
      ?? "请核对原单、预约和客户确认依据。"));
    const command = parsed.data;
    const pending: Reference = { phase: "prepare", orderId, operationId: command.operationId, expectedUpdatedAt: before.updatedAt };
    context.references.retain(storage, key, pending); setReceipt(undefined); redraw(n => n + 1);
    return accept(await work.api.appointmentPrepare(command), pending, current);
  }));
  const confirm = (value: DispatchAppointmentPreview, confirmationReference: string, reason: string) => perform(current => locked(current, async ref => {
    if (!canManage() || prepared.current !== value || !ref || ref.phase !== "prepare" || ref.operationId !== value.operationId
      || value.orderId !== orderId || original.current?.updatedAt !== value.expectedUpdatedAt || validUntil(value) <= Date.now())
      throw new Error(t("原配送准备已变化或过期，请核对原号后重新准备。"));
    const command = dispatchAppointmentConfirmation.parse({ orderId, operationId: crypto.randomUUID(), preparedOperationId: value.operationId,
      previewHash: value.previewHash, customerConfirmed: true, confirmationReference, reason });
    const pending: Reference = { phase: "apply", orderId, operationId: command.operationId, expectedUpdatedAt: value.expectedUpdatedAt,
      preparedOperationId: value.operationId, previewHash: value.previewHash };
    context.references.retain(storage, key, pending); prepared.current = undefined; setPreview(undefined); setReceipt(undefined); redraw(n => n + 1);
    return accept(await work.api.appointmentConfirm(command), pending, current);
  }));
  const discard = (value: DispatchAppointmentPreview) => perform(current => locked(current, async ref => {
    if (!ref || ref.phase !== "prepare" || ref.operationId !== value.operationId || prepared.current !== value)
      throw new Error(t("配送原操作已变化，请先核对原号。"));
    context.references.clear(storage, key, ref); prepared.current = undefined; setPreview(undefined); setReceipt(undefined);
  }));
  return { t, context, order, preview, receipt, saved, busy, problem, load, recover, prepare, confirm, discard, check,
    canManage: canManage(), expired: !!preview && validUntil(preview) <= Date.now(),
    canPersist: !!key && !!storage && !!locks && !saved.blocked };
}
export type DispatchAppointmentWork = ReturnType<typeof useDispatchAppointment>;
