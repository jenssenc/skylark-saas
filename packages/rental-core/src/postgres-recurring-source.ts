/** 周期协议的租金/期间只认一次原报价。计划不写报价、不复算优惠、不收款。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { Prisma } from "@prisma/client";
import { requestFingerprint } from "./postgres-idempotency";
import { roundMoney, sumMoney } from "./money";
import { originalRentBasis, type OrderRentBasis } from "./order-rent-basis";
import { RENTAL_PRICING_UNIT_CODES, type RentalQuoteSnapshotV1 } from "./contracts";
import { assertQuoteReadAccess } from "./server-quote-access";
import { rentalCyclePeriods } from "./recurring-rental-periods";
import { DEFAULT_BUSINESS_TIME_ZONE } from "./business-day";
import { cycleId } from "./recurring-rental-validation";
import type { RentalApplication } from "./application";
import type { RentalCyclePlan, RentalCyclePricingBasis, RentalCycleTerms } from "./recurring-rental";

export type CycleTx = Prisma.TransactionClient;
export type CycleSources = Pick<RentalApplication, "database" | "foundation" | "client" | "customers" | "primary">;
export type CycleScope = { tenantId: string; workspaceId: string };
export const cycleConflict = () => new ConflictException("协议原件、修订或原交易依据已变化，请按原操作号核对");
export async function cycleClock(tx: CycleTx) {
  const [clock] = await tx.$queryRaw<{ now: Date }[]>(sql`SELECT date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC') AS now`);
  if (!Number.isFinite(clock?.now?.getTime())) throw new ConflictException("无法核实当前办理时点");
  return clock.now;
}
/** 原报价逐行写入命中费率和租金行。只能按原序号交叉核对，不能用同商品的另一条费率补缺。 */
function cyclePricingBasis(quote: RentalQuoteSnapshotV1, basis: OrderRentBasis): RentalCyclePricingBasis {
  const { pricingPlanVersion, rateSnapshot, serviceAmount: service, fulfillmentAmount: fulfillment } = quote;
  const charges=quote.chargeLines.filter(line=>line.type==="rental");
  if (!pricingPlanVersion || !Array.isArray(rateSnapshot) || rateSnapshot.length!==charges.length || basis.net===null
    || [service,fulfillment,quote.receivableAmount].some(n=>!Number.isFinite(n) || n<0 || roundMoney(n)!==n)
    || sumMoney([quote.payableAmount,quote.depositAmount])!==quote.receivableAmount)
    throw new ConflictException("原报价计价及收款依据不完整");
  const rates=basis.groups.flatMap(group=>group.lines.map(({quoteLine,gross})=>{
    const rate=rateSnapshot[quoteLine-1], line=quote.request.lines[quoteLine-1], charge=charges[quoteLine-1];
    if (!rate || !line || !charge?.sourceId || charge.sourceVersion!==pricingPlanVersion || charge.amount!==gross
      || (rate.pricingGroupId ?? rate.itemGroupId)!==group.targetId || !RENTAL_PRICING_UNIT_CODES.includes(rate.unit)
      || line.pricingUnit!==undefined && rate.unit!==line.pricingUnit
      || ![rate.baseAmount,rate.minimumUnits].every(n=>Number.isFinite(n) && n>=0)
      || rate.unit==="hour" && rate.hourGranularityMinutes!==undefined && !(rate.hourGranularityMinutes>0))
      throw new ConflictException("原报价行与冻结费率不一致");
    return {quoteLine,unit:rate.unit,baseAmount:rate.baseAmount,minimumUnits:rate.minimumUnits,gross,
      ...(rate.unit==="hour" ? {hourGranularityMinutes:rate.hourGranularityMinutes ?? 60} : {})};
  })).sort((a,b)=>a.quoteLine-b.quoteLine);
  const groups=basis.groups.map(({lines,gross,marketing,membership,coupon,net})=>({
    quoteLines:lines.map(line=>line.quoteLine),gross,marketing,membership,coupon,net
  }));
  const nonRentDiscount=sumMoney([quote.discountAmount,quote.couponAmount,...groups.map(group=>group.net-group.gross)]);
  const nonRentPayable=sumMoney([service,fulfillment,-nonRentDiscount]);
  if (nonRentDiscount<0 || nonRentPayable<0 || sumMoney([basis.net,nonRentPayable])!==quote.payableAmount)
    throw new ConflictException("原租金、服务及履约金额与原应付不一致");
  return {version:"quote-rent-1",pricingPlanVersion,rates,groups,service,fulfillment,nonRentDiscount,nonRentPayable};
}
export async function cycleQuote(sources: CycleSources, tx: CycleTx, {tenantId,workspaceId}: CycleScope,
  terms: RentalCycleTerms, current: boolean, frozen?: RentalCyclePlan) {
  const quote = await sources.foundation.businessFacts.findQuote(tenantId,terms.quoteId,tx);
  const evidence = frozenCycleQuote({tenantId,workspaceId},terms,quote,frozen);
  if (current) {
    const member=quote!.membershipSnapshot;
    if (member?.enterpriseContractAndPayer) {
      const policies=sources.customers.enterprisePolicies;
      policies.assertSameBasis(member.enterpriseBasis!,await policies.revalidateQuote(tenantId,workspaceId,quote!,tx));
      await policies.assertQuoteAmount(tenantId,member.corporateCustomerId!,member.corporateMembershipId!,quote!,tx);
    }
    const [valid] = await tx.$queryRaw<{ id: string }[]>(sql`SELECT q.id FROM rental_quotes q JOIN rental_tenant_business_settings b
      ON b."tenantId"=q."tenantId" AND b."workspaceId"=q."workspaceId"
      WHERE q."tenantId"=${tenantId} AND q."workspaceId"=${workspaceId} AND q.id=${quote!.id}
        AND jsonb_typeof(b.settings->'calendar')='object'
        AND COALESCE(b.settings#>>'{calendar,timeZone}',${DEFAULT_BUSINESS_TIME_ZONE})=${evidence.plan.timeZone} AND NOT q."legacyDepositUnverified"
        AND q."consumedAt" IS NULL AND q."consumedOrderId" IS NULL AND q."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC')
        AND NOT EXISTS (SELECT 1 FROM rental_waitlist_selections s WHERE s."tenantId"=q."tenantId"
          AND s."workspaceId"=q."workspaceId" AND s."quoteId"=q.id)
        AND NOT EXISTS (SELECT 1 FROM rental_orders o WHERE o."tenantId"=q."tenantId" AND o."workspaceId"=q."workspaceId" AND o."quoteId"=q.id)`);
    if (!valid || evidence.consumedAt || evidence.consumedOrderId || Date.parse(evidence.plan.startAt) <= (await cycleClock(tx)).getTime())
      throw new ConflictException("须使用当前时区、未过期、未占用且保障明确的正式报价");
  }
  return evidence;
}

/** 原报价/改期计价共用同一冻结原件校验；不授予当前报价、订单或经营范围权限。 */
export function frozenCycleQuote({tenantId,workspaceId}:CycleScope,terms:RentalCycleTerms,
  quote:RentalQuoteSnapshotV1|undefined,frozen?:RentalCyclePlan) {
  if (!quote || quote.tenantId !== tenantId || quote.id !== terms.quoteId || !quote.sourceSnapshot
    || quote.sourceSnapshot.workspaceId !== workspaceId) throw new NotFoundException("未找到当前经营空间的原报价");
  assertQuoteReadAccess(quote);
  const { request, pricingContext, consumedAt, consumedOrderId } = quote;
  const customerId = request.customerId;
  const member=quote.membershipSnapshot, identity=request.bookingIdentity;
  if (!customerId || !cycleId.safeParse(customerId).success || request.customerType !== "personal"
    || member && member.personalCustomerId!==customerId || (identity?.enterpriseContractAndPayer ?? false)!==(member?.enterpriseContractAndPayer ?? false))
    throw new ForbiddenException("协议原报价的本人、合同或付款主体不一致");
  let enterprisePayer:RentalCyclePlan["enterprisePayer"];
  if (member?.enterpriseContractAndPayer) {
    // 经营端仅可引用本人已确认告知的原件。逐单审批、旧版缺政策和商户受托报价不能从这里普通建单。
    const basis=member.enterpriseBasis;
    if (quote.sourceSnapshot.audience!=="client" || quote.sourceSnapshot.actor.id!==customerId
      || identity?.bookingIdentity!=="enterprise_employee" || member.bookingIdentity!==identity.bookingIdentity
      || !member.corporateCustomerId || member.corporateCustomerId!==identity.corporateCustomerId || !member.corporateMembershipId
      || !member.corporateCustomerName?.trim() || !basis || basis.approvalMode!=="without_per_order" || basis.employeeRevision<1
      || !basis.noticeVersion || identity.enterpriseDisclosure?.acknowledged!==true || identity.enterpriseDisclosure.noticeVersion!==basis.noticeVersion)
      throw new ForbiddenException("企业周期协议须使用本人已告知、明确免逐单审批的企业付款报价");
    enterprisePayer={name:member.corporateCustomerName,noticeVersion:basis.noticeVersion};
  }
  if (!pricingContext?.timeZone || !quote.currency || !Number.isFinite(Date.parse(request.startAt))
    || !Number.isFinite(Date.parse(request.endAt)) || !Number.isFinite(Date.parse(quote.expiresAt))) throw new ConflictException("原计价时区或期限缺失");
  if (quote.taxRate == null || !Number.isFinite(quote.taxRate) || quote.taxRate < 0 ||
    [quote.payableAmount,quote.depositAmount,quote.preAuthAmount].some(n=>!Number.isFinite(n) || n<0))
    throw new ConflictException("原税率、应付或保障金额不可核实");
  const timeZone = pricingContext.timeZone;
  const startAt = new Date(request.startAt).toISOString(), endAt = new Date(request.endAt).toISOString();
  const places = [...new Set([request.fulfillmentLocationId, request.returnLocationId,
    ...(request.services ?? []).map(s => s.serviceLocationId), ...(quote.serviceSnapshots ?? []).map(s => s.serviceLocationId)]
    .filter((id): id is string => id !== undefined))].sort();
  if (!places.length || places.some(id => !cycleId.safeParse(id).success)) throw new ConflictException("原报价地点依据缺失");
  const basis = originalRentBasis(workspaceId,{ orderId: "", quoteId: quote.id, quoteNo: quote.quoteNo,
    currency: quote.currency, orderUpdatedAt: quote.createdAt }, { rentalAmount: quote.rentalAmount,
    discountAmount: quote.discountAmount, couponAmount: quote.couponAmount, lines: request.lines, charges: quote.chargeLines,
    targetAmounts: quote.rentalLineAmounts, plans: quote.discountEvaluations, coupon: quote.couponEvaluation,
    members: quote.membershipBenefitEvaluations });
  if (basis.status !== "available" || basis.gross == null || basis.net == null || basis.net > quote.payableAmount)
    throw new ConflictException("原租金、营销、会员或优惠券归属不可核实");
  const pricingBasis=!frozen || frozen.pricingBasis ? cyclePricingBasis(quote,basis) : undefined;
  const periods = rentalCyclePeriods(terms,startAt,endAt,timeZone,basis.net,startAt,pricingBasis?.rates);
  const snapshot: Omit<RentalCyclePlan,"planHash"> = { terms, startAt, endAt, timeZone, locationId: request.fulfillmentLocationId,
    quoteNo: quote.quoteNo, expiresAt: quote.expiresAt, currency: quote.currency, taxRate: quote.taxRate,
    lines: basis.groups.flatMap(group => group.lines.map(({quoteLine,itemGroupId,quantity}) => ({quoteLine,itemGroupId,quantity})))
      .sort((a,b) => a.quoteLine-b.quoteLine), gross: basis.gross, marketing: sumMoney(basis.groups.map(g => g.marketing)),
    membership: sumMoney(basis.groups.map(g => g.membership)), coupon: sumMoney(basis.groups.map(g => g.coupon)), rent: basis.net,
    payable: quote.payableAmount, deposit: quote.depositAmount, preauthorization: quote.preAuthAmount, periods };
  if (pricingBasis) snapshot.pricingBasis=pricingBasis;
  if (enterprisePayer) snapshot.enterprisePayer=enterprisePayer;
  const quoteHash = requestFingerprint({ ...quote, consumedAt: undefined, consumedOrderId: undefined });
  const planHash = requestFingerprint({ tenantId,workspaceId,customerId,places,quoteHash,snapshot });
  return { customerId, places, quoteHash, consumedAt, consumedOrderId,
    corporateId:enterprisePayer ? member?.corporateCustomerId : undefined, plan: { ...snapshot, planHash } };
}
