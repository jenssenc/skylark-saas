/** 本单资金只作原账归集。认领本期前在原订单锁内核来源、先前分配及退款，不派发支付。 */
import { sqltag as sql } from "@prisma/client/runtime/library";
import { ConflictException } from "@nestjs/common";
import { assertOriginalTotalExtensionLedger } from "./repricing-context";
import { postgresUtc } from "./postgres-utc";
import { RENTAL_CURRENCY_CODES, type RentalQuoteChargeLine } from "./contracts";
import { z } from "zod";
import { isRealFundingEvent } from "./funding-events";
import { inspectionClosureError } from "./inspection-customer-response";
import { onlyConfirmedInspectionFees } from "./postgres-recurring-inspections";
import { confirmedCorporateSettlement } from "./corporate-settlement-basis";
import { corporateRentCash } from "./corporate-rent-cash";
import { readCorporateCreditLedger } from "./postgres-corporate-ledger";
import { roundMoney, sumMoney } from "./money";
import { requestFingerprint as hash } from "./postgres-idempotency";
import type { AgreementRow, CycleStore } from "./postgres-recurring-rental";
import { cycleHash, cycleInputs, cycleOperation } from "./recurring-rental-validation";
import { type CycleActor } from "./recurring-rental-access";
import { cycleClock, cycleConflict, cycleQuote, type CycleTx } from "./postgres-recurring-source";
import { cycleChangeFacts, keepsCycleRent } from "./postgres-recurring-progress";
import { cycleRenewals } from "./postgres-recurring-renewal";
import { cycleReschedules } from "./postgres-recurring-reschedule";
import { cycleBillProjection, readCycleIssues } from "./postgres-recurring-bill-adjustments";
import { cycleTerminations, type CycleTerminationReturnReference } from "./postgres-recurring-termination";
import { cycleCorrection, type CycleReturnCredit } from "./postgres-recurring-correction";
import type { RentalCycleAgreement, RentalCycleAllocation, RentalCycleBill, RentalCycleCashSource, RentalCycleContact, RentalCycleReminder, RentalCycleSettlement, RentalCyclePlan, RentalCycleReschedule } from "./recurring-rental";

type Source = RentalCycleCashSource;
interface EntryProof {
  revision:number; audience:string; actorId:string; operationKey:string; operationId:string;
  requestHash:string; evidence:Record<string,unknown>; valid:boolean;
}
type Issued=ReturnType<typeof cycleBillProjection>;
function scheduledAmount(bill:Issued,periods:RentalCyclePlan["periods"]) {
  const period=periods[bill.sequence-1];
  if (bill.stopped && !period) return 0;
  if (!period || bill.stopped || period.sequence!==bill.sequence || period.startAt!==bill.startAt.toISOString()
    || period.endAt!==bill.endAt.toISOString() || period.dueAt!==bill.dueAt.toISOString()) throw cycleConflict();
  return period.amount;
}
interface Applied extends EntryProof {
  id:string; billId:string; sourceKind:string; sourceId:string; sourceHash:string; amount:string;
  allocatedAt:Date;
}
function money(value: string | number) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 9999999999.99 || roundMoney(n)!==n || !String(value).trim()) throw cycleConflict();
  return n;
}
/** 只读原处置关系。线上沿退款的支付单，线下沿原处置凭证；不能拿同订单同金额的另一笔实收抵销。 */
async function refundLinks(tx:CycleTx,{tenantId,workspaceId}:CycleActor,orderId:string,currency:string) {
  const links=await tx.$queryRaw<Array<{refund:string;payment:string}>>(sql`
    SELECT e.id AS refund,p.id AS payment FROM rental_payment_refunds f
    JOIN rental_payment_intents i ON i."tenantId"=f."tenantId" AND i."workspaceId"=f."workspaceId"
      AND i."orderId"=f."orderId" AND i.id=f."paymentIntentId" AND i.provider=f.provider AND i.currency=f.currency
      AND i.instrument='rental' AND i.status='paid' AND i."paidAt" IS NOT NULL
    JOIN rental_funding_events e ON e."tenantId"=f."tenantId" AND e."workspaceId"=f."workspaceId" AND e."orderId"=f."orderId"
      AND e.provider=f.provider AND e.instrument='rental' AND e.action='refund' AND e."idempotencyKey"='payment-refund:'||f.id AND e.amount=f.amount
    JOIN rental_funding_events p ON p."tenantId"=i."tenantId" AND p."workspaceId"=i."workspaceId" AND p."orderId"=i."orderId"
      AND p.provider=i.provider AND p.instrument='rental' AND p.action='initiate' AND p."idempotencyKey"='payment:'||i.id AND p.amount=i.amount
    WHERE f."tenantId"=${tenantId} AND f."workspaceId"=${workspaceId} AND f."orderId"=${orderId} AND f.currency=${currency}
      AND f.status='succeeded' AND f."succeededAt" IS NOT NULL AND f."fundedAt" IS NOT NULL
    UNION ALL
    SELECT e.id AS refund,p.id AS payment FROM "OperationLog" l
    JOIN rental_funding_events e ON e."tenantId"=l."tenantId" AND e."workspaceId"=l."workspaceId" AND e."orderId"=l."rentalOrderId"
      AND e.id=l.detail->>'fundingEventId' AND e.action='refund' AND e.instrument='rental' AND e.provider='offline'
      AND e."idempotencyKey"=l.detail#>>'{request,idempotencyKey}' AND e."paymentMethod"=l.detail#>>'{request,paymentMethod}'
      AND to_jsonb(e.amount)=l.detail#>'{request,amount}'
    JOIN rental_funding_events p ON p."tenantId"=e."tenantId" AND p."workspaceId"=e."workspaceId" AND p."orderId"=e."orderId"
      AND p.id=l.detail#>>'{request,sourceEventId}' AND p.instrument=e.instrument AND p.action IN ('initiate','append')
      AND p."paymentMethod"=e."paymentMethod" AND p.provider IN ('offline','mock')
    WHERE l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId} AND l."rentalOrderId"=${orderId}
      AND l.action='rental.offline.refund' AND l.detail#>>'{request,action}'='refund'
      AND NULLIF(l.detail#>>'{request,evidenceFileAssetId}','') IS NOT NULL`);
  const result=new Map<string,string>();
  for (const {refund,payment} of links) {
    if (result.has(refund)) throw cycleConflict();
    result.set(refund,payment);
  }
  return result;
}
export async function cycleBilling(tx: CycleTx, store: CycleStore, actor: CycleActor, row: AgreementRow, writing: boolean) {
  const {tenantId,workspaceId} = actor, { orderId,plan } = row;
  if (row.status!=="active" || !orderId || !row.confirmedAt) throw cycleConflict();
  if (writing) {
    // 原收款、退款、改期和订单结算以同一订单行串行。等锁后再以当前读核整份来源。
    const [locked] = await tx.$queryRaw<{id:string}[]>(sql`SELECT id FROM rental_orders WHERE "tenantId"=${tenantId}
      AND "workspaceId"=${workspaceId} AND id=${orderId} AND "customerId"=${row.customerId} FOR UPDATE`);
    if (!locked) throw cycleConflict();
  }
  const order = await store.access.order(tx,actor,orderId,row.customerId);
  const original = await cycleQuote(store.access.sources,tx,actor,plan.terms,false,plan);
  if (original.customerId!==row.customerId || original.quoteHash!==row.quoteHash || original.plan.planHash!==row.planHash
    || original.consumedOrderId!==orderId || order.quoteId!==row.quoteId || !await store.orderBound(tx,actor,row)) throw cycleConflict();
  return orderBilling(tx,store,actor,row,orderId,order);
}

/** 唯一企业批量读取入口。先核原企业付款对象，再沿同事务原资金和修订计算。 */
export async function enterpriseCycleBilling(tx:CycleTx,store:CycleStore,actor:CycleActor,corporateId:string,orderId:string,id:string) {
  const {row,grant}=await store.enterpriseOrder(tx,actor,corporateId,orderId,id);
  const order=await tx.rentalOrder.findFirst({where:{id:orderId,tenantId:actor.tenantId,workspaceId:actor.workspaceId,
    payerSubjectCustomerId:corporateId,contractSubjectCustomerId:corporateId,customerId:row.customerId,quoteId:row.quoteId},
    select:{id:true,quoteId:true,currency:true,createdAt:true,status:true,finalPayableAmount:true,updatedAt:true,
      fulfillmentLocationId:true,startAt:true,endAt:true,membershipSnapshot:true,payerSubjectCustomerId:true,
      contractSubjectCustomerId:true,effectiveEndAt:true,cancelledAt:true,completedAt:true}});
  if (!order || order.currency!==row.plan.currency) throw cycleConflict();
  return {row,grant,state:await orderBilling(tx,store,actor,row,orderId,order,corporateId)};
}

/** 原单转入待结的唯一动作决定已进入哪些期次。部分交回、换出件的实收、后续结算和查询时间
 * 都不是整单交回。原单履约结束后仍可核对收退，不凭计划日期补造终止时点。 */
async function closingEvidence(tx:CycleTx,{tenantId,workspaceId}:CycleActor,row:AgreementRow,orderId:string,status:string) {
  const records=await tx.$queryRaw<Array<{action:string;key:string;requestHash:string;moment:string|null;valid:boolean|null}>>(sql`
    SELECT r.action,r."idempotencyKey" AS key,r."requestHash",CASE WHEN r.action='order.settle' THEN s.body->>'completedAt'
        WHEN r.action IN ('order.inspection','order.handover') THEN s.body->>'updatedAt'
        ELSE s.body->>'cancelledAt' END AS moment,
      r.status='succeeded' AND s.body->>'id'=o.id AND s.body->>'tenantId'=o."tenantId"
      AND s.body->>'customerId'=o."customerId" AND s.body->>'quoteId'=o."quoteId"
      AND CASE WHEN r.action='order.settle' THEN s.body->>'status'='completed' AND o.status='completed'
          AND r."requestHash"=${hash({orderId})} AND s.body->>'completedAt'=to_char(o."completedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        WHEN r.action='order.inspection' THEN i.id IS NOT NULL AND r.response#>>'{inspection,stage}'='return'
        WHEN r.action='order.handover' THEN o."ruleSnapshot"#>'{fulfillment,returnInspectionRequired}'='false'::jsonb
        ELSE s.body->>'status'=o.status::text AND o.status IN ('cancelled','no_show')
          AND (r.action='order.confirm_no_show')=(o.status='no_show')
          AND s.body->>'cancelledAt'=to_char(o."cancelledAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          AND s.body->>'cancellationReason'=o."cancellationReason" END AS valid
    FROM rental_orders o JOIN rental_order_idempotency_records r ON r."tenantId"=o."tenantId" AND r."workspaceId"=o."workspaceId"
      AND r."orderId"=o.id AND r.action IN ('order.handover','order.inspection','order.settle','order.cancel','order.expire_pending','order.confirm_no_show')
    CROSS JOIN LATERAL (SELECT CASE WHEN r.action='order.inspection' THEN r.response->'order' ELSE r.response END AS body) s
    LEFT JOIN rental_inspection_records i ON r.action='order.inspection' AND i."tenantId"=o."tenantId" AND i."workspaceId"=o."workspaceId"
      AND i."orderId"=o.id AND i.id=r.response#>>'{inspection,id}' AND i.stage='return'
    WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} AND o.id=${orderId}
      AND o."customerId"=${row.customerId} AND o."quoteId"=${row.quoteId}
      AND (r.action NOT IN ('order.handover','order.inspection') OR s.body->>'status'='settling') LIMIT 3`);
  if (!row.confirmedAt || records.length!==(status==="completed"?2:1)) return;
  let returnedAt:Date|undefined,completedAt:Date|undefined,cancelledAt:Date|undefined;
  let returnReference:CycleTerminationReturnReference|undefined;
  for (const {action,key,requestHash,moment,valid} of records) {
    const at=moment && new Date(moment);
    if (!valid || !at || !(at>=row.confirmedAt) || at.toISOString()!==moment) return;
    if (action==="order.settle") completedAt=at;
    else if (action==="order.inspection" || action==="order.handover") {
      returnedAt=at; returnReference={action,key,requestHash,returnedAt:at.toISOString()};
    }
    else cancelledAt=at;
  }
  if (status==="cancelled" || status==="no_show") return cancelledAt && {cutoff:cancelledAt,cancelledAt};
  if (!returnedAt || status==="completed" && (!completedAt || completedAt<returnedAt)) return;
  return {cutoff:returnedAt,returnRecordedAt:returnedAt,completedAt,returnReference};
}

async function orderBilling(tx:CycleTx,store:CycleStore,actor:CycleActor,row:AgreementRow,orderId:string,
  order:Awaited<ReturnType<CycleStore["access"]["order"]>>,corporateId?:string) {
  const {tenantId,workspaceId}=actor,{plan}=row;
  const orderStatus=order.status.toLowerCase();
  const cancelled=!!order.cancelledAt || orderStatus==="cancelled" || orderStatus==="no_show";
  // 取消和关单不再补收。归还待结仍须沿 assertReadyToClose 核曾经足额实收和冻结，不能以归还代替释放。
  const terminal=cancelled || orderStatus==="completed";
  const ending=terminal || orderStatus==="settling";
  const closing=ending ? await closingEvidence(tx,actor,row,orderId,orderStatus) : undefined;
  const observed=await cycleClock(tx);
  // 变更有原成功收据但缺变更行时，金额不变也可能已换货。不能继续以旧承诺出账、催收或续约。
  const [changes]=await tx.$queryRaw<Array<{applied:boolean;unlinked:boolean;extensionIds:string[];
    carrier:boolean;feeReviewPending:boolean|null;inspectionReviews:{exceptions:unknown}[]}>>(sql`
    SELECT o."fulfillmentMode"='carrier_shipping' AS carrier,
    -- 原结算还会核续租差额与检查异常。只取原闭单判定所用字段，说明、经办人和图片不进入周期投影。
    COALESCE((SELECT jsonb_agg(jsonb_build_object('exceptions',CASE WHEN jsonb_typeof(i.exceptions)='array' THEN
        (SELECT jsonb_agg(jsonb_build_object('reviewStatus',x->'reviewStatus','approvedChargeAmount',x->'approvedChargeAmount',
          'customerResponseStatus',x->'customerResponseStatus')) FROM jsonb_array_elements(i.exceptions) x) END))
      FROM rental_inspection_records i WHERE i."tenantId"=o."tenantId" AND i."workspaceId"=o."workspaceId"
        AND i."orderId"=o.id AND i.exceptions IS DISTINCT FROM '[]'::jsonb),'[]'::jsonb) AS "inspectionReviews",
    CASE WHEN EXISTS (SELECT 1 FROM rental_order_extensions e WHERE e."tenantId"=o."tenantId" AND e."workspaceId"=o."workspaceId"
      AND e."orderId"=o.id AND e.status='effective' AND e."pricingSnapshot"#>>'{refundReview,status}'='pending') THEN true
      WHEN o."feeReviews" IS NULL OR o."feeReviews"='null'::jsonb THEN false
      WHEN jsonb_typeof(o."feeReviews")='array' THEN (SELECT CASE
        WHEN bool_or(f->>'status'='pending') THEN true
        WHEN bool_or(coalesce(f->>'status','') NOT IN ('approved','rejected')) THEN NULL ELSE false END
        FROM jsonb_array_elements(o."feeReviews") f) END AS "feeReviewPending",
    ARRAY(SELECT e.id FROM rental_order_extensions e WHERE e."tenantId"=o."tenantId" AND e."workspaceId"=o."workspaceId"
      AND e."orderId"=o.id AND e.status='pending_payment' ORDER BY e.sequence LIMIT 2) AS "extensionIds",
    EXISTS (SELECT 1 FROM rental_order_changes c WHERE c."tenantId"=${tenantId} AND c."workspaceId"=${workspaceId}
      AND c."orderId"=${orderId} AND c.status='applied' AND c.type<>'reschedule') AS applied,
    EXISTS (SELECT 1 FROM rental_order_idempotency_records r WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId}
      AND r."orderId"=${orderId} AND r.status='succeeded' AND r.action IN ('order.change.post-pickup-exchange','order.change.partial-cancel','order.resume_pickup')
      AND NOT EXISTS (SELECT 1 FROM rental_order_changes c WHERE c."tenantId"=r."tenantId" AND c."workspaceId"=r."workspaceId"
        AND c."orderId"=r."orderId" AND c.status='applied' AND CASE WHEN r.action='order.resume_pickup' THEN
          c.type='resume_pickup' AND c."afterSnapshot"->>'updatedAt'=r.response->>'updatedAt'
        WHEN r.action='order.change.post-pickup-exchange' AND r.response->>'state'='applied' THEN
          c.type='post_pickup_exchange' AND c.id=r.response->>'changeId' AND c."idempotencyKey"=r."idempotencyKey"
          AND EXISTS (SELECT 1 FROM rental_approved_exchange_executions e WHERE e."tenantId"=c."tenantId"
            AND e."workspaceId"=c."workspaceId" AND e."orderId"=c."orderId" AND e."changeId"=c.id AND e.payload=r.response)
        ELSE c.id=r.response#>>'{change,id}'
        AND c."idempotencyKey"=r."idempotencyKey" AND c.type=r.response#>>'{change,type}'
        AND r.action=CASE WHEN c.type='post_pickup_exchange' THEN 'order.change.post-pickup-exchange' ELSE 'order.change.partial-cancel' END END)) AS unlinked
    FROM rental_orders o WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} AND o.id=${orderId}
      AND o."customerId"=${row.customerId} AND o."quoteId"=${row.quoteId}`);
  if (!changes) throw cycleConflict();
  const rescheduling=await cycleReschedules(tx,store,actor,row);
  const changeFacts=changes.applied || ending && !cancelled
    ? await cycleChangeFacts(tx,actor,{...row,plan:rescheduling.plan},changes.unlinked,observed,rescheduling.reschedules) : undefined;
  const returned=closing?.returnRecordedAt && closing.returnRecordedAt<=observed
    ? await earlyReturnEvidence(tx,store,actor,row,closing.returnRecordedAt.toISOString(),(order.effectiveEndAt ?? order.endAt).toISOString(),observed,changeFacts,rescheduling.plan,rescheduling.reschedules)
    : undefined;
  const earlyReturn=returned ? returned.view : ending && !cancelled ? null : undefined;
  const ledger=await readLedger(tx,store,actor,row,row.revision,corporateId,returned?.credit,changeFacts);
  const { payable,endAt,balance,uncertain }=ledger;
  if (balance.rental.payable!==Number(order.finalPayableAmount)) throw cycleConflict();
  const funding=ending ? {...ledger.funding,security:{...ledger.funding.security,
    ...(terminal?{depositRequired:0,depositDue:0,preauthorizationRequired:0,pendingExtensionDeposit:0,pendingExtensionPreauthorization:0}:{}),
    depositRefunded:balance.deposit.refunded,preauthorizationReleased:balance.preauthorization.released}}
    :ledger.funding;
  const feeReviewPending=inspectionClosureError(changes.inspectionReviews) || changes.feeReviewPending || earlyReturn?.status==="pending"
    ? true : earlyReturn===null ? null : changes.feeReviewPending;
  const periodChanged = order.startAt.toISOString()!==ledger.effectivePlan.startAt || order.endAt.toISOString()!==plan.endAt
    || (order.effectiveEndAt ?? order.endAt).toISOString()!==endAt || order.fulfillmentLocationId!==plan.locationId
    || order.finalPayableAmount == null || changes.unlinked;
  const returnUnverified=ending && !cancelled && (!closing?.returnRecordedAt || closing.returnRecordedAt>observed
    || !changeFacts?.changesComplete || !changeFacts.facts.evidenceComplete
    || changeFacts.facts.pickups.some(item=>item.pendingReturnQuantity!==0)
    || !changeFacts.facts.pickups.length && !changeFacts.facts.consumptions?.length);
  const scheduled=sumMoney([payable,-(changeFacts?.serviceCredit ?? 0)]);
  const termsChanged=periodChanged || returnUnverified || earlyReturn===null
    || changes.applied && (!changeFacts || !keepsCycleRent(changeFacts,ledger.corrections.map(c=>c.changeId)));
  const changed=termsChanged || Number(order.finalPayableAmount)!==scheduled;
  // 已确认的损坏费可以解释整单差额，但不能因此允许认领款项、改账或催缴。
  const separateFees=!!closing?.returnRecordedAt && !termsChanged && !cancelled && feeReviewPending===false
    && !uncertain && !ledger.pendingCorrection && !funding.unallocatedRefund && !balance.rental.securityCaptured
    && Number(order.finalPayableAmount)>scheduled && await onlyConfirmedInspectionFees(tx,actor,orderId,
      closing.returnRecordedAt,scheduled,Number(order.finalPayableAmount));
  const pendingCorrection=!cancelled && !periodChanged && (!ending || !returnUnverified && feeReviewPending===false)
    // 分批交回按各批实际归还时点计算。已核的换出交接不算部分退租，其他分批记录不能由整单核减认领。
    && (!returned?.credit || changeFacts && !changeFacts.facts.consumptions?.length && changeFacts.facts.returns.every(part=>
      changeFacts.changes.some(change=>change.exchange && part.batchId==="exchange:"+change.changeId)))
    && ledger.pendingCorrection && ledger.correctionTarget===Number(order.finalPayableAmount)
    && (!ledger.renewals.length || !!returned?.credit || changeFacts?.exchangePrices.has(ledger.pendingCorrection.changeId))
    && !changes.extensionIds.length && feeReviewPending===false ? ledger.pendingCorrection : undefined;
  const review:RentalCycleAgreement["review"]=cancelled?"original_cancelled":changed?"original_changed":uncertain?"funding_pending":
    funding.unallocated>0 || funding.unallocatedRefund>0 || balance.rental.securityCaptured>0 || funding.unallocatedCorporate ? "allocation_pending" : undefined;
  const {sources,issued,allocations,appliedPayments,renewals,periods,contacts}=ledger;
  // 原订单也允许独立申请续租。只补押金或保障时租金增量可为零，不能按金额推断没有申请。
  // 归还待结以后原交易已不允许生效，遗留申请不再计入待收，也不能遮蔽原单超收。
  const pending=renewals.filter(r=>r.status==="pending_payment");
  const awaitingRenewal=!ending && (changes.extensionIds.length>0 || pending.length>0 || balance.rental.pendingExtensionAmount>0
    || balance.deposit.pendingExtensionAmount>0 || balance.preauthorization.pendingExtensionAmount>0);
  const pendingApplication=awaitingRenewal && changes.extensionIds.length===1 && pending.length===1
    && pending[0].extensionId===changes.extensionIds[0] ? pending[0] : undefined;
  // 期次冲回后可能仍有别期欠款。只取原资金账扣除待生效续约后的超收，不能按费用差额或逐期超收推算。
  const position=ending ? funding : {...funding,excess:uncertain || changed || feeReviewPending!==false
    ? null : balance.rental.excess ?? null};
  return {orderStatus,review,funding:position,ending,terminal,sources,issued,allocations,appliedPayments,orderId,renewals,periods,endAt,contacts,
    effectivePlan:ledger.effectivePlan,reschedules:ledger.reschedules,rescheduleProposal:ledger.rescheduleProposal,
    awaitingRenewal,pendingApplication,carrier:changes.carrier,feeReviewPending,
    billedExcess:ledger.billedExcess,
    closing,changeFacts,earlyReturn,separateFees,
    unverifiedSecurity:ledger.unverifiedSecurity,
    orderPayable:balance.rental.payable,orderBalance:balance.rental.balance,preauthorizationFrozen:balance.preauthorization.frozen,
    pendingCorrection,correction:ledger.correction,corrections:ledger.corrections,
    unlinkedChange:changes.unlinked, pendingRenewal:balance.rental.pendingExtensionAmount, creditSettlement:balance.rental.creditSettlement};
}

/** 按协议修订核对原出账和分配，不用当前余额解释既有收据。所有时期共用一次账单、一次分配读取。 */
type ChangeFacts=Awaited<ReturnType<typeof cycleChangeFacts>>;
async function cycleSchedule(tx:CycleTx,store:CycleStore,actor:CycleActor,row:AgreementRow,through:number,credit?:CycleReturnCredit,changes?:ChangeFacts) {
  const {tenantId,workspaceId}=actor,{orderId,plan}=row;
  if (!orderId || !row.confirmedAt || through<2 || through>row.revision) throw cycleConflict();
  const schedule=await cycleRenewals(tx,store,actor,row,through);
  const {renewals,periods:original,payable:originalPayable,endAt}=schedule;
  const amendment=await cycleCorrection(tx,actor,{...row,plan:schedule.effectivePlan},through,schedule,credit,async()=>{
    // 原操作回读和企业用单人的账期摘要不取整份资金。仅已决定的提前归还更正才反查原件。
    const order=await tx.rentalOrder.findFirst({where:{tenantId,workspaceId,id:orderId,customerId:row.customerId,quoteId:row.quoteId},
      select:{status:true}});
    const status=order?.status.toLowerCase();
    if (status!=="completed" && status!=="settling") return;
    const closing=await closingEvidence(tx,actor,row,orderId,status), observed=await cycleClock(tx);
    if (!closing?.returnRecordedAt || closing.returnRecordedAt>observed) return;
    const facts=changes ?? await cycleChangeFacts(tx,actor,{...row,plan:schedule.effectivePlan},false,observed,schedule.reschedules);
    return (await earlyReturnEvidence(tx,store,actor,row,closing.returnRecordedAt.toISOString(),endAt,observed,facts,schedule.effectivePlan,schedule.reschedules))?.credit;
  },changes);
  const correction=amendment?.correction;
  const versions=amendment?.versions ?? [];
  const periods=amendment?.revised ? [...amendment.revised,...original.slice(amendment.revised.length)] : original;
  const payable=versions.reduce((total,{correction:c})=>sumMoney([total,c.revisedRent,-c.originalRent]),originalPayable);
  const timeline=new Map<number,number>(schedule.rescheduleTimeline);
  const terminations=await cycleTerminations(tx,actor,row,through);
  for (const [revision,at] of terminations.timeline) {
    if (timeline.has(revision)) throw cycleConflict();
    timeline.set(revision,at);
  }
  for (const renewal of renewals) timeline.set(renewal.revision+1,Date.parse(renewal.confirmedAt));
  for (const {correction:c} of versions) {
    if (timeline.has(c.revision)) throw cycleConflict();
    timeline.set(c.revision,Date.parse(c.recordedAt));
  }
  const latest=schedule.reschedules.at(-1);
  // 先还原事件当时已经生效的计划。待确认的改期从不改变旧账，后来的改期也不能冲掉当时合法的分配。
  const atRevision=(revision:number)=>{
    for (let i=versions.length-1;i>=0;i--) if (versions[i].correction.revision<=revision) return versions[i].periods;
    if (!latest || latest.appliedRevision<=revision) return original;
    for (let i=schedule.reschedules.length-2;i>=0;i--) {
      const before=schedule.reschedules[i];
      if (before.appliedRevision<=revision) return before.periods;
    }
    return plan.periods;
  };
  const checkEntry=(allocation:Applied,bill:Issued)=>{
    const {audience,actorId,operationKey,operationId,revision,evidence,allocatedAt}=allocation;
    if (!allocation.valid || !actorId || (audience!=="operator" && audience!=="staff") || !cycleOperation.safeParse(operationId).success
      || operationKey!=="cycle:"+hash([tenantId,workspaceId,audience,actorId,operationId]) || timeline.has(revision)) throw cycleConflict();
    const action="allocate",version={agreementId:row.id,revision:revision-1,planHash:row.planHash,operationId};
    const input={...version,billId:bill.id,sourceId:allocation.sourceId,sourceHash:allocation.sourceHash,amount:money(allocation.amount)};
    const receipt={...version,state:"committed",action,revision,orderId,sequence:bill.sequence,billId:bill.id,occurredAt:allocatedAt.toISOString(),
      allocationId:allocation.id};
    if (allocation.requestHash!==hash({action,input}) || hash(evidence)!==hash({...input,receipt})) throw cycleConflict();
    timeline.set(revision,allocatedAt.getTime());
  };
  const fields=sql`v.audience,v."actorId",v."operationKey",v."requestHash",v.evidence,r.response->>'operationId' AS "operationId"`;
  const proof = sql`v."requestHash"=r."requestHash" AND r.status='succeeded' AND r.response=v.evidence->'receipt'
    AND r.response->>'orderId'=${orderId} AND r.response->>'agreementId'=${row.id} AND r.response->>'planHash'=${row.planHash}
    AND r.response->>'action'=v.action AND r.response->>'revision'=v.revision::text`;
  const issues=schedule.issues ?? await readCycleIssues(tx,actor,row,through);
  const issued=issues.map(b=>{
    const originalPeriod=atRevision(b.revision)[b.sequence-1];
    if (timeline.has(b.revision) || !originalPeriod || hash(originalPeriod)!==hash(b.period)) throw cycleConflict();
    timeline.set(b.revision,b.issuedAt.getTime());
    const projected=cycleBillProjection(b,latest,through===row.revision);
    scheduledAmount(projected,periods);
    return projected;
  });
  return {renewals,periods,payable,endAt,timeline,issued,checkEntry,proof,fields,atRevision,correction,corrections:versions.map(v=>v.correction),
    effectivePlan:schedule.effectivePlan,reschedules:schedule.reschedules,rescheduleProposal:schedule.rescheduleProposal,
    pendingCorrection:amendment?.pendingTarget!==undefined ? amendment.pending : undefined,correctionTarget:amendment?.pendingTarget};
}

/** 本人是企业用单人，不因此取得企业财务权。只读原计划与已出账期，不读、推断或投影企业现金。 */
export async function cycleStatementHeaders(tx:CycleTx,store:CycleStore,actor:CycleActor,row:AgreementRow) {
  if (!row.plan.enterprisePayer || !row.orderId || !await store.orderBound(tx,actor,row)) throw cycleConflict();
  const order=await store.access.order(tx,actor,row.orderId,row.customerId);
  if (order.quoteId!==row.quoteId || order.currency!==row.plan.currency) throw cycleConflict();
  const {issued,periods,correction,corrections,reschedules,rescheduleProposal}=await cycleSchedule(tx,store,actor,row,row.revision);
  const bills=issued.map((bill):RentalCycleBill=>({billId:bill.id,sequence:bill.sequence,issuedRevision:bill.revision,amount:scheduledAmount(bill,periods),
    ...(bill.stopped?{termination:"stopped"}:{}),
    issuedAmount:money(bill.amount),
    issuedAt:bill.issuedAt.toISOString(),dueAt:bill.dueAt.toISOString(),allocations:[],collected:null,refunded:null,
    unpaid:null,overdue:null,collection:"unknown"}));
  const windows=issued.map(b=>({startAt:b.startAt.toISOString(),endAt:b.endAt.toISOString()}));
  return {windows,bills,orderStatus:order.status.toLowerCase(),correction,reschedules,rescheduleProposal,...(corrections.length?{corrections}:{})};
}

export async function cycleLedger(tx:CycleTx,store:CycleStore,actor:CycleActor,row:AgreementRow,through:number) {
  return readLedger(tx,store,actor,row,through);
}
async function readLedger(tx:CycleTx,store:CycleStore,actor:CycleActor,row:AgreementRow,through:number,corporateId?:string,credit?:CycleReturnCredit,changes?:ChangeFacts) {
  const {tenantId,workspaceId}=actor,{orderId,plan}=row;
  if (!orderId || !row.confirmedAt) throw cycleConflict();
  const {renewals,periods,payable,endAt,timeline,issued,checkEntry,proof,fields,atRevision,correction,corrections,pendingCorrection,correctionTarget,
    effectivePlan,reschedules,rescheduleProposal}
    =await cycleSchedule(tx,store,actor,row,through,credit,changes);
  const balance=await store.access.sources.foundation.funding.listEvents(tenantId,workspaceId,orderId,tx,{realOnly:true});
  if (balance.orderId!==orderId || balance.balanceBasis!=="real") throw cycleConflict();
  // 线下押金登记不能作为实收，也不能因为原单已关就当作已退清。和租金共用原确认凭据，但不混合余额。
  const [pending] = await tx.$queryRaw<{pending:boolean;depositPending:boolean}[]>(sql`WITH unresolved AS (
      SELECT d.instrument FROM rental_offline_payment_registrations d WHERE d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId}
        AND d."orderId"=${orderId} AND d.instrument IN ('rental','deposit') AND (d.status<>'confirmed' OR d."confirmedAt" IS NULL
          OR NULLIF(d."confirmedBy",'') IS NULL OR NOT EXISTS (
          SELECT 1 FROM rental_funding_events e WHERE e."tenantId"=d."tenantId" AND e."workspaceId"=d."workspaceId"
            AND e."orderId"=d."orderId" AND e.id=d."fundingEventId" AND e.instrument=d.instrument AND e.amount=d.amount
            AND e.provider IN ('offline','mock') AND e.action IN ('initiate','append') AND e."paymentMethod"=d."paymentMethod"
            AND e."idempotencyKey"='staff-offline:'||d.id))
    ) SELECT EXISTS (SELECT 1 FROM unresolved WHERE instrument='deposit') AS "depositPending", EXISTS (
      SELECT 1 FROM rental_payment_intents i WHERE i."tenantId"=${tenantId} AND i."workspaceId"=${workspaceId}
        AND i."orderId"=${orderId} AND i.instrument='rental' AND i.status<>'closed'
        AND (i.status<>'paid' OR i."paidAt" IS NULL OR i.currency<>${plan.currency}
          OR 1<>(SELECT count(*) FROM rental_funding_events e WHERE e."tenantId"=i."tenantId"
          AND e."workspaceId"=i."workspaceId" AND e."orderId"=i."orderId" AND e.instrument=i.instrument AND e.provider=i.provider
          AND e.amount=i.amount AND e.action IN ('initiate','append') AND e."idempotencyKey"='payment:'||i.id))
      UNION ALL SELECT 1 FROM unresolved WHERE instrument='rental'
      UNION ALL SELECT 1 FROM rental_payment_refunds f WHERE f."tenantId"=${tenantId} AND f."workspaceId"=${workspaceId}
        AND f."orderId"=${orderId} AND f.status NOT IN ('closed','failed') AND (f.status<>'succeeded' OR f."fundedAt" IS NULL
          OR f."succeededAt" IS NULL OR f.currency<>${plan.currency} OR NOT EXISTS (
          SELECT 1 FROM rental_payment_intents i WHERE i."tenantId"=f."tenantId" AND i."workspaceId"=f."workspaceId"
            AND i."orderId"=f."orderId" AND i.id=f."paymentIntentId" AND i.provider=f.provider AND i.currency=f.currency
            AND i.instrument='rental' AND i.status='paid' AND i.amount>=f.amount) OR NOT EXISTS (
          SELECT 1 FROM rental_funding_events e WHERE e."tenantId"=f."tenantId" AND e."workspaceId"=f."workspaceId"
            AND e."orderId"=f."orderId" AND e.instrument='rental' AND e.action='refund' AND e.provider=f.provider AND e.amount=f.amount
            AND e."idempotencyKey"='payment-refund:'||f.id))) AS pending`);
  const sources=new Map<string,Source>();
  let uncertain=pending?.pending!==false;
  const unverifiedSecurity=pending?.depositPending!==false || balance.events.some(event=>
    event.instrument!=="rental" && event.action!=="fail" && !isRealFundingEvent(event));
  // 原订单确认事务才会冻结结算方式和授信。本人确认协议、草稿、企业总回款都不是本单已核销。
  if (plan.enterprisePayer) {
    const order=await tx.rentalOrder.findFirst({where:{tenantId,workspaceId,id:orderId,customerId:row.customerId},
      select:{membershipSnapshot:true,payerSubjectCustomerId:true,contractSubjectCustomerId:true,currency:true}});
    if (!order || order.currency!==plan.currency || !order.payerSubjectCustomerId || order.payerSubjectCustomerId!==order.contractSubjectCustomerId)
      throw cycleConflict();
    const settlement=confirmedCorporateSettlement(order);
    if (!settlement) uncertain=true;
    else if ((settlement.mode==="credit")!==balance.rental.creditSettlement) throw cycleConflict();
    if (settlement?.mode==="credit") {
      const payer=order.payerSubjectCustomerId;
      // 商户仍经原跨空间财务授权。企业端只在上层已验原合同及付款方后取本单核销，不返回企业总账或其他订单。
      const original=corporateId && actor.client && corporateId===payer
        ? corporateRentCash(tenantId,workspaceId,orderId,payer,plan.currency,
          await readCorporateCreditLedger(store.access.sources.database,tenantId,payer,tx))
        : await store.access.sources.customers.corporateSettlement.readOrderRentCash(tenantId,workspaceId,orderId,tx);
      if (original.customerId!==payer) throw cycleConflict();
      for (const {id,amount,at,origin,reversal} of original.events) {
        if (!origin || origin.kind!=="corporate_allocation" || !id || sources.has(id) || money(amount)<=0) throw cycleConflict();
        sources.set(id,{sourceId:id,sourceHash:hash({tenantId,workspaceId,orderId,payer,currency:plan.currency,id,origin,at,amount}),
          kind:"corporate_allocation",amount,occurredAt:at,remaining:amount,...(reversal?{reversedAt:reversal.at}:{})});
      }
    }
  } else if (balance.rental.creditSettlement || balance.rental.corporatePaid) throw cycleConflict();
  for (const e of balance.events) {
    if (e.instrument!=="rental" || e.action==="fail") continue;
    if (!isRealFundingEvent(e)) { uncertain=true; continue; }
    if (e.tenantId!==tenantId || e.workspaceId!==workspaceId || e.orderId!==orderId || !e.id || sources.has(e.id)
      || !["initiate","append","refund"].includes(e.action) || money(e.amount)<=0 || !Number.isFinite(Date.parse(e.at))) throw cycleConflict();
    sources.set(e.id,{sourceId:e.id,sourceHash:hash({tenantId,workspaceId,orderId,id:e.id,action:e.action,provider:e.provider,
      key:e.idempotencyKey,amount:e.amount,at:e.at,currency:plan.currency}),kind:e.action==="refund"?"refund":"payment",
      occurredAt:e.at,amount:e.amount,remaining:e.amount});
  }
  const total=(kind:Source["kind"],key:"remaining"|"amount")=>sumMoney([...sources.values()].filter(s=>s.kind===kind).map(s=>s[key]));
  if (total("payment","amount")!==balance.rental.collected || total("refund","amount")!==balance.rental.refunded) throw cycleConflict();
  const corporatePaid=sumMoney([...sources.values()].filter(s=>s.kind==="corporate_allocation" && !s.reversedAt).map(s=>s.amount));
  if (corporatePaid!==(balance.rental.corporatePaid ?? 0)) throw cycleConflict();
  const refunds=[...sources.values()].filter(s=>s.kind==="refund");
  if (refunds.length) {
    const links=await refundLinks(tx,actor,orderId,plan.currency), refunded=new Map<string,number>();
    for (const refund of refunds) {
      const payment=sources.get(links.get(refund.sourceId) ?? "");
      if (!payment || payment.kind!=="payment" || Date.parse(payment.occurredAt)>Date.parse(refund.occurredAt)) {
        uncertain=true;
        continue;
      }
      const amount=sumMoney([refunded.get(payment.sourceId) ?? 0,refund.amount]);
      if (amount>payment.amount) throw cycleConflict();
      refunded.set(payment.sourceId,amount);
      refund.paymentSourceId=payment.sourceId;
    }
  }
  const entries=await tx.$queryRaw<Applied[]>(sql`SELECT ${fields},a.id,a."billId",a.revision,a."sourceKind",a."sourceId",a."sourceHash",
      a.amount::text AS amount,a."allocatedAt",(${proof} AND v.action='allocate' AND r.response->>'allocationId'=a.id
        AND r.response->>'billId'=a."billId" AND v."occurredAt"=a."allocatedAt" AND v.evidence->>'sourceHash'=a."sourceHash"
        AND v.evidence->>'sourceId'=a."sourceId" AND (v.evidence->'amount')=to_jsonb(a.amount)) AS valid
    FROM rental_cycle_allocations a LEFT JOIN rental_cycle_revisions v ON v."tenantId"=a."tenantId" AND v."workspaceId"=a."workspaceId"
      AND v."agreementId"=a."agreementId" AND v.revision=a.revision
    LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=a."tenantId" AND r."workspaceId"=a."workspaceId"
      AND r."orderId"=${orderId} AND r.action='recurring.agreement' AND r."idempotencyKey"=v."operationKey"
    WHERE a."tenantId"=${tenantId} AND a."workspaceId"=${workspaceId} AND a."agreementId"=${row.id}
      AND a.revision<=${through} ORDER BY a.revision`);
  const allocations = new Map<string,RentalCycleAllocation[]>();
  const billsById = new Map(issued.map(b=>[b.id,b]));
  const appliedByBill = new Map<string,number>();
  const appliedPayments=new Map<string,Map<string,number>>();
  for (const a of entries) {
    const source=sources.get(a.sourceId), b=billsById.get(a.billId), amount=money(a.amount);
    if (!a.valid || !source || source.sourceHash!==a.sourceHash || source.kind!==a.sourceKind || source.remaining<amount
      || !b || b.issuedAt>a.allocatedAt || b.revision>=a.revision || a.revision>row.revision || amount<=0
      || Date.parse(source.occurredAt)>a.allocatedAt.getTime()) throw cycleConflict();
    checkEntry(a,b);
    // 原企业核销冲销仅撤销归属，不算客户退款，原分配与原收据仍可追溯。
    if (source.reversedAt && Date.parse(source.reversedAt)<a.allocatedAt.getTime()) throw cycleConflict();
    const active=source.reversedAt?0:source.kind==="refund"?-amount:amount;
    const net=sumMoney([appliedByBill.get(b.id) ?? 0,active]);
    // 更正不改当时的上限。已超收仅能用同笔原款的实退逐次冲减；不能追加收款。
    const period=atRevision(a.revision)[b.sequence-1];
    if (net<0 || source.kind!=="refund" && (!period || net>period.amount)) throw cycleConflict();
    appliedByBill.set(b.id,net);
    const payments=appliedPayments.get(b.id) ?? new Map<string,number>();
    const payment=source.kind==="refund" ? source.paymentSourceId : source.sourceId;
    if (!payment) throw cycleConflict();
    const left=sumMoney([payments.get(payment) ?? 0,active]);
    if (left<0) throw cycleConflict();
    payments.set(payment,left);
    appliedPayments.set(b.id,payments);
    source.remaining=sumMoney([source.remaining,-amount]);
    const set=allocations.get(b.id) ?? [];
    set.push({allocationId:a.id,sourceId:a.sourceId,kind:source.kind,allocatedAt:a.allocatedAt.toISOString(),amount,
      ...(source.reversedAt?{reversedAt:source.reversedAt}:{})});
    allocations.set(b.id,set);
  }
  for (const source of sources.values()) if (source.reversedAt) source.remaining=0;
  // 沟通只写原协议修订和原操作收据。按当时的核销版本还原余额，之后到账、退款不改写原记录。
  const contacts=new Map<string,RentalCycleContact>();
  const reported=await tx.$queryRaw<Array<EntryProof & {occurredAt:Date}>>(sql`SELECT ${fields},v.revision,v."occurredAt",(${proof}) AS valid
    FROM rental_cycle_revisions v LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=v."tenantId" AND r."workspaceId"=v."workspaceId"
      AND r."orderId"=${orderId} AND r.action='recurring.agreement' AND r."idempotencyKey"=v."operationKey"
    WHERE v."tenantId"=${tenantId} AND v."workspaceId"=${workspaceId} AND v."agreementId"=${row.id}
      AND v.action='contact' AND v.revision<=${through} ORDER BY v.revision LIMIT 367`);
  let prior=0;
  const paidAtContact=new Map<string,number>();
  for (const event of reported) {
    const {revision,actorId,audience,operationId,occurredAt}=event;
    const input=cycleInputs.contact.safeParse(event.evidence?.input).data;
    const bill=input && billsById.get(input.billId);
    const original=bill && atRevision(revision)[bill.sequence-1];
    if (!event.valid || !input || !bill || !actorId || (audience!=="operator" && audience!=="staff") || timeline.has(revision)
      || input.operationId!==operationId || input.revision+1!==revision || input.agreementId!==row.id || input.planHash!==row.planHash
      || event.operationKey!=="cycle:"+hash([tenantId,workspaceId,audience,actorId,operationId])
      || event.requestHash!==hash({action:"contact",input}) || bill.revision>=revision || !original || occurredAt.getTime()<=Date.parse(original.dueAt)
      || contacts.has(bill.id) || input.reminderId!==contactKey(orderId,{...bill,dueAt:new Date(original.dueAt)})) throw cycleConflict();
    while (prior<entries.length && entries[prior].revision<revision) {
      const a=entries[prior++];
      paidAtContact.set(a.billId,sumMoney([paidAtContact.get(a.billId) ?? 0,a.sourceKind==="refund"?-money(a.amount):money(a.amount)]));
    }
    const unpaidAtContact=sumMoney([original.amount,-(paidAtContact.get(bill.id) ?? 0)]);
    const receipt={state:"committed",action:"contact",agreementId:row.id,operationId,orderId,planHash:row.planHash,revision,
      billId:bill.id,sequence:bill.sequence,occurredAt:occurredAt.toISOString()};
    if (unpaidAtContact<=0 || hash(event.evidence)!==hash({input,unpaidAtContact,receipt})) throw cycleConflict();
    contacts.set(bill.id,{billId:bill.id,reminderId:input.reminderId,sequence:bill.sequence,revision,channel:input.channel,
      outcome:input.outcome,recordedAt:receipt.occurredAt,unpaidAtContact});
    timeline.set(revision,occurredAt.getTime());
  }
  // 按原交易读取也要反核修订连续性，避免出账行/核销行缺失后被当作新一期或可再次分配的原款。
  if (timeline.size!==through-2) throw cycleConflict();
  let last=row.confirmedAt.getTime();
  for (let revision=3;revision<=through;revision++) {
    const at=timeline.get(revision);
    if (at===undefined || !Number.isFinite(at) || at<last) throw cycleConflict();
    last=at;
  }
  if (through===row.revision && last!==row.updatedAt.getTime()) throw cycleConflict();
  const funding={collected:balance.rental.collected,refunded:balance.rental.refunded,due:balance.rental.due,
    ...(balance.rental.creditSettlement?{corporatePaid,unallocatedCorporate:total("corporate_allocation","remaining")} : {}),
    depositHeld:balance.deposit.balance,preauthorizationHeld:balance.preauthorization.balance,pending:uncertain,
    security:{depositRequired:roundMoney(balance.deposit.requiredAmount),depositDue:balance.deposit.due,
      preauthorizationRequired:roundMoney(balance.preauthorization.requiredAmount),captured:balance.rental.securityCaptured,
      pendingExtensionDeposit:balance.deposit.pendingExtensionAmount,
      pendingExtensionPreauthorization:balance.preauthorization.pendingExtensionAmount},
    unallocated:total("payment","remaining"),unallocatedRefund:total("refund","remaining")};
  // 更正可能使一期超收而另一期仍欠款。只计本期已入账的净分配，绝不将它转作另一期实收。
  const billedExcess=sumMoney(issued.map(b=>Math.max(0,sumMoney([appliedByBill.get(b.id) ?? 0,-scheduledAmount(b,periods)]))));
  return {balance,uncertain,unverifiedSecurity,funding,sources,issued,allocations,appliedPayments,renewals,periods,payable,endAt,contacts,billedExcess,
    correction,corrections,pendingCorrection,correctionTarget,effectivePlan,reschedules,rescheduleProposal};
}

export function contactKey(orderId:string,bill:Pick<Issued,"id"|"sequence"|"dueAt">) {
  return hash(["cycle-overdue",orderId,bill.id,bill.sequence,bill.dueAt.toISOString()]);
}

export type CycleBilling = Awaited<ReturnType<typeof cycleBilling>>;
const chargeRows=z.array(z.object({code:z.string().min(1),type:z.string().min(1),amount:z.number().finite()
  .refine(n=>Math.abs(n)<=9999999999.99 && roundMoney(n)===n)})).min(1);
// 原订单取消时只追加未履行核减与实际收取的取消费。原报价之后还有换货等调账，
// 故须逐项核对原行、全部追加额与最终应付，不能把计划价减去现价直接当作退款。
function cancellationCharges(orderId:string,original:unknown,current:unknown,adjustment:number) {
  const base=chargeRows.safeParse(original).data, rows=chargeRows.safeParse(current).data;
  if (!base || !rows || rows.length<base.length || hash(rows.slice(0,base.length))!==hash(base)) return;
  const extra=rows.slice(base.length), codes=new Set(base.map(r=>r.code));
  if (sumMoney(extra.map(r=>r.amount))!==adjustment) return;
  let fee=0,unperformedReduction=0;
  for (const {code,type,amount} of extra) {
    if (codes.has(code) || !amount) return;
    codes.add(code);
    if (code==="cancellation_reversal:"+orderId) {
      if (type!=="early_return_refund" || amount>0) return;
      unperformedReduction=-amount;
    } else if (code==="cancellation:"+orderId || type==="cancellation") {
      if (type!=="cancellation" || code!=="cancellation:"+orderId || amount<0) return;
      fee=amount;
    }
  }
  return {fee,unperformedReduction};
}

type Closeout=NonNullable<RentalCycleSettlement["closeout"]>;
type Progress=NonNullable<RentalCycleAgreement["progress"]>;
const adjustmentAmount=z.number().finite().min(0).max(9999999999.99).refine(n=>roundMoney(n)===n);
const adjustmentTime=z.string().datetime({offset:true});
const returnReview=z.object({id:z.string().min(1),createdAt:adjustmentTime,status:z.enum(["pending","approved","rejected"]),
  suggestedAmount:adjustmentAmount.nullable(),maximumAmount:adjustmentAmount.optional(),
  decidedAmount:adjustmentAmount.optional(),reviewedAt:adjustmentTime.optional()});
const returnLines=z.array(z.object({code:z.string(),type:z.literal("early_return_refund"),
  amount:z.number().finite().negative().refine(n=>roundMoney(n)===n),recordedAt:adjustmentTime.optional()})).max(1);

/** 原整单交接有且只有一个来源。只核该次直接核减或无 sourceId 的整单审核，不能按同行金额认领换货或服务退款。 */
async function earlyReturnEvidence(tx:CycleTx,store:CycleStore,{tenantId,workspaceId}:Pick<CycleActor,"tenantId"|"workspaceId">,
  row:AgreementRow,returnedAt:string,endAt:string,at:Date,changes?:ChangeFacts,effectivePlan:RentalCyclePlan=row.plan,
  reschedules:RentalCycleReschedule[]=[]):Promise<{view:Closeout["earlyReturn"];credit?:CycleReturnCredit}|null> {
  if (!row.orderId || !row.confirmedAt) return null;
  // 原换货逐笔更正，原整单核减独立归期。只承接交接、费用和时间链均完整的纯租金差额，
  // 不把服务、保障变化或未核准差额混入整单早退，也不拿当前余额推算原核减。
  const unchanged=!!changes?.changesComplete && changes.facts.evidenceComplete && changes.serviceCredit===0
    && changes.changes.every(change=>changes.neutral.has(change.changeId) && !!change.amounts
      && Object.values(change.amounts).every(amount=>amount===0));
  const priced=changes?.changes.flatMap(change=>{
    const price=changes.exchangePrices.get(change.changeId);
    return price && !changes.neutral.has(change.changeId) ? [price] : [];
  }) ?? [];
  const traceable=!!priced.length && !!changes?.changesComplete && changes.facts.evidenceComplete && changes.serviceCredit===0
    && changes.changes.every(change=>{
      if (!change.amounts || change.amounts.depositDelta!==0 || change.amounts.preauthorizationDelta!==0) return false;
      if (changes.neutral.has(change.changeId)) return Object.values(change.amounts).every(amount=>amount===0);
      const price=changes.exchangePrices.get(change.changeId);
      return change.type==="post_pickup_exchange" && !!price && Date.parse(price.appliedAt)<=Date.parse(price.recordedAt)
        && Date.parse(price.recordedAt)<=Date.parse(returnedAt);
    });
  const direct="early_return_refund:"+row.orderId, reviewed=direct+":order";
  const rows=await tx.$queryRaw<Array<{lines:unknown;review:unknown;valid:boolean|null;requestHash:string;reviewHash:string|null;
    original:unknown;currentLines:unknown;posted:RentalQuoteChargeLine[]|null;adjustment:string;isolated:boolean|null}>>(sql`
    WITH original AS (
      SELECT o.id,o."chargeLines",o."feeReviews",r.action,r."requestHash",
        CASE WHEN r.action='order.inspection' THEN r.response->'order' ELSE r.response END AS body
      FROM rental_orders o JOIN rental_order_idempotency_records r ON r."tenantId"=o."tenantId"
        AND r."workspaceId"=o."workspaceId" AND r."orderId"=o.id AND r.status='succeeded'
        AND r.action IN ('order.handover','order.inspection','order.fee-review')
      WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} AND o.id=${row.orderId}
        AND o."customerId"=${row.customerId} AND o."quoteId"=${row.quoteId}
    ), evidence AS (
      SELECT action,"requestHash",body->>'updatedAt' AS moment,body->>'status' AS status,body->'chargeLines' AS posted,
        jsonb_path_query_array("chargeLines",'$[*] ? (@.code == $direct || @.code == $reviewed)',
          jsonb_build_object('direct',${direct}::text,'reviewed',${reviewed}::text)) AS lines,
        jsonb_path_query_array(body->'chargeLines','$[*] ? (@.code == $direct || @.code == $reviewed)',
          jsonb_build_object('direct',${direct}::text,'reviewed',${reviewed}::text)) AS saved,
        jsonb_path_query_array(coalesce("feeReviews",'[]'::jsonb),
          '$[*] ? (@.type == "early_return_refund" && (!exists(@.sourceId) || @.sourceId == null))') AS reviews,
        jsonb_path_query_array(coalesce(body->'feeReviews','[]'::jsonb),
          '$[*] ? (@.type == "early_return_refund" && (!exists(@.sourceId) || @.sourceId == null))') AS prior
      FROM original WHERE body->>'id'=id AND body->>'tenantId'=${tenantId} AND body->>'customerId'=${row.customerId}
        AND body->>'quoteId'=${row.quoteId} AND body->>'currency'=${row.plan.currency}
        AND jsonb_typeof("chargeLines")='array' AND jsonb_typeof(body->'chargeLines')='array'
        AND ("feeReviews" IS NULL OR jsonb_typeof("feeReviews") IN ('array','null'))
        AND coalesce(jsonb_typeof(body->'feeReviews'),'null') IN ('array','null')
    )
    SELECT h.lines,h.reviews->0 AS review,h."requestHash",decision."reviewHash",q."chargeLines" AS original,
      CASE WHEN h.reviews='[]'::jsonb THEN h.posted ELSE decision.posted END AS posted,
      o."chargeLines" AS "currentLines",o."adjustmentAmount"::text AS adjustment,
      (q."consumedOrderId"=o.id AND q."payableAmount"=o."payableAmount" AND o."payableAmount"=${row.plan.rent}::numeric
        AND o."payableAmount"+o."adjustmentAmount"=o."finalPayableAmount" AND o.currency=${row.plan.currency}
        AND o."fulfillmentMode"<>'carrier_shipping' AND coalesce(o."effectiveEndAt",o."endAt")=${postgresUtc(new Date(endAt))}
        AND o."endAt"=${postgresUtc(new Date(row.plan.endAt))}
        AND (${unchanged || traceable} OR NOT EXISTS (SELECT 1 FROM rental_order_changes c WHERE c."tenantId"=o."tenantId" AND c."workspaceId"=o."workspaceId"
          AND c."orderId"=o.id AND c.status='applied'))) AS isolated,
      CASE WHEN h.reviews='[]'::jsonb THEN h.prior=h.reviews AND h.saved=h.lines
      ELSE jsonb_array_length(h.reviews)=1 AND jsonb_array_length(h.prior)=1 AND h.saved='[]'::jsonb
        AND h.prior#>>'{0,status}'='pending' AND (h.prior->0)-'status'=(h.reviews->0)-ARRAY['status','reviewedAt','reviewedBy','decidedAmount','reason']
        AND CASE WHEN h.reviews#>>'{0,status}'='pending' THEN h.reviews=h.prior AND h.lines='[]'::jsonb
          ELSE decision.total=1 END END AS valid
    FROM evidence h JOIN rental_orders o ON o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} AND o.id=${row.orderId}
    JOIN rental_quotes q ON q."tenantId"=o."tenantId" AND q."workspaceId"=o."workspaceId" AND q.id=o."quoteId"
    CROSS JOIN LATERAL (SELECT count(*) AS total,min(p."requestHash") AS "reviewHash",jsonb_agg(p.posted)->0 AS posted FROM evidence p
      WHERE p.action='order.fee-review' AND p.prior=h.reviews AND p.moment=h.reviews#>>'{0,reviewedAt}' AND p.saved=h.lines) decision
    WHERE h.action IN ('order.handover','order.inspection') AND h.status='settling' AND h.moment=${returnedAt} LIMIT 2`);
  if (rows.length!==1 || !rows[0].valid) return null;
  const lines=returnLines.safeParse(rows[0].lines).data;
  if (!lines) return null;
  const [entry]=lines;
  // 提前结束只承接唯一的纯租金行。交接、审核指纹仅参与原号核对，不进入合同或公开结果。
  const result=async (view:Closeout["earlyReturn"])=>{
    const source=rows[0];
    if (!row.orderId || !source.isolated || !entry || !view?.recordedAt || !view.reduction || !cycleHash.safeParse(source.requestHash).success
      || view.status==="approved" && !cycleHash.safeParse(source.reviewHash).success) return {view};
    const original=chargeRows.safeParse(source.original).data,current=chargeRows.safeParse(source.currentLines).data;
    const posted=chargeRows.safeParse(source.posted).data;
    if (!original || !current || !posted || !source.posted || posted.length<original.length+1 || hash(posted.slice(0,original.length))!==hash(original)
      || posted.at(-1)?.code!==entry.code || original.some(line=>line.code===entry.code)
      || new Set(original.map(line=>line.code)).size!==original.length
      || original.some(line=>!["deposit","preauthorization","rental","coupon","discount"].includes(line.type) && line.amount!==0)
      || sumMoney(original.filter(line=>["rental","coupon","discount"].includes(line.type)).map(line=>line.amount))!==row.plan.rent
      || !Array.isArray(source.currentLines) || hash(source.currentLines.slice(0,posted.length))!==hash(source.posted)) return {view};
    // 续租可按增量或原价重算。只认原订单的生效行和对应的费用来源，不能按已付金额认领某一期。
    const renewals=(await store.access.sources.primary.core.listOrderExtensions(tenantId,row.orderId,tx)).filter(e=>e.status==="effective");
    const extensions:CycleReturnCredit["extensions"]=[];
    let cursor=effectivePlan.endAt,total=effectivePlan.rent;
    const prices=traceable ? [...priced].sort((a,b)=>Date.parse(a.recordedAt)-Date.parse(b.recordedAt)) : [];
    const priceCodes=new Map(prices.map(price=>[price.delta>0 ? "exchange:"+price.changeId
      : "early_return_refund:"+row.orderId+":"+price.changeId,price]));
    const added=posted.slice(original.length,-1);
    const rescheduleCodes=new Map(reschedules.filter(change=>change.differenceAmount!==0)
      .map(change=>[`order-change:reschedule:${change.changeId}`,change]));
    const originalReschedules=added.filter(line=>line.code.startsWith("order-change:reschedule:"));
    if (rescheduleCodes.size!==reschedules.filter(change=>change.differenceAmount!==0).length
      || originalReschedules.length!==rescheduleCodes.size
      || reschedules.some(change=>Date.parse(change.appliedAt)>Date.parse(returnedAt))
      || originalReschedules.some(line=>line.type!=="order_change" || line.amount!==rescheduleCodes.get(line.code)?.differenceAmount)
      || new Set(originalReschedules.map(line=>line.code)).size!==originalReschedules.length
      || sumMoney(originalReschedules.map(line=>line.amount))!==sumMoney([effectivePlan.rent,-row.plan.rent])) return {view};
    if (priceCodes.size!==prices.length || [...priceCodes].some(([code,price])=>{
      const lines=added.filter(line=>line.code===code);
      return lines.length!==1 || lines[0].amount!==price.delta
        || lines[0].type!==(price.delta>0 ? "order_change" : "early_return_refund");
    })) return {view};
    let pricedThrough=0;
    const applyPrices=(before:string,extension=false)=>{
      const boundary=Date.parse(before);
      while (pricedThrough<prices.length && Date.parse(prices[pricedThrough].recordedAt)<=boundary) {
        const price=prices[pricedThrough];
        // 同毫秒沿原租期和金额前像定先后，不用编号排序。新租期的换货要等续租先闭合。
        if (extension && Date.parse(price.recordedAt)===boundary && (price.endAt!==cursor || price.before!==total)) break;
        if (price.endAt!==cursor || price.before!==total) return false;
        total=sumMoney([total,price.delta]);
        if (total<0) return false;
        pricedThrough++;
      }
      return true;
    };
    for (const e of renewals) {
      if (e.workspaceId!==workspaceId || !e.effectiveAt || e.effectiveAt>returnedAt || e.originalEndAt!==cursor || e.newEndAt<=cursor
        || e.serviceAmount!==0 || e.serviceSnapshots?.length || !adjustmentAmount.safeParse(e.payableAmount).success
        || !applyPrices(e.effectiveAt,true)
        || e.pricingSnapshot && (e.pricingSnapshot.scope==="exchange_line" || e.pricingSnapshot.refundReview
          || e.pricingSnapshot.previousPayableAmount!==total || e.pricingSnapshot.differenceAmount!==e.payableAmount
          || !Array.isArray(e.pricingSnapshot.chargeLines) || e.pricingSnapshot.chargeLines.some(line=>!line || line.code==="prior-balance"
            || line.amount!==0 && !["extension","coupon","discount"].includes(line.type)))) return {view};
      extensions.push({id:e.id,startAt:e.originalEndAt,endAt:e.newEndAt,effectiveAt:e.effectiveAt,amount:e.payableAmount});
      cursor=e.newEndAt;
      total=sumMoney([total,e.payableAmount]);
    }
    if (!applyPrices(returnedAt) || pricedThrough!==prices.length || cursor!==endAt
      || added.some(line=>!line.code.startsWith("extension:") && !priceCodes.has(line.code) && !rescheduleCodes.has(line.code)) || total<view.reduction) return {view};
    const adjustment=sumMoney([total,-row.plan.rent,-view.reduction]);
    if (renewals.length) {
      const currency=RENTAL_CURRENCY_CODES.find(code=>code===row.plan.currency);
      if (!currency) return {view};
      try {
        const exchangeAmount=sumMoney(prices.map(price=>price.delta));
        assertOriginalTotalExtensionLedger({tenantId,id:row.orderId,currency,
          chargeLines:source.posted,payableAmount:effectivePlan.rent,adjustmentAmount:sumMoney([adjustment,row.plan.rent,-effectivePlan.rent]),
          finalPayableAmount:sumMoney([total,-view.reduction])},renewals,sumMoney([total,-exchangeAmount]));
      } catch (error) {
        if (error instanceof ConflictException) return {view};
        throw error;
      }
    } else if (added.some(line=>!priceCodes.has(line.code) && !rescheduleCodes.has(line.code))) return {view};
    // 后续追加费用只阻断新的更正；已确认的更正仍按核减当时的唯一费用快照回读。
    const single=current.length===posted.length && Number(source.adjustment)===adjustment;
    const proofHash=hash([source.requestHash,source.reviewHash,source.lines,source.review,...(renewals.length?[source.posted]:[]),
      ...(unchanged && changes && (changes.changes.length || changes.resumedAt.length) ? [changes.changes,changes.resumedAt] : []),
      ...(prices.length ? [prices] : []),...(reschedules.length ? [reschedules] : [])]);
    return {view,credit:{changeId:entry.code,appliedAt:new Date(view.recordedAt),returnedAt,reduction:view.reduction,proofHash,single,extensions,
      ...(prices.length ? {priorChanges:prices.map(price=>price.changeId),payableBeforeReturn:total} : {})}};
  };
  if (rows[0].review===null) {
    if (!entry) return {view:returnedAt<endAt ? {status:"no_adjustment"} : undefined};
    const stamp=entry.recordedAt && Date.parse(entry.recordedAt);
    return entry.code===direct && stamp && stamp>=row.confirmedAt.getTime() && stamp<=Date.parse(returnedAt)
      ? result({status:"direct",recordedAt:entry.recordedAt,reduction:-entry.amount}) : null;
  }
  const review=returnReview.safeParse(rows[0].review).data;
  if (!review || !(Date.parse(review.createdAt)>=row.confirmedAt.getTime() && Date.parse(review.createdAt)<=Date.parse(returnedAt))) return null;
  const {status,suggestedAmount,maximumAmount,decidedAmount,reviewedAt}=review;
  const limit=suggestedAmount ?? maximumAmount;
  if (status==="pending") return !entry && !reviewedAt && decidedAmount===undefined ? {view:{status,suggestedAmount,maximumAmount}} : null;
  if (!reviewedAt || !(Date.parse(reviewedAt)>=Date.parse(returnedAt) && Date.parse(reviewedAt)<=at.getTime())
    || decidedAmount===undefined || status==="approved" && (limit===undefined || decidedAmount>limit) || status==="rejected" && decidedAmount!==0
    || (decidedAmount===0 ? !!entry : !entry || entry.code!==reviewed || entry.amount!==-decidedAmount)) return null;
  return result({status,suggestedAmount,maximumAmount,recordedAt:reviewedAt,...(status==="approved"?{reduction:decidedAmount}:{})});
}
/** 只按本次已核的原交接和服务判断。关单时点不能用查询时点替代；已归还不代表已解除保障。 */
function closeoutChecks(state:CycleBilling,progress:Progress,cutoff:string|undefined):Closeout["checks"] {
  const {handovers,originalServices}=progress;
  const returned=handovers.evidenceComplete && progress.changesComplete
    && handovers.pickups.every(item=>item.pendingReturnQuantity!==undefined)
    && (handovers.pickups.length>0 || !!handovers.consumptions?.length || state.review==="original_cancelled");
  const {depositHeld,preauthorizationHeld,security}=state.funding;
  return {
    unbilledPeriods:cutoff ? progress.periods.filter(p=>p.startAt<cutoff && !p.billId).map(p=>p.sequence) : null,
    returnsPending:returned ? handovers.pickups.some(item=>item.pendingReturnQuantity!==0) : null,
    originalServicesPending:originalServices?.evidenceComplete ? originalServices.items.some(item=>
      item.executionStatus==="not_started" || item.executionStatus==="in_progress") : null,
    usage:progress.usage?.state ?? (returned && !handovers.pickups.length ? "not_applicable" : "incomplete"),
    securityPending:depositHeld>0 || preauthorizationHeld>0 ? true : state.unverifiedSecurity ? null :
      !state.terminal && (security.depositDue>0 || security.preauthorizationRequired>state.preauthorizationFrozen)
  };
}

// 仅核原报价发生项。发生项上的 refunded 也可能来自演练，不能据此把审核核减记成实际退款。
async function serviceReviews(tx:CycleTx,{tenantId,workspaceId}:Pick<CycleActor,"tenantId"|"workspaceId">,row:AgreementRow,
  services:Progress["originalServices"],at:Date):Promise<Closeout["serviceReviews"]> {
  if (!services?.evidenceComplete || !row.orderId || !row.confirmedAt) return null;
  const ids=services.items.map(s=>s.occurrenceId);
  if (!ids.length) return [];
  const reviews=await tx.$queryRaw<Array<{occurrenceId:string;status:string;raisedAt:string;reviewedAt:string|null;amount:unknown;
    valid:boolean|null}>>(sql`
    WITH original AS MATERIALIZED (
      SELECT o.id,o."customerId",o."quoteId",s,review AS f,s->>'occurrenceId' AS ref,
        jsonb_path_query_array(o."chargeLines",'$[*] ? (@.code == $code)',
          jsonb_build_object('code','service_refund:'||o.id||':'||(s->>'occurrenceId'))) AS lines
      FROM rental_orders o CROSS JOIN LATERAL jsonb_array_elements(o."serviceSnapshots") s
      LEFT JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(o."feeReviews")='array' THEN o."feeReviews" ELSE '[]'::jsonb END) review
        ON review->>'type'='service_refund' AND review->>'sourceId'=s->>'occurrenceId'
      WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} AND o.id=${row.orderId}
        AND o."quoteId"=${row.quoteId} AND o."customerId"=${row.customerId} AND s->>'origin'='order'
        AND s->>'occurrenceId' IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
    ), receipts AS MATERIALIZED (
      SELECT r.action,r.response AS body FROM rental_order_idempotency_records r
      WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId} AND r."orderId"=${row.orderId}
        AND r.status='succeeded' AND r.action IN ('order.service-execution','order.fee-review')
    )
    SELECT ref AS "occurrenceId",f->>'status' AS status,f->>'createdAt' AS "raisedAt",f->>'reviewedAt' AS "reviewedAt",f->'decidedAmount' AS amount,
      NULLIF(f->>'id','')=s->>'refundReviewId' AND s->>'executionStatus' IN ('failed','cancelled','no_show')
      AND EXISTS (SELECT 1 FROM receipts WHERE action='order.service-execution'
        AND body#>>'{order,id}'=id AND body#>>'{order,tenantId}'=${tenantId}
        AND body#>>'{order,customerId}'="customerId" AND body#>>'{order,quoteId}'="quoteId"
        AND body#>>'{occurrence,occurrenceId}'=ref AND body#>>'{occurrence,refundReviewId}'=f->>'id'
        AND body#>>'{occurrence,refundStatus}'='pending_review' AND body#>'{occurrence,refundAmount}'=f->'suggestedAmount'
        AND (body->'occurrence')-ARRAY['refundStatus','refundAmount']=s-ARRAY['refundStatus','refundAmount','refundedAt','refundedBy']
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(body#>'{order,feeReviews}')='array'
          THEN body#>'{order,feeReviews}' ELSE '[]'::jsonb END) pending
          WHERE pending->>'status'='pending' AND pending-'status'=f-ARRAY['status','reviewedBy','reviewedAt','reason','decidedAmount']))
      AND CASE WHEN f->>'status'='pending' THEN s->>'refundStatus'='pending_review' AND s->'refundAmount'=f->'suggestedAmount'
        AND lines='[]'::jsonb AND NOT (f ? 'reviewedAt' OR f ? 'decidedAmount')
      ELSE s->'refundAmount'=f->'decidedAmount' AND EXISTS (SELECT 1 FROM receipts WHERE action='order.fee-review'
        AND body->>'id'=id AND body->>'tenantId'=${tenantId} AND body->>'customerId'="customerId" AND body->>'quoteId'="quoteId"
        AND body->>'updatedAt'=f->>'reviewedAt' AND EXISTS (SELECT 1 FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(body->'feeReviews')='array' THEN body->'feeReviews' ELSE '[]'::jsonb END) saved WHERE saved=f)
        AND lines=jsonb_path_query_array(body->'chargeLines','$[*] ? (@.code == $code)',
          jsonb_build_object('code','service_refund:'||id||':'||ref)))
        AND CASE WHEN f->>'status'='rejected' THEN s->>'refundStatus'='rejected' AND f->'decidedAmount'='0'::jsonb AND lines='[]'::jsonb
          ELSE f->>'status'='approved' AND s->>'refundStatus' IN ('approved_pending_refund','refunded')
            AND CASE WHEN f->'decidedAmount'='0'::jsonb THEN lines='[]'::jsonb
              ELSE jsonb_array_length(lines)=1 AND lines#>>'{0,type}'='early_return_refund'
                AND CASE WHEN jsonb_typeof(f->'decidedAmount')='number'
                  THEN lines#>'{0,amount}'=to_jsonb(-(f->>'decidedAmount')::numeric) ELSE false END END END END AS valid
    FROM original WHERE f IS NOT NULL OR s->>'refundReviewId' IS NOT NULL OR lines<>'[]'::jsonb
      OR s->>'refundStatus' IN ('pending_review','approved_pending_refund','rejected','refunded')
    ORDER BY ref LIMIT 51`);
  const result:NonNullable<Closeout["serviceReviews"]>=[];
  if (reviews.length>ids.length || new Set(reviews.map(r=>r.occurrenceId)).size!==reviews.length) return null;
  for (const {occurrenceId,status,valid,amount,raisedAt,reviewedAt} of reviews) {
    const start=Date.parse(raisedAt);
    if (!valid || !(start>=row.confirmedAt.getTime() && start<=at.getTime())) return null;
    if (status==="pending") { result.push({occurrenceId,status});continue; }
    if ((status!=="approved" && status!=="rejected") || !reviewedAt || !(Date.parse(reviewedAt)>=start
      && Date.parse(reviewedAt)<=at.getTime()) || typeof amount!=="number" || !Number.isFinite(amount)
      || amount<0 || roundMoney(amount)!==amount) return null;
    result.push({occurrenceId,status,reviewedAt,...(status==="approved"?{reduction:amount}:{})});
  }
  return result;
}

/** 提前交回后，时间上停止的期次与费用上是否已经核减是两件事。只沿整单的原费用来源核对。 */
function returnRent(state:CycleBilling,progress:Progress,cutoff:string|undefined):Closeout["returnRent"] {
  if (!cutoff || cutoff>=state.endAt) return;
  const closed=progress.periods.filter(p=>p.termination==="stopped").map(p=>p.sequence);
  const cutShortPeriod=progress.periods.find(p=>p.termination==="cut_short")?.sequence;
  const scope={stoppedPeriods:closed,...(cutShortPeriod?{cutShortPeriod}:{})};
  const fee=state.earlyReturn;
  if (!fee) return {...scope,status:"unverified"};
  if (fee.status==="pending") return {...scope,status:"awaiting_review"};
  if (fee.status==="no_adjustment" || fee.status==="rejected" || fee.reduction===0) return {...scope,status:"no_reduction"};
  const source="early_return_refund:"+state.orderId+(fee.status==="approved"?":order":"");
  if (state.correction?.changeId===source) return {...scope,status:"corrected",correctionRevision:state.correction.revision};
  return {...scope,status:state.pendingCorrection?.changeId===source?"correction_pending":"unverified"};
}

/** 只供已通过原订单权限的协议财务详情。同一快照内区分账面差额、费用审核和已入账退款。 */
export async function cycleCloseout(tx:CycleTx,{tenantId,workspaceId}:CycleActor,row:AgreementRow,state:CycleBilling,
  at:Date,progress:Progress):Promise<RentalCycleSettlement["closeout"]> {
  if (!state.ending) return;
  const {orderId,orderPayable:payable,orderBalance}=state;
  const [source]=await tx.$queryRaw<Array<{adjustment:string;
    original:unknown;currentLines:unknown}>>(sql`
    SELECT o."adjustmentAmount"::text AS adjustment,
      CASE WHEN o."cancelledAt" IS NOT NULL THEN q."chargeLines" END AS original,
      CASE WHEN o."cancelledAt" IS NOT NULL THEN o."chargeLines" END AS "currentLines"
    FROM rental_orders o JOIN rental_quotes q ON q."tenantId"=o."tenantId" AND q."workspaceId"=o."workspaceId"
      AND q.id=o."quoteId" AND q."consumedOrderId"=o.id AND q."payableAmount"=o."payableAmount"
    WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} AND o.id=${orderId}
      AND o."customerId"=${row.customerId} AND q.id=${row.quoteId} AND o."finalPayableAmount"=${payable}
      AND o."payableAmount"+o."adjustmentAmount"=o."finalPayableAmount"`);
  if (!source) throw cycleConflict();
  const {feeReviewPending,closing}=state;
  const recorded=(date?:Date)=>date && date<=at ? date.toISOString() : undefined;
  const cancelledAt=recorded(closing?.cancelledAt),completedAt=recorded(closing?.completedAt);
  const cutoff=recorded(closing?.cutoff);
  const cancellation=cancelledAt && state.review==="original_cancelled"
    ? cancellationCharges(orderId,source.original,source.currentLines,Number(source.adjustment)) : undefined;
  const known=!state.funding.pending && !state.pendingRenewal;
  return {payable,feeReviewPending,cancelledAt,completedAt,returnRecordedAt:recorded(closing?.returnRecordedAt),cancellation,
    earlyReturn:state.earlyReturn,returnRent:returnRent(state,progress,recorded(closing?.returnRecordedAt)),
    checks:closeoutChecks(state,progress,cutoff),serviceReviews:await serviceReviews(tx,{tenantId,workspaceId},row,progress.originalServices,at),
    outstanding:known?Math.max(0,orderBalance):null,excess:known?Math.max(0,-orderBalance):null};
}

/** 从已经按受众裁剪的协议明细取待办，不产生后台发送、催缴或自动续期。
 * 到期前仅提示最近未结账单和约定应付时点；没有可信的保障期限时只提示核对原保障。 */
export function cycleReminders(state:CycleBilling, view:RentalCycleAgreement) {
  const result:RentalCycleReminder[]=[];
  const add=(kind:RentalCycleReminder["kind"],ref:string,eventAt?:string,sequence?:number,billId?:string)=>{
    result.push({kind,reminderId:hash(["cycle",view.agreementId,kind,ref,eventAt]),eventAt,sequence,billId});
  };
  const next=view.nextIssue && state.periods[view.nextIssue-1];
  if (next) add("issue",String(next.sequence),next.issueAt,next.sequence);
  if (!view.funding) return result;
  const last=view.bills.at(-1);
  if (last) add("bill_issued",last.billId,last.issuedAt,last.sequence,last.billId);
  if (view.settlement?.basis==="review" || view.settlement?.closeout && (view.settlement.closeout.feeReviewPending!==false
    || view.settlement.closeout.serviceReviews===null || view.settlement.closeout.excess!==0
    || view.settlement.closeout.outstanding===null)) add("funding_review",state.orderId);
  else {
    let upcoming=false;
    for (const bill of view.bills) {
      if (!bill.unpaid) continue;
      const {billId,sequence,dueAt}=bill;
      if (bill.overdue) {
        result.push({kind:"overdue",reminderId:contactKey(state.orderId,state.issued[sequence-1]),billId,sequence,eventAt:dueAt});
      } else if (!upcoming) {
        add("payment_due",billId,dueAt,sequence,billId);
        upcoming=true;
      }
    }
  }
  const security=view.funding.security;
  const missing=security && (security.depositDue>0 || security.preauthorizationRequired>(state.ending?state.preauthorizationFrozen:0));
  if (state.unverifiedSecurity || view.funding.preauthorizationHeld>0 || state.ending && view.funding.depositHeld>0 || !state.terminal && missing)
    add("security_review",state.orderId);
  if (state.ending) return result;
  const pending=state.pendingApplication;
  const finalPeriod=state.periods.at(-1);
  if (pending) add("renewal_pending",pending.extensionId,pending.confirmedAt);
  else if (!state.awaitingRenewal && !state.carrier && !view.plan.enterprisePayer && state.feeReviewPending===false
    && state.renewals.length<366 && state.periods.length<366 && state.issued.length<=state.periods.length
    && finalPeriod && finalPeriod.startAt<=view.observedAt && view.observedAt<state.endAt
    && (state.orderStatus==="ready_for_pickup" || state.orderStatus==="renting")
    && (!state.review || state.review==="allocation_pending") && view.progress?.changesComplete
    && view.progress.effectiveEndAt===state.endAt && !state.unverifiedSecurity
    && !view.progress.changes.some(c=>c.type==="partial_line_cancel") && view.progress.handovers.evidenceComplete
    && view.progress.handovers.returns.length===view.progress.changes.filter(c=>c.type==="post_pickup_exchange" && c.exchange).length)
    add("renewal_review",state.orderId,state.endAt,finalPeriod.sequence);
  return result;
}
/** 同一快照下按原资金事件展示，不把一笔分配到多期的款项显示为多次到账。
 * 仅已出账且已到期的确定余额可与原整单待收比较；有未生效续租时即使碰巧同额也不能等同。 */
export function cycleSettlement(state:CycleBilling, bills:readonly RentalCycleBill[], at:Date):RentalCycleSettlement {
  const applied=new Map<string,RentalCycleSettlement["transactions"][number]["applied"]>();
  const unpaid:number[]=[], due:number[]=[], overdue:number[]=[];
  let known=!state.review, deadlinesKnown=true;
  for (const bill of bills) {
    if (bill.overdue===null) deadlinesKnown=false;
    if (bill.unpaid===null) known=false;
    else {
      unpaid.push(bill.unpaid);
      if (Date.parse(bill.dueAt)<=at.getTime()) due.push(bill.unpaid);
      if (bill.overdue) overdue.push(bill.unpaid);
    }
    for (const {sourceId,amount,allocatedAt} of bill.allocations) {
      const entries=applied.get(sourceId) ?? [];
      entries.push({sequence:bill.sequence,amount,allocatedAt});
      applied.set(sourceId,entries);
    }
  }
  const transactions=[...state.sources.values()].sort((a,b)=>Date.parse(a.occurredAt)-Date.parse(b.occurredAt) || a.sourceId.localeCompare(b.sourceId))
    .map(({kind,occurredAt,amount,sourceId,reversedAt})=>({kind,occurredAt,amount,...(reversedAt?{reversedAt}:{}),applied:applied.get(sourceId) ?? []}));
  // 仍待裁定的原费用、非本协议的待补款不能产生收款指引。原账单和已收、已分配明细保持可核。
  const dueNow=known && deadlinesKnown && state.billedExcess===0 && state.orderBalance>=0 && state.feeReviewPending===false
    && (!state.ending || !!state.closing && state.closing.cutoff<=at)
    && (!state.awaitingRenewal || state.pendingApplication) ? sumMoney(due) : null;
  const pendingRenewal=state.pendingRenewal;
  return {transactions,pendingRenewal,billedUnpaid:known?sumMoney(unpaid):null,billedExcess:known?state.billedExcess:null,
    dueNow,overdue:known && deadlinesKnown?sumMoney(overdue):null,
    basis:dueNow===null?"review":dueNow===0?"none_due":!state.creditSettlement && !state.awaitingRenewal && state.funding.due===dueNow
      ? "order_balance" : "different_balance"};
}
export function cycleBillView(state: CycleBilling, bill: Issued, at:Date, mayContact=false): RentalCycleBill {
  const allocations=state.allocations.get(bill.id) ?? [];
  const collected=sumMoney(allocations.filter(a=>a.kind==="payment").map(a=>a.amount));
  const refunded=sumMoney(allocations.filter(a=>a.kind==="refund").map(a=>a.amount));
  if (refunded>collected) throw cycleConflict();
  const corporateApplied=sumMoney(allocations.filter(a=>a.kind==="corporate_allocation" && !a.reversedAt).map(a=>a.amount));
  const amount=scheduledAmount(bill,state.periods), delta=sumMoney([amount,-collected,-corporateApplied,refunded]);
  const settled=delta===0 && !state.funding.unallocatedRefund && (state.review==="allocation_pending" || state.separateFees);
  // 可以提前开单。整单已经交回而该期还没开始时，保留账单与分配原件，
  // 不按日历把这笔待核余额推成逾期，也不把它并入可催收的整单到期额。
  const cutoff=state.closing && state.closing.cutoff<=at ? state.closing.cutoff : undefined;
  const termination=bill.stopped?"stopped":cutoff && cutoff<bill.endAt ? cutoff<=bill.startAt?"stopped":"cut_short" : undefined;
  const entered=!state.ending || !!cutoff && termination!=="stopped" && state.feeReviewPending===false;
  const known=(state.review===undefined || settled) && (entered || delta<=0);
  const overdue=known ? delta>0 && at>bill.dueAt : null;
  const contact=mayContact && overdue===true && state.billedExcess===0 && state.funding.due>=delta && !state.creditSettlement
    && !state.contacts.has(bill.id) && state.feeReviewPending===false && !state.awaitingRenewal;
  return {billId:bill.id,sequence:bill.sequence,issuedRevision:bill.revision,issuedAt:bill.issuedAt.toISOString(),dueAt:bill.dueAt.toISOString(),amount,
    ...(termination?{termination}:{}),
    ...(state.creditSettlement?{corporateApplied}:{}),
    ...(known && delta<0?{excess:-delta}:{}),
    issuedAmount:money(bill.amount),
    ...(contact?{contactReminderId:contactKey(state.orderId,bill)}:{}),
    allocations,collected,refunded,unpaid:known?Math.max(0,delta):null,overdue,
    collection:!known?"unknown":delta<0?"excess":delta===0?"settled":delta<amount?"partial":"unpaid"};
}
