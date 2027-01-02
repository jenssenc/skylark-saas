/** 联合经营只消费同一快照内的原查询、报价与已归属金额。缺件和整单分开，避免一张单按缺件数放大。 */
import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { getRequestIdentity } from "@rental-os/platform-server/request-identity";
import { isValidTimeZone } from "./business-day";
import { RENTAL_CURRENCY_CODES } from "./contracts";
import { RENTAL_INDUSTRY_FEATURES, type RentalIndustryEntitlement } from "./industry-entitlements";
import { sumMoney } from "./money";
import { periodAuthority } from "./postgres-asset-accounting";
import { periodInstant } from "./asset-depreciation";
import { assetMonth } from "./asset-accounting-ledger";
import { requestFingerprint } from "./postgres-idempotency";
import { modelImpacts, modelKey, salePlans, substitutionOrders } from "./postgres-waitlist-impact";
import { readWaitReductions } from "./postgres-waitlist-conversions";
import { waitObservationRevision, waitOriginalStockEvidence } from "./postgres-waitlist-observations";
import type { WaitlistModelKey } from "./waitlist";
import { postgresUtc } from "./postgres-utc";
import type { WaitConversionSelection } from "./postgres-waitlist-order";
import { WAITLIST_ANALYZE, WAITLIST_VIEW, type WaitlistInsight, type WaitlistPeriod } from "./waitlist";
import { waitActor, type WaitActor, type WaitTx } from "./waitlist-authority";
import { waitId } from "./waitlist-validation";
import type { RentalHttpApplications } from "./http-applications";
import type { AssetAccounting } from "./asset-accounting";

export type InsightCore = Pick<RentalHttpApplications["core"], "orderAssetAccounting" | "operatingComparison">;
type Range = { at: Date; base: ReturnType<typeof sql>; instant: ReturnType<typeof sql>; locations?: string };
type Demand = WaitlistInsight["demands"][number];
type Trade = WaitlistInsight["trades"][number];
const cannotVerify = () => new ConflictException("候补成交与原订单或原报价不一致，请先核对来源");
const narrow = () => new ConflictException("联合核对的原件较多，请缩短登记区间或选择地点和型号");
const iso = (at: Date | null) => at?.toISOString() ?? null;

const requested = z.object({ lineId: waitId, itemGroupId: waitId, quantity: z.number().int().min(1).max(100000) });
const linesAtRevision = z.array(requested.extend({ parentLineId: waitId.optional() })).min(1).max(100);
const observedLines = z.array(requested.extend({ unit: z.string().min(1).max(191).nullable(),
  status: z.enum(["satisfied", "blocked", "unknown"]) }).strict()).min(1).max(100);
const observedPools = z.array(z.object({ itemGroupId: waitId, lineId: waitId, lineIds: z.array(waitId).min(1).max(100).optional(),
  missingQuantity: z.number().int().positive().safe().optional(), recoveryReasons: z.array(z.string().trim().min(1)).optional() })).min(1);
type Snapshot = { requested: unknown; inventoryAt: Date | null; inventoryRevision: number | null;
  inventoryComplete: boolean | null; observed: unknown; parts: unknown; observedAt: string | null };

/** 原行和库存池分开投影。旧观察仅保存首行，保留整池缺量，不能据此为共用行分摊缺量或补算可用库存。 */
function inventoryAtShortage(row: Snapshot) {
  const source = linesAtRevision.safeParse(row.requested).data;
  if (!source || new Set(source.map(line => line.lineId)).size !== source.length) throw cannotVerify();
  const requestedLines: Demand["requestedLines"] = source.map(line => ({ ...line, unit: null, status: "unknown" }));
  const inventoryPools: Demand["inventoryPools"] = [];
  const inventoryAt = iso(row.inventoryAt);
  const result = { requestedLines, inventoryPools, inventoryAt, inventoryRevision: row.inventoryRevision,
    inventoryComplete: row.inventoryComplete, lines: requestedLines.length };
  if (!inventoryAt) return result;
  const pools = observedPools.safeParse(row.parts).data;
  if (row.observedAt !== inventoryAt || !pools || !row.inventoryRevision || new Set(pools.map(p => p.itemGroupId)).size !== pools.length)
    throw cannotVerify();
  const lines = new Map(requestedLines.map(line => [line.lineId, line]));
  const affected = new Set<string>();
  for (const pool of pools) {
    const ids = pool.lineIds;
    if (!lines.has(pool.lineId) || ids && (ids[0] !== pool.lineId || new Set(ids).size !== ids.length || ids.some(id => !lines.has(id))))
      throw cannotVerify();
    // 旧版只有一行的清单可唯一确定来源。多行的旧说明文字不作结构化依据。
    const lineIds = ids ?? (lines.size === 1 ? [pool.lineId] : []);
    for (const id of lineIds) affected.add(id);
    // 不把同轮其他地点、改期或替代件的原因记在这个池上。
    inventoryPools.push({ itemGroupId: pool.itemGroupId, lineIds, missingQuantity: pool.missingQuantity ?? null,
      ...(pool.recoveryReasons?.length && { recoveryReasons: [...new Set(pool.recoveryReasons)] }) });
  }
  if (row.observed === null) return { ...result, inventoryComplete: null };
  const observations = observedLines.safeParse(row.observed).data;
  if (!observations || observations.length !== lines.size || new Set(observations.map(v => v.lineId)).size !== lines.size
    || inventoryPools.some(p => !p.lineIds.length)) throw cannotVerify();
  for (const item of observations) {
    const line = lines.get(item.lineId);
    if (!line || item.itemGroupId !== line.itemGroupId || item.quantity !== line.quantity
      || item.status === "satisfied" && affected.has(item.lineId) || item.status === "blocked" && !affected.has(item.lineId))
      throw cannotVerify();
    line.status = item.status;
    line.unit = item.unit;
  }
  return result;
}

async function readDemand(tx: WaitTx, actor: WaitActor, { base, at, locations }: Range): Promise<Demand[]> {
  // 同一排队期内只合并清单完全相同的观察。修改联系偏好、暂停和转单保留已观察的缺件。
  type Entry = Pick<Demand,"intentId" | "revision" | "status" | "locationId"> & Snapshot & {
    requestedAt: Date; lastCheckedAt: Date | null; missingAt: Date | null; recoveredAt: Date | null;
    shortages: Demand["shortages"] | null;
  };
  const target = { id: sql`c.id`, customerId: sql`c."customerId"`, revision: sql`c.revision`, snapshot: sql`c.snapshot` };
  const stock = waitOriginalStockEvidence(sql`o.result`, sql`o."observedAt"`, sql`v.snapshot#>'{fields,demand}'`);
  const rows = await tx.$queryRaw<Entry[]>(sql`${base}, selected AS (
      SELECT * FROM cohort ORDER BY "createdAt" DESC,id LIMIT 1001
    ), attempts AS (
      SELECT c.id,o."observedAt",o.id AS observation,
        CASE WHEN ${stock} THEN o.result->'shortages' ELSE '[]'::jsonb END AS parts,
        o.revision,o.result->>'observedAt' AS original_at,o.result->'originalInventory' AS observed,o.result->'complete' AS complete,
        count(*) OVER (PARTITION BY c.id,o."observedAt") AS simultaneous,
        o.result->>'status'='available' AND o.result->'shortages'='[]'::jsonb
          AND o.result->'candidates' @> jsonb_build_array(jsonb_build_object('kind','original','observedAt',o.result->>'observedAt')) AS original
      FROM selected c JOIN rental_waitlist_observations o ON o."tenantId"=${actor.tenantId} AND o."workspaceId"=${actor.workspaceId}
        AND o."customerId"=c."customerId" AND o."intentId"=c.id AND o."observedAt"<=${postgresUtc(at)} AND o.revision<=c.revision
        ${actor.locations ? sql`AND o.places <@ CAST(${locations} AS JSONB)` : sql``}
      JOIN rental_waitlist_revisions v ON v."tenantId"=o."tenantId" AND v."workspaceId"=o."workspaceId"
        AND v."intentId"=o."intentId" AND v.revision=o.revision
      WHERE ${waitObservationRevision(target)} AND o.result->>'observationScope' IS DISTINCT FROM 'candidate'
    ), observations AS (
      -- 同刻的相反结果不能靠 UUID 排先后。保留尝试时间，使较早的缺量不会冒充最新库存。
      SELECT id,"observedAt",observation,revision,original_at,observed,complete,
        CASE WHEN simultaneous=1 THEN parts ELSE '[]'::jsonb END AS parts,
        simultaneous=1 AND original AND original_at=to_char("observedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS original
      FROM attempts
    ), checks AS (
      SELECT *,MIN("observedAt") FILTER (WHERE original) OVER (PARTITION BY id ORDER BY "observedAt"
        RANGE BETWEEN INTERVAL '1 millisecond' FOLLOWING AND UNBOUNDED FOLLOWING) AS restored
      FROM observations
    ), summary AS (
      SELECT id,MAX("observedAt") AS checked,MIN("observedAt") FILTER (WHERE jsonb_array_length(parts)>0) AS missing,
        MIN(restored) FILTER (WHERE jsonb_array_length(parts)>0) AS recovered FROM checks GROUP BY id
    ), latest AS (
      SELECT DISTINCT ON (id) id,"observedAt",revision,parts,original_at,observed,complete FROM observations
      WHERE jsonb_array_length(parts)>0 ORDER BY id,"observedAt" DESC,observation DESC
    ), deficits AS (
      SELECT id,"observedAt",observation,part,restored,part->>'itemGroupId' AS pool
      FROM checks CROSS JOIN LATERAL jsonb_array_elements(parts) part
    ), pools AS (
      SELECT DISTINCT ON (id,pool) id,pool,"observedAt" AS last_at,restored,(part->>'missingQuantity')::double precision AS quantity,
        first_value(part) OVER history AS first_part,first_value("observedAt") OVER history AS first_at
      FROM deficits WINDOW history AS (PARTITION BY id,pool ORDER BY "observedAt",observation)
      ORDER BY id,pool,"observedAt" DESC,observation DESC
    ), histories AS (
      -- 先按意向汇齐各池历史，再取一次原清单及逐行库存，避免每个缺件池重复传输整份清单。
      SELECT id,jsonb_agg(jsonb_build_object(
        'lineId',first_part->>'lineId','itemGroupId',pool,'reason',first_part->>'reason',
        'firstMissingAt',to_char(first_at,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'lastMissingAt',to_char(last_at,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'lastMissingQuantity',quantity,'recoveredAt',to_char(restored,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ) || CASE WHEN first_part->>'missingQuantity' IS NOT NULL THEN jsonb_build_object('missingQuantity',first_part->'missingQuantity')
        ELSE '{}'::jsonb END ORDER BY first_at,pool) AS shortages FROM pools GROUP BY id
    ) SELECT c.id AS "intentId",c.status,c.revision,c."createdAt" AS "requestedAt",s.checked AS "lastCheckedAt",
        c.snapshot#>>'{fields,demand,fulfillmentLocationId}' AS "locationId",
        s.missing AS "missingAt",s.recovered AS "recoveredAt",c.snapshot#>'{fields,demand,lines}' AS requested,
        l."observedAt" AS "inventoryAt",l.revision AS "inventoryRevision",l.original_at AS "observedAt",
        l.observed,l.parts,l.complete AS "inventoryComplete",h.shortages
      FROM selected c LEFT JOIN summary s ON s.id=c.id LEFT JOIN histories h ON h.id=c.id LEFT JOIN latest l ON l.id=c.id
      ORDER BY c."createdAt" DESC,c.id`);
  if (rows.length > 1000) throw narrow();
  return rows.map(row => {
    const { intentId, revision, status, shortages, locationId } = row;
    if (!waitId.safeParse(locationId).success || actor.locations && !actor.locations.includes(locationId)) throw cannotVerify();
    if (shortages?.some(pool => !pool.lineId || !pool.itemGroupId || !pool.reason
      || [pool.missingQuantity, pool.lastMissingQuantity].some(n => n != null && (!Number.isSafeInteger(n) || n < 1)))) throw cannotVerify();
    // 预约结束、预计修好和替代有货均不证明原清单届时能恢复。
    return { intentId, revision, status, locationId, ...inventoryAtShortage(row), shortages: shortages ?? [],
      requestedAt: row.requestedAt.toISOString(), lastCheckedAt: iso(row.lastCheckedAt),
      missingAt: iso(row.missingAt), recoveredAt: iso(row.recoveredAt), expectedAt: null };
  });
}

// 服务月、交接次数和缺件数都不能放大现金。逐件份额由原订单核定，此处只核截至时点及守恒。
function verifiedCash(facts: AssetAccounting, cutoff: number, gaps: Set<string>): Trade["assetCash"] {
  const { cash } = facts;
  if (!cash?.movements.length || ["later_attribution", "cash_unassigned", "cash_conflict", "cash_unverified", "cash_timing_unknown"]
    .some(reason => gaps.has(reason))) return null;
  const available = (value: string) => Date.parse(value) <= cutoff;
  if (!cash.movements.every(row => available(row.at))) return null;
  type Share = NonNullable<Trade["assetCash"]>[number];
  const byAsset = new Map<string, Share>();
  const metrics = ["collected", "refunded", "voided", "net"] as const;
  for (const line of facts.lines) for (const { assetId, cash: amount, cashEntries } of line.assets) {
    if (!amount) continue;
    if (!cashEntries) { gaps.add("cash_timing_unknown"); return null; }
    // 客户的收款发生在前，随后人工归属。原收款时间不能证明当时已分到这件资产。
    if (!cashEntries.every(row => available(row.occurredAt) && available(row.recordedAt))) {
      gaps.add("later_attribution");
      return null;
    }
    const total = byAsset.get(assetId) ?? { assetId, collected: 0, refunded: 0, voided: 0, net: 0 };
    for (const key of metrics) total[key] = sumMoney([total[key], amount[key]]);
    byAsset.set(assetId, total);
  }
  const rows = [...byAsset.values()];
  if (!rows.length || metrics.some(key => sumMoney(rows.map(row => row[key])) !== cash.attributed[key])) {
    gaps.add("cash_conflict");
    return null;
  }
  return rows;
}

function groupTrades(rows: Trade[]) {
  const groups = new Map<string, WaitlistInsight["groups"][number]>();
  for (const { source, currency, taxRate, quoted, ordered, cancelled, attributedCash } of rows) {
    const key = JSON.stringify([source,currency,taxRate]);
    const group = groups.get(key) ?? { source, currency, taxRate, quotes: 0, quoted: 0, orders: 0, ordered: null,
      cancelled: 0, cancelledAmount: null, retainedOrders: 0, retainedAmount: null, cashOrders: 0, attributedCash: null };
    group.quotes++;
    group.quoted = sumMoney([group.quoted, quoted]);
    if (ordered !== null) {
      group.orders++;
      group.ordered = sumMoney([group.ordered ?? 0, ordered]);
      if (cancelled) {
        group.cancelled++;
        group.cancelledAmount = sumMoney([group.cancelledAmount ?? 0, ordered]);
      } else {
        group.retainedOrders++;
        group.retainedAmount = sumMoney([group.retainedAmount ?? 0, ordered]);
      }
      if (attributedCash !== null) {
        group.cashOrders++;
        group.attributedCash = sumMoney([group.attributedCash ?? 0, attributedCash]);
      }
    }
    groups.set(key, group);
  }
  return [...groups.values()];
}

export async function rentalInsight(tx: WaitTx, actor: WaitActor, period: WaitlistPeriod, range: Range,
  core: InsightCore, selections: () => Promise<readonly WaitConversionSelection[]>,
  entitlement: RentalIndustryEntitlement<WaitTx>, compare: WaitlistModelKey[] = [], exportVersion?: string): Promise<WaitlistInsight> {
  const { tenantId, workspaceId } = actor;
  const current = async () => {
    if (actor.client || actor.permission !== WAITLIST_ANALYZE || waitActor(undefined, WAITLIST_VIEW).actorId !== actor.actorId)
      throw new ForbiddenException("联合核对需要原候补查看权限");
    const { access } = periodAuthority(getRequestIdentity(),tenantId,workspaceId,{ kind: "asset" });
    if (exportVersion && !access.exportable) throw new ForbiddenException("缺少资产经营导出权限");
    await entitlement(tx,actor,RENTAL_INDUSTRY_FEATURES.assetLifecycle);
    return access;
  };
  const access = await current();
  const [setting] = await tx.$queryRaw<{ zone: string }[]>(sql`SELECT settings #>> '{calendar,timeZone}' AS zone FROM rental_tenant_business_settings
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}`);
  if (!setting?.zone || !isValidTimeZone(setting.zone)) throw new ConflictException("联合核对需要有效的营业时区");
  // 通过资产与候补两侧准入后，才在本事务取与转化明细相同的已核集合。未成交的报价也须先核原件。
  const demands = await readDemand(tx, actor, range), chosen = await selections();
  const ids = chosen.flatMap(row => row.orderId ? [row.orderId] : []);
  // 必须在完整可核集合内汇总。超限要求缩小筛选，不能对截断页计算合计。
  if (chosen.length > 1000 || ids.length > 100) throw narrow();
  if (demands.filter(row => row.status === "converted").length !== chosen.filter(row => !row.instant && row.orderId).length) throw cannotVerify();
  const orders = new Map((await tx.rentalOrder.findMany({ where: { tenantId, workspaceId, id: { in: ids } },
    select: { id: true, quoteId: true, customerId: true, payableAmount: true, currency: true, taxRate: true, cancelledAt: true, updatedAt: true }
  })).map(row => [row.id, row]));
  const trades: Trade[] = [];
  const plans = await salePlans(tx, actor, chosen, range.base);
  const reductions = await readWaitReductions(tx, actor, ids, range.at);
  for (const item of chosen) {
    const { quoteId, currency, intentId, kind, orderId, customerId } = item;
    const taxRate = Number(item.taxRate);
    if (!RENTAL_CURRENCY_CODES.includes(currency) || !Number.isFinite(taxRate)
      || !["original","substitute","location","reschedule"].includes(kind)) throw cannotVerify();
    const plan = plans.get(quoteId);
    if (!plan || actor.locations && [plan.locationId, plan.originalLocationId, plan.returnLocationId, plan.originalReturnLocationId]
      .some(id => !actor.locations!.includes(id)))
      throw cannotVerify();
    const trade: Trade = { source: intentId ? "intent" : "instant", intentId, kind, quoteId, currency, taxRate, orderId, plan,
      quoted: sumMoney([Number(item.quoted)]), ordered: null, cancelled: false, reductions: null,
      gaps: [], assets: [], assetCash: null, attributedCash: null };
    trades.push(trade);
    if (!orderId) continue;
    const order = orders.get(orderId);
    if (!order || order.quoteId !== quoteId || order.customerId !== customerId || order.currency !== currency
      || order.taxRate.toNumber() !== taxRate || item.cancelled !== (!!order.cancelledAt && order.cancelledAt <= range.at)) throw cannotVerify();
    trade.ordered = sumMoney([order.payableAmount.toNumber()]);
    trade.cancelled = item.cancelled;
    // 变更收据可独立重放，即使当前资产分配已不能代表截止时的分配。
    trade.reductions = reductions ? reductions.get(orderId) ?? [] : null;
    // 后续履约改变了当前订单时，无从恢复当时的资产分配，不得把今天的明细倒填进历史。
    if (order.updatedAt > range.at) { trade.gaps.push("order_changed_after_cutoff"); continue; }
    const facts = await core.orderAssetAccounting(tenantId, orderId, tx);
    if (facts.currency !== currency || facts.timeZone !== setting.zone || facts.orderId !== orderId) throw cannotVerify();
    const gaps = new Set<string>(facts.issues);
    const assets = new Map<string,Trade["assets"][number]>();
    for (const line of facts.lines) {
      if (!(Date.parse(line.recordedAt) <= range.at.getTime())) { gaps.add("later_attribution"); continue; }
      for (const { assetId, months } of line.assets) for (const { month, amount } of months) {
        const key = JSON.stringify([assetId,month]);
        assets.set(key, { assetId, month, rent: sumMoney([assets.get(key)?.rent ?? 0,amount]) });
      }
    }
    trade.assets = [...assets.values()];
    trade.assetCash = verifiedCash(facts, range.at.getTime(), gaps);
    if (trade.assetCash && facts.cash) trade.attributedCash = facts.cash.attributed.net;
    if (trade.attributedCash === null) gaps.add("cash_unverified");
    trade.gaps = [...gaps].sort();
  }
  const models = await modelImpacts(tx, actor, range.instant, demands, trades, chosen);
  // 原报价与原订单在 conversionSources 已验唯一。每个缺件池只引用原报价，跨池汇总再取并集。
  const byQuote = new Map(trades.map(trade => [trade.quoteId, trade]));
  const affected = new Set<string>();
  for (const model of models) {
    model.tradeGroups = groupTrades(model.affectedQuoteIds.map(id => {
      const trade = byQuote.get(id);
      if (!trade) throw cannotVerify();
      affected.add(id);
      return trade;
    }));
  }
  const affectedGroups = groupTrades(trades.filter(trade => affected.has(trade.quoteId)));
  const visible = new Set(models.map(modelKey));
  const { substitutions, unmappedSubstitutionOrders } = substitutionOrders(trades);
  for (const row of substitutions) {
    // 备选清单和未转单的报价不能扩大资产查询范围。原取还、选定取还均已核权，资产仍须另核权限。
    visible.add(modelKey(row.selected));
    row.tradeGroups = groupTrades(row.quoteIds.map(id => byQuote.get(id)!));
  }
  const operating: WaitlistInsight["operating"] = [], versions: string[] = [];
  const window = { startAt: period.from, endAt: period.before < period.asOf ? period.before : period.asOf, asOf: period.asOf };
  if (compare.length && window.endAt <= window.startAt) throw new BadRequestException("经营区间须早于截至时点");
  for (const key of compare) {
    if (!visible.has(modelKey(key))) throw new ConflictException("所选门店和型号不在本次需求中，请重新核对");
    const { result, version } = await core.operatingComparison(tx, tenantId, key, window, setting.zone);
    operating.push(result);
    versions.push(version);
  }
  const result = { period, timeZone: setting.zone, demands, trades, groups: groupTrades(trades), affectedGroups, models, operating,
    substitutions, unmappedSubstitutionOrders,
    businessMonthStart: periodInstant(assetMonth(period.asOf, setting.zone), setting.zone), canExport: access.exportable };
  const previewToken = requestFingerprint({ tenantId, workspaceId, actor: actor.actorId, locations: actor.locations,
    dataScope: getRequestIdentity()?.dataScope, access, versions, result });
  if (exportVersion && previewToken !== exportVersion) throw new ConflictException("联合经营来源或授权已变化，请重新核对");
  await current();
  return { ...result, previewToken };
}
