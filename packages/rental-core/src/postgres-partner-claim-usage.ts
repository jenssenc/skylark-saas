/** 从原合作账批量核责任和冻结扣项的占用。更正沿原确认顺序，受限协议只产生待核标记。 */
import { ConflictException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { PartnerClaimReference } from "./partner-claim-reference";
import { partnerClaimCostKey, partnerClaimPeriodKey, partnerClaimResolutions, partnerOriginalLossKey } from "./partner-claim-reference";
import { decodePartner, partnerHistories, type AgreementRow, type PartnerActor, type PartnerRecord,
  type partnerHistory } from "./postgres-partner-storage";
import { sumMoney } from "./money";

type History = Awaited<ReturnType<typeof partnerHistory>>;
export type PartnerClaimUsageRecord = { record: PartnerRecord; history: History };
type Amounts = Map<string, number>;
const emptyDeductions = () => ({ costs: new Map<string, number>(), periods: new Map<string, number>() });
const add = (amounts: Amounts, key: string, amount: number) => amounts.set(key, sumMoney([amounts.get(key) ?? 0, amount]));

export function visiblePartnerClaimRecords(actor: PartnerActor, rows: readonly AgreementRow[]) {
  const records: PartnerRecord[] = [];
  let restricted = false;
  for (const row of rows) {
    const record = decodePartner(actor, row);
    try { actor.visible(record.terms, record.createdBy); }
    catch (error) {
      if (!(error instanceof NotFoundException)) throw error;
      actor.current();
      restricted = true;
      continue;
    }
    records.push(record);
  }
  return { records, restricted };
}

/** 同月追加确认替换该接收的绝对费用依据，旧行的责任关联和原付款仍在原账。 */
export function partnerClaimCurrentLines(record: PartnerRecord, history: History) {
  const reconciled = new Map(history.timeline.filter(event => event.input.action === "reconcile")
    .map(event => [event.eventId, event.revision]));
  const bills = new Map(record.settlements.map(bill => [bill.id, bill]));
  const confirmed = new Map<string, { id: string; revision: number }>();
  for (const event of history.timeline) {
    if (event.input.action !== "confirm") continue;
    const bill = bills.get(event.input.settlementId)!;
    for (const line of bill.lines) if (line.confirmed) confirmed.set(JSON.stringify([line.receiptId, bill.month]),
      { id: line.id, revision: event.revision });
  }
  const active = new Set<string>();
  for (const bill of record.settlements) {
    if (bill.status === "superseded") continue;
    for (const line of bill.lines) {
      const latest = confirmed.get(JSON.stringify([line.receiptId, bill.month]));
      if (!latest || latest.id === line.id || !line.confirmed && reconciled.get(bill.id)! > latest.revision) active.add(line.id);
    }
  }
  return active;
}

/** 当前确认和待办更正的费用依据预留较大一份。已确认责任须明确清除，未确认旧行沿后续确认替代。 */
export function partnerClaimUsage(entries: readonly PartnerClaimUsageRecord[],
  replacement?: { agreementId: string; lineId: string; references: readonly PartnerClaimReference[] }) {
  const slots = new Map<string, ReturnType<typeof emptyDeductions>>();
  const allocatedCosts: Amounts = new Map(), allocatedPeriods: Amounts = new Map(), losses: Amounts = new Map();
  const costCurrencies = new Map<string, Set<string>>();
  const invalidCosts = new Set<string>();
  for (const { record, history } of entries) {
    const active = partnerClaimCurrentLines(record, history);
    const resolutions = new Map(partnerClaimResolutions(history.timeline).map(row => [row.lineId, row.references]));
    for (const bill of record.settlements) for (const line of bill.lines) {
      if (bill.status === "superseded" || !line.confirmed && !active.has(line.id)) continue;
      const references = replacement?.agreementId === record.id && replacement.lineId === line.id
        ? replacement.references : resolutions.get(line.id) ?? [];
      for (const ref of references) {
        add(allocatedCosts, partnerClaimCostKey(line.target, ref.deduction.sourceId), ref.amount);
        add(allocatedPeriods, partnerClaimPeriodKey(line.target, bill.month, ref.deduction), ref.amount);
        add(losses, partnerOriginalLossKey(ref), ref.amount);
      }
      if (!active.has(line.id)) continue;
      const local = emptyDeductions();
      for (const source of line.sources) {
        if (source.kind !== "work_order") continue;
        const costKey = partnerClaimCostKey(line.target, source.sourceId);
        const currencies = costCurrencies.get(costKey) ?? new Set<string>();
        currencies.add(bill.currency);
        costCurrencies.set(costKey, currencies);
        if (source.amount < 0) invalidCosts.add(costKey);
        add(local.costs, costKey, source.amount);
        add(local.periods, partnerClaimPeriodKey(line.target, bill.month, source), source.amount);
      }
      const key = JSON.stringify([record.id, line.receiptId, bill.month]), slot = slots.get(key) ?? emptyDeductions();
      for (const name of ["costs", "periods"] as const) for (const [source, amount] of local[name])
        slot[name].set(source, Math.max(slot[name].get(source) ?? 0, amount));
      slots.set(key, slot);
    }
  }
  const deducted = emptyDeductions();
  for (const slot of slots.values()) for (const name of ["costs", "periods"] as const)
    for (const [key, amount] of slot[name]) add(deducted[name], key, amount);
  return { allocatedCosts, allocatedPeriods, losses, deductedCosts: deducted.costs, deductedPeriods: deducted.periods,
    costCurrencies, invalidCosts };
}

/** 原费用跨接收、协议、案件占用必须同事务读齐。无权协议不返回正文、编号、金额或版本。 */
export async function readPartnerClaimUsage(tx: RentalCoreFactTransaction, actor: PartnerActor,
  known: readonly PartnerClaimUsageRecord[], workIds: readonly string[], orderIds: readonly string[]) {
  actor.current();
  const ids = known.map(row => row.record.id);
  const rows = await tx.$queryRaw<AgreementRow[]>(sql`SELECT a.* FROM rental_partner_agreements a
    WHERE a."tenantId"=${actor.tenantId} AND a."workspaceId"=${actor.workspaceId}
      AND a.id NOT IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(ids)} AS JSONB))) AND (EXISTS (
        SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.body->'settlements')='array'
          THEN a.body->'settlements' ELSE '[]'::jsonb END) bill
        CROSS JOIN LATERAL jsonb_array_elements(bill->'lines') line
        CROSS JOIN LATERAL jsonb_array_elements(line->'sources') source
        WHERE source->>'kind'='work_order' AND source->>'sourceId' IN
          (SELECT jsonb_array_elements_text(CAST(${JSON.stringify([...new Set(workIds)])} AS JSONB)))) OR EXISTS (
        SELECT 1 FROM rental_partner_events e CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(e.body#>'{input,claimReferences}')='array'
            THEN e.body#>'{input,claimReferences}' ELSE '[]'::jsonb END) ref
        WHERE e."tenantId"=a."tenantId" AND e."workspaceId"=a."workspaceId" AND e."agreementId"=a.id AND e.action='resolve'
          AND ref->>'orderId' IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify([...new Set(orderIds)])} AS JSONB)))))
    ORDER BY a.id LIMIT 501`);
  if (rows.length + known.length > 500) throw new ConflictException("合作扣项和原损失关联超过完整核对范围");
  const { records, restricted } = visiblePartnerClaimRecords(actor, rows);
  const histories = await partnerHistories(tx, actor, records);
  const entries = [...known, ...records.map(record => ({ record, history: histories.get(record.id)! }))];
  actor.current();
  return { entries, restricted };
}
