/** 调拨只准备原发运表单。两地容量、指定实物和历史运输成本各自取证，预计到达不增加库存。 */
import { ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { getRequestIdentity } from "@rental-os/platform-server/request-identity";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { Prisma } from "@prisma/client";
import { postgresUtc } from "./postgres-utc";
import { assertAssetTransferAuthority } from "./postgres-asset-transfers";
import { RentalAssetTransferApplication } from "./asset-transfer-application";
import { verifyTransferReceipts } from "./postgres-asset-transfer-read";
import { lockRentalBusinessTenant } from "./postgres-business-fence";
import { forecastWaitlistSources } from "./postgres-forecast-waitlist";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { sumMoney } from "./money";
import { adviceClock } from "./postgres-forecast-advice";
import { assertForecastCurrent, forecastAllows, type ForecastActor } from "./forecast-access";
import { ACQUISITION_COST_VIEW } from "./acquisition-cost-basis";
import { DISPATCH_VIEW } from "./transport-dispatch";
import { dispatchActor, enterDispatch } from "./transport-dispatch-access";
import { decodeDispatchCost, decodeDispatchCostEvent, dispatchCostView, verifyDispatchCostAccess, type DispatchCostRow } from "./postgres-dispatch-costs";
import { requireRentalIndustryEntitlement, RENTAL_INDUSTRY_FEATURES } from "./industry-entitlements";
import type { ForecastServices } from "./forecast-application";
import type { ForecastSourceRun } from "./forecast";
import type { AdviceAssessment } from "./forecast-advice-targets";
import type { ForecastAdviceGenerateInput, ForecastAdviceEffect, ForecastAdvicePreparation, ForecastTransferPreparation } from "./forecast-advice";
import type { DispatchCostRecord } from "./transport-dispatch-costs";
import type { RentalAssetTransfer } from "./asset-transfers";

export interface TransferAdviceTarget {
  type:"transfer"; asset:{id:string;itemGroupId:string;locationId:string;updatedAt:string};
  fromLocationId:string;toLocationId:string;startAt:string;endAt:string;
  cost:DispatchCostRecord; prior:RentalAssetTransfer;
}
export function assertTransferAdviceRead(actor:ForecastActor,write=false) {
  assertAssetTransferAuthority(getRequestIdentity(),actor.tenantId,actor.workspaceId,write ? "dispatch":"read");
}
export function transferPreparationDeadline(target:TransferAdviceTarget) {
  const elapsed=Date.parse(target.prior.endedAt ?? "")-Date.parse(target.prior.dispatchedAt);
  if (!Number.isFinite(elapsed) || elapsed<=0) throw new ConflictException("原运输时长缺证");
  return new Date(Date.parse(target.startAt)-elapsed).toISOString();
}
/** 锁外已核两地库存；保存准备前同事务封住原实物与费用修订变化，不占用库存或放行发运。 */
export async function assertTransferPreparationIn(tx:Prisma.TransactionClient,actor:ForecastActor,target:TransferAdviceTarget) {
  assertTransferAdviceRead(actor,true);
  assertForecastCurrent(actor,target.fromLocationId);assertForecastCurrent(actor,target.toLocationId);
  const rows=await tx.$queryRaw<Array<{id:string}>>(sql`SELECT a.id FROM rental_assets a JOIN rental_dispatch_costs c
    ON c."tenantId"=a."tenantId" AND c."workspaceId"=a."workspaceId" AND c.id=${target.cost.id}
    WHERE a."tenantId"=${actor.tenantId} AND a."workspaceId"=${actor.workspaceId} AND a.id=${target.asset.id}
      AND a."itemGroupId"=${target.asset.itemGroupId} AND a."locationId"=${target.fromLocationId} AND a.status='available'
      AND a."updatedAt"=${postgresUtc(new Date(target.asset.updatedAt))}
      AND c.revision=${target.cost.revision} AND c.status='confirmed'
      AND c.digest=${hash([actor.tenantId,actor.workspaceId,target.cost])} FOR SHARE OF a,c`);
  if (rows.length!==1) throw new ConflictException("原调出实物或运输成本修订已变化，请重读建议");
}
async function transferAsset(services:ForecastServices,actor:ForecastActor,id:string) {
  assertTransferAdviceRead(actor);
  return services.database.$transaction(async tx=>{
    await lockRentalBusinessTenant(tx,actor.tenantId);
    return transferAssetIn(tx,services,actor,id);
  },{isolationLevel:"RepeatableRead",timeout:15000});
}
async function transferAssetIn(tx:Prisma.TransactionClient,services:ForecastServices,actor:ForecastActor,id:string) {
  const source=services.foundation.coreFacts.preventiveSources(tx,actor.tenantId,actor.workspaceId);
  const asset=await tx.rentalAsset.findFirst({where:{tenantId:actor.tenantId,workspaceId:actor.workspaceId,id,
    AND:[await source.assetWhere(id)]},select:{id:true,itemGroupId:true,locationId:true,status:true,updatedAt:true,
      itemGroup:{select:{inventoryMode:true,status:true}}}});
  if (!asset) throw new NotFoundException("调拨实物不在当前资产范围");
  assertForecastCurrent(actor,asset.locationId);
  return asset;
}
/** 复用运输原读口和当前事务，列表/历史核权不再持一条连接等待嵌套连接。 */
export async function assertTransferCostVisibleIn(tx:Prisma.TransactionClient,services:ForecastServices,actor:ForecastActor,
  id:string,cache=new Set<string>()) {
  const key="forecast-transfer-cost:"+id;
  if (cache.has(key)) return;
  const authority=dispatchActor(ACQUISITION_COST_VIEW);
  if (authority.tenantId!==actor.tenantId || authority.workspaceId!==actor.workspaceId || authority.userId!==actor.userId)
    throw new ForbiddenException("运输成本与分析身份不符");
  await enterDispatch(tx,authority,services.dispatchServices,true);
  await dispatchCostView(tx,authority,services.dispatchServices,id);
  authority.current();cache.add(key);
}
/** 已保存的效果不是永久读权。成批核当次成本修订与当前原件，复用原成本 ACL/来源校验，
 * 只决定能否披露冻结金额；后来更正不回写旧效果，也不抹掉独立可核的调拨结果。 */
export async function transferEffectCostGapIn(tx:Prisma.TransactionClient,services:ForecastServices,actor:ForecastActor,
  records:NonNullable<ForecastAdviceEffect["transportCosts"]>["records"],cache=new Set<string>()) {
  if (!records.length) return;
  const basis="actual_transport_cost_basis_not_observed" as const;
  const key=(record:typeof records[number])=>"forecast-transfer-effect-cost:"+hash(record);
  // 原结果最多两次交接、每次五十份成本。旧件越界或重复不截成“全部可核”。
  if (records.length>100 || records.some(record=>!record.costId || !Number.isSafeInteger(record.revision) || record.revision<1)
    || new Set(records.map(record=>hash([record.costId,record.revision]))).size!==records.length) return basis;
  const pending=records.filter(record=>!cache.has(key(record)));
  if (!pending.length) return;
  try {
    const authority=dispatchActor(ACQUISITION_COST_VIEW);
    if (authority.tenantId!==actor.tenantId || authority.workspaceId!==actor.workspaceId || authority.userId!==actor.userId)
      throw new ForbiddenException("运输成本与分析身份不符");
    await enterDispatch(tx,authority,services.dispatchServices,true);
    const rows=await tx.$queryRaw<Array<DispatchCostRow & { originalRevision:number;originalBody:unknown;
      originalDigest:string;originalRecordedAt:Date }>>(sql`
      SELECT c.*,e.revision AS "originalRevision",e.body AS "originalBody",e.digest AS "originalDigest",e."recordedAt" AS "originalRecordedAt"
      FROM jsonb_to_recordset(CAST(${JSON.stringify(pending.map(record=>({id:record.costId,revision:record.revision})))} AS JSONB))
        AS expected(id text,revision integer)
      JOIN rental_dispatch_costs c ON c."tenantId"=${actor.tenantId} AND c."workspaceId"=${actor.workspaceId} AND c.id=expected.id
      JOIN rental_dispatch_cost_events e ON e."tenantId"=c."tenantId" AND e."workspaceId"=c."workspaceId" AND e.id=c.id
        AND e.revision=expected.revision LIMIT ${pending.length+1}`);
    if (rows.length!==pending.length) return basis;
    const byOriginal=new Map(rows.map(row=>[hash([row.id,row.originalRevision]),row]));
    if (byOriginal.size!==pending.length) return basis;
    // 来源/资产缓存只属于本次读取；同一调拨的多份成本不逐份重查相同原事件。
    const observed:NonNullable<Parameters<typeof verifyDispatchCostAccess>[4]>={sources:new Map(),assets:new Set(),lots:new Set()};
    for (const record of pending) {
      const row=byOriginal.get(hash([record.costId,record.revision]));
      if (!row) return basis;
      const current=decodeDispatchCost(row),original=decodeDispatchCostEvent(actor,{id:row.id,revision:row.originalRevision,
        body:row.originalBody,digest:row.originalDigest,recordedAt:row.originalRecordedAt}).after;
      if (current.revision<original.revision || original.status!=="confirmed" || original.fields.currency!==record.currency
        || sumMoney(original.fields.lines.map(line=>line.amount))!==record.amount) return basis;
      await verifyDispatchCostAccess(tx,authority,services.dispatchServices,current,observed);
      await verifyDispatchCostAccess(tx,authority,services.dispatchServices,original,observed);
    }
    authority.current();pending.forEach(record=>cache.add(key(record)));
  } catch (error) {
    if (error instanceof ForbiddenException || error instanceof NotFoundException) return "actual_transport_cost_scope_limited" as const;
    if (error instanceof ConflictException || error instanceof ServiceUnavailableException) return basis;
    throw error;
  }
}
async function transferCost(services:ForecastServices,actor:ForecastActor,id:string) {
  const view=await services.dispatch.costs.detail(id),cost=view.record,task=cost.source.task;
  if (task.kind!=="transfer" || cost.status!=="confirmed") return {cost,prior:null};
  const history=await services.primary.core.assetTransferHistory(actor.tenantId,task.transferId);
  const sent=history.find(row=>row.action==="dispatch" && row.revision===1);
  const ended=history.find(row=>row.id===task.eventId && row.action==="receive" && row.revision===2);
  if (!sent || !ended || ended.after.status!=="received" || sent.after.assetId!==task.assetId
    || ended.after.assetId!==task.assetId || cost.source.startedAt!==sent.createdAt || cost.source.throughAt!==ended.createdAt
    || cost.source.goods.length!==1 || cost.source.goods[0].assetId!==task.assetId || cost.source.goods[0].quantity!==1
    || cost.source.goods[0].itemGroupId!==sent.after.itemGroupId || cost.source.gaps.length) return {cost,prior:null};
  assertForecastCurrent(actor,sent.after.fromLocationId);assertForecastCurrent(actor,sent.after.toLocationId);
  return {cost,prior:ended.after};
}
export async function assertTransferTargetVisible(tx:Prisma.TransactionClient,services:ForecastServices,actor:ForecastActor,
  target:TransferAdviceTarget,cache?:Set<string>) {
  assertTransferAdviceRead(actor);
  assertForecastCurrent(actor,target.fromLocationId);assertForecastCurrent(actor,target.toLocationId);
  await transferAssetIn(tx,services,actor,target.asset.id);
  await assertTransferCostVisibleIn(tx,services,actor,target.cost.id,cache);
}
export async function currentTransferTarget(services:ForecastServices,actor:ForecastActor,target:TransferAdviceTarget) {
  assertTransferAdviceRead(actor,true);
  const asset=await transferAsset(services,actor,target.asset.id),{cost,prior}=await transferCost(services,actor,target.cost.id);
  if (asset.status!=="AVAILABLE" || asset.itemGroup.inventoryMode!=="SERIALIZED" || asset.itemGroup.status!=="enabled"
    || hash({id:asset.id,itemGroupId:asset.itemGroupId,locationId:asset.locationId,updatedAt:asset.updatedAt.toISOString()})!==hash(target.asset)
    || hash(cost)!==hash(target.cost) || hash(prior)!==hash(target.prior))
    throw new ConflictException("原调出实物、运输成本或交接修订已变化，请重新生成建议");
}
export async function assessTransferAdvice(services:ForecastServices,actor:ForecastActor,input:ForecastAdviceGenerateInput,
  source:ForecastSourceRun,comparison:ForecastSourceRun|undefined,result:AdviceAssessment) {
  const {evidence}=result,original=source.input,at=evidence.observedAt;
  result.reason="调拨须核两地同档期容量、指定实物及可比的原运输成本与耗时";
  if (!comparison || comparison.runId!==input.comparisonRunId) {evidence.gaps.push("other_location_original_input_required");return;}
  const other=comparison.input;
  assertForecastCurrent(actor,other.locationId);assertTransferAdviceRead(actor);
  if (other.locationId===original.locationId || !other.itemGroupIds.includes(input.itemGroupId))
    throw new ConflictException("调拨对照须为同一型号的另一获权地点");
  const capacity=original.capacity,donor=other.capacity?.lines.find(line=>line.itemGroupId===input.itemGroupId);
  evidence.transfer={comparisonRunId:comparison.runId,locationId:other.locationId,sourceAsOf:other.asOf,
    availableQuantity:donor?.availableQuantity ?? null,transportCost:null,transportCurrency:null,travelMinutes:null};
  if (!capacity || !other.capacity || capacity.startAt!==other.capacity.startAt || capacity.endAt!==other.capacity.endAt)
    evidence.gaps.push("both_locations_same_original_window_required");
  if (!donor || donor.inventoryMode!=="serialized" || donor.availableQuantity<1) evidence.gaps.push("donor_original_spare_capacity_not_observed");
  if (evidence.unfulfilledIntents===null || evidence.missingQuantity===null) evidence.gaps.push("original_shortage_coverage_incomplete");
  else if (evidence.unfulfilledIntents===0 || evidence.missingQuantity===0) {
    result.readiness="no_action";result.reason="未观察到可核的未成交缺货意向";
  }
  if (input.target?.kind!=="asset" || !input.transportCostId) {evidence.gaps.push("original_transfer_asset_and_cost_required");return;}
  const asset=await transferAsset(services,actor,input.target.id),{cost,prior}=await transferCost(services,actor,input.transportCostId);
  if (asset.itemGroupId!==input.itemGroupId || asset.locationId!==other.locationId)
    throw new ForbiddenException("调出实物与原对照型号或地点不符");
  if (asset.status!=="AVAILABLE" || asset.itemGroup.inventoryMode!=="SERIALIZED" || asset.itemGroup.status!=="enabled")
    evidence.gaps.push("original_transfer_asset_not_available");
  const minutes=prior?.endedAt ? (Date.parse(prior.endedAt)-Date.parse(prior.dispatchedAt))/60000:null;
  if (!prior || prior.fromLocationId!==other.locationId || prior.toLocationId!==original.locationId
    || prior.itemGroupId!==input.itemGroupId || minutes===null || !Number.isFinite(minutes) || minutes<=0)
    evidence.gaps.push("same_route_model_completed_cost_and_duration_required");
  else {
    evidence.transfer.transportCost=sumMoney(cost.fields.lines.map(row=>row.amount));
    evidence.transfer.transportCurrency=cost.fields.currency;evidence.transfer.travelMinutes=minutes;
    evidence.transfer.costBasis={costId:cost.id,revision:cost.revision,transferId:prior.id,recordedAt:cost.recordedAt,
      scope:"historical_same_route_model",paymentObserved:false};
  }
  if (!capacity || Date.parse(capacity.startAt)<=Date.parse(at)+(minutes ?? 0)*60000)
    evidence.gaps.push("original_transfer_arrival_window_insufficient");
  if (capacity && Date.parse(capacity.endAt)-Date.parse(at)>93*86400000) evidence.gaps.push("asset_schedule_window_not_supported");
  if (result.readiness==="no_action" || evidence.gaps.length || !capacity || !prior) return;
  const demands=original.waitlist.filter(row=>row.status==="active" && row.locationId===original.locationId
    && row.conversion?.state!=="observed" && Date.parse(row.startAt)>Date.parse(at)
    && row.originalMissing.some(line=>line.itemGroupId===input.itemGroupId && line.missingQuantity!==null && line.missingQuantity>0));
  const current=await services.database.$transaction(async tx=>{
    await lockRentalBusinessTenant(tx,actor.tenantId);
    await requireRentalIndustryEntitlement(services.preventiveServices.entitlement,tx,actor,RENTAL_INDUSTRY_FEATURES.waitlist);
    return forecastWaitlistSources(tx,actor,{from:original.from,before:original.before,locationId:original.locationId,
      itemGroupIds:original.itemGroupIds},new Date(await adviceClock(tx)),services.customers.customerOperations);
  },{isolationLevel:"RepeatableRead",timeout:15000});
  const byId=new Map(current.map(row=>[row.intentId,row]));
  if (!demands.length || demands.some(row=>{
    const now=byId.get(row.intentId);
    return row.startAt<capacity.startAt || row.endAt>capacity.endAt || !now || now.revision!==row.revision || now.status!=="active"
      || now.gaps.length || now.conversion?.state!=="not_observed" || now.demandIdentity!==row.demandIdentity
      || hash(now.originalMissing)!==hash(row.originalMissing);
  })) evidence.gaps.push("original_shortage_changed_or_window_not_covered");
  const stock=await Promise.all([original.locationId,other.locationId].map(locationId=>services.primary.core.readAvailability(actor.tenantId,
    {locationId,startAt:capacity.startAt,endAt:capacity.endAt,lines:[{itemGroupId:input.itemGroupId,quantity:1}]})));
  if (stock.some(row=>row.lines.length!==1 || row.lines[0].itemGroupId!==input.itemGroupId || row.lines[0].inventoryMode!=="serialized"))
    evidence.gaps.push("current_two_location_capacity_unverified");
  else {
    if (!stock[1].available || stock[1].lines[0].availableQuantity<1) evidence.gaps.push("current_donor_capacity_no_longer_available");
    // 缺件是原整单的缺口，不是总需求。容量变动须换一份原观察，不能拿缺口再扣一次库存。
    if (evidence.availableQuantity===null || stock[0].lines[0].availableQuantity!==evidence.availableQuantity)
      evidence.gaps.push("recipient_capacity_changed_since_source");
  }
  const schedule=await services.primary.core.readAssetSchedule(actor.tenantId,{assetId:asset.id,locationId:other.locationId,
    startAt:at,endAt:capacity.endAt});
  if (schedule.rows.length!==1 || schedule.rows[0].id!==asset.id || schedule.rows[0].entries.length || schedule.rows[0].overlaps.length)
    evidence.gaps.push("selected_asset_current_schedule_not_free");
  assertForecastCurrent(actor,original.locationId);assertForecastCurrent(actor,other.locationId);
  if (evidence.gaps.length) return;
  result.target={type:"transfer",asset:{id:asset.id,itemGroupId:asset.itemGroupId,locationId:asset.locationId,updatedAt:asset.updatedAt.toISOString()},
    fromLocationId:other.locationId,toLocationId:original.locationId,startAt:capacity.startAt,endAt:capacity.endAt,cost,prior};
  result.targetHash=hash(result.target);result.readiness="ready";
  result.reason="两地原容量与未成交缺件可核，同向同型号有真实运输成本和耗时，可准备指定实物的人工调出确认";
  result.assumptions.push("两地观察不是同时锁货，原发运仍复核指定实物、来源预约峰值及全部限制",
    "运输金额和耗时仅为已完成同向同型号运输的历史参考，不是本次报价、实付或到达保证",
    "目标档期起点只是计划到达时点，实际签收前不计入目的地供给");
  result.expectedImpact="准备原实物的调拨表单，不发车、不迁移地点、不占库存；实际发运、签收和本次成本另查原件";
}
export function transferPreparation(target:TransferAdviceTarget,operationId:string):ForecastTransferPreparation {
  return {kind:"asset_transfer.dispatch",objectId:target.asset.id,operationId,requiresOriginalConfirmation:true,
    prefill:{assetId:target.asset.id,fromLocationId:target.fromLocationId,toLocationId:target.toLocationId,
      expectedRevision:0,plannedArrivalAt:target.startAt}};
}
export async function observeTransferAdvice(services:ForecastServices,actor:ForecastActor,preparation:ForecastAdvicePreparation,
  ref:ForecastTransferPreparation):Promise<ForecastAdviceEffect> {
  assertTransferAdviceRead(actor);
  const receipt=await new RentalAssetTransferApplication(services.primary.core,services.foundation.idempotent)
    .read(actor.tenantId,actor.userId,"dispatch",ref.operationId,ref.objectId);
  const effect:ForecastAdviceEffect={state:"unknown",observedAt:new Date().toISOString(),objectId:null,operationId:ref.operationId,
    originalRevision:null,originalStatus:null,disposedQuantity:null,received:null,refunded:null,currency:null,causalAttribution:false,gaps:[]};
  if (receipt.status==="unknown") {effect.gaps.push("original_result_not_observed");return effect;}
  if (receipt.operationId!==ref.operationId || receipt.action!=="dispatch") throw new ConflictException("原调拨操作与采用准备不符");
  if (receipt.status==="rejected") {effect.state="rejected";return effect;}
  const history=await services.primary.core.assetTransferHistory(actor.tenantId,receipt.objectId);
  const sent=history.find(row=>row.revision===receipt.revision && row.operationId===ref.operationId && row.action==="dispatch");
  const latest=history.find(row=>row.revision===history.length)?.after,prefill=ref.prefill;
  if (!sent || !latest || sent.actorUserId!==actor.userId || sent.after.assetId!==ref.objectId
    || sent.after.assetId!==prefill.assetId || sent.after.fromLocationId!==prefill.fromLocationId
    || sent.after.toLocationId!==prefill.toLocationId || sent.after.plannedArrivalAt!==prefill.plannedArrivalAt
    || Date.parse(sent.createdAt)<Date.parse(preparation.preparedAt)) throw new ConflictException("原调拨与同一采用准备不一致");
  assertForecastCurrent(actor,latest.fromLocationId);assertForecastCurrent(actor,latest.toLocationId);
  await services.database.$transaction(async tx=>{
    await lockRentalBusinessTenant(tx,actor.tenantId);await verifyTransferReceipts(tx,actor.tenantId,actor.workspaceId,[latest]);
    effect.observedAt=await adviceClock(tx);
  },{isolationLevel:"RepeatableRead",timeout:15000});
  effect.objectId=latest.id;effect.originalRevision=latest.revision;effect.originalStatus=latest.status;
  effect.transfer={assetId:latest.assetId,fromLocationId:latest.fromLocationId,toLocationId:latest.toLocationId,
    dispatchedAt:latest.dispatchedAt,endedAt:latest.endedAt ?? null};
  if (Date.parse(sent.createdAt)>=Date.parse(preparation.expiresAt)) {effect.gaps.push("original_action_after_preparation_expired");return effect;}
  effect.state=latest.status==="received" ? "effective":latest.status==="returned" ? "cancelled":"original_saved";
  if (latest.status==="received" && latest.endedAt && prefill.plannedArrivalAt && latest.endedAt>prefill.plannedArrivalAt)
    effect.gaps.push("actual_arrival_after_original_target_start");
  effect.transportCosts={coverage:"not_observed",records:[],paymentObserved:false};
  if (!forecastAllows(actor,ACQUISITION_COST_VIEW,DISPATCH_VIEW)) {
    effect.transportCosts.coverage="unavailable";effect.gaps.push("actual_transport_cost_scope_limited");return effect;
  }
  try {
    for (const event of history) {
      // 原调拨费用的主地点固定为发运地，不能用两地编号的排序代替业务方向。
      const page=await services.dispatch.costs.list({locationId:latest.fromLocationId,
        task:{kind:"transfer",assetId:latest.assetId,transferId:latest.id,eventId:event.id}});
      if (page.nextAfter || page.rows.some(row=>row.status!=="confirmed" && row.status!=="reversed")) effect.transportCosts.coverage="partial";
      for (const row of page.rows) if (row.status==="confirmed") effect.transportCosts.records.push({costId:row.id,revision:row.revision,
        currency:row.fields.currency,amount:sumMoney(row.fields.lines.map(line=>line.amount))});
    }
    if (effect.transportCosts.coverage!=="partial" && effect.transportCosts.records.length) effect.transportCosts.coverage="observed";
    if (effect.transportCosts.coverage!=="observed") effect.gaps.push("actual_transport_cost_not_fully_observed");
  } catch (error) {
    const restricted=error instanceof ForbiddenException;
    if (!restricted && !(error instanceof ConflictException || error instanceof NotFoundException || error instanceof ServiceUnavailableException)) throw error;
    // 原调拨收据已独立核实。费用缺权或凭据待核只影响成本投影，不能抹掉已知的发运/交接结果。
    effect.transportCosts={coverage:"unavailable",records:[],paymentObserved:false};
    effect.gaps.push(restricted ? "actual_transport_cost_scope_limited":"actual_transport_cost_basis_not_observed");
  }
  assertTransferAdviceRead(actor);
  assertForecastCurrent(actor,latest.fromLocationId);assertForecastCurrent(actor,latest.toLocationId);
  return effect;
}
