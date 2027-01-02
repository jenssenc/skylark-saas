/** 配送更正的准备、明确确认与本人原号回读。原单、服务容量和原收据同事务提交，未知只核原号。 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { requestFingerprint } from "./postgres-idempotency";
import { dispatchClock } from "./postgres-dispatch-storage";
import { dispatchAppointmentOperationKey, readDispatchAppointments } from "./postgres-dispatch-appointments";
import { dispatchOrders, localDispatchOrigin } from "./postgres-dispatch-source";
import { dispatchCalendar } from "./postgres-dispatch-calendar";
import { DISPATCH_MANAGE, DISPATCH_VIEW } from "./transport-dispatch";
import { DELIVERY_APPOINTMENT_APPLY, DELIVERY_APPOINTMENT_PREPARE, deliveryAppointmentPlanHash,
  deliveryAppointmentSnapshot, plannedDeliveryOccurrences, type OrderDeliveryAppointmentPlan } from "./order-delivery-appointment";
import { dispatchAppointmentConfirmation, dispatchAppointmentOriginal, dispatchAppointmentPreparation,
  type DispatchAppointmentConfirmation, type DispatchAppointmentOriginal, type DispatchAppointmentPreparation,
  type DispatchAppointmentPreview, type DispatchAppointmentReceipt } from "./transport-dispatch-appointment";
import type { RentalOrder, RentalOrderChange } from "./contracts";
import type { DispatchActor, DispatchServices, DispatchTx } from "./transport-dispatch-access";

type Runner = <T>(permission: string, work: (tx: DispatchTx, actor: DispatchActor) => Promise<T>,
  mode?: "read" | "original" | "write") => Promise<T>;
type Stored = { actorId: string; audience: DispatchActor["audience"]; request: DispatchAppointmentPreparation | DispatchAppointmentConfirmation;
  receipt: Exclude<DispatchAppointmentReceipt, { status: "unknown" }>; plan?: OrderDeliveryAppointmentPlan;
  result?: { order: RentalOrder; change: RentalOrderChange } };
const actionOf = (phase: "prepare" | "apply") => phase === "prepare" ? DELIVERY_APPOINTMENT_PREPARE : DELIVERY_APPOINTMENT_APPLY;
const parse = <T extends z.ZodTypeAny>(schema: T, input: unknown): z.output<T> => {
  const value = schema.safeParse(input);
  if (!value.success) throw new BadRequestException("请明确原单版本、原服务发生项、地址、预约或回收时点及原操作号");
  return value.data;
};

export class TransportDispatchAppointmentApplication {
  constructor(private readonly services: DispatchServices, private readonly run: Runner) {}

  private async visible(tx: DispatchTx, actor: DispatchActor, orderId: string) {
    if (!actor.allowed("rental-os:order:view")) throw new ForbiddenException("配送改约须有原订单查看权限");
    const order = await tx.rentalOrder.findFirst({ where: { tenantId: actor.tenantId, workspaceId: actor.workspaceId,
      id: orderId, AND: [actor.orderWhere] }, select: { id: true, fulfillmentLocationId: true, returnLocationId: true } });
    if (!order) throw new NotFoundException("当前范围未找到配送原单");
    actor.site(order.fulfillmentLocationId);
    actor.site(order.returnLocationId ?? order.fulfillmentLocationId);
  }

  private async recover(tx: DispatchTx, actor: DispatchActor, input: DispatchAppointmentOriginal, response: unknown, hash: string) {
    if (!response || typeof response !== "object") return;
    const saved = response as Stored;
    const request = (input.phase === "prepare" ? dispatchAppointmentPreparation : dispatchAppointmentConfirmation).safeParse(saved.request).data;
    if (!request || saved.actorId !== actor.userId || saved.audience !== actor.audience
      || request.operationId !== input.operationId || request.orderId !== input.orderId
      || requestFingerprint(request) !== hash || saved.receipt?.orderId !== input.orderId || saved.receipt.operationId !== input.operationId) return;
    await this.visible(tx, actor, input.orderId);
    if (saved.receipt.status === "rejected") return saved.receipt.phase === input.phase && typeof saved.receipt.message === "string" ? saved : undefined;
    if (!saved.plan) return;
    const { hash: planHash, expiresAt: _expires, ...planBasis } = saved.plan;
    if (planHash !== deliveryAppointmentPlanHash(planBasis)) return;
    if (input.phase === "prepare") {
      const collectionAt = (request as DispatchAppointmentPreparation).collectionAt;
      if (saved.plan.collectionAt !== (collectionAt === undefined ? undefined : new Date(collectionAt).toISOString())
        || saved.receipt.status === "prepared" && saved.receipt.collectionAt !== saved.plan.collectionAt) return;
      return saved.receipt.status === "prepared" && saved.receipt.previewHash === saved.plan.hash
        && saved.receipt.expiresAt === saved.plan.expiresAt ? saved : undefined;
    }
    if (saved.receipt.status !== "committed" || !saved.result?.change || !saved.result.order
      || saved.result.change.id !== saved.plan.changeId
      || saved.receipt.changeId !== saved.plan.changeId || saved.result.change.idempotencyKey !== input.operationId
      || saved.result.change.requestedBy !== actor.userId || saved.result.change.type !== "delivery_appointment"
      || saved.result.change.appliedBy !== actor.userId || saved.result.change.orderId !== input.orderId || saved.result.change.status !== "applied"
      || saved.result.order.id !== input.orderId || saved.result.order.tenantId !== actor.tenantId
      || saved.result.order.quoteId !== saved.plan.originalQuoteId || saved.result.order.updatedAt !== saved.receipt.updatedAt
      || saved.result.change.appliedAt !== saved.receipt.updatedAt) return;
    const changes = await this.services.foundation.coreFacts.listOrderChanges(actor.tenantId, input.orderId, tx);
    const original = changes.find(row => row.id === saved.plan!.changeId);
    if (!original || requestFingerprint(original) !== requestFingerprint(saved.result.change)) return;
    return saved;
  }

  private async stored(tx: DispatchTx, actor: DispatchActor, query: DispatchAppointmentOriginal) {
    const row = await this.services.foundation.receipts.find(actor.tenantId, actionOf(query.phase),
      dispatchAppointmentOperationKey(actor, query.operationId), tx);
    if (row?.status !== "succeeded" || row.orderId !== null) return;
    return this.recover(tx, actor, query, row.response, row.requestHash);
  }

  private async plan(tx: DispatchTx, actor: DispatchActor, input: DispatchAppointmentPreparation, now: string, changeId: string) {
    if (!actor.allowed("rental-os:order:operate")) throw new ForbiddenException("配送更正须有原订单办理权限");
    await this.visible(tx, actor, input.orderId);
    const primary = this.services.primary;
    if (!primary) throw new ServiceUnavailableException("原订单配送更正参加者尚未装配");
    await primary.core.lockOrderForUpdate(actor.tenantId, input.orderId, tx);
    const raw = await this.services.foundation.coreFacts.findOrder(actor.tenantId, input.orderId, tx);
    if (!raw) throw new NotFoundException("当前范围未找到配送原单");
    const context = await primary.core.readBusinessContext(actor.tenantId, tx);
    const quote = await primary.business.loadQuote(actor.tenantId, context, raw.quoteId, tx);
    const { order, changes, collectionFeeBasis } = await primary.core.assertOrderDeliveryAppointmentAvailable(actor.tenantId, input.orderId,
      input.expectedUpdatedAt, quote, tx, input.collectionAt);
    // 回收原分配已连同该单的改约链一起核对。无历史和缺少原收据必须分别保留。
    const source = { kind: "local", orderId: order.id, direction: "collection", occurrenceId: null } as const;
    const current = input.collectionAt === undefined ? undefined : (await dispatchOrders(tx, actor, [source])).get(order.id);
    const versions = current ? current.appointments : (await readDispatchAppointments(tx, actor, [order.id])).get(order.id);
    if (versions === null) throw new ConflictException("原配送更正与已生效安排缺少完整收据，请先核对原操作");
    const previous = versions?.at(-1);
    if (changes.length) {
      if (!versions || versions.length !== changes.length || !previous
        || requestFingerprint([previous.after.deliveryAddressSnapshot, previous.after.serviceSnapshots])
          !== requestFingerprint([order.deliveryAddressSnapshot ?? null, order.serviceSnapshots ?? []]))
        throw new ConflictException("原配送更正与已生效安排缺少完整收据，请先核对原操作");
    }
    if (!order.currency) throw new ConflictException("原订单币种缺少依据，不能确认费用不变");
    const resolved = await primary.business.previewOrderDeliveryAppointment(actor.tenantId, context, order, input, tx);
    for (const row of resolved.serviceSnapshots) actor.site(row.serviceLocationId);
    const collectionAt = resolved.collectionAt;
    let collectionSource: unknown;
    if (collectionAt !== undefined) {
      if (!current) throw new ConflictException("原分配和回收余量未能核实");
      const { origin } = localDispatchOrigin(actor, current, source, Date.parse(now));
      if (origin.gaps.length || !origin.items.length || origin.occurrences.length)
        throw new ConflictException(origin.gaps[0] ?? "原回收余量或无单列服务依据待核");
      const at = Date.parse(collectionAt);
      const calendar = await dispatchCalendar(tx, actor, order.categoryCode, [{ from: at, to: at + 1 }]);
      collectionSource = { originHash: origin.sourceHash, items: origin.items, calendar,
        ...(collectionFeeBasis && { feeReviews: collectionFeeBasis }) };
    }
    const moved = collectionAt === undefined ? plannedDeliveryOccurrences(order, resolved.serviceSnapshots, changeId, actor.userId)
      : { serviceSnapshots: structuredClone(order.serviceSnapshots ?? []), changedOccurrenceIds: [] as string[] };
    const addressChanged = requestFingerprint(resolved.deliveryAddressSnapshot ?? null) !== requestFingerprint(order.deliveryAddressSnapshot ?? null);
    const collectionChanged = collectionAt !== undefined
      && Date.parse(collectionAt) !== Date.parse(previous?.after.collectionAt ?? order.effectiveEndAt ?? order.endAt);
    if (!addressChanged && !moved.changedOccurrenceIds.length && !collectionChanged)
      throw new ConflictException("本次地址、原配送预约和回收时点均未变化");
    const future = collectionAt === undefined
      ? resolved.serviceSnapshots.filter(row => row.serviceType === "delivery").map(row => Date.parse(row.scheduledStartAt))
      : [Date.parse(collectionAt)];
    if (!future.length) future.push(Date.parse(order.startAt));
    if (future.some(value => !Number.isFinite(value) || value <= Date.parse(now)))
      throw new ConflictException("原配送预约已过，请明确可办理的未来配送服务时段；本入口不改变原租期");
    const before = deliveryAppointmentSnapshot(order, previous?.after.collectionAt);
    const value = { changeId, originalQuoteId: quote.id, previousChangeId: changes.at(-1)?.id ?? null,
      sourceHash: requestFingerprint({ tenantId: actor.tenantId, workspaceId: actor.workspaceId, orderId: order.id,
        before, quote, context, resolved, ...(collectionAt !== undefined && { collectionSource }) }),
      before, deliveryAddressSnapshot: resolved.deliveryAddressSnapshot, ...moved,
      ...(collectionAt !== undefined && { collectionAt }) };
    const plan: OrderDeliveryAppointmentPlan = { ...value, hash: deliveryAppointmentPlanHash(value),
      expiresAt: new Date(Math.min(Date.parse(now) + 600000, ...future)).toISOString() };
    await primary.core.assertOrderDeliveryAppointmentCapacity(actor.tenantId, order, plan, tx);
    const { phone: _phone, ...masked } = resolved.deliveryAddressSnapshot ?? {};
    const receipt: DispatchAppointmentPreview = { status: "prepared", orderId: order.id, operationId: input.operationId,
      expectedUpdatedAt: order.updatedAt, previewHash: plan.hash, expiresAt: plan.expiresAt,
      currency: order.currency, payableAmount: order.finalPayableAmount, depositAmount: order.depositAmount, preAuthAmount: order.preAuthAmount,
      differenceAmount: 0, ...(collectionAt !== undefined && { collectionAt }),
      ...(resolved.deliveryAddressSnapshot && { deliveryAddressSnapshot: masked as Omit<NonNullable<RentalOrder["deliveryAddressSnapshot"]>, "phone"> }),
      services: moved.serviceSnapshots.map(row => ({ occurrenceId: row.occurrenceId!, serviceId: row.serviceId,
        name: row.serviceName, quantity: row.quantity, scheduledStartAt: row.scheduledStartAt, scheduledEndAt: row.scheduledEndAt,
        serviceLocationId: row.serviceLocationId, changed: moved.changedOccurrenceIds.includes(row.occurrenceId!) })),
      confirmationChannel: "admin_recorded", inventory: "recheck_on_confirm" };
    return { plan, receipt };
  }

  private execute(phase: "prepare" | "apply", request: DispatchAppointmentPreparation | DispatchAppointmentConfirmation) {
    return this.run(DISPATCH_MANAGE, async (tx, actor) => {
      if (!actor.allowed("rental-os:order:operate")) throw new ForbiddenException("配送更正须有原订单办理权限");
      await this.visible(tx, actor, request.orderId);
      const operationKey = dispatchAppointmentOperationKey(actor, request.operationId);
      const { result } = await this.services.foundation.idempotent.executeInTransaction<Stored>({ tenantId: actor.tenantId,
        action: actionOf(phase), key: operationKey, fallbackKey: operationKey, request,
        replay: response => this.recover(tx, actor, { ...request, phase }, response, requestFingerprint(request)),
        run: async () => {
          await tx.$executeRaw(sql`SAVEPOINT rental_delivery_appointment`);
          try {
            const now = await dispatchClock(tx);
            let stored: Stored;
            if (phase === "prepare") {
              const changeId = `change_${requestFingerprint([actor.tenantId, actor.workspaceId, actor.audience, actor.userId, request.operationId]).slice(0, 32)}`;
              stored = { actorId: actor.userId, audience: actor.audience, request,
                ...await this.plan(tx, actor, request as DispatchAppointmentPreparation, now, changeId) };
            } else {
              const input = request as DispatchAppointmentConfirmation;
              const prepared = await this.stored(tx, actor, { orderId: input.orderId, operationId: input.preparedOperationId, phase: "prepare" });
              if (prepared?.receipt.status !== "prepared" || !prepared.plan || prepared.plan.hash !== input.previewHash
                || Date.parse(prepared.plan.expiresAt) <= Date.parse(now))
                throw new ConflictException("原准备不存在、已失效或客户确认依据不符，请重新准备");
              const current = await this.plan(tx, actor, prepared.request as DispatchAppointmentPreparation, now, prepared.plan.changeId);
              if (current.plan.hash !== prepared.plan.hash) throw new ConflictException("原单、地点、服务或库存依据已变化，请重新准备并确认");
              const appliedAt = await dispatchClock(tx);
              const result = await this.services.primary!.core.applyOrderDeliveryAppointment(actor.tenantId, input.orderId,
                prepared.plan, input, actor.userId, tx, appliedAt);
              stored = { actorId: actor.userId, audience: actor.audience, request, plan: prepared.plan, result, receipt: { status: "committed",
                orderId: input.orderId, operationId: input.operationId, changeId: result.change.id, updatedAt: result.order.updatedAt } };
            }
            await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_delivery_appointment`);
            return stored;
          } catch (error) {
            if (!(error instanceof BadRequestException || error instanceof ConflictException || error instanceof NotFoundException)) throw error;
            await tx.$executeRaw(sql`ROLLBACK TO SAVEPOINT rental_delivery_appointment`);
            await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_delivery_appointment`);
            actor.current();
            return { actorId: actor.userId, audience: actor.audience, request, receipt: { status: "rejected", phase, orderId: request.orderId,
              operationId: request.operationId, message: error.message } };
          }
        }
      }, tx);
      return result.receipt;
    }, "write");
  }

  prepare(input: DispatchAppointmentPreparation): Promise<DispatchAppointmentReceipt> {
    return this.execute("prepare", parse(dispatchAppointmentPreparation, input));
  }
  confirm(input: DispatchAppointmentConfirmation): Promise<DispatchAppointmentReceipt> {
    return this.execute("apply", parse(dispatchAppointmentConfirmation, input));
  }
  original(input: DispatchAppointmentOriginal): Promise<DispatchAppointmentReceipt> {
    const request = parse(dispatchAppointmentOriginal, input);
    return this.run(DISPATCH_VIEW, async (tx, actor) => (await this.stored(tx, actor, request))?.receipt ?? { status: "unknown" }, "original");
  }
}
