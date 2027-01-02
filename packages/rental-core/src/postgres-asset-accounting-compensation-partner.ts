/** 经营期间复用原合作责任和扣项。调用方已核协议、目标与当前权益，原支付只在合作成本账计入一次。 */
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { AssetCompensationPartner } from "./asset-accounting-compensation";
import type { accountingSources } from "./postgres-asset-accounting-sources";
import type { PartnerActor, PartnerRecord, partnerHistories } from "./postgres-partner-storage";
import { compensationKey } from "./asset-accounting-compensation-projection";
import { partnerClaimResolutions, partnerClaimCostKey, partnerClaimPeriodKey, partnerOriginalLossKey } from "./partner-claim-reference";
import { partnerClaimCurrentLines, partnerClaimUsage, readPartnerClaimUsage, type PartnerClaimUsageRecord } from "./postgres-partner-claim-usage";
import { partnerClaimCurrentDeduction, partnerClaimTerms } from "./postgres-insurance-claim-partner-references";
import { insuranceCompareTime } from "./rental-insurance-policy";

type Source = Awaited<ReturnType<typeof accountingSources>>;
type History = Awaited<ReturnType<typeof partnerHistories>> extends Map<string, infer H> ? H : never;
const latestRegistration = (times: readonly (string | null | undefined)[]) => {
  if (!times.length || times.some(time => !time || !Number.isFinite(Date.parse(time)))) return null;
  return (times as readonly string[]).reduce((latest, time) => insuranceCompareTime(time, latest) > 0 ? time : latest);
};

// 原扣项和原损失分别核总占用。后续清除引用、同接收同月再确认仍影响旧依据，付款或改账户不改变责任占用。
function usageRegistrations(entries: readonly PartnerClaimUsageRecord[]) {
  const registrations = new Map<string, string>();
  for (const { record, history } of entries) {
    const lines = new Map(record.settlements.flatMap(bill => bill.lines.map(line => [line.id, {
      slot: JSON.stringify([line.receiptId, bill.month]),
      keys: new Set(line.sources.filter(source => source.kind === "work_order")
        .map(source => "cost:" + partnerClaimCostKey(line.target, source.sourceId))), target: line.target
    }] as const)));
    for (const resolution of partnerClaimResolutions(history.timeline)) {
      const line = lines.get(resolution.lineId);
      if (!line) return null;
      // 保留被后续空数组清除的原引用，撤回也须使原损失的历史依据转待核。
      for (const reference of resolution.references) {
        line.keys.add("cost:" + partnerClaimCostKey(line.target, reference.deduction.sourceId));
        line.keys.add("loss:" + partnerOriginalLossKey(reference));
      }
    }
    const slots = new Map<string, Set<string>>();
    for (const line of lines.values()) {
      const keys = slots.get(line.slot) ?? new Set<string>();
      for (const key of line.keys) keys.add(key);
      slots.set(line.slot, keys);
    }
    const bills = new Map(record.settlements.map(bill => [bill.id,
      new Set(bill.lines.map(line => lines.get(line.id)!.slot))]));
    for (const event of history.timeline) {
      const input = event.input;
      let groups: Iterable<ReadonlySet<string>>;
      if (input.action === "reconcile" || input.action === "confirm") {
        const affected = bills.get(input.action === "reconcile" ? event.eventId : input.settlementId);
        if (!affected) return null;
        groups = [...affected].map(slot => slots.get(slot)!);
      } else if (input.action === "dispute" || input.action === "resolve") {
        const line = lines.get(input.lineId);
        if (!line) return null;
        groups = [line.keys];
      } else continue;
      for (const keys of groups) for (const key of keys) {
        const previous = registrations.get(key);
        if (!previous || insuranceCompareTime(event.recordedAt, previous) > 0) registrations.set(key, event.recordedAt);
      }
    }
  }
  return registrations;
}

export async function accountingPartnerCompensations(tx: RentalCoreFactTransaction, actor: PartnerActor, records: PartnerRecord[],
  histories: Map<string, History>, kind: "asset" | "lot", targets: Map<string, Source>, restricted: boolean) {
  const result = new Map<string, Map<string, AssetCompensationPartner[]>>();
  const lossesByTarget = new Map([...targets].map(([id, facts]) => [id,
    new Map((facts.compensations ?? []).map(row => [compensationKey(row), row]))]));
  const orders = new Set<string>();
  for (const [id, facts] of targets) {
    const losses = facts.compensations?.filter(row => row.target?.kind === kind && row.target.id === id) ?? [];
    result.set(id, new Map(losses.map(row => [compensationKey(row), []])));
    for (const row of losses) orders.add(row.orderId);
  }
  if (!orders.size) return result;
  const workIds = new Set<string>();
  for (const record of records) for (const resolution of partnerClaimResolutions(histories.get(record.id)!.timeline))
    for (const ref of resolution.references) if (orders.has(ref.orderId)) workIds.add(ref.deduction.sourceId);
  if (!workIds.size) return result;
  const shared = await readPartnerClaimUsage(tx, actor, records.map(record => ({ record, history: histories.get(record.id)! })),
    [...workIds], [...orders]);
  const usage = partnerClaimUsage(shared.entries);
  const registrations = restricted || shared.restricted ? null : usageRegistrations(shared.entries);
  for (const record of records) {
    const history = histories.get(record.id)!;
    const resolutions = partnerClaimResolutions(history.timeline);
    const latest = new Map(resolutions.map(row => [row.lineId, row.event.eventId]));
    const currentLines = partnerClaimCurrentLines(record, history);
    const terms = new Map(history.versions.map(version => [version.revision, version.terms]));
    const lines = new Map(record.settlements.flatMap(bill => bill.lines.map(line => [line.id, { line, bill }] as const)));
    for (const { event, lineId, references } of resolutions) {
      const current = lines.get(lineId);
      if (!current || current.line.target.kind !== kind) continue;
      const { line, bill } = current, facts = targets.get(line.target.id), output = result.get(line.target.id);
      if (!facts || !output) continue;
      const losses = lossesByTarget.get(line.target.id)!;
      for (const ref of references) {
        const key = compensationKey({ orderId: ref.orderId, source: ref.source }), loss = losses.get(key);
        if (!loss || !output.has(key)) continue;
        const version = terms.get(ref.termsRevision);
        // 当前协议可见不授予旧条款地点及其他原结算行的读权。缺少整份依据时不返回部分责任。
        if (!version || !actor.covers([version.locationId, ...version.returnLocationIds, loss.locationId, facts.locationId])) {
          output.delete(key);
          continue;
        }
        const gaps = new Set<string>();
        const receipt = record.receipts.find(row => row.id === line.receiptId);
        const deduction = partnerClaimCurrentDeduction(history, bill.month, line, ref);
        const costKey = partnerClaimCostKey(line.target, ref.deduction.sourceId);
        const periodKey = partnerClaimPeriodKey(line.target, bill.month, ref.deduction);
        const cost = facts.costs.find(cost => cost.kind === "work_order" && cost.classification === "expense"
          && cost.id === ref.deduction.sourceId);
        const limit = cost?.amount;
        const basisRecordedAt = latestRegistration([event.recordedAt, registrations?.get("cost:" + costKey),
          registrations?.get("loss:" + partnerOriginalLossKey(ref)), loss.recordedAt, cost?.recordedAt,
          ...facts.entries.filter(entry => entry.source === "work_order" && entry.sourceId === ref.deduction.sourceId)
            .map(entry => entry.recordedAt)]);
        if (basisRecordedAt === null) gaps.add("partner_history_unverified");
        if (restricted || shared.restricted) gaps.add("partner_sources_restricted");
        if (loss.caseId !== ref.caseId || loss.caseRevision !== ref.caseRevision || loss.inspectionRevision !== ref.inspectionRevision
          || loss.caseSourceVersion !== ref.sourceVersion || loss.incidentAt !== ref.incidentAt
          || loss.allocationId !== ref.allocationId || loss.quantity === null || ref.quantity > loss.quantity
          || loss.assessed === null || ref.amount > loss.assessed || loss.chargeNet === null
          || loss.liability === null || loss.liability === "undetermined") gaps.add("loss_revision_changed");
        if (!loss.incidentNotBefore || !(insuranceCompareTime(loss.incidentNotBefore, ref.incidentAt) <= 0
          && insuranceCompareTime(ref.incidentAt, loss.discoveredAt) <= 0)) gaps.add("allocation_unverified");
        if (!receipt || receipt.target.kind !== kind || receipt.target.id !== line.target.id
          || !partnerClaimTerms(record, history, receipt, ref)) gaps.add("agreement_period_unverified");
        if (!deduction || limit === undefined || bill.currency !== loss.currency
          || !facts.entries.some(entry => entry.source === "work_order" && entry.sourceId === deduction.sourceId
            && entry.key === deduction.key && entry.revision === deduction.revision && entry.month === bill.month
            && entry.amount === deduction.amount)) gaps.add("deduction_source_changed");
        const currencies = usage.costCurrencies.get(costKey);
        if (usage.invalidCosts.has(costKey) || !currencies || currencies.size !== 1 || !currencies.has(bill.currency))
          gaps.add("deduction_source_changed");
        if (limit !== undefined && ((usage.allocatedCosts.get(costKey) ?? 0) > limit || (usage.deductedCosts.get(costKey) ?? 0) > limit)
          || deduction && ((usage.allocatedPeriods.get(periodKey) ?? 0) > deduction.amount
            || (usage.deductedPeriods.get(periodKey) ?? 0) > deduction.amount)) gaps.add("deduction_share_overallocated");
        if (loss.assessed !== null && (usage.losses.get(partnerOriginalLossKey(ref)) ?? 0) > loss.assessed)
          gaps.add("loss_responsibility_overallocated");
        if (latest.get(lineId) !== event.eventId || bill.status === "superseded"
          || !line.confirmed && !currentLines.has(lineId)) gaps.add("responsibility_superseded");
        if (line.disputed) gaps.add("partner_disputed");
        // 这里确认的是原责任引用。结算实付、追回和冲销仍只沿原合作成本分录，不再算成赔偿实收。
        output.get(key)!.push({ agreementId: record.id, settlementId: bill.id, lineId, revision: event.revision,
          deduction: { ...ref.deduction }, amount: ref.amount, recordedAt: event.recordedAt,
          basisRecordedAt, confirmed: gaps.size === 0, gaps: [...gaps].sort() });
      }
    }
  }
  actor.current();
  return result;
}
