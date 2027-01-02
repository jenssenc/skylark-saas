/** 原操作账内关联安排或验收。业务拒绝先撤回局部变更再留据，连接/提交不明时只查原键。 */
import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import { assetProfileId } from "./asset-operating-profile";
import { requestFingerprint } from "./postgres-idempotency";
import { lockActiveCategoryBinding } from "./postgres-category-write";
import { preventiveExecutionRecord, type PreventiveExecution, type PreventiveExecutionReceipt } from "./preventive-execution";
import { arrangeTasks, automaticSource, readPreventiveWork, recordPreventiveActions, type PreventiveTask } from "./postgres-preventive-work";
import { automaticOperation } from "./postgres-preventive-plans";
import { changeLotHold, preventiveExecutionAction as action, type LotMove } from "./postgres-preventive-lot";
import { RENTAL_DUE_JOB_OPERATOR } from "./postgres-due-jobs";
import type { PreventiveVersion } from "./preventive-maintenance";
import { reviewTasks } from "./postgres-preventive-review";
import { preventiveAccess, type PreventiveActor, type PreventiveServices } from "./preventive-maintenance-access";

type Tx = Prisma.TransactionClient;
const keyOf = (actor: Pick<PreventiveActor, "audience" | "actorId">, operationId: string) =>
  requestFingerprint([actor.audience, actor.actorId, operationId]);
const automaticKey = (operationId: string) => keyOf({ audience: "scan_preventive", actorId: RENTAL_DUE_JOB_OPERATOR }, operationId);
const automaticPattern = /^pm_auto_([0-9a-f]{64})$/u;
export function automaticRequest(version: PreventiveVersion, assetId: string, cycleId: string): PreventiveExecution {
  return { action: "arrange", operationId: automaticOperation(cycleId), confirmed: true, reason: "按已启用的到期项目自动安排养护",
    assetId, assigneeId: version.plan.assigneeId, control: null,
    cycles: [{ cycleId, planId: version.planId, planRevision: version.revision, expectedRevision: 0 }] };
}

/** 已有收据（包括拒绝、待核）不再触发。原动作账仍在实际写入事务中复验键和请求。 */
export async function unattemptedCycles(tx: Tx, actor: PreventiveActor, ids: string[], take: number) {
  const selected: string[] = [];
  for (let start = 0; start < ids.length && selected.length < take; start += 1000) {
    const keys = new Map(ids.slice(start, start + 1000).map(id => [automaticKey(automaticOperation(id)), id]));
    const existing = await tx.rentalOrderIdempotencyRecord.findMany({ where: { tenantId: actor.tenantId,
      workspaceId: actor.workspaceId, action, idempotencyKey: { in: [...keys.keys()] } }, select: { idempotencyKey: true } });
    for (const row of existing) keys.delete(row.idempotencyKey);
    selected.push(...[...keys.values()].slice(0, take - selected.length));
  }
  return selected;
}
const record = z.object({ locationId: assetProfileId, assetId: assetProfileId.nullable(), lotId: z.string().uuid().optional(),
  lotMove: z.unknown().optional(),
  originalWorkId: assetProfileId.nullable(), receipt: preventiveExecutionRecord }).strict();
type RecordValue = z.infer<typeof record>;

async function subject(tx: Tx, actor: PreventiveActor, services: PreventiveServices,
  assetId: string | null, originalWorkId: string | null, lotId?: string) {
  const { tenantId, workspaceId } = actor;
  const sources = services.foundation.coreFacts.preventiveSources(tx, tenantId, workspaceId);
  if (originalWorkId) {
    const work = await tx.rentalWorkOrder.findFirst({ where: { tenantId, workspaceId, id: originalWorkId,
      AND: [sources.workWhere()] }, select: { assetId: true, locationId: true } });
    if (!work || assetId && assetId !== work.assetId) throw new ForbiddenException("原养护工单不在当前范围");
    actor.site(work.locationId);
    if (!work.assetId) {
      const links = await tx.$queryRaw<{ targetId: string }[]>(sql`SELECT c."targetId" FROM rental_preventive_actions a
        JOIN rental_preventive_cycles c USING ("tenantId","workspaceId","cycleId")
        WHERE a."tenantId"=${tenantId} AND a."workspaceId"=${workspaceId} AND a."workOrderId"=${originalWorkId}
          AND a.action='arrange' AND c.kind='lot' AND c."locationId"=${work.locationId} LIMIT 2`);
      if (links.length !== 1 || lotId && links[0].targetId !== lotId) throw new ForbiddenException("无法核对原养护批次");
      lotId = links[0].targetId;
    }
    assetId = work.assetId;
  }
  if (lotId && !assetId) {
    const lot = await sources.lot(lotId);
    await preventiveAccess(services, tx, actor, { locationId: lot.locationId, target: { kind: "lot", lotId,
      revision: lot.revision, quantity: lot.quantity, unit: lot.unit } }, true);
    return { assetId: null, lotId, locationId: lot.locationId, originalWorkId };
  }
  if (!assetId) throw new ForbiddenException("缺少养护原实物依据");
  const asset = await tx.rentalAsset.findFirst({ where: { tenantId, workspaceId, id: assetId,
    AND: [await sources.assetWhere(assetId)] }, select: { id: true, locationId: true } });
  if (!asset) throw new ForbiddenException("养护资产不在当前范围");
  actor.site(asset.locationId);
  return { assetId: asset.id, locationId: asset.locationId, originalWorkId };
}

async function recover(tx: Tx, actor: PreventiveActor, services: PreventiveServices, operationId: string, value: unknown,
  recordedBy = actor.actorId) {
  const saved = record.safeParse(value).data;
  if (!saved || saved.receipt.operationId !== operationId) return;
  const { receipt, assetId, lotId, locationId, originalWorkId } = saved;
  if (!!assetId === !!lotId) return;
  actor.site(locationId);
  await subject(tx, actor, services, assetId, originalWorkId, lotId);
  if (receipt.status === "rejected") return saved;
  const { work, tasks, view } = await readPreventiveWork(tx, actor, services, receipt.workOrderId);
  if (work.assetId !== assetId || work.locationId !== locationId || originalWorkId && originalWorkId !== work.id) return;
  if (!isDeepStrictEqual(receipt.deferral, receipt.action === "arrange" ? view.deferral : undefined)) return;
  if (lotId) {
    const [task] = tasks, [cycle] = receipt.cycles;
    if (tasks.length !== 1 || receipt.cycles.length !== 1 || task.targetId !== lotId || task.cycleId !== cycle.cycleId
      || receipt.lotProgress?.lotId !== lotId || receipt.controlId !== null) return;
    const move = task.lotMoves?.get(cycle.revision);
    if (!isDeepStrictEqual(move, saved.lotMove)) return;
    if (receipt.acceptedNow !== undefined && receipt.acceptedNow !== move?.event.result?.quantity) return;
    if (move) {
      if (move.event.workOrderId !== work.id || move.event.recordedBy !== recordedBy || move.event.operationId !== operationId
        || (receipt.action === "review") !== !!move.event.result || !isDeepStrictEqual(move.progress, receipt.lotProgress)) return;
      // 旧收据按原修订关联的实际放行量回显。后续重排或整批办结不会改变当次结果。
      if (move.event.result?.quantity) receipt.acceptedNow = move.event.result.quantity;
      if (move.event.result && move.progress.remainingQuantity) return saved;
    } else {
      // 返工或取消后重排不发生库存变动，回执仍须与该次动作之前最后一笔已核余额完全一致。
      let prior;
      for (const entry of task.lotMoves!.values()) {
        if (entry.event.revision >= cycle.revision) break;
        prior = entry.progress;
      }
      if (!isDeepStrictEqual(prior, receipt.lotProgress)) return;
    }
  } else if (receipt.lotProgress || receipt.acceptedNow !== undefined || saved.lotMove) return;
  const events = await tx.$queryRaw<{ cycleId: string; revision: number; controlId: string | null; action: string;
    body: unknown; digest: string }[]>(sql`SELECT "cycleId",revision,"controlId",action,body,digest FROM rental_preventive_actions
      WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND "workOrderId"=${work.id}
      AND "recordedBy"=${recordedBy} AND "operationId"=${operationId} LIMIT 33`);
  const expected = new Map(receipt.cycles.map(row => [row.cycleId, row.revision]));
  if (events.length !== receipt.cycles.length || events.length !== expected.size) return;
  for (const event of events) {
    if (event.revision !== expected.get(event.cycleId) || event.controlId !== receipt.controlId
      || (event.action === "arrange") !== (receipt.action === "arrange") || requestFingerprint(event.body) !== event.digest
      || !tasks.some(task => task.cycleId === event.cycleId)) return;
    expected.delete(event.cycleId);
  }
  return saved;
}

export async function originalExecution(tx: Tx, actor: PreventiveActor, services: PreventiveServices,
  operationId: string): Promise<PreventiveExecutionReceipt> {
  const row = await services.foundation.receipts.find(actor.tenantId, action, keyOf(actor, operationId), tx);
  // 保留原个人操作号。作业回读须同时证明旧周期、当次发布规则和请求摘要，仍用查询人的当前对象权限。
  const cycleId = automaticPattern.exec(operationId)?.[1];
  if (!row && cycleId) {
    const job = await services.foundation.receipts.find(actor.tenantId, action, automaticKey(operationId), tx);
    if (job?.status !== "succeeded" || job.orderId !== null) return { status: "unknown" };
    const task = await automaticSource(tx, actor, services, cycleId);
    if (!task.project.automaticWorkOrder || task.observation.automaticOperationId !== operationId
      || job.requestHash !== requestFingerprint(automaticRequest(task.version, task.targetId, cycleId))) return { status: "unknown" };
    const saved = await recover(tx, actor, services, operationId, job.response, RENTAL_DUE_JOB_OPERATOR);
    if (!saved || saved.assetId !== task.targetId || saved.locationId !== task.locationId || saved.receipt.action !== "arrange"
      || saved.receipt.status === "committed" && (saved.receipt.cycles.length !== 1 || saved.receipt.cycles[0].cycleId !== cycleId))
      return { status: "unknown" };
    return saved.receipt;
  }
  if (row?.status !== "succeeded" || row.orderId !== null) return { status: "unknown" };
  return (await recover(tx, actor, services, operationId, row.response))?.receipt ?? { status: "unknown" };
}

export async function executePreventive(tx: Tx, actor: PreventiveActor, services: PreventiveServices, request: PreventiveExecution,
  clock: () => Promise<string>, verifyDue: (tasks: PreventiveTask[]) => Promise<void>): Promise<PreventiveExecutionReceipt> {
  const { operationId, reason } = request;
  const key = keyOf(actor, operationId);
  const { result } = await services.foundation.idempotent.executeInTransaction<RecordValue>({
    tenantId: actor.tenantId, action, request, key, fallbackKey: key,
    replay: response => recover(tx, actor, services, operationId, response),
    run: async () => {
      if (actor.audience !== "scan_preventive" && automaticPattern.test(operationId))
        throw new BadRequestException("自动养护原号仅用于查询该周期结果");
      const origin = await subject(tx, actor, services, "assetId" in request ? request.assetId : null,
        request.action === "review" ? request.workOrderId : null, "lot" in request ? request.lot.lotId : undefined);
      await tx.$executeRaw(sql`SAVEPOINT rental_preventive_execution`);
      try {
        let outcome, lotMove: LotMove | undefined;
        if (request.action === "arrange") {
          const { binding } = await lockActiveCategoryBinding(tx, actor.tenantId, actor.workspaceId);
          const { tasks, workOrderId, controlId, deferral } = await arrangeTasks(tx, actor, services, request, async rows => {
            if (rows.some(({ version }) => version.basis.categoryVersionId !== binding.categoryVersionId
              || version.basis.adoptionRevision !== binding.adoptionRevision)) throw new ConflictException("养护空间的采用版本已变化");
            await verifyDue(rows);
          });
          const recordedAt = await clock();
          const cycles = tasks.map(task => ({ cycleId: task.cycleId, revision: (task.eventRevision ?? 0) + 1 }));
          const events = cycles.map(cycle => ({ ...cycle, operationId, workOrderId, controlId,
            recordedAt, recordedBy: actor.actorId, result: null, baseline: null, reason, submissionHash: null, submittedAt: null, files: [] }));
          outcome = { workOrderId, controlId, cycles, ...(deferral && { deferral }) };
          if ("lot" in request) {
            const { progress, move } = await changeLotHold(tx, actor, request.lot, tasks[0].observation, events[0], key, tasks[0].lotProgress);
            outcome = { ...outcome, lotProgress: progress };
            lotMove = move;
          }
          // 先对账已经办结安排的原周期，新安排与其库存流水在本事务一起生效。
          await recordPreventiveActions(tx, actor, events);
        } else {
          const review = await reviewTasks(tx, actor, services, request, await clock(), key);
          outcome = review.outcome;
          lotMove = review.move;
        }
        const acceptedNow = lotMove?.event.result?.quantity;
        const receipt = preventiveExecutionRecord.parse({ ...outcome, ...(acceptedNow !== undefined && { acceptedNow }),
          status: "committed", operationId, action: request.action });
        await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_preventive_execution`);
        return { ...origin, receipt, ...(lotMove && { lotMove }) };
      } catch (error) {
        if (!(error instanceof ConflictException || error instanceof BadRequestException)) throw error;
        await tx.$executeRaw(sql`ROLLBACK TO SAVEPOINT rental_preventive_execution`);
        await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_preventive_execution`);
        return { ...origin, receipt: { status: "rejected", action: request.action, operationId, message: error.message } };
      }
    }
  }, tx);
  return result.receipt;
}
