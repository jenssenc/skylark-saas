/** 同一原事务内读取经营期间。权限、地点和原订单可见性随请求复核，只向经营台提供时间及来源键。 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { isDeepStrictEqual } from "node:util";
import type { RequestIdentity } from "@rental-os/platform-server/request-identity";
import type { RentalCoreFactContacts, RentalCoreFactTransaction } from "./core-fact-storage";
import type { LotRead, LotSourceBatchReader, LotSourceReader } from "./postgres-asset-utilization-lot";
import { verifiedLotHistory } from "./postgres-asset-utilization-lineage";
import { assetWindows, collectMeasuredBatch, collectUtilization, distinctBatches, markLimitedViews, readBounded, utilizationReads, UtilizationReadLimit,
  type UtilizationRead } from "./postgres-asset-utilization-batch";
import { assertAssetProfileAuthority } from "./postgres-asset-operating-profile";
import { ASSET_ACCOUNTING_VIEW } from "./asset-accounting-period";
import { RENTAL_REVENUE_VIEW } from "./order-rent-basis";
import { AssetOperatingProfileEventSchema } from "./asset-operating-profile";
import { assertLotAuthority } from "./postgres-operating-lots";
import { RENTAL_INDUSTRY_FEATURES, requireRentalIndustryEntitlement } from "./industry-entitlements";
import { controlFields, decodeAssetControl, type AssetControlRow } from "./postgres-asset-control-read";
import { transferEvidence, decodeAssetTransfer, type AssetTransferRow } from "./postgres-asset-transfer-read";
import { originalAssetTime } from "./postgres-asset-control-time";
import { assetControlPeriod } from "./asset-control-policy";
import type { AssetUtilization, AssetUtilizationQuery } from "./asset-utilization";
import { UtilizationHistory, readAssetTimeline, type AssetSiteChange, type AssetStateEntry } from "./asset-utilization-history";
import { poolKey, readAssetPossessions, type StockRead, type UtilizationSourceScope } from "./postgres-asset-utilization-possession";
import { utilizationExitSource, type UtilizationExitAccess } from "./postgres-asset-utilization-exit";
import { exitPhysicalEvidence } from "./postgres-asset-exit-facts";
import { readStockUtilization, readLotUtilization } from "./postgres-asset-utilization-stock";
import { postgresUtc } from "./postgres-utc";

interface Access {
  assetWhere: (ids: string[]) => Promise<Prisma.RentalAssetWhereInput>;
  orderWhere: () => Prisma.RentalOrderWhereInput;
  workWhere: () => Prisma.RentalWorkOrderWhereInput;
  lot: LotSourceReader;
  lots?: LotSourceBatchReader;
}
const denied = () => new ForbiddenException("资产经营时间需要当前资产、地点和原订单读取范围");

/** 在枚举经营对象前校验权限。即使当期没有对象，汇总和单件也使用同一范围。 */
export async function utilizationContext<Tx extends RentalCoreFactTransaction>(tx: Tx, contacts: RentalCoreFactContacts<Tx>,
  tenantId: string, queries: readonly { kind: AssetUtilizationQuery["kind"]; locationId?: string }[], access: Pick<Access, "orderWhere">) {
  const identity = structuredClone(contacts.getRequestIdentity()) as Partial<RequestIdentity> | undefined;
  const workspaceId = contacts.getRequestWorkspaceId(), locations = structuredClone(contacts.getRequestLocationIds());
  const dataScope = contacts.getRequestDataScope(), orders = access.orderWhere();
  const allowed = (code: string) => identity?.permissions?.some(item => item === code || item === "*");
  if (!workspaceId || !tenantId || !identity?.userId || identity.tenantId !== tenantId || identity.workspaceId !== workspaceId
    || identity.isSaasAdmin || !["staff", "operator"].includes(identity.audience ?? "") || !dataScope || identity.dataScope !== dataScope
    || dataScope === "organization" && !locations?.length
    || !Array.isArray(identity.permissions) || !allowed(ASSET_ACCOUNTING_VIEW) || !allowed("rental-os:order:view")
    || !(allowed("rental-core:asset:view") || allowed("rental-core:asset:manage"))
    || locations && !locations.length || queries.some(target => dataScope === "own" && target.kind === "stock"
      || locations && target.locationId && !locations.includes(target.locationId))) throw denied();
  const current = async () => {
    if (identity.userId !== contacts.getRequestUserId() || !isDeepStrictEqual(identity, contacts.getRequestIdentity())
      || dataScope !== contacts.getRequestDataScope() || !isDeepStrictEqual(orders, access.orderWhere())
      || !isDeepStrictEqual(locations, contacts.getRequestLocationIds()) || contacts.getRequestWorkspaceId() !== workspaceId
      || await contacts.resolveWorkspaceId(tx, tenantId) !== workspaceId) throw denied();
  };
  // 普通订单列表可以按取还任一端查单。经营期间的时长和来源须同时满足两端地点及原订单范围。
  const scope: UtilizationSourceScope = {
    tenantId, workspaceId, locations,
    orders: locations ? { AND: [orders, { fulfillmentLocationId: { in: locations } },
      { OR: [{ returnLocationId: null }, { returnLocationId: { in: locations } }] }] } : orders,
    assertExit(row) {
      if (dataScope === "own" && row.createdBy !== identity.userId) throw denied();
      if (locations && (!locations.includes(row.locationId)
        || row.targetLocationId && !locations.includes(row.targetLocationId))) throw denied();
    }
  };
  if (queries.some(row => row.kind === "asset")) assertAssetProfileAuthority(identity, tenantId, workspaceId);
  if (queries.some(row => row.kind === "lot")) assertLotAuthority(identity, tenantId, workspaceId);
  await requireRentalIndustryEntitlement(contacts.industryEntitlement, tx, { tenantId, workspaceId }, RENTAL_INDUSTRY_FEATURES.assetLifecycle);
  await current();
  return { identity, workspaceId, locations, dataScope, allowed, scope, current };
}

/** 查询和经营期间共用，tx 必须是原宿主已经进入的事务。调用者提供精确时区边界及观察时间。 */
export async function readAssetUtilizationBatch<Tx extends RentalCoreFactTransaction>(tx: Tx, contacts: RentalCoreFactContacts<Tx>,
  tenantId: string, queries: readonly AssetUtilizationQuery[], asOf: string, access: Access) {
  const { identity, workspaceId, locations, dataScope, allowed, scope, current } =
    await utilizationContext(tx, contacts, tenantId, queries, access);
  const reads = utilizationReads(queries, asOf);
  if (reads.some(read => read.history.asOf > Date.now())) throw new BadRequestException("不能在未来观察经营期间");
  const result: AssetUtilization[] = [];
  const assets: Array<UtilizationRead & { assetId: string }> = [];
  const stocks: StockRead[] = [];
  const lots: Array<UtilizationRead & Pick<LotRead, "lot">> = [];
  const sources = new Map<string, LotRead["lot"]>();
  for (const read of reads) {
    const { target } = read;
    if (target.kind === "stock") {
      stocks.push({ ...read, pool: { itemGroupId: target.itemGroupId, locationId: target.locationId } });
    } else if (target.kind === "asset") {
      assets.push({ ...read, assetId: target.assetId });
    } else {
      const lot = sources.get(target.lotId) ?? await access.lot(target.lotId);
      if (lot.id !== target.lotId || lot.tenantId !== tenantId || lot.workspaceId !== workspaceId
        || dataScope === "own" && lot.recordedBy !== identity.userId || locations && !locations.includes(lot.locationId)) throw denied();
      sources.set(lot.id, lot);
      lots.push({ ...read, lot });
    }
  }
  const sites = [...new Set(queries.flatMap(row => row.kind !== "lot" && row.locationId ? [row.locationId] : []))];
  if (sites.length && (await tx.rentalFulfillmentLocation.findMany({ where: { tenantId, workspaceId, id: { in: sites } },
    select: { id: true } })).length !== sites.length)
    throw new NotFoundException("当前经营空间内没有此历史地点");
  for (const batch of distinctBatches(stocks, item => poolKey(item.pool))) {
    await readBounded(batch, async items => {
      const units = await readStockUtilization(tx, scope, items);
      await collectMeasuredBatch(tx, tenantId, workspaceId, items.map(read => ({ read, itemGroupId: read.pool.itemGroupId,
        measure: units.get(read.pool.itemGroupId)! })), result);
    });
  }
  for (const batch of distinctBatches(assets, item => item.assetId)) {
    await readBounded(batch, items => serialized(tx, scope, items.map(item => ({ ...item, sites: [] })),
      access, !!allowed("rental-core:maintenance:view"), result));
  }
  if (lots.length) {
    const verified = await verifiedLotHistory(tx, scope, [...sources.values()]);
    const rent = allowed(RENTAL_REVENUE_VIEW) ? access.lot : undefined;
    for (const batch of distinctBatches(lots, item => item.lot.id)) {
      await readBounded(batch, async items => {
        const active: LotRead[] = [];
        for (const read of items) {
          const { lot, history } = read;
          const until = Math.min(history.end, lot.effectiveTo ? Date.parse(lot.effectiveTo) : Infinity);
          if (!verified.has(lot.id)) history.gap("source_conflict", history.start, history.end, lot.id);
          else if (Date.parse(lot.recordedAt) > history.asOf) history.gap("history_missing");
          else if (Date.parse(lot.effectiveFrom) < until && until > history.start) active.push({ lot, history, until, read });
        }
        if (active.length) await readLotUtilization(tx, scope, active, rent, access.lots,
          allowed("rental-core:maintenance:view") ? access.workWhere() : undefined);
        for (const item of items) collectUtilization(item, item.lot.unit, result);
      });
    }
  }
  await current();
  if (result.length !== queries.length || queries.some((_, i) => !result[i])) throw new ServiceUnavailableException("经营期间读取不完整");
  return result;
}

type AssetRead = UtilizationRead & { assetId: string; sites: AssetSiteChange[] };

function byAsset<T extends { assetId: string }>(rows: T[]) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(row.assetId) ?? [];
    group.push(row);
    groups.set(row.assetId, group);
  }
  return groups;
}

async function serialized(tx: RentalCoreFactTransaction, scope: UtilizationSourceScope, items: AssetRead[],
  access: Access, workVisible: boolean, result: AssetUtilization[]) {
  const { tenantId, workspaceId, locations } = scope;
  const ids = items.map(row => row.assetId);
  const rows = await tx.rentalAsset.findMany({ where: { tenantId, workspaceId, id: { in: ids },
    AND: [await access.assetWhere(ids)] }, select: { id: true, itemGroupId: true, status: true, locationId: true, updatedAt: true,
    itemGroup: { select: { tenantId: true, workspaceId: true, unit: true, inventoryMode: true, updatedAt: true } } } });
  const assets = new Map(rows.map(row => [row.id, row]));
  if (ids.some(id => !assets.has(id)) || rows.some(asset => asset.itemGroup.tenantId !== tenantId
    || asset.itemGroup.workspaceId !== workspaceId || asset.itemGroup.inventoryMode !== "SERIALIZED"
    || locations && !locations.includes(asset.locationId))) throw new NotFoundException("单件资产不在当前范围");
  const asOf = new Date(items[0].history.asOf);
  // 本次可见的档案和修订须相符。记录晚于截至时点时，取当时已登记的最近修订，不能倒套后来的启用更正。
  const revisions = await tx.$queryRaw<{ assetId: string; revision: number; body: unknown; createdAt: Date; linked: boolean }[]>(sql`
    SELECT p."assetId",e.revision,e.body,e."createdAt",
      (CASE WHEN p."updatedAt"<=${postgresUtc(asOf)} THEN p.revision=e.revision AND p.body=e.body->'after' AND p."updatedAt"=e."createdAt"
        ELSE p.revision>e.revision END AND CASE WHEN e.revision=1 THEN e.body->'before'='null'::jsonb
        ELSE e.body->'before'=previous.body->'after' AND previous."createdAt"<=e."createdAt" END) AS linked
    FROM rental_asset_operating_profiles p
    LEFT JOIN LATERAL (SELECT revision,body,"createdAt","tenantId","workspaceId","assetId" FROM rental_asset_operating_profile_events
      WHERE "tenantId"=p."tenantId" AND "workspaceId"=p."workspaceId" AND "assetId"=p."assetId"
        AND "createdAt"<=${postgresUtc(asOf)} ORDER BY revision DESC LIMIT 1) e ON true
    LEFT JOIN rental_asset_operating_profile_events previous ON previous."tenantId"=e."tenantId"
      AND previous."workspaceId"=e."workspaceId" AND previous."assetId"=e."assetId" AND previous.revision=e.revision-1
    WHERE p."tenantId"=${tenantId} AND p."workspaceId"=${workspaceId} AND p."assetId" IN (${join(ids)})
      AND (p."updatedAt"<=${postgresUtc(asOf)} OR e.revision IS NOT NULL)`);
  const profiles = new Map(revisions.map(row => [row.assetId, row]));
  // 按实物和时间索引取三个边界，保留同毫秒整组、全部登记和终止。跨月合读只找一次期初和期末。
  const windows = assetWindows(items);
  const statusRows = await tx.$queryRaw<Array<AssetStateEntry & { assetId: string }>>(sql`
    SELECT requested."assetId",events.* FROM ${windows} CROSS JOIN LATERAL (
      WITH states AS NOT MATERIALIZED (
        SELECT id,source,"sourceId","createdAt","fromStatus","toStatus" FROM rental_asset_status_history
        WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "assetId"=requested."assetId"
          AND "createdAt"<=${postgresUtc(asOf)}
      ), bounds AS MATERIALIZED (
        SELECT (SELECT min("createdAt") FROM states) AS first_at,
          coalesce((SELECT max("createdAt") FROM states WHERE "createdAt"<requested.lo),requested.lo) AS opening,
          coalesce((SELECT min("createdAt") FROM states WHERE "createdAt">=requested.hi),${postgresUtc(asOf)}) AS closing
      )
      SELECT id,source,"sourceId","createdAt",upper("fromStatus"::text) AS "fromStatus",upper("toStatus"::text) AS "toStatus"
      FROM states,bounds WHERE "createdAt" BETWEEN opening AND closing OR "createdAt"=first_at
        OR source='onboarding' OR (source='disposition' AND "toStatus"='disabled')
      LIMIT 10001
    ) events ORDER BY requested."assetId",events."createdAt",events.id LIMIT 10001`);
  if (statusRows.length > 10000) throw new UtilizationReadLimit("单件状态历史");
  const histories = byAsset(statusRows);
  // 交接行和状态行同时缺失时，仍须从原退出单发现缺口。失配只反馈本件依据冲突。
  type Exit = UtilizationExitAccess & { assetId: string; itemGroupId: string; assetHistoryId: string; handedOverAt: Date;
    unit: string | null; verified: true };
  const exitRows = await tx.$queryRaw<Array<Exit | { assetId: string; verified: false }>>(sql`
    SELECT d."assetId",x."itemGroupId",d."assetHistoryId",d."handedOverAt",x.body#>>'{source,unit}' AS unit,
      (x.id IS NOT NULL AND d."handedOverAt"<=d."recordedAt" AND ${exitPhysicalEvidence("asset")}) AS verified,
      x."createdBy",x."locationId",x."targetLocationId"
    ${utilizationExitSource}
    WHERE d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId} AND d."assetId" IN (${join(ids)})
      AND d."recordedAt"<=${postgresUtc(asOf)}
    UNION ALL
    SELECT x."targetId",NULL,NULL,NULL,NULL,false,NULL,NULL,NULL FROM rental_asset_exits x
    WHERE x."tenantId"=${tenantId} AND x."workspaceId"=${workspaceId} AND x.kind='asset'
      AND x.status='disposed' AND x."targetId" IN (${join(ids)})
      AND (${originalAssetTime(sql`x.body#>>'{disposition,recordedAt}'`)}>${postgresUtc(asOf)}) IS NOT TRUE
      AND NOT EXISTS (SELECT 1 FROM rental_asset_exit_dispositions d WHERE d."tenantId"=x."tenantId"
        AND d."workspaceId"=x."workspaceId" AND d."assetId"=x."targetId" AND d."exitId"=x.id)
    LIMIT 10001`);
  if (exitRows.length > 10000) throw new UtilizationReadLimit("单件退出历史");
  const handovers = byAsset(exitRows);
  const transfers = await readTransfers(tx, scope, windows);
  const controls = await tx.$queryRaw<AssetControlRow[]>(sql`
    WITH times AS MATERIALIZED (
      SELECT c.id,c."assetId",requested.lo,requested.hi,${originalAssetTime(sql`c.body->>'createdAt'`)} AS created,
        ${originalAssetTime(sql`c.body->>'endedAt'`)} AS ended
      FROM ${windows} JOIN rental_asset_controls c USING ("assetId")
      WHERE c."tenantId"=${tenantId} AND c."workspaceId"=${workspaceId}
    ), opening AS (
      SELECT "assetId",max(created) AS at FROM times WHERE created<lo GROUP BY "assetId"
    ) SELECT ${controlFields}
    FROM times r LEFT JOIN opening USING ("assetId") JOIN rental_asset_controls c ON c.id=r.id
    WHERE r.created IS NULL OR r.created<r.hi AND (r.ended IS NULL OR r.ended>r.lo OR r.created>=coalesce(opening.at,r.lo))
    ORDER BY r.created,c.id LIMIT 10001`);
  if (controls.length > 10000) throw new UtilizationReadLimit("单件管控历史");
  const restrictions = byAsset(controls);
  const orders = await readAssetPossessions(tx, scope, items);
  await readMaintenance(tx, scope, items, workVisible ? access.workWhere() : undefined);
  const authorized = locations && new Set(locations);
  const batch = items.map((item, i) => {
    const { assetId, history, sites } = item;
    const asset = assets.get(assetId)!, revision = profiles.get(assetId);
    const states = histories.get(assetId) ?? [], exits = handovers.get(assetId) ?? [];
    const event = revision && AssetOperatingProfileEventSchema.safeParse(revision.body).data;
    const profile = event?.after, before = event?.before;
    if (revision && (!profile || profile.assetId !== assetId || profile.tenantId !== tenantId || profile.workspaceId !== workspaceId
      || !revision.linked || revision.revision !== profile.revision || Date.parse(profile.recordedAt) !== revision.createdAt.getTime()
      || profile.revision > 1 && (!before || before.revision !== profile.revision - 1 || before.assetId !== assetId
        || before.tenantId !== tenantId || before.workspaceId !== workspaceId)
      || profile.activatedAt && Date.parse(profile.activatedAt) > revision.createdAt.getTime()))
      throw new ConflictException("资产启用依据与原修订不一致");
    const exit = exits.find(row => row.verified);
    const retired = states.filter(row => row.source === "disposition" && row.toStatus === "DISABLED");
    if (exit) scope.assertExit(exit);
    // 原件键、操作人和状态前后像由退出读口共同核实。经营终点只取实际交接时刻。
    const provenExit = exit?.verified && exits.length === 1 && retired.length === 1 && retired[0].id === exit.assetHistoryId;
    if (!provenExit && (exits.length || retired.length)) history.gap("source_conflict");
    if (provenExit) {
      const at = exit.handedOverAt.getTime();
      if (exit.itemGroupId !== asset.itemGroupId || !exit.unit
        || asset.itemGroup.updatedAt.getTime() <= at && asset.itemGroup.unit !== exit.unit)
        history.gap("source_conflict", history.start, at);
      sites.push({ at, locationId: exit.locationId, sourceId: exit.assetHistoryId });
    }
    const exitedAt = provenExit ? exit.handedOverAt.getTime() : null;
    applyTransfers(scope, transfers.get(assetId) ?? [], history, sites, asset.itemGroupId, exitedAt);
    for (const control of restrictions.get(assetId) ?? []) {
      if (!control.linked) {
        history.gap(control.linked === null ? "history_missing" : "source_conflict");
        continue;
      }
      let row;
      try { row = decodeAssetControl(control); }
      catch (error) {
        if (!(error instanceof ConflictException || error instanceof BadRequestException)) throw error;
        history.gap("source_conflict");
        continue;
      }
      const period = assetControlPeriod(row);
      if (!row.locationId || locations && !locations.includes(row.locationId)) throw denied();
      if (row.itemGroupId !== asset.itemGroupId)
        history.gap("source_conflict", Date.parse(row.createdAt), row.endedAt ? Date.parse(row.endedAt) : history.end, row.id);
      sites.push({ sourceId: row.id, locationId: row.locationId, at: Date.parse(row.createdAt),
        restriction: period && { kind: "control", start: Date.parse(period.startAt), end: Date.parse(period.endAt) } });
    }
    readAssetTimeline(history, states, sites, profile?.activatedAt ? Date.parse(profile.activatedAt) : null,
      exitedAt, authorized, orders[i], asset.updatedAt <= asOf ? asset : undefined);
    // 交接冻结的是退出时的单位。退出后即使目录换了单位，也必须逐笔核早期订单。
    const measure = provenExit && exit.itemGroupId === asset.itemGroupId && exit.unit
      ? { unit: exit.unit, updatedAt: asset.itemGroup.updatedAt } : asset.itemGroup;
    return { read: item, itemGroupId: asset.itemGroupId, measure };
  });
  await collectMeasuredBatch(tx, tenantId, workspaceId, batch, result);
}

/** 保留期初前最后一次交接和窗内在途。原调出、签收或退回的前后像一致才有地点切换依据。 */
async function readTransfers(tx: RentalCoreFactTransaction, { tenantId, workspaceId }: UtilizationSourceScope,
  windows: ReturnType<typeof assetWindows>) {
  const rows = await tx.$queryRaw<AssetTransferRow[]>(sql`
    WITH times AS MATERIALIZED (
      SELECT t.id,t."assetId",requested.lo,requested.hi,${originalAssetTime(sql`t.body->>'dispatchedAt'`)} AS sent,
        ${originalAssetTime(sql`t.body->>'endedAt'`)} AS ended
      FROM ${windows} JOIN rental_asset_transfers t USING ("assetId")
      WHERE t."tenantId"=${tenantId} AND t."workspaceId"=${workspaceId}
    ), opening AS (
      SELECT "assetId",max(ended) AS at FROM times WHERE ended<lo GROUP BY "assetId"
    )
    SELECT t.*,${transferEvidence} AS linked
    FROM times r LEFT JOIN opening USING ("assetId") JOIN rental_asset_transfers t ON t.id=r.id
    WHERE r.sent IS NULL OR r.sent<r.hi AND (r.ended IS NULL OR r.ended>=coalesce(opening.at,r.lo))
    ORDER BY r.sent,r.ended,t.id LIMIT 10001`);
  if (rows.length > 10000) throw new UtilizationReadLimit("单件调拨历史");
  return byAsset(rows);
}

function applyTransfers({ locations }: UtilizationSourceScope, rows: AssetTransferRow[],
  history: UtilizationHistory, sites: AssetSiteChange[], itemGroupId: string, exitedAt: number | null) {
  let lastEnd = -Infinity;
  for (const transfer of rows) {
    if (!transfer.linked) {
      history.gap(transfer.linked === null ? "history_missing" : "source_conflict");
      continue;
    }
    let row;
    try { row = decodeAssetTransfer(transfer); }
    catch (error) {
      if (!(error instanceof ConflictException)) throw error;
      history.gap("source_conflict");
      continue;
    }
    if (locations && (!locations.includes(row.fromLocationId) || !locations.includes(row.toLocationId))) throw denied();
    const at = Date.parse(row.dispatchedAt), ended = row.endedAt ? Date.parse(row.endedAt) : history.end;
    if (row.itemGroupId !== itemGroupId) history.gap("source_conflict", at, ended, row.id);
    if (exitedAt !== null && ended > exitedAt) history.gap("source_conflict", Math.max(at, exitedAt), ended, row.id);
    if (at < lastEnd) history.gap("source_conflict", at, Math.min(lastEnd, ended), row.id);
    lastEnd = Math.max(lastEnd, ended);
    sites.push({ at, locationId: row.fromLocationId, sourceId: row.id });
    if (row.endedAt && ended <= history.end) sites.push({ at: ended, fromLocationId: row.fromLocationId,
      locationId: row.status === "received" ? row.toLocationId : row.fromLocationId, sourceId: row.id });
    const until = Math.min(ended, exitedAt ?? history.end);
    if (at < until) history.add("transit", row.id, row.fromLocationId, at, until);
  }
}

async function readMaintenance(tx: RentalCoreFactTransaction, { tenantId, workspaceId }: UtilizationSourceScope,
  items: AssetRead[], visibility?: Prisma.RentalWorkOrderWhereInput) {
  const members = new Map(items.map(row => [row.assetId, row]));
  const scope = { tenantId, workspaceId };
  const ranges = new Map<string, { assetId: { in: string[] }; start: Date; end: Date }>();
  for (const { assetId, history } of items) {
    const key = history.start + ":" + history.end;
    const range = ranges.get(key) ?? { assetId: { in: [] as string[] }, start: new Date(history.start), end: new Date(history.end) };
    range.assetId.in.push(assetId);
    ranges.set(key, range);
  }
  const windows = [...ranges.values()];
  // 各件分别取期初前最近的已授权地点，不能只用整批最后一张工单。相同时刻保留所有原件。
  const previous = visibility ? await tx.rentalWorkOrder.findMany({
    where: { ...scope, OR: windows.map(({ assetId, start }) => ({ assetId, createdAt: { lt: start } })), AND: [visibility] },
    orderBy: [{ assetId: "asc" }, { createdAt: "desc" }], distinct: ["assetId"],
    select: { assetId: true, createdAt: true }, take: items.length }) : [];
  const works = visibility ? await tx.rentalWorkOrder.findMany({ where: { ...scope, AND: [visibility],
    OR: [...previous.map(({ assetId, createdAt }) => ({ assetId, createdAt })),
      ...windows.map(({ assetId, start, end }) => ({ assetId, createdAt: { lt: end }, OR: [
        { createdAt: { gte: start } }, { status: { notIn: ["completed", "cancelled"] } },
        { reviewedAt: null, startedAt: { not: null } }, { reviewedAt: { gt: start } }, { status: "completed", reviewedAt: null }
      ] }))] },
    select: { id: true, assetId: true, locationId: true, createdAt: true, status: true, startedAt: true, reviewedAt: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 10001 }) : [];
  if (works.length > 10000) throw new UtilizationReadLimit("养护历史");
  if (!visibility || Object.keys(visibility).length) {
    await markLimitedViews(tx, items, sql`EXISTS (
      SELECT 1 FROM rental_work_orders w WHERE w."tenantId"=${tenantId} AND w."workspaceId"=${workspaceId}
        AND w."assetId"=p.id AND w."createdAt"<p.hi
        AND (w."startedAt"<p.hi OR w."startedAt" IS NULL AND w.status NOT IN ('pending','cancelled'))
        AND (w.status NOT IN ('completed','cancelled') OR w."reviewedAt" IS NULL OR w."reviewedAt">p.lo)
        AND w.id NOT IN (SELECT jsonb_array_elements_text(${JSON.stringify(works.map(work => work.id))}::jsonb))
    )`);
  }
  for (const work of works) {
    const { history, sites } = members.get(work.assetId!)!;
    const site: AssetSiteChange = { sourceId: work.id, locationId: work.locationId, at: work.createdAt.getTime() };
    sites.push(site);
    // 管控可提前开工单，待处理不代表实物已开始养护。隔离起点由原状态历史单独提供。
    if (!work.startedAt) {
      if (work.status !== "pending" && work.status !== "cancelled")
        history.gap("history_missing", work.createdAt.getTime(), work.reviewedAt?.getTime(), work.id);
      continue;
    }
    if (work.startedAt.getTime() >= history.end) continue;
    const until = work.status === "completed" || work.status === "cancelled" ? work.reviewedAt?.getTime() : history.end;
    if (until === undefined) history.gap("history_missing", work.startedAt.getTime(), history.end, work.id);
    else site.restriction = { kind: "maintenance", start: work.startedAt.getTime(), end: until };
  }
}
