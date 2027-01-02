/** 只为已获权的经营来源归并修订时间与未知状态，多个截止共用本次快照，历史版本由原领域保管。 */
import { BadRequestException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { AccountingScope } from "./postgres-asset-accounting-sources";
import { originalAssetTime } from "./postgres-asset-control-time";
import { transferEvidence } from "./postgres-asset-transfer-read";
import { z } from "zod";

export interface AccountingSourceReference {
  id: string;
  registrationId: string | null;
  claimIds: string[];
  workIds: string[];
  orderIds: string[];
  groupId: string;
  locationId: string;
  startAt: string;
  endAt: string | null;
  recordedAt: string[];
}
export interface AccountingSourceChange { latestAt: number; unknown: boolean }
type ChangeRow = { id: string; recordedAt: Date | null; unknown: boolean };
type Scope = Pick<AccountingScope, "tenantId" | "workspaceId" | "locations">;
const cutoffTime = z.string().datetime({ offset: true });

export function accountingCutoffAt(value: string, snapshotAt = Date.now()) {
  const cutoff = Date.parse(value);
  if (!cutoffTime.safeParse(value).success || !Number.isFinite(cutoff) || !Number.isFinite(snapshotAt)
    || cutoff > snapshotAt || cutoff > Date.now())
    throw new BadRequestException("经营来源截至时点须已发生、含时区且处于本次观察范围");
  return cutoff;
}

/** 引用来自本次批读。只返回目标标记，不能经版本探测返回其他对象或凭证正文。 */
export async function accountingSourcesChangedAfter(tx: RentalCoreFactTransaction,
  scope: Scope, kind: "asset" | "lot",
  sources: AccountingSourceReference[], observedAt: string, evidence?: Map<string, AccountingSourceChange>) {
  const cutoff = accountingCutoffAt(observedAt);
  const changes = await accountingSourceChanges(tx, scope, kind, sources);
  const changed = new Set<string>();
  for (const [id, change] of changes) {
    evidence?.set(id, { ...change });
    if (change.unknown || change.latestAt > cutoff) changed.add(id);
  }
  return changed;
}

/** 只保存同一授权快照内的最晚变更与未知状态，供多个截止复用；原业务发生时点仍沿各原件核对。 */
export async function accountingSourceChanges(tx: RentalCoreFactTransaction,
  scope: Scope, kind: "asset" | "lot", sources: AccountingSourceReference[]) {
  const { tenantId, workspaceId } = scope;
  const changes = new Map<string, AccountingSourceChange>(sources.map(source => [source.id, { latestAt: Number.NEGATIVE_INFINITY, unknown: false }]));
  if (!sources.length) return changes;
  for (const source of sources) {
    const change = changes.get(source.id)!;
    for (const value of source.recordedAt) {
      const at = Date.parse(value);
      if (!Number.isFinite(at)) change.unknown = true;
      else change.latestAt = Math.max(change.latestAt, at);
    }
  }
  const ids = new Set(sources.map(source => source.id));
  const selectedIds = sql`SELECT jsonb_array_elements_text(CAST(${JSON.stringify([...ids])} AS JSONB)) AS id`;
  const references = sources.map(({ recordedAt, ...reference }) => reference);
  const selected = sql`SELECT * FROM jsonb_to_recordset(CAST(${JSON.stringify(references)} AS JSONB))
    AS r(id text,"registrationId" text,"claimIds" jsonb,"workIds" jsonb,"orderIds" jsonb,
      "groupId" text,"locationId" text,"startAt" text,"endAt" text)`;
  const objects = kind === "asset" ? sql`WITH requested AS (${selectedIds}), facts AS (
    SELECT r.id,v."recordedAt" FROM requested r
    LEFT JOIN rental_assets a ON a."tenantId"=${tenantId} AND a."workspaceId"=${workspaceId} AND a.id=r.id
    LEFT JOIN rental_asset_operating_profiles p ON p."tenantId"=a."tenantId" AND p."workspaceId"=a."workspaceId" AND p."assetId"=a.id
    LEFT JOIN rental_item_groups g ON g."tenantId"=a."tenantId" AND g."workspaceId"=a."workspaceId" AND g.id=a."itemGroupId"
    CROSS JOIN LATERAL (VALUES (a."updatedAt"),(g."updatedAt"),
      (${originalAssetTime(sql`p.body->>'recordedAt'`)})) v("recordedAt")
    ) SELECT id,max("recordedAt") AS "recordedAt",bool_or("recordedAt" IS NULL) AS unknown FROM facts GROUP BY id`
    : sql`WITH RECURSIVE requested AS (${selectedIds}), ancestors("targetId",id) AS (
      SELECT id,id FROM requested UNION
      SELECT a."targetId",p.id FROM ancestors a JOIN rental_operating_lots l
        ON l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId} AND l.id=a.id
        CROSS JOIN LATERAL jsonb_array_elements_text(l.body->'parentIds') p(id)
    ), neighbors("targetId",id) AS (
      SELECT * FROM ancestors UNION
      SELECT a."targetId",p.id FROM ancestors a JOIN rental_operating_lots l
        ON l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId} AND l.id=a.id
        CROSS JOIN LATERAL jsonb_array_elements_text(l.body->'childIds') p(id)
    ), required("targetId",id) AS (
      SELECT * FROM neighbors UNION
      SELECT n."targetId",p.id FROM neighbors n JOIN rental_operating_lots l
        ON l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId} AND l.id=n.id
        CROSS JOIN LATERAL jsonb_array_elements_text(l.body->'parentIds') p(id)
    ), facts AS (
      SELECT r."targetId" AS id,${originalAssetTime(sql`l.body->>'updatedAt'`)} AS "recordedAt"
      FROM required r LEFT JOIN rental_operating_lots l
      ON l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId} AND l.id=r.id
      UNION ALL
      SELECT r."targetId",e."recordedAt" AT TIME ZONE 'UTC' FROM required r
        JOIN rental_asset_accounting_events e ON e."tenantId"=${tenantId} AND e."workspaceId"=${workspaceId}
          AND e.kind='lot' AND e."targetId"=r.id
      UNION ALL
      SELECT r."targetId",v."recordedAt" FROM required r
        JOIN rental_operating_lot_portions p ON p."tenantId"=${tenantId} AND p."workspaceId"=${workspaceId} AND p."lotId"=r.id
        LEFT JOIN rental_operating_lot_roots root
          ON root."tenantId"=p."tenantId" AND root."workspaceId"=p."workspaceId" AND root.id=p."rootId"
        LEFT JOIN rental_asset_acquisitions acquisition ON acquisition."tenantId"=root."tenantId"
          AND acquisition."workspaceId"=root."workspaceId" AND acquisition.id=root."acquisitionId"
        LEFT JOIN rental_receipt_costs cost ON cost."tenantId"=root."tenantId"
          AND cost."workspaceId"=root."workspaceId" AND cost.id=root."claimId"
        CROSS JOIN LATERAL (VALUES
          (${originalAssetTime(sql`root.body->>'recordedAt'`)},true),
          (${originalAssetTime(sql`acquisition.body->>'updatedAt'`)},true),
          (${originalAssetTime(sql`cost.body->>'recordedAt'`)},cost.id IS NOT NULL)) v("recordedAt",applies)
        WHERE v.applies
    ) SELECT id,max("recordedAt") AS "recordedAt",bool_or("recordedAt" IS NULL) AS unknown FROM facts GROUP BY id`;
  const objectChanges = await tx.$queryRaw<ChangeRow[]>(objects);
  const dependencies = await tx.$queryRaw<ChangeRow[]>(sql`WITH requested AS MATERIALIZED (${selected}),
    claim_targets AS MATERIALIZED (
      SELECT r.id,claim.id AS "claimId" FROM requested r CROSS JOIN LATERAL jsonb_array_elements_text(r."claimIds") claim(id)
      UNION
      SELECT r.id,c.id FROM rental_asset_acquisition_claims c JOIN requested r ON c."sourceId"=r."registrationId"
        WHERE ${kind}='asset' AND c."tenantId"=${tenantId} AND c."workspaceId"=${workspaceId} AND c."sourceType"='asset_onboarding'
    ), scoped_works AS MATERIALIZED (
      SELECT w.id,w."assetId",w."itemGroupId",w."locationId",w."createdAt",w."updatedAt",cost.id AS "costId",
        ${originalAssetTime(sql`cost.body->>'recordedAt'`)} AS "costAt" FROM rental_work_orders w
      LEFT JOIN rental_work_order_costs cost ON cost."tenantId"=w."tenantId" AND cost."workspaceId"=w."workspaceId" AND cost.id=w.id
      WHERE w."tenantId"=${tenantId} AND w."workspaceId"=${workspaceId}
    ), work_targets AS MATERIALIZED (
      SELECT r.id,work.id AS "workId" FROM requested r CROSS JOIN LATERAL jsonb_array_elements_text(r."workIds") work(id)
      UNION
      SELECT r.id,w.id FROM scoped_works w JOIN requested r ON w."assetId"=r.id WHERE ${kind}='asset'
      UNION
      SELECT r.id,w.id FROM scoped_works w JOIN requested r ON w."itemGroupId"=r."groupId" AND w."locationId"=r."locationId"
        AND w."updatedAt">=(r."startAt"::timestamptz AT TIME ZONE 'UTC')
        AND (r."endAt" IS NULL OR w."createdAt"<(r."endAt"::timestamptz AT TIME ZONE 'UTC'))
        -- 已明确到批的工单由 workIds 逐笔核对。同池其他批次晚确认的费用不能改写本批截止版本。
        WHERE ${kind}='lot' AND w."assetId" IS NULL AND NOT EXISTS (
          SELECT 1 FROM rental_preventive_actions pa JOIN rental_preventive_cycles pc ON pc."tenantId"=pa."tenantId"
            AND pc."workspaceId"=pa."workspaceId" AND pc."cycleId"=pa."cycleId" AND pc.kind='lot'
          WHERE pa."tenantId"=${tenantId} AND pa."workspaceId"=${workspaceId} AND pa."workOrderId"=w.id
            AND pa.action='arrange' AND pc."targetId"<>r.id)
    ), work_events AS MATERIALIZED (
      SELECT e.body#>'{before,shares}' AS before,e.body#>'{after,shares}' AS after,
        ${originalAssetTime(sql`e.body#>>'{after,recordedAt}'`)} AS "recordedAt" FROM rental_work_order_cost_events e
      WHERE ${kind}='asset' AND e."tenantId"=${tenantId} AND e."workspaceId"=${workspaceId}
    ), order_targets AS MATERIALIZED (
      SELECT r.id,original.id AS "orderId" FROM requested r CROSS JOIN LATERAL jsonb_array_elements_text(r."orderIds") original(id)
    ), order_ids AS MATERIALIZED (
      SELECT DISTINCT "orderId" AS id FROM order_targets
    ), cash_versions AS MATERIALIZED (
      SELECT f."orderId",f."createdAt" AS "recordedAt" FROM rental_funding_events f JOIN order_ids o ON o.id=f."orderId"
        WHERE f."tenantId"=${tenantId} AND f."workspaceId"=${workspaceId}
      UNION ALL
      SELECT p."orderId",v."recordedAt" FROM rental_offline_payment_registrations p JOIN order_ids o ON o.id=p."orderId"
        CROSS JOIN LATERAL (VALUES (p."registeredAt",true),
          (p."confirmedAt",p."confirmedAt" IS NOT NULL OR p.status='confirmed')) v("recordedAt",applies)
        WHERE p."tenantId"=${tenantId} AND p."workspaceId"=${workspaceId}
          AND v.applies
    ), pool_orders AS MATERIALIZED (
      SELECT DISTINCT a."itemGroupId",reservation."locationId",o."updatedAt",o."createdAt" FROM rental_orders o
      JOIN rental_allocations a ON a."orderId"=o.id
      JOIN rental_reservations reservation ON reservation."tenantId"=o."tenantId" AND reservation."workspaceId"=o."workspaceId"
        AND reservation."orderId"=o.id AND reservation."orderLineId"=a."orderLineId" AND reservation."itemGroupId"=a."itemGroupId"
      WHERE ${kind}='lot' AND o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId}
        AND a."assetId" IS NULL AND a.status IN ('picked_up','returned')
    ), transfer_versions AS MATERIALIZED (
      -- 发运有独立事件，在途和签收单独参与截止核对。旧无时区列沿原证据规则验证。
      SELECT r.id,CASE WHEN ${transferEvidence} IS TRUE
        AND t.body @> jsonb_build_object('id',t.id,'tenantId',t."tenantId",'workspaceId',t."workspaceId",
          'assetId',t."assetId",'revision',t.revision,'status',t.status)
        AND length(btrim(t.body->>'fromLocationId'))>0 AND length(btrim(t.body->>'toLocationId'))>0
        AND t.body->>'fromLocationId'<>t.body->>'toLocationId'
        AND ${scope.locations === undefined ? sql`true` : sql`
          t.body->>'fromLocationId' IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(scope.locations)} AS JSONB)))
          AND t.body->>'toLocationId' IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(scope.locations)} AS JSONB)))`}
        THEN ${originalAssetTime(sql`t.body->>'updatedAt'`)} END AS "recordedAt"
      FROM requested r JOIN rental_asset_transfers t ON t."tenantId"=${tenantId}
        AND t."workspaceId"=${workspaceId} AND t."assetId"=r.id WHERE ${kind}='asset'
    ), changes AS (
      SELECT r.id,v."recordedAt" FROM claim_targets r LEFT JOIN rental_asset_acquisition_claims c
        ON c."tenantId"=${tenantId} AND c."workspaceId"=${workspaceId} AND c.id=r."claimId"
      LEFT JOIN rental_asset_acquisitions a
        ON a."tenantId"=c."tenantId" AND a."workspaceId"=c."workspaceId" AND a.id=c."acquisitionId"
      LEFT JOIN rental_receipt_costs cost ON cost."tenantId"=c."tenantId" AND cost."workspaceId"=c."workspaceId" AND cost.id=c.id
      CROSS JOIN LATERAL (VALUES (${originalAssetTime(sql`a.body->>'updatedAt'`)},true),
        (${originalAssetTime(sql`cost.body->>'recordedAt'`)},cost.id IS NOT NULL)) v("recordedAt",applies)
      WHERE v.applies
      UNION ALL
      SELECT r.id,v."recordedAt" FROM work_targets r LEFT JOIN scoped_works w ON w.id=r."workId"
        CROSS JOIN LATERAL (VALUES (w."updatedAt",true),(w."costAt",w."costId" IS NOT NULL)) v("recordedAt",applies)
        WHERE v.applies
      UNION ALL
      SELECT r.id,e."recordedAt" FROM work_events e CROSS JOIN LATERAL jsonb_array_elements(
        (CASE WHEN jsonb_typeof(e.before)='array' THEN e.before ELSE '[]'::jsonb END) ||
        (CASE WHEN jsonb_typeof(e.after)='array' THEN e.after ELSE '[]'::jsonb END)) share(body)
        JOIN requested r ON share.body->'assetId'=to_jsonb(r.id)
      UNION ALL
      SELECT r.id,o."updatedAt" FROM pool_orders o JOIN requested r ON o."itemGroupId"=r."groupId" AND o."locationId"=r."locationId"
        AND o."updatedAt">=(r."startAt"::timestamptz AT TIME ZONE 'UTC')
        AND (r."endAt" IS NULL OR o."createdAt"<(r."endAt"::timestamptz AT TIME ZONE 'UTC'))
      UNION ALL
      SELECT r.id,c."recordedAt" FROM order_targets r JOIN cash_versions c ON c."orderId"=r."orderId"
      UNION ALL
      SELECT r.id,o."updatedAt" FROM order_targets r LEFT JOIN rental_orders o
        ON o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} AND o.id=r."orderId"
      UNION ALL
      SELECT id,"recordedAt" FROM transfer_versions
      UNION ALL
      SELECT r.id,${originalAssetTime(sql`e.body->>'updatedAt'`)} AS "recordedAt"
        FROM rental_asset_exits e JOIN requested r ON e."targetId"=r.id
        WHERE e."tenantId"=${tenantId} AND e."workspaceId"=${workspaceId} AND e.kind=${kind}
      UNION ALL
      SELECT r.id,s."updatedAt" FROM requested r CROSS JOIN rental_tenant_business_settings s
        WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId}
    ) SELECT id,max("recordedAt") AS "recordedAt",bool_or("recordedAt" IS NULL) AS unknown FROM changes GROUP BY id`);
  for (const row of [...objectChanges, ...dependencies]) {
    const change = changes.get(row.id);
    if (!change) throw new ServiceUnavailableException("经营来源截止核对超出原目标范围");
    change.unknown ||= row.unknown;
    if (row.recordedAt !== null) {
      const at = row.recordedAt.getTime();
      if (!Number.isFinite(at)) change.unknown = true;
      else change.latestAt = Math.max(change.latestAt, at);
    }
  }
  const objectsRead = new Set(objectChanges.map(row => row.id));
  for (const [id, change] of changes) {
    if (!objectsRead.has(id) || !Number.isFinite(change.latestAt)) change.unknown = true;
  }
  return changes;
}
