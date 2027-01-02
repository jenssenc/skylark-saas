/** 周期待办不可代替工单。只把同一地点、同一实物、同种作业的逐项目来源交给原事务。 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { requestFingerprint } from "./postgres-idempotency";
import { checkCommercialDeferral, frozenDeferral, readPreventiveControl } from "./postgres-preventive-deferral";
import { assertAssetsNotExited } from "./postgres-asset-exit-facts";
import { lotProgress, lotTrails, type LotMove } from "./postgres-preventive-lot";
import { authorizedPlan, lostPlan, planVersions } from "./postgres-preventive-plans";
import { assertPreventiveInspectionAccess, preventiveAccess, type PreventiveActor, type PreventiveServices } from "./preventive-maintenance-access";
import type { PreventiveBaseline, PreventiveDue, PreventivePlan, PreventiveProject, PreventiveVersion } from "./preventive-maintenance";
import type { PreventiveDeferral, PreventiveExecution, PreventiveResult, PreventiveWorkView } from "./preventive-execution";

type Tx = Prisma.TransactionClient;
type Arrange = Extract<PreventiveExecution, { action: "arrange" }>;
export type PreventiveAction = { cycleId: string; revision: number; operationId: string; workOrderId: string; controlId: string | null;
  recordedAt: string; recordedBy: string; result: PreventiveResult | null; baseline: PreventiveBaseline | null;
  reason: string; submissionHash: string | null; submittedAt: string | null;
  files: { id: string; checksum: string; uploadedBy: string; uploadScene: string }[] };
interface Cycle {
  planId: string; planRevision: number; projectId: string; cycleId: string; targetId: string; locationId: string; generation: number;
  kind: "asset" | "lot"; observation: PreventiveDue; digest: string; event: PreventiveAction | null; eventHash: string | null; eventRevision: number | null;
  lotMoves?: Map<number, LotMove>; lotProgress?: PreventiveDue["lotProgress"];
  workOrderId: string | null; controlId: string | null; action: string | null;
}
export interface PreventiveTask extends Cycle { project: PreventiveProject; version: PreventiveVersion }

async function loadCycles(tx: Tx, actor: PreventiveActor, query: { ids: string[]; readOnly?: boolean } | { workOrderId: string; allowOrdinary?: boolean }) {
  const { tenantId, workspaceId } = actor;
  const forWork = "workOrderId" in query;
  const rows = await tx.$queryRaw<Cycle[]>(sql`SELECT c."planId",c."planRevision",c."projectId",c."cycleId",c."targetId",
      c.kind,c."locationId",c.generation,c.observation,c.digest,a.body AS event,a.digest AS "eventHash",a.revision AS "eventRevision",
      a.action,a."workOrderId",a."controlId"
    FROM rental_preventive_cycles c LEFT JOIN LATERAL (
      SELECT * FROM rental_preventive_actions e WHERE e."tenantId"=c."tenantId" AND e."workspaceId"=c."workspaceId"
        AND e."cycleId"=c."cycleId" ${forWork ? sql`AND e."workOrderId"=${query.workOrderId}` : sql``}
        ORDER BY e.revision DESC LIMIT 1
    ) a ON true WHERE c."tenantId"=${tenantId} AND c."workspaceId"=${workspaceId}
      AND c."cycleId" IN (${forWork ? sql`SELECT "cycleId" FROM rental_preventive_actions WHERE "tenantId"=${tenantId}
        AND "workspaceId"=${workspaceId} AND "workOrderId"=${query.workOrderId}` : join(query.ids)})
    ORDER BY c."cycleId" LIMIT 33 ${forWork || query.readOnly ? sql`` : sql`FOR UPDATE OF c`}`);
  if (!rows.length && forWork && query.allowOrdinary) return rows;
  if (!rows.length || rows.length > 32 || !forWork && rows.length !== query.ids.length) throw lostPlan();
  for (const row of rows) {
    actor.site(row.locationId);
    const { observation, event } = row;
    if (!observation?.target || requestFingerprint(observation) !== row.digest || observation.generation !== row.generation
      || !["due", "overdue"].includes(observation.phase) || !observation.baseline
      || observation.target.kind !== row.kind || observation.target.id !== row.targetId || observation.target.locationId !== row.locationId
      || row.kind === "asset" && observation.target.quantity !== 1 || row.kind === "lot" && (rows.length !== 1 || row.controlId !== null)
      || observation.projectId !== row.projectId || observation.cycleId !== row.cycleId
      || row.cycleId !== requestFingerprint([tenantId, workspaceId, row.planId, row.projectId, row.kind, row.targetId, row.generation])
      || event && (requestFingerprint(event) !== row.eventHash || event.cycleId !== row.cycleId || event.revision !== row.eventRevision
        || event.workOrderId !== row.workOrderId || event.controlId !== row.controlId || (event.result?.decision ?? "arrange") !== row.action)
      || !event && row.eventRevision !== null) throw new ServiceUnavailableException("养护待办的对象、进度或原依据不一致");
  }
  const row = rows[0];
  if (row.kind === "lot") {
    const trail = (await lotTrails(tx, actor, [row.cycleId])).get(row.cycleId);
    if (!!row.event !== !!trail) throw lostPlan();
    if (trail) {
      row.lotMoves = trail.moves;
      // 历史工单只看到取消时已办的份额。重排仍属于原周期，不能重占已经隔离的余量。
      let progress = lotProgress(row.observation);
      for (const { event, progress: current } of trail.moves.values()) {
        if (event.revision <= row.eventRevision!) progress = current;
        if (event.workOrderId !== row.workOrderId || event.revision <= row.eventRevision!) continue;
        if (!current.remainingQuantity) throw lostPlan();
        row.event = event;
        row.eventRevision = event.revision;
        row.action = "partial";
        progress = current;
      }
      if ((row.action === "passed") !== (progress.remainingQuantity === 0)) throw lostPlan();
      row.lotProgress = progress;
    }
  }
  return rows;
}

async function resolveProjects(tx: Tx, actor: PreventiveActor, services: PreventiveServices, rows: Cycle[], arranging?: Arrange) {
  const versions = new Map<string, PreventiveVersion>();
  const activePlans = new Map<string, PreventivePlan>();
  const tasks: PreventiveTask[] = [];
  for (const row of rows) {
    const key = row.planId + ":" + row.planRevision;
    let version = versions.get(key);
    if (!version) {
      const stored = await planVersions(tx, actor, row.planId, row.planRevision);
      if (!stored || stored.latest.action !== "activate" || stored.latest.plan.locationId !== row.locationId) throw lostPlan();
      version = stored.latest;
      await authorizedPlan(tx, services, actor, version.plan);
      if (arranging && !activePlans.has(row.planId)) {
        const current = await planVersions(tx, actor, row.planId);
        if (!current?.active) throw new ConflictException("已停用的计划不能新增工单");
        activePlans.set(row.planId, current.active.plan);
      }
      versions.set(key, version);
    }
    const project = version.plan.projects.find(item => item.id === row.projectId);
    const target = version.plan.target;
    if (!project || row.kind === "lot" && (target.kind !== "lot" || target.lotId !== row.targetId
      || target.unit !== row.observation.target.unit || target.quantity !== row.observation.target.quantity)
      || row.kind === "asset" && target.kind === "lot") throw lostPlan();
    if (arranging?.control?.startAt) {
      // 当前授权可以收紧。新版本不能给原本无依据的旧待办补发延期许可。
      const current = activePlans.get(row.planId)?.projects.find(item => item.id === row.projectId);
      if (arranging.control.emergency || project.mandatory || current?.mandatory)
        throw new BadRequestException("紧急管控或已到期的强制项目须立即办理");
      if (!current || current.workType !== project.workType || !isDeepStrictEqual(current.commercialDeferral, project.commercialDeferral))
        throw new ConflictException("项目或商业延期政策已变化，请核对当前生效计划");
    }
    tasks.push({ ...row, project, version });
  }
  return tasks;
}

export async function automaticSource(tx: Tx, actor: PreventiveActor, services: PreventiveServices, cycleId: string) {
  const rows = await loadCycles(tx, actor, { ids: [cycleId], readOnly: true });
  const [task] = await resolveProjects(tx, actor, services, rows);
  return task;
}

export function verifyPendingTask(task: PreventiveTask, due?: PreventiveDue) {
  if (!due || due.cycleId !== task.cycleId || due.pendingRevision !== task.planRevision || !["due", "overdue"].includes(due.phase)
    || due.target.itemGroupId !== task.observation.target.itemGroupId || due.target.unit !== task.observation.target.unit
    || task.kind === "lot" && !isDeepStrictEqual(due.lotProgress, task.lotProgress ?? lotProgress(task.observation))
    || !isDeepStrictEqual(due.baseline, task.observation.baseline)) throw lostPlan();
}

// 合并安排只重读选中实物的历史，保留待办创建时的项目与采用版本。
export function taskPlan(version: PreventiveVersion, assetId: string): PreventivePlan {
  if (version.plan.target.kind === "lot") return version.plan;
  return { ...version.plan, target: { kind: "asset", assetId },
    baselines: version.plan.baselines.filter(row => row.targetId === assetId) };
}

export async function arrangeTasks(tx: Tx, actor: PreventiveActor, services: PreventiveServices, input: Arrange,
  verifyDue: (tasks: PreventiveTask[]) => Promise<void>): Promise<{
    tasks: PreventiveTask[]; workOrderId: string; controlId: string | null; deferral?: PreventiveDeferral;
  }> {
  if (!actor.allowed("rental-core:maintenance:manage")) throw new ForbiddenException("养护安排须有原工单处理权限");
  if (input.control?.startAt && !input.control.emergency && !actor.allowed("rental-core:asset:control:manage"))
    throw new ForbiddenException("商业延期须有原人工管控处理权限");
  const selected = new Map(input.cycles.map(row => [row.cycleId, row]));
  if (selected.size !== input.cycles.length) throw new BadRequestException("养护周期不可重复安排");
  const rows = await loadCycles(tx, actor, { ids: [...selected.keys()] });
  const tasks = await resolveProjects(tx, actor, services, rows, input);
  const { locationId, project, observation } = tasks[0];
  const { operationId, reason, control } = input, { tenantId, workspaceId } = actor;
  const target = "lot" in input ? input.lot : { kind: "asset" as const, assetId: input.assetId };
  const targetId = target.kind === "asset" ? target.assetId : target.lotId;
  if (target.kind === "lot" && !isDeepStrictEqual(target, tasks[0].version.plan.target)) throw lostPlan();
  const sources = await preventiveAccess(services, tx, actor, { locationId, target });
  const previous = new Set<string>();
  for (const task of tasks) {
    const expected = selected.get(task.cycleId)!;
    if (task.planId !== expected.planId || task.planRevision !== expected.planRevision || (task.eventRevision ?? 0) !== expected.expectedRevision
      || task.kind !== target.kind || task.targetId !== targetId || task.locationId !== locationId || task.observation.target.itemGroupId !== observation.target.itemGroupId
      || task.project.workType !== project.workType || task.action === "passed") throw lostPlan();
    if (task.workOrderId) previous.add(task.workOrderId);
  }
  if (previous.size) {
    const cancelled = await tx.rentalWorkOrder.count({ where: { tenantId, workspaceId, locationId, assetId: target.kind === "asset" ? targetId : null,
      id: { in: [...previous] }, status: "cancelled", AND: [sources.workWhere()] } });
    if (cancelled !== previous.size) throw new ConflictException("该周期已有原工单，请核对原执行进度");
  }
  if (target.kind === "asset") await assertAssetsNotExited(tx, tenantId, workspaceId, [targetId]);
  await verifyDue(tasks);
  if (tasks.some(task => task.version.plan.assigneeId && task.version.plan.assigneeId !== input.assigneeId))
    throw new ConflictException("请按原计划负责人安排，负责人不同的项目请分开办理");
  const assigneeId = input.assigneeId ?? undefined;
  if (target.kind === "lot") {
    const quantity = (tasks[0].lotProgress ?? lotProgress(observation)).remainingQuantity;
    const now = new Date().toISOString(), suffix = randomUUID();
    const work = await services.foundation.coreFacts.createPreventiveLotWork(tx, {
      tenantId, workspaceId, locationId, itemGroupId: observation.target.itemGroupId, id: "work_" + suffix,
      workNo: "WO" + now.replace(/\D/g, "").slice(0, 14) + suffix.slice(0, 8).toUpperCase(),
      type: project.workType, quantity, assigneeId, status: "pending", reason, attachments: [],
      createdBy: actor.actorId, createdAt: now, updatedAt: now });
    return { tasks, workOrderId: work.id, controlId: null };
  }
  const assetId = target.assetId;
  const core = services.primary.core;
  if (control) {
    const limit = control.startAt && await checkCommercialDeferral(tx, actor, tasks, control.startAt);
    const original = await core.createAssetControl(tenantId, { assetId, operationId, reason, typeCode: control.typeCode,
      expectedRevision: 0, assigneeId, startAt: control.startAt ?? undefined, plannedEndAt: control.plannedEndAt ?? undefined,
      ...(control.emergency && { confirmed: true as const }) }, control.emergency, tx);
    if (original.policy.code !== control.typeCode || original.policy.revision !== control.revision || original.policy.workOrderType !== project.workType
      || !original.workOrderId || !original.policy.blocksRental || !original.policy.releaseRequiresAcceptance
      || original.assetId !== assetId || original.locationId !== locationId || original.itemGroupId !== observation.target.itemGroupId)
      throw new ConflictException("管控版本、实物或原工单验收要求不匹配");
    return { tasks, workOrderId: original.workOrderId, controlId: original.id,
      ...(limit && { deferral: frozenDeferral(original, limit, original.plannedEndAt ?? null) }) };
  }
  const work = await core.createWorkOrder(tenantId, { assetId, operationId, reason, assigneeId, type: project.workType }, actor.actorId, tx);
  if (work.locationId !== locationId || work.itemGroupId !== observation.target.itemGroupId || work.assetId !== assetId) throw lostPlan();
  return { tasks, workOrderId: work.id, controlId: null };
}

/** 领料和验收共同核原周期、分批放行与取消重排。普通工单只有在没有养护周期时才可省略项目。 */
export async function workCycles(tx: Tx, actor: PreventiveActor,
  work: Pick<Prisma.RentalWorkOrderGetPayload<{}>, "id" | "locationId" | "itemGroupId" | "assetId" | "quantity" | "status" | "orderId" | "dispositionId">,
  allowOrdinary: boolean) {
  const tasks = await loadCycles(tx, actor, { workOrderId: work.id, allowOrdinary });
  if (!tasks.length) return tasks;
  if (work.orderId || work.dispositionId || work.assetId && work.quantity !== 1) throw lostPlan();
  const { controlId, lotProgress: progress } = tasks[0];
  if (progress) {
    // 重排工单只接回取消时余量。旧工单按自己的通过量和当时余量闭合，不借用下一张工单的验收。
    let handled = 0;
    for (const { event } of tasks[0].lotMoves!.values()) {
      if (event.workOrderId === work.id && event.result) handled += event.result.quantity!;
    }
    if (work.assetId !== null || work.quantity !== progress.remainingQuantity + handled
      || (work.status === "completed") !== (progress.remainingQuantity === 0)) throw lostPlan();
  }
  if (tasks.some(task => task.targetId !== (progress?.lotId ?? work.assetId) || task.locationId !== work.locationId
    || task.observation.target.itemGroupId !== work.itemGroupId || task.controlId !== controlId || !task.event)) throw lostPlan();
  return tasks;
}

export async function readPreventiveWork(tx: Tx, actor: PreventiveActor, services: PreventiveServices, workOrderId: string) {
  const { tenantId, workspaceId } = actor;
  const source = services.foundation.coreFacts.preventiveSources(tx, tenantId, workspaceId);
  const work = await tx.rentalWorkOrder.findFirst({ where: { tenantId, workspaceId, id: workOrderId, AND: [source.workWhere()] } });
  if (!work || work.orderId || work.dispositionId || work.assetId && work.quantity !== 1) throw new NotFoundException("原工单不在养护范围");
  if (work.assetId) await preventiveAccess(services, tx, actor, { locationId: work.locationId, target: { kind: "asset", assetId: work.assetId } });
  const tasks = await resolveProjects(tx, actor, services, await workCycles(tx, actor, work, false));
  if (tasks.some(task => task.project.workType !== work.type)) throw lostPlan();
  const { controlId, lotProgress: progress } = tasks[0];
  if (controlId && !work.assetId) throw lostPlan();
  const deferral = controlId && await readPreventiveControl(tx, actor, tasks, work.status === "pending_review");
  let submitter: string | null = null, submissionHash: string | null = null;
  if (work.status === "pending_review" && work.submittedAt) {
    const logs = await tx.operationLog.findMany({ where: { tenantId, workspaceId, action: "rental.work_order.submit",
      AND: [{ detail: { path: ["workOrderId"], equals: workOrderId } },
        { detail: { path: ["submittedAt"], equals: work.submittedAt.toISOString() } }] }, select: { id: true, userId: true }, take: 2 });
    if (logs.length === 1 && logs[0].userId) {
      submitter = logs[0].userId;
      submissionHash = requestFingerprint([logs[0], work.id, work.assigneeId, work.submittedAt.toISOString(), work.result, work.attachments]);
    }
  }
  // 项目结果可能带原检查编号。转派或撤回订单范围后须再次核原检查读取权限。
  const references = tasks.flatMap(task => task.event?.result?.inspection ? [task.event.result.inspection.id] : []);
  await assertPreventiveInspectionAccess(tx, actor, references, source);
  const view: PreventiveWorkView = { workOrderId, status: work.status, controlId, submissionHash,
    ...(deferral && { deferral }),
    ...(progress && { lotProgress: progress }),
    projects: tasks.map(({ planId, planRevision, cycleId, project, event }) => ({ planId, planRevision, cycleId, project,
      revision: event!.revision, result: event!.result, recordedAt: event!.recordedAt, recordedBy: event!.recordedBy })) };
  return { view, work, tasks, submitter };
}

export async function recordPreventiveActions(tx: Tx, actor: PreventiveActor, actions: PreventiveAction[]) {
  const rows = actions.map(body => ({ body, digest: requestFingerprint(body) }));
  const count = await tx.$executeRaw(sql`INSERT INTO rental_preventive_actions
    ("tenantId","workspaceId","cycleId",revision,action,"workOrderId","controlId","operationId","recordedBy","recordedAt","completedCycleId",body,digest)
    SELECT ${actor.tenantId},${actor.workspaceId},body->>'cycleId',(body->>'revision')::integer,
      COALESCE(body#>>'{result,decision}','arrange'),body->>'workOrderId',body->>'controlId',body->>'operationId',
      body->>'recordedBy',(body->>'recordedAt')::timestamptz,CASE WHEN body#>>'{result,decision}'='passed' THEN body->>'cycleId' END,
      body,digest FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(body jsonb,digest text)`);
  if (count !== rows.length) throw lostPlan();
}
