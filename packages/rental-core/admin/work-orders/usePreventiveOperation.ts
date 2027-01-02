/** 计划和执行共用当前资产范围内的原操作引用。只在原计划、修订或逐项周期与收据吻合时释放原号。 */
import { useState } from "react";
import { useLocale } from "@rental-os/platform-admin/locale";
import { createRentalStaffPreventiveApi } from "@rental-os/rental-core/clients/staff";
import {
  PREVENTIVE_ARRANGE, PREVENTIVE_EDIT, PREVENTIVE_PUBLISH, PREVENTIVE_VIEW, assetProfileId,
  preventiveCommand, preventiveExecution, preventiveOperation,
  type PreventiveCommand, type PreventiveExecution, type PreventiveExecutionReceipt, type PreventiveReceipt
} from "@rental-os/rental-core";
import { useAssetOperation } from "../catalog/useAssetOperation";
import type { RentalCatalogPageContext } from "../catalog/page-context";
import type { RentalWorkOrderPageContext } from "./page-context";
import type { RentalOrderPageContext } from "../orders/page-context";

type Input = PreventiveCommand | PreventiveExecution;
type Action = Input["action"];
type Receipt = PreventiveReceipt | PreventiveExecutionReceipt;
export type PreventiveResultRecord = Extract<Receipt, { status: "committed" }>;
export type PreventiveContext = { orders: RentalOrderPageContext; catalog: RentalCatalogPageContext; work: RentalWorkOrderPageContext };
const permissions: Record<Action, string> = { draft: PREVENTIVE_EDIT, activate: PREVENTIVE_PUBLISH,
  disable: PREVENTIVE_PUBLISH, scan: PREVENTIVE_ARRANGE, arrange: PREVENTIVE_ARRANGE, review: "rental-core:maintenance:review" };
export const planIdValid = (value: string) => /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(value);
const validRevision = (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= 2147483647;
type Reference = { action: PreventiveCommand["action"]; operationId: string; planId: string; expectedRevision: number; resultRevision: number }
  | { action: PreventiveExecution["action"]; operationId: string; workOrderId: string | null;
      cycles: Array<{ cycleId: string; expectedRevision: number }> };

function parseReference(value: unknown): Reference | null {
  const ref = value as Reference | null;
  if (!ref || typeof ref !== "object" || !Object.hasOwn(permissions, ref.action) || !preventiveOperation.safeParse(ref.operationId).success) return null;
  if ("cycles" in ref) {
    if (Object.keys(ref).length !== 4 || !Array.isArray(ref.cycles) || !ref.cycles.length || ref.cycles.length > 32
      || !(ref.action === "review" ? assetProfileId.safeParse(ref.workOrderId).success : ref.action === "arrange" && ref.workOrderId === null)
      || ref.cycles.some(row => !row || !/^[a-f0-9]{64}$/u.test(row.cycleId) || !validRevision(row.expectedRevision))
      || new Set(ref.cycles.map(row => row.cycleId)).size !== ref.cycles.length) return null;
    return ref;
  }
  if (Object.keys(ref).length !== 5 || !planIdValid(ref.planId) || !validRevision(ref.expectedRevision)
    || !validRevision(ref.resultRevision) || !ref.resultRevision || !["draft", "activate", "disable", "scan"].includes(ref.action)) return null;
  return (ref.action === "scan" ? ref.resultRevision <= ref.expectedRevision : ref.resultRevision === ref.expectedRevision + 1) ? ref : null;
}

function reference(input: Input, activeRevision?: number): Reference {
  const { operationId } = input;
  if (input.action === "arrange" || input.action === "review") {
    const rows = input.action === "arrange" ? input.cycles : input.results;
    return { action: input.action, operationId, workOrderId: input.action === "review" ? input.workOrderId : null,
      cycles: rows.map(({ cycleId, expectedRevision }) => ({ cycleId, expectedRevision })) };
  }
  // 草稿可能尚未生效。扫描按最新修订校验，但收据引用实际生效版。
  return { action: input.action, operationId, planId: input.planId, expectedRevision: input.expectedRevision,
    resultRevision: input.action === "scan" ? activeRevision ?? 0 : input.expectedRevision + 1 };
}

function matches(ref: Reference, result: Exclude<Receipt, { status: "unknown" }>) {
  if (ref.action !== result.action) return false;
  if ("planId" in ref) return "planId" in result && ref.planId === result.planId && (result.status === "rejected"
    ? ref.expectedRevision === result.expectedRevision : result.revision === ref.resultRevision && validRevision(result.opened));
  if (result.status === "rejected") return true;
  if (!("cycles" in result) || !assetProfileId.safeParse(result.workOrderId).success
    || ref.workOrderId && result.workOrderId !== ref.workOrderId || result.cycles.length !== ref.cycles.length) return false;
  return ref.cycles.every(row => result.cycles.some(item => item.cycleId === row.cycleId && item.revision === row.expectedRevision + 1));
}

export function usePreventiveOperation(context: PreventiveContext) {
  const { t } = useLocale();
  const { orders, catalog, work } = context;
  const [denied, setDenied] = useState(false);
  const allowed = (action?: Action) => {
    const current = orders.getSession();
    const has = (code: string) => current.hasPermission(code);
    if (denied || !current.sessionVerified || !current.authenticated || !current.user || current.user.isSaasAdmin
      || catalog.currentScopeKey() !== catalog.scopeKey || work.currentScopeKey() !== work.scopeKey
      || !has(PREVENTIVE_VIEW) || !has("rental-core:maintenance:view") || !(has("rental-core:asset:view") || has("rental-core:asset:manage"))) return false;
    return !action || has(permissions[action]) && (action !== "arrange" || work.permissions.manage);
  };
  const api = createRentalStaffPreventiveApi({ request: (path, options) => orders.requestOriginal(path, {
    method: options?.method === "POST" ? "post" : "get", data: options?.data, retryAuthentication: false,
    headers: options?.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : undefined
  }) });
  const operation = useAssetOperation<Reference, Receipt>(catalog, {
    name: "preventive", parse: parseReference, current: allowed, onDenied: () => setDenied(true), matches,
    original: ref => "cycles" in ref ? api.executionOriginal(ref.operationId) : api.original(ref.operationId)
  });
  const run = async (input?: Input, activeRevision?: number): Promise<PreventiveResultRecord> => {
    const ref = input && reference(input, activeRevision);
    const result = await operation.run(input && ref ? { ref, assertWrite: () => {
      if (!allowed(input.action) || !parseReference(ref) || !("planId" in input ? preventiveCommand : preventiveExecution).safeParse(input).success)
        throw new Error(t("请核对养护对象、项目、基线、原操作号与修订"));
    }, send: () => "planId" in input ? api.command(input) : api.execute(input) } : undefined);
    if (result.status === "rejected") throw new Error(t(result.message));
    return result;
  };
  return { ...operation, allowed, api, run, context,
    disabled: !catalog.operationScopeKey || operation.blocked || operation.busy || !!operation.pending };
}
export type PreventiveOperation = ReturnType<typeof usePreventiveOperation>;
export { parseReference as parsePreventiveReference, matches as matchesPreventiveReceipt };
export type { Reference as PreventiveReference, Receipt as PreventiveOperationReceipt };
