/** 已验签保险回调的独立原对象事务。只交原接收器追加观察，不提供通用事务、身份或 HTTP 准入。
 * Tenant/Core → Order → Workspace/原配置；真实适配器验签在锁外，配置与原申请在同一事务重核。 */
import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { CoreAccessError } from "@rental-os/core-host";
import type { SubscriptionService } from "@rental-os/platform-server/subscription";
import { createRentalIndustryEntitlement } from "./industry-entitlements";
import { receiveInsuranceClaimCallback, readInsuranceClaimCallbackOriginal, verifiedInsuranceClaimCallback } from "./insurance-claim-callback";
import type { InsuranceClaimCallbackReceipt } from "./insurance-claim";
import type { InsuranceClaimVerifiedCallback } from "./insurance-claim-ports";
import { createRentalProviderCallbackTransaction, type RentalProviderCallbackDependencies } from "./rental-provider-callback-transaction";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { insuranceBinding, type InsuranceBinding, type InsuranceCallbackReceipt } from "./rental-insurance";
import { callbackRequest, readInsuranceCallbackOriginal, receiveRentalInsuranceCallback, verifiedInsuranceCallback } from "./rental-insurance-callback";
import type { InsuranceCallbackAuthority, InsuranceCallbackRequest, InsuranceScope, InsuranceVerifiedCallback, RentalInsuranceProvider } from "./rental-insurance-ports";

export interface RentalInsuranceCallbackDependencies extends RentalProviderCallbackDependencies {
  subscriptions: Pick<SubscriptionService, "readCategoryCommercialContext">;
  /** 必须与原 Rental 应用登记同一真实参加者。availability 仅在事务内读取原本地配置。 */
  provider: RentalInsuranceProvider;
}

export interface RentalInsuranceCallbackAccess {
  receivePolicy(input: InsuranceCallbackRequest): Promise<InsuranceCallbackReceipt>;
  receiveClaim(input: InsuranceCallbackRequest): Promise<InsuranceClaimCallbackReceipt>;
}

type Verified = { kind: "policy"; subject: InsuranceVerifiedCallback }
  | { kind: "claim"; subject: InsuranceClaimVerifiedCallback };
type Invocation = {
  active: boolean; kind: Verified["kind"];
  provider: string; integrationId: string; verified?: Verified; used: boolean;
  originalBinding?: InsuranceBinding;
};
const unavailable = () => new ServiceUnavailableException("原保险参加者、验签或独立回调事务尚未就绪");
const deny = (message: string): never => { throw new CoreAccessError("denied", message); };

/** 宿主须自行登记真实参加者与原字节路由。没有该参加者的真实验签结果，两个入口均不能取得事务。
 * 不返回 callbackAuthority/withOriginal，避免持有接收器的调用方另传 subject 或事务工作。 */
export function createRentalInsuranceCallbackAccess(input: RentalInsuranceCallbackDependencies): RentalInsuranceCallbackAccess {
  if (typeof input?.database?.$transaction !== "function" || typeof input.deploymentForTransaction !== "function"
    || typeof input.subscriptions?.readCategoryCommercialContext !== "function" || typeof input.provider?.availability !== "function")
    throw unavailable();
  const provider = input.provider, claims = provider.claims;
  // 保留参加者实例的 this，不复制原型，也不把业务提交/查询端口提供给回调入口。
  const verifyPolicy = provider.verifyCallback?.bind(provider), verifyClaim = claims?.verifyCallback?.bind(claims);
  const availability = provider.availability.bind(provider);
  const entitlement = createRentalIndustryEntitlement<Prisma.TransactionClient>(input.subscriptions);
  const calls = new AsyncLocalStorage<Invocation>();
  const invocation = (kind?: Verified["kind"]) => {
    transactions.assertCurrent();
    const entry = calls.getStore();
    if (!entry?.active || kind !== undefined && entry.kind !== kind) return deny("保险回调不能切换或续用本次验签范围");
    return entry;
  };
  const evidence = () => {
    const entry = invocation(), verified = entry.verified;
    if (!verified || verified.kind !== entry.kind
      || verified.subject.observation.binding.provider !== entry.provider
      || verified.subject.observation.binding.integrationId !== entry.integrationId)
      return deny("保险回调缺少本次原签名和原商户证据");
    return { entry, verified };
  };
  const readOriginal = async (tx: Prisma.TransactionClient) => {
    const { entry, verified } = evidence();
    const binding = verified.kind === "policy"
      ? (await readInsuranceCallbackOriginal(tx, verified.subject)).original.binding
      : (await readInsuranceClaimCallbackOriginal(tx, verified.subject)).original.request.binding;
    if (entry.originalBinding && hash(entry.originalBinding) !== hash(binding)) return deny("保险回调原申请配置已变化");
    entry.originalBinding = structuredClone(binding);
    evidence();
  };
  const assertConfiguration = async (tx: Prisma.TransactionClient) => {
    const { entry, verified: { subject } } = evidence();
    const original = entry.originalBinding;
    if (!original || hash(original) !== hash(subject.observation.binding)) return deny("保险回调原申请尚未核准");
    const scope = { tenantId: subject.tenantId, workspaceId: subject.workspaceId, orderId: subject.orderId };
    const current = await availability(tx, scope, structuredClone(original));
    if (current.status !== "available" || hash(insuranceBinding.parse(current.binding)) !== hash(original)) throw unavailable();
    evidence();
  };
  const transactions = createRentalProviderCallbackTransaction<Verified["subject"]>(input, {
    subject: () => evidence().verified.subject, readOriginal, configuration: assertConfiguration
  });
  const authority = <T extends InsuranceScope & { insuranceId: string }>(kind: Verified["kind"]): InsuranceCallbackAuthority<T> => ({
    async withOriginal(subject, consume) {
      const entry = invocation(kind);
      if (entry.used || !entry.verified || !isDeepStrictEqual(subject, entry.verified.subject) || typeof consume !== "function")
        return deny("保险回调只能消费本次已验签的完整原对象一次");
      entry.used = true;
      return transactions.withOriginal(entry.verified.subject, consume);
    }
  });
  const policyProvider = {
    availability, callbackAuthority: authority<InsuranceVerifiedCallback>("policy"),
    async verifyCallback(raw: Readonly<InsuranceCallbackRequest>, signal: AbortSignal) {
      const entry = invocation("policy");
      if (!verifyPolicy || entry.verified || entry.used) throw unavailable();
      signal.throwIfAborted();
      const value = await verifyPolicy(raw, signal);
      signal.throwIfAborted();
      invocation("policy");
      const subject = verifiedInsuranceCallback.safeParse(value).data;
      signal.throwIfAborted();
      if (!subject) return null;
      entry.verified = { kind: "policy", subject: structuredClone(subject) };
      return subject;
    }
  };
  const claimProvider = {
    availability, claims: { callbackAuthority: authority<InsuranceClaimVerifiedCallback>("claim"),
      async verifyCallback(raw: Readonly<InsuranceCallbackRequest>, signal: AbortSignal) {
        const entry = invocation("claim");
        if (!verifyClaim || entry.verified || entry.used) throw unavailable();
        signal.throwIfAborted();
        const value = await verifyClaim(raw, signal);
        signal.throwIfAborted();
        invocation("claim");
        const subject = verifiedInsuranceClaimCallback.safeParse(value).data;
        signal.throwIfAborted();
        if (!subject) return null;
        entry.verified = { kind: "claim", subject: structuredClone(subject) };
        return subject;
      }
    }
  };
  const run = <T>(kind: Verified["kind"], raw: InsuranceCallbackRequest, consume: (request: InsuranceCallbackRequest) => Promise<T>) => {
    if (calls.getStore()) return Promise.reject(new CoreAccessError("denied", "保险回调不能嵌套或续用原请求"));
    const request = callbackRequest(raw);
    const entry: Invocation = { active: true, kind, provider: request.provider, integrationId: request.integrationId, used: false };
    return transactions.run(() => calls.run(entry, async () => {
      try { return await consume(request); }
      finally { entry.active = false; entry.verified = undefined; entry.originalBinding = undefined; }
    }));
  };
  return Object.freeze({
    receivePolicy(raw: InsuranceCallbackRequest) { return run("policy", raw, request => receiveRentalInsuranceCallback(entitlement, policyProvider, request)); },
    receiveClaim(raw: InsuranceCallbackRequest) { return run("claim", raw, request => receiveInsuranceClaimCallback(entitlement, claimProvider, request)); }
  });
}
