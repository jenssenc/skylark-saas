/** 按原履约地、型号解释整单受阻和实际选中的方案。仅消费当前交易核过的报价，临时观察不增加候补分母。 */
import { ConflictException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import type { WaitActor, WaitTx } from "./waitlist-authority";
import type { WaitlistInsight, WaitlistModelImpact, WaitlistModelKey, WaitlistSalePlan } from "./waitlist";
import type { WaitConversionSelection } from "./postgres-waitlist-order";
import { waitObservationRevision } from "./postgres-waitlist-observations";
import { waitId } from "./waitlist-validation";
import { sumMoney } from "./money";
import { RENTAL_FULFILLMENT_MODES } from "./contracts";

const invalid = () => new ConflictException("原清单、查货时点和选定方案不一致，请核对原报价");
const amount = z.number().int().min(1).max(100000);
const unit = z.object({ itemGroupId: waitId, quantity: amount });
const portion = unit.extend({ lineId: waitId });
const original = z.object({ fulfillmentLocationId: waitId, returnLocationId: waitId.nullish(), fulfillmentMode: z.enum(RENTAL_FULFILLMENT_MODES),
  startAt: z.string().datetime({ offset: true }),
  endAt: z.string().datetime({ offset: true }), lines: z.array(portion).min(1).max(100) });
const proposed = original.extend({ lines: z.array(unit).min(1).max(100) });
export const modelKey = (key: WaitlistModelKey) => JSON.stringify([key.locationId, key.itemGroupId]);

/** 原报价可能合并同行。旧候选没有数量映射时仅呈现两份清单，不能猜某支镜头替了哪一行。 */
function verifyPortions(requested: WaitlistSalePlan["requested"], selected: WaitlistSalePlan["selected"], value: unknown) {
  if (value == null) return null;
  const rows = z.array(portion).min(1).safeParse(value).data;
  if (!rows) throw invalid();
  const demand = new Map(requested.map(item => [item.lineId, item.quantity]));
  const offered = new Map<string, number>();
  const pairs = new Set<string>();
  for (const { itemGroupId, quantity } of selected) offered.set(itemGroupId, (offered.get(itemGroupId) ?? 0) + quantity);
  for (const { lineId, itemGroupId, quantity } of rows) {
    const need = demand.get(lineId), supply = offered.get(itemGroupId);
    const pair = JSON.stringify([lineId, itemGroupId]);
    if (pairs.has(pair) || !need || !supply || need < quantity || supply < quantity) throw invalid();
    pairs.add(pair);
    demand.set(lineId, need - quantity);
    offered.set(itemGroupId, supply - quantity);
  }
  if ([...demand.values(), ...offered.values()].some(n => n !== 0)) throw invalid();
  return rows;
}

// 比较原需求和这一次正式报价。同一地点可以改变履约方式，同一型号可同时出现在附件和散租行。
function planChanges(from: z.infer<typeof original>, to: z.infer<typeof proposed>, portions: unknown,
  kind: WaitConversionSelection["kind"]) {
  const allocations = verifyPortions(from.lines, to.lines, portions);
  const originalReturnLocationId = from.returnLocationId ?? from.fulfillmentLocationId;
  const returnLocationId = to.returnLocationId ?? to.fulfillmentLocationId;
  const changes: WaitlistSalePlan["changes"] = [];
  if (Date.parse(from.startAt) !== Date.parse(to.startAt) || Date.parse(from.endAt) !== Date.parse(to.endAt)) changes.push("reschedule");
  if (from.fulfillmentLocationId !== to.fulfillmentLocationId) changes.push("pickup");
  if (originalReturnLocationId !== returnLocationId) changes.push("return");
  if (from.fulfillmentMode !== to.fulfillmentMode) changes.push("fulfillment");
  const splitLineIds: string[] | null = allocations ? [] : null;
  if (allocations) {
    const lines = new Map(from.lines.map(line => [line.lineId, line]));
    let substituted = false;
    for (const portion of allocations) {
      const line = lines.get(portion.lineId)!;
      if (portion.itemGroupId !== line.itemGroupId) substituted = true;
      else if (portion.quantity < line.quantity) splitLineIds!.push(line.lineId);
    }
    if (substituted !== (kind === "substitute")) throw invalid();
  }
  if (kind === "substitute") changes.push("substitute");
  return { originalReturnLocationId, returnLocationId, originalFulfillmentMode: from.fulfillmentMode,
    fulfillmentMode: to.fulfillmentMode, allocations, splitLineIds, changes };
}

export async function salePlans(tx: WaitTx, actor: WaitActor, chosen: readonly WaitConversionSelection[], base: ReturnType<typeof sql>) {
  const results = new Map<string, WaitlistSalePlan>();
  if (!chosen.length) return results;
  const kinds = new Map(chosen.map(row => [row.quoteId, row.kind]));
  // 即便排队时间相同、清单后来改回原样，也必须逐修订核对这次查货是否仍属于当前排队期。
  const currentQueue = waitObservationRevision({ id: sql`c.id`, customerId: sql`c."customerId"`,
    revision: sql`c.revision`, snapshot: sql`c.snapshot` });
  const rows = await tx.$queryRaw<Array<{ quoteId: string; demand: unknown; request: unknown; allocations: unknown; deposit: string;
    observedAt: Date; sameQueue: boolean | null }>>(sql`${base}
    SELECT s."quoteId",o."observedAt",c.id IS NOT NULL AND ${currentQueue} AS "sameQueue",
      CASE WHEN s."intentId" IS NULL THEN o.result->'demand' ELSE v.snapshot#>'{fields,demand}' END AS demand,
      s.candidate->'request' AS request,s.candidate->'allocations' AS allocations,q."depositAmount"::text AS deposit
    FROM rental_waitlist_selections s
    LEFT JOIN cohort c ON c.id=s."intentId" AND c."customerId"=s."customerId"
    JOIN rental_waitlist_observations o ON o."tenantId"=s."tenantId" AND o."workspaceId"=s."workspaceId"
      AND o.id=s."observationId" AND o."customerId"=s."customerId" AND o."intentId" IS NOT DISTINCT FROM s."intentId"
      AND o.revision IS NOT DISTINCT FROM s.revision
    JOIN rental_quotes q ON q."tenantId"=s."tenantId" AND q."workspaceId"=s."workspaceId" AND q.id=s."quoteId"
    LEFT JOIN rental_waitlist_revisions v ON v."tenantId"=s."tenantId" AND v."workspaceId"=s."workspaceId"
      AND v."intentId"=s."intentId" AND v.revision=s.revision
    WHERE s."tenantId"=${actor.tenantId} AND s."workspaceId"=${actor.workspaceId}
      AND s."quoteId" IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(chosen.map(row => row.quoteId))} AS JSONB)))`);
  for (const row of rows) {
    const from = original.safeParse(row.demand).data, to = proposed.safeParse(row.request).data;
    const kind = kinds.get(row.quoteId);
    if (!kind || !from || !to || results.has(row.quoteId) || !row.deposit || !Number.isFinite(Number(row.deposit))
      || new Set(from.lines.map(l => l.lineId)).size !== from.lines.length) throw invalid();
    results.set(row.quoteId, { observedAt: row.observedAt.toISOString(), sameQueue: row.sameQueue === true,
      originalLocationId: from.fulfillmentLocationId, locationId: to.fulfillmentLocationId,
      originalStartAt: from.startAt, originalEndAt: from.endAt,
      startAt: to.startAt, endAt: to.endAt, requested: from.lines, selected: to.lines,
      ...planChanges(from, to, row.allocations, kind), deposit: sumMoney([Number(row.deposit)]) });
  }
  if (results.size !== chosen.length) throw invalid();
  return results;
}

/** 只认正式转单当时的逐行换型。多原行落到同一型号时加数量，原订单仍只关联一次。 */
export function substitutionOrders(trades: WaitlistInsight["trades"]) {
  const routes = new Map<string, WaitlistInsight["substitutions"][number]>();
  let unmappedSubstitutionOrders = 0;
  for (const { orderId, kind, plan, quoteId, cancelled, reductions } of trades) {
    if (!orderId || kind !== "substitute") continue;
    if (!plan.allocations) { unmappedSubstitutionOrders++; continue; }
    const requested = new Map(plan.requested.map(line => [line.lineId, line.itemGroupId]));
    const totals = new Map<string, number>(), removed = new Map<string, number>();
    for (const part of plan.selected) totals.set(part.itemGroupId, (totals.get(part.itemGroupId) ?? 0) + part.quantity);
    let verified = reductions != null;
    for (const change of reductions ?? []) for (const item of change.items) {
      if (!item.itemGroupId) { verified = false; continue; }
      const quantity = (removed.get(item.itemGroupId) ?? 0) + item.quantity;
      if (quantity > (totals.get(item.itemGroupId) ?? 0)) verified = false;
      removed.set(item.itemGroupId, quantity);
    }
    const linked = new Map<string, number>();
    for (const part of plan.allocations) {
      const itemGroupId = requested.get(part.lineId);
      if (!itemGroupId) throw invalid();
      if (part.itemGroupId === itemGroupId) continue;
      const original = { locationId: plan.originalLocationId, itemGroupId };
      const selected = { locationId: plan.locationId, itemGroupId: part.itemGroupId };
      const key = JSON.stringify([modelKey(original), modelKey(selected)]);
      let row = routes.get(key);
      if (!row) {
        row = { original, selected, quantity: 0, cancelledQuantity: 0, reducedQuantity: 0, retainedQuantity: 0,
          quoteIds: [], tradeGroups: [] };
        routes.set(key, row);
      }
      row.quantity += part.quantity;
      linked.set(key, (linked.get(key) ?? 0) + part.quantity);
    }
    // 同一型号可能由不同型号换入，也可能含未换型行。多种来源合并后只撤掉一部分，无法确定原型号。
    for (const [key, quantity] of linked) {
      const row = routes.get(key)!;
      row.quoteIds.push(quoteId);
      if (cancelled) { row.cancelledQuantity += quantity; continue; }
      const id = row.selected.itemGroupId, total = totals.get(id)!, reduction = removed.get(id) ?? 0;
      if (!verified || reduction > 0 && reduction < total && quantity !== total) {
        row.reducedQuantity = row.retainedQuantity = null;
      } else if (row.reducedQuantity !== null && row.retainedQuantity !== null) {
        const removedHere = reduction === total ? quantity : reduction;
        row.reducedQuantity += removedHere;
        row.retainedQuantity += quantity - removedHere;
      }
    }
  }
  return { substitutions: [...routes.values()], unmappedSubstitutionOrders };
}

interface Instant { id: string; locationId: string; lines: unknown; pools: unknown }
/** 只在同一原查询内去重。没有持续意向的多次找货是查询次数，不推定为流失客户数。 */
export async function modelImpacts(tx: WaitTx, actor: WaitActor, instant: ReturnType<typeof sql>,
  demands: WaitlistInsight["demands"], trades: WaitlistInsight["trades"], chosen: readonly WaitConversionSelection[]) {
  const rows = new Map<string, WaitlistModelImpact>();
  const obtain = (locationId: string, itemGroupId: string) => {
    const key = modelKey({ locationId, itemGroupId });
    let row = rows.get(key);
    if (!row) {
      row = { locationId, itemGroupId, intentIds: [], affectedIntentIds: [], waitingIntentIds: [], affectedQuoteIds: [],
        registered: 0, converted: 0, conversionRate: null, active: 0, paused: 0, expired: 0, cancelled: 0,
        waitingMissingQuantity: null, inconclusive: 0, recovered: 0, instantSearches: 0, instantShortages: 0,
        affectedOrders: 0, cancelledOrders: 0, cashOrders: 0, intentOrders: 0, instantOrders: 0,
        original: 0, substitute: 0, reschedule: 0, location: 0, tradeGroups: [],
        adopted: { pickup: 0, return: 0, fulfillment: 0, reschedule: 0, substitute: 0, split: 0, splitUnknown: 0, combined: 0 } };
      rows.set(key, row);
    }
    return row;
  };
  const byIntent = new Map<string, Array<{ row: WaitlistModelImpact; first: string }>>();
  for (const demand of demands) {
    const { locationId, intentId, status, shortages } = demand;
    const models = new Set([...demand.requestedLines, ...shortages].map(item => item.itemGroupId));
    for (const id of models) {
      const row = obtain(locationId, id);
      row.intentIds.push(intentId);
      row.registered++;
      row[status]++;
    }
    const affected: Array<{ row: WaitlistModelImpact; first: string }> = [];
    for (const pool of shortages) {
      const row = obtain(locationId, pool.itemGroupId);
      affected.push({ row, first: pool.firstMissingAt });
      row.affectedIntentIds.push(intentId);
      if (pool.recoveredAt) row.recovered++;
      else if (status === "active") {
        // 查货未完成或后续出现不同缺件，不能把旧池的数量当成当前缺口。
        if (pool.lastMissingAt !== demand.lastCheckedAt || !demand.inventoryComplete || pool.lastMissingQuantity === null) {
          row.inconclusive++;
          continue;
        }
        row.waitingIntentIds.push(intentId);
        const total = (row.waitingMissingQuantity ?? 0) + pool.lastMissingQuantity;
        if (!Number.isSafeInteger(total)) throw invalid();
        row.waitingMissingQuantity = total;
      }
    }
    byIntent.set(intentId, affected);
  }
  const observations = await tx.$queryRaw<Instant[]>(sql`SELECT o.id,o."locationId",o.result#>'{demand,lines}' AS lines,
    o.result->'shortages' AS pools FROM rental_waitlist_observations o WHERE o."tenantId"=${actor.tenantId}
      AND o."workspaceId"=${actor.workspaceId} AND o.id IN (${instant}) ORDER BY o.id LIMIT 10001`);
  if (observations.length > 10000) throw new ConflictException("当次找货记录较多，请缩短登记区间或选择地点和型号");
  const bySearch = new Map<string, WaitlistModelImpact[]>();
  const groupIds = z.array(unit.pick({ itemGroupId: true }));
  for (const observation of observations) {
    const { locationId, id } = observation;
    const lines = groupIds.safeParse(observation.lines).data, pools = groupIds.safeParse(observation.pools).data;
    if (!pools || new Set(pools.map(p => p.itemGroupId)).size !== pools.length) throw invalid();
    // 早期即时查询只留 items（包含备选）。不能把备选计为主动需求，仍可核库存池。
    for (const group of new Set([...(lines ?? []), ...pools].map(p => p.itemGroupId))) obtain(locationId, group).instantSearches++;
    bySearch.set(id, pools.map(pool => { const row = obtain(locationId, pool.itemGroupId); row.instantShortages++; return row; }));
  }
  const observed = new Map(chosen.map(item => [item.quoteId, item.observationId]));
  for (const trade of trades) {
    const linked = trade.intentId ? byIntent.get(trade.intentId)?.flatMap(({ row, first }) =>
      trade.plan.sameQueue && first <= trade.plan.observedAt ? [row] : []) : bySearch.get(observed.get(trade.quoteId)!);
    if (!linked) throw invalid();
    for (const row of linked) {
      // 旧修订的报价不能凭同一意向号串到后一次改清单的缺件上。
      if (row.locationId !== trade.plan.originalLocationId) continue;
      row.affectedQuoteIds.push(trade.quoteId);
      if (!trade.orderId) continue;
      row.affectedOrders++;
      row[trade.kind]++;
      const { changes, splitLineIds } = trade.plan;
      for (const change of changes) row.adopted[change]++;
      if (changes.length > 1) row.adopted.combined++;
      if (splitLineIds?.length) row.adopted.split++;
      else if (splitLineIds === null && trade.kind === "substitute") row.adopted.splitUnknown++;
      if (trade.source === "instant") row.instantOrders++; else row.intentOrders++;
      if (trade.cancelled) row.cancelledOrders++;
      if (trade.attributedCash !== null) row.cashOrders++;
    }
  }
  for (const row of rows.values()) row.conversionRate = row.registered ? row.converted / row.registered : null;
  return [...rows.values()].sort((a,b) => b.waitingIntentIds.length - a.waitingIntentIds.length
    || b.affectedIntentIds.length - a.affectedIntentIds.length || b.instantShortages - a.instantShortages
    || a.locationId.localeCompare(b.locationId) || a.itemGroupId.localeCompare(b.itemGroupId));
}
