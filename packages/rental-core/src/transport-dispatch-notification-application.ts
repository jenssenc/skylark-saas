/** 明确确认的异常通知与本人原号收据同事务提交。回读只核原账，不触发发送。 */
import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { requestFingerprint } from "./postgres-idempotency";
import { DISPATCH_MANAGE, DISPATCH_VIEW } from "./transport-dispatch";
import { readDispatchRoute } from "./postgres-dispatch-storage";
import { dispatchNotificationAuthority, findDispatchNotification, observeDispatchNotification,
  queueDispatchNotification, type DispatchNotificationLogRow } from "./postgres-dispatch-notifications";
import { verifyDispatchNotificationDelivery } from "./postgres-dispatch-notification-delivery";
import { DISPATCH_NOTIFICATION_ACTION, dispatchNotificationOperationKey } from "./postgres-dispatch-notification-source";
import { dispatchNotificationOriginal, dispatchNotificationSend,
  type DispatchNotificationOriginal, type DispatchNotificationReceipt, type DispatchNotificationSend } from "./transport-dispatch-notifications";
import type { DispatchActor, DispatchServices, DispatchTx } from "./transport-dispatch-access";

type Runner = <T>(permission: string, work: (tx: DispatchTx, actor: DispatchActor) => Promise<T>,
  mode?: "read" | "original" | "write") => Promise<T>;
type Stored = { actorId: string; audience: DispatchActor["audience"]; request: DispatchNotificationSend;
  receipt: Exclude<DispatchNotificationReceipt, { status: "unknown" }> };
const action = DISPATCH_NOTIFICATION_ACTION;
// 从当前已核请求投影旧拒绝和新拒绝，避免披露模板变量，也不改写原收据及其摘要。
function publicReceipt({ request, receipt }: Stored): DispatchNotificationReceipt {
  if (receipt.status === "queued") return receipt;
  const { routeId, revision, stop, incidentRevision, incidentOperationId } = request;
  return { status: "rejected", operationId: receipt.operationId, message: receipt.message,
    source: { routeId, revision, stop, incidentRevision, incidentOperationId } };
}
const key = (actor: DispatchActor, operationId: string) => dispatchNotificationOperationKey(actor, actor.userId, operationId);
const parse = <T extends z.ZodTypeAny>(schema: T, input: unknown): z.output<T> => {
  const result = schema.safeParse(input);
  if (!result.success) throw new BadRequestException("请核对原异常、路线修订、站点、原通知模板与明确确认及原操作号");
  return result.data;
};

export class TransportDispatchNotificationApplication {
  constructor(private readonly services: DispatchServices, private readonly run: Runner) {}

  private async recover(tx: DispatchTx, actor: DispatchActor, operationId: string, value: unknown, hash: string): Promise<Stored | undefined> {
    if (!value || typeof value !== "object") return;
    const stored = value as Stored, request = dispatchNotificationSend.safeParse(stored.request).data;
    if (!request || stored.actorId !== actor.userId || stored.audience !== actor.audience || request.operationId !== operationId
      || requestFingerprint(request) !== hash || !stored.receipt || stored.receipt.operationId !== operationId) return;
    dispatchNotificationAuthority(actor);
    if (stored.receipt.status === "rejected") {
      // 原拒绝可能就是异常或站点不存在。原号只复验路线可见性，不重跑当时未满足的办理条件。
      if (!await readDispatchRoute(tx, actor, request.routeId)) throw new NotFoundException("当前范围未找到原路线");
      return typeof stored.receipt.message === "string" ? stored : undefined;
    }
    if (stored.receipt.status !== "queued") return;
    const original = stored.receipt.observation?.reference;
    if (!original || original.operationId !== operationId) return;
    const binding = await findDispatchNotification(tx, actor, { notificationId: original.notificationId });
    if (!binding || binding.actorId !== actor.userId || binding.audience !== actor.audience || binding.operationId !== operationId
      || binding.routeId !== request.routeId || binding.revision !== request.revision || binding.stop !== request.stop
      || binding.incidentRevision !== request.incidentRevision || binding.incidentOperationId !== request.incidentOperationId) return;
    const observation = await observeDispatchNotification(tx, actor, binding);
    if (requestFingerprint(original) !== requestFingerprint(observation.reference)) return;
    return { ...stored, receipt: { status: "queued", operationId, observation } };
  }

  original(input: DispatchNotificationOriginal): Promise<DispatchNotificationReceipt> {
    const query = parse(dispatchNotificationOriginal, input);
    return this.run(DISPATCH_VIEW, async (tx, actor) => {
      dispatchNotificationAuthority(actor);
      const saved = await this.services.foundation.receipts.find(actor.tenantId, action, key(actor, query.operationId), tx);
      if (saved?.status !== "succeeded" || saved.orderId !== null) return { status: "unknown" as const };
      const original = await this.recover(tx, actor, query.operationId, saved.response, saved.requestHash);
      return original ? publicReceipt(original) : { status: "unknown" as const };
    }, "original");
  }

  send(input: DispatchNotificationSend): Promise<DispatchNotificationReceipt> {
    const request = parse(dispatchNotificationSend, input);
    return this.run(DISPATCH_MANAGE, async (tx, actor) => {
      dispatchNotificationAuthority(actor, true);
      const operationKey = key(actor, request.operationId);
      const { result } = await this.services.foundation.idempotent.executeInTransaction<Stored>({
        tenantId: actor.tenantId, action, key: operationKey, fallbackKey: operationKey, request,
        replay: value => this.recover(tx, actor, request.operationId, value, requestFingerprint(request)),
        run: async () => {
          await tx.$executeRaw(sql`SAVEPOINT rental_dispatch_notice`);
          try {
            const observation = await queueDispatchNotification(tx, actor, this.services, request);
            await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_dispatch_notice`);
            return { actorId: actor.userId, audience: actor.audience, request,
              receipt: { status: "queued", operationId: request.operationId, observation } };
          } catch (error) {
            if (!(error instanceof BadRequestException || error instanceof ConflictException || error instanceof NotFoundException)) throw error;
            await tx.$executeRaw(sql`ROLLBACK TO SAVEPOINT rental_dispatch_notice`);
            await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_dispatch_notice`);
            actor.current();
            return { actorId: actor.userId, audience: actor.audience, request,
              receipt: { status: "rejected", operationId: request.operationId, message: error.message } };
          }
        }
      }, tx);
      return publicReceipt(result);
    }, "write");
  }

  /** 由原通知认领事务装配，不能由 HTTP 参数代替。未装配时原发送链拒绝派发。 */
  beforeDispatch(tx: DispatchTx, log: DispatchNotificationLogRow, recipient?: string) {
    return verifyDispatchNotificationDelivery(tx, this.services, log, recipient);
  }
}
