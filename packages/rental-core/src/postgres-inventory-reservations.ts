/** 在调用方原事务内读取有效预占、实物分配和管控。周期复核只取原订单涉及的库存池。 */
import { ServiceUnavailableException } from "@nestjs/common";
import type { $Enums, Prisma } from "@prisma/client";
import { empty, join, sqltag as sql } from "@prisma/client/runtime/library";
import { ACTIVE_ASSIGNMENTS } from "./allocation-policy";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import { readReservationLoads, reservationPeriods } from "./postgres-dispatch-occupancy";
import { readAssetControlReservations } from "./postgres-asset-control-read";
import type { ActiveReservationRow } from "./postgres-core-facts";

export const ACTIVE_RESERVATION_STATES: $Enums.RentalReservationState[] = ["SOFT", "CONFIRMED", "FULFILLED"];

type Pool = Pick<ActiveReservationRow, "itemGroupId" | "locationId">;
type OrderScope = { itemGroupIds: string[]; locationIds: string[] } | { pools: readonly Pool[] };
type InventoryReservationScope = OrderScope & { assetIds: string[] };

/** 配货保留地点与型号的对应关系，避免另一门店的同型在途原件影响本次裁定。 */
export function inventoryPoolsByLocation(pools: readonly Pool[]) {
  const groups = new Map<string, Set<string>>();
  for (const { locationId, itemGroupId } of pools) {
    const ids = groups.get(locationId) ?? new Set<string>();
    ids.add(itemGroupId);
    groups.set(locationId, ids);
  }
  return groups;
}

export function inventoryPoolWhere(pools: readonly Pool[]) {
  return { OR: [...inventoryPoolsByLocation(pools)].map(([locationId, ids]) => ({ locationId, itemGroupId: { in: [...ids] } })) };
}

/** 只有软预占按期限失效。已交付或在途的实物不能因为旧行残留截止而漏算。 */
export function activeReservationFilter(now: Date): Prisma.RentalReservationWhereInput {
  return { status: { in: ACTIVE_RESERVATION_STATES },
    OR: [{ status: { not: "SOFT" } }, { expiresAt: null }, { expiresAt: { gte: now } }] };
}

/** 同一套装父行有多条组件预占。优先取原预占号，旧分配缺型号时沿当前实物核对唯一组件。 */
export async function readReservationAssetIds(client: Pick<RentalCoreFactTransaction, "$queryRaw">,
  tenantId: string, workspaceId: string, reservations: readonly { id: string; quantity: number; releasedQuantity: number }[], limit?: number) {
  const result = new Map<string, string[]>();
  const ids = reservations.filter(row => row.quantity > row.releasedQuantity).map(row => row.id);
  if (!ids.length) return result;
  const rows = await client.$queryRaw<Array<{ reservationId: string; orderId: string; assetId: string; verified: boolean }>>(sql`
    WITH active AS (
      SELECT id,"tenantId","workspaceId","orderId","orderLineId","itemGroupId","locationId" FROM rental_reservations
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
        AND id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
    )
    SELECT r.id AS "reservationId",r."orderId",a."assetId",
      (a.quantity=1 AND u."itemGroupId"=r."itemGroupId" AND (a."itemGroupId" IS NULL OR a."itemGroupId"=r."itemGroupId")
        AND (a.metadata->>'reservationId' IS NULL OR a.metadata->>'reservationId'=r.id)
        AND (a.metadata->>'locationId' IS NULL OR a.metadata->>'locationId'=r."locationId")) IS TRUE AS verified
    FROM active r JOIN rental_orders o ON o.id=r."orderId"
      AND o."tenantId"=r."tenantId" AND o."workspaceId"=r."workspaceId"
    JOIN rental_allocations a ON a."orderId"=r."orderId" AND a."orderLineId"=r."orderLineId"
      AND a.status IN (${join(ACTIVE_ASSIGNMENTS)}) AND a."assetId" IS NOT NULL
    LEFT JOIN rental_assets u ON u.id=a."assetId" AND u."tenantId"=r."tenantId" AND u."workspaceId"=r."workspaceId"
    -- 只有同一观察时点仍有余量的原号才可排除另一份分配。已释放、过期或错店的旧号必须留给上方核验。
    LEFT JOIN active linked ON linked.id=a.metadata->>'reservationId' AND linked."orderId"=r."orderId"
      AND linked."orderLineId"=r."orderLineId" AND linked."itemGroupId"=r."itemGroupId" AND linked."locationId"=r."locationId"
    WHERE linked.id=r.id OR linked.id IS NULL AND (a."itemGroupId"=r."itemGroupId" OR u."itemGroupId"=r."itemGroupId")
    ORDER BY r.id,a.id ${limit === undefined ? empty : sql`LIMIT ${limit + 1}`}`);
  if (limit !== undefined && rows.length > limit) throw new ServiceUnavailableException("排班分配超出读取上限");
  const used = new Set<string>();
  for (const row of rows) {
    const key = JSON.stringify([row.orderId, row.assetId]);
    if (!row.verified || used.has(key)) throw new ServiceUnavailableException("原单实物无法唯一对应有效预占，请核对分配和型号");
    used.add(key);
    const assigned = result.get(row.reservationId) ?? [];
    assigned.push(row.assetId);
    result.set(row.reservationId, assigned);
  }
  return result;
}

export async function readInventoryReservations(client: RentalCoreFactTransaction, tenantId: string, workspaceId: string,
  now: Date, scope?: InventoryReservationScope): Promise<ActiveReservationRow[]> {
  const reservations = await readOrderReservations(client, tenantId, workspaceId, now, scope);
  const controls = await readAssetControlReservations(client, tenantId, workspaceId, scope?.assetIds);
  return [...reservations, ...controls];
}

/** 召回另核原件的管控和在途，不需要重复载入整个空间的限制。 */
export async function readOrderReservations(client: RentalCoreFactTransaction, tenantId: string, workspaceId: string,
  now: Date, scope?: OrderScope): Promise<ActiveReservationRow[]> {
  const selection = scope && ("pools" in scope ? inventoryPoolWhere(scope.pools)
    : { itemGroupId: { in: scope.itemGroupIds }, locationId: { in: scope.locationIds } });
  const rows = await client.rentalReservation.findMany({
    where: {
      tenantId, workspaceId,
      ...(selection && { AND: selection }),
      ...activeReservationFilter(now)
    },
    select: {
      id: true, orderId: true, itemGroupId: true, locationId: true,
      quantity: true, releasedQuantity: true, startAt: true, endAt: true, status: true,
      order: { select: { id: true, ruleSnapshot: true, fulfillmentMode: true } }
    }
  });
  const [loads, assignments] = await Promise.all([
    readReservationLoads(client, tenantId, workspaceId, now, rows),
    readReservationAssetIds(client, tenantId, workspaceId, rows)
  ]);
  return rows.flatMap(row => reservationPeriods(row, now, loads, assignments.get(row.id) ?? [])
    .map(({ quantity, assetIds, period }) => ({
      orderId: row.orderId, itemGroupId: row.itemGroupId, locationId: row.locationId, quantity, assetIds, ...period
    })));
}
