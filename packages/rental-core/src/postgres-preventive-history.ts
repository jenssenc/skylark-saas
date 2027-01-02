/** 养护只消费已获权的原实物、登记和交接。读数须能唯一归属一件资产，批次不能套用全池次数。 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { matchesRentalCategoryCode } from "./category-identity";
import { assetProfileId } from "./asset-operating-profile";
import { optionalUsageReading } from "./usage-reading";
import type { RentalCoreFactRepository } from "./postgres-core-facts";
import { readAssetRegistrationSources } from "./postgres-asset-receiving-sources";
import { exitHandoverTotals } from "./postgres-asset-exit-facts";
import { verifiedLotHistory } from "./postgres-asset-utilization-lineage";
import { ASSET_ACCOUNTING_VIEW } from "./asset-accounting-period";
import { RENTAL_REVENUE_VIEW } from "./order-rent-basis";
import type { OperatingLot } from "./operating-lots";
import { gapPoolKey, poolGapSources } from "./postgres-asset-accounting-gap-sources";
import { readLotMappings } from "./postgres-asset-utilization-lot";
import { readAssetPossessions, readLotPossessions, type RentalPossessionHandover, type UtilizationSourceScope } from "./postgres-asset-utilization-possession";
import { UtilizationHistory, UtilizationReadLimit } from "./asset-utilization-history";
import type { PreventiveBasis, PreventiveGap, PreventivePlan, PreventiveReading, PreventiveSubject } from "./preventive-maintenance";
import type { PreventiveHistory } from "./preventive-maintenance-due";

type Tx = Prisma.TransactionClient;
type Sources = ReturnType<RentalCoreFactRepository<Tx>["preventiveSources"]>;
type Scope = Pick<UtilizationSourceScope, "tenantId" | "workspaceId" | "locations"> & {
  own: boolean; actorId: string; allowed: (permission: string) => boolean;
};

function observation(target: PreventiveSubject): PreventiveHistory {
  return { target, inspections: new Map(), readings: new Map(), completed: new Map() };
}

function possessionScope({ tenantId, workspaceId, locations, own, actorId }: Scope, sources: Sources): UtilizationSourceScope {
  const orders = sources.orderWhere();
  return { tenantId, workspaceId, locations,
    orders: locations ? { AND: [orders, { fulfillmentLocationId: { in: [...locations] } },
      { OR: [{ returnLocationId: null }, { returnLocationId: { in: [...locations] } }] }] } : orders,
    assertExit(exit) {
      if (own && exit.createdBy !== actorId || locations && (!locations.includes(exit.locationId)
        || exit.targetLocationId && !locations.includes(exit.targetLocationId))) throw new ForbiddenException("养护对象的交接不在当前范围");
    }
  };
}

const reading = z.object({ fieldCode: assetProfileId, current: z.number().finite().nonnegative() });
const correction = z.object({ fieldCode: assetProfileId, from: z.number().finite().nonnegative(), to: z.number().finite().nonnegative(),
  id: assetProfileId, correctedAt: z.string().datetime({ offset: true }), reason: z.string().trim().min(1) });
const field = z.object({ code: assetProfileId, type: z.string(), unit: z.string().optional(), usageMetric: z.boolean().optional() });
const observed = z.object({ readings: z.array(reading), corrections: z.array(correction), fields: z.array(field),
  originals: z.record(z.unknown()) });
type Inspection = { assetId: string; id: string; revision: number; at: Date; categoryCode: string; templateCategory: string; fields: unknown; readings: unknown;
  corrections: unknown; originals: unknown; unambiguous: boolean };

function recordInspection(history: PreventiveHistory, row: Inspection, asOf: string, metrics: Set<string>, category: string) {
  const parsed = observed.safeParse(row);
  const at = row.at.getTime();
  const missing = (code: string, reason: PreventiveGap) => {
    const gaps = history.readingGaps ??= new Map();
    gaps.set(code, { at, reason });
  };
  if (!parsed.success || !Number.isSafeInteger(row.revision) || row.revision < 1
    || !matchesRentalCategoryCode(row.categoryCode, category) || !matchesRentalCategoryCode(row.templateCategory, category)
    || at > Date.parse(asOf)) {
    for (const code of metrics) missing(code, "history_missing");
    return;
  }
  const { readings, corrections, fields, originals } = parsed.data;
  const source = { type: "inspection" as const, id: row.id, revision: row.revision };
  const collectedAt = row.at.toISOString();
  const values: PreventiveReading[] = [];
  for (const fieldCode of metrics) {
    const records = readings.filter(item => item.fieldCode === fieldCode);
    const changes = corrections.filter(change => change.fieldCode === fieldCode);
    let original: number | undefined;
    try { original = optionalUsageReading(Object.hasOwn(originals, fieldCode) ? originals[fieldCode] : undefined, "养护原检查读数"); }
    catch (error) {
      if (!(error instanceof BadRequestException)) throw error;
      missing(fieldCode, "reading_changed");
      continue;
    }
    if (!records.length && !changes.length && original === undefined) continue;
    const definitions = fields.filter(item => item.code === fieldCode);
    const definition = definitions[0];
    // 整单检查只有一个值时不能套给多件。该检查没填的其它计量项仍按本件各自的原件判断。
    if (!row.unambiguous || definitions.length !== 1 || definition.type !== "number" || definition.usageMetric !== true || !definition.unit
      || records.length > 1) {
      missing(fieldCode, "reading_ambiguous");
      continue;
    }
    // 原检查结果不随更正覆盖。逐次核前像、后像、登记时间和最终生效读数，零值同样必须有原件。
    if (original === undefined || !records.length) {
      missing(fieldCode, "reading_missing");
      continue;
    }
    const current = records[0].current;
    if (new Set(changes.map(change => change.id)).size !== changes.length || (changes.at(-1)?.to ?? original) !== current
      || changes.some((change, i) => change.from !== (changes[i - 1]?.to ?? original) || change.from === change.to
        || Date.parse(change.correctedAt) < Date.parse(changes[i - 1]?.correctedAt ?? collectedAt)
        || Date.parse(change.correctedAt) > Date.parse(asOf))) {
      missing(fieldCode, "reading_changed");
      continue;
    }
    const value: PreventiveReading = { source, fieldCode, unit: definition.unit, value: current, collectedAt,
      receivedAt: changes.at(-1)?.correctedAt ?? collectedAt, quality: changes.length ? "corrected" : "verified" };
    values.push(value);
    const sequence = history.readings.get(fieldCode) ?? [];
    sequence.push(value);
    history.readings.set(fieldCode, sequence);
  }
  if (row.unambiguous) history.inspections.set(row.id, { source, at: collectedAt, readings: values });
}

// 只取实际交接绑定的检查。原件按订单或原报价冻结模板，换入件只取那次换货的执行依据。
type InspectionBinding = { assetId: string; itemGroupId: string; orderId: string; allocationId: string;
  dispositionId: string | null; exchangeId: string | null };
async function readInspections(tx: Tx, scope: Scope, bindings: InspectionBinding[],
  histories: ReadonlyMap<string, PreventiveHistory>, asOf: string, metrics: Set<string>, category: string) {
  if (!bindings.length) return;
  const rows = await tx.$queryRaw<Inspection[]>(sql`
    WITH requested AS (
      SELECT DISTINCT * FROM jsonb_to_recordset(${JSON.stringify(bindings)}::jsonb)
        AS item("assetId" text,"itemGroupId" text,"orderId" text,"allocationId" text,"dispositionId" text,"exchangeId" text)
    )
    SELECT r."assetId",i.id,i.revision,i."createdAt" AS at,o."categoryCode",t."templateCategory",t.fields,
      coalesce((SELECT jsonb_object_agg(metric.code,i.results->metric.code)
        FROM jsonb_array_elements_text(${JSON.stringify([...metrics])}::jsonb) AS metric(code)), '{}'::jsonb) AS originals,
      i.results#>'{__r1InspectionMeta,usageReadings}' AS readings,
      coalesce(i.results#>'{__r1InspectionMeta,usageCorrections}','[]'::jsonb) AS corrections,
      CASE WHEN items.bound='[]'::jsonb THEN
        CASE WHEN i.stage='pickup' THEN i.id=a.metadata#>>'{pickupReceipt,batchId}' AND NOT EXISTS (
          SELECT 1 FROM rental_allocations other WHERE other."orderId"=o.id AND other.id<>a.id
            AND other.metadata#>>'{pickupReceipt,batchId}'=i.id)
        ELSE d."inspectionId"=i.id AND NOT EXISTS (
          SELECT 1 FROM rental_stock_dispositions other WHERE other."tenantId"=o."tenantId" AND other."workspaceId"=o."workspaceId"
            AND other."orderId"=o.id AND other."inspectionId"=i.id AND other.id<>d.id) END
      WHEN jsonb_typeof(items.bound)='array' THEN jsonb_array_length(items.bound)=1
        AND items.bound->0 @> jsonb_build_object('allocationId',a.id,'quantity',1)
        AND (i.stage='return' OR items.bound->0 @> jsonb_build_object('assetId',a."assetId",'itemGroupId',r."itemGroupId"))
      ELSE FALSE END AS unambiguous
    FROM requested r JOIN rental_allocations a ON a.id=r."allocationId" AND a."orderId"=r."orderId" AND a."assetId"=r."assetId" AND a.quantity=1
    JOIN rental_orders o ON o.id=a."orderId" AND o."tenantId"=${scope.tenantId} AND o."workspaceId"=${scope.workspaceId}
    LEFT JOIN rental_stock_dispositions d ON d.id=r."dispositionId" AND d."tenantId"=o."tenantId" AND d."workspaceId"=o."workspaceId"
      AND d."orderId"=o.id AND d."assetId"=a."assetId" AND d."itemGroupId"=r."itemGroupId" AND d.quantity=1
    JOIN rental_inspection_records i ON i."tenantId"=o."tenantId" AND i."workspaceId"=o."workspaceId" AND i."orderId"=o.id
      AND (i.stage='return' AND i.id=d."inspectionId" OR i.stage='pickup' AND (
        r."exchangeId" IS NULL AND i.id=a.metadata#>>'{pickupReceipt,batchId}'
        OR r."exchangeId" IS NOT NULL AND i.results#>>'{__r1InspectionMeta,exchangeId}'=r."exchangeId"))
    LEFT JOIN rental_quotes q ON q.id=o."quoteId" AND q."tenantId"=o."tenantId" AND q."workspaceId"=o."workspaceId"
      AND q."categoryCode"=o."categoryCode" AND q."categoryVersionId" IS NOT DISTINCT FROM o."categoryVersionId"
    LEFT JOIN rental_order_changes c ON c.id=r."exchangeId" AND c."orderId"=o.id AND c."tenantId"=o."tenantId"
      AND c."workspaceId"=o."workspaceId" AND c.type='post_pickup_exchange' AND c.status='applied'
      AND c.diff#>>'{exchange,executionBasis,categoryCode}'=o."categoryCode"
      AND (o."categoryVersionId" IS NULL OR nullif(c.diff#>>'{exchange,executionBasis,categoryVersionId}','') IS NOT NULL)
    CROSS JOIN LATERAL (SELECT CASE i.stage WHEN 'pickup' THEN i.results#>'{__r1InspectionMeta,pickupItems}'
      ELSE i.results#>'{__r1InspectionMeta,returnedItems}' END AS bound) items
    CROSS JOIN LATERAL (SELECT CASE WHEN r."exchangeId" IS NOT NULL THEN c.diff#>'{exchange,executionBasis,inspectionTemplateSnapshots}'
      WHEN o."inspectionTemplateSnapshots" IS NULL OR jsonb_typeof(o."inspectionTemplateSnapshots")='null'
        THEN q."inspectionTemplateSnapshots" ELSE o."inspectionTemplateSnapshots" END AS frozen) basis
    LEFT JOIN LATERAL (
      SELECT CASE WHEN count(*)=1 THEN jsonb_agg(snapshot->'fields')->0 END AS fields,
        min(snapshot->>'categoryCode') AS "templateCategory"
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(basis.frozen)='array' THEN basis.frozen END) snapshot
      WHERE coalesce(snapshot->>'sourceTemplateId',snapshot->>'id')=i."templateId" AND snapshot->>'code'=i."templateCode"
        AND snapshot->>'version'=i."templateVersion" AND snapshot->>'stage'=i.stage AND snapshot->>'tenantId'=o."tenantId"
        AND snapshot->'enabled'='true'::jsonb
        AND i.results#>>'{__r1InspectionMeta,exchangeId}' IS NOT DISTINCT FROM r."exchangeId"
    ) t ON true
    ORDER BY i."createdAt",i.id LIMIT 10001`);
  if (rows.length > 10000) {
    // 同一分配可有领取、归还两份原件。按实物拆批，保证每件在同一份有序结果中只消费一次。
    const ids = [...new Set(bindings.map(item => item.assetId))];
    if (ids.length === 1) throw new UtilizationReadLimit("养护检查历史");
    const first = new Set(ids.slice(0, Math.floor(ids.length / 2)));
    await readInspections(tx, scope, bindings.filter(item => first.has(item.assetId)), histories, asOf, metrics, category);
    await readInspections(tx, scope, bindings.filter(item => !first.has(item.assetId)), histories, asOf, metrics, category);
    return;
  }
  for (const row of rows) recordInspection(histories.get(row.assetId)!, row, asOf, metrics, category);
}

async function readActivity(tx: Tx, scope: Scope, access: UtilizationSourceScope, histories: Map<string, PreventiveHistory>,
  asOf: string, metrics: Set<string>, inspections: boolean, category: string, starts: Map<string, string>) {
  const items = [...starts].flatMap(([assetId, startAt]) => startAt < asOf
    ? [{ assetId, history: new UtilizationHistory({ startAt, endAt: asOf, asOf }), sites: [] }] : []);
  async function collect(batch: typeof items): Promise<void> {
    const evidence: { assetId: string; row: RentalPossessionHandover }[] = [];
    try {
      await readAssetPossessions(tx, access, batch, (assetId, row) => evidence.push({ assetId, row }));
    } catch (error) {
      if (!(error instanceof UtilizationReadLimit) || batch.length === 1) throw error;
      const middle = Math.floor(batch.length / 2);
      await collect(batch.slice(0, middle));
      await collect(batch.slice(middle));
      return;
    }
    for (const { assetId, history } of batch) {
      // 未还原预占起止只影响预占时长。实际交接、实收和检查仍须分别有唯一原件。
      if (!history.gaps.some(row => row.reason !== "reservation_missing")) continue;
      const item = histories.get(assetId)!;
      item.rentalGap = history.gaps.some(row => row.reason === "scope_limited") ? "scope_limited" : "history_missing";
      item.readingGap = item.rentalGap;
    }
    const bindings: InspectionBinding[] = [];
    for (const { assetId, row } of evidence) {
      const item = histories.get(assetId)!;
      if (row.quantity !== 1 || row.itemGroupId !== item.target.itemGroupId) {
        item.rentalGap = item.readingGap = "target_changed";
        continue;
      }
      bindings.push({ assetId, itemGroupId: row.itemGroupId, orderId: row.orderId, allocationId: row.allocationId,
        dispositionId: row.received?.id ?? null, exchangeId: row.exchangeIn?.id ?? null });
      // 一份领取只计一次，承运交寄尚未回仓时不增加完成次数。
      const end = row.received ?? row.exchangeOut;
      if (!end || !row.returned) continue;
      const key = JSON.stringify([row.orderId, row.pickup.sourceAllocationId, row.pickup.batchId]);
      const prior = item.completed.get(key), at = Date.parse(end.occurredAt);
      if (!end.recordedAt || Date.parse(end.recordedAt) > Date.parse(asOf) || at > Date.parse(asOf)
        || at < Date.parse(row.pickup.pickedUpAt) || prior !== undefined && prior !== at) item.rentalGap = "history_missing";
      else item.completed.set(key, at);
    }
    if (inspections) await readInspections(tx, scope, bindings, histories, asOf, metrics, category);
  }
  for (let i = 0; i < items.length; i += 100) await collect(items.slice(i, i + 100));
}

/** 同次领取分批归还，最后一份实收后才有一次完整履约。不能把几笔不同领取的部分数量拼成整批。 */
async function lotCompletions(tx: Tx, access: UtilizationSourceScope, sources: Sources, lot: OperatingLot,
  zone: string, asOf: string, item: PreventiveHistory): Promise<PreventiveGap | undefined> {
  if (item.target.quantity !== lot.quantity || Date.parse(lot.effectiveFrom) >= Date.parse(asOf)) return "partial_quantity";
  const history = new UtilizationHistory({ startAt: lot.effectiveFrom, endAt: asOf, asOf });
  const pool = { group: lot.itemGroupId, location: lot.locationId };
  const gaps = await poolGapSources(tx, { tenantId: access.tenantId, workspaceId: access.workspaceId, zone }, [pool], false);
  const unlinked = gaps.get(gapPoolKey(pool))?.find(row => row.code === "lot_order_unlinked");
  if (!unlinked || unlinked.evidence.length && (unlinked.recordedThrough === null || unlinked.recordedThrough > history.asOf))
    return "history_missing";
  if (unlinked.ranges.some(range => range.until > history.start && range.from < history.end)) return "partial_quantity";
  const mappings = await readLotMappings(tx, access, [{ lot, history, until: history.end }], sources.lot);
  const deliveries = new Map<string, { start: number; end: number; quantity: number }>();
  const allocated = new Set<string>();
  await readLotPossessions(tx, access, [...mappings.values()], (_, row) => {
    const start = Date.parse(row.pickup.pickedUpAt);
    const key = JSON.stringify([row.orderId, row.pickup.batchId]);
    const delivery = deliveries.get(key) ?? { start, end: start, quantity: 0 };
    const end = row.received && Date.parse(row.received.occurredAt);
    if (!row.returned || !row.received?.recordedAt || end === null || end < Date.parse(row.returned.occurredAt)
      || end > Date.parse(row.received.recordedAt) || Date.parse(row.received.recordedAt) > history.asOf
      || start !== delivery.start || allocated.has(row.allocationId)) {
      history.gap("source_conflict");
      return;
    }
    allocated.add(row.allocationId);
    delivery.quantity += row.quantity;
    delivery.end = Math.max(delivery.end, end);
    deliveries.set(key, delivery);
  });
  if (history.gaps.some(row => row.reason === "scope_limited")) return "scope_limited";
  if (history.gaps.length || allocated.size !== mappings.get(lot.id)?.portions.size) return "history_missing";
  let availableFrom = history.start;
  for (const [key, delivery] of [...deliveries].sort((a, b) => a[1].start - b[1].start)) {
    if (delivery.quantity !== lot.quantity) return "partial_quantity";
    if (delivery.start < availableFrom) return "history_missing";
    item.completed.set(key, delivery.end);
    availableFrom = delivery.end;
  }
}

export async function preventiveHistory(tx: Tx, scope: Scope, sources: Sources, plan: PreventivePlan,
  basis: PreventiveBasis, asOf: string, canReadOrders: boolean, hasPriorInspection = false, assetIds?: string[]) {
  const { tenantId, workspaceId } = scope, { locationId, target } = plan;
  const access = possessionScope(scope, sources);
  if (target.kind === "lot") {
    const lot = await sources.lot(target.lotId);
    const remaining = lot.quantity - ((await exitHandoverTotals(tx, tenantId, workspaceId, "lot", [lot.id])).get(lot.id)?.quantity ?? 0);
    if (lot.locationId !== locationId || target.revision !== lot.revision || target.unit !== lot.unit || target.quantity > remaining
      || lot.effectiveTo || Date.parse(lot.effectiveFrom) > Date.parse(asOf) || Date.parse(lot.recordedAt) > Date.parse(asOf))
      throw new ConflictException("养护批次的地点、有效期、修订、单位或在册份额已变化");
    const model = await tx.rentalItemGroup.findFirst({ where: { tenantId, workspaceId, id: lot.itemGroupId, inventoryMode: "QUANTITY" },
      select: { categoryCode: true, unit: true } });
    if (!model || !matchesRentalCategoryCode(model.categoryCode, basis.categoryCode) || model.unit !== lot.unit
      || !(await verifiedLotHistory(tx, access, [lot])).has(lot.id)) throw new ConflictException("养护批次缺少原接收或有效计量依据");
    const item = observation({ kind: "lot", id: lot.id, locationId, itemGroupId: lot.itemGroupId, label: lot.label,
      unit: lot.unit, quantity: target.quantity });
    item.registration = { source: { type: "registration", id: lot.id, revision: lot.revision }, at: lot.effectiveFrom, readings: [] };
    item.readingGap = "partial_quantity";
    if (basis.projects.some(project => project.conditions.some(rule => rule.kind === "rentals"))) {
      // 确认份额和同池未归属缺口沿原经营权限，只向计划投影完成次数或缺项。
      item.rentalGap = canReadOrders && !scope.own && scope.allowed(ASSET_ACCOUNTING_VIEW) && scope.allowed(RENTAL_REVENUE_VIEW)
        ? await lotCompletions(tx, access, sources, lot, basis.timeZone, asOf, item) : "scope_limited";
    }
    return [item];
  }
  if (target.kind === "category" && !matchesRentalCategoryCode(target.categoryCode, basis.categoryCode))
    throw new BadRequestException("养护品类与当前空间不一致");
  const where = await sources.assetWhere(target.kind === "asset" ? target.assetId : undefined);
  const assets = await tx.rentalAsset.findMany({ where: { tenantId, workspaceId, locationId, AND: [where],
    ...(assetIds && { id: { in: assetIds } }),
    ...(target.kind === "asset" && { id: target.assetId }), ...(target.kind === "model" && { itemGroupId: target.itemGroupId }) },
    select: { id: true, assetNo: true, itemGroupId: true, createdAt: true, itemGroup: {
      select: { tenantId: true, workspaceId: true, inventoryMode: true, categoryCode: true, unit: true } } },
    orderBy: { id: "asc" }, take: 1001 });
  if (assets.length > 1000) throw new BadRequestException("养护对象超过本次一千件上限，请收窄到型号或单件");
  if (target.kind === "asset" && !assets.length) throw new NotFoundException("养护资产不在当前地点或授权范围");
  if (target.kind === "model" && !assets.length) {
    const model = await tx.rentalItemGroup.findFirst({ where: { tenantId, workspaceId, id: target.itemGroupId, inventoryMode: "SERIALIZED" },
      select: { categoryCode: true } });
    if (!model || !matchesRentalCategoryCode(model.categoryCode, basis.categoryCode)) throw new NotFoundException("养护型号不在当前品类或授权范围");
  }
  const ids = assets.map(row => row.id);
  const retired = await exitHandoverTotals(tx, tenantId, workspaceId, "asset", ids);
  const registrations = await readAssetRegistrationSources(tx, tenantId, workspaceId, ids);
  const histories = new Map<string, PreventiveHistory>();
  const starts = new Map<string, string>();
  for (const asset of assets) {
    const { itemGroup: group, id } = asset;
    if (retired.has(id)) continue;
    if (group.tenantId !== tenantId || group.workspaceId !== workspaceId || group.inventoryMode !== "SERIALIZED"
      || !matchesRentalCategoryCode(group.categoryCode, basis.categoryCode) || !group.unit.trim())
      throw new ServiceUnavailableException("养护资产的型号、计量单位或品类待核实");
    const item = observation({ id, kind: "asset", itemGroupId: asset.itemGroupId, locationId, unit: group.unit, quantity: 1, label: asset.assetNo });
    const origin = registrations.get(id);
    if (origin?.status === "recorded" && origin.recordedAt <= asOf) item.registration = {
      source: { type: "registration", id: origin.eventId, revision: 1 }, at: origin.recordedAt, readings: [] };
    else if (origin?.status !== "missing") item.rentalGap = item.readingGap = "history_missing";
    // 存量资产缺登记事件仍可核定后续真实检查。资产创建时间仅用于限制查单范围，永不作为基线返回。
    starts.set(id, item.registration?.at ?? asset.createdAt.toISOString());
    histories.set(id, item);
  }
  const conditions = basis.projects.flatMap(row => row.conditions);
  const metrics = new Set(conditions.flatMap(row => row.kind === "meter" ? [row.fieldCode] : []));
  const inspections = !!metrics.size || hasPriorInspection || plan.baselines.some(row => row.source.type === "inspection")
    || [...histories.values()].some(item => !item.registration);
  if (inspections || conditions.some(row => row.kind === "rentals")) {
    if (canReadOrders) await readActivity(tx, scope, access, histories, asOf, metrics, inspections, basis.categoryCode, starts);
    else for (const history of histories.values()) history.readingGap = history.rentalGap = "scope_limited";
  }
  return [...histories.values()];
}
