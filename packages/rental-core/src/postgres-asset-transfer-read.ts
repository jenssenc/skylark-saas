/** 调拨原文与索引共同核对，供当前授权读口和原库存事务消费。缺表/坏事实不能当作未占用。 */
import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql, join, empty } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { RentalAssetTransfer } from "./asset-transfers";
import { ASSET_CONTROL_UNRELEASED_END } from "./asset-control-policy";
import { matchesAssetTime, originalAssetTime } from "./postgres-asset-control-time";
import { requestFingerprint } from "./postgres-idempotency";
export interface AssetTransferRow {
  id: string; tenantId: string; workspaceId: string; assetId: string; activeAssetId: string | null;
  status: string; revision: number; dispatchedAt: Date; endedAt: Date | null; updatedAt: Date; body: unknown;
  linked: boolean | null;
}

/** t 是原调拨行。两次操作可来自不同时区的连接，各自只核本次写入的列与事件。 */
export const transferEvidence = sql`(
  SELECT CASE WHEN t.revision=2 AND arrival.id IS NULL THEN NULL ELSE coalesce(
    (sent."createdAt"=t."dispatchedAt" OR (
      -- 旧发运事件原样保留。签收时仅在旧列晚于实际到达、两次原文都能印证 UTC 时才可能修正发运列。
      t.revision=2 AND sent."createdAt">t."endedAt" AND sent."createdAt"<t."dispatchedAt"+interval '16 hours'
      AND extract(milliseconds FROM sent."createdAt")::int % 1000=extract(milliseconds FROM t."dispatchedAt")::int % 1000
      AND t."dispatchedAt"=${originalAssetTime(sql`sent.body->>'createdAt'`)}
      AND t."endedAt"=${originalAssetTime(sql`arrival.body->>'createdAt'`)}))
    AND sent.body @> jsonb_build_object('id',sent.id,'action','dispatch',
      'transferId',t.id,'revision',1,'createdAt',t.body->'dispatchedAt','actorUserId',t.body->'createdBy')
    AND sent.body->'after' @> jsonb_build_object('revision',1,'status','in_transit','updatedAt',t.body->'dispatchedAt')
    AND NOT (sent.body->'after' ? 'endedAt')
    AND CASE WHEN t.status='in_transit' THEN t.revision=1 AND arrival.id IS NULL
        AND t."updatedAt"=sent."createdAt" AND sent.body->'after'=t.body
      ELSE t.revision=2 AND arrival."createdAt"=t."endedAt" AND t."updatedAt"=t."endedAt"
        AND arrival.body @> jsonb_build_object('id',arrival.id,'transferId',t.id,'revision',2,'createdAt',t.body->'endedAt',
          'action',CASE WHEN t.status='received' THEN 'receive' ELSE 'return_to_source' END)
        AND arrival.body->'before'=sent.body->'after' AND arrival.body->'after'=t.body
        AND (t.body - '{revision,status,endedAt,updatedAt}'::text[])=
            ((sent.body->'after') - '{revision,status,updatedAt}'::text[]) END, false) END
  FROM rental_asset_transfer_events sent LEFT JOIN rental_asset_transfer_events arrival ON arrival."tenantId"=sent."tenantId"
    AND arrival."workspaceId"=sent."workspaceId" AND arrival."transferId"=sent."transferId" AND arrival.revision=2
  WHERE sent."tenantId"=t."tenantId" AND sent."workspaceId"=t."workspaceId" AND sent."transferId"=t.id AND sent.revision=1
)`;

export function decodeAssetTransfer(row: AssetTransferRow): RentalAssetTransfer {
  const body = (typeof row.body === "string" ? JSON.parse(row.body) : structuredClone(row.body)) as RentalAssetTransfer;
  if (!body || body.id !== row.id || body.tenantId !== row.tenantId || body.workspaceId !== row.workspaceId
    || body.assetId !== row.assetId || body.status !== row.status || body.revision !== row.revision
    || !matchesAssetTime(row.dispatchedAt, body.dispatchedAt, row.linked) || !matchesAssetTime(row.endedAt, body.endedAt, row.linked)
    || body.updatedAt !== (body.endedAt ?? body.dispatchedAt) || !matchesAssetTime(row.updatedAt, body.updatedAt, row.linked)
    || !["in_transit", "received", "returned"].includes(body.status) || body.revision !== (body.status === "in_transit" ? 1 : 2)
    || !body.fromLocationId || !body.toLocationId || body.fromLocationId === body.toLocationId
    || (body.status === "in_transit" ? Boolean(body.endedAt) || row.activeAssetId !== body.assetId : !body.endedAt || row.activeAssetId !== null)
    || body.endedAt && Date.parse(body.endedAt) < Date.parse(body.dispatchedAt)) throw new ConflictException("调拨原事实与索引不一致");
  return body;
}

/** 只有作为跨店交接依据时才查原操作。发运以资产为目标，签收和返源以调拨单为目标。
 * 仅验证原收据，不能把两次经办人的身份和操作号带出到退出详情。 */
export async function verifyTransferReceipts(client: Pick<RentalCoreFactTransaction, "$queryRaw">, tenantId: string, workspaceId: string,
  transfers: RentalAssetTransfer[]) {
  if (!transfers.length) return [];
  const invalid = () => new ServiceUnavailableException("原调拨发运或签收收据不完整，请核对原操作");
  const byId = new Map(transfers.map(row => [row.id, row]));
  const events = await client.$queryRaw<Array<{ id: string; transferId: string; revision: number; operationId: string; actorUserId: string }>>(sql`
    SELECT id,"transferId",revision,body->>'operationId' AS "operationId",body->>'actorUserId' AS "actorUserId"
    FROM rental_asset_transfer_events WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
      AND "transferId" IN (${join([...byId.keys()])}) AND revision IN (1,2)`);
  if (events.length !== transfers.reduce((count, row) => count + row.revision, 0)) throw invalid();
  const expected = events.map(({ transferId, revision, operationId, actorUserId }) => {
    const transfer = byId.get(transferId);
    if (!transfer || revision > transfer.revision || !actorUserId || !operationId || !/^[A-Za-z0-9_-]{1,128}$/u.test(operationId)) throw invalid();
    const dispatch = revision === 1;
    const action = dispatch ? "dispatch" : transfer.status === "received" ? "receive" : "return_to_source";
    const response = { tenantId, workspaceId, actorUserId, targetId: dispatch ? transfer.assetId : transferId,
      ...(dispatch && { locationIds: [transfer.fromLocationId, transfer.toLocationId] }),
      receipt: { status: "committed", operationId, action, objectId: transferId, revision } };
    return { action: "asset_transfer." + action, key: requestFingerprint([workspaceId, actorUserId, operationId]), response };
  });
  const [result] = await client.$queryRaw<Array<{ matched: number }>>(sql`
    SELECT COUNT(*)::int AS matched FROM jsonb_to_recordset(CAST(${JSON.stringify(expected)} AS JSONB)) e(action text, key text, response jsonb)
    JOIN rental_order_idempotency_records r ON r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId}
      AND r.action=e.action AND r."idempotencyKey"=e.key AND r.status='succeeded' AND r."orderId" IS NULL AND r.response=e.response`);
  if (result?.matched !== expected.length) throw invalid();
  return events.map(({ id, transferId, revision }) => ({ id, transferId, revision }));
}

export async function readAssetTransfers(client: Pick<RentalCoreFactTransaction, "$queryRaw">, tenantId: string, workspaceId: string,
  assetIds?: readonly string[], activeOnly = false, evidenceSince?: Date): Promise<RentalAssetTransfer[]> {
  if (assetIds && !assetIds.length) return [];
  const rows = await client.$queryRaw<AssetTransferRow[]>(sql`SELECT t.*, ${transferEvidence} AS linked FROM rental_asset_transfers t
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
    ${assetIds ? sql`AND "assetId" IN (${join([...assetIds])})` : empty}
    ${activeOnly ? sql`AND status='in_transit'` : empty} ORDER BY id LIMIT 10001`);
  if (rows.length > 10000) throw new ServiceUnavailableException("调拨事实超过读取上限，请缩小资产范围");
  const scope = assetIds && new Set(assetIds);
  if (rows.some(row => row.tenantId !== tenantId || row.workspaceId !== workspaceId || scope && !scope.has(row.assetId)))
    throw new ConflictException("调拨事实不属于本次范围");
  if (activeOnly && rows.some(row => !row.linked)) throw new ServiceUnavailableException("在途调拨缺少一致的发运依据");
  const transfers = rows.map(decodeAssetTransfer);
  // 退出及采购返还以原文时刻重建保管链。即使索引恰好对时，也须有对应的发运和签收事件。
  if (evidenceSince) {
    const completed: RentalAssetTransfer[] = [];
    for (const [index, row] of transfers.entries()) {
      if (row.endedAt && Date.parse(row.endedAt) < evidenceSince.getTime()) continue;
      if (!rows[index].linked) throw new ServiceUnavailableException("调拨发运或签收依据不完整，请核对原交接");
      if (row.endedAt) completed.push(row);
    }
    await verifyTransferReceipts(client, tenantId, workspaceId, completed);
  }
  return transfers;
}
export function assetTransferPeriods(transfers: readonly RentalAssetTransfer[]) {
  return transfers.map(row => ({ assetId: row.assetId, startAt: row.dispatchedAt,
    endAt: row.status === "in_transit" ? ASSET_CONTROL_UNRELEASED_END : row.endedAt! }));
}
