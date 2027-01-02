/** 调价/营销建议只准备原草稿。历史价格不改写，不推断价格弹性或许诺收益，发布权独立保留。 */
import { ConflictException, ForbiddenException } from "@nestjs/common";
import { getRequestIdentity } from "@rental-os/platform-server/request-identity";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { Prisma } from "@prisma/client";
import { assertMarketingAuthority } from "./marketing-plan";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { assertForecastCurrent, type ForecastActor } from "./forecast-access";
import { z } from "zod";
import { forecastId, forecastOperation } from "./forecast-validation";
import type { RentalMarketingPlan, RentalMarketingPlanVersion } from "./contracts";
import type { ForecastServices } from "./forecast-application";
import type { ForecastSourceRun } from "./forecast";
import type { AdviceAssessment } from "./forecast-advice-targets";
import type { ForecastAdviceGenerateInput, ForecastAdviceEffect, ForecastAdvicePreparation, ForecastMarketingPreparation } from "./forecast-advice";

export interface PricingAdviceTarget {type:"pricing";plan:RentalMarketingPlan}
export function assertAdvicePricingAuthority(actor:ForecastActor,write=false) {
  return assertMarketingAuthority(getRequestIdentity(),actor,write?"save_draft":"read");
}
/** 原营销草稿的全部修改沿同一行 CAS 修订；保存准备时封住锁外核验后的改版，不保存或发布方案。 */
export async function assertPricingPreparationIn(tx:Prisma.TransactionClient,actor:ForecastActor,target:PricingAdviceTarget) {
  assertAdvicePricingAuthority(actor,true);
  const plan=target.plan;
  if (!plan.draft) throw new ConflictException("原营销草稿待核");
  const rows=await tx.$queryRaw<Array<{id:string}>>(sql`SELECT id FROM rental_marketing_plans
    WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND id=${plan.id}
      AND revision=${plan.revision} AND "categoryCode"=${plan.categoryCode} AND status=${plan.status}
      AND draft=CAST(${JSON.stringify(plan.draft)} AS JSONB)
      AND "publishedVersion" IS NOT DISTINCT FROM ${plan.published?.version ?? null} FOR SHARE`);
  if (rows.length!==1) throw new ConflictException("原营销草稿、适用范围或修订已变化");
  assertAdvicePricingAuthority(actor,true);
}
export async function readAdvicePricing(services:ForecastServices,actor:ForecastActor,id:string) {
  assertAdvicePricingAuthority(actor);
  const context=await services.primary.core.readBusinessContext(actor.tenantId);
  const plans=await services.primary.business.listMarketingPlans(actor.tenantId,context),found=plans.filter(row=>row.id===id);
  if (found.length!==1) throw new ConflictException("原营销草稿不存在或身份不唯一");
  const plan=found[0];
  if (plan.tenantId!==actor.tenantId || plan.workspaceId!==actor.workspaceId) throw new ForbiddenException("原营销草稿不在当前空间");
  const history=await services.primary.business.marketingPlanHistory(actor.tenantId,context,id);
  assertAdvicePricingAuthority(actor);
  return {plan,history};
}
function content(version:RentalMarketingPlanVersion) {
  const {id:_id,tenantId:_tenant,workspaceId:_space,categoryCode:_category,status:_status,version:_version,
    createdAt:_created,updatedAt:_updated,legacySource:_legacy,rules,...fields}=version;
  return {...fields,rules:rules.map(({version:_ruleVersion,...rule})=>rule)};
}
export async function assessPricingAdvice(services:ForecastServices,actor:ForecastActor,input:ForecastAdviceGenerateInput,
  source:ForecastSourceRun,result:AdviceAssessment) {
  const {evidence}=result,original=source.input;
  result.reason="价格和营销须沿真实历史与原草稿评估，不能按成交变化推算涨降价收益";
  if (!input.marketingPlanId) {
    evidence.gaps.push(input.pricingPlanId ? "base_price_draft_original_receipt_not_available":"original_marketing_draft_required");return;
  }
  const {plan,history}=await readAdvicePricing(services,actor,input.marketingPlanId);
  assertForecastCurrent(actor,original.locationId);
  const draft=plan.draft,quotes=original.orders.filter(row=>row.lines.some(line=>line.itemGroupId===input.itemGroupId));
  if (!draft || plan.status==="ended") {evidence.gaps.push("original_edit_draft_not_available");return;}
  if (draft.applicableItemGroupIds.length ? !draft.applicableItemGroupIds.includes(input.itemGroupId)
    : (draft.applicablePricingGroupIds?.length ?? 0)>0) evidence.gaps.push("original_draft_model_scope_not_proved");
  if (!quotes.length || quotes.some(row=>!row.price?.priceVersionId || !row.price.priceVersion || row.gaps.length)
    || !original.coverage.some(row=>row.source==="prices" && row.state==="observed")) evidence.gaps.push("historical_price_and_activity_incomplete");
  if (!original.capacity || evidence.availableQuantity===null) evidence.gaps.push("original_capacity_observation_required");
  if (!history.events.length || history.events.at(-1)?.revision!==plan.revision) evidence.gaps.push("original_marketing_history_incomplete");
  if (draft.effectiveTo && Date.parse(draft.effectiveTo)<=Date.parse(evidence.observedAt)) evidence.gaps.push("original_draft_period_expired");
  evidence.pricing={planId:plan.id,revision:plan.revision,ruleCount:draft.rules.length,publishedVersion:plan.published?.version ?? null,
    historicalQuotes:quotes.length,historyObservedAt:evidence.observedAt};
  result.target={type:"pricing",plan};result.targetHash=hash(result.target);
  if (evidence.gaps.length) return;
  if (plan.published && hash(content(draft))===hash(content(plan.published))) {
    result.readiness="no_action";result.reason="原草稿与当前发布的业务规则相同，未提出新的价格或营销变更";return;
  }
  result.readiness="ready";result.reason="原历史价格、容量与待评估营销草稿可核，建议人工复核其原适用范围和规则";
  result.expectedImpact="准备已有营销草稿的人工复核，不生成折扣、不发布、不改原报价或订单，实际影响只认后续原发布结果";
  result.assumptions.push("未估计价格弹性或新增收益","当前容量不等于历史闲置率",
    "分析地点仅是本次依据，原草稿的客户、型号和经营空间适用范围须在原表单明确确认");
}
export function pricingPreparation(target:PricingAdviceTarget,operationId:string):ForecastMarketingPreparation {
  const draft=target.plan.draft;
  if (!draft) throw new ConflictException("原营销草稿待核");
  return {kind:"marketing.save_draft",objectId:target.plan.id,operationId,requiresOriginalConfirmation:true,
    prefill:{id:target.plan.id,expectedRevision:target.plan.revision,...content(draft)}};
}
export async function observePricingAdvice(services:ForecastServices,actor:ForecastActor,preparation:ForecastAdvicePreparation,
  ref:ForecastMarketingPreparation):Promise<ForecastAdviceEffect> {
  const receipt=await services.primary.business.marketingPlanOperation(actor.tenantId,"save_draft",ref.operationId);
  const effect:ForecastAdviceEffect={state:"unknown",observedAt:new Date().toISOString(),objectId:ref.objectId,operationId:ref.operationId,
    originalRevision:null,originalStatus:null,disposedQuantity:null,received:null,refunded:null,currency:null,causalAttribution:false,gaps:[]};
  if (receipt.status==="unknown") {effect.gaps.push("original_result_not_observed");return effect;}
  if (receipt.planId!==ref.objectId || receipt.action!=="save_draft" || receipt.operationId!==ref.operationId)
    throw new ConflictException("原营销操作与采用准备不符");
  if (receipt.status==="rejected") {effect.state="rejected";return effect;}
  const key=hash({tenantId:actor.tenantId,workspaceId:actor.workspaceId,actorUserId:actor.userId,operationId:ref.operationId});
  const original=await services.foundation.receipts.find(actor.tenantId,"marketing_plan.save_draft",key);
  const saved=z.object({actorUserId:forecastId,action:z.literal("save_draft"),operationId:forecastOperation,
    result:z.object({id:forecastId,revision:z.number().int().positive(),draft:z.record(z.unknown())})}).safeParse(original?.response).data;
  if (!saved || original?.status!=="succeeded" || original.orderId!==null || saved.actorUserId!==actor.userId
    || saved.operationId!==ref.operationId || saved.result.id!==ref.objectId || saved.result.revision!==receipt.revision)
    throw new ConflictException("原营销草稿收据缺少同一准备的原正文");
  const {id:_id,tenantId:_tenant,workspaceId:_space,categoryCode:_category,status:_status,version:_version,
    createdAt:_created,updatedAt:_updated,legacySource:_legacy,rules,...fields}=saved.result.draft;
  const originalRules=z.array(z.record(z.unknown())).safeParse(rules).data;
  const {id:_prefillId,expectedRevision:_revision,...expected}=ref.prefill;
  if (_id!==ref.objectId || _tenant!==actor.tenantId || _space!==actor.workspaceId || _version!=="draft-"+receipt.revision
    || _status!=="draft" || !originalRules || hash({...fields,rules:originalRules.map(({version:_ruleVersion,...rule})=>rule)})!==hash(expected))
    throw new ConflictException("原保存的营销规则与采用准备不同，不能认领为该建议结果");
  const {plan,history}=await readAdvicePricing(services,actor,ref.objectId),event=history.events.find(row=>row.revision===receipt.revision);
  if (receipt.revision!==ref.prefill.expectedRevision+1 || !event || event.actorUserId!==actor.userId || event.action!=="save_draft"
    || event.at!==_updated || Date.parse(event.at)<Date.parse(preparation.preparedAt))
    throw new ConflictException("原营销草稿缺少同一准备的修订和原时点");
  effect.originalRevision=receipt.revision;effect.originalStatus=plan.status;
  if (Date.parse(event.at)>=Date.parse(preparation.expiresAt)) {effect.gaps.push("original_action_after_preparation_expired");return effect;}
  // 只把紧随该原草稿的发布计入采用；后来的另一份草稿或相似规则不能替代它。
  const published=history.events.find(row=>row.revision===receipt.revision+1 && row.action==="publish" && Date.parse(row.at)>=Date.parse(event.at));
  const version=published && history.versions.find(row=>row.version===published.publishedVersion);
  if (version && (version.id!==ref.objectId || version.tenantId!==actor.tenantId || version.workspaceId!==actor.workspaceId
    || version.updatedAt!==published?.at || hash(content(version))!==hash(expected)))
    throw new ConflictException("原发布版本与采用准备的营销范围、规则或时间不符");
  // 暂停或结束只归属本次原草稿直接发布的版本，不能拿另一份草稿的后继状态认领本建议。
  const current=version && plan.published?.version===version.version;
  effect.state=current ? plan.status==="ended" || plan.status==="paused" ? "cancelled":"effective":"original_saved";
  if (!version) effect.gaps.push("original_prepared_draft_publication_not_observed");
  else if (!current) effect.gaps.push("original_published_version_no_longer_current");
  if (version) effect.publishedVersion=version.version;
  return effect;
}
