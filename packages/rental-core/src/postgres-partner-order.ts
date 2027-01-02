/** 周期承诺与原单续租共用同一份有效预占。只有换货原件、实领和新预占一致时，才将换入件的授权起点移到交接时。 */
import { ConflictException } from "@nestjs/common";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { ACTIVE_ASSIGNMENTS } from "./allocation-policy";
import { allocationPickupReceiptSchema } from "./allocation-pickup-evidence";
import { rentalOrderDueAt } from "./carrier-shipment";
import { RentalInventoryMode, type RentalFulfillmentMode, type RentalRuleConfig } from "./contracts";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import { bufferedRentalPeriod } from "./occupancy";
import { requestFingerprint } from "./postgres-idempotency";
import type { PartnerScope } from "./postgres-partner-storage";

export interface PartnerPool { locationId: string; itemGroupId: string }
export const partnerPoolKey = ({ locationId, itemGroupId }: PartnerPool) => JSON.stringify([locationId, itemGroupId]);

interface ExchangeReceipt {
  reservationId: string; allocationId: string; orderLineId: string; exchangeId: string;
  assetId: string | null; quantity: number; startAt: string; handoverHash: string;
}
export interface OrderPool extends PartnerPool {
  mode: RentalInventoryMode; status: "enabled" | "disabled"; quantity: number;
  replacements: ExchangeReceipt[];
}
type OrderRow = Omit<OrderPool, "replacements"> & {
  rule: RentalRuleConfig; fulfillmentMode: RentalFulfillmentMode; returnLocationId: string | null;
  cycle: boolean; assignedCount: number; exchangeCount: number;
  reservationId: string; orderLineId: string; startAt: Date; endAt: Date;
  bookedStartAt: Date; bookedEndAt: Date; effectiveEndAt: Date | null; actualRentalStartAt: Date | null; carrierRentalDueAt: Date | null;
  previousAllocationId: string | null; previousReservationId: string | null; previousPickup: unknown;
  allocationId: string | null; exchangeId: string | null; assetId: string | null; pickup: unknown; verified: boolean | null;
  originalRequest: unknown; requestHash: string | null;
  approved: { receipt: { changeHash: string }; payloadHash: string; change: unknown } | null;
};

const changed = () => new ConflictException("换入交接、领取凭据与当前预占不一致，请核对原订单");

export async function partnerOrderSupply(tx: RentalCoreFactTransaction, { tenantId, workspaceId }: PartnerScope, orderId: string) {
  // 换货只能整行办理。按仍在手的分配定位，已归还的中间换入件不能再次取得额度。
  const rows = await tx.$queryRaw<OrderRow[]>(sql`WITH active AS MATERIALIZED (
    SELECT a.id,a."assetId",a."orderLineId",a."itemGroupId",a.quantity,a.status,a.metadata
    FROM rental_allocations a JOIN rental_orders o ON o.id=a."orderId"
    WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} AND o.id=${orderId}
      AND a.status IN (${join(ACTIVE_ASSIGNMENTS)})
  ), incoming AS (
    SELECT * FROM active WHERE metadata->>'exchangeId' IS NOT NULL OR metadata#>>'{pickupReceipt,basis}'='exchange'
  ) SELECT r.id AS "reservationId",r."itemGroupId",r."locationId",r."orderLineId",r."startAt",r."endAt",
      r.quantity-r."releasedQuantity" AS quantity,g.status,g."inventoryMode"::text AS mode,
      o."ruleSnapshot" AS rule,o."fulfillmentMode",o."returnLocationId",o."startAt" AS "bookedStartAt",o."endAt" AS "bookedEndAt",
      o."effectiveEndAt",o."actualRentalStartAt",o."carrierRentalDueAt",
      outgoing.id AS "previousAllocationId",previous.id AS "previousReservationId",outgoing.metadata->'pickupReceipt' AS "previousPickup",
      EXISTS (SELECT 1 FROM rental_cycle_agreements x WHERE x."tenantId"=o."tenantId" AND x."workspaceId"=o."workspaceId"
        AND x."orderId"=o.id AND x.status='active') AS cycle,
      (SELECT count("assetId")::integer FROM active) AS "assignedCount",(SELECT count(*)::integer FROM incoming) AS "exchangeCount",
      a.id AS "allocationId",a."assetId",a.metadata->'pickupReceipt' AS pickup,c.id AS "exchangeId",
      i."requestHash",CASE WHEN e."changeId" IS NOT NULL THEN
        jsonb_build_object('orderId',o.id,'actorUserId',e."actorUserId",'input',e.request)
        ELSE c.request || jsonb_build_object('orderId',o.id) END AS "originalRequest",
      -- 企业批准换货的回执保存原变更摘要。只在这条分支取原变更，沿原领域对象的 UTC 时间格式回核。
      CASE WHEN e."changeId" IS NOT NULL THEN jsonb_build_object('receipt',e.payload,'payloadHash',e."payloadHash",
        'change',to_jsonb(c) || jsonb_build_object(
          'requestedAt',to_char(c."requestedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'appliedAt',to_char(c."appliedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'createdAt',to_char(c."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))) END AS approved,
      (r.status='fulfilled' AND r."releasedQuantity"=0 AND a.status IN ('picked_up','locked')
        AND a."orderLineId"=r."orderLineId" AND a."itemGroupId"=r."itemGroupId" AND a.quantity=r.quantity
        AND a.metadata->>'locationId'=r."locationId" AND r."createdAt"=r."startAt" AND r."startAt"=c."appliedAt"
        AND r."startAt">=o."startAt" AND r."startAt"<r."endAt" AND c.status='applied' AND c.type='post_pickup_exchange'
        AND c.request->>'orderLineId'=r."orderLineId" AND c.request->>'replacementItemGroupId'=r."itemGroupId"
        AND c.request->'customerConfirmed'='true'::jsonb AND c.request->>'type'=c.type
        -- 旧预占必须由这次整行换货释放。只认原分配上的领取和交回凭据，不按同型号或同数量推定。
        AND outgoing.status='returned' AND outgoing."orderLineId"=r."orderLineId" AND outgoing.quantity=r.quantity
        AND outgoing.metadata->>'exchangeId'=c.id AND outgoing.metadata->'returnReceipt' @> jsonb_build_object(
          'batchId','exchange:' || c.id,'sourceAllocationId',outgoing.id,'orderLineId',r."orderLineId",'quantity',r.quantity,
          'returnedAt',a.metadata#>>'{pickupReceipt,pickedUpAt}')
        AND previous.status='released' AND previous."releasedQuantity"=previous.quantity AND previous.quantity=r.quantity
        AND previous."orderLineId"=r."orderLineId" AND previous."itemGroupId"=outgoing."itemGroupId"
        AND c."beforeSnapshot"->'reservations' @> jsonb_build_array(jsonb_build_object('id',previous.id,'orderLineId',r."orderLineId",
          'itemGroupId',previous."itemGroupId",'locationId',previous."locationId",'quantity',r.quantity,'releasedQuantity',0,'status','fulfilled'))
        AND c."beforeSnapshot"->'allocation' @> jsonb_build_object('id',outgoing.id,'orderId',o.id,'itemGroupId',outgoing."itemGroupId",
          'orderLineId',r."orderLineId",'status','picked_up','quantity',r.quantity,'metadata',jsonb_build_object('reservationId',previous.id))
        AND c."beforeSnapshot"#>'{allocation,metadata,pickupReceipt}'=outgoing.metadata->'pickupReceipt'
        AND (c."beforeSnapshot"#>>'{allocation,assetId}') IS NOT DISTINCT FROM outgoing."assetId"
        AND (c.request->>'replacementAssetId') IS NOT DISTINCT FROM a."assetId"
        AND c.diff#>>'{exchange,executionBasis,effectiveFrom}'=a.metadata#>>'{pickupReceipt,pickedUpAt}'
        AND i.status='succeeded' AND CASE WHEN e."changeId" IS NULL THEN
          i.response#>>'{order,id}'=o.id AND i.response#>>'{order,tenantId}'=o."tenantId"
          AND i.response#>>'{change,id}'=c.id AND i.response#>>'{change,status}'=c.status AND i.response#>>'{change,type}'=c.type
          AND i.response#>>'{change,orderId}'=o.id AND i.response#>>'{change,idempotencyKey}'=c."idempotencyKey"
          AND i.response#>>'{change,tenantId}'=o."tenantId" AND i.response#>>'{change,workspaceId}'=o."workspaceId"
          AND i.response#>'{change,sequence}'=to_jsonb(c.sequence) AND i.response#>>'{order,quoteId}'=o."quoteId"
          AND i.response#>'{change,afterSnapshot}'=c."afterSnapshot" AND i.response#>'{change,beforeSnapshot}'=c."beforeSnapshot"
          AND i.response#>'{change,request}'=c.request AND i.response#>'{change,diff}'=c.diff
          AND i.response#>>'{change,appliedAt}'=a.metadata#>>'{pickupReceipt,pickedUpAt}'
        ELSE i.response=e.payload AND i."requestHash"=e."requestHash" AND e.payload->>'state'='applied'
          AND e.payload->>'requestHash'=e."requestHash" AND e.payload->>'actorUserId'=e."actorUserId"
          AND e.payload->>'changeId'=c.id AND e.payload->>'orderId'=o.id AND e.payload->>'workspaceId'=o."workspaceId"
          AND e.payload->>'coreIdempotencyKey'=c."idempotencyKey" AND e.payload->>'appliedAt'=a.metadata#>>'{pickupReceipt,pickedUpAt}' END
        AND c."afterSnapshot"->'reservations' @> jsonb_build_array(jsonb_build_object('id',r.id,'orderLineId',r."orderLineId",
          'itemGroupId',r."itemGroupId",'locationId',r."locationId",'quantity',r.quantity,'status','fulfilled',
          'createdAt',a.metadata#>>'{pickupReceipt,pickedUpAt}','releasedQuantity',0),
          jsonb_build_object('id',previous.id,'orderLineId',r."orderLineId",'status','released','releasedQuantity',r.quantity))
        AND c."afterSnapshot"->'allocations' @> jsonb_build_array(jsonb_build_object('id',a.id,'orderLineId',r."orderLineId",
          'orderId',o.id,'itemGroupId',r."itemGroupId",'quantity',a.quantity,'metadata',jsonb_build_object('reservationId',r.id,'exchangeId',c.id,
            'pickupReceipt',a.metadata->'pickupReceipt')),jsonb_build_object('id',outgoing.id,'status','returned',
            'metadata',jsonb_build_object('returnReceipt',outgoing.metadata->'returnReceipt')))) AS verified
    FROM rental_reservations r JOIN rental_orders o ON o."tenantId"=r."tenantId" AND o."workspaceId"=r."workspaceId" AND o.id=r."orderId"
    JOIN rental_item_groups g ON g."tenantId"=r."tenantId" AND g."workspaceId"=r."workspaceId" AND g.id=r."itemGroupId"
    LEFT JOIN incoming a ON a.metadata->>'reservationId'=r.id
    LEFT JOIN rental_order_changes c ON c."tenantId"=o."tenantId" AND c."workspaceId"=o."workspaceId"
      AND c."orderId"=o.id AND c.id=a.metadata->>'exchangeId'
    LEFT JOIN rental_allocations outgoing ON outgoing."orderId"=o.id AND outgoing.id=c.request->>'allocationId'
    LEFT JOIN rental_reservations previous ON previous."tenantId"=o."tenantId" AND previous."workspaceId"=o."workspaceId"
      AND previous."orderId"=o.id AND previous.id=outgoing.metadata->>'reservationId'
    LEFT JOIN rental_order_idempotency_records i ON i."tenantId"=c."tenantId" AND i."workspaceId"=c."workspaceId"
      AND i."orderId"=c."orderId" AND i."idempotencyKey"=c."idempotencyKey" AND i.action='order.change.post-pickup-exchange'
    LEFT JOIN rental_approved_exchange_executions e ON e."tenantId"=c."tenantId" AND e."workspaceId"=c."workspaceId"
      AND e."orderId"=c."orderId" AND e."changeId"=c.id
    WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId} AND r."orderId"=${orderId}
      AND r.status IN ('soft','confirmed','fulfilled') AND r.quantity>r."releasedQuantity"
    ORDER BY r."itemGroupId",r."locationId",r.id`);
  if (!rows.length || !rows[0].rule) throw new ConflictException("缺少可核的原预占与取还规则");
  const { rule, fulfillmentMode, returnLocationId, cycle, assignedCount, exchangeCount } = rows[0];
  const pools = new Map<string, OrderPool>();
  const seen = new Set<string>();
  for (const row of rows) {
    const { itemGroupId, locationId, mode, status, quantity, reservationId, orderLineId, allocationId, exchangeId, assetId } = row;
    const key = partnerPoolKey(row);
    const pool: OrderPool = pools.get(key) ?? { itemGroupId, locationId, mode, status, quantity: 0, replacements: [] };
    pool.quantity += quantity;
    pools.set(key, pool);
    if (!allocationId) continue;
    const { approved } = row;
    if (approved && (!approved.receipt || requestFingerprint(approved.receipt) !== approved.payloadHash
      || requestFingerprint(approved.change) !== approved.receipt.changeHash)) throw changed();
    const pickup = allocationPickupReceiptSchema.safeParse(row.pickup);
    const previous = allocationPickupReceiptSchema.safeParse(row.previousPickup);
    if (!row.verified || !exchangeId || !row.originalRequest || requestFingerprint(row.originalRequest) !== row.requestHash
      || seen.has(reservationId) || !pickup.success || pickup.data.basis !== "exchange"
      || !previous.success || previous.data.sourceAllocationId !== row.previousAllocationId
      || previous.data.orderLineId !== orderLineId || previous.data.quantity !== quantity
      || Date.parse(previous.data.pickedUpAt) > row.startAt.getTime() || Date.parse(previous.data.recordedAt) > Date.parse(pickup.data.recordedAt)
      || row.endAt.toISOString() !== rentalOrderDueAt({ ...row, startAt: row.bookedStartAt, endAt: row.bookedEndAt })
      || pickup.data.batchId !== exchangeId || pickup.data.sourceAllocationId !== allocationId
      || pickup.data.orderLineId !== orderLineId || pickup.data.quantity !== quantity
      || Date.parse(pickup.data.pickedUpAt) !== row.startAt.getTime() || Date.parse(pickup.data.recordedAt) > Date.now()
      || (mode === RentalInventoryMode.Serialized ? !assetId || quantity !== 1 : mode !== RentalInventoryMode.Quantity || assetId !== null))
      throw changed();
    seen.add(reservationId);
    const { startAt } = bufferedRentalPeriod(pickup.data.pickedUpAt, row.endAt.toISOString(), rule);
    const handoverHash = requestFingerprint([row.requestHash, row.previousReservationId, previous.data, pickup.data]);
    pool.replacements.push({ reservationId, allocationId, orderLineId, exchangeId, assetId, quantity, startAt, handoverHash });
  }
  if (seen.size !== exchangeCount) throw changed();
  return { rule, fulfillmentMode, returnLocationId, cycle, assignedCount, pools };
}
