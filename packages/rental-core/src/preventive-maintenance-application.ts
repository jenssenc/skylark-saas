/** 计划试算不占货。发布核同一份对象、基线和触发依据；扫描仅登记唯一待办。原键回读不发起新动作。 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { isPrismaKnownRequestError } from "@rental-os/platform-server/prisma-runtime";
import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import { assetProfileId } from "./asset-operating-profile";
import { lockActiveCategoryBinding } from "./postgres-category-write";
import { requestFingerprint } from "./postgres-idempotency";
import { PREVENTIVE_ARRANGE, PREVENTIVE_EDIT, PREVENTIVE_PUBLISH, PREVENTIVE_VIEW, preventiveCommand, preventiveList,
  preventiveOperation, preventivePreviewInput, preventiveTarget, preventiveAssetQuery, type PreventiveAssetQuery,
  preventiveScheduleQuery, type PreventiveScheduleQuery, type PreventiveAssetSchedule, type PreventiveBasis, type PreventiveCommand,
  type PreventiveDue, type PreventiveListInput, type PreventivePlan, type PreventivePreview, type PreventivePreviewInput,
  type PreventiveReceipt, type PreventiveVersion, type PreventiveView } from "./preventive-maintenance";
import { assertPreventiveInspectionAccess, canPublishAutomatic, enterPreventive, preventiveAccess, preventiveActor, restrictedScheduleTargets,
  type PreventiveActor, type PreventiveServices } from "./preventive-maintenance-access";
import { preventiveDue } from "./preventive-maintenance-due";
import { commercialDeferralLimit } from "./preventive-deferral";
import { preventiveBasis, preventiveOptions } from "./postgres-preventive-basis";
import { preventiveHistory } from "./postgres-preventive-history";
import { readPreventiveSchedule } from "./postgres-preventive-schedule";
import { lotProgress, type LotBaseline } from "./postgres-preventive-lot";
import { preventiveExecution, type PreventiveExecution } from "./preventive-execution";
import { executePreventive, originalExecution } from "./preventive-execution-application";
import { preventiveMaterialCommand, preventiveMaterialsQuery, preventiveTaskQuery, type PreventiveMaterialCommand,
  type PreventiveMaterialsQuery, type PreventiveTaskQuery } from "./preventive-materials";
import { materialOriginal, readMaterials, readProviderTask, recordMaterial } from "./postgres-preventive-materials";
import { readPreventiveWork, taskPlan, verifyPendingTask } from "./postgres-preventive-work";
import { acceptedBaselines, appendPlan, assetPlans, authorizedPlan, listPlans, lostPlan, markPending, openDue, planVersions, priorPending } from "./postgres-preventive-plans";

type Tx = Prisma.TransactionClient;
const action = "rental.preventive.plan";
const planIdSchema = z.string().uuid();
const permissions = { draft: PREVENTIVE_EDIT, activate: PREVENTIVE_PUBLISH, disable: PREVENTIVE_PUBLISH, scan: PREVENTIVE_ARRANGE };
const operationKey = (actor: PreventiveActor, operationId: string) => requestFingerprint([actor.audience, actor.actorId, operationId]);
const receiptFields = { planId: planIdSchema, operationId: preventiveOperation, action: z.enum(["draft", "activate", "disable", "scan"]) };
const recorded = z.object({ locationId: assetProfileId, target: preventiveTarget, receipt: z.discriminatedUnion("status", [
  z.object({ ...receiptFields, status: z.literal("committed"), revision: z.number().int().positive(), opened: z.number().int().nonnegative() }).strict(),
  z.object({ ...receiptFields, status: z.literal("rejected"), expectedRevision: z.number().int().nonnegative(), message: z.string() }).strict()
]) }).strict();

export function readPreventive<T extends z.ZodTypeAny>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw new BadRequestException("请核对养护对象、项目、基线、原操作号与修订");
  return result.data;
}

export async function preventiveClock(tx: Tx) {
  const [row] = await tx.$queryRaw<{ at: Date }[]>(sql`SELECT clock_timestamp()::timestamptz(3) AS at`);
  return row.at.toISOString();
}

function preservesMandatory(active: PreventiveVersion, plan: PreventivePlan, preview: PreventivePreview) {
  const required = new Set(active.plan.projects.filter(row => row.mandatory).map(row => row.id));
  if (!required.size) return true;
  // 原租户参数允许同版本更新。既核采用指令，也核实际冻结的周期与营业日依据。
  for (const id of required) {
    const before = active.plan.projects.find(row => row.id === id)!;
    const after = plan.projects.find(row => row.id === id);
    const original = active.basis.projects.find(row => row.id === id)!;
    const next = preview.basis.projects.find(row => row.id === id);
    if (!after?.mandatory || !isDeepStrictEqual(before.schedule, after.schedule)
      || !isDeepStrictEqual(original.conditions, next?.conditions)
      || active.basis.timeZone !== preview.basis.timeZone && original.conditions.some(row => row.kind !== "rentals")) return false;
  }
  // 已验收项目沿原验收推进。首周期可复核同一检查的更正，不能清空或换成较晚的另一份原件。
  const original = new Map(active.plan.baselines.map(row => [JSON.stringify([row.targetId, row.projectId]), row.source]));
  for (const row of preview.rows) {
    if (!required.has(row.projectId) || row.generation > 1) continue;
    const source = original.get(JSON.stringify([row.target.id, row.projectId]));
    if (source && (source.type !== row.baseline?.source.type || source.id !== row.baseline.source.id)) return false;
  }
  return true;
}

export async function observePreventive(tx: Tx, services: PreventiveServices, actor: PreventiveActor,
  planId: string, revision: number, plan: PreventivePlan, basis: PreventiveBasis, observedAt: string,
  mode: "preview" | "confirm" | "current"): Promise<PreventivePreview> {
  return (await observeCycles(tx, services, actor, planId, revision, plan, basis, observedAt, mode)).preview;
}

// 单件档案和地点日程只读本页实物。查旧周期时仍用完整计划的适用对象核对原修订。
async function observeCycles(tx: Tx, services: PreventiveServices, actor: PreventiveActor,
  planId: string, revision: number, plan: PreventivePlan, basis: PreventiveBasis, observedAt: string,
  mode: "preview" | "confirm" | "current", page?: { active: PreventiveVersion; assetIds: string[] }) {
  const sources = await preventiveAccess(services, tx, actor, plan);
  // 编辑时试算拟议条件；生效版仍按每件未结周期的原修订判断。多版共用本次获权的原履约读取。
  const prior = mode === "current" ? await priorPending(tx, actor, page?.active ?? { planId, revision, plan }, page?.assetIds) : undefined;
  const references = plan.baselines.flatMap(({ targetId, source }) => source.type === "inspection" ? [{ targetId, inspectionId: source.id }] : []);
  for (const [targetId, cycles] of prior ?? []) {
    for (const { source } of cycles.values()) if (source?.type === "inspection") references.push({ targetId, inspectionId: source.id });
  }
  let assetIds = page?.assetIds;
  if (assetIds && assetIds.length > 1 && references.length) {
    const restricted = await restrictedScheduleTargets(tx, actor, sources, references);
    if (restricted.size) {
      assetIds = assetIds.filter(id => !restricted.has(id));
      plan = { ...plan, baselines: plan.baselines.filter(item => !restricted.has(item.targetId)) };
      for (const id of restricted) prior?.delete(id);
    }
  } else await assertPreventiveInspectionAccess(tx, actor, references.map(item => item.inspectionId), sources);
  const rules = new Set(basis.projects);
  let priorInspection = false;
  for (const cycles of prior?.values() ?? []) {
    for (const { project, source } of cycles.values()) {
      rules.add(project);
      if (source?.type === "inspection") priorInspection = true;
    }
  }
  const projects = [...rules];
  const targets = assetIds?.length === 0 ? [] : await preventiveHistory(tx, actor, sources, plan, { ...basis, projects }, observedAt,
    actor.allowed("rental-os:order:view"), priorInspection, assetIds);
  const selected = new Map(plan.baselines.map(row => [JSON.stringify([row.targetId, row.projectId]), row.source]));
  const accepted = await acceptedBaselines(tx, actor, planId, targets.map(item => item.target.id),
    [...new Set(projects.map(project => project.id))], sources.workWhere());
  const currentProjects = new Map(basis.projects.map(project => [project.id, project]));
  const rows: PreventiveDue[] = [];
  const projectPortions = new Map<string, (parts: LotBaseline[]) => void>();
  const refs: PreventivePreview["sources"] = [];
  let missingBaselineCount = 0;
  for (const item of targets) {
    const targetId = item.target.id;
    refs.push({ targetId, registration: item.registration ?? null, latestInspection: [...item.inspections.values()].at(-1) ?? null });
    let missing = false;
    const continued = prior?.get(targetId);
    const rules = continued ? new Map(currentProjects) : currentProjects;
    if (continued) for (const [id, cycle] of continued) rules.set(id, cycle.project);
    for (const project of rules.values()) {
      const key = JSON.stringify([targetId, project.id]);
      const cycle = continued?.get(project.id);
      const source = cycle ? cycle.source : selected.get(key);
      const current = source?.type === "inspection" ? item.inspections.get(source.id) : item.registration;
      const previous = accepted.get(key);
      const initial = source && current && isDeepStrictEqual(source, current.source) ? current : null;
      let baseline = previous ? previous.baseline : initial;
      if (source) selected.delete(key);
      if (mode === "confirm" && source && !initial && !previous) throw lostPlan();
      // 后续更正不能消除已经完成的周期；原验收所用读数失去证明时单独转待核。
      let history = item;
      if (previous && baseline) {
        const readingGaps = new Map(item.readingGaps);
        const readings = baseline.readings.filter(row => {
          if (!project.conditions.some(rule => rule.kind === "meter" && rule.fieldCode === row.fieldCode)) return false;
          if (item.inspections.get(row.source.id)?.readings.some(value => isDeepStrictEqual(row, value))) return true;
          readingGaps.set(row.fieldCode, { at: Date.parse(observedAt), reason: "baseline_changed" });
          return false;
        });
        history = { ...item, readingGaps };
        baseline = { ...baseline, readings };
      }
      const problem = previous && !baseline ? "scope_limited" : source && !baseline ? "baseline_changed" : undefined;
      const calculate = (value: typeof baseline) => preventiveDue(actor, planId, project.id, project.conditions, history, value,
        problem, observedAt, cycle?.timeZone ?? basis.timeZone, (previous?.generation ?? 0) + 1);
      const due = calculate(baseline);
      if (due.target.kind === "lot" && baseline) {
        const projectParts = (parts: LotBaseline[]) => {
          due.portions = parts.map(({ quantity, baseline }) => {
            const { phase, triggers, gaps } = calculate(baseline);
            return { quantity, baseline, phase, triggers, gaps };
          });
        };
        if (previous?.portions) {
          projectParts(previous.portions);
          // 上次分批通过的日期可能不同。最早一份决定最早到期日，只有已到期的数量可进本期待办。
          const quantity = due.portions!.reduce((sum, part) => sum + (part.phase === "due" || part.phase === "overdue" ? part.quantity : 0), 0);
          if (quantity) due.lotProgress = { ...lotProgress(due), quantity, remainingQuantity: quantity };
        }
        projectPortions.set(due.cycleId, projectParts);
      }
      if (cycle && due.cycleId !== cycle.cycleId) throw lostPlan();
      // 登记时点只能为日历和次数提供起点，不能替代该项目的里程或工时基线。
      if (!baseline || due.triggers.some(row => row.condition.kind === "meter" && !row.baselineReading)) missing = true;
      rows.push(due);
    }
    if (missing) missingBaselineCount++;
  }
  if (mode === "confirm" && selected.size) throw new ConflictException("计划基线涉及当前范围以外或已退出的对象");
  const { partials, assignees } = await markPending(tx, actor, planId, rows, sources.workWhere());
  for (const [cycleId, portions] of partials) projectPortions.get(cycleId)?.(portions);
  // 只略过随时钟自然移动的观察时刻。跨营业日发生阶段变化时仍须重新确认。
  const previewHash = requestFingerprint([actor.tenantId, actor.workspaceId, planId, revision, plan, basis, rows, refs]);
  const preview = { planId, revision, observedAt, previewHash, basis, targetCount: targets.length, missingBaselineCount, rows, sources: refs };
  return { preview, accepted, prior, assignees, partials, incomplete: assetIds?.length !== page?.assetIds.length };
}

async function scheduleProjects(tx: Tx, services: PreventiveServices, actor: PreventiveActor, active: PreventiveVersion,
  observedAt: string, assetIds?: string[]) {
  const { planId, revision, basis } = active;
  const selected = assetIds && new Set(assetIds);
  const plan = selected ? { ...active.plan, baselines: active.plan.baselines.filter(item => selected.has(item.targetId)) } : active.plan;
  const { preview, accepted, prior, assignees, partials, incomplete } = await observeCycles(tx, services, actor, planId, revision, plan, basis,
    observedAt, "current", assetIds ? { active, assetIds } : undefined);
  const projects = preview.rows.map(due => {
    const { id, locationId } = due.target;
    const original = prior?.get(id)?.get(due.projectId)?.version ?? active;
    const project = original.plan.projects.find(row => row.id === due.projectId);
    if (!project || selected && !selected.has(id) || locationId !== plan.locationId
      || due.pendingRevision !== null && due.pendingRevision !== original.revision) throw lostPlan();
    const previous = accepted.get(JSON.stringify([id, due.projectId]));
    const baselineWorkOrderId = previous?.workOrderId ?? null;
    if (due.portions) {
      // 仅给日程投影加导航，原到期观察、已存摘要和正式重核继续使用原周期及验收修订。
      const origins = new Map<string, string>();
      for (const part of [...previous?.portions ?? [], ...partials.get(due.cycleId) ?? []]) {
        const { source } = part.baseline;
        if (part.workOrderId) origins.set(source.id + ":" + source.revision, part.workOrderId);
      }
      const portions = due.portions.map(part => {
        const { source } = part.baseline;
        const work = source.type === "acceptance" ? origins.get(source.id + ":" + source.revision) : null;
        if (work === undefined) throw lostPlan();
        return { ...part, baselineWorkOrderId: work };
      });
      due = { ...due, portions };
    }
    const row = { planId, revision: original.revision, planName: original.plan.name, projectName: project.name,
      mandatory: project.mandatory, timeZone: original.basis.timeZone, baselineWorkOrderId, due };
    const current = active.plan.projects.find(item => item.id === project.id);
    const limit = due.target.kind === "asset" && current && current.workType === project.workType
      && isDeepStrictEqual(current.commercialDeferral, project.commercialDeferral) ? commercialDeferralLimit([project, current]) : null;
    const latestStartAt = limit && Date.parse(limit) > Date.parse(observedAt) ? limit : null;
    return { row, categoryCode: original.basis.categoryCode, workType: project.workType, latestStartAt,
      planAssigneeId: original.plan.assigneeId, workAssigneeId: due.workOrderId ? assignees.get(due.workOrderId) : undefined };
  });
  return { projects, incomplete };
}

export class PreventiveMaintenanceApplication {
  constructor(private readonly services: PreventiveServices) {}

  private async run<T>(permission: string, work: (tx: Tx, actor: PreventiveActor) => Promise<T>,
    mode: "read" | "original" | "plan" | "execution" = "read") {
    const actor = preventiveActor(permission);
    const original = mode === "original";
    const transact = () => this.services.database.$transaction(async (tx: Tx) => {
      await enterPreventive(this.services, tx, actor, original);
      const value = await work(tx, actor);
      await enterPreventive(this.services, tx, actor, original);
      return value;
    }, { isolationLevel: mode === "plan" || mode === "execution" ? "Serializable" : "RepeatableRead", timeout: 15000 });
    if (mode !== "plan" && mode !== "execution") return transact();
    // 仅数据库明确回滚时重取快照。执行与计划均在原事务内核权、先读原键，
    // 另一人已验收时按原提交修订留下拒绝收据。断线和提交结果不明不能重做。
    for (let attempt = 0; ; attempt++) {
      try { return await transact(); }
      catch (error) {
        if (!isPrismaKnownRequestError(error) || !(error.code === "P2034" || error.code === "P2002"
          || error.code === "P2010" && ["40001", "40P01", "23505"].includes(String(error.meta?.code)))) throw error;
        if (attempt >= 2) throw lostPlan();
      }
    }
  }

  options(locationId: string) {
    const id = readPreventive(assetProfileId, locationId);
    return this.run(PREVENTIVE_VIEW, async (tx, actor) => (await preventiveOptions(tx, actor, this.services, id, true)).options);
  }
  list(input: PreventiveListInput) {
    const query = readPreventive(preventiveList, input);
    return this.run(PREVENTIVE_VIEW, (tx, actor) => listPlans(tx, this.services, actor, query));
  }
  schedule(input: PreventiveScheduleQuery) {
    const query = readPreventive(preventiveScheduleQuery, input);
    return this.run(PREVENTIVE_VIEW, async (tx, actor) => {
      const at = await preventiveClock(tx);
      return readPreventiveSchedule(tx, actor, this.services, query, at,
        (active, ids) => scheduleProjects(tx, this.services, actor, active, at, ids));
    });
  }
  assetSchedule(input: PreventiveAssetQuery): Promise<PreventiveAssetSchedule> {
    const query = readPreventive(preventiveAssetQuery, input);
    const { assetId, locationId } = query;
    return this.run(PREVENTIVE_VIEW, async (tx, actor) => {
      const observedAt = await preventiveClock(tx);
      const { versions, nextAfter } = await assetPlans(tx, this.services, actor, query);
      const rows: PreventiveAssetSchedule["rows"] = [];
      for (const active of versions) {
        const { projects } = await scheduleProjects(tx, this.services, actor, active, observedAt, [assetId]);
        for (const { row } of projects) rows.push(row);
      }
      return { assetId, locationId, observedAt, nextAfter, rows };
    });
  }
  detail(id: string, revision?: number): Promise<PreventiveView> {
    const planId = readPreventive(planIdSchema, id);
    if (revision !== undefined) readPreventive(z.number().int().positive().max(2147483647), revision);
    return this.run(PREVENTIVE_VIEW, async (tx, actor) => {
      const current = await planVersions(tx, actor, planId, revision);
      if (!current) throw new NotFoundException("当前范围未找到养护计划");
      const { latest, active } = current;
      if (revision !== undefined || latest !== active) await authorizedPlan(tx, this.services, actor, latest.plan);
      if (revision !== undefined && active && latest !== active) await authorizedPlan(tx, this.services, actor, active.plan);
      const preview = active && revision === undefined ? await observePreventive(tx, this.services, actor, planId,
        active.revision, active.plan, active.basis, await preventiveClock(tx), "current") : null;
      return { latest, active, preview };
    });
  }
  preview(input: PreventivePreviewInput) {
    const { plan, planId, expectedRevision } = readPreventive(preventivePreviewInput, input);
    return this.run(PREVENTIVE_VIEW, async (tx, actor) => {
      const current = await planVersions(tx, actor, planId);
      if ((current?.latest.revision ?? 0) !== expectedRevision) throw lostPlan();
      if (current) await authorizedPlan(tx, this.services, actor, current.latest.plan);
      if (!actor.allowed(PREVENTIVE_EDIT) && (!actor.allowed(PREVENTIVE_PUBLISH) || !isDeepStrictEqual(current?.latest.plan, plan)))
        throw new ForbiddenException("仅编辑人可试算变更，发布人须按原草稿核对");
      const basis = await preventiveBasis(tx, actor, this.services, plan);
      return observePreventive(tx, this.services, actor, planId, expectedRevision, plan, basis, await preventiveClock(tx), "preview");
    });
  }

  private async recover(tx: Tx, actor: PreventiveActor, operationId: string, value: unknown) {
    const result = recorded.safeParse(value).data;
    if (!result || result.receipt.operationId !== operationId) return;
    const { receipt } = result;
    await preventiveAccess(this.services, tx, actor, result, true);
    if (receipt.status === "committed") {
      const row = await planVersions(tx, actor, receipt.planId, receipt.revision);
      if (!row || row.latest.plan.locationId !== result.locationId || !isDeepStrictEqual(row.latest.plan.target, result.target)) return;
      if (receipt.action === "scan" ? row.active?.revision !== receipt.revision
        : row.latest.operationId !== operationId || row.latest.action !== receipt.action || row.latest.recordedBy !== actor.actorId) return;
    }
    return result;
  }
  original(input: string): Promise<PreventiveReceipt> {
    const id = readPreventive(preventiveOperation, input);
    return this.run(PREVENTIVE_VIEW, async (tx, actor) => {
      const value = await this.services.foundation.receipts.find(actor.tenantId, action, operationKey(actor, id), tx);
      if (value?.status !== "succeeded" || value.orderId !== null) return { status: "unknown" as const };
      return (await this.recover(tx, actor, id, value.response))?.receipt ?? { status: "unknown" as const };
    }, "original");
  }

  command(input: PreventiveCommand): Promise<PreventiveReceipt> {
    const request = readPreventive(preventiveCommand, input);
    return this.run(permissions[request.action], async (tx, actor) => {
      const key = operationKey(actor, request.operationId);
      const { result } = await this.services.foundation.idempotent.executeInTransaction<z.infer<typeof recorded>>({
        tenantId: actor.tenantId, action, request, key, fallbackKey: key,
        replay: response => this.recover(tx, actor, request.operationId, response),
        run: () => this.apply(tx, actor, request)
      }, tx);
      return result.receipt;
    }, "plan");
  }

  work(id: string) {
    const workOrderId = readPreventive(assetProfileId, id);
    return this.run(PREVENTIVE_VIEW, async (tx, actor) => (await readPreventiveWork(tx, actor, this.services, workOrderId)).view);
  }
  materials(input: PreventiveMaterialsQuery) {
    const query = readPreventive(preventiveMaterialsQuery, input);
    return this.run(PREVENTIVE_VIEW, (tx, actor) => readMaterials(tx, actor, this.services, query));
  }
  recordMaterial(input: PreventiveMaterialCommand) {
    const request = readPreventive(preventiveMaterialCommand, input);
    return this.run("rental-core:maintenance:manage", (tx, actor) =>
      recordMaterial(tx, actor, this.services, request, () => preventiveClock(tx)), "execution");
  }
  materialOriginal(input: string) {
    const id = readPreventive(preventiveOperation, input);
    return this.run(PREVENTIVE_VIEW, (tx, actor) => materialOriginal(tx, actor, this.services, id), "original");
  }
  providerTask(input: PreventiveTaskQuery) {
    const query = readPreventive(preventiveTaskQuery, input);
    return this.run(PREVENTIVE_ARRANGE, (tx, actor) => readProviderTask(tx, actor, this.services, query));
  }
  executionOriginal(input: string) {
    const id = readPreventive(preventiveOperation, input);
    return this.run(PREVENTIVE_VIEW, (tx, actor) => originalExecution(tx, actor, this.services, id), "original");
  }
  execute(input: PreventiveExecution) {
    const request = readPreventive(preventiveExecution, input);
    const permission = request.action === "arrange" ? PREVENTIVE_ARRANGE : "rental-core:maintenance:review";
    return this.run(permission, (tx, actor) => executePreventive(tx, actor, this.services, request,
      () => preventiveClock(tx), async tasks => {
        const observedAt = await preventiveClock(tx);
        const byVersion = new Map<PreventiveVersion, Map<string, PreventiveDue>>();
        for (const task of tasks) {
          const { version, targetId, cycleId } = task;
          let observed = byVersion.get(version);
          if (!observed) {
            const preview = await observePreventive(tx, this.services, actor, version.planId, version.revision,
              taskPlan(version, targetId), version.basis, observedAt, "preview");
            observed = new Map(preview.rows.map(row => [row.cycleId, row]));
            byVersion.set(version, observed);
          }
          verifyPendingTask(task, observed.get(cycleId));
        }
      }), "execution");
  }

  private async apply(tx: Tx, actor: PreventiveActor, input: PreventiveCommand): Promise<z.infer<typeof recorded>> {
    const { tenantId, workspaceId, actorId } = actor;
    const { planId, action, operationId, expectedRevision, reason } = input;
    const { binding, definition } = await lockActiveCategoryBinding(tx, tenantId, workspaceId);
    const current = await planVersions(tx, actor, planId);
    const plan = input.action === "draft" ? input.plan : action === "scan" || action === "disable" ? current?.active?.plan : current?.latest.plan;
    if (!plan) throw new NotFoundException("当前范围未找到对应养护计划或生效版本");
    if (current && current.latest.plan !== plan) await authorizedPlan(tx, this.services, actor, current.latest.plan);
    await authorizedPlan(tx, this.services, actor, plan);
    const { locationId, target } = plan;
    const reject = (message: string) => ({ locationId, target, receipt: { status: "rejected" as const,
      planId, action, operationId, expectedRevision, message } });
    if ((current?.latest.revision ?? 0) !== expectedRevision) return reject("原计划修订已变化，请重新核对");
    if (current && (current.latest.plan.locationId !== locationId || !isDeepStrictEqual(current.latest.plan.target, target)))
      return reject("原计划地点和适用对象不可替换");
    const recordedAt = await preventiveClock(tx);
    const committed = (revision: number, opened: number) => ({ locationId, target, receipt: { status: "committed" as const,
      planId, action, operationId, revision, opened } });
    if (action === "scan") {
      const active = current?.active;
      if (!active || active.basis.categoryVersionId !== binding.categoryVersionId || active.basis.adoptionRevision !== binding.adoptionRevision)
        return reject("养护计划或采用品类已变化，请核对适用规则");
      const preview = await observePreventive(tx, this.services, actor, planId, active.revision, plan, active.basis, recordedAt, "current");
      return committed(active.revision, await openDue(tx, actor, active, recordedAt, preview.rows));
    }
    const revision = expectedRevision + 1;
    let basis: PreventiveBasis;
    let due: PreventiveDue[] = [];
    if (action === "disable") {
      if (!current?.active || plan.projects.some(row => row.mandatory)) return reject("强制项目不能经停用计划解除");
      basis = current.active.basis;
    } else {
      if (action === "activate" && current?.latest.action !== "draft") return reject("请从最新草稿核对并启用");
      basis = await preventiveBasis(tx, actor, this.services, plan);
      if (basis.categoryCode !== definition.code || basis.projects.some(project => project.conditions.some(row => row.kind === "meter"))
        && !definition.defaultCapabilities.includes("usage_reading")) return reject("当前采用的品类缺少计划所需读数能力");
      const preview = await observePreventive(tx, this.services, actor, planId, expectedRevision, plan, basis, recordedAt, "confirm");
      if (input.action === "activate") {
        const deferrable = plan.projects.filter(project => project.commercialDeferral);
        if ((deferrable.length > 0) !== !!input.confirmCommercialDeferral)
          return reject("请按草稿明确确认商业养护的延期依据和最晚开始时间");
        if (deferrable.some(project => Date.parse(project.commercialDeferral!.latestStartAt) <= Date.parse(recordedAt)))
          return reject("商业养护延期政策已过期，请核对草稿");
        const automatic = plan.projects.some(project => project.automaticWorkOrder);
        if (automatic !== !!input.confirmAutomaticWorkOrders) return reject("请按草稿明确核对本计划的自动建单项目");
        if (automatic && !canPublishAutomatic(actor.own, actor.allowed))
          throw new ForbiddenException("启用自动建单须同时具备计划发布、安排和原工单处理权限及相应地点范围");
        if (!preview.targetCount || preview.previewHash !== input.previewHash || !isDeepStrictEqual(current?.latest.basis, basis))
          return reject("适用对象、读数、模板或到期依据已变化，请重查草稿");
        if (current?.active && !preservesMandatory(current.active, plan, preview))
          return reject("强制项目不能通过计划修订删除或推迟");
        due = preview.rows;
      }
    }
    const version: PreventiveVersion = { planId, revision, action, operationId, recordedBy: actorId, recordedAt, reason, plan, basis };
    await appendPlan(tx, actor, current?.creator ?? actorId, version);
    return committed(revision, await openDue(tx, actor, version, recordedAt, due));
  }
}
