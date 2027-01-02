/** 原实物终止事实。调用者提供已核权的租户、空间、对象与原事务，审批不产生终止。 */
import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { AssetExitKind, AssetExitSource } from "./asset-exit";
import type { OperatingLotSource } from "./operating-lots";
import { originalAssetTime } from "./postgres-asset-control-time";
import { utilizationExitSource } from "./postgres-asset-utilization-exit";
import { postgresUtc } from "./postgres-utc";

type Reader = Pick<RentalCoreFactTransaction, "$queryRaw">;
export interface AssetExitSubject {
  source: Omit<AssetExitSource, "timeZone">;
  ended: boolean;
  restructuredAt?: string | null;
  /** 仅供已获原取得权限的追溯读取使用，不能并入退出申请的公开权属快照。 */
  registrationId?: string;
  /** 仅供经营分析核时间边界。单件启用日与档案生效日可能不同。 */
  serviceStart?: { at: string | null; recordedAt: string };
  portions?: Array<{ source: OperatingLotSource; quantity: number }>;
  ownershipKnown: boolean;
}

/** 与经营在册时间共用审批、交接原件的行源（d、x）。余量和资金核对还须核实单件历史或原减量流水。 */
export function exitPhysicalEvidence(kind: AssetExitKind) {
  const identity = sql`x.body @> jsonb_build_object('id',d."exitId",'tenantId',d."tenantId",'workspaceId',d."workspaceId",
    'status','disposed','revision',x.revision,'createdBy',x."createdBy",
    'fields',jsonb_build_object('type',x.type,'quantity',d.quantity,'targetLocationId',x."targetLocationId",
      'target',jsonb_build_object('kind',x.kind,'id',x."targetId",'locationId',x."locationId")),
    'source',jsonb_build_object('itemGroupId',x."itemGroupId",'target',x.body#>'{fields,target}'))`;
  if (kind === "asset") return sql`(${identity} AND x.body->'source' @> '{"quantity":1,"exitedQuantity":0,"remainingQuantity":1}'::jsonb AND EXISTS (
    SELECT 1 FROM rental_asset_status_history h WHERE h."tenantId"=d."tenantId" AND h."workspaceId"=d."workspaceId"
      AND h.id=d."assetHistoryId" AND h."assetId"=d."assetId" AND h.source='disposition' AND h."sourceId"=d."exitId"
      AND h."assetNo"=x.body#>>'{source,label}' AND h.operator=d."recordedBy"
      AND h."fromStatus" IN ('available','disabled') AND h."toStatus"='disabled'))`;
  return sql`(${identity} AND EXISTS (
    SELECT 1 FROM rental_stock_ledger_entries l JOIN rental_operating_lots b ON b."tenantId"=l."tenantId"
      AND b."workspaceId"=l."workspaceId" AND b.id=l."batchNo" AND b."locationId"=l."locationId" AND b."itemGroupId"=l."itemGroupId"
    WHERE l."tenantId"=d."tenantId" AND l."workspaceId"=d."workspaceId"
      AND b."effectiveTo" IS NULL AND x.body->'source' @> jsonb_build_object('quantity',b.quantity,
        'target',jsonb_build_object('revision',b.revision),'effectiveFrom',b.body->'effectiveFrom',
        'unit',b.body->'unit','currency',b.body->'currency')
      AND l.id=d."stockLedgerEntryId" AND l."batchNo"=d."lotId" AND l."sourceDocumentNo"=d."exitId" AND l."quantityDelta"=-d.quantity
      AND l."entryKind"='single' AND l.operator=d."recordedBy" AND l."idempotencyKey"=('asset-exit:' || d."exitId")
      AND l."sourceOrderId" IS NULL AND l."sourceInspectionId" IS NULL AND l."sourceDispositionId" IS NULL
      AND l."onHandBefore"::bigint-l."onHandAfter"=d.quantity AND l."maintenanceDelta"=0
      AND l."maintenanceQuantity">=0 AND l."reservedQuantity">=0
      AND l."onHandAfter">=l."maintenanceQuantity"::bigint+l."reservedQuantity"
      AND l."locationId"=x."locationId" AND l."itemGroupId"=x."itemGroupId"
      AND l."operationType"=CASE x.type WHEN 'scrap' THEN 'scrap' ELSE 'retire' END))`;
}

/** 单件清单和批次余量使用同一组交接。按登记时间截取当时已知的原件，按实物交接时间判定终止。
 * 同毫秒的连续处置按冻结的前次退出量排序，不能用退出单 UUID 或后来收款的修订排序。 */
export async function exitHandoverTotals(tx: Reader, tenantId: string, workspaceId: string, kind: AssetExitKind,
  ids: readonly string[], asOf?: string) {
  const totals = new Map<string, { quantity: number; lastHandoverAt: Date }>();
  if (!ids.length) return totals;
  const target = kind === "asset" ? sql`d."assetId"` : sql`d."lotId"`;
  const selected = ids.length === 1 ? sql`=${ids[0]}` : sql`IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(ids)} AS JSONB)))`;
  const cutoff = asOf && postgresUtc(new Date(asOf));
  const rows = await tx.$queryRaw<Array<{ id: string; total: bigint; physical: bigint; verified: bigint; declared: bigint; lastAt: Date }>>(sql`
    WITH recorded AS (
      SELECT e."targetId" AS id, COUNT(*) AS declared FROM rental_asset_exits e
      WHERE e."tenantId"=${tenantId} AND e."workspaceId"=${workspaceId} AND e.kind=${kind} AND e."targetId" ${selected} AND e.status='disposed'
        -- 从退出单独立计数。缺失交接事件和实物行时，不能把已声明的终止误判为零。
        ${cutoff ? sql`AND (${originalAssetTime(sql`e.body#>>'{disposition,recordedAt}'`)}>${cutoff}) IS NOT TRUE` : sql``}
      GROUP BY e."targetId"
    ), handovers AS (
      SELECT ${target} AS id, d.quantity, d."handedOverAt", x.body->'source' AS source,
        CASE WHEN jsonb_typeof(x.body#>'{source,quantity}')='number' THEN (x.body#>>'{source,quantity}')::numeric END AS capacity,
        x.id IS NOT NULL AND ${exitPhysicalEvidence(kind)} AS valid,
        SUM(d.quantity) OVER chain - d.quantity AS prior, LAG(d."recordedAt") OVER chain AS previous
      ${utilizationExitSource}
      WHERE d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId} AND ${target} ${selected}
        ${cutoff ? sql`AND d."recordedAt"<=${cutoff}` : sql``}
      WINDOW chain AS (PARTITION BY ${target} ORDER BY d."recordedAt",x.body#>'{source,exitedQuantity}',d."exitId" ROWS UNBOUNDED PRECEDING)
    ), checked AS (
      SELECT id, SUM(quantity) AS total, COUNT(*) AS physical, MAX("handedOverAt") AS "lastAt",
        COUNT(*) FILTER (WHERE valid AND prior+quantity<=capacity AND (previous IS NULL OR previous<="handedOverAt")
          AND source @> jsonb_build_object('exitedQuantity',prior,'remainingQuantity',capacity-prior)) AS verified
      FROM handovers GROUP BY id
    ) SELECT id, total, physical, verified, declared, "lastAt" FROM checked FULL JOIN recorded USING (id)`);
  for (const row of rows) {
    const quantity = Number(row.total);
    if (row.physical !== row.verified || row.physical !== row.declared || !Number.isSafeInteger(quantity)
      || quantity < 1 || quantity > (kind === "asset" ? 1 : 10_000_000)) throw new ServiceUnavailableException("实际处置数量依据不完整");
    totals.set(row.id, { quantity, lastHandoverAt: row.lastAt });
  }
  return totals;
}

export async function exitedQuantity(tx: Reader, tenantId: string, workspaceId: string, kind: AssetExitKind, id: string, asOf?: string) {
  const totals = await exitHandoverTotals(tx, tenantId, workspaceId, kind, [id], asOf);
  return totals.get(id)?.quantity ?? 0;
}

/** 首次登记只代表一件。用关联的起止时间和当时的取得修订交叉核对，不能用今天的 active 行代替原来占用它的行。
 * 这里仅给原事务返回关联身份和依据变化，凭证正文的读取仍由取得域逐版核权。 */
export async function exitRegistrationAt(tx: Reader, scope: { tenantId: string; workspaceId: string },
  assetId: string, registrationId: string, at: Date) {
  const { tenantId, workspaceId } = scope;
  const rows = await tx.$queryRaw<Array<{ id: string; active: boolean; valid: boolean; linkedAt: Date | null;
    voidedAt: Date | null; confirmed: boolean; unchanged: boolean }>>(sql`
    SELECT c.id, c.status='active' AS active,
      ${originalAssetTime(sql`l.link->>'recordedAt'`)} AS "linkedAt", ${originalAssetTime(sql`l.link->>'voidedAt'`)} AS "voidedAt",
      a.status='confirmed' AND c.quantity=1 AND l.link @> jsonb_build_object('id',c.id,'lineId',c."lineId",
        'quantity',c.quantity,'status',c.status,'source',jsonb_build_object('id',c."sourceId",'type',c."sourceType",'assetId',${assetId}::text)) AS valid,
      COALESCE(prior.document @> jsonb_build_object('tenantId',c."tenantId",'workspaceId',c."workspaceId",
        'id',c."acquisitionId",'revision',prior.revision,'status','confirmed',
        'links',jsonb_build_array(l.link || '{"status":"active","voidedAt":null,"voidedBy":null}'::jsonb)),FALSE) AS confirmed,
      prior.document#>'{fields,source}'=a.body#>'{fields,source}'
        AND prior.document#>'{fields,sourceReference}'=a.body#>'{fields,sourceReference}'
        AND prior.document#>'{fields,supplierName}'=a.body#>'{fields,supplierName}' AS unchanged
    FROM rental_asset_acquisition_claims c
    JOIN rental_asset_acquisitions a ON a."tenantId"=c."tenantId" AND a."workspaceId"=c."workspaceId" AND a.id=c."acquisitionId"
    LEFT JOIN LATERAL jsonb_array_elements(a.body->'links') l(link) ON l.link->>'id'=c.id
    LEFT JOIN LATERAL (
      SELECT v.revision,v.body->'after' AS document FROM rental_asset_acquisition_events v
      WHERE v."tenantId"=c."tenantId" AND v."workspaceId"=c."workspaceId" AND v."acquisitionId"=c."acquisitionId"
        AND ${originalAssetTime(sql`v.body#>>'{after,updatedAt}'`)}<=${postgresUtc(at)}
      ORDER BY v.revision DESC LIMIT 1
    ) prior ON TRUE
    WHERE c."tenantId"=${tenantId} AND c."workspaceId"=${workspaceId} AND c."sourceType"='asset_onboarding' AND c."sourceId"=${registrationId}`);
  let claimId: string | null = null;
  let changed = false;
  for (const row of rows) {
    if (!row.valid || !row.linkedAt || row.active !== (row.voidedAt === null) || row.voidedAt && row.voidedAt < row.linkedAt)
      throw new ServiceUnavailableException("原单件登记与接收关联不一致");
    const occupied = row.linkedAt <= at && (row.voidedAt === null || at < row.voidedAt);
    if (occupied !== row.confirmed || occupied && claimId) throw new ServiceUnavailableException("原单件的接收时点或占用修订不一致");
    if (occupied) claimId = row.id;
    if (occupied !== row.active || occupied && !row.unchanged) changed = true;
  }
  return { claimId, changed };
}

/** 在取得原资产锁后检查。完成的订单仍能按原单读取和结算，禁止新占用或改写实物。 */
export async function assertAssetsNotExited(tx: Reader, tenantId: string, workspaceId: string, ids: string[]) {
  if (!ids.length) return;
  // 明细与退出单一侧缺失也不能把已终止资产重新放回可租池。
  const requested = join([...new Set(ids)]);
  const rows = await tx.$queryRaw<Array<{ assetId: string }>>(sql`SELECT "assetId" FROM rental_asset_exit_dispositions
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "assetId" IN (${requested})
    UNION ALL SELECT "targetId" FROM rental_asset_exits WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
      AND kind='asset' AND status='disposed' AND "targetId" IN (${requested}) LIMIT 1`);
  if (rows.length) throw new ConflictException("资产已完成实际交接，不能重新占用、恢复或改写原实物");
}
