/** 按受信租户、经营空间和经办人保留最小原操作引用。跨标签互斥只保护本地引用，结果仍以业务收据为准。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocale } from "@rental-os/platform-admin/locale";
import { clearSettingsReference, readSettingsReference, retainSettingsReference } from "@rental-os/platform-admin/forms";
import type { RentalCatalogPageContext } from "./page-context";

type Reference = { operationId: string };
type Receipt = { status: "unknown" } | { status: "committed" | "rejected"; operationId: string };

export function useAssetOperation<R extends Reference, T extends Receipt>(
  context: Pick<RentalCatalogPageContext, "operationScopeKey" | "scopeKey" | "currentScopeKey">, options: {
  name: "asset-period" | "asset-exit" | "purchase-return" | "preventive" | "preventive-material" | "partner" | "carrier-parcel";
  parse(value: unknown): R | null;
  original(ref: R): Promise<T>;
  matches(ref: R, receipt: Exclude<T, { status: "unknown" }>): boolean;
  onDenied(): void;
  current(): boolean;
}) {
  const { t } = useLocale();
  const { operationScopeKey, scopeKey, currentScopeKey } = context;
  const key = operationScopeKey ? "rental:" + options.name + ":v1:" + operationScopeKey : "";
  const [busy, setBusy] = useState(false), [, redraw] = useState(0);
  const active = useRef(false), inFlight = useRef(false), live = useRef(options);
  const accessVersion = useRef(0);
  live.current = options;
  useLayoutEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key === key) redraw(n => n + 1);
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [key]);
  const check = () => {
    if (!active.current || !scopeKey || currentScopeKey() !== scopeKey || !live.current.current())
      throw new DOMException(t("经营范围已变化"), "AbortError");
  };
  let storage: Storage | undefined, locks: LockManager | undefined;
  try { storage = window.localStorage; locks = navigator.locks; } catch { /* 失去持久化时阻止新的办理。 */ }
  const read = () => readSettingsReference(storage, key, options.parse);
  const state = read();
  const protect = async <Result,>(request: () => Promise<Result>) => {
    check();
    const version = accessVersion.current;
    try {
      const result = await request();
      check();
      if (version !== accessVersion.current) throw new DOMException(t("经营范围已变化"), "AbortError");
      return result;
    } catch (failure) {
      check();
      const error = failure as { response?: { status?: number }; status?: number } | undefined;
      const status = error?.response?.status ?? error?.status;
      if (status === 401 || status === 403) {
        // 同页并行的导出和办理共用一次授权，撤权后迟到的响应不得恢复详情或清掉待核引用。
        accessVersion.current++;
        live.current.onDenied();
      }
      throw failure;
    }
  };
  const run = async (submission?: { ref: R; assertWrite(): void; send(): Promise<T> }) => {
    check();
    if (!storage || !locks || !key || state.blocked) throw new Error(t("无法可靠保存原操作"));
    if (inFlight.current) throw new Error(t("正在保存，请等待操作完成。"));
    inFlight.current = true;
    setBusy(true);
    try {
      return await locks.request(key, { ifAvailable: true }, async lock => {
        check();
        const now = read();
        if (!lock || now.blocked) throw new Error(t("请检查浏览器存储或其他页面的操作"));
        const ref = submission?.ref ?? now.pending;
        if (!ref || (submission ? !!now.pending : JSON.stringify(now.pending) !== JSON.stringify(state.pending)))
          throw new Error(t("原操作已变化，请重新核对"));
        if (submission) {
          submission.assertWrite();
          retainSettingsReference(storage, key, ref);
          redraw(n => n + 1);
        }
        const result = await protect(() => submission ? submission.send() : options.original(ref));
        check();
        if (result.status === "unknown" || result.operationId !== ref.operationId ||
          !options.matches(ref, result as Exclude<T, { status: "unknown" }>)) throw new Error(t("办理结果待核，请查询原操作"));
        clearSettingsReference(storage, key, ref);
        return result as Exclude<T, { status: "unknown" }>;
      });
    } finally {
      inFlight.current = false;
      if (active.current) { setBusy(false); redraw(n => n + 1); }
    }
  };
  return { busy, blocked: state.blocked || !locks, pending: state.pending, run, check, protect };
}
