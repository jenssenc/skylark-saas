/** 固定依据上的建议和采用准备。锁外评估、锁内复核原修订并保存建议，不代办目标业务或重做未知动作。 */
import { ConflictException, ForbiddenException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { lockRentalBusinessTenant } from "./postgres-business-fence";
import { FORECAST_ADOPT, FORECAST_ADVISE, type ForecastAdvice, type ForecastAdviceCommand, type ForecastAdviceGenerateInput,
  type ForecastAdviceListQuery, type ForecastAdviceOriginal, type ForecastAdvicePage, type ForecastAdvicePrepareInput,
  type ForecastAdviceObserveInput, type ForecastAdviceReceipt } from "./forecast-advice";
import type { ForecastAdviceHistoryQuery, ForecastAdviceHistoryPage } from "./forecast-advice";
import { forecastActor, forecastAllows, assertForecastCurrent, enterForecast, type ForecastActor } from "./forecast-access";
import { forecastId, forecastOperation, readForecastInput } from "./forecast-validation";
import { adviceCommand, adviceGenerate, adviceList, adviceHistory, adviceObserve, advicePrepare } from "./forecast-advice-validation";
import { ForecastAdviceStore, adviceClock, adviceConflict, type AdviceDocument } from "./postgres-forecast-advice";
import { ForecastRuns } from "./postgres-forecast-runs";
import { assessAdvice, assertAdviceTargetRead, currentAdviceTarget, observeAdviceTarget, isMaintenanceTarget, isSupplyTarget, isPricingTarget, isTransferTarget,
  advicePreparationTarget, adviceTargetDeadline } from "./forecast-advice-targets";
import { RENTAL_MARKETING_EDIT_PERMISSIONS } from "./marketing-plan";
import { assertTransferPreparationIn, assertTransferCostVisibleIn, transferEffectCostGapIn } from "./forecast-advice-transfer";
import { assertSupplyPreparationIn } from "./forecast-advice-supply";
import { assertPricingPreparationIn } from "./forecast-advice-pricing";
import { periodAuthority } from "./postgres-asset-accounting";
import { assertMaintenancePreparationIn } from "./forecast-advice-maintenance";
import { exitAuthority } from "./asset-exit-policy";
import { getRequestIdentity } from "@rental-os/platform-server/request-identity";
import type { ForecastServices } from "./forecast-application";
import type { ForecastSourceRun, ForecastEvaluationRun } from "./forecast";
import type { RentalIndustryEntitlement } from "./industry-entitlements";
import type { Prisma } from "@prisma/client";
const scopeHash=(actor:ForecastActor)=>hash([actor.tenantId,actor.workspaceId,actor.userId,actor.dataScope,
  actor.locations ? [...actor.locations].sort():null]);
const currentAdviceState=(view:AdviceDocument["view"])=>view.state==="effective" && view.preparation
  && view.effect && view.effect.state!=="effective" ? "prepared":view.state;

export class ForecastAdviceApplication {
  private readonly store:ForecastAdviceStore;
  private readonly runs:ForecastRuns;
  constructor(private readonly services:ForecastServices,private readonly entitlement:RentalIndustryEntitlement<Prisma.TransactionClient>) {
    this.store=new ForecastAdviceStore(services);this.runs=new ForecastRuns(services);
  }
  private async transaction<T>(actor:ForecastActor,work:(tx:Prisma.TransactionClient)=>Promise<T>,
    isolationLevel:"RepeatableRead"|"ReadCommitted"="RepeatableRead") {
    return this.services.database.$transaction(async (tx:Prisma.TransactionClient)=>{
      await lockRentalBusinessTenant(tx,actor.tenantId);
      if (forecastActor().identityHash!==actor.identityHash) throw new ForbiddenException("建议办理身份已变化");
      const value=await work(tx);
      if (forecastActor().identityHash!==actor.identityHash) throw new ForbiddenException("建议办理范围已变化");
      return value;
    },{isolationLevel,timeout:20000});
  }
  private permit(actor:ForecastActor,code:string) {
    if (!forecastAllows(actor,code)) throw new ForbiddenException("当前岗位没有该建议动作权限");
  }
  private async source(tx:Prisma.TransactionClient,actor:ForecastActor,id:string) {
    const run=await this.runs.read(tx,actor,id);
    if (run.algorithm!=="source-snapshot-1") throw new ConflictException("建议须引用一份固定原始输入");
    return run;
  }
  private async visible(tx:Prisma.TransactionClient,actor:ForecastActor,doc:AdviceDocument,cache=new Set<string>()) {
    if (actor.own && doc.ownerId!==actor.userId) throw new ForbiddenException("建议不在本人范围");
    assertForecastCurrent(actor,doc.view.locationId);
    if (doc.target) await assertAdviceTargetRead(tx,this.services,actor,doc.target,cache);
    if (doc.view.kind==="asset_exit" && doc.view.evidence.residual!==null) {
      const target=doc.view.parameters.target;
      if (!target || !periodAuthority(getRequestIdentity(),actor.tenantId,actor.workspaceId,target).access.depreciation)
        throw new ForbiddenException("读取原退出残值须有折旧查看权限");
    }
    // 缺件/排程尚不支持准备时也可能已列示运输参考成本，读取不能因 target 为空绕过原成本权限。
    const cost=doc.view.evidence.transfer?.costBasis;
    if (cost && (!doc.target || !isTransferTarget(doc.target))) await assertTransferCostVisibleIn(tx,this.services,actor,cost.costId,cache);
    for (const id of [doc.view.evidence.sourceRunId,doc.view.evidence.evaluationRunId,doc.view.parameters.comparisonRunId]) if (id && !cache.has(id)) {
      await this.runs.read(tx,actor,id);cache.add(id);
    }
    const costs=doc.view.effect?.transportCosts;
    return costs ? transferEffectCostGapIn(tx,this.services,actor,costs.records,cache):undefined;
  }
  private project(actor:ForecastActor,doc:AdviceDocument,at:string,historical=false,
    transportCostGap?:Awaited<ReturnType<typeof transferEffectCostGapIn>>):ForecastAdvice {
    const v=doc.view,expired=Date.parse(at)>=Date.parse(v.expiresAt);
    // 旧件可能在后继取消/待核后仍留着 effective。只校正当前投影，原历史正文与摘要保持不变。
    const currentState=historical ? v.state:currentAdviceState(v);
    const state=expired && !["effective","ignored"].includes(currentState) ? "expired" as const:currentState;
    const actions:ForecastAdvice["actions"]=[];
    if (doc.ownerId===actor.userId) {
      actions.push("view");
      if (!v.preparation && state!=="ignored" && forecastAllows(actor,FORECAST_ADVISE)) actions.push("ignore");
      const targetCodes=doc.target && isMaintenanceTarget(doc.target)
        ? ["rental-core:preventive:arrange","rental-core:maintenance:manage","rental-core:asset:control:manage"]
        : doc.target && isTransferTarget(doc.target) ? ["rental-core:asset:transfer:dispatch"]
        : doc.target && isSupplyTarget(doc.target) ? ["rental-core:partner:manage"] : doc.target && isPricingTarget(doc.target)
          ? [] : ["rental-core:asset:exit:manage"];
      if (!expired && !v.preparation && state!=="ignored" && v.readiness==="ready"
        && (v.kind!=="asset_exit" || v.evidence.idleWindow?.status==="continuous")
        && forecastAllows(actor,FORECAST_ADOPT,...targetCodes) && (!doc.target || !isPricingTarget(doc.target)
          || RENTAL_MARKETING_EDIT_PERMISSIONS.some(code=>forecastAllows(actor,code)))) actions.push("prepare");
      if (v.preparation && forecastAllows(actor,FORECAST_ADOPT)) actions.push("observe");
    }
    let effect=v.effect;
    // 原收据和历史正文不变。当前读权或成本原件不足时，只收起金额及成本引用，调拨事实仍按原观察展示。
    if (effect?.transportCosts && transportCostGap) effect={...effect,
      transportCosts:{coverage:"unavailable",records:[],paymentObserved:false},
      gaps:[...new Set([...effect.gaps,transportCostGap])]};
    if (effect && v.kind==="asset_exit" && !exitAuthority(getRequestIdentity(),actor.tenantId,actor.workspaceId).seeCash)
      effect={...effect,received:null,refunded:null,currency:null,gaps:[...new Set([...effect.gaps,"original_funds_scope_limited"])]};
    return {...v,state,effect,adviceHash:hash(doc),actions};
  }
  async detail(input:string):Promise<ForecastAdvice> {
    const id=readForecastInput(forecastId,input),actor=forecastActor();
    return this.transaction(actor,async tx=>{
      const doc=await this.store.read(tx,actor,id),costGap=await this.visible(tx,actor,doc);
      return this.project(actor,doc,await adviceClock(tx),false,costGap);
    });
  }
  async list(input:ForecastAdviceListQuery):Promise<ForecastAdvicePage> {
    const q=readForecastInput(adviceList,input),actor=forecastActor();
    return this.transaction(actor,async tx=>{
      assertForecastCurrent(actor,q.locationId);
      const result=await this.store.list(tx,actor,q),cache=new Set<string>(),at=await adviceClock(tx);
      const rows:ForecastAdvice[]=[];
      for (const doc of result.documents) {
        const costGap=await this.visible(tx,actor,doc,cache);
        rows.push(this.project(actor,doc,at,false,costGap));
      }
      return {rows,next:result.next};
    });
  }
  async original(input:string):Promise<ForecastAdviceOriginal> {
    const operationId=readForecastInput(forecastOperation,input),actor=forecastActor();
    try {return await this.transaction(actor,async tx=>{
      return this.originalIn(tx,actor,operationId);
    });} catch (error) {
      if (!(error instanceof ConflictException)) throw error;
      return {state:"unknown",operationId,retryable:false};
    }
  }
  async history(input:ForecastAdviceHistoryQuery):Promise<ForecastAdviceHistoryPage> {
    const value=readForecastInput(adviceHistory,input),actor=forecastActor();
    return this.transaction(actor,async tx=>{
      const head=await this.store.read(tx,actor,value.adviceId),cache=new Set<string>();
      await this.visible(tx,actor,head,cache);
      const page=await this.store.history(tx,actor,value);
      const rows:ForecastAdviceHistoryPage["rows"]=[];
      for (const row of page.rows) {
        const costGap=await this.visible(tx,actor,row.document,cache);
        // 历史条目保留原状态/时点；当前 ACL 仍独立裁定可披露的成本，不改原历史或据此生成新动作。
        rows.push({receipt:row.receipt,advice:{...this.project(actor,row.document,row.receipt.occurredAt,true,costGap),actions:[]}});
      }
      return {rows,nextBeforeRevision:page.nextBeforeRevision};
    });
  }
  private async originalIn(tx:Prisma.TransactionClient,actor:ForecastActor,operationId:string,request?:object) {
    const original=await this.store.originalDocument(tx,actor,operationId,request);
    if (original.receipt.state==="committed") {
      if (!original.document) throw adviceConflict();
      await this.visible(tx,actor,original.document);
    }
    return original.receipt;
  }
  async generate(input:ForecastAdviceGenerateInput):Promise<ForecastAdviceReceipt> {
    const actor=forecastActor(),value=readForecastInput(adviceGenerate,input),request={action:"generate" as const,input:value};
    this.permit(actor,FORECAST_ADVISE);
    const before=await this.transaction(actor,async tx=>{
      const previous=await this.originalIn(tx,actor,value.operationId,request);
      if (previous.state==="committed") return {previous};
      const source=await this.source(tx,actor,value.sourceRunId);
      await enterForecast(tx,actor,source.input.locationId,this.entitlement);
      const run=value.evaluationRunId ? await this.runs.read(tx,actor,value.evaluationRunId):undefined;
      if (run && run.algorithm!=="rental-forecast-baseline-1") throw new ConflictException("请引用原预测评估");
      const comparison=value.comparisonRunId ? await this.source(tx,actor,value.comparisonRunId):undefined;
      return {source,evaluation:run,comparison,at:await adviceClock(tx)};
    });
    if (before.previous) return before.previous;
    const {source,evaluation,at,comparison}=before;
    if (!source || !at) throw adviceConflict();
    const prior=value.kind==="asset_exit" ? undefined:await assessAdvice(this.services,actor,value,source,evaluation,at,comparison);
    return this.transaction(actor,async tx=>this.store.record(tx,actor,request,async()=>{
      await enterForecast(tx,actor,source.input.locationId,this.entitlement);
      await this.source(tx,actor,source.runId);
      const assessment=prior ?? await assessAdvice(this.services,actor,value,source,evaluation,at,comparison,{tx,preparing:false});
      const now=await adviceClock(tx),{operationId,sourceRunId,evaluationRunId,...parameters}=value;
      const boundary=adviceTargetDeadline(assessment.target);
      const view:AdviceDocument["view"]={version:"rental-forecast-advice-1",adviceId:randomUUID(),revision:1,kind:value.kind,
        itemGroupId:value.itemGroupId,locationId:source.input.locationId,createdAt:now,updatedAt:now,
        expiresAt:new Date(Math.min(Date.parse(now)+86400000,boundary ? Date.parse(boundary):Infinity)).toISOString(),state:"generated",readiness:assessment.readiness,
        reason:assessment.reason,assumptions:assessment.assumptions,expectedImpact:assessment.expectedImpact,invalidation:assessment.invalidation,
        parameters,evidence:assessment.evidence,preparation:null,effect:null};
      return {view,ownerId:actor.userId,target:assessment.target,targetHash:assessment.targetHash,preparationIdentity:null};
    }));
  }
  async mark(input:ForecastAdviceCommand,action:"view"|"ignore"):Promise<ForecastAdviceReceipt> {
    const value=readForecastInput(adviceCommand,input),actor=forecastActor();
    if (action==="ignore") this.permit(actor,FORECAST_ADVISE);
    return this.transaction(actor,async tx=>{
      const previous=await this.originalIn(tx,actor,value.operationId,{action,input:value});
      if (previous.state==="committed") return previous;
      await this.visible(tx,actor,await this.store.read(tx,actor,value.adviceId));
      return this.store.record(tx,actor,{action,input:value},async()=>{
        const {doc}=await this.editable(tx,actor,value),now=await adviceClock(tx);
        if (action==="ignore" && doc.view.preparation) throw new ConflictException("已准备的原动作只能按原号核对，不能以忽略清除");
        return {...doc,view:{...doc.view,revision:doc.view.revision+1,updatedAt:now,
          state:action==="ignore" ? "ignored":doc.view.state==="generated" ? "viewed":currentAdviceState(doc.view)}};
      });
    });
  }
  private async editable(tx:Prisma.TransactionClient,actor:ForecastActor,request:ForecastAdviceCommand) {
    const doc=await this.store.read(tx,actor,request.adviceId,true);
    if (doc.ownerId!==actor.userId) throw new ForbiddenException("只能办理本人建议");
    // 本次可见性核验已经逐项核过固定输入。采用和观察都沿这份原件，不另取现时窗口。
    const source=await this.source(tx,actor,doc.view.evidence.sourceRunId);
    await this.visible(tx,actor,doc,new Set([source.runId]));
    if (source.inputSha256!==doc.view.evidence.inputSha256 || source.input.locationId!==doc.view.locationId
      || !source.input.itemGroupIds.includes(doc.view.itemGroupId)) throw adviceConflict();
    if (doc.view.revision!==request.revision || hash(doc)!==request.adviceHash) throw adviceConflict();
    return {doc,source};
  }
  async prepare(input:ForecastAdvicePrepareInput):Promise<ForecastAdviceReceipt> {
    const value=readForecastInput(advicePrepare,input),actor=forecastActor(),request={action:"prepare" as const,input:value};
    this.permit(actor,FORECAST_ADOPT);
    const before=await this.transaction(actor,async tx=>{
      const previous=await this.originalIn(tx,actor,value.operationId,request);
      if (previous.state==="committed") return {previous};
      const {doc,source}=await this.editable(tx,actor,value),at=await adviceClock(tx);
      await enterForecast(tx,actor,doc.view.locationId,this.entitlement);
      if (doc.view.readiness!=="ready" || doc.view.state==="ignored" || Date.parse(at)>=Date.parse(doc.view.expiresAt)
        || !doc.target || doc.view.preparation)
        throw new ConflictException("建议不可采用，请查原准备或核对缺失依据");
      const evaluationId=doc.view.evidence.evaluationRunId;
      const run=evaluationId ? await this.runs.read(tx,actor,evaluationId):undefined;
      if (run && run.algorithm!=="rental-forecast-baseline-1") throw adviceConflict();
      const comparisonId=doc.view.parameters.comparisonRunId;
      const comparison=comparisonId ? await this.source(tx,actor,comparisonId):undefined;
      return {doc,source,evaluation:run,comparison,at};
    });
    if (before.previous) return before.previous;
    const doc=before.doc;
    if (!doc?.target) throw adviceConflict();
    await currentAdviceTarget(this.services,actor,this.project(actor,doc,new Date().toISOString()),doc.target);
    const params={...doc.view.parameters,operationId:value.operationId,sourceRunId:doc.view.evidence.sourceRunId};
    const prior=doc.view.kind==="asset_exit" ? undefined:await assessAdvice(this.services,actor,params,
      before.source!,before.evaluation,before.at!,before.comparison);
    return this.transaction(actor,tx=>this.store.record(tx,actor,request,async()=>{
      const {doc:current}=await this.editable(tx,actor,value);
      await enterForecast(tx,actor,current.view.locationId,this.entitlement);
      if (current.view.preparation || current.targetHash!==doc.targetHash) throw adviceConflict();
      const reassessed=prior ?? await assessAdvice(this.services,actor,params,before.source!,before.evaluation,
        before.at!,before.comparison,{tx,preparing:true});
      const original=doc.view.evidence,currentEvidence=reassessed.evidence;
      if (reassessed.readiness!=="ready" || reassessed.targetHash!==doc.targetHash
        || original.currency!==currentEvidence.currency || original.contribution!==currentEvidence.contribution
        || original.residual!==currentEvidence.residual || original.idleQuantityMillis!==currentEvidence.idleQuantityMillis
        || doc.view.kind==="asset_exit" && (!original.idleWindow || original.idleWindow.evidenceHash!==currentEvidence.idleWindow?.evidenceHash))
        throw new ConflictException("建议依赖的原需求、对象或业务依据已变化，请重新生成建议");
      const target=doc.target!;
      if (isTransferTarget(target)) await assertTransferPreparationIn(tx,actor,target);
      else if (isSupplyTarget(target)) await assertSupplyPreparationIn(tx,this.services,actor,target);
      else if (isPricingTarget(target)) await assertPricingPreparationIn(tx,actor,target);
      else if (isMaintenanceTarget(target)) await assertMaintenancePreparationIn(tx,this.services,actor,target);
      // 等待原修订锁期间窗口也可能到期，不能用等待前的时钟签发准备。
      const now=await adviceClock(tx);
      if (Date.parse(now)>=Date.parse(current.view.expiresAt)) throw adviceConflict();
      const boundary=adviceTargetDeadline(target),expires=Math.min(Date.parse(current.view.expiresAt),Date.parse(now)+15*60000,
        boundary ? Date.parse(boundary):Infinity);
      if (!Number.isFinite(expires) || expires<=Date.parse(now)) throw new ConflictException("原准备的办理窗口已过，请重新核对原依据");
      const preparation={preparationId:randomUUID(),preparedAt:now,
        expiresAt:new Date(expires).toISOString(),sourceHash:current.targetHash!,
        target:advicePreparationTarget(target,"fore_"+randomUUID())};
      return {...current,preparationIdentity:scopeHash(actor),
        view:{...current.view,revision:current.view.revision+1,updatedAt:now,state:"prepared",preparation}};
    }),isMaintenanceTarget(doc.target)?"ReadCommitted":"RepeatableRead");
  }
  async observe(input:ForecastAdviceObserveInput):Promise<ForecastAdviceReceipt> {
    const value=readForecastInput(adviceObserve,input),actor=forecastActor(),request={action:"observe" as const,input:value};
    this.permit(actor,FORECAST_ADOPT);
    const before=await this.transaction(actor,async tx=>{
      const previous=await this.originalIn(tx,actor,value.operationId,request);
      if (previous.state==="committed") return {previous};
      const {doc,source}=await this.editable(tx,actor,value);
      if (!doc.view.preparation || doc.view.preparation.preparationId!==value.preparationId || doc.preparationIdentity!==scopeHash(actor)) throw adviceConflict();
      return {doc,source};
    });
    if (before.previous) return before.previous;
    const doc=before.doc;
    if (!doc?.view.preparation || !before.source) throw adviceConflict();
    const effect=await observeAdviceTarget(this.services,actor,doc.view.preparation,doc.view,before.source);
    return this.transaction(actor,tx=>this.store.record(tx,actor,request,async()=>{
      const {doc:current}=await this.editable(tx,actor,value),now=await adviceClock(tx);
      if (current.preparationIdentity!==scopeHash(actor) || current.view.preparation?.preparationId!==value.preparationId) throw adviceConflict();
      return {...current,view:{...current.view,revision:current.view.revision+1,updatedAt:now,
        // 已准备的原号保持不变。后继取消或结果待核不能继续沿用先前的当前生效标签。
        state:effect.state==="effective"?"effective":"prepared",effect}};
    }));
  }
}
