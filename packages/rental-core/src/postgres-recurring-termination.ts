/** 通知、撤回与实际交回复核共用原协议修订及官方收据。历史只核原版，不以当前余额重写旧结果。 */
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { cycleInputs, cycleOperation, cycleHash } from "./recurring-rental-validation";
import { cycleConflict, type CycleTx } from "./postgres-recurring-source";
import type { CycleActor } from "./recurring-rental-access";
import type { AgreementRow } from "./postgres-recurring-rental";
import type { RentalCycleReceipt } from "./recurring-rental";
import type { RentalCycleTerminationNotice, RentalCycleTerminationReview } from "./recurring-rental-termination";

const returnReference = z.object({action:z.enum(["order.inspection","order.handover"]),
  key:z.string().min(1),requestHash:cycleHash,returnedAt:z.string().datetime()}).strict();
const instant=z.string().datetime().refine(value=>Number.isFinite(Date.parse(value)));
export type CycleTerminationReturnReference = z.infer<typeof returnReference>;
export function cycleTerminationHash(scope:Pick<CycleActor,"tenantId"|"workspaceId">, review:RentalCycleTerminationReview) {
  const {sourceHash:_,observedAt:__,...basis}=review;
  return hash({tenantId:scope.tenantId,workspaceId:scope.workspaceId,basis});
}
type Revision = {revision:number;action:string;actorId:string;audience:string;operationKey:string;requestHash:string;
  occurredAt:Date;valid:boolean|null;evidence:Record<string,unknown>};

export async function cycleTerminations(tx:CycleTx, actor:Pick<CycleActor,"tenantId"|"workspaceId">, row:AgreementRow, through=row.revision) {
  if (!Number.isSafeInteger(through) || through<2 || through>row.revision) throw cycleConflict();
  const {tenantId,workspaceId}=actor;
  const entries=await tx.$queryRaw<Revision[]>(sql`
    SELECT v.revision,v.action,v."actorId",v.audience,v."operationKey",v."requestHash",v."occurredAt",v.evidence,
      r.status='succeeded' AND r."requestHash"=v."requestHash" AND r.response=v.evidence->'receipt' AS valid
    FROM rental_cycle_revisions v LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=v."tenantId"
      AND r."workspaceId"=v."workspaceId" AND r."orderId"=${row.orderId} AND r.action='recurring.agreement'
      AND r."idempotencyKey"=v."operationKey"
    WHERE v."tenantId"=${tenantId} AND v."workspaceId"=${workspaceId} AND v."agreementId"=${row.id}
      AND v.revision<=${through} AND v.action IN ('termination_notice','termination_withdraw','termination_record')
    ORDER BY v.revision LIMIT 367`);
  if (entries.length>366) throw cycleConflict();
  const timeline=new Map<number,number>(), notices:RentalCycleTerminationNotice[]=[], receipts=new Map<number,RentalCycleReceipt>();
  const returns:CycleTerminationReturnReference[]=[];
  let active:RentalCycleTerminationNotice|undefined;
  for (const entry of entries) {
    const {revision,action,actorId,audience,operationKey,requestHash,occurredAt,evidence}=entry;
    const schema=action==="termination_notice" ? cycleInputs.terminationNotice
      : action==="termination_withdraw" ? cycleInputs.terminationWithdraw : cycleInputs.terminationRecord;
    const input=schema.safeParse(evidence.input).data;
    if (!entry.valid || !input || !row.orderId || !row.confirmedAt || !Number.isFinite(occurredAt.getTime())
      || occurredAt<row.confirmedAt || occurredAt>row.updatedAt || revision<3 || revision>through || timeline.has(revision)
      || input.revision+1!==revision || input.agreementId!==row.id || input.planHash!==row.planHash
      || !cycleOperation.safeParse(input.operationId).success || !actorId
      || operationKey!=="cycle:"+hash([tenantId,workspaceId,audience,actorId,input.operationId])
      || requestHash!==hash({action,input})) throw cycleConflict();
    const personal=audience==="client" && actorId===row.customerId;
    const noticeRevision=action==="termination_notice" ? revision : "noticeRevision" in input ? input.noticeRevision : 0;
    const receipt:RentalCycleReceipt={state:"committed",action:action as RentalCycleReceipt["action"],
      agreementId:row.id,revision,planHash:row.planHash,orderId:row.orderId,operationId:input.operationId,
      occurredAt:occurredAt.toISOString(),noticeRevision,
      ...("sourceHash" in input ? {sourceHash:input.sourceHash} : {})};
    if (action==="termination_notice" && "requestedReturnAt" in input) {
      const scheduledEndAt=instant.safeParse(evidence.scheduledEndAt).data;
      if (!personal || active && !active.withdrawn || notices.some(notice=>notice.recorded)
        || !scheduledEndAt || Date.parse(input.requestedReturnAt)<row.confirmedAt.getTime()
        || input.requestedReturnAt>=scheduledEndAt || evidence.termsHash!==hash(row.plan.terms.termination)
        || hash(evidence)!==hash({input,termsHash:hash(row.plan.terms.termination),scheduledEndAt,receipt})) throw cycleConflict();
      active={revision,notifiedAt:receipt.occurredAt,requestedReturnAt:input.requestedReturnAt,reason:input.reason};
      notices.push(active);
    } else if (action==="termination_withdraw" && "reason" in input) {
      if (!personal || !active || active.revision!==noticeRevision || active.withdrawn || active.recorded
        || hash(evidence)!==hash({input,receipt})) throw cycleConflict();
      active.withdrawn={revision,recordedAt:receipt.occurredAt,reason:input.reason};
    } else if (action==="termination_record" && "sourceHash" in input) {
      const preview=evidence.preview as RentalCycleTerminationReview|undefined;
      const ref=returnReference.safeParse(evidence.returnReference).data;
      if (!["operator","staff"].includes(audience) || !active || active.revision!==noticeRevision || active.withdrawn || active.recorded
        || !preview || !ref || preview.agreementId!==row.id || preview.revision!==input.revision || preview.planHash!==row.planHash
        || preview.orderId!==row.orderId || preview.currency!==row.plan.currency || preview.terms!==row.plan.terms.termination
        || preview.mode!=="return" || preview.buyout!=="not_configured" || preview.canRecord!==true
        || preview.notice?.revision!==noticeRevision || hash(preview.notice)!==hash(active)
        || preview.remainingQuantity!==0 || preview.returnRecordedAt!==ref.returnedAt
        || !(Date.parse(ref.returnedAt)>=row.confirmedAt.getTime() && Date.parse(ref.returnedAt)<=occurredAt.getTime())
        || !(Date.parse(preview.observedAt)>=row.confirmedAt.getTime() && Date.parse(preview.observedAt)<=occurredAt.getTime())
        || !cycleHash.safeParse(preview.basisVersion).success || preview.sourceHash!==input.sourceHash
        || cycleTerminationHash(actor,preview)!==input.sourceHash
        || hash(evidence)!==hash({input,preview,returnReference:ref,receipt})) throw cycleConflict();
      returns.push(ref);
      active.recorded={revision,recordedAt:receipt.occurredAt,returnRecordedAt:ref.returnedAt,sourceHash:input.sourceHash};
    } else throw cycleConflict();
    timeline.set(revision,occurredAt.getTime()); receipts.set(revision,receipt);
  }
  if (returns.length) {
    const [proof]=await tx.$queryRaw<Array<{valid:boolean}>>(sql`
      SELECT NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(returns)}::jsonb)
        AS wanted(action text,key text,"requestHash" text,"returnedAt" text)
        WHERE NOT EXISTS (SELECT 1 FROM rental_order_idempotency_records r
          LEFT JOIN rental_inspection_records i ON r.action='order.inspection' AND i."tenantId"=r."tenantId"
            AND i."workspaceId"=r."workspaceId" AND i."orderId"=r."orderId" AND i.id=r.response#>>'{inspection,id}' AND i.stage='return'
          CROSS JOIN LATERAL (SELECT CASE WHEN r.action='order.inspection' THEN r.response->'order' ELSE r.response END AS body) s
          WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId} AND r."orderId"=${row.orderId}
            AND r.action=wanted.action AND r."idempotencyKey"=wanted.key AND r."requestHash"=wanted."requestHash"
            AND r.status='succeeded' AND s.body->>'id'=${row.orderId} AND s.body->>'tenantId'=${tenantId}
            AND s.body->>'customerId'=${row.customerId} AND s.body->>'quoteId'=${row.quoteId}
            AND s.body->>'status'='settling' AND s.body->>'updatedAt'=wanted."returnedAt"
            AND CASE WHEN r.action='order.inspection' THEN i.id IS NOT NULL AND r.response#>>'{inspection,stage}'='return'
              ELSE s.body#>'{ruleSnapshot,fulfillment,returnInspectionRequired}'='false'::jsonb END)) AS valid`);
    if (proof?.valid!==true) throw cycleConflict();
  }
  return {notices,timeline,receipts,active:active && !active.withdrawn ? active : undefined};
}
