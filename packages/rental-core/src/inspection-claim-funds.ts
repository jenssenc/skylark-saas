/** 在原案件事务内分别核订单资金和合作责任。普通争议无需先选保单，保险核款沿独立原申请办理。 */
import { ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { getRequestLocationIds } from "@rental-os/platform-server/request-identity";
import type { RentalApplication } from "./application";
import type { InspectionClaimFundsView } from "./inspection-claims";
import type { InsuranceClaimPartnerSources } from "./insurance-claim";
import { PARTNER_VIEW, PARTNER_SETTLE, PARTNER_PAY } from "./partner-assets";
import { requestFingerprint } from "./postgres-idempotency";
import type { inspectionClaimBook } from "./postgres-inspection-claims";
import { readInsuranceClaimCustomerFunds } from "./postgres-insurance-claim-funds";
import { getRentalHumanRequestIdentity } from "./server-fact-context";

type Tx = Prisma.TransactionClient;
type ClaimScope = { tenantId: string; workspaceId: string; orderId: string; caseId: string; insuranceId?: string };
export type ClaimPartnerReader = (tx: Tx, tenantId: string, orderId: string, caseId: string) => Promise<InsuranceClaimPartnerSources>;
const denied = () => new ForbiddenException("当前原单或财务读取范围已变化");

/** 案件和检查已按当前地点核过。仅授权原客户资金时，合作域不可见不应使原客户账也无法读取。 */
export async function readInspectionClaimFunds(tx: Tx, source: ClaimScope, book: Awaited<ReturnType<typeof inspectionClaimBook>>,
  funding: Pick<RentalApplication["foundation"]["funding"], "readOrderExplanationFacts">,
  readPartner?: ClaimPartnerReader): Promise<InspectionClaimFundsView> {
  const { tenantId, workspaceId, orderId, caseId } = source;
  const identity = structuredClone(getRentalHumanRequestIdentity());
  const has = (code: string) => identity?.permissions?.some(p => p === "*" || p === code);
  if (!identity?.userId || identity.tenantId !== tenantId || identity.workspaceId !== workspaceId
    || !has("rental-os:finance:view") && !has("rental-os:finance:reconcile")) throw denied();
  const access = requestFingerprint([identity, getRequestLocationIds()]);
  const group = book.groups.get(caseId);
  if (book.view.orderId !== orderId || !group) throw new NotFoundException("当前订单未找到该争议案件");
  const { currency, sourceVersion: caseSourceVersion } = book.view, caseRevision = group.target.revision;
  const gaps = new Set<string>();
  let customerFunds: InspectionClaimFundsView["customerFunds"] = null;
  let sourceOrderUpdatedAt: string | null = null;
  try {
    // 理赔核款的原版摘要还绑定保险记录号。不能在复用读口时丢掉它，否则原分款将失配。
    const { customer, sourceOrderUpdatedAt: updatedAt } = await readInsuranceClaimCustomerFunds(tx, source, group.items, funding);
    if (customer.orderId !== orderId || customer.caseId !== caseId || customer.currency !== currency) throw denied();
    customerFunds = customer;
    sourceOrderUpdatedAt = updatedAt;
    customer.gaps.forEach(code => gaps.add(code));
  } catch (error) {
    if (!(error instanceof ConflictException)) throw error;
    gaps.add("customer_funds_unverified");
  }
  let partner: InsuranceClaimPartnerSources | null = null;
  if (identity.audience === "operator" && !identity.staffApi && has(PARTNER_VIEW) && (has(PARTNER_SETTLE) || has(PARTNER_PAY))) {
    if (!readPartner) gaps.add("partner_sources_unavailable");
    else {
      try {
        const result = await readPartner(tx, tenantId, orderId, caseId);
        if (result.orderId !== orderId || result.caseId !== caseId || result.currency !== currency)
          throw new ConflictException("合作责任与当前案件不一致");
        partner = result;
        for (const row of [...result.losses, ...result.lines]) row.gaps.forEach(code => gaps.add(code));
      } catch (error) {
        if (error instanceof ConflictException || error instanceof ServiceUnavailableException) gaps.add("partner_sources_unverified");
        // 普通案件允许单看客户原账。理赔核款及分款仍沿原域拒绝，不能越过合作来源核权。
        else if (!source.insuranceId && (error instanceof ForbiddenException || error instanceof NotFoundException))
          gaps.add("partner_sources_unavailable");
        else throw error;
      }
    }
  }
  if (access !== requestFingerprint([getRentalHumanRequestIdentity(), getRequestLocationIds()])) throw denied();
  const issues = [...gaps].sort();
  const sourceVersion = requestFingerprint([tenantId, workspaceId, orderId, caseId, caseRevision, caseSourceVersion, currency,
    customerFunds?.sourceVersion ?? null, partner?.sourceVersion ?? null, issues]);
  return { orderId, caseId, caseRevision, caseSourceVersion, sourceOrderUpdatedAt, currency, customerFunds, partner, gaps: issues, sourceVersion };
}
