/** 人工管控原事实读取；库存出口合并同车管控与在途调拨区间。计划结束不会截断未解除占用。 */
import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql, join, empty } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { RentalAssetControl } from "./asset-controls";
import type { RentalWorkOrder } from "./contracts";
import { readAssetTransfers, assetTransferPeriods } from "./postgres-asset-transfer-read";
import { assertAssetControlType, assetControlOccupancies } from "./asset-control-policy";
import { matchesAssetTime } from "./postgres-asset-control-time";

export interface AssetControlRow {
  id: string; tenantId: string; workspaceId: string; assetId: string; status: string;
  startAt: Date; endedAt: Date | null; blocksRental: boolean | number; workOrderId: string | null;
  revision: number; body: unknown; createdAt: Date; updatedAt: Date; linked: boolean | null;
}

/** c 是原管控行。开始、阻租策略与关联工单在创建时冻结，延期只能改变计划，结束须有本次解除或取消原件。 */
const controlEvidence = sql`(
  SELECT CASE WHEN latest.id IS NULL OR c.revision>1 AND prior.id IS NULL THEN NULL ELSE coalesce(
    opened."createdAt"=c."createdAt" AND latest."createdAt"=c."updatedAt"
    AND opened.body @> jsonb_build_object('id',opened.id,'controlId',c.id,'revision',1,'createdAt',c.body->'createdAt',
      'actorUserId',c.body->'createdBy','action',CASE WHEN c.body->'emergency'='true'::jsonb THEN 'emergency' ELSE 'create' END)
    AND opened.body->'after' @> jsonb_build_object('revision',1,'status','active','updatedAt',c.body->'createdAt')
    AND NOT (opened.body->'after' ? 'endedAt')
    AND ((opened.body->'after') - '{status,revision,plannedEndAt,updatedAt}'::text[])=
      (c.body - '{status,revision,plannedEndAt,endedAt,updatedAt}'::text[])
    AND latest.body->'after'=c.body AND latest.body @> jsonb_build_object('id',latest.id,'controlId',c.id,
      'revision',c.revision,'createdAt',c.body->'updatedAt')
    AND (c.revision=1 OR latest.body->'before'=prior.body->'after' AND latest.body#>>'{before,status}'='active'
      AND latest.body#>>'{before,id}'=c.id AND latest.body#>'{before,revision}'=to_jsonb(c.revision-1)
      AND latest.body->>'action'=CASE c.status WHEN 'cancelled' THEN 'cancel' WHEN 'released' THEN 'release' ELSE 'extend' END)
    AND (c.status='active' OR c."endedAt"=latest."createdAt"), false) END
  FROM rental_asset_control_events opened
  LEFT JOIN rental_asset_control_events latest ON latest."tenantId"=opened."tenantId" AND latest."workspaceId"=opened."workspaceId"
    AND latest."objectId"=opened."objectId" AND latest.revision=c.revision
  LEFT JOIN rental_asset_control_events prior ON prior."tenantId"=opened."tenantId" AND prior."workspaceId"=opened."workspaceId"
    AND prior."objectId"=opened."objectId" AND prior.revision=c.revision-1
  WHERE opened."tenantId"=c."tenantId" AND opened."workspaceId"=c."workspaceId" AND opened."objectId"=c.id AND opened.revision=1
)`;

// 冲突订单只从具备订单权限的原冲突读口取，库存、经营时间和工单来源都不需要整份列表。
export const controlFields = sql`c.id,c."tenantId",c."workspaceId",c."assetId",c.status,c."startAt",c."endedAt",
  c."blocksRental",c."workOrderId",c.revision,c.body,c."createdAt",c."updatedAt",${controlEvidence} AS linked`;

export function decodeAssetControl(row: AssetControlRow): RentalAssetControl {
  const body = (typeof row.body === "string" ? JSON.parse(row.body) : structuredClone(row.body)) as RentalAssetControl;
  if (!body || body.id !== row.id || body.tenantId !== row.tenantId || body.workspaceId !== row.workspaceId
    || body.assetId !== row.assetId || body.status !== row.status || body.revision !== row.revision
    || !matchesAssetTime(row.startAt, body.startAt, row.linked) || !matchesAssetTime(row.endedAt, body.endedAt, row.linked)
    || !matchesAssetTime(row.createdAt, body.createdAt, row.linked) || !matchesAssetTime(row.updatedAt, body.updatedAt, row.linked)
    || body.createdAt > body.startAt || body.createdAt > body.updatedAt || body.endedAt && body.endedAt !== body.updatedAt
    || body.status === "cancelled" && body.endedAt! >= body.startAt
    || body.policy?.blocksRental !== Boolean(row.blocksRental) || (body.workOrderId ?? null) !== row.workOrderId
    || !["active", "cancelled", "released"].includes(body.status) || body.policy.requiresWorkOrder && !body.workOrderId
    || !Number.isSafeInteger(body.revision) || body.revision < 1 || typeof body.emergency !== "boolean" || typeof body.conflictsPending !== "boolean"
    || body.status === "active" && Boolean(body.endedAt) || body.status !== "active" && !body.endedAt
    || body.status === "released" && Date.parse(body.endedAt!) < Date.parse(body.startAt))
    throw new ConflictException("人工管控原事实与索引不一致");
  assertAssetControlType(body.policy);
  return body;
}
export async function readAssetControls(client: Pick<RentalCoreFactTransaction, "$queryRaw">, tenantId: string, workspaceId: string,
  assetIds?: readonly string[], activeOnly = false): Promise<RentalAssetControl[]> {
  if (assetIds && !assetIds.length) return [];
  const rows = await client.$queryRaw<AssetControlRow[]>(sql`SELECT ${controlFields} FROM rental_asset_controls c
    WHERE "tenantId" = ${tenantId} AND "workspaceId" = ${workspaceId}
      ${assetIds ? sql`AND "assetId" IN (${join([...assetIds])})` : empty}
      ${activeOnly ? sql`AND status = 'active'` : empty}
    ORDER BY id LIMIT 10001`);
  if (rows.length > 10000) throw new ServiceUnavailableException("人工管控事实超出读取上限，请缩小资产范围");
  const scope = assetIds && new Set(assetIds);
  if (rows.some(row => row.tenantId !== tenantId || row.workspaceId !== workspaceId || scope && !scope.has(row.assetId)))
    throw new ConflictException("人工管控不属于本次库存范围");
  if (activeOnly && rows.some(row => !row.linked)) throw new ServiceUnavailableException("生效管控缺少一致的创建或变更依据");
  return rows.map(decodeAssetControl);
}
export async function readAssetControlReservations(client: Pick<RentalCoreFactTransaction, "$queryRaw" | "rentalAsset">,
  tenantId: string, workspaceId: string, assetIds?: readonly string[]) {
  const controls = await readAssetControls(client, tenantId, workspaceId, assetIds, true);
  const transfers = await readAssetTransfers(client, tenantId, workspaceId, assetIds, true);
  if (!controls.length && !transfers.length) return [];
  // 原维护/停用已经从总容量排除，不能重复扣减。地点使用当前资产，移动不能绕过原限制。
  const assets = await client.rentalAsset.findMany({ where: { tenantId, workspaceId,
    id: { in: [...new Set([...controls, ...transfers].map(row => row.assetId))] }, status: { notIn: ["MAINTENANCE", "DISABLED"] } },
    select: { id: true, itemGroupId: true, locationId: true } });
  const byId = new Map(assets.map(row => [row.id, row]));
  // 保留原占用来源分类供旧准入排除后重算完整限制；调拨详情由独立原事实读口解释。
  return assetControlOccupancies(controls, assetTransferPeriods(transfers)).flatMap(period => {
    const asset = byId.get(period.assetId);
    return asset ? [{ assetIds: [asset.id], itemGroupId: asset.itemGroupId, locationId: asset.locationId,
      quantity: 1, startAt: period.startAt, endAt: period.endAt, source: "asset_control" as const }] : [];
  });
}

/** 原工单列表先取得受权对象，此处只补这些工单的来源，不扩大为资产管控列表权。 */
export async function readWorkOrderControlSources(client: Pick<RentalCoreFactTransaction, "$queryRaw">, tenantId: string, workspaceId: string,
  workOrders: ReadonlyArray<Pick<RentalWorkOrder, "id" | "assetId">>) {
  const result = new Map<string, NonNullable<RentalWorkOrder["assetControl"]>>();
  for (let offset = 0; offset < workOrders.length; offset += 200) {
    const batch = workOrders.slice(offset, offset + 200);
    const rows = await client.$queryRaw<AssetControlRow[]>(sql`SELECT ${controlFields} FROM rental_asset_controls c
      WHERE "tenantId" = ${tenantId} AND "workspaceId" = ${workspaceId} AND "workOrderId" IN (${join(batch.map(row => row.id))}) LIMIT 201`);
    if (rows.length > batch.length) throw new ConflictException("养护工单的管控来源不唯一");
    const byId = new Map(batch.map(work => [work.id, work]));
    for (const row of rows) {
      const work = row.workOrderId && byId.get(row.workOrderId);
      if (!work || work.assetId !== row.assetId || row.tenantId !== tenantId || row.workspaceId !== workspaceId || result.has(work.id))
        throw new ConflictException("养护工单的管控来源不一致");
      const control = decodeAssetControl(row);
      result.set(work.id, { id: control.id, status: control.status, startAt: control.startAt,
        releaseRequiresAcceptance: control.policy.releaseRequiresAcceptance });
    }
  }
  return result;
}
