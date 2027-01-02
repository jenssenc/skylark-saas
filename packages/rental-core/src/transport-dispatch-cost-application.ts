/** 费用办理复用调度事务与原幂等收据。响应未知只查本人原号，不重复登记或声称已付款。 */
import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { ACQUISITION_COST_VIEW } from "./acquisition-cost-basis";
import { requestFingerprint } from "./postgres-idempotency";
import { dispatchClock } from "./postgres-dispatch-storage";
import { readDispatchCostBasis, verifyDispatchCostTaskAccess } from "./postgres-dispatch-cost-basis";
import { commandDispatchCost, decodeDispatchCostEvent, dispatchCostAuthority, dispatchCostPage,
  dispatchCostView, readDispatchCost, verifyDispatchCostAccess } from "./postgres-dispatch-costs";
import { dispatchCostCommand, dispatchCostList, dispatchCostOriginal, dispatchCostTask, dispatchCostPermission,
  type DispatchCostCommand, type DispatchCostList, type DispatchCostOriginal, type DispatchCostReceipt, type DispatchCostTask } from "./transport-dispatch-costs";
import type { DispatchActor, DispatchServices, DispatchTx } from "./transport-dispatch-access";

type Runner = <T>(permission: string, work: (tx: DispatchTx, actor: DispatchActor) => Promise<T>,
  mode?: "read" | "original" | "write") => Promise<T>;
const action = "rental.transport.cost";
type Stored = { actorId: string; request: DispatchCostCommand; receipt: Exclude<DispatchCostReceipt, { status: "unknown" }> };
const key = (actor: DispatchActor, operationId: string) => requestFingerprint([actor.workspaceId, actor.audience, actor.userId, operationId]);
const parse = <T extends z.ZodTypeAny>(schema: T, input: unknown): z.output<T> => {
  const result = schema.safeParse(input);
  if (!result.success) throw new BadRequestException("请核对运输原件、费用凭证、服务期间、修订及原操作号");
  return result.data;
};
export class TransportDispatchCostApplication {
  constructor(private readonly services: DispatchServices, private readonly run: Runner) {}

  basis(input: DispatchCostTask) {
    const task = parse(dispatchCostTask, input);
    return this.run(ACQUISITION_COST_VIEW, async (tx, actor) => {
      dispatchCostAuthority(actor);
      return readDispatchCostBasis(tx, actor, this.services, task);
    });
  }
  list(input: DispatchCostList) {
    const query = parse(dispatchCostList, input);
    return this.run(ACQUISITION_COST_VIEW, (tx, actor) => dispatchCostPage(tx, actor, this.services, query));
  }
  detail(id: string) {
    const value = parse(z.string().uuid(), id);
    return this.run(ACQUISITION_COST_VIEW, (tx, actor) => dispatchCostView(tx, actor, this.services, value), "original");
  }
  private async recover(tx: DispatchTx, actor: DispatchActor, input: DispatchCostOriginal, value: unknown, hash: string): Promise<Stored | undefined> {
    if (!value || typeof value !== "object") return;
    const stored = value as Stored;
    const request = dispatchCostCommand.safeParse(stored.request).data;
    const receipt = stored.receipt;
    if (!request || stored.actorId !== actor.userId || request.id !== input.id || request.operationId !== input.operationId
      || requestFingerprint(request) !== hash || !receipt || receipt.id !== input.id
      || receipt.operationId !== input.operationId || receipt.action !== request.action) return;
    dispatchCostAuthority(actor);
    if (receipt.status === "committed") {
      const current = await readDispatchCost(tx, actor, input.id);
      if (!current || !Number.isSafeInteger(receipt.revision) || receipt.revision !== request.expectedRevision + 1
        || current.revision < receipt.revision) return;
      const [row] = await tx.$queryRaw<Array<{ id: string; revision: number; recordedAt: Date; body: unknown; digest: string }>>(sql`
        SELECT id,revision,"recordedAt",body,digest FROM rental_dispatch_cost_events
        WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND id=${input.id} AND revision=${receipt.revision}`);
      if (!row) return;
      const event = decodeDispatchCostEvent(actor, row);
      if (event.operationId !== request.operationId || event.action !== request.action || event.after.recordedBy !== actor.userId
        || event.after.source.hash !== request.basisHash || requestFingerprint(event.after.source.task) !== requestFingerprint(request.task)) return;
      await verifyDispatchCostAccess(tx, actor, this.services, event.after);
    } else if (receipt.status === "rejected" && receipt.expectedRevision === request.expectedRevision && typeof receipt.message === "string") {
      await verifyDispatchCostTaskAccess(tx, actor, this.services, request.task);
      await readDispatchCost(tx, actor, input.id);
    } else return;
    return stored;
  }
  original(input: DispatchCostOriginal): Promise<DispatchCostReceipt> {
    const query = parse(dispatchCostOriginal, input);
    return this.run(ACQUISITION_COST_VIEW, async (tx, actor) => {
      dispatchCostAuthority(actor);
      const value = await this.services.foundation.receipts.find(actor.tenantId, action, key(actor, query.operationId), tx);
      if (value?.status !== "succeeded" || value.orderId !== null) return { status: "unknown" as const };
      return (await this.recover(tx, actor, query, value.response, value.requestHash))?.receipt ?? { status: "unknown" as const };
    }, "original");
  }
  command(input: DispatchCostCommand): Promise<DispatchCostReceipt> {
    const request = parse(dispatchCostCommand, input);
    return this.run(dispatchCostPermission(request.action), async (tx, actor) => {
      dispatchCostAuthority(actor, request);
      const operationKey = key(actor, request.operationId);
      const { result } = await this.services.foundation.idempotent.executeInTransaction<Stored>({
        tenantId: actor.tenantId, action, key: operationKey, fallbackKey: operationKey, request,
        replay: value => this.recover(tx, actor, request, value, requestFingerprint(request)),
        run: async () => {
          await tx.$executeRaw(sql`SAVEPOINT rental_dispatch_cost`);
          try {
            const record = await commandDispatchCost(tx, actor, this.services, request, await dispatchClock(tx));
            await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_dispatch_cost`);
            return { actorId: actor.userId, request, receipt: { status: "committed", id: request.id,
              operationId: request.operationId, action: request.action, revision: record.revision } };
          } catch (error) {
            if (!(error instanceof BadRequestException || error instanceof ConflictException || error instanceof NotFoundException)) throw error;
            await tx.$executeRaw(sql`ROLLBACK TO SAVEPOINT rental_dispatch_cost`);
            await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_dispatch_cost`);
            actor.current();
            return { actorId: actor.userId, request, receipt: { status: "rejected", id: request.id,
              operationId: request.operationId, action: request.action, expectedRevision: request.expectedRevision, message: error.message } };
          }
        }
      }, tx);
      return result.receipt;
    }, "write");
  }
}
