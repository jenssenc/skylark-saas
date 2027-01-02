/** 逐笔核对收押、抵扣和实退。资金写入、结算查看和资产退出共用这两级余额。
 * 调用方限定同一订单和空间，不能按金额或时间猜原款。 */
import { z } from "zod";
import { RENTAL_OFFLINE_PAYMENT_METHOD_CODES, type RentalFundingEvent } from "./contracts";
import { sumMoney, roundMoney } from "./money";
import { requestFingerprint } from "./postgres-idempotency";

export const depositOperations = ["deposit.offline.capture", "deposit.offline.refund", "deposit.offline.capture_refund"];
export type DepositAudit = { action: string; detail: unknown };
type Event = Pick<RentalFundingEvent, "id" | "instrument" | "action" | "paymentMethod" | "idempotencyKey" | "amount" | "provider">
  & { at: string | Date };
type Registration = { fundingEventId: string | null; status: string; confirmedAt: Date | null; confirmedBy: string | null;
  id: string; evidenceFileAssetId: string | null; amount: unknown; instrument: string; paymentMethod: string };
const proof = z.object({ fundingEventId: z.string().min(1), request: z.object({
  sourceEventId: z.string().min(1), evidenceFileAssetId: z.string().trim().min(1), idempotencyKey: z.string().min(1),
  amount: z.number().positive(), action: z.enum(["capture", "refund", "capture_refund"]),
  paymentMethod: z.enum(RENTAL_OFFLINE_PAYMENT_METHOD_CODES).nullable()
}) });
const time = (at: string | Date) => at instanceof Date ? at.getTime() : Date.parse(at);

export function offlineDepositReceipts(events: readonly Event[], registrations: readonly Registration[], logs: readonly DepositAudit[]) {
  const receipts = new Map<string, Event>(), debits = new Map<string, Event>();
  for (const event of events) {
    if (event.provider !== "offline" || event.instrument !== "deposit" || !event.id || receipts.has(event.id) || debits.has(event.id)
      || !(event.amount > 0) || !Number.isFinite(time(event.at)) || roundMoney(event.amount) !== event.amount) return;
    if (event.action === "initiate" || event.action === "append") receipts.set(event.id, event);
    else debits.set(event.id, event);
  }
  if (receipts.size !== registrations.length || debits.size !== logs.length) return;
  const evidence = new Set(registrations.map(row => row.evidenceFileAssetId).filter(Boolean));
  const balances = new Map<string, number>();
  for (const row of registrations) {
    const event = row.fundingEventId && receipts.get(row.fundingEventId);
    if (!event || balances.has(event.id) || row.status !== "confirmed" || !row.confirmedAt || !row.confirmedBy
      || row.instrument !== "deposit" || event.amount !== Number(row.amount) || event.paymentMethod !== row.paymentMethod
      || event.idempotencyKey !== "staff-offline:" + row.id) return;
    balances.set(event.id, event.amount);
  }
  const captures = new Map<string, NonNullable<RentalFundingEvent["captureSource"]>>();
  const refunds = new Map<string, NonNullable<RentalFundingEvent["captureReturn"]>>();
  const applications = new Map<string, z.infer<typeof proof>["request"]>();
  for (const log of logs) {
    const parsed = proof.safeParse(log.detail).data;
    if (!parsed || applications.has(parsed.fundingEventId)) return;
    const { fundingEventId, request } = parsed, event = debits.get(fundingEventId);
    if (!event || event.action !== request.action || log.action !== "deposit.offline." + event.action
      || event.idempotencyKey !== request.idempotencyKey || request.amount !== event.amount || evidence.has(request.evidenceFileAssetId)
      || request.paymentMethod !== (event.paymentMethod ?? null)) return;
    evidence.add(request.evidenceFileAssetId);
    applications.set(fundingEventId, request);
    if (request.action === "capture_refund") continue;
    const source = receipts.get(request.sourceEventId);
    if (!source?.paymentMethod || time(event.at) < time(source.at)
      || request.action === "refund" && source.paymentMethod !== request.paymentMethod) return;
    const remaining = sumMoney([balances.get(source.id)!, -event.amount]);
    if (remaining < 0) return;
    balances.set(source.id, remaining);
    if (request.action === "capture") captures.set(event.id, { depositEventId: source.id,
      paymentMethod: source.paymentMethod, remaining: event.amount });
  }
  // 一次抵扣可分多笔退。实退不恢复原收押的可用余额，也不占其他抵扣的额度。
  for (const [id, request] of applications) {
    if (request.action !== "capture_refund") continue;
    const source = captures.get(request.sourceEventId);
    if (!source || source.paymentMethod !== request.paymentMethod || request.amount > source.remaining
      || time(debits.get(id)!.at) < time(debits.get(request.sourceEventId)!.at)) return;
    source.remaining = sumMoney([source.remaining, -request.amount]);
    refunds.set(id, { captureEventId: request.sourceEventId, depositEventId: source.depositEventId,
      evidenceHash: requestFingerprint([request.sourceEventId, request.evidenceFileAssetId]) });
  }
  return { balances, captures, refunds };
}
