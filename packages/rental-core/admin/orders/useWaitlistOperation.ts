/** 只存经办范围内的原操作引用。新指令必须独占此引用，恢复只读原收据。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocale } from "@rental-os/platform-admin/locale";
import type { WaitlistReceipt } from "@rental-os/rental-core";
import { rentalOrderSessionIdentity, rentalOrderSessionScope, useRentalOrderContext } from "./page-context";
import type { WaitlistClient } from "./WaitlistOrderSource";

export const delegatedActions = { register: "受托登记", revise: "受托修订", pause: "暂停候补", resume: "恢复候补", cancel: "取消候补" };
export type DelegatedAction = keyof typeof delegatedActions;
type Operation = { operationId: string } & (
  | { locationId: string }
  | { action: "register" }
  | { action: Exclude<DelegatedAction, "register">; intentId: string; revision: number });
type Submission = { reference: Operation; check(): void; send(): Promise<WaitlistReceipt> };
const id = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,191}$/u.test(value);
function parse(value: unknown, notify: boolean): Operation | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Operation, size = Object.keys(row).length;
  if (typeof row.operationId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(row.operationId)) return null;
  if (notify) return size === 2 && "locationId" in row && id(row.locationId) ? row : null;
  if (!("action" in row) || !Object.hasOwn(delegatedActions, row.action)) return null;
  if (row.action === "register") return size === 2 ? row : null;
  return size === 4 && id(row.intentId) && Number.isSafeInteger(row.revision) && row.revision > 0 ? row : null;
}

export function waitlistResponseStatus(error: unknown) {
  const failure = error as { response?: { status?: number }; status?: number } | null;
  return failure?.response?.status ?? failure?.status;
}

export function useWaitlistOperation(scope: string, client: WaitlistClient, kind: "manage" | "notify") {
  const { t } = useLocale();
  const { session, getSession, runtime, references } = useRentalOrderContext();
  const owner = rentalOrderSessionScope(session), notify = kind === "notify";
  const key = owner && "rental:waitlist:" + kind + ":v1:" + owner;
  const [busy, setBusy] = useState(false), [, redraw] = useState(0);
  const alive = useRef(false), inFlight = useRef(false);
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    const update = (event: StorageEvent) => {
      if (event.key === key || event.key === null) redraw(n => n + 1);
    };
    window.addEventListener("storage", update);
    return () => window.removeEventListener("storage", update);
  }, [key]);
  let storage: Storage | undefined, locks: LockManager | undefined;
  try { storage = window.localStorage; locks = navigator.locks; } catch { /* 引用不可用时保持只读。 */ }
  const read = () => references.read(storage, key, input => parse(input, notify));
  const state = read();
  const check = (write = true) => {
    const current = getSession();
    if (!alive.current || !current.sessionVerified || !current.authenticated || !owner
      || rentalOrderSessionIdentity(current, runtime.currentSessionEpoch()) !== scope
      || !current.hasPermission("rental-core:waitlist:view") || !current.hasPermission("rental-os:member:view")
      || write && !current.hasPermission("rental-core:waitlist:" + kind)
      || notify && !current.hasPermission("system:integration:manage"))
      throw new DOMException(t("候补读取受限"), "AbortError");
  };
  const blocked = state.blocked || !key || !storage || !locks;
  const run = async (submission?: Submission, verifyOriginal?: (receipt: WaitlistReceipt) => Promise<void>) => {
    // 原委托回读也要保有当前代办权。权限恢复后仍查同一个操作号。
    const requireAction = !notify || !!submission;
    check(requireAction);
    if (blocked || !locks || inFlight.current) throw new Error(t("无法可靠保存原操作"));
    inFlight.current = true;
    setBusy(true);
    try {
      return await locks.request(key, { ifAvailable: true }, async lock => {
        check(requireAction);
        const now = read();
        const ref = submission?.reference ?? now.pending;
        if (!lock || now.blocked || !ref || !parse(ref, notify) || (submission ? now.pending : JSON.stringify(ref) !== JSON.stringify(state.pending)))
          throw new Error(t("原操作已变化，请重新核对"));
        if (submission) {
          submission.check();
          references.retain(storage, key, ref);
          redraw(n => n + 1);
        }
        const result = await (submission ? submission.send() : client.original(ref.operationId)).catch(error => {
          check(requireAction);
          // 仅首次单事务代办或批次的明确业务拒绝解除占用。回读失败、断线及服务故障仍用原键。
          if (submission && [400, 403, 404, 409, 422].includes(waitlistResponseStatus(error) ?? 0)) references.clear(storage, key, ref);
          throw error;
        });
        check(requireAction);
        if (result.state !== "committed" || result.operationId !== ref.operationId || ("locationId" in ref
          ? result.action !== "notify" || !id(result.batchId)
          : result.action !== ref.action || !id(result.intentId) || !Number.isSafeInteger(result.revision) || !result.revision || !result.status ||
            ref.action === "pause" && result.status !== "paused" || ref.action === "resume" && result.status !== "active" ||
            ref.action === "cancel" && result.status !== "cancelled" ||
            (ref.action !== "register" && (ref.intentId !== result.intentId || result.revision !== ref.revision + 1))))
          throw new Error(t("办理结果待核，请查询原操作"));
        if (!submission && verifyOriginal) {
          await verifyOriginal(result);
          check(requireAction);
        }
        references.clear(storage, key, ref);
        return result;
      });
    } finally {
      inFlight.current = false;
      if (alive.current) { setBusy(false); redraw(n => n + 1); }
    }
  };
  return { busy, blocked, pending: state.pending, check, run };
}
