/** 只取已确认的原批次份额。冻结计租切片用来定位分配，出租时间仍要与实际交接逐份相符。 */
import { ForbiddenException, NotFoundException } from "@nestjs/common";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction as Tx } from "./core-fact-storage";
import type { OperatingLot } from "./operating-lots";
import type { UtilizationHistory } from "./asset-utilization-history";
import type { UtilizationSourceScope } from "./postgres-asset-utilization-possession";
import { decodePossessionJson } from "./postgres-asset-possession";
import { confirmedRentSchema, LOT_RENT_METHOD, type LotRentPreview } from "./order-rent-confirmation";
import { quantityRentInventory, type LotRentInventory } from "./order-lot-rent-inventory";
import { postgresUtc } from "./postgres-utc";
import { UtilizationReadLimit, type UtilizationRead } from "./postgres-asset-utilization-batch";
import { originalAssetTime } from "./postgres-asset-control-time";
import { accountingFactRevision, type AccountingFactObserver } from "./asset-accounting-fact-version";

type Slice = LotRentPreview["assets"][number]["slices"][number];
export type LotPortion = Pick<Slice, "quantity" | "pickupBatchId" | "returnId" | "returnKind"> & {
  orderId: string; orderLineId: string; assigned: number; lineQuantity: number; pickup: number; returned: number; recorded: number;
};
export interface LotPossessionMapping {
  portions: ReadonlyMap<string, LotPortion>;
  from: number;
  until: number;
}

const limit = 10000;
const overflow = () => new UtilizationReadLimit("经营批次的原交接");
export type LotRead = { lot: OperatingLot; history: UtilizationHistory; until: number; read?: UtilizationRead };
type RentKey = { orderId: string; quoteLine: number; lotIds: string[]; views: number[] };
type FrozenRent = Pick<RentKey, "orderId" | "quoteLine"> & { originalLineId: string | null; line: unknown;
  requestLines: unknown; inventoryBasis: unknown; body: unknown; basisVersion?: string };
export type LotSourceReader = (id: string) => Promise<OperatingLot>;
export type LotSourceBatchReader = (ids: readonly string[]) => Promise<OperatingLot[]>;

// 一次真实归还可以按量归到多个批次。各份必须指向相同的交接，原分配数量只核对一次。
function allocationTotals(shares: LotRentPreview["assets"]) {
  const totals = new Map<string, { source: Slice; assigned: number; conflict: boolean }>();
  let quantity = 0;
  for (const share of shares) for (const slice of share.slices) {
    quantity += slice.quantity;
    const existing = totals.get(slice.allocationId);
    if (!existing) {
      totals.set(slice.allocationId, { source: slice, assigned: slice.quantity, conflict: false });
      continue;
    }
    const { source } = existing;
    if (source.pickupBatchId !== slice.pickupBatchId || source.returnKind !== slice.returnKind || source.returnId !== slice.returnId
      || Date.parse(source.pickedUpAt) !== Date.parse(slice.pickedUpAt) || Date.parse(source.returnedAt) !== Date.parse(slice.returnedAt)) {
      existing.conflict = true;
    } else existing.assigned += slice.quantity;
  }
  return { totals, quantity };
}

// 同一批原确认共享相邻批次。批量读口拒绝整组时只拆分定位受限项，不能把拒绝传播给无关的原交接。
async function readCompanions(ids: string[], sources: Map<string, OperatingLot | null>,
  readLot: LotSourceReader, readLots?: LotSourceBatchReader) {
  if (sources.size + ids.length > limit) throw overflow();
  async function load(batch: string[]): Promise<void> {
    try {
      const rows = readLots ? await readLots(batch) : [await readLot(batch[0])];
      const byId = new Map(rows.map(lot => [lot.id, lot]));
      for (const id of batch) sources.set(id, byId.get(id) ?? null);
    } catch (error) {
      if (!(error instanceof ForbiddenException || error instanceof NotFoundException)) throw error;
      if (batch.length === 1) {
        sources.set(batch[0], null);
        return;
      }
      const middle = Math.floor(batch.length / 2);
      await load(batch.slice(0, middle));
      await load(batch.slice(middle));
    }
  }
  const size = readLots ? 100 : 1;
  for (let offset = 0; offset < ids.length; offset += size) await load(ids.slice(offset, offset + size));
}

// 一条归属涉及多个批次时，共同份额也要过原批次及本人范围。拆并后原修订仍可核对。
function lotSourceIssue(shares: LotRentPreview["assets"], recorded: number, lot: OperatingLot,
  sources: ReadonlyMap<string, OperatingLot | null>, inventory: LotRentInventory | null) {
  if (!inventory) return "source_conflict";
  const pools = new Map(inventory.pools.map(pool => [pool.itemGroupId, pool]));
  const quantities = new Map<string, number>();
  for (const part of shares) {
    const source = sources.get(part.lotId);
    if (!source) return "scope_limited";
    // 查询窗可截短占有，实际份额却不能跨过原批次拆并时点。
    const end = source.effectiveTo ? Date.parse(source.effectiveTo) : Infinity;
    if (source.tenantId !== lot.tenantId || source.workspaceId !== lot.workspaceId || source.currency !== lot.currency
      || source.id !== part.lotId || source.revision < part.lotRevision
      || source.locationId !== lot.locationId || pools.get(source.itemGroupId)?.unit !== source.unit
      || recorded < Date.parse(source.recordedAt) || part.lotRevision === 2 && recorded < end
      || part.slices.some(slice => Date.parse(slice.pickedUpAt) < Date.parse(source.effectiveFrom)
        || Date.parse(slice.returnedAt) > Math.min(recorded, end))) return "source_conflict";
    const quantity = part.slices.reduce((sum, slice) => sum + slice.quantity, 0);
    quantities.set(source.itemGroupId, (quantities.get(source.itemGroupId) ?? 0) + quantity);
  }
  if (quantities.size !== pools.size || inventory.pools.some(pool => quantities.get(pool.itemGroupId) !== pool.quantity))
    return "source_conflict";
}

/** 一批不同库存池共享确认行索引。每条原费用行单独核型号、地点、币种和冻结单位，不能借用相邻行。 */
export async function readLotMappings(tx: Tx, scope: UtilizationSourceScope, reads: LotRead[], readLot: LotSourceReader, readLots?: LotSourceBatchReader,
  observe?: AccountingFactObserver) {
  const { tenantId, workspaceId, locations } = scope;
  const { asOf } = reads[0].history;
  const targets = new Map(reads.map(read => [read.lot.id, { ...read, seen: new Set<string>(),
    portions: new Map<string, LotPortion>(), from: Date.parse(read.lot.effectiveFrom) }]));
  // 只有原订单受限且合读多期才按请求号分派。仍按原费用行聚合，一笔跨月领取只核一次份额。
  const scoped = locations !== undefined || Object.keys(scope.orders).length > 0;
  const owners = new Map<number, { read: UtilizationRead; startAt: string; endAt: string }>();
  const windows = reads.flatMap(item => {
    const { lot, history, until, read } = item;
    if (!scoped || !read || read.periods.length === 1) return [sql`(${lot.id}::text,
      ${postgresUtc(new Date(history.start))},${postgresUtc(new Date(until))},NULL::int)`];
    const owner = { read, startAt: lot.effectiveFrom, endAt: new Date(until).toISOString() };
    const from = Date.parse(lot.effectiveFrom);
    return read.periods.flatMap(({ index, start, end }) => {
      if (end <= from || start >= until) return [];
      owners.set(index, owner);
      return [sql`(${lot.id}::text,${postgresUtc(new Date(start))},${postgresUtc(new Date(Math.min(until, end)))},${index}::int)`];
    });
  });
  if (!windows.length) return targets;
  const matches = await tx.$queryRaw<RentKey[]>(sql`WITH requested(id,lo,hi,idx) AS (VALUES ${join(windows)})
    SELECT r."orderId",r."quoteLine",array_agg(DISTINCT w.id ORDER BY w.id) AS "lotIds",
      coalesce(array_agg(DISTINCT w.idx) FILTER (WHERE w.idx IS NOT NULL),ARRAY[]::int[]) AS views
    FROM rental_confirmed_rent r JOIN rental_orders o ON o."tenantId"=r."tenantId" AND o."workspaceId"=r."workspaceId" AND o.id=r."orderId"
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.body->'assets')='array' THEN r.body->'assets' END) AS parts(share)
    JOIN requested w ON w.id=share->>'lotId' AND o."createdAt"<w.hi
    WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId} AND r.body->>'method'=${LOT_RENT_METHOD}
      AND (${originalAssetTime(sql`r.body->>'recordedAt'`)}>${postgresUtc(new Date(asOf))}) IS NOT TRUE
      AND CASE WHEN jsonb_typeof(share->'slices')='array' AND share->'slices'<>'[]'::jsonb THEN EXISTS (
        SELECT 1 FROM jsonb_array_elements(share->'slices') AS slices(slice)
        CROSS JOIN LATERAL (SELECT ${originalAssetTime(sql`slice->>'pickedUpAt'`)} AS pickup,
          ${originalAssetTime(sql`slice->>'returnedAt'`)} AS returned) times
        WHERE (pickup<returned) IS NOT TRUE OR pickup<w.hi AND returned>w.lo
      ) ELSE true END
    GROUP BY r."orderId",r."quoteLine"
    ORDER BY r."orderId",r."quoteLine" LIMIT ${limit + 1}`);
  if (!matches.length) return targets;
  if (matches.length > limit) throw overflow();
  const orderIds = [...new Set(matches.map(row => row.orderId))];
  const orders = await tx.rentalOrder.findMany({ where: { tenantId, workspaceId, id: { in: orderIds },
    AND: [scope.orders] }, select: { id: true, quoteId: true, currency: true, fulfillmentLocationId: true, returnLocationId: true } });
  const visible = new Map(orders.filter(order => !locations || locations.includes(order.fulfillmentLocationId)
    && (!order.returnLocationId || locations.includes(order.returnLocationId))).map(order => [order.id, order]));
  const restricted = new Set<string>();
  const keys = matches.filter(row => {
    if (visible.has(row.orderId)) return true;
    for (const idx of row.views) {
      const { read, startAt, endAt } = owners.get(idx)!;
      read.limitedViews.set(idx, { startAt, endAt });
    }
    for (const id of row.lotIds) {
      restricted.add(id);
      observe?.(id, "mapping:" + JSON.stringify([row.orderId, row.quoteLine]), accountingFactRevision({ visible: false }));
    }
    return false;
  });
  for (const id of restricted) {
    const target = targets.get(id)!;
    if (!scoped || !target.read || target.read.periods.length === 1)
      target.history.gap("scope_limited", target.from, target.until);
  }
  const sources = new Map<string, OperatingLot | null>(reads.map(({ lot }) => [lot.id, lot]));
  // 一笔原确认正文上限 256 KiB。父费用只核一次，实物型号和单位来自冻结必选组成。
  // 原价单或库存快照失配时保留归集正文，仅标记本次交接的窗口。
  const batchSize = 64;
  let portionCount = 0;
  for (let offset = 0; offset < keys.length; offset += batchSize) {
    const batch = keys.slice(offset, offset + batchSize);
    const lines = batch.map(({ orderId, quoteLine }) => sql`(${orderId}::text,${quoteLine}::integer)`);
    const records = await tx.$queryRaw<FrozenRent[]>(sql`SELECT r."orderId",r."quoteLine",
      CASE WHEN jsonb_typeof(o."chargeLines")='array' AND octet_length(o."chargeLines"::text)<=1048576 THEN
        jsonb_path_query_array(o."chargeLines", '$[*] ? (@.type == "rental")')->(r."quoteLine"-1)->>'originalOrderLineId'
      END AS "originalLineId", CASE WHEN l.id IS NOT NULL AND l."cancelledQuantity"=0 THEN
        jsonb_build_object('itemGroupId',l."itemGroupId",'inventoryMode',l."inventoryMode",'quantity',l.quantity) END AS line,
      CASE WHEN octet_length(q.request::text)<=262144 THEN q.request->'lines' END AS "requestLines",
      CASE WHEN octet_length(q."inventoryBasis"::text)<=262144 THEN q."inventoryBasis" END AS "inventoryBasis",
      CASE WHEN octet_length(r.body::text)<=262144 THEN r.body END AS body
      ${observe ? sql`,encode(sha256(convert_to(jsonb_build_object('line',to_jsonb(l),
        'inventory',q."inventoryBasis",'request',q.request)::text,'UTF8')),'hex') AS "basisVersion"` : sql``}
      FROM (VALUES ${join(lines)}) AS requested("orderId","quoteLine")
      JOIN rental_confirmed_rent r ON r."orderId"=requested."orderId" AND r."quoteLine"=requested."quoteLine"
      JOIN rental_orders o ON o."tenantId"=r."tenantId" AND o."workspaceId"=r."workspaceId" AND o.id=r."orderId"
      LEFT JOIN rental_order_lines l ON l."orderId"=o.id AND l.id=r.body->>'orderLineId'
      LEFT JOIN rental_quotes q ON q.id=o."quoteId" AND q."tenantId"=o."tenantId" AND q."workspaceId"=o."workspaceId"
      WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId}
      ORDER BY r."orderId",r."quoteLine"`);
    const recordsByKey = new Map(records.map(row => [JSON.stringify([row.orderId, row.quoteLine]), row]));
    const missing = new Set<string>();
    const confirmed = batch.flatMap(key => {
      const row = recordsByKey.get(JSON.stringify([key.orderId, key.quoteLine]));
      const record = row && confirmedRentSchema.safeParse(decodePossessionJson(row.body)).data;
      const order = visible.get(key.orderId);
      const pool = targets.get(key.lotIds[0])!.lot;
      if (!row || !order || record?.method !== LOT_RENT_METHOD || record.orderId !== order.id || record.quoteLine !== key.quoteLine
        || record.quoteId !== order.quoteId || record.currency !== order.currency || record.currency !== pool.currency) {
        for (const id of key.lotIds) {
          observe?.(id, "mapping:" + JSON.stringify([key.orderId, key.quoteLine]), accountingFactRevision({ row: row ?? null, verified: false }));
          const target = targets.get(id)!;
          target.history.gap("source_conflict", target.from, target.until, id);
        }
        return [];
      }
      const recorded = Date.parse(record.recordedAt);
      if (recorded > asOf) return [];
      const relevant = record.assets.filter(share => {
        const target = targets.get(share.lotId);
        return target && share.slices.some(slice => Date.parse(slice.pickedUpAt) < target.until
          && Date.parse(slice.returnedAt) > target.history.start);
      });
      if (!relevant.length) return [];
      const inventory = quantityRentInventory(tenantId, workspaceId, key.quoteLine, decodePossessionJson(row.line),
        decodePossessionJson(row.requestLines), decodePossessionJson(row.inventoryBasis));
      for (const { lotId } of record.assets) if (!sources.has(lotId)) missing.add(lotId);
      return [{ key, row, order, pool, record, recorded, relevant, inventory }];
    });
    await readCompanions([...missing], sources, readLot, readLots);
    for (const { key, row, order, pool, record, recorded, relevant, inventory } of confirmed) {
      const { totals, quantity } = allocationTotals(record.assets);
      const issue = lotSourceIssue(record.assets, recorded, pool, sources, inventory);
      if (observe) {
        const companions = [...new Set(record.assets.map(part => part.lotId))].sort()
          .map(id => ({ id, source: sources.get(id) ?? null }));
        const revision = accountingFactRevision({ row, issue: issue ?? null, companions });
        for (const id of key.lotIds) observe(id, "mapping:" + JSON.stringify([key.orderId, key.quoteLine]), revision);
      }
      for (const share of relevant) {
        const { lot, from, until, history, seen, portions } = targets.get(share.lotId)!;
        if (issue || !inventory || record.orderLineId !== row.originalLineId || quantity !== inventory.quantity) {
          for (const slice of share.slices) history.gap(issue ?? "source_conflict",
            Math.max(from, Date.parse(slice.pickedUpAt)), Math.min(until, Date.parse(slice.returnedAt)), lot.id);
          continue;
        }
        for (const slice of share.slices) {
          const { allocationId, quantity, pickupBatchId, returnKind, returnId } = slice;
          const pickup = Date.parse(slice.pickedUpAt), returned = Date.parse(slice.returnedAt);
          if (returned <= history.start || pickup >= until) continue;
          const total = totals.get(allocationId);
          const duplicate = seen.has(allocationId);
          seen.add(allocationId);
          if (++portionCount > limit) throw overflow();
          if (duplicate || !total || total.conflict) {
            const previous = portions.get(allocationId);
            if (previous) history.gap("source_conflict", previous.pickup, Math.min(previous.returned, until), lot.id);
            portions.delete(allocationId);
            history.gap("source_conflict", Math.max(from, pickup), Math.min(returned, until), lot.id);
            continue;
          }
          portions.set(allocationId, { orderId: order.id, orderLineId: record.orderLineId, assigned: total.assigned,
            lineQuantity: inventory.pools.find(part => part.itemGroupId === lot.itemGroupId)!.quantity,
            quantity, pickupBatchId, returnKind, returnId, pickup, returned, recorded });
        }
      }
    }
  }
  return targets;
}
