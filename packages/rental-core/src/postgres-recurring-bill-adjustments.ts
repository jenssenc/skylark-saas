/** 原出账、改期差额和应付日投影。原单只记一次差额，本处不新增应收、收款或退款。 */
import { sqltag as sql } from "@prisma/client/runtime/library";
import { sumMoney } from "./money";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { cycleConflict, type CycleScope, type CycleTx } from "./postgres-recurring-source";
import type { AgreementRow } from "./postgres-recurring-rental";
import { cycleOperation } from "./recurring-rental-validation";
import type { RentalCyclePeriod, RentalCyclePlan, RentalCycleReschedule, RentalCycleRescheduleBillAdjustment } from "./recurring-rental";

export type CycleIssue = {
  id:string; sequence:number; revision:number; issuedAt:Date; currency:string; amount:string;
  startAt:Date; endAt:Date; dueAt:Date; period:RentalCyclePeriod;
  scheduleRevision:number|null; scheduledStartAt:Date|null; scheduledEndAt:Date|null; scheduledDueAt:Date;
};

/** 只用原出账修订和同一经办人的成功收据。任一侧单独存在都不能算未出账。 */
export async function readCycleIssues(tx:Pick<CycleTx,"$queryRaw">, {tenantId,workspaceId}:CycleScope, row:AgreementRow, through:number) {
  const {orderId}=row;
  if (!orderId || !row.confirmedAt || through<2 || through>row.revision) throw cycleConflict();
  const bills=await tx.$queryRaw<(CycleIssue & {actorId:string; audience:string; operationId:string; operationKey:string;
    requestHash:string; evidence:unknown; valid:boolean})[]>(sql`WITH issued AS (
      SELECT * FROM rental_cycle_bills WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
        AND "agreementId"=${row.id} AND revision<=${through}
    ), originals AS (
      SELECT * FROM rental_cycle_revisions WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
        AND "agreementId"=${row.id} AND revision<=${through} AND action='issue'
    ) SELECT b.id,b.sequence,b.revision,b."issuedAt",b.currency,b.amount::text AS amount,
      COALESCE(b."issuedStartAt",b."startAt") AS "startAt",COALESCE(b."issuedEndAt",b."endAt") AS "endAt",
      COALESCE(b."issuedDueAt",b."dueAt") AS "dueAt",b."scheduleRevision",b."startAt" AS "scheduledStartAt",
      b."endAt" AS "scheduledEndAt",b."dueAt" AS "scheduledDueAt",
      v."actorId",v.audience,v."operationKey",v."requestHash",v.evidence,v.evidence->'period' AS period,
      r.response->>'operationId' AS "operationId",(b."orderId"=${orderId} AND v."occurredAt"=b."issuedAt"
        AND r.status='succeeded' AND r."requestHash"=v."requestHash" AND r.response=v.evidence->'receipt') AS valid
    FROM issued b FULL JOIN originals v ON v.revision=b.revision
    LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=v."tenantId" AND r."workspaceId"=v."workspaceId"
      AND r."orderId"=b."orderId" AND r.action='recurring.agreement' AND r."idempotencyKey"=v."operationKey"
    ORDER BY b.sequence LIMIT 367`);
  if (bills.length>366) throw cycleConflict();
  for (const [i,b] of bills.entries()) {
    const {period,revision,actorId,audience,operationId,sequence}=b;
    if (!b.valid || !period || !actorId || (audience!=="operator" && audience!=="staff") || !cycleOperation.safeParse(operationId).success
      || b.operationKey!=="cycle:"+hash([tenantId,workspaceId,audience,actorId,operationId])
      || revision<=(bills[i-1]?.revision ?? 2) || sequence!==i+1 || period.sequence!==sequence || b.currency!==row.plan.currency
      || b.startAt.toISOString()!==period.startAt || b.endAt.toISOString()!==period.endAt || b.dueAt.toISOString()!==period.dueAt
      || b.issuedAt<(bills[i-1]?.issuedAt ?? row.confirmedAt) || !(Date.parse(period.issueAt)<=b.issuedAt.getTime())
      || Number(b.amount)!==period.amount || !Number.isFinite(period.amount) || period.amount<0) throw cycleConflict();
    const version={agreementId:row.id,planHash:row.planHash,operationId,revision:revision-1};
    const receipt={...version,revision,state:"committed",action:"issue",orderId,sequence,billId:b.id,occurredAt:b.issuedAt.toISOString()};
    if (b.requestHash!==hash({action:"issue",input:{...version,sequence}})
      || hash(b.evidence)!==hash({period,quoteHash:row.quoteHash,receipt})) throw cycleConflict();
  }
  return bills.map(({id,sequence,revision,issuedAt,currency,amount,startAt,endAt,dueAt,period,
    scheduleRevision,scheduledStartAt,scheduledEndAt,scheduledDueAt}):CycleIssue=>({
    id,sequence,revision,issuedAt,currency,amount,startAt,endAt,dueAt,period,
    scheduleRevision,scheduledStartAt,scheduledEndAt,scheduledDueAt}));
}

/** 改期只在未领取且无续租、无其他变更的原单开放。先按修订还原出账时的计划，再对上次生效版算差额。 */
export function cycleBillAdjustments(issues:readonly CycleIssue[], initial:RentalCyclePlan, changes:readonly RentalCycleReschedule[],
  before:RentalCyclePlan, after:RentalCyclePlan, revision:number):RentalCycleRescheduleBillAdjustment[]|undefined {
  const rows:RentalCycleRescheduleBillAdjustment[]=[];
  let prior=0, source=initial.periods;
  for (const bill of issues) {
    if (bill.revision>revision) break;
    while (prior<changes.length && changes[prior].appliedRevision<bill.revision) source=changes[prior++].periods;
    const i=bill.sequence-1, old=before.periods[i] ?? null, next=after.periods[i] ?? null;
    if (!source[i] || hash(bill.period)!==hash(source[i])) throw cycleConflict();
    rows.push({billId:bill.id,sequence:bill.sequence,issuedRevision:bill.revision,before:old,after:next,
      differenceAmount:sumMoney([next?.amount ?? 0,-(old?.amount ?? 0)])});
  }
  if (!rows.length) return;
  const total=sumMoney([...rows.map(r=>r.differenceAmount),...after.periods.slice(rows.length).map(p=>p.amount),
    ...before.periods.slice(rows.length).map(p=>-p.amount)]);
  if (initial.currency!==after.currency || before.currency!==after.currency || total!==sumMoney([after.rent,-before.rent])
    || total!==sumMoney([after.payable,-before.payable])) throw cycleConflict();
  return rows;
}

/** 只有当前全链才与可变索引对照。旧收据在其自身修订处停止，禁止套用后来生效的日期。 */
export function cycleBillProjection(bill:CycleIssue, last:RentalCycleReschedule|undefined, current:boolean) {
  const change=last && last.appliedRevision>bill.revision ? last : undefined;
  const adjustment=change?.issuedAdjustments?.[bill.sequence-1];
  if (change && (!adjustment || adjustment.billId!==bill.id || adjustment.issuedRevision!==bill.revision)) throw cycleConflict();
  const active=adjustment ? adjustment.after : bill.period;
  const dates=active ?? bill.period;
  if (current && (bill.scheduleRevision!==(change?.appliedRevision ?? null)
    || bill.scheduledStartAt?.toISOString()!==active?.startAt || bill.scheduledEndAt?.toISOString()!==active?.endAt
    || bill.scheduledDueAt.toISOString()!==dates.dueAt)) throw cycleConflict();
  return {...bill, stopped:active===null,
    startAt:new Date(dates.startAt),endAt:new Date(dates.endAt),dueAt:new Date(dates.dueAt)};
}

/** 在插入本人确认修订的原事务内移动唯一索引。前后相邻期间可能互占旧区间，先同时腾出所有旧键。 */
export async function applyCycleBillSchedule(tx:CycleTx, {tenantId,workspaceId}:CycleScope, row:AgreementRow,
  adjustments:RentalCycleRescheduleBillAdjustment[]|undefined) {
  if (!adjustments?.length) return;
  const revision=row.revision+1;
  const scope=sql`b."tenantId"=${tenantId} AND b."workspaceId"=${workspaceId} AND b."agreementId"=${row.id} AND b."orderId"=${row.orderId}`;
  if (await tx.$executeRaw(sql`UPDATE rental_cycle_bills b SET "scheduleRevision"=${revision},
      "issuedStartAt"=COALESCE(b."issuedStartAt",b."startAt"),"issuedEndAt"=COALESCE(b."issuedEndAt",b."endAt"),
      "issuedDueAt"=COALESCE(b."issuedDueAt",b."dueAt"),"dueAt"=COALESCE(b."issuedDueAt",b."dueAt"),
      "startAt"=NULL,"endAt"=NULL WHERE ${scope}
      AND b.revision<${revision} AND (b."scheduleRevision" IS NULL OR b."scheduleRevision"<${revision})`)!==adjustments.length) throw cycleConflict();
  const dates=adjustments.map(({billId,sequence,issuedRevision,after})=>({id:billId,sequence,revision:issuedRevision,
    start_at:after?.startAt,end_at:after?.endAt,due_at:after?.dueAt}));
  if (await tx.$executeRaw(sql`UPDATE rental_cycle_bills b SET "startAt"=p.start_at AT TIME ZONE 'UTC',
      "endAt"=p.end_at AT TIME ZONE 'UTC',"dueAt"=COALESCE(p.due_at AT TIME ZONE 'UTC',b."issuedDueAt")
    FROM jsonb_to_recordset(CAST(${JSON.stringify(dates)} AS jsonb))
      AS p(id text,sequence integer,revision integer,start_at timestamptz,end_at timestamptz,due_at timestamptz)
    WHERE ${scope} AND b.id=p.id AND b.sequence=p.sequence AND b.revision=p.revision AND b."scheduleRevision"=${revision}`)!==dates.length)
    throw cycleConflict();
}
