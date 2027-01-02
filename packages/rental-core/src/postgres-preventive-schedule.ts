/** 地点日程给原计划、工单和管控提供导航。按实物分页，分批验收的各份到期依据始终一起返回。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { matchesRentalCategoryCode } from "./category-identity";
import { readWorkOrderControlSources } from "./postgres-asset-control-read";
import { requestFingerprint } from "./postgres-idempotency";
import { lostPlan, schedulePlans } from "./postgres-preventive-plans";
import { preventiveAccess, type PreventiveActor, type PreventiveServices } from "./preventive-maintenance-access";
import type { PreventiveAssetSchedule, PreventiveSchedulePage, PreventiveScheduleQuery,
  PreventiveScheduleRow, PreventiveVersion } from "./preventive-maintenance";

type Tx = Prisma.TransactionClient;
type Project = {
  row: PreventiveAssetSchedule["rows"][number]; categoryCode: string; workType: PreventiveScheduleRow["workType"];
  latestStartAt: string | null;
  planAssigneeId: string | null; workAssigneeId: string | null | undefined;
};

function projectRow({ row, categoryCode, workType, planAssigneeId, workAssigneeId, latestStartAt }: Project,
  filter: PreventiveScheduleQuery): PreventiveScheduleRow | undefined {
  const { due } = row;
  if (filter.categoryCode && !matchesRentalCategoryCode(filter.categoryCode, categoryCode)
    || filter.workType && workType !== filter.workType || filter.workStatus && due.workStatus !== filter.workStatus) return;
  // 取消后重新待安排。曾有执行但本次看不到工单时，不能把处理人显示成未指派。
  const assigneeSource = !due.executionRevision || due.workStatus === "cancelled" ? "plan"
    : workAssigneeId === undefined ? "restricted" : "work";
  const assigneeId = assigneeSource === "plan" ? planAssigneeId : workAssigneeId ?? null;
  if (filter.assigneeId !== undefined && (assigneeSource === "restricted" || filter.assigneeId !== assigneeId)) return;
  // 状态和营业日必须落在同一份额。读数与出租次数没有日历日期，不能用查询当天代替。
  const matches = (part: Pick<typeof due, "phase" | "triggers">) => (!filter.phase || filter.phase === part.phase)
    && (!filter.from && !filter.to || part.triggers.some(({ dueDate }) => dueDate
      && (!filter.from || dueDate >= filter.from) && (!filter.to || dueDate <= filter.to)));
  let { baselineWorkOrderId } = row;
  if (due.portions?.length) {
    const matching = due.portions.filter(matches);
    if (!matching.length) return;
    // 命中多个验收工单时分别从各份回读，行首不替所有份额选一张。
    const ids = new Set(matching.map(part => part.baselineWorkOrderId));
    baselineWorkOrderId = ids.size === 1 ? matching[0].baselineWorkOrderId ?? null : null;
  } else if (!matches(due)) return;
  return { ...row, baselineWorkOrderId, categoryCode, workType, assigneeId, assigneeSource, latestStartAt, control: null };
}

async function subjectPage(tx: Tx, actor: PreventiveActor, services: PreventiveServices, active: PreventiveVersion,
  after: string | null, take: number) {
  const { locationId, target } = active.plan;
  if (target.kind === "asset" || target.kind === "lot") return { ids: undefined, next: null };
  const sources = await preventiveAccess(services, tx, actor, active.plan);
  const assets = await tx.rentalAsset.findMany({ where: { tenantId: actor.tenantId, workspaceId: actor.workspaceId, locationId,
    AND: [await sources.assetWhere()], ...(target.kind === "model" && { itemGroupId: target.itemGroupId }),
    ...(after && { id: { gt: after } }) }, orderBy: { id: "asc" }, select: { id: true }, take: take + 1 });
  const ids = assets.slice(0, take).map(asset => asset.id);
  return { ids, next: assets.length > take ? ids[take - 1] : null };
}

export async function readPreventiveSchedule(tx: Tx, actor: PreventiveActor, services: PreventiveServices,
  { after, ...filter }: PreventiveScheduleQuery, observedAt: string,
  observe: (active: PreventiveVersion, assetIds?: string[]) => Promise<{ projects: Project[]; incomplete: boolean }>): Promise<PreventiveSchedulePage> {
  const { tenantId, workspaceId } = actor, { locationId } = filter;
  const offset = after?.planOffset ?? 0;
  const plans = await schedulePlans(tx, actor, locationId, offset);
  // 连续翻页核对同一筛选和下一份生效修订。游标不承载计划、工单或实物的访问权限。
  function cursor(index: number, assetId: string | null) {
    const { planId, revision } = plans[index];
    const planOffset = offset + index;
    const anchor = requestFingerprint([tenantId, workspaceId, actor.actorId, actor.audience, filter, planOffset, planId, revision, assetId]);
    return { planOffset, assetId, anchor };
  }
  if (after && (!plans.length || cursor(0, after.assetId).anchor !== after.anchor))
    throw new ConflictException("养护日程范围或生效修订已变化，请从首页重新核对");

  const page: PreventiveSchedulePage = { locationId, observedAt, rows: [], nextAfter: null, incomplete: false };
  const linked = new Map<string, { id: string; assetId: string }>();
  // 限制每次要核的生效项目数，未结的旧修订随实物一起核，不能按展示条数裁掉。
  let remaining = 100;
  for (const [index, active] of plans.entries()) {
    const size = active.plan.projects.length;
    if (index === 10 || remaining < size) {
      page.nextAfter = cursor(index, null);
      break;
    }
    const start = index === 0 && after ? after.assetId : null;
    try {
      const { ids, next } = await subjectPage(tx, actor, services, active, start, Math.floor(remaining / size));
      if (next) page.nextAfter = cursor(index, next);
      remaining -= (ids?.length ?? 1) * size;
      if (ids?.length === 0) continue;
      const { projects, incomplete } = await observe(active, ids);
      if (incomplete) page.incomplete = true;
      for (const project of projects) {
        const { due } = project.row;
        if (due.gaps.includes("scope_limited") || due.lotProgress && due.gaps.includes("partial_quantity")) page.incomplete = true;
        const row = projectRow(project, filter);
        if (!row) continue;
        const { workOrderId, controlId, target } = row.due;
        if (workOrderId && controlId && target.kind === "asset") linked.set(workOrderId, { id: workOrderId, assetId: target.id });
        page.rows.push(row);
      }
    } catch (error) {
      if (!(error instanceof NotFoundException || error instanceof ForbiddenException || error instanceof ConflictException)) throw error;
      actor.current();
      page.incomplete = true;
    }
    if (page.nextAfter) break;
  }
  const controls = await readWorkOrderControlSources(tx, tenantId, workspaceId, [...linked.values()]);
  for (const row of page.rows) {
    if (!row.due.controlId) continue;
    const control = row.due.workOrderId && controls.get(row.due.workOrderId);
    if (!control || control.id !== row.due.controlId) throw lostPlan();
    row.control = control;
  }
  return page;
}
