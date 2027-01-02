/** 本人通知与经办交回复核。只追加原协议原件，归还、费用裁定、退款、企业核销继续由原交易办理。 */
import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { roundMoney, sumMoney } from "./money";
import { confirmedCorporateSettlement, hasOriginalCreditEntry } from "./corporate-settlement-basis";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { cycleClock, cycleConflict, type CycleTx } from "./postgres-recurring-source";
import { cycleBilling, cycleBillView, cycleCloseout, cycleSettlement } from "./postgres-recurring-billing";
import { cycleProgress } from "./postgres-recurring-progress";
import { cycleTerminations, cycleTerminationHash } from "./postgres-recurring-termination";
import { CycleAccess, cycleAllowed, cyclePermit, type CycleActor } from "./recurring-rental-access";
import { CycleStore, cycleRejected, type AgreementRow } from "./postgres-recurring-rental";
import { CYCLE_MANAGE, type RentalCycleReceipt } from "./recurring-rental";
import type { RentalCycleTerminationNoticeInput, RentalCycleTerminationWithdrawInput,
  RentalCycleTerminationRecordInput, RentalCycleTerminationQuery, RentalCycleTerminationReview,
  RentalCycleEnterpriseDebt } from "./recurring-rental-termination";

type Request = {action:"termination_notice";input:RentalCycleTerminationNoticeInput}
  | {action:"termination_withdraw";input:RentalCycleTerminationWithdrawInput}
  | {action:"termination_record";input:RentalCycleTerminationRecordInput};
const charges=z.array(z.object({code:z.string().min(1),type:z.string().min(1),
  amount:z.number().finite().refine(n=>Math.abs(n)<=9999999999.99 && roundMoney(n)===n),
  recordedAt:z.string().datetime({offset:true}).optional()}).strip()).min(1);
export function permitCycleTerminationRecord(actor:CycleActor) {
  cyclePermit(actor,CYCLE_MANAGE);
  if (!cycleAllowed(actor,"rental-os:finance:view")) throw new ForbiddenException("终止复核须具备原单财务读权");
}
export class CycleTerminationApplication {
  constructor(private readonly access:CycleAccess,private readonly store:CycleStore) {}
  private personal(actor:CycleActor) {
    if (!actor.client) throw new ForbiddenException("终止通知及撤回须由原客户本人办理");
  }
  private async order(tx:CycleTx,actor:CycleActor,row:AgreementRow) {
    if (row.status!=="active" || !row.orderId || !await this.store.orderBound(tx,actor,row)) throw cycleConflict();
    const [locked]=await tx.$queryRaw<Array<{id:string}>>(sql`SELECT id FROM rental_orders
      WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId}
        AND id=${row.orderId} AND "customerId"=${row.customerId} FOR UPDATE`);
    if (!locked) throw cycleConflict();
    return this.access.order(tx,actor,row.orderId,row.customerId);
  }
  private async enterpriseDebt(tx:CycleTx,actor:CycleActor,row:AgreementRow,
    order:Awaited<ReturnType<CycleAccess["order"]>>,
    state:Awaited<ReturnType<typeof cycleBilling>>):Promise<RentalCycleEnterpriseDebt> {
    if (!row.plan.enterprisePayer) return {status:"not_applicable"};
    const settlement=confirmedCorporateSettlement(order);
    if (!settlement) return {status:"unverified"};
    if (settlement.mode==="per_order") return {status:"not_applicable",settlement:"per_order"};
    if (!state.creditSettlement || !order.payerSubjectCustomerId) throw cycleConflict();
    // cycleBilling 已在同一事务完成原企业跨空间财务授权并锁定原账。
    // 此处只投影本单，授信占用、其他订单债权及整单待收各有自己的原件范围。
    const entries=await tx.$queryRaw<Array<{id:string;workspaceId:string|null;orderId:string|null;entryType:string;currency:string;
      amount:string;reservedDelta:string;receivableDelta:string;idempotencyKey:string;occurredAt:Date;createdAt:Date}>>(sql`SELECT
      id,"workspaceId","orderId","entryType",currency,amount::text,"reservedDelta"::text,"receivableDelta"::text,
      "idempotencyKey","occurredAt","createdAt" FROM customer_corporate_credit_ledger
      WHERE "tenantId"=${actor.tenantId} AND "customerId"=${order.payerSubjectCustomerId}
        AND "orderId"=${order.id} ORDER BY id FOR SHARE`);
    const amounts=entries.map(entry=>{
      const original=[entry.amount,entry.reservedDelta,entry.receivableDelta];
      if (original.some(value=>typeof value!=="string" || !value.trim())) throw cycleConflict();
      const [amount,reservedDelta,receivableDelta]=original.map(Number);
      if (entry.workspaceId!==actor.workspaceId || entry.currency!==row.plan.currency
        || [amount,reservedDelta,receivableDelta].some(value=>!Number.isFinite(value)
          || Math.abs(value)>9999999999.99 || roundMoney(value)!==value)
        || amount<0 || !Number.isFinite(entry.occurredAt?.getTime()) || !Number.isFinite(entry.createdAt?.getTime()))
        throw cycleConflict();
      return {...entry,amount,reservedDelta,receivableDelta,
        occurredAt:entry.occurredAt.toISOString(),createdAt:entry.createdAt.toISOString()};
    });
    await this.access.sources.customers.corporateSettlement.assertFinancialAccess(
      actor.tenantId,order.payerSubjectCustomerId,"read",tx);
    if (!hasOriginalCreditEntry(entries,actor.workspaceId,order.id)) return {status:"unverified",settlement:"credit"};
    const reserved=sumMoney(amounts.map(entry=>entry.reservedDelta));
    const receivable=sumMoney(amounts.map(entry=>entry.receivableDelta));
    if (reserved<0 || receivable<0) throw cycleConflict();
    return {status:"verified",settlement:"credit",receivable,reserved,
      settlementRecorded:entries.some(entry=>entry.entryType==="settle" && entry.idempotencyKey==="order.credit.settle:"+order.id),
      basisVersion:hash({tenantId:actor.tenantId,workspaceId:actor.workspaceId,orderId:order.id,
        payer:order.payerSubjectCustomerId,currency:row.plan.currency,settlement,entries:amounts})};
  }
  private async review(tx:CycleTx,actor:CycleActor,row:AgreementRow,writing:boolean) {
    permitCycleTerminationRecord(actor);
    const state=await cycleBilling(tx,this.store,actor,row,writing), at=await cycleClock(tx);
    const order=await this.access.order(tx,actor,state.orderId,row.customerId);
    const enterpriseDebt=await this.enterpriseDebt(tx,actor,row,order,state);
    const progress=await cycleProgress(tx,actor,row,state,at,true);
    const history=await cycleTerminations(tx,actor,row);
    const physical=progress.handovers.evidenceComplete && progress.changesComplete
      && progress.handovers.pickups.every(p=>p.pendingReturnQuantity!==undefined)
      && (progress.handovers.pickups.length>0 || !!progress.handovers.consumptions?.length);
    const remainingQuantity=physical ? progress.handovers.pickups.reduce((sum,p)=>sum+p.pendingReturnQuantity!,0) : null;
    const returnRecordedAt=state.closing?.returnRecordedAt?.toISOString() ?? null;
    const [source]=await tx.$queryRaw<Array<{lines:unknown}>>(sql`SELECT
      (SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('code',l->'code','type',l->'type',
        'amount',l->'amount','recordedAt',l->'recordedAt')) ORDER BY position)
       FROM jsonb_array_elements(o."chargeLines") WITH ORDINALITY AS lines(l,position)) AS lines
      FROM rental_orders o WHERE o."tenantId"=${actor.tenantId} AND o."workspaceId"=${actor.workspaceId}
        AND o.id=${state.orderId} AND o."customerId"=${row.customerId} AND o."quoteId"=${row.quoteId}`);
    const posted=charges.safeParse(source?.lines ?? []).data;
    if (!source || !posted) throw cycleConflict();
    const bills=state.issued.map(bill=>cycleBillView(state,bill,at));
    const settlement=cycleSettlement(state,bills,at);
    if (state.ending) settlement.closeout=await cycleCloseout(tx,actor,row,state,at,progress);
    const notice=history.active;
    const canRecord=!!notice && !notice.recorded && !!returnRecordedAt && !!state.closing?.returnReference
      && remainingQuantity===0 && Date.parse(returnRecordedAt)<=at.getTime() && Date.parse(returnRecordedAt)<Date.parse(state.endAt);
    const review:RentalCycleTerminationReview={agreementId:row.id,revision:row.revision,planHash:row.planHash,
      orderId:state.orderId,currency:row.plan.currency,observedAt:at.toISOString(),sourceHash:"",
      basisVersion:hash({orderUpdatedAt:order.updatedAt.toISOString(),
        sources:[...state.sources.values()].sort((a,b)=>a.sourceId.localeCompare(b.sourceId)),progress,
        funding:state.funding,unlinkedChange:state.unlinkedChange,corrections:state.corrections,
        // 相同交回时刻和余量不能代替同一份官方收据，预览须绑定原动作、原号及请求摘要。
        returnReference:state.closing?.returnReference,
        pendingCorrection:state.pendingCorrection,pendingRenewal:state.pendingRenewal,creditSettlement:state.creditSettlement,enterpriseDebt}),
      terms:row.plan.terms.termination,mode:"return",buyout:"not_configured",orderStatus:state.orderStatus,
      scheduledEndAt:state.endAt,notice,returnRecordedAt,remainingQuantity,handovers:progress.handovers,usage:progress.usage,
      noticeTiming:notice && returnRecordedAt ? notice.notifiedAt<=returnRecordedAt?"before_return":"after_return" : null,
      periods:progress.periods.map(({sequence,startAt,endAt,phase,termination,billId})=>({sequence,startAt,endAt,phase,termination,billId})),
      financial:{settlement,charges:posted,enterpriseDebt,
        ...(enterpriseDebt.status==="unverified" ? {} : {enterpriseReceivable:enterpriseDebt.status==="verified" && enterpriseDebt.receivable>0}),
        contractCharge:"manual_review"},canRecord};
    review.sourceHash=cycleTerminationHash(actor,review);
    return {review,returnReference:state.closing?.returnReference};
  }
  preview(actor:CycleActor,input:RentalCycleTerminationQuery):Promise<RentalCycleTerminationReview> {
    permitCycleTerminationRecord(actor);
    return this.access.run(actor,async tx=>{
      const row=await this.store.get(tx,actor,input.agreementId,input);
      return (await this.review(tx,actor,row,false)).review;
    });
  }
  private async decision(actor:CycleActor,request:Request,
    prepare:(tx:CycleTx,row:AgreementRow)=>Promise<{evidence:object;noticeRevision:number;sourceHash?:string}>) {
    const result=await this.access.run(actor,async tx=>{
      const {input,action}=request;
      const row=await this.store.get(tx,actor,input.agreementId,"lock");
      const prior=await this.store.original(tx,actor,input.operationId,request);
      if (prior?.state==="unknown") throw cycleConflict();
      if (prior) return prior;
      if (row.planHash!==input.planHash || input.revision>row.revision) throw cycleConflict();
      if (input.revision<row.revision) return this.store.refuse(tx,actor,row,{...request,reason:"revision_changed"});
      let checked:Awaited<ReturnType<typeof prepare>>;
      try { checked=await prepare(tx,row); }
      catch (error) {
        if (!(error instanceof ConflictException || error instanceof BadRequestException)) throw error;
        return this.store.refuse(tx,actor,row,{...request,reason:"recheck_failed"});
      }
      const at=await cycleClock(tx);
      const receipt:RentalCycleReceipt={state:"committed",action,agreementId:row.id,revision:row.revision+1,
        planHash:row.planHash,orderId:row.orderId!,operationId:input.operationId,occurredAt:at.toISOString(),
        noticeRevision:checked.noticeRevision,...(checked.sourceHash?{sourceHash:checked.sourceHash}:{})};
      return this.store.record(tx,actor,request,receipt,{input,...checked.evidence},async()=>{});
    },false,true);
    if (result.state==="rejected") throw cycleRejected(result);
    return result as RentalCycleReceipt;
  }
  notice(actor:CycleActor,input:RentalCycleTerminationNoticeInput) {
    this.personal(actor);
    return this.decision(actor,{action:"termination_notice",input},async(tx,row)=>{
      const order=await this.order(tx,actor,row), at=await cycleClock(tx);
      const history=await cycleTerminations(tx,actor,row);
      const scheduledEndAt=(order.effectiveEndAt ?? order.endAt).toISOString();
      if (input.acceptTerms!==true || actor.userId!==row.customerId || !row.confirmedAt || history.active
        || history.notices.some(notice=>notice.recorded) || history.timeline.size>=366
        || !["ready_for_pickup","renting","return_inspection","settling","completed"].includes(order.status.toLowerCase())
        || !(Date.parse(input.requestedReturnAt)>=row.confirmedAt.getTime() && input.requestedReturnAt<scheduledEndAt)
        || at<row.updatedAt) throw cycleConflict();
      return {noticeRevision:row.revision+1,evidence:{termsHash:hash(row.plan.terms.termination),scheduledEndAt}};
    });
  }
  withdraw(actor:CycleActor,input:RentalCycleTerminationWithdrawInput) {
    this.personal(actor);
    return this.decision(actor,{action:"termination_withdraw",input},async(tx,row)=>{
      await this.order(tx,actor,row);
      const {active}=await cycleTerminations(tx,actor,row);
      if (actor.userId!==row.customerId || !active || active.revision!==input.noticeRevision || active.recorded) throw cycleConflict();
      return {noticeRevision:input.noticeRevision,evidence:{}};
    });
  }
  record(actor:CycleActor,input:RentalCycleTerminationRecordInput) {
    permitCycleTerminationRecord(actor);
    return this.decision(actor,{action:"termination_record",input},async(tx,row)=>{
      const {review,returnReference}=await this.review(tx,actor,row,true);
      if (!review.canRecord || !returnReference || review.notice?.revision!==input.noticeRevision
        || review.sourceHash!==input.sourceHash || input.confirmContractReview!==true || input.acknowledgeOutstanding!==true) throw cycleConflict();
      return {noticeRevision:input.noticeRevision,sourceHash:review.sourceHash,evidence:{preview:review,returnReference}};
    });
  }
}
