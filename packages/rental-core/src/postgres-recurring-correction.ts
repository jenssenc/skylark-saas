/** 只归集原订单已生效且可完整核实的纯租金变更，不签收退款或动原债权。 */
import { sqltag as sql } from "@prisma/client/runtime/library";
import { BadRequestException, ConflictException } from "@nestjs/common";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { cycleClock, cycleConflict, type CycleScope, type CycleTx } from "./postgres-recurring-source";
import { cycleChangeFacts, cycleChangeReceipt, type CycleExchangePrice } from "./postgres-recurring-progress";
import { cycleHash, cycleId, cycleInputs } from "./recurring-rental-validation";
import { apportionRentalCycleAmount, rentalCyclePeriods } from "./recurring-rental-periods";
import { roundMoney, sumMoney } from "./money";
import { rentalPricingStrategy } from "./pricing";
import type { AgreementRow } from "./postgres-recurring-rental";
import type { RentalCycleAppliedCorrection, RentalCycleCorrection, RentalCyclePeriod, RentalCycleRenewal, RentalCycleReschedule } from "./recurring-rental";
import type { RentalPricingRate } from "./contracts";

export interface CycleReturnCredit {
  changeId:string; appliedAt:Date; returnedAt:string; reduction:number; proofHash:string; single:boolean;
  extensions:{id:string;startAt:string;endAt:string;effectiveAt:string;amount:number}[];
  /** 有价换货先各自归期，再承接原整单核减；不能跳过未登记的原差额。 */
  priorChanges?:readonly string[];payableBeforeReturn?:number;
}
type Schedule={periods:RentalCyclePeriod[];payable:number;endAt:string;renewals:readonly RentalCycleRenewal[];
  reschedules?:readonly Pick<RentalCycleReschedule,"changeId">[];
  periodRates?:ReadonlyMap<number,readonly Pick<RentalPricingRate,"unit">[]>};
type Changes=Awaited<ReturnType<typeof cycleChangeFacts>>;

/** 原换货只定剩余租期的整笔差额。按已确认的账期折算规则归期，保留实际变更以前的原金额。
 * 后续新续约不在本次变更内；重新查原修订不能把后续期次带入原更正。 */
function exchangePeriods(plan:AgreementRow["plan"],schedule:Schedule,e:CycleExchangePrice,changes:Changes,corrected:ReadonlySet<string>) {
  const baseline=schedule.periods.filter(p=>p.endAt<=e.endAt), last=baseline.at(-1);
  if (!last || last.endAt!==e.endAt || !baseline[0] || e.appliedAt>=last.endAt
    || !cycleId.safeParse(e.changeId).success || !cycleHash.safeParse(e.requestHash).success
    || sumMoney(baseline.map(p=>p.amount))!==e.before) return;
  const renewals=schedule.renewals.filter(r=>r.status==="effective" && r.newEndAt<=e.endAt);
  if (renewals.some(r=>!r.effectiveAt || r.effectiveAt>e.appliedAt || r.confirmedAt>e.appliedAt)) return;
  // 已按原单提前领取时，实物变更仍保留真实时刻，分期费用只作用于原承诺的服务区间。
  const effectiveAt=e.appliedAt<baseline[0].startAt?baseline[0].startAt:e.appliedAt;
  const affected=baseline.filter(p=>p.endAt>effectiveAt), first=affected[0];
  if (!first) return;
  const revisedRent=sumMoney([e.before,e.delta]);
  if (revisedRent<0 || revisedRent>9999999999.99) return;
  let revised:RentalCyclePeriod[];
  if (affected.length===1) {
    const amount=sumMoney([last.amount,e.delta]);
    if (amount<0) return;
    revised=baseline.map(p=>p===last?{...p,amount}:p);
  } else {
    // 整段租金只是重排已核差额的收款计划。逐周期费用缺逐期差额时不能跨债权猜分。
    if (plan.terms.pricing!=="installments") return;
    let weights=affected;
    try {
      if (plan.terms.proration!=="whole_period") {
        const rates=first.sequence<=plan.periods.length?plan.pricingBasis?.rates:schedule.periodRates?.get(first.sequence);
        if (!rates?.length) return;
        const calendar=plan.terms.cadence.unit==="calendar_month" || plan.terms.cadence.unit==="calendar_quarter";
        let days:number;
        if (calendar && rates.every(rate=>rate.unit==="calendar_day")) {
          days=rentalPricingStrategy("calendar_day").billableUnits(effectiveAt,first.endAt,{timeZone:plan.timeZone});
        } else {
          const part=rentalCyclePeriods(plan.terms,effectiveAt,first.endAt,plan.timeZone,0,plan.startAt,rates);
          if (part.length!==1 || part[0].periodStartAt!==first.periodStartAt || part[0].periodEndAt!==first.periodEndAt) return;
          days=part[0].days;
        }
        if (!Number.isSafeInteger(days) || days<=0 || days>first.days) return;
        weights=[{...first,days},...affected.slice(1)];
      }
      const amounts=apportionRentalCycleAmount(plan.terms.proration,Math.abs(e.delta),weights);
      const deltas=new Map(affected.map((p,i)=>[p.sequence,e.delta<0?-amounts[i].amount:amounts[i].amount]));
      revised=baseline.map(p=>({...p,amount:sumMoney([p.amount,deltas.get(p.sequence)??0])}));
    } catch (error) {
      if (error instanceof BadRequestException || error instanceof ConflictException) return;
      throw error;
    }
    if (revised.some(p=>p.amount<0) || sumMoney(revised.map(p=>p.amount))!==revisedRent) return;
  }
  const single=changes.changesComplete && changes.facts.evidenceComplete && schedule.endAt===e.endAt
    && changes.changes.every(c=>c.changeId===e.changeId || corrected.has(c.changeId) || changes.neutral.has(c.changeId));
  return {changeId:e.changeId,appliedAt:new Date(e.recordedAt),revisedRent,revised,requestHash:e.requestHash,single,
    original:{appliedAt:e.appliedAt,endAt:e.endAt,proofHash:e.proofHash,previews:renewals.map(r=>r.previewHash),
      ...(effectiveAt!==e.appliedAt?{effectiveFrom:effectiveAt}:{}),
      ...(affected.length>1?{allocationRule:"frozen_cycle_proration_v1"}:{})}};
}

/** 只承接可唯一归期的原核减：先核完整停止的尾期，余额只可归入唯一截短期。
 * 使用原核准金额，不自拟日租金，不重摊已履行期，也不将未分配的实收当作退款。 */
function returnPeriods(row:AgreementRow,credit:CycleReturnCredit,{periods,payable,endAt,renewals}:Schedule) {
  const {plan}=row;
  if (plan.terms.proration!=="actual_days" || !(credit.reduction>0)
    || !cycleId.safeParse(credit.changeId).success
    || !cycleHash.safeParse(credit.proofHash).success || credit.returnedAt>=endAt
    || credit.payableBeforeReturn!==undefined && credit.payableBeforeReturn!==payable) return;
  // 续约仍按各自确认时的原价和期间，禁止拿原两期重摊整份协议，或把未生效的续租作冲回依据。
  const effective=renewals.filter(r=>r.status==="effective");
  if (credit.extensions.length!==effective.length || effective.some((r,i)=>{
    const e=credit.extensions[i];
    return e.id!==r.extensionId || e.startAt!==r.originalEndAt || e.endAt!==r.newEndAt
      || e.effectiveAt!==r.effectiveAt || e.amount!==r.payableAmount || e.effectiveAt>credit.returnedAt
      || r.confirmedAt>credit.returnedAt;
  })) return;
  const stopped=periods.filter(p=>p.startAt>=credit.returnedAt);
  const cut=periods.find(p=>p.startAt<credit.returnedAt && credit.returnedAt<p.endAt);
  const remainder=sumMoney([credit.reduction,-sumMoney(stopped.map(p=>p.amount))]);
  // 整期停开与截短可以同时发生。只有原核减足以覆盖全部未履行尾期，
  // 且剩余金额不超过该截短期原额时，才能唯一归期；不足或超出都留待原费用核对。
  if (!periods.length || remainder<0 || remainder>(cut?.amount ?? 0)) return;
  const revised:RentalCyclePeriod[]=periods.map(p=>{
    if (p===cut) return {...p,amount:sumMoney([p.amount,-remainder])};
    return p.startAt<credit.returnedAt ? p : {...p,amount:0,roundingCent:0};
  });
  const revisedRent=sumMoney(revised.map(p=>p.amount));
  if (sumMoney([revisedRent,credit.reduction])!==payable) return;
  return {changeId:credit.changeId,appliedAt:credit.appliedAt,revisedRent,revised,
    original:{returnedAt:credit.returnedAt,reduction:credit.reduction,...(effective.length ? {
      extensions:credit.extensions,previews:effective.map(r=>r.previewHash)}:{})},requestHash:credit.proofHash,single:credit.single};
}

/** 更正逐次追加。每次只改变原变更能唯一证明的账期，历史读取仍沿对应修订的原金额。 */
export async function cycleCorrection(tx:CycleTx,{tenantId,workspaceId}:CycleScope,row:AgreementRow,through:number,schedule:Schedule,
  credit:CycleReturnCredit|undefined,readRecordedCredit:()=>Promise<CycleReturnCredit|undefined>,changes?:Changes) {
  const {plan,orderId}=row, basis=plan.pricingBasis;
  type Decision={operationKey:string;actorId:string;audience:string;revision:number;occurredAt:Date;
    requestHash:string;evidence:{input?:unknown};valid:boolean};
  const decisions=await tx.$queryRaw<Decision[]>(sql`
    SELECT v."operationKey",v."actorId",v.audience,v.revision,v."occurredAt",v."requestHash",v.evidence,
      r.status='succeeded' AND r.response=v.evidence->'receipt' AND r."requestHash"=v."requestHash" AS valid
    FROM rental_cycle_revisions v LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=v."tenantId"
      AND r."workspaceId"=v."workspaceId" AND r.action='recurring.agreement' AND r."idempotencyKey"=v."operationKey"
      AND r."orderId"=${orderId} WHERE v."tenantId"=${tenantId} AND v."workspaceId"=${workspaceId}
      AND v."agreementId"=${row.id} AND v.action='correct' AND v.revision<=${through}
    ORDER BY v.revision LIMIT 52`);
  // 原变更读口最多核五十项，整单交回另外一项；溢出不能以截断的历史继续归期。
  if (decisions.length>51) throw cycleConflict();
  if (!orderId || !row.confirmedAt || !basis || plan.rent!==plan.payable || basis.service!==0 || basis.fulfillment!==0) {
    if (decisions.length) throw cycleConflict();
    return;
  }
  const confirmedAt=row.confirmedAt;
  const versions:Array<{correction:RentalCycleAppliedCorrection;periods:RentalCyclePeriod[]}>=[];
  const corrected=new Set<string>();
  let working={...schedule,periods:[...schedule.periods]};
  let facts=changes, recordedCredit=credit, creditRead=credit!==undefined;
  const cancellations=new Map<string|undefined,Awaited<ReturnType<typeof partialCancellation>>>();
  const resolve=async (decision?:Decision)=>{
    const required=()=>{if (decision) throw cycleConflict();};
    const input=decision && cycleInputs.correct.safeParse(decision.evidence?.input).data;
    if (decision && !input) return required();
    const useReturn=decision ? input?.changeId==="early_return_refund:"+orderId
      || input?.changeId==="early_return_refund:"+orderId+":order"
      : !!credit && (credit.priorChanges ?? []).every(changeId=>corrected.has(changeId));
    if (useReturn && !creditRead) {recordedCredit=await readRecordedCredit();creditRead=true;}
    const originalCredit=useReturn?recordedCredit:undefined;
    if (useReturn && (!originalCredit || originalCredit.priorChanges?.some(changeId=>!corrected.has(changeId)))) return required();
    // 原变更序列决定下一笔，不能跳过较早的撤行或缺证变更，先拿后来的换货凑当前余额。
    const candidateId=input?.changeId ?? facts?.changes.find(change=>!corrected.has(change.changeId)
      && facts?.neutral.has(change.changeId)===false)?.changeId;
    const knownCandidate=candidateId ? facts?.exchangePrices.get(candidateId) : undefined;
    if (!originalCredit && !knownCandidate && !cancellations.has(candidateId))
      cancellations.set(candidateId,await partialCancellation(tx,{tenantId,workspaceId},row,orderId,candidateId));
    const cancelled=originalCredit?undefined:cancellations.get(candidateId);
    if (!facts && decision && !originalCredit && cancelled?.changeId!==input?.changeId)
      facts=await cycleChangeFacts(tx,{tenantId,workspaceId},row,false,await cycleClock(tx),schedule.reschedules);
    const candidate=knownCandidate ?? (candidateId ? facts?.exchangePrices.get(candidateId) : undefined);
    const exchange=candidate && facts && !originalCredit ? exchangePeriods(plan,working,candidate,facts,corrected) : undefined;
    const source=originalCredit ? returnPeriods(row,originalCredit,working) : exchange ?? cancelled;
    if (!source || source.appliedAt<confirmedAt || corrected.has(source.changeId)) return required();
    const {changeId,revisedRent,revised}=source, appliedAt=source.appliedAt.toISOString();
    const baseline=originalCredit || exchange ? working.periods.slice(0,revised.length) : plan.periods;
    if (revised.length!==baseline.length) throw cycleConflict();
    const change:RentalCycleCorrection={changeId,appliedAt,originalRent:sumMoney(baseline.map(p=>p.amount)),revisedRent,
      periods:revised.map(({amount,roundingCent,...term},i)=>{
        const {amount:originalAmount,roundingCent:_,...original}=baseline[i];
        if (hash(term)!==hash(original)) throw cycleConflict();
        return {sequence:term.sequence,originalAmount,amount,delta:sumMoney([amount,-originalAmount])};
      })};
    const sourceHash=hash({tenantId,workspaceId,orderId,planHash:row.planHash,change,original:source.original,requestHash:source.requestHash});
    if (!decision) return {pending:{...change,sourceHash},single:source.single,revised,
      payable:sumMoney([working.payable,revisedRent,-change.originalRent])};
    const {revision,occurredAt,actorId,audience}=decision;
    if (!decision.valid || !input || input.changeId!==changeId || input.sourceHash!==sourceHash || input.agreementId!==row.id
      || input.planHash!==row.planHash || input.revision+1!==revision || source.appliedAt>occurredAt || !actorId
      || !["operator","staff"].includes(audience) || decision.operationKey!=="cycle:"+hash([tenantId,workspaceId,audience,actorId,input.operationId])
      || decision.requestHash!==hash({action:"correct",input})) throw cycleConflict();
    const receipt={state:"committed",action:"correct",agreementId:row.id,revision,operationId:input.operationId,
      planHash:row.planHash,orderId,changeId,occurredAt:occurredAt.toISOString()};
    if (hash(decision.evidence)!==hash({input,change,receipt})) throw cycleConflict();
    corrected.add(changeId);
    working={...working,periods:[...revised,...working.periods.slice(revised.length)],
      payable:sumMoney([working.payable,revisedRent,-change.originalRent])};
    versions.push({correction:{...change,revision,recordedAt:receipt.occurredAt},periods:working.periods});
  };
  for (const decision of decisions) await resolve(decision);
  const pending=through===row.revision?await resolve():undefined;
  let pendingTarget=pending?.single ? pending.payable : undefined;
  if (pending && (pendingTarget===undefined || credit && !corrected.has(credit.changeId))
    && facts?.changesComplete && facts.facts.evidenceComplete
    && facts.changes.some(change=>change.changeId===pending.pending.changeId)) {
    // 多次原换货可能都先于周期更正。逐笔核完整金额链，只允许依次登记第一笔；
    // 后续尚未登记的原差额不能让第一笔永远被“不是最后一次变更”挡住，也不合并或代办其收据。
    let projected:Schedule={...working,periods:[...pending.revised,...working.periods.slice(pending.revised.length)],
      payable:pending.payable};
    const covered=new Set([...corrected,pending.pending.changeId]);
    let complete=true;
    for (const change of facts.changes) {
      if (covered.has(change.changeId) || facts.neutral.has(change.changeId)) continue;
      const price=facts.exchangePrices.get(change.changeId);
      const next=price && exchangePeriods(plan,projected,price,facts,covered);
      if (!next) {complete=false;break;}
      const previous=sumMoney(projected.periods.slice(0,next.revised.length).map(period=>period.amount));
      projected={...projected,periods:[...next.revised,...projected.periods.slice(next.revised.length)],
        payable:sumMoney([projected.payable,next.revisedRent,-previous])};
      covered.add(change.changeId);
    }
    // 原单可能已在最后一次换货后交回。仍逐笔登记换货，末笔才登记早退核减，
    // 用完整原费用链核当前总额，不把尾部核减并入前一次换货或据此跳过它。
    if (complete && credit && !covered.has(credit.changeId)) {
      const returned=(credit.priorChanges ?? []).every(changeId=>covered.has(changeId))
        ? returnPeriods(row,credit,projected) : undefined;
      if (!returned || !returned.single) complete=false;
      else projected={...projected,periods:returned.revised,payable:returned.revisedRent};
    }
    if (complete) pendingTarget=projected.payable;
    else pendingTarget=undefined;
  }
  return {correction:versions.at(-1)?.correction,versions,revised:working.periods,
    pending:pending?.pending,pendingTarget};
}

async function partialCancellation(tx:CycleTx,{tenantId,workspaceId}:CycleScope,row:AgreementRow,orderId:string,recordedChangeId?:string) {
  const {plan}=row;
  const rows=await tx.$queryRaw<Array<{changeId:string;appliedAt:Date;requestHash:string;original:unknown;after:string;
    reduction:string;valid:boolean;single:boolean}>>(sql`
    SELECT c.id AS "changeId",c."appliedAt",r."requestHash",r.response->'change' AS original,
      c."afterSnapshot"->>'finalPayableAmount' AS after,c."refundAmount"::text AS reduction,
      NOT EXISTS (SELECT 1 FROM rental_order_changes x WHERE x."tenantId"=c."tenantId" AND x."workspaceId"=c."workspaceId"
        AND x."orderId"=c."orderId" AND x.status='applied' AND x.id<>c.id) AS single,
      (${cycleChangeReceipt(row)} AND c."refundAmount">=0 AND c."additionalAmount"=0
        AND c.request->'items'=c.diff->'items' AND jsonb_typeof(c.diff->'items')='array' AND c.diff->'items'->0 IS NOT NULL
        AND c.diff->'differenceAmount'=to_jsonb(-c."refundAmount")
        AND c."beforeSnapshot"->'adjustmentAmount'='0'::jsonb
        AND c."beforeSnapshot"->'finalPayableAmount'=to_jsonb(${plan.payable}::numeric)
        AND c."afterSnapshot"->'adjustmentAmount'=to_jsonb(-c."refundAmount")
        AND c."afterSnapshot"->'finalPayableAmount'=to_jsonb(${plan.payable}::numeric-c."refundAmount")
        AND c.diff#>>'{pricingSnapshot,method}'='original_version_difference'
        AND c.diff#>'{pricingSnapshot,previousPayableAmount}'=c."beforeSnapshot"->'finalPayableAmount'
        AND c.diff#>'{pricingSnapshot,recalculatedPayableAmount}'=c."afterSnapshot"->'finalPayableAmount'
        AND c.diff#>'{pricingSnapshot,recalculatedServiceAmount}'='0'::jsonb
        AND c.diff#>'{pricingSnapshot,differenceAmount}'=to_jsonb(-c."refundAmount")
        AND r.response#>'{order,finalPayableAmount}'=c."afterSnapshot"->'finalPayableAmount'
        AND r.response#>>'{order,currency}'=${plan.currency}
        -- 原费用域省略零差额行。仅当原收据和当前原单都没有该笔行时才可确认零差额；
        -- 非零时须两边各有且只有同一笔，后续原单的其他追加费用不改写该次调整。
        AND jsonb_typeof(o."chargeLines")='array' AND o."chargeLines"->0 IS NOT NULL
        AND jsonb_typeof(r.response#>'{order,chargeLines}')='array' AND r.response#>'{order,chargeLines,0}' IS NOT NULL
        AND fees.current_lines=fees.saved_lines AND CASE WHEN c."refundAmount"=0 THEN fees.saved_lines='[]'::jsonb
          ELSE jsonb_array_length(fees.saved_lines)=1 AND fees.saved_lines#>>'{0,type}'='order_change'
            AND fees.saved_lines#>'{0,amount}'=to_jsonb(-c."refundAmount") END) AS valid
    FROM rental_order_changes c JOIN rental_orders o ON o."tenantId"=c."tenantId" AND o."workspaceId"=c."workspaceId" AND o.id=c."orderId"
    LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=c."tenantId" AND r."workspaceId"=c."workspaceId"
      AND r."orderId"=c."orderId" AND r."idempotencyKey"=c."idempotencyKey" AND r.action='order.change.partial-cancel'
    CROSS JOIN LATERAL (SELECT
      jsonb_path_query_array(o."chargeLines",'$[*] ? (@.code == $key)',jsonb_build_object('key','order-change:'||c.sequence::text)) AS current_lines,
      jsonb_path_query_array(r.response#>'{order,chargeLines}','$[*] ? (@.code == $key)',jsonb_build_object('key','order-change:'||c.sequence::text)) AS saved_lines
    ) fees
    WHERE c."tenantId"=${tenantId} AND c."workspaceId"=${workspaceId} AND c."orderId"=${orderId}
      AND c.type='partial_line_cancel' AND c.status='applied'
      -- 历史更正已冻结原变更号。之后另一笔撤行不能让它失去原件，首次准备仍须核唯一来源。
      ${recordedChangeId ? sql`AND c.id=${recordedChangeId}` : sql``} LIMIT 2`);
  const [source]=rows;
  if (rows.length!==1 || !source.valid || !cycleHash.safeParse(source.requestHash).success || !cycleId.safeParse(source.changeId).success
    || !source.after || !source.reduction) return;
  const revisedRent=Number(source.after);
  if (!Number.isFinite(revisedRent) || revisedRent<0 || roundMoney(revisedRent)!==revisedRent
    || sumMoney([revisedRent,Number(source.reduction)])!==plan.rent) return;
  const revised=rentalCyclePeriods(plan.terms,plan.startAt,plan.endAt,plan.timeZone,revisedRent,plan.startAt,plan.pricingBasis?.rates);
  return {...source,revisedRent,revised};
}
