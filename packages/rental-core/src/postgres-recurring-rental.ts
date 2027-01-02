/** 经营协议原号和修订账。只有原幂等事务能提交修订；查原号只观察与之匹配的不可变记录。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { postgresUtc } from "./postgres-utc";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { type CycleActor, CycleAccess, cyclePermit, cycleAllowed } from "./recurring-rental-access";
import { cycleId, cycleHash, cycleOperation, cycleRescheduleProposal, cycleInputs } from "./recurring-rental-validation";
import { CYCLE_BILL, CYCLE_CONTACT, CYCLE_MANAGE, CYCLE_RECONCILE, type RentalCycleSummary, type RentalCycleVersion,
  type RentalCyclePlan, type RentalCycleReceipt, type RentalCycleOriginal, type RentalCycleRejection, type RentalCycleStatus } from "./recurring-rental";
import { cycleClock, cycleConflict, type CycleTx } from "./postgres-recurring-source";
import { contactKey, cycleLedger } from "./postgres-recurring-billing";
import { originalCycleRenewal } from "./postgres-recurring-renewal";
import { cycleReschedules, refusedRescheduleSource } from "./postgres-recurring-reschedule";
import { cycleBillProjection, readCycleIssues } from "./postgres-recurring-bill-adjustments";
import { EnterpriseOrderReaderService } from "./postgres-enterprise-orders";
import { cycleTerminations } from "./postgres-recurring-termination";

export interface AgreementRow {
  id: string; revision: number; status: RentalCycleStatus; customerId: string; locationId: string; quoteId: string;
  places: string[]; createdAt: Date; updatedAt: Date; confirmedAt: Date | null;
  plan: RentalCyclePlan; quoteHash: string; planHash: string; orderId: string | null; orderKey: string | null; orderHash: string | null;
}
export { cycleConflict };
/** 原单创建及本人签约原件，与下游计价共用；调用方另核当前业务权限。 */
export async function cycleOrderBound(tx:Pick<CycleTx,"$queryRaw">, actor:Pick<CycleActor,"tenantId"|"workspaceId">, row:AgreementRow) {
  if (!row.orderKey || !row.orderId || !cycleHash.safeParse(row.orderHash).success) return false;
  const [bound] = await tx.$queryRaw<{ id: string }[]>(sql`SELECT o.id FROM rental_orders o
    JOIN rental_quotes q ON q."tenantId"=o."tenantId" AND q."workspaceId"=o."workspaceId" AND q.id=o."quoteId"
      AND q."consumedOrderId"=o.id AND q."consumedAt" BETWEEN q."createdAt" AND o."createdAt" AND o."createdAt"<q."expiresAt"
    JOIN rental_order_idempotency_records r ON r."tenantId"=o."tenantId" AND r."workspaceId"=o."workspaceId" AND r."orderId"=o.id
      AND r.action='rental.order.create' AND r."idempotencyKey"=${row.orderKey} AND r."requestHash"=${row.orderHash}
      AND r.status='succeeded' AND r.response->>'orderId'=o.id
    WHERE o."tenantId"=${actor.tenantId} AND o."workspaceId"=${actor.workspaceId} AND o.id=${row.orderId}
      AND o."customerId"=${row.customerId} AND o."quoteId"=${row.quoteId} AND o.currency=${row.plan.currency}
      AND o."customerType"='personal' AND o."createdBy"=${row.customerId}
      AND COALESCE(o."userSubjectCustomerId",o."customerId")=o."customerId" AND o."agentId" IS NULL
      AND q.request->>'customerId'=o."customerId" AND q.request->>'customerType'='personal'
      ${row.plan.enterprisePayer ? sql`AND o."contractSubjectCustomerId"=o."payerSubjectCustomerId"
        AND o."userSubjectCustomerId"=o."customerId" AND o."payerSubjectCustomerId"<>o."customerId"
        AND q.request#>>'{bookingIdentity,corporateCustomerId}'=o."payerSubjectCustomerId"
        AND q.request#>'{bookingIdentity,enterpriseContractAndPayer}'='true'::jsonb
        AND q."membershipSnapshot"->>'corporateCustomerId'=o."payerSubjectCustomerId"
        AND q."membershipSnapshot"->>'personalCustomerId'=o."customerId"
        AND q."membershipSnapshot"->>'bookingIdentity'='enterprise_employee'
        AND q."membershipSnapshot"->'enterpriseContractAndPayer'='true'::jsonb
        AND q."membershipSnapshot"->>'corporateCustomerName'=${row.plan.enterprisePayer.name}
        AND q."membershipSnapshot"#>>'{enterpriseBasis,noticeVersion}'=${row.plan.enterprisePayer.noticeVersion}
        AND q."membershipSnapshot"#>>'{enterpriseBasis,approvalMode}'='without_per_order'
        AND q."membershipSnapshot"->>'corporateMembershipId'=o."membershipSnapshot"->>'corporateMembershipId'
        AND q."membershipSnapshot"->'enterpriseBasis'=o."membershipSnapshot"->'enterpriseBasis'
        AND o."membershipSnapshot"->>'bookingIdentity'='enterprise_employee'
        AND o."membershipSnapshot"->>'corporateCustomerId'=o."payerSubjectCustomerId"
        AND o."membershipSnapshot"->>'personalCustomerId'=o."customerId"
        AND o."membershipSnapshot"->'enterpriseContractAndPayer'='true'::jsonb` : sql`
      AND COALESCE(o."contractSubjectCustomerId",o."customerId")=o."customerId"
      AND COALESCE(o."payerSubjectCustomerId",o."customerId")=o."customerId"
      AND (o."membershipSnapshot" IS NULL OR o."membershipSnapshot"='null'::jsonb OR (
        o."membershipSnapshot"->>'personalCustomerId'=o."customerId"
        AND o."membershipSnapshot"->'enterpriseContractAndPayer'='false'::jsonb))
      AND COALESCE(q.request#>'{bookingIdentity,enterpriseContractAndPayer}','false'::jsonb)='false'::jsonb
      AND (q."membershipSnapshot" IS NULL OR q."membershipSnapshot"='null'::jsonb OR (
        q."membershipSnapshot"->>'personalCustomerId'=o."customerId"
        AND q."membershipSnapshot"->'enterpriseContractAndPayer'='false'::jsonb))`}
      AND NOT EXISTS (SELECT 1 FROM rental_waitlist_selections s WHERE s."tenantId"=o."tenantId"
        AND s."workspaceId"=o."workspaceId" AND s."quoteId"=q.id)
      AND NOT q."legacyDepositUnverified" AND q.currency=o.currency AND q."quoteNo"=${row.plan.quoteNo}
      AND q."rentalAmount"=${row.plan.gross} AND q."payableAmount"=${row.plan.payable}
      AND q."depositAmount"=${row.plan.deposit} AND q."preAuthAmount"=${row.plan.preauthorization}
      AND q."consumedAt">=${postgresUtc(row.createdAt)} AND o."createdAt"<${postgresUtc(new Date(row.plan.startAt))}
      ${row.status==="draft" ? sql`AND NOT o."legacyDepositUnverified" AND o."adjustmentAmount"=0
        AND (o."rentalAmount",o."discountAmount",o."couponAmount",o."serviceAmount",o."fulfillmentAmount",
          o."payableAmount",o."depositAmount",o."preAuthAmount",o."taxRate",o."taxAmount")=
          (q."rentalAmount",q."discountAmount",q."couponAmount",q."serviceAmount",q."fulfillmentAmount",
          q."payableAmount",q."depositAmount",q."preAuthAmount",q."taxRate",q."taxAmount")` : sql``}
      AND NOT EXISTS (SELECT 1 FROM rental_orders other WHERE other."tenantId"=o."tenantId"
        AND other."workspaceId"=o."workspaceId" AND other."quoteId"=o."quoteId" AND other.id<>o.id)`);
  if (!bound) return false;
  // 初次建单先核原交易，再同事务写确认修订。历史读取不能以订单存在替代本人明确确认，
  // 也不能用后续续期、部分归还或退款后的实时金额覆盖首期原件。
  if (row.status==="draft") return true;
  if (row.status!=="active" || !row.confirmedAt || row.revision<2) return false;
  const [confirmed]=await tx.$queryRaw<{input:unknown; requestHash:string; response:unknown}[]>(sql`
    SELECT v.evidence->'input' AS input,v."requestHash",r.response
    FROM rental_cycle_revisions v JOIN rental_order_idempotency_records r ON r."tenantId"=v."tenantId"
      AND r."workspaceId"=v."workspaceId" AND r."idempotencyKey"=v."operationKey" AND r.action=${command}
      AND r.status='succeeded' AND r."orderId"=${row.orderId} AND r."requestHash"=v."requestHash" AND r.response=v.evidence->'receipt'
    WHERE v."tenantId"=${actor.tenantId} AND v."workspaceId"=${actor.workspaceId} AND v."agreementId"=${row.id}
      AND v.action='confirm' AND v.revision=2 AND v.audience='client' AND v."actorId"=${row.customerId}
      AND v."occurredAt"=${postgresUtc(row.confirmedAt)} AND v."operationKey"=${row.orderKey}
      AND v.evidence->>'orderKey'=v."operationKey" AND v.evidence->>'orderHash'=${row.orderHash}`);
  const input=cycleInputs.confirm.safeParse(confirmed?.input).data;
  if (!input || input.agreementId!==row.id || input.revision!==1 || input.planHash!==row.planHash
    || !!row.plan.enterprisePayer!==(input.acceptEnterprisePayer===true)
    || (row.plan.terms.proration==="whole_period")!==(input.acceptWholePeriod===true)
    || row.orderKey!=="cycle:"+hash([actor.tenantId,actor.workspaceId,"client",row.customerId,input.operationId])
    || confirmed.requestHash!==hash({action:"confirm",input})) return false;
  return hash(confirmed.response)===hash({state:"committed",action:"confirm",agreementId:row.id,revision:2,
    planHash:row.planHash,operationId:input.operationId,orderId:row.orderId,occurredAt:row.confirmedAt.toISOString()});
}
export function cycleKey(actor: Pick<CycleActor,"tenantId"|"workspaceId"|"audience"|"userId">, operationId: string) {
  return "cycle:" + hash([actor.tenantId,actor.workspaceId,actor.audience,actor.userId,operationId]);
}
export function cycleSummary(row: AgreementRow): RentalCycleSummary {
  const { startAt,endAt,currency,rent } = row.plan;
  return { agreementId: row.id, revision: row.revision, status: row.status, createdAt: row.createdAt.toISOString(),
    quoteId: row.quoteId, planHash: row.planHash, locationId: row.locationId, startAt,endAt,currency,rent,
    ...(row.orderId ? {orderId: row.orderId} : {}) };
}
export function checkCyclePlan(actor: Pick<CycleActor,"tenantId"|"workspaceId">, row: AgreementRow) {
  const { planHash, ...snapshot } = row.plan;
  const { customerId, places, quoteHash } = row;
  if (row.status==="draft" && row.revision!==1 || row.status==="withdrawn" && row.revision!==2 || row.status==="active" && row.revision<2
    || !cycleInputs.terms.safeParse(snapshot.terms).success || snapshot.terms.quoteId !== row.quoteId || snapshot.locationId !== row.locationId
    || !Array.isArray(places) || !places.includes(row.locationId) || !cycleHash.safeParse(quoteHash).success
    || row.planHash !== planHash || planHash !== hash({ tenantId: actor.tenantId, workspaceId: actor.workspaceId, customerId,places,quoteHash,snapshot }))
    throw cycleConflict();
}
export type CycleDraftRow=AgreementRow & {createdBy:string;draftAudience:string;draftKey:string;draftHash:string;draftReceipt:unknown;draftValid:boolean};
export function checkCycleDraft(actor:Pick<CycleActor,"tenantId"|"workspaceId">,row:CycleDraftRow) {
  checkCyclePlan(actor,row);
  const draft=receiptSchema.safeParse(row.draftReceipt).data;
  if (!row.draftValid || !draft || row.draftKey!=="cycle:"+hash([actor.tenantId,actor.workspaceId,row.draftAudience,row.createdBy,draft.operationId])
    || row.draftHash!==hash({action:"draft",input:{operationId:draft.operationId,terms:row.plan.terms,planHash:row.planHash}})
    || hash(draft)!==hash({state:"committed",action:"draft",agreementId:row.id,revision:1,operationId:draft.operationId,
      planHash:row.planHash,occurredAt:row.createdAt.toISOString()})) throw cycleConflict();
}
const receiptSchema = z.object({ action: z.enum(["draft","withdraw","confirm","issue","allocate","renew","contact","correct","reschedule_prepare","reschedule",
  "termination_notice","termination_withdraw","termination_record"]), operationId: cycleOperation,
  noticeRevision:z.number().int().min(3).optional(),sourceHash:cycleHash.optional(),
  changeId:cycleId.optional(),proposalId:cycleRescheduleProposal.optional(),
  state: z.literal("committed"), agreementId: cycleId, revision: z.number().int().positive(), planHash: cycleHash,
  occurredAt: z.string().datetime(), orderId: cycleId.optional(), sequence: z.number().int().positive().optional(),
  billId: cycleId.optional(), allocationId: cycleId.optional(), extensionId:cycleId.optional(),
  extensionState:z.enum(["pending_payment","effective"]).optional() }).strict().refine(r=>r.action==="renew"
    ? !!r.extensionId && !!r.extensionState && !!r.orderId && !r.billId && !r.allocationId && !r.sequence
    : !r.extensionId && !r.extensionState).refine(r=>r.action==="correct" || r.action==="reschedule" ? !!r.changeId && !!r.orderId && !r.billId && !r.allocationId && !r.sequence : !r.changeId)
    .refine(r=>r.action==="reschedule" || r.action==="reschedule_prepare" ? !!r.proposalId && !!r.orderId && !r.billId && !r.allocationId && !r.sequence : !r.proposalId)
    .refine(r=>r.action.startsWith("termination_") ? !!r.noticeRevision && !!r.orderId && !r.sequence && !r.billId && !r.allocationId
      && (r.action==="termination_record" ? !!r.sourceHash : !r.sourceHash) : !r.noticeRevision && !r.sourceHash);
const command = "recurring.agreement";
const refusal = z.object({state:z.literal("rejected"),occurredAt:z.string().datetime(),observedRevision:z.number().int().positive(),
  basis:cycleHash,decisionHash:cycleHash}).strict();
const refusalSchema = z.discriminatedUnion("action",[
  refusal.extend({action:z.literal("confirm"),input:cycleInputs.confirm,reason:z.enum(["supply_not_approved","qualification_not_approved"])}),
  refusal.extend({action:z.literal("contact"),input:cycleInputs.contact,reason:z.enum(["revision_changed","bill_settled","already_contacted"])}),
  refusal.extend({action:z.literal("reschedule_prepare"),input:cycleInputs.reschedulePrepare,reason:z.enum(["revision_changed","recheck_failed"])}),
  refusal.extend({action:z.literal("reschedule"),input:cycleInputs.reschedule,reason:z.enum(["revision_changed","recheck_failed"])}),
  refusal.extend({action:z.literal("termination_notice"),input:cycleInputs.terminationNotice,reason:z.enum(["revision_changed","recheck_failed"])}),
  refusal.extend({action:z.literal("termination_withdraw"),input:cycleInputs.terminationWithdraw,reason:z.enum(["revision_changed","recheck_failed"])}),
  refusal.extend({action:z.literal("termination_record"),input:cycleInputs.terminationRecord,reason:z.enum(["revision_changed","recheck_failed"])})
]);
type Decision = z.output<typeof refusalSchema>;
type Refused = { [K in Decision["action"]]: Pick<Extract<Decision,{action:K}>,"action"|"input"|"reason"> }[Decision["action"]];
export function cycleRejected(receipt:RentalCycleRejection) {
  if (receipt.action==="confirm" && receipt.reason==="qualification_not_approved")
    return new ConflictException({...receipt,message:"本次确认未通过租用人资格核验，未建立订单。请核对证件类型、审核状态和有效期。"});
  return new ConflictException({...receipt,message:receipt.action==="confirm" ? "本次确认未通过原供给审核，请核对原协议" :
    receipt.action==="contact" ? "账单版本、结清或跟进状态已变化，本次未登记沟通" :
    receipt.action.startsWith("termination_") ? "终止通知、协议版本或原交回依据已变化，请查本次原号和当前原单" :
    receipt.reason==="revision_changed" ? "协议修订已变化，本次未办理改期，请重新读取" : "改期复核未通过，请核对提案、有效期及原订单"});
}
export class CycleStore {
  constructor(readonly access: CycleAccess) {}
  async get(tx: CycleTx, actor: CycleActor, id: string, version?: RentalCycleVersion | "lock") {
    const row=await this.load(tx,actor,id,this.access.scope(actor),!!version);
    if (version && version!=="lock" && (version.agreementId !== id || version.revision !== row.revision || version.planHash !== row.planHash)) throw cycleConflict();
    await this.access.customer(tx, actor,row.customerId);
    if (row.orderId) await this.access.order(tx,actor,row.orderId,row.customerId);
    return row;
  }
  /** 企业财务一律按当前本人企业资格及实际付款原单定位，不把代查人换成原使用人。 */
  async enterpriseOrder(tx:CycleTx,actor:CycleActor,corporateId:string,orderId:string,id:string) {
    const {enterpriseAccess}=this.access.sources.customers;
    if (!actor.client) throw new ForbiddenException("企业财务须从企业客户入口核对");
    const grant=await enterpriseAccess.requireWorkspaceAction(actor.client,corporateId,"finance:read",tx);
    if (!grant.actions.includes("orders:read")) throw new ForbiddenException("缺少企业订单查看权限");
    const reader=new EnterpriseOrderReaderService(this.access.sources.database,enterpriseAccess);
    await reader.assertHistoryOrder(actor.client,corporateId,orderId,tx,true);
    const row=await this.load(tx,actor,id,sql`a."tenantId"=${actor.tenantId} AND a."workspaceId"=${actor.workspaceId}
      AND a.status='active' AND a."orderId"=${orderId} AND a.plan->'enterprisePayer' IS NOT NULL AND EXISTS (
        SELECT 1 FROM rental_orders o WHERE o.id=a."orderId" AND o."tenantId"=a."tenantId" AND o."workspaceId"=a."workspaceId"
          AND o."contractSubjectCustomerId"=${corporateId} AND o."payerSubjectCustomerId"=${corporateId})`,false);
    if (!row.plan.enterprisePayer || !await this.orderBound(tx,actor,row)) throw cycleConflict();
    return {row,grant};
  }
  private async load(tx:CycleTx, actor:CycleActor, id:string, scope:ReturnType<typeof sql>, lock:boolean) {
    // 所有后续动作都沿首次拟约时的原计划。当前行和摘要自洽仍不能代替最初的经营端操作和收据。
    const [row] = await tx.$queryRaw<(AgreementRow & { createdBy:string; draftAudience:string; draftKey:string;
      draftHash:string; draftReceipt:unknown; draftValid:boolean })[]>(sql`
      SELECT a.*,v.audience AS "draftAudience",v."operationKey" AS "draftKey",v."requestHash" AS "draftHash",
        r.response AS "draftReceipt",v.action='draft' AND v.audience IN ('operator','staff') AND v."actorId"=a."createdBy"
        AND v."occurredAt"=a."createdAt" AND v.evidence->'plan'=a.plan AND v.evidence->>'quoteHash'=a."quoteHash"
        AND v.evidence->'receipt'=r.response AND v."requestHash"=r."requestHash" AS "draftValid"
      FROM rental_cycle_agreements a LEFT JOIN rental_cycle_revisions v ON v."tenantId"=a."tenantId"
        AND v."workspaceId"=a."workspaceId" AND v."agreementId"=a.id AND v.revision=1
      LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=v."tenantId" AND r."workspaceId"=v."workspaceId"
        AND r."idempotencyKey"=v."operationKey" AND r.action=${command} AND r.status='succeeded' AND r."orderId" IS NULL
      WHERE ${scope} AND a.id=${id} ${lock ? sql`FOR UPDATE OF a` : sql``}`);
    if (!row) throw new NotFoundException("周期协议不存在或不可见");
    checkCycleDraft(actor,row);
    return row;
  }
  // 拒绝不生成协议修订。沿原动作账封存请求和当时的上一份有效修订，不能按今天的草稿或余额反推旧号失败。
  private async rejectionBasis(tx:CycleTx, actor:CycleActor, row:AgreementRow, refusal:Refused, revision:number, at:Date) {
    const {tenantId,workspaceId}=actor, {input}=refusal, key=cycleKey(actor,input.operationId);
    if (row.planHash!==input.planHash || row.id!==input.agreementId || revision>row.revision || input.revision>revision
      || !Number.isFinite(at.getTime())) return;
    let rescheduleSource:string|undefined;
    if (refusal.action==="confirm") {
      if (!actor.client || row.customerId!==actor.userId || revision!==1 || row.orderKey===key
        || !!row.plan.enterprisePayer!==(refusal.input.acceptEnterprisePayer===true)
        || (row.plan.terms.proration==="whole_period")!==(refusal.input.acceptWholePeriod===true)) return;
    } else if (refusal.action==="contact") {
      cyclePermit(actor,CYCLE_CONTACT);
      if (row.status!=="active" || !row.orderId || !await this.orderBound(tx,actor,row)
        || (input.revision<revision)!==(refusal.reason==="revision_changed")) return;
      // 拒绝仍须确实引用那张账单的提醒，不能拿当前余额推断旧请求，也不能借同协议下另一期销掉待核。
      if (input.revision<3) return;
      const history=await cycleReschedules(tx,this,actor,row,input.revision);
      const issues=history.issues ?? await readCycleIssues(tx,actor,row,input.revision);
      const issued=issues.find(b=>b.id===refusal.input.billId);
      if (!issued || issued.issuedAt>at) return;
      const bill=cycleBillProjection(issued,history.reschedules.at(-1),input.revision===row.revision);
      if (bill.stopped || bill.dueAt>=at || contactKey(row.orderId,bill)!==refusal.input.reminderId) return;
    } else if (refusal.action==="termination_notice" || refusal.action==="termination_withdraw" || refusal.action==="termination_record") {
      if (refusal.action==="termination_record") {
        cyclePermit(actor,CYCLE_MANAGE);
        if (!cycleAllowed(actor,"rental-os:finance:view")) throw new ForbiddenException("终止复核须具备原单财务读权");
      } else if (!actor.client || actor.userId!==row.customerId) throw new ForbiddenException("终止通知仅供本人核对");
      if (row.status!=="active" || !row.orderId || !await this.orderBound(tx,actor,row)
        || (input.revision<revision)!==(refusal.reason==="revision_changed")) return;
    } else {
      if (refusal.action==="reschedule_prepare") cyclePermit(actor,CYCLE_MANAGE);
      else if (!actor.client || actor.userId!==row.customerId) throw new ForbiddenException("改期确认仅供本人核对");
      if (row.status!=="active" || !row.orderId || !await this.orderBound(tx,actor,row)
        || (input.revision<revision)!==(refusal.reason==="revision_changed")) return;
      rescheduleSource=await refusedRescheduleSource(tx,this,actor,row,refusal.input,at);
      if (!rescheduleSource) return;
    }
    const [anchor]=await tx.$queryRaw<Array<{requestHash:string; receipt:unknown}>>(sql`
      SELECT v."requestHash",r.response AS receipt FROM rental_cycle_revisions v
      JOIN rental_order_idempotency_records r ON r."tenantId"=v."tenantId" AND r."workspaceId"=v."workspaceId"
        AND r.action=${command} AND r."idempotencyKey"=v."operationKey" AND r.status='succeeded'
        AND r."requestHash"=v."requestHash" AND r.response=v.evidence->'receipt'
        AND r."orderId" IS NOT DISTINCT FROM ${refusal.action==="confirm" ? null : row.orderId}::text
      WHERE v."tenantId"=${tenantId} AND v."workspaceId"=${workspaceId} AND v."agreementId"=${row.id}
        AND v.revision=${revision} AND v."occurredAt"<=${postgresUtc(at)} AND r.response->>'agreementId'=v."agreementId"
        AND r.response->>'planHash'=${row.planHash} AND r.response->>'revision'=v.revision::text
        AND NOT EXISTS (SELECT 1 FROM rental_cycle_revisions t WHERE t."tenantId"=v."tenantId"
          AND t."workspaceId"=v."workspaceId" AND t."operationKey"=${key})
        AND NOT EXISTS (SELECT 1 FROM rental_order_idempotency_records a WHERE a."tenantId"=v."tenantId"
          AND a."workspaceId"=v."workspaceId" AND a."idempotencyKey"=${key} AND a.action IN ('rental.order.create','order.extend'))`);
    if (anchor) return hash([key,row.customerId,row.quoteHash,anchor,...(rescheduleSource?[rescheduleSource]:[])]);
  }
  private async verifyRejection(tx:CycleTx, actor:CycleActor, row:AgreementRow, decision:Decision, requestHash:string):Promise<RentalCycleRejection|undefined> {
    const {decisionHash,...saved}=decision, {observedRevision,occurredAt,input}=saved;
    if (decisionHash!==hash(saved) || hash({action:saved.action,input})!==requestHash
      || await this.rejectionBasis(tx,actor,row,saved,observedRevision,new Date(occurredAt))!==saved.basis) return;
    const {operationId,agreementId,planHash,revision}=input;
    const data={state:"rejected" as const,operationId,agreementId,planHash,revision,observedRevision,occurredAt,retryable:false as const};
    if (saved.action==="confirm") return {...data,action:saved.action,reason:saved.reason};
    if (saved.action==="contact") return {...data,action:saved.action,reason:saved.reason,billId:saved.input.billId};
    if (!row.orderId) return;
    if (saved.action==="termination_notice")
      return {...data,action:saved.action,reason:saved.reason,orderId:row.orderId};
    if (saved.action==="termination_withdraw") return {...data,action:saved.action,reason:saved.reason,orderId:row.orderId,
      noticeRevision:saved.input.noticeRevision};
    if (saved.action==="termination_record") return {...data,action:saved.action,reason:saved.reason,orderId:row.orderId,
      noticeRevision:saved.input.noticeRevision,sourceHash:saved.input.sourceHash};
    const bound={...data,orderId:row.orderId,sourceHash:saved.input.sourceHash,reason:saved.reason};
    return saved.action==="reschedule_prepare" ? {...bound,action:saved.action,quoteId:saved.input.quoteId}
      : {...bound,action:saved.action,proposalId:saved.input.proposalId};
  }
  async refuse(tx:CycleTx, actor:CycleActor, row:AgreementRow, rejected:Refused) {
    const {action,input}=rejected, key=cycleKey(actor,input.operationId), request={action,input};
    const at=await cycleClock(tx), basis=await this.rejectionBasis(tx,actor,row,rejected,row.revision,at);
    if (!basis) throw cycleConflict();
    const frozen={...rejected,state:"rejected" as const,occurredAt:at.toISOString(),observedRevision:row.revision,basis};
    const saved=await this.access.sources.foundation.idempotent.executeInTransaction<Decision>({tenantId:actor.tenantId,
      key,fallbackKey:key,action:command,request,orderId:action==="confirm"?null:row.orderId,
      replay:async value=>refusalSchema.safeParse(value).data,run:async()=>({...frozen,decisionHash:hash(frozen)})},tx);
    const result=await this.verifyRejection(tx,actor,row,saved.result,hash(request));
    if (!result) throw cycleConflict();
    return result;
  }
  async original(tx: CycleTx, actor: CycleActor, operationId: string, request?: object): Promise<RentalCycleOriginal | undefined> {
    const unknown = (): RentalCycleOriginal => ({ state: "unknown", operationId, retryable: false });
    const { tenantId,workspaceId } = actor, key = cycleKey(actor,operationId);
    const [record] = await tx.$queryRaw<{ status: string; orderId: string | null; requestHash: string; refused:boolean;
      agreementId: string; action: string; revision: number; occurredAt: Date; evidence: {receipt?: unknown; reason?: unknown}; valid: boolean }[]>(sql`
      SELECT r.status,r."orderId",r."requestHash",v."agreementId",v.action,v.revision,v."occurredAt",v.evidence,
        v."operationKey" IS NULL AND r.response->>'state'='rejected' AS refused,
        v."actorId"=${actor.userId} AND v.audience=${actor.audience} AND r."requestHash"=v."requestHash"
        AND r.response=v.evidence->'receipt' AS valid
      FROM (SELECT "idempotencyKey",status,"orderId","requestHash",response FROM rental_order_idempotency_records
        WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND action=${command} AND "idempotencyKey"=${key}) r
      FULL JOIN (SELECT * FROM rental_cycle_revisions WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
        AND "operationKey"=${key}) v ON r."idempotencyKey"=v."operationKey"`);
    if (!record) return;
    if (request && record.requestHash !== hash(request)) throw cycleConflict();
    if (record.refused && record.status==="succeeded") {
      const decision=await this.access.sources.foundation.idempotent.readReceipt({ tenantId,action:command,key,orderId:record.orderId,
        replay:async value=>refusalSchema.safeParse(value).data ?? null },tx);
      if (!decision || decision.input.operationId!==operationId) return unknown();
      try {
        const row=await this.get(tx,actor,decision.input.agreementId);
        if (record.orderId!==(decision.action==="confirm" ? null : row.orderId)) return unknown();
        return await this.verifyRejection(tx,actor,row,decision,record.requestHash) ?? unknown();
      } catch (error) {
        if (error instanceof ConflictException) return unknown();
        throw error;
      }
    }
    if (!record.valid || record.status !== "succeeded") return unknown();
    const verified = await this.access.sources.foundation.idempotent.readReceipt({ tenantId, action: command, key, orderId: record.orderId,
      replay: async value => receiptSchema.safeParse(value).data ?? null },tx);
    if (!verified || verified.operationId !== operationId || verified.agreementId !== record.agreementId || verified.action !== record.action
      || verified.revision !== record.revision || verified.occurredAt !== record.occurredAt.toISOString()
      || (verified.orderId ?? null) !== record.orderId) return unknown();
    if (verified.action === "confirm" || verified.action === "renew" || verified.action === "reschedule"
      || verified.action==="termination_notice" || verified.action==="termination_withdraw") {
      if (!actor.client) throw new ForbiddenException("客户确认结果仅供本人核对");
    } else cyclePermit(actor, verified.action === "issue" ? CYCLE_BILL : verified.action === "allocate" || verified.action==="correct" ? CYCLE_RECONCILE
      : verified.action === "contact" ? CYCLE_CONTACT : CYCLE_MANAGE);
    if (verified.action==="correct") cyclePermit(actor,CYCLE_BILL);
    if (verified.action==="termination_record" && !cycleAllowed(actor,"rental-os:finance:view"))
      throw new ForbiddenException("终止复核须具备原单财务读权");
    let row: AgreementRow;
    try { row = await this.get(tx,actor,verified.agreementId); }
    catch (error) {
      if (error instanceof ConflictException) return unknown();
      throw error;
    }
    if (verified.revision > row.revision || verified.planHash !== row.planHash || verified.orderId && verified.orderId !== row.orderId) return unknown();
    if (verified.action==="draft" && verified.revision!==1) return unknown();
    if (verified.action==="withdraw" && (verified.revision!==2 || row.status!=="withdrawn"
      || verified.occurredAt!==row.updatedAt.toISOString() || record.requestHash!==hash({ action:"withdraw", input:{
        agreementId:row.id,revision:1,planHash:row.planHash,operationId,reason:record.evidence.reason} }))) return unknown();
    if (verified.action==="confirm" && (verified.revision!==2 || key!==row.orderKey)) return unknown();
    if (verified.action !== "draft" && verified.action !== "withdraw") {
      if (!row.orderId || verified.orderId !== row.orderId || !await this.orderBound(tx,actor,row)) return unknown();
      if (verified.action === "renew") {
        // 原申请的受理状态不可由当前补款状态替换。缺任一侧原件时不许可重发。
        try {
          const original=await originalCycleRenewal(tx,this,actor,row,verified.revision);
          if (!original || original.extensionId!==verified.extensionId || original.extensionState!==verified.extensionState) return unknown();
        } catch (error) {
          if (error instanceof ConflictException) return unknown();
          throw error;
        }
      } else if (verified.action==="reschedule_prepare" || verified.action==="reschedule") {
        try {
          const history=await cycleReschedules(tx,this,actor,row,verified.revision);
          const proposal=history.proposals.get(verified.proposalId!);
          if (!proposal || (verified.action==="reschedule_prepare" ? proposal.revision!==verified.revision
            : !history.reschedules.some(change=>change.appliedRevision===verified.revision && change.changeId===verified.changeId
              && change.proposalId===verified.proposalId))) return unknown();
          // 旧收据没有报价字段。只从其修订里的提案补回，保持原幂等账字节不变。
          return {...verified,quoteId:proposal.preview.quoteId,sourceHash:proposal.preview.sourceHash};
        } catch (error) { if (error instanceof ConflictException) return unknown(); throw error; }
      } else if (verified.action==="termination_notice" || verified.action==="termination_withdraw" || verified.action==="termination_record") {
        try {
          const history=await cycleTerminations(tx,actor,row,verified.revision);
          return hash(history.receipts.get(verified.revision))===hash(verified) ? verified : unknown();
        } catch (error) { if (error instanceof ConflictException) return unknown(); throw error; }
      } else if (verified.action !== "confirm") {
        // 只核到本次修订。之后的退款、冲正或下一期出账不改写这次办理的原结果。
        try {
          const ledger = await cycleLedger(tx,this,actor,row,verified.revision);
          if (verified.action==="correct") return ledger.correction?.revision===verified.revision
            && ledger.correction.changeId===verified.changeId ? verified : unknown();
          const bill = ledger.issued.find(b=>b.id===verified.billId && b.sequence===verified.sequence);
          if (!bill || (verified.action==="issue" ? bill.revision!==verified.revision
            : verified.action==="contact" ? ledger.contacts.get(bill.id)?.revision!==verified.revision
            : !ledger.allocations.get(bill.id)?.some(a=>a.allocationId===verified.allocationId))) return unknown();
        } catch (error) {
          if (error instanceof ConflictException) return unknown();
          throw error;
        }
      }
    }
    return verified;
  }
  async orderBound(tx: CycleTx, actor: CycleActor, row: AgreementRow) {
    return cycleOrderBound(tx,actor,row);
  }
  async record(tx: CycleTx, actor: CycleActor, request: object, receipt: RentalCycleReceipt, evidence: object,
    apply: () => Promise<void>): Promise<RentalCycleReceipt> {
    const key = cycleKey(actor,receipt.operationId), { tenantId, workspaceId } = actor;
    const result = await this.access.sources.foundation.idempotent.executeInTransaction<RentalCycleReceipt>({
      tenantId, key, fallbackKey:key, action:command, orderId:receipt.orderId ?? null, request,
      replay: async () => {
        const replay = await this.original(tx,actor,receipt.operationId,request);
        return replay?.state === "committed" ? replay : undefined;
      },
      run: async () => {
        // 首版协议由调用方在同一事务插入。后续修订只推进版本号，出账不能覆盖原计划或历史期。
        const at = postgresUtc(new Date(receipt.occurredAt));
        if (receipt.revision > 1 && await tx.$executeRaw(sql`UPDATE rental_cycle_agreements SET revision=${receipt.revision},"updatedAt"=${at}
          WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${receipt.agreementId}
          AND revision=${receipt.revision-1} AND "planHash"=${receipt.planHash} AND "updatedAt"<=${at}`) !== 1) throw cycleConflict();
        await tx.$executeRaw(sql`INSERT INTO rental_cycle_revisions ("tenantId","workspaceId","agreementId",revision,"actorId",audience,
          "operationKey","occurredAt",action,"requestHash",evidence) VALUES (${tenantId},${workspaceId},${receipt.agreementId},${receipt.revision},
          ${actor.userId},${actor.audience},${key},${at},${receipt.action},${hash(request)},CAST(${JSON.stringify({ ...evidence,receipt })} AS JSONB))`);
        await apply(); return receipt;
      }
    },tx);
    return result.result;
  }
}
