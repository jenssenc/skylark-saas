/** 一次联合查询的一组型号和原履约地。时间沿历史地点归集，金额只有能归属该地点和服务月时才展示。 */
import { ConflictException, ForbiddenException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { addAccountingMonths, periodInstant } from "./asset-depreciation";
import { assetMonth, periodTotals } from "./asset-accounting-ledger";
import { projectStatement } from "./asset-accounting-statement";
import { RENTAL_CURRENCY_CODES } from "./contracts";
import type { RentalCoreFactContacts, RentalCoreFactTransaction } from "./core-fact-storage";
import type { AssetUtilization, AssetUtilizationQuery, AssetUtilizationWindow } from "./asset-utilization";
import type { AssetPeriodEntry } from "./asset-accounting-period";
import type { RentalAssetAccountingRepository } from "./postgres-asset-accounting";
import { periodAuthority } from "./postgres-asset-accounting";
import { lotPeriodEntries, reportRow, reportTargets } from "./postgres-asset-report";
import { timeSubjects, summarizeTime } from "./postgres-asset-time-report";
import { utilizationContext } from "./postgres-asset-utilization";
import { requestFingerprint } from "./postgres-idempotency";
import { sumMoney } from "./money";
import type { WaitlistAssetResult, WaitlistModelKey, WaitlistOperatingView } from "./waitlist";

type Basis = Awaited<ReturnType<RentalAssetAccountingRepository<RentalCoreFactTransaction>["operatingBasis"]>> extends Map<string, infer V> ? V : never;
const mismatch = () => new ConflictException("经营对象、门店或观察期间已变化，请重新核对");
const sum = (rows: (number | null)[]) => {
  const values = rows.flatMap(value => value === null ? [] : [value]);
  return values.length ? sumMoney(values) : null;
};
function totals(assets: WaitlistAssetResult[]): WaitlistOperatingView["totals"] {
  const groups = new Map<string, WaitlistAssetResult[]>();
  for (const asset of assets) {
    const key = JSON.stringify([asset.currency, asset.taxBasis]);
    const rows = groups.get(key) ?? [];
    rows.push(asset);
    groups.set(key, rows);
  }
  return [...groups.values()].map(rows => {
    const { currency, taxBasis } = rows[0];
    const covered = rows.filter(r => r.payback?.status === "covered").length;
    const uncovered = rows.filter(r => r.payback?.status === "uncovered" || r.payback?.status === "uncovered_again").length;
    return { currency, taxBasis, targets: rows.length, covered, uncovered,
      restructured: rows.filter(r => r.restructuredAt !== null).length,
      paybackNotApplicable: rows.filter(r => r.payback?.status === "not_applicable").length,
      paybackPending: rows.filter(r => !r.restructuredAt && (!r.payback || r.payback.status === "incomplete")).length,
      incomplete: rows.filter(r => r.gaps.length > 0).length, rent: sum(rows.map(r => r.rent)),
      expense: sum(rows.map(r => r.expense)), maintenance: sum(rows.map(r => r.maintenance)),
      contribution: sum(rows.map(r => r.contribution)), netCash: sum(rows.map(r => r.netCash)),
      afterDepreciation: rows.some(r => r.afterDepreciation === null) ? null : sum(rows.map(r => r.afterDepreciation)) };
  });
}

function monthsIn({ startAt, endAt, asOf }: AssetUtilizationWindow, zone: string) {
  const first = assetMonth(startAt, zone), last = assetMonth(new Date(Date.parse(endAt) - 1).toISOString(), zone);
  if (startAt !== periodInstant(first, zone) || endAt !== asOf && periodInstant(addAccountingMonths(last, 1), zone) !== endAt) return [];
  const months = [first];
  while (months.at(-1)! < last) months.push(addAccountingMonths(months.at(-1)!, 1));
  return months;
}

/** 成本和租金沿原期间。现金回本是末期时点指标，不能把多个月的剩余投入相加。 */
function summarizeAsset(basis: Basis, months: string[], window: AssetUtilizationWindow, versions: string[]): WaitlistAssetResult | null {
  const { facts, scope, events, access } = basis;
  const { asOf, endAt } = window;
  const cutoff = Date.parse(asOf), end = Date.parse(endAt);
  const original = scope.target.kind === "lot" ? lotPeriodEntries(facts) : undefined;
  const transition = facts.lotCostBasis?.effectiveTo;
  const restructuredAt = transition && Date.parse(transition) < end ? transition : null;
  let ledgerMonth: string | undefined;
  const gaps = new Set<string>(), tax = new Set<WaitlistAssetResult["taxBasis"]>();
  const entries: AssetPeriodEntry[] = [];
  let payback: WaitlistAssetResult["payback"] = null, depreciated = access.depreciation;
  for (const month of months) {
    const { view, adjustmentPending } = projectStatement(scope, facts, events, month, asOf, access);
    versions.push(view.previewToken);
    // 先与原经营汇总按相同的取得/支付份额去重。已拆并的批次仍可有晚到账、退款或跨期原分录。
    const source = original ? original(view, "current") : view.current.entries;
    if (source === null) continue;
    const selected = source.filter(entry => Date.parse(entry.recordedAt) <= cutoff && Date.parse(entry.occurredAt) < end);
    if (source.length !== selected.length) gaps.add("later_attribution");
    const row = reportRow(view, "current", adjustmentPending, selected);
    ledgerMonth = month;
    for (const code of row.gaps) gaps.add(code);
    if (selected.some(e => e.source !== "depreciation")) tax.add(row.taxBasis);
    entries.push(...selected);
    if (!view.depreciation && (selected.length || view.activatedAt && Date.parse(view.activatedAt) < Date.parse(view.endAt))) depreciated = false;
    // 承接的实付影响后继回本，不能同时将原批次也作为一项在管投资。
    if (!restructuredAt) payback = view.payback;
  }
  if (!ledgerMonth) return null;
  const { rent, expense, contribution, afterDepreciation, netCash } = periodTotals(entries, depreciated);
  const maintenance = sum(entries.filter(e => e.source === "work_order" && e.metric === "expense").map(e => e.amount));
  const currency = RENTAL_CURRENCY_CODES.find(value => value === facts.currency);
  if (!currency) throw mismatch();
  return { target: scope.target, label: facts.label, currency, ledgerMonth, restructuredAt,
    taxBasis: tax.size > 1 ? "mixed" : [...tax][0] ?? "unspecified",
    rent, expense, maintenance, contribution, afterDepreciation, netCash, payback, gaps: [...gaps].sort() };
}

export async function readOperatingComparison<Tx extends RentalCoreFactTransaction>(tx: Tx, contacts: RentalCoreFactContacts<Tx>,
  tenantId: string, key: WaitlistModelKey, window: AssetUtilizationWindow, zone: string, accounting: RentalAssetAccountingRepository<Tx>,
  orderWhere: () => Prisma.RentalOrderWhereInput, read: (queries: readonly AssetUtilizationQuery[]) => Promise<AssetUtilization[]>) {
  const { startAt, endAt, asOf } = window, { itemGroupId, locationId } = key;
  const months = monthsIn(window, zone), versions: string[] = [], issues = new Set<string>();
  const result: WaitlistOperatingView = { itemGroupId, locationId, startAt, endAt, time: [], gaps: [], assets: [], totals: [],
    financeFromMonth: months[0] ?? null, financeThroughMonth: months.at(-1) ?? null };
  const context = await utilizationContext(tx, contacts, tenantId, [{ kind: "asset", locationId }], { orderWhere });
  const { identity, workspaceId, dataScope, locations } = context;
  const finish = async () => {
    await context.current();
    result.gaps = [...issues].sort();
    result.totals = totals(result.assets);
    return { result, version: requestFingerprint(versions) };
  };
  const group = await tx.rentalItemGroup.findFirst({ where: { tenantId, workspaceId, id: itemGroupId }, select: { inventoryMode: true } });
  if (!group || !["SERIALIZED", "QUANTITY"].includes(group.inventoryMode)) {
    issues.add("component_basis_required");
    return finish();
  }
  const kind = group.inventoryMode === "SERIALIZED" ? "asset" : "lot";
  if (kind === "lot" && dataScope === "own") throw new ForbiddenException("个人范围不能读取整店数量库存");
  const { actor } = periodAuthority(identity, tenantId, workspaceId, { kind });
  const targets = await timeSubjects(tx, context, { ...key, kind: kind === "asset" ? "asset" : "stock" }, startAt, endAt);
  const eligible = new Set<string>();
  const units = new Map<string, Parameters<typeof summarizeTime>[0]>();
  for (let offset = 0; offset < targets.length; offset += 50) {
    const batch = targets.slice(offset, offset + 50);
    // 同一个原时间轴投影两次。出现跨店在册时只展示门店时间，不能把整月收益都算给现在所在店。
    const queries: AssetUtilizationQuery[] = [];
    for (const { target } of batch) {
      queries.push({ ...target, startAt, endAt });
      if (target.kind === "asset") queries.push({ kind: "asset", assetId: target.assetId, startAt, endAt });
    }
    const values = await read(queries);
    if (values.length !== queries.length) throw mismatch();
    for (let i = 0; i < values.length; ++i) {
      const value = values[i], { target } = value;
      if (value.window.asOf !== asOf || value.window.startAt !== startAt || value.window.endAt !== endAt
        || requestFingerprint({ ...target, startAt, endAt }) !== requestFingerprint(queries[i])) throw mismatch();
      versions.push(requestFingerprint([value.sources.map(requestFingerprint).sort(), value.gaps.map(requestFingerprint).sort()]));
      if (target.kind === "asset" && !target.locationId) {
        const local = values[i - 1];
        if (local.status !== "not_applicable") {
          // 无地点的在册片段只会进入全空间投影。时长差本身不能证明该件曾在另一门店。
          const registered = value.sources.filter(source => source.kind === "registered");
          if (local.status !== "complete" || value.status !== "complete" || !registered.length
            || registered.some(source => !source.locationId) || !registered.some(source => source.locationId === locationId)) {
            issues.add("time_unverified");
          } else if (registered.some(source => source.locationId !== locationId)) {
            issues.add("location_split");
          } else if (local.quantityMillis.registered === value.quantityMillis.registered) {
            eligible.add(target.assetId);
          } else issues.add("time_unverified");
        }
        continue;
      }
      const rows = units.get(value.unit) ?? [];
      rows.push({ target, status: value.status, quantityMillis: value.quantityMillis, unit: value.unit,
        overlap: value.slices.some(s => s.overlap), issues: [...new Set(value.gaps.map(g => g.reason))].sort() });
      units.set(value.unit, rows);
    }
  }
  for (const rows of units.values()) {
    const { unit, status, quantityMillis, utilizationPercent, overlap, issues: reasons } = summarizeTime(rows, null, startAt, endAt);
    result.time.push({ unit, startAt, endAt, status, quantityMillis, utilizationPercent, overlap, issues: reasons });
  }
  if (!result.time.length) issues.add("time_missing");
  if (!months.length) { issues.add("partial_business_month"); return finish(); }
  const scope = { tenantId, workspaceId, actor, locations, own: dataScope === "own", zone };
  const ids = (await reportTargets(tx, scope, { ...key, kind, fromMonth: months[0], throughMonth: months.at(-1)!, basis: "current" }, "period"))
    .map(t => t.id).filter(id => kind === "lot" || eligible.has(id));
  if (kind === "asset" && eligible.size !== ids.length) issues.add("profile_or_location_missing");
  if (!ids.length) { issues.add("accounting_missing"); return finish(); }
  for (let offset = 0; offset < ids.length; offset += 100) {
    const batch = ids.slice(offset, offset + 100);
    const records = await accounting.operatingBasis(tx, tenantId, kind, batch, asOf);
    for (const id of batch) {
      const basis = records.get(id);
      if (!basis || basis.scope.zone !== zone || basis.scope.workspaceId !== workspaceId || basis.scope.actor !== actor
        || basis.scope.target.id !== id || basis.facts.itemGroupId !== itemGroupId || basis.facts.locationId !== locationId) throw mismatch();
      if (basis.changedAfterCutoff) { issues.add("changed_after_cutoff"); continue; }
      const { activatedAt, exitedAt } = basis.facts;
      if (kind === "asset" && (activatedAt && Date.parse(activatedAt) >= Date.parse(endAt)
        || exitedAt && Date.parse(exitedAt) <= Date.parse(startAt))) continue;
      const summary = summarizeAsset(basis, months, window, versions);
      if (summary) result.assets.push(summary);
    }
  }
  if (!result.assets.length) issues.add("accounting_missing");
  return finish();
}
