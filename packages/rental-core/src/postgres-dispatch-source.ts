/** 三种运输原件的当前授权读取。只将必要的分配项与原时窗提交排程，联系方式和原文件保留在原单。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { isDeepStrictEqual } from "node:util";
import { empty, sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { assetProfileId as id } from "./asset-operating-profile";
import { allocationPickupReceiptSchema } from "./allocation-pickup-evidence";
import { readRentalCategoryCode } from "./category-identity";
import { resolveRentalCategoryVersionBody } from "./category-runtime";
import { returnBatchKey } from "./postgres-asset-possession";
import { bufferedRentalPeriod } from "./occupancy";
import { requestFingerprint } from "./postgres-idempotency";
import { readDispatchAppointments } from "./postgres-dispatch-appointments";
import { matchesDispatchIntake, readDispatchReturnInspections } from "./postgres-dispatch-collection-occupancy";
import { deliveryAppointmentRequestKey } from "./order-delivery-appointment";
import { getRentalHumanRequestIdentity } from "./server-fact-context";
import { assertAssetTransferAuthority } from "./postgres-asset-transfers";
import { decodeAssetTransfer, transferEvidence, verifyTransferReceipts, type AssetTransferRow } from "./postgres-asset-transfer-read";
import { carrierHandoverMatchesOrder, shipmentBillingStage } from "./carrier-shipment";
import { readCarrierParcelContents } from "./postgres-carrier-parcel-contents";
import { RENTAL_CARRIER_SHIPMENT_EVENT_TYPES, RENTAL_SERVICE_EXECUTION_STATUSES, type RentalRuleConfig } from "./contracts";
import { extensionRequestKey, occurrenceIdOf, serviceReservationKey } from "./service-occurrence";
import { previousCollections } from "./postgres-dispatch-storage";
import { dispatchReservationLookup } from "./transport-dispatch-load";
import type { DispatchActor, DispatchServices, DispatchTx } from "./transport-dispatch-access";
import type { DispatchItem, DispatchLocal, DispatchOrigin, DispatchSource } from "./transport-dispatch";
export { matchesDispatchIntake } from "./postgres-dispatch-collection-occupancy";

const instant = z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)));
const buffers = z.object({ fulfillment: z.object({ pickupBufferMinutes: z.number().int().nonnegative().optional(),
  returnBufferMinutes: z.number().int().nonnegative().optional() }).optional() });
const occurrenceSource = z.object({ origin: z.enum(["order", "extension", "exchange"]),
  extensionId: id.optional(), extensionSequence: z.number().int().positive().optional(), exchangeId: id.optional() });
const service = z.object({ occurrenceId: z.string().min(1), serviceId: id, workspaceId: id, serviceName: z.string().min(1),
  serviceType: z.literal("delivery"), serviceVersion: z.string().min(1), scheduledStartAt: instant, scheduledEndAt: instant,
  serviceLocationId: id, quantity: z.number().int().positive(), capacityQuantity: z.number().int().nonnegative(),
  requiresCapacity: z.boolean(), reservationKey: z.string().optional(), executionStatus: z.enum(RENTAL_SERVICE_EXECUTION_STATUSES).default("not_started"),
  actualStartAt: instant.optional(), actualEndAt: instant.optional(), executedQuantity: z.number().int().nonnegative().default(0) });
const address = z.object({ province: z.string().trim().min(1), city: z.string().trim().min(1), district: z.string().optional(),
  detail: z.string().trim().min(1), recipient: z.string().trim().min(1), phone: z.string().trim().min(1) });
const site = z.object({ id, name: z.string().trim().min(1), address: z.string().trim().min(1),
  contactName: z.string().trim().min(1), contactPhone: z.string().trim().min(1) });
const serviceTerms = service.omit({ executionStatus: true, executedQuantity: true, actualStartAt: true, actualEndAt: true });
const promisedService = serviceTerms.omit({ occurrenceId: true, reservationKey: true }).extend({ termsVersion: z.string().min(1) });
const promisedOccurrence = promisedService.extend({ ...occurrenceSource.shape, occurrenceId: service.shape.occurrenceId,
  appointmentChangeId: id.optional(),
  cancelledQuantity: z.number().int().nonnegative().safe().default(0) });
type DeliverySources = Map<string, { item: z.infer<typeof promisedService>; source: z.infer<typeof occurrenceSource>;
  effectiveAt: number; appointmentChangeId?: string }>;
const deliverySegments = z.array(z.object({ quantity: z.number().int().positive().safe(),
  actualStartAt: instant.optional(), actualEndAt: instant }));
const deliveryExecution = service.pick({ quantity: true, executionStatus: true, executedQuantity: true,
  actualStartAt: true, actualEndAt: true }).extend({ executionSegments: deliverySegments.default([]) });

/** 据点原单不收客户地址。实际取还分开核对原地点，交接回读也只用本次收据的快照。 */
export function dispatchDestination(order: DispatchOrder, source: DispatchLocal, customer: unknown, point: unknown,
  versionId: string | null) {
  if (order.destinationKind === "tenant_location") {
    const expected = source.direction === "outbound" ? order.fulfillmentLocationId : order.returnLocationId ?? order.fulfillmentLocationId;
    if (customer != null || !versionId || versionId !== order.categoryVersionId || site.safeParse(point).data?.id !== expected) return;
    return { kind: "tenant_location" as const, locationId: expected, basis: { versionId, point } };
  }
  const region = address.safeParse(customer).data;
  if (region) return { kind: "customer_address" as const, region, basis: customer };
}

/** 交付本身会改变原单状态、预占和服务进度。单独核对交接时的原约定，避免拿改变后的状态反推派单。 */
export function dispatchAppointment(source: DispatchLocal, mode: string, pickup: string, returned: string | null | undefined,
  endpoint: string, destination: ReturnType<typeof dispatchDestination>, occurrence: unknown) {
  const item = source.occurrenceId === null ? undefined : serviceTerms.safeParse(occurrence).data;
  if (!Number.isFinite(Date.parse(endpoint)) || !destination
    || source.occurrenceId !== null && item?.occurrenceId !== source.occurrenceId) return;
  return requestFingerprint({ source, mode, pickup, returned: returned ?? pickup, endpoint: Date.parse(endpoint), destination: destination.basis, item });
}
export const dispatchMetadata = z.object({ reservationId: id.optional(), locationId: id.optional(),
  pickupReceipt: allocationPickupReceiptSchema.optional(), exchangeId: id.optional(),
  returnReceipt: z.object({ batchId: returnBatchKey, sourceAllocationId: id, orderLineId: id,
    returnedAt: instant, quantity: z.number().int().positive() }).optional() });
const notVisible = () => new NotFoundException("当前范围未找到运输原件");

const directReturn = z.object({ fulfillment: z.object({ returnInspectionRequired: z.literal(false) }) });
const directPickup = z.object({ fulfillment: z.object({ pickupInspectionRequired: z.literal(false) }) });

/** 仅核仍待回收的分配。换货批号指向生效变更，按交付时的原份数对照，不能拿部分归还后的余量核换入。 */
async function pickupSources(tx: DispatchTx, actor: DispatchActor, orders: { id: string; status: string }[]) {
  const ids = orders.filter(order => order.status === "RENTING").map(order => order.id);
  if (!ids.length) return new Map<string, number>();
  const rows = await tx.$queryRaw<{ id: string; at: Date }[]>(sql`
    SELECT a.id,coalesce(i."createdAt",c."appliedAt") AS at
    FROM rental_orders o JOIN rental_allocations a ON a."orderId"=o.id
    LEFT JOIN rental_inspection_records i ON a.metadata#>>'{pickupReceipt,basis}'='inspection'
      AND i.id=a.metadata#>>'{pickupReceipt,batchId}' AND i.stage='pickup'
      AND i."tenantId"=o."tenantId" AND i."workspaceId"=o."workspaceId" AND i."orderId"=o.id
      AND i.results#>>'{__r1InspectionMeta,exchangeId}' IS NULL
    LEFT JOIN rental_order_changes c ON a.metadata#>>'{pickupReceipt,basis}'='exchange'
      AND c.id=a.metadata#>>'{pickupReceipt,batchId}' AND c.type='post_pickup_exchange' AND c.status='applied'
      AND c."tenantId"=o."tenantId" AND c."workspaceId"=o."workspaceId" AND c."orderId"=o.id
      AND c.request->>'orderLineId'=a."orderLineId" AND c.request->>'replacementAssetId' IS NOT DISTINCT FROM a."assetId"
      AND c."afterSnapshot"->'allocations' @> jsonb_build_array(jsonb_build_object(
        'id',a.id,'orderLineId',a."orderLineId",'itemGroupId',a."itemGroupId",'quantity',a.metadata#>'{pickupReceipt,quantity}',
        'metadata',jsonb_build_object('reservationId',a.metadata->>'reservationId','pickupReceipt',a.metadata->'pickupReceipt')))
    WHERE o."tenantId"=${actor.tenantId} AND o."workspaceId"=${actor.workspaceId}
      AND o.id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
      AND a.status IN ('picked_up','locked') AND (i.id IS NOT NULL OR c."appliedAt" IS NOT NULL)`);
  return new Map(rows.map(row => [row.id, row.at.getTime()]));
}

/** 原报价、续租和换货各自从零编号。先取原序号再筛配送，防止同名服务或缺失的发生项改用订单默认时点。
 * 本车已获权原单一次读取，只带核对所需的约定，不带费用、条款正文或客户资料。 */
async function deliverySources(tx: DispatchTx, actor: DispatchActor, ids: string[]) {
  const sources = new Map<string, DeliverySources | null>();
  if (!ids.length) return sources;
  const rows = await tx.$queryRaw<Array<{ orderId: string; origin: "order" | "extension" | "exchange";
    owner: string; idx: number | null; effectiveAt: Date | null; extensionSequence: number | null; item: unknown }>>(sql`
    WITH wanted AS (
      SELECT id,"tenantId","workspaceId","quoteId" FROM rental_orders
      WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId}
        AND id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
    ), originals AS (
      SELECT o.id AS "orderId",'order' AS origin,o.id AS owner,q."serviceSnapshots" AS items,
        CASE WHEN q."consumedOrderId"=o.id THEN q."consumedAt" END AS "effectiveAt",NULL::int AS "extensionSequence"
      FROM wanted o LEFT JOIN rental_quotes q ON q.id=o."quoteId" AND q."tenantId"=o."tenantId" AND q."workspaceId"=o."workspaceId"
      UNION ALL
      SELECT o.id,'extension',e.id,e."serviceSnapshots",e."effectiveAt",e.sequence FROM wanted o JOIN rental_order_extensions e
        ON e."tenantId"=o."tenantId" AND e."workspaceId"=o."workspaceId" AND e."orderId"=o.id
        AND e.status='effective'
      UNION ALL
      SELECT o.id,'exchange',c.id,c.diff#>'{exchange,serviceSnapshots}',c."appliedAt",NULL FROM wanted o JOIN rental_order_changes c
        ON c."tenantId"=o."tenantId" AND c."workspaceId"=o."workspaceId" AND c."orderId"=o.id
        AND c.type='post_pickup_exchange' AND c.status='applied'
    )
    SELECT "orderId",origin,owner,(s.pos-1)::int AS idx,"effectiveAt","extensionSequence",
      jsonb_build_object('serviceId',v->'serviceId','serviceName',v->'serviceName','serviceType',v->'serviceType',
        'workspaceId',v->'workspaceId','serviceVersion',v->'serviceVersion','termsVersion',v->'termsVersion',
        'scheduledStartAt',v->'scheduledStartAt','scheduledEndAt',v->'scheduledEndAt','serviceLocationId',v->'serviceLocationId',
        'quantity',v->'quantity','capacityQuantity',v->'capacityQuantity','requiresCapacity',v->'requiresCapacity') AS item
    -- 空数组是已核无新增服务。缺原报价、旧快照为空值或未证实生效时保留一行待核。
    FROM originals LEFT JOIN LATERAL jsonb_array_elements(CASE WHEN "effectiveAt" IS NOT NULL AND jsonb_typeof(items)='array' THEN items END)
      WITH ORDINALITY s(v,pos) ON TRUE
    WHERE "effectiveAt" IS NULL OR jsonb_typeof(items) IS DISTINCT FROM 'array'
      OR s.pos IS NOT NULL AND (v->>'serviceType'='delivery' OR jsonb_typeof(v->'serviceType') IS DISTINCT FROM 'string'
        OR btrim(v->>'serviceType')='')`);
  for (const row of rows) {
    const lines = sources.get(row.orderId);
    if (lines === null) continue;
    const item = promisedService.safeParse(row.item).data;
    const source = occurrenceSource.safeParse({ origin: row.origin,
      ...(row.origin === "extension" && { extensionId: row.owner, extensionSequence: row.extensionSequence }),
      ...(row.origin === "exchange" && { exchangeId: row.owner }) }).data;
    if (!source || !row.effectiveAt || !Number.isFinite(row.effectiveAt.getTime()) || row.idx === null || !item || item.workspaceId !== actor.workspaceId) {
      sources.set(row.orderId, null);
      continue;
    }
    const key = occurrenceIdOf(row.origin, row.owner, item.serviceId, row.idx);
    const original = { item, source, effectiveAt: row.effectiveAt.getTime() };
    if (!lines) sources.set(row.orderId, new Map([[key, original]]));
    else if (lines.has(key)) sources.set(row.orderId, null);
    else lines.set(key, original);
  }
  return sources;
}

type DeliveryReduction = { quantity: number; appliedAt: Date; total: number };
const reducedService = service.pick({ occurrenceId: true, serviceId: true, serviceType: true, reservationKey: true, quantity: true })
  .extend({ cancelledQuantity: z.number().int().positive().safe() });

/** 只有减量的配送发生项需要追加核对。变更前后两份数组的次序可以不同，按发生项和原操作号配对。
 * 整项取消保留原份数，不计入取货前的逐次减量。 */
async function deliveryReductions(tx: DispatchTx, actor: DispatchActor, orders: { id: string; serviceSnapshots: unknown }[]) {
  const result = new Map<string, Map<string, DeliveryReduction[]>>();
  const wanted = [];
  for (const order of orders) {
    if (!Array.isArray(order.serviceSnapshots)) continue;
    const lines = new Map<string, DeliveryReduction[]>();
    for (const value of order.serviceSnapshots) {
      if (!value?.cancelledQuantity) continue;
      const item = reducedService.safeParse(value).data;
      if (!item) continue;
      const { occurrenceId, serviceId, reservationKey } = item;
      wanted.push({ orderId: order.id, occurrenceId, serviceId, reservationKey, original: item.quantity + item.cancelledQuantity });
      lines.set(occurrenceId, []);
    }
    if (lines.size) result.set(order.id, lines);
  }
  if (!wanted.length) return result;
  const rows = await tx.$queryRaw<Array<DeliveryReduction & { orderId: string; occurrenceId: string; original: number;
    before: number; after: number; prior: number; valid: boolean }>>(sql`
    SELECT w."orderId",w."occurrenceId",w.original,c."appliedAt",
      s->'quantity' AS quantity,b->'quantity' AS before,a->'quantity' AS after,
      coalesce(b->'cancelledQuantity','0'::jsonb) AS prior,a->'cancelledQuantity' AS total,
      (c.request->'customerConfirmed'='true'::jsonb AND c.request->>'type'=c.type AND c."requestedAt"<=c."appliedAt"
        AND r.response#>>'{order,id}'=o.id AND r.response#>>'{order,tenantId}'=o."tenantId"
        AND r.response#>>'{order,quoteId}'=o."quoteId" AND r.response#>>'{order,customerId}' IS NOT DISTINCT FROM o."customerId"
        AND r.response#>>'{change,id}'=c.id AND r.response#>>'{change,idempotencyKey}'=c."idempotencyKey"
        AND r.response#>>'{change,orderId}'=o.id AND r.response#>>'{change,tenantId}'=c."tenantId"
        AND r.response#>>'{change,workspaceId}'=c."workspaceId" AND r.response#>>'{change,status}'=c.status
        AND r.response#>>'{change,type}'=c.type AND r.response#>'{change,diff}'=c.diff
        AND r.response#>'{change,request}'=c.request AND r.response#>'{change,beforeSnapshot}'=c."beforeSnapshot"
        AND r.response#>'{change,afterSnapshot}'=c."afterSnapshot" AND r.response#>'{change,sequence}'=to_jsonb(c.sequence)
        AND r.response#>>'{change,appliedAt}'=to_char(c."appliedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        AND coalesce(b->'executionStatus','"not_started"'::jsonb)='"not_started"'::jsonb
        AND coalesce(a->'executionStatus','"not_started"'::jsonb)='"not_started"'::jsonb
        AND b->>'serviceId'=w."serviceId" AND a->>'serviceId'=w."serviceId"
        AND b->>'reservationKey' IS NOT DISTINCT FROM w."reservationKey"
        AND a->>'reservationKey' IS NOT DISTINCT FROM w."reservationKey") IS TRUE AS valid
    FROM jsonb_to_recordset(${JSON.stringify(wanted)}::jsonb) w("orderId" text,"occurrenceId" text,"serviceId" text,"reservationKey" text,original jsonb)
    JOIN rental_orders o ON o.id=w."orderId" AND o."tenantId"=${actor.tenantId} AND o."workspaceId"=${actor.workspaceId}
    JOIN rental_order_changes c ON c."tenantId"=o."tenantId" AND c."workspaceId"=o."workspaceId" AND c."orderId"=o.id
      AND c.status='applied' AND c.type='service_cancel'
    LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=c."tenantId" AND r."workspaceId"=c."workspaceId"
      AND r."orderId"=o.id AND r."idempotencyKey"=c."idempotencyKey" AND r.action='order.change.partial-cancel' AND r.status='succeeded'
    JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(c.request->'serviceItems')='array' THEN c.request->'serviceItems' END) s
      ON s->>'occurrenceId'=w."occurrenceId"
    LEFT JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(c."beforeSnapshot"->'serviceSnapshots')='array'
      THEN c."beforeSnapshot"->'serviceSnapshots' END) b ON b->>'occurrenceId'=w."occurrenceId"
    LEFT JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(c."afterSnapshot"->'serviceSnapshots')='array'
      THEN c."afterSnapshot"->'serviceSnapshots' END) a ON a->>'occurrenceId'=w."occurrenceId"
    WHERE a->>'executionStatus' IS DISTINCT FROM 'cancelled' ORDER BY c.sequence`);
  for (const row of rows) {
    const changes = result.get(row.orderId)!;
    const history = changes.get(row.occurrenceId);
    if (!history) continue;
    const last = history.at(-1);
    if (!row.valid || !row.appliedAt || last && row.appliedAt < last.appliedAt
      || ![row.quantity, row.before, row.after, row.prior, row.total, row.original].every(Number.isSafeInteger)
      || row.quantity < 1 || row.after < 1 || row.before !== row.after + row.quantity || row.total !== row.prior + row.quantity
      || row.before + row.prior !== row.original || row.prior !== (last?.total ?? 0)) {
      changes.delete(row.occurrenceId);
      continue;
    }
    history.push({ quantity: row.quantity, appliedAt: row.appliedAt, total: row.total });
  }
  return result;
}

/** 派单和交接共用原件。旧发生项可缺续租序号，但须有同一续租号，已保存的序号必须与原件一致。 */
export function matchedDeliverySource(order: DispatchOrder, occurrenceId: string, value: unknown, through: number) {
  order = dispatchOrderAppointmentAt(order, through);
  const original = order.deliveries?.get(occurrenceId);
  const occurrence = promisedOccurrence.safeParse(value).data;
  if (!original || !occurrence || !Number.isFinite(through) || original.effectiveAt > through) return;
  const { origin, extensionId, extensionSequence, exchangeId, appointmentChangeId, occurrenceId: key, cancelledQuantity: removed, ...current } = occurrence;
  const { source } = original;
  if (key !== occurrenceId || origin !== source.origin || extensionId !== source.extensionId || exchangeId !== source.exchangeId
    || extensionSequence !== undefined && extensionSequence !== source.extensionSequence || appointmentChangeId !== original.appointmentChangeId) return;
  // 减量不改无容量服务的 capacityQuantity，整项取消也保留原约定。
  const history = order.reductions?.get(occurrenceId) ?? [];
  if ((history.at(-1)?.total ?? 0) !== removed || history.some(part => part.appliedAt < order.createdAt
    || part.appliedAt.getTime() < original.effectiveAt || part.appliedAt.getTime() > through)) return;
  if (!isDeepStrictEqual(original.item, { ...current, quantity: current.quantity + removed,
    capacityQuantity: current.capacityQuantity + (current.requiresCapacity ? removed : 0) })) return;
  // 续租、换货自该次生效才有约定。取货前最后一次减量也须先于剩余份额的履约。
  const effectiveAt = Math.max(order.createdAt.getTime(), original.effectiveAt, history.at(-1)?.appliedAt.getTime() ?? original.effectiveAt);
  return { source, appointmentChangeId, verified: deliveryProgress(value, effectiveAt, through) };
}

export async function dispatchOrders(tx: DispatchTx, actor: DispatchActor, sources: readonly DispatchLocal[]) {
  if (!actor.allowed("rental-os:order:view")) throw new ForbiddenException("调度须具备原订单查看权限");
  const { tenantId, workspaceId } = actor;
  const ids = [...new Set(sources.map(source => source.orderId))];
  const rows = await tx.rentalOrder.findMany({ where: { tenantId, workspaceId, id: { in: ids },
      fulfillmentMode: { in: ["delivery", "onsite_delivery"] }, AND: [actor.orderWhere] },
    select: { id: true, createdAt: true, status: true, categoryCode: true, fulfillmentMode: true, fulfillmentLocationId: true, returnLocationId: true,
      fulfillmentLocationName: true, returnLocationName: true,
      categoryVersionId: true, fulfillmentLocationSnapshot: true, returnLocationSnapshot: true,
      startAt: true, effectiveEndAt: true, endAt: true, ruleSnapshot: true, serviceSnapshots: true, deliveryAddressSnapshot: true,
      allocations: { orderBy: { id: "asc" }, select: { id: true, status: true, orderLineId: true, itemGroupId: true,
        quantity: true, assetId: true, metadata: true,
        asset: { select: { tenantId: true, workspaceId: true, itemGroupId: true, locationId: true, status: true } } } },
      reservations: { where: { tenantId, workspaceId }, orderBy: { id: "asc" }, select: { id: true, status: true, quantity: true,
        releasedQuantity: true, itemGroupId: true, locationId: true, orderLineId: true,
        itemGroup: { select: { tenantId: true, workspaceId: true, inventoryMode: true } } } },
      lines: { select: { id: true }, orderBy: { id: "asc" } },
      idempotencyRecords: { where: { tenantId, workspaceId, action: "rental.order.create", status: "succeeded" },
        select: { idempotencyKey: true, response: true } },
      stockDispositions: { where: { tenantId, workspaceId }, select: { id: true, dedupeKey: true, returnBatchKey: true,
        itemGroupId: true, assetId: true, quantity: true, locationId: true, receivedAt: true, createdAt: true, inspectionId: true } },
      serviceReservations: { where: { tenantId, workspaceId }, select: { id: true, idempotencyKey: true, status: true, quantity: true,
        reservedAt: true, confirmedAt: true, expiresAt: true, usedAt: true, releasedAt: true, releaseReason: true,
        serviceId: true, capacity: { select: { id: true, tenantId: true, workspaceId: true, serviceId: true, status: true,
          locationId: true, windowStart: true, windowEnd: true, usedQuantity: true, reservedQuantity: true, totalCapacity: true } } } }
    } });
  if (rows.length !== ids.length) throw notVisible();
  for (const row of rows) {
    actor.site(row.fulfillmentLocationId);
    if (row.returnLocationId) actor.site(row.returnLocationId);
    if (row.reservations.some(({ itemGroup }) => itemGroup.tenantId !== tenantId || itemGroup.workspaceId !== workspaceId)
      || row.allocations.some(({ asset }) => asset && (asset.tenantId !== tenantId || asset.workspaceId !== workspaceId))) throw notVisible();
  }
  const inspections = await readDispatchReturnInspections(tx, actor, rows);
  const pickups = await pickupSources(tx, actor, rows);
  const deliveries = await deliverySources(tx, actor, ids);
  const appointments = await readDispatchAppointments(tx, actor, ids);
  const reductions = await deliveryReductions(tx, actor, rows);
  const collections = await previousCollections(tx, actor, sources);
  // 同一车次的原订单可来自多个已采用版本。每一版只读一次，旧单缺版本时只接受明确的原收货地址。
  const versions = [...new Set(rows.flatMap(row => row.categoryVersionId ? [row.categoryVersionId] : []))];
  const definitions = versions.length ? await tx.rentalCategoryVersion.findMany({ where: { id: { in: versions } },
    select: { id: true, categoryCode: true, structureVersion: true, status: true, definition: true } }) : [];
  const byId = new Map(definitions.map(row => [row.id, resolveRentalCategoryVersionBody(row, readRentalCategoryCode(row.categoryCode))]));
  return new Map(rows.map(row => {
    const definition = row.categoryVersionId ? byId.get(row.categoryVersionId) : undefined;
    if (row.categoryVersionId && definition?.code !== readRentalCategoryCode(row.categoryCode))
      throw new ConflictException("原订单品类及配送目的地版本待核");
    return [row.id, { ...row, inspections, pickups, deliveries: deliveries.get(row.id), deliveryOriginals: deliveries.get(row.id),
      appointments: appointments.get(row.id),
      collectionAt: undefined as string | undefined,
      appointmentCurrent: { deliveryAddressSnapshot: row.deliveryAddressSnapshot, serviceSnapshots: row.serviceSnapshots },
      reductions: reductions.get(row.id),
      collections: collections.get(row.id),
      permitsDirectPickup: directPickup.safeParse(row.ruleSnapshot).success,
      permitsDirectReturn: directReturn.safeParse(row.ruleSnapshot).success,
      destinationKind: definition?.businessModel.deliveryDestination }] as const;
  }));
}
export type DispatchOrder = Awaited<ReturnType<typeof dispatchOrders>> extends Map<string, infer T> ? T : never;

/** 只从已核原变更取当时的地址与服务；今天的更正不能改变旧趟次的预约、交接或费用。 */
export function dispatchOrderAppointmentAt(order: DispatchOrder, through: number): DispatchOrder {
  const versions = order.appointments;
  if (versions === null || !Number.isFinite(through)) throw new ConflictException("原配送更正与客户确认收据待核");
  if (!versions?.length) return { ...order, collectionAt: undefined };
  const following = versions.find(row => row.effectiveAt > through);
  const latest = versions.filter(row => row.effectiveAt <= through).at(-1);
  const snapshot = following?.before ?? latest?.after;
  const current = following ? { ...order,
    deliveryAddressSnapshot: following.before.deliveryAddressSnapshot as unknown as DispatchOrder["deliveryAddressSnapshot"],
    serviceSnapshots: following.before.serviceSnapshots as unknown as DispatchOrder["serviceSnapshots"] }
    : { ...order, ...order.appointmentCurrent };
  if (!following && latest && requestFingerprint(current.deliveryAddressSnapshot ?? null) !== requestFingerprint(latest.after.deliveryAddressSnapshot))
    throw new ConflictException("当前配送地址与原更正收据不符");
  // 递归核服务时仍从本次读取的原单及原报价起步，保证每个时点投影独立。
  const originals = order.deliveryOriginals;
  const deliveries: DeliverySources | null | undefined = originals === null ? null : originals ? new Map(originals) : undefined;
  const rows = z.array(z.object({ occurrenceId: service.shape.occurrenceId, appointmentChangeId: id.optional() }))
    .safeParse(current.serviceSnapshots ?? []).data;
  if (!rows) throw new ConflictException("原配送更正缺少服务发生项依据");
  const expected = new Set<string>();
  if (deliveries && snapshot) for (const value of snapshot.serviceSnapshots) {
    if (value.serviceType !== "delivery") continue;
    const item = promisedOccurrence.safeParse(value).data;
    if (!item || expected.has(item.occurrenceId)) throw new ConflictException("原配送更正缺少唯一服务发生项");
    expected.add(item.occurrenceId);
    const actual = rows.filter(row => row?.occurrenceId === item.occurrenceId);
    if (actual.length !== 1 || actual[0]?.appointmentChangeId !== item.appointmentChangeId)
      throw new ConflictException("配送发生项与原更正身份不符");
    if (!item.appointmentChangeId) continue;
    const version = versions.find(row => row.id === item.appointmentChangeId && row.effectiveAt <= through);
    const source = deliveries.get(item.occurrenceId);
    if (!version || !source || !version.changedOccurrenceIds.includes(item.occurrenceId)
      || version.after.serviceSnapshots.filter(row => row.occurrenceId === item.occurrenceId && row.appointmentChangeId === version.id).length !== 1)
      throw new ConflictException("配送发生项与原更正份额或生效时点不符");
    const original = version.after.serviceSnapshots.find(row => row.occurrenceId === item.occurrenceId)!;
    const frozen = promisedService.safeParse(original).data;
    if (!frozen || requestFingerprint(promisedService.parse(item)) !== requestFingerprint(frozen))
      throw new ConflictException("配送服务安排与原更正不符");
    deliveries.set(item.occurrenceId, { item: frozen, source: source.source,
      effectiveAt: version.effectiveAt, appointmentChangeId: version.id });
  }
  if (rows.some(row => row?.appointmentChangeId && !expected.has(row.occurrenceId)))
    throw new ConflictException("配送服务携带未能对应原件的更正身份");
  return { ...current, deliveries, collectionAt: snapshot?.collectionAt };
}

export function dispatchPeriod(order: Pick<DispatchOrder, "startAt" | "endAt" | "effectiveEndAt" | "ruleSnapshot">) {
  const rule = buffers.safeParse(order.ruleSnapshot).data;
  const end = order.effectiveEndAt ?? order.endAt;
  if (!rule || !(end > order.startAt)) return;
  try {
    return bufferedRentalPeriod(order.startAt.toISOString(), end.toISOString(), rule as RentalRuleConfig);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
}

/** 分次服务只核同一发生项的实际履约段。服务份数不代表已送件数，办结也不能替代租赁交接。 */
function deliveryProgress(value: unknown, effectiveAt: number, asOf: number) {
  const item = deliveryExecution.safeParse(value).data;
  if (!item || !Number.isFinite(effectiveAt) || effectiveAt > asOf || item.executedQuantity > item.quantity) return false;
  const { executionStatus, executedQuantity, actualStartAt, actualEndAt, executionSegments: segments } = item;
  if (executionStatus === "not_started") return !actualStartAt && !actualEndAt && !executedQuantity && !segments.length;
  if ((executionStatus === "completed") !== (executedQuantity === item.quantity)
    || !actualStartAt && (executionStatus === "in_progress" || executedQuantity > 0)
    || executionStatus === "no_show" && actualStartAt
    || executionStatus === "cancelled" && actualStartAt && !executedQuantity) return false;
  const start = actualStartAt ? Date.parse(actualStartAt) : effectiveAt;
  const end = actualEndAt ? Date.parse(actualEndAt) : asOf;
  if (start < effectiveAt || start > end || end > asOf || (executionStatus === "in_progress") !== !actualEndAt) return false;
  let total = 0;
  for (const segment of segments) {
    const from = segment.actualStartAt ? Date.parse(segment.actualStartAt) : start;
    const to = Date.parse(segment.actualEndAt);
    if (from < start || to < from || to > end) return false;
    total += segment.quantity;
  }
  return total === executedQuantity && (executionStatus !== "completed" || segments.at(-1)?.actualEndAt === actualEndAt);
}

type ServiceReceipt = DispatchOrder["serviceReservations"][number];

/** 取货前多次减量的键带独立流水号，履约后终止则只产生一条不带后缀的余量释放。 */
function serviceReceipts(rows: ServiceReceipt[]) {
  const receipts = new Map<string, ServiceReceipt | null>();
  const reductions = new Map<string, ServiceReceipt[]>();
  for (const row of rows) {
    const key = row.idempotencyKey;
    receipts.set(key, receipts.has(key) ? null : row);
    if (row.releaseReason !== "order_change_service_partial_cancel" || !key.startsWith("partial-release:")) continue;
    const suffix = key.lastIndexOf(":");
    if (suffix <= "partial-release:".length || suffix === key.length - 1) continue;
    const id = key.slice("partial-release:".length, suffix);
    const list = reductions.get(id) ?? [];
    list.push(row);
    reductions.set(id, list);
  }
  return { receipts, reductions };
}

function matchesServiceCapacity(actor: DispatchActor, item: z.infer<typeof service>,
  ledger: ReturnType<typeof serviceReceipts>, changes: DeliveryReduction[], historical: boolean, through: number) {
  const reservation = item.reservationKey && ledger.receipts.get(item.reservationKey);
  if (!reservation || reservation.serviceId !== item.serviceId || reservation.expiresAt
    || item.quantity !== item.capacityQuantity || reservation.reservedAt.getTime() > through
    || reservation.confirmedAt && reservation.confirmedAt.getTime() > through) return false;
  const { capacity } = reservation;
  if (!capacity || capacity.tenantId !== actor.tenantId || capacity.workspaceId !== actor.workspaceId
    || capacity.serviceId !== item.serviceId || capacity.locationId !== item.serviceLocationId
    || capacity.windowStart.getTime() > Date.parse(item.scheduledStartAt) || capacity.windowEnd.getTime() < Date.parse(item.scheduledEndAt)) return false;
  const released = (row: ServiceReceipt) => row.serviceId === item.serviceId && row.capacity.id === capacity.id
    && row.reservedAt.getTime() === reservation.reservedAt.getTime() && row.status === "released" && !row.usedAt && !row.expiresAt
    && row.quantity > 0 && !!row.releasedAt && row.releasedAt >= row.reservedAt && row.releasedAt.getTime() <= through;
  const reductions = ledger.reductions.get(reservation.id) ?? [];
  if (reductions.length !== changes.length || reductions.some(row => !released(row) || ledger.receipts.get(row.idempotencyKey) !== row)) return false;
  // 同刻、同量也要一一对应，不能凭累计释放量抵销其他发生项的缺口。
  if (changes.length && !isDeepStrictEqual(reductions.map(row => [row.releasedAt!.getTime(), row.quantity]).sort(),
    changes.map(row => [row.appliedAt.getTime(), row.quantity]).sort())) return false;
  const splitKey = "partial-release:" + reservation.id;
  if (item.executionStatus === "cancelled") {
    if (!item.actualEndAt) return false;
    const at = Date.parse(item.actualEndAt);
    if (!item.executedQuantity) return !ledger.receipts.has(splitKey) && released(reservation)
      && reservation.releasedAt?.getTime() === at && reservation.quantity === item.quantity;
    const rest = ledger.receipts.get(splitKey);
    return !!rest && released(rest) && rest.releasedAt?.getTime() === at && !!reservation.confirmedAt
      && rest.confirmedAt?.getTime() === reservation.confirmedAt.getTime() && reservation.status === "used"
      && !reservation.releasedAt && reservation.usedAt?.getTime() === at && reservation.quantity === item.executedQuantity
      && reservation.quantity + rest.quantity === item.quantity;
  }
  if (!reservation.confirmedAt || reservation.releasedAt || reservation.quantity !== item.quantity || ledger.receipts.has(splitKey)) return false;
  if (item.executionStatus === "completed") {
    if (!item.actualEndAt || reservation.status !== "used" || reservation.usedAt?.getTime() !== Date.parse(item.actualEndAt)) return false;
  } else if (reservation.status !== "confirmed" || reservation.usedAt) return false;
  // 回收沿原订单时点时只核此前办结的送货收据，今天停用或调整容量不能改写该段历史。
  return historical || capacity.status === "enabled" && capacity.reservedQuantity >= 0 && capacity.usedQuantity >= reservation.quantity
    && capacity.reservedQuantity + capacity.usedQuantity <= capacity.totalCapacity;
}

function serviceBasis(actor: DispatchActor, order: DispatchOrder, source: DispatchLocal, gaps: string[], collectingAt?: number) {
  const rows = order.serviceSnapshots ?? [];
  if (!Array.isArray(rows)) throw new ConflictException("原服务发生项缺少可核清单");
  const options = new Map<string, z.infer<typeof service>>();
  const keys = new Set<string>();
  const occurrences: DispatchOrigin["occurrences"] = [];
  const ledger = serviceReceipts(order.serviceReservations);
  const observedAt = Date.now();
  const issued = order.idempotencyRecords.length === 1 ? order.idempotencyRecords[0] : undefined;
  const orderKey = issued && z.object({ orderId: z.literal(order.id) }).safeParse(issued.response).success
    ? issued.idempotencyKey : undefined;
  // 编号从每一批原服务的零号开始，非配送与已取消项也占原序号。续租、换货各用自己的请求键。
  const counters = new Map<string, number>();
  for (const value of rows) {
    if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.serviceType !== "string") {
      gaps.push("原服务发生项缺少有效类型"); continue;
    }
    const basis = occurrenceSource.safeParse(value).data;
    const owner = basis?.origin === "extension" ? basis.extensionId : basis?.origin === "exchange" ? basis.exchangeId : order.id;
    const batch = JSON.stringify([basis?.origin, owner]);
    const index = counters.get(batch) ?? 0;
    counters.set(batch, index + 1);
    if (value.serviceType !== "delivery") continue;
    const item = service.safeParse(value).data;
    if (!item || !basis || !owner || item.workspaceId !== actor.workspaceId || options.has(item.occurrenceId)
      || item.occurrenceId !== occurrenceIdOf(basis.origin, owner, item.serviceId, index)
      || Date.parse(item.scheduledStartAt) >= Date.parse(item.scheduledEndAt)) {
      gaps.push("原配送服务编号、时间窗或经营空间待核"); continue;
    }
    actor.site(item.serviceLocationId);
    const selected = item.occurrenceId === source.occurrenceId;
    const historical = source.occurrenceId === null && (item.executionStatus === "cancelled"
      || source.direction === "collection" && item.executionStatus === "completed");
    const through = selected || historical ? collectingAt ?? observedAt : observedAt;
    if (value.cancelledQuantity && !order.reductions?.get(item.occurrenceId)?.length) {
      gaps.push("配送服务减量与原变更或确认收据未能对应"); continue;
    }
    const original = matchedDeliverySource(order, item.occurrenceId, value, through);
    if (!original) {
      gaps.push("配送发生项与原报价、续租或换货约定不符，请核对原服务"); continue;
    }
    const requestKey = original.appointmentChangeId ? deliveryAppointmentRequestKey(original.appointmentChangeId)
      : basis.origin === "extension" ? extensionRequestKey(owner) : basis.origin === "exchange" ? `exchange:${owner}` : orderKey;
    if (item.requiresCapacity ? !requestKey || item.reservationKey !== serviceReservationKey(requestKey, item) || keys.has(item.reservationKey)
      : item.reservationKey !== undefined) gaps.push("原配送服务与容量收据未能逐项对应");
    if (item.reservationKey) keys.add(item.reservationKey);
    if (!original.verified && (selected || historical)) gaps.push("原配送服务的生效时点、执行份数或分次履约时点待核");
    if (item.requiresCapacity && (selected || historical)
      && !matchesServiceCapacity(actor, item, ledger, order.reductions?.get(item.occurrenceId) ?? [], historical, through))
      gaps.push(historical ? "原配送服务的已用或释放容量与发生项不符" : "原配送服务容量未确认、已变更或不覆盖本次时段");
    options.set(item.occurrenceId, item);
    occurrences.push({ ...original.source, occurrenceId: item.occurrenceId, serviceId: item.serviceId,
      name: item.serviceName, quantity: item.quantity, executionStatus: item.executionStatus,
      ...(original.verified && value.executedQuantity !== undefined && { executedQuantity: item.executedQuantity }),
      startAt: item.scheduledStartAt, endAt: item.scheduledEndAt, locationId: item.serviceLocationId });
  }
  if (order.deliveries === null)
    gaps.push("原报价、已生效续租或换货的服务快照待核");
  else if ((order.deliveries?.size ?? 0) !== options.size)
    gaps.push("原配送约定与当前发生项未能逐项对应，请核对原单");
  const chosen = source.occurrenceId === null ? undefined : options.get(source.occurrenceId);
  // 已经办结的送货服务只留作原件。回收若没有独立的待履约服务，仍以原订单的归还约定为准。
  const requiresSelection = [...options.values()].some(item => item.executionStatus !== "cancelled"
    && (item.executionStatus !== "completed" || source.direction === "outbound" || item.executedQuantity !== item.quantity || !item.actualEndAt));
  if (!chosen && (requiresSelection || source.occurrenceId !== null)) gaps.push("须指定原单当前有效的配送发生项");
  // 仅已出发的本次回收可以核对途中办结的原发生项。办结不能使它再次进入可派清单。
  const completed = collectingAt !== undefined && source.direction === "collection" && chosen?.executionStatus === "completed"
    && chosen.executedQuantity === chosen.quantity && !!chosen.actualStartAt && !!chosen.actualEndAt
    && Date.parse(chosen.actualStartAt) <= Date.parse(chosen.actualEndAt) && Date.parse(chosen.actualEndAt) <= collectingAt;
  if (chosen && !completed && (!["not_started", "in_progress"].includes(chosen.executionStatus) || chosen.executedQuantity >= chosen.quantity
    || chosen.actualEndAt || (chosen.executionStatus === "in_progress") !== !!chosen.actualStartAt
    || chosen.executionStatus === "not_started" && chosen.executedQuantity > 0))
    gaps.push("配送发生项已结束或状态待核");
  const reservation = chosen?.requiresCapacity && chosen.reservationKey ? ledger.receipts.get(chosen.reservationKey) ?? undefined : undefined;
  return { occurrences, chosen, reservation };
}

/** 分次归还把已收份额拆成新分配，原行保留剩余量。只累计同一领取原件且有独立实收的拆行。 */
export function splitReceipts(order: DispatchOrder, through: number, reservationFor: ReturnType<typeof dispatchReservationLookup>) {
  const stock = new Map(order.stockDispositions.map(row => [row.dedupeKey, row]));
  const receivedById = new Map<string, { sourceId: string; row: DispatchOrder["allocations"][number];
    received: DispatchOrder["stockDispositions"][number]; issued: number }>();
  const portions = new Map<string, { pickup: z.infer<typeof allocationPickupReceiptSchema>; reservationId: string;
    itemGroupId: string; quantity: number; receipts: string[] }>();
  const invalid = new Set<string>();
  for (const row of order.allocations) {
    if (row.status !== "returned") continue;
    const meta = dispatchMetadata.safeParse(row.metadata).data;
    const pickup = meta?.pickupReceipt, returned = meta?.returnReceipt;
    if (!pickup || !order.collections && pickup.sourceAllocationId === row.id) continue;
    const sourceId = pickup.sourceAllocationId;
    const reservationId = reservationFor(row, meta)?.id;
    const received = returned && reservationId && stock.get(`${returned.batchId}:${reservationId}:${row.id}`);
    if (!returned || !reservationId || !received || !row.itemGroupId || !Number.isSafeInteger(row.quantity) || row.quantity < 1
      || pickup.orderLineId !== row.orderLineId || row.assetId && (sourceId !== row.id || row.quantity !== 1)
      || returned.sourceAllocationId !== sourceId || returned.orderLineId !== row.orderLineId || returned.quantity !== row.quantity
      || returned.batchId !== received.returnBatchKey || received.quantity !== row.quantity || received.assetId !== row.assetId
      || received.locationId !== (order.returnLocationId ?? order.fulfillmentLocationId) || received.itemGroupId !== row.itemGroupId
      || !matchesDispatchIntake(order, received, row.id, true, through)
      || Date.parse(returned.returnedAt) < Date.parse(pickup.pickedUpAt) || received.receivedAt.getTime() < Date.parse(returned.returnedAt)) {
      invalid.add(sourceId);
      continue;
    }
    if (order.collections) receivedById.set(received.id, { sourceId, row, received, issued: pickup.quantity });
    if (sourceId === row.id) continue;
    const previous = portions.get(sourceId) ?? { pickup, reservationId,
      itemGroupId: row.itemGroupId, quantity: 0, receipts: [] };
    if (!isDeepStrictEqual(previous.pickup, pickup) || previous.reservationId !== reservationId
      || previous.itemGroupId !== row.itemGroupId) invalid.add(sourceId);
    previous.quantity += row.quantity;
    previous.receipts.push(received.id);
    portions.set(sourceId, previous);
  }
  // 送出操作回读时可能已有后续归还。原行加所有实收拆行须恰好还原该次领取。
  function receiptsFor(row: DispatchOrder["allocations"][number], reservationId: string, pickup: z.infer<typeof allocationPickupReceiptSchema>) {
    const portion = portions.get(row.id);
    if (invalid.has(row.id) || row.quantity < 1 || pickup.quantity !== row.quantity + (portion?.quantity ?? 0)
      || portion && (row.assetId || portion.reservationId !== reservationId || portion.itemGroupId !== row.itemGroupId
        || !isDeepStrictEqual(portion.pickup, pickup))) return;
    return portion?.receipts ?? [];
  }
  return { receiptsFor, receivedById };
}

/** 前趟每个原分配必须命中该趟仓库实收。基础配送沿原单分批，续租只会改变余件的预约，
 * 不能拿新的到期时刻改写前批。另选配送服务时仍须逐次核对同一发生项。 */
function priorCollectionsMatch(order: DispatchOrder, appointmentHash: string | undefined,
  receivedById: ReturnType<typeof splitReceipts>["receivedById"], through: number) {
  const seen = new Set<string>();
  for (const { source, entry, receivedAt, receipts } of order.collections ?? []) {
    if (!appointmentHash || receivedAt > through) return false;
    if (entry.appointmentHash !== appointmentHash) {
      if (source.occurrenceId !== null || entry.windowStart !== entry.windowEnd) return false;
      const destination = dispatchDestination(order, source, order.deliveryAddressSnapshot, order.returnLocationSnapshot, order.categoryVersionId);
      const original = dispatchAppointment(source, order.fulfillmentMode, order.fulfillmentLocationId, order.returnLocationId,
        entry.windowStart, destination, undefined);
      if (!original || entry.appointmentHash !== original) return false;
    }
    const expected = new Map(entry.items.map(item => [item.allocationId, item]));
    for (const id of receipts) {
      const proof = receivedById.get(id);
      if (!proof) continue;
      const { row, sourceId, received, issued } = proof;
      const item = expected.get(sourceId);
      if (!item || seen.has(id) || received.receivedAt.getTime() > receivedAt || row.quantity !== item.quantity
        || item.sourceQuantity < item.quantity || item.sourceQuantity > issued || row.orderLineId !== item.orderLineId
        || row.itemGroupId !== item.itemGroupId || row.assetId !== item.assetId) return false;
      seen.add(id);
      expected.delete(sourceId);
    }
    if (expected.size) return false;
  }
  return true;
}

function matchesPickup(order: DispatchOrder, allocationId: string, meta: z.infer<typeof dispatchMetadata>, through: number) {
  const receipt = meta.pickupReceipt;
  if (!receipt || receipt.sourceAllocationId !== allocationId) return false;
  const pickup = Date.parse(receipt.pickedUpAt), recorded = Date.parse(receipt.recordedAt);
  if (pickup < order.createdAt.getTime() || recorded > through) return false;
  if (meta.exchangeId) return receipt.basis === "exchange" && receipt.batchId === meta.exchangeId
    && order.pickups.get(allocationId) === pickup;
  if (pickup !== recorded) return false;
  return receipt.basis === "direct_handover" ? order.permitsDirectPickup
    : receipt.basis === "inspection" && order.pickups.get(allocationId) === recorded;
}

function allocatedGoods(order: DispatchOrder, outbound: boolean, gaps: string[], appointmentHash: string | undefined, through: number) {
  const items: DispatchItem[] = [], assets = new Set<string>(), lines = new Set(order.lines.map(line => line.id));
  const reservationFor = dispatchReservationLookup(order);
  const split = outbound ? undefined : splitReceipts(order, through, reservationFor);
  if (split && !priorCollectionsMatch(order, appointmentHash, split.receivedById, through))
    gaps.push("前批的回收约定、分配或仓库实收待核");
  const receivedIds: string[] = [];
  const remaining = new Map<string, number>();
  for (const row of order.reservations) {
    if (row.status !== (outbound ? "CONFIRMED" : "FULFILLED")) continue;
    const left = row.quantity - row.releasedQuantity;
    if (row.quantity < 1 || row.releasedQuantity < 0 || left < 0 || !lines.has(row.orderLineId)) gaps.push("原预占数量或订单行待核");
    remaining.set(row.id, left);
  }
  for (const row of order.allocations) {
    if (row.status === "returned" || row.status === "released" || !outbound && row.status === "consumed") continue;
    const meta = dispatchMetadata.safeParse(row.metadata ?? {}).data;
    const held = meta && reservationFor(row, meta);
    if (!held) {
      gaps.push("分配与原预占未能唯一对应，请核对原订单行、型号和地点");
      continue;
    }
    const left = remaining.get(held.id);
    if (left === undefined || !lines.has(row.orderLineId)
      || (held.itemGroup.inventoryMode === "SERIALIZED") !== !!row.assetId
      || row.assetId && (row.asset?.itemGroupId !== held.itemGroupId || row.asset?.locationId !== held.locationId)
      || meta.returnReceipt || row.quantity < 1 || row.quantity > left || row.assetId && (row.quantity !== 1 || assets.has(row.assetId))) {
      gaps.push("已配实物与原预占的数量、型号或地点不符"); continue;
    }
    const receipt = meta.pickupReceipt;
    if (outbound) {
      if (!["locked", "allocated"].includes(row.status) || receipt) gaps.push("原配货尚未锁定");
      if (row.asset && !["RESERVED", "AVAILABLE"].includes(row.asset.status)) gaps.push("已配单件当前不可装载，请核对原实物状态");
    } else if (!(row.status === "picked_up" || row.status === "locked" && meta.exchangeId) || !receipt
      || receipt.orderLineId !== row.orderLineId || !matchesPickup(order, row.id, meta, through)) {
      gaps.push("回收缺少原领取或换入凭据");
    } else {
      const receipts = split?.receiptsFor(row, held.id, receipt);
      if (!receipts) gaps.push("分批实收与原领取、尚待回收的数量或来源不符");
      else for (const id of receipts) receivedIds.push(id);
    }
    remaining.set(held.id, left - row.quantity);
    if (row.assetId) assets.add(row.assetId);
    items.push({ allocationId: row.id, orderLineId: row.orderLineId, itemGroupId: held.itemGroupId, assetId: row.assetId, quantity: row.quantity });
  }
  if (!items.length || [...remaining.values()].some(left => left !== 0)) gaps.push("原配货或仍在客户处的数量待核");
  return { items, receivedIds };
}

export function localDispatchOrigin(actor: DispatchActor, order: DispatchOrder, source: DispatchLocal, collectingAt?: number) {
  order = dispatchOrderAppointmentAt(order, collectingAt ?? Date.now());
  if (source.orderId !== order.id || !["delivery", "onsite_delivery"].includes(order.fulfillmentMode)) throw notVisible();
  const gaps: string[] = [], outbound = source.direction === "outbound";
  const place = outbound ? order.fulfillmentLocationId : order.returnLocationId ?? order.fulfillmentLocationId;
  const endpoint = outbound ? order.startAt.toISOString()
    : order.collectionAt ?? (order.effectiveEndAt ?? order.endAt).toISOString();
  if (order.status !== (outbound ? "READY_FOR_PICKUP" : "RENTING")) gaps.push(outbound ? "原订单尚不可装载" : "原订单当前不可上门回收");
  const serviceGaps: string[] = [];
  const { occurrences, chosen, reservation } = serviceBasis(actor, order, source, serviceGaps, collectingAt);
  gaps.push(...serviceGaps);
  if (chosen && chosen.serviceLocationId !== place) gaps.push("服务发生项地点与原交接地点不符");
  const destination = dispatchDestination(order, source, order.deliveryAddressSnapshot,
    outbound ? order.fulfillmentLocationSnapshot : order.returnLocationSnapshot, order.categoryVersionId);
  if (!destination) gaps.push(order.destinationKind === "tenant_location" ? "原据点、地址或联系人快照待核" : "原配送目的地及联系人待核");
  const appointmentHash = dispatchAppointment(source, order.fulfillmentMode, order.fulfillmentLocationId, order.returnLocationId,
    endpoint, destination, chosen);
  const { items, receivedIds } = allocatedGoods(order, outbound, gaps, appointmentHash, collectingAt ?? Date.now());
  const period = dispatchPeriod(order);
  if (outbound && !period) gaps.push("原订单占用时段或周转缓冲待核");
  // 只有原方式独立履约时才用订单约定单点。未选定或缺证的配送服务不能借用它作为服务窗。
  const appointment = serviceGaps.length ? null : endpoint;
  const windowStart = chosen?.scheduledStartAt ?? appointment, windowEnd = chosen?.scheduledEndAt ?? appointment;
  const sourceHash = requestFingerprint({ tenantId: actor.tenantId, workspaceId: actor.workspaceId, source, place, endpoint,
    mode: order.fulfillmentMode, category: order.categoryCode, address: destination?.basis ?? order.deliveryAddressSnapshot, service: chosen ?? null,
    reservationId: reservation?.id, capacityId: reservation?.capacity.id, period, items, receivedIds, reservations: order.reservations,
    fulfillmentLocationId: order.fulfillmentLocationId, returnLocationId: order.returnLocationId ?? order.fulfillmentLocationId,
    allocations: order.allocations.map(({ asset: _currentAsset, ...allocation }) => allocation), status: order.status });
  const origin: DispatchOrigin = { source, sourceHash, status: order.status.toLowerCase(), windowStart, windowEnd,
    local: { locationId: place, mode: order.fulfillmentMode, categoryCode: order.categoryCode, appointmentAt: endpoint,
      hasDestination: !!destination, destinationKind: order.destinationKind ?? destination?.kind },
    locationIds: [...new Set([order.fulfillmentLocationId, order.returnLocationId ?? order.fulfillmentLocationId])],
    items, occurrences, events: [], gaps: [...new Set(gaps)] };
  return { origin, destination, place, reservation, period, appointmentHash };
}

/** 出发前仍比较整单。现场交回时，服务开始、同单其他分配独立归还都可能改变整单摘要。
 * 按本站当时选定的分配、领取原件、余量和容量行复核，不得换用同型号的另一笔领取。 */
export function collectionBasis(order: DispatchOrder, goods: { allocationId: string; quantity: number }[],
  appointmentHash: string, reservation: DispatchOrder["serviceReservations"][number] | undefined) {
  const ids = new Set(goods.map(row => row.allocationId));
  const allocations = order.allocations.filter(row => ids.has(row.id)).map(({ asset: _live, ...row }) => row);
  return requestFingerprint({ appointmentHash, orderId: order.id, categoryVersionId: order.categoryVersionId,
    goods, allocations, reservationId: reservation?.id, capacityId: reservation?.capacity.id });
}

/** 经营期间沿同一事务复验原单；缺少凭证读口时不能认定里程碑有效。 */
export type DispatchCarrierReader = Pick<DispatchTx, "$queryRaw"> & {
  rentalOrder: Pick<DispatchTx["rentalOrder"], "findFirst">;
  fileAsset?: Pick<DispatchTx["fileAsset"], "findMany">;
};

/** 沿承运登记、客户签收和仓库验收的原上传场景核对。只观察已获权原单的绑定，文件及下载权限留在原入口。 */
async function carrierProofs(tx: Pick<DispatchCarrierReader, "fileAsset">, actor: Pick<DispatchActor, "tenantId" | "workspaceId">, orderId: string,
  events: { id: string; type: string; evidenceFileAssetIds: unknown }[]) {
  const verified = new Set<string>();
  if (!tx.fileAsset?.findMany) return verified;
  const proof = z.array(id).min(1);
  // 原单每类里程碑至多一次。重复或缺失时保留此前可核的原件，不从冲突记录中选一条。
  const entries: { event: typeof events[number]; ids: string[] }[] = [];
  for (const type of RENTAL_CARRIER_SHIPMENT_EVENT_TYPES) {
    const matches = events.filter(event => event.type === type);
    if (matches.length !== 1) break;
    const ids = proof.safeParse(matches[0].evidenceFileAssetIds).data;
    if (!ids || new Set(ids).size !== ids.length) break;
    entries.push({ event: matches[0], ids });
  }
  const ids = [...new Set(entries.flatMap(entry => entry.ids))];
  // 原承运登记允许同一里程碑关联多份凭证。分批限制查询参数，逐份核完整集合。
  const scenes = new Map<string, string>();
  for (let start = 0; start < ids.length; start += 500) {
    const files = await tx.fileAsset.findMany({ where: { tenantId: actor.tenantId, businessModule: "rental-core",
      businessType: "rental_order", businessId: orderId, id: { in: ids.slice(start, start + 500) }, status: "active",
      metadata: { path: ["workspaceId"], equals: actor.workspaceId },
      AND: [
        { OR: [{ mimeType: { startsWith: "image/" } }, { mimeType: "application/pdf" }] },
        { OR: [{ uploadScene: { in: ["carrier-shipment-evidence", "pickup-evidence", "return-evidence"] } },
          { uploadScene: "handover-signature", metadata: { path: ["handoverStage"], equals: "pickup" } }] }
      ] }, select: { id: true, uploadScene: true } });
    for (const file of files) scenes.set(file.id, file.uploadScene);
  }
  for (const { event, ids } of entries) {
    const valid = ids.every(fileId => {
      const scene = scenes.get(fileId);
      return scene === "carrier-shipment-evidence"
        || event.type === "customer_signed" && (scene === "pickup-evidence" || scene === "handover-signature")
        || event.type === "warehouse_received" && scene === "return-evidence";
    });
    if (!valid) break;
    verified.add(event.id);
  }
  return verified;
}

type CarrierEvidenceEvent = { id: string; orderId: string; type: string; occurredAt: Date; evidenceFileAssetIds: unknown;
  trackingNumber: string; carrierName: string };

/** 当前获权读口和已验签原对象回调共用同一凭证、顺序及实际起租核验；调用方先取得原对象范围。 */
export async function readDispatchCarrierEvidence(tx: Pick<DispatchCarrierReader, "fileAsset">, scope: Pick<DispatchActor, "tenantId" | "workspaceId">,
  orderId: string, events: CarrierEvidenceEvent[], actualRentalStartAt: Date | null, observedAt: number) {
  const proofs = await carrierProofs(tx, scope, orderId, events);
  const rows = events.map(row => ({ ...row, hasEvidence: !!row.trackingNumber.trim() && !!row.carrierName.trim()
    && proofs.has(row.id) }));
  const actualStart = actualRentalStartAt?.toISOString();
  const confirmed: typeof rows = [];
  // 同毫秒交接按原业务顺序核准，后续缺证保留此前可核的原件。
  for (const type of RENTAL_CARRIER_SHIPMENT_EVENT_TYPES) {
    const row = rows.find(item => item.type === type && item.hasEvidence);
    if (!row || row.orderId !== orderId || row.occurredAt.getTime() > observedAt) break;
    if (type === "outbound_dispatched") {
      if (actualRentalStartAt && row.occurredAt > actualRentalStartAt) break;
    } else if (!shipmentBillingStage([...confirmed, row], actualStart)) break;
    confirmed.push(row);
  }
  return { rows, confirmed, actualStart };
}

async function readDispatchTransferSource(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  source: Extract<DispatchSource, { kind: "transfer" }>) {
  const { tenantId, workspaceId } = actor;
  assertAssetTransferAuthority(getRentalHumanRequestIdentity(), tenantId, workspaceId, "read");
  const visibility = services.foundation.coreFacts.preventiveSources(tx, tenantId, workspaceId);
  const asset = await tx.rentalAsset.findFirst({ where: { tenantId, workspaceId, id: source.assetId,
    AND: [await visibility.assetWhere(source.assetId)] }, select: { id: true } });
  if (!asset) throw notVisible();
  const sites = actor.locations ? sql`AND ${JSON.stringify(actor.locations)}::jsonb ? (t.body->>'fromLocationId')
    AND ${JSON.stringify(actor.locations)}::jsonb ? (t.body->>'toLocationId')` : empty;
  const [row] = await tx.$queryRaw<AssetTransferRow[]>(sql`SELECT t.*, ${transferEvidence} AS linked FROM rental_asset_transfers t
    WHERE t."tenantId"=${tenantId} AND t."workspaceId"=${workspaceId} AND t."assetId"=${asset.id} AND t.id=${source.transferId} ${sites}`);
  if (!row) throw notVisible();
  const transfer = decodeAssetTransfer(row);
  actor.site(transfer.fromLocationId); actor.site(transfer.toLocationId);
  return { row, transfer };
}

async function readDispatchCarrierSource(tx: Pick<DispatchCarrierReader, "rentalOrder">, actor: DispatchActor,
  source: Extract<DispatchSource, { kind: "carrier" }>) {
  const { tenantId, workspaceId } = actor;
  if (!actor.allowed("rental-os:order:view")) throw notVisible();
  const order = await tx.rentalOrder.findFirst({ where: { id: source.orderId, tenantId, workspaceId, fulfillmentMode: "carrier_shipping",
    AND: [actor.orderWhere] }, select: { status: true, fulfillmentLocationId: true, returnLocationId: true, actualRentalStartAt: true,
      carrierRentalDueAt: true,
      carrierShipmentEvents: { where: { tenantId, workspaceId }, orderBy: [{ occurredAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
        select: { id: true, orderId: true, type: true, occurredAt: true, evidenceFileAssetIds: true, trackingNumber: true, carrierName: true,
          tenantId: true, workspaceId: true, createdAt: true, idempotencyKey: true } } } });
  if (!order) throw notVisible();
  const locationIds = [...new Set([order.fulfillmentLocationId, order.returnLocationId ?? order.fulfillmentLocationId])];
  locationIds.forEach(actor.site);
  return { order, locationIds };
}

/** 原号拒绝回读复用原对象及两端范围，交接凭证继续由实际发生项读取核验。 */
export async function verifyDispatchOriginAccess(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  source: Exclude<DispatchSource, { kind: "local" }>): Promise<void> {
  if (source.kind === "transfer") await readDispatchTransferSource(tx, actor, services, source);
  else await readDispatchCarrierSource(tx, actor, source);
}

export async function readDispatchOrigin(tx: DispatchTx, actor: DispatchActor, services: DispatchServices, source: DispatchSource,
  projection: "source" | "detail" = "source"): Promise<DispatchOrigin> {
  const { tenantId, workspaceId } = actor;
  if (source.kind === "transfer") {
    const { row, transfer } = await readDispatchTransferSource(tx, actor, services, source);
    if (!row.linked) throw new ConflictException("调拨发运或到达的原交接依据不完整");
    const receipts = await verifyTransferReceipts(tx, tenantId, workspaceId, [transfer]);
    const events = receipts.sort((a, b) => a.revision - b.revision).map(({ id, revision }) => ({ id,
      type: revision === 1 ? "dispatch" : transfer.status === "received" ? "receive" : "return_to_source",
      occurredAt: revision === 1 ? transfer.dispatchedAt : transfer.endedAt!, verified: true }));
    const { assetId, itemGroupId, fromLocationId, toLocationId, revision } = transfer;
    return { source, sourceHash: requestFingerprint([transfer, events]), locationIds: [fromLocationId, toLocationId],
      transfer: { assetId, itemGroupId, fromLocationId, toLocationId, revision },
      status: transfer.status, windowStart: transfer.dispatchedAt, windowEnd: transfer.plannedArrivalAt ?? null,
      items: [], occurrences: [], events, gaps: [] };
  }
  if (source.kind === "local") {
    const orders = await dispatchOrders(tx, actor, [source]);
    return localDispatchOrigin(actor, orders.get(source.orderId)!, source).origin;
  }
  return (await readDispatchCarrierOrigin(tx, actor, source, projection)).origin;
}

/** 费用确认和期间复验共用本次获权的原事件。收据定位信息仅供同事务核对，不进入外部投影。 */
export async function readDispatchCarrierOrigin(tx: DispatchCarrierReader, actor: DispatchActor,
  source: Extract<DispatchSource, { kind: "carrier" }>, projection: "source" | "detail" = "source") {
  const { tenantId, workspaceId } = actor;
  const { order, locationIds } = await readDispatchCarrierSource(tx, actor, source);
  // 原始事件摘要不含新增的收据定位字段。成本、回调和外部查询仍核原版本，不向供应商发送核物清单。
  const events = order.carrierShipmentEvents.map(({ id, orderId, type, occurredAt, evidenceFileAssetIds, trackingNumber, carrierName }) =>
    ({ id, orderId, type, occurredAt, evidenceFileAssetIds, trackingNumber, carrierName }));
  const { rows, confirmed, actualStart } = await readDispatchCarrierEvidence(tx, actor, source.orderId,
    events, order.actualRentalStartAt, Date.now());
  const received = confirmed.some(row => row.type === "warehouse_received");
  const stage = confirmed.length === rows.length && carrierHandoverMatchesOrder(order, received)
    ? shipmentBillingStage(rows, actualStart) : undefined;
  // 详情按实际时刻展示，同刻按已核的交接先后排列。原来源摘要和存量成本仍按登记顺序复核。
  const verified = new Map(confirmed.map((row, index) => [row.id, index]));
  const timeline = projection === "detail" ? [...rows].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime()
    || (verified.get(a.id) ?? confirmed.length) - (verified.get(b.id) ?? confirmed.length)) : rows;
  const parcels: NonNullable<DispatchOrigin["carrier"]>["parcels"] = [];
  for (const row of timeline) {
    if (!RENTAL_CARRIER_SHIPMENT_EVENT_TYPES.some(type => type === row.type)) continue;
    const direction = row.type === "customer_handoff" || row.type === "warehouse_received" ? "collection" : "outbound";
    const parcel = parcels.find(item => item.direction === direction && item.trackingNumber === row.trackingNumber
      && item.carrierName === row.carrierName);
    if (parcel) parcel.eventIds.push(row.id);
    else parcels.push({ direction, trackingNumber: row.trackingNumber, carrierName: row.carrierName, eventIds: [row.id] });
  }
  if (projection === "detail") {
    const originals = await readCarrierParcelContents(tx, actor, order.carrierShipmentEvents.filter(event => verified.has(event.id)));
    for (const parcel of parcels) {
      const eventId = parcel.eventIds.find(id => originals.has(id));
      if (!eventId) continue;
      const { contents } = originals.get(eventId)!;
      const locationId = parcel.direction === "outbound" ? order.fulfillmentLocationId : order.returnLocationId ?? order.fulfillmentLocationId;
      if (contents.direction !== parcel.direction || contents.locationId !== locationId) continue;
      parcel.contents = { eventId, items: contents.items.map(({ allocationId, itemGroupId, assetId, quantity }) =>
        ({ allocationId, itemGroupId, assetId, quantity })) };
    }
  }
  const origin: DispatchOrigin = { source, sourceHash: requestFingerprint({ tenantId, workspaceId, source, locationIds, orderStatus: order.status,
    actualStart,
    rows: rows.map(row => ({ ...row, occurredAt: row.occurredAt.toISOString() })) }), locationIds,
    carrier: { orderStatus: order.status.toLowerCase(), parcels },
    status: stage ?? "unknown", windowStart: null, windowEnd: null, occurrences: [], items: [],
    events: timeline.map(row => ({ id: row.id, type: row.type, occurredAt: row.occurredAt.toISOString(), verified: verified.has(row.id) })),
    gaps: stage ? [] : ["原承运单、里程碑或凭证不完整，请核对原单"] };
  return { origin, events: order.carrierShipmentEvents };
}
