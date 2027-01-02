import { ConflictException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalOrder, RentalOrderChange, RentalOrderFeeReviewPricingBasis, RentalOrderReschedulePricingBasis, RentalQuoteSnapshotV1 } from "./contracts";
import { requestFingerprint } from "./postgres-idempotency";
import { roundMoney, sumMoney } from "./money";
import { quoteRentalLineSource } from "./quote-line-source";
import { rentalQuoteSnapshot } from "./postgres-quote-snapshot";
import { checkCycleDraft, cycleOrderBound, type CycleDraftRow } from "./postgres-recurring-rental";
import { readCycleReschedules } from "./postgres-recurring-reschedule";
import { frozenCycleQuote, type CycleScope, type CycleTx } from "./postgres-recurring-source";

export type PricingOrder=Pick<RentalOrder,"id"|"quoteId"|"startAt"|"endAt"> & Partial<Pick<RentalOrder,
  "tenantId"|"currency"|"lines"|"chargeLines"|"rentalAmount"|"payableAmount"|"adjustmentAmount"|"finalPayableAmount">>;
export type OriginalOrderPricing<T extends PricingOrder>={order:T;quote:RentalQuoteSnapshotV1;basis?:RentalOrderReschedulePricingBasis};
const conflict=()=>new ConflictException("改期计价原件、原应收账或当前订单不一致，请重新读取原动作，不能回用最初排期猜算");

/** 仅供计价：返回视图的 quoteId/endAt 绑定已验证最新报价，原号留在 basis.originalQuoteId；
 * 原订单 quoteId/endAt、真实费用行和资金事实均不回写。
 * 提交调用方须先锁订单并沿用本事务；此处不反向取得周期协议锁。 */
export async function originalOrderPricing<T extends PricingOrder>(tx:Pick<CycleTx,"$queryRaw">,scope:CycleScope,
  order:T,initial?:RentalQuoteSnapshotV1):Promise<OriginalOrderPricing<T>> {
  const {tenantId,workspaceId}=scope;
  if (order.tenantId && order.tenantId!==tenantId) throw conflict();
  const cache=new Map<string,RentalQuoteSnapshotV1>();
  if(initial) cache.set(initial.id,initial);
  const findQuote=async(id:string)=>{
    if(cache.has(id))return cache.get(id)!;
    const [raw]=await tx.$queryRaw<Prisma.RentalQuoteGetPayload<object>[]>(sql`SELECT * FROM rental_quotes
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${id}`);
    if(!raw)return undefined;
    const quote=rentalQuoteSnapshot(raw);cache.set(id,quote);return quote;
  };
  const first=await findQuote(order.quoteId);
  if(!first || first.tenantId!==tenantId)throw conflict();
  const [presence]=await tx.$queryRaw<{changed:boolean}[]>(sql`SELECT
    EXISTS(SELECT 1 FROM rental_order_changes WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
      AND "orderId"=${order.id} AND type='reschedule' AND status='applied') OR
    EXISTS(SELECT 1 FROM rental_order_idempotency_records WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
      AND "orderId"=${order.id} AND action='order.change.reschedule' AND status='succeeded'
      AND response#>>'{change,status}' IS DISTINCT FROM 'rejected') OR
    EXISTS(SELECT 1 FROM rental_cycle_agreements a JOIN rental_cycle_revisions v ON v."tenantId"=a."tenantId"
      AND v."workspaceId"=a."workspaceId" AND v."agreementId"=a.id AND v.action='reschedule'
      WHERE a."tenantId"=${tenantId} AND a."workspaceId"=${workspaceId} AND a."orderId"=${order.id}) AS changed`);
  if(!presence)throw conflict();
  if(!presence.changed)return {order,quote:first};
  const rows=await tx.$queryRaw<CycleDraftRow[]>(sql`SELECT a.*,v.audience AS "draftAudience",v."operationKey" AS "draftKey",
    v."requestHash" AS "draftHash",r.response AS "draftReceipt",
    v.action='draft' AND v.audience IN ('operator','staff') AND v."actorId"=a."createdBy"
      AND v."occurredAt"=a."createdAt" AND v.evidence->'plan'=a.plan AND v.evidence->>'quoteHash'=a."quoteHash"
      AND v.evidence->'receipt'=r.response AND v."requestHash"=r."requestHash" AS "draftValid"
    FROM rental_cycle_agreements a
    LEFT JOIN rental_cycle_revisions v ON v."tenantId"=a."tenantId" AND v."workspaceId"=a."workspaceId"
      AND v."agreementId"=a.id AND v.revision=1
    LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=a."tenantId" AND r."workspaceId"=a."workspaceId"
      AND r."idempotencyKey"=v."operationKey" AND r.action='recurring.agreement' AND r.status='succeeded' AND r."orderId" IS NULL
    WHERE a."tenantId"=${tenantId} AND a."workspaceId"=${workspaceId} AND a."orderId"=${order.id} LIMIT 2`);
  if(rows.length!==1)throw conflict();
  const row=rows[0];checkCycleDraft(scope,row);
  if(row.quoteId!==order.quoteId || !(await cycleOrderBound(tx,scope,row)))throw conflict();
  frozenCycleQuote(scope,row.plan.terms,first,row.plan);
  const state=await readCycleReschedules(tx,scope,row,findQuote),latest=state.reschedules.at(-1);
  if(!latest)throw conflict();
  const quote=await findQuote(latest.quoteId);
  if(!quote || quote.request.startAt!==order.startAt || row.plan.endAt!==order.endAt
    || quote.payableAmount!==state.payable || quote.request.endAt!==state.plan.endAt)throw conflict();
  const [stored]=await tx.$queryRaw<{quoteId:string;startAt:Date;endAt:Date;currency:string;chargeLines:RentalOrder["chargeLines"];
    payableAmount:Prisma.Decimal;adjustmentAmount:Prisma.Decimal;finalPayableAmount:Prisma.Decimal}[]>(sql`SELECT "quoteId","startAt","endAt",
      currency,"chargeLines","payableAmount","adjustmentAmount","finalPayableAmount" FROM rental_orders
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${order.id}`);
  if(!stored || stored.quoteId!==order.quoteId || stored.startAt.toISOString()!==order.startAt || stored.endAt.toISOString()!==order.endAt
    || stored.currency!==quote.currency || Number(stored.payableAmount)!==first.payableAmount || !Array.isArray(stored.chargeLines))throw conflict();
  for(const key of ["payableAmount","adjustmentAmount","finalPayableAmount"] as const)
    if(order[key]!==undefined && order[key]!==Number(stored[key]))throw conflict();
  if(order.chargeLines && requestFingerprint(order.chargeLines)!==requestFingerprint(stored.chargeLines))throw conflict();
  if(stored.chargeLines.some(line=>!line || typeof line.code!=="string" || !line.code || !Number.isFinite(line.amount))
    || ![stored.payableAmount,stored.adjustmentAmount,stored.finalPayableAmount].every(value=>Number.isFinite(Number(value)))
    || Number(stored.finalPayableAmount)<0
    || sumMoney([Number(stored.payableAmount),Number(stored.adjustmentAmount)])!==Number(stored.finalPayableAmount)
    || sumMoney(stored.chargeLines.filter(line=>!["deposit","preauthorization"].includes(line.type)).map(line=>line.amount))!==Number(stored.finalPayableAmount))
    throw conflict();
  // 建单仅给原租金费用补稳定行 ID；除此之外，最初费用前缀必须仍与原报价逐字同源。
  const originalCharges=(lines:RentalOrder["chargeLines"])=>lines.map(({originalOrderLineId:_id,...line})=>line);
  if(requestFingerprint(originalCharges(stored.chargeLines.slice(0,first.chargeLines.length)))!==requestFingerprint(originalCharges(first.chargeLines)))
    throw conflict();
  const changes=state.reschedules,expected=changes.filter(change=>change.differenceAmount!==0);
  const charges=stored.chargeLines.filter(line=>line.code.startsWith("order-change:reschedule:"));
  if(charges.length!==expected.length || expected.some(change=>{
    const lines=charges.filter(line=>line.code===`order-change:reschedule:${change.changeId}`);
    return lines.length!==1 || lines[0].type!=="order_change" || lines[0].amount!==change.differenceAmount;
  }))throw conflict();
  const delta=sumMoney(changes.map(change=>change.differenceAmount));
  if(delta!==roundMoney(quote.payableAmount-first.payableAmount))throw conflict();
  const basis:RentalOrderReschedulePricingBasis={version:1,agreementId:row.id,originalQuoteId:row.quoteId,quoteId:quote.id,
    appliedRevision:latest.appliedRevision,planHash:state.plan.planHash,sourceHash:latest.sourceHash,changeIds:changes.map(change=>change.changeId)};
  const exchanged=await tx.$queryRaw<{lineId:string|null}[]>(sql`SELECT diff#>>'{exchange,orderLineId}' AS "lineId"
    FROM rental_order_changes WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "orderId"=${order.id}
      AND type='post_pickup_exchange' AND status='applied'`);
  if(exchanged.some(change=>!change.lineId))throw conflict();
  const lines=order.lines?.map(line=>{
    if(exchanged.some(change=>change.lineId===line.id))return line;
    const indices=quote.request.lines.flatMap((request,index)=>request.itemGroupId===line.itemGroupId
      && request.pricingGroupId===line.pricingGroupId && request.quantity===line.quantity ? [index] : []);
    if(indices.length!==1 || order.lines!.filter(other=>other.itemGroupId===line.itemGroupId
      && other.pricingGroupId===line.pricingGroupId && other.quantity===line.quantity).length!==1)throw conflict();
    const amount=quoteRentalLineSource(quote,indices[0]).charge.amount;
    return {...line,amount,unitPrice:amount/line.quantity};
  });
  return {quote,basis,order:{...order,quoteId:quote.id,endAt:quote.request.endAt,rentalAmount:quote.rentalAmount,payableAmount:quote.payableAmount,
    adjustmentAmount:roundMoney(Number(stored.adjustmentAmount)-delta),finalPayableAmount:Number(stored.finalPayableAmount),
    chargeLines:stored.chargeLines,...(lines?{lines}:{})}};
}

/** 仅从计价输入移除已逐件证明的改期；原变更列表与审计响应不删减。 */
export function originalPricingChanges(changes:RentalOrderChange[],basis?:RentalOrderReschedulePricingBasis) {
  return basis ? changes.filter(change=>!basis.changeIds.includes(change.id)) : changes;
}
export function assertOriginalPricingBasis(actual:RentalOrderReschedulePricingBasis|undefined,expected:RentalOrderReschedulePricingBasis|undefined) {
  if(requestFingerprint(actual??null)!==requestFingerprint(expected??null))throw conflict();
}

/** 只冻结已核原报价/改期链，不计算或改写待审建议额、上限及历史费用。 */
export function feeReviewPricingBasis(pricing:OriginalOrderPricing<PricingOrder>,
  creationReceipt:RentalOrderFeeReviewPricingBasis["creationReceipt"]):RentalOrderFeeReviewPricingBasis {
  return {version:1,orderId:pricing.order.id,originalQuoteId:pricing.basis?.originalQuoteId??pricing.order.quoteId,
    quoteId:pricing.quote.id,quoteHash:requestFingerprint(pricing.quote),
    ...(pricing.basis?{reschedulePricingBasis:structuredClone(pricing.basis)}:{}),
    creationReceipt:{action:creationReceipt.action,idempotencyKey:creationReceipt.idempotencyKey,requestHash:creationReceipt.requestHash}};
}
