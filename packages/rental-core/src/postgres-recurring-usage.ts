/** 周期协议只读原取还检查。相同型号、相同字段、同一天都不能证明是同一件、同一轮的计量。 */
import { BadRequestException, ConflictException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { readFrozenInspectionTemplates } from "./inspection-template-snapshot";
import { matchesRentalCategoryCode, readRentalCategoryCode } from "./category-identity";
import { optionalUsageReading, usageDelta, verifiedUsageDelta } from "./usage-reading";
import type { RentalCycleProgress, RentalCyclePeriod } from "./recurring-rental";
import type { WaitlistOrderProgress } from "./waitlist";
import type { CycleScope, CycleTx } from "./postgres-recurring-source";
import type { AgreementRow } from "./postgres-recurring-rental";

type Usage=NonNullable<RentalCycleProgress["usage"]>;
type Templates=ReturnType<typeof readFrozenInspectionTemplates>;
type Replacement<T>={allocationId:string;templates:T};
const value=z.number().finite().nonnegative();
const fieldCode=z.string().min(1).max(191);
const reading=z.object({fieldCode,current:value,baseline:value.optional(),delta:value.optional()});
const correction=z.object({id:z.string().min(1),fieldCode,from:value,to:value,reason:z.string().trim().min(1),
  correctedAt:z.string().datetime({offset:true})});
const observation=z.object({readings:z.array(reading).max(100),corrections:z.array(correction).max(100),originals:z.record(z.unknown())});
interface Inspection {
  id:string;revision:number;at:Date;stage:string;templateId:string;code:string;version:string;
  originals:unknown;readings:unknown;corrections:unknown;baselineId:string|null;
  allocationId:string|null;receiptId:string|null;exchangeId:string|null;assetId:string|null;bound:boolean|null;
  exchangeUsage:Record<string,unknown>|null;
}

// 更正只追加，当前值必须由原始观察沿原修正链得到；未知/换表不转为零消耗。
function validReading(row:Inspection,code:string,cutoff:number) {
  const parsed=observation.safeParse(row).data;
  if (!parsed || !Number.isSafeInteger(row.revision) || row.revision<=parsed.corrections.length
    || !Number.isFinite(row.at.getTime()) || row.at.getTime()>cutoff || !Object.hasOwn(parsed.originals,code)) return;
  const matches=parsed.readings.filter(r=>r.fieldCode===code);
  if (matches.length!==1) return;
  const changes=parsed.corrections.filter(c=>c.fieldCode===code);
  let previous=row.at.getTime(),current:number|undefined;
  try { current=optionalUsageReading(parsed.originals[code],"原检查读数"); }
  catch (error) { if (error instanceof BadRequestException) return; throw error; }
  if (current===undefined || new Set(parsed.corrections.map(c=>c.id)).size!==parsed.corrections.length) return;
  for (const change of changes) {
    const at=Date.parse(change.correctedAt);
    if (!Number.isFinite(at) || at<previous || at>cutoff || change.from!==current || change.to===current) return;
    current=change.to;previous=at;
  }
  if (current!==matches[0].current) return;
  return {...matches[0],corrected:changes.length>0};
}

// 普通换出检查保留双方确认的原始快照，不生成通用归还基线。只能在原交接和实收均唯一时
// 读取快照本身的读数。不能将换入机的领取值接到旧机上，也不回填写入原检查。
function exchangeReading(end:Inspection,code:string,baseline:number,cutoff:number) {
  if (!end.exchangeUsage || !Object.hasOwn(end.exchangeUsage,code) || end.at.getTime()>cutoff
    || end.baselineId!==null || !Array.isArray(end.readings) || end.readings.length
    || !Array.isArray(end.corrections) || end.corrections.length || !Number.isSafeInteger(end.revision) || end.revision<1) return;
  try {
    const current=optionalUsageReading(end.exchangeUsage[code],"换出检查读数");
    if (current===undefined || current<baseline) return;
    return {current,baseline,delta:usageDelta(current,baseline),corrected:false};
  } catch (error) { if (!(error instanceof BadRequestException)) throw error; }
}

/** 同一协议快照批读。只取已冻结计量字段，返回的检查必须和实收入库行一起指向原分配。 */
export async function cycleUsage(tx:CycleTx,{tenantId,workspaceId}:CycleScope,row:AgreementRow,
  facts:WaitlistOrderProgress,periods:readonly RentalCyclePeriod[],
  replacements:ReadonlyMap<string,Replacement<unknown> & {category:string|null}>,changesComplete:boolean):Promise<Usage|undefined> {
  const {orderId,customerId,quoteId}=row;
  if (!orderId || !facts.pickups.length && !facts.warehouseReceipts.length && !["renting","return_inspection","settling","completed"].includes(facts.status)) return;
  const result:Usage={state:"incomplete",intervals:[]};
  const [order]=await tx.$queryRaw<Array<{category:string;templates:unknown}>>(sql`
    SELECT o."categoryCode" AS category,coalesce(nullif(o."inspectionTemplateSnapshots",'null'::jsonb),q."inspectionTemplateSnapshots") AS templates
    FROM rental_orders o JOIN rental_quotes q ON q."tenantId"=o."tenantId" AND q."workspaceId"=o."workspaceId"
      AND q.id=o."quoteId" AND q."consumedOrderId"=o.id AND q."categoryCode"=o."categoryCode"
      AND q."categoryVersionId" IS NOT DISTINCT FROM o."categoryVersionId"
    WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} AND o.id=${orderId}
      AND o."customerId"=${customerId} AND o."quoteId"=${quoteId}`);
  if (!order) return result;
  const exchanged=new Map<string,Replacement<Templates>>();
  let templates:Templates;
  try {
    const category=readRentalCategoryCode(order.category);
    const frozen=(value:unknown)=>readFrozenInspectionTemplates(value,tenantId,category).filter(t=>t.enabled);
    templates=frozen(order.templates);
    for (const [key,source] of replacements) if (matchesRentalCategoryCode(source.category,category)) {
      exchanged.set(key,{allocationId:source.allocationId,templates:frozen(source.templates)});
    }
  }
  catch (error) { if (error instanceof ConflictException) return result; throw error; }
  const all=[...templates,...[...exchanged.values()].flatMap(r=>r.templates)];
  const evidenceComplete=facts.evidenceComplete && changesComplete && exchanged.size===replacements.size;
  const metrics=[...new Set(all.flatMap(t=>t.fields.filter(f=>f.usageMetric).map(f=>f.code)))];
  if (!metrics.length) {
    if (evidenceComplete && row.plan.pricingBasis && !row.plan.pricingBasis.rates.some(r=>r.unit==="usage"))
      result.state="not_applicable";
    return result;
  }
  if (!facts.pickups.length || !facts.warehouseReceipts.length || metrics.length>100) return result;
  // 沿同一快照中 orderHandovers 已按原预占、实收去重键和分配核过的唯一关联。
  // 旧分配可缺 reservationId；不能另按型号猜，也不能在此要求旧件补写今天的元数据。
  const received=Object.fromEntries(facts.warehouseReceipts.flatMap(r=>r.allocation ? [[r.receiptId,r.allocation.allocationId]] : []));
  const records=await tx.$queryRaw<Inspection[]>(sql`
    SELECT i.id,i.revision,i.stage,i."createdAt" AS at,i."templateId",i."templateCode" AS code,i."templateVersion" AS version,
      i.results#>>'{__r1InspectionMeta,baselineInspectionId}' AS "baselineId",i.results#>>'{__r1InspectionMeta,exchangeId}' AS "exchangeId",
      i.results#>'{__r1InspectionMeta,usageReadings}' AS readings,i.results#>'{__r1InspectionMeta,usageCorrections}' AS corrections,
      (SELECT jsonb_object_agg(k,i.results->k) FROM jsonb_array_elements_text(${JSON.stringify(metrics)}::jsonb) AS keys(k)) AS originals,
      CASE WHEN i.stage='return' AND jsonb_typeof(i.results#>'{exchangeInspectionSnapshot,usage}')='object'
        AND i.results-ARRAY['__r1InspectionMeta','exchangeInspectionSnapshot']='{}'::jsonb
        AND EXISTS (SELECT 1 FROM rental_order_changes c WHERE c."tenantId"=i."tenantId" AND c."workspaceId"=i."workspaceId"
          AND c."orderId"=i."orderId" AND c.id=i.results#>>'{__r1InspectionMeta,exchangeId}'
          AND c.type='post_pickup_exchange' AND c.status='applied' AND c."appliedAt"=i."createdAt"
          AND d."returnBatchKey"='exchange:'||c.id AND c.request->>'allocationId'=a.id AND c.request->>'orderLineId'=a."orderLineId"
          AND c."beforeSnapshot"#>>'{allocation,assetId}'=a."assetId" AND c."beforeSnapshot"#>>'{allocation,itemGroupId}'=a."itemGroupId"
          AND c."beforeSnapshot"#>'{allocation,metadata,pickupReceipt}'=a.metadata->'pickupReceipt'
          AND c.request#>'{inspectionSnapshot,customerConfirmed}'='true'::jsonb
          AND c.request->'inspectionSnapshot'=i.results->'exchangeInspectionSnapshot')
        THEN (SELECT jsonb_object_agg(k,i.results#>'{exchangeInspectionSnapshot,usage}'->k)
          FROM jsonb_array_elements_text(${JSON.stringify(metrics)}::jsonb) AS fields(k)) END AS "exchangeUsage",
      a.id AS "allocationId",a."assetId",d.id AS "receiptId",
      CASE WHEN i.stage='pickup' THEN CASE WHEN a.metadata#>>'{pickupReceipt,basis}'='exchange'
        THEN i.results#>'{__r1InspectionMeta,pickupItems}'=jsonb_build_array(jsonb_build_object('allocationId',a.id,'quantity',1,
          'itemGroupId',a."itemGroupId",'assetId',a."assetId"))
        ELSE i.results#>'{__r1InspectionMeta,pickupItems}'='[]'::jsonb AND NOT EXISTS (
          SELECT 1 FROM rental_allocations other WHERE other."orderId"=i."orderId" AND other.id<>a.id
            AND other.metadata#>>'{pickupReceipt,batchId}'=i.id) END
      WHEN i.results#>'{__r1InspectionMeta,returnedItems}'='[]'::jsonb THEN a.metadata->'returnReceipt' IS NULL
      WHEN jsonb_typeof(i.results#>'{__r1InspectionMeta,returnedItems}')='array' THEN
        jsonb_array_length(i.results#>'{__r1InspectionMeta,returnedItems}')=1
        AND i.results#>'{__r1InspectionMeta,returnedItems,0}' @> jsonb_build_object('allocationId',a.id,'quantity',1)
        AND a.metadata#>>'{returnReceipt,batchId}'=d."returnBatchKey" END AS bound
    FROM rental_inspection_records i LEFT JOIN rental_stock_dispositions d ON i.stage='return' AND d."inspectionId"=i.id
      AND d."tenantId"=i."tenantId" AND d."workspaceId"=i."workspaceId" AND d."orderId"=i."orderId"
    LEFT JOIN rental_allocations a ON a."orderId"=i."orderId" AND a."assetId" IS NOT NULL AND a.quantity=1
      AND (i.stage='pickup' AND (i.id=a.metadata#>>'{pickupReceipt,batchId}' AND a.metadata#>>'{pickupReceipt,basis}' IN ('inspection','carrier_signature')
          OR a.metadata#>>'{pickupReceipt,basis}'='exchange' AND i.results#>>'{__r1InspectionMeta,exchangeId}'=a.metadata#>>'{pickupReceipt,batchId}')
        OR i.stage='return' AND a."assetId"=d."assetId" AND a."itemGroupId"=d."itemGroupId" AND d.quantity=1
          AND d."receivedAt">=i."createdAt" AND ${JSON.stringify(received)}::jsonb->>d.id=a.id)
    WHERE i."tenantId"=${tenantId} AND i."workspaceId"=${workspaceId} AND i."orderId"=${orderId}
      AND i.stage IN ('pickup','return') ORDER BY i."createdAt",i.id LIMIT 801`);
  if (records.length>800) return result;
  return measuredIntervals(records,templates,exchanged,facts,periods,evidenceComplete);
}

// 取还可早于约定或晚于到期。只沿连续的原计划判断，不把约定期外读数挪到相邻账期。
function periodOfReading(periods:readonly RentalCyclePeriod[],start:number,end:number):
  Pick<Usage["intervals"][number],"sequence"|"unassignedReason"> {
  if (!periods.length || periods.some((p,i)=>!(Date.parse(p.startAt)<Date.parse(p.endAt))
    || i>0 && Date.parse(periods[i-1].endAt)!==Date.parse(p.startAt))) return {unassignedReason:"unverified"};
  const first=Date.parse(periods[0].startAt),last=Date.parse(periods[periods.length-1].endAt);
  if (end<=first) return {unassignedReason:"before_term"};
  if (start>=last) return {unassignedReason:"after_term"};
  if (start<first || end>last) return {unassignedReason:"term_boundary"};
  const period=periods.find(p=>Date.parse(p.startAt)<=start && Date.parse(p.endAt)>=end);
  return period ? {sequence:period.sequence} : {unassignedReason:"cross_period"};
}

function measuredIntervals(records:Inspection[],templates:Templates,exchanged:ReadonlyMap<string,Replacement<Templates>>,
  facts:WaitlistOrderProgress,periods:readonly RentalCyclePeriod[],evidenceComplete:boolean):Usage {
  const intervals:Usage["intervals"]=[], cutoff=Date.parse(facts.observedAt);
  const fields=(record:Inspection,origin:string|null)=>{
    const frozen=origin?exchanged.get(origin)?.templates:templates;
    const matching=frozen?.filter(t=>(t.sourceTemplateId ?? t.id)===record.templateId && t.code===record.code
      && t.version===record.version && t.stage===record.stage);
    return matching?.length===1 ? matching[0].fields.filter(f=>f.usageMetric && f.type==="number") : [];
  };
  // 一次读数覆盖多件、两次实收共用领取基线或换入件缺专属模板时，不把同一增量归到任一件。
  const unique=new Map<string,Inspection|null>();
  for (const record of records) unique.set(record.id,unique.has(record.id)?null:record);
  let complete=evidenceComplete;
  for (const part of facts.pickups) {
    const {orderLineId,itemGroupId,sourceAllocationId,batchId}=part;
    const replacement=exchanged.get(batchId);
    const batch=records.filter(r=>r.stage==="pickup" && (replacement?r.exchangeId===batchId:r.id===batchId && !r.exchangeId));
    if (batch.length!==1 || replacement && replacement.allocationId!==sourceAllocationId) {complete=false;continue;}
    const first=batch[0], last=records.filter(r=>r.stage==="return" && (r.baselineId===first.id || r.allocationId===sourceAllocationId));
    const end=last[0];
    const outgoing=end?.exchangeUsage && end.exchangeId && evidenceComplete && exchanged.has(end.exchangeId)
      && facts.returns.filter(r=>r.allocationId===sourceAllocationId && r.sourceAllocationId===sourceAllocationId
        && r.batchId==="exchange:"+end.exchangeId && r.orderLineId===orderLineId && r.itemGroupId===itemGroupId
        && r.quantity===1 && Date.parse(r.returnedAt)===end.at.getTime()).length===1;
    if (!unique.get(first.id) || !first.bound || !first.assetId || !itemGroupId || part.quantity!==1 || first.allocationId!==sourceAllocationId
      || facts.pickups.filter(p=>p.batchId===batchId).length!==1 || last.length!==1 || !unique.get(end.id)
      || !outgoing && (end.baselineId!==first.id || end.exchangeId!==first.exchangeId)
      || !end.bound || end.assetId!==first.assetId || end.allocationId!==sourceAllocationId
      || first.at.getTime()!==Date.parse(replacement?part.pickedUpAt:part.recordedAt) || end.at<=first.at
      || !facts.warehouseReceipts.some(r=>r.receiptId===end.receiptId && r.allocation?.allocationId===sourceAllocationId
        && r.itemGroupId===itemGroupId && r.quantity===1 && r.allocation.orderLineId===orderLineId)) {complete=false;continue;}
    const startFields=fields(first,first.exchangeId),endFields=fields(end,first.exchangeId);
    if (!startFields.length || startFields.length!==endFields.length) complete=false;
    const startAt=first.at.toISOString(),endAt=end.at.toISOString();
    const assignment=periodOfReading(periods,first.at.getTime(),end.at.getTime());
    for (const {code,unit} of startFields) {
      // 归还已引用的领取读数不允许事后单改；不能接受归还后才形成的基线更正。
      const before=validReading(first,code,end.at.getTime());
      const after=outgoing && before ? exchangeReading(end,code,before.current,cutoff) : validReading(end,code,cutoff);
      if (!unit?.trim() || !endFields.some(f=>f.code===code && f.unit===unit) || !before || !after
        || before.baseline!==undefined || before.delta!==undefined || after.baseline!==before.current) {complete=false;continue;}
      const delta=verifiedUsageDelta(after.current,before.current,after.delta);
      if (delta===undefined) {complete=false;continue;}
      intervals.push({orderLineId,itemGroupId,fieldCode:code,unit,startAt,endAt,baseline:before.current,current:after.current,
        delta,corrected:before.corrected || after.corrected,...assignment});
    }
  }
  const readingsComplete=complete && intervals.length>0;
  return {state:readingsComplete && intervals.every(r=>r.sequence!==undefined) ? "recorded" : "incomplete",
    readingsComplete,intervals};
}
