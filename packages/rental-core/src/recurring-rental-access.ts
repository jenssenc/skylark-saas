/** 个人从正式 Client 会话进入。经营端的角色、客户、地点、报价、原订单和资金权限各自核定。 */
import { ForbiddenException, NotFoundException } from "@nestjs/common";
import { getRequestDataScope, getRequestIdentity, getRequestLocationIds, getRequestUserId } from "@rental-os/platform-server/request-identity";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { requestRentalOrderVisibilityWhere } from "./postgres-core-facts";
import { hasRentalBusinessTenantFence, lockRentalBusinessTenant } from "./postgres-business-fence";
import { requestFingerprint } from "./postgres-idempotency";
import { RENTAL_INDUSTRY_FEATURES, type RentalIndustryEntitlement } from "./industry-entitlements";
import { CYCLE_VIEW, CYCLE_BILL, CYCLE_MANAGE, CYCLE_RECONCILE, CYCLE_CONTACT } from "./recurring-rental";
import type { ClientRequestContext } from "./client-context";
import type { CycleScope, CycleSources, CycleTx } from "./postgres-recurring-source";

export interface CycleActor extends CycleScope {
  userId: string; audience: "client" | "staff" | "operator"; identityHash: string; client?: ClientRequestContext;
  locations?: readonly string[]; own: boolean; permissions: readonly string[];
}
export function cycleActor(client?: ClientRequestContext): CycleActor {
  const current = getRequestIdentity();
  if (!hasRentalBusinessTenantFence() || !current?.userId || current.isSaasAdmin || !current.tenantId || !current.workspaceId)
    throw new ForbiddenException("周期租赁需要当前经营空间身份");
  const { tenantId, workspaceId, userId, audience } = current;
  const scope = { tenantId, workspaceId, userId, identityHash: requestFingerprint(current) };
  if (client) {
    if (audience !== "client" || client.customerType !== "personal" || client.tenantId !== tenantId
      || client.workspaceId !== workspaceId || client.customerId !== userId) throw new ForbiddenException("只能办理本人周期租赁");
    return { ...scope, client, audience, own: true, permissions: [] };
  }
  const locations = getRequestLocationIds();
  if ((audience !== "operator" && audience !== "staff") || !current.dataScope || !current.locationScope
    || current.dataScope === "organization" && current.locationScope.mode !== "selected"
    || current.locationScope.mode === "selected" && !locations?.length) throw new ForbiddenException("经营范围未授权");
  const actor = { ...scope, audience, own: current.dataScope === "own", locations: locations?.slice(), permissions: current.permissions ?? [] } satisfies CycleActor;
  cyclePermit(actor,CYCLE_VIEW);
  return actor;
}
export function cycleAllowed(actor: CycleActor, permission: string) {
  const required = [CYCLE_VIEW, permission, "rental-os:order:view", "rental-os:member:view"];
  if (permission === CYCLE_MANAGE) required.push("rental-os:order:operate");
  if (permission === CYCLE_CONTACT) required.push("rental-os:finance:view", "rental-os:order:operate");
  if (permission === CYCLE_BILL || permission === CYCLE_RECONCILE) required.push("rental-os:finance:view", "rental-os:order:settle");
  if (permission === CYCLE_RECONCILE) required.push("rental-os:finance:reconcile");
  return !actor.client && required.every(code => actor.permissions.includes(code) || actor.permissions.includes("*"));
}
export function cyclePermit(actor: CycleActor,permission: string) {
  if (!cycleAllowed(actor,permission))
    throw new ForbiddenException("缺少周期协议或原业务权限");
}

export class CycleAccess {
  constructor(readonly sources: CycleSources, private readonly entitlement: RentalIndustryEntitlement<CycleTx>) {}
  async enter(tx: CycleTx, actor: CycleActor, original = false) {
    const lease = actor.client && await this.sources.client.auth.lockCurrentSession(tx,actor.client);
    const check = async () => {
      await lockRentalBusinessTenant(tx,actor.tenantId);
      if (!original) await this.entitlement(tx,actor,RENTAL_INDUSTRY_FEATURES.recurringRental);
      const current = cycleActor(actor.client);
      if (current.identityHash !== actor.identityHash || JSON.stringify(current.locations) !== JSON.stringify(actor.locations))
        throw new ForbiddenException("当前授权已变化");
      if (lease && (await lease.revalidate()).membershipStatus !== "active" && !original) throw new ForbiddenException("会员状态不可办理周期协议");
    };
    await check(); return check;
  }
  run<T>(actor: CycleActor, work: (tx: CycleTx) => Promise<T>, original = false, writing = false) {
    return this.sources.database.$transaction(async (tx: CycleTx) => {
      const check = await this.enter(tx,actor,original);
      const value = await work(tx); await check(); return value;
    }, { isolationLevel: writing ? "ReadCommitted" : "RepeatableRead", timeout: 15000 });
  }
  scope(actor: CycleActor) {
    const { tenantId, workspaceId, userId, locations } = actor;
    const customers = actor.client ? sql`SELECT ${userId}::text` : this.sources.customers.customerOperations.waitlistCustomerScope(tenantId, workspaceId);
    const corporate = cycleAllowed(actor,"rental-os:corporate:view") || cycleAllowed(actor,"rental-os:corporate:manage");
    return sql`a."tenantId"=${tenantId} AND a."workspaceId"=${workspaceId}
      ${customers ? sql`AND a."customerId" IN (${customers})` : sql``}
      ${actor.client ? sql`` : sql`AND (a.plan->'enterprisePayer' IS NULL OR (${corporate} AND EXISTS (
        SELECT 1 FROM rental_quotes q WHERE q."tenantId"=a."tenantId" AND q."workspaceId"=a."workspaceId" AND q.id=a."quoteId"
          AND q."membershipSnapshot"->>'personalCustomerId'=a."customerId" AND q."membershipSnapshot"->'enterpriseContractAndPayer'='true'::jsonb
          ${customers ? sql`AND q."membershipSnapshot"->>'corporateCustomerId' IN (${customers})` : sql``})))`}
      ${locations ? sql`AND a.places <@ CAST(${JSON.stringify(locations)} AS JSONB)` : sql``}
      ${actor.own && !actor.client ? sql`AND a."createdBy"=${userId} AND (a."orderId" IS NULL OR EXISTS (
        SELECT 1 FROM rental_orders o WHERE o."tenantId"=a."tenantId" AND o."workspaceId"=a."workspaceId" AND o.id=a."orderId"
        AND (o."createdBy"=${userId} OR EXISTS (SELECT 1 FROM rental_work_orders w WHERE w."tenantId"=o."tenantId"
          AND w."workspaceId"=o."workspaceId" AND w."orderId"=o.id AND (w."createdBy"=${userId} OR w."assigneeId"=${userId})))))` : sql``}`;
  }
  async customer(tx: CycleTx, actor: CycleActor, customerId: string) {
    if (actor.client) {
      if (actor.userId !== customerId) throw new NotFoundException("周期协议不存在");
      return;
    }
    await this.sources.customers.customerOperations.assertWaitlistCustomerAccess(tx,actor.tenantId,actor.workspaceId,customerId);
    const scope = this.sources.customers.customerOperations.waitlistCustomerScope(actor.tenantId,actor.workspaceId);
    if (scope) {
      const [hit] = await tx.$queryRaw<{visible:boolean}[]>(sql`SELECT ${customerId}::text IN (${scope}) AS visible`);
      if (hit?.visible !== true) throw new NotFoundException("协议客户不在当前可见范围");
    }
  }
  async order(tx: CycleTx, actor: CycleActor, orderId: string, customerId: string) {
    const order = await tx.rentalOrder.findFirst({ where: { tenantId: actor.tenantId, workspaceId: actor.workspaceId, id: orderId, customerId,
      ...(actor.client ? {} : requestRentalOrderVisibilityWhere({ getRequestDataScope,getRequestLocationIds,getRequestUserId })) },
      select: { id: true, quoteId: true, currency: true, createdAt: true, status: true, finalPayableAmount: true, updatedAt: true,
        fulfillmentLocationId: true, startAt: true, endAt: true, membershipSnapshot: true, payerSubjectCustomerId:true,
        contractSubjectCustomerId:true, effectiveEndAt: true, cancelledAt: true, completedAt: true } });
    if (!order) throw new NotFoundException("协议原单不可见");
    return order;
  }
}
