/** Core 内部的已验签原单事务边界。保险与承运只共用当前租户/部署和锁序，
 * 签名、商户、精确原件及配置仍由各域核准；本模块不从正式包出口提供任意事务执行权。 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@prisma/client";
import { sqltag as sql, type Sql } from "@prisma/client/runtime/library";
import { CoreBindingSchema, CoreScopeReferenceSchema, TenantCoreGrantSchema, isCoreVersionSupported } from "@rental-os/core-contracts";
import { CoreAccessError, coreBindingScopeKey, type CoreDeploymentAvailability } from "@rental-os/core-host";
import type { CoreHostSqlTransaction } from "@rental-os/core-host/postgres";
import { getRequestIdentity } from "@rental-os/platform-server/request-identity";
import { RENTAL_CORE_ID, RENTAL_WORKSPACE_CONTAINER_TYPE } from "./core-identity";
import { RENTAL_DATA_READABLE } from "./data";
import { createRentalBusinessTenantFence, hasRentalBusinessTenantFence, type RentalBusinessTenantTransaction } from "./postgres-business-fence";

export interface RentalProviderCallbackDependencies {
  database: {
    $transaction<T>(consume: (tx: Prisma.TransactionClient) => Promise<T>,
      options: { isolationLevel: "ReadCommitted"; timeout: number }): Promise<T>;
  };
  deploymentForTransaction(reader: Pick<CoreHostSqlTransaction, "$queryRaw">): CoreDeploymentAvailability;
}
type OrderScope = { tenantId: string; workspaceId: string; orderId: string };
type Invocation<S> = {
  active: boolean; identity: ReturnType<typeof getRequestIdentity>; used: boolean; subject?: Readonly<S>;
  transaction?: Prisma.TransactionClient; orderLocked: boolean;
};
const deny = (message: string): never => { throw new CoreAccessError("denied", message); };
const identityUnbound = (identity: ReturnType<typeof getRequestIdentity>) => identity === undefined
  || Object.getPrototypeOf(identity) === Object.prototype && Reflect.ownKeys(identity).length === 0;

/** subject 只能返回本次真实验签后保存在域内的完整原件。readOriginal 在锁内消费前后核原申请，
 * configuration 每次 revalidate 重核原配置；这些本地读口不得外发或执行原业务。 */
export function createRentalProviderCallbackTransaction<S extends OrderScope>(input: RentalProviderCallbackDependencies, domain: {
  subject(): Readonly<S>;
  readOriginal(tx: Prisma.TransactionClient, subject: Readonly<S>): Promise<void>;
  configuration(tx: Prisma.TransactionClient, subject: Readonly<S>): Promise<void>;
}) {
  if (typeof input?.database?.$transaction !== "function" || typeof input.deploymentForTransaction !== "function"
    || typeof domain?.subject !== "function" || typeof domain.readOriginal !== "function" || typeof domain.configuration !== "function")
    throw new CoreAccessError("core_unavailable", "原回调缺少独立事务、部署观察或原件核验");
  const calls = new AsyncLocalStorage<Invocation<S>>();
  const current = () => {
    fence.assertBound();
    const entry = calls.getStore();
    if (!entry?.active || getRequestIdentity() !== entry.identity || !identityUnbound(entry.identity))
      return deny("外部回调不能借用、切换或续用人类及服务身份");
    return entry;
  };
  const evidence = (tx: RentalBusinessTenantTransaction) => {
    const entry = current(), subject = entry.subject;
    if (!subject || !entry.transaction || entry.transaction !== tx || "$transaction" in tx
      || !isDeepStrictEqual(subject, domain.subject())) return deny("外部回调缺少本次完整验签原件和独立原事务");
    return { entry, subject, transaction: entry.transaction };
  };
  const assertParent = async (tx: RentalBusinessTenantTransaction, tenantId: string) => {
    const { subject } = evidence(tx);
    if (tenantId !== subject.tenantId) return deny("外部回调不能切换原租户");
    const tenants = await tx.$queryRaw<Array<{ id: string; status: string }>>(sql`
      SELECT id,status FROM "Tenant" WHERE id=${tenantId} FOR SHARE`);
    if (tenants.length !== 1 || tenants[0].id !== tenantId || tenants[0].status?.toLowerCase() !== "active")
      return deny("外部回调原租户当前不可用");
    const gates = await tx.$queryRaw<Array<{ tenantId: string; coreId: string }>>(sql`
      SELECT tenant_id AS "tenantId",core_id AS "coreId" FROM platform_core_access_locks
      WHERE tenant_id=${tenantId} AND core_id=${RENTAL_CORE_ID} FOR SHARE`);
    if (gates.length !== 1 || gates[0].tenantId !== tenantId || gates[0].coreId !== RENTAL_CORE_ID)
      return deny("外部回调缺少原 Core 门禁");
    const grants = await tx.$queryRaw<Array<{ state: string; revision: bigint | number; operationId: string }>>(sql`
      SELECT state,revision,operation_id AS "operationId" FROM platform_tenant_core_grants
      WHERE tenant_id=${tenantId} AND core_id=${RENTAL_CORE_ID} FOR SHARE`);
    const grant = grants.length === 1 ? TenantCoreGrantSchema.safeParse({ ...grants[0],
      revision: Number(grants[0].revision), tenantId, coreId: RENTAL_CORE_ID }) : undefined;
    // 支付停用善后的原授权不向保险或承运回调传播。
    if (!grant?.success || grant.data.state !== "enabled") return deny("外部回调原 Core 尚未启用");
    const scope = CoreScopeReferenceSchema.parse({ coreId: RENTAL_CORE_ID, tenantId,
      container: { type: RENTAL_WORKSPACE_CONTAINER_TYPE, id: subject.workspaceId } });
    const key = coreBindingScopeKey(scope), scopeHash = createHash("sha256").update(key).digest("hex");
    const bindings = await tx.$queryRaw<Array<{ bindingId: string; revision: bigint | number; dataVersion: string;
      containerType: string; containerId: string }>>(sql`
      SELECT binding_id AS "bindingId",revision,data_version AS "dataVersion",
        container_type AS "containerType",container_id AS "containerId" FROM platform_core_bindings
      WHERE tenant_id=${tenantId} AND core_id=${RENTAL_CORE_ID} AND scope_hash=${scopeHash} FOR SHARE`);
    const binding = bindings.length === 1 ? CoreBindingSchema.safeParse({ coreId: RENTAL_CORE_ID, tenantId,
      bindingId: bindings[0].bindingId, revision: Number(bindings[0].revision), dataVersion: bindings[0].dataVersion,
      container: { type: bindings[0].containerType, id: bindings[0].containerId } }) : undefined;
    if (!binding?.success || coreBindingScopeKey(binding.data) !== key
      || !isCoreVersionSupported(binding.data.dataVersion, RENTAL_DATA_READABLE))
      return deny("外部回调原空间绑定或数据版本不可用");
    const reader: Pick<CoreHostSqlTransaction, "$queryRaw"> = { async $queryRaw<T>(query: TemplateStringsArray | Sql, ...values: unknown[]) {
      return tx.$queryRaw<T>("raw" in query ? sql(query, ...values) : query);
    } };
    await input.deploymentForTransaction(reader).requireAvailable(RENTAL_CORE_ID, tenantId);
    evidence(tx);
  };
  const assertOrder = async (tx: RentalBusinessTenantTransaction, tenantId: string, workspaceId: string, orderId: string) => {
    const { entry, subject } = evidence(tx);
    if (!entry.orderLocked || tenantId !== subject.tenantId || workspaceId !== subject.workspaceId || orderId !== subject.orderId)
      return deny("外部回调不能切换原订单或未锁定对象");
  };
  const assertWorkspace = async (tx: RentalBusinessTenantTransaction) => {
    const { subject } = evidence(tx);
    await assertOrder(tx, subject.tenantId, subject.workspaceId, subject.orderId);
    const rows = await tx.$queryRaw<Array<{ id: string; tenantId: string; status: string }>>(sql`
      SELECT id,"tenantId",status FROM business_workspaces
      WHERE "tenantId"=${subject.tenantId} AND id=${subject.workspaceId} FOR UPDATE`);
    if (rows.length !== 1 || rows[0].id !== subject.workspaceId || rows[0].tenantId !== subject.tenantId
      || rows[0].status?.toLowerCase() !== "active") return deny("外部回调原经营空间不可用");
    evidence(tx);
  };
  const assertOperation = async (tx: RentalBusinessTenantTransaction, tenantId: string, workspaceId: string, orderId?: string) => {
    const { subject, transaction } = evidence(tx);
    if (workspaceId !== subject.workspaceId || orderId !== subject.orderId) return deny("外部回调不能扩大原操作范围");
    await assertParent(tx, tenantId);
    await assertWorkspace(tx);
    await domain.configuration(transaction, subject);
    evidence(tx);
  };
  const fence = createRentalBusinessTenantFence(assertParent, undefined, assertOperation, assertOrder);
  return Object.freeze({
    assertCurrent() { current(); },
    async withOriginal<T>(value: Readonly<S>, consume: (tx: Prisma.TransactionClient, revalidate: () => Promise<void>) => Promise<T>): Promise<T> {
      const entry = current();
      if (entry.used || typeof consume !== "function" || !isDeepStrictEqual(value, domain.subject()))
        return deny("外部回调只能消费本次已验签的完整原对象一次");
      const subject = structuredClone(value);
      entry.subject = subject; entry.used = true;
      let entered = false;
      return input.database.$transaction(async tx => {
        if (entered) return deny("外部回调原事务不能重复进入");
        entered = true; entry.transaction = tx;
        try {
          await assertParent(tx, subject.tenantId);
          const orders = await tx.$queryRaw<Array<{ id: string }>>(sql`SELECT id FROM rental_orders
            WHERE "tenantId"=${subject.tenantId} AND "workspaceId"=${subject.workspaceId} AND id=${subject.orderId} FOR UPDATE`);
          if (orders.length !== 1 || orders[0].id !== subject.orderId) return deny("外部回调缺少同范围原订单");
          entry.orderLocked = true;
          await assertWorkspace(tx);
          await domain.readOriginal(tx, subject);
          await domain.configuration(tx, subject);
          evidence(tx);
          const revalidate = () => assertOperation(tx, subject.tenantId, subject.workspaceId, subject.orderId);
          const result = await consume(tx, revalidate);
          await domain.readOriginal(tx, subject);
          await revalidate();
          return result;
        } finally { entry.transaction = undefined; entry.orderLocked = false; }
      }, { isolationLevel: "ReadCommitted", timeout: 15000 });
    },
    run<T>(consume: () => Promise<T>): Promise<T> {
      if (hasRentalBusinessTenantFence() || calls.getStore() || !identityUnbound(getRequestIdentity()))
        return Promise.reject(new CoreAccessError("denied", "外部回调不能嵌套或借用现有应用及业务身份"));
      const entry: Invocation<S> = { active: true, identity: getRequestIdentity(), used: false, orderLocked: false };
      return calls.run(entry, () => fence.run(async () => {
        try { return await consume(); }
        finally { entry.active = false; }
      }));
    }
  });
}
