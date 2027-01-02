/** 补给只核原合作草稿和真实缺口。未签署、未验收均不形成确定库存或收益。 */
import { ConflictException, ForbiddenException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { partnerActor, readPartner, partnerHistory, type PartnerRecord } from "./postgres-partner-storage";
import { RentalPartnerApplication } from "./partner-application";
import { lockRentalBusinessTenant } from "./postgres-business-fence";
import { assertForecastCurrent, type ForecastActor } from "./forecast-access";
import { adviceClock } from "./postgres-forecast-advice";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { requireRentalIndustryEntitlement, RENTAL_INDUSTRY_FEATURES } from "./industry-entitlements";
import { forecastWaitlistSources } from "./postgres-forecast-waitlist";
import type { ForecastServices } from "./forecast-application";
import type { AdviceAssessment } from "./forecast-advice-targets";
import type { ForecastSourceRun } from "./forecast";
import type { ForecastAdviceGenerateInput, ForecastAdviceEffect, ForecastAdvicePreparation, ForecastSupplyPreparation } from "./forecast-advice";
import type { Prisma } from "@prisma/client";

export interface SupplyAdviceTarget { type:"supply"; id:string; revision:number; createdBy:string; terms:PartnerRecord["terms"] }
export async function readAdviceSupply(tx:Prisma.TransactionClient,actor:ForecastActor,id:string,write=false) {
  const authority=partnerActor(actor.tenantId,write ? "draft":undefined);
  if (authority.workspaceId!==actor.workspaceId || authority.userId!==actor.userId || !authority.seeTerms
    || !authority.has("rental-os:station:view")) throw new ForbiddenException("缺少原合作条款或地点读取范围");
  const record=await readPartner(tx,authority,id,false);
  if (!record) throw new ForbiddenException("原合作草稿不在当前范围");
  const history=await partnerHistory(tx,authority,record);
  authority.current();assertForecastCurrent(actor,record.locationId);
  return {authority,record,history};
}
export const supplyTarget=(record:PartnerRecord):SupplyAdviceTarget=>({type:"supply",id:record.id,revision:record.revision,
  createdBy:record.createdBy,terms:record.terms});

/** 原合作写入先锁空间再锁协议。准备仅持同一空间的共享锁，封住复核到保存之间的改版，不签约或占用供给。 */
export async function assertSupplyPreparationIn(tx:Prisma.TransactionClient,services:ForecastServices,actor:ForecastActor,target:SupplyAdviceTarget) {
  await lockRentalBusinessTenant(tx,actor.tenantId);
  await requireRentalIndustryEntitlement(services.preventiveServices.entitlement,tx,actor,RENTAL_INDUSTRY_FEATURES.partnerAssets);
  const spaces=await tx.$queryRaw<Array<{id:string}>>(sql`SELECT id FROM business_workspaces
    WHERE "tenantId"=${actor.tenantId} AND id=${actor.workspaceId} AND status='active' FOR SHARE`);
  if (spaces.length!==1) throw new ForbiddenException("原合作经营空间已不可用");
  // 可重复读快照可能早于空间锁取得。再锁定原修订，期间已提交的改版必须回滚本次准备，不能复用旧快照。
  const rows=await tx.$queryRaw<Array<{id:string}>>(sql`SELECT id FROM rental_partner_agreements
    WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND id=${target.id}
      AND revision=${target.revision} FOR SHARE`);
  if (rows.length!==1) throw new ConflictException("原合作草稿修订已变化");
  const {record}=await readAdviceSupply(tx,actor,target.id,true);
  if (record.status!=="draft" || record.receivedQuantity || record.recalledAt || hash(supplyTarget(record))!==hash(target))
    throw new ConflictException("原合作草稿或费用、到达条款已变化");
}

export async function assessSupplyAdvice(services:ForecastServices,actor:ForecastActor,input:ForecastAdviceGenerateInput,
  source:ForecastSourceRun,result:AdviceAssessment) {
  const {evidence}=result,original=source.input,at=evidence.observedAt;
  result.reason="补货须核原取得成本、预计到达和合作草稿，不把意向当作保证成交";
  if (evidence.unfulfilledIntents===0) {result.readiness="no_action";result.reason="未观察到可核的未成交缺货意向";return;}
  if (evidence.unfulfilledIntents===null || evidence.missingQuantity===null || evidence.missingQuantity<=0)
    evidence.gaps.push("original_shortage_coverage_incomplete");
  if (!input.partnerAgreementId) {evidence.gaps.push("original_acquisition_cost_arrival_and_draft_required");return;}
  const demands=original.waitlist.filter(row=>row.locationId===original.locationId && row.status==="active" && Date.parse(row.startAt)>Date.parse(at)
    && row.conversion?.state!=="observed" && row.originalMissing.some(line=>line.itemGroupId===input.itemGroupId && line.missingQuantity!==null && line.missingQuantity>0));
  const {record,currentDemands}=await services.database.$transaction(async tx=>{
    await lockRentalBusinessTenant(tx,actor.tenantId);
    await requireRentalIndustryEntitlement(services.preventiveServices.entitlement,tx,actor,RENTAL_INDUSTRY_FEATURES.partnerAssets);
    await requireRentalIndustryEntitlement(services.preventiveServices.entitlement,tx,actor,RENTAL_INDUSTRY_FEATURES.waitlist);
    const currentDemands=await forecastWaitlistSources(tx,actor,{from:original.from,before:original.before,
      locationId:original.locationId,itemGroupIds:original.itemGroupIds},new Date(await adviceClock(tx)),services.customers.customerOperations);
    return {record:(await readAdviceSupply(tx,actor,input.partnerAgreementId!)).record,currentDemands};
  },{isolationLevel:"RepeatableRead",timeout:15000});
  if (record.locationId!==original.locationId || record.itemGroupId!==input.itemGroupId)
    throw new ForbiddenException("合作草稿与原缺货地点或型号不符");
  const currentById=new Map(currentDemands.map(row=>[row.intentId,row]));
  if (demands.some(row=>{
    const current=currentById.get(row.intentId);
    return !current || current.revision!==row.revision || current.status!=="active" || current.gaps.length
      || current.conversion?.state!=="not_observed" || current.demandIdentity!==row.demandIdentity
      || hash(current.originalMissing)!==hash(row.originalMissing);
  })) evidence.gaps.push("original_shortage_changed_or_conversion_not_resolved");
  if (record.status!=="draft" || record.receivedQuantity || record.recalledAt) evidence.gaps.push("original_supply_draft_not_available");
  if (!record.terms.rentalAuthorized || Date.parse(record.terms.expectedAt)<=Date.parse(at)
    || Date.parse(record.terms.endAt)<=Date.parse(at)) evidence.gaps.push("original_arrival_or_operating_authority_unverified");
  if (!demands.length || demands.some(row=>row.gaps.length || Date.parse(record.terms.expectedAt)>Date.parse(row.startAt)
    || Date.parse(record.startAt)>Date.parse(row.startAt) || Date.parse(record.endAt)<Date.parse(row.endAt)))
    evidence.gaps.push("original_supply_window_does_not_cover_shortage");
  evidence.supply={agreementId:record.id,revision:record.revision,expectedAt:record.terms.expectedAt,startAt:record.startAt,endAt:record.endAt,
    plannedQuantity:record.plannedQuantity,currency:record.terms.currency,fee:record.terms.fee};
  result.target=supplyTarget(record);result.targetHash=hash(result.target);
  if (evidence.gaps.length) return;
  result.readiness="ready";result.reason="独立未成交缺货与原合作草稿的费用、地点和预计到达可核，可进入原草稿人工确认";
  result.expectedImpact="准备原合作供给草稿的人工复核；不签约、不增加库存、不承诺到达或成交";
  result.assumptions.push("预计到达不是实际接收或验收","原计划数量不按意向数量自动增减",
    "费用机制沿原条款，实际应付仍由原对账决定，未预测新增利润");
}
export function supplyPreparation(target:SupplyAdviceTarget,operationId:string):ForecastSupplyPreparation {
  return {kind:"partner.draft",objectId:target.id,operationId,requiresOriginalConfirmation:true,
    prefill:{action:"draft",expectedRevision:target.revision,terms:target.terms}};
}
export async function observeSupplyAdvice(services:ForecastServices,actor:ForecastActor,preparation:ForecastAdvicePreparation,
  ref:ForecastSupplyPreparation):Promise<ForecastAdviceEffect> {
  const receipt=await new RentalPartnerApplication(services.primary.core,services.foundation.idempotent)
    .original(actor.tenantId,ref.objectId,ref.operationId);
  const effect:ForecastAdviceEffect={state:"unknown",observedAt:new Date().toISOString(),objectId:ref.objectId,operationId:ref.operationId,
    originalRevision:null,originalStatus:null,disposedQuantity:null,received:null,refunded:null,currency:null,causalAttribution:false,gaps:[]};
  if (receipt.status==="unknown") {effect.gaps.push("original_result_not_observed");return effect;}
  if (receipt.id!==ref.objectId || receipt.operationId!==ref.operationId || receipt.action!=="draft") throw new ConflictException("原合作收据与准备不符");
  if (receipt.status==="rejected") {effect.state="rejected";return effect;}
  return services.database.$transaction(async tx=>{
    await lockRentalBusinessTenant(tx,actor.tenantId);
    const {record,history}=await readAdviceSupply(tx,actor,ref.objectId);
    const event=history.timeline[receipt.revision-1];
    if (!event || event.eventId!==receipt.eventId || event.recordedBy!==actor.userId || event.operationId!==ref.operationId
      || event.input.action!=="draft" || event.input.expectedRevision!==ref.prefill.expectedRevision
      || hash(event.input.terms)!==hash(ref.prefill.terms) || event.recordedAt!==receipt.recordedAt
      || Date.parse(event.recordedAt)<Date.parse(preparation.preparedAt)) throw new ConflictException("原合作草稿与同一准备的原件不一致");
    effect.observedAt=await adviceClock(tx);effect.originalRevision=record.revision;effect.originalStatus=record.status;
    if (Date.parse(event.recordedAt)>=Date.parse(preparation.expiresAt)) {effect.gaps.push("original_action_after_preparation_expired");return effect;}
    const activation=history.timeline.find(row=>row.revision===receipt.revision+1 && row.action==="activate"
      && Date.parse(row.recordedAt)>=Date.parse(event.recordedAt));
    effect.state=activation && record.status==="terminated" ? "cancelled":activation && record.status==="active" ? "effective":"original_saved";
    if (record.status==="active" && !activation) effect.gaps.push("other_original_draft_precedes_activation");
    // 同协议后来的另一草稿可能已激活并接收实物。原草稿没有紧随激活时，不能认领那些数量或当前条款。
    const accepted=activation ? record.receipts.filter(row=>row.acceptedAt!==null):[];
    effect.currency=activation ? ref.prefill.terms.currency:null;
    effect.acceptedSupplyQuantity=accepted.length ? accepted.reduce((sum,row)=>sum+row.quantity,0):null;
    if (!activation) effect.gaps.push("original_prepared_draft_activation_not_observed");
    if (!accepted.length) effect.gaps.push("original_supply_acceptance_not_observed");
    return effect;
  },{isolationLevel:"RepeatableRead",timeout:15000});
}
