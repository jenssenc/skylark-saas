/** 包裹清单与原里程碑成功收据同事务保存。只核调用方已获权原单，不回填旧单、不释放在途占用。 */
import { ConflictException, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { getRequestLocationIds } from "@rental-os/platform-server/request-identity";
import { z } from "zod";
import { getRentalHumanRequestIdentity } from "./server-fact-context";
import { requestFingerprint } from "./postgres-idempotency";
import { assertCarrierAwaitingIntake } from "./postgres-dispatch-occupancy";
import { rentalCarrierParcelRequest, rentalCarrierParcelSnapshot, type RentalCarrierParcelRequest,
  type RentalCarrierParcelSnapshot } from "./carrier-parcel-contents";
import type { RentalOrder } from "./contracts";
import type { RentalCoreFactTransaction } from "./core-fact-storage";

type Scope = { tenantId: string; workspaceId: string };
export interface CarrierParcelEvent extends Scope {
  id: string; orderId: string; type: string; occurredAt: Date | string; createdAt: Date | string;
  carrierName: string; trackingNumber: string; evidenceFileAssetIds: unknown; idempotencyKey: string;
}
type Reader = Pick<RentalCoreFactTransaction, "$queryRaw">;
const iso = (value: Date | string) => new Date(value).toISOString();
const instant = z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)));
const originalEvent = z.object({ id: z.string(), tenantId: z.string(), workspaceId: z.string(), orderId: z.string(),
  type: z.string(), carrierName: z.string(), trackingNumber: z.string(), evidenceFileAssetIds: z.array(z.string()),
  occurredAt: instant, createdAt: instant, idempotencyKey: z.string(), parcelContents: rentalCarrierParcelSnapshot }).passthrough();
const broken = () => new ServiceUnavailableException("原包裹清单与原里程碑收据无法一致核对，请保留原号");
function site(locationId: string) {
  const locations = getRequestLocationIds();
  if (getRentalHumanRequestIdentity()?.locationScope?.mode === "selected" && !locations?.length
    || locations && !locations.includes(locationId)) throw new ForbiddenException("包裹原地点不在当前获权范围");
}
function eventBasis(event: CarrierParcelEvent) {
  const { id, tenantId, workspaceId, orderId, type, carrierName, trackingNumber, evidenceFileAssetIds } = event;
  return { id, tenantId, workspaceId, orderId, type, carrierName, trackingNumber, evidenceFileAssetIds,
    occurredAt: iso(event.occurredAt), createdAt: iso(event.createdAt) };
}
function activeItems(order: RentalOrder, direction: RentalCarrierParcelSnapshot["direction"]) {
  return order.allocations.filter(row => direction === "outbound"
    ? row.status === "locked" || row.status === "allocated" : row.status === "picked_up")
    .map(row => ({ allocationId: row.id, orderLineId: row.orderLineId, itemGroupId: row.itemGroupId,
      assetId: row.assetId ?? null, quantity: row.quantity }))
    .sort((a,b) => a.allocationId < b.allocationId ? -1 : a.allocationId > b.allocationId ? 1 : 0);
}

/** 当前承运原入口按整单发运/交寄；部分实收沿原仓库规则，不能用清单放宽成另一套部分履约。 */
export function assertCarrierParcelItems(order: RentalOrder, contents: RentalCarrierParcelSnapshot) {
  const locationId = contents.direction === "outbound" ? order.fulfillmentLocationId : order.returnLocationId ?? order.fulfillmentLocationId;
  site(locationId);
  if (order.fulfillmentMode !== "carrier_shipping" || contents.locationId !== locationId
    || !isDeepStrictEqual(activeItems(order, contents.direction), contents.items))
    throw new ConflictException("本批原分配、实物、数量或地点与原包裹清单不一致，请核对原件");
}

export async function freezeCarrierParcelContents(tx: RentalCoreFactTransaction, scope: Scope, order: RentalOrder,
  event: CarrierParcelEvent, input: RentalCarrierParcelRequest): Promise<RentalCarrierParcelSnapshot> {
  const identity = structuredClone(getRentalHumanRequestIdentity());
  if (!identity?.userId || identity.isSaasAdmin || identity.tenantId !== scope.tenantId || identity.workspaceId !== scope.workspaceId
    || identity.audience !== "operator" && identity.audience !== "staff"
    || !identity.permissions?.some(code => code === "*" || code === "rental-os:order:operate"))
    throw new ForbiddenException("当前主体不能确认原承运包裹");
  const request = rentalCarrierParcelRequest.parse(input);
  const direction = event.type === "outbound_dispatched" ? "outbound" : event.type === "customer_handoff" ? "collection" : undefined;
  if (!direction || event.tenantId !== scope.tenantId || event.workspaceId !== scope.workspaceId
    || event.orderId !== order.id || order.tenantId !== scope.tenantId || iso(order.updatedAt) !== request.orderUpdatedAt)
    throw new ConflictException("原订单或分配版本已变化，请重新核对本次包裹清单");
  site(order.fulfillmentLocationId); site(order.returnLocationId ?? order.fulfillmentLocationId);
  const items = activeItems(order, direction), at = Date.parse(iso(event.occurredAt));
  if (Date.parse(order.updatedAt) > at || at > Date.parse(iso(event.createdAt)))
    throw new ConflictException("发生时点早于原单现有修订或晚于登记，包裹历史内容待核");
  if (!isDeepStrictEqual(request.items, items.map(({ allocationId, quantity }) => ({ allocationId, quantity }))))
    throw new ConflictException("包裹清单须逐项确认本次整单原分配及实际数量");
  if (direction === "collection") await assertCarrierAwaitingIntake(tx, scope.tenantId, scope.workspaceId, order.id);
  const rows = await tx.rentalAllocation.findMany({ where: { orderId: order.id,
    order: { tenantId: scope.tenantId, workspaceId: scope.workspaceId }, id: { in: items.map(row => row.allocationId) } },
    select: { id: true, createdAt: true, updatedAt: true } });
  if (rows.length !== items.length || rows.some(row => row.createdAt.getTime() > at || row.updatedAt.getTime() > at))
    throw new ConflictException("原分配在发生时点后存在变更，不能以当前分配补造旧包裹");
  if (!isDeepStrictEqual(identity, getRentalHumanRequestIdentity())) throw new ForbiddenException("包裹办理主体已变化");
  const body = { version: request.version, direction, locationId: direction === "outbound"
    ? order.fulfillmentLocationId : order.returnLocationId ?? order.fulfillmentLocationId,
    orderUpdatedAt: request.orderUpdatedAt, recordedAt: iso(event.createdAt), items };
  const contents = rentalCarrierParcelSnapshot.safeParse({ ...body, hash: requestFingerprint([eventBasis(event), body]) });
  if (!contents.success) throw new ConflictException("本次原分配、型号或实物数量缺少明确依据，包裹清单待核");
  assertCarrierParcelItems(order, contents.data);
  return contents.data;
}

/** 按本次获权事件批读各自原收据。没有原清单保持旧含义，已声明但无法核实的清单拒绝冒充有效依据。 */
export async function readCarrierParcelContents(tx: Reader, scope: Scope, events: CarrierParcelEvent[]) {
  const result = new Map<string, { receiptId: string; contents: RentalCarrierParcelSnapshot }>();
  if (!events.length) return result;
  // 旧里程碑投影可能没有原事件号，不能据它定位或补造包裹收据。
  const selected = events.filter(row => typeof row.id === "string" && row.id.length > 0
    && (row.type === "outbound_dispatched" || row.type === "customer_handoff"));
  const byId = new Map(selected.map(row => [row.id, row]));
  if (!selected.length) return result;
  const rows = await tx.$queryRaw<{ eventId: string; id: string; idempotencyKey: string; requestHash: string; response: unknown }[]>(sql`
    SELECT w.id AS "eventId",r.id,r."idempotencyKey",r."requestHash",r.response
    FROM jsonb_to_recordset(${JSON.stringify(selected.map(({ id, orderId }) => ({ id, orderId })))}::jsonb)
      w(id text,"orderId" text) CROSS JOIN LATERAL (
      SELECT r.id,r."idempotencyKey",r."requestHash",r.response FROM rental_order_idempotency_records r
      WHERE r."tenantId"=${scope.tenantId} AND r."workspaceId"=${scope.workspaceId}
        AND r."orderId"=w."orderId" AND r.action='order.carrier-shipment-event' AND r.status='succeeded'
        AND r.response->>'id'=w.id AND r.response ? 'parcelContents'
      ORDER BY r.id LIMIT 2) r`);
  for (const row of rows) {
    const event = byId.get(row.eventId);
    const response = originalEvent.safeParse(row.response).data;
    if (!event || result.has(row.eventId) || !response) throw broken();
    const { parcelContents: contents, ...original } = response;
    const { hash, ...body } = contents;
    if (event.tenantId !== scope.tenantId || event.workspaceId !== scope.workspaceId
      || !isDeepStrictEqual(eventBasis(original), eventBasis(event))
      || original.idempotencyKey !== event.idempotencyKey
      || contents.direction !== (event.type === "outbound_dispatched" ? "outbound" : "collection")
      || contents.recordedAt !== iso(event.createdAt) || Date.parse(contents.orderUpdatedAt) > Date.parse(iso(event.occurredAt))
      || Date.parse(iso(event.occurredAt)) > Date.parse(contents.recordedAt)
      || requestFingerprint([eventBasis(event), body]) !== hash
      || createHash("sha256").update(event.orderId + ":" + row.idempotencyKey).digest("hex") !== event.idempotencyKey
      || row.requestHash !== requestFingerprint({ orderId: event.orderId, type: event.type, occurredAt: iso(event.occurredAt),
        carrierName: event.carrierName, trackingNumber: event.trackingNumber, evidenceFileAssetIds: event.evidenceFileAssetIds,
        contents: { version: contents.version, orderUpdatedAt: contents.orderUpdatedAt, confirmed: true,
          items: contents.items.map(({ allocationId, quantity }) => ({ allocationId, quantity })) } })) throw broken();
    site(contents.locationId);
    result.set(row.eventId, { receiptId: row.id, contents });
  }
  return result;
}
