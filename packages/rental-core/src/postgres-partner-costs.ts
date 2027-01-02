/** 合作域交给经营期间的原结算行与逐笔实付。只读受权目标，不读取净贡献，也不产生可再次核款的成本。 */
import { ForbiddenException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { isDeepStrictEqual } from "node:util";
import type { RentalCoreFactContacts, RentalCoreFactTransaction } from "./core-fact-storage";
import type { AccountingScope, accountingSources } from "./postgres-asset-accounting-sources";
import type { AssetPeriodEntry } from "./asset-accounting-period";
import { assetMonth } from "./asset-accounting-ledger";
import { accountingCutoffAt } from "./postgres-asset-accounting-cutoff";
import { RENTAL_INDUSTRY_FEATURES, requireRentalIndustryEntitlement } from "./industry-entitlements";
import { decodePartner, invalidPartner, partnerActor, partnerHistories, type AgreementRow, type PartnerRecord } from "./postgres-partner-storage";
import { requestFingerprint } from "./postgres-idempotency";
import { partnerPaymentPosition } from "./partner-payments";
import { pendingFixedCosts, pendingPartnerSources } from "./postgres-partner-settlement";
import type { PartnerSettlementLine } from "./partner-assets";
import type { AssetCompensationPartner } from "./asset-accounting-compensation";
import { accountingPartnerCompensations } from "./postgres-asset-accounting-compensation-partner";
import { compensationKey } from "./asset-accounting-compensation-projection";

type Source = Awaited<ReturnType<typeof accountingSources>>;
type History = Awaited<ReturnType<typeof partnerHistories>> extends Map<string, infer H> ? H : never;
type Entry = Omit<AssetPeriodEntry, "source" | "metric"> & { source: "partner"; metric: "expense" | "expensePaid" };
export interface PartnerCostBasis {
  entries: Entry[];
  gaps: Array<{ month: string | null; throughMonth?: string; code: string; recordedAt: string | null }>;
  version: string;
  changedAt: string | null;
  responsibilities?: Map<string, AssetCompensationPartner[]>;
}

function projectCosts(record: PartnerRecord, history: History, targets: Map<string, Source>, kind: "asset" | "lot",
  zone: string, cutoff: number, result: Map<string, PartnerCostBasis>) {
  const receipts = new Map(record.receipts.filter(row => row.target.kind === kind && targets.has(row.target.id)).map(row => [row.id, row]));
  const byEvent = new Map(history.timeline.map(row => [row.eventId, row]));
  const confirmations = new Map<string, History["timeline"][number]>();
  const confirmedLines = new Map<string, Map<string, PartnerSettlementLine>>();
  let terminatedAt = Infinity;
  const latest = new Map<string, string>(), disputed = new Map<string, string>();
  for (const row of history.timeline) {
    if (Date.parse(row.recordedAt) > cutoff) break;
    const input = row.input;
    if (input.action === "reconcile") latest.set(input.month, row.eventId);
    if (input.action === "confirm") confirmations.set(input.settlementId, row);
    if (input.action === "terminate") terminatedAt = Date.parse(input.effectiveAt);
    if (input.action === "dispute") disputed.set(input.lineId, row.recordedAt);
    if (input.action === "resolve") disputed.delete(input.lineId);
  }
  const changedAt = history.timeline.at(-1)!.recordedAt;
  for (const receipt of receipts.values()) {
    const id = receipt.target.id, facts = targets.get(id)!;
    if (result.has(id) || facts.quantity !== receipt.quantity || facts.currency !== record.terms.currency
      || facts.itemGroupId !== record.itemGroupId || facts.owner !== "external" || facts.restructuredAt) throw invalidPartner();
    result.set(id, { entries: [], gaps: [], changedAt, version: "" });
  }
  for (const bill of record.settlements) {
    if (bill.zone !== zone) throw invalidPartner();
    const confirmation = confirmations.get(bill.id), reconciled = byEvent.get(bill.id);
    const current = latest.get(bill.month) === bill.id;
    if (!reconciled || Date.parse(reconciled.recordedAt) > cutoff || !confirmation && !current) continue;
    const position = partnerPaymentPosition(bill, cutoff);
    const byLine = new Map<string, PartnerCostBasis>();
    for (const line of bill.lines) {
      const receipt = receipts.get(line.receiptId);
      if (!receipt) continue;
      const id = receipt.target.id, facts = targets.get(id)!, output = result.get(id)!;
      if (!isDeepStrictEqual(line.target, receipt.target) || line.quantity !== receipt.quantity) throw invalidPartner();
      if (line.sources.some(row => row.kind !== "fixed" && !facts.sourceLocations.some(ref =>
        ref.sourceId === row.sourceId && ref.source === (row.kind === "work_order" ? "work_order" : "order"))))
        throw new ForbiddenException("合作分摊原件已不在当前经营范围");
      const gap = (code: string, recordedAt: string) => output.gaps.push({ code, month: bill.month, recordedAt });
      const disputeAt = disputed.get(line.id);
      if (disputeAt) gap("partner_disputed", disputeAt);
      if (!line.confirmed || !confirmation) {
        // 已解争议的未确认行仍须追加对账，不能在解除冻结时消失。
        if (current) gap("partner_settlement_pending", reconciled.recordedAt);
        continue;
      }
      if (line.difference === null || !line.sources.length) throw invalidPartner();
      const months = confirmedLines.get(line.receiptId) ?? new Map<string, PartnerSettlementLine>();
      months.set(bill.month, line);
      confirmedLines.set(line.receiptId, months);
      // 一行只归本次已确认差额。原单多次对账和后续退款都保留各自独立的登记时间。
      const at = line.sources.reduce((latest, row) => Math.max(latest, Date.parse(row.occurredAt)), -Infinity);
      if (!Number.isFinite(at) || at > Date.parse(confirmation.recordedAt)) throw invalidPartner();
      const occurredAt = new Date(at).toISOString();
      if (assetMonth(occurredAt, zone) !== bill.month) throw invalidPartner();
      if (line.difference < 0) gap("partner_recoverable", confirmation.recordedAt);
      const overpaidAt = position.overpaid.size ? position.overpaid.get(line.id) : position.overpaidAt;
      if (overpaidAt) gap("partner_overpaid", overpaidAt);
      // 已计入取得凭证的费用与租入应付缺少独立性证明时，不再把同一份额重复列为费用。
      if (facts.costs.some(cost => cost.kind === "receipt" && cost.classification === "expense" && cost.amount > 0
        && receipt.receiptReferences.some(ref => ref.claimId === cost.id))) gap("partner_cost_overlap", confirmation.recordedAt);
      else output.entries.push({ source: "partner", sourceId: record.id, key: JSON.stringify([bill.id, line.id, confirmation.eventId]),
        revision: String(confirmation.revision), metric: "expense", amount: line.difference, occurredAt,
        recordedAt: confirmation.recordedAt, month: bill.month, recordedMonth: assetMonth(confirmation.recordedAt, zone) });
      byLine.set(line.id, output);
    }
    for (const payment of bill.payments) {
      if (Date.parse(payment.recordedAt) > cutoff) continue;
      const event = byEvent.get(payment.id);
      if (!event) throw invalidPartner();
      for (const part of payment.allocations) {
        const output = byLine.get(part.lineId);
        if (!output) continue;
        output.entries.push({ source: "partner", sourceId: record.id, key: JSON.stringify([bill.id, part.lineId, payment.id]),
          revision: String(event.revision), metric: "expensePaid", amount: payment.action === "pay" ? part.amount : -part.amount,
          occurredAt: payment.occurredAt, recordedAt: payment.recordedAt, month: assetMonth(payment.occurredAt, zone),
          recordedMonth: assetMonth(payment.recordedAt, zone) });
      }
    }
  }
  // 迟于观察时间的签收、终止和调账不能用今天的条款回填。原已确认分录仍沿上面逐笔的登记时点读取。
  const currentHistory = Date.parse(changedAt) <= cutoff;
  const fixed = currentHistory ? pendingFixedCosts(record, history, zone, cutoff) : undefined;
  for (const receipt of receipts.values()) {
    const output = result.get(receipt.target.id)!, facts = targets.get(receipt.target.id)!;
    if (!currentHistory) output.gaps.push({ code: "partner_cost_unverified", month: null, recordedAt: null });
    const pending = pendingPartnerSources(record, receipt, facts, cutoff, confirmedLines.get(receipt.id), terminatedAt);
    const open = new Set(output.gaps.filter(gap => gap.code === "partner_settlement_pending").map(gap => gap.month));
    for (const [month, recordedAt] of pending) {
      if (!open.has(month)) output.gaps.push({ month, code: "partner_settlement_pending", recordedAt });
    }
    for (const gap of fixed?.(receipt, facts) ?? []) {
      if (gap.month !== gap.throughMonth || !open.has(gap.month) && !pending.has(gap.month))
        output.gaps.push({ ...gap, code: "partner_settlement_pending" });
    }
    output.version = requestFingerprint([record.id, receipt.id, record.termsRevision, output.entries, output.gaps]);
  }
}

/** 调用方提供同一事务已逐件核权的来源。只回传合作成本，账户、凭证、合作方和原单行不穿透。 */
export async function readPartnerCostsByTarget<Tx extends RentalCoreFactTransaction>(tx: Tx, contacts: RentalCoreFactContacts<Tx>,
  scope: Omit<AccountingScope, "target">, kind: "asset" | "lot", targets: Map<string, Source>, observedAt: string) {
  const { tenantId, workspaceId, zone } = scope, cutoff = accountingCutoffAt(observedAt);
  const result = new Map<string, PartnerCostBasis>();
  if (!targets.size) return result;
  if (targets.size > 100 || "$transaction" in tx) throw invalidPartner();
  const links = await tx.$queryRaw<{ targetId: string; agreementId: string }[]>(sql`SELECT "targetId","agreementId"
    FROM rental_partner_receipts WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND kind=${kind}
    AND "targetId" IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify([...targets.keys()])} AS JSONB)))`);
  if (!links.length) return result;
  const agreementIds = [...new Set(links.map(row => row.agreementId))];
  const restricted = () => {
    for (const link of links) if (!result.has(link.targetId)) result.set(link.targetId, { entries: [], changedAt: null,
      gaps: [{ code: "partner_cost_unverified", month: null, recordedAt: null }], version: requestFingerprint("partner_cost_unverified") });
  };
  let actor: ReturnType<typeof partnerActor>;
  try {
    actor = partnerActor(tenantId);
    if (!actor.seeSettlement || !actor.has("rental-os:station:view")) throw new ForbiddenException();
    await requireRentalIndustryEntitlement(contacts.industryEntitlement, tx, scope, RENTAL_INDUSTRY_FEATURES.partnerAssets);
  } catch (error) {
    if (!(error instanceof ForbiddenException)) throw error;
    restricted();
    return result;
  }
  if (actor.workspaceId !== workspaceId || actor.userId !== scope.actor || actor.own !== scope.own
    || !isDeepStrictEqual(actor.locations, scope.locations)) throw new ForbiddenException("经营与合作原件授权范围不一致");
  const rows = await tx.$queryRaw<AgreementRow[]>(sql`SELECT * FROM rental_partner_agreements
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
    AND id IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(agreementIds)} AS JSONB))) ORDER BY id`);
  if (rows.length !== agreementIds.length) throw invalidPartner();
  const records = rows.flatMap(row => {
    const record = decodePartner(actor, row);
    try { actor.visible(record.terms, record.createdBy); }
    catch (error) { if (error instanceof NotFoundException) return []; throw error; }
    return [record];
  });
  const histories = await partnerHistories(tx, actor, records);
  for (const record of records) projectCosts(record, histories.get(record.id)!, targets, kind, zone, cutoff, result);
  const responsibilities = await accountingPartnerCompensations(tx, actor, records, histories, kind, targets, records.length !== agreementIds.length);
  for (const [id, rows] of responsibilities) {
    const basis = result.get(id);
    if (!basis) continue;
    basis.responsibilities = rows;
    const losses = new Map((targets.get(id)!.compensations ?? []).map(row => [compensationKey(row), row]));
    for (const [key, references] of rows) {
      const loss = losses.get(key);
      for (const reference of references) if (!reference.confirmed && !reference.gaps.includes("responsibility_superseded"))
        basis.gaps.push({ code: "compensation_partner_unverified", month: loss?.incidentAt ? assetMonth(loss.incidentAt, zone) : null,
          recordedAt: reference.recordedAt });
    }
    basis.version = requestFingerprint([basis.version, [...rows]]);
  }
  restricted();
  actor.current();
  return result;
}
