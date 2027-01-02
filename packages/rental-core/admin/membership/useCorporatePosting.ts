/** 仅保存原操作号及归属。企业回款跨空间共用一处待核引用，债权到期按原空间办理。
 * 发送前持久化，随后只凭同一企业的原流水或同一债权的核定收据解锁。 */
import { useEffect, useState } from "react";
import { clearSettingsReference, readSettingsReference, retainSettingsReference } from "@rental-os/platform-admin/forms";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ledgerIdentifier } from "./corporate-settlement";
import { useRentalMembershipSession } from "./page-context";

type Reference = {
  tenantId: string;
  customerId: string;
  workspaceId: string;
  actorId: string;
  key: string;
  ledgerId: string | null;
};

// 仅处理本次 POST 明确返回的业务拒绝。断线、撤权、幂等冲突及回读失败均保留原键。
function rejected(failure: unknown) {
  const response = (failure as { response?: { status: number; data?: { message?: unknown } } })?.response;
  const reason = response?.data?.message;
  if (!response || typeof reason !== "string") return false;
  return [400, 409].includes(response.status) && [
    "回款金额必须大于 0", "企业授信首期只支持 CNY 回款", "回款不能超过企业当前应收",
    "核销期间有新的企业债权，请重新核对原账", "企业总应收与原债权明细不匹配，须财务核对",
    "债权到期登记须提供原流水、带时区的到期日、合同/账单引用、原因与原操作键",
    "只能登记当前企业与空间的原正金额债权到期日", "原债权到期日已核定，不能用另一操作覆盖",
  ].includes(reason);
}

export function useCorporatePosting(kind: "payment" | "maturity", customerId: string, check: (write?: boolean) => void) {
  const { t } = useLocale();
  const session = useRentalMembershipSession();
  const tenantId = session.tenant?.tenantId, actorId = session.user?.id, workspaceId = session.currentWorkspaceId;
  const storageKey = tenantId && customerId && actorId && workspaceId
    ? "rental:corporate-" + kind + ":v1:" + JSON.stringify([tenantId, customerId, kind === "maturity" ? workspaceId : null]) : "";
  const [, render] = useState(0);
  const redraw = () => render(n => n + 1);
  useEffect(() => {
    const changed = (event: StorageEvent) => { if (!event.key || event.key === storageKey) redraw(); };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [storageKey]);
  let storage: Storage | undefined, locks: LockManager | undefined;
  try { storage = window.localStorage; locks = navigator.locks; } catch { /* 无可靠存储时保留原账只读。 */ }
  const read = () => readSettingsReference(storage, storageKey, (value): Reference | null => {
    const row = value as Reference | null;
    if (!row || Object.keys(row).length !== 6 || row.tenantId !== tenantId || row.customerId !== customerId
      || typeof row.actorId !== "string" || !row.actorId || typeof row.workspaceId !== "string" || !row.workspaceId
      || typeof row.key !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(row.key)) return null;
    if (kind === "maturity") {
      if (row.workspaceId !== workspaceId || typeof row.ledgerId !== "string" || !ledgerIdentifier.test(row.ledgerId)) return null;
    } else if (row.ledgerId !== null) return null;
    return row;
  });
  const state = read();
  const pending = state.pending?.actorId === actorId && state.pending?.workspaceId === workspaceId ? state.pending : null;
  const unavailable = state.blocked || !locks?.request || !storage || !storageKey;
  const run = async <Result,>(confirm: (key: string) => Promise<Result>, submission?: {
    ledgerId: string | null;
    prepare(): Promise<void>;
    post(key: string): Promise<unknown>;
  }) => {
    check(!!submission);
    if (!locks || !storage || unavailable || !tenantId || !actorId || !workspaceId) throw new Error(t("无法可靠保存原操作"));
    try {
      return await locks.request(storageKey, { ifAvailable: true }, async lock => {
        check(!!submission);
        const latest = read();
        if (!lock || latest.blocked || (submission ? latest.pending : !pending || JSON.stringify(pending) !== JSON.stringify(latest.pending)))
          throw new Error(t("请先核对原企业账务操作"));
        let reference = pending;
        if (submission) {
          await submission.prepare();
          check(true);
          reference = { tenantId, customerId, workspaceId, actorId, ledgerId: submission.ledgerId, key: crypto.randomUUID() };
          retainSettingsReference(storage, storageKey, reference);
          redraw();
          try {
            await submission.post(reference.key);
          } catch (failure) {
            check(true);
            if (rejected(failure)) {
              clearSettingsReference(storage, storageKey, reference);
              throw new Error(t("本次登记已被拒绝，请重新核对原账和依据。"));
            }
            throw failure;
          }
        }
        if (!reference) throw new Error(t("请先核对原企业账务操作"));
        check();
        const result = await confirm(reference.key);
        check();
        clearSettingsReference(storage, storageKey, reference);
        return result;
      });
    } finally { redraw(); }
  };
  return { pending, unavailable, otherOwner: !!state.pending && !pending, blocked: unavailable || !!state.pending, run };
}
