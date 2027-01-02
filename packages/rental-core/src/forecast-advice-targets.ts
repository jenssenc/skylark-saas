/** 建议只读原业务。准备引用原修订，执行和最终资格仍回原域；历史效果不以今天的配置重算。 */
import { ConflictException, ForbiddenException } from "@nestjs/common";
import { getRequestIdentity } from "@rental-os/platform-server/request-identity";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { randomUUID } from "node:crypto";
import { exitAuthority } from "./asset-exit-policy";
import { assessExitAdvice } from "./forecast-advice-exit";
import { RentalAssetExitApplication } from "./asset-exit-application";
import { assertForecastCurrent, type ForecastActor } from "./forecast-access";
import type { ForecastServices } from "./forecast-application";
import type { ForecastSourceRun, ForecastEvaluationRun } from "./forecast";
import type { ForecastAdvice, ForecastAdviceGenerateInput, ForecastAdviceEvidence, ForecastAdvicePreparation, ForecastAdviceEffect } from "./forecast-advice";
import type { AssetExitSource } from "./asset-exit";
import { assessMaintenanceAdvice, assertMaintenanceAdviceRead, assertMaintenanceTargetVisible, observeMaintenanceAdvice, type MaintenanceAdviceTarget } from "./forecast-advice-maintenance";
import type { Prisma } from "@prisma/client";
import { assessSupplyAdvice, readAdviceSupply, assertSupplyPreparationIn, supplyPreparation, observeSupplyAdvice, type SupplyAdviceTarget } from "./forecast-advice-supply";
import { maintenancePreparation } from "./forecast-advice-maintenance";
import { assessPricingAdvice, readAdvicePricing, assertAdvicePricingAuthority, pricingPreparation, observePricingAdvice,
  type PricingAdviceTarget } from "./forecast-advice-pricing";
import { assessTransferAdvice, assertTransferTargetVisible, currentTransferTarget, transferPreparation, observeTransferAdvice, transferPreparationDeadline,
  type TransferAdviceTarget } from "./forecast-advice-transfer";

export type AdviceTarget = AssetExitSource | MaintenanceAdviceTarget | SupplyAdviceTarget | PricingAdviceTarget | TransferAdviceTarget;
export const isMaintenanceTarget=(target:AdviceTarget):target is MaintenanceAdviceTarget=>"type" in target && target.type==="maintenance";
export const isSupplyTarget=(target:AdviceTarget):target is SupplyAdviceTarget=>"type" in target && target.type==="supply";
export const isPricingTarget=(target:AdviceTarget):target is PricingAdviceTarget=>"type" in target && target.type==="pricing";
export const isTransferTarget=(target:AdviceTarget):target is TransferAdviceTarget=>"type" in target && target.type==="transfer";
export function adviceTargetDeadline(target:AdviceTarget|null) {
  if (!target) return null;
  return isTransferTarget(target) ? transferPreparationDeadline(target) : isMaintenanceTarget(target) ? target.control.startAt
    : isSupplyTarget(target) ? target.terms.expectedAt : isPricingTarget(target) ? target.plan.draft?.effectiveTo ?? null : null;
}
export function advicePreparationTarget(target:AdviceTarget,operationId:string):ForecastAdvicePreparation["target"] {
  if (isTransferTarget(target)) return transferPreparation(target,operationId);
  if (isMaintenanceTarget(target)) return maintenancePreparation(target,operationId);
  if (isSupplyTarget(target)) return supplyPreparation(target,operationId);
  if (isPricingTarget(target)) return pricingPreparation(target,operationId);
  return {kind:"asset_exit.propose",objectId:randomUUID(),operationId,expectedRevision:0,
    prefill:{target:target.target,quantity:target.remainingQuantity},requiresOriginalConfirmation:true};
}

export interface AdviceAssessment {
  readiness:ForecastAdvice["readiness"];reason:string;assumptions:string[];expectedImpact:string;invalidation:string[];
  evidence:ForecastAdviceEvidence;target:AdviceTarget|null;targetHash:string|null;
}
export async function assertAdviceTargetRead(tx:Prisma.TransactionClient,services:ForecastServices,actor:ForecastActor,target:AdviceTarget,cache?:Set<string>) {
  if (isTransferTarget(target)) await assertTransferTargetVisible(tx,services,actor,target,cache);
  else if (isMaintenanceTarget(target)) await assertMaintenanceTargetVisible(tx,services,actor,target);
  else if (isSupplyTarget(target)) await readAdviceSupply(tx,actor,target.id);
  else if (isPricingTarget(target)) assertAdvicePricingAuthority(actor);
  else {
    exitAuthority(getRequestIdentity(),actor.tenantId,actor.workspaceId);
    const {kind,id}=target.target,key="exit:"+kind+":"+id;
    if (!cache?.has(key)) {
      const {source}=await services.primary.core.assetExitBasisIn(tx,actor.tenantId,{kind,id},new Date().toISOString(),undefined,false);
      assertForecastCurrent(actor,source.target.locationId);
      cache?.add(key);
    }
  }
}
export async function assessAdvice(services:ForecastServices,actor:ForecastActor,input:ForecastAdviceGenerateInput,
  source:ForecastSourceRun,evaluation:ForecastEvaluationRun|undefined,observedAt:string,comparison?:ForecastSourceRun,
  exit?:{tx:Prisma.TransactionClient;preparing:boolean}):Promise<AdviceAssessment> {
  const original=source.input,{kind,itemGroupId}=input;
  if (!original.itemGroupIds.includes(itemGroupId)) throw new ForbiddenException("建议型号不在固定输入范围");
  assertForecastCurrent(actor,original.locationId);
  if (evaluation && (evaluation.evaluation.sourceRunId!==source.runId || evaluation.inputSha256!==source.inputSha256))
    throw new ConflictException("预测评估与固定输入不是同一原件");
  const demands=original.waitlist.filter(row=>row.locationId===original.locationId && row.status==="active"
    && row.conversion?.state!=="observed" && Date.parse(row.startAt)>Date.parse(observedAt) && row.originalMissing.some(line=>line.itemGroupId===itemGroupId));
  const unique=new Map<string,typeof demands[number]>();
  let ambiguousDemand=false;
  for (const row of demands) {
    const old=unique.get(row.demandIdentity);
    if (old && hash([old.locationId,old.startAt,old.endAt,old.originalMissing])!==hash([row.locationId,row.startAt,row.endAt,row.originalMissing])) ambiguousDemand=true;
    else unique.set(row.demandIdentity,row);
  }
  const quantities=[...unique.values()].flatMap(row=>row.originalMissing.filter(line=>line.itemGroupId===itemGroupId).map(line=>line.missingQuantity));
  // 空集合只在原缺件观察完整时代表零。部分覆盖时也不能将已知几行的合计当作整体缺口。
  const covered=!ambiguousDemand && original.coverage.some(row=>row.source==="waitlist" && row.state==="observed");
  const capacity=original.capacity?.lines.find(line=>line.itemGroupId===itemGroupId);
  const orders=original.orders.filter(row=>row.lines.some(line=>line.itemGroupId===itemGroupId));
  const unidentifiedOrder=original.orders.some(row=>!row.lines.length || row.lines.some(line=>line.itemGroupId===null));
  const evidence:ForecastAdviceEvidence={sourceRunId:source.runId,inputSha256:source.inputSha256,evaluationRunId:evaluation?.runId ?? null,
    sourceAsOf:original.asOf,observedAt,observedBookings:unidentifiedOrder || orders.some(row=>row.knownAt===null || row.gaps.length || !row.lifecycle)
      ? null : orders.filter(row=>row.lifecycle!.cancelledAt===null).length,
    unfulfilledIntents:covered ? unique.size : null,
    missingQuantity:covered && quantities.every((n):n is number=>n!==null) ? quantities.reduce((a,b)=>a+b,0) : null,
    availableQuantity:capacity?.availableQuantity ?? null,currency:null,contribution:null,residual:null,residualBasis:"unavailable",
    idleQuantityMillis:null,gaps:[]};
  const result:AdviceAssessment={readiness:"needs_evidence",reason:"原依据尚不足以准备业务动作",
    assumptions:["已观察订单不等于总市场需求","建议没有占用库存或承诺收入"],
    expectedImpact:"仅供获权人员核对；实际结果分别读取原业务与原资金",
    invalidation:["原范围或对象修订变化","建议或准备期限已过","原依据不可核"],evidence,target:null,targetHash:null};
  if (kind==="replenish") {
    if (ambiguousDemand) evidence.gaps.push("normalized_demand_evidence_ambiguous");
    await assessSupplyAdvice(services,actor,input,source,result);
  } else if (kind==="transfer") {
    await assessTransferAdvice(services,actor,input,source,comparison,result);
  } else if (kind==="maintenance") {
    await assessMaintenanceAdvice(services,actor,input,source,result);
  } else if (kind==="pricing") {
    await assessPricingAdvice(services,actor,input,source,result);
  } else if (kind==="asset_exit") {
    if (!exit) throw new ConflictException("退出建议缺少同一事务下的原件核对");
    await assessExitAdvice(exit.tx,services,actor,input,original,result,exit.preparing);
  }
  evidence.gaps=[...new Set(evidence.gaps)];
  return result;
}

/** 准备只预分配原表单对象和原号。它不调用 propose/approve/dispose。 */
export async function currentAdviceTarget(services:ForecastServices,actor:ForecastActor,advice:ForecastAdvice,expected:AdviceTarget) {
  if (isTransferTarget(expected)) return currentTransferTarget(services,actor,expected);
  if (isPricingTarget(expected)) {
    assertAdvicePricingAuthority(actor,true);
    const {plan}=await readAdvicePricing(services,actor,expected.plan.id);
    if (hash({type:"pricing",plan})!==hash(expected)) throw new ConflictException("原营销草稿、适用范围或修订已变化");
    return;
  }
  if (isSupplyTarget(expected)) {
    await services.database.$transaction(async tx=>{
      await assertSupplyPreparationIn(tx,services,actor,expected);
    },{isolationLevel:"RepeatableRead",timeout:15000});
    return;
  }
  if (isMaintenanceTarget(expected)) {
    const authority=assertMaintenanceAdviceRead(actor,true);
    if (!["rental-core:maintenance:manage","rental-core:asset:control:manage"].every(authority.allowed))
      throw new ForbiddenException("养护错峰准备须有原工单和管控办理权限");
    assertForecastCurrent(actor,advice.locationId);return;
  }
  exitAuthority(getRequestIdentity(),actor.tenantId,actor.workspaceId,"propose");
  // 退出目标、政策和在册证据统一在准备事务内重读，避免锁前的旧份额通过准备。
  assertForecastCurrent(actor,advice.locationId);
}

/** 原申请收据与实物结果分开。不能通过相似对象、金额或今天的来源修订认领历史。 */
export async function observeAdviceTarget(services:ForecastServices,actor:ForecastActor,preparation:ForecastAdvicePreparation,
  advice:Pick<ForecastAdvice,"itemGroupId"|"locationId"|"evidence">,source:ForecastSourceRun):Promise<ForecastAdviceEffect> {
  const ref=preparation.target;
  if (ref.kind==="asset_transfer.dispatch") return observeTransferAdvice(services,actor,preparation,ref);
  if (ref.kind==="preventive.arrange") return observeMaintenanceAdvice(services,actor,preparation,ref,advice,source);
  if (ref.kind==="partner.draft") return observeSupplyAdvice(services,actor,preparation,ref);
  if (ref.kind==="marketing.save_draft") return observePricingAdvice(services,actor,preparation,ref);
  const receipt=await new RentalAssetExitApplication(services.primary.core,services.foundation.idempotent)
    .read(actor.tenantId,actor.userId,ref.objectId,"propose",ref.operationId);
  const effect:ForecastAdviceEffect={state:"unknown",observedAt:new Date().toISOString(),objectId:ref.objectId,operationId:ref.operationId,
    originalRevision:null,originalStatus:null,disposedQuantity:null,received:null,refunded:null,currency:null,causalAttribution:false,gaps:[]};
  if (receipt.status==="unknown") {effect.gaps.push("original_result_not_observed");return effect;}
  if (receipt.status==="rejected") {effect.state="rejected";return effect;}
  const original=await services.primary.core.assetExit(actor.tenantId,ref.objectId);
  const record=original.record, event=original.history.find(row=>row.operationId===ref.operationId && row.action==="propose");
  if (!event || record.createdBy!==actor.userId || event.recordedBy!==actor.userId || event.revision!==receipt.revision
    || record.id!==ref.objectId || record.workspaceId!==actor.workspaceId || record.tenantId!==actor.tenantId
    || hash(record.fields.target)!==hash(ref.prefill.target) || record.fields.quantity!==ref.prefill.quantity
    || Date.parse(event.recordedAt)<Date.parse(preparation.preparedAt)) throw new ConflictException("原退出申请与采用准备不一致");
  effect.originalRevision=record.revision;effect.originalStatus=record.status;
  if (Date.parse(event.recordedAt)>=Date.parse(preparation.expiresAt)) {effect.gaps.push("original_action_after_preparation_expired");return effect;}
  effect.state=record.status==="disposed" ? "effective" : record.status==="cancelled" || record.status==="rejected" ? "cancelled" : "original_saved";
  if (record.disposition && record.status==="disposed") {
    effect.disposedQuantity=record.disposition.quantity;
    effect.received=record.funds?.received ?? null;effect.refunded=record.funds?.refunded ?? null;effect.currency=record.funds?.currency ?? null;
  }
  return effect;
}
