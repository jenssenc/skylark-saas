/** 只消费保险人已验签的原报案答复。沿宿主原对象事务记观察，不签发文件、不核款或改客户账。 */
import { HttpException, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { assetProfileId } from "./asset-operating-profile";
import type { RentalIndustryEntitlement } from "./industry-entitlements";
import { claimProviderEvidence, type InsuranceClaimCallbackReceipt } from "./insurance-claim";
import { claimMismatch } from "./insurance-claim-evidence";
import { readClaimLedger, recordClaimObservation, type ClaimIdentity } from "./postgres-insurance-claims";
import { readRentalInsurance } from "./postgres-rental-insurance";
import { insuranceScope } from "./postgres-rental-insurance-source";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { insuranceBinding } from "./rental-insurance";
import { callbackRequest, verifyInsuranceCallbackInTime, withInsuranceCallbackScope } from "./rental-insurance-callback";
import type { InsuranceCallbackRequest, RentalInsuranceProvider } from "./rental-insurance-ports";
import type { InsuranceClaimProvider, InsuranceClaimVerifiedCallback } from "./insurance-claim-ports";

export const verifiedInsuranceClaimCallback = z.object({ tenantId: assetProfileId, workspaceId: assetProfileId, orderId: assetProfileId,
  insuranceId: z.string().uuid(), caseId: assetProfileId, observation: claimProviderEvidence }).strict();
type CallbackProvider = Pick<RentalInsuranceProvider, "availability">
  & { claims?: Pick<InsuranceClaimProvider, "verifyCallback" | "callbackAuthority"> };
const unavailable = () => new ServiceUnavailableException("原理赔验签或报案配置未就绪，请核查原申请");

/** 迟到回执只核报案时冻结的承保版，不以当前保单或订单状态替换原件。 */
export async function readInsuranceClaimCallbackOriginal(tx: Prisma.TransactionClient, subject: InsuranceClaimVerifiedCallback) {
  const { tenantId, workspaceId, orderId, caseId, insuranceId, observation } = subject;
  const scope: ClaimIdentity = { tenantId, workspaceId, orderId, caseId, insuranceId };
  const { ledger } = await readClaimLedger(tx, scope);
  const original = ledger.applications.get(observation.requestId);
  if (!original || original.request.requestHash !== observation.requestHash
    || hash(original.request.binding) !== hash(observation.binding)) throw claimMismatch();
  const insurance = await readRentalInsurance(tx, scope, insuranceId);
  const accepted = insurance?.requests.some(item => item.observation?.outcome === "accepted"
    && hash(item.binding) === hash(original.request.binding) && hash(item.observation.policy) === hash(original.policy));
  if (!accepted) throw claimMismatch();
  return { scope, ledger, original };
}

export async function receiveInsuranceClaimCallback(entitlement: RentalIndustryEntitlement<Prisma.TransactionClient>,
  provider: CallbackProvider | undefined, input: InsuranceCallbackRequest): Promise<InsuranceClaimCallbackReceipt> {
  const claims = provider?.claims, authority = claims?.callbackAuthority;
  if (!provider || !claims?.verifyCallback || !authority) throw unavailable();
  const verify = claims.verifyCallback.bind(claims);
  const raw = callbackRequest(input);
  const { provider: channel, integrationId } = raw;
  let value: unknown;
  try { value = await verifyInsuranceCallbackInTime(signal => verify(raw, signal)); }
  catch (error) {
    if (error instanceof HttpException && [401,403].includes(error.getStatus()))
      throw new HttpException("原理赔签名或商户核验未通过", error.getStatus());
    throw unavailable();
  }
  const subject = verifiedInsuranceClaimCallback.safeParse(value).data;
  if (!subject || subject.observation.binding.provider !== channel || subject.observation.binding.integrationId !== integrationId)
    throw new UnauthorizedException("原理赔渠道或商户配置不一致");
  return withInsuranceCallbackScope(entitlement, authority, subject, async tx => {
    const { observation } = subject;
    // 迟到回执对应事故当时的批次，不能改用今天生效的保单版本。原案件修订由报案行的复合外键确定。
    const { scope, ledger, original } = await readInsuranceClaimCallbackOriginal(tx, subject);
    const availability = await provider.availability(tx, insuranceScope(scope), structuredClone(original.request.binding));
    if (availability.status !== "available" || hash(insuranceBinding.parse(availability.binding)) !== hash(original.request.binding))
      throw unavailable();
    return recordClaimObservation(tx, scope, "insurance-claim-provider:" + channel, ledger, observation.requestId, observation);
  });
}
