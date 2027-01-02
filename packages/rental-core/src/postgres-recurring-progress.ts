/** 原单变更和交接只作协议履约依据。原核减不代替实际退款，账期走完也不是实物交回。 */
import { sqltag as sql } from "@prisma/client/runtime/library";
import { ConflictException } from "@nestjs/common";
import { verifyConsumedExchangeApproval } from "./postgres-approved-exchange";
import { readExchangeInspectionConsent, type ExchangeInspectionConsentRow } from "./exchange-inspection-consent-basis";
import type { ExecuteApprovedRentalExchangeRequest, RentalApprovedExchangeReceipt } from "./exchange-inspection-preparation";
import { orderChangeReceipt } from "./postgres-order-change-receipt";
import { orderHandovers } from "./postgres-waitlist-progress";
import { cycleUsage } from "./postgres-recurring-usage";
import { cycleConflict } from "./postgres-recurring-source";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { z } from "zod";
import { sumMoney } from "./money";
import { serviceCancellationAmounts } from "./service-cancellation";
import { exchangeRentAdjustment } from "./exchange-rent-adjustment";
import { exchangeRentDiff } from "./postgres-exchange-rent-diff";
import { assertExchangePricingSegments } from "./exchange-pricing-source";
import type { RentalOrderExchangeExecutionBasis } from "./contracts";
import type { RentalCycleProgress } from "./recurring-rental";
import type { WaitlistOrderProgress } from "./waitlist";
import type { CycleScope, CycleTx } from "./postgres-recurring-source";
import type { CycleBilling } from "./postgres-recurring-billing";
import type { AgreementRow } from "./postgres-recurring-rental";

type Change=RentalCycleProgress["changes"][number];
const quantity=z.number().int().positive().safe();
const money=z.number().finite().nonnegative().multipleOf(0.01);
const selection=z.object({occurrenceId:z.string().min(1),quantity});
const occurrence=selection.extend({origin:z.literal("order"),serviceId:z.string().min(1),amount:money,
  discountAllocatedAmount:money.optional(),couponAllocatedAmount:money.optional(),executionStatus:z.string()});
const serviceChange=z.object({items:z.array(selection).min(1).max(50),before:z.array(occurrence).max(50),after:z.array(occurrence).max(50),
  details:z.array(selection.extend({refundAmount:money,remainingQuantity:z.number().int().nonnegative()})).max(50)});

// 只抵原订单中单列的服务净额。用原发生项的数量和分摊规则核前后像，不把整单费用核减再分摊为租金退款。
function serviceReduction(input:unknown,facts:WaitlistOrderProgress,sequence:number,appliedAt:string,refund:number) {
  const data=serviceChange.safeParse(input).data, service=facts.originalServices;
  if (!data || !service?.evidenceComplete) return false;
  const {items,before,after,details}=data;
  if ([before,after,details,items].some(rows=>rows.length!==items.length || new Set(rows.map(r=>r.occurrenceId)).size!==items.length)) return false;
  for (const {occurrenceId,quantity} of items) {
    const prior=before.find(r=>r.occurrenceId===occurrenceId), next=after.find(r=>r.occurrenceId===occurrenceId);
    const diff=details.find(r=>r.occurrenceId===occurrenceId), actual=service.items.find(r=>r.occurrenceId===occurrenceId);
    if (!prior || !next || !diff || !actual || prior.executionStatus!=="not_started" || prior.serviceId!==next.serviceId
      || prior.serviceId!==actual.serviceId || prior.quantity!==actual.quotedQuantity || quantity>prior.quantity
      || diff.quantity!==quantity || diff.remainingQuantity!==prior.quantity-quantity) return false;
    const net=serviceCancellationAmounts(prior,quantity);
    if (net.refundAmount!==diff.refundAmount) return false;
    if (!diff.remainingQuantity) {
      if (actual.executionStatus!=="cancelled" || next.executionStatus!=="cancelled" || next.quantity!==prior.quantity) return false;
    } else if (next.quantity!==diff.remainingQuantity || next.amount!==net.remainingGross || next.executionStatus!=="not_started"
      || next.discountAllocatedAmount!==net.remainingDiscount || next.couponAllocatedAmount!==net.remainingCoupon
      || !actual.reductions.some(r=>r.sequence===sequence && r.appliedAt===appliedAt && r.quantity===quantity)) return false;
  }
  return sumMoney(details.map(r=>r.refundAmount))===refund;
}
/** 交接和周期更正必须共同追溯同一份已确认的原变更及收据。调用查询负责限定 c/r 的原租户、空间和订单。 */
export function cycleChangeReceipt(agreement:AgreementRow) {
  return sql`r.status='succeeded' AND ${orderChangeReceipt(sql`r.response`,agreement.customerId,agreement.quoteId)}`;
}
interface ExchangeSource {
  lineId:string|null; removed:string|null; replacement:string|null; returnedItem:string|null; replacementItem:string|null;
  quantity:string|null;
}
type ApprovedHistory={receipt:RentalApprovedExchangeReceipt;payloadHash:string;approvalHash:string;
  request:ExecuteApprovedRentalExchangeRequest;change:object;consent:ExchangeInspectionConsentRow};

// 企业原动作只保存执行收据，不能按普通换货的 order/change 响应读取，也不能以费用批准代替交接同意。
async function approvedHistory(tx:CycleTx,scope:CycleScope,customerId:string,orderId:string,requestHash:string,
  {request,receipt,payloadHash,approvalHash,change,consent}:ApprovedHistory) {
  if (!request || !receipt || !consent || request.confirm!==true || hash(receipt)!==payloadHash || hash(change)!==receipt.changeHash
    || receipt.state!=="applied" || receipt.retryable!==false || receipt.orderId!==orderId || receipt.workspaceId!==scope.workspaceId
    || request.approvalId!==receipt.approvalId || request.operationKey!==receipt.operationKey
    || request.preparationId!==receipt.preparationId || request.preparationHash!==receipt.preparationHash
    || request.consentId!==receipt.consentId || request.consentOperationKey!==receipt.consentOperationKey) return false;
  const {actorUserId,operationKey,coreIdempotencyKey}=receipt;
  if (requestHash!==hash({orderId,actorUserId,input:request}) || coreIdempotencyKey!=="approved-exchange:"+hash({actorUserId,operationKey})) return false;
  try {
    const acknowledged=readExchangeInspectionConsent(consent,{...scope,orderId,customerId});
    if (acknowledged.preparationHash!==receipt.preparationHash || acknowledged.expectedOrderUpdatedAt!==request.expectedOrderUpdatedAt
      || hash(acknowledged)!==receipt.consentHash) return false;
    const approval=await verifyConsumedExchangeApproval(tx,{tenantId:scope.tenantId,workspaceId:scope.workspaceId,orderId,
      actorUserId,coreIdempotencyKey,requestHash,request},approvalHash);
    return approval.applicantCustomerId===customerId;
  } catch (error) {
    if (error instanceof ConflictException) return false;
    throw error;
  }
}
type ExchangeLedger=Pick<Parameters<typeof exchangeRentAdjustment>[0],"chargeLines"|"feeReviews"> & {
  exchangeDiff:{exchange?:{executionBasis?:RentalOrderExchangeExecutionBasis}}|null;originalFees:boolean|null;
};
export interface CycleExchangePrice {
  changeId:string;appliedAt:string;recordedAt:string;requestHash:string;proofHash:string;
  endAt:string;before:number;delta:number;
}
function exchangePosting(orderId:string,row:ExchangeLedger & Pick<Change,"changeId"|"appliedAt">,
  orderLineId:string,at:Date):NonNullable<Change["exchangeAdjustment"]> {
  if (!row.originalFees || !Array.isArray(row.chargeLines) || !Array.isArray(row.feeReviews)) return {status:"unresolved"};
  const result=exchangeRentAdjustment({id:orderId,chargeLines:row.chargeLines,feeReviews:row.feeReviews},
    {id:row.changeId,orderLineId,appliedAt:row.appliedAt,diff:row.exchangeDiff});
  if (result.status!=="posted") return {status:result.status};
  const {rentalDelta,serviceDelta,totalDelta,recordedAt}=result;
  if (!(Date.parse(recordedAt)<=at.getTime())) return {status:"unresolved"};
  return {status:"posted",rentalDelta,serviceDelta,totalDelta,recordedAt};
}
// 同一行可多次换出，甚至新旧型号相同。只用变更当时的原分配和批号找两侧交接，实收另取仓库时点。
function exchangeHandover(row:ExchangeSource & Pick<Change,"changeId"|"appliedAt">, facts:WaitlistOrderProgress):Change["exchange"] {
  const {lineId,removed,replacement,returnedItem,replacementItem,changeId,appliedAt}=row;
  const quantity=Number(row.quantity);
  if (!lineId || !removed || !replacement || replacement===removed || !returnedItem || !replacementItem
    || !Number.isSafeInteger(quantity) || quantity<=0) return;
  const returned=facts.returns.filter(r=>r.batchId==="exchange:"+changeId && r.orderLineId===lineId);
  const picked=facts.pickups.filter(p=>p.batchId===changeId && p.orderLineId===lineId);
  const received=facts.warehouseReceipts.filter(r=>r.allocation?.allocationId===removed && r.allocation.orderLineId===lineId);
  if (returned.length!==1 || picked.length!==1 || received.length!==1
    || returned[0].allocationId!==removed || returned[0].sourceAllocationId!==removed || returned[0].returnedAt!==appliedAt
    || returned[0].itemGroupId!==returnedItem || returned[0].quantity!==quantity
    || picked[0].sourceAllocationId!==replacement || picked[0].pickedUpAt!==appliedAt
    || picked[0].itemGroupId!==replacementItem || picked[0].quantity!==quantity
    || received[0].itemGroupId!==returnedItem || received[0].quantity!==quantity) return;
  return {orderLineId:lineId,returnedItemGroupId:returnedItem,replacementItemGroupId:replacementItem,quantity,receivedAt:received[0].receivedAt};
}
/** 原履约已关闭时，只能补开已经进入的期次。其余保留原计划交由核对，不冲销原债权或已出账单。 */
export function cycleIssueState(state:CycleBilling,period:CycleBilling["periods"][number],at:Date) {
  if (state.issued[period.sequence-1]) return "issued";
  if (state.review==="original_changed" || state.review==="original_cancelled"
    || state.ending && (!state.closing || state.feeReviewPending!==false || state.closing.cutoff>at
      || Date.parse(period.startAt)>=state.closing.cutoff.getTime()))
    return "review";
  return Date.parse(period.issueAt)<=at.getTime() ? "due" : "scheduled";
}

/** 变更对账和交接投影共用一份订单快照。未经实际交接核对的换货，不能仅凭差额为零继续出账。 */
export async function cycleChangeFacts(tx:CycleTx,scope:CycleScope,agreement:AgreementRow,unlinked:boolean,at:Date,
  reschedules:readonly {changeId:string}[]=[]) {
  const {tenantId,workspaceId}=scope, {orderId}=agreement;
  if (!agreement.orderKey || !orderId) throw cycleConflict();
  const facts=await orderHandovers(tx,scope,agreement.customerId,orderId,agreement.orderKey,at);
  const changes:Change[]=[];
  const exchangePrices=new Map<string,CycleExchangePrice>();
  const replacements=new Map<string,{allocationId:string;category:string|null;templates:unknown}>();
  // 只扣除确实可见的未生效记录所占序号，不用行排名掩盖缺失的已生效原件。
  const appliedSequence=sql`c.sequence-(SELECT count(*)::integer FROM rental_order_changes inactive
    WHERE inactive."tenantId"=c."tenantId" AND inactive."workspaceId"=c."workspaceId" AND inactive."orderId"=c."orderId"
      AND inactive.status<>'applied' AND inactive.sequence>0 AND inactive.sequence<c.sequence)`;
  // 只有调用方已经沿协议完整原件链核过的改期，才占用此前已生效变更序号；不能按类型跳号。
  const preceding=reschedules.length ? await tx.$queryRaw<Array<{id:string;appliedSequence:number}>>(sql`
    SELECT c.id,${appliedSequence} AS "appliedSequence" FROM rental_order_changes c WHERE c."tenantId"=${tenantId} AND c."workspaceId"=${workspaceId}
      AND c."orderId"=${orderId} AND c.type='reschedule' AND c.status='applied' ORDER BY c.sequence LIMIT 367`) : [];
  if (preceding.length!==reschedules.length || preceding.some((entry,index)=>entry.id!==reschedules[index].changeId || entry.appliedSequence!==index+1))
    throw cycleConflict();
  const rows=await tx.$queryRaw<Array<Omit<Change,"type"> & ExchangeSource & ExchangeLedger & {type:Change["type"]|"resume_pickup";
    appliedSequence:number;valid:boolean;additional:string;refund:string;deposit:string;preauth:string;requestHash:string;request:object;
    service:unknown;unaffected:boolean|null;category:string|null;templates:unknown;approved:ApprovedHistory|null;
    exchangeEnd:string|null;beforeRent:number|null}>>(sql`
    SELECT c.id AS "changeId",c.sequence,${appliedSequence} AS "appliedSequence",c.type,to_char(c."appliedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "appliedAt",
      c."additionalAmount"::text AS additional,c."refundAmount"::text AS refund,
      c."depositDelta"::text AS deposit,c."preAuthDelta"::text AS preauth,
      c.request->>'orderLineId' AS "lineId",c.request->>'allocationId' AS removed,
      c."beforeSnapshot"#>>'{allocation,itemGroupId}' AS "returnedItem",c.request->>'replacementItemGroupId' AS "replacementItem",
      incoming.replacement,incoming.quantity,
      CASE WHEN e."changeId" IS NOT NULL THEN jsonb_build_object('receipt',e.payload,'payloadHash',e."payloadHash",
        'approvalHash',e."approvalHash",'request',e.request,'consent',to_jsonb(consent),'change',to_jsonb(c)||jsonb_build_object(
          'requestedAt',to_char(c."requestedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'appliedAt',to_char(c."appliedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'createdAt',to_char(c."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))) END AS approved,
      CASE WHEN c.type='post_pickup_exchange' THEN ${exchangeRentDiff(sql`c.diff`)} END AS "exchangeDiff",
      coalesce(r.response#>>'{order,effectiveEndAt}',r.response#>>'{order,endAt}') AS "exchangeEnd",
      CASE WHEN c.type='post_pickup_exchange' AND c.diff->'addedServices'='[]'::jsonb AND c.diff->'cancelledServices'='[]'::jsonb
        AND c."afterSnapshot"->'finalPayableAmount'=r.response#>'{order,finalPayableAmount}'
        AND c."afterSnapshot"->'adjustmentAmount'=r.response#>'{order,adjustmentAmount}'
        AND c."beforeSnapshot"->'updatedAt'=c.request->'expectedUpdatedAt'
        AND c."afterSnapshot"->>'updatedAt'=to_char(c."appliedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        AND jsonb_typeof(c."beforeSnapshot"->'finalPayableAmount')='number'
        AND jsonb_typeof(c."beforeSnapshot"->'adjustmentAmount')='number'
        THEN CASE WHEN c."afterSnapshot"->'finalPayableAmount'=to_jsonb((c."beforeSnapshot"->>'finalPayableAmount')::numeric+c."additionalAmount")
          AND c."afterSnapshot"->'adjustmentAmount'=to_jsonb((c."beforeSnapshot"->>'adjustmentAmount')::numeric+c."additionalAmount")
          THEN c."beforeSnapshot"->'finalPayableAmount' END END AS "beforeRent",
      price.lines AS "chargeLines",price.reviews AS "feeReviews",
      CASE WHEN c.type='post_pickup_exchange' THEN
        c.diff->'additionalAmount'=to_jsonb(c."additionalAmount") AND c.diff->'refundAmount'=to_jsonb(c."refundAmount")
        AND c.diff->'differenceAmount'=to_jsonb(c."additionalAmount"-c."refundAmount")
        AND r.response#>>'{order,currency}'=${agreement.plan.currency} AND
        CASE WHEN c."refundAmount"=0 THEN price.lines=price.saved AND price.reviews='[]'::jsonb
        ELSE price.saved='[]'::jsonb AND jsonb_array_length(price.reviews)=1 AND jsonb_array_length(price.pending)=1
          AND price.pending#>>'{0,status}'='pending' AND (price.pending->0)-'status'=
            (price.reviews->0)-ARRAY['status','reviewedBy','reviewedAt','reason','decidedAmount']
          AND CASE WHEN price.reviews#>>'{0,status}'='pending' THEN price.pending=price.reviews
            ELSE EXISTS (SELECT 1 FROM rental_order_idempotency_records p WHERE p."tenantId"=c."tenantId"
              AND p."workspaceId"=c."workspaceId" AND p."orderId"=c."orderId" AND p.action='order.fee-review'
              AND p.status='succeeded' AND p.response->>'id'=c."orderId" AND p.response->>'tenantId'=c."tenantId"
              AND p.response->>'customerId'=${agreement.customerId} AND p.response->>'quoteId'=${agreement.quoteId}
              AND p.response->>'updatedAt'=price.reviews#>>'{0,reviewedAt}'
              AND jsonb_path_query_array(p.response->'feeReviews',paths.review,paths.vars)=price.reviews
              AND jsonb_path_query_array(p.response->'chargeLines',paths.charge,paths.vars)=price.lines) END END
      END AS "originalFees",
      c.diff#>>'{exchange,executionBasis,categoryCode}' AS category,
      CASE WHEN c.type='post_pickup_exchange' THEN c.diff#>'{exchange,executionBasis,inspectionTemplateSnapshots}' END AS templates,
      r."requestHash",CASE WHEN c.type='post_pickup_exchange' THEN c.request END AS request,
      CASE WHEN c.type='service_cancel' AND c.diff->>'scope'='services' AND c."additionalAmount"=0
        AND c."depositDelta"=0 AND c."preAuthDelta"=0 AND c.diff->'differenceAmount'=to_jsonb(-c."refundAmount")
        AND c."beforeSnapshot"->'finalPayableAmount'=to_jsonb(${agreement.plan.payable}::numeric)
        AND c."afterSnapshot"->'finalPayableAmount'=to_jsonb(${agreement.plan.payable}::numeric-c."refundAmount")
        AND c."beforeSnapshot"->'adjustmentAmount'='0'::jsonb AND c."afterSnapshot"->'adjustmentAmount'=to_jsonb(-c."refundAmount")
        AND r.response#>'{order,finalPayableAmount}'=c."afterSnapshot"->'finalPayableAmount' AND r.response#>>'{order,currency}'=${agreement.plan.currency}
        AND fees.lines=fees.saved AND CASE WHEN c."refundAmount"=0 THEN fees.saved='[]'::jsonb ELSE
          jsonb_array_length(fees.saved)=1 AND fees.saved#>>'{0,type}'='order_change' AND fees.saved#>'{0,amount}'=to_jsonb(-c."refundAmount") END
        THEN jsonb_build_object('items',c.request->'serviceItems','details',c.diff->'services',
          'before',c."beforeSnapshot"->'serviceSnapshots','after',c."afterSnapshot"->'serviceSnapshots') END AS service,
      CASE WHEN c.type='resume_pickup' THEN c.request->>'type'=c.type AND c.request->'customerConfirmed'='true'::jsonb
        AND c."idempotencyKey"='resume_pickup:'||c."orderId"||':'||c.sequence::text AND c."requestedAt"=c."appliedAt"
        AND c."beforeSnapshot"->>'status'='pickup_overdue' AND c."beforeSnapshot"->'updatedAt'=c.request->'expectedUpdatedAt'
        AND c."afterSnapshot"->>'status'='ready_for_pickup' AND c.diff#>>'{status,from}'='pickup_overdue'
        AND c.diff#>>'{status,to}'='ready_for_pickup' AND c."afterSnapshot"->>'updatedAt'=to_char(c."appliedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        AND r.status='succeeded' AND r.response->>'id'=c."orderId" AND r.response->>'tenantId'=c."tenantId"
        AND r.response->>'customerId'=${agreement.customerId} AND r.response->>'quoteId'=${agreement.quoteId}
        AND r.response->>'status'='ready_for_pickup' AND c."additionalAmount"=0 AND c."refundAmount"=0 AND c."depositDelta"=0 AND c."preAuthDelta"=0
      WHEN e."changeId" IS NOT NULL THEN ${!!agreement.plan.enterprisePayer} AND c.request->'customerConfirmed'='true'::jsonb
        AND c.request->>'type'=c.type AND c."appliedAt">=c."requestedAt" AND r.status='succeeded' AND r.response=e.payload
        AND r."requestHash"=e."requestHash" AND e.payload->>'requestHash'=e."requestHash" AND e.payload->>'changeId'=c.id
        AND e.payload->>'coreIdempotencyKey'=c."idempotencyKey" AND e.payload->>'operationKey'=e."operationKey"
        AND e.payload->>'actorUserId'=e."actorUserId" AND e.payload->>'approvalId'=e."approvalId"
        AND e.payload->>'consentId'=e."consentId" AND e.payload->>'preparationId'=e."preparationId"
        AND e.payload->>'appliedAt'=to_char(c."appliedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ELSE ${cycleChangeReceipt(agreement)} END AS valid,
      c.type='post_pickup_exchange' AND c.diff->'differenceAmount'='0'::jsonb
        AND c.diff->'addedServices'='[]'::jsonb AND c.diff->'cancelledServices'='[]'::jsonb
        AND c."beforeSnapshot"->'finalPayableAmount'=c."afterSnapshot"->'finalPayableAmount'
        AND c."beforeSnapshot"->'adjustmentAmount'=c."afterSnapshot"->'adjustmentAmount'
        AND c."afterSnapshot"->'finalPayableAmount'=r.response#>'{order,finalPayableAmount}'
        AND r.response#>>'{order,currency}'=${agreement.plan.currency} AS unaffected
    FROM rental_order_changes c LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=c."tenantId" AND r."workspaceId"=c."workspaceId"
      AND r."orderId"=c."orderId" AND CASE WHEN c.type='resume_pickup' THEN r.action='order.resume_pickup'
        AND r.response->>'updatedAt'=c."afterSnapshot"->>'updatedAt'
        ELSE r."idempotencyKey"=c."idempotencyKey" AND r.action=CASE WHEN c.type='post_pickup_exchange'
          THEN 'order.change.post-pickup-exchange' ELSE 'order.change.partial-cancel' END END
    LEFT JOIN rental_approved_exchange_executions e ON c.type='post_pickup_exchange' AND e."tenantId"=c."tenantId"
      AND e."workspaceId"=c."workspaceId" AND e."orderId"=c."orderId" AND e."changeId"=c.id
    LEFT JOIN rental_exchange_inspection_consents consent ON consent."tenantId"=e."tenantId" AND consent."workspaceId"=e."workspaceId"
      AND consent."orderId"=e."orderId" AND consent.id=e."consentId" AND consent."customerId"=${agreement.customerId}
      AND consent."preparationId"=e."preparationId" AND consent."operationKey"=e.payload->>'consentOperationKey'
    LEFT JOIN LATERAL (SELECT '$[*] ? (@.type == "early_return_refund" && @.sourceId == $change)'::jsonpath AS review,
        '$[*] ? (@.code == $increase || @.code == $decrease)'::jsonpath AS charge,
        jsonb_build_object('change',c.id,'increase','exchange:'||c.id,'decrease','early_return_refund:'||c."orderId"||':'||c.id) AS vars
      ) paths ON c.type='post_pickup_exchange'
    LEFT JOIN LATERAL (SELECT
        jsonb_path_query_array(o."chargeLines",paths.charge,paths.vars) AS lines,
        jsonb_path_query_array(r.response#>'{order,chargeLines}',paths.charge,paths.vars) AS saved,
        jsonb_path_query_array(COALESCE(o."feeReviews",'[]'::jsonb),paths.review,paths.vars) AS reviews,
        jsonb_path_query_array(COALESCE(r.response#>'{order,feeReviews}','[]'::jsonb),paths.review,paths.vars) AS pending
      FROM rental_orders o WHERE o."tenantId"=c."tenantId" AND o."workspaceId"=c."workspaceId" AND o.id=c."orderId"
        AND o."customerId"=${agreement.customerId} AND o."quoteId"=${agreement.quoteId} AND o.currency=${agreement.plan.currency}
        AND jsonb_typeof(o."chargeLines")='array' AND jsonb_typeof(r.response#>'{order,chargeLines}')='array'
        AND COALESCE(jsonb_typeof(o."feeReviews"),'null') IN ('array','null')
        AND COALESCE(jsonb_typeof(r.response#>'{order,feeReviews}'),'null') IN ('array','null')) price ON c.type='post_pickup_exchange'
    LEFT JOIN LATERAL (SELECT
      jsonb_path_query_array(o."chargeLines",'$[*] ? (@.code == $key)',jsonb_build_object('key','order-change:'||c.sequence::text)) AS lines,
      jsonb_path_query_array(r.response#>'{order,chargeLines}','$[*] ? (@.code == $key)',jsonb_build_object('key','order-change:'||c.sequence::text)) AS saved
      FROM rental_orders o WHERE o."tenantId"=c."tenantId" AND o."workspaceId"=c."workspaceId" AND o.id=c."orderId"
        AND jsonb_typeof(o."chargeLines")='array' AND jsonb_typeof(r.response#>'{order,chargeLines}')='array') fees ON c.type='service_cancel'
    LEFT JOIN LATERAL (
      SELECT min(part->>'id') AS replacement,min(part->>'quantity') AS quantity
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(c."afterSnapshot"->'allocations')='array'
        THEN c."afterSnapshot"->'allocations' ELSE '[]'::jsonb END) part
      WHERE c.type='post_pickup_exchange' AND part#>>'{metadata,pickupReceipt,basis}'='exchange'
        AND part#>>'{metadata,pickupReceipt,batchId}'=c.id AND part#>>'{metadata,pickupReceipt,sourceAllocationId}'=part->>'id'
        AND part->>'orderId'=c."orderId" AND part->>'status'='picked_up'
        AND part->>'orderLineId'=c.request->>'orderLineId' AND part->>'itemGroupId'=c.request->>'replacementItemGroupId'
        AND c."beforeSnapshot"#>>'{allocation,orderId}'=c."orderId" AND c."beforeSnapshot"#>>'{allocation,status}'='picked_up'
        AND c."beforeSnapshot"#>>'{allocation,id}'=c.request->>'allocationId'
        AND c."beforeSnapshot"#>>'{allocation,orderLineId}'=c.request->>'orderLineId'
        AND part->'quantity'=c."beforeSnapshot"#>'{allocation,quantity}' AND jsonb_typeof(part->'quantity')='number'
      HAVING count(*)=1
    ) incoming ON true
    WHERE c."tenantId"=${tenantId} AND c."workspaceId"=${workspaceId} AND c."orderId"=${orderId}
      AND c.status='applied' AND c.type<>'reschedule' ORDER BY c.sequence LIMIT 51`);
  let changesComplete=!unlinked && rows.length<=50;
  const resumedAt:string[]=[], neutral=new Set<string>();
  let serviceCredit=0;
  for (const row of rows.slice(0,50)) {
    const {changeId,sequence,type,appliedAt}=row;
    if (!row.valid || row.appliedSequence!==preceding.length+changes.length+resumedAt.length+1
      || !["partial_line_cancel","service_cancel","post_pickup_exchange","resume_pickup"].includes(type)
      || !agreement.confirmedAt || !(Date.parse(appliedAt)>=agreement.confirmedAt.getTime() && Date.parse(appliedAt)<=at.getTime())) {
      changesComplete=false; continue;
    }
    if (type==="resume_pickup") { resumedAt.push(appliedAt); continue; }
    if (row.approved && !await approvedHistory(tx,scope,agreement.customerId,orderId,row.requestHash,row.approved)) {
      changesComplete=false; continue;
    }
    const amounts={additional:Number(row.additional),refund:Number(row.refund),depositDelta:Number(row.deposit),preauthorizationDelta:Number(row.preauth)};
    if (!Object.values(amounts).every(Number.isFinite) || amounts.additional<0 || amounts.refund<0) { changesComplete=false;continue; }
    const exchange=type==="post_pickup_exchange" ? exchangeHandover(row,facts) : undefined;
    if (type==="post_pickup_exchange" && (!exchange || !row.approved && row.requestHash!==hash({orderId,...row.request}))) changesComplete=false;
    const exchangeAdjustment=exchange ? exchangePosting(orderId,row,exchange.orderLineId,at) : undefined;
    const price=row.exchangeDiff?.exchange?.executionBasis?.linePricing;
    if (exchange && !row.approved && price && row.exchangeEnd && row.beforeRent!==null && money.safeParse(row.beforeRent).success
      && exchangeAdjustment?.status==="posted" && exchangeAdjustment.serviceDelta===0 && exchangeAdjustment.rentalDelta!==0
      && row.requestHash===hash({orderId,...row.request})) {
      // 只承接原价段已经证实的差额。变更办理、费用核准和归入账期分别保留时点，不重新选择价格版本。
      try {
        assertExchangePricingSegments(price.previousSegments,exchange.orderLineId,exchange.quantity,agreement.plan.startAt,row.exchangeEnd,price.originalAmount);
        assertExchangePricingSegments(price.segments,exchange.orderLineId,exchange.quantity,agreement.plan.startAt,row.exchangeEnd,price.replacementAmount);
        exchangePrices.set(changeId,{changeId,appliedAt,recordedAt:exchangeAdjustment.recordedAt,requestHash:row.requestHash,
          proofHash:hash([row.exchangeDiff,row.chargeLines,row.feeReviews,exchange]),endAt:row.exchangeEnd,
          before:row.beforeRent,delta:exchangeAdjustment.rentalDelta});
      } catch (error) {
        if (!(error instanceof ConflictException)) throw error;
      }
    }
    if (exchange && row.unaffected && amounts.additional===0 && amounts.refund===0 && exchangeAdjustment?.status==="posted"
      && exchangeAdjustment.rentalDelta===0 && exchangeAdjustment.serviceDelta===0) neutral.add(changeId);
    if (type==="service_cancel" && serviceReduction(row.service,facts,sequence,appliedAt,amounts.refund)) {
      serviceCredit=sumMoney([serviceCredit,amounts.refund]);
      if (agreement.plan.pricingBasis && serviceCredit<=agreement.plan.pricingBasis.nonRentPayable) neutral.add(changeId);
    }
    if (exchange && row.replacement) replacements.set(changeId,{allocationId:row.replacement,category:row.category,templates:row.templates});
    changes.push({changeId,sequence,type,appliedAt,amounts,...(exchange?{exchange,exchangeAdjustment}:{})});
  }
  return {facts,changes,changesComplete,replacements,resumedAt,neutral,serviceCredit,exchangePrices};
}

/** 只有可核的状态恢复、已登记更正、服务核减或不改变租金的换货才沿用原分期。 */
export function keepsCycleRent(source:Awaited<ReturnType<typeof cycleChangeFacts>>,correctedIds:readonly string[]=[]) {
  return source.changesComplete && (source.resumedAt.length>0 || source.changes.length>0)
    && source.changes.every(c=>c.type==="partial_line_cancel" ? correctedIds.includes(c.changeId)
      : (c.type==="service_cancel" || source.facts.evidenceComplete) && (source.neutral.has(c.changeId)
        || correctedIds.includes(c.changeId) && source.exchangePrices.has(c.changeId)));
}

/** 按原领取拆出每份实物的一段。换货两侧沿各自领取和换出回执，数量拆分沿原分配找回；
 * 只标实际相交的首末账期，跨期不重复实物数量，也不将占用时长折算成租金。 */
function possession(source:Awaited<ReturnType<typeof cycleChangeFacts>>,state:CycleBilling,now:string) {
  const {facts,changesComplete,changes}=source;
  if (!facts.evidenceComplete || !changesComplete) return;
  const returned=new Map(facts.returns.map(item=>[item.allocationId,item]));
  const exchanges=new Set(changes.filter(c=>c.exchange).map(c=>"exchange:"+c.changeId));
  const picked=new Map(facts.pickups.map(item=>[item.sourceAllocationId,item]));
  if (picked.size!==facts.pickups.length || returned.size!==facts.returns.length) return;
  const left=new Map(facts.pickups.map(item=>[item.sourceAllocationId,item.quantity]));
  const spans:NonNullable<RentalCycleProgress["possession"]>=[];
  const add=(sourceId:string,quantity:number,outcome:typeof spans[number]["outcome"],until?:string,receivedAt?:string)=>{
    const p=picked.get(sourceId), remaining=left.get(sourceId);
    if (!p?.itemGroupId || remaining===undefined || quantity>remaining || quantity<=0 || p.pickedUpAt>now
      || outcome!=="in_use" && (!until || until<p.pickedUpAt || until>now || !receivedAt || receivedAt<p.pickedUpAt || receivedAt>now)) return false;
    left.set(sourceId,remaining-quantity);
    const end=until ?? now;
    const covered=end>p.pickedUpAt ? state.periods.filter(t=>t.startAt<end && t.endAt>p.pickedUpAt) : [];
    spans.push({orderLineId:p.orderLineId,itemGroupId:p.itemGroupId,quantity,from:p.pickedUpAt,outcome,until,receivedAt,
      firstPeriod:covered[0]?.sequence,lastPeriod:covered.at(-1)?.sequence});
    return true;
  };
  for (const receipt of facts.warehouseReceipts) {
    const id=receipt.allocation?.allocationId;
    if (!id) return;
    const part=returned.get(id);
    if (part) {
      returned.delete(id);
      if (!add(part.sourceAllocationId,part.quantity,exchanges.has(part.batchId)?"exchanged":"partial_return",part.returnedAt,receipt.receivedAt)) return;
    } else if (!add(id,receipt.quantity,"return_recorded",state.closing?.returnRecordedAt?.toISOString(),receipt.receivedAt)) return;
  }
  if (returned.size) return;
  for (const [id,p] of picked) {
    if (p.pendingReturnQuantity===undefined || p.pendingReturnQuantity!==left.get(id)) return;
    if (p.pendingReturnQuantity && (state.ending || !add(id,p.pendingReturnQuantity,"in_use"))) return;
  }
  return spans.sort((a,b)=>a.from.localeCompare(b.from));
}

/** 只投影获权范围，不外传请求、内部操作键和检查原文。 */
export async function cycleProgress(tx:CycleTx,scope:CycleScope,agreement:AgreementRow,state:CycleBilling,
  at:Date,financial:boolean):Promise<RentalCycleProgress> {
  agreement={...agreement,plan:state.effectivePlan};
  const source=state.changeFacts ?? await cycleChangeFacts(tx,scope,agreement,state.unlinkedChange,at,state.reschedules);
  const {facts,changesComplete,replacements,resumedAt}=source;
  const changes=financial?source.changes:source.changes.map(({amounts,exchangeAdjustment,...change})=>change);
  const now=at.toISOString();
  const cutoff=state.closing && state.closing.cutoff<=at ? state.closing.cutoff.toISOString() : undefined;
  // 只用本次已核实的生效续约映射。失效申请可能与后来生效的申请有相同的期号和区间。
  const planned=new Map<number,{amount:number;extensionId?:string}>();
  for (const p of agreement.plan.periods) planned.set(p.sequence,{amount:p.amount});
  for (const r of state.renewals) if (r.status==="effective") {
    for (const p of r.periods) planned.set(p.sequence,{amount:p.amount,extensionId:r.extensionId});
  }
  return {effectiveStartAt:state.effectivePlan.startAt,effectiveEndAt:state.endAt,changes,changesComplete,originalServices:facts.originalServices,
    possession:possession(source,state,now),
    ...(resumedAt.length ? {pickupResumedAt:resumedAt} : {}),
    orderRenewalPending:state.awaitingRenewal && !state.pendingApplication,
    usage:await cycleUsage(tx,scope,agreement,facts,state.periods,replacements,changesComplete),
    periods:state.periods.map(period=>{
    const {sequence,startAt,endAt}=period;
    const bill=state.issued[sequence-1], original=planned.get(sequence);
    if (!original) throw cycleConflict();
    return {sequence,startAt,endAt,phase:now<startAt?"future":now<endAt?"current":"elapsed",
      ...(original.extensionId?{extensionId:original.extensionId}:{}),
      ...(financial?{plannedAmount:original.amount,scheduledAmount:period.amount}:{}),
      termination:cutoff && cutoff<endAt ? cutoff<=startAt?"stopped":"cut_short" : undefined,
      issue:cycleIssueState(state,period,at),...(bill?{billId:bill.id}:{})};
  }),handovers:{evidenceComplete:facts.evidenceComplete,
    consumptions:facts.consumptions?.map(({orderLineId,itemGroupId,quantity})=>({orderLineId,itemGroupId,quantity})),
    pickups:facts.pickups.map(({orderLineId,itemGroupId,quantity,pendingReturnQuantity,pickedUpAt})=>
      ({orderLineId,itemGroupId,quantity,pickedUpAt,...(changesComplete && pendingReturnQuantity!==undefined?{pendingReturnQuantity}:{})})),
    returns:facts.returns.map(({orderLineId,itemGroupId,quantity,returnedAt})=>({orderLineId,itemGroupId,quantity,returnedAt})),
    warehouseReceipts:facts.warehouseReceipts.map(({itemGroupId,quantity,receivedAt})=>({itemGroupId,quantity,receivedAt}))}};
}
