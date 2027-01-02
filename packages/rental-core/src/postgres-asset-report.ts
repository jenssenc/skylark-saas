/** 经营汇总只读同一事务的原档案。先固定全部获权对象，再按对象复用期间核算，不能按当页推算合计。 */
import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import { sqltag as sql, join } from "@prisma/client/runtime/library";
import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import { assetReportFilter, type AssetReport, type AssetReportFilter, type AssetReportRow } from "./asset-accounting-report";
import { ASSET_PERIOD_METRICS, type AssetPeriodAmounts, type AssetPeriodEntry, type AssetPeriodView } from "./asset-accounting-period";
import { addAccountingMonths, periodInstant } from "./asset-depreciation";
import { costKey, periodTotals } from "./asset-accounting-ledger";
import { requestFingerprint } from "./postgres-idempotency";
import type { accountingSources, AccountingScope } from "./postgres-asset-accounting-sources";
import { LOT_RENT_METHOD } from "./order-rent-confirmation";
import { postgresUtc } from "./postgres-utc";
import { sumMoney } from "./money";
import { periodAdjustmentPending } from "./asset-accounting-statement";

const pageNumber = z.coerce.number().int().positive();
const list = assetReportFilter.extend({ page: pageNumber.max(100000).optional(), pageSize: pageNumber.max(100).optional() });
const download = assetReportFilter.extend({ previewToken: z.string().regex(/^[0-9a-f]{64}$/u) });
export function parseReport(value: unknown, exporting: boolean) {
  const input = (exporting ? download : list).safeParse(value);
  if (!input.success) throw new BadRequestException("请核对经营汇总范围和版本");
  const { page = 1, pageSize = 20, previewToken, ...filter } = input.data as z.infer<typeof list> & { previewToken?: string };
  const { fromMonth, throughMonth } = filter;
  const months: string[] = [];
  for (let month = fromMonth; month <= throughMonth && months.length <= 60; month = addAccountingMonths(month, 1)) months.push(month);
  if (!months.length || months.length > 60) throw new BadRequestException("经营汇总须按起止顺序选择一至六十个月");
  return { filter, page, pageSize, previewToken, months };
}

type Scope = Omit<AccountingScope,"target">;

/** 拆并只结束批次在册区间。原单的预收、迟到核销、退款仍可落在区间外，须由完整原单裁定月份。
 * 取得费用也可能跨过拆并边界，登记口径还须查到旧批次晚登的未映射交接。这里只找候选，金额沿原批读核权。 */
function periodLots({ tenantId, workspaceId, zone }: Scope, { fromMonth, throughMonth, basis }: AssetReportFilter) {
  const start = new Date(periodInstant(fromMonth, zone)), end = new Date(periodInstant(addAccountingMonths(throughMonth, 1), zone));
  const interval = basis === "recorded" ? sql`a."effectiveFrom" < ${postgresUtc(end)}`
    : sql`a."effectiveFrom" < ${postgresUtc(end)} AND (a."effectiveTo" IS NULL OR a."effectiveTo" > ${postgresUtc(start)})`;
  const first = basis === "recorded" ? sql`c.body->>'recordedAt'` : sql`c.body#>>'{fields,serviceFrom}'`;
  const last = basis === "recorded" ? first : sql`c.body#>>'{fields,serviceTo}'`;
  const workFirst = basis === "recorded" ? first : sql`c.body#>>'{fields,classification,serviceFrom}'`;
  const workLast = basis === "recorded" ? first : sql`c.body#>>'{fields,classification,serviceTo}'`;
  const overlaps = (lo: typeof first, hi: typeof last) => sql`CASE WHEN pg_input_is_valid(${lo}, 'timestamp with time zone')
                   AND pg_input_is_valid(${hi}, 'timestamp with time zone')
              THEN (${lo})::timestamptz < ${end} AND (${hi})::timestamptz >= ${start} ELSE true END`;
  return sql`AND ((${interval}) OR a.id IN (
      SELECT member.body->>'lotId' FROM rental_confirmed_rent r
        CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.body->'assets')='array' THEN r.body->'assets' END) member(body)
      WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId} AND r.body->>'method'=${LOT_RENT_METHOD}
    ) OR a.id IN (
      SELECT e."targetId" FROM rental_asset_accounting_events e
      WHERE e."tenantId"=${tenantId} AND e."workspaceId"=${workspaceId} AND e.kind='lot'
        AND (e.month BETWEEN ${fromMonth} AND ${throughMonth} OR (e."recordedAt">=${start} AND e."recordedAt"<${end}))
    ) OR EXISTS (
      SELECT 1 FROM rental_operating_lot_portions p JOIN rental_operating_lot_roots root
        ON root."tenantId"=p."tenantId" AND root."workspaceId"=p."workspaceId" AND root.id=p."rootId"
      JOIN rental_receipt_costs c ON c."tenantId"=root."tenantId" AND c."workspaceId"=root."workspaceId" AND c.id=root."claimId"
      WHERE p."tenantId"=a."tenantId" AND p."workspaceId"=a."workspaceId" AND p."lotId"=a.id AND c.status='confirmed'
        AND (p."rootId"=a.id OR a."effectiveFrom"<${postgresUtc(end)}) AND (${overlaps(first, last)})
    ) OR EXISTS (
      SELECT 1 FROM rental_preventive_cycles pc JOIN rental_preventive_actions pa ON pa."tenantId"=pc."tenantId"
        AND pa."workspaceId"=pc."workspaceId" AND pa."cycleId"=pc."cycleId" AND pa.action='arrange'
      JOIN rental_work_order_costs c ON c."tenantId"=pa."tenantId" AND c."workspaceId"=pa."workspaceId" AND c.id=pa."workOrderId"
      WHERE pc."tenantId"=a."tenantId" AND pc."workspaceId"=a."workspaceId" AND pc.kind='lot' AND pc."targetId"=a.id
        AND (${overlaps(workFirst, workLast)})
    ))`;
}

export async function reportTargets(tx: RentalCoreFactTransaction, scope: Scope, filter: AssetReportFilter,
  lots: "leaf" | "period" = "leaf") {
  const { tenantId, workspaceId, locations, actor, own } = scope;
  const { kind, targetId, itemGroupId, locationId } = filter;
  if (locationId && locations && !locations.includes(locationId)) throw new ForbiddenException("地点超出当前核对范围");
  if (locations && !locations.length) return [];
  const where = sql`a."tenantId"=${tenantId} AND a."workspaceId"=${workspaceId}
    ${targetId ? sql`AND a.id=${targetId}` : sql``}
    ${itemGroupId ? sql`AND a."itemGroupId"=${itemGroupId}` : sql``}
    ${locationId ? sql`AND a."locationId"=${locationId}` : locations ? sql`AND a."locationId" IN (${join(locations)})` : sql``}`;
  // 按编号仍可查完整单批。只有配套逐笔去重的期间汇总才展开历史层级。
  const query = kind === "lot" ? sql`SELECT a.id FROM rental_operating_lots a WHERE ${where}
    ${targetId ? sql`` : lots === "period" ? periodLots(scope,filter) : sql`AND a."effectiveTo" IS NULL`}
    ${own ? sql`AND a."createdBy"=${actor}` : sql``}`
    : sql`SELECT a.id FROM rental_assets a JOIN rental_asset_operating_profiles p ON p."tenantId"=a."tenantId"
      AND p."workspaceId"=a."workspaceId" AND p."assetId"=a.id WHERE ${where}
      ${own ? sql`AND EXISTS (SELECT 1 FROM rental_work_orders w WHERE w."tenantId"=a."tenantId" AND w."workspaceId"=a."workspaceId"
        AND w."assetId"=a.id AND (w."createdBy"=${actor} OR w."assigneeId"=${actor}))` : sql``}`;
  const ids = await tx.$queryRaw<{ id: string }[]>(sql`${query} ORDER BY a.id LIMIT 1001`);
  if (ids.length > 1000) throw new ConflictException("一次最多核对一千个经营对象，请按地点、型号或具体对象缩小范围");
  return ids.map(({ id }) => ({ kind, id }));
}

/** 跨批次汇总只取原发生分录。单批查账、余额和回本仍需要全部承接份额。
 * 同一分类的跨月费用沿服务起点的原份额一次分期，不能在拆并月切换分母重算尾分。
 * 早于首次批次登记的取得只认原根。后继自己登记的退款、原单晚到账等按原键保留。 */
export function lotPeriodEntries(facts: Awaited<ReturnType<typeof accountingSources>>) {
  const lot = facts.lotCostBasis;
  if (!lot) throw new ConflictException("经营汇总缺少批次来源");
  const from = Date.parse(lot.effectiveFrom), until = lot.effectiveTo ? Date.parse(lot.effectiveTo) : Infinity;
  const physicalEnd = facts.exitedAt ? Date.parse(facts.exitedAt) : until;
  const root = lot.rows.length === 1 && lot.rows[0].rootId === lot.lotId;
  const inherited = new Set(facts.inheritedPayments.map(row => row.id));
  const hasOrder = facts.sourceLocations.some(source => source.source === "order");
  const originalCosts = new Set(facts.costs.filter(cost => {
    const at = Date.parse(cost.serviceFrom);
    return (root || from <= at) && at < until;
  }).map(costKey));
  const original = (entry: AssetPeriodEntry) => {
    if (entry.source !== "receipt") return true;
    if (entry.metric === "capitalPaid" || entry.metric === "expensePaid") return !inherited.has(entry.key);
    return originalCosts.has(entry.key);
  };
  return (view: AssetPeriodView, basis: AssetReportFilter["basis"]) => {
    if (view.target.id !== lot.lotId || view.target.kind !== "lot") throw new ConflictException("经营批次与原份额不一致");
    const entries = (basis === "recorded" ? view.recorded : view.current.entries).filter(original);
    const start = Date.parse(view.startAt), end = Date.parse(view.endAt);
    const active = Math.max(from, start) < Math.min(physicalEnd, end);
    const handover = facts.handovers.some(row => {
      const at = Date.parse(basis === "recorded" ? row.recordedAt : row.handedOverAt);
      return start <= at && at < end;
    });
    const gap = hasOrder && view.current.gaps.some(code => code.startsWith("cash_"))
      || basis === "recorded" && facts.gapSources.some(source => source.recordedPeriods.has(view.month)
        && view.current.gaps.includes(source.code));
    // 在册之外只保留实际有据的分录、原关期或相应月份的待核来源，避免父子各生成整窗空行。
    if (!active && !entries.length && !view.closed && !handover && !gap) return null;
    return entries;
  };
}

export function lotReportProjection(facts: Awaited<ReturnType<typeof accountingSources>>) {
  const original = lotPeriodEntries(facts);
  return (view: AssetPeriodView, basis: AssetReportFilter["basis"], adjustmentPending: boolean) => {
    const entries = original(view, basis);
    if (entries === null) return null;
    // 已关期的原件由该月冻结快照裁定，不用今天的分类、服务日期或继承关系重写。
    if (basis === "closed" || basis === "adjusted") {
      if (facts.conflictingLotSnapshots?.has(basis + ":" + view.month))
        throw new ConflictException("该期父子批次冻结了重复的接收或付款份额，请按原批次分别核对");
      return reportRow(view, basis, adjustmentPending);
    }
    return reportRow(view, basis, adjustmentPending, entries);
  };
}

/** 登记视图的完整性差异由同版服务期投影提供，旧两参调用保留原金额差额判断。 */
export function reportRow(view: AssetPeriodView, basis: AssetReportFilter["basis"],
  adjustmentPending = basis === "recorded" ? view.pendingAdjustment.length > 0 : periodAdjustmentPending(view),
  originalEntries?: AssetPeriodEntry[]): AssetReportRow {
  const { target, label, itemGroupId, locationId, month, currency, pendingAdjustment } = view;
  const snapshot = basis === "closed" ? view.closed : basis === "adjusted" ? view.adjusted ?? view.closed : view.current;
  const entries = originalEntries ?? (basis === "recorded" ? view.recorded : snapshot?.entries ?? []);
  const amounts = originalEntries || basis === "recorded" || !snapshot ? periodTotals(entries, !!view.depreciation) : snapshot.amounts;
  const gaps = new Set(snapshot?.gaps ?? ["not_closed"]);
  if (adjustmentPending) gaps.add("adjustment_pending");
  const handovers = new Map(view.handovers.map(row => [row.exitId,row]));
  const cash = new Map([...view.current.entries,...view.recorded].filter(row => row.source === "disposal").map(row => [row.key,row]));
  const observedThrough = Date.parse(basis === "recorded" ? view.observedAt : snapshot?.observedAt ?? view.observedAt);
  // 出售字段由原退出历史核为不可变。冻结分录仍须逐笔匹配原款及当时登记时间，资金修订独立于实物交接修订。
  const bases = new Set<AssetReportRow["taxBasis"]>(entries.filter(row => row.source !== "depreciation").map(row => {
    if (row.source === "disposal") {
      const handover = handovers.get(row.sourceId);
      return row.metric === "disposal" && handover?.type === "sell" && handover.saleTaxBasis
        && isDeepStrictEqual(cash.get(row.key),row)
        && Date.parse(handover.recordedAt) <= Date.parse(row.recordedAt)
        && Date.parse(handover.handedOverAt) <= Date.parse(row.occurredAt)
        && Date.parse(row.recordedAt) <= observedThrough ? handover.saleTaxBasis : "unspecified";
    }
    // 订单或历史成本缺少同版依据时保留未指定。
    return view.costs.find(cost => cost.kind === row.source && cost.id === row.sourceId
      && String(cost.revision) === row.revision)?.taxBasis ?? "unspecified";
  }));
  const taxBasis = bases.size > 1 ? "mixed" : bases.values().next().value ?? "unspecified";
  return { target,label,itemGroupId,locationId,month,currency,taxBasis,version: snapshot?.version ?? null,amounts,
    gaps: [...gaps].sort(),pending: pendingAdjustment.length,observedAt: snapshot?.observedAt ?? view.observedAt };
}

function totals(rows: AssetReportRow[], depreciationVisible: boolean) {
  const amounts = {} as AssetPeriodAmounts;
  const amountPeriods: Partial<Record<keyof AssetPeriodAmounts, number>> = {};
  for (const key of [...ASSET_PERIOD_METRICS,"netCash","contribution","afterDepreciation"] as const) {
    const values = rows.flatMap(row => row.amounts[key] ?? []);
    amounts[key] = values.length ? sumMoney(values) : null;
    amountPeriods[key] = values.length;
  }
  if (!depreciationVisible) {
    delete amountPeriods.depreciation;
    delete amountPeriods.impairment;
    delete amountPeriods.afterDepreciation;
  }
  return { amounts, amountPeriods };
}
export function reportResult(scope: Scope, input: ReturnType<typeof parseReport>, all: AssetReportRow[], versions: string[],
  canExport: boolean, observedAt: string, depreciationVisible = false): AssetReport {
  const { filter, page, pageSize } = input;
  const counts = new Map<string,number>(), groups = new Map<string,AssetReportRow[]>();
  for (const row of all) for (const code of row.gaps) counts.set(code, (counts.get(code) ?? 0)+1);
  const rows = all.filter(row => !filter.gap || (filter.gap === "any" ? row.gaps.length > 0 : row.gaps.includes(filter.gap)));
  for (const row of rows) {
    const key = JSON.stringify([row.currency,row.taxBasis]);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key,group);
  }
  const timeZone = scope.zone, startAt = periodInstant(filter.fromMonth, timeZone);
  const endAt = periodInstant(addAccountingMonths(filter.throughMonth,1), timeZone);
  const previewToken = requestFingerprint({ scope, filter, versions });
  if (input.previewToken && previewToken !== input.previewToken) throw new ConflictException("经营汇总范围或来源已变化，请重新核对");
  return { filter,startAt,endAt,timeZone,observedAt,previewToken,canExport,page,pageSize: input.previewToken ? rows.length : pageSize,
    total: rows.length, rows: input.previewToken ? rows : rows.slice((page-1)*pageSize,page*pageSize),
    gaps: [...counts].map(([code,count]) => ({ code,count })),
    groups: [...groups.values()].map(group => ({ currency: group[0].currency,taxBasis: group[0].taxBasis,
      periods: group.length,targets: new Set(group.map(row => row.target.id)).size,
      incomplete: group.filter(row => row.gaps.length > 0).length,...totals(group,depreciationVisible) })) };
}
