/** 调度权与原订单、调拨权独立。人员排班也须当前成员与全部原地点获权，派单不授予额外订单范围。 */
import { ForbiddenException, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { empty, sqltag as sql } from "@prisma/client/runtime/library";
import { MemberCoreAssignmentSchema } from "@rental-os/core-contracts";
import { getRequestLocationIds, type HumanRequestIdentity } from "@rental-os/platform-server/request-identity";
import { isDeepStrictEqual } from "node:util";
import { getRentalHumanRequestIdentity } from "./server-fact-context";
import { resolveUserBusinessLocationScope } from "./business-location-scope";
import { RENTAL_CORE_ID } from "./core-identity";
import { lockWaitApprover } from "./waitlist-authority";
import { requestRentalOrderVisibilityWhere } from "./postgres-core-facts";
import { hasRentalBusinessTenantFence, lockRentalBusinessTenant } from "./postgres-business-fence";
import { RENTAL_INDUSTRY_FEATURES, type RentalIndustryEntitlement } from "./industry-entitlements";
import type { RentalApplication } from "./application";
import type { DispatchExternalAdapters } from "./transport-dispatch-adapters";
import { DISPATCH_EXECUTE, DISPATCH_MANAGE, DISPATCH_RESOURCE, DISPATCH_VIEW, type DispatchPlan } from "./transport-dispatch";

export type DispatchTx = Prisma.TransactionClient;
export type DispatchServices = Pick<RentalApplication, "database" | "authSource" | "foundation"> & {
  primary?: RentalApplication["primary"];
  entitlement: RentalIndustryEntitlement<DispatchTx>;
  fileAccess: Pick<RentalApplication["integrations"]["fileAccess"], "assertRead">;
  clientAuth?: Pick<RentalApplication["client"]["auth"], "lockCurrentSession">;
  external?: DispatchExternalAdapters;
};
const inactive = () => new ForbiddenException("当前身份、经营空间或调度权限不可用");

/** 普通订单按任一端可见。运输读取须在加载地址、包裹和分配前收窄到两端，未另约归还店沿原履约店。 */
function dispatchOrderScope(userId: string, dataScope: NonNullable<HumanRequestIdentity["dataScope"]>,
  locations: string[] | undefined): Prisma.RentalOrderWhereInput {
  const original = requestRentalOrderVisibilityWhere({ getRequestUserId: () => userId, getRequestDataScope: () => dataScope,
    getRequestLocationIds: () => locations });
  if (!locations) return original;
  return { AND: [original, { fulfillmentLocationId: { in: locations },
    OR: [{ returnLocationId: null }, { returnLocationId: { in: locations } }] }] };
}

export function dispatchActor(permission: string) {
  const identity = structuredClone(getRentalHumanRequestIdentity()), locations = structuredClone(getRequestLocationIds());
  const allowed = (code: string) => !!identity?.permissions?.some(value => value === "*" || value === code);
  if (!hasRentalBusinessTenantFence() || !identity?.tenantId || !identity.workspaceId || !identity.userId || identity.isSaasAdmin
    || identity.audience !== "operator" && identity.audience !== "staff" || !identity.dataScope || !identity.locationScope
    || identity.dataScope === "organization" && identity.locationScope.mode !== "selected"
    || identity.locationScope.mode === "selected" && !locations?.length || !allowed(DISPATCH_VIEW) || !allowed(permission)) throw inactive();
  const { tenantId, workspaceId, userId, audience } = identity;
  const own = identity.dataScope === "own";
  const orderWhere = dispatchOrderScope(userId, identity.dataScope, locations);
  const site = (id: string) => {
    if (!id || locations && !locations.includes(id)) throw new ForbiddenException("路线涉及未获权地点");
  };
  const managesRoute = (createdBy: string) => allowed(DISPATCH_MANAGE) && (!own || createdBy === userId);
  const route = (plan: DispatchPlan, createdBy: string, driverId = plan.driverId, offeredDriverId?: string) => {
    site(plan.locationId);
    // 兼任司机的本人范围调度员可以执行他人派来的任务，改派和取消仍须有该路线的管理范围。
    const assigned = permission !== DISPATCH_MANAGE && allowed(DISPATCH_EXECUTE) && (driverId === userId || offeredDriverId === userId);
    if (!allowed("rental-os:order:view") || !(managesRoute(createdBy) || assigned))
      throw new NotFoundException("当前范围未找到路线");
  };
  const current = () => {
    if (!isDeepStrictEqual(identity, getRentalHumanRequestIdentity()) || !isDeepStrictEqual(locations, getRequestLocationIds())) throw inactive();
  };
  return { tenantId, workspaceId, userId, audience, own, locations, orderWhere, site, route, managesRoute, allowed, current };
}
export type DispatchActor = ReturnType<typeof dispatchActor>;

export async function enterDispatch(tx: DispatchTx, actor: DispatchActor, services: DispatchServices, original: boolean) {
  actor.current();
  await lockRentalBusinessTenant(tx, actor.tenantId);
  if (!original) await services.entitlement(tx, actor, RENTAL_INDUSTRY_FEATURES.dispatch);
  const workspace = await tx.businessWorkspace.findFirst({ where: { tenantId: actor.tenantId, id: actor.workspaceId,
    status: "ACTIVE" }, select: { id: true } });
  if (!workspace) throw inactive();
  actor.current();
}

export async function checkDriver(tx: DispatchTx, actor: DispatchActor, services: DispatchServices, userId: string,
  sites: Iterable<string>, orderIds: string[], writing: boolean) {
  const { tenantId, workspaceId } = actor;
  // 请求门禁只覆盖操作人。核定或派给他人时，须在同一事务核接单人的 Core 分配并持有成员、角色撤权依据。
  if (userId !== actor.userId) {
    const [assignment] = await tx.$queryRaw<{ state: string; revision: bigint; operationId: string }[]>(sql`
      SELECT state,revision,operation_id AS "operationId" FROM platform_member_core_assignments
      WHERE tenant_id=${tenantId} AND core_id=${RENTAL_CORE_ID} AND user_id=${userId}
      ${writing ? sql`FOR SHARE NOWAIT` : empty}`);
    if (!assignment || MemberCoreAssignmentSchema.safeParse({ ...assignment, revision: Number(assignment.revision),
      tenantId, coreId: RENTAL_CORE_ID, userId }).data?.state !== "assigned")
      throw new ForbiddenException("接单人当前没有租赁业务使用权");
    if (writing) {
      try { await lockWaitApprover(tx, actor, userId); }
      catch (error) {
        if (error instanceof ForbiddenException) throw new ForbiddenException("接单人的空间成员或角色不可用");
        throw error;
      }
    }
  }
  const principal = await services.authSource.resolveTrustedWorkspacePrincipal({ tenantId, workspaceId, userId }, tx);
  const user = principal?.user;
  if (!principal?.workspaceValid || principal.workspaceId !== workspaceId || !user?.isActive || user.tenantId !== tenantId
    || user.isSaasAdmin || user.mustChangePassword || !user.locationScope || !user.dataScope || user.id !== userId
    || ![DISPATCH_VIEW, DISPATCH_EXECUTE, "rental-os:order:view"].every(code => user.permissions.includes(code) || user.permissions.includes("*")))
    throw new ForbiddenException("接单人缺少有效成员、调度执行或原订单权限");
  const scope = await resolveUserBusinessLocationScope(user, workspaceId, user.locationScope, tx);
  if (scope.mode === "selected" && [...sites].some(id => !scope.locationIds.includes(id)))
    throw new ForbiddenException("接单人的授权地点未覆盖整条路线");
  if (orderIds.length && user.dataScope === "own") {
    const visibility = dispatchOrderScope(userId, user.dataScope, scope.mode === "selected" ? scope.locationIds : undefined);
    const count = await tx.rentalOrder.count({ where: { tenantId, workspaceId, id: { in: orderIds }, AND: [visibility] } });
    if (count !== new Set(orderIds).size) throw new ForbiddenException("接单人的本人范围未覆盖原订单");
  }
}

export function resourceAuthority(actor: DispatchActor) {
  if (actor.own || !actor.allowed(DISPATCH_RESOURCE) && !actor.allowed(DISPATCH_MANAGE)) throw inactive();
}
