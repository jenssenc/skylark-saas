/** 调度沿当前人员和经营地点读原单。修订和本人操作收据在同一事务提交，未知只核原键。 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { isPrismaKnownRequestError } from "@rental-os/platform-server/prisma-runtime";
import { getRequestIdentity } from "@rental-os/platform-server/request-identity";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import type { ClientRequestContext } from "./client-context";
import { clientOwnsRentalOrder } from "./client-order-ownership";
import { hasRentalBusinessTenantFence, lockRentalBusinessTenant } from "./postgres-business-fence";
import { RENTAL_INDUSTRY_FEATURES } from "./industry-entitlements";
import { requestFingerprint } from "./postgres-idempotency";
import { assetProfileId } from "./asset-operating-profile";
import { dispatchActor, enterDispatch, resourceAuthority, type DispatchActor, type DispatchServices, type DispatchTx } from "./transport-dispatch-access";
import { DISPATCH_VIEW, DISPATCH_EXECUTE, DISPATCH_MANAGE, DISPATCH_RESOURCE, dispatchOperation, dispatchResourceCommand, dispatchResourceKey, dispatchResourceList,
  dispatchAssessment, dispatchAssignment, dispatchCancellation, dispatchDecision, dispatchExecution, dispatchIntake, type DispatchIntake,
  type DispatchAssessment, type DispatchAssignment, type DispatchCancellation, type DispatchDecision, type DispatchExecution,
  dispatchList, dispatchPendingList, dispatchRouteKey, type DispatchList, type DispatchPendingList, type DispatchRouteDetail, type DispatchRouteKey,
  dispatchSource, type DispatchReceipt, type DispatchResourceCommand, type DispatchResourceKey, type DispatchResourceList,
  type DispatchSource, type DispatchCapabilities, type DispatchPersonalProgress } from "./transport-dispatch";
import { readDispatchOrigin } from "./postgres-dispatch-source";
import { readDispatchOriginScheduling } from "./postgres-dispatch-origin-status";
import { TransportDispatchCostApplication } from "./transport-dispatch-cost-application";
import { TransportDispatchNotificationApplication } from "./transport-dispatch-notification-application";
import { assessDispatch, prepareAssignment, prepareDecision } from "./postgres-dispatch-admission";
import { prepareDispatchExecution } from "./postgres-dispatch-execution";
import { readDispatchFollowUp } from "./postgres-dispatch-follow-up";
import { personalCarrierProgress, personalDispatchAppointment } from "./postgres-dispatch-personal";
import { TransportDispatchAppointmentApplication } from "./transport-dispatch-appointment-application";
import { dispatchFollowUpQuery, type DispatchFollowUpQuery } from "./transport-dispatch-follow-up";
import { assessDispatchRelief, prepareDispatchRelief } from "./postgres-dispatch-relief";
import { dispatchReliefAssessment, dispatchReliefAssignment, dispatchReliefAcceptance, dispatchReliefCancellation, dispatchReliefDecline,
  dispatchBackhaul, dispatchRouteResources,
  type DispatchReliefAssessment, type DispatchReliefAssignment, type DispatchReliefAcceptance,
  type DispatchReliefCancellation, type DispatchReliefDecline, type DispatchReliefCommand } from "./transport-dispatch-relief";
import { dispatchStockSource } from "./postgres-dispatch-inventory";
import { dispatchExternalAvailability, dispatchExternalUnavailable, queryDispatchCarrier, queryDispatchRouting } from "./postgres-dispatch-external";
import { readDispatchCarrierCallback, receiveDispatchCarrierCallback } from "./dispatch-carrier-callback";
import { dispatchCarrierCallbackLookup, dispatchCarrierQuery, dispatchRoutingQuery,
  type DispatchCarrierCallbackLookup, type DispatchCarrierQuery, type DispatchRoutingQuery } from "./transport-dispatch-external";
import type { DispatchCarrierCallbackRequest } from "./transport-dispatch-adapters";
import { appendDispatchRoute, dispatchClock, dispatchIncident, dispatchReturnLoad, dispatchResourceVersion, listDispatchResources, listDispatchRoutes, readDispatchRoute,
  listPendingDispatch, personalDispatchProgress, routeConflict, saveDispatchResource, visibleDispatchOrderIds, type StoredRoute } from "./postgres-dispatch-storage";

const action = "rental.transport.dispatch";
const operationKey = (actor: DispatchActor, operationId: string) => requestFingerprint([actor.audience, actor.userId, operationId]);
const reference = { action: z.enum(["resource", "assign", "accept", "decline", "cancel", "depart", "arrive", "handover", "warehouse",
    "incident", "backhaul", "receive_return", "relief_assign", "relief_accept", "relief_cancel", "relief_decline"]),
  operationId: dispatchOperation };
const record = z.object({ locationId: assetProfileId, kind: z.enum(["driver", "capacity", "route"]),
  orderIds: z.array(assetProfileId).min(1).max(100).optional(),
  receipt: z.discriminatedUnion("status", [
    z.object({ ...reference, status: z.literal("committed"), id: assetProfileId, revision: z.number().int().positive() }).strict(),
    z.object({ ...reference, status: z.literal("rejected"), message: z.string().min(1) }).strict()
  ]) }).strict();
type Stored = z.infer<typeof record>;
type RouteWrite = DispatchAssignment | DispatchDecision | DispatchCancellation | DispatchExecution | DispatchIntake | DispatchReliefCommand;
const routePermission = (name: RouteWrite["action"]) => ["assign", "cancel", "receive_return", "relief_assign", "relief_cancel"].includes(name)
  ? DISPATCH_MANAGE : DISPATCH_EXECUTE;

function read<T extends z.ZodTypeAny>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input);
  if (!result.success) throw new BadRequestException("请核对调度来源、人员运力、时间窗及原操作号与修订");
  return result.data;
}

function incidentDetail({ command, revision }: Awaited<ReturnType<typeof dispatchIncident>>, manage: boolean) {
  return { revision, kind: command.kind, reference: command.reference, custody: command.custody,
    contactAttempt: command.contactAttempt, positionReference: command.positionReference, affected: command.affected,
    ...(manage && ["missing", "damage", "lost"].includes(command.kind)
      && { stockSourceDocumentNo: dispatchStockSource(command) }) };
}

async function recover(tx: DispatchTx, actor: DispatchActor, operationId: string, value: unknown, requestHash: string) {
  const saved = record.safeParse(value).data;
  if (!saved || saved.receipt.operationId !== operationId) return;
  const { locationId, kind, receipt } = saved;
  actor.site(locationId);
  if (kind === "route") {
    if (receipt.action === "resource" || !actor.allowed(routePermission(receipt.action))) return;
    if (receipt.action === "receive_return" && !actor.allowed("rental-os:order:return") && !actor.allowed("rental-os:order:operate")) return;
    if (receipt.status === "rejected") {
      if (!saved.orderIds?.length) return;
      const visible = await visibleDispatchOrderIds(tx, actor, saved.orderIds);
      return saved.orderIds.every(id => visible.has(id)) ? saved : undefined;
    }
    const original = await readDispatchRoute(tx, actor, receipt.id, receipt.revision, operationId);
    if (!original || original.operationId !== operationId || original.recordedBy !== actor.userId
      || original.plan.locationId !== locationId || original.command.action !== receipt.action
      || routePermission(receipt.action) === DISPATCH_MANAGE && !actor.managesRoute(original.createdBy)
      || requestFingerprint(original.command) !== requestHash) return;
    return saved;
  }
  if (receipt.action !== "resource" || saved.orderIds) return;
  resourceAuthority(actor);
  if (receipt.status === "committed") {
    const original = await dispatchResourceVersion(tx, actor, { kind, id: receipt.id, revision: receipt.revision });
    if (!original || original.operationId !== operationId || original.recordedBy !== actor.userId
      || original.resource.locationId !== locationId || requestFingerprint({ action: receipt.action, operationId,
        expectedRevision: receipt.revision - 1, confirmed: true, resource: original.resource, reason: original.reason }) !== requestHash) return;
  }
  return saved;
}

export class TransportDispatchApplication {
  readonly costs: TransportDispatchCostApplication;
  readonly notifications: TransportDispatchNotificationApplication;
  readonly appointments: TransportDispatchAppointmentApplication;
  constructor(private readonly services: DispatchServices) {
    this.costs = new TransportDispatchCostApplication(services, (permission, work, mode) => this.run(permission, work, mode));
    this.notifications = new TransportDispatchNotificationApplication(services, (permission, work, mode) => this.run(permission, work, mode));
    this.appointments = new TransportDispatchAppointmentApplication(services, (permission, work, mode) => this.run(permission, work, mode));
  }

  private async run<T>(permission: string, work: (tx: DispatchTx, actor: DispatchActor) => Promise<T>,
    mode: "read" | "original" | "write" = "read") {
    const actor = dispatchActor(permission);
    const transaction = () => this.services.database.$transaction(async (tx: DispatchTx) => {
      await enterDispatch(tx, actor, this.services, mode === "original");
      const result = await work(tx, actor);
      await enterDispatch(tx, actor, this.services, mode === "original");
      return result;
    }, { isolationLevel: mode === "write" ? "Serializable" : "RepeatableRead", timeout: 15000 });
    if (mode !== "write") return transaction();
    // 仅确认已回滚的并发冲突可沿原键重新裁定，连接中断时由调用方只查原结果。
    for (let attempt = 0; ; attempt++) {
      try { return await transaction(); }
      catch (error) {
        if (!isPrismaKnownRequestError(error) || !(error.code === "P2034" || error.code === "P2002"
          || error.code === "P2010" && ["40001", "40P01", "23505", "55P03"].includes(String(error.meta?.code)))) throw error;
        if (attempt >= 2) {
          if (error.meta?.code === "55P03") throw new ConflictException("接单人权限正在变更，请核对原操作后重试");
          throw routeConflict();
        }
      }
    }
  }

  async personal(context: ClientRequestContext, input: string, appointmentChangeId?: string): Promise<DispatchPersonalProgress> {
    const orderId = read(assetProfileId, input), identity = getRequestIdentity();
    const changeId = appointmentChangeId === undefined ? undefined : read(assetProfileId, appointmentChangeId);
    if (!hasRentalBusinessTenantFence() || identity?.audience !== "client" || identity.isSaasAdmin
      || context.customerType !== "personal" || context.customerId !== identity.userId
      || context.tenantId !== identity.tenantId || context.workspaceId !== identity.workspaceId)
      throw new ForbiddenException("只能读取当前经营空间内本人的运输进度");
    const auth = this.services.clientAuth;
    if (!auth) throw new ServiceUnavailableException("客户原会话核验尚未装配");
    const { tenantId, workspaceId } = context;
    return this.services.database.$transaction(async (tx: DispatchTx) => {
      const lease = await auth.lockCurrentSession(tx, context);
      await lockRentalBusinessTenant(tx, tenantId);
      await this.services.entitlement(tx, context, RENTAL_INDUSTRY_FEATURES.dispatch);
      // 原单与改约收据按同一已锁版本读取，避免改约提交间隙混用当前安排和历史结果。
      const locked = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM rental_orders
        WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${orderId}
          AND ("customerId"=${context.customerId} OR "membershipSnapshot"->>'personalCustomerId'=${context.customerId})
        FOR SHARE`);
      if (locked.length !== 1) throw new NotFoundException("当前范围未找到该订单");
      const order = await tx.rentalOrder.findFirst({ where: { tenantId, workspaceId, id: orderId },
        select: { id: true, tenantId: true, customerId: true, membershipSnapshot: true, status: true,
          fulfillmentMode: true, serviceSnapshots: true, deliveryAddressSnapshot: true,
          actualRentalStartAt: true, carrierRentalDueAt: true } });
      if (!order || !clientOwnsRentalOrder(context, order)) throw new NotFoundException("当前范围未找到该订单");
      const appointment = await personalDispatchAppointment(tx, { tenantId, workspaceId }, order, changeId);
      const result: DispatchPersonalProgress = order.fulfillmentMode === "carrier_shipping"
        ? { orderId, stops: [], carrier: await personalCarrierProgress(tx, { tenantId, workspaceId }, order) }
        : await personalDispatchProgress(tx, { tenantId, workspaceId }, orderId, {
          outbound: order.status === "READY_FOR_PICKUP", collection: order.status === "RENTING"
        });
      await lockRentalBusinessTenant(tx, tenantId);
      await this.services.entitlement(tx, context, RENTAL_INDUSTRY_FEATURES.dispatch);
      await lease.revalidate();
      return { ...result, ...(appointment && { appointment }) };
    }, { isolationLevel: "ReadCommitted", timeout: 15000 });
  }

  capabilities(locationId: string): Promise<DispatchCapabilities> {
    const id = read(assetProfileId, locationId);
    return this.run(DISPATCH_VIEW, async (tx, actor) => {
      actor.site(id);
      const location = await tx.rentalFulfillmentLocation.findFirst({
        where: { id, tenantId: actor.tenantId, workspaceId: actor.workspaceId }, select: { id: true }
      });
      if (!location) throw new NotFoundException("当前范围未找到调度地点");
      const scope = { tenantId: actor.tenantId, workspaceId: actor.workspaceId, locationId: id };
      const carrier = this.services.external?.carrier;
      const routing = this.services.external?.routing;
      return { locationId: id, observedAt: await dispatchClock(tx),
        carrier: { ...(carrier ? dispatchExternalAvailability(await carrier.availability(tx, scope))
          : dispatchExternalUnavailable("adapter_not_registered")), fallback: "original_shipments" },
        routing: { ...(routing ? dispatchExternalAvailability(await routing.availability(tx, scope))
          : dispatchExternalUnavailable("adapter_not_registered")), fallback: "manual_schedule" } };
    });
  }

  carrierQuery(input: DispatchCarrierQuery) {
    const query = read(dispatchCarrierQuery, input);
    return queryDispatchCarrier(this.services, work => this.run(DISPATCH_VIEW, work), query);
  }

  routingQuery(input: DispatchRoutingQuery) {
    const query = read(dispatchRoutingQuery, input);
    return queryDispatchRouting(this.services, work => this.run(DISPATCH_VIEW, work), query);
  }

  /** 受信宿主在真实 Provider ingress 传入原字节。原对象事务参加者须显式装配。 */
  carrierCallback(input: DispatchCarrierCallbackRequest) {
    return receiveDispatchCarrierCallback(this.services, input);
  }

  carrierCallbackOriginal(input: DispatchCarrierCallbackLookup) {
    const query = read(dispatchCarrierCallbackLookup, input);
    return this.run(DISPATCH_VIEW, (tx, actor) => readDispatchCarrierCallback(tx, actor, this.services, query), "original");
  }

  pending(input: DispatchPendingList) {
    const query = read(dispatchPendingList, input);
    return this.run(DISPATCH_MANAGE, (tx, actor) => listPendingDispatch(tx, actor, query));
  }

  origin(input: DispatchSource) {
    const source = read(dispatchSource, input);
    return this.run(DISPATCH_VIEW, async (tx, actor) => {
      const origin = await readDispatchOrigin(tx, actor, this.services, source, "detail");
      return { ...origin, scheduling: await readDispatchOriginScheduling(tx, actor, origin) };
    });
  }

  followUp(input: DispatchFollowUpQuery) {
    const query = read(dispatchFollowUpQuery, input);
    return this.run(DISPATCH_VIEW, (tx, actor) => readDispatchFollowUp(tx, actor, this.services, query));
  }

  preview(input: DispatchAssessment) {
    const request = read(dispatchAssessment, input);
    return this.run(DISPATCH_MANAGE, async (tx, actor) => (await assessDispatch(tx, actor, this.services, request)).preview);
  }

  assign(input: DispatchAssignment) { return this.writeRoute(read(dispatchAssignment, input)); }
  decide(input: DispatchDecision) { return this.writeRoute(read(dispatchDecision, input)); }
  execute(input: DispatchExecution) { return this.writeRoute(read(dispatchExecution, input)); }
  receiveReturn(input: DispatchIntake) { return this.writeRoute(read(dispatchIntake, input)); }
  cancel(input: DispatchCancellation) { return this.writeRoute(read(dispatchCancellation, input)); }

  reliefPreview(input: DispatchReliefAssessment) {
    const query = read(dispatchReliefAssessment, input);
    return this.run(DISPATCH_MANAGE, async (tx, actor) => {
      const current = await readDispatchRoute(tx, actor, query.routeId);
      if (!current) throw new NotFoundException("当前范围未找到原故障路线");
      return assessDispatchRelief(tx, actor, this.services, current, query);
    });
  }

  assignRelief(input: DispatchReliefAssignment) { return this.writeRoute(read(dispatchReliefAssignment, input)); }
  acceptRelief(input: DispatchReliefAcceptance) { return this.writeRoute(read(dispatchReliefAcceptance, input)); }
  cancelRelief(input: DispatchReliefCancellation) { return this.writeRoute(read(dispatchReliefCancellation, input)); }
  declineRelief(input: DispatchReliefDecline) { return this.writeRoute(read(dispatchReliefDecline, input)); }

  private writeRoute(request: RouteWrite): Promise<DispatchReceipt> {
    const { operationId } = request;
    return this.run(routePermission(request.action), async (tx, actor) => {
      const key = operationKey(actor, operationId);
      const { result } = await this.services.foundation.idempotent.executeInTransaction<Stored>({
        tenantId: actor.tenantId, action, request, key, fallbackKey: key,
        replay: value => recover(tx, actor, operationId, value, requestFingerprint(request)),
        run: async () => {
          const current = request.action === "assign" ? undefined : await readDispatchRoute(tx, actor, request.routeId);
          const plan = request.action === "assign" ? request.plan : current?.plan;
          if (!plan) throw new NotFoundException("当前范围未找到原派单");
          const { locationId } = plan;
          actor.site(locationId);
          let next: StoredRoute;
          let applyStock: (() => Promise<void>) | undefined;
          try {
            if (request.action === "assign") next = await prepareAssignment(tx, actor, this.services, request);
            else if (request.action === "accept" || request.action === "decline" || request.action === "cancel")
              next = await prepareDecision(tx, actor, this.services, current!, request);
            else if (request.action === "relief_assign" || request.action === "relief_accept"
              || request.action === "relief_cancel" || request.action === "relief_decline")
              next = await prepareDispatchRelief(tx, actor, this.services, current!, request);
            else {
              const prepared = await prepareDispatchExecution(tx, actor, this.services, current!, request);
              next = prepared.route;
              applyStock = prepared.applyStock;
            }
          } catch (error) {
            if (!(error instanceof ConflictException || error instanceof BadRequestException)) throw error;
            const orderIds = [...new Set(plan.stops.map(stop => stop.source.orderId))];
            const visible = await visibleDispatchOrderIds(tx, actor, orderIds);
            if (visible.size !== orderIds.length) throw new NotFoundException("当前范围未找到本次调度原单");
            return { kind: "route", locationId, orderIds, receipt: { status: "rejected", action: request.action,
              operationId, message: error.message } };
          }
          // 库存处置与路线、原号一同提交。写入后失败须整笔回滚，不能保存拒绝收据和部分库存事实。
          await applyStock?.();
          await appendDispatchRoute(tx, actor, next);
          return { kind: "route", locationId, receipt: { status: "committed", action: request.action,
            operationId, id: next.routeId, revision: next.revision } };
        }
      }, tx);
      return result.receipt;
    }, "write");
  }

  routes(input: DispatchList) {
    const query = read(dispatchList, input);
    return this.run(DISPATCH_VIEW, (tx, actor) => listDispatchRoutes(tx, actor, query));
  }

  route(input: DispatchRouteKey): Promise<DispatchRouteDetail> {
    const key = read(dispatchRouteKey, input);
    return this.run(DISPATCH_VIEW, async (tx, actor) => {
      const route = await readDispatchRoute(tx, actor, key.routeId, key.revision);
      if (!route || route.command.action === "resource") throw new NotFoundException("当前范围未找到该路线修订");
      const { routeId, revision, planRevision, state, stop, recordedAt, occurredAt, plan, preview, command, originReceipts } = route;
      const manage = actor.managesRoute(route.createdBy);
      const executionDetails = manage || actor.allowed(DISPATCH_EXECUTE) && dispatchRouteResources(route).driverId === actor.userId;
      const incident = executionDetails && state === "incident" ? await dispatchIncident(tx, actor, route) : undefined;
      const returnIncident = executionDetails && dispatchBackhaul(route)
        ? await dispatchIncident(tx, actor, route, route.returnIncidentRevision ?? route.incidentRevision) : undefined;
      const returnLoad = executionDetails ? await dispatchReturnLoad(tx, actor, route) : undefined;
      return { routeId, revision, planRevision, state, stop, recordedAt, occurredAt, plan, preview, originReceipts,
        ...(route.execution && { execution: route.execution }),
        ...(command.action === "relief_assign" && route.reliefPreview
          && { relief: { revision, operationId: route.operationId, plan: command.plan, preview: route.reliefPreview } }),
        action: command.action, ...(manage && { reason: command.reason }),
        ...(incident && { incident: incidentDetail(incident, manage) }),
        ...(returnIncident && { returnIncident: incidentDetail(returnIncident, manage) }),
        ...(returnLoad && { returnLoad }) };
    });
  }

  resources(input: DispatchResourceList) {
    const query = read(dispatchResourceList, input);
    return this.run(DISPATCH_VIEW, (tx, actor) => listDispatchResources(tx, actor, query));
  }

  resource(input: DispatchResourceKey) {
    const key = read(dispatchResourceKey, input);
    return this.run(DISPATCH_VIEW, async (tx, actor) => {
      resourceAuthority(actor);
      const value = await dispatchResourceVersion(tx, actor, key);
      if (!value) throw new NotFoundException("当前范围未找到该人员或运力修订");
      return value;
    });
  }

  original(input: string): Promise<DispatchReceipt> {
    const operationId = read(dispatchOperation, input);
    return this.run(DISPATCH_VIEW, async (tx, actor) => {
      const value = await this.services.foundation.receipts.find(actor.tenantId, action, operationKey(actor, operationId), tx);
      if (value?.status !== "succeeded" || value.orderId !== null) return { status: "unknown" as const };
      return (await recover(tx, actor, operationId, value.response, value.requestHash))?.receipt ?? { status: "unknown" as const };
    }, "original");
  }

  recordResource(input: DispatchResourceCommand): Promise<DispatchReceipt> {
    const request = read(dispatchResourceCommand, input);
    const { operationId, resource: { locationId, kind } } = request;
    return this.run(DISPATCH_RESOURCE, async (tx, actor) => {
      resourceAuthority(actor);
      actor.site(locationId);
      const key = operationKey(actor, operationId);
      const { result } = await this.services.foundation.idempotent.executeInTransaction<Stored>({
        tenantId: actor.tenantId, action, request, key, fallbackKey: key,
        replay: value => recover(tx, actor, operationId, value, requestFingerprint(request)),
        run: async () => {
          try {
            const saved = await saveDispatchResource(tx, actor, this.services, request, await dispatchClock(tx));
            return { locationId, kind, receipt: { status: "committed", action: request.action, operationId, ...saved } };
          } catch (error) {
            // 核定只在所有检查通过后追加一行。持久层异常由外层回滚，不登记为业务拒绝。
            if (!(error instanceof ConflictException || error instanceof BadRequestException)) throw error;
            return { locationId, kind, receipt: { status: "rejected", action: request.action, operationId, message: error.message } };
          }
        }
      }, tx);
      return result.receipt;
    }, "write");
  }
}
