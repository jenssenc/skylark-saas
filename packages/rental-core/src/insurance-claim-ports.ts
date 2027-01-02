/** 第三方报案参加者。必须先核原保险人、接收人、目的和每个文件的披露依据，禁止使用本人披露代替对外授权。 */
import type { Prisma } from "@prisma/client";
import type { InsuranceCallbackAuthority, InsuranceCallbackRequest, InsuranceScope } from "./rental-insurance-ports";
import type { z } from "zod";
import type { ClaimProviderEvidence, claimRequest } from "./insurance-claim";

export type InsuranceClaimRequest = z.infer<typeof claimRequest>;
export type InsuranceClaimResult = { status: "observed"; observation: ClaimProviderEvidence } | { status: "unknown" };
export interface InsuranceClaimVerifiedCallback extends InsuranceScope {
  insuranceId: string; caseId: string; observation: ClaimProviderEvidence;
}
export interface InsuranceClaimProvider {
  callbackAuthority?: InsuranceCallbackAuthority<InsuranceClaimVerifiedCallback>;
  /** 事务内只核本地配置和原披露授权，不在事务内调用外部网络。 */
  permits(tx: Prisma.TransactionClient, scope: InsuranceScope, actorId: string,
    request: Readonly<InsuranceClaimRequest>, purpose: "send" | "query"): Promise<boolean>;
  /** 同一 requestId 只对应一次申请。需逐件读取全部原件再返回即时收件结果。
   * 未读全时只能按原号核实，验签回执和后续查询可独立证明保险人的实际处理。 */
  submit(request: Readonly<InsuranceClaimRequest>, attachments: AsyncIterable<{
    materialId: string; mediaType: string; bytes: Uint8Array }>, signal: AbortSignal): Promise<InsuranceClaimResult>;
  /** 仅查询原申请。必须核验供应方真实性和凭据，返回该外部案件的完整累计决定与交易。 */
  query(request: Readonly<InsuranceClaimRequest>, signal: AbortSignal): Promise<InsuranceClaimResult>;
  /** 与承保独立验签。按原始字节、时效和已绑定商户确定租户、空间、订单、案件及申请。 */
  verifyCallback?(request: Readonly<InsuranceCallbackRequest>, signal: AbortSignal): Promise<InsuranceClaimVerifiedCallback | null>;
}
