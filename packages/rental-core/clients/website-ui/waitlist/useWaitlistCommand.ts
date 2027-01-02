/** 持久化本人、当前商户及空间下的原键和最小原件定位。失去应答须取原收据，定位仅供重新授权读取。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { WaitlistAction, WaitlistReceipt } from "@rental-os/rental-core/clients/website";
import { websiteBrowser, websiteStorage } from "../host";
import { AuthError, captureCustomerHostSession, waitlistApi } from "../data/authClient";
import { validId } from "./entry";

export type Owner = NonNullable<ReturnType<typeof captureCustomerHostSession>>;
type PersonalAction = Exclude<WaitlistAction, "notify">;
type ReturnTarget = { kind: "intent" | "quote"; id: string; revision?: number };
type Pending = { action: PersonalAction; operationId: string; target?: ReturnTarget };
const actions: PersonalAction[] = ["register", "revise", "pause", "resume", "cancel", "delegate", "revoke", "open", "quote", "order"];

function validTarget(action: PersonalAction, value: unknown): value is ReturnTarget {
  const target = value as ReturnTarget | undefined;
  if (!target || !validId(target.id)) return false;
  if (action === "quote" || action === "order") return Object.keys(target).length === 2 && (target.kind === "intent" || target.kind === "quote");
  return ["revise", "pause", "resume", "cancel"].includes(action) && target.kind === "intent" && Object.keys(target).length === 3
    && Number.isSafeInteger(target.revision) && target.revision! > 0;
}

function restore(key: string): { blocked: boolean; pending?: Pending } {
  try {
    const raw = websiteStorage().getItem(key);
    if (raw === null) return { blocked: !websiteBrowser.locks };
    const ref: Pending = JSON.parse(raw);
    const targetValid = ref.target === undefined ? Object.keys(ref).length === 2
      : Object.keys(ref).length === 3 && validTarget(ref.action, ref.target);
    if (targetValid && typeof ref.operationId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(ref.operationId)
      && actions.includes(ref.action)) return { blocked: !websiteBrowser.locks, pending: ref };
  } catch { /* 损坏的原引用必须保留。 */ }
  return { blocked: true };
}

export function useWaitlistCommand(owner: Owner, en: boolean, onResult: (receipt: WaitlistReceipt) => void,
  onDenied: (status: number) => void, onRejected: (target: ReturnTarget | undefined, recovered: boolean, action: "quote" | "order") => void) {
  const key = "rental:waitlist:personal:v1:" + owner.operationScope;
  const current = useRef(false), locked = useRef(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [, render] = useState(0);
  useLayoutEffect(() => { current.current = true; return () => { current.current = false; }; }, []);
  useEffect(() => {
    const changed = (event: StorageEvent) => { if (!event.key || event.key === key) render(n => n + 1); };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [key]);
  const assertCurrent = () => {
    if (!current.current || !owner.current()) throw new DOMException("Customer session changed", "AbortError");
  };
  const state = restore(key);
  const run = async (action?: PersonalAction, send?: (id: string) => Promise<WaitlistReceipt>, prepare?: () => Promise<boolean>, target?: ReturnTarget) => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true); setError("");
    const failed = en ? "Check the original operation before continuing." : "请先核对原操作。";
    try {
      assertCurrent();
      if (!websiteBrowser.locks || state.blocked) throw new Error(failed);
      await websiteBrowser.locks.request(key, { ifAvailable: true }, async lock => {
        assertCurrent();
        const saved = restore(key);
        if (!lock || saved.blocked || saved.pending?.operationId !== state.pending?.operationId
          || saved.pending?.action !== state.pending?.action
          || JSON.stringify(saved.pending?.target) !== JSON.stringify(state.pending?.target) || (action && saved.pending)) throw new Error(failed);
        // 同一浏览器的报价复核与建单共用原锁。复核失败时尚未分配新键，原待核引用保持原样。
        if (action && prepare) {
          if (!await prepare()) return;
          assertCurrent();
          const prepared = restore(key);
          if (prepared.blocked || prepared.pending) throw new Error(failed);
        }
        if (target && (!action || !validTarget(action, target))) throw new Error(failed);
        const ref: Pending | undefined = action ? { operationId: crypto.randomUUID(), action, ...(target && { target }) } : saved.pending;
        if (!ref) throw new Error(failed);
        const storage = websiteStorage(), encoded = JSON.stringify(ref);
        if (action) storage.setItem(key, encoded);
        const confirmKey = () => {
          assertCurrent();
          if (storage.getItem(key) !== encoded) throw new Error(failed);
        };
        const clear = () => {
          confirmKey();
          storage.removeItem(key);
          if (storage.getItem(key) !== null) throw new Error(failed);
        };
        confirmKey();
        const request = send ? send(ref.operationId) : waitlistApi.original(ref.operationId);
        const receipt = await request.catch(failure => {
          confirmKey();
          if (!send || !(failure instanceof AuthError)) throw failure;
          // 交易可能已进入原报价或建单事务。按原键读取业务裁定，不能只据 HTTP 状态解除占用。
          if (action === "quote" || action === "order") {
            if (failure.status === 422 || failure.status === 409) return waitlistApi.original(ref.operationId);
          } else if ([400, 403, 404, 409, 422].includes(failure.status)) clear();
          throw failure;
        });
        confirmKey();
        if (receipt.state === "unknown" || receipt.operationId !== ref.operationId || receipt.action !== ref.action) throw new Error(failed);
        if (receipt.state === "rejected") {
          if (receipt.retryable !== false || (receipt.action === "quote" ? receipt.reason !== "selection_changed" : receipt.reason !== "order_not_accepted"))
            throw new Error(failed);
          clear();
          onRejected(ref.target, !action, receipt.action);
          setError(receipt.action === "quote"
            ? (en ? "This option changed. Check availability again." : "原方案已变化，报价未成立，请重新查货。")
            : (en ? "The order was declined. Check availability and get a new quote." : "本次建单未成立，请重新查货并核对最新报价。"));
          return;
        }
        if (receipt.state !== "committed") throw new Error(failed);
        const valid = receipt.action === "quote" ? receipt.quote?.quoteId : receipt.action === "order" ? receipt.orderId
          : receipt.action === "delegate" || receipt.action === "revoke" ? receipt.delegationId : receipt.intentId;
        if (!validId(valid)) throw new Error(failed);
        // 核对本次提交的修订，不用随后可能已变更的详情代替原回执。旧存档只有动作和原号。
        if (["register", "revise", "pause", "resume", "cancel"].includes(ref.action)) {
          const target = ref.target;
          if (!Number.isSafeInteger(receipt.revision) || !(receipt.revision! > 0) || !receipt.status
            || target?.revision && (receipt.intentId !== target.id || receipt.revision !== target.revision + 1)
            || receipt.action === "pause" && receipt.status !== "paused" || receipt.action === "resume" && receipt.status !== "active"
            || receipt.action === "cancel" && receipt.status !== "cancelled") throw new Error(failed);
        }
        // 原单已成立时仍可能待补关联。保留同一原键，只能继续读取原收据。
        if (receipt.associationPending) {
          if (receipt.action !== "order" || receipt.status || receipt.revision != null) throw new Error(failed);
        } else clear();
        onResult(receipt);
      });
    } catch (failure) {
      if (current.current && owner.current()) {
        if (failure instanceof AuthError && [401, 403].includes(failure.status)) onDenied(failure.status);
        setError(failure instanceof AuthError ? failure.message : failed);
      }
    } finally {
      locked.current = false;
      if (current.current) setBusy(false);
    }
  };
  return { ...state, busy, error, run, clearError: () => setError(""), disabled: busy || state.blocked || !!state.pending };
}
