/** 宿主业务回调只装配同一 Rental 应用的真实参加者。构造不探测渠道或连接数据库，
 * 缺验签能力时不公开接收器；原字节消费、当前部署与原对象事务仍由 Core 工厂裁定。 */
import type { RentalApplicationParticipants } from "@rental-os/rental-core/application";
import { createRentalDispatchCarrierCallbackAccess, createRentalInsuranceCallbackAccess,
  type RentalDispatchCarrierCallbackAccess, type RentalDispatchCarrierCallbackDependencies,
  type RentalInsuranceCallbackAccess } from "@rental-os/rental-core/server";

/** 普通业务渠道仅由固定宿主源码选装，查询、提交与回执复用相同的原实例。 */
export type RentalHostBusinessParticipants = Readonly<Pick<RentalApplicationParticipants, "insurance" | "dispatch">>;

/** 只提供原始回执接收，不提供身份、通用事务或未授权的原件查询。
 * 每项独立选装；承保与报案的验签登记不能相互代替，支付回调不在此集合。 */
export interface RentalHostBusinessCallbacks {
  readonly carrier?: RentalDispatchCarrierCallbackAccess;
  readonly insurance?: Readonly<Pick<RentalInsuranceCallbackAccess, "receivePolicy">>;
  readonly claims?: Readonly<Pick<RentalInsuranceCallbackAccess, "receiveClaim">>;
}

type Dependencies = Pick<RentalDispatchCarrierCallbackDependencies,
  "database" | "deploymentForTransaction" | "subscriptions"> & {
  participants: RentalHostBusinessParticipants;
};

export function composeRentalBusinessCallbacks(input: Dependencies): RentalHostBusinessCallbacks {
  const dependencies = { database: input.database, deploymentForTransaction: input.deploymentForTransaction,
    subscriptions: input.subscriptions };
  const carrier = input.participants.dispatch?.carrier;
  const carrierAccess = carrier && typeof carrier.availability === "function"
    && typeof carrier.original === "function" && typeof carrier.verifyCallback === "function"
    ? createRentalDispatchCarrierCallbackAccess({ ...dependencies, carrier }) : undefined;
  const provider = input.participants.insurance;
  const policyRegistered = typeof provider?.verifyCallback === "function";
  const claimRegistered = typeof provider?.claims?.verifyCallback === "function";
  const insuranceAccess = provider && typeof provider.availability === "function" && (policyRegistered || claimRegistered)
    ? createRentalInsuranceCallbackAccess({ ...dependencies, provider }) : undefined;
  // Core 工厂绑定原参加者实例的方法；此处只投影它返回的闭包，不复制或重绑适配器。
  return Object.freeze({
    ...(carrierAccess ? { carrier: carrierAccess } : {}),
    ...(insuranceAccess && policyRegistered
      ? { insurance: Object.freeze({ receivePolicy: insuranceAccess.receivePolicy }) } : {}),
    ...(insuranceAccess && claimRegistered
      ? { claims: Object.freeze({ receiveClaim: insuranceAccess.receiveClaim }) } : {})
  });
}
