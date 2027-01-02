/** 改期原件：经办提案与本人确认分开；只读取确切修订、原变更和原报价消费，不由日期漂移补完成。 */
import { ConflictException, ForbiddenException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { roundMoney } from "./money";
import { postgresUtc } from "./postgres-utc";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { cycleClock, cycleQuote, frozenCycleQuote, type CycleTx, type CycleScope } from "./postgres-recurring-source";
import { cycleConflict, cycleKey, type AgreementRow, type CycleStore } from "./postgres-recurring-rental";
import { cycleInputs } from "./recurring-rental-validation";
import { cycleBillAdjustments, cycleBillProjection, readCycleIssues } from "./postgres-recurring-bill-adjustments";
import type { CycleActor } from "./recurring-rental-access";
import type { RentalQuoteSnapshotV1, RescheduleRentalOrderChangeRequest } from "./contracts";
import type { RentalCyclePlan, RentalCycleReceipt, RentalCycleReschedule, RentalCycleReschedulePreview,
  RentalCycleReschedulePrepareInput, RentalCycleRescheduleQuery, RentalCycleRescheduleInput } from "./recurring-rental";

export type CycleRescheduleProposal = { proposalId:string; revision:number; occurredAt:string; operatorId:string;
  input:RentalCycleReschedulePrepareInput; preview:RentalCycleReschedulePreview; plan:RentalCyclePlan; quoteHash:string };
type Revision = { revision:number; action:string; actorId:string; audience:"staff"|"operator"|"client";
  idempotencyKey:string; requestHash:string; occurredAt:Date; evidence:unknown; receipt:unknown; original:boolean };
const nativeKey = (row:AgreementRow,proposalId:string) => `cycle-reschedule:${hash([row.id,proposalId])}`;
export const cycleRescheduleProposalId = (row:AgreementRow,actor:Pick<CycleActor,"tenantId"|"workspaceId"|"audience"|"userId">,operationId:string,revision:number) =>
  `cycle-reschedule:${hash([row.id,cycleKey(actor,operationId),revision])}`;
const sourceHash = (preview:Omit<RentalCycleReschedulePreview,"sourceHash"|"expiresAt"> & {expiresAt?:string},quoteHash:string,plan:RentalCyclePlan) => hash({preview,quoteHash,plan});
const expiresAt=(plan:RentalCyclePlan)=>new Date(Math.min(Date.parse(plan.expiresAt),Date.parse(plan.startAt))).toISOString();
const termsFor = (row:AgreementRow,quoteId:string) => ({...row.plan.terms,quoteId});
const pricingBasis = (quote:RentalQuoteSnapshotV1) => hash({version:quote.pricingPlanVersion,
  priceVersionId:quote.priceVersionId,priceVersion:quote.priceVersion,calendarVersion:quote.calendarVersion,
  rates:quote.rateSnapshot,context:quote.pricingContext});
function nativeInput(row:AgreementRow,proposal:CycleRescheduleProposal):RescheduleRentalOrderChangeRequest {
  return {type:"reschedule",quoteId:proposal.preview.quoteId,agreementId:row.id,proposalId:proposal.proposalId,
    sourceHash:proposal.preview.sourceHash,expectedUpdatedAt:proposal.preview.expectedUpdatedAt,
    customerConfirmed:true,reason:proposal.input.reason};
}

/** 即使没有账单，改期也须具有独立可回读原件。草案不改变排期；只有完整已提交链条才替换未来周期。 */
export function cycleReschedules(tx:CycleTx,store:CycleStore,actor:CycleActor,row:AgreementRow,through=row.revision) {
  return readCycleReschedules(tx,actor,row,id=>store.access.sources.foundation.businessFacts.findQuote(actor.tenantId,id,tx),through);
}

/** 计价复用同一完整原件链；不取得周期管理权限，不另开事务或反向取得协议锁。 */
export async function readCycleReschedules(tx:Pick<CycleTx,"$queryRaw">,actor:CycleScope,row:AgreementRow,
  findQuote:(id:string)=>Promise<RentalQuoteSnapshotV1|undefined>,through=row.revision) {
  const {tenantId,workspaceId}=actor;
  const revisions=await tx.$queryRaw<Revision[]>(sql`SELECT v.revision,v.action,v."actorId",v.audience,v."operationKey" AS "idempotencyKey",
    v."requestHash",v."occurredAt",v.evidence,v.evidence->'receipt' AS receipt,
    (r.id IS NOT NULL AND r.status='succeeded' AND r."requestHash"=v."requestHash" AND r.response=v.evidence->'receipt'
      AND r."orderId"=${row.orderId}) AS original
    FROM rental_cycle_revisions v LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=v."tenantId"
      AND r."workspaceId"=v."workspaceId" AND r.action='recurring.agreement' AND r."idempotencyKey"=v."operationKey"
    WHERE v."tenantId"=${tenantId} AND v."workspaceId"=${workspaceId} AND v."agreementId"=${row.id}
      AND v.revision<=${through} AND v.action IN ('reschedule_prepare','reschedule') ORDER BY v.revision LIMIT 367`);
  if (revisions.length>366 || !row.orderId) { if (revisions.length) throw cycleConflict(); }
  let plan=row.plan, payable=plan.payable, expectedStart=plan.startAt, expectedEnd=plan.endAt;
  const originalQuote=revisions.length ? await findQuote(row.quoteId) : undefined;
  if (revisions.length && !originalQuote) throw cycleConflict();
  const issues=revisions.length ? await readCycleIssues(tx,actor,row,through) : undefined;
  const proposals=new Map<string,CycleRescheduleProposal>(), reschedules:RentalCycleReschedule[]=[], timeline=new Map<number,number>();
  for (const revision of revisions) {
    const evidence=revision.evidence as Record<string,unknown>, receipt=revision.receipt as RentalCycleReceipt;
    if (!revision.original || !evidence || !receipt || receipt.action!==revision.action || receipt.revision!==revision.revision
      || receipt.agreementId!==row.id || receipt.planHash!==row.planHash || receipt.orderId!==row.orderId || receipt.occurredAt!==revision.occurredAt.toISOString()
      || cycleKey({...actor,userId:revision.actorId,audience:revision.audience},receipt.operationId)!==revision.idempotencyKey)
      throw cycleConflict();
    timeline.set(revision.revision,revision.occurredAt.getTime());
    if (revision.action==="reschedule_prepare") {
      const parsed=cycleInputs.reschedulePrepare.safeParse(evidence.input), preview=evidence.preview as RentalCycleReschedulePreview;
      const proposed=evidence.plan as RentalCyclePlan, quoteHash=evidence.quoteHash;
      if (!parsed.success || revision.audience==="client" || typeof quoteHash!=="string" || !preview || !proposed
        || parsed.data.operatorConfirmed!==true || parsed.data.operationId!==receipt.operationId
        || receipt.proposalId!==cycleRescheduleProposalId(row,{...actor,userId:revision.actorId,audience:revision.audience},receipt.operationId,revision.revision)
        || proposals.has(receipt.proposalId!)
        || parsed.data.agreementId!==row.id || parsed.data.planHash!==row.planHash || parsed.data.revision+1!==revision.revision
        || parsed.data.sourceHash!==preview.sourceHash || parsed.data.quoteId!==preview.quoteId
        || preview.agreementId!==row.id || preview.planHash!==row.planHash || preview.revision!==parsed.data.revision
        || preview.originalStartAt!==expectedStart || preview.originalEndAt!==expectedEnd
        || preview.startAt!==proposed.startAt || preview.endAt!==proposed.endAt || preview.payableAmount!==proposed.payable
        || preview.differenceAmount!==roundMoney(proposed.payable-payable)
        || preview.additionalAmount!==Math.max(0,preview.differenceAmount) || preview.refundReviewAmount!==Math.max(0,-preview.differenceAmount)
        || preview.currency!==proposed.currency || preview.orderId!==row.orderId || preview.inventory!=="recheck_on_confirm"
        || hash(preview.periods)!==hash(proposed.periods) || proposed.terms.quoteId!==preview.quoteId
        || hash({...proposed.terms,quoteId:row.quoteId})!==hash(row.plan.terms)
        || hash({action:revision.action,input:parsed.data})!==revision.requestHash) throw cycleConflict();
      const {sourceHash:declared,...basis}=preview;
      if (sourceHash(basis,quoteHash,proposed)!==declared) throw cycleConflict();
      const quoted=await findQuote(preview.quoteId);
      const quote=frozenCycleQuote(actor,termsFor(row,preview.quoteId),quoted,proposed);
      if (!quoted || pricingBasis(quoted)!==pricingBasis(originalQuote!)) throw cycleConflict();
      // 同毫秒出账与改期按协议原修订排序。后开的单据不进入早先的提案或其签名。
      const adjustments=cycleBillAdjustments(issues!,row.plan,reschedules,plan,quote.plan,preview.revision);
      if (adjustments ? !preview.issuedAdjustments || hash(preview.issuedAdjustments)!==hash(adjustments)
        : preview.issuedAdjustments!==undefined) throw cycleConflict();
      if (preview.expiresAt!==undefined && preview.expiresAt!==expiresAt(proposed))throw cycleConflict();
      if (quote.quoteHash!==quoteHash || hash(quote.plan)!==hash(proposed) || quote.customerId!==row.customerId
        || hash(quote.places)!==hash(row.places)) throw cycleConflict();
      proposals.set(receipt.proposalId!,{proposalId:receipt.proposalId!,revision:revision.revision,occurredAt:receipt.occurredAt,
        operatorId:revision.actorId,input:parsed.data,preview,plan:proposed,quoteHash});
      continue;
    }
    const parsed=cycleInputs.reschedule.safeParse(evidence.input), proposal=parsed.success ? proposals.get(parsed.data.proposalId) : undefined;
    if (!parsed.success || !proposal || revision.audience!=="client" || revision.actorId!==row.customerId
      || proposal.revision+1!==revision.revision || parsed.data.revision!==proposal.revision || parsed.data.agreementId!==row.id
      || parsed.data.planHash!==row.planHash || parsed.data.operationId!==receipt.operationId
      || (proposal.plan.terms.proration==="whole_period")!==(parsed.data.acceptWholePeriod===true)
      || !!proposal.plan.enterprisePayer!==(parsed.data.acceptEnterprisePayer===true)
      || parsed.data.sourceHash!==proposal.preview.sourceHash || receipt.proposalId!==proposal.proposalId || !receipt.changeId
      || hash({action:revision.action,input:parsed.data})!==revision.requestHash) throw cycleConflict();
    const input=nativeInput(row,proposal), key=nativeKey(row,proposal.proposalId);
    const [native]=await tx.$queryRaw<Array<{valid:boolean}>>(sql`SELECT true AS valid
      FROM rental_order_changes c JOIN rental_order_idempotency_records r ON r."tenantId"=c."tenantId" AND r."workspaceId"=c."workspaceId"
        AND r.action='order.change.reschedule' AND r."idempotencyKey"=c."idempotencyKey" AND r.status='succeeded'
      JOIN rental_quotes q ON q."tenantId"=c."tenantId" AND q."workspaceId"=c."workspaceId" AND q.id=${proposal.preview.quoteId}
      WHERE c."tenantId"=${tenantId} AND c."workspaceId"=${workspaceId} AND c."orderId"=${row.orderId} AND c.id=${receipt.changeId}
        AND c.type='reschedule' AND c.status='applied' AND c."idempotencyKey"=${key}
        AND c.request=CAST(${JSON.stringify(input)} AS JSONB) AND c."requestedBy"=${proposal.operatorId} AND c."appliedBy"=${row.customerId}
        AND c."appliedAt"=${postgresUtc(revision.occurredAt)} AND c."requestedAt"=c."appliedAt" AND c."createdAt"=c."appliedAt"
        AND c."refundAmount"=${proposal.preview.refundReviewAmount}
        AND c."additionalAmount"=${proposal.preview.additionalAmount} AND c."depositDelta"=0 AND c."preAuthDelta"=0
        AND c."beforeSnapshot"->>'startAt'=${expectedStart} AND c."beforeSnapshot"->>'effectiveEndAt'=${expectedEnd}
        AND c."beforeSnapshot"->>'endAt'=${row.plan.endAt} AND (c."beforeSnapshot"->>'finalPayableAmount')::numeric=${payable}
        AND c."afterSnapshot"->>'startAt'=${proposal.plan.startAt} AND c."afterSnapshot"->>'effectiveEndAt'=${proposal.plan.endAt}
        AND c."afterSnapshot"->>'endAt'=${row.plan.endAt} AND (c."afterSnapshot"->>'finalPayableAmount')::numeric=${proposal.plan.payable}
        AND r.response->'order'->>'customerId'=${row.customerId} AND r."orderId"=c."orderId"
        AND r."requestHash"=${hash({orderId:row.orderId,input})} AND r.response->'change'->>'id'=c.id
        AND r.response->'change'->'request'=c.request AND r.response->'change'->'beforeSnapshot'=c."beforeSnapshot"
        AND r.response->'change'->'afterSnapshot'=c."afterSnapshot"
        AND r.response->'change'->'diff'=c.diff AND r.response->'change'->>'type'=c.type
        AND r.response->'change'->>'status'=c.status AND r.response->'change'->>'orderId'=c."orderId"
        AND r.response->'change'->>'requestedBy'=c."requestedBy" AND r.response->'change'->>'appliedBy'=c."appliedBy"
        AND r.response->'change'->>'appliedAt'=${receipt.occurredAt}
        AND c."beforeSnapshot"->>'updatedAt'=${proposal.preview.expectedUpdatedAt}
        AND c."afterSnapshot"->>'updatedAt'=${receipt.occurredAt}
        AND r.response->'order'->>'startAt'=${proposal.plan.startAt}
        AND r.response->'order'->>'endAt'=${row.plan.endAt} AND r.response->'order'->>'effectiveEndAt'=${proposal.plan.endAt}
        AND (r.response->'order'->>'finalPayableAmount')::numeric=${proposal.plan.payable}
        AND c.diff=CAST(${JSON.stringify({quoteId:proposal.preview.quoteId,sourceHash:proposal.preview.sourceHash,
          agreementId:row.id,proposalId:proposal.proposalId,differenceAmount:proposal.preview.differenceAmount,
          funding:"unchanged",originalQuoteId:row.quoteId})} AS JSONB)
        AND q."consumedOrderId"=c."orderId" AND q."consumedAt"=c."appliedAt"`);
    if (!native?.valid) throw cycleConflict();
    plan=proposal.plan; payable=plan.payable; expectedStart=plan.startAt; expectedEnd=plan.endAt;
    reschedules.push({...proposal.preview,expiresAt:expiresAt(proposal.plan),proposalId:proposal.proposalId,changeId:receipt.changeId,appliedAt:receipt.occurredAt,appliedRevision:revision.revision});
  }
  // 逐笔穷尽已生效改期，拒绝/未生效记录不进入计价链；孤儿已生效原件仍须拒绝。
  // 历史收据仅核其原序号以前；当前视图须逐笔穷尽。
  const last=reschedules.at(-1);
  if (issues && through===row.revision) for (const bill of issues) cycleBillProjection(bill,last,true);
  if (row.orderId && (through===row.revision || last)) {
    const native=await tx.$queryRaw<Array<{id:string;status:string}>>(sql`SELECT c.id,c.status FROM rental_order_changes c
      WHERE c."tenantId"=${tenantId} AND c."workspaceId"=${workspaceId} AND c."orderId"=${row.orderId} AND c.type='reschedule' AND c.status='applied'
        AND (${through===row.revision} OR c.sequence<=(SELECT x.sequence FROM rental_order_changes x
          WHERE x."tenantId"=c."tenantId" AND x."workspaceId"=c."workspaceId" AND x."orderId"=c."orderId" AND x.id=${last?.changeId??null}))
      ORDER BY c.sequence LIMIT 367`);
    const expected=new Set(reschedules.map(item=>item.changeId));
    if (native.length!==expected.size || native.some(item=>item.status!=="applied" || !expected.has(item.id))) throw cycleConflict();
  }
  if (row.orderId && through===row.revision) {
    const [orphan]=await tx.$queryRaw<Array<{id:string}>>(sql`SELECT r.id FROM rental_order_idempotency_records r
      WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId} AND r."orderId"=${row.orderId}
        AND r.action='order.change.reschedule' AND r.status='succeeded' AND r.response#>>'{change,status}' IS DISTINCT FROM 'rejected'
        AND NOT EXISTS (SELECT 1 FROM rental_order_changes c WHERE c."tenantId"=r."tenantId" AND c."workspaceId"=r."workspaceId"
          AND c."orderId"=r."orderId" AND c.type='reschedule' AND c.status='applied'
          AND c."idempotencyKey"=r."idempotencyKey" AND c.id=r.response#>>'{change,id}') LIMIT 1`);
    if (orphan) throw cycleConflict();
  }
  const latest=[...proposals.values()].at(-1);
  return {plan,payable,reschedules,timeline,proposals,issues,
    proposal:latest?.revision===through ? {proposalId:latest.proposalId,preparedRevision:latest.revision,preparedAt:latest.occurredAt,
      reason:latest.input.reason,preview:{...latest.preview,expiresAt:expiresAt(latest.plan)}} : undefined};
}

export async function prepareCycleReschedule(tx:CycleTx,store:CycleStore,actor:CycleActor,row:AgreementRow,
  query:RentalCycleRescheduleQuery) {
  if (row.status!=="active" || !row.orderId || query.quoteId===row.quoteId) throw cycleConflict();
  const {tenantId,workspaceId}=actor, sources=store.access.sources;
  const order=await sources.primary.core.lockOrderForUpdate(tenantId,row.orderId,tx);
  if (!await store.orderBound(tx,actor,row)) throw cycleConflict();
  const history=await cycleReschedules(tx,store,actor,row);
  if (query.revision===row.revision && history.timeline.size>364) throw new ConflictException("改期原修订已达协议上限，须核对后续协议");
  if (order.startAt!==history.plan.startAt || (order.effectiveEndAt??order.endAt)!==history.plan.endAt
    || order.endAt!==row.plan.endAt || order.finalPayableAmount!==history.plan.payable) throw cycleConflict();
  await tx.$queryRaw(sql`SELECT id FROM rental_quotes WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${query.quoteId} FOR UPDATE`);
  const next=await cycleQuote(sources,tx,actor,termsFor(row,query.quoteId),true);
  if (next.customerId!==row.customerId || hash(next.places)!==hash(row.places)
    || hash(next.plan.enterprisePayer??null)!==hash(row.plan.enterprisePayer??null)) throw new ForbiddenException("改期不得更换客户、地点或企业付款主体");
  const quote=await sources.foundation.businessFacts.findQuote(tenantId,query.quoteId,tx);
  const originalQuote=await sources.foundation.businessFacts.findQuote(tenantId,row.quoteId,tx);
  if (!quote || !originalQuote || pricingBasis(quote)!==pricingBasis(originalQuote))
    throw new ConflictException("本次只改排期，须沿原冻结费率和日历版本报价，不能顺带换价或更换计价规则");
  await sources.primary.core.assertOrderRescheduleAvailable(tenantId,order,quote,tx);
  const at=await cycleClock(tx);
  if (Date.parse(next.plan.expiresAt)<=at.getTime() || Date.parse(next.plan.startAt)<=at.getTime()) throw cycleConflict();
  const difference=roundMoney(next.plan.payable-history.plan.payable);
  const issues=history.issues ?? await readCycleIssues(tx,actor,row,row.revision);
  if (!history.issues) for (const bill of issues) cycleBillProjection(bill,undefined,true);
  const issuedAdjustments=cycleBillAdjustments(issues,row.plan,history.reschedules,history.plan,next.plan,query.revision);
  const basis:Omit<RentalCycleReschedulePreview,"sourceHash">={...query,orderId:row.orderId,expectedUpdatedAt:order.updatedAt,
    originalStartAt:history.plan.startAt,originalEndAt:history.plan.endAt,startAt:next.plan.startAt,endAt:next.plan.endAt,expiresAt:expiresAt(next.plan),
    currency:next.plan.currency,payableAmount:next.plan.payable,differenceAmount:difference,additionalAmount:Math.max(0,difference),
    refundReviewAmount:Math.max(0,-difference),periods:next.plan.periods,inventory:"recheck_on_confirm",
    ...(issuedAdjustments?{issuedAdjustments}:{})};
  return {preview:{...basis,sourceHash:sourceHash(basis,next.quoteHash,next.plan)},plan:next.plan,quoteHash:next.quoteHash,quote};
}

/** 拒绝只证明该号在原协议上未办理。复查当时引用的报价或提案，不以今天的库存、过期或消费状态推断旧结果。 */
export async function refusedRescheduleSource(tx:CycleTx,store:CycleStore,actor:CycleActor,row:AgreementRow,
  input:RentalCycleRescheduleInput|RentalCycleReschedulePrepareInput,at:Date) {
  if (!row.orderId || input.revision<2) return;
  if ("proposalId" in input) {
    if (!actor.client || actor.userId!==row.customerId) return;
    const history=await cycleReschedules(tx,store,actor,row,input.revision);
    const proposal=history.proposals.get(input.proposalId);
    if (!proposal || proposal.revision!==input.revision || proposal.preview.sourceHash!==input.sourceHash
      || Date.parse(proposal.occurredAt)>at.getTime()) return;
    return hash([row.orderId,proposal.proposalId,proposal.quoteHash,proposal.preview.sourceHash]);
  }
  if (actor.client || input.quoteId===row.quoteId) return;
  const quote=await cycleQuote(store.access.sources,tx,actor,termsFor(row,input.quoteId),false);
  if (quote.customerId!==row.customerId || hash(quote.places)!==hash(row.places)
    || hash(quote.plan.enterprisePayer??null)!==hash(row.plan.enterprisePayer??null)) return;
  return hash([row.orderId,input.quoteId,quote.quoteHash,input.sourceHash]);
}

/** 只读复核在原生改期写入以前结束。调用方只能对这一段明确的业务冲突出拒绝收据。 */
export async function checkCycleReschedule(tx:CycleTx,store:CycleStore,actor:CycleActor,row:AgreementRow,input:RentalCycleRescheduleInput) {
  if (!actor.client || actor.userId!==row.customerId || !row.orderId) throw new ForbiddenException("改期须由原用单客户本人确认");
  const history=await cycleReschedules(tx,store,actor,row), proposal=history.proposals.get(input.proposalId);
  if (!proposal || proposal.revision!==row.revision || proposal.preview.sourceHash!==input.sourceHash) throw cycleConflict();
  if ((proposal.plan.terms.proration==="whole_period")!==(input.acceptWholePeriod===true)
    || !!proposal.plan.enterprisePayer!==(input.acceptEnterprisePayer===true)) throw new ConflictException("须确认本次整期计费及企业付款告知");
  const fresh=await prepareCycleReschedule(tx,store,actor,row,{agreementId:row.id,revision:proposal.preview.revision,
    planHash:row.planHash,quoteId:proposal.preview.quoteId});
  // 旧原件没有显示用截止字段时，保留其原 sourceHash；截止仍由本次锁内原报价/计划重核。
  const {expiresAt:_expiresAt,sourceHash:_sourceHash,...legacyBasis}=fresh.preview;
  const freshPreview=proposal.preview.expiresAt===undefined
    ? {...legacyBasis,sourceHash:sourceHash(legacyBasis,fresh.quoteHash,fresh.plan)} : fresh.preview;
  if (hash(freshPreview)!==hash(proposal.preview) || hash(fresh.plan)!==hash(proposal.plan)) throw cycleConflict();
  return {fresh,proposal};
}

export async function applyCycleReschedule(tx:CycleTx,store:CycleStore,actor:CycleActor,row:AgreementRow,
  {fresh,proposal}:Awaited<ReturnType<typeof checkCycleReschedule>>) {
  if (!actor.client || !row.orderId || actor.userId!==row.customerId || proposal.revision!==row.revision
    || proposal.preview.agreementId!==row.id || proposal.preview.orderId!==row.orderId) throw cycleConflict();
  const sources=store.access.sources, request=nativeInput(row,proposal), key=nativeKey(row,proposal.proposalId);
  const result=await sources.foundation.idempotent.executeInTransaction({tenantId:actor.tenantId,action:"order.change.reschedule",key,fallbackKey:key,
    request:{orderId:row.orderId,input:request},orderId:row.orderId,
    run:()=>sources.primary.core.applyOrderReschedule(actor.tenantId,row.orderId!,fresh.quote,request,
      {idempotencyKey:key,requestedBy:proposal.operatorId,appliedBy:actor.userId},tx),replay:async()=>undefined},tx);
  const at=new Date(result.result.change.appliedAt!);
  if (!await sources.foundation.businessFacts.consumeQuoteIfAvailable(actor.tenantId,fresh.quote.id,row.orderId,at.toISOString(),tx)
    || Date.parse(fresh.quote.expiresAt)<=(await cycleClock(tx)).getTime()) throw cycleConflict();
  return {result:result.result,at,proposal};
}
