/** 合作供给沿原经营身份、协议修订和原操作收据。看协议、看资金与核验收款账户分别授权。 */
import { useState } from "react";
import { useLocale } from "@rental-os/platform-admin/locale";
import { createRentalPartnerClient, PARTNER_ACCOUNT, PARTNER_ACTIONS, PARTNER_PAY, PARTNER_RECEIVE, PARTNER_SETTLE,
  PARTNER_VIEW, PARTNER_WRITE_CODES, partnerCommand, partnerOperation, type PartnerAction, type PartnerCommand,
  type PartnerOperation } from "@rental-os/rental-core";
import { useAssetOperation } from "../catalog/useAssetOperation";
import type { RentalCatalogPageContext } from "../catalog/page-context";
import type { RentalLocationPageContext } from "../locations/page-context";
import type { RentalOrderPageContext } from "../orders/page-context";

export type PartnerContext = { catalog: RentalCatalogPageContext; orders: RentalOrderPageContext; locations: RentalLocationPageContext };
export type PartnerReceiptResult = Extract<PartnerOperation, { status: "committed" }>;
type Reference = Pick<PartnerCommand, "action" | "operationId" | "expectedRevision"> & { id: string };
export function isAgreementId(id: unknown): id is string {
  return typeof id === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id);
}
function reference(value: unknown) {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 4) return null;
  const ref = value as Reference;
  return isAgreementId(ref.id) && partnerOperation.safeParse(ref.operationId).success && PARTNER_ACTIONS.includes(ref.action)
    && Number.isSafeInteger(ref.expectedRevision) && ref.expectedRevision >= (ref.action === "draft" ? 0 : 1) ? ref : null;
}
export function usePartnerOperation(context: PartnerContext) {
  const { t } = useLocale();
  const [denied, setDenied] = useState(false);
  const { orders, catalog, locations } = context;
  const has = (code: string) => orders.getSession().hasPermission(code);
  const finance = () => has("rental-os:finance:view") || has("rental-os:finance:reconcile");
  const seeSettlement = () => finance() && (has(PARTNER_SETTLE) || has(PARTNER_PAY));
  const seeAccount = () => finance() && has(PARTNER_ACCOUNT);
  const allowed = (action?: PartnerAction) => {
    const current = orders.getSession();
    if (denied || !current.authenticated || !current.sessionVerified || !current.user || current.user.isSaasAdmin
      || !catalog.scopeKey || catalog.scopeKey !== catalog.currentScopeKey() || locations.scopeKey !== locations.currentScopeKey()
      || !has(PARTNER_VIEW) || !has("rental-os:station:view")) return false;
    if (!action) return true;
    const required = PARTNER_WRITE_CODES[action];
    if (!has(required)) return false;
    if (action === "reenter") return has(PARTNER_RECEIVE) && has("rental-core:asset:manage")
      && (has("rental-core:catalog:view") || has("rental-core:catalog:manage"));
    if (["draft", "activate", "extend", "receive", "inspect"].includes(action)
      && !has("rental-core:catalog:view") && !has("rental-core:catalog:manage")) return false;
    switch (required) {
      case PARTNER_RECEIVE: return has("rental-core:asset:manage");
      case PARTNER_ACCOUNT: return seeAccount() && has("rental-os:finance:manage");
      case PARTNER_PAY: return seeAccount() && seeSettlement() && has("rental-os:finance:reconcile");
      case PARTNER_SETTLE: return seeSettlement() && has("rental-os:finance:reconcile");
      default: return true;
    }
  };
  const api = createRentalPartnerClient({
    contextVersion: () => orders.runtime.currentSessionEpoch(),
    staleContext: () => new Error(t("合作协议或原件已变化，请重新核对")),
    request: (path, options) => orders.requestOriginal(path, { method: options.method === "POST" ? "post" : "get",
      params: options.query, data: options.data, retryAuthentication: false,
      headers: options.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : undefined })
  });
  const operation = useAssetOperation<Reference, PartnerOperation>(catalog, {
    name: "partner", parse: reference, onDenied: () => setDenied(true), current: () => allowed(),
    original: ref => api.original(ref.id, ref.operationId),
    matches: (ref, receipt) => ref.id === receipt.id && ref.action === receipt.action && (receipt.status === "rejected"
      ? ref.expectedRevision === receipt.expectedRevision : receipt.revision === ref.expectedRevision + 1 && isAgreementId(receipt.eventId))
  });
  const run = async (submission?: { id: string; input: PartnerCommand }): Promise<PartnerReceiptResult> => {
    const receipt = await operation.run(submission && {
      ref: { id: submission.id, action: submission.input.action, operationId: submission.input.operationId,
        expectedRevision: submission.input.expectedRevision },
      assertWrite: () => {
        if (!isAgreementId(submission.id) || !allowed(submission.input.action) || !partnerCommand.safeParse(submission.input).success)
          throw new Error(t("请核对合作协议、原件修订和本次办理内容"));
      }, send: () => api.command(submission.id, submission.input)
    });
    if (receipt.status === "rejected") throw new Error(t(receipt.message));
    return receipt;
  };
  return { ...operation, run, context, allowed, seeAccount, seeSettlement, has, api,
    disabled: operation.busy || operation.blocked || !!operation.pending || !catalog.operationScopeKey };
}
export type PartnerWork = ReturnType<typeof usePartnerOperation>;
export { reference as parsePartnerReference };
export type { Reference as PartnerReference };
