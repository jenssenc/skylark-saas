/** 取得凭证与实物退出共同核权。原操作可从凭证目录独立回读，不依赖当前打开的接收份额。 */
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, App } from "@rental-os/platform-admin/ui";
import { PURCHASE_RETURN_ACTIONS, type PurchaseReturnAction, type PurchaseReturnClaim,
  type PurchaseReturnCommand, type PurchaseReturnReceipt } from "@rental-os/rental-core";
import type { RentalCatalogPageContext } from "./page-context";
import { RENTAL_CATALOG_PAGES } from "./pages";
import { useAssetOperation } from "./useAssetOperation";

export const returnActions = { handover: "关联实物退回", refund: "关联采购退款" };
/** 业务拒绝由原收据提示。表单和核对按钮仍需收到拒绝，避免显示保存成功。 */
export class PurchaseReturnRejected extends Error {}
type Reference = { action: PurchaseReturnAction; claimId: string; operationId: string; expectedRevision: number };
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
function parseReference(value: unknown) {
  const ref = value as Reference | undefined;
  if (!ref || Object.keys(ref).length !== 4 || !PURCHASE_RETURN_ACTIONS.includes(ref.action)
    || typeof ref.claimId !== "string" || !uuid.test(ref.claimId) || typeof ref.operationId !== "string" || !uuid.test(ref.operationId)
    || !Number.isSafeInteger(ref.expectedRevision) || ref.expectedRevision < 0) return null;
  return ref;
}

export function usePurchaseAccess(context: RentalCatalogPageContext) {
  const host = useCorePageHost();
  const read = () => !!context.scopeKey && context.currentScopeKey() === context.scopeKey
    && host.canAccess("rental", RENTAL_CATALOG_PAGES.acquisitionDetail.permissions)
    && host.canAccess("rental", RENTAL_CATALOG_PAGES.exitDetail.permissions);
  const has = (resource: string, action: string) => host.canAccess("rental", [{ resource, action }]);
  const readRefunds = () => read() && host.canAccess("rental", RENTAL_CATALOG_PAGES.period.permissions)
    && has("asset.cost", "view") && (has("asset.exit", "view") || has("asset.exit", "cash"))
    && (has("finance", "view") || has("finance", "reconcile"));
  const write = (claim: PurchaseReturnClaim, action: PurchaseReturnAction) => read() && (action === "handover"
    ? claim.handovers.canLink && has("asset.acquisition", "confirm")
    : readRefunds() && !!claim.refunds?.canLink && has("asset.cost", "payment"));
  return { read, readRefunds, write };
}

export function usePurchaseReturnOperation(context: RentalCatalogPageContext) {
  const { t } = useLocale(), { message } = App.useApp();
  const cache = useQueryClient();
  const access = usePurchaseAccess(context);
  const [denied, setDenied] = useState(false);
  const operation = useAssetOperation<Reference, PurchaseReturnReceipt>(context, {
    name: "purchase-return", current: access.read, parse: parseReference, onDenied: () => setDenied(true),
    original: ref => context.api.purchaseReturnReceipt(ref.claimId, ref.action, ref.operationId),
    matches: (ref, result) => result.claimId === ref.claimId && result.action === ref.action && (result.status === "committed"
      ? uuid.test(result.id) && result.revision === ref.expectedRevision + 1
      : result.status === "rejected" && result.expectedRevision === ref.expectedRevision && !!result.message)
  });
  const queryKey = ["rental-core", "purchase-returns", context.scopeKey];
  const complete = async (result: Exclude<PurchaseReturnReceipt, { status: "unknown" }>) => {
    operation.check();
    if (result.status === "rejected") message.warning(t(result.message));
    else message.success(t("已追加采购退回关联") + " · " + result.id);
    await cache.invalidateQueries({ queryKey });
    if (result.status === "rejected") throw new PurchaseReturnRejected(t(result.message));
  };
  const submit = async (claim: PurchaseReturnClaim, data: PurchaseReturnCommand, current: () => boolean) => {
    const { action, operationId, expectedRevision } = data;
    const { claimId } = claim;
    const result = await operation.run({ ref: { action, operationId, expectedRevision, claimId },
      assertWrite() {
        if (!current() || !access.write(claim, action) || denied) throw new Error(t("采购退回原件已变化，请重新核对"));
      },
      send: () => context.api.purchaseReturnCommand(claimId, data)
    });
    await complete(result);
  };
  const { pending, busy, blocked } = operation;
  const recovery = access.read() && (denied
    ? <Alert type="warning" title={t("采购退回读取受限")} action={<ActionButton label={t("重新读取")} onAction={async () => {
        operation.check();
        cache.removeQueries({ queryKey });
        setDenied(false);
      }} />} />
    : pending ? <Alert type="warning" title={t("办理结果待核，请查询原操作")}
        description={[t(returnActions[pending.action]), pending.claimId, pending.operationId].join(" · ")}
        action={<ActionButton label={t("核对原操作")} pending={busy} onAction={async () => complete(await operation.run())} />} />
    : blocked ? <Alert type="warning" title={t("无法可靠保存原操作")} /> : null);
  return { ...access, check: operation.check, protect: operation.protect, queryKey, submit, recovery, pending,
    denied, busy, blocked: blocked || busy || denied || !!pending };
}
