/** 本人费用回应只保留检查项与操作号，费用和回应结果每次沿原订单、原收据读取。 */
import { CLIENT_API_VERSION } from "@rental-os/shared";
import type { ClientFeeItemView, ClientFeeResponseReceipt, ClientFeeResponseRequest,
  ClientResolvedFeeItemView } from "@rental-os/rental-core/clients/website";
import { sessionApi } from "../data/authClient";
import { knownMoney } from "../data/money";
import { websiteBrowser, websiteStorage } from "../host";
import { validId } from "../waitlist/entry";

export type OrderFee = ClientFeeItemView | ClientResolvedFeeItemView;
export type FeeReference = Pick<ClientFeeResponseReceipt, "inspectionId" | "exceptionIndex" | "operationKey">;
export type FeeTarget = Pick<FeeReference, "inspectionId" | "exceptionIndex">;
export type FeeDecision = ClientFeeResponseRequest["decision"];
export const feeId = (row: FeeTarget) => JSON.stringify([row.inspectionId, row.exceptionIndex]);
export const validFeeKey = (value: string) => typeof value === "string" && /^[\x21-\x7e]{1,191}$/.test(value);
const targetValid = (row: FeeTarget) => validId(row?.inspectionId) && Number.isSafeInteger(row.exceptionIndex) && row.exceptionIndex >= 0;
const instant = (value?: string) => typeof value === "string" && Number.isFinite(Date.parse(value));
const decision = (value: string) => value === "confirmed" || value === "disputed";
const unique = (rows: FeeTarget[]) => new Set(rows.map(feeId)).size === rows.length;

export async function readOrderFees(orderId: string, currency?: string): Promise<OrderFee[]> {
  const response = await sessionApi.feeItems(orderId);
  const { items, resolvedItems = [] } = response;
  if (response.apiVersion !== CLIENT_API_VERSION || response.orderId !== orderId || !Array.isArray(items)
    || !Array.isArray(resolvedItems) || items.some(row => !(row.amount > 0) || row.responseStatus !== "pending" && !decision(row.responseStatus))
    || resolvedItems.some(row => row.amount !== 0 || row.responseStatus !== "not_required")
    || items.filter(row => row.responseStatus === "pending").length !== response.pendingCount) throw Error("fee_list");
  const rows: OrderFee[] = [...items, ...resolvedItems];
  if (!unique(rows) || rows.some(row => !targetValid(row) || currency !== undefined && row.currency !== currency || !knownMoney(row.amount, row.currency)
    || !["pickup", "return"].includes(row.stage) || typeof row.description !== "string" || typeof row.code !== "string"
    || !Array.isArray(row.history) || row.history.some(value => !decision(value.decision) || typeof value.reason !== "string" || !instant(value.respondedAt))
    || !Array.isArray(row.adjustments) || row.adjustments.some(value => !knownMoney(value.fromAmount, row.currency)
      || !knownMoney(value.toAmount, row.currency) || !instant(value.adjustedAt) || typeof value.reason !== "string"))) throw Error("fee_basis");
  return rows;
}

export function feeReferences(key: string): FeeReference[] {
  const raw = websiteStorage().getItem(key);
  if (raw === null) return [];
  const refs: FeeReference[] = JSON.parse(raw);
  if (!Array.isArray(refs) || refs.some(ref => !targetValid(ref) || !validFeeKey(ref.operationKey)
    || Object.keys(ref).length !== 3) || !unique(refs)) throw Error("fee_reference");
  return refs;
}

/** 同一账户、空间及原单共用短锁。只在该检查项下核回终态才删除引用，其他项仍可独立办理。 */
async function updateReference(key: string, ref: FeeReference, active: () => boolean, dispatch?: () => void) {
  const locks = websiteBrowser.locks;
  if (!locks) throw Error("fee_lock");
  await locks.request(key, { ifAvailable: true }, lock => {
    if (!lock || !active() || document.hidden) throw Error("fee_owner");
    const refs = feeReferences(key);
    const match = refs.find(row => feeId(row) === feeId(ref));
    if (dispatch && match) throw Error("fee_pending");
    if (!dispatch && match?.operationKey !== ref.operationKey) return;
    const next = dispatch ? [...refs, ref] : refs.filter(row => row !== match);
    const storage = websiteStorage();
    if (next.length) storage.setItem(key, JSON.stringify(next));
    else storage.removeItem(key);
    if (JSON.stringify(feeReferences(key)) !== JSON.stringify(next)) throw Error("fee_storage");
    dispatch?.();
  });
}

export async function sendFeeResponse(orderId: string, key: string, row: ClientFeeItemView, choice: FeeDecision,
  reason: string, active: () => boolean, reserved: (ref: FeeReference) => void) {
  if (!row.responseVersion || !/^[a-f0-9]{64}$/.test(row.responseVersion) || !reason.trim() || reason.length > 1000
    || row.responseStatus !== "pending") throw Error("fee_changed");
  const { inspectionId, exceptionIndex } = row;
  const ref = { inspectionId, exceptionIndex, operationKey: crypto.randomUUID() };
  // 留下引用与派发之间不让出执行权，等待网络时释放锁。成功、冲突和断线均只核原收据。
  let sent: Promise<unknown> | undefined;
  await updateReference(key, ref, active, () => {
    reserved(ref);
    sent = sessionApi.respondToFee(orderId, inspectionId, exceptionIndex,
      { decision: choice, reason: reason.trim(), expectedVersion: row.responseVersion }, ref.operationKey).catch(() => undefined);
  });
  await sent;
  if (!active()) throw Error("fee_owner");
  return readFeeReceipt(orderId, key, ref, active, choice);
}

export async function readFeeReceipt(orderId: string, key: string, ref: FeeReference, active: () => boolean, expected?: FeeDecision) {
  if (!targetValid(ref) || !validFeeKey(ref.operationKey) || !active()) throw Error("fee_target");
  const value = await sessionApi.feeResponseReceipt(orderId, ref.inspectionId, ref.exceptionIndex, ref.operationKey);
  if (!active() || value.apiVersion !== CLIENT_API_VERSION || value.orderId !== orderId || feeId(value) !== feeId(ref)
    || value.operationKey !== ref.operationKey || !(value.status === "unknown"
      || value.status === "rejected" && value.code === "fee_version_changed"
      || value.status === "committed" && decision(value.decision) && (!expected || value.decision === expected)
        && instant(value.respondedAt))) throw Error("fee_receipt");
  if (value.status !== "unknown" && websiteBrowser.locks) {
    // 历史查询不依赖浏览器持久化可用。清理失败保留待核引用，仍显示服务端已核原收据。
    try { await updateReference(key, ref, active); } catch { /* 下次只读核原号。 */ }
  }
  return value;
}
