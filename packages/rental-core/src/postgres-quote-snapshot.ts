/** 原报价持久行的唯一快照转换；不作权限或当前价格推断。 */
import type { Prisma } from "@prisma/client";
import type { RentalCategoryCode,RentalQuoteRequest,RentalQuoteSnapshotV1,RentalQuoteChargeLine,RentalRuleConfig } from "./contracts";
const num=(value:unknown)=>Number(value);
const iso=(value:Date)=>value.toISOString();
const optionalIso=(value:Date|null)=>value?.toISOString();
const lower=<T extends string>(value:string)=>value.toLowerCase() as T;
export function rentalQuoteSnapshot(row:Prisma.RentalQuoteGetPayload<object>):RentalQuoteSnapshotV1 {
  return {
    id: row.id,
    tenantId: row.tenantId,
    quoteNo: row.quoteNo,
    categoryCode: lower<RentalCategoryCode>(row.categoryCode),
    categoryVersionId: row.categoryVersionId ?? undefined,
    sourceSnapshot: row.sourceSnapshot === null ? undefined : row.sourceSnapshot as unknown as RentalQuoteSnapshotV1['sourceSnapshot'],
    inventoryBasis: row.inventoryBasis == null ? undefined : row.inventoryBasis as unknown as RentalQuoteSnapshotV1['inventoryBasis'],
    deliveryAddressSnapshot: row.deliveryAddressSnapshot === null ? undefined : row.deliveryAddressSnapshot as unknown as RentalQuoteSnapshotV1['deliveryAddressSnapshot'],
    rentalLineAmounts: row.rentalLineAmounts === null ? undefined : row.rentalLineAmounts as unknown as RentalQuoteSnapshotV1['rentalLineAmounts'],
    inspectionTemplateSnapshots: row.inspectionTemplateSnapshots === null ? undefined : row.inspectionTemplateSnapshots as unknown as RentalQuoteSnapshotV1["inspectionTemplateSnapshots"],
    request: row.request as unknown as RentalQuoteRequest,
    membershipSnapshot: (row.membershipSnapshot ?? undefined) as unknown as RentalQuoteSnapshotV1["membershipSnapshot"],
    membershipBenefitEvaluations: (row.membershipBenefitEvaluations ?? undefined) as unknown as RentalQuoteSnapshotV1["membershipBenefitEvaluations"],
    chargeLines: (row.chargeLines ?? []) as unknown as RentalQuoteChargeLine[],
    rentalAmount: num(row.rentalAmount),
    discountAmount: num(row.discountAmount),
    couponAmount: num(row.couponAmount),
    serviceAmount: num(row.serviceAmount),
    fulfillmentAmount: num(row.fulfillmentAmount),
    rateSnapshot: (row.rateSnapshot ?? []) as unknown as RentalQuoteSnapshotV1["rateSnapshot"],
    calendarSnapshot: (row.calendarSnapshot ?? []) as unknown as RentalQuoteSnapshotV1["calendarSnapshot"],
    pricingContext: row.pricingContext ? row.pricingContext as unknown as RentalQuoteSnapshotV1["pricingContext"] : undefined,
    calendarWarnings: (row.calendarWarnings ?? []) as unknown as RentalQuoteSnapshotV1["calendarWarnings"],
    preAuthAmount: num(row.preAuthAmount),
    receivableAmount: num(row.receivableAmount),
    taxRate: num(row.taxRate),
    taxAmount: num(row.taxAmount),
    currency: row.currency as RentalQuoteSnapshotV1["currency"],
    depositAmount: num(row.depositAmount),
    payableAmount: num(row.payableAmount),
    pricingPlanVersion: row.pricingPlanVersion,
    priceVersionId: row.priceVersionId ?? undefined,
    priceVersion: row.priceVersion ?? undefined,
    ruleVersion: row.ruleVersion,
    ruleSnapshot: row.ruleSnapshot as unknown as RentalRuleConfig,
    calendarVersion: row.calendarVersion ?? undefined,
    appliedDiscountPlanIds: (row.appliedDiscountPlanIds ?? []) as string[],
    discountEvaluations: (row.discountEvaluations ?? []) as unknown as RentalQuoteSnapshotV1["discountEvaluations"],
    serviceSnapshots: (row.serviceSnapshots ?? []) as unknown as RentalQuoteSnapshotV1["serviceSnapshots"],
    couponEvaluation: (row.couponEvaluation ?? undefined) as unknown as RentalQuoteSnapshotV1["couponEvaluation"],
    capabilitySnapshot: (row.capabilitySnapshot ?? undefined) as unknown as RentalQuoteSnapshotV1["capabilitySnapshot"],
    capabilityRequirementsSnapshot: (row.capabilityRequirementsSnapshot ?? undefined) as unknown as RentalQuoteSnapshotV1["capabilityRequirementsSnapshot"],
    capabilityDecisions: (row.capabilityDecisions ?? undefined) as unknown as RentalQuoteSnapshotV1["capabilityDecisions"],
    customerCouponId: row.customerCouponId ?? undefined,
    expiresAt: iso(row.expiresAt),
    createdAt: iso(row.createdAt),
    consumedAt: optionalIso(row.consumedAt),
    consumedOrderId: row.consumedOrderId ?? undefined
  };
}
