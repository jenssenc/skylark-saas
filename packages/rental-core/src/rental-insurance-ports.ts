/** 真实保险参加者在原租户与订单授权内装配。业务请求持久化原目标后至多派发一次，恢复只查该目标。 */
import type { Prisma } from "@prisma/client";
import type { InsuranceAllocationOrigin } from "./rental-insurance-subject-origins";
import type { InsuranceAvailability, InsuranceBinding, InsuranceObservation, InsuranceOffer, InsurancePlan,
  InsurancePolicy, InsuranceProduct, InsuranceSubject, InsuranceRelated } from "./rental-insurance";

export interface InsuranceScope { tenantId: string; workspaceId: string; orderId: string }
export interface InsuranceOrderSource extends InsuranceScope {
  orderNo: string; orderVersion: string; currency: string; categoryCode: string; sourceVersion: string;
  customerId: string; customerType: string; locationIds: string[]; startAt: string; endAt: string;
  status: string; subjects: InsuranceSubject[];
  /** 拆行到原领取份额的关系摘要，available 只表示映射已核，事故和承保时段仍核原检查及保单。 */
  allocationOrigins?: InsuranceAllocationOrigin[];
  /** 在租行份额核原预占与在手分配，缺依据时省略 activeQuantity，历史 subjects 仍保留原份数。 */
  subjectStates: Array<{ kind: InsuranceSubject["kind"]; id: string; status: string; activeQuantity?: number }>;
  incidents: Array<{ inspectionId: string; exceptionIndex: number; allocationId: string | null;
    incidentAt: string | null; discoveredAt: string }>;
}
export interface InsuranceDispatch extends InsuranceScope {
  insuranceId: string; requestId: string; operationId: string; requestHash: string; binding: InsuranceBinding;
  action: InsurancePlan["action"]; plan: InsurancePlan; offer: InsuranceOffer; source: InsuranceOrderSource;
  priorPolicy: InsurancePolicy | null; related: InsuranceRelated[];
}
export interface InsuranceQuoteRequest extends InsuranceScope {
  insuranceId: string; operationId: string; requestHash: string; binding: InsuranceBinding;
  plan: InsurancePlan; source: InsuranceOrderSource; priorPolicy: InsurancePolicy | null; related: InsuranceRelated[];
}
export type InsuranceQuoteResult = { status: "observed"; offer: InsuranceOffer }
  & Pick<InsuranceQuoteRequest, "insuranceId" | "operationId" | "requestHash" | "binding"> | { status: "unknown" };
export type InsuranceProviderResult = { status: "observed"; observation: InsuranceObservation } | { status: "unknown" };
export interface InsuranceCallbackRequest {
  provider: InsuranceBinding["provider"]; integrationId: string;
  rawBody: Uint8Array; headers: Readonly<Record<string, string | readonly string[] | undefined>>;
}
export interface InsuranceVerifiedCallback extends InsuranceScope {
  insuranceId: string; observation: InsuranceObservation;
}
export interface InsuranceCallbackAuthority<TSubject extends InsuranceScope & { insuranceId: string } = InsuranceVerifiedCallback> {
  /** 宿主从已验签映射建立精确原对象的独立事务，沿 Tenant/Core→Order→原配置锁序。
   * consume 前及 revalidate 均核部署、租户/Core、空间、订单与原商户配置，不绑定人类会话。 */
  withOriginal<TResult>(subject: Readonly<TSubject>,
    consume: (tx: Prisma.TransactionClient, revalidate: () => Promise<void>) => Promise<TResult>): Promise<TResult>;
}
export interface RentalInsuranceProvider {
  /** 保险人承保和受理理赔须分别提供能力。 */
  claims?: import("./insurance-claim-ports").InsuranceClaimProvider;
  callbackAuthority?: InsuranceCallbackAuthority;
  /** 事务内核本地真实配置及当前主体许可，原申请查询核传入的原商户和配置身份。 */
  availability(tx: Prisma.TransactionClient, scope: InsuranceScope, original?: InsuranceBinding): Promise<InsuranceAvailability>;
  catalog(binding: Readonly<InsuranceBinding>, source: Readonly<InsuranceOrderSource>, signal: AbortSignal): Promise<InsuranceProduct[]>;
  /** 产品、实名关系、告知授权、地区和事故资格取受信原件，返回有据的保险人报价。
   * related.policyPeriods 取与本次拟生效区间相交的已核原版时段，pendingOffer/pendingCoordination 单独保留待核范围。 */
  quote(binding: Readonly<InsuranceBinding>, source: Readonly<InsuranceOrderSource>, plan: Readonly<InsurancePlan>,
    prior: Readonly<InsurancePolicy> | null, signal: AbortSignal, related: readonly InsuranceRelated[],
    origin: Readonly<Pick<InsuranceDispatch, "insuranceId" | "operationId" | "requestHash">>): Promise<InsuranceOffer>;
  /** 只查原询价键及原快照，不创建报价或投保。缺少此能力时原号继续保持待核。 */
  queryQuote?(request: Readonly<InsuranceQuoteRequest>, signal: AbortSignal): Promise<InsuranceQuoteResult>;
  /** 保险人须绑定 requestId 为永久原申请键，拒绝同号异参。 */
  submit(request: Readonly<InsuranceDispatch>, signal: AbortSignal): Promise<InsuranceProviderResult>;
  /** 只查原 requestId，核受信来源、原商户、申请摘要和原版本，缺证返回 unknown。 */
  query(request: Readonly<InsuranceDispatch>, signal: AbortSignal): Promise<InsuranceProviderResult>;
  /** 验原始字节签名、时间窗、租户商户及配置，映射出原申请并核正文摘要。
   * 未验证或映射不唯一时拒绝或返回 null，不接受客户端传入的承保结论。 */
  verifyCallback?(request: Readonly<InsuranceCallbackRequest>, signal: AbortSignal): Promise<InsuranceVerifiedCallback | null>;
}
