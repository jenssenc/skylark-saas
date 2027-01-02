/** 承运回调的独立原单事务入口。只接收真实参加者验证的原字节，复用原接收器留存运输观察；
 * 不提供身份、任意事务、HTTP 准入或履约权限，运输送达也不代替租赁交付及库存验收。 */
import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { CoreAccessError } from "@rental-os/core-host";
import type { SubscriptionService } from "@rental-os/platform-server/subscription";
import { assertDispatchCarrierCallbackConfiguration, dispatchCarrierCallbackRequest, readDispatchCarrierCallbackBinding,
  readDispatchCarrierCallbackOrder, receiveDispatchCarrierCallback, verifiedDispatchCarrierCallback } from "./dispatch-carrier-callback";
import { createRentalIndustryEntitlement } from "./industry-entitlements";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { createRentalProviderCallbackTransaction, type RentalProviderCallbackDependencies } from "./rental-provider-callback-transaction";
import type { DispatchCarrierAdapter, DispatchCarrierBinding, DispatchCarrierCallbackAuthority,
  DispatchCarrierCallbackRequest, DispatchVerifiedCarrierCallback } from "./transport-dispatch-adapters";
import type { DispatchCarrierCallbackReceipt } from "./transport-dispatch-external";

export interface RentalDispatchCarrierCallbackDependencies extends RentalProviderCallbackDependencies {
  subscriptions: Pick<SubscriptionService, "readCategoryCommercialContext">;
  /** 与原 Rental 应用登记同一真实承运参加者；事务方法只读取本地原配置及原申请。 */
  carrier: Pick<DispatchCarrierAdapter, "availability" | "original" | "verifyCallback">;
}
export interface RentalDispatchCarrierCallbackAccess {
  receive(input: DispatchCarrierCallbackRequest): Promise<DispatchCarrierCallbackReceipt>;
}
type Invocation = {
  active: boolean; provider: string; integrationId: string; used: boolean;
  verified?: DispatchVerifiedCarrierCallback; originalBinding?: DispatchCarrierBinding;
};
const unavailable = () => new ServiceUnavailableException("原承运参加者、验签或独立回调事务尚未就绪");
const deny = (message: string): never => { throw new CoreAccessError("denied", message); };

/** 宿主只向 receive 交固定渠道和原始字节，不接受调用方自带 subject、身份、authority 或事务。
 * 已入账或未知结果仍走原承运事件及收据查询，本入口不查询外部渠道，也不自动重试。 */
export function createRentalDispatchCarrierCallbackAccess(input: RentalDispatchCarrierCallbackDependencies): RentalDispatchCarrierCallbackAccess {
  if (typeof input?.database?.$transaction !== "function" || typeof input.deploymentForTransaction !== "function"
    || typeof input.subscriptions?.readCategoryCommercialContext !== "function" || typeof input.carrier?.availability !== "function"
    || typeof input.carrier.original !== "function" || typeof input.carrier.verifyCallback !== "function") throw unavailable();
  const original = input.carrier.original.bind(input.carrier), availability = input.carrier.availability.bind(input.carrier);
  const verify = input.carrier.verifyCallback.bind(input.carrier);
  const entitlement = createRentalIndustryEntitlement<Prisma.TransactionClient>(input.subscriptions);
  const calls = new AsyncLocalStorage<Invocation>();
  const invocation = () => {
    transactions.assertCurrent();
    const entry = calls.getStore();
    if (!entry?.active) return deny("承运回调不能切换或续用本次验签范围");
    return entry;
  };
  const evidence = () => {
    const entry = invocation(), subject = entry.verified;
    if (!subject || subject.provider !== entry.provider || subject.integrationId !== entry.integrationId)
      return deny("承运回调缺少本次原签名和原商户证据");
    return { entry, subject };
  };
  const readOriginal = async (tx: Prisma.TransactionClient) => {
    const { entry, subject } = evidence();
    await readDispatchCarrierCallbackOrder(tx, subject);
    const binding = await readDispatchCarrierCallbackBinding(tx, { original }, subject);
    if (entry.originalBinding && hash(entry.originalBinding) !== hash(binding)) return deny("承运回调原申请或外部单绑定已变化");
    entry.originalBinding = structuredClone(binding);
    evidence();
  };
  const configuration = async (tx: Prisma.TransactionClient) => {
    const { entry, subject } = evidence();
    if (!entry.originalBinding) return deny("承运回调原申请尚未核准");
    await assertDispatchCarrierCallbackConfiguration(tx, { availability }, subject, entry.originalBinding);
    evidence();
  };
  const transactions = createRentalProviderCallbackTransaction<DispatchVerifiedCarrierCallback>(input, {
    subject: () => evidence().subject, readOriginal, configuration
  });
  const authority: DispatchCarrierCallbackAuthority = {
    async withOriginal(subject, consume) {
      const { entry, subject: verified } = evidence();
      if (entry.used || typeof consume !== "function" || !isDeepStrictEqual(subject, verified))
        return deny("承运回调只能消费本次已验签的完整原对象一次");
      entry.used = true;
      return transactions.withOriginal(verified, consume);
    }
  };
  const carrier = {
    original, availability,
    async verifyCallback(raw: DispatchCarrierCallbackRequest, signal: AbortSignal): Promise<DispatchVerifiedCarrierCallback> {
      const entry = invocation();
      if (entry.verified || entry.used) throw unavailable();
      const subject = verifiedDispatchCarrierCallback.safeParse(await verify(raw, signal)).data;
      invocation();
      if (!subject || subject.provider !== entry.provider || subject.integrationId !== entry.integrationId)
        throw new UnauthorizedException("承运回执未通过原签名、商户或对象映射核验");
      entry.verified = structuredClone(subject);
      return subject;
    }
  };
  return Object.freeze({
    receive(raw: DispatchCarrierCallbackRequest) {
      if (calls.getStore()) return Promise.reject(new CoreAccessError("denied", "承运回调不能嵌套或续用原请求"));
      const request = dispatchCarrierCallbackRequest(raw);
      const entry: Invocation = { active: true, provider: request.provider, integrationId: request.integrationId, used: false };
      return transactions.run(() => calls.run(entry, async () => {
        try { return await receiveDispatchCarrierCallback({ entitlement, external: { carrier, callbackAuthority: authority } }, request); }
        finally { entry.active = false; }
      }));
    }
  });
}
