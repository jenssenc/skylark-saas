/** 需求行保留原内容，队列按当前可办理条件定位。锁、范围、快照和原收据均沿调用者事务。 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, UnprocessableEntityException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { postgresUtc } from "./postgres-utc";
import type { RentalIdempotentActionService } from "./postgres-idempotent-actions";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { assertPlaces, waitActor, WaitAuthority, type WaitActor, type WaitScope, type WaitTx } from "./waitlist-authority";
import { WAITLIST_NOTIFY, WAITLIST_OMISSION_REASONS, type WaitlistBatchOmission } from "./waitlist";
import { waitEmployeeKey, waitKey, waitOrderProof, waitQuoteProof, waitSelectionBound, waitTradeStarted } from "./postgres-waitlist-order";
import { assertWaitServiceLines, demandSchema, waitDeadline, waitDemandKey, waitInputs, waitItems, waitLocations } from "./waitlist-validation";
import { readWaitPolicy } from "./waitlist-policy";
import type { WaitlistCommand, WaitlistControl, WaitlistDelegate, WaitlistDelegated, WaitlistDelegation, WaitlistFields, WaitlistOrderInput, WaitlistQuoteInput,
  WaitlistIntent, WaitlistOriginal, WaitlistPaging, WaitlistReceipt, WaitlistRegister, WaitlistRejection, WaitlistRevise, WaitlistStatus } from "./waitlist";

export interface WaitRow extends WaitScope {
  id: string; customerId: string; fields: WaitlistFields; status: WaitlistStatus; revision: number; locationId: string;
  source: WaitlistIntent["source"]; contactHash: string | null; demandKey: string; orderId: string | null;
  createdAt: Date; updatedAt: Date; queuedAt: Date; expiresAt: Date; available: boolean; supply: number;
  checkedAt: Date | null; observation: WaitlistIntent["lastObservation"] | null;
}
// 取锁后才读取当前 UTC 毫秒。列表筛选、详情、原机会和办理不能混用不同应用节点的时钟。
export async function waitClock(tx: Pick<WaitTx,"$queryRaw">) {
  const [{ now }] = await tx.$queryRaw<{ now: Date }[]>(sql`SELECT date_trunc('milliseconds',clock_timestamp() AT TIME ZONE 'UTC') AS now`);
  return now;
}
export function effectiveStatus(row: WaitRow, now: Date) {
  return ["active", "paused"].includes(row.status) && row.expiresAt <= now ? "expired" : row.status;
}
export function requireActive(row: WaitRow, revision: number, at: Date) {
  // 历史关联不齐时状态可能仍是 active。已记原单号也不能凭旧状态重新报价/成交。
  if (row.orderId !== null || row.revision !== revision || effectiveStatus(row, at) !== "active") throw new ConflictException("候补已变化或失效，请读取最新清单");
}
export function viewIntent(row: WaitRow, staff: boolean, at: Date): WaitlistIntent {
  return { intentId: row.id, revision: row.revision, status: effectiveStatus(row, at), fields: row.fields, source: row.source,
    createdAt: row.createdAt.toISOString(), queuedAt: row.queuedAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(), reserved: false, lastObservation: row.observation ?? undefined,
    ...(staff ? { customerId: row.customerId } : { orderId: row.orderId ?? undefined }) };
}
function intentReceipt(row: WaitRow) {
  return { intentId: row.id, revision: row.revision, status: row.status, expiresAt: row.expiresAt.toISOString(), reserved: false as const };
}
// 意向自身的订单号和未补齐的原选择都阻止新办理。此处不核成交证明或当前订单读权，
// 缺选择、缺收据、订单不可见或后来撤单均不能释放原资格；只沿原号核对关联。
export const waitOrderBound = sql`(i."orderId" IS NOT NULL OR EXISTS (SELECT 1 FROM rental_waitlist_selections linked
  WHERE linked."tenantId"=i."tenantId" AND linked."workspaceId"=i."workspaceId" AND linked."intentId"=i.id
    AND ${waitSelectionBound}))`;
// 机会 p 只认原任务 l。外键保证同一空间，不足以证明渠道、业务事件和去重键也属于这次机会。
export const waitNoticeSource = sql`l."tenantId"=p."tenantId" AND l."workspaceId"=p."workspaceId" AND l.id=p."logId"
  AND l."businessObjectType"='waitlist' AND l."businessObjectId"=p.id AND l."eventCode"='waitlist.available'
  AND l.channel='sms' AND l."idempotencyKey"=l."eventCode"||':'||p.id`;
// 日志关联缺失时，残存的批次、运输痕迹或原任务任一项都足以阻断重绑，但不能作为已发送的证明。
// 反查走原通知的空间、幂等键唯一索引。首次插入任务后，同一事务内只校验原机会行尚未关联。
export const waitNoticeUnlinked = sql`p."logId" IS NULL AND p."queuedAt" IS NULL AND p."approvedBy" IS NULL
  AND p."batchId" IS NULL AND p."dispatchedAt" IS NULL AND p."acceptedAt" IS NULL AND p."deliveredAt" IS NULL AND p."openedAt" IS NULL`;
export const waitNoticeTask = sql`FROM rental_notification_logs original
  WHERE original."workspaceId"=p."workspaceId" AND original."tenantId"=p."tenantId"
    AND original."idempotencyKey"='waitlist.available:'||p.id`;
export const waitNoticeUnqueued = sql`(${waitNoticeUnlinked} AND NOT EXISTS (SELECT 1 ${waitNoticeTask}))`;
// begin 先把任务封为 uncertain，调用渠道后才记一次尝试。失联时允许保持零次，
// 但它不能证明受理，也不能重新派发。限频暂缓或撤回同意发生在派发之前。
// 本人打开、原号回读、回执轮询和经营统计共用同一运输顺序。打开只证明本人访问，
// 可早于受理结果回写；既不能代替受理/送达，也不能发生在真正派发之前。
export const waitDispatchEvidence = sql`(p."observedAt"<=p."queuedAt" AND p."queuedAt"<=p."dispatchedAt" AND p."dispatchedAt"<p."expiresAt"
  AND (p."openedAt" IS NULL OR p."openedAt">=p."dispatchedAt")
  AND p."acceptedAt" IS NOT DISTINCT FROM l."sentAt"
  AND (p."deliveredAt" IS NOT NULL)=(l.status='delivered')
  AND (p."deliveredAt" IS NULL OR p."deliveredAt">=p."acceptedAt")
  AND (l.status NOT IN ('delivered','delivery_pending','delivery_failed') OR NULLIF(trim(l."providerMessageId"),'') IS NOT NULL)
  AND l."nextAttemptAt" IS NULL AND (
    (l.attempts=0 AND l.status='delivery_uncertain' AND l."sentAt" IS NULL AND l."providerMessageId" IS NULL)
    OR (l.attempts=1 AND l."leaseUntil" IS NULL AND (
      (l."sentAt" IS NULL AND l.status IN ('failed','delivery_uncertain'))
      OR (l."sentAt">=p."dispatchedAt" AND l.provider IN ('aliyun_sms','tencent_sms')
        AND l.status IN ('sent','delivery_pending','delivered','delivery_failed','delivery_uncertain'))))))`;
// 管理端原批次和作业都只提示/选取仍在原平台查询期的受理记录。失去查询条件不改变运输事实。
// 这里的时间来自同一条语句；作业还须按本轮固定上界续读。真正查询仍由原短信出口复核。
export const waitReceiptQueryable = sql`(l.status IN ('sent','delivery_pending','delivery_uncertain')
  AND length(trim(l."providerMessageId"))>0 AND l."recipientEncrypted" IS NOT NULL
  AND ${waitDispatchEvidence}
  AND l."sentAt" BETWEEN (statement_timestamp() AT TIME ZONE 'UTC')-
    CASE l.provider WHEN 'aliyun_sms' THEN interval '30 days' WHEN 'tencent_sms' THEN interval '7 days' END
    AND (statement_timestamp() AT TIME ZONE 'UTC'))`;
// 观察外键只保证同空间；预览必须来自本修订、本客户、同一供给的实际查货，入队后只认原确认人复查。
export const waitNoticeObservation = sql`o."tenantId"=p."tenantId" AND o."workspaceId"=p."workspaceId" AND o.id=p."observationId"
  AND o."intentId"=p."intentId" AND o.revision=p.revision AND o."customerId"=p."customerId" AND o."demandKey"=p."demandKey"
  AND o."locationId"=p."locationId" AND o.source='preview' AND o.result->>'status'='available'
  AND o."observedAt">=p."observedAt" AND o."observedAt"<p."expiresAt"
  AND o.result->>'observedAt'=to_char(o."observedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  AND (p."logId" IS NULL OR (o."actorId"=p."approvedBy" AND p."approvedBy"=p."previewBy" AND p."batchId" IS NOT NULL
    AND o."observedAt"<=p."queuedAt" AND p."queuedAt"<p."expiresAt"))`;
/** 只绑定入队时的不可变来源；不含原因、打开、派发、受理、送达及任务重试状态。 */
export const waitNotifyImmutableSource = sql`jsonb_build_array(
  jsonb_build_array(p.id,p."intentId",p."customerId",p.revision,p.supply,p."demandKey",p."locationId",
    p."previewKey",p."previewBy",p."previewSource",p."previewSize",p."approvedBy",p."batchId",p."observedAt",p."queuedAt",p."expiresAt"),
  r.snapshot,jsonb_build_array(o.id,o."actorId",o."observedAt",o.result),
  jsonb_build_array(l.id,l."templateId",l."templateVersion",l."eventCode",l.channel,l."businessObjectType",l."businessObjectId",l."idempotencyKey",l.variables))`;
export interface WaitNotifyItem {
  intentId: string; customerId: string; revision: number; opportunityId: string; observationId: string; logId: string; sourceHash: string;
}
/** 原幂等收据内部关联，不进入公开收据或客户端合同。 */
export interface WaitNotifyBinding {
  version: 1; confirmation: { locationId: string; batchKey: string; reason?: string }; items: WaitNotifyItem[];
  omitted?: Array<WaitlistBatchOmission & { customerId: string; observationId: string }>;
}
export async function waitRow(tx: WaitTx, scope: WaitScope | WaitActor, id: string, write = false, expectedCustomer?: string) {
  // 个人读写一律在取锁前限定本人；代办请求的客户号只作额外收窄，不能替代委托和可见范围校验。
  const customerId = "client" in scope && scope.client ? scope.actorId : expectedCustomer;
  const [row] = await tx.$queryRaw<(WaitRow & { orderBound: boolean })[]>(sql`SELECT i.*,${waitOrderBound} AS "orderBound"
    FROM rental_waitlist_intents i WHERE i."tenantId"=${scope.tenantId} AND i."workspaceId"=${scope.workspaceId}
      AND i.id=${id} ${customerId !== undefined ? sql`AND i."customerId"=${customerId}` : sql``}
      ${write ? sql`FOR UPDATE OF i` : sql``}`);
  if (!row) throw new NotFoundException("候补不存在");
  return row;
}
export function waitRevisionSnapshot(row: WaitRow) {
  // 修订记录办理时刻的状态。即使落历史前跨过截止，原号也必须能核对到同一修订。
  return { ...viewIntent(row, false, row.updatedAt), places: waitLocations(row.fields.demand), items: waitItems(row.fields.demand) };
}
type RevisionEvent = { source: "personal" | "delegated" | "system";
  action: string; actorId: string; operationId: string; delegationId?: string; reason?: string };
export function saveRevision(tx: WaitTx, row: WaitRow, event: RevisionEvent) {
  return saveWaitRevisions(tx, [{ row, event }]);
}
export async function saveWaitRevisions(tx: WaitTx, entries: readonly { row: WaitRow; event: RevisionEvent }[]) {
  if (!entries.length) return;
  const values = entries.map(({ row, event }) => sql`(${row.tenantId},${row.workspaceId},${row.id},${row.revision},
    ${event.actorId},${event.source},${event.delegationId ?? null},${event.operationId},${event.action},${event.reason ?? null},
    ${postgresUtc(row.updatedAt)},CAST(${JSON.stringify(waitRevisionSnapshot(row))} AS JSONB))`);
  // 排队后撤回同意也要在同一修订立即关闭未派发的机会。原通知任务留给派发者收尾，
  // 一旦已开始运输，就只能沿原任务核实受理/送达，不能用撤回覆盖运输事实。
  // 已封预览的定位保留作原名单核对；reason 和修订立即撤去资格，不让一项退出伪装成整批缺记录。
  await tx.$executeRaw(sql`WITH saved AS (
      INSERT INTO rental_waitlist_revisions ("tenantId","workspaceId","intentId",revision,"actorId",source,
        "delegationId","operationId",action,reason,"occurredAt",snapshot) VALUES ${join(values)}
      RETURNING "tenantId","workspaceId","intentId",revision,"occurredAt",action,snapshot)
    UPDATE rental_waitlist_opportunities p SET reason=CASE WHEN p."expiresAt"<=s."occurredAt" THEN 'opportunity_expired'
      WHEN s.action='revise' AND s.snapshot#>>'{fields,consent,sms}' IS DISTINCT FROM 'true' THEN 'not_consented'
      ELSE 'intent_changed' END
    FROM saved s WHERE p."tenantId"=s."tenantId" AND p."workspaceId"=s."workspaceId" AND p."intentId"=s."intentId"
      AND p.revision<s.revision AND p."dispatchedAt" IS NULL AND p.reason IS NULL`);
}
async function expireWait(tx: WaitTx, row: WaitRow, at: Date) {
  if (row.orderId !== null || row.status === "expired" || effectiveStatus(row, at) !== "expired") return;
  const [expired] = await tx.$queryRaw<WaitRow[]>(sql`UPDATE rental_waitlist_intents i SET status='expired',"activeKey"=NULL,
    revision=revision+1,"updatedAt"="expiresAt" WHERE "tenantId"=${row.tenantId} AND "workspaceId"=${row.workspaceId}
    AND id=${row.id} AND revision=${row.revision} AND status IN ('active','paused') AND NOT ${waitOrderBound} RETURNING i.*`);
  if (!expired) throw new ConflictException("原意向已有交易或状态变化，请先核对原单");
  await saveRevision(tx, expired, { source: "system", actorId: "waitlist.expiry", action: "expire", operationId: row.id });
}
type GrantEvidence = { id: string; employeeId: string; locationId: string; createdAt: Date; expiresAt: Date; revokedAt: Date | null };
const grantFields = sql`id,"employeeId","locationId","createdAt","expiresAt","revokedAt"`;
// 授权与撤销各自绑定办理时的原件。撤销不会改变签发依据，也不能用同一地点的另一员工或新期限补证。
function grantHash(row: GrantEvidence, action: "delegate" | "revoke") {
  return hash([row.id, row.employeeId, row.locationId, row.createdAt.toISOString(), row.expiresAt.toISOString(),
    action === "revoke" ? row.revokedAt?.toISOString() : null]);
}
interface Recorded extends WaitScope {
  actorId: string; customerId?: string; locations: string[]; delegationId?: string; requestHash: string; receipt: WaitlistReceipt | WaitlistRejection;
  grantHash?: string; selectionHash?: string;
  opened?: { opportunityId: string; logId: string; checkedAt?: string };
  notification?: WaitNotifyBinding;
}
/** 作业只核这条任务是否属于已确认的原名单。原收据不替代当前批准人、客户、同意与渠道复核，
 * 也不授予作业员工身份。旧观察未记键时按原批次回查，绝不按收件人或人数猜测。 */
export async function confirmedWaitDispatch(tx: WaitTx, scope: WaitScope, approver: string, logId: string, key: unknown) {
  if (key !== undefined && (typeof key !== "string" || !/^[a-f0-9]{64}$/u.test(key))) return false;
  const rows = await tx.$queryRaw<Array<Omit<WaitNotifyItem,"sourceHash"> & {
    immutableSource: unknown; response: Recorded; idempotencyKey: string; requestHash: string;
    locationId: string; previewKey: string; batchId: string; observationAt: Date; expiresAt: Date;
  }>>(sql`SELECT p.id AS "opportunityId",p."intentId",p."customerId",p.revision,p."observationId",p."logId",
      p."locationId",p."previewKey",p."batchId",o."observedAt" AS "observationAt",p."expiresAt",a.response,a."idempotencyKey",a."requestHash",
      ${waitNotifyImmutableSource} AS "immutableSource"
    FROM rental_waitlist_opportunities p JOIN rental_notification_logs l ON ${waitNoticeSource}
    JOIN rental_waitlist_observations o ON ${waitNoticeObservation}
    JOIN rental_waitlist_revisions r ON r."tenantId"=p."tenantId" AND r."workspaceId"=p."workspaceId"
      AND r."intentId"=p."intentId" AND r.revision=p.revision
    JOIN rental_order_idempotency_records a ON a."tenantId"=p."tenantId" AND a."workspaceId"=p."workspaceId"
      AND a.action='waitlist.command' AND a.status='succeeded' AND a."orderId" IS NULL
      ${key !== undefined ? sql`AND a."idempotencyKey"=${key}` : sql``}
      AND a.response#>>'{receipt,batchId}'=p."batchId"
    WHERE p."tenantId"=${scope.tenantId} AND p."workspaceId"=${scope.workspaceId} AND p."logId"=${logId}
      AND p."approvedBy"=${approver} AND p."queuedAt">=o."observedAt" AND p."queuedAt"<p."expiresAt"
      AND p."dispatchedAt" IS NULL AND p.reason IS NULL AND r.snapshot#>>'{fields,consent,sms}'='true'
    LIMIT 2 FOR SHARE OF a`);
  if (rows.length !== 1) return false;
  const { response, idempotencyKey, requestHash, locationId, previewKey, batchId, observationAt, expiresAt, immutableSource, ...item } = rows[0];
  const receipt = response?.receipt, binding = response?.notification;
  if (response?.tenantId !== scope.tenantId || response.workspaceId !== scope.workspaceId || response.actorId !== approver
    || response.requestHash !== requestHash || receipt?.state !== "committed" || receipt.action !== "notify" || receipt.batchId !== batchId
    || !Number.isSafeInteger(receipt.opportunities) || !receipt.opportunities || receipt.opportunities<1) return false;
  const parsed = waitInputs.notify.safeParse({ operationId: receipt.operationId, confirmed: true,
    ...(binding === undefined ? {locationId,batchKey:previewKey} : binding?.confirmation) });
  if (!parsed.success || parsed.data.locationId !== locationId || parsed.data.batchKey !== previewKey
    || parsed.data.operationId !== receipt.operationId
    || waitEmployeeKey(scope,approver,parsed.data.operationId) !== idempotencyKey
    || hash({action:"notify",input:parsed.data}) !== requestHash) return false;
  if (binding === undefined) {
    // 最早的收据只有公开名单。新格式原键存在时不允许退回该分支；旧原件也要逐项核对时间和身份。
    const original = receipt.notices;
    if (key !== undefined || !Array.isArray(original) || original.length !== receipt.opportunities
      || original.some(row => !row?.intentId || !row.opportunityId)
      || new Set(original.map(row => row.intentId)).size !== original.length
      || new Set(original.map(row => row.opportunityId)).size !== original.length) return false;
    return original.some(row => row.intentId === item.intentId && row.opportunityId === item.opportunityId
      && row.revision === item.revision && row.observedAt === observationAt.toISOString() && row.expiresAt === expiresAt.toISOString()
      && (row.notificationLogId === undefined || row.notificationLogId === logId));
  }
  if (binding?.version !== 1 || !Array.isArray(binding.items) || binding.items.length !== receipt.opportunities) return false;
  const matches = binding.items.filter(row => row?.opportunityId === item.opportunityId || row?.logId === logId
    || row?.intentId === item.intentId || row?.observationId === item.observationId);
  return matches.length === 1 && hash(matches[0]) === hash({ ...item, sourceHash: hash(immutableSource) });
}
function rejected(receipt: WaitlistRejection) {
  return new UnprocessableEntityException({ ...receipt, message: receipt.action === "quote"
    ? "本次报价未成立，请回原清单重新查货并确认" : "本次建单未成立，请回原清单核对库存和报价" });
}
export class WaitStore {
  constructor(readonly access: WaitAuthority, private readonly actions: RentalIdempotentActionService<WaitTx>) {}
  /** 本人号在候补各动作间共用。候补收据缺失时，原交易侧的同号依据仍阻止其被另一动作占用。 */
  private async assertNoTrade(tx: WaitTx, actor: WaitActor, operationId: string) {
    if (actor.client && await waitTradeStarted(tx, actor, operationId))
      throw new ConflictException("原交易关联待核对，请查询原操作");
  }
  /** 同一未派发机会以后可重新查货。回放只认当次封存的观察和修订，不能用今天的跳过原因、
   * 新名单或新任务解释旧批次。任何一项不可见时都不返回部分名单。 */
  private async verifyOmissions(tx: WaitTx, actor: WaitActor, binding: WaitNotifyBinding, batchId: string, size: number) {
    const omitted = binding.omitted;
    if (omitted === undefined) return true; // 旧收据只保留入队项。
    if (!Array.isArray(omitted) || omitted.length + binding.items.length !== size || omitted.some(item => !item
      || !WAITLIST_OMISSION_REASONS.includes(item.reason) || !Number.isSafeInteger(item.revision) || item.revision < 1
      || item.revision > 2147483647 || [item.intentId,item.opportunityId,item.customerId,item.observationId].some(id => typeof id !== "string" || !id))) return false;
    if (!omitted.length) return true;
    for (const field of ["intentId","opportunityId","observationId"] as const)
      if (new Set([...binding.items,...omitted].map(item => item[field])).size !== size) return false;
    const rows = await tx.$queryRaw<Array<{ customerId: string; places: string[]; currentPlaces: string[] }>>(sql`
      SELECT i."customerId",r.snapshot->'places' AS places,i.places AS "currentPlaces"
      FROM jsonb_to_recordset(${JSON.stringify(omitted)}::jsonb) AS x("intentId" text,"opportunityId" text,"customerId" text,"observationId" text,revision integer)
      JOIN rental_waitlist_opportunities p ON p."tenantId"=${actor.tenantId} AND p."workspaceId"=${actor.workspaceId}
        AND p.id=x."opportunityId" AND p."intentId"=x."intentId" AND p."customerId"=x."customerId"
        AND p."batchId" IS DISTINCT FROM ${batchId} AND p."locationId"=${binding.confirmation.locationId}
      JOIN rental_waitlist_intents i ON i."tenantId"=p."tenantId" AND i."workspaceId"=p."workspaceId"
        AND i.id=x."intentId" AND i."customerId"=x."customerId"
      JOIN rental_waitlist_revisions r ON r."tenantId"=p."tenantId" AND r."workspaceId"=p."workspaceId"
        AND r."intentId"=x."intentId" AND r.revision=x.revision
      JOIN rental_waitlist_observations o ON o."tenantId"=p."tenantId" AND o."workspaceId"=p."workspaceId"
        AND o.id=x."observationId" AND o."intentId"=x."intentId" AND o.revision=x.revision AND o."customerId"=x."customerId"
        AND o."locationId"=p."locationId" AND o."demandKey"=p."demandKey" AND o.source='preview' AND o."actorId"=${actor.actorId}
        AND o.result->>'status'='available' AND o."observedAt">=p."observedAt" AND o.places=r.snapshot->'places'`);
    if (rows.length !== omitted.length) return false;
    for (const row of rows) {
      if (![row.places,row.currentPlaces].every(ids=>Array.isArray(ids) && ids.length && ids.every(id=>typeof id === "string" && id))) return false;
      await this.access.visible(tx,actor,row.customerId,[...new Set([...row.places,...row.currentPlaces])]);
    }
    return true;
  }
  private async verifyNotification(tx: WaitTx, actor: WaitActor, record: Recorded, request?: unknown): Promise<WaitNotifyBinding | undefined> {
    const receipt = record.receipt;
    if (actor.client || receipt.state!=="committed" || receipt.action!=="notify" || !receipt.batchId
      || !Number.isSafeInteger(receipt.opportunities) || !receipt.opportunities || receipt.opportunities<1) return;
    const rows = await tx.$queryRaw<Array<Omit<WaitNotifyItem,"sourceHash"> & { locationId: string; demandKey: string; previewKey: string; immutableSource: unknown;
      complete: boolean; observationAt: Date; expiresAt: Date; previewSize: number;
      snapshot: { revision?: unknown; places?: unknown; fields?: { demand?: unknown } } | null; currentDemand: unknown }>>(sql`
      SELECT p.id AS "opportunityId",p."intentId",p."customerId",p.revision,p."observationId",p."logId",p."locationId",p."demandKey",p."previewKey",
        ${waitNotifyImmutableSource} AS "immutableSource",o."observedAt" AS "observationAt",p."expiresAt",p."previewSize",r.snapshot,i.fields->'demand' AS "currentDemand",
        (r.revision IS NOT NULL AND o.id IS NOT NULL AND l.id IS NOT NULL AND p."queuedAt" IS NOT NULL
          AND p."queuedAt">=o."observedAt" AND p."queuedAt"<p."expiresAt" AND p."previewBy"=p."approvedBy") AS complete
      FROM rental_waitlist_opportunities p JOIN rental_waitlist_intents i ON i."tenantId"=p."tenantId"
        AND i."workspaceId"=p."workspaceId" AND i.id=p."intentId" AND i."customerId"=p."customerId"
      LEFT JOIN rental_waitlist_revisions r ON r."tenantId"=p."tenantId" AND r."workspaceId"=p."workspaceId" AND r."intentId"=p."intentId" AND r.revision=p.revision
      LEFT JOIN rental_waitlist_observations o ON ${waitNoticeObservation}
      LEFT JOIN rental_notification_logs l ON ${waitNoticeSource}
      WHERE p."tenantId"=${actor.tenantId} AND p."workspaceId"=${actor.workspaceId} AND p."batchId"=${receipt.batchId}
        AND p."approvedBy"=${actor.actorId} ORDER BY p."queuedAt",p.id LIMIT ${receipt.opportunities+1}`);
    if (rows.length!==receipt.opportunities || rows.some(row => row.complete!==true || !row.snapshot
      || !row.intentId || !row.customerId || !row.opportunityId || !row.observationId || !row.logId
      || !Number.isSafeInteger(row.revision) || row.revision<1)) return;
    for (const key of ["intentId","opportunityId","observationId","logId"] as const)
      if (new Set(rows.map(row => row[key])).size!==rows.length) return;
    // 不以今天的修订替换原件，也不因后来改店绕过当前范围。当前权限拒绝必须原样抛出。
    for (const row of rows) {
      const original = demandSchema.safeParse(row.snapshot?.fields?.demand), current = demandSchema.safeParse(row.currentDemand);
      if (!original.success || !current.success || row.snapshot?.revision!==row.revision
        || waitDemandKey(original.data)!==row.demandKey || original.data.fulfillmentLocationId!==row.locationId
        || hash(waitLocations(original.data))!==hash(row.snapshot?.places)) return;
      await this.access.visible(tx,actor,row.customerId,[...new Set([...waitLocations(original.data),...waitLocations(current.data)])]);
    }
    const stored = record.notification;
    let input;
    if (stored!==undefined) {
      if (!stored || stored.version!==1 || !Array.isArray(stored.items) || stored.items.length!==rows.length) return;
      input = waitInputs.notify.safeParse({operationId:receipt.operationId,confirmed:true,...stored.confirmation});
    } else {
      // 旧件只能凭原收据已保存的逐项名单兼容，不能拿今天同批的同样人数补造历史名单。
      // 旧运输状态不作事实使用；原任务依唯一业务键复核。仅存人数或原确认指纹不能核齐的旧件保持待核。
      const notices = receipt.notices;
      if (!Array.isArray(notices) || notices.length!==rows.length || notices.some(item => !item || typeof item!=="object")
        || new Set(notices.map(item => item.intentId)).size!==rows.length || new Set(notices.map(item => item.opportunityId)).size!==rows.length
        || rows.some(row => !notices.some(item => item.intentId===row.intentId && item.opportunityId===row.opportunityId
          && item.revision===row.revision && item.observedAt===row.observationAt.toISOString() && item.expiresAt===row.expiresAt.toISOString()
          && (item.notificationLogId===undefined || item.notificationLogId===row.logId)))) return;
      const supplied = request && typeof request==="object" && "action" in request && request.action==="notify" && "input" in request ? request.input : undefined;
      input = waitInputs.notify.safeParse(supplied ?? {operationId:receipt.operationId,confirmed:true,locationId:rows[0].locationId,batchKey:rows[0].previewKey});
    }
    if (!input.success) return;
    const confirmation = input.data;
    if (confirmation.operationId!==receipt.operationId || hash({action:"notify",input:confirmation})!==record.requestHash
      || rows.some(row => row.locationId!==confirmation.locationId || row.previewKey!==confirmation.batchKey)) return;
    const items: WaitNotifyItem[] = rows.map(row => ({intentId:row.intentId,customerId:row.customerId,revision:row.revision,
      opportunityId:row.opportunityId,observationId:row.observationId,logId:row.logId,sourceHash:hash(row.immutableSource)}));
    if (stored!==undefined) {
      const expected = new Map(stored.items.map(item => [item?.opportunityId,item]));
      if (expected.size!==items.length || items.some(item => hash(expected.get(item.opportunityId))!==hash(item))) return;
      if (rows.some(row => row.previewSize!==rows[0].previewSize) || !await this.verifyOmissions(tx,actor,stored,receipt.batchId,rows[0].previewSize)) return;
      return stored;
    }
    const {locationId,batchKey,reason} = confirmation;
    return {version:1,confirmation:{locationId,batchKey,...(reason!==undefined ? {reason} : {})},items};
  }
  /** 从原幂等账重取内部关联，调用者只能投影公开结果，不把清单标识透给客户端。 */
  async notificationSource(tx: WaitTx, actor: WaitActor, receipt: WaitlistReceipt, request?: unknown): Promise<WaitNotifyBinding | undefined> {
    const result = await this.actions.readReceipt({tenantId:actor.tenantId,action:"waitlist.command",key:waitKey(actor,receipt.operationId),orderId:null,
      replay: async value => ({record:await this.verify(tx,actor,receipt.operationId,value,request)})},tx);
    const original = result?.record;
    if (!original || original.receipt.state!=="committed" || original.receipt.action!=="notify" || receipt.action!=="notify"
      || original.receipt.batchId!==receipt.batchId || original.receipt.opportunities!==receipt.opportunities) return;
    return original.notification;
  }
  async original(tx: WaitTx, actor: WaitActor, operationId: string, request?: unknown): Promise<WaitlistOriginal> {
    // 区分原号未见、已有收据但缺证及已核定的明确拒绝。缺证的读请求只能待核，写请求不能落入新建分支。
    const original = await this.actions.readReceipt({ tenantId: actor.tenantId, action: "waitlist.command", key: waitKey(actor, operationId), orderId: null,
      replay: async value => ({ record: await this.verify(tx, actor, operationId, value, request) }) }, tx);
    if (original) {
      const { record } = original;
      if (!record) {
        if (request !== undefined) throw new ConflictException("原候补收据待核对，禁止重新执行");
        return { state: "unknown", operationId, retryable: false };
      }
      if (request !== undefined && record.receipt.state === "rejected") throw rejected(record.receipt);
      return record.receipt;
    }
    // 只有原报价、实际消费和建单收据共同证明时才回读结果；GET 不修复投影或再次下单。
    const proof = actor.client && await waitOrderProof(tx, actor, actor.actorId, operationId, request);
    if (proof) return proof.observedReceipt;
    if (request !== undefined) await this.assertNoTrade(tx, actor, operationId);
    return { state: "unknown", operationId, retryable: false };
  }
  private async verify(tx: WaitTx, actor: WaitActor, operationId: string, value: unknown, request?: unknown) {
    const record = value as Recorded | undefined;
    if (!record || record.tenantId !== actor.tenantId || record.workspaceId !== actor.workspaceId || record.actorId !== actor.actorId
      || !record.receipt || record.receipt.operationId !== operationId || !Array.isArray(record.locations)
      || record.locations.some(id => typeof id !== "string" || !id) || !/^[a-f0-9]{64}$/u.test(record.requestHash)) return undefined;
    // 原通用读口只把 response 交给 replay，不能拿投影内的摘要自证原账成功。
    const saved = await tx.rentalOrderIdempotencyRecord.findFirst({ where: { tenantId: actor.tenantId, workspaceId: actor.workspaceId,
      action: "waitlist.command", idempotencyKey: waitKey(actor, operationId), orderId: null, status: "succeeded", requestHash: record.requestHash },
      select: { id: true } });
    if (!saved) return undefined;
    if (request !== undefined && record.requestHash !== hash(request)) throw new ConflictException("原候补操作已绑定其他请求");
    assertPlaces(actor, record.locations);
    if (record.receipt.state === "rejected") {
      const { action, reason, retryable } = record.receipt;
      if (!actor.client || actor.actorId !== record.customerId || retryable !== false
        || !(action === "quote" && reason === "selection_changed" || action === "order" && reason === "order_not_accepted")
        || await waitTradeStarted(tx, actor, operationId)) return undefined;
      return record;
    }
    if (record.receipt.state !== "committed" || !record.locations.length) return undefined;
    const { action } = record.receipt;
    if (!["register", "revise", "pause", "resume", "cancel", "delegate", "revoke", "notify", "open", "quote", "order"].includes(action)) return undefined;
    if (["register", "revise", "pause", "resume", "cancel"].includes(action)) {
      const { intentId, revision, status, expiresAt, reserved, duplicate } = record.receipt;
      const expected = action === "cancel" ? "cancelled" : action === "pause" ? "paused" : "active";
      const keepsPause = (action === "revise" || duplicate === true) && status === "paused";
      if (!intentId || !revision || !Number.isSafeInteger(revision) || revision < 1 || !record.customerId
        || duplicate !== undefined && (duplicate !== true || action !== "register")
        || status !== expected && !keepsPause || action === "register" && !duplicate && revision !== 1) return undefined;
      // 等价登记仅复用已有修订，不会为第二个操作号另写修订。旧格式收据没有截止字段，仍按原字节回放。
      const [history] = await tx.$queryRaw<{ expiresAt: string }[]>(sql`SELECT snapshot->>'expiresAt' AS "expiresAt"
        FROM rental_waitlist_revisions WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId}
          AND "intentId"=${intentId} AND revision=${revision} AND snapshot->>'status'=${status}
          AND snapshot->>'intentId'="intentId" AND snapshot->'revision'=to_jsonb(revision)
          AND snapshot->'reserved'='false'::jsonb AND snapshot->>'updatedAt'=to_char("occurredAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          AND snapshot->'places'=CAST(${JSON.stringify(record.locations)} AS JSONB)
          ${duplicate ? sql`` : sql`AND "operationId"=${operationId} AND "actorId"=${actor.actorId} AND action=${action}
            AND source=${actor.client ? "personal" : "delegated"} AND "delegationId" IS NOT DISTINCT FROM ${record.delegationId ?? null}::text`}`);
      if (!history || (expiresAt !== undefined || reserved !== undefined) && (history.expiresAt !== expiresAt || reserved !== false)) return undefined;
    }
    let notification: WaitNotifyBinding | undefined;
    if (action === "notify") {
      if (actor.client || !record.receipt.batchId || !record.receipt.opportunities) return undefined;
      waitActor(undefined, WAITLIST_NOTIFY);
      notification = await this.verifyNotification(tx,actor,record,request);
      if (!notification) return undefined;
    } else if (!actor.client) {
      // 仅下列受托动作可沿原委托回读。下方 delegate 在同一事务内复核岗位、客户和委托。
      if (!record.customerId || !record.delegationId || !record.receipt.intentId
        || !["register", "revise", "pause", "resume", "cancel"].includes(action)) return undefined;
    } else if (record.customerId !== actor.actorId) return undefined;
    if (action === "delegate" || action === "revoke") {
      if (!record.receipt.delegationId || record.locations.length !== 1) return undefined;
      // 回读本人原授权不续期。后续到期或撤销不抹去授权事实，撤销收据须能核到撤销时间。
      const [grant] = await tx.$queryRaw<GrantEvidence[]>(sql`SELECT ${grantFields} FROM rental_waitlist_delegations
        WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND "customerId"=${actor.actorId}
          AND id=${record.receipt.delegationId} AND "locationId"=${record.locations[0]}
          AND "createdAt"<"expiresAt" AND "expiresAt"<="createdAt"+INTERVAL '30 days'`);
      if (!grant || action === "revoke" && (!grant.revokedAt || grant.revokedAt < grant.createdAt)
        || record.grantHash !== undefined && record.grantHash !== grantHash(grant, action)) return undefined;
    }
    // 新收据在内部保留原消息引用，不向客户透出通知任务号。旧收据仍只回放原有意向定位。
    if (action === "open" && !record.receipt.intentId) return undefined;
    if (action === "open" && record.opened !== undefined) {
      const { intentId, revision, status } = record.receipt;
      if (!intentId || !revision || !Number.isSafeInteger(revision) || revision<1 || !status
        || !record.opened?.opportunityId || !record.opened.logId) return undefined;
      // 消息保留发信修订，打开动作则回放本人当时实际看到的修订。首次打开时间不代表之后每次查看的时点。
      const { checkedAt } = record.opened;
      const at = checkedAt === undefined ? undefined : new Date(checkedAt);
      if (at && (!Number.isFinite(at.getTime()) || at.toISOString() !== checkedAt)) return undefined;
      const [opened] = await tx.$queryRaw<{ status: string; expiresAt: string; first: Date; at: Date }[]>(sql`
        SELECT r.snapshot->>'status' AS status,r.snapshot->>'expiresAt' AS "expiresAt",p."openedAt" AS first,r."occurredAt" AS at
        FROM rental_waitlist_opportunities p
        JOIN rental_notification_logs l ON ${waitNoticeSource}
        JOIN rental_waitlist_observations o ON ${waitNoticeObservation}
        JOIN rental_waitlist_revisions r ON r."tenantId"=p."tenantId" AND r."workspaceId"=p."workspaceId"
          AND r."intentId"=p."intentId" AND r.revision=${revision} AND r.revision>=p.revision
          AND r.snapshot->>'intentId'=r."intentId" AND r.snapshot->'revision'=to_jsonb(r.revision)
          AND r.snapshot->'places'=CAST(${JSON.stringify(record.locations)} AS JSONB)
        WHERE p."tenantId"=${actor.tenantId} AND p."workspaceId"=${actor.workspaceId} AND p."customerId"=${actor.actorId}
          AND p."intentId"=${intentId} AND p.id=${record.opened.opportunityId} AND l.id=${record.opened.logId}
          AND ${waitDispatchEvidence} AND p."openedAt">=p."dispatchedAt"`);
      if (!opened || !Number.isFinite(Date.parse(opened.expiresAt))) return undefined;
      const expirable = opened.status === "active" || opened.status === "paused";
      if (at) {
        if (opened.at > at || opened.first > at || status !== (expirable && Date.parse(opened.expiresAt)<=at.getTime()
          ? "expired" : opened.status)) return undefined;
      } else if (status !== opened.status && !(expirable && status === "expired")) return undefined;
    }
    let orderReceipt: WaitlistReceipt | undefined;
    if (record.receipt.action === "order" || record.receipt.action === "quote") {
      if (!actor.client || actor.actorId !== record.customerId) return undefined;
      if (record.receipt.action === "order") {
        const original = await waitOrderProof(tx, actor, actor.actorId, operationId, request);
        if (!original || hash(original.receipt) !== hash(record.receipt)) return undefined;
        orderReceipt = original.observedReceipt;
      } else {
        if (!record.receipt.quote || !await waitQuoteProof(tx, actor, record.receipt, record.receipt.quote)) return undefined;
      }
    }
    if (record.customerId) {
      await this.access.delegate(tx, actor, record.customerId, record.locations, record.delegationId ? {
        customerId: record.customerId, delegationId: record.delegationId } : undefined);
      if (record.receipt.intentId) {
        const row = await waitRow(tx, actor, record.receipt.intentId);
        const currentPlaces = waitLocations(row.fields.demand);
        // 原委托只覆盖一个地点。即便员工仍有跨店查看权，也不能用旧委托跟随已改店的需求。
        if (!actor.client && (currentPlaces.length !== 1 || currentPlaces[0] !== record.locations[0]))
          throw new ForbiddenException("候补已超出原委托地点");
        await this.access.visible(tx, actor, row.customerId, currentPlaces);
        if (row.customerId !== record.customerId || row.revision < (record.receipt.revision ?? 1) - (record.receipt.action === "order" ? 1 : 0)) return undefined;
        if (record.receipt.action === "order" && row.orderId && row.orderId !== record.receipt.orderId) return undefined;
      }
    }
    return orderReceipt ? { ...record, receipt: orderReceipt } : notification ? {...record,notification} : record;
  }
  async command(tx: WaitTx, actor: WaitActor, operationId: string, request: { action: string; input: unknown }, run: () => Promise<{
    receipt: WaitlistReceipt; locations: string[]; customerId?: string; delegationId?: string; grantHash?: string;
    selectionHash?: string; opened?: Recorded["opened"]; notification?: WaitNotifyBinding }>) {
    const key = waitKey(actor, operationId);
    const { result } = await this.actions.executeInTransaction<Recorded>({ tenantId: actor.tenantId, action: "waitlist.command", key,
      fallbackKey: key, request, replay: value => this.verify(tx, actor, operationId, value, request), run: async () => {
        // 原报价和建单在自己的事务里已先落本次交易依据，不能把该依据误判为旧号。
        if (request.action !== "quote" && request.action !== "order") await this.assertNoTrade(tx, actor, operationId);
        const value = await run();
        return { tenantId: actor.tenantId, workspaceId: actor.workspaceId, actorId: actor.actorId, requestHash: hash(request), ...value };
      } }, tx);
    // 同一原号已被明确拒绝时，本次并行到达的报价/订单必须连同原交易一起回滚。
    if (result.receipt.state === "rejected") throw rejected(result.receipt);
    return result.receipt;
  }
  /** 仅处理原交易返回的业务拒绝。先退出原事务，再取与提交相同的本人排他锁；同号成功优先，
   * 有部分交易依据时只待核。封存后，迟到参加者不能再用这个键提交。超时、撤权及底层故障不走此路径。 */
  async tradeRejected(actor: WaitActor, request: { action: "quote"; input: WaitlistQuoteInput } | { action: "order"; input: WaitlistOrderInput },
    error: unknown, afterOrderRejected?: () => Promise<void>): Promise<WaitlistReceipt> {
    if (!actor.client || !(error instanceof ConflictException || error instanceof BadRequestException)) throw error;
    const { tenantId, workspaceId, actorId } = actor, { operationId } = request.input, key = waitKey(actor, operationId);
    const receipt = await this.access.run(actor, async tx => {
      const existing = await this.original(tx, actor, operationId, request);
      if (existing.state !== "unknown") return existing;
      const { result } = await this.actions.executeInTransaction<Recorded>({ tenantId, action: "waitlist.command", key,
        fallbackKey: key, request, replay: value => this.verify(tx, actor, operationId, value, request),
        run: async () => ({ tenantId, workspaceId, actorId, customerId: actorId, locations: [], requestHash: hash(request),
          receipt: { state: "rejected", operationId, action: request.action, retryable: false,
            reason: request.action === "quote" ? "selection_changed" : "order_not_accepted" } }) }, tx);
      return result.receipt;
    });
    if (receipt.state === "rejected") {
      // 到这里原拒绝已独立提交。只有首次封存的原建单才可再查一次供给，不能在持锁事务中查货。
      if (receipt.action === "order" && afterOrderRejected) await afterOrderRejected();
      throw rejected(receipt);
    }
    return receipt;
  }
  async change(actor: WaitActor, input: WaitlistRegister | WaitlistRevise | WaitlistControl, grant?: WaitlistDelegated) {
    const customerId = actor.client ? actor.actorId : grant?.customerId;
    if (!customerId) throw new ForbiddenException("须指定本人授权的代办客户");
    const { tenantId, workspaceId, actorId } = actor, { operationId, reason } = input;
    const source = actor.client ? "personal" : "delegated";
    const action = "action" in input ? input.action : "intentId" in input ? "revise" : "register";
    const apply = (tx: WaitTx) => this.command(tx, actor, operationId, { action, input }, async () => {
      const prev = "intentId" in input ? await waitRow(tx, actor, input.intentId, true, customerId) : undefined;
      if (prev && "intentId" in input) {
        if (prev.customerId !== customerId) throw new NotFoundException("候补不存在");
        await this.access.delegate(tx, actor, customerId, waitLocations(prev.fields.demand), grant);
        if (prev.orderBound || prev.orderId !== null) throw new ConflictException("原建单已绑定，请先查看原操作结果");
        if (prev.revision !== input.expectedRevision || !["active", "paused"].includes(prev.status)
          || action === "resume" && prev.status !== "paused" || action === "pause" && prev.status !== "active")
          throw new ConflictException("原候补状态或修订已变化");
      }
      const fields = "fields" in input ? structuredClone(input.fields) : prev!.fields;
      const demand = fields.demand, demandKey = waitDemandKey(demand), locations = waitLocations(demand);
      const changed = prev?.demandKey !== demandKey;
      let contactHash = prev?.contactHash ?? null;
      // 本人只撤回同意，不以原商品仍在售、地址仍有效或短信渠道仍在线为前提。
      const sameTerms = !!prev && action === "revise" && hash(prev.fields.demand) === hash(demand) && prev.fields.expiresAt === fields.expiresAt;
      const withdrawOnly = actor.client && sameTerms && prev?.fields.consent?.sms && !fields.consent?.sms;
      // 已提交原号由 command 先行核回；这里只约束新登记、需求/联系修订和重新排队。
      // 本人保留原需求只撤回同意、暂停和取消不重新要求旧需求仍可报价；改正后的新需求仍须逐项通过。
      if (!withdrawOnly && ("fields" in input || action === "resume")) assertWaitServiceLines(demand);
      if (withdrawOnly) contactHash = null;
      else if ("fields" in input || action === "resume") {
        const contact = await this.access.demand(tx, actor, customerId, demand, grant);
        if (!actor.client && "fields" in input && fields.consent?.sms) throw new ForbiddenException("代办员工不能代客户同意提醒");
        if ("fields" in input) {
          if (!actor.client && !changed) fields.consent = prev?.fields.consent;
          if (actor.client || changed) {
            if (!fields.consent?.sms) contactHash = null;
            else if (contact.phone) contactHash = this.access.contactKey(actor, customerId, contact.phone);
            else throw new ConflictException("请先核对本人联系方式，或关闭到货短信后再登记");
          }
        }
      }
      const days = changed ? (await readWaitPolicy(tx, actor)).retentionDays : undefined;
      const evidence = { customerId, locations, ...(grant ? { delegationId: grant.delegationId } : {}) };
      const [duplicate] = changed ? await tx.$queryRaw<(WaitRow & { orderBound: boolean })[]>(sql`SELECT i.*,${waitOrderBound} AS "orderBound"
        FROM rental_waitlist_intents i WHERE i."tenantId"=${tenantId} AND i."workspaceId"=${workspaceId}
          AND i."customerId"=${customerId} AND i."activeKey"=${demandKey} FOR UPDATE OF i`) : [];
      // 经营设置和等价需求行都可能等待锁。重新排队要取锁后的时刻，不能把等待期间已到期的旧清单改期复活。
      const now = await waitClock(tx);
      if (prev && prev.expiresAt <= now) throw new ConflictException("原候补已到期，请重新登记");
      const lifetime = days ? now.getTime() + days * 86400000 : Infinity;
      const expiresAt = new Date(Math.min(waitDeadline(fields).getTime(), changed ? lifetime : prev!.expiresAt.getTime()));
      if (expiresAt <= now) throw new BadRequestException("已超过最晚可办理时间");
      if (duplicate?.orderBound) throw new ConflictException("相同需求的原建单关联待核对");
      if (duplicate && effectiveStatus(duplicate, now) !== "expired") {
        if (prev) throw new ConflictException("已有相同有效候补，请核对原清单");
        return { ...evidence, receipt: { state: "committed", operationId, action, ...intentReceipt(duplicate), duplicate: true } };
      }
      if (duplicate) await expireWait(tx, duplicate, now);
      const status = action === "cancel" ? "cancelled" : action === "pause" ? "paused" : action === "resume" ? "active" : prev?.status ?? "active";
      const queuedAt = !prev || changed || action === "resume" ? now : prev.queuedAt;
      const places = JSON.stringify(locations), items = JSON.stringify(waitItems(demand));
      const startAt = new Date(demand.earliestStartAt ?? demand.startAt);
      const endAt = new Date(Date.parse(demand.endAt) + Date.parse(demand.latestStartAt ?? demand.startAt) - Date.parse(demand.startAt));
      // 只改联系偏好时保留原时点的缺件摘要，不继承候选或派发许可。换行号也须重查，不能串用旧行的说明。
      // 恢复是新的排队期，须先重新查出整单可办才开启新机会；不能继承暂停前的 available 或复活旧机会。
      const [row] = prev ? await tx.$queryRaw<WaitRow[]>(sql`UPDATE rental_waitlist_intents SET status=${status},revision=revision+1,
        "updatedAt"=${postgresUtc(now)},"queuedAt"=${postgresUtc(queuedAt)},"expiresAt"=${postgresUtc(expiresAt)},"demandKey"=${demandKey},"activeKey"=${status === "cancelled" ? null : demandKey},
        fields=CAST(${JSON.stringify(fields)} AS JSONB),"contactHash"=${contactHash},"locationId"=${demand.fulfillmentLocationId},
        places=CAST(${places} AS JSONB),items=CAST(${items} AS JSONB),"startAt"=${postgresUtc(startAt)},"endAt"=${postgresUtc(endAt)},
        available=CASE WHEN ${changed || action === "resume"} THEN FALSE ELSE available END,observation=CASE WHEN ${sameTerms} THEN observation END,
        "checkedAt"=NULL,"sweptAt"=NULL
        WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${prev.id} AND revision=${prev.revision} RETURNING *`)
        : await tx.$queryRaw<WaitRow[]>(sql`INSERT INTO rental_waitlist_intents
          ("tenantId","workspaceId",id,"customerId","locationId","demandKey","activeKey",revision,status,source,"createdAt","updatedAt","queuedAt","expiresAt",fields,"contactHash",places,items,"startAt","endAt")
          VALUES (${tenantId},${workspaceId},${randomUUID()},${customerId},${demand.fulfillmentLocationId},${demandKey},${demandKey},1,'active',${source},
            ${postgresUtc(now)},${postgresUtc(now)},${postgresUtc(now)},${postgresUtc(expiresAt)},CAST(${JSON.stringify(fields)} AS JSONB),${contactHash},CAST(${places} AS JSONB),CAST(${items} AS JSONB),${postgresUtc(startAt)},${postgresUtc(endAt)}) RETURNING *`);
      if (!row) throw new ConflictException("候补修订已变化");
      await saveRevision(tx, row, { source, action, actorId, operationId, reason, delegationId: grant?.delegationId });
      await this.access.delegate(tx, actor, customerId, locations, grant);
      return { ...evidence, receipt: { state: "committed", action, operationId, ...intentReceipt(row) } };
    });
    return this.access.run(actor, async tx => {
      // 本人原会话已取客户排他锁。员工先核委托和地点，再取相同的锁；原号判定必须在锁后，
      // 否则并发同号会先看到空收据，等待后再误报旧修订冲突或撞上原幂等唯一键。
      if (!actor.client) {
        const sourceRow = "intentId" in input ? await waitRow(tx, actor, input.intentId, false, customerId) : undefined;
        const terms = sourceRow?.fields ?? ("fields" in input ? input.fields : undefined);
        if (!terms) throw new NotFoundException("候补不存在");
        await this.access.delegate(tx, actor, customerId, waitLocations(terms.demand), grant);
        const [customer] = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM customer_profiles
          WHERE "tenantId"=${tenantId} AND id=${customerId} FOR UPDATE`);
        if (!customer) throw new NotFoundException("候补客户不存在");
      }
      return apply(tx);
    });
  }
  async grants(actor: WaitActor, { page = 1, pageSize = 20 }: WaitlistPaging = {}): Promise<WaitlistDelegation[]> {
    if (!actor.client) throw new ForbiddenException();
    return this.access.run(actor, async tx => {
      const rows = await tx.$queryRaw<{id: string; employeeId: string; locationId: string; expiresAt: Date; state: WaitlistDelegation["state"]}[]>(sql`
        SELECT id,"employeeId","locationId","expiresAt",CASE WHEN "revokedAt" IS NOT NULL THEN 'revoked'
          WHEN "expiresAt"<=(statement_timestamp() AT TIME ZONE 'UTC') THEN 'expired' ELSE 'active' END AS state
        FROM rental_waitlist_delegations
        WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND "customerId"=${actor.actorId}
        ORDER BY ("revokedAt" IS NULL AND "expiresAt">(statement_timestamp() AT TIME ZONE 'UTC')) DESC,"createdAt" DESC,id
        LIMIT ${pageSize} OFFSET ${(page-1)*pageSize}`);
      return rows.map(g => ({ delegationId: g.id, employeeId: g.employeeId, locationId: g.locationId, expiresAt: g.expiresAt.toISOString(),
        state: g.state }));
    });
  }
  grant(actor: WaitActor, input: WaitlistDelegate | (WaitlistCommand & { delegationId: string })) {
    if (!actor.client) throw new ForbiddenException();
    const { tenantId, workspaceId, actorId: customerId } = actor, { operationId } = input;
    const action = "delegationId" in input ? "revoke" : "delegate";
    return this.access.run(actor, tx => this.command(tx, actor, operationId, { action, input }, async () => {
      if ("delegationId" in input) {
        const [row] = await tx.$queryRaw<GrantEvidence[]>(sql`UPDATE rental_waitlist_delegations
          SET "revokedAt"=COALESCE("revokedAt",(clock_timestamp() AT TIME ZONE 'UTC')) WHERE "tenantId"=${tenantId}
          AND "workspaceId"=${workspaceId} AND "customerId"=${customerId} AND id=${input.delegationId} RETURNING ${grantFields}`);
        if (!row) throw new NotFoundException("委托不存在");
        return { customerId, locations: [row.locationId], grantHash: grantHash(row,"revoke"),
          receipt: { state: "committed", operationId, action, delegationId: input.delegationId } };
      }
      const { employeeId, locationId } = input, expires = postgresUtc(new Date(input.expiresAt)), delegationId = randomUUID();
      if (!await tx.workspaceMember.findFirst({ where: { tenantId, workspaceId, userId: employeeId, isActive: true, user: { isActive: true, isSaasAdmin: false } } })
        || !await tx.rentalFulfillmentLocation.findFirst({ where: { tenantId, workspaceId, id: locationId, status: "enabled" } }))
        throw new NotFoundException("受托员工或地点不可用");
      // 受理和员工复权都以库时为准。等锁期间已过期的委托不能返回签发成功。
      const [issued] = await tx.$queryRaw<GrantEvidence[]>(sql`INSERT INTO rental_waitlist_delegations (id,"tenantId","workspaceId","customerId","employeeId","locationId","createdAt","expiresAt")
        SELECT ${delegationId},${tenantId},${workspaceId},${customerId},${employeeId},${locationId},at,${expires}
        FROM (SELECT date_trunc('milliseconds',statement_timestamp() AT TIME ZONE 'UTC') AS at) issued
        WHERE ${expires}>at AND ${expires}<=at+INTERVAL '30 days' RETURNING ${grantFields}`);
      if (!issued) throw new BadRequestException("请选择未来30天内的委托截止");
      return { customerId, locations: [locationId], grantHash: grantHash(issued,"delegate"),
        receipt: { state: "committed", operationId, action, delegationId } };
    }));
  }
}
