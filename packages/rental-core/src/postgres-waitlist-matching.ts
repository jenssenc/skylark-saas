/** 候补在原库存事务内核对连续租期和未释放份额。周转和交接只解释占用，原预占峰值仍须独立满足。 */
import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { ACTIVE_ASSIGNMENTS, allocationConflict, type AssignmentOccupancy } from "./allocation-policy";
import { assetValidityError } from "./asset-validity";
import { RentalAssetStatus, type RentalAsset, type RentalItemGroup, type RentalOrder, type RentalRuleConfig } from "./contracts";
import { readRentalCategoryCode } from "./category-identity";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import { bufferedRentalPeriod, reservedRentalPeriod } from "./occupancy";
import { outgoingDispatchForOrder, readReservationLoads, type SupplyReservation } from "./postgres-dispatch-occupancy";
import { postgresUtc } from "./postgres-utc";
import { cleaningNamespace } from "./work-order-cleaning";
import { verifyCleaningStockReleases } from "./postgres-work-order-cleaning";
import { preventivePoolHolds } from "./postgres-preventive-lot";
import type { readAssetControlReservations } from "./postgres-asset-control-read";
import type { WaitlistEquipmentReview } from "./waitlist-matching-compatibility";

export type WaitlistWindow = Pick<RentalOrder, "startAt" | "endAt" | "ruleSnapshot" | "fulfillmentLocationId" | "returnLocationId">
  & { categoryCode: string; timeZone: string; reviewEquipment?: WaitlistEquipmentReview;
    fulfillmentMode?: RentalOrder["fulfillmentMode"]; blockedAssets?: ReadonlySet<string> };
export type WaitlistStockRead = WaitlistWindow & { additional?: WaitlistWindow[]; consumableIds?: string[]; stockIds?: string[] };
export type WaitlistHold = { locationId: string; turnaround: boolean; partialCleaning: boolean };
export type WaitlistAssetHold = "turnaround" | "restricted" | "missingAssignment";
type Asset = Pick<RentalAsset, "id" | "itemGroupId" | "locationId" | "status">;
type Assignment = {
  id: string; assetId: string; orderId: string; status: string; locationId: string | null; returnLocationId: string;
  reservationId: string | null; remaining: number | null;
  startAt: Date | null; endAt: Date | null; fulfilled: boolean; fulfillmentMode: string; rule: RentalRuleConfig;
};

/** 复核硬条件实际消费的目录版本。仅在本次原库存事务内复用已读行，原报价和当前权限仍逐份核。 */
export function waitlistMatchingCatalog(tenantId: string, workspaceId: string, groups: ReadonlyMap<string, RentalItemGroup>) {
  type Group = Pick<RentalItemGroup, "id" | "tenantId" | "categoryCode" | "inventoryMode" | "unit" | "status" | "attributes" | "updatedAt">
    & { bundleComponents: Array<Pick<RentalItemGroup["bundleComponents"][number],
      "itemGroupId" | "quantity" | "optional" | "substitutionGroup">> };
  const projection = (group: Group) => {
    if (!group.attributes || typeof group.attributes !== "object" || Array.isArray(group.attributes)
      || !Array.isArray(group.bundleComponents)) throw new ServiceUnavailableException("候补匹配的型号属性或组成无法核实");
    const { __itemGroupMedia, ...attributes } = group.attributes;
    return { id: group.id, tenantId: group.tenantId, categoryCode: readRentalCategoryCode(group.categoryCode),
      inventoryMode: group.inventoryMode.toLowerCase(), unit: group.unit, status: group.status, attributes, updatedAt: group.updatedAt,
      bundleComponents: group.bundleComponents.map(part => ({ itemGroupId: part.itemGroupId, quantity: part.quantity,
        optional: Boolean(part.optional), substitutionGroup: part.substitutionGroup ?? null }))
        .sort((a, b) => a.itemGroupId < b.itemGroupId ? -1 : a.itemGroupId > b.itemGroupId ? 1 : 0) };
  };
  const hashes = new Map<string, string>();
  const observed = new WeakMap<object, Map<string, string>>();
  return async (tx: Pick<RentalCoreFactTransaction, "$queryRaw">, required: readonly string[]) => {
    if (!required.length || new Set(required).size !== required.length)
      throw new ServiceUnavailableException("候补匹配目录复核范围无效");
    const current = observed.get(tx) ?? new Map<string, string>();
    const pending: string[] = [];
    for (const id of required) {
      if (!hashes.has(id)) {
        const group = groups.get(id);
        if (!group || group.tenantId !== tenantId) throw new ConflictException("候补匹配的原型号已变化");
        hashes.set(id, requestFingerprint(projection(group)));
      }
      const prior = current.get(id);
      if (prior === undefined) pending.push(id);
      else if (prior !== hashes.get(id)) throw new ConflictException("候补匹配的型号规格已变化，请重新查货");
    }
    // 替代方案及原套装来源可以超过单份报价的型号数。分批读全原依据，不能截掉原型号或其备选件。
    for (let offset = 0; offset < pending.length; offset += 100) {
      const batch = pending.slice(offset, offset + 100);
      const rows = await tx.$queryRaw<Array<Omit<Group, "updatedAt"> & { updatedAt: Date }>>(sql`
        SELECT g.id,g."tenantId",g."categoryCode",g."inventoryMode",g.unit,g.status,
          g.attributes-'__itemGroupMedia' AS attributes,g."updatedAt",
          coalesce(jsonb_agg(jsonb_build_object('itemGroupId',c."componentItemGroupId",'quantity',c.quantity,
            'optional',c.optional,'substitutionGroup',c."substitutionGroup")) FILTER (WHERE c.id IS NOT NULL),'[]'::jsonb) AS "bundleComponents"
        FROM rental_item_groups g LEFT JOIN rental_bundle_components c ON c."bundleItemGroupId"=g.id
        WHERE g."tenantId"=${tenantId} AND g."workspaceId"=${workspaceId}
          AND g.id IN (${join(batch)}) GROUP BY g.id ORDER BY g.id`);
      if (rows.length !== batch.length || new Set(rows.map(row => row.id)).size !== rows.length)
        throw new ConflictException("候补匹配的原型号来源已变化");
      for (const row of rows) {
        const hash = requestFingerprint(projection({ ...row, updatedAt: row.updatedAt.toISOString() }));
        if (hash !== hashes.get(row.id)) throw new ConflictException("候补匹配的型号规格已变化，请重新查货");
        current.set(row.id, hash);
      }
    }
    observed.set(tx, current);
  };
}

// 原预占和单件前后单只消费这两项冻结分钟数。历史未填写沿原规则按零，坏值不能吞掉占用。
const occupancyRule = sql`jsonb_build_object('fulfillment',jsonb_build_object(
  'pickupBufferMinutes',o."ruleSnapshot"#>'{fulfillment,pickupBufferMinutes}',
  'returnBufferMinutes',o."ruleSnapshot"#>'{fulfillment,returnBufferMinutes}'))`;

function checkBuffers(rule: RentalRuleConfig) {
  const { pickupBufferMinutes, returnBufferMinutes } = rule.fulfillment;
  for (const minutes of [pickupBufferMinutes, returnBufferMinutes]) {
    if (minutes != null && (!Number.isSafeInteger(minutes) || minutes < 0 || minutes > 43200))
      throw new ServiceUnavailableException("候补原预占的取还缓冲无效");
  }
}

/** 对外只说明查货依据待核，不透出其他订单、工单、流水或经办人。 */
export class WaitlistCleaningUnverified extends ServiceUnavailableException {
  constructor() { super("部分库存的清洁验收或实际恢复依据待核实"); }
}

type StockGap = "balance" | "isolation" | "cleaning" | "preventive";

/** 清洁与养护均由原读口整批验收据。只有配货逐池诊断才拆开失败批，整单查货直接保留原拒绝。 */
async function verifyStockPools(ids: string[], cause: StockGap, gaps: Map<string, StockGap>,
  byPool: boolean, read: (groups: string[]) => Promise<void>): Promise<void> {
  if (!ids.length) return;
  try {
    await read(ids);
  } catch (error) {
    if (!(error instanceof ServiceUnavailableException)) throw error;
    if (byPool && ids.length > 1) {
      const middle = Math.floor(ids.length / 2);
      await verifyStockPools(ids.slice(0, middle), cause, gaps, byPool, read);
      await verifyStockPools(ids.slice(middle), cause, gaps, byPool, read);
      if (ids.some(id => gaps.has(id))) return;
      // 组合存在矛盾而分开后无法定位时，不能将两侧都当成可放行。
    }
    for (const id of ids) gaps.set(id, cause);
  }
}

/** 原读口逐修订核验收、已释放和两项余量，校验原请求指纹、实际入账时刻和最终处置状态。 */
async function verifyCleaningReleases(tx: RentalCoreFactTransaction, tenantId: string, workspaceId: string,
  locationId: string, pools: readonly { itemGroupId: string; cleaningIds: string[] }[], gaps: Map<string, StockGap>, byPool: boolean) {
  const scope = { tenantId, workspaceId };
  const expected = new Map<string, string>();
  for (const pool of pools) for (const id of pool.cleaningIds) {
    if (!id || expected.has(id)) throw new WaitlistCleaningUnverified();
    expected.set(id, pool.itemGroupId);
  }
  const entries = [...expected];
  for (let offset = 0; offset < entries.length; offset += 200) {
    const batch = entries.slice(offset, offset + 200);
    const pending = [...new Set(batch.map(([, group]) => group))].filter(id => !gaps.has(id));
    await verifyStockPools(pending, "cleaning", gaps, byPool, async groups => {
      const selected = new Set(groups);
      const releases = new Map(batch.filter(([, group]) => selected.has(group)));
      await verifyCleaningStockReleases(tx, scope, locationId, releases);
    });
  }
}

/** 余额已扣隔离。只核本池未结处置和最近一次分批释放的原件，不把验收数或恢复数再次加进库存。 */
export async function readStockBalanceEvidence(tx: RentalCoreFactTransaction,
  tenantId: string, workspaceId: string, locationId: string, ids: string[], at: Date, mode: "pools" | "order" = "pools") {
  const gaps = new Map<string, StockGap>();
  if (!ids.length) return { balances: [], gaps };
  const groups = [...new Set(ids)];
  type Balance = WaitlistHold & { tenantId: string; workspaceId: string; itemGroupId: string;
    onHandQuantity: number; maintenanceQuantity: number; verified: boolean; cleaningIds: string[]; traced: boolean; returnHeld: bigint };
  type MissingBalance = { itemGroupId: string; onHandQuantity: null };
  const rows = await tx.$queryRaw<(Balance | MissingBalance)[]>(sql`
    WITH pools AS (
      SELECT ${tenantId}::text AS "tenantId",${workspaceId}::text AS "workspaceId",${locationId}::text AS "locationId",
        unnest(ARRAY[${join(groups)}]::text[]) AS "itemGroupId"
    ), active AS (
      SELECT d.id,d."itemGroupId",d.quantity,d."restoredQuantity",d."receivedAt",d."bufferUntil",d."restoredAt"
      FROM pools p JOIN rental_stock_dispositions d USING ("tenantId","workspaceId","locationId","itemGroupId")
      WHERE d."assetId" IS NULL AND d.status IN ('blocked','buffered')
    ), held AS (
      SELECT "itemGroupId",sum(quantity::bigint-"restoredQuantity") AS remaining,
        bool_or("bufferUntil">${postgresUtc(at)}) AS turnaround, bool_or("restoredQuantity">0) AS "partialCleaning",
        bool_and("receivedAt"<=${postgresUtc(at)} AND "bufferUntil">="receivedAt" AND "restoredAt" IS NULL
          AND "restoredQuantity">=0 AND "restoredQuantity"<quantity) AS valid
      FROM active GROUP BY "itemGroupId"
    ), targets AS (
      SELECT a."itemGroupId",a.id FROM active a WHERE a."restoredQuantity">0 OR EXISTS (
        SELECT 1 FROM rental_stock_ledger_entries l WHERE l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId}
          AND l."sourceDispositionId"=a.id AND l."operationType"='maintenance_release')
      UNION
      -- 处置恢复后已不在隔离集合。两端分别取证，兼顾末笔流水缺失和流水找不到原处置，保留同刻全部来源。
      SELECT b."itemGroupId",closed.id FROM pools b CROSS JOIN LATERAL (
        SELECT d.id FROM rental_stock_dispositions d
        WHERE d."tenantId"=b."tenantId" AND d."workspaceId"=b."workspaceId" AND d."locationId"=b."locationId"
          AND d."itemGroupId"=b."itemGroupId" AND d."assetId" IS NULL AND d.status='restored' AND d.quantity>1
          AND EXISTS (SELECT 1 FROM rental_work_orders w WHERE w."workspaceId"=d."workspaceId"
            AND w."tenantId"=d."tenantId" AND w."dispositionId"=d.id AND w.type='cleaning')
        ORDER BY d."restoredAt" DESC NULLS FIRST FETCH FIRST 1 ROW WITH TIES
      ) closed
      UNION
      SELECT b."itemGroupId",last_release."sourceDispositionId" FROM pools b CROSS JOIN LATERAL (
        SELECT l."sourceDispositionId" FROM rental_stock_ledger_entries l
        WHERE l."tenantId"=b."tenantId" AND l."workspaceId"=b."workspaceId" AND l."locationId"=b."locationId"
          AND l."itemGroupId"=b."itemGroupId" AND l."operationType"='maintenance_release'
          AND NOT starts_with(l."idempotencyKey",'preventive:')
          AND l."idempotencyKey" IS DISTINCT FROM ('disposition:' || l."sourceDispositionId" || ':maintenance-release')
        ORDER BY l."createdAt" DESC FETCH FIRST 1 ROW WITH TIES
      ) last_release
    ), releases AS (
      SELECT t."itemGroupId",t.id,d."restoredQuantity",l."maintenanceDelta",l."maintenanceQuantity",
        l."onHandBefore",lag(l."onHandAfter") OVER pool AS prior_hand,lag(l."maintenanceQuantity") OVER pool AS prior_held,
        lag(l."maintenanceQuantity") OVER (PARTITION BY t.id,l."createdAt" ORDER BY c.response#>'{receipt,revision}') AS prior_revision_held,
        l."idempotencyKey"=('disposition:' || d.id || ':maintenance-release') AS whole,
        (d."bufferUntil">=d."receivedAt" AND d."restoredQuantity" BETWEEN 1 AND d.quantity
          AND (d.status IN ('blocked','buffered','written_off') AND d."restoredQuantity"<d.quantity
            OR d.status='restored' AND d."restoredQuantity"=d.quantity AND d."restoredAt" BETWEEN d."bufferUntil" AND ${postgresUtc(at)})
          AND l."locationId"=d."locationId" AND l."itemGroupId"=d."itemGroupId" AND l."sourceOrderId"=d."orderId"
          AND l."sourceInspectionId" IS NOT DISTINCT FROM d."inspectionId" AND l."batchNo"=d."returnBatchKey"
          AND l."entryKind"='single' AND l."quantityDelta"=0 AND l."maintenanceDelta"<0 AND l."onHandBefore"=l."onHandAfter"
          AND l."maintenanceQuantity">=0 AND l."maintenanceQuantity"::bigint-l."maintenanceDelta"<=l."onHandBefore"
          AND CASE WHEN l."idempotencyKey"=('disposition:' || d.id || ':maintenance-release') THEN
            -- 旧整批恢复按处置实办时刻核对，旧流水可能取事务起点，且不得与分批原件混用。
            d.status='restored' AND -l."maintenanceDelta"::bigint=d.quantity AND d."restoredBy"=l.operator
            AND NOT EXISTS (SELECT 1 FROM rental_order_idempotency_records r WHERE r."tenantId"=d."tenantId"
              AND r."workspaceId"=d."workspaceId" AND r."orderId"=d."orderId" AND r.action=${cleaningNamespace}
              AND r.response#>>'{request,source,dispositionId}'=d.id AND r.response#>>'{receipt,status}'='committed')
          ELSE c.id IS NOT NULL AND jsonb_typeof(c.response#>'{receipt,revision}')='number'
            AND l."createdAt" BETWEEN d."bufferUntil" AND ${postgresUtc(at)}
            AND l."idempotencyKey"=('disposition:' || d.id || ':maintenance-release:' || l."operationId") END) IS TRUE AS valid
      FROM targets t LEFT JOIN rental_stock_dispositions d ON d.id=t.id AND d."tenantId"=${tenantId}
        AND d."workspaceId"=${workspaceId} AND d."locationId"=${locationId} AND d."itemGroupId"=t."itemGroupId" AND d."assetId" IS NULL
      LEFT JOIN rental_stock_ledger_entries l ON l."tenantId"=d."tenantId" AND l."workspaceId"=d."workspaceId"
        AND l."sourceDispositionId"=d.id AND l."operationType"='maintenance_release'
      LEFT JOIN rental_order_idempotency_records c ON c."tenantId"=d."tenantId" AND c."workspaceId"=d."workspaceId"
        AND c."orderId"=d."orderId" AND c.action=${cleaningNamespace} AND c."idempotencyKey"=l."operationId" AND c.status='succeeded'
        AND c.response#>>'{receipt,status}'='committed' AND c.response#>>'{receipt,action}'='restore'
        AND c.response#>>'{receipt,stockLedgerEntryId}'=l.id
      WINDOW pool AS (PARTITION BY t."itemGroupId",l."createdAt" ORDER BY l."maintenanceQuantity" DESC)
    ), reconciled AS (
      SELECT "itemGroupId",id,bool_or(whole) AS whole,
        -- 同刻先核同池前后像能否唯一相接，再核同处置的释放顺序与工单修订一致。
        bool_and(valid AND (prior_held IS NULL OR (prior_hand="onHandBefore" AND prior_held="maintenanceQuantity"::bigint-"maintenanceDelta"))
          AND (prior_revision_held IS NULL OR prior_revision_held>"maintenanceQuantity"))
          AND sum(-"maintenanceDelta"::bigint)="restoredQuantity" AS valid
      FROM releases GROUP BY "itemGroupId",id,"restoredQuantity"
    ), proofs AS (
      SELECT "itemGroupId",bool_and(valid IS TRUE) AS traced,array_agg(id) FILTER (WHERE NOT whole) AS ids
      FROM reconciled GROUP BY "itemGroupId"
    )
    SELECT q.*,b."onHandQuantity",b."maintenanceQuantity",coalesce(h.remaining,0)::bigint AS "returnHeld",
      coalesce(h.turnaround,false) AS turnaround,coalesce(h."partialCleaning",false) AS "partialCleaning",
      (b."itemGroupId" IS NOT NULL AND b."maintenanceQuantity" BETWEEN 0 AND b."onHandQuantity"
        AND (h."itemGroupId" IS NULL OR h.valid AND h.remaining<=b."maintenanceQuantity")) AS verified,
      coalesce(p.ids,ARRAY[]::text[]) AS "cleaningIds",coalesce(p.traced,true) AS traced
    FROM pools q LEFT JOIN rental_stock_balances b USING ("tenantId","workspaceId","locationId","itemGroupId")
    LEFT JOIN held h ON h."itemGroupId"=q."itemGroupId"
    LEFT JOIN proofs p ON p."itemGroupId"=q."itemGroupId"
    -- 从未建账的池沿原规则处理。已有流水或仍在占用的数量池缺余额时，不能把在途份额解释成零库存。
    WHERE b.id IS NOT NULL OR h."itemGroupId" IS NOT NULL OR p."itemGroupId" IS NOT NULL OR EXISTS (
      SELECT 1 FROM rental_item_groups g
      WHERE g.id=q."itemGroupId" AND g."tenantId"=q."tenantId" AND g."workspaceId"=q."workspaceId"
        AND g."inventoryMode" IN ('quantity','consumable') AND (
          EXISTS (SELECT 1 FROM rental_stock_ledger_entries l
            WHERE l."tenantId"=q."tenantId" AND l."workspaceId"=q."workspaceId"
              AND l."itemGroupId"=q."itemGroupId" AND l."locationId"=q."locationId")
          OR EXISTS (SELECT 1 FROM rental_reservations r
            WHERE r."tenantId"=q."tenantId" AND r."workspaceId"=q."workspaceId"
              AND r."itemGroupId"=q."itemGroupId" AND r."locationId"=q."locationId" AND r.quantity>r."releasedQuantity"
              AND (r.status IN ('confirmed','fulfilled') OR r.status='soft' AND (r."expiresAt" IS NULL OR r."expiresAt">=${postgresUtc(at)})))
        )
    )`);
  const pools = new Map<string, Balance>();
  for (const row of rows) {
    if (row.onHandQuantity === null) gaps.set(row.itemGroupId, "balance");
    else if (!row.verified) gaps.set(row.itemGroupId, "isolation");
    else if (!row.traced) gaps.set(row.itemGroupId, "cleaning");
    else pools.set(row.itemGroupId, row);
  }
  const byPool = mode === "pools";
  await verifyStockPools(groups.filter(id => !gaps.has(id)), "preventive", gaps, byPool, async batch => {
    const preventive = await preventivePoolHolds(tx, { tenantId, workspaceId }, locationId, batch, true);
    for (const [id, quantity] of preventive) {
      const pool = pools.get(id);
      if (!pool || quantity + Number(pool.returnHeld) > pool.maintenanceQuantity) gaps.set(id, "preventive");
    }
  });
  const checked = [...pools.values()].filter(row => !gaps.has(row.itemGroupId));
  await verifyCleaningReleases(tx, tenantId, workspaceId, locationId, checked, gaps, byPool);
  const balances = checked.filter(row => !gaps.has(row.itemGroupId)).map(({ cleaningIds, traced, returnHeld, ...balance }) => balance);
  return { balances, gaps };
}

/** 整单查货、容量观察与装车须全部可核。配货扫描另按同一份证据逐池列出待核和已证缺量。 */
export async function readWaitlistBalances(tx: RentalCoreFactTransaction,
  tenantId: string, workspaceId: string, locationId: string, ids: string[], at: Date) {
  const { balances, gaps } = await readStockBalanceEvidence(tx, tenantId, workspaceId, locationId, ids, at, "order");
  if (gaps.size) {
    const reasons = new Set(gaps.values());
    if (reasons.has("balance")) throw new ServiceUnavailableException("库存原余额缺失，请核对同一地点和型号的库存依据");
    if (reasons.has("isolation")) throw new ServiceUnavailableException("隔离库存与未恢复的归还处置不一致");
    if (reasons.has("cleaning")) throw new WaitlistCleaningUnverified();
    throw new ServiceUnavailableException("养护与归还的原隔离份额无法核对");
  }
  return balances;
}

// 原归还也把有换货号的旧锁定件视为已交接。只有预留、尚未交接的后单不能证明当前在租。
const pickedUp = sql`(a.status='picked_up' OR a.status='locked' AND nullif(a.metadata->>'exchangeId','') IS NOT NULL)`;

/** a 是原分配，unit 是当前实物。旧分配可缺型号，仍须匹配同单同行实际组件的未释放预占。 */
function unitReservation(at: Date) {
  return sql`r."tenantId"=o."tenantId" AND r."workspaceId"=o."workspaceId" AND r."orderId"=o.id
    AND r."orderLineId"=a."orderLineId" AND r."itemGroupId"=unit."itemGroupId" AND a.quantity=1
    AND (a."itemGroupId" IS NULL OR r."itemGroupId"=a."itemGroupId")
    AND (a.metadata->>'reservationId' IS NULL OR r.id=a.metadata->>'reservationId')
    AND (a.metadata->>'locationId' IS NULL OR r."locationId"=a.metadata->>'locationId')
    AND r.quantity>r."releasedQuantity" AND r."releasedQuantity">=0 AND r."startAt"<r."endAt"
    AND (r.status IN ('confirmed','fulfilled') AND r."expiresAt" IS NULL
      OR r.status='soft' AND r."expiresAt">=${postgresUtc(at)})`;
}

/** 原限制随实物。手工标成预留或在租不产生排期，须在裁剪查询窗前核原分配。 */
export async function readWaitlistAssetHolds(tx: Pick<RentalCoreFactTransaction, "$queryRaw">,
  tenantId: string, workspaceId: string, assetIds: string[], at: Date) {
  if (!assetIds.length) return [];
  return tx.$queryRaw<Array<{ id: string; held: boolean; turnaround: boolean; missingAssignment: boolean }>>(sql`
    WITH observed AS MATERIALIZED (
      SELECT unit.id,unit.status='inspection' OR bool_or(d.id IS NOT NULL) OR EXISTS (
        SELECT 1 FROM rental_work_orders w
        WHERE w."tenantId"=unit."tenantId" AND w."workspaceId"=unit."workspaceId" AND w."assetId"=unit.id
          AND w.status IN ('pending','in_progress','pending_review')
          AND NOT EXISTS (SELECT 1 FROM rental_asset_controls c WHERE c."tenantId"=w."tenantId" AND c."workspaceId"=w."workspaceId"
            AND c."assetId"=unit.id AND c."workOrderId"=w.id AND c.status='active')) AS held,
        coalesce(bool_or(d."locationId"=unit."locationId" AND d."itemGroupId"=unit."itemGroupId"
          AND d.quantity=1 AND d."restoredQuantity"=0 AND d."receivedAt"<=${postgresUtc(at)}
          AND d."bufferUntil">${postgresUtc(at)}),false) AS turnaround,
        unit.status IN ('reserved','rented') AND NOT EXISTS (
          SELECT 1 FROM rental_allocations a JOIN rental_orders o ON o.id=a."orderId"
          JOIN rental_reservations r ON ${unitReservation(at)}
          WHERE a."assetId"=unit.id AND a.status IN (${join(ACTIVE_ASSIGNMENTS)})
            AND o."tenantId"=unit."tenantId" AND o."workspaceId"=unit."workspaceId"
            AND r."locationId"=unit."locationId" AND r."locationId"=o."fulfillmentLocationId"
            AND (r.status='fulfilled')=${pickedUp} AND (unit.status<>'rented' OR r.status='fulfilled')
        ) AS "missingAssignment"
      FROM rental_assets unit LEFT JOIN rental_stock_dispositions d
        ON d."tenantId"=unit."tenantId" AND d."workspaceId"=unit."workspaceId" AND d."assetId"=unit.id AND d.status IN ('blocked','buffered')
      WHERE unit."tenantId"=${tenantId} AND unit."workspaceId"=${workspaceId}
        AND unit.id IN (SELECT jsonb_array_elements_text(${JSON.stringify(assetIds)}::jsonb))
      GROUP BY unit.id
    ) SELECT id,held,turnaround,"missingAssignment" FROM observed WHERE held OR "missingAssignment"`);
}

// 调度传入已含装车和周转的区间，候补传入原租期和冻结缓冲，均只扩展一次。
type ReservationWindow = Pick<WaitlistWindow, "startAt" | "endAt"> & { ruleSnapshot?: RentalRuleConfig };
type ReservationBatch = ReservationWindow & { additional?: ReservationWindow[]; consumableIds?: string[] };

/** 同一取货店的一批方案共用原预占。按双方冻结缓冲筛半开区间，耗材、在租、承运和异常行留给原规则核对。 */
export async function readWaitlistReservations(tx: Pick<RentalCoreFactTransaction, "$queryRaw">,
  tenantId: string, workspaceId: string, locationId: string, groups: string[], batch: ReservationBatch, at: Date, limit: number) {
  // 同一时段换型、相邻改期只筛一次原预占。保留不连续窗口间的空档，单份报价仍用自己的冻结缓冲。
  const periods = [batch, ...batch.additional ?? []].map(row => bufferedRentalPeriod(row.startAt, row.endAt, row.ruleSnapshot))
    .sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
  const spans: typeof periods = [];
  for (const period of periods) {
    const last = spans.at(-1);
    if (!last || Date.parse(period.startAt) > Date.parse(last.endAt)) spans.push(period);
    else if (Date.parse(period.endAt) > Date.parse(last.endAt)) last.endAt = period.endAt;
  }
  const windows = join(spans.map(row => sql`(${postgresUtc(new Date(row.startAt))},${postgresUtc(new Date(row.endAt))})`));
  const consumables = batch.consumableIds ?? groups;
  type Reservation = {
    id: string; tenantId: string; workspaceId: string; locationId: string; itemGroupId: string; quantity: number; releasedQuantity: number;
    startAt: Date; endAt: Date; status: string; validExpiry: boolean;
    order: { id: string; tenantId: string; workspaceId: string; fulfillmentMode: string; ruleSnapshot: RentalRuleConfig };
  };
  // 旧行缺省缓冲为零。仅对确定可转成分钟的数字下推，避免异常原件被折成零分钟或被过滤。
  const rows = await tx.$queryRaw<Reservation[]>(sql`
    SELECT r.id,r."tenantId",r."workspaceId",r."itemGroupId",r."locationId",r.quantity,r."releasedQuantity",
      r."startAt",r."endAt",upper(r.status::text) AS status,(r.status='soft')=(r."expiresAt" IS NOT NULL) AS "validExpiry",
      jsonb_build_object('id',o.id,'tenantId',o."tenantId",'workspaceId',o."workspaceId",'fulfillmentMode',o."fulfillmentMode",
        'ruleSnapshot',${occupancyRule}) AS "order"
    FROM rental_reservations r LEFT JOIN rental_orders o ON o.id=r."orderId"
      AND o."tenantId"=r."tenantId" AND o."workspaceId"=r."workspaceId"
    CROSS JOIN LATERAL (SELECT coalesce(o."ruleSnapshot"#>>'{fulfillment,pickupBufferMinutes}','0') AS prep,
      coalesce(o."ruleSnapshot"#>>'{fulfillment,returnBufferMinutes}','0') AS turnaround) buffer
    WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId} AND r."locationId"=${locationId}
      AND r."itemGroupId" IN (${join(groups)}) AND r.status IN ('soft','confirmed','fulfilled')
      AND (r.status<>'soft' OR r."expiresAt" IS NULL OR r."expiresAt">=${postgresUtc(at)})
      AND (o.id IS NULL OR o."fulfillmentMode"='carrier_shipping' OR r.status='fulfilled'
        OR (r.status='confirmed' AND o."fulfillmentMode" IN ('delivery','onsite_delivery') AND ${outgoingDispatchForOrder})
        OR ${consumables.length ? sql`r."itemGroupId" IN (${join(consumables)})` : sql`false`}
        OR r.quantity<=0 OR r."releasedQuantity" NOT BETWEEN 0 AND r.quantity OR r."endAt"<=r."startAt"
        OR CASE WHEN buffer.prep ~ '^[0-9]{1,5}$' AND buffer.turnaround ~ '^[0-9]{1,5}$'
          THEN EXISTS (SELECT 1 FROM (VALUES ${windows}) AS w(lo,hi)
            WHERE r."startAt"<w.hi+make_interval(mins => buffer.prep::int)
              AND r."endAt">w.lo-make_interval(mins => buffer.turnaround::int))
          ELSE true END)
    ORDER BY r.id LIMIT ${limit + 1}`);
  for (const row of rows) {
    // 只有原软预占有期限。残留的旧截止不能释放已确认或已交接的实物。
    if (!row.validExpiry || !row.order.id || !(row.startAt < row.endAt))
      throw new ServiceUnavailableException("候补预占与原订单或期限不一致");
    // 快照随后会取未释放数量。坏账不能经零下限变成新的可租容量。
    if (!Number.isSafeInteger(row.quantity) || row.quantity <= 0 || !Number.isSafeInteger(row.releasedQuantity)
      || row.releasedQuantity < 0 || row.releasedQuantity > row.quantity)
      throw new ServiceUnavailableException("候补预占的原数量与释放数量不一致");
    checkBuffers(row.order.ruleSnapshot);
  }
  return rows;
}

/** 候补和装车按同一次交接分派单件与数量。当前可交付另核整份未归仓的原承运单。 */
export async function readSupplyAssignments(tx: Pick<RentalCoreFactTransaction, "$queryRaw">,
  tenantId: string, workspaceId: string, assetIds: string[], reservations: readonly SupplyReservation[], now: Date, limit: number,
  replanned?: ReadonlySet<string>) {
  // 同一件可能跨店归还后再借，须看这件的前后单，不能只读本店的订单。只取分配及原预占时窗，不投影客户资料。
  const assignments = assetIds.length ? await tx.$queryRaw<Assignment[]>(sql`
    SELECT a.id,a."assetId",a."orderId",r.id AS "reservationId",r.quantity-r."releasedQuantity" AS remaining,
      CASE WHEN ${pickedUp} THEN 'picked_up' ELSE a.status END AS status,
      r."locationId",coalesce(o."returnLocationId",o."fulfillmentLocationId") AS "returnLocationId",
      r."startAt",r."endAt",r.status='fulfilled' AS fulfilled,o."fulfillmentMode",
      ${occupancyRule} AS rule
    FROM rental_allocations a JOIN rental_orders o ON o.id=a."orderId"
    LEFT JOIN rental_assets unit ON unit.id=a."assetId" AND unit."tenantId"=o."tenantId" AND unit."workspaceId"=o."workspaceId"
    LEFT JOIN rental_reservations r ON ${unitReservation(now)}
    WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId}
      AND a."assetId" IN (${join(assetIds)}) AND a.status IN (${join(ACTIVE_ASSIGNMENTS)})
    ORDER BY a.id LIMIT ${limit + 1}`) : [];
  if (assignments.length > limit) throw new ServiceUnavailableException("单件配货超过读取上限");
  const { loads, collections, collectedAllocations } = await readReservationLoads(
    tx, tenantId, workspaceId, now, reservations, assignments, replanned);
  const occupancy = new Map<string, AssignmentOccupancy[]>();
  const assigned = new Set<string>(), byReservation = new Map<string, string[]>();
  for (const row of assignments) {
    // 同一订单的套内件和散件不能共用一台实物，也不能把同一预占的剩余份额分给更多实物。
    const key = JSON.stringify([row.orderId, row.assetId]);
    if (!row.reservationId || row.remaining === null || assigned.has(key) || !row.locationId || !row.returnLocationId
      || !row.startAt || !row.endAt || !(row.startAt < row.endAt) || row.status === "picked_up" && !row.fulfilled)
      throw new ServiceUnavailableException("单件分配缺少唯一有效的原预占");
    const ids = byReservation.get(row.reservationId) ?? [];
    if (ids.length >= row.remaining) throw new ServiceUnavailableException("单件分配超过原预占的未释放份额");
    assigned.add(key);
    ids.push(row.assetId);
    byReservation.set(row.reservationId, ids);
    checkBuffers(row.rule);
    const period = reservedRentalPeriod(row.startAt.toISOString(), row.endAt.toISOString(),
      row.fulfilled ? "FULFILLED" : "CONFIRMED", row.rule, now, collectedAllocations.get(row.id) ?? loads.get(row.orderId));
    const rows = occupancy.get(row.assetId) ?? [];
    rows.push({ ...period, assetId: row.assetId, orderId: row.orderId, status: row.fulfilled ? "picked_up" : row.status,
      locationId: row.locationId, returnLocationId: row.returnLocationId });
    occupancy.set(row.assetId, rows);
  }
  return { occupancy, loads, collections, byReservation };
}

export async function readWaitlistCapacity(tx: Pick<RentalCoreFactTransaction, "$queryRaw">,
  tenantId: string, workspaceId: string,
  batch: WaitlistStockRead, assets: Asset[], controls: Awaited<ReturnType<typeof readAssetControlReservations>>,
  reservations: readonly SupplyReservation[], now: Date, limit: number) {
  const windows = [batch, ...batch.additional ?? []];
  const { occupancy, loads, collections, byReservation } = await readSupplyAssignments(tx, tenantId, workspaceId,
    assets.map(asset => asset.id), reservations, now, limit);
  // 候补的现货裁定须排除全部已发出未实收的物品，即使未来窗口在按期归还后可排。
  const inTransit = new Set<string>();
  for (const [id, load] of loads) if (load.departed) inTransit.add(id);
  for (const control of controls) {
    const assetId = control.assetIds[0];
    const rows = occupancy.get(assetId) ?? [];
    rows.push({ assetId, orderId: "control:" + assetId, status: "asset_control", startAt: control.startAt, endAt: control.endAt });
    occupancy.set(assetId, rows);
  }
  // 同一批只读一次连续可排实物的必要属性。按各方案的归还地点、时区、实际租期复核证照和附件。
  const continuous = new Map<string, Asset[]>();
  const fields = new Set<string>(), ids = new Set<string>();
  const equipmentGroups = new Set<string>();
  const selections = windows.map(window => {
    const period = bufferedRentalPeriod(window.startAt, window.endAt, window.ruleSnapshot);
    // 可用集合还依赖逐方案的原供给裁定。禁用实物不同，不能复用另一方案的数量或配对见证。
    const key = JSON.stringify([period.startAt, period.endAt, window.fulfillmentLocationId,
      window.returnLocationId ?? window.fulfillmentLocationId, window.fulfillmentMode,
      [...window.blockedAssets ?? []].sort()]);
    let rows = continuous.get(key);
    if (!rows) {
      const request = { ...window, allocations: [] };
      // 同店、同状态且无占用时，原冲突规则的输入等价。任一有单或管控的实物仍逐件核前后衔接。
      const unassigned = new Map<RentalAssetStatus, boolean>();
      rows = assets.filter(asset => {
        if (window.blockedAssets?.has(asset.id)) return false;
        const periods = occupancy.get(asset.id);
        if (periods || asset.locationId !== window.fulfillmentLocationId)
          return !allocationConflict(request, asset, periods ?? [], now.getTime());
        const prior = unassigned.get(asset.status);
        if (prior !== undefined) return prior;
        const available = !allocationConflict(request, asset, [], now.getTime());
        unassigned.set(asset.status, available);
        return available;
      });
      continuous.set(key, rows);
    }
    const documents = window.categoryCode === "vehicle" || window.categoryCode === "construction";
    if (documents) fields.add("inspectionExpiry");
    if (window.categoryCode === "vehicle") fields.add("insuranceExpiry");
    const review = window.reviewEquipment;
    if (review) for (const group of review.required.keys()) equipmentGroups.add(group);
    for (const field of review?.assetFields ?? []) fields.add(field);
    if (documents || review?.assetFields.length) for (const asset of rows) {
      if (documents || review?.required.has(asset.itemGroupId)) ids.add(asset.id);
    }
    return { rows, capacityKey: JSON.stringify([key, window.categoryCode, window.timeZone, window.endAt]) };
  });
  const rows = ids.size ? await tx.$queryRaw<Array<{ id: string; attributes: Record<string, unknown> }>>(sql`
    SELECT a.id,jsonb_object_agg(field.code,a.attributes->field.code) AS attributes
    FROM rental_assets a CROSS JOIN unnest(ARRAY[${join([...fields])}]::text[]) field(code)
    WHERE a."tenantId"=${tenantId} AND a."workspaceId"=${workspaceId} AND a."locationId"=${batch.fulfillmentLocationId}
      AND a.id IN (${join([...ids])}) AND a.attributes ? field.code GROUP BY a.id`) : [];
  const attributes = new Map(rows.map(row => [row.id, row.attributes]));
  // 同地点同租期的替代方案可复用实物计数。附件关系、指定单件和硬条件依赖各自的整单，必须逐份核实。
  const counts = new Map<string, ReturnType<typeof windowCapacity>>();
  const [capacity, ...additional] = windows.map((window, i) => {
    const { rows, capacityKey } = selections[i];
    let totals = counts.get(capacityKey);
    if (!totals) {
      totals = windowCapacity(window, rows, attributes, occupancy, inTransit, equipmentGroups);
      counts.set(capacityKey, totals);
    }
    const { confirmed, planned, qualified, eligibleUnits, documentRejectedGroups } = totals;
    const review = window.reviewEquipment;
    let equipment: ReturnType<WaitlistEquipmentReview["verify"]> | undefined;
    if (review?.required.size && [...review.required].every(([id, quantity]) => (qualified.get(id) ?? 0) >= quantity)) {
      const fields = new Set(review.assetFields);
      const selected = [...review.required.keys()].flatMap(id => eligibleUnits.get(id) ?? []);
      equipment = review.verify(selected.map(({ id, itemGroupId }) => ({ id, itemGroupId,
        attributes: Object.fromEntries(Object.entries(attributes.get(id) ?? {}).filter(([key]) => fields.has(key))) })));
    }
    return { confirmed, planned, qualified, equipment, documentRejectedGroups };
  });
  return { capacity, additional, inTransit, loads, collections, byReservation };
}

function windowCapacity(window: WaitlistWindow, continuous: Asset[], attributes: Map<string, Record<string, unknown>>,
  occupancy: Map<string, AssignmentOccupancy[]>, inTransit: ReadonlySet<string>, equipmentGroups: ReadonlySet<string>) {
  const confirmed = new Map<string, number>(), planned = new Map<string, number>(), qualified = new Map<string, number>();
  const eligibleUnits = new Map<string, Asset[]>();
  const documentRejectedGroups = new Set<string>();
  for (const asset of continuous) {
    const id = asset.itemGroupId;
    const values = attributes.get(asset.id);
    const eligible = !values || !assetValidityError(window.categoryCode, values, window.endAt, window.timeZone);
    if (eligible) planned.set(id, (planned.get(id) ?? 0) + 1);
    if (asset.status === RentalAssetStatus.Rented || occupancy.get(asset.id)?.some(row =>
      row.status === "picked_up" || inTransit.has(row.orderId))) continue;
    confirmed.set(id, (confirmed.get(id) ?? 0) + 1);
    if (!eligible) {
      // 只保留本次原证照裁定的拒绝来源，覆盖租期的筛选仍沿原资格计数。
      documentRejectedGroups.add(id);
      continue;
    }
    qualified.set(id, (qualified.get(id) ?? 0) + 1);
    if (equipmentGroups.has(id)) {
      const units = eligibleUnits.get(id) ?? [];
      units.push(asset);
      eligibleUnits.set(id, units);
    }
  }
  return { confirmed, planned, qualified, eligibleUnits, documentRejectedGroups };
}
