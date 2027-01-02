/** 逐项复核原提交、工单证据与已授权的检查。通过项冻结验收基线，其他项留在同一原工单返工。 */
import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@prisma/client";
import type { PreventiveActor, PreventiveServices } from "./preventive-maintenance-access";
import { checkPreventiveReadings, preventiveDue } from "./preventive-maintenance-due";
import type { PreventiveBaseline, PreventiveReading } from "./preventive-maintenance";
import type { PreventiveExecution, PreventiveResult } from "./preventive-execution";
import { preventiveHistory } from "./postgres-preventive-history";
import { lostPlan } from "./postgres-preventive-plans";
import { changeLotHold, type LotMove } from "./postgres-preventive-lot";
import { readPreventiveWork, recordPreventiveActions, taskPlan, type PreventiveTask } from "./postgres-preventive-work";

type Tx = Prisma.TransactionClient;
type Review = Extract<PreventiveExecution, { action: "review" }>;
type Work = Awaited<ReturnType<typeof readPreventiveWork>>["work"];

async function verifyFiles(tx: Tx, actor: PreventiveActor, services: PreventiveServices, work: Work, results: PreventiveResult[]) {
  const ids = [...new Set(results.flatMap(result => result.evidence.map(row => row.attachment)))];
  const facts = new Map<string, { id: string; checksum: string; uploadedBy: string; uploadScene: string }>();
  if (!ids.length) return facts;
  const originals = new Set(Array.isArray(work.attachments) ? work.attachments : []);
  if (ids.some(id => !originals.has(id))) throw new ConflictException("项目凭证须来自本次工单提交的附件");
  const files = await tx.fileAsset.findMany({ where: { tenantId: actor.tenantId, id: { in: ids }, status: "active",
    businessType: "rental_work_order", businessId: work.id, uploadScene: "work-order-evidence",
    metadata: { path: ["workspaceId"], equals: actor.workspaceId } },
    select: { id: true, businessType: true, businessId: true, uploadScene: true, metadata: true, checksum: true, uploadedBy: true } });
  if (files.length !== ids.length) throw new ConflictException("养护证据未完成上传或与原工单不符");
  for (const file of files) {
    await services.fileAccess.assertRead(actor.tenantId, file, false, tx);
    const { id, checksum, uploadedBy, uploadScene } = file;
    if (!checksum?.trim() || !uploadedBy) throw new ConflictException("养护原凭证缺少文件摘要或上传人");
    facts.set(id, { id, checksum, uploadedBy, uploadScene });
  }
  return facts;
}

function verifyResult(task: PreventiveTask, result: PreventiveResult, work: Work, recordedAt: string) {
  const occurred = Date.parse(result.occurredAt);
  if (!work.startedAt || !work.submittedAt || !Number.isFinite(occurred) || occurred < work.startedAt.getTime()
    || occurred > work.submittedAt.getTime() || work.submittedAt.getTime() > Date.parse(recordedAt)
    || task.event?.result && Date.parse(task.event.recordedAt) > occurred)
    throw new ConflictException("项目实际时点须在本次处理开始或返工后、工单提交前");
  if (result.expectedRevision !== task.eventRevision || task.action === "passed") throw lostPlan();
  if (task.kind === "lot" && result.decision === "passed") {
    if (!result.quantity || !task.lotProgress || result.quantity > task.lotProgress.remainingQuantity)
      throw new ConflictException("请按原批次单位填写本次通过数量，不能超过尚未验收的份额");
  } else if (result.quantity !== undefined) throw new BadRequestException("仅批次项目通过时填写实际验收数量");
  const supplied = new Set(result.evidence.map(row => row.requirement));
  if (supplied.size !== result.evidence.length || result.evidence.some(row => !task.project.evidence.includes(row.requirement))
    || result.decision === "passed" && supplied.size !== task.project.evidence.length)
    throw new ConflictException("请逐项核对原项目要求的全部凭证");
}

async function approvedReadings(tx: Tx, actor: PreventiveActor, services: PreventiveServices, tasks: PreventiveTask[],
  selected: Map<string, PreventiveResult>, recordedAt: string) {
  const readings = new Map<string, PreventiveReading[]>();
  const meters = tasks.flatMap(task => {
    const result = selected.get(task.cycleId)!;
    const rules = task.version.basis.projects.find(row => row.id === task.projectId)!.conditions.filter(row => row.kind === "meter");
    if (!rules.length || result.decision !== "passed") {
      if (result.inspection) throw new BadRequestException("仅通过的读数项目可以引用周期检查");
      return [];
    }
    if (!result.inspection) throw new ConflictException("读数项目通过前须指定已核的原检查与修订");
    return [{ task, rules, result, inspection: result.inspection }];
  });
  if (!meters.length) return readings;
  if (!actor.allowed("rental-os:order:view")) throw new ForbiddenException("核对养护原检查须有对应订单读取权");
  const { tenantId, workspaceId } = actor;
  const first = meters[0].task;
  const sources = services.foundation.coreFacts.preventiveSources(tx, tenantId, workspaceId);
  // 同一辆车即使合并了多个计划，也只按这辆车的原交接读一次。单位与阈值各按对应项目独立审查。
  const basis = { ...first.version.basis, projects: meters.map(({ task }) =>
    task.version.basis.projects.find(row => row.id === task.projectId)!) };
  const [history] = await preventiveHistory(tx, actor, sources, taskPlan(first.version, first.targetId), basis, recordedAt, true);
  if (!history || history.readingGap) throw new ConflictException("原检查读数缺少唯一归属，须核实后再验收");
  const rows = await tx.rentalInspectionRecord.findMany({ where: { tenantId, workspaceId,
    id: { in: meters.map(({ inspection }) => inspection.id).filter(id => history.inspections.has(id)) } },
    select: { id: true, templateId: true, templateVersion: true, revision: true } });
  const originals = new Map(rows.map(row => [row.id, row]));
  for (const { task, rules, inspection, result } of meters) {
    const origin = originals.get(inspection.id);
    const current = history.inspections.get(inspection.id);
    if (!current || !origin || origin.revision !== inspection.revision || origin.templateId !== task.project.templateId
      || origin.templateVersion !== task.project.templateVersion || Date.parse(current.at) > Date.parse(result.occurredAt)
      || Date.parse(current.at) < Date.parse(task.observation.baseline!.at)) throw lostPlan();
    // 日期先到期时，待办可能没有可用的当前读数。从本次提交往后查会漏掉中途换表或归零。
    const baseline = task.observation.baseline!;
    for (const rule of rules) {
      const initial = baseline.readings.find(row => row.fieldCode === rule.fieldCode);
      if (initial && !history.inspections.get(initial.source.id)?.readings.some(row => isDeepStrictEqual(row, initial)))
        throw new ConflictException("原验收或登记引用的检查读数已经更正，请先核对原基线");
      const chain = checkPreventiveReadings(rule, history, baseline, recordedAt);
      if (chain.gap || chain.latest.source.id !== inspection.id || chain.latest.source.revision !== inspection.revision)
        throw new ConflictException("本周期读数有缺项、倒退或更新，请先核对原检查与调整依据");
    }
    const checked = preventiveDue(actor, task.planId, task.projectId, rules, history, current, undefined,
      recordedAt, task.version.basis.timeZone, task.generation);
    const values: PreventiveReading[] = [];
    for (const trigger of checked.triggers) {
      const reading = trigger.reading;
      const previous = task.observation.triggers.find(row => row.condition.kind === "meter" && row.condition.fieldCode === reading?.fieldCode);
      if (trigger.gap || !reading || reading.source.id !== inspection.id || reading.source.revision !== inspection.revision
        || previous?.reading && (reading.value < previous.reading.value || Date.parse(reading.collectedAt) < Date.parse(previous.reading.collectedAt)))
        throw new ConflictException("核定读数过期、倒退、修订或单位已变，请按原检查复核");
      values.push(reading);
    }
    readings.set(task.cycleId, values);
  }
  return readings;
}

export async function reviewTasks(tx: Tx, actor: PreventiveActor, services: PreventiveServices, input: Review, recordedAt: string, key: string) {
  const { workOrderId, results, operationId, reason, submissionHash } = input;
  const { view, work, tasks, submitter } = await readPreventiveWork(tx, actor, services, workOrderId);
  if (work.status !== "pending_review" || !submitter || submissionHash !== view.submissionHash)
    throw new ConflictException("工单提交人或处理依据已变化，请核对当前提交");
  if (actor.actorId === submitter || actor.actorId === work.assigneeId)
    throw new ForbiddenException("处理人不能自行验收养护项目");
  const pending = tasks.filter(task => task.action !== "passed");
  const selected = new Map(results.map(result => [result.cycleId, result]));
  if (selected.size !== results.length || selected.size !== pending.length || pending.some(task => !selected.has(task.cycleId)))
    throw new ConflictException("请核对本次工单全部待验收项目，已通过项目无需再次验收");
  for (const task of pending) verifyResult(task, selected.get(task.cycleId)!, work, recordedAt);
  const files = await verifyFiles(tx, actor, services, work, results);
  const readings = await approvedReadings(tx, actor, services, pending, selected, recordedAt);
  const actions = pending.map(task => {
    const cycleId = task.cycleId, revision = task.eventRevision! + 1;
    const result = selected.get(cycleId)!;
    const baseline: PreventiveBaseline | null = result.decision === "passed" ? {
      source: { type: "acceptance", id: cycleId, revision }, at: recordedAt, readings: readings.get(cycleId) ?? []
    } : null;
    return { cycleId, revision, operationId, workOrderId, controlId: view.controlId, result, baseline, recordedAt,
      recordedBy: actor.actorId, reason, submissionHash, submittedAt: work.submittedAt!.toISOString(),
      files: result.evidence.map(row => files.get(row.attachment)!) };
  });
  let progress = view.lotProgress, move: LotMove | undefined;
  if (progress && results[0].decision === "passed") {
    const [task] = pending, { target } = task.version.plan;
    if (target.kind !== "lot") throw lostPlan();
    const release = await changeLotHold(tx, actor, target, task.observation, actions[0], key, progress);
    progress = release.progress;
    move = release.move;
  }
  // 分次通过仍须继续处理余量，原验收与本次恢复流水一起留在同事务收据。末次才登记唯一整项通过。
  if (!move?.progress.remainingQuantity) await recordPreventiveActions(tx, actor, actions);
  const decision = !progress?.remainingQuantity && results.every(row => row.decision === "passed") ? "approved" : "rejected";
  const lotReview = progress && { workOrderId, submittedAt: work.submittedAt!, accepted: results[0].quantity ?? 0,
    remaining: progress.remainingQuantity };
  await services.foundation.coreFacts.transitionWorkOrder(actor.tenantId, workOrderId, "review", actor.actorId, { decision, reason }, tx, lotReview);
  const outcome = { workOrderId, controlId: view.controlId, cycles: actions.map(({ cycleId, revision }) => ({ cycleId, revision })),
    ...(progress && { lotProgress: progress }) };
  return { outcome, move };
}
