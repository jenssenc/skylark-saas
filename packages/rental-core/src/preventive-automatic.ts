/** 原到期调度器内的受控养护。只按生效版显式发布的单件项目开普通工单，不办理紧急管控、验收或恢复。 */
import { ForbiddenException, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { MemberCoreAssignmentSchema } from "@rental-os/core-contracts";
import { getRequestIdentity } from "@rental-os/platform-server/request-identity";
import { isPrismaKnownRequestError } from "@rental-os/platform-server/prisma-runtime";
import type { RentalApplication } from "./application";
import { resolveUserBusinessLocationScope } from "./business-location-scope";
import { RENTAL_CORE_ID } from "./core-identity";
import { RENTAL_INDUSTRY_FEATURES } from "./industry-entitlements";
import { hasRentalBusinessTenantFence, lockRentalBusinessTenant } from "./postgres-business-fence";
import { lockActiveCategoryBinding } from "./postgres-category-write";
import { RENTAL_DUE_JOB_BATCH_SIZE, RENTAL_DUE_JOB_OPERATOR } from "./postgres-due-jobs";
import { automaticOperation, lostPlan, markPending, openDue, planVersions } from "./postgres-preventive-plans";
import { verifyPendingTask } from "./postgres-preventive-work";
import { automaticRequest, executePreventive, unattemptedCycles } from "./preventive-execution-application";
import { canPublishAutomatic, enterPreventive, type PreventiveActor, type PreventiveServices } from "./preventive-maintenance-access";
import { observePreventive, preventiveClock } from "./preventive-maintenance-application";
import { lockWaitApprover } from "./waitlist-authority";

type Tx = Prisma.TransactionClient;
type Auth = Pick<RentalApplication["authSource"], "resolveTrustedWorkspacePrincipal">;
type Scope = { tenantId: string; workspaceId: string };
type Publication = { planId: string; revision: number; recordedBy: string; locationId: string };
const unavailable = () => new ForbiddenException("养护作业或原发布人的可执行范围已变化");
class PublisherBusy extends Error {}

function currentJob({ tenantId, workspaceId }: Scope) {
  const identity = getRequestIdentity();
  if (!hasRentalBusinessTenantFence() || identity?.userId !== RENTAL_DUE_JOB_OPERATOR || identity.audience !== undefined
    || identity.tenantId !== tenantId || identity.workspaceId !== workspaceId) throw unavailable();
}

/** 复用成员、角色和权限的原锁序。发布人只作为规则授权依据，工单创建者始终为登记作业。 */
async function publisher(tx: Tx, auth: Auth, scope: Scope, row: Publication): Promise<PreventiveActor> {
  const { tenantId, workspaceId } = scope, userId = row.recordedBy;
  const [assignment] = await tx.$queryRaw<{ state: string; revision: bigint; operationId: string }[]>(sql`
    SELECT state,revision,operation_id AS "operationId" FROM platform_member_core_assignments
    WHERE tenant_id=${tenantId} AND core_id=${RENTAL_CORE_ID} AND user_id=${userId} FOR SHARE NOWAIT`);
  if (!assignment || MemberCoreAssignmentSchema.safeParse({ ...assignment, revision: Number(assignment.revision),
    tenantId, coreId: RENTAL_CORE_ID, userId }).data?.state !== "assigned") throw unavailable();
  await lockWaitApprover(tx, scope, userId);
  const principal = await auth.resolveTrustedWorkspacePrincipal({ tenantId, workspaceId, userId }, tx);
  const user = principal?.user;
  if (!principal?.workspaceValid || principal.workspaceId !== workspaceId || !user?.isActive || user.id !== userId
    || user.tenantId !== tenantId || user.isSaasAdmin || user.mustChangePassword || !user.dataScope || !user.locationScope)
    throw unavailable();
  const permitted = (code: string) => user.permissions.includes(code) || user.permissions.includes("*");
  if (!canPublishAutomatic(user.dataScope === "own", permitted)) throw unavailable();
  const coverage = await resolveUserBusinessLocationScope(user, workspaceId, user.locationScope, tx);
  if (coverage.mode === "selected" && !coverage.locationIds.includes(row.locationId)) throw unavailable();
  const allowed = (code: string) => code === "rental-core:maintenance:manage" || code === "rental-os:order:view" && permitted(code);
  return { tenantId, workspaceId, actorId: RENTAL_DUE_JOB_OPERATOR, audience: "scan_preventive", allowed,
    locations: coverage.mode === "selected" ? coverage.locationIds : undefined, own: false, canAdoptDefaults: false,
    current: () => currentJob(scope), site: id => { if (id !== row.locationId) throw unavailable(); } };
}

async function processPlan(tx: Tx, services: PreventiveServices, auth: Auth, scope: Scope, row: Publication, take: number) {
  currentJob(scope);
  await lockRentalBusinessTenant(tx, scope.tenantId);
  await services.entitlement(tx, scope, RENTAL_INDUSTRY_FEATURES.preventiveMaintenance);
  let actor: PreventiveActor;
  try {
    actor = await publisher(tx, auth, scope, row);
  } catch (error) {
    // 员工请求可能先持身份锁。仅在写入前的授权锁竞争时退出事务，下轮从生效版重新核权。
    if (isPrismaKnownRequestError(error) && error.code === "P2010" && error.meta?.code === "55P03")
      throw new PublisherBusy();
    throw error;
  }
  const { binding } = await lockActiveCategoryBinding(tx, scope.tenantId, scope.workspaceId);
  const active = (await planVersions(tx, actor, row.planId))?.active;
  if (!active || active.revision !== row.revision || active.recordedBy !== row.recordedBy || active.plan.target.kind === "lot"
    || active.basis.adoptionRevision !== binding.adoptionRevision || active.basis.categoryVersionId !== binding.categoryVersionId) return;
  const projects = active.plan.projects.filter(project => project.automaticWorkOrder);
  const enabled = new Set(projects.map(project => project.id));
  if (!enabled.size) return;
  const location = await tx.rentalFulfillmentLocation.findFirst({ where: { ...scope, id: row.locationId, status: "enabled" }, select: { id: true } });
  if (!location) return;
  const plan = { ...active.plan, projects, baselines: active.plan.baselines.filter(item => enabled.has(item.projectId)) };
  const basis = { ...active.basis, projects: active.basis.projects.filter(project => enabled.has(project.id)) };
  const at = await preventiveClock(tx);
  const { rows } = await observePreventive(tx, services, actor, row.planId, row.revision, plan, basis, at, "preview");
  const due = rows.filter(item => item.phase === "due" || item.phase === "overdue");
  if (await openDue(tx, actor, active, at, due)) {
    const access = services.foundation.coreFacts.preventiveSources(tx, scope.tenantId, scope.workspaceId);
    await markPending(tx, actor, row.planId, due, access.workWhere());
  }
  // 只处理本版第一次安排。原工单取消、手工处理、旧版本未结和作业已拒绝都不能另开一张。
  const pending = new Map(due.filter(item => item.pendingRevision === row.revision && !item.executionRevision
    && item.automaticOperationId === automaticOperation(item.cycleId)).map(item => [item.cycleId, item]));
  for (const cycleId of await unattemptedCycles(tx, actor, [...pending.keys()], take)) {
    const item = pending.get(cycleId)!;
    await executePreventive(tx, actor, services, automaticRequest(active, item.target.id, cycleId), () => preventiveClock(tx), async tasks => {
      const [task] = tasks;
      if (tasks.length !== 1 || !task.project.automaticWorkOrder || task.version.revision !== active.revision
        || task.observation.automaticOperationId !== item.automaticOperationId || task.event) throw lostPlan();
      verifyPendingTask(task, item);
    });
  }
  await enterPreventive(services, tx, actor);
}

/** 分页游标只调节轮询顺序。每份计划单独持锁核当前授权、规则和周期，实例重启仍由原收据裁定。 */
export function createPreventiveScan(services: PreventiveServices, auth: Auth) {
  const cursors = new Map<string, string>();
  return async (tenantId: string, workspaceId: string) => {
    const scope = { tenantId, workspaceId }, key = JSON.stringify([tenantId, workspaceId]);
    const after = cursors.get(key);
    currentJob(scope);
    const page = await services.database.$transaction(async (tx: Tx) => {
      await lockRentalBusinessTenant(tx, tenantId);
      return tx.$queryRaw<Publication[]>(sql`WITH active AS (
        SELECT DISTINCT ON ("planId") "planId",revision,"recordedBy","locationId",action,body
        FROM rental_preventive_versions WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
          AND action<>'draft' ${after ? sql`AND "planId">${after}` : sql``} ORDER BY "planId",revision DESC
      ) SELECT "planId",revision,"recordedBy","locationId" FROM active WHERE action='activate'
        AND body#>'{plan,projects}' @> '[{"automaticWorkOrder":true}]'::jsonb
        ORDER BY "planId" LIMIT ${RENTAL_DUE_JOB_BATCH_SIZE + 1}`);
    });
    const plans = page.slice(0, RENTAL_DUE_JOB_BATCH_SIZE);
    if (page.length > plans.length) cursors.set(key, plans[plans.length - 1].planId);
    else cursors.delete(key);
    let failure: unknown;
    for (const plan of plans) {
      try {
        await services.database.$transaction((tx: Tx) => processPlan(tx, services, auth, scope, plan,
          Math.min(5, Math.floor(RENTAL_DUE_JOB_BATCH_SIZE / plans.length))), { isolationLevel: "ReadCommitted", timeout: 15000 });
      } catch (error) {
        if (error instanceof PublisherBusy || error instanceof ForbiddenException || error instanceof NotFoundException) continue;
        failure ??= error;
      }
    }
    if (failure) throw failure;
  };
}
