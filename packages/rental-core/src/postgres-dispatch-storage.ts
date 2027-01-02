/** 人工排程的修订与当前占用。写入由同一经营事务串行核当版，执行只追加原排程的事件。 */
import { ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql, join, empty } from "@prisma/client/runtime/library";
import { requestFingerprint } from "./postgres-idempotency";
import { readDispatchAppointments } from "./postgres-dispatch-appointments";
import type { RentalOrder } from "./contracts";
import { activeDispatchStates, assertCarrierAwaitingIntake, collectionDispatchForOrder, isLocalDelivery,
  outgoingDispatchForOrder } from "./postgres-dispatch-occupancy";
import { dispatchReservationLookup, requireDispatchGoods } from "./transport-dispatch-load";
import { dispatchBackhaul, dispatchReliefExecution, dispatchReliefPreview, dispatchRouteResources } from "./transport-dispatch-relief";
import { checkDriver, resourceAuthority, type DispatchActor, type DispatchServices, type DispatchTx } from "./transport-dispatch-access";
import { DISPATCH_EXECUTE, DISPATCH_MANAGE, DISPATCH_PENDING_PAGE, dispatchCommand, dispatchResourceRecord, type DispatchCommand, type DispatchList, type DispatchPage,
  type DispatchResourceList, type DispatchResourcePage, type DispatchPendingList, type DispatchPendingPage, type DispatchLocal,
  type DispatchPlan, type DispatchPreview, type DispatchResourceKey, type DispatchResourceVersion, type DispatchRoute, type DispatchPersonalProgress } from "./transport-dispatch";

export const routeConflict = () => new ConflictException("路线或运力修订已变化，请核对原排程");
const broken = () => new ServiceUnavailableException("运输原件及修订依据不完整，请核对原操作");
export async function dispatchClock(tx: DispatchTx) {
  const [row] = await tx.$queryRaw<{ at: Date }[]>(sql`SELECT clock_timestamp()::timestamptz(3) AS at`);
  return row.at.toISOString();
}

type ResourceRow = { id: string; body: unknown; revision: number; locationId: string; digest: string };
function readResource(actor: DispatchActor, kind: DispatchResourceKey["kind"], row: ResourceRow) {
  actor.site(row.locationId);
  const body = dispatchResourceRecord.safeParse(row.body).data;
  if (!body || body.revision !== row.revision || body.resource.kind !== kind || body.resource.id !== row.id
    || body.resource.locationId !== row.locationId || requestFingerprint([actor.tenantId, actor.workspaceId, body]) !== row.digest)
    throw broken();
  return body;
}

export async function dispatchResourceVersion(tx: DispatchTx, actor: DispatchActor, key: DispatchResourceKey) {
  const { tenantId, workspaceId } = actor;
  const [row] = await tx.$queryRaw<ResourceRow[]>(sql`
    SELECT id,body,revision,"locationId",digest FROM rental_dispatch_resources
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND kind=${key.kind} AND id=${key.id}
      ${key.revision ? sql`AND revision=${key.revision}` : empty} ORDER BY revision DESC LIMIT 1`);
  if (row) return readResource(actor, key.kind, row);
}

/** 地点在首次核定后不可改。每个资源取最新修订，再按编号翻页，不逐行重读履历。 */
export async function listDispatchResources(tx: DispatchTx, actor: DispatchActor, query: DispatchResourceList): Promise<DispatchResourcePage> {
  resourceAuthority(actor);
  actor.site(query.locationId);
  const rows = await tx.$queryRaw<ResourceRow[]>(sql`SELECT DISTINCT ON (id) id,body,revision,"locationId",digest
    FROM rental_dispatch_resources WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId}
      AND "locationId"=${query.locationId} AND kind=${query.kind} ${query.after ? sql`AND id>${query.after}` : empty}
    ORDER BY id,revision DESC LIMIT 51`);
  return { rows: rows.slice(0, 50).map(row => {
    const { resource, revision, recordedAt } = readResource(actor, query.kind, row);
    return { id: resource.id, name: resource.name, enabled: resource.enabled, revision, recordedAt };
  }), nextAfter: rows.length > 50 ? rows[49].id : null };
}

export async function saveDispatchResource(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  input: Extract<DispatchCommand, { action: "resource" }>, recordedAt: string) {
  resourceAuthority(actor);
  const { tenantId, workspaceId } = actor;
  const { resource, expectedRevision, operationId, reason } = input;
  const { kind, id, locationId } = resource;
  actor.site(locationId);
  const before = await dispatchResourceVersion(tx, actor, { kind, id });
  if ((before?.revision ?? 0) !== expectedRevision || expectedRevision >= 2147483647
    || before && before.resource.locationId !== locationId) throw routeConflict();
  const site = await tx.rentalFulfillmentLocation.findFirst({ where: { tenantId, workspaceId, id: locationId }, select: { status: true } });
  if (!site || resource.enabled && site.status !== "enabled") throw new ConflictException("排班地点尚未启用");
  const points = resource.areas.filter(area => area.locationId !== undefined);
  if (points.length > 1 || points.some(area => area.locationId !== locationId))
    throw new ConflictException("据点配送须按本资源核定的履约地点登记唯一服务区域");
  const shifts = [...resource.shifts].sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
  if (shifts.some((row, i) => Date.parse(row.startAt) >= Date.parse(row.endAt) || i > 0 && Date.parse(row.startAt) < Date.parse(shifts[i-1].endAt)))
    throw new ConflictException("班次结束须晚于开始，各时段不能重叠");
  if (resource.kind === "driver") {
    if (resource.qualifications.some(row => Date.parse(row.validFrom) >= Date.parse(row.validUntil)))
      throw new ConflictException("人员资质有效期无效");
    if (!before || resource.enabled) await checkDriver(tx, actor, services, id, [locationId], [], true);
  } else if (resource.position.locationId !== locationId || Date.parse(resource.position.observedAt) > Date.parse(recordedAt)) {
    throw new ConflictException("核定运力须有当前出发地点的实际位置依据");
  }
  const revision = expectedRevision + 1;
  const body: DispatchResourceVersion = { resource, revision, recordedBy: actor.userId, recordedAt, operationId, reason };
  await tx.$executeRaw(sql`INSERT INTO rental_dispatch_resources ("tenantId","workspaceId",kind,id,revision,"locationId",body,digest)
    VALUES (${tenantId},${workspaceId},${kind},${id},${revision},${locationId},${JSON.stringify(body)}::jsonb,
      ${requestFingerprint([tenantId, workspaceId, body])})`);
  return { id, revision };
}

type Entry = Omit<DispatchRoute, "plan" | "preview"> & { preview?: DispatchPreview; planRevision: number; executionRevision?: number };
type Row = { routeId: string; revision: number; planRevision: number; state: DispatchRoute["state"]; createdBy: string;
  locationId: string; driverId: string; capacityId: string; startsAt: Date; endsAt: Date; body: Entry; digest: string;
  original: Entry | null; originalHash: string; executionSource: Entry | null; executionHash: string | null };
export type StoredRoute = DispatchRoute & { planRevision: number; executionRevision?: number };
// 派单本身与原计划是同一主键，含整趟站点和装载清单的 JSON 只传输、解析和核摘要一次。
const routeSourceColumns = sql`CASE WHEN r.revision<>r."planRevision" THEN p.body END AS original,
  p.digest AS "originalHash",e.body AS "executionSource",e.digest AS "executionHash"`;
const executionJoin = sql`LEFT JOIN rental_dispatch_routes e ON e."tenantId"=r."tenantId" AND e."workspaceId"=r."workspaceId"
  AND e."routeId"=r."routeId" AND e."planRevision"=r."planRevision"
  AND e.revision=coalesce((r.body->>'executionRevision')::integer,(r.body#>>'{execution,offerRevision}')::integer+1)
  AND e.revision<r.revision`;
const routeRows = sql`SELECT r.*,${routeSourceColumns} FROM rental_dispatch_routes r
  JOIN rental_dispatch_routes p ON p."tenantId"=r."tenantId" AND p."workspaceId"=r."workspaceId"
    AND p."routeId"=r."routeId" AND p.revision=r."planRevision" ${executionJoin}`;
type RouteScope = Pick<DispatchActor, "tenantId" | "workspaceId">;
type RouteReader = Pick<DispatchTx, "$queryRaw">;
type RouteOrderReader = { rentalOrder: Pick<DispatchTx["rentalOrder"], "findMany"> };
function decodeRoute(row: Row, actor: RouteScope): StoredRoute {
  const { body } = row, { tenantId, workspaceId } = actor;
  const original = row.revision === row.planRevision ? body : row.original;
  if (!body || !original || requestFingerprint([tenantId, workspaceId, body]) !== row.digest
    || (original === body ? row.digest : requestFingerprint([tenantId, workspaceId, original])) !== row.originalHash
    || body.routeId !== row.routeId
    || body.revision !== row.revision || body.planRevision !== row.planRevision || original.revision !== row.planRevision
    || original.routeId !== row.routeId || body.state !== row.state || body.createdBy !== row.createdBy
    || !dispatchCommand.safeParse(body.command).success || body.command.action === "resource" || body.operationId !== body.command.operationId
    || body.command.expectedRevision + 1 !== row.revision || (body.command.action === "assign") !== (row.revision === row.planRevision)
    || body.command.action !== "assign" && body.command.routeId !== row.routeId
    || original !== body && !dispatchCommand.safeParse(original.command).success
    || original.command.action !== "assign" || !original.preview) throw broken();
  const { plan } = original.command, preview = original.preview;
  if (body.execution && !dispatchReliefExecution.safeParse(body.execution).success
    || body.reliefPreview && (!dispatchReliefPreview.safeParse(body.reliefPreview).success || body.command.action !== "relief_assign")
    || body.command.action === "relief_assign" && !body.reliefPreview
    || body.incidentRevision !== undefined && (!Number.isSafeInteger(body.incidentRevision)
      || body.incidentRevision < 1 || body.incidentRevision > body.revision)
    || body.returnIncidentRevision !== undefined && (!Number.isSafeInteger(body.returnIncidentRevision)
      || body.returnIncidentRevision < 1 || body.returnIncidentRevision >= body.revision)
    || body.execution && body.execution.offerRevision >= body.revision) throw broken();
  const executionRevision = body.executionRevision ?? (body.execution ? body.execution.offerRevision + 1 : undefined);
  let execution = body.execution;
  if (executionRevision !== undefined) {
    if (!Number.isSafeInteger(executionRevision) || executionRevision <= body.planRevision || executionRevision > body.revision) throw broken();
    // 原接管修订只存一份完整安排。旧事件内嵌的快照也须与该原件一致，历史缺口不从当前资源补齐。
    const accepted = executionRevision === body.revision ? body : row.executionSource;
    const acceptedCommand = dispatchCommand.safeParse(accepted?.command).data;
    const acceptedExecution = dispatchReliefExecution.safeParse(accepted?.execution).data;
    if (!accepted || !acceptedExecution || acceptedCommand?.action !== "relief_accept"
      || accepted !== body && requestFingerprint([tenantId, workspaceId, accepted]) !== row.executionHash
      || accepted.routeId !== body.routeId || accepted.planRevision !== body.planRevision || accepted.revision !== executionRevision
      || accepted.createdBy !== body.createdBy || accepted.recordedBy !== acceptedExecution.plan.driverId
      || acceptedCommand.routeId !== body.routeId || acceptedCommand.expectedRevision !== executionRevision - 1
      || accepted.operationId !== acceptedCommand.operationId || acceptedExecution.offerRevision !== executionRevision - 1
      || acceptedExecution.offerOperationId !== acceptedCommand.offerOperationId || acceptedExecution.reference !== acceptedCommand.reference
      || acceptedCommand.positionReference !== acceptedExecution.plan.positionReference
      || Date.parse(acceptedExecution.acceptedAt) !== Date.parse(acceptedCommand.occurredAt)
      || Date.parse(accepted.occurredAt) !== Date.parse(acceptedCommand.occurredAt)
      || Date.parse(accepted.occurredAt) > Date.parse(body.occurredAt) || !Number.isSafeInteger(accepted.stop)
      || accepted.stop < 1 || accepted.stop > body.stop
      || body.execution && requestFingerprint(body.execution) !== requestFingerprint(acceptedExecution)) throw broken();
    execution = acceptedExecution;
  }
  const resources = dispatchRouteResources({ ...body, execution, plan });
  if (plan.routeId !== row.routeId || plan.locationId !== row.locationId || resources.driverId !== row.driverId
    || resources.capacityId !== row.capacityId || Date.parse(execution?.acceptedAt ?? plan.startsAt) !== row.startsAt.getTime()
    || Date.parse(execution?.preview.endsAt ?? preview.endsAt) !== row.endsAt.getTime() || original.command.planHash !== preview.planHash
    || body.stop < 1 || body.stop > plan.stops.length + 1) throw broken();
  return { ...body, ...(execution && { execution, executionRevision }), plan, preview };
}

type CollectedBatch = {
  source: DispatchLocal;
  entry: NonNullable<DispatchPreview["manifest"]>[number];
  receivedAt: number;
  receipts: ReadonlySet<string>;
};

/** 一个发生项可以分趟回收。只核本次原单已交回的站，拒单、改派前的旧计划和未办理站不构成前批。
 * 同车命中多单也只验一次路线原件，其他站的资料不随来源返回。 */
export async function previousCollections(tx: RouteReader, scope: RouteScope, sources: readonly DispatchLocal[]) {
  const batches = new Map<string, CollectedBatch[]>();
  const requests = sources.filter(source => source.direction === "collection");
  if (!requests.length) return batches;
  const selected = new Map(requests.map(source => [source.orderId, source.occurrenceId]));
  const rows = await tx.$queryRaw<Row[]>(sql`${routeRows}
    WHERE r."tenantId"=${scope.tenantId} AND r."workspaceId"=${scope.workspaceId} AND r."isCurrent"
      AND r.state IN ('completed','cancelled') AND EXISTS (
        SELECT 1 FROM rental_dispatch_stops s JOIN jsonb_to_recordset(${JSON.stringify(requests)}::jsonb)
          w("orderId" text,"occurrenceId" text) ON s."orderId"=w."orderId"
        WHERE s."tenantId"=r."tenantId" AND s."workspaceId"=r."workspaceId" AND s."routeId"=r."routeId"
          AND s."planRevision"=r."planRevision" AND s.direction='collection' AND s.stop<(r.body->>'stop')::integer
          AND ((p.body#>'{command,plan,stops}')->(s.stop-1)#>>'{source,occurrenceId}') IS NOT DISTINCT FROM w."occurrenceId")`);
  for (const row of rows) {
    const route = decodeRoute(row, scope);
    if (route.command.action !== "warehouse" && route.command.action !== "receive_return"
      || !Array.isArray(route.originReceipts) || route.occurredAt !== route.command.occurredAt) throw broken();
    const receipts = new Set(route.originReceipts);
    for (const [index, stop] of route.plan.stops.entries()) {
      const { orderId, occurrenceId, direction } = stop.source;
      if (index + 1 >= route.stop || direction !== "collection" || selected.get(orderId) !== occurrenceId) continue;
      const entry = route.preview.manifest?.[index];
      if (!entry || entry.orderId !== orderId || !entry.items.length) throw broken();
      requireDispatchGoods(stop.goods, entry.items, true);
      const prior = batches.get(orderId) ?? [];
      prior.push({ source: stop.source, entry, receivedAt: Date.parse(route.occurredAt), receipts });
      batches.set(orderId, prior);
    }
  }
  return batches;
}

export async function visibleDispatchOrderIds(tx: RouteOrderReader, actor: DispatchActor, ids: string[]) {
  if (!actor.allowed("rental-os:order:view")) throw new ForbiddenException("缺少原订单查看权限");
  const visible = new Set<string>();
  for (let start = 0; start < ids.length; start += 500) {
    const rows = await tx.rentalOrder.findMany({ where: { tenantId: actor.tenantId, workspaceId: actor.workspaceId,
      id: { in: ids.slice(start, start + 500) }, AND: [actor.orderWhere] },
      select: { id: true, fulfillmentLocationId: true, returnLocationId: true } });
    for (const row of rows) if (!actor.locations || actor.locations.includes(row.fulfillmentLocationId)
      && (!row.returnLocationId || actor.locations.includes(row.returnLocationId))) visible.add(row.id);
  }
  return visible;
}

async function routeOrdersVisible(tx: RouteOrderReader, actor: DispatchActor, plans: DispatchPlan[]) {
  const ids = [...new Set(plans.flatMap(plan => plan.stops.map(stop => stop.source.orderId)))];
  const visible = await visibleDispatchOrderIds(tx, actor, ids);
  return (plan: DispatchPlan) => plan.stops.every(stop => visible.has(stop.source.orderId));
}

/** 调度员可按原管理范围回查历版。司机按修订取详情时仍须是同一计划的获派人，改派后不再开放旧清单。 */
function routeViewer(actor: DispatchActor, historical: boolean) {
  const canManage = actor.allowed(DISPATCH_MANAGE);
  if (canManage && !actor.own) return empty;
  const assignment = historical ? sql`AND EXISTS (
    SELECT 1 FROM rental_dispatch_routes latest WHERE latest."tenantId"=r."tenantId" AND latest."workspaceId"=r."workspaceId"
      AND latest."routeId"=r."routeId" AND latest."isCurrent" AND latest."planRevision"=r."planRevision"
      AND latest."driverId"=r."driverId")` : empty;
  return sql`AND ((${actor.allowed(DISPATCH_EXECUTE)} AND (r."driverId"=${actor.userId}
    OR r.body#>>'{command,action}'='relief_assign' AND r.body#>>'{command,plan,driverId}'=${actor.userId}) ${assignment})
    OR (${canManage} AND r."createdBy"=${actor.userId}))`;
}

function checkRouteActor(actor: DispatchActor, route: StoredRoute, receiptOperationId?: string) {
  actor.route(route.plan, route.createdBy, dispatchRouteResources(route).driverId,
    route.command.action === "relief_assign" ? route.command.plan.driverId
      : receiptOperationId && route.command.action === "relief_decline" ? route.recordedBy : undefined);
}

export async function readDispatchRoute(tx: RouteReader & RouteOrderReader, actor: DispatchActor, routeId: string, revision?: number,
  receiptOperationId?: string) {
  // 本人只按原操作核对提交结果时仍须命中原经办人、原修订和原请求。调用方只返回收据。
  const scope = receiptOperationId ? sql`AND r.body->>'recordedBy'=${actor.userId} AND r.body->>'operationId'=${receiptOperationId}`
    : routeViewer(actor, true);
  const [row] = await tx.$queryRaw<Row[]>(sql`${routeRows} WHERE r."tenantId"=${actor.tenantId} AND r."workspaceId"=${actor.workspaceId}
    AND r."routeId"=${routeId} AND ${revision ? sql`r.revision=${revision} ${scope}` : sql`r."isCurrent"`}`);
  if (!row) return;
  const route = decodeRoute(row, actor);
  checkRouteActor(actor, route, receiptOperationId);
  if (!(await routeOrdersVisible(tx, actor, [route.plan]))(route.plan)) throw new NotFoundException("路线包含当前范围以外的原件");
  return route;
}

/** 调用者已核整条路线及当前责任范围。后续办理只追同一派单内明确指定的原修订。 */
export async function dispatchRelatedRevision(tx: RouteReader, scope: RouteScope, route: StoredRoute, revision: number) {
  if (!Number.isSafeInteger(revision) || revision < route.planRevision || revision > route.revision) throw broken();
  if (revision === route.revision) return route;
  const [row] = await tx.$queryRaw<Row[]>(sql`${routeRows}
    WHERE r."tenantId"=${scope.tenantId} AND r."workspaceId"=${scope.workspaceId}
      AND r."routeId"=${route.routeId} AND r."planRevision"=${route.planRevision} AND r.revision=${revision}`);
  if (!row) throw broken();
  const original = decodeRoute(row, scope);
  if (original.createdBy !== route.createdBy || Date.parse(original.occurredAt) > Date.parse(route.occurredAt)) throw broken();
  return original;
}

type RouteEvent = Pick<Row, "revision" | "body" | "digest">;

/** 已核整条路线权限后，只取本次派单下的交接修订。计划原件已在当前路线核过，避免逐站重复读取。 */
export async function dispatchHandovers(tx: RouteReader, actor: RouteScope, route: StoredRoute) {
  const { tenantId, workspaceId } = actor;
  const rows = await tx.$queryRaw<RouteEvent[]>(sql`
    SELECT revision,body,digest FROM rental_dispatch_routes
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "routeId"=${route.routeId}
      AND "planRevision"=${route.planRevision} AND revision<=${route.revision} AND body#>>'{command,action}'='handover'
    ORDER BY revision LIMIT 101`);
  return decodeHandovers(actor, route, rows);
}

function decodeHandovers({ tenantId, workspaceId }: RouteScope, route: StoredRoute, rows: RouteEvent[]) {
  if (rows.length > route.plan.stops.length) throw broken();
  return rows.map(({ revision, body, digest }, index) => {
    const command = dispatchCommand.safeParse(body.command).data;
    if (requestFingerprint([tenantId, workspaceId, body]) !== digest || body.revision !== revision
      || body.routeId !== route.routeId || body.planRevision !== route.planRevision || command?.action !== "handover"
      || command.routeId !== route.routeId || command.expectedRevision !== revision - 1 || command.stop !== index + 1
      || command.occurredAt !== body.occurredAt || body.operationId !== command.operationId || body.stop !== index + 2) throw broken();
    return command;
  });
}

function decodeCargoLosses({ tenantId, workspaceId }: RouteScope, route: StoredRoute, rows: RouteEvent[]) {
  return rows.map(({ revision, body, digest }) => {
    const command = dispatchCommand.safeParse(body.command).data;
    if (requestFingerprint([tenantId, workspaceId, body]) !== digest || body.revision !== revision
      || body.routeId !== route.routeId || body.planRevision !== route.planRevision || body.createdBy !== route.createdBy
      || body.state !== "incident" || !Number.isSafeInteger(body.stop) || body.stop < 1 || body.stop > route.plan.stops.length + 1
      || command?.action !== "incident" || !["missing", "lost"].includes(command.kind) || !command.affected?.length
      || command.routeId !== route.routeId || command.expectedRevision !== revision - 1
      || command.occurredAt !== body.occurredAt || body.operationId !== command.operationId
      || new Set(command.affected.map(item => item.allocationId)).size !== command.affected.length) throw broken();
    return { revision, stop: body.stop, command };
  });
}

/** 同页费用按指定修订核整车读权。同一次派单只取一套原装载和事件，计算时再截到每笔费用当时的修订。 */
export async function dispatchCostExecutions(tx: RouteReader & RouteOrderReader, actor: DispatchActor,
  tasks: readonly Pick<StoredRoute, "routeId" | "revision">[]) {
  if (!tasks.length) return [];
  const keys = tasks.map(({ routeId, revision }, ordinal) => ({ routeId, revision, ordinal }));
  const rows = await tx.$queryRaw<Row[]>(sql`${routeRows}
    JOIN jsonb_to_recordset(${JSON.stringify(keys)}::jsonb) w("routeId" text,revision integer,ordinal integer)
      ON r."routeId"=w."routeId" AND r.revision=w.revision
    WHERE r."tenantId"=${actor.tenantId} AND r."workspaceId"=${actor.workspaceId} ${routeViewer(actor, true)}
    ORDER BY w.ordinal`);
  if (rows.length !== tasks.length) throw new NotFoundException("当前范围未找到运输执行原件");
  const routes = rows.map(row => decodeRoute(row, actor));
  const planKey = (row: Pick<Row, "routeId" | "planRevision">) => `${row.routeId}:${row.planRevision}`;
  const plans = new Map<string, { routeId: string; planRevision: number; through: number;
    departed?: StoredRoute; handovers: RouteEvent[]; losses: RouteEvent[] }>();
  for (const [index, route] of routes.entries()) {
    if (route.routeId !== keys[index].routeId || route.revision !== keys[index].revision) throw broken();
    checkRouteActor(actor, route);
    const key = planKey(route), prior = plans.get(key);
    if (prior) prior.through = Math.max(prior.through, route.revision);
    else plans.set(key, { routeId: route.routeId, planRevision: route.planRevision, through: route.revision,
      handovers: [], losses: [] });
  }
  const visible = await routeOrdersVisible(tx, actor, routes.map(route => route.plan));
  if (routes.some(route => !visible(route.plan))) throw new NotFoundException("路线包含当前范围以外的原件");
  const wanted = [...plans.values()].map(({ routeId, planRevision, through }) => ({ routeId, planRevision, through }));
  const scope = sql`JOIN jsonb_to_recordset(${JSON.stringify(wanted)}::jsonb) w("routeId" text,"planRevision" integer,through integer)
    ON r."routeId"=w."routeId" AND r."planRevision"=w."planRevision" AND r.revision<=w.through
    WHERE r."tenantId"=${actor.tenantId} AND r."workspaceId"=${actor.workspaceId}`;
  const departures = await tx.$queryRaw<Row[]>(sql`${routeRows} ${scope}
    AND r.body#>>'{command,action}'='depart' LIMIT ${plans.size + 1}`);
  const missingDeparture = () => new ConflictException("费用须关联已经真实出发的唯一原运输任务");
  if (departures.length !== plans.size) throw missingDeparture();
  for (const row of departures) {
    const plan = plans.get(planKey(row));
    if (!plan || plan.departed) throw missingDeparture();
    plan.departed = decodeRoute(row, actor);
    if (plan.departed.command.action !== "depart") throw broken();
  }
  const events = await tx.$queryRaw<(RouteEvent & Pick<Row, "routeId" | "planRevision">)[]>(sql`
    SELECT r."routeId",r."planRevision",r.revision,r.body,r.digest FROM rental_dispatch_routes r ${scope}
      AND (r.body#>>'{command,action}'='handover' OR (r.body#>>'{command,action}'='incident'
        AND r.body#>>'{command,kind}' IN ('missing','lost')))
    ORDER BY r."routeId",r."planRevision",r.revision`);
  for (const row of events) {
    const plan = plans.get(planKey(row));
    if (!plan) throw broken();
    if (row.body.command.action === "handover") plan.handovers.push(row);
    else plan.losses.push(row);
  }
  return routes.map(route => {
    const plan = plans.get(planKey(route))!;
    if (!plan.departed || plan.departed.revision > route.revision) throw missingDeparture();
    const through = (event: RouteEvent) => event.revision <= route.revision;
    const handovers = decodeHandovers(actor, route, plan.handovers.filter(through));
    if (handovers.length !== route.stop - 1) throw broken();
    return { route, departed: plan.departed, handovers, losses: decodeCargoLosses(actor, route, plan.losses.filter(through)) };
  });
}

/** 故障交接及退回都绑定同一原异常修订，后续救援安排不能替换原受影响物品。 */
export async function dispatchIncident(tx: RouteReader, scope: RouteScope, route: StoredRoute, pinnedRevision = route.incidentRevision) {
  if (route.command.action === "incident" && (pinnedRevision === undefined || pinnedRevision === route.revision))
    return { command: route.command, revision: route.revision };
  const revision = pinnedRevision ?? route.revision - 1;
  if (!(revision >= 1 && revision < route.revision)) throw broken();
  const [row] = await tx.$queryRaw<Row[]>(sql`${routeRows} WHERE r."tenantId"=${scope.tenantId} AND r."workspaceId"=${scope.workspaceId}
    AND r."routeId"=${route.routeId} AND r.revision=${revision} AND r."planRevision"=${route.planRevision}`);
  if (!row) throw broken();
  const prior = decodeRoute(row, scope);
  if (prior.state !== "incident" || prior.command.action !== "incident" || prior.stop !== route.stop
    || prior.recordedBy !== dispatchRouteResources(prior).driverId || Date.parse(prior.occurredAt) > Date.parse(route.occurredAt)) throw broken();
  return { command: prior.command, revision };
}

export async function backhaulIncident(tx: RouteReader, scope: RouteScope, route: StoredRoute) {
  if (!dispatchBackhaul(route)) throw broken();
  return (await dispatchIncident(tx, scope, route, route.returnIncidentRevision ?? route.incidentRevision)).command;
}

/** 退回途中换人换车只追加责任事件，当前任务仍须能回读当时登记的实物返仓清单。 */
export async function dispatchReturnLoad(tx: RouteReader, scope: RouteScope, route: StoredRoute) {
  if (route.command.action === "backhaul" || route.command.action === "receive_return")
    return { reference: route.command.reference, goods: route.command.goods };
  if (!dispatchBackhaul(route)) return;
  const [row] = await tx.$queryRaw<Row[]>(sql`${routeRows} WHERE r."tenantId"=${scope.tenantId} AND r."workspaceId"=${scope.workspaceId}
    AND r."routeId"=${route.routeId} AND r."planRevision"=${route.planRevision} AND r.revision<=${route.revision}
    AND r.body#>>'{command,action}'='backhaul' ORDER BY r.revision DESC LIMIT 1`);
  if (!row) return;
  const original = decodeRoute(row, scope);
  const originalIncident = original.returnIncidentRevision ?? (await dispatchIncident(tx, scope, original)).revision;
  const currentIncident = route.returnIncidentRevision ?? (await dispatchIncident(tx, scope, route)).revision;
  if (original.command.action !== "backhaul" || original.state !== "returning" || original.stop !== route.stop
    || originalIncident !== currentIncident
    || Date.parse(original.occurredAt) > Date.parse(route.occurredAt)) throw broken();
  return { reference: original.command.reference, goods: original.command.goods };
}

/** 调用方先在同一事务核本人原单。每个方向只取执行中的安排或最近结果，其他站点和人员始终留在本域。 */
export async function personalDispatchProgress(tx: RouteReader, scope: RouteScope, orderId: string,
  fulfillmentPending: Record<DispatchLocal["direction"], boolean>): Promise<DispatchPersonalProgress> {
  const { tenantId, workspaceId } = scope;
  const rows = await tx.$queryRaw<Array<Row & { sourceStop: number; sourceDirection: DispatchLocal["direction"]; activeCount: number }>>(sql`
    WITH selected AS (
      SELECT DISTINCT ON (s.direction) s."routeId",s."planRevision",s.stop,s.direction,
        (count(*) FILTER (WHERE latest.state IN ${activeDispatchStates}) OVER (PARTITION BY s.direction))::int AS "activeCount"
      FROM rental_dispatch_stops s JOIN rental_dispatch_routes latest
        ON latest."tenantId"=s."tenantId" AND latest."workspaceId"=s."workspaceId" AND latest."routeId"=s."routeId"
          AND latest."planRevision"=s."planRevision" AND latest."isCurrent"
      LEFT JOIN rental_dispatch_routes assigned ON assigned."tenantId"=latest."tenantId" AND assigned."workspaceId"=latest."workspaceId"
        AND assigned."routeId"=latest."routeId" AND assigned.revision=latest."planRevision"
      WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId} AND s."orderId"=${orderId}
      ORDER BY s.direction,CASE WHEN latest.state IN ${activeDispatchStates} THEN 0 ELSE 1 END,
        assigned.body->>'recordedAt' DESC,latest."routeId"
    )
    SELECT r.*,${routeSourceColumns},selected.stop AS "sourceStop",selected.direction AS "sourceDirection",selected."activeCount"
    FROM selected JOIN rental_dispatch_routes r ON r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId}
      AND r."routeId"=selected."routeId" AND r."planRevision"=selected."planRevision" AND r."isCurrent"
    LEFT JOIN rental_dispatch_routes p ON p."tenantId"=r."tenantId" AND p."workspaceId"=r."workspaceId"
      AND p."routeId"=r."routeId" AND p.revision=r."planRevision"
    ${executionJoin}
    ORDER BY selected.direction`);
  const stops: DispatchPersonalProgress["stops"] = [];
  const directions = new Set<DispatchLocal["direction"]>();
  for (const row of rows) {
    const route = decodeRoute(row, scope), index = row.sourceStop - 1;
    const stop = route.plan.stops[index], entry = route.preview.manifest?.[index];
    if (!stop || row.activeCount > 1 || stop.source.orderId !== orderId || stop.source.direction !== row.sourceDirection
      || directions.has(row.sourceDirection) || entry && (entry.orderId !== orderId || !entry.items.length)) throw broken();
    directions.add(row.sourceDirection);
    let status: DispatchPersonalProgress["stops"][number]["status"] = "follow_up";
    let execution = route.execution;
    if (entry) {
      requireDispatchGoods(stop.goods, entry.items, true);
      const visited = row.sourceStop < route.stop;
      if (visited) {
        const handovers = await dispatchHandovers(tx, scope, route);
        if (handovers.length !== route.stop - 1 || !handovers[index]) throw broken();
        requireDispatchGoods(handovers[index].goods, entry.items, true);
        if (execution && !execution.plan.stops.some(stop => stop.stop === row.sourceStop)) {
          // 后次接管只保存余下站点，已交接站须回到当次原件，不能套用初始或后次安排。
          const original = await tx.$queryRaw<Row[]>(sql`${routeRows}
            WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId} AND r."routeId"=${route.routeId}
              AND r."planRevision"=${route.planRevision} AND r.revision<=${route.revision}
              AND r.body#>>'{command,action}'='handover' AND r.body#>>'{command,stop}'=${String(row.sourceStop)} LIMIT 2`);
          if (original.length !== 1) throw broken();
          const handed = decodeRoute(original[0], scope);
          if (handed.command.action !== "handover" || handed.command.operationId !== handovers[index].operationId
            || handed.stop !== row.sourceStop + 1 || Date.parse(handed.occurredAt) > Date.parse(route.occurredAt)) throw broken();
          execution = handed.execution;
        }
        const received = route.state === "completed" || route.state === "cancelled" && route.command.action === "receive_return";
        if (row.sourceDirection === "outbound" || received && !fulfillmentPending.collection) status = "completed";
        else if (received) status = "follow_up";
        else if (route.state !== "incident") status = "in_transit";
      } else if (fulfillmentPending[row.sourceDirection]) {
        // 原单可在出发前另行交接或取消。旧派单仍须核对，不能继续向本人显示待履约。
        if (route.state === "assigned" || route.state === "accepted") status = "scheduled";
        else if (route.state === "in_review" && row.sourceStop === route.stop) status = "arrived";
        else if (route.state === "en_route" || route.state === "in_review") status = "travelling";
      }
    }
    const scheduled = execution?.plan.stops.find(stop => stop.stop === row.sourceStop);
    if (execution?.plan.mode === "continue" && !scheduled) throw broken();
    // 首批已实收、拒单或中止退回后，原安排仍可回看。异常占用尚在时不能提示已无排车。
    const previousPlanOnly = status === "follow_up" && fulfillmentPending[row.sourceDirection] && row.activeCount === 0;
    stops.push({ direction: row.sourceDirection, plannedAt: scheduled?.arrivalAt ?? stop.arrivalAt, status,
      ...(previousPlanOnly && { previousPlanOnly: true }) });
  }
  return { orderId, stops };
}

/** 订单事务持有原单行锁。只判断本单的在途交接条件，不把路线或其他站的资料交给订单办理人。 */
async function activeHandover(tx: RouteReader, workspaceId: string, order: RentalOrder, direction: "outbound" | "collection") {
  const { tenantId } = order;
  const rows = await tx.$queryRaw<Row[]>(sql`${routeRows}
    JOIN rental_dispatch_stops s ON s."tenantId"=r."tenantId" AND s."workspaceId"=r."workspaceId"
      AND s."routeId"=r."routeId" AND s."planRevision"=r."planRevision"
    WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId} AND s."orderId"=${order.id}
      AND s.direction=${direction} AND r."isCurrent" AND r.state IN ('en_route','in_review','returning','incident') LIMIT 2`);
  if (!rows.length) return;
  if (rows.length > 1) throw broken();
  const scope = { tenantId, workspaceId };
  const route = decodeRoute(rows[0], scope);
  const index = route.plan.stops.findIndex(stop => stop.source.orderId === order.id && stop.source.direction === direction);
  const entry = route.preview.manifest?.[index];
  if (!entry || entry.orderId !== order.id || !entry.items.length) throw broken();
  return { scope, route, index, entry };
}

/** 续租改变回收约定，换货既可能释放已交回的实物，也可能取消该站已承诺的服务容量。
 * 同单独立的其他分配和服务仍可沿原流程办理。 */
export async function assertCollectionMutable(tx: RouteReader, workspaceId: string, order: RentalOrder,
  exchange?: { allocationId: string; cancelServiceOccurrenceIds?: readonly string[] }) {
  if (!isLocalDelivery(order.fulfillmentMode)) return;
  const active = await activeHandover(tx, workspaceId, order, "collection");
  if (!active) return;
  const { route, index, entry } = active;
  const occurrence = route.plan.stops[index].source.occurrenceId;
  if (!exchange || entry.items.some(row => row.allocationId === exchange.allocationId)
    || occurrence && exchange.cancelServiceOccurrenceIds?.includes(occurrence))
    throw new ConflictException("本次回收已出发，请先核对原交接或退回，再变更回收时段、实物或配送服务");
}

/** 仓库先按原动作实收，司机随后凭该收据办结运输。不能等写完库存再发现站次或分批份额不符。 */
export async function assertDispatchHandover(tx: RouteReader | undefined, workspaceId: string, order: RentalOrder,
  stage: "pickup" | "return", partial?: { allocationId: string; quantity: number }[], inspection?: { allocationId?: string }[]) {
  if (order.fulfillmentMode === "carrier_shipping" && stage === "return") {
    // 仓收事件在原检查成功后同事务写入。放行前先核去程同单签收、实际起租和返程交寄，旧单也不能只凭时间对上就释放。
    if (!tx) throw new ConflictException("承运仓收须在原订单事务内核对交接");
    await assertCarrierAwaitingIntake(tx, order.tenantId, workspaceId, order.id);
    return;
  }
  if (!isLocalDelivery(order.fulfillmentMode)) return;
  if (!tx) throw new ConflictException("自营取还须在原订单事务内核对运输交接");
  const handover = await activeHandover(tx, workspaceId, order, stage === "pickup" ? "outbound" : "collection");
  if (!handover) return;
  const { scope, route, index, entry } = handover;
  const active = order.allocations.filter(item => stage === "pickup" ? item.status === "locked" || item.status === "allocated"
    : item.status === "picked_up" || item.status === "locked" && item.metadata?.exchangeId);
  const requested = partial ?? active.map(item => ({ allocationId: item.id, quantity: item.quantity }));
  // 同单其他分配仍可独立交回。同一原分配拆行时须先办完本批，杜绝同量重复实收。
  const tracked = new Map(entry.items.map(item => [item.allocationId, item]));
  if (partial && !requested.some(item => tracked.has(item.allocationId))) return;
  if (stage === "pickup") {
    if (route.state !== "in_review" || route.stop !== index + 1 || route.command.action !== "arrive")
      throw new ConflictException("送出物品尚未到达本次交接站，不能提前办理领取");
  } else {
    if (route.state !== "returning" || index + 1 >= route.stop
      || !dispatchBackhaul(route) && route.stop !== route.plan.stops.length + 1)
      throw new ConflictException("请先核对本批现场交回，待实际回仓后办理原单验收");
    const receipt = (await dispatchHandovers(tx, scope, route))[index];
    if (!receipt) throw broken();
    requireDispatchGoods(receipt.goods, entry.items, true);
    if (dispatchBackhaul(route)) {
      const incident = await backhaulIncident(tx, scope, route);
      const affected = incident.affected?.filter(item => tracked.has(item.allocationId)) ?? [];
      if (affected.length && ["damage", "lost", "missing"].includes(incident.kind)) {
        if (!inspection) throw new ConflictException("本批运输曾报实物异常，请走原归还检查核对本次实收");
        // 原归还检查无分配号的异常覆盖整批。拆行前只认本批原分配，拆行及隔离由原检查处理。
        const marked = new Set(inspection.map(row => row.allocationId));
        if (!marked.has(undefined) && affected.some(row => !marked.has(row.allocationId)))
          throw new ConflictException("请在本次归还检查中核对报损、丢失或缺件的原分配，不能以其他物品的异常解除占用");
      }
    }
  }
  requireDispatchGoods(requested, entry.items, true);
  const byId = new Map(active.map(row => [row.id, row]));
  const reservationFor = dispatchReservationLookup(order);
  const remaining = new Map<string, number>();
  for (const item of entry.items) {
    const row = byId.get(item.allocationId);
    const held = row && reservationFor(row, row.metadata);
    if (!row || row.quantity !== item.sourceQuantity || row.orderLineId !== item.orderLineId
      || (row.assetId ?? null) !== item.assetId || !held || held.itemGroupId !== item.itemGroupId
      || held.status !== (stage === "pickup" ? "confirmed" : "fulfilled"))
      throw new ConflictException("本批实物或余量与运输交接不符，请先核对原分配");
    const left = (remaining.get(held.id) ?? held.quantity - held.releasedQuantity) - row.quantity;
    if (left < 0 || held.releasedQuantity < 0) throw new ConflictException("本批分配超过原预占余量，请核对已归还份额");
    remaining.set(held.id, left);
  }
}

/** 分页先按原单 o 的两端及本人关系收窄，出参和游标仍需通过原订单域的可见范围。 */
function dispatchOrderFilter(actor: DispatchActor) {
  const locations = actor.locations && sql`SELECT jsonb_array_elements_text(${JSON.stringify(actor.locations)}::jsonb)`;
  const sites = locations ? sql`AND o."fulfillmentLocationId" IN (${locations})
    AND (o."returnLocationId" IS NULL OR o."returnLocationId" IN (${locations}))` : empty;
  const own = actor.own ? sql`AND (o."createdBy"=${actor.userId} OR EXISTS (
    SELECT 1 FROM rental_work_orders w WHERE w."tenantId"=o."tenantId" AND w."workspaceId"=o."workspaceId"
      AND w."orderId"=o.id AND (w."createdBy"=${actor.userId} OR w."assigneeId"=${actor.userId})))` : empty;
  return sql`${sites} ${own}`;
}

/** 待派来自原单，未派过的订单没有路线。拒单和改派只按当前修订判断，同单送出与分批回收各自核对。 */
export async function listPendingDispatch(tx: DispatchTx, actor: DispatchActor, query: DispatchPendingList): Promise<DispatchPendingPage> {
  const { tenantId, workspaceId } = actor;
  const { locationId, direction, after, pageSize = DISPATCH_PENDING_PAGE.default } = query;
  actor.site(locationId);
  if (!actor.allowed(DISPATCH_MANAGE) || !actor.allowed("rental-os:order:view")) throw new ForbiddenException("待派查询须具备调度和原订单权限");
  const outbound = direction === "outbound";
  const originalAppointment = outbound ? sql`o."startAt"` : sql`coalesce(o."effectiveEndAt",o."endAt")`;
  // 仅以候选页内逐份可回核的原更正排期。时区转换与原 timestamp(3) 列统一，游标仍使用真实时刻。
  const revised = outbound ? empty : sql`LEFT JOIN LATERAL (
    SELECT c."afterSnapshot" AS snapshot FROM rental_order_changes c
    WHERE c."tenantId"=o."tenantId" AND c."workspaceId"=o."workspaceId" AND c."orderId"=o.id
      AND c.type='delivery_appointment' AND c.status='applied' ORDER BY c.sequence DESC LIMIT 1
  ) appointment_change ON true`;
  const collection = sql`appointment_change.snapshot->>'collectionAt'`;
  // 缺字段沿旧约定，有字段但损坏则为 NULL 并进入待核，不能把它降回原到期日。
  const appointment = outbound ? originalAppointment : sql`CASE WHEN appointment_change.snapshot ? 'collectionAt' THEN
    CASE WHEN jsonb_typeof(appointment_change.snapshot->'collectionAt')='string'
      AND ${collection} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
      AND pg_input_is_valid(${collection}, 'timestamp with time zone')
      THEN (${collection})::timestamptz AT TIME ZONE 'UTC' END
    ELSE ${originalAppointment} END`;
  const site = outbound ? sql`o."fulfillmentLocationId"` : sql`coalesce(o."returnLocationId",o."fulfillmentLocationId")`;
  const source = outbound ? sql`o.status='ready_for_pickup' AND NOT ${outgoingDispatchForOrder}`
    : sql`o.status='renting' AND NOT ${collectionDispatchForOrder} AND EXISTS (
        SELECT 1 FROM rental_allocations a WHERE a."orderId"=o.id AND a.quantity>0
          AND (a.status='picked_up' OR a.status='locked' AND nullif(a.metadata->>'exchangeId','') IS NOT NULL))`;
  const cursor = after ? sql`AND (${appointment} IS NULL OR (${appointment},o.id)
    > (${new Date(after.appointmentAt).toISOString()}::timestamptz AT TIME ZONE 'UTC',${after.orderId}))` : empty;
  const orders = await tx.$queryRaw<{ id: string; orderNo: string; appointmentAt: Date | null; originalAppointmentAt: Date; mode: string }[]>(sql`
    SELECT o.id,o."orderNo",${appointment} AS "appointmentAt",${originalAppointment} AS "originalAppointmentAt",
      o."fulfillmentMode" AS mode FROM rental_orders o ${revised}
    WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} AND ${site}=${locationId}
      AND o."fulfillmentMode" IN ('delivery','onsite_delivery') AND ${source}
      ${dispatchOrderFilter(actor)} ${cursor}
    ORDER BY ${appointment} NULLS FIRST,o.id LIMIT ${pageSize + 1}`);
  if (!orders.length) return { rows: [], nextAfter: null };
  const visible = await visibleDispatchOrderIds(tx, actor, orders.map(row => row.id));
  if (visible.size !== orders.length) throw new ForbiddenException("待派原单的可见范围已变化，请重新核对");
  if (!outbound) {
    const histories = await readDispatchAppointments(tx, actor, orders.map(row => row.id));
    for (const row of orders) {
      const history = histories.get(row.id);
      const at = history?.at(-1)?.after.collectionAt;
      if (history === null || !row.appointmentAt || row.appointmentAt.getTime() !== (at ? Date.parse(at) : row.originalAppointmentAt.getTime()))
        throw new ConflictException("原回收预约时点或更正收据待核，请核对原操作后重新读取待派目录");
    }
  }
  const rows = orders.slice(0, pageSize).map(({ id, orderNo, appointmentAt, mode }) => {
    if (!appointmentAt) throw broken();
    return { source: { kind: "local" as const, orderId: id, direction, occurrenceId: null },
      orderNo, appointmentAt: appointmentAt.toISOString(), mode };
  });
  const last = rows[rows.length - 1];
  return { rows, nextAfter: orders.length > rows.length ? { appointmentAt: last.appointmentAt, orderId: last.source.orderId } : null };
}

export async function listDispatchRoutes(tx: DispatchTx, actor: DispatchActor, query: DispatchList): Promise<DispatchPage> {
  actor.site(query.locationId);
  const canManage = actor.allowed(DISPATCH_MANAGE), canExecute = actor.allowed(DISPATCH_EXECUTE);
  if (!actor.allowed("rental-os:order:view") || !canManage && !canExecute) throw new ForbiddenException("缺少当前调度或原订单权限");
  const source = query.orderId ? sql`AND EXISTS (SELECT 1 FROM rental_dispatch_stops s
    WHERE s."tenantId"=r."tenantId" AND s."workspaceId"=r."workspaceId" AND s."routeId"=r."routeId"
      AND s."planRevision"=r."planRevision" AND s."orderId"=${query.orderId})` : empty;
  // 过滤某一订单也必须覆盖同一计划的其他站。先排除整车不可见的路线，再读取本页原件。
  const scope = actor.own || actor.locations ? sql`AND NOT EXISTS (
    SELECT 1 FROM rental_dispatch_stops s LEFT JOIN rental_orders o
      ON o."tenantId"=s."tenantId" AND o."workspaceId"=s."workspaceId" AND o.id=s."orderId" ${dispatchOrderFilter(actor)}
    WHERE s."tenantId"=r."tenantId" AND s."workspaceId"=r."workspaceId" AND s."routeId"=r."routeId"
      AND s."planRevision"=r."planRevision" AND o.id IS NULL)` : empty;
  const batch = await tx.$queryRaw<Row[]>(sql`${routeRows} WHERE r."tenantId"=${actor.tenantId} AND r."workspaceId"=${actor.workspaceId}
    AND r."isCurrent" AND r."locationId"=${query.locationId} ${routeViewer(actor, false)} ${source} ${scope}
    ${query.driverId ? sql`AND (r."driverId"=${query.driverId} OR r.body#>>'{command,action}'='relief_assign'
      AND r.body#>>'{command,plan,driverId}'=${query.driverId})` : empty}
    ${query.capacityId ? sql`AND (r."capacityId"=${query.capacityId} OR r.body#>>'{command,action}'='relief_assign'
      AND r.body#>>'{command,plan,capacityId}'=${query.capacityId})` : empty}
    ${query.activeOnly ? sql`AND r.state IN ${activeDispatchStates}` : empty}
    ${query.state ? sql`AND r.state=${query.state}` : empty} ${query.after ? sql`AND r."routeId">${query.after}` : empty}
    ORDER BY r."routeId" LIMIT 51`);
  const page = batch.map(row => decodeRoute(row, actor));
  const visible = await routeOrdersVisible(tx, actor, page.map(row => row.plan));
  for (const route of page) {
    const { plan } = route;
    checkRouteActor(actor, route);
    if (!visible(plan)) throw new ForbiddenException("路线原单的可见范围已变化，请重新核对");
    if (query.orderId && !plan.stops.some(item => item.source.orderId === query.orderId)) throw broken();
  }
  const rows = page.slice(0, 50).map(route => {
    const { plan, planRevision, preview, routeId, revision, state, stop, recordedAt, execution } = route;
    const { driverId, driverRevision, capacityId, capacityRevision } = dispatchRouteResources(route);
    return { routeId, revision, state, stop, recordedAt, planRevision, driverId, driverRevision, capacityId, capacityRevision,
      plannedStartAt: plan.startsAt, plannedEndAt: execution?.preview.endsAt ?? preview.endsAt,
      ...(execution && { responsibilityStartAt: execution.acceptedAt }),
      ...(route.command.action === "relief_assign" && { offeredDriverId: route.command.plan.driverId }) };
  });
  return { rows, nextAfter: page.length > rows.length ? rows[49].routeId : null };
}

export async function appendDispatchRoute(tx: DispatchTx, actor: DispatchActor, route: StoredRoute) {
  const { tenantId, workspaceId } = actor;
  const { plan, preview, execution, executionRevision, ...event } = route;
  const { routeId, revision, state, createdBy, planRevision } = event;
  const resources = dispatchRouteResources(route);
  const assignment = event.command.action === "assign";
  if (executionRevision !== undefined && !execution || event.command.action === "relief_accept"
    && (!execution || execution.offerRevision !== revision - 1)) throw broken();
  const body: Entry = { ...event, ...(assignment && { preview }),
    ...(execution && { executionRevision: execution.offerRevision + 1,
      ...(event.command.action === "relief_accept" && { execution }) }) };
  if (revision > 1) {
    const closed = await tx.$executeRaw(sql`UPDATE rental_dispatch_routes SET "isCurrent"=false
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "routeId"=${routeId}
        AND revision=${revision - 1} AND "isCurrent"`);
    if (closed !== 1) throw routeConflict();
  }
  await tx.$executeRaw(sql`INSERT INTO rental_dispatch_routes ("tenantId","workspaceId","routeId",revision,"planRevision",
      "locationId","driverId","capacityId","createdBy","startsAt","endsAt",state,body,digest)
    VALUES (${tenantId},${workspaceId},${routeId},${revision},${planRevision},${plan.locationId},${resources.driverId},${resources.capacityId},
      ${createdBy},${new Date(execution?.acceptedAt ?? plan.startsAt)},${new Date(execution?.preview.endsAt ?? preview.endsAt)},${state},${JSON.stringify(body)}::jsonb,
      ${requestFingerprint([tenantId, workspaceId, body])})`);
  if (assignment) {
    const values = plan.stops.map(({ source }, index) => sql`(${tenantId},${workspaceId},${routeId},${planRevision},
      ${index + 1},${source.orderId},${source.direction})`);
    await tx.$executeRaw(sql`INSERT INTO rental_dispatch_stops ("tenantId","workspaceId","routeId","planRevision",stop,"orderId",direction)
      VALUES ${join(values)}`);
  }
}
