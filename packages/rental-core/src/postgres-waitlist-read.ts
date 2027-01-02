/** 当前身份决定可见交集，统计按原登记期与截止时的修订归类，不把后来的通知或撤单倒算进历史。 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { postgresUtc } from "./postgres-utc";
import { getRequestIdentity, getRequestLocationIds, getRequestDataScope, getRequestUserId } from "@rental-os/platform-server/request-identity";
import { requestRentalOrderVisibilityWhere } from "./postgres-core-facts";
import type { RentalBusinessFactStore } from "./postgres-business-facts";
import { assertQuoteReadAccess } from "./server-quote-access";
import { assertPlaces, type WaitActor, type WaitTx } from "./waitlist-authority";
import { demandSchema, operation, waitDemandKey, waitLocations, waitServiceIdsUnique } from "./waitlist-validation";
import { waitlistCandidateMatchesQuote } from "./waitlist-matching";
import { readWaitPricePreview } from "./waitlist-price-preview";
import { readWaitServicePreview } from "./waitlist-service-preview";
import { waitOrderProgress } from "./postgres-waitlist-progress";
import { effectiveStatus, WaitStore, waitClock, waitNoticeObservation, waitNoticeSource, waitNoticeTask, waitNoticeUnqueued,
  waitDispatchEvidence, waitReceiptQueryable, waitOrderBound, waitRow, viewIntent, type WaitRow } from "./postgres-waitlist";
import { listedWaitOrders, originalQuote, readableWaitQuote, verifyWaitTradeKeys, waitConversionSource, waitIntentConverted, waitIntentSource,
  waitKey, waitOrderProof, waitOrderTimeline, waitOtherSelectionBound, waitQuoteHasOtherOrder, waitSelectionDeadline, type WaitConversionSelection, type WaitListedOrder } from "./postgres-waitlist-order";
import { rentalInsight, type InsightCore } from "./postgres-rental-insight";
import { WAITLIST_ANALYZE, WAITLIST_NOTICE_REASONS, type WaitlistConversionPage, type WaitlistConversionQuery } from "./waitlist";
import { readWaitConversions } from "./postgres-waitlist-conversions";
import { readWaitObservationViews, waitMatchObservationSource, waitOriginalObservationSource } from "./postgres-waitlist-observations";
import type { WaitlistCandidate, WaitlistDetail, WaitlistNoticeAssessment, WaitlistQuoteSelection, WaitlistStaffListQuery, WaitlistOpportunity, WaitlistOrderSource, WaitlistPage, WaitlistPaging, WaitlistPeriod, WaitlistReceipt, WaitlistStatistics } from "./waitlist";

export async function waitFilter(store: WaitStore, tx: WaitTx, actor: WaitActor, customerId?: string) {
  if (customerId) await store.access.visible(tx, actor, customerId, []);
  const customers = store.access.customerScope(actor);
  return sql`i."tenantId"=${actor.tenantId} AND i."workspaceId"=${actor.workspaceId}
    ${customerId ? sql`AND i."customerId"=${customerId}` : sql``}
    ${customers ? sql`AND i."customerId" IN (${customers})` : sql``}
    ${actor.locations ? sql`AND i.places <@ CAST(${JSON.stringify(actor.locations)} AS JSONB)` : sql``}`;
}
function orderPermission() {
  return getRequestIdentity()?.permissions?.some(code => code === "*" || code === "rental-os:order:view");
}
async function visibleOrders(tx: WaitTx, actor: WaitActor, ids: string[]) {
  if (!ids.length || (!actor.client && !orderPermission())) return new Set<string>();
  const orders = await tx.rentalOrder.findMany({ where: { tenantId: actor.tenantId, workspaceId: actor.workspaceId, id: { in: ids },
    ...(actor.client ? { customerId: actor.actorId } : requestRentalOrderVisibilityWhere({ getRequestLocationIds, getRequestDataScope, getRequestUserId })) }, select: { id: true } });
  return new Set(orders.map(o => o.id));
}
interface Notice {
  id: string; revision: number; observedAt: Date; expiresAt: Date; reason: string | null; logId: string | null;
  dispatchedAt: Date | null; nextAttemptAt: Date | null; evidence: boolean; receiptQueryable: boolean;
  openedAt: Date | null; acceptedAt: Date | null; deliveredAt: Date | null; status: string | null;
}
class WaitlistSelectionIncomplete extends ConflictException {
  constructor(operationId: string) {
    super({ message: "原报价选择依据不完整，请按原操作号只读核对", state: "unknown", operationId, retryable: false });
  }
}
// 受理时点取原发送结果，送达还要有原渠道回执。查询回执未知时可保留已核受理，不从打开反推送达。
const noticeEvidence = sql`(
  ${waitNoticeUnqueued}
  OR (l.id IS NOT NULL AND p."queuedAt" IS NOT NULL
    AND CASE WHEN p."dispatchedAt" IS NULL THEN l.attempts=0 AND l.status IN ('queued','failed')
      AND l."sentAt" IS NULL AND l."providerMessageId" IS NULL AND p."openedAt" IS NULL
      AND p."acceptedAt" IS NULL AND p."deliveredAt" IS NULL
      ELSE ${waitDispatchEvidence} END)
)`;
const noticeRows = sql`SELECT p.id,p.revision,p."intentId",COALESCE(o."observedAt",p."observedAt") AS "observedAt",p."expiresAt",p.reason,p."logId",
  p."customerId",o.id AS "observationId",
  o.id IS NOT NULL AND ${noticeEvidence} AS evidence,
  ${waitReceiptQueryable} IS TRUE AS "receiptQueryable",
  p."openedAt",p."acceptedAt",p."deliveredAt",p."dispatchedAt",l.status,l."nextAttemptAt",i.revision AS "currentRevision"
  FROM rental_waitlist_opportunities p
  JOIN rental_waitlist_revisions r USING ("tenantId","workspaceId","intentId",revision)
  LEFT JOIN rental_waitlist_observations o ON ${waitNoticeObservation}
  JOIN rental_waitlist_intents i ON i."tenantId"=p."tenantId" AND i."workspaceId"=p."workspaceId" AND i.id=p."intentId" AND i."customerId"=p."customerId"
  LEFT JOIN rental_notification_logs l ON ${waitNoticeSource}`;
function noticeView(row: Notice, currentRevision: number, at: Date): WaitlistOpportunity {
  if (!row.evidence) {
    return { opportunityId: row.id, revision: row.revision, observedAt: row.observedAt.toISOString(), expiresAt: row.expiresAt.toISOString(),
      status: "unknown", reason: "invalid_source" };
  }
  // 机会关闭不覆盖已开始的运输事实。未派发的限频等待仍在原队列，撤权/超期拦截不算渠道失败。
  const invalid = row.reason !== null ? WAITLIST_NOTICE_REASONS.find(code => code === row.reason) ?? "notice_unavailable"
    : row.revision !== currentRevision ? "intent_changed" : row.expiresAt <= at ? "opportunity_expired" : undefined;
  const deferred = row.status === "failed" && !!row.nextAttemptAt && !row.dispatchedAt;
  const status = !row.logId ? invalid ? "skipped" : "pending" : row.status === "delivered" ? "delivered"
    : row.status === "sent" || row.status === "delivery_pending" ? "accepted"
    : row.status === "queued" || deferred ? invalid ? "skipped" : "queued"
    : row.status === "failed" && !row.dispatchedAt && row.reason ? "skipped"
    : row.status === "failed" || row.status === "delivery_failed" ? "failed" : "unknown";
  const reason = status === "skipped" ? invalid : deferred ? "frequency_limited" : undefined;
  return { opportunityId: row.id, revision: row.revision, status, observedAt: row.observedAt.toISOString(), expiresAt: row.expiresAt.toISOString(),
    openedAt: row.openedAt?.toISOString(), acceptedAt: row.acceptedAt?.toISOString(), deliveredAt: row.deliveredAt?.toISOString(),
    reason: reason ?? (status === "failed" ? "channel_failed" : status === "unknown" ? "delivery_unknown" : undefined) };
}
type ObservationViews = Awaited<ReturnType<typeof readWaitObservationViews>>;
function safeAssessmentOpportunity(notice: WaitlistOpportunity): WaitlistOpportunity {
  // 后台候补查看权不开放通知配置、联系方式或派发人的权限细节。原任务管理仍由其原权限控制。
  const reason = notice.reason;
  return { ...notice, reason: reason === "authority_changed" || reason === "permission_unavailable"
    || reason === "contact_changed" || reason === "contact_unavailable" || reason === "invalid_source" ? "notice_unavailable" : reason };
}
function storedNoticeAfter(value: string | null, observedAt: string) {
  if (!value) return;
  const at = new Date(value), observed = Date.parse(observedAt);
  return Number.isFinite(at.getTime()) && at.toISOString() === value && at.getTime()>observed ? at : undefined;
}
/** 页内只查一次。只读本修订/供给的原任务与原预览，没有机会不等于从未发过，也不在查询时重算发送许可。 */
async function readNoticeAssessments(tx: WaitTx, actor: WaitActor, rows: readonly WaitRow[], views: ObservationViews, at: Date) {
  const result = new Map<string, WaitlistNoticeAssessment>();
  const identity = getRequestIdentity();
  if (!rows.length || actor.client || identity?.audience !== "operator" || identity.staffApi) return result;
  const targets = rows.map(row => ({ id: row.id, customerId: row.customerId, revision: row.revision, supply: row.supply,
    demandKey: row.demandKey, locationId: row.locationId, updatedAt: row.updatedAt.toISOString(),
    snapshot: { status: row.status, fields: row.fields, queuedAt: row.queuedAt.toISOString(), expiresAt: row.expiresAt.toISOString() } }));
  type Entry = Notice & { intentId: string; opportunityId: string | null; currentEvidence: boolean | null };
  const notices = await tx.$queryRaw<Entry[]>(sql`SELECT t.id AS "intentId",n.id AS "opportunityId",n.revision,n."observedAt",n."expiresAt",
      n.reason,n."logId",n."dispatchedAt",n."nextAttemptAt",n.evidence,n."receiptQueryable",n."openedAt",n."acceptedAt",n."deliveredAt",n.status,
      c.revision IS NOT NULL AND c.snapshot->>'status'=t.snapshot->>'status' AND c.snapshot->'fields'=t.snapshot->'fields'
        AND c.snapshot->>'queuedAt'=t.snapshot->>'queuedAt' AND c.snapshot->>'expiresAt'=t.snapshot->>'expiresAt'
        AND to_char(c."occurredAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')=t."updatedAt" AS "currentEvidence"
    FROM jsonb_to_recordset(CAST(${JSON.stringify(targets)} AS JSONB))
      t(id text,"customerId" text,revision integer,supply integer,"demandKey" text,"locationId" text,"updatedAt" text,snapshot jsonb)
    LEFT JOIN rental_waitlist_revisions c ON c."tenantId"=${actor.tenantId} AND c."workspaceId"=${actor.workspaceId}
      AND c."intentId"=t.id AND c.revision=t.revision
    LEFT JOIN LATERAL (${noticeRows} WHERE p."tenantId"=${actor.tenantId} AND p."workspaceId"=${actor.workspaceId}
      AND p."intentId"=t.id AND p."customerId"=t."customerId" AND p.revision=t.revision AND p.supply=t.supply
      AND p."demandKey"=t."demandKey" AND p."locationId"=t."locationId" LIMIT 1) n ON TRUE`);
  const byIntent = new Map(notices.map(row => [row.intentId,row]));
  for (const row of rows) {
    const entry = byIntent.get(row.id), view = views.get(row.id), matched = view?.lastMatch;
    const base = { revision: row.revision, asOf: at.toISOString() };
    const opportunity = entry?.opportunityId ? safeAssessmentOpportunity(noticeView({ ...entry, id: entry.opportunityId },row.revision,at)) : undefined;
    const originalTask = opportunity && !!entry?.logId;
    // 任一运输阶段都沿原任务保持，不以新观察、到期或撤回推断原消息未发送。
    const task = originalTask ? { opportunity } : {};
    const unknown: WaitlistNoticeAssessment = { ...base,...task,state:"unknown" };
    if (entry?.currentEvidence !== true || opportunity && entry.evidence !== true) { result.set(row.id,unknown); continue; }
    if (effectiveStatus(row,at) !== "active" || row.fields.consent?.sms !== true) {
      result.set(row.id,{ ...base,...task,state:opportunity?.status === "unknown" ? "unknown" : "recorded",source:"revision",recordedAt:row.updatedAt.toISOString(),
        reason: effectiveStatus(row,at) !== "active" ? "intent_changed" : "not_consented" }); continue;
    }
    const evidence = view?.matchEvidence;
    // 恢复但限频时尚未递增 supply，查到的可能是上一条已发机会。最新预览有独立依据，不能冒充本次已发送。
    if (matched?.revision === row.revision && evidence?.source === "preview" && evidence.noticeAfter !== null && matched.status === "available") {
      const after = storedNoticeAfter(evidence.noticeAfter,matched.observedAt);
      if (!after || opportunity && opportunity.observedAt>=matched.observedAt) { result.set(row.id,unknown); continue; }
      const ongoing = after>at;
      result.set(row.id,{ ...base,state:ongoing ? "recorded" : "recheck_required",source:"observation",observedAt:matched.observedAt,
        reason:"frequency_limited",recheckNotBefore:after<row.expiresAt ? after.toISOString() : undefined }); continue;
    }
    if (view?.lastMatchState === "unknown") { result.set(row.id,unknown); continue; }
    if (originalTask) {
      if (matched && matched.observedAt>opportunity.observedAt) {
        const pending = row.available && (opportunity.status === "queued" || opportunity.status === "unknown");
        result.set(row.id,{ ...base,...(pending ? task : {}),state:pending && opportunity.status === "unknown" ? "unknown" : "recheck_required",
          source:"observation",observedAt:matched.observedAt }); continue;
      }
      const defer = entry.nextAttemptAt && entry.nextAttemptAt<entry.expiresAt && entry.nextAttemptAt>=entry.observedAt
        && !entry.dispatchedAt && opportunity.status === "queued" ? entry.nextAttemptAt.toISOString() : undefined;
      const expired = !entry.dispatchedAt && entry.expiresAt<=at;
      result.set(row.id,{ ...base,opportunity,state:opportunity.status === "unknown" ? "unknown" : expired ? "recheck_required" : "recorded",source:"opportunity",
        observedAt:opportunity.observedAt,reason:expired ? "opportunity_expired" : opportunity.reason,recheckNotBefore:defer }); continue;
    }
    if (!matched) { result.set(row.id,unknown); continue; }
    if (matched.revision !== row.revision) {
      result.set(row.id,{ ...base,state:"recheck_required",source:"observation",observedAt:matched.observedAt }); continue;
    }
    if (opportunity && opportunity.observedAt>=matched.observedAt) {
      result.set(row.id,{ ...base,opportunity,state:entry.expiresAt<=at ? "recheck_required" : "recorded",source:"opportunity",
        observedAt:opportunity.observedAt,reason:entry.expiresAt<=at ? "opportunity_expired" : opportunity.reason }); continue;
    }
    result.set(row.id,{ ...base,state:"recheck_required",source:"observation",observedAt:matched.observedAt });
  }
  return result;
}
/** 不在幂等收据内冻结运输状态。只认原批次本人确认的每个原任务，范围缩小后不返回残缺的成功清单。 */
export async function batchReceipt(store: WaitStore, tx: WaitTx, actor: WaitActor, receipt: WaitlistReceipt, request?: unknown): Promise<WaitlistReceipt> {
  if (actor.client || receipt.action !== "notify" || !receipt.batchId || !receipt.opportunities) throw new ForbiddenException();
  const missing = () => new ServiceUnavailableException({state:"unknown",operationId:receipt.operationId,retryable:false,
    message:"原批次入队来源待核对，请保留原操作号，只读核对原通知任务"});
  const source = await store.notificationSource(tx,actor,receipt,request);
  if (!source) throw missing();
  const scope = await waitFilter(store, tx, actor);
  const at = await waitClock(tx);
  const rows = await tx.$queryRaw<Array<Notice & { intentId: string; customerId: string; observationId: string | null; currentRevision: number }>>(sql`${noticeRows}
    WHERE ${scope} AND p."approvedBy"=${actor.actorId} AND p."batchId"=${receipt.batchId} AND p."logId" IS NOT NULL
      ${actor.locations ? sql`AND r.snapshot->'places' <@ CAST(${JSON.stringify(actor.locations)} AS JSONB)` : sql``}
    ORDER BY p."queuedAt",p.id LIMIT ${receipt.opportunities + 1}`);
  const byOpportunity = new Map(rows.map(row => [row.id,row]));
  if (rows.length!==source.items.length || byOpportunity.size!==rows.length
    || new Set(rows.map(row => row.intentId)).size!==rows.length || new Set(rows.map(row => row.logId)).size!==rows.length
    || source.items.some(item => {
      const row = byOpportunity.get(item.opportunityId);
      return !row || row.intentId!==item.intentId || row.customerId!==item.customerId || row.revision!==item.revision
        || row.observationId!==item.observationId || row.logId!==item.logId;
    })) throw missing();
  // 确认和原收据复验都已核本人通知权。原日志管理只在后台开放，不能把任务号带入客户或员工投影。
  const identity = getRequestIdentity();
  const trace = identity?.audience === "operator" && !identity.staffApi
    && identity.permissions?.some(code => code === "*" || code === "system:integration:manage");
  // 名单与顺序取原入队清单；运输状态仍用当前可信任务，不能回放首次响应中的旧状态。
  return { ...receipt, notQueued: source.omitted?.map(({intentId,revision,opportunityId,reason}) => ({intentId,revision,opportunityId,reason})),
    notices: source.items.map(item => {
    const row = byOpportunity.get(item.opportunityId);
    if (!row) throw missing();
    return { intentId: row.intentId, ...noticeView(row, row.currentRevision, at),
      ...(trace && row.evidence && row.logId ? { notificationLogId: row.logId, receiptQueryable: row.receiptQueryable === true } : {}) };
  }) };
}
// 分母取截止时的原登记；报价和通知仍各自属于产生时的修订。
// 不能因后来重排抹掉历史，也不能把旧地点或型号的办理事实归到新条件上。
async function cohort(store: WaitStore, tx: WaitTx, actor: WaitActor, period: WaitlistPeriod,
  filter?: Pick<WaitlistConversionQuery, "source" | "intentId">) {
  const scope = await waitFilter(store, tx, actor);
  const at = new Date(period.asOf), from = new Date(period.from), end = new Date(period.before);
  // 三个入口共用可重复读。不能用应用节点墙钟，或等锁后的 clock_timestamp 放行快照建立之后的截止。
  const [boundary] = await tx.$queryRaw<{ observed: boolean }[]>(sql`SELECT ${postgresUtc(at)} <=
    (transaction_timestamp() AT TIME ZONE 'UTC') AS observed`);
  if (boundary?.observed !== true) throw new BadRequestException("统计截止不能晚于本次数据库观察时点");
  const locations = JSON.stringify(actor.locations), place = JSON.stringify([period.locationId]), item = JSON.stringify([period.itemGroupId]);
  // 一条登记只取截至时点的最后一次修订。机会、报价和原订单先独立归集，避免多表乘积。
  const base = sql`WITH cohort AS (
    SELECT i.id, i."createdAt", i."customerId", r.snapshot, r.revision, CASE WHEN r.snapshot->>'status' IN ('active','paused') AND r.snapshot->>'expiresAt'<=${period.asOf}
      THEN 'expired' ELSE r.snapshot->>'status' END AS status
    FROM rental_waitlist_intents i LEFT JOIN LATERAL (SELECT revision,snapshot FROM rental_waitlist_revisions
      WHERE "tenantId"=i."tenantId" AND "workspaceId"=i."workspaceId" AND "intentId"=i.id AND "occurredAt"<=${postgresUtc(at)} ORDER BY revision DESC LIMIT 1) r ON TRUE
    WHERE ${scope} AND i."createdAt">=${postgresUtc(from)} AND i."createdAt"<${postgresUtc(end)} AND i."createdAt"<=${postgresUtc(at)}
      ${filter?.source === "instant" ? sql`AND FALSE` : filter?.intentId ? sql`AND i.id=${filter.intentId}` : sql``}
      ${actor.locations ? sql`AND (r.snapshot IS NULL OR r.snapshot->'places' <@ CAST(${locations} AS JSONB))` : sql``}
      ${period.locationId ? sql`AND (r.snapshot IS NULL OR r.snapshot->'places' @> CAST(${place} AS JSONB))` : sql``}
      ${period.itemGroupId ? sql`AND (r.snapshot IS NULL OR r.snapshot->'items' @> CAST(${item} AS JSONB))` : sql``})`;
  // 意向的创建时间已落在截止前，却没有当时的修订时，不能让内连接把这条登记从分母中抹掉。
  // 同一合法范围只核一次，不逐意向往返，也不按今天的清单补造历史。
  const [history] = await tx.$queryRaw<{ incomplete: boolean }[]>(sql`${base} SELECT EXISTS (
    SELECT 1 FROM cohort WHERE revision IS NULL OR snapshot IS NULL) AS incomplete`);
  if (history?.incomplete !== false) throw new ConflictException("候补登记历史不完整，请核对原修订后再统计");
  // 当次找货也先按原观察的权限、时间和筛选范围定位。用途或办理人异常的原件若已关联报价，
  // 必须进入下方原选择核验并报待核，不能先按合格查询过滤掉，造成报价和成交同时少算。
  const instantScope = sql`SELECT i.id FROM rental_waitlist_observations i WHERE ${scope} AND i."intentId" IS NULL
    ${filter?.source === "intent" || filter?.intentId ? sql`AND FALSE` : sql``}
    AND i."observedAt">=${postgresUtc(from)} AND i."observedAt"<${postgresUtc(end)} AND i."observedAt"<=${postgresUtc(at)}
    ${period.locationId ? sql`AND i.places @> CAST(${place} AS JSONB)` : sql``}
    ${period.itemGroupId ? sql`AND i.items @> CAST(${item} AS JSONB)` : sql``}`;
  // 查询分母只认实际整单查货。旧件没有用途字段时沿原来源，定向确认及后台预览不扩大分母。
  const instant = sql`${instantScope} AND i.source IN ('personal','delegated')
    AND (NOT (i.result ? 'observationScope') OR i.result->>'observationScope'='demand')`;
  const eventScope = sql`TRUE
    ${actor.locations ? sql`AND origin.snapshot->'places' <@ CAST(${locations} AS JSONB)` : sql``}
    ${period.locationId ? sql`AND origin.snapshot->'places' @> CAST(${place} AS JSONB)` : sql``}
    ${period.itemGroupId ? sql`AND origin.snapshot->'items' @> CAST(${item} AS JSONB)` : sql``}`;
  return { at, base, instant, instantScope, locations, eventScope };
}
/** 先选原登记期内可见的来源，再验完整证据。只有未来的成交可还原为截至当日的纯报价；
 * 原单已消费而选择或意向未关联时，保留原操作待核，不按未成交或成功汇总。 */
async function conversionSources(tx: WaitTx, actor: WaitActor, { base, at, instantScope, locations, eventScope }: Awaited<ReturnType<typeof cohort>>,
  projection: "counts" | "details" | "insight") {
  const cutoff = postgresUtc(at), limit = projection === "insight" ? 1000 : 10000;
  const totals = await tx.$queryRaw<Array<WaitConversionSelection & { verified: boolean | null }>>(sql`${base}
    SELECT s."intentId" IS NULL AS instant,s."intentId",s."quoteId",s."customerId",s."observationId",s."quoteOperationId",
      s.candidate->>'kind' AS kind,q.currency,q."payableAmount"::text AS quoted,q."taxRate"::text AS "taxRate",
      CASE WHEN s."convertedAt"<=${cutoff} THEN s."orderId" END AS "orderId",
      CASE WHEN s."convertedAt"<=${cutoff} THEN s."orderOperationId" END AS "orderOperationId",
      COALESCE(s."convertedAt"<=${cutoff} AND o."cancelledAt"<=${cutoff},FALSE) AS cancelled,
      CASE WHEN v.id IS NULL OR q.id IS NULL OR q."originalOperationKey" IS NULL OR q."originalInputHash" IS NULL THEN FALSE
        WHEN s."intentId" IS NOT NULL AND (origin.revision IS NULL OR c."customerId"<>s."customerId" OR c.revision<s.revision) THEN FALSE
        WHEN ${waitQuoteHasOtherOrder(cutoff)} THEN FALSE
        WHEN s."convertedAt"<=${cutoff} THEN r."orderId"=s."orderId" AND s."orderOperationId" IS NOT NULL
          AND ${waitOrderTimeline}
          AND (s."intentId" IS NULL OR (c.status='converted' AND c.revision=s.revision+1 AND ${waitIntentConverted}))
        -- 只有原消费在截止后，才可还原为当时的纯报价。关联晚补不代表订单晚成交，
        -- 截止前已消费但关联尚未成立时仍待核，不能用较晚的 convertedAt 抹掉原单。
        WHEN q."consumedAt">${cutoff} THEN o.id IS NULL OR o."createdAt">${cutoff}
        ELSE s."orderKey" IS NULL AND s."orderOperationId" IS NULL AND s."orderRequest" IS NULL
          AND q."consumedAt" IS NULL AND q."consumedOrderId" IS NULL END AS verified
    ${waitConversionSource}
    ${waitIntentSource}
    LEFT JOIN cohort c ON c.id=s."intentId"
    LEFT JOIN rental_waitlist_revisions origin ON origin."tenantId"=s."tenantId" AND origin."workspaceId"=s."workspaceId"
      AND origin."intentId"=s."intentId" AND origin.revision=s.revision
    WHERE s."tenantId"=${actor.tenantId} AND s."workspaceId"=${actor.workspaceId} AND s."createdAt"<=${cutoff}
      AND (c.id IS NOT NULL OR (s."intentId" IS NULL AND s."observationId" IN (${instantScope})))
      AND (s."intentId" IS NULL OR origin.revision IS NULL OR (${eventScope}) IS NOT FALSE)
      ${actor.locations ? sql`AND (v.id IS NULL OR v.places <@ CAST(${locations} AS JSONB))` : sql``}
    ORDER BY s."createdAt" DESC,s."quoteId" LIMIT ${limit + 1}`);
  const orders = totals.flatMap(row => row.orderId ? [row.orderId] : []);
  if (totals.length > limit || projection === "insight" && orders.length > 100)
    throw new ConflictException("候补成交原件较多，请缩短统计期间或选择地点和型号");
  const linked = totals.filter(row => row.orderId);
  if (totals.some(row => row.verified !== true) || new Set(orders).size !== orders.length
    || new Set(linked.map(row => row.observationId)).size !== linked.length
    || new Set(totals.map(row => row.quoteId)).size !== totals.length)
    throw new ConflictException("候补原报价、建单收据或转单关联待核对，暂不能汇总");
  if ((await visibleOrders(tx, actor, orders)).size !== orders.length)
    throw new ForbiddenException("原订单可见范围不足，请收窄统计范围");
  // 统计和联合查询另有分母/需求核对。明细须在分页及按阶段过滤前排除漏失的成交来源。
  if (projection === "details") {
    const [count] = await tx.$queryRaw<{ n: number }[]>(sql`${base} SELECT COUNT(*)::int AS n FROM cohort WHERE status='converted'`);
    if (count.n !== linked.filter(row => !row.instant).length) throw new ConflictException("候补转化与原订单未对齐，请核对来源");
  }
  await verifyWaitTradeKeys(tx, actor, totals);
  return totals;
}
export class WaitRead {
  constructor(private readonly store: WaitStore, private readonly core: InsightCore,
    private readonly quotes: Pick<RentalBusinessFactStore<WaitTx>, "findQuote">) {}

  private async pageOrders(tx: WaitTx, actor: WaitActor, rows: readonly (WaitRow & { orderBound: boolean })[]) {
    const result = await listedWaitOrders(tx, actor, actor.client || orderPermission() ? rows.map(row => row.id) : [],
      orders => visibleOrders(tx, actor, orders));
    // 无原订单读权不开放订单号；候补自身的已有绑定仍须阻断“空订单号即未成交”的推断。
    for (const row of rows) if (!result.has(row.id)) result.set(row.id,{ orderState:
      row.orderBound || row.orderId !== null || row.status === "converted" ? "unknown" : "not_observed" });
    return result;
  }

  /** 恢复本人已做的选择，不重新查货、不报价，也不把旧选择改成今天的匹配结果。 */
  private async selectionIn(tx: WaitTx, actor: WaitActor, quoteId: string): Promise<WaitlistQuoteSelection> {
    if (!actor.client) throw new ForbiddenException("报价选择只供本人读取");
    const missing = () => new NotFoundException("未找到本人可核对的原报价选择");
    const rows = await tx.$queryRaw<Array<{ intentId: string | null; revision: number | null; quoteOperationId: string;
      orderOperationId: string | null; orderKey: string | null; candidate: WaitlistCandidate; demand: unknown; demandKey: string; intentExpiresAt: string | null;
      valid: boolean; expired: boolean | null; selectionExpiresAt: Date | null; bound: boolean; sourceBound: boolean; sourceCurrent: boolean }>>(sql`SELECT s."intentId",s.revision,s."quoteOperationId",s."orderOperationId",s."orderKey",s.candidate,
        v.id IS NOT NULL AND q.id IS NOT NULL AS valid,
        CASE WHEN s."intentId" IS NULL THEN v.result->'demand' ELSE source_revision.snapshot#>'{fields,demand}' END AS demand,
        source_revision.snapshot->>'expiresAt' AS "intentExpiresAt",v."demandKey",${waitSelectionDeadline} AS "selectionExpiresAt",
        (${waitSelectionDeadline})<=(clock_timestamp() AT TIME ZONE 'UTC') AS expired,
        (s."orderKey" IS NOT NULL OR s."orderOperationId" IS NOT NULL OR s."orderRequest" IS NOT NULL OR s."orderId" IS NOT NULL
          OR q."consumedAt" IS NOT NULL OR q."consumedOrderId" IS NOT NULL OR EXISTS (
            SELECT 1 FROM rental_orders placed WHERE placed."tenantId"=s."tenantId" AND placed."workspaceId"=s."workspaceId"
              AND placed."quoteId"=s."quoteId")) AS bound,
        (${waitOtherSelectionBound} OR EXISTS (SELECT 1 FROM rental_waitlist_intents current_intent
          WHERE current_intent."tenantId"=s."tenantId" AND current_intent."workspaceId"=s."workspaceId" AND current_intent.id=s."intentId"
            AND current_intent."orderId" IS NOT NULL)) AS "sourceBound",
        (s."intentId" IS NULL OR EXISTS (SELECT 1 FROM rental_waitlist_intents current_intent
          WHERE current_intent."tenantId"=s."tenantId" AND current_intent."workspaceId"=s."workspaceId" AND current_intent.id=s."intentId"
            AND current_intent."customerId"=s."customerId" AND current_intent.revision=s.revision AND current_intent.status='active'
            AND current_intent."orderId" IS NULL)) AS "sourceCurrent"
        ${waitConversionSource}
        WHERE s."tenantId"=${actor.tenantId} AND s."workspaceId"=${actor.workspaceId} AND s."customerId"=${actor.actorId}
          AND s."quoteId"=${quoteId} LIMIT 2`);
    if (!rows.length) throw missing();
    if (rows.length !== 1) throw new WaitlistSelectionIncomplete(rows[0].quoteOperationId);
    const row = rows[0], demand = demandSchema.safeParse(row.demand);
    const incomplete = () => new WaitlistSelectionIncomplete(row.quoteOperationId);
    if (!row.valid || row.expired === null || !row.selectionExpiresAt || !demand.success || waitDemandKey(demand.data) !== row.demandKey
      || (row.intentId === null) !== (row.revision === null)) throw incomplete();
    await this.store.access.visible(tx, actor, actor.actorId, waitLocations(demand.data));
    // 同一原号核过真实收据、原请求、报价归属与当前读权，再投影原选择。
    const original = await this.store.original(tx, actor, row.quoteOperationId);
    const quote = await this.quotes.findQuote(actor.tenantId, quoteId, tx);
    if (!quote || quote.request.customerId !== actor.actorId) throw missing();
    assertQuoteReadAccess(quote);
    if (original.state !== "committed" || original.action !== "quote" || original.quote?.quoteId !== quoteId) throw incomplete();
    const input = { tenantId: actor.tenantId, workspaceId: actor.workspaceId, customerId: actor.actorId, demand: demand.data,
      ...(row.intentId && row.revision && row.intentExpiresAt ? { intentId: row.intentId, revision: row.revision, expiresAt: row.intentExpiresAt } : {}) };
    const candidate = row.candidate;
    // 重复服务无法交给原报价继续办理。保留原号/原单的历史核对路径，选择只返回待核，不静默合并或择一。
    if (!waitServiceIdsUnique(candidate.request.services) || !waitServiceIdsUnique(candidate.servicePreview)
      || !waitServiceIdsUnique(quote.serviceSnapshots)) throw incomplete();
    if (candidate.allocations !== undefined && (!Array.isArray(candidate.allocations) || candidate.allocations.some(part =>
      !part || typeof part.lineId !== "string" || !part.lineId || typeof part.itemGroupId !== "string" || !part.itemGroupId
      || !Number.isSafeInteger(part.quantity) || part.quantity <= 0))) throw incomplete();
    // 原件版本由匹配器统一识别；新身份包含逐行份额，旧原件不补造缺失映射。
    if (row.intentId && (!row.revision || !row.intentExpiresAt)
      || !waitlistCandidateMatchesQuote(input, candidate, quote)) throw incomplete();
    const pricePreview = readWaitPricePreview(candidate);
    const servicePreview = readWaitServicePreview(candidate);
    const source = row.intentId && row.revision ? { source: "intent" as const, intentId: row.intentId, revision: row.revision }
      : { source: "instant" as const };
    const orderOperation = operation.safeParse(row.orderOperationId);
    const orderOperationId = orderOperation.success && row.orderKey === "waitlist:" + waitKey(actor, orderOperation.data)
      ? orderOperation.data : undefined;
    const proof = row.bound && orderOperationId ? await waitOrderProof(tx, actor, actor.actorId, orderOperationId) : undefined;
    if (proof && (proof.quoteId !== quoteId || !(await visibleOrders(tx, actor, [proof.orderId])).has(proof.orderId))) throw missing();
    return { ...source, quoteOperationId: row.quoteOperationId, ...(orderOperationId ? { orderOperationId } : {}),
      quotedAt: quote.createdAt, selectionExpiresAt: row.selectionExpiresAt.toISOString(), demand: demand.data,
      candidate: { candidateId: candidate.candidateId, kind: candidate.kind, observedAt: candidate.observedAt,
        expiresAt: candidate.expiresAt, request: candidate.request, differences: candidate.differences, basis: candidate.basis,
        ...(pricePreview === undefined ? {} : { pricePreview }),
        ...(servicePreview === undefined ? {} : { servicePreview }),
        ...(candidate.allocations === undefined ? {} : { allocations: candidate.allocations.map(({ lineId, itemGroupId, quantity }) => ({ lineId, itemGroupId, quantity })) }) },
      // 原报价始终可核，但同源另一次成交、当前修订变化或绑定缺证不能再显示为可继续的未消费选择。
      // 仅本选择的原证明可带订单号；同源判断只传布尔值，不认领或泄露另一笔订单。
      quote: original.quote, stage: proof ? "consumed" : row.bound || row.sourceBound ? "unknown"
        : row.expired ? "expired" : row.sourceCurrent === true ? "unconsumed" : "unknown",
      ...(proof ? { orderId: proof.orderId, ...(!proof.observedReceipt.associationPending ? {} : { associationPending: true as const }) } : {}) };
  }
  selection(actor: WaitActor, quoteId: string): Promise<WaitlistQuoteSelection> {
    if (!actor.client) throw new ForbiddenException("报价选择只供本人读取");
    return this.store.access.run(actor, tx => this.selectionIn(tx, actor, quoteId), "RepeatableRead");
  }

  /** 客户看本人报价；后台沿原报价读权核定。员工端没有单独的报价详情读口，代办不授予该权限。 */
  private async visibleQuote(tx: WaitTx, actor: WaitActor, row: WaitRow & { orderBound: boolean }, order: WaitListedOrder | undefined, at: Date):
    Promise<Pick<WaitlistDetail, "quoteId" | "quoteStage" | "quoteExpiresAt" | "selectionExpiresAt"> | undefined> {
    const identity = getRequestIdentity();
    if (!actor.client && (identity?.audience !== "operator" || identity.staffApi || !orderPermission() || identity.dataScope === "own")) return;
    if (!order || order.orderState === "unknown") return;
    const orderId = order.orderId;
    if ((row.orderId || row.orderBound) && !orderId) return;
    // 未转单先保留最近两份原选择，内连接不得丢掉缺证的新记录后退回旧价；同毫秒不能用编号选赢家。
    // 已转单只沿 pageOrders 核实的原订单定位实际消费的报价，关联尚待补齐也不改按“最新”排序。
    const selections = await tx.$queryRaw<Array<{ quoteId: string; quoteOperationId: string; createdAt: Date; valid: boolean; selectionExpiresAt: Date | null;
      originalOperationKey: string | null; originalInputHash: string | null }>>(sql`
      SELECT s."quoteId",s."quoteOperationId",s."createdAt",q."originalOperationKey",q."originalInputHash",
        v.id IS NOT NULL AND q.id IS NOT NULL AND NOT ${waitQuoteHasOtherOrder()}
          AND ${orderId ? sql`o.id=${orderId} AND r."orderId"=${orderId}` : sql`s."orderKey" IS NULL AND q."consumedAt" IS NULL AND q."consumedOrderId" IS NULL`} AS valid,
        ${waitSelectionDeadline} AS "selectionExpiresAt" ${waitConversionSource}
      WHERE s."tenantId"=${actor.tenantId} AND s."workspaceId"=${actor.workspaceId} AND s."customerId"=${row.customerId}
        AND s."intentId"=${row.id} AND ${orderId ? sql`q."consumedOrderId"=${orderId} AND o.id=${orderId} AND r."orderId"=${orderId}` : sql`s.revision=${row.revision}`}
      ${orderId ? sql`` : sql`ORDER BY s."createdAt" DESC`} LIMIT 2`);
    const [selection,next] = selections;
    if (!selection) return orderId ? undefined : { quoteStage: "not_quoted" };
    // 不检查第二份后退选较旧报价；最新缺证和同毫秒歧义均省略整组字段，保持只读原号入口可用。
    if (!Number.isFinite(selection.createdAt.getTime()) || (orderId ? selections.length !== 1
      : next?.createdAt.getTime() === selection.createdAt.getTime())) return;
    const { originalOperationKey, originalInputHash, quoteOperationId } = selection;
    if (!selection.valid || !selection.selectionExpiresAt || !originalOperationKey || !originalInputHash) return;
    const quote = await this.quotes.findQuote(actor.tenantId, selection.quoteId, tx);
    if (!quote || quote.id !== selection.quoteId || quote.request.customerId !== row.customerId || quote.consumedOrderId !== orderId
      || !originalQuote({ originalOperationKey, originalInputHash, request: quote.request }, actor, row.customerId, quoteOperationId)) return;
    try {
      assertQuoteReadAccess(quote);
      // 已转单的报价随 pageOrders 成批核过收据。未转单不能单靠报价表展示为可用或过期。
      if (!orderId && !await readableWaitQuote(tx, actor, { customerId: row.customerId, intentId: row.id,
        quoteId: quote.id, quoteOperationId })) return;
    }
    catch (error) { if (error instanceof ForbiddenException) return; throw error; }
    // 原成交报价仍可随原单读取；未成交的显式重复服务不能被列表投影为继续办理入口。
    if (!orderId && (!waitServiceIdsUnique(quote.request.services) || !waitServiceIdsUnique(quote.serviceSnapshots))) return;
    return { quoteId: quote.id, quoteExpiresAt: quote.expiresAt, selectionExpiresAt: selection.selectionExpiresAt.toISOString(),
      quoteStage: orderId ? "consumed" : selection.selectionExpiresAt <= at ? "expired" : "unconsumed" };
  }
  insight(actor: WaitActor, query: import("./waitlist").WaitlistInsightQuery) {
    const { compare, exportVersion, ...period } = query;
    if (actor.client || actor.permission !== WAITLIST_ANALYZE || !orderPermission()) throw new ForbiddenException("联合核对需要候补分析和原订单查看权限");
    if (period.locationId) assertPlaces(actor, [period.locationId]);
    return this.store.access.db.$transaction(async tx => {
      const check = await this.store.access.enter(tx, actor);
      const range = await cohort(this.store, tx, actor, period);
      const result = await rentalInsight(tx, actor, period, range, this.core,
        () => conversionSources(tx, actor, range, "insight"), this.store.access.entitlement, compare, exportVersion);
      await check();
      return result;
    }, { isolationLevel: "RepeatableRead", timeout: 20000 });
  }
  orderSource(actor: WaitActor, orderId: string): Promise<WaitlistOrderSource> {
    const missing = () => new NotFoundException("未找到可核对的候补成交来源");
    return this.store.access.run(actor, async tx => {
      if (!(await visibleOrders(tx, actor, [orderId])).has(orderId)) throw missing();
      // 投影中断也可沿原消费号定位；绝不按客户、日期或相似清单猜测来源。
      const [source] = await tx.$queryRaw<Array<{ customerId: string; operationId: string; places: string[];
        kind: WaitlistOrderSource["kind"]; observedAt: Date }>>(sql`SELECT s."customerId",s."orderOperationId" AS "operationId",
          o.places,o."observedAt",s.candidate->>'kind' AS kind FROM rental_orders r
        JOIN rental_waitlist_selections s ON s."tenantId"=r."tenantId" AND s."workspaceId"=r."workspaceId" AND s."quoteId"=r."quoteId"
          AND s."customerId"=r."customerId" AND s."orderOperationId" IS NOT NULL
        JOIN rental_waitlist_observations o ON o."tenantId"=s."tenantId" AND o."workspaceId"=s."workspaceId" AND o.id=s."observationId"
          AND o."customerId"=s."customerId" AND o.source='personal' AND o."actorId"=s."customerId"
        WHERE r."tenantId"=${actor.tenantId} AND r."workspaceId"=${actor.workspaceId} AND r.id=${orderId}`);
      if (!source) throw missing();
      await this.store.access.visible(tx, actor, source.customerId, source.places);
      const proof = await waitOrderProof(tx, actor, source.customerId, source.operationId);
      if (proof?.orderId !== orderId) throw missing();
      let selection: WaitlistQuoteSelection | undefined;
      if (actor.client) {
        try { selection = await this.selectionIn(tx, actor, proof.quoteId); }
        catch (error) {
          // 旧原单仍有完整成交收据但缺少可重建的选择细节时保留原单定位；不以今天的候选补写历史。
          // 身份、报价读权或基础设施异常仍正常拒绝，不能折成空成功。
          if (!(error instanceof NotFoundException || error instanceof WaitlistSelectionIncomplete)) throw error;
        }
      }
      const own = actor.client ? { ...(selection ? { selection } : { selectionUnavailable: true as const }),
        progress: await waitOrderProgress(tx, actor, orderId, proof.key) } : {};
      const result = { orderId, kind: source.kind, observedAt: source.observedAt.toISOString(),
        ...(proof.observedReceipt.associationPending ? { associationPending: true as const } : {}), ...own };
      if (!proof.intentId) return { ...result, source: "instant" as const };
      const row = await waitRow(tx, actor, proof.intentId);
      if (!proof.revision || row.customerId !== source.customerId || row.orderId && row.orderId !== orderId) throw missing();
      await this.store.access.visible(tx, actor, row.customerId, waitLocations(row.fields.demand));
      return { ...result, source: "intent" as const, intentId: proof.intentId, revision: proof.revision };
    }, "RepeatableRead");
  }
  list(actor: WaitActor, q: WaitlistStaffListQuery): Promise<WaitlistPage> {
    const { page = 1, pageSize = 20 } = q;
    if (q.locationId) assertPlaces(actor, [q.locationId]);
    if (q.from && q.before && q.from >= q.before) throw new BadRequestException("取还时间范围无效");
    return this.store.access.run(actor, async tx => {
      const scope = await waitFilter(this.store, tx, actor, q.customerId);
      const at = await waitClock(tx);
      const where = sql`${scope}
        ${q.locationId ? sql`AND i.places @> CAST(${JSON.stringify([q.locationId])} AS JSONB)` : sql``}
        ${q.itemGroupId ? sql`AND i.items @> CAST(${JSON.stringify([q.itemGroupId])} AS JSONB)` : sql``}
        ${q.from ? sql`AND i."endAt">${postgresUtc(new Date(q.from))}` : sql``} ${q.before ? sql`AND i."startAt"<${postgresUtc(new Date(q.before))}` : sql``}
        ${q.status ? sql`AND CASE WHEN i.status IN ('active','paused') AND i."expiresAt"<=${postgresUtc(at)} THEN 'expired' ELSE i.status END=${q.status}` : sql``}
        ${q.reason ? sql`AND latest_match.state='observed' AND latest_match.result->>'status'=${q.reason}` : sql``}`;
      const inspected = sql`FROM rental_waitlist_intents i ${q.reason ? sql`LEFT JOIN LATERAL (${waitMatchObservationSource(actor,
        { id: sql`i.id`, customerId: sql`i."customerId"`, revision: sql`i.revision`,
          snapshot: sql`jsonb_build_object('fields',i.fields,'queuedAt',to_char(i."queuedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'expiresAt',to_char(i."expiresAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))` }, postgresUtc(at))}) latest_match ON TRUE` : sql``}`;
      const rows = await tx.$queryRaw<Array<WaitRow & { orderBound: boolean }>>(sql`SELECT i.*,${waitOrderBound} AS "orderBound" ${inspected} WHERE ${where}
        ORDER BY i."queuedAt",i.id LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`);
      const [count] = await tx.$queryRaw<{ total: number }[]>(sql`SELECT COUNT(*)::int AS total ${inspected} WHERE ${where}`);
      const orders = await this.pageOrders(tx, actor, rows);
      const observations = await readWaitObservationViews(tx, actor, rows, at);
      const assessments = await readNoticeAssessments(tx,actor,rows,observations,at);
      return { page, pageSize, total: count.total, items: rows.map(row => {
        const observation = observations.get(row.id);
        return { ...viewIntent({ ...row, observation: observation?.lastObservation ?? null }, !actor.client, at),
          lastMatch: observation?.lastMatch, lastMatchState: observation?.lastMatchState ?? "unknown",
          noticeAssessment: assessments.get(row.id),
          orderId: orders.get(row.id)?.orderId, orderState: orders.get(row.id)?.orderState,
          associationPending: orders.get(row.id)?.associationPending };
      }) };
    }, "RepeatableRead");
  }
  detail(actor: WaitActor, id: string, { page = 1, pageSize = 20 }: WaitlistPaging = {}): Promise<WaitlistDetail> {
    return this.store.access.run(actor, async tx => {
      const row = await waitRow(tx, actor, id);
      await this.store.access.visible(tx, actor, row.customerId, waitLocations(row.fields.demand));
      const at = await waitClock(tx);
      const where = sql`"tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND "intentId"=${id}`;
      const history = await tx.$queryRaw<Array<Omit<WaitlistDetail["history"][number], "occurredAt" | "queuedAt"> & {
        occurredAt: Date; queuedAt: string | null }>>(sql`
        SELECT revision,action,source,"occurredAt",snapshot->>'queuedAt' AS "queuedAt" FROM rental_waitlist_revisions WHERE ${where}
        ${actor.locations ? sql`AND snapshot->'places' <@ CAST(${JSON.stringify(actor.locations)} AS JSONB)` : sql``}
        ORDER BY revision DESC LIMIT ${pageSize+1} OFFSET ${(page-1)*pageSize}`);
      const notices = await tx.$queryRaw<Notice[]>(sql`${noticeRows}
        WHERE p."tenantId"=${actor.tenantId} AND p."workspaceId"=${actor.workspaceId} AND p."intentId"=${id}
        ${actor.locations ? sql`AND r.snapshot->'places' <@ CAST(${JSON.stringify(actor.locations)} AS JSONB)` : sql``}
        ORDER BY p."observedAt" DESC,p.id LIMIT ${pageSize+1} OFFSET ${(page-1)*pageSize}`);
      const order = (await this.pageOrders(tx, actor, [row])).get(row.id);
      const observations = await readWaitObservationViews(tx, actor, [row], at);
      const assessments = await readNoticeAssessments(tx,actor,[row],observations,at);
      const observation = observations.get(row.id);
      return { ...viewIntent({ ...row, observation: observation?.lastObservation ?? null }, !actor.client,at),
        lastMatch: observation?.lastMatch, lastMatchState: observation?.lastMatchState ?? "unknown",
        noticeAssessment: assessments.get(row.id),
        ...await this.visibleQuote(tx, actor, row, order, at),
        orderId: order?.orderId, orderState: order?.orderState, associationPending: order?.associationPending,
        page, pageSize, moreHistory: history.length > pageSize, moreOpportunities: notices.length > pageSize,
        history: history.slice(0,pageSize).map(h => {
          const queued = h.queuedAt && new Date(h.queuedAt);
          const queuedAt = queued && queued >= row.createdAt && queued <= h.occurredAt && queued.toISOString() === h.queuedAt
            ? h.queuedAt : undefined;
          return { ...h, occurredAt: h.occurredAt.toISOString(), queuedAt };
        }),
        opportunities: notices.slice(0,pageSize).map(n => noticeView(n, row.revision,at)) };
    }, "RepeatableRead");
  }
  /** 原报价号只给同时拥有候补分析和原报价读权的后台。与资产经营联合视图分权，不能靠分析权限越过原单。 */
  conversions(actor: WaitActor, query: WaitlistConversionQuery): Promise<WaitlistConversionPage> {
    const identity = getRequestIdentity();
    if (actor.client || actor.permission !== WAITLIST_ANALYZE || !orderPermission() || identity?.audience !== "operator"
      || identity.staffApi || identity.dataScope === "own") throw new ForbiddenException("转单明细需要后台原报价与订单读权");
    if (query.period.locationId) assertPlaces(actor, [query.period.locationId]);
    return this.store.access.run(actor, async tx => {
      const range = await cohort(this.store, tx, actor, query.period, query);
      const totals = await conversionSources(tx, actor, range, "details");
      return readWaitConversions(tx, actor, query, totals);
    }, "RepeatableRead");
  }
  statistics(actor: WaitActor, period: WaitlistPeriod): Promise<WaitlistStatistics> {
    if (actor.client || actor.permission !== WAITLIST_ANALYZE || !orderPermission()) throw new ForbiddenException("转化统计需要候补分析和原订单查看权限");
    if (period.locationId) assertPlaces(actor, [period.locationId]);
    return this.store.access.run(actor, async tx => {
      const range = await cohort(this.store, tx, actor, period);
      const { at, base, instant, eventScope } = range;
      const [counts] = await tx.$queryRaw<Pick<WaitlistStatistics,"registered"|"active"|"paused"|"cancelled"|"expired">[]>(sql`${base}
        SELECT COUNT(*)::int AS registered, COUNT(*) FILTER (WHERE status='active')::int AS active, COUNT(*) FILTER (WHERE status='paused')::int AS paused,
        COUNT(*) FILTER (WHERE status='expired')::int AS expired,COUNT(*) FILTER (WHERE status='cancelled')::int AS cancelled FROM cohort`);
      const [stages] = await tx.$queryRaw<(Pick<WaitlistStatistics,"opportunities"|"accepted"|"opened"|"delivered"> & { incomplete: boolean })[]>(sql`${base}
        SELECT COUNT(*)::int AS opportunities,COUNT(*) FILTER (WHERE p."acceptedAt"<=${postgresUtc(at)})::int AS accepted,
          COALESCE(bool_or(p."customerId"<>c."customerId" OR birth.sources<>1 OR
            -- 入队关联残缺时，各运输时刻可能全空。按原任务创建时间揭示缺口，不倒推受理或污染更早的截止。
            (p."queuedAt" IS NULL AND EXISTS (SELECT 1 ${waitNoticeTask} AND original."createdAt"<=${postgresUtc(at)})) OR
            (LEAST(p."queuedAt",p."dispatchedAt",p."acceptedAt",p."deliveredAt",p."openedAt",l."sentAt")<=${postgresUtc(at)}
              AND (o.id IS NULL OR p.revision>c.revision OR o."observedAt">${postgresUtc(at)} OR ${noticeEvidence} IS NOT TRUE)) OR
            (LEAST(p."dispatchedAt",p."acceptedAt",p."deliveredAt",p."openedAt")<=${postgresUtc(at)} AND
              (l.id IS NULL OR p."dispatchedAt" IS NULL OR p."dispatchedAt">${postgresUtc(at)}))),false) AS incomplete,
          COUNT(*) FILTER (WHERE p."deliveredAt"<=${postgresUtc(at)})::int AS delivered,COUNT(*) FILTER (WHERE p."openedAt"<=${postgresUtc(at)})::int AS opened
        FROM cohort c JOIN rental_waitlist_opportunities p ON p."intentId"=c.id AND p."tenantId"=${actor.tenantId} AND p."workspaceId"=${actor.workspaceId}
        LEFT JOIN rental_waitlist_observations o ON ${waitNoticeObservation}
        LEFT JOIN rental_notification_logs l ON ${waitNoticeSource}
        JOIN rental_waitlist_revisions origin ON origin."tenantId"=p."tenantId" AND origin."workspaceId"=p."workspaceId"
          AND origin."intentId"=p."intentId" AND origin.revision=p.revision
        -- 确认或仅补同意会把派发依据指向另一次观察。机会产生的时点仍须能核到当时唯一的原预览。
        -- 定向确认及限频暂缓都沿 preview 来源保存，但不产生新机会，不能冒充出生预览或把同刻依据计为两份。
        CROSS JOIN LATERAL (SELECT count(*) AS sources FROM rental_waitlist_observations first_seen
          JOIN rental_waitlist_revisions initial ON initial."tenantId"=first_seen."tenantId" AND initial."workspaceId"=first_seen."workspaceId"
            AND initial."intentId"=first_seen."intentId" AND initial.revision=first_seen.revision
          WHERE first_seen."tenantId"=p."tenantId" AND first_seen."workspaceId"=p."workspaceId" AND first_seen."intentId"=p."intentId"
            AND first_seen.revision<=LEAST(c.revision,p.revision) AND first_seen."observedAt"=p."observedAt" AND first_seen.source='preview'
            AND (NOT (first_seen.result ? 'observationScope') OR first_seen.result->>'observationScope'='demand')
            AND NOT (first_seen.result ? 'noticeAfter')
            AND first_seen."customerId"=p."customerId" AND first_seen."demandKey"=p."demandKey" AND first_seen."locationId"=p."locationId"
            AND first_seen.result->>'status'='available' AND first_seen.result->>'observedAt'=to_char(p."observedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            AND initial.snapshot->>'queuedAt'=origin.snapshot->>'queuedAt'
            AND initial.snapshot#>'{fields,demand}'=origin.snapshot#>'{fields,demand}'
            AND initial.snapshot->'places'=first_seen.places AND initial.snapshot->'items'=first_seen.items
            AND initial."occurredAt"<=p."observedAt" AND initial.snapshot->>'status'='active') birth
        WHERE p."observedAt"<=${postgresUtc(at)} AND (${eventScope}) IS NOT FALSE`);
      if (stages.incomplete) throw new ConflictException("候补通知来源不完整，请核对原任务");
      // 当次找货沿同一登记时间窗，独立计数。
      const [searches] = await tx.$queryRaw<{ n: number }[]>(sql`SELECT COUNT(*)::int n FROM (${instant}) x`);
      const totals = await conversionSources(tx, actor, range, "counts");
      const cancelledOrders = totals.filter(x => !x.instant && x.cancelled).length;
      const instantCancelledOrders = totals.filter(x => x.instant && x.cancelled).length;
      // 只取截止前有证据的原样观察。联系偏好修订按原清单和排队期核同源，不能用派发确认的空数组覆盖缺件。
      const [stock] = await tx.$queryRaw<Array<{ shortages: WaitlistStatistics["shortages"]; shortagesUnobservedIntents: number }>>(sql`${base},
        stock AS MATERIALIZED (SELECT c.id,observation.result FROM cohort c
          LEFT JOIN LATERAL (${waitOriginalObservationSource(actor, { id: sql`c.id`, customerId: sql`c."customerId"`,
          revision: sql`c.revision`, snapshot: sql`c.snapshot` }, postgresUtc(at))}) observation ON TRUE
          WHERE c.status='active'), missing AS (
          SELECT part->>'itemGroupId' AS "itemGroupId",COUNT(DISTINCT s.id)::int AS intents,
            CASE WHEN bool_and(part->>'missingQuantity' IS NOT NULL) THEN SUM((part->>'missingQuantity')::numeric)::double precision END AS "missingQuantity",
            MIN(s.result->>'observedAt') AS "observedFrom",MAX(s.result->>'observedAt') AS "observedThrough"
          FROM stock s CROSS JOIN LATERAL jsonb_array_elements(s.result->'shortages') AS part GROUP BY part->>'itemGroupId')
        SELECT COALESCE((SELECT jsonb_agg(m ORDER BY m.intents DESC,m."itemGroupId") FROM missing m),'[]'::jsonb) AS shortages,
          (SELECT count(*)::int FROM stock WHERE result IS NULL) AS "shortagesUnobservedIntents"`);
      const { shortages, shortagesUnobservedIntents } = stock;
      if (shortages.some(row => row.missingQuantity !== null && !Number.isSafeInteger(row.missingQuantity)))
        throw new ConflictException("缺件合计超出可精确显示范围，请收窄统计范围");
      const converted = totals.filter(x => !x.instant && x.orderId).length;
      if (converted + counts.active + counts.paused + counts.cancelled + counts.expired !== counts.registered)
        throw new ConflictException("候补修订和实际订单的转化记录尚未对齐，请先核对原单");
      const { opportunities, accepted, delivered, opened } = stages;
      return { period, ...counts, opportunities, accepted, delivered, opened, converted, orders: converted, cancelledOrders,
        shortages, shortagesUnobservedIntents, instantSearches: searches.n,
        quotes: totals.filter(x => !x.instant).length, instantQuotes: totals.filter(x => x.instant).length,
        instantOrders: totals.filter(x => x.instant && x.orderId).length, instantCancelledOrders,
        conversionRate: counts.registered ? converted / counts.registered : null };
    }, "RepeatableRead");
  }
}
