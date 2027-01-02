/** 本人续约只提交原订单续租申请。独立查回首次受理与当前补款/生效结果，不按时间推断生效。 */
import { ConflictException, ForbiddenException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { sumMoney } from "./money";
import { RENTAL_PRICING_UNIT_CODES, type RentalPricingRate } from "./contracts";
import { partnerCycleSupply } from "./postgres-partner-supply";
import { rentalCyclePeriods } from "./recurring-rental-periods";
import { cycleInputs } from "./recurring-rental-validation";
import { cycleClock, type CycleSources, type CycleTx } from "./postgres-recurring-source";
import type { CycleActor } from "./recurring-rental-access";
import type { AgreementRow, CycleStore } from "./postgres-recurring-rental";
import { cycleReschedules } from "./postgres-recurring-reschedule";
import type { RentalIndustryEntitlement } from "./industry-entitlements";
import type { RentalCycleRenewal, RentalCycleRenewalInput, RentalCycleRenewalPreview, RentalCycleRenewalQuery } from "./recurring-rental";

const changed = () => new ConflictException("原协议、续租试算或供给已变化，请核对原订单和本次申请");
function recordedRateUnits(value:unknown):Pick<RentalPricingRate,"unit">[]|undefined {
  if (!Array.isArray(value) || !value.length || value.length>200) return;
  const result:Pick<RentalPricingRate,"unit">[]=[];
  for (const rate of value) {
    if (!rate || typeof rate!=="object") return;
    const unit=RENTAL_PRICING_UNIT_CODES.find(unit=>unit===rate.unit);
    if (!unit) return;
    result.push({unit});
  }
  return result;
}
export async function prepareCycleRenewal(tx:CycleTx, sources:CycleSources, actor:CycleActor, row:AgreementRow,
  request:RentalCycleRenewalQuery, count:number, entitlement:RentalIndustryEntitlement<CycleTx>) {
  const {tenantId,workspaceId}=actor, {orderId,plan}=row;
  if (!actor.client || actor.userId!==row.customerId) throw new ForbiddenException("只能由本人准备续约");
  if (!orderId || row.status!=="active" || request.revision!==row.revision || request.planHash!==row.planHash
    || request.agreementId!==row.id || count>=366) throw changed();
  const {core,business}=sources.primary;
  const order=await core.lockOrderForUpdate(tenantId,orderId,tx);
  if (order.customerId!==actor.userId || order.customerType!=="personal" || order.membershipSnapshot?.enterpriseContractAndPayer
    || order.quoteId!==row.quoteId || order.currency!==plan.currency || order.fulfillmentMode==="carrier_shipping") throw changed();
  const previous=await core.listOrderExtensions(tenantId,orderId,tx);
  if (previous.some(e=>e.status==="pending_payment")) throw new ConflictException("原续租仍待补款，请先查原申请");
  const from=order.effectiveEndAt ?? order.endAt;
  if (Date.parse(from)<=(await cycleClock(tx)).getTime() || Date.parse(request.newEndAt)<=Date.parse(from)) throw changed();
  await core.assertOrderExtensionAvailable(tenantId,order,request.newEndAt,tx);
  // 使用续租域已有的事务内价格读取器；不传企业批准，不申请授信或附加新服务。
  const priced=await business.quoteEnterpriseExtension(tenantId,order,previous,{newEndAt:request.newEndAt},"immediate",tx);
  if (priced.orderId!==order.id || priced.originalEndAt!==from || priced.newEndAt!==request.newEndAt || priced.currency!==plan.currency
    || priced.settlementMode!=="immediate" || priced.serviceSnapshots?.length || priced.serviceAmount!==0
    || ![priced.rentalAmount,priced.payableAmount,priced.depositDelta,priced.preAuthDelta].every(n=>Number.isFinite(n)&&n>=0)
    || (priced.pricingSnapshot ? priced.pricingSnapshot.refundReview || priced.pricingSnapshot.differenceAmount!==priced.payableAmount
      || priced.pricingSnapshot.previousPayableAmount!==order.finalPayableAmount || priced.pricingSnapshot.scope==="exchange_line"
      || order.serviceSnapshots?.length || priced.pricingSnapshot.chargeLines.some(line=>line.code==="prior-balance")
      : priced.rentalAmount!==priced.payableAmount)) throw changed();
  const supply=await partnerCycleSupply(tx,{tenantId,workspaceId},orderId,new Date(order.startAt),new Date(request.newEndAt),entitlement);
  const periods=rentalCyclePeriods(plan.terms,from,request.newEndAt,plan.timeZone,priced.payableAmount,plan.startAt,priced.rateSnapshot)
    .map(p=>({...p,sequence:count+p.sequence}));
  if (plan.terms.proration==="whole_period" && periods[0].periodStartAt!==from)
    throw new ConflictException("原末期已按整期收费，请先核对原费用，不能重复按同一整期续租");
  if (count+periods.length>366) throw changed();
  const view={agreementId:row.id,revision:row.revision,planHash:row.planHash,orderId,originalEndAt:from,newEndAt:request.newEndAt,
    currency:plan.currency,rentalAmount:priced.rentalAmount,payableAmount:priced.payableAmount,depositDelta:priced.depositDelta,
    preAuthDelta:priced.preAuthDelta,paymentRequired:priced.paymentRequired,periods};
  const basisHash=hash({tenantId,workspaceId,customerId:actor.userId,orderUpdatedAt:order.updatedAt,priced,supply});
  const preview:RentalCycleRenewalPreview={...view,previewHash:hash({basisHash,view})};
  return {preview,priced,supply,basisHash};
}

/** 待补款申请只能经原交易的补款动作生效。按原单批量核回执，不能用账面已付或当前状态补出一次生效。
 * 同一已生效申请可被原入口只读回放，不按回执数量重复续期。 */
async function verifyPaidRenewals(tx:CycleTx,{tenantId,workspaceId}:CycleActor,orderId:string,customerId:string,
  renewals:readonly RentalCycleRenewal[]) {
  const expected=renewals.filter(r=>r.paymentRequired && r.status==="effective")
    .map(({extensionId})=>({extensionId,requestHash:hash({orderId,extensionId})}));
  if (!expected.length) return;
  const [payment]=await tx.$queryRaw<{missing:boolean}[]>(sql`SELECT EXISTS (
    SELECT 1 FROM jsonb_to_recordset(CAST(${JSON.stringify(expected)} AS JSONB)) AS x("extensionId" text,"requestHash" text)
    WHERE NOT EXISTS (SELECT 1 FROM rental_order_idempotency_records p
      JOIN rental_order_extensions e ON e."tenantId"=p."tenantId" AND e."workspaceId"=p."workspaceId"
        AND e."orderId"=p."orderId" AND e.id=x."extensionId"
      WHERE p."tenantId"=${tenantId} AND p."workspaceId"=${workspaceId} AND p."orderId"=${orderId}
        AND p.action='order.extend.pay' AND p.status='succeeded' AND p."requestHash"=x."requestHash"
        AND p.response#>>'{order,id}'=e."orderId" AND p.response#>>'{order,customerId}'=${customerId}
        AND p.response#>>'{extension,id}'=e.id AND p.response#>>'{extension,orderId}'=e."orderId"
        AND p.response#>>'{extension,idempotencyKey}'=e."idempotencyKey" AND p.response#>>'{extension,status}'='effective'
        AND p.response#>>'{extension,currency}'=e.currency AND p.response#>'{extension,payableAmount}'=to_jsonb(e."payableAmount")
        AND p.response#>>'{extension,newEndAt}'=to_char(e."newEndAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        AND p.response#>>'{extension,paidAt}'=to_char(e."paidAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        AND p.response#>>'{extension,effectiveAt}'=to_char(e."effectiveAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        AND e."paidAt"=e."effectiveAt" AND e."paidAt">=e."createdAt")) AS missing`);
  if (payment?.missing!==false) throw changed();
}

/** 周期修订、原申请幂等记录和当前续租行三方一致，才可以将新增期间接在原计划后面。
 * 已确认的申请可被随后补款/取消，但不能改写原申请当时的状态。 */
export function cycleRenewals(tx: CycleTx,store:CycleStore,actor: CycleActor,row: AgreementRow,through = row.revision) {
  return readRenewals(tx,store,actor,row,through,"ledger");
}

/** 原申请收据不授予延期或收款权。只按本次受理时的状态回读，不能用后到的补款结果改写它。 */
export async function originalCycleRenewal(tx:CycleTx,store:CycleStore,actor:CycleActor,row:AgreementRow,revision:number) {
  const original=(await readRenewals(tx,store,actor,row,revision,"submission")).renewals.at(-1);
  if (original && original.revision+1===revision) return {extensionId:original.extensionId,extensionState:original.status};
}

async function readRenewals(tx:CycleTx,store:CycleStore,actor:CycleActor,row:AgreementRow,through:number,purpose:"ledger"|"submission") {
  const rescheduled=await cycleReschedules(tx,store,actor,row,through);
  const {tenantId,workspaceId}=actor,{orderId}=row,plan=rescheduled.plan;
  if (!orderId) throw changed();
  const records=await tx.$queryRaw<Array<{revision:number;occurredAt:Date;operationKey:string;requestHash:string;originalHash:string;
    preview:RentalCycleRenewalPreview;input:RentalCycleRenewalInput;basisHash:string;extensionId:string;effectiveAt:Date|null;
    status:RentalCycleRenewal["status"];valid:boolean;incremental:boolean|null;supersededAt:Date|null;periodRates:unknown}>>(sql`SELECT v.revision,v."occurredAt",v."operationKey",v."requestHash",
      v.evidence->'input' AS input,v.evidence->'preview' AS preview,v.evidence->>'basisHash' AS "basisHash",
      e.id AS "extensionId",e.status,e."effectiveAt",a."requestHash" AS "originalHash",
      CASE WHEN a.response#>'{extension,rateSnapshot}'=e."rateSnapshot" THEN e."rateSnapshot" END AS "periodRates",
      e."executionBasis"->>'pricingMode'='incremental' AND e."pricingSnapshot" IS NULL
        AND a.response#>'{extension,executionBasis}'=e."executionBasis" AS incremental,
      -- 原单只在同一订单锁内受理下一申请时替换尚未生效的前一申请。终止时也会取消，不能仅凭 cancelled 推断换约。
      CASE WHEN e.status='cancelled' AND n."createdAt">=v."occurredAt" AND n."originalEndAt"=e."originalEndAt"
        AND replacement.response#>>'{order,id}'=e."orderId" AND replacement.response#>>'{order,customerId}'=${row.customerId}
        AND replacement.response#>>'{extension,id}'=n.id AND replacement.response#>>'{extension,orderId}'=n."orderId"
        AND replacement.response#>>'{extension,idempotencyKey}'=n."idempotencyKey"
        AND replacement.response#>'{extension,sequence}'=to_jsonb(n.sequence)
        AND replacement.response#>>'{extension,createdAt}'=to_char(n."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        THEN n."createdAt" END AS "supersededAt",
      (v.audience='client' AND v."actorId"=${row.customerId} AND v."requestHash"=r."requestHash"
        AND r.response=v.evidence->'receipt' AND r.response->>'action'='renew' AND r.response->>'state'='committed'
        AND r.response->>'revision'=v.revision::text AND r.response->>'agreementId'=v."agreementId"
        AND r.response->>'occurredAt'=to_char(v."occurredAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        AND r.response->>'operationId'=v.evidence#>>'{input,operationId}' AND r.response->>'planHash'=${row.planHash}
        AND r.response->>'orderId'=e."orderId" AND r.response->>'extensionId'=e.id
        AND r.response->>'extensionState'=a.response#>>'{extension,status}' AND a.response#>>'{extension,id}'=e.id
        AND a.response#>>'{extension,orderId}'=e."orderId" AND e."createdBy"=${"client:"+row.customerId}
        AND a.response#>'{extension,sequence}'=to_jsonb(e.sequence) AND a.response#>>'{extension,createdBy}'=e."createdBy"
        AND a.response#>>'{order,quoteId}'=${row.quoteId} AND a.response#>>'{order,tenantId}'=e."tenantId"
        AND a.response#>>'{extension,idempotencyKey}'=e."idempotencyKey" AND a.response#>>'{order,customerId}'=${row.customerId}
        AND a.response#>>'{extension,tenantId}'=e."tenantId" AND a.response#>>'{extension,workspaceId}'=e."workspaceId"
        AND a.response#>>'{extension,createdAt}'=to_char(e."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        AND a.response#>>'{extension,originalEndAt}'=v.evidence#>>'{preview,originalEndAt}'
        AND a.response#>'{extension,rentalAmount}'=to_jsonb(e."rentalAmount")
        AND a.response#>'{extension,depositDelta}'=to_jsonb(e."depositDelta")
        AND a.response#>'{extension,preAuthDelta}'=to_jsonb(e."preAuthDelta")
        AND a.response#>>'{order,id}'=e."orderId" AND a.response#>>'{extension,currency}'=e.currency
        AND a.response#>>'{extension,newEndAt}'=v.evidence#>>'{preview,newEndAt}'
        AND a.response#>'{extension,payableAmount}'=v.evidence#>'{preview,payableAmount}'
        AND CASE WHEN v.evidence#>'{preview,paymentRequired}'='true'::jsonb THEN
          r.response->>'extensionState'='pending_payment' AND a.response#>>'{extension,effectiveAt}' IS NULL
          AND a.response#>>'{extension,paidAt}' IS NULL AND (e.status='effective' OR e."paidAt" IS NULL)
        ELSE v.evidence#>'{preview,paymentRequired}'='false'::jsonb AND r.response->>'extensionState'='effective'
          AND e."paidAt" IS NULL AND e."effectiveAt"=e."createdAt" END
        AND e."settlementMode"='immediate' AND e.currency=${plan.currency} AND e."serviceAmount"=0
        AND v.evidence#>>'{preview,originalEndAt}'=to_char(e."originalEndAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        AND v.evidence#>>'{preview,newEndAt}'=to_char(e."newEndAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        AND v.evidence#>'{preview,rentalAmount}'=to_jsonb(e."rentalAmount") AND v.evidence#>'{preview,payableAmount}'=to_jsonb(e."payableAmount")
        AND v.evidence#>'{preview,depositDelta}'=to_jsonb(e."depositDelta") AND v.evidence#>'{preview,preAuthDelta}'=to_jsonb(e."preAuthDelta")) AS valid
    FROM rental_cycle_revisions v LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=v."tenantId" AND r."workspaceId"=v."workspaceId"
      AND r.action='recurring.agreement' AND r."orderId"=${orderId} AND r."idempotencyKey"=v."operationKey" AND r.status='succeeded'
    LEFT JOIN rental_order_extensions e ON e."tenantId"=v."tenantId" AND e."workspaceId"=v."workspaceId" AND e."orderId"=${orderId}
      AND e."idempotencyKey"=v."operationKey"
    LEFT JOIN rental_order_idempotency_records a ON a."tenantId"=e."tenantId" AND a."workspaceId"=e."workspaceId"
      AND a.action='order.extend' AND a."orderId"=e."orderId" AND a."idempotencyKey"=e."idempotencyKey" AND a.status='succeeded'
    LEFT JOIN rental_order_extensions n ON e.status='cancelled' AND n."tenantId"=e."tenantId" AND n."workspaceId"=e."workspaceId"
      AND n."orderId"=e."orderId" AND n.sequence=e.sequence+1
    LEFT JOIN rental_order_idempotency_records replacement ON replacement."tenantId"=n."tenantId" AND replacement."workspaceId"=n."workspaceId"
      AND replacement.action='order.extend' AND replacement."orderId"=n."orderId" AND replacement."idempotencyKey"=n."idempotencyKey"
      AND replacement.status='succeeded'
    WHERE v."tenantId"=${tenantId} AND v."workspaceId"=${workspaceId} AND v."agreementId"=${row.id} AND v.action='renew' AND v.revision<=${through}
    ORDER BY v.revision LIMIT 367`);
  if (records.length>366) throw changed();
  const renewals:RentalCycleRenewal[]=[], periods=[...plan.periods];
  const periodRates=new Map<number,readonly Pick<RentalPricingRate,"unit">[]>();
  let payable=plan.payable, endAt=plan.endAt;
  for (const record of records) {
    const {preview,extensionId,basisHash,revision}=record;
    // 只隔离正在回读的末次待补款申请。之前已生效的续期决定本段起点，必须逐段保留补款证据。
    const initialPending=purpose==="submission" && revision===through && preview?.paymentRequired===true;
    const status=initialPending ? "pending_payment" : record.status, effectiveAt=initialPending ? null : record.effectiveAt;
    const input=cycleInputs.renew.safeParse(record.input).data;
    if (!record.valid || !input || !preview || !basisHash || !extensionId || revision>row.revision
      || input.agreementId!==row.id || input.planHash!==row.planHash || input.revision+1!==revision
      || (plan.terms.proration==="whole_period")!==(input.acceptWholePeriod===true)
      || input.previewHash!==preview.previewHash || input.newEndAt!==preview.newEndAt || preview.orderId!==orderId
      || preview.agreementId!==row.id || preview.revision!==input.revision || preview.planHash!==row.planHash
      || preview.originalEndAt!==endAt || preview.currency!==plan.currency
      || record.operationKey!=="cycle:"+hash([tenantId,workspaceId,"client",row.customerId,input.operationId])
      || record.requestHash!==hash({action:"renew",input}) || record.originalHash!==hash({orderId,newEndAt:input.newEndAt,services:[]})
      || !["pending_payment","effective","cancelled","expired"].includes(status) || (status==="effective")!==!!effectiveAt
      // 原订单只禁止超期后按全租期重算。增量计价晚生效仍须核原支付，不能因此丢掉整份协议。
      || !preview.paymentRequired && status!=="effective" || effectiveAt && effectiveAt.getTime()>Date.parse(endAt)
        && !(record.incremental && preview.paymentRequired)) throw changed();
    const {previewHash,...view}=preview;
    if (previewHash!==hash({basisHash,view}) || !Array.isArray(preview.periods) || !preview.periods.length
      || preview.periods[0].startAt!==endAt || preview.periods.at(-1)?.endAt!==preview.newEndAt
      || preview.periods.some((p,i)=>p.sequence!==periods.length+i+1 || (i>0 && p.startAt!==preview.periods[i-1].endAt))
      || sumMoney(preview.periods.map(p=>p.amount))!==preview.payableAmount) throw changed();
    renewals.push({...preview,extensionId,status,confirmedAt:record.occurredAt.toISOString(),effectiveAt:effectiveAt?.toISOString(),
      ...(status==="cancelled" && record.supersededAt ? {supersededAt:record.supersededAt.toISOString()} : {})});
    if (status==="effective") {
      const rates=recordedRateUnits(record.periodRates);
      if (rates) for (const period of preview.periods) periodRates.set(period.sequence,rates);
      periods.push(...preview.periods);
      endAt=preview.newEndAt;
      payable=sumMoney([payable,preview.payableAmount]);
    }
  }
  await verifyPaidRenewals(tx,actor,orderId,row.customerId,renewals);
  return {renewals,periods,payable,endAt,periodRates,effectivePlan:plan,reschedules:rescheduled.reschedules,
    rescheduleProposal:rescheduled.proposal,rescheduleTimeline:rescheduled.timeline,issues:rescheduled.issues};
}
