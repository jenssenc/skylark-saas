/** 调度沿原宿主请求和操作引用。只保存定位，断线后按原号复核。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ASSET_TRANSFER_READ_CODES, DISPATCH_EXECUTE, DISPATCH_MANAGE, DISPATCH_RESOURCE, DISPATCH_VIEW,
  assetProfileId, dispatchCommand, dispatchOperation, type DispatchCommand, type DispatchReceipt } from "@rental-os/rental-core";
import { createRentalStaffDispatchApi } from "@rental-os/rental-core/clients/staff";
import { rentalOrderSessionIdentity, rentalOrderSessionScope, rentalRecordRead, useRentalOrderContext } from "../orders/page-context";

export type DispatchWrite = Extract<DispatchCommand, { action: "assign" | "cancel" | "receive_return" | "resource" | "relief_assign" | "relief_cancel" }>;
type Reference = { operationId: string; action: DispatchWrite["action"]; id: string; locationId: string; revision: number };
export type VerifiedDispatch = Exclude<DispatchReceipt, { status: "unknown" }> & { referenceCleanupPending?: true };

function parseReference(value: unknown): Reference | null {
  const ref = value as Reference | null;
  if (!ref || Object.keys(ref).length !== 5 || !dispatchOperation.safeParse(ref.operationId).success
    || !assetProfileId.safeParse(ref.id).success || !assetProfileId.safeParse(ref.locationId).success
    || !["resource", "assign", "cancel", "receive_return", "relief_assign", "relief_cancel"].includes(ref.action)
    || !Number.isSafeInteger(ref.revision) || ref.revision < 0) return null;
  return ref;
}

export function useDispatch(scope: string, onWithdraw: (reason: "permission" | "hidden") => void) {
  const { t } = useLocale();
  const { session, getSession, runtime, requestOriginal, references } = useRentalOrderContext();
  const owner = rentalOrderSessionScope(session);
  const key = owner && "rental:transport-dispatch:v1:" + owner;
  const alive = useRef(false), active = useRef(false), generation = useRef(0);
  const [busy, setBusy] = useState(false), [, refresh] = useState(0);
  const redraw = () => refresh(n => n + 1);
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    const hide = () => {
      if (document.visibilityState !== "hidden") return;
      generation.current++;
      onWithdraw("hidden");
    };
    const leave = () => { generation.current++; onWithdraw("hidden"); };
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", leave);
    return () => { document.removeEventListener("visibilitychange", hide); window.removeEventListener("pagehide", leave); };
  }, []);
  useEffect(() => {
    const changed = (e: StorageEvent) => { if (!e.key || e.key === key) redraw(); };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [key]);
  const current = () => {
    const now = getSession();
    return !!owner && document.visibilityState !== "hidden" && now.sessionVerified && now.authenticated
      && !now.user?.isSaasAdmin && now.hasPermission(DISPATCH_VIEW)
      && rentalOrderSessionIdentity(now, runtime.currentSessionEpoch()) === scope;
  };
  const check = () => {
    if (!alive.current || !current()) throw new DOMException(t("调度范围已变化，请重新读取"), "AbortError");
  };
  const has = (code: string) => session.hasPermission(code);
  const orders = has("rental-os:order:view"), manage = orders && has(DISPATCH_MANAGE);
  const routes = manage || orders && has(DISPATCH_EXECUTE);
  const transfers = ASSET_TRANSFER_READ_CODES.some(has);
  const resources = session.user?.dataScope !== "own" && (has(DISPATCH_RESOURCE) || has(DISPATCH_MANAGE));
  const allowed = (action: DispatchWrite["action"]) => {
    if (!current()) return false;
    if (action === "resource") return resources && has(DISPATCH_RESOURCE);
    return manage && (action !== "receive_return" || has("rental-os:order:return") || has("rental-os:order:operate"));
  };
  const protect = async <T,>(request: () => Promise<T>) => {
    check();
    const version = generation.current;
    try {
      const value = await request();
      check();
      if (version !== generation.current) throw new DOMException(t("调度范围已变化，请重新读取"), "AbortError");
      return value;
    } catch (error) {
      check();
      const failure = error as { status?: number; response?: { status?: number } } | null;
      const status = failure?.response?.status ?? failure?.status;
      if (status === 401 || status === 403) {
        generation.current++;
        onWithdraw("permission");
      }
      throw error;
    }
  };
  const api = createRentalStaffDispatchApi({ request: (path, options) => requestOriginal(path, {
    method: options?.method === "POST" ? "post" : "get", data: options?.data, retryAuthentication: false,
    headers: options?.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : undefined
  }) });
  let storage: Storage | undefined, locks: LockManager | undefined;
  try { storage = window.localStorage; locks = navigator.locks; } catch { /* 存储不可用时仅查阅。 */ }
  const read = () => references.read(storage, key, parseReference);
  const saved = read(), pending = saved.pending;
  const blocked = !storage || !locks || !key || saved.blocked;
  function send(command: DispatchWrite) {
    switch (command.action) {
      case "assign": return api.assign(command);
      case "resource": return api.recordResource(command);
      case "cancel": return api.cancel(command);
      case "receive_return": return api.receiveReturn(command);
      case "relief_assign": return api.assignRelief(command);
      case "relief_cancel": return api.cancelRelief(command);
    }
  }
  const run = async (input?: { command: DispatchWrite; locationId: string; assertCurrent(): void }) => {
    check();
    if (active.current || blocked || !locks) throw new Error(t("无法可靠保存原操作"));
    active.current = true;
    setBusy(true);
    try {
      return await locks.request(key, { ifAvailable: true }, async lock => {
        check();
        const now = read();
        if (!lock || now.blocked || (input ? !!now.pending : JSON.stringify(now.pending) !== JSON.stringify(pending)))
          throw new Error(t("原操作已变化，请重新核对"));
        let ref = now.pending;
        if (input) {
          const cmd = input.command;
          if (!allowed(cmd.action) || !dispatchCommand.safeParse(cmd).success) throw new Error(t("请核对调度内容与修订"));
          const id = cmd.action === "assign" ? cmd.plan.routeId : cmd.action === "resource" ? cmd.resource.id : cmd.routeId;
          ref = { action: cmd.action, revision: cmd.expectedRevision, operationId: cmd.operationId, id, locationId: input.locationId };
          input.assertCurrent();
          references.retain(storage, key, ref);
          redraw();
        }
        if (!ref || !allowed(ref.action)) throw new Error(t("调度权限已变化"));
        const original = ref;
        const receipt = await protect(() => input ? send(input.command) : api.original(original.operationId));
        check();
        if (receipt.status === "unknown" || !allowed(ref.action) || receipt.operationId !== ref.operationId || receipt.action !== ref.action
          || (receipt.status === "committed" ? receipt.id !== ref.id || receipt.revision !== ref.revision + 1 : receipt.status !== "rejected" || !receipt.message))
          throw new Error(t("办理结果待核，请查询原操作"));
        try {
          references.clear(storage, key, ref);
          return receipt;
        } catch {
          // 原收据已核实。本机定位清理失败继续锁住提交，同时将已核原结果交给页面。
          return { ...receipt, referenceCleanupPending: true as const };
        }
      });
    } finally {
      active.current = false;
      if (alive.current) { setBusy(false); redraw(); }
    }
  };
  return { scope, api, orders, manage, routes, resources, transfers, current, allowed, protect, check, run, pending, blocked, busy };
}
export type DispatchWork = ReturnType<typeof useDispatch>;

export function useDispatchRead<T>(work: DispatchWork, key: readonly unknown[], enabled: boolean, load: () => Promise<T>) {
  const query = useQuery({ ...rentalRecordRead, queryKey: ["rental-core", "dispatch", work.scope, ...key],
    enabled: enabled && work.current(), meta: { liveRefresh: false }, refetchOnWindowFocus: false, refetchOnReconnect: false,
    queryFn: ({ signal }) => work.protect(async () => {
      const value = await load();
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      return value;
    }) });
  const value = enabled && work.current() && query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle" ? query.data : undefined;
  return { value, loading: enabled && query.isFetching, error: query.error, onRetry: () => query.refetch({ throwOnError: true }) };
}
