/** 只核对原订单已提交的交付、检查和回库处置。请求键、领取批次与归还拆行分别匹配，
 * 运输人员无权借此执行原订单动作。未找到原收据时只允许继续核对原键。 */
import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { assetProfileId as id } from "./asset-operating-profile";
import { dispatchAppointment, dispatchDestination, dispatchMetadata, dispatchOrders, dispatchOrderAppointmentAt, matchedDeliverySource,
  matchesDispatchIntake, splitReceipts, type DispatchOrder } from "./postgres-dispatch-source";
import { dispatchReservationLookup } from "./transport-dispatch-load";
import { holdDispatchSources } from "./postgres-dispatch-admission";
import type { DispatchActor, DispatchServices, DispatchTx } from "./transport-dispatch-access";
import type { DispatchLocal, DispatchManifestItem } from "./transport-dispatch";

export interface HandoverCheck {
  source: DispatchLocal;
  appointmentHash: string;
  reference: string;
  items: DispatchManifestItem[];
  affected?: ReadonlyMap<string, number>;
  from: number;
  to: number;
}

export interface DispatchReturnAllocation {
  orderId: string;
  sourceAllocationId: string;
  allocationId: string;
  quantity: number;
  pickupQuantity: number;
  receiptId: string;
  dispositionId: string;
}

const allocation = z.object({ id, orderId: id, orderLineId: id, itemGroupId: id.nullish(), assetId: id.nullish(),
  status: z.string(), quantity: z.number().int().positive(), metadata: dispatchMetadata.nullish() });
type ReceiptAllocation = z.infer<typeof allocation>;
interface Receipt {
  id: string; orderId: string; action: string; orderStatus: string; updatedAt: string;
  inspectionId: string | null; stage: string | null; allocations: ReceiptAllocation[]; exceptionItems: unknown;
  mode: string; pickup: string; returned: string | null; endpoint: string; destination: unknown; services: unknown[] | null;
  point: unknown; categoryVersionId: string | null;
}
const mismatch = () => new ConflictException("原交接的时点、物品或份额与本次运输不符，请核对原单");
const pending = () => new ServiceUnavailableException("原交接或实收依据仍待核，请按原操作号查询");
const within = (instant: string, check: HandoverCheck) => {
  const time = Date.parse(instant);
  return time >= check.from && time <= check.to;
};

/** 客户交回时只关联本次员工现场签字。回仓后还须另核原订单实收。 */
export async function collectionSignature(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  order: DispatchOrder, operationId: string, fileId: string) {
  const locationId = order.returnLocationId ?? order.fulfillmentLocationId;
  const locationName = order.returnLocationName ?? order.fulfillmentLocationName;
  const file = await tx.fileAsset.findFirst({ where: { id: fileId, tenantId: actor.tenantId, status: "active",
    uploadedBy: actor.userId, businessModule: "rental-core", businessType: "rental_order", businessId: order.id,
    uploadScene: "handover-signature" },
    select: { id: true, businessType: true, businessId: true, uploadScene: true, metadata: true, checksum: true } });
  if (!file?.checksum?.trim() || !z.object({ workspaceId: z.literal(actor.workspaceId), uploadedByUserId: z.literal(actor.userId),
    handoverStage: z.literal("return"), handoverBatchId: z.literal(operationId), handoverLocationId: z.literal(locationId),
    handoverLocationName: z.literal(locationName)
  }).safeParse(file.metadata).success) throw new ConflictException("须核对本次回收、本人和原订单地点的现场签字");
  await services.fileAccess.assertRead(actor.tenantId, file, false, tx);
  return file.id;
}

/** 同一操作号可能在不同动作下出现，必须同时核对原单、方向及正式检查记录。 */
async function handoverReceipts(tx: DispatchTx, actor: DispatchActor, checks: HandoverCheck[], stage: "pickup" | "return") {
  const wanted = checks.map(({ source, reference }) => ({ orderId: source.orderId, reference }));
  const rows = await tx.$queryRaw<Array<Omit<Receipt, "allocations"> & { allocations: unknown }>>(sql`
    SELECT r.id, r."orderId", r.action, o.snapshot->>'status' AS "orderStatus", o.snapshot->>'updatedAt' AS "updatedAt",
      o.snapshot->'allocations' AS allocations, i.id AS "inspectionId", i.stage,
      CASE WHEN jsonb_typeof(i.exceptions)='array' THEN (
        SELECT jsonb_agg(CASE WHEN jsonb_typeof(e)='object' AND e ? 'code' AND e ? 'description'
          THEN coalesce(e->'allocationId','null'::jsonb) ELSE 'false'::jsonb END)
        FROM jsonb_array_elements(i.exceptions) e) END AS "exceptionItems",
      o.snapshot->>'fulfillmentMode' AS mode,o.snapshot->>'fulfillmentLocationId' AS pickup,o.snapshot->>'returnLocationId' AS returned,
      CASE WHEN ${stage === "pickup"} THEN o.snapshot->>'startAt' ELSE coalesce(o.snapshot->>'effectiveEndAt',o.snapshot->>'endAt') END AS endpoint,
      o.snapshot->'deliveryAddressSnapshot' AS destination,o.snapshot->'serviceSnapshots' AS services,
      o.snapshot->>'categoryVersionId' AS "categoryVersionId",
      CASE WHEN ${stage === "pickup"} THEN o.snapshot->'fulfillmentLocationSnapshot' ELSE o.snapshot->'returnLocationSnapshot' END AS point
    FROM jsonb_to_recordset(${JSON.stringify(wanted)}::jsonb) w("orderId" text,reference text)
    JOIN rental_order_idempotency_records r ON r."tenantId"=${actor.tenantId} AND r."workspaceId"=${actor.workspaceId}
      AND r."orderId"=w."orderId" AND r."idempotencyKey"=w.reference AND r.status='succeeded'
      AND r.action IN ('order.handover','order.inspection','order.partial-return')
    CROSS JOIN LATERAL (SELECT CASE WHEN r.action='order.inspection' THEN r.response->'order' ELSE r.response END AS snapshot) o
    LEFT JOIN rental_inspection_records i ON i."tenantId"=r."tenantId" AND i."workspaceId"=r."workspaceId"
      AND i."orderId"=r."orderId" AND i.id=r.response#>>'{inspection,id}' AND i.stage=r.response#>>'{inspection,stage}'
    WHERE o.snapshot->>'id'=r."orderId" AND o.snapshot->>'tenantId'=r."tenantId"`);
  const result = new Map<string, Receipt>();
  for (const row of rows) {
    if (row.action === "order.inspection") {
      if (!row.inspectionId) throw pending();
      if (row.stage !== stage) continue;
    } else if (row.action === "order.partial-return" ? stage !== "return"
      : row.orderStatus !== (stage === "pickup" ? "renting" : "settling")) continue;
    if (result.has(row.orderId)) throw mismatch();
    const allocations = z.array(allocation).safeParse(row.allocations).data;
    if (!allocations || allocations.some(item => item.orderId !== row.orderId)
      || new Set(allocations.map(item => item.id)).size !== allocations.length) throw pending();
    result.set(row.orderId, { ...row, allocations });
  }
  return result;
}

function verifyPickup(check: HandoverCheck, receipt: Receipt, rows: ReceiptAllocation[], order: DispatchOrder) {
  if (receipt.orderStatus !== "renting") throw mismatch();
  const issued = new Map(rows.filter(row => row.status === "picked_up" || row.status === "consumed").map(row => [row.id, row]));
  if (issued.size !== check.items.length) throw mismatch();
  const actual = new Map(order.allocations.map(row => [row.id, row]));
  const reservationFor = dispatchReservationLookup(order);
  const splits = order.stockDispositions.length ? splitReceipts(order, Date.now(), reservationFor) : undefined;
  for (const item of check.items) {
    const row = issued.get(item.allocationId), live = actual.get(item.allocationId);
    if (!row || !live || row.orderLineId !== item.orderLineId || live.orderLineId !== item.orderLineId
      || (row.assetId ?? null) !== item.assetId || row.quantity !== item.quantity || live.assetId !== item.assetId
      || item.sourceQuantity !== item.quantity) throw mismatch();
    const metadata = dispatchMetadata.safeParse(live.metadata ?? {}).data;
    const reservation = reservationFor(row, row.metadata);
    if (!metadata || !reservation || reservationFor(live, metadata)?.id !== reservation.id) throw pending();
    if (reservation.itemGroupId !== item.itemGroupId) throw mismatch();
    // 原耗材在领取动作内直接核销，不能为它补造出租或回收凭据。
    if (row.status === "consumed" && live.status === "consumed" && !item.assetId && live.quantity === item.quantity) continue;
    const pickup = row.metadata?.pickupReceipt;
    if (!pickup || !metadata.pickupReceipt) throw pending();
    if (row.status !== "picked_up" || live.status !== "picked_up" && live.status !== "returned"
      || pickup.sourceAllocationId !== row.id || pickup.orderLineId !== row.orderLineId
      || pickup.quantity !== row.quantity || !within(pickup.pickedUpAt, check)
      || Date.parse(pickup.recordedAt) !== Date.parse(pickup.pickedUpAt) || !isDeepStrictEqual(metadata.pickupReceipt, pickup)
      || (receipt.inspectionId ? pickup.basis !== "inspection" || pickup.batchId !== receipt.inspectionId
        : pickup.basis !== "direct_handover")) throw mismatch();
    if (splits ? !splits.receiptsFor(live, reservation.id, pickup) : live.quantity !== pickup.quantity) throw pending();
  }
}

/** 只传请求头时，原部分归还另生成批号。订单锁下每次成功只追加一批，收据保留此前的分配。
 * 同单有多批时按本次快照与上一份快照的唯一增量核实，不能用时间先后解同毫秒的并列。 */
async function directReturnBatches(tx: DispatchTx, actor: DispatchActor, checks: HandoverCheck[],
  orders: Map<string, DispatchOrder>, receipts: Map<string, Receipt>) {
  const result = new Map<string, string>();
  const wanted: { orderId: string; receiptId: string; batches: string[]; since: string; through: string }[] = [];
  for (const check of checks) {
    const orderId = check.source.orderId, receipt = receipts.get(orderId);
    if (receipt?.action !== "order.partial-return") continue;
    if (!within(receipt.updatedAt, check)) throw mismatch();
    const through = Date.parse(receipt.updatedAt);
    const eligible = new Set(orders.get(orderId)!.stockDispositions.filter(row => row.inspectionId === null
      && row.receivedAt.getTime() >= check.from && row.receivedAt.getTime() <= through).map(row => row.returnBatchKey));
    const batches = new Set<string>();
    for (const item of receipt.allocations) {
      const batch = item.metadata?.returnReceipt?.batchId;
      if (item.status === "returned" && batch && eligible.has(batch)) batches.add(batch);
    }
    if (!batches.size) throw pending();
    // 业务批号可以恰好与另一笔请求头同名。多批时始终沿指定操作的原响应辨认新增批次。
    const keys = [...batches];
    if (keys.length === 1) result.set(orderId, keys[0]);
    else wanted.push({ orderId, receiptId: receipt.id, batches: keys, since: new Date(check.from).toISOString(), through: receipt.updatedAt });
  }
  if (!wanted.length) return result;
  // 只回查同单、同一交接窗口的直接归还，不读取其他订单或把整份历史响应带出数据库。
  const previous = await tx.$queryRaw<{ orderId: string; batches: string[] }[]>(sql`
    SELECT w."orderId",array_agg(DISTINCT part.batch) AS batches
    FROM jsonb_to_recordset(${JSON.stringify(wanted)}::jsonb) w("orderId" text,"receiptId" text,batches jsonb,since text,through text)
    JOIN rental_order_idempotency_records r ON r."tenantId"=${actor.tenantId} AND r."workspaceId"=${actor.workspaceId}
      AND r."orderId"=w."orderId" AND r.id<>w."receiptId" AND r.action='order.partial-return' AND r.status='succeeded'
      AND r.response->>'id'=r."orderId" AND r.response->>'tenantId'=r."tenantId" AND r.response->>'status'='renting'
      AND (r.response->>'updatedAt') BETWEEN w.since AND w.through
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.response->'allocations')='array'
      THEN r.response->'allocations' END) a
    CROSS JOIN LATERAL (SELECT a#>>'{metadata,returnReceipt,batchId}' AS batch) part
    WHERE a->>'status'='returned' AND a->>'orderId'=r."orderId" AND w.batches ? part.batch
    GROUP BY w."orderId",r.id,w.batches HAVING count(DISTINCT part.batch)=jsonb_array_length(w.batches)-1`);
  const prior = new Map(previous.map(row => [row.orderId, new Set(row.batches)]));
  if (prior.size !== wanted.length || prior.size !== previous.length) throw pending();
  for (const { orderId, batches } of wanted) {
    const added = batches.filter(batch => !prior.get(orderId)?.has(batch));
    if (added.length !== 1) throw pending();
    result.set(orderId, added[0]);
  }
  return result;
}

function verifyReturn(check: HandoverCheck, receipt: Receipt, rows: ReceiptAllocation[], order: DispatchOrder, directBatch?: string,
  returnedAllocations?: DispatchReturnAllocation[]) {
  const partial = receipt.orderStatus === "renting";
  if (!partial && receipt.orderStatus !== "settling" || receipt.action === "order.partial-return" && !partial) throw mismatch();
  const expected = new Map(check.items.map(item => [item.allocationId, item]));
  const actual = new Map(order.allocations.map(row => [row.id, row]));
  const issued = new Map(rows.map(row => [row.id, row]));
  const reservationFor = dispatchReservationLookup(order);
  const received: string[] = [];
  const exceptions = new Set(z.array(id.nullable()).safeParse(receipt.exceptionItems).data);
  // 整单原动作的批号由仓库生成；部分归还的剩余行保留原分配号，实收行才有本批原件。
  // 直接归还在生成处置后写入本批响应。后续批次即使先于司机登记回仓，也不能混入本次收据。
  // 归还检查先登记原检查，再生成实收，须用检查号关联，不能套用直接归还的时间上界。
  const upper = receipt.inspectionId ? check.to : Date.parse(receipt.updatedAt);
  const eligible = order.stockDispositions.filter(row => row.inspectionId === receipt.inspectionId
    && row.receivedAt.getTime() >= check.from && row.receivedAt.getTime() <= upper);
  // 同一回仓窗口内可能另有其他分配独立归还。整单归还只认本次仍在途的原分配。
  let parts = eligible;
  if (!receipt.inspectionId && partial) {
    parts = eligible.filter(row => row.returnBatchKey === directBatch);
  } else if (!receipt.inspectionId) {
    const first = check.items[0];
    const original = issued.get(first.allocationId);
    const reservationId = original && reservationFor(original, original.metadata)?.id;
    if (!reservationId) throw pending();
    const anchors = eligible.filter(row => row.dedupeKey === `${row.returnBatchKey}:${reservationId}:${first.allocationId}`);
    if (anchors.length !== 1) throw pending();
    parts = eligible.filter(row => row.returnBatchKey === anchors[0].returnBatchKey);
  }
  const dispositions = new Map(parts.map(row => [row.dedupeKey, row]));
  const batches = new Set(parts.map(row => row.returnBatchKey));
  if (batches.size !== 1 || dispositions.size !== check.items.length || parts.length !== dispositions.size) throw pending();
  if (partial && receipt.inspectionId && order.inspections.get(receipt.inspectionId)?.quantities.size !== parts.length) throw pending();
  const batch = parts[0].returnBatchKey;
  for (const row of rows) {
    if (row.status !== "returned") continue;
    const returned = row.metadata?.returnReceipt;
    if (partial !== !!returned || returned && returned.batchId !== batch) continue;
    const sourceId = returned?.sourceAllocationId ?? row.id;
    const item = expected.get(sourceId);
    const live = actual.get(row.id);
    const metadata = dispatchMetadata.safeParse(live?.metadata ?? {}).data;
    const pickup = row.metadata?.pickupReceipt;
    // 原归还检查把异常转到实收的拆行，不能拿余量、另一行或另一批的检查代替。
    if (check.affected?.has(sourceId) && (!receipt.inspectionId || !exceptions.has(null) && !exceptions.has(row.id)))
      throw new ConflictException("运输异常与本批归还检查未能逐项对应，请核对原检查和实收分配");
    if (!pickup || !metadata?.pickupReceipt) throw pending();
    if (!item || !live || live.status !== "returned" || row.orderLineId !== item.orderLineId
      || pickup.sourceAllocationId !== sourceId || pickup.orderLineId !== item.orderLineId || pickup.quantity < item.sourceQuantity
      || Date.parse(pickup.recordedAt) > check.from || !isDeepStrictEqual(metadata.pickupReceipt, pickup)
      || (row.assetId ?? null) !== item.assetId
      || row.quantity !== item.quantity || live.quantity !== item.quantity || live.assetId !== item.assetId
      || live.orderLineId !== item.orderLineId
      || !isDeepStrictEqual(metadata.returnReceipt, returned)
      || returned && (returned.quantity !== row.quantity || returned.orderLineId !== row.orderLineId)) throw mismatch();
    // 同一分配可分批交回相同数量。必须核本次拆行后原行的真实余量，不能复用前一批收据。
    const remainder = item.sourceQuantity - item.quantity, original = issued.get(sourceId);
    if (returned && !within(returned.returnedAt, check) || remainder < 0 || (remainder === 0 ? row.id !== sourceId
      : !returned || row.id === sourceId || !original || original.quantity !== remainder || original.orderLineId !== item.orderLineId
        || original.itemGroupId !== item.itemGroupId || original.status !== "picked_up" && !(original.status === "locked" && original.metadata?.exchangeId)
        || !isDeepStrictEqual(original.metadata?.pickupReceipt, pickup))) throw mismatch();
    const reservation = reservationFor(row, row.metadata);
    if (!reservation || reservation.itemGroupId !== item.itemGroupId || reservationFor(live, metadata)?.id !== reservation.id
      || remainder > 0 && (!original || reservationFor(original, original.metadata)?.id !== reservation.id))
      throw pending();
    const part = dispositions.get(`${batch}:${reservation.id}:${row.id}`);
    if (!part || !matchesDispatchIntake(order, part, row.id, partial, check.to)) throw pending();
    if (part.inspectionId !== receipt.inspectionId || part.itemGroupId !== item.itemGroupId || part.assetId !== item.assetId
      || part.locationId !== (order.returnLocationId ?? order.fulfillmentLocationId) || part.quantity !== item.quantity
      || part.receivedAt.getTime() < check.from || part.receivedAt.getTime() > check.to
      || returned && part.receivedAt.getTime() < Date.parse(returned.returnedAt)) throw mismatch();
    expected.delete(sourceId);
    received.push(part.id);
    returnedAllocations?.push({ orderId: order.id, sourceAllocationId: sourceId, allocationId: row.id,
      quantity: row.quantity, pickupQuantity: pickup.quantity, receiptId: receipt.id, dispositionId: part.id });
  }
  if (expected.size) throw pending();
  return received;
}

export async function verifyDispatchHandover(tx: DispatchTx, actor: DispatchActor, stage: "pickup" | "return",
  locationId: string, checks: HandoverCheck[], returnedAllocations?: DispatchReturnAllocation[]) {
  if (!checks.length) return [];
  const orderIds = checks.map(check => check.source.orderId);
  if (new Set(orderIds).size !== orderIds.length) throw mismatch();
  const orders = await dispatchOrders(tx, actor, checks.map(check => check.source));
  await holdDispatchSources(tx, actor, orderIds, []);
  const receipts = await handoverReceipts(tx, actor, checks, stage);
  const direct = stage === "return" ? await directReturnBatches(tx, actor, checks, orders, receipts) : undefined;
  const ids: string[] = [];
  const verifiedReturns: DispatchReturnAllocation[] = [];
  for (const check of checks) {
    const { source } = check;
    const order = orders.get(source.orderId)!, receipt = receipts.get(source.orderId);
    if (!receipt) throw pending();
    const occurrences = Array.isArray(receipt.services) ? receipt.services.filter(value => value && typeof value === "object"
      && "occurrenceId" in value && value.occurrenceId === source.occurrenceId) : [];
    if (source.occurrenceId !== null && (occurrences.length !== 1
      || !matchedDeliverySource(order, source.occurrenceId, occurrences[0], Date.parse(receipt.updatedAt))?.verified))
      throw pending();
    const destination = dispatchDestination(order, source, receipt.destination, receipt.point, receipt.categoryVersionId);
    const arrangement = dispatchOrderAppointmentAt(order, Date.parse(receipt.updatedAt));
    const endpoint = stage === "return" && source.occurrenceId === null ? arrangement.collectionAt ?? receipt.endpoint : receipt.endpoint;
    const appointment = dispatchAppointment(source, receipt.mode, receipt.pickup, receipt.returned, endpoint,
      destination, occurrences[0]);
    if (!appointment) throw pending();
    if (appointment !== check.appointmentHash) throw new ConflictException("原交接时的地点、地址或预约条件与派单不一致");
    const site = stage === "pickup" ? order.fulfillmentLocationId : order.returnLocationId ?? order.fulfillmentLocationId;
    if (site !== locationId || !["delivery", "onsite_delivery"].includes(order.fulfillmentMode)
      || !within(receipt.updatedAt, check)) throw mismatch();
    const rows = receipt.allocations;
    ids.push(receipt.id);
    if (receipt.inspectionId) ids.push(receipt.inspectionId);
    if (stage === "pickup") verifyPickup(check, receipt, rows, order);
    else ids.push(...verifyReturn(check, receipt, rows, order, direct?.get(order.id), returnedAllocations && verifiedReturns));
  }
  // 整组原回仓依据通过后才投影拆行关系，归集方不能消费半组核验的中间结果。
  returnedAllocations?.push(...verifiedReturns);
  return ids;
}
