/** 新业务在原库存快照中只扣除未获准的合作供给，不创建占用。已在租、原退回和实际出库沿原事务办理。 */
import { ConflictException, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { ActiveReservationRow, RentalAvailabilitySnapshot, RentalCoreFactRepository } from "./postgres-core-facts";
import type { RentalAssetStatus, RentalFulfillmentMode, RentalQuoteInventoryBasis, RentalQuoteSnapshotV1 } from "./contracts";
import { bufferedRentalPeriod } from "./occupancy";
import { partnerOrderSupply, partnerPoolKey, type OrderPool, type PartnerPool } from "./postgres-partner-order";
import { inventoryPoolDemand, poolAvailableQuantity } from "./inventory-capacity";
import { readInventoryReservations } from "./postgres-inventory-reservations";
import { exitHandoverTotals } from "./postgres-asset-exit-facts";
import { RENTAL_INDUSTRY_FEATURES, requireRentalIndustryEntitlement, type RentalIndustryEntitlement } from "./industry-entitlements";
import { decodePartner, invalidPartner, partnerGrantWindows, partnerNamespace, type AgreementRow, type PartnerScope } from "./postgres-partner-storage";
import { requestFingerprint } from "./postgres-idempotency";

export { partnerPoolKey, type PartnerPool } from "./postgres-partner-order";
export interface PartnerWindow {
  /** 已含原租用规则的取还缓冲。合作运输、回收、周转在此基础上再核一次。 */
  startAt: string; endAt: string; returnLocationId?: string; fulfillmentMode?: RentalFulfillmentMode;
}
interface Member extends PartnerPool {
  id: string; kind: "asset" | "lot" | "unassigned"; source: string | null; owner: string | null; external: boolean;
  claimIds: string[] | null; supplier: string | null;
  revision: number | null; quantity: number; effectiveFrom: string | null; inTransit: boolean; receiptId: string | null;
  agreementId: string | null; owned: boolean; onHand: number | null;
}
export interface PartnerAvailability {
  blockedAssets: ReadonlySet<string>; withheld: ReadonlyMap<string, number>; evidence: ReadonlyMap<string, string>;
  assetStarts?: ReadonlyMap<string, string>;
  segments?: ReadonlyMap<string, readonly SupplySegment[]>;
}

interface SupplySegment { startAt: string; endAt: string; quantity: number; unavailable: number }

/** 同池多行可以在不同时间整行换入。未换行从原租期起持续占用，每次换入只增加对应数量。 */
function exchangeWindows(pools: ReadonlyMap<string, OrderPool> | undefined, window: PartnerWindow) {
  const assetStarts = new Map<string, string>();
  const segments = new Map<string, SupplySegment[]>();
  if (pools) for (const [key, pool] of pools) {
    if (!pool.replacements.length) continue;
    const changes = new Map<string, number>();
    let original = pool.quantity;
    for (const { assetId, startAt, quantity } of pool.replacements) {
      if (assetId) {
        if (assetStarts.has(assetId)) throw invalidPartner();
        assetStarts.set(assetId, startAt);
      }
      changes.set(startAt, (changes.get(startAt) ?? 0) + quantity);
      original -= quantity;
    }
    if (original) changes.set(window.startAt, (changes.get(window.startAt) ?? 0) + original);
    const times = [...changes.keys()].sort();
    let quantity = 0;
    const steps = times.map((startAt, index) => {
      quantity += changes.get(startAt)!;
      const endAt = times[index + 1] ?? window.endAt;
      if (startAt >= endAt || quantity <= 0) throw invalidPartner();
      return { startAt, endAt, quantity, unavailable: 0 };
    });
    segments.set(key, steps);
  }
  return { assetStarts, segments };
}

export function partnerDemandSegments(admission: PartnerAvailability | undefined, pool: PartnerPool & { quantity: number },
  period: Pick<PartnerWindow, "startAt" | "endAt">): readonly SupplySegment[] {
  const steps = admission?.segments?.get(partnerPoolKey(pool));
  if (!steps) return [{ ...period, quantity: pool.quantity, unavailable: 0 }];
  if (steps.at(-1)?.quantity !== pool.quantity) throw new ConflictException("换货后的原预占数量已变化");
  return steps;
}

/** 调拨在途或管控的同一单件已从供给剔除后，不能再占另一件。客户预占始终保留。 */
export function excludedPartnerControl(row: ActiveReservationRow, admission?: PartnerAvailability) {
  return row.source === "asset_control" && !row.orderId && row.quantity === 1 && row.assetIds?.length === 1
    && admission?.blockedAssets.has(row.assetIds[0]) === true;
}

/** 仅过滤本次投影，保护同一库存快照上的其他候补日期。原预约继续按原峰值核算。 */
export function partnerInventory<T extends RentalAvailabilitySnapshot>(snapshot: T, admission: PartnerAvailability): T {
  if (!admission.blockedAssets.size && !admission.withheld.size) return snapshot;
  return { ...snapshot,
    assets: snapshot.assets.filter(row => {
      if (!row.id && admission.blockedAssets.size) throw invalidPartner();
      return !row.id || !admission.blockedAssets.has(row.id);
    }),
    reservations: snapshot.reservations.filter(row => !excludedPartnerControl(row, admission)),
    stocks: snapshot.stocks.map(row => ({ ...row,
      onHandQuantity: Math.max(0, row.onHandQuantity - (admission.withheld.get(partnerPoolKey(row)) ?? 0)) })) };
}

/** 同池数量供给没有单件身份。只允许已证实的原批次余量，拆并和部分退回同用退出原件。 */
export async function readPartnerSupply<Tx extends RentalCoreFactTransaction>(tx: Tx, scope: PartnerScope,
  pools: readonly PartnerPool[], entitlement: RentalIndustryEntitlement<Tx> | undefined, allSources = false,
  orderPools?: ReadonlyMap<string, OrderPool>) {
  const { tenantId, workspaceId } = scope;
  const selected = new Map(pools.map(row => [partnerPoolKey(row), { locationId: row.locationId, itemGroupId: row.itemGroupId }]));
  if (!selected.size || selected.size > 10000) throw new ConflictException("供给核对范围无效");
  if (orderPools && (selected.size !== orderPools.size || [...selected.keys()].some(key => !orderPools.has(key))))
    throw new ConflictException("原订单的有效预占已变化，请重新核对供给");
  const rows = await tx.$queryRaw<Member[]>(sql`WITH pools AS MATERIALIZED (
    SELECT * FROM jsonb_to_recordset(CAST(${JSON.stringify([...selected.values()])} AS jsonb)) p("locationId" text,"itemGroupId" text)
  ), members AS (
    SELECT a.id,'asset'::text AS kind,a."itemGroupId",a."locationId",p.revision,1 AS quantity,p.body->>'effectiveFrom' AS "effectiveFrom",
      p.body->>'source' AS source,p.body->>'ownerName' AS owner,NULL::integer AS "onHand",
      (p.body->>'ownerKind'='tenant' AND p.body->>'source'='purchased' AND p.body->>'assetId'=a.id
        AND (claim.n=0 OR claim.n=1 AND claim.source='purchased')) IS TRUE AS owned,
      (p.body->>'ownerKind'='external' OR p.body->>'source' IN ('entrusted','leased') OR claim.external) IS TRUE AS external,
      CASE WHEN claim.n=1 AND claim.source=p.body->>'source' AND p.body->>'ownerKind'='external'
        AND p.body->>'assetId'=a.id THEN ARRAY[claim.id] END AS "claimIds",claim.supplier,
      EXISTS (SELECT 1 FROM rental_asset_transfers x WHERE x."tenantId"=a."tenantId" AND x."workspaceId"=a."workspaceId"
        AND x."activeAssetId"=a.id) AS "inTransit"
    FROM pools s JOIN rental_assets a USING ("itemGroupId","locationId") LEFT JOIN rental_asset_operating_profiles p
      ON p."tenantId"=a."tenantId" AND p."workspaceId"=a."workspaceId" AND p."assetId"=a.id
    CROSS JOIN LATERAL (SELECT count(*) AS n, min(c.id) AS id, min(d.body#>>'{fields,supplierName}') AS supplier,
        min(d.body#>>'{fields,source}') FILTER (WHERE c.quantity=1 AND d.status='confirmed') AS source,
        bool_or(d.body#>>'{fields,source}' IN ('entrusted','leased')) AS external
      FROM rental_asset_status_history h JOIN rental_asset_acquisition_claims c
        ON c."tenantId"=h."tenantId" AND c."workspaceId"=h."workspaceId" AND c."sourceType"='asset_onboarding'
          AND c."sourceId"=h.id AND c.status='active'
      JOIN rental_asset_acquisitions d ON d."tenantId"=c."tenantId" AND d."workspaceId"=c."workspaceId" AND d.id=c."acquisitionId"
      WHERE h."tenantId"=a."tenantId" AND h."workspaceId"=a."workspaceId" AND h."assetId"=a.id AND h.source='onboarding') claim
    WHERE a."tenantId"=${tenantId} AND a."workspaceId"=${workspaceId} AND a.status<>'disabled'
    UNION ALL
    SELECT l.id,'lot',l."itemGroupId",l."locationId",l.revision,l.quantity,l.body->>'effectiveFrom',roots.source,
      l.body#>>'{owner,name}',b."onHandQuantity", (l.body#>>'{owner,kind}'='tenant' AND roots.source='purchased') IS TRUE,
      (l.body#>>'{owner,kind}'='external' OR roots.external) IS TRUE,
      CASE WHEN l.body#>>'{owner,kind}'='external' THEN roots.claims END,roots.supplier,false
    FROM pools s JOIN rental_operating_lots l USING ("itemGroupId","locationId")
    LEFT JOIN rental_stock_balances b ON b."tenantId"=l."tenantId" AND b."workspaceId"=l."workspaceId"
      AND b."itemGroupId"=l."itemGroupId" AND b."locationId"=l."locationId"
    CROSS JOIN LATERAL (SELECT CASE WHEN sum(part.quantity)=l.quantity AND count(DISTINCT root.body#>>'{source,source}')=1
        AND bool_and((root.body#>>'{source,itemGroupId}'=l."itemGroupId" AND root.body#>>'{source,locationId}'=l."locationId"
          AND c.status='active' AND d.status='confirmed' AND d.body#>>'{fields,source}'=root.body#>>'{source,source}') IS TRUE)
        THEN min(root.body#>>'{source,source}') END AS source,
        array_agg(DISTINCT c.id ORDER BY c.id) AS claims,
        CASE WHEN count(DISTINCT d.body#>>'{fields,supplierName}')=1 THEN min(d.body#>>'{fields,supplierName}') END AS supplier,
        bool_or(root.body#>>'{source,source}' IN ('entrusted','leased') OR d.body#>>'{fields,source}' IN ('entrusted','leased')) AS external
      FROM rental_operating_lot_portions part JOIN rental_operating_lot_roots root ON root."tenantId"=part."tenantId"
        AND root."workspaceId"=part."workspaceId" AND root.id=part."rootId"
      LEFT JOIN rental_asset_acquisition_claims c ON c."tenantId"=root."tenantId" AND c."workspaceId"=root."workspaceId"
        AND c.id=root."claimId" AND c."acquisitionId"=root."acquisitionId"
      LEFT JOIN rental_asset_acquisitions d ON d."tenantId"=c."tenantId" AND d."workspaceId"=c."workspaceId" AND d.id=c."acquisitionId"
      WHERE part."tenantId"=l."tenantId" AND part."workspaceId"=l."workspaceId" AND part."lotId"=l.id) roots
    WHERE l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId} AND l."effectiveTo" IS NULL
    UNION ALL
    -- 数量入库已生效而经营批次尚未全部登记，未登记的差额不能随自有库存一起出租。
    -- 仅扣原接收减去最初登记的根份额。后继拆并和实际退出已由当前批次与原库存反映。
    SELECT c.id,'unassigned',s."itemGroupId",s."locationId",NULL,(c.quantity-roots.used)::integer,NULL,NULL,NULL,b."onHandQuantity",
      false,true,NULL,NULL,false
    FROM pools s JOIN rental_stock_ledger_entries l USING ("itemGroupId","locationId")
    LEFT JOIN rental_stock_balances b ON b."tenantId"=l."tenantId" AND b."workspaceId"=l."workspaceId"
      AND b."itemGroupId"=l."itemGroupId" AND b."locationId"=l."locationId"
    JOIN rental_asset_acquisition_claims c ON c."tenantId"=l."tenantId" AND c."workspaceId"=l."workspaceId"
      AND c."sourceType"='stock_receive' AND c."sourceId"=l.id AND c.status='active'
    JOIN rental_asset_acquisitions d ON d."tenantId"=c."tenantId" AND d."workspaceId"=c."workspaceId" AND d.id=c."acquisitionId"
    CROSS JOIN LATERAL (SELECT coalesce(sum(r.quantity),0) AS used FROM rental_operating_lot_roots r
      WHERE r."tenantId"=c."tenantId" AND r."workspaceId"=c."workspaceId" AND r."claimId"=c.id) roots
    WHERE l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId}
      AND d.body#>>'{fields,source}' IN ('entrusted','leased') AND roots.used<>c.quantity
  ) SELECT m.*,r."receiptId",r."agreementId" FROM members m LEFT JOIN rental_partner_receipts r ON r."tenantId"=${tenantId}
    AND r."workspaceId"=${workspaceId} AND r.kind=m.kind AND r."targetId"=m.id
    WHERE ${allSources} OR m.external OR r."receiptId" IS NOT NULL ORDER BY m.kind,m.id LIMIT 10001`);
  if (rows.length > 10000) throw new ServiceUnavailableException("合作供给超出单次完整核对范围");
  const agreements = new Map<string, ReturnType<typeof decodePartner>>();
  const ids = [...new Set(rows.flatMap(row => row.agreementId ? [row.agreementId] : []))];
  if (ids.length) {
    let licensed = true;
    try { await requireRentalIndustryEntitlement(entitlement, tx, scope, RENTAL_INDUSTRY_FEATURES.partnerAssets); }
    catch (error) {
      if (!(error instanceof ForbiddenException)) throw error;
      licensed = false;
    }
    if (licensed) {
      const headers = await tx.$queryRaw<AgreementRow[]>(sql`SELECT a.* FROM rental_partner_agreements a
        JOIN rental_fulfillment_operators o ON o."tenantId"=a."tenantId" AND o."workspaceId"=a."workspaceId"
          AND o.id=a."operatorId" AND o.type='partner' AND o.status='enabled' AND o.name=a.body->>'partnerName'
        JOIN rental_partner_events e ON e."tenantId"=a."tenantId" AND e."workspaceId"=a."workspaceId"
          AND e."agreementId"=a.id AND e.revision=a.revision AND e.fingerprint=a.fingerprint
        JOIN rental_order_idempotency_records i ON i."tenantId"=e."tenantId" AND i."workspaceId"=e."workspaceId"
          AND i.action=${partnerNamespace} AND i."idempotencyKey"=e."operationKey" AND i.status='succeeded' AND i."orderId" IS NULL
          AND i."requestHash"=e."requestHash" AND i.response->>'eventId'=e.id
        WHERE a."tenantId"=${tenantId} AND a."workspaceId"=${workspaceId} AND a.status='active'
          AND a.id IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(ids)} AS JSONB)))`);
      for (const row of headers) agreements.set(row.id, decodePartner(scope, row));
    }
  }
  const grants = await partnerGrantWindows(tx, scope, [...agreements.values()]);
  const receipts = new Map([...agreements.values()].flatMap(record => record.receipts.map(receipt => [receipt.id, receipt] as const)));
  const lots = rows.filter(row => row.kind === "lot");
  const exits = await exitHandoverTotals(tx, tenantId, workspaceId, "lot", lots.map(row => row.id));
  const quantities = new Map<string, number>();
  // 未分批的原接收只参加库存勾稽，整段扣留。其余已验份额可单独承接周期需求。
  for (const row of rows) {
    if (row.kind === "asset") continue;
    const key = partnerPoolKey(row);
    if (row.kind === "lot") row.quantity -= exits.get(row.id)?.quantity ?? 0;
    if (row.quantity < 0) throw invalidPartner();
    quantities.set(key, (quantities.get(key) ?? 0) + row.quantity);
  }
  if (allSources && rows.some(row => row.kind !== "asset" && row.onHand !== quantities.get(partnerPoolKey(row))))
    throw new ConflictException("原在册批次、未分批实收与库存余额不一致，无法承诺整段供给");
  return (window: PartnerWindow): PartnerAvailability => {
    const end = Date.parse(window.endAt), now = Date.now();
    if (!(Date.parse(window.startAt) < end)) throw new ConflictException("合作供给期间无效");
    const { assetStarts, segments } = exchangeWindows(orderPools, window);
    const blockedAssets = new Set<string>(), withheld = new Map<string, number>();
    const evidence = new Map<string, unknown[]>();
    for (const row of rows) {
      const key = partnerPoolKey(row), record = row.agreementId && agreements.get(row.agreementId);
      const steps = segments.get(key);
      const startAt = row.kind === "asset" ? assetStarts.get(row.id) : steps?.at(-1)?.startAt;
      const start = Date.parse(startAt ?? window.startAt);
      let authorizedFrom = row.effectiveFrom ? Date.parse(row.effectiveFrom) : Infinity;
      const usable = authorizedFrom <= start && !row.inTransit;
      let allowed = !!usable && row.owned && !row.receiptId;
      if (record && usable && row.receiptId) {
        const terms = record.terms, receipt = receipts.get(row.receiptId), grant = grants.get(row.receiptId);
        authorizedFrom = Math.max(grant?.start ?? Infinity, authorizedFrom) + terms.outboundMinutes * 60000;
        const until = end + (terms.recoveryMinutes + terms.turnaroundMinutes) * 60000;
        allowed = !!grant && !!receipt && receipt.target.kind === row.kind && receipt.target.id === row.id
          && receipt.target.revision <= (row.revision ?? 0) && terms.itemGroupId === row.itemGroupId && terms.locationId === row.locationId
          && record.partnerName === row.supplier && row.claimIds?.length === receipt.receiptReferences.length
          && receipt.receiptReferences.every(ref => row.claimIds!.includes(ref.claimId))
          && terms.source === row.source && terms.ownerName === row.owner && terms.rentalAuthorized
          && terms.returnLocationIds.includes(window.returnLocationId ?? row.locationId)
          && (!window.fulfillmentMode || terms.modes.includes(window.fulfillmentMode))
          && start >= authorizedFrom && until <= grant.end && now < grant.end;
      }
      if (!row.quantity) continue;
      if (!allowed) {
        if (row.kind === "asset") blockedAssets.add(row.id);
        else withheld.set(key, (withheld.get(key) ?? 0) + row.quantity);
      } else if (steps) {
        // 后到的换入件或批次不能回填早段缺口。整段不符的供给已从库存快照扣除。
        for (const step of steps) {
          if (Date.parse(step.startAt) >= authorizedFrom) break;
          step.unavailable += row.quantity;
        }
      }
      const items = evidence.get(key) ?? [];
      items.push([row.kind, row.id, row.revision, row.quantity, row.agreementId, record ? record.termsRevision : null, row.receiptId,
        row.receiptId ? grants.get(row.receiptId) ?? null : null, allowed]);
      evidence.set(key, items);
    }
    if (allSources && selected.size !== evidence.size) throw new ConflictException("缺少原预占对应的供给依据");
    if (orderPools) for (const [key, pool] of orderPools) {
      if (pool.replacements.length) evidence.get(key)?.push(pool.replacements, segments.get(key));
    }
    return { blockedAssets, withheld, assetStarts, segments,
      evidence: new Map([...evidence].map(([key, value]) => [key, requestFingerprint(value)])) };
  };
}

/** 仅在原报价新建事务内，用实际命中的规则和组成复验。取还、运送及周转一并落在授权窗内。
 * 同一型号的散租和套装合计一次，合作供给受限时仍可由本店其他合格实物承接。 */
export async function assertPartnerQuoteSupply<Tx extends RentalCoreFactTransaction>(tx: Tx,
  facts: Pick<RentalCoreFactRepository<Tx>, "partnerSupply" | "readAvailabilitySnapshot">,
  workspaceId: string, quote: RentalQuoteSnapshotV1, groups: RentalQuoteInventoryBasis["groups"]) {
  const { tenantId, request, ruleSnapshot } = quote;
  const { fulfillmentLocationId: locationId, returnLocationId, fulfillmentMode } = request;
  const demand = inventoryPoolDemand(groups, request.lines);
  if (!demand.size) return;
  const pools = [...demand.keys()].map(itemGroupId => ({ itemGroupId, locationId }));
  const project = await facts.partnerSupply(tenantId, workspaceId, pools, tx);
  const period = bufferedRentalPeriod(request.startAt, request.endAt, ruleSnapshot);
  const supply = project({ ...period, returnLocationId, fulfillmentMode });
  const itemGroupIds = pools.filter(pool => supply.evidence.has(partnerPoolKey(pool))).map(pool => pool.itemGroupId);
  if (!itemGroupIds.length) return;
  const current = await facts.readAvailabilitySnapshot(tenantId, workspaceId, { locationId, itemGroupIds }, tx);
  const eligible = partnerInventory(current, supply);
  for (const id of itemGroupIds) {
    const { group, quantity } = demand.get(id)!;
    if (poolAvailableQuantity(eligible, group, locationId, period.startAt, period.endAt) < quantity)
      throw new ConflictException("新报价的可用供给不足，请复核取还时段、地点、数量及合作授权");
  }
}

/** 在剔除本单预占之前复核原件。调离、停用和授权失效都可能使已配件从可用池消失，
 * 即使同型号仍有余量，也必须先沿原单改配。套内件与散租按同池的全部有效预占核量。 */
export function partnerReservationDemand(snapshot: RentalAvailabilitySnapshot, orderId: string, assignedCount: number,
  assignedIds?: ReadonlySet<string>) {
  const required = new Map<string, number>();
  const inconsistent = () => new ConflictException("原单实物分配与有效预占不一致，请复核原交接");
  const candidates = new Map<string, Set<string>>();
  for (const row of snapshot.reservations) {
    if (row.orderId !== orderId || row.quantity <= 0) continue;
    const key = partnerPoolKey(row);
    required.set(key, (required.get(key) ?? 0) + row.quantity);
    for (const id of row.assetIds ?? []) {
      // 旧套装分配缺型号时，同一父行的多个组件都可能带上这个 ID。只取实物所在的型号和地点。
      const keys = candidates.get(id) ?? new Set<string>();
      keys.add(key);
      candidates.set(id, keys);
    }
  }
  if (candidates.size !== assignedCount || assignedIds && (assignedIds.size !== assignedCount
    || [...assignedIds].some(id => !candidates.has(id)))) throw inconsistent();
  if (!candidates.size) return required;
  const remaining = new Map(required);
  for (const asset of snapshot.assets) {
    if (!asset.id || !candidates.has(asset.id) || asset.status === "maintenance" || asset.status === "disabled") continue;
    const key = partnerPoolKey(asset);
    if (!candidates.get(asset.id)!.has(key)) continue;
    const quantity = remaining.get(key) ?? 0;
    if (quantity <= 0) throw inconsistent();
    remaining.set(key, quantity - 1);
    candidates.delete(asset.id);
  }
  if (candidates.size) throw new ConflictException("原单已分配的实物不能覆盖本次周期，请核对上游授权及当前保管地");
  return required;
}

/** 原单已经锁定库存。混合池只剔除不能覆盖全期的份额，已分配实物则逐件复核，不能靠同型号余量掩盖。 */
async function checkCycleCapacity(tx: RentalCoreFactTransaction, scope: PartnerScope, orderId: string,
  pools: OrderPool[], period: PartnerWindow, admission: PartnerAvailability, assignedCount: number) {
  const selected = { itemGroupId: { in: [...new Set(pools.map(row => row.itemGroupId))] },
    locationId: { in: [...new Set(pools.map(row => row.locationId))] } };
  const where = { tenantId: scope.tenantId, workspaceId: scope.workspaceId, ...selected };
  const assets = await tx.rentalAsset.findMany({ where: { ...where, status: { not: "DISABLED" } },
    select: { id: true, locationId: true, itemGroupId: true, status: true } });
  const stocks = await tx.rentalStockBalance.findMany({ where,
    select: { itemGroupId: true, locationId: true, onHandQuantity: true, maintenanceQuantity: true } });
  const reservations = await readInventoryReservations(tx, scope.tenantId, scope.workspaceId, new Date(), {
    itemGroupIds: selected.itemGroupId.in, locationIds: selected.locationId.in, assetIds: assets.map(row => row.id)
  });
  const snapshot = partnerInventory({
    assets: assets.map(row => ({ ...row, status: row.status.toLowerCase() as RentalAssetStatus })), stocks, reservations
  }, admission);
  const required = partnerReservationDemand(snapshot, orderId, assignedCount);
  snapshot.reservations = snapshot.reservations.filter(row => row.orderId !== orderId);
  for (const row of pools) {
    const group = { id: row.itemGroupId, inventoryMode: row.mode, status: row.status };
    if (required.get(partnerPoolKey(row)) !== row.quantity || partnerDemandSegments(admission, row, period).some(step =>
      poolAvailableQuantity(snapshot, group, row.locationId, step.startAt, step.endAt) < step.quantity + step.unavailable))
      throw new ConflictException("上游经营授权和剩余供给未覆盖原单完整期间及数量");
  }
}

/** 周期建单、续约均须在调用方原预占锁内使用。只返回整池可复核摘要，客户侧不能取得伙伴和账户资料。 */
export async function partnerCycleSupply<Tx extends RentalCoreFactTransaction>(tx: Tx, scope: PartnerScope,
  orderId: string, start: Date, end: Date, entitlement: RentalIndustryEntitlement<Tx>) {
  const { pools, rule, fulfillmentMode, returnLocationId, assignedCount } = await partnerOrderSupply(tx, scope, orderId);
  const rows = [...pools.values()];
  if (rows.some(row => row.status !== "enabled" || !["serialized", "quantity"].includes(row.mode)))
    throw new ConflictException("缺少可核的原预占与取还规则");
  const eligible = await readPartnerSupply(tx, scope, rows, entitlement, true, pools);
  const period = { ...bufferedRentalPeriod(start.toISOString(), end.toISOString(), rule),
    returnLocationId: returnLocationId ?? undefined, fulfillmentMode };
  const admission = eligible(period);
  // 调离或停用的已配件可能根本不在当前池内，不能只检查池内被扣留的对象。
  if (assignedCount || admission.blockedAssets.size || admission.withheld.size || admission.segments?.size)
    await checkCycleCapacity(tx, scope, orderId, rows, period, admission, assignedCount);
  const { evidence } = admission;
  return { startAt: start.toISOString(), endAt: end.toISOString(), pools: rows.map(row => ({ item: row.itemGroupId,
    location: row.locationId, mode: row.mode, sourceHash: evidence.get(partnerPoolKey(row))! })) };
}
