/** 只从原签名会话或当前员工 ALS 建立候补范围。员工授权、客户关系、地点和委托必须同时成立。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import type { Prisma, PrismaClient } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { getRequestIdentity, getRequestLocationIds } from "@rental-os/platform-server/request-identity";
import type { ClientRequestContext } from "./client-context";
import type { CustomerOperationsService } from "./postgres-customer-governance";
import type { ClientAuthService } from "./postgres-client-auth";
import { hasRentalBusinessTenantFence, lockRentalBusinessTenant } from "./postgres-business-fence";
import { requestFingerprint } from "./postgres-idempotency";
import { postgresUtc } from "./postgres-utc";
import { RENTAL_INDUSTRY_FEATURES, type RentalIndustryEntitlement } from "./industry-entitlements";
import { WAITLIST_MANAGE, WAITLIST_NOTIFY, WAITLIST_VIEW, type WaitlistDelegated, type WaitlistDemand } from "./waitlist";
import { waitItems, waitLocations } from "./waitlist-validation";
import { canManageWorkspaceWideNotifications } from "./workbench";

export type WaitTx = Prisma.TransactionClient;
export interface WaitScope { tenantId: string; workspaceId: string }
export interface WaitActor extends WaitScope {
  actorId: string; client?: ClientRequestContext; locations?: readonly string[]; permission: string; identityHash: string;
}
export function waitActor(client?: ClientRequestContext, permission = WAITLIST_VIEW): WaitActor {
  const current = getRequestIdentity();
  if (!hasRentalBusinessTenantFence() || !current?.tenantId || !current.workspaceId || !current.userId || current.isSaasAdmin)
    throw new ForbiddenException("候补需要当前受权的经营空间");
  // 同一用户和地点可能改为本人数据范围，或从后台切到员工端。只在本次办理中比较，不能把会话写入原操作键。
  const scope = { tenantId: current.tenantId, workspaceId: current.workspaceId, actorId: current.userId, permission,
    identityHash: requestFingerprint(current) };
  if (client) {
    if (current.audience !== "client" || client.customerType !== "personal" || client.tenantId !== scope.tenantId
      || client.workspaceId !== scope.workspaceId || client.customerId !== scope.actorId) throw new ForbiddenException("仅本人可办理个人候补");
    return { ...scope, client };
  }
  const permissions = current.permissions ?? [];
  if (!["operator", "staff"].includes(current.audience ?? "") || !current.dataScope || !current.locationScope
    || (current.dataScope === "organization" && current.locationScope.mode !== "selected")
    || ![WAITLIST_VIEW, permission, "rental-os:member:view", ...(permission === WAITLIST_NOTIFY ? ["system:integration:manage"] : [])]
      .every(code => permissions.includes(code) || permissions.includes("*")))
    throw new ForbiddenException("缺少候补操作或客户资料权限");
  const locations = getRequestLocationIds();
  if (current.locationScope.mode === "selected" && !locations?.length) throw new ForbiddenException("没有授权地点");
  if (permission === WAITLIST_NOTIFY && !canManageWorkspaceWideNotifications(current.dataScope, locations))
    throw new ForbiddenException("批量提醒需要原通知管理范围");
  return { ...scope, locations: locations?.slice() };
}
export function assertPlaces(actor: WaitActor, ids: string[]) {
  if (actor.locations && ids.some(id => !actor.locations!.includes(id))) throw new ForbiddenException("候补涉及未授权地点");
}
/** 作业已持工作区锁，不可反向等待员工请求持有的身份锁。竞争时整笔派发准备回滚，
 * 仍由原任务重核；这里只冻结撤权事实，角色和范围仍由原空间读取器解释。 */
export async function lockWaitApprover(tx: WaitTx, { tenantId, workspaceId }: WaitScope, userId: string) {
  const members = await tx.$queryRaw<Array<{ base: string | null; member: string | null }>>(sql`
    SELECT u."roleId" AS base,m."roleId" AS member FROM "User" u JOIN workspace_members m
      ON m."userId"=u.id AND m."tenantId"=u."tenantId"
    WHERE u."tenantId"=${tenantId} AND u.id=${userId} AND m."workspaceId"=${workspaceId} AND m."isActive"
    FOR SHARE OF u,m NOWAIT`);
  if (members.length !== 1) throw new ForbiddenException("候补批次确认人已失去原经营空间资格");
  const linked = await tx.$queryRaw<Array<{ roleId: string }>>(sql`SELECT "roleId" FROM "UserRole"
    WHERE "userId"=${userId} ORDER BY "roleId" FOR SHARE NOWAIT`);
  const ids = [...new Set([members[0].base, members[0].member, ...linked.map(r => r.roleId)].filter(Boolean))];
  if (!ids.length) return;
  const roles = sql`SELECT jsonb_array_elements_text(CAST(${JSON.stringify(ids)} AS JSONB))`;
  const locked = await tx.$queryRaw<Array<{ id: string }>>(sql`SELECT id FROM "Role" WHERE "tenantId"=${tenantId}
    AND id IN (${roles}) ORDER BY id FOR SHARE NOWAIT`);
  if (locked.length !== ids.length) throw new ForbiddenException("候补批次确认人角色不可用");
  await tx.$queryRaw(sql`SELECT p.id FROM "RolePermission" rp JOIN "Permission" p ON p.id=rp."permissionId"
    WHERE rp."roleId" IN (${roles}) ORDER BY rp."roleId",p.id FOR SHARE OF rp,p NOWAIT`);
}
// 预览只需知道能否为这个人查货，不将整批客户的联系方式带出查询。
export function waitCustomerSource({ tenantId, workspaceId }: WaitScope, customerId: ReturnType<typeof sql>) {
  return sql`FROM customer_profiles c
    JOIN customer_accounts a ON a."tenantId"=c."tenantId" AND a."customerId"=c.id
    JOIN customer_memberships m ON m."tenantId"=c."tenantId" AND m."customerId"=c.id
    JOIN client_channel_workspaces w ON w."tenantId"=c."tenantId" AND w."workspaceId"=${workspaceId}
    JOIN business_workspaces b ON b."tenantId"=w."tenantId" AND b.id=w."workspaceId" AND b.status='active'
    WHERE c."tenantId"=${tenantId} AND c.id=${customerId} AND c."customerType"='personal' AND c.status='active'
    AND c."mergedIntoCustomerId" IS NULL AND m.status='active' AND a.status='active' AND w.enabled=TRUE`;
}
export async function waitCustomer(tx: WaitTx, scope: WaitScope, customerId: string) {
  // 本人会话使用主档手机号。两边不一致时不能默认转发到登录号；查货、无短信登记和撤回不依赖号码。
  const [customer] = await tx.$queryRaw<{ phone: string | null; serviceCode: string }[]>(sql`SELECT
    CASE WHEN NOT a."mustChangePassword" AND trim(a."loginPhone") ~ '^[+]?[0-9][0-9 -]{5,24}$'
      AND translate(a."loginPhone",' -','') ~ '^[+]?[0-9]{6,20}$'
      AND translate(c.phone,' -','')=translate(a."loginPhone",' -','') THEN trim(a."loginPhone") END AS phone,
    b.code AS "serviceCode" ${waitCustomerSource(scope, sql`${customerId}`)} FOR SHARE OF c,a,m,w`);
  if (!customer) throw new ForbiddenException("客户、会员或本人渠道当前不可用");
  return customer;
}
export class WaitAuthority {
  // 行锁只能冻结本人撤回，不能冻结时间。记录本事务已核委托的最早截止，仅用于末次拒绝。
  private readonly delegatedUntil = new WeakMap<WaitTx, Date>();
  constructor(readonly db: Pick<PrismaClient, "$transaction">, private readonly auth: ClientAuthService,
    private readonly customers: CustomerOperationsService, readonly entitlement: RentalIndustryEntitlement<WaitTx>,
    private readonly secrets: { fingerprint(value: string): string }) {}

  contactKey(scope: WaitScope, customerId: string, phone: string) {
    return this.secrets.fingerprint(JSON.stringify([scope.tenantId, scope.workspaceId, customerId, "waitlist.sms", phone.trim()]));
  }

  async enter(tx: WaitTx, actor: WaitActor, originalReceipt = false) {
    const { tenantId } = actor;
    // 客户原签名锁必须在 Tenant 共享锁之前。锁在同一个业务事务内持有到最终复验。
    const lease = actor.client && await this.auth.lockCurrentSession(tx, actor.client);
    const check = async () => {
      await lockRentalBusinessTenant(tx, tenantId);
      // 仅回读已提交原号时不重新要求行业选装；仍保留身份、客户、空间、对象和 Core 现行门禁。
      if (!originalReceipt) await this.entitlement(tx, actor, RENTAL_INDUSTRY_FEATURES.waitlist);
      const current = waitActor(actor.client, actor.permission);
      if (current.actorId !== actor.actorId || current.workspaceId !== actor.workspaceId || current.tenantId !== tenantId
        || current.identityHash !== actor.identityHash
        || JSON.stringify(current.locations) !== JSON.stringify(actor.locations)) throw new ForbiddenException("候补权限已变化");
      if (lease && (await lease.revalidate()).membershipStatus !== "active" && !originalReceipt) throw new ForbiddenException("当前会员不可办理候补");
      const deadline = this.delegatedUntil.get(tx);
      if (deadline) {
        const [clock] = await tx.$queryRaw<{ valid: boolean }[]>(sql`SELECT (clock_timestamp() AT TIME ZONE 'UTC')<${postgresUtc(deadline)} AS valid`);
        if (!clock?.valid) throw new ForbiddenException("候补委托已到期，请由本人重新确认");
      }
    };
    await check(); return check;
  }
  run<T>(actor: WaitActor, work: (tx: WaitTx) => Promise<T>, isolationLevel: "ReadCommitted" | "RepeatableRead" = "ReadCommitted") {
    return this.db.$transaction(async tx => {
      const check = await this.enter(tx, actor);
      const result = await work(tx); await check(); return result;
    }, { isolationLevel, timeout: 15000 });
  }
  customerScope(actor: WaitActor) {
    return actor.client ? sql`SELECT ${actor.actorId}::text` : this.customers.waitlistCustomerScope(actor.tenantId, actor.workspaceId);
  }
  async visible(tx: WaitTx, actor: WaitActor, customerId: string, ids: string[]) {
    assertPlaces(actor, ids);
    if (actor.client) {
      if (actor.actorId !== customerId) throw new NotFoundException("候补不存在");
      return;
    }
    await this.customers.assertWaitlistCustomerAccess(tx, actor.tenantId, actor.workspaceId, customerId);
    // 客户主档直读也可能来自合同主体、付款人或使用人关系。候补只认当前队列允许的主档/订单客户，
    // 不能从旧链接、原操作号或本人委托取得列表之外的办理范围。
    const customers = this.customerScope(actor);
    if (customers) {
      const [hit] = await tx.$queryRaw<{ visible: boolean }[]>(sql`SELECT ${customerId}::text IN (${customers}) AS visible`);
      if (hit?.visible !== true) throw new NotFoundException("候补不存在或不在当前客户范围内");
    }
  }
  async delegate(tx: WaitTx, actor: WaitActor, customerId: string, ids: string[], grant?: WaitlistDelegated) {
    // 受托查货、写入和按原号核对共用这道检查。查看权或客户委托本身都不能替代当前岗位代办权。
    if (!actor.client) waitActor(undefined, WAITLIST_MANAGE);
    else if (grant) throw new ForbiddenException("本人不能指定代办客户或委托");
    await this.visible(tx, actor, customerId, ids);
    if (actor.client) return;
    if (!grant || grant.customerId !== customerId || ids.length !== 1) throw new ForbiddenException("代办限本人委托的单个地点");
    const [grantRow] = await tx.$queryRaw<{ expiresAt: Date }[]>(sql`SELECT g."expiresAt" FROM rental_waitlist_delegations g
      WHERE g."tenantId"=${actor.tenantId} AND g."workspaceId"=${actor.workspaceId} AND g.id=${grant.delegationId}
      AND g."customerId"=${customerId} AND g."employeeId"=${actor.actorId} AND g."locationId"=${ids[0]}
      AND g."revokedAt" IS NULL AND g."createdAt"<=(clock_timestamp() AT TIME ZONE 'UTC')
      AND g."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC') FOR SHARE OF g`);
    if (!grantRow) throw new ForbiddenException("原候补委托不存在、已撤销或已到期");
    const previous = this.delegatedUntil.get(tx);
    if (!previous || grantRow.expiresAt < previous) this.delegatedUntil.set(tx, grantRow.expiresAt);
  }
  /** 旧提醒可定位已下架的清单，但不能拿过期清单查货。身份、委托、客户失效仍直接拒绝。 */
  async currentDemand(tx: WaitTx, actor: WaitActor, customerId: string, d: WaitlistDemand, grant?: WaitlistDelegated) {
    const places = waitLocations(d), items = waitItems(d);
    await this.delegate(tx, actor, customerId, places, grant);
    const { tenantId, workspaceId } = actor;
    const contact = await waitCustomer(tx, actor, customerId);
    if (await tx.rentalFulfillmentLocation.count({ where: { tenantId, workspaceId, id: { in: places }, status: "enabled" } }) !== places.length
      || await tx.rentalItemGroup.count({ where: { tenantId, workspaceId, id: { in: items }, status: "enabled" } }) !== items.length
      || (d.deliveryAddressId && !await tx.customerDeliveryAddress.findFirst({ where: { tenantId, customerId, id: d.deliveryAddressId, status: "active" }, select: { id: true } })))
      return undefined;
    return contact;
  }
  async demand(tx: WaitTx, actor: WaitActor, customerId: string, d: WaitlistDemand, grant?: WaitlistDelegated) {
    const contact = await this.currentDemand(tx, actor, customerId, d, grant);
    if (!contact) throw new ConflictException("候补地点、商品或地址不可用，请重新选择");
    return contact;
  }
}
