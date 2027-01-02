/** 人工确认的有限批次。预览只记录真实观察，原通知队列是唯一派发者；终态只查该次原任务。 */
import { ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { postgresUtc } from "./postgres-utc";
import type { RentalHttpApplications } from "./http-applications";
import type { TenantIntegrationService } from "@rental-os/platform-server/tenant-integration";
import type { RentalNotificationTemplateV1, RentalWaitlistPolicy } from "./contracts";
import { readWaitPolicy, storedWaitPolicy } from "./waitlist-policy";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { batchReceipt, waitFilter } from "./postgres-waitlist-read";
import { effectiveStatus, waitClock, waitDispatchEvidence, waitNoticeObservation, waitNoticeSource, waitNoticeUnlinked, waitNoticeUnqueued as unqueued,
  waitNotifyImmutableSource, waitOrderBound, waitRevisionSnapshot, waitRow, type WaitNotifyBinding, type WaitNotifyItem, type WaitRow, type WaitStore } from "./postgres-waitlist";
import { waitObservationRevision } from "./postgres-waitlist-observations";
import { waitKey } from "./postgres-waitlist-order";
import { assertPlaces, waitCustomer, waitCustomerSource, type WaitActor, type WaitScope, type WaitTx } from "./waitlist-authority";
import { waitLocations } from "./waitlist-validation";
import { readWaitPricePreview } from "./waitlist-price-preview";
import { lockWaitSpecifications, recordObservation, matchInput, waitSameCandidate, type WaitMatcher } from "./waitlist-trade";
import { waitAwaitingDispatch, waitNoticeBasis, waitPartnerDigest, waitPreviewChanges, waitRecordedLoss, waitSupplyUnchanged, type WaitNoticeBasis } from "./postgres-waitlist-scan";
import { WAITLIST_NOTIFY, WAITLIST_OMISSION_REASONS, type WaitlistBatchOmission, type WaitlistCandidate, type WaitlistCommand, type WaitlistBatch, type WaitlistMatch } from "./waitlist";

export const waitEvent = "waitlist.available";
/** 仅定位已公开的服务，不能用链接代替登录和当前空间校验。旧入口和超出短信变量上限的代码由本人选服务。 */
export function waitNoticeEntry(id: string, serviceCode?: string) {
  const path = "/account?section=waitlist&opportunityId=" + encodeURIComponent(id);
  if (!serviceCode || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,190}$/u.test(serviceCode)) return path;
  const route = path + "&service=" + encodeURIComponent(serviceCode);
  return route.length <= 191 ? route : path;
}
/** 入队与实际派发使用同一投影。只取同空间的在售商品名，不从模板变量反推商品或租期。 */
export async function waitSmsVariables(tx: WaitTx, { tenantId, workspaceId }: WaitScope, candidate: WaitlistCandidate,
  opportunityId: string, expiresAt: Date, serviceCode?: string) {
  const { lines, startAt, endAt } = candidate.request;
  if (!lines.length || expiresAt.getTime() > Date.parse(candidate.expiresAt)) return;
  const ids = [...new Set(lines.flatMap(line => line.itemGroupId ? [line.itemGroupId] : []))];
  const groups = await tx.rentalItemGroup.findMany({ where: { tenantId, workspaceId, status: "enabled", id: { in: ids } },
    select: { id: true, name: true } });
  const names = new Map(groups.map(g => [g.id, g.name]));
  const parts: string[] = [];
  for (const line of lines) {
    const name = line.itemGroupId && names.get(line.itemGroupId);
    if (!name) return;
    parts.push(name + "×" + line.quantity);
  }
  // 原短信单变量限 191 字符。长清单只给明确标识的摘要，不能把前几项显示成整单。
  const full = parts.join("、");
  const items = full.length <= 191 ? full : Array.from(parts[0]).slice(0, 76).join("")
    + "…（共" + parts.length + "行，完整清单见本人候补）";
  return { items, period: startAt + " 至 " + endAt, observedAt: candidate.observedAt,
    expiresAt: expiresAt.toISOString(), entry: waitNoticeEntry(opportunityId, serviceCode) };
}
const labels = ["items", "period", "observedAt", "expiresAt", "entry"];
/** 渠道按正文顺序取值，会去重并把未提供的值变成空串。预览和派发均拒绝错位或缺值的模板。 */
export function waitSmsKeys(body: string, schema: Record<string, unknown>) {
  if (typeof body !== "string" || !schema || typeof schema !== "object" || Array.isArray(schema)) return;
  const slot = /\{\{(\w+)\}\}/gu;
  const keys = Array.from(body.matchAll(slot), match => match[1]);
  if (keys.length !== labels.length || !labels.every(key => keys.includes(key) && Object.hasOwn(schema, key))
    || /\{\{|\}\}/u.test(body.replace(slot, "")) || Object.entries(schema).some(([key, rule]) => !rule || typeof rule !== "object"
      || !("required" in rule) || typeof rule.required !== "boolean" || rule.required && !labels.includes(key))) return;
  return keys;
}
const changed = () => new ConflictException("候补批次或方案已变化，请重新预览");
interface Opportunity {
  id: string; intentId: string; revision: number; observationId: string; observedAt: Date; expiresAt: Date; logId: string | null;
  previewSource: string | null; previewSize: number; reason: string | null; previewKey: string | null; previewBy: string | null;
  customerId: string; locationId: string; demandKey: string; supply: number; queuedAt: Date | null; dispatchedAt: Date | null;
}
type PreviewMatch = WaitlistMatch & WaitNoticeBasis & { priceSequence?: number };
type Confirmation = { action: "notify"; input: WaitlistCommand & { locationId: string; batchKey: string } };
function assertOperator(actor: WaitActor, locationId: string) {
  if (actor.client || actor.permission !== WAITLIST_NOTIFY) throw new ForbiddenException("缺少当前候补通知准入");
  assertPlaces(actor, [locationId]);
}
// 多实例共用数据库时间。事务可能等候过地点锁，用本条语句开始时刻而非事务开始时刻计算间隔。
function beforeMinutes(minutes: number) {
  return sql`(statement_timestamp() AT TIME ZONE 'UTC') - make_interval(mins => ${minutes}::integer)`;
}
async function checkInterval(tx: WaitTx, scope: WaitScope, locationId: string, expected?: RentalWaitlistPolicy) {
  const policy = await readWaitPolicy(tx, scope);
  if (expected && hash(expected) !== hash(policy)) throw changed();
  const [previous] = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM rental_waitlist_opportunities
    WHERE "tenantId"=${scope.tenantId} AND "workspaceId"=${scope.workspaceId} AND "locationId"=${locationId}
      AND "queuedAt">${beforeMinutes(policy.intervalMinutes)} LIMIT 1`);
  if (previous) throw new ConflictException("尚未到下一批通知时间");
  return policy;
}
// 只在封定预览和确认时短暂锁定原地点，不跨整单查货持锁。不同操作员的两份预览可能不重叠，
// 因而不能仅靠机会上的 previewKey 发现其间已出现同条件、排在前面的合格人选。
async function lockBatchLocation(tx: WaitTx, { tenantId, workspaceId }: WaitScope, locationId: string) {
  const [place] = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM rental_fulfillment_locations WHERE "tenantId"=${tenantId}
    AND "workspaceId"=${workspaceId} AND id=${locationId} AND status='enabled' FOR NO KEY UPDATE`);
  if (!place) throw changed();
}
/** 在已锁意向后另取当前快照。checkedAt 可能被巡检清空，原样缺件摘要也不包含定向或未查全的观察。
 * 与 recordObservation 的写入条件一致：遇到同毫秒或较新原件，只退出本项，不覆盖观察或清空前序资格。 */
async function supersededObservations(tx: WaitTx, { tenantId, workspaceId }: WaitScope,
  checks: readonly { row: WaitRow; result: Pick<WaitlistMatch, "observedAt"> }[]) {
  if (!checks.length) return new Set<string>();
  const targets = checks.map(({ row, result }) =>
    sql`(${row.id}::text, ${row.revision}::integer, ${postgresUtc(new Date(result.observedAt))})`);
  const rows = await tx.$queryRaw<{ id: string }[]>(sql`SELECT t.id
    FROM (VALUES ${join(targets)}) t(id,revision,observed)
    WHERE EXISTS (SELECT 1 FROM rental_waitlist_observations o
      WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} AND o."intentId"=t.id
        AND o.revision=t.revision AND o."observedAt">=t.observed)`);
  return new Set(rows.map(row => row.id));
}
/** 调用者已锁地点和意向。仅撤下原批准范围中的一项；下一次必须复查整单，
 * 不把定向失败记为整单缺货，也不改原队列、轮次、机会起点或截止。 */
async function withdrawPreview(tx: WaitTx, actor: WaitActor, row: WaitRow, batchKey: string,
  opportunityId: string, source: string, observed: Date,
  reason: "supply_changed" | "contact_changed" | "contact_unavailable" | "frequency_limited" = "supply_changed") {
  if (row.checkedAt && row.checkedAt > observed) throw changed();
  const count = await tx.$executeRaw(sql`WITH closed AS (
      UPDATE rental_waitlist_opportunities p SET reason=${reason}
      WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND id=${opportunityId}
        AND "intentId"=${row.id} AND revision=${row.revision} AND supply=${row.supply}
        AND "previewKey"=${batchKey} AND "previewBy"=${actor.actorId} AND "previewSource"=${source}
        AND ${unqueued} AND reason IS NULL
      RETURNING "intentId")
    UPDATE rental_waitlist_intents i SET "checkedAt"=NULL FROM closed
    WHERE i."tenantId"=${actor.tenantId} AND i."workspaceId"=${actor.workspaceId} AND i.id=closed."intentId"
      AND i.revision=${row.revision} AND i.supply=${row.supply} AND i.status='active' AND NOT ${waitOrderBound}`);
  if (count !== 1) throw changed();
}
// 预览排序、前序判断及真实派发分别核对当下频率。只按 24 小时筛选会把仍在客户或商户
// 更长冷却期的旧意向排在可提醒者前面。到期仅表示可以复查，不是新的供给机会。
function noticeWindow(policy: RentalWaitlistPolicy, personalHours: ReturnType<typeof sql>) {
  return sql`make_interval(hours => GREATEST(24,${policy.intervalHours}::integer,${personalHours}))`;
}
function outsideCooldown(policy: RentalWaitlistPolicy) {
  const hours = sql`CASE WHEN i.fields#>>'{consent,intervalHours}' ~ '^[0-9]{1,4}$'
    THEN (i.fields#>>'{consent,intervalHours}')::integer ELSE 24 END`;
  return sql`NOT EXISTS (SELECT 1 FROM rental_waitlist_opportunities sent
    WHERE sent."tenantId"=i."tenantId" AND sent."workspaceId"=i."workspaceId" AND sent."customerId"=i."customerId"
      AND (sent."intentId"=i.id OR sent."demandKey"=i."demandKey")
      AND GREATEST(sent."queuedAt",sent."dispatchedAt",sent."acceptedAt")>
        (statement_timestamp() AT TIME ZONE 'UTC')-${noticeWindow(policy,hours)})`;
}
/** 补查轮转不改变同条件通知次序。逐项查货与封批之间另一个人也能预览，
 * 已有合格观察的前序机会不能因尚未封批而被越过。缺件、未同意、过期和已入队均不阻塞。 */
function earlierWaitOpportunities({ tenantId, workspaceId }: WaitScope, locationId: string, policy: RentalWaitlistPolicy,
  scope: ReturnType<typeof sql>, chosen: readonly string[]) {
  const ids = sql`SELECT jsonb_array_elements_text(CAST(${JSON.stringify(chosen)} AS JSONB))`;
  return sql`SELECT DISTINCT picked.id FROM rental_waitlist_intents i
    JOIN rental_waitlist_intents picked ON picked."tenantId"=i."tenantId" AND picked."workspaceId"=i."workspaceId"
      AND picked."locationId"=i."locationId" AND picked."demandKey"=i."demandKey"
      AND (i."queuedAt",i.id)<(picked."queuedAt",picked.id) AND picked.id IN (${ids})
    JOIN rental_waitlist_opportunities p ON p."tenantId"=i."tenantId" AND p."workspaceId"=i."workspaceId"
      AND p."intentId"=i.id AND p."customerId"=i."customerId" AND p.revision=i.revision AND p.supply=i.supply
      AND p."demandKey"=i."demandKey" AND p."locationId"=i."locationId"
      AND ${unqueued} AND p.reason IS NULL
      AND p."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC')
    JOIN rental_waitlist_observations o ON ${waitNoticeObservation}
    WHERE ${scope} AND i."tenantId"=${tenantId} AND i."workspaceId"=${workspaceId} AND i."locationId"=${locationId}
      AND i.status='active' AND i.available AND NOT ${waitOrderBound} AND i.id NOT IN (${ids})
      AND i."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC') AND i.fields#>>'{consent,sms}'='true'
      AND ${outsideCooldown(policy)}
      AND EXISTS (SELECT 1 ${waitCustomerSource({tenantId,workspaceId},sql`i."customerId"`)})`;
}
async function nextNoticeAt(tx: WaitTx, row: WaitRow, policy: RentalWaitlistPolicy, exclude?: string) {
  // 同一意向换修订、同一需求取消再登记都沿用原频率；不因换键或改偏好重新取得发送额度。
  const interval = noticeWindow(policy, sql`${row.fields.consent?.intervalHours ?? 24}::integer`);
  const [hit] = await tx.$queryRaw<{ until: Date }[]>(sql`SELECT
      GREATEST("queuedAt","dispatchedAt","acceptedAt") + ${interval} AS until
    FROM rental_waitlist_opportunities
    WHERE "tenantId"=${row.tenantId} AND "workspaceId"=${row.workspaceId} AND "customerId"=${row.customerId}
      AND ("intentId"=${row.id} OR "demandKey"=${row.demandKey})
      AND GREATEST("queuedAt","dispatchedAt","acceptedAt")>(statement_timestamp() AT TIME ZONE 'UTC')-${interval}
      ${exclude ? sql`AND id<>${exclude}` : sql``} ORDER BY until DESC LIMIT 1`);
  return hit?.until;
}
export async function waitFrequency(tx: WaitTx, row: WaitRow, policy: RentalWaitlistPolicy, exclude?: string) {
  return !(await nextNoticeAt(tx, row, policy, exclude));
}
// 锁外逐项查货只用一次数据库采样加单调耗时预筛。原批次能否入队仍由锁后的数据库时刻决定。
async function batchClock(tx: WaitTx) {
  const at = (await waitClock(tx)).getTime(), started = performance.now();
  return () => new Date(at + (performance.now() - started));
}
export function waitNoticeCandidate(result: WaitlistMatch, at: Date) {
  const candidate = result.status === "available" ? result.candidates.find(c => Date.parse(c.expiresAt)>at.getTime()) : undefined;
  if (candidate) readWaitPricePreview(candidate);
  return candidate;
}
/** 价格只追加。确认复查前读取原空间序号上界，派发时只核所选租期，不解析展示文案或重算价格。 */
export async function waitPriceCurrent(tx: WaitTx, { tenantId, workspaceId }: WaitScope,
  candidate: WaitlistCandidate, priceSequence?: number) {
  const start = candidate.request.startAt;
  if (!start || !priceSequence || !Number.isSafeInteger(priceSequence)) return false;
  const version = await tx.rentalPriceVersion.findFirst({ where: { tenantId, workspaceId, effectiveFrom: { lte: new Date(start) } },
    orderBy: [{ effectiveFrom: "desc" }, { sequence: "desc" }], select: { sequence: true } });
  return !!version && version.sequence <= priceSequence;
}
type NoticeTemplate = Pick<RentalNotificationTemplateV1, "id" | "version" | "providerTemplateCode"> & { channelRevision: string };
export function smsRevision(id: string, provider: string, updatedAt: Date) {
  return hash([id, provider, updatedAt.toISOString()]);
}
export function previewSource(candidate: WaitlistCandidate, template: NoticeTemplate,
  policy: RentalWaitlistPolicy) {
  return hash([candidate.candidateId, candidate.basis, template.id, template.version, template.providerTemplateCode,
    template.channelRevision, policy]);
}
export class WaitNotifications {
  constructor(private readonly store: WaitStore, private readonly match: WaitMatcher,
    private readonly core: Pick<RentalHttpApplications["core"], "readBusinessContext">,
    private readonly business: Pick<RentalHttpApplications["business"], "refreshWorkspaceContext" | "listNotificationTemplates" | "sendNotification">,
    private readonly sms: Pick<TenantIntegrationService, "runtimeConfig" | "assertEnabledInTransaction">,
    private readonly previewOwnerRevoked: (tx: WaitTx, row: WaitRow, userId: string) => Promise<boolean>) {}

  private async channel(tenantId: string) {
    const context = await this.core.readBusinessContext(tenantId);
    await this.business.refreshWorkspaceContext(tenantId, context);
    const settings = context.settings.notifications;
    if (!settings.enabledEvents.includes(waitEvent) || !settings.editableChannels.includes("sms")) return;
    const templates = this.business.listNotificationTemplates(tenantId, context).filter(t => t.eventCode === waitEvent
      && t.channel === "sms" && t.status === "enabled");
    const template = templates[0];
    if (templates.length !== 1 || !/^[A-Za-z0-9_.-]{1,191}$/u.test(template.providerTemplateCode ?? "")
      || !waitSmsKeys(template.body, template.variableSchema)) return;
    // 启用默认出口不表示它通过了原连通性门禁。仅在锁外解析配置；批次只绑定版本摘要。
    const config = await this.sms.runtimeConfig("sms", tenantId).catch(error => {
      if (error instanceof ServiceUnavailableException) return undefined;
      throw error;
    });
    if (!config?.revision || (config.provider !== "aliyun_sms" && config.provider !== "tencent_sms")) return;
    const { id, provider, revision } = config;
    return { context, template: { ...template, channelRevision: smsRevision(id, provider, revision.updatedAt) },
      lock: (tx: WaitTx) => this.sms.assertEnabledInTransaction(tx, tenantId, "sms", provider,
        { requireDefault: true, configRevision: revision }) };
  }
  private async priorBatch(tx: WaitTx, actor: WaitActor, request: Confirmation) {
    const receipt = await this.store.original(tx, actor, request.input.operationId, request);
    if (receipt.state === "committed") return batchReceipt(this.store, tx, actor, receipt, request);
  }
  /** 保留完整原名单，复用其中仍合法的预览。这里只核原依据，不添新机会、换确认人或延长展示期。 */
  private async retainedPreview(tx: WaitTx, actor: WaitActor, locationId: string, policy: RentalWaitlistPolicy,
    template?: NoticeTemplate): Promise<WaitlistBatch | undefined> {
    if (!template) return;
    const [head] = await tx.$queryRaw<{ key: string }[]>(sql`SELECT "previewKey" AS key FROM rental_waitlist_opportunities p
      WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND "locationId"=${locationId}
        AND "previewBy"=${actor.actorId} AND "previewKey" IS NOT NULL AND ${unqueued} AND reason IS NULL
        AND "expiresAt">(clock_timestamp() AT TIME ZONE 'UTC') ORDER BY "observedAt",id LIMIT 1`);
    if (!head) return;
    const source = sql`p."tenantId"=${actor.tenantId} AND p."workspaceId"=${actor.workspaceId}
      AND p."locationId"=${locationId} AND p."previewKey"=${head.key} AND p."previewBy"=${actor.actorId}`;
    const [count] = await tx.$queryRaw<{ total: number }[]>(sql`SELECT count(*)::int AS total FROM rental_waitlist_opportunities p WHERE ${source}`);
    const scope = await waitFilter(this.store, tx, actor);
    const rows = await tx.$queryRaw<Array<WaitRow & { orderBound: boolean; size: number; ready: boolean;
      opportunityRevision: number; opportunitySupply: number; opportunityExpiresAt: Date; notificationStarted: boolean;
      previewSource: string | null; result: PreviewMatch | null; phone: string | null }>>(sql`
      SELECT i.*,${waitOrderBound} AS "orderBound",p."previewSize" AS size,p."previewSource",o.result,
        p.revision AS "opportunityRevision",p.supply AS "opportunitySupply",p."expiresAt" AS "opportunityExpiresAt",
        NOT ${unqueued} AS "notificationStarted",
        (p.revision=i.revision AND p.supply=i.supply AND p."demandKey"=i."demandKey" AND p."locationId"=i."locationId"
          AND p.reason IS NULL AND p."logId" IS NULL AND p."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC')) AS ready,
        (SELECT CASE WHEN NOT a."mustChangePassword" AND trim(a."loginPhone") ~ '^[+]?[0-9][0-9 -]{5,24}$'
            AND translate(a."loginPhone",' -','') ~ '^[+]?[0-9]{6,20}$'
            AND translate(c.phone,' -','')=translate(a."loginPhone",' -','') THEN trim(a."loginPhone") END
          ${waitCustomerSource(actor, sql`i."customerId"`)}) AS phone
      FROM rental_waitlist_opportunities p JOIN rental_waitlist_intents i ON i."tenantId"=p."tenantId"
        AND i."workspaceId"=p."workspaceId" AND i.id=p."intentId" AND i."customerId"=p."customerId"
      LEFT JOIN rental_waitlist_observations o ON ${waitNoticeObservation}
      WHERE ${source} AND ${scope} ORDER BY i."queuedAt",i.id LIMIT ${storedWaitPolicy(undefined).limit+1} FOR SHARE OF i`);
    // 商户可以收紧上限。仍按系统最大批量核全旧名单，失权或缺原观察一律拒绝。
    if (!rows.length || rows.length!==count.total || rows.length>storedWaitPolicy(undefined).limit
      || rows.some(row => !row.result) || new Set(rows.map(row => row.id)).size!==rows.length) throw changed();
    // 旧名单超限，或某项已沿新修订另行预览：整份旧键作废，不能用其余几行继续确认。
    let valid = rows.length<=policy.limit && rows.every(row => row.size===rows.length);
    const entries: WaitlistBatch["entries"] = [];
    const at = await waitClock(tx);
    for (const row of rows) {
      if (!valid) break;
      const result = row.result, candidate = result && waitNoticeCandidate(result, at);
      if (row.notificationStarted) { valid=false; break; }
      // 单项已明确退出仍保留其余合法观察；重新展示时只封定当前合格项，不递补新机会。
      const ended = row.opportunityExpiresAt<=at ? "opportunity_expired"
        : row.orderBound || row.revision!==row.opportunityRevision || effectiveStatus(row,at)!=="active" ? "intent_changed"
        : !row.fields.consent?.sms ? "not_consented" : !row.available || row.supply!==row.opportunitySupply ? "supply_lost" : undefined;
      if (ended) { entries.push({intentId:row.id,revision:row.opportunityRevision,eligible:false,reason:ended}); continue; }
      if (!row.ready || !row.phone
        || row.contactHash !== this.store.access.contactKey(actor,row.customerId,row.phone)
        || !result || !candidate || row.previewSource !== previewSource(candidate,template,policy)
        || !await waitPriceCurrent(tx,actor,candidate,result.priceSequence) || !await waitFrequency(tx,row,policy)
        || !await waitSupplyUnchanged(tx,row,candidate,result,this.store.access)
        || await waitRecordedLoss(tx,row,at)) { valid = false; break; }
      entries.push({intentId:row.id,revision:row.opportunityRevision,eligible:true});
    }
    if (valid) {
      const eligible = entries.filter(entry => entry.eligible).map(entry => entry.intentId);
      const earlier = eligible.length ? await tx.$queryRaw<{ id: string }[]>(earlierWaitOpportunities(actor,locationId,policy,scope,eligible)) : [];
      // 前序阻塞可能在确认前解除，不能沿同一键把预览显示为不可发的人重新放入确认名单。
      if (eligible.length && !earlier.length) {
        if (eligible.length===rows.length) return { ...policy,locationId,batchKey:head.key,entries };
        // 重新预览时已退出的人不属于这次确认。旧键不能同时表示两份不同的合格名单，
        // 否则下一次原号的入队项和剔除项之和会多于办理人实际看到的合格人数。
        const batchKey = hash([actor.tenantId,actor.workspaceId,actor.actorId,locationId,policy,head.key,eligible,randomUUID()]);
        const keep = sql`p."intentId" IN (SELECT jsonb_array_elements_text(${JSON.stringify(eligible)}::jsonb))`;
        const updated = await tx.$executeRaw(sql`UPDATE rental_waitlist_opportunities p SET
          "previewKey"=CASE WHEN ${keep} THEN ${batchKey} END,"previewSize"=CASE WHEN ${keep} THEN ${eligible.length}::int END
          WHERE ${source} AND p."previewSize"=${rows.length} AND ${unqueued} AND (NOT (${keep}) OR
              (p.reason IS NULL AND p."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC')))`);
        if (updated!==rows.length) throw changed();
        return { ...policy,locationId,batchKey,entries };
      }
    }
    // 没有可复用的合法项或办理依据已变，才撤去未入队预览；机会号、原期限和已入队任务保持不变。
    await tx.$executeRaw(sql`UPDATE rental_waitlist_opportunities p SET "previewKey"=NULL WHERE ${source} AND ${unqueued}`);
  }
  private async evaluate(actor: WaitActor, row: WaitRow & { priceSequence: number | null; basis: WaitNoticeBasis }, result: WaitlistMatch, policy: RentalWaitlistPolicy,
    template?: NoticeTemplate) {
    const { tenantId, workspaceId, actorId } = actor;
    return this.store.access.run(actor, async tx => {
      // 员工代改持客户锁再锁意向；预览和确认也沿同一顺序，不能持意向等客户。
      const contact = row.fields.consent?.sms && result.status === "available" ? await waitCustomer(tx, actor, row.customerId).catch(error => {
        if (error instanceof ForbiddenException) return undefined;
        throw error;
      }) : undefined;
      const current = await waitRow(tx, actor, row.id, true);
      await this.store.access.visible(tx, actor, current.customerId, waitLocations(current.fields.demand));
      // 逐项查货在事务外进行。已过期、暂停或改过条件的单项不能写回旧观察，也不应挡住后续合格者。
      if (current.customerId !== row.customerId) throw changed();
      const at = await waitClock(tx);
      if (current.orderBound || current.revision !== row.revision || effectiveStatus(current,at) !== "active") return { reason: "intent_changed" };
      const observed = new Date(result.observedAt), choice = waitNoticeCandidate(result,at);
      // 巡检可在整单查货期间关闭旧轮次；旧结果不能用来开启新轮次。
      if (current.supply !== row.supply || current.available !== row.available
        || current.checkedAt && current.checkedAt >= observed || current.observation && current.observation.observedAt >= result.observedAt
        || (await supersededObservations(tx,actor,[{row:current,result}])).has(current.id))
        return { reason: "unavailable" };
      const withdrawal = current.available && choice ? await waitRecordedLoss(tx, current, observed) : undefined;
      // 连续供给只会因明确整单缺货或不可替代的原池确实跌破需求而中断。
      const lost = result.status === "shortage" && result.complete;
      const renewed = !!choice && (!current.available || !!withdrawal);
      // 有过明确中断，但上一条提醒仍在限频期：只记本次观察和下次可复核时点。
      // 不能先消耗短展示期，也不能给任何已创建的机会续期。到点仍须重查原整单。
      const blockedUntil = renewed && current.fields.consent?.sms ? await nextNoticeAt(tx, current, policy) : undefined;
      const partnerDigest = choice && current.fields.consent?.sms && template && !blockedUntil
        ? await waitPartnerDigest(tx,current,choice,this.store.access) : undefined;
      const evidence = { ...result, priceSequence: row.priceSequence ?? undefined, ...row.basis, partnerDigest, withdrawal,
        ...(blockedUntil && { noticeAfter: blockedUntil.toISOString() }) };
      const observation = await recordObservation(tx, matchInput(current), evidence, actorId, "preview");
      if (choice && !renewed && template && current.fields.consent?.sms && contact?.phone
        && this.store.access.contactKey(actor,row.customerId,contact.phone)===row.contactHash && await waitFrequency(tx,current,policy)) {
        const [sealed] = await tx.$queryRaw<Opportunity[]>(sql`SELECT * FROM rental_waitlist_opportunities p
          WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "intentId"=${row.id}
            AND revision=${current.revision} AND supply=${current.supply} AND "customerId"=${current.customerId}
            AND "demandKey"=${current.demandKey} AND "locationId"=${current.locationId}
            AND "previewKey" IS NOT NULL AND "previewBy" IS NOT NULL AND "previewSize">0 AND reason IS NULL
            AND ${unqueued}
            AND "expiresAt">(clock_timestamp() AT TIME ZONE 'UTC') FOR UPDATE`);
        // 同方案的并发刷新只落自己的观察，不改原观察号、批次或 checkedAt；
        // 后者也不能无故使正在做定向复核的原确认失效。原期限若已缩短则回到新预览。
        if (sealed && sealed.previewSource===previewSource(choice,template,policy)
          && sealed.expiresAt<=current.expiresAt && sealed.expiresAt.getTime()<=Date.parse(choice.expiresAt)
          && (!sealed.previewBy || sealed.previewBy===actorId || !await this.previewOwnerRevoked(tx,current,sealed.previewBy)))
          return { reason: "opportunity_in_preview" };
      }
      const supply = current.supply + (renewed && !blockedUntil ? 1 : 0);
      // 选页后另一操作者可能已经确认入队。保留本次真实整单观察供派发复验，
      // 但不能挪动原任务的定向检查时点；明确缺货或已证实的中断仍由新观察接管。
      const checkedAt = current.available && !lost && !renewed && current.checkedAt?.getTime() !== row.checkedAt?.getTime()
        ? sql`CASE WHEN ${waitAwaitingDispatch} THEN i."checkedAt" ELSE ${postgresUtc(observed)} END` : postgresUtc(observed);
      await tx.$executeRaw(sql`UPDATE rental_waitlist_intents i SET "checkedAt"=${checkedAt},supply=${supply},
        available=${choice ? !blockedUntil : !lost && current.available} WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${row.id}`);
      if (!choice) {
        // 本轮已不能证明上一批未发机会仍可用，撤下其预览。暂时受限不意味着供给消失，
        // 下一次成功复核仍复用原机会和截止，不能借此重发已入队的通知。
        const reason = result.status==="incomplete" || result.status==="unavailable" ? "notice_unavailable" : "supply_changed";
        if (current.available && !lost) await tx.$executeRaw(sql`UPDATE rental_waitlist_opportunities p
          SET reason=COALESCE(reason,${reason})
          WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "intentId"=${row.id}
            AND revision=${current.revision} AND supply=${current.supply} AND ${unqueued}`);
        return { reason: result.status === "available" ? "candidate_expired" : result.status };
      }
      if (renewed) {
        if (withdrawal) await tx.$executeRaw(sql`UPDATE rental_waitlist_opportunities SET reason='supply_lost'
          WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "intentId"=${row.id} AND supply=${current.supply}
            AND "dispatchedAt" IS NULL AND reason IS NULL`);
        if (blockedUntil) return { reason: "frequency_limited" };
        const expires = new Date(Math.min(current.expiresAt.getTime(), Date.parse(choice.expiresAt), observed.getTime() + policy.displayMinutes * 60000));
        await tx.$executeRaw(sql`INSERT INTO rental_waitlist_opportunities
          (id,"tenantId","workspaceId","intentId",revision,supply,"observationId","demandKey","customerId","locationId","observedAt","expiresAt")
          VALUES (${randomUUID()},${tenantId},${workspaceId},${row.id},${row.revision},${supply},${observation},${row.demandKey},
            ${row.customerId},${row.locationId},${postgresUtc(observed)},${postgresUtc(expires)})`);
      } else if (current.fields.consent?.sms) {
        // 补充同意或收紧截止后，必须重新查货，只复用同一排队期、从未入队且仍有效的机会。逐份核原修订，
        // 不能用同一毫秒的 queuedAt 跨过暂停恢复或改动后又改回的需求。原机会起点/截止不延长。
        await tx.$executeRaw(sql`UPDATE rental_waitlist_opportunities p SET revision=${current.revision},
          "observationId"=${observation},"previewKey"=NULL,"previewBy"=NULL,"previewSize"=NULL,"previewSource"=NULL,
          "expiresAt"=LEAST(p."expiresAt",${postgresUtc(current.expiresAt)},${postgresUtc(new Date(choice.expiresAt))})
          WHERE p."tenantId"=${tenantId} AND p."workspaceId"=${workspaceId} AND p."intentId"=${current.id}
            AND p.supply=${supply} AND p."demandKey"=${current.demandKey} AND p.revision<${current.revision}
            AND ${unqueued}
            AND p."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC') AND p."observedAt"<=${postgresUtc(observed)}
            AND p."customerId"=${current.customerId} AND p."locationId"=${current.locationId}
            AND EXISTS (SELECT 1 FROM rental_waitlist_observations o
              JOIN rental_waitlist_revisions v ON v."tenantId"=o."tenantId" AND v."workspaceId"=o."workspaceId"
                AND v."intentId"=o."intentId" AND v.revision=o.revision
              WHERE ${waitNoticeObservation} AND ${waitObservationRevision({ id: sql`${current.id}`,
                customerId: sql`${current.customerId}`, revision: sql`${current.revision}`,
                snapshot: sql`CAST(${JSON.stringify(waitRevisionSnapshot(current))} AS JSONB)` }, "pending_notice")})`);
      }
      // 同一修订的候选也可能缩短办理期。封定新预览前只收紧未入队机会，
      // 否则预览展示的期限会晚于候选，确认时必被 waitSmsVariables 拒绝；已入队原件保持不变。
      const [opp] = await tx.$queryRaw<Opportunity[]>(sql`UPDATE rental_waitlist_opportunities p
        SET "expiresAt"=LEAST(p."expiresAt",${postgresUtc(current.expiresAt)},${postgresUtc(new Date(choice.expiresAt))})
        WHERE p."tenantId"=${tenantId} AND p."workspaceId"=${workspaceId} AND p."intentId"=${row.id}
          AND p.supply=${supply} AND p.revision=${current.revision} AND ${unqueued}
        RETURNING p.*`);
      // 撤回同意不重排，也不把上一修订的机会改挂到本次。预览解释当前资格，原机会保留当时的原因。
      if (!opp || opp.revision !== row.revision || opp.logId || opp.expiresAt<=at)
        return { reason: current.fields.consent?.sms ? "no_new_opportunity" : "not_consented" };
      const reason = !current.fields.consent?.sms ? "not_consented" : !contact?.phone ? "contact_unavailable"
        : this.store.access.contactKey(actor,row.customerId,contact.phone) !== row.contactHash ? "contact_changed"
        : !template ? "channel_unavailable" : !renewed && !await waitFrequency(tx, current, policy) ? "frequency_limited" : undefined;
      const source = template && previewSource(choice,template,policy);
      // 原机会起点/期限不动；本次未入队原因必须定位到本次真实预览，不能在回读时借用旧观察解释较新原因。
      await tx.$executeRaw(sql`UPDATE rental_waitlist_opportunities p SET reason=${reason ?? null},"observationId"=${observation},"previewKey"=NULL
        WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${opp.id} AND ${unqueued}`);
      return { reason, id: opp.id, observationId: observation, source };
    });
  }
  async preview(actor: WaitActor, locationId: string): Promise<WaitlistBatch> {
    assertOperator(actor, locationId);
    // 先核候补准入，再在事务外取原渠道。渠道恢复时，尚在展示期的未入队机会应能立刻复查；
    // 缺配期间不能让同一批记录反复挤占后面的查货名额。
    const policy = await this.store.access.run(actor, tx => checkInterval(tx, actor, locationId));
    const channel = await this.channel(actor.tenantId);
    const retained = await this.store.access.run(actor,async tx => {
      await lockBatchLocation(tx,actor,locationId);
      await checkInterval(tx,actor,locationId,policy);
      return this.retainedPreview(tx,actor,locationId,policy,channel?.template);
    });
    if (retained) return retained;
    const { rows, now } = await this.store.access.run(actor, async tx => {
      await checkInterval(tx, actor, locationId, policy);
      const scope = await waitFilter(this.store, tx, actor);
      // 先在获权的同条件队列里计算本轮触发点，再过滤近期查过的行。新登记或补扫命中时，
      // 排在前面且仅有旧缺货观察的人也要复核。补查按已落库的整单预览轮转；
      // checkedAt 会被补扫清空，pending/限频待核也不能每轮都将同一前段置为无穷优先。
      const cutoff = beforeMinutes(policy.intervalMinutes);
      const pending = await tx.$queryRaw<Array<WaitRow & { activeCustomer: boolean; priceSequence: number | null }>>(sql`WITH RECURSIVE waiting AS MATERIALIZED (
        SELECT i.id,i.revision,i."demandKey",i."queuedAt",i."checkedAt",attempt."previewedAt",p.id IS NOT NULL AS pending,
          p.id IS NOT NULL AND p."previewKey" IS NULL AS unsealed,${waitAwaitingDispatch} AS "awaitingDispatch",
          -- 仅决定有限查货窗口的先后。不具备短信同意或仍在绝对冷却期的意向保留原排队时间，
          -- 不能挤掉本次可能通知的人；留有余量时仍查货并记录实际跳过原因。
          (i.fields#>'{consent,sms}'='true'::jsonb) IS TRUE AND ${outsideCooldown(policy)} AS actionable,
          deferred."readyAt"<=(statement_timestamp() AT TIME ZONE 'UTC') AS ready,deferred.recheck,
          NOT i.available AND i.fields->'consent'->>'sms'='true' AS revisit,
          -- 已有轮次仍要巡检中断，sweptAt 会定期前移，但本身不代表又恢复一次。
          -- 有确切中断时作业会清除 available，再按首次唤醒时点让前序需求复查。
          CASE WHEN i."checkedAt" IS NULL AND i.available THEN i."updatedAt"
            WHEN i."checkedAt" IS NULL THEN GREATEST(i."sweptAt",i."updatedAt")
            WHEN deferred.recheck THEN i."checkedAt"
            WHEN deferred."readyAt"<=(statement_timestamp() AT TIME ZONE 'UTC') THEN deferred."readyAt" END AS wake
        FROM rental_waitlist_intents i
        LEFT JOIN LATERAL (
          -- 仅作本修订的续读位置，不作供给或发送许可；定向确认不能推进整单补查的位置。
          -- 原观察持久化后即便本轮到达总时限或进程重启，后续未查意向仍先于刚查过的行。
          SELECT o."observedAt" AS "previewedAt" FROM rental_waitlist_observations o
          WHERE o."tenantId"=i."tenantId" AND o."workspaceId"=i."workspaceId" AND o."intentId"=i.id
            AND o.revision=i.revision AND o."customerId"=i."customerId" AND o."demandKey"=i."demandKey"
            AND o.source='preview' AND o.result->>'observationScope' IS DISTINCT FROM 'candidate'
          ORDER BY o."observedAt" DESC LIMIT 1
        ) attempt ON TRUE
        LEFT JOIN rental_waitlist_opportunities p ON p."tenantId"=i."tenantId" AND p."workspaceId"=i."workspaceId"
          AND p."intentId"=i.id AND p.revision=i.revision AND p.supply=i.supply AND p."customerId"=i."customerId" AND p."demandKey"=i."demandKey"
          AND (p.reason IS NULL OR (${!!channel} AND p.reason='channel_unavailable'))
          AND ${unqueued}
          AND p."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC')
        LEFT JOIN LATERAL (
          -- 观察仅按 ID 唯一。同毫秒可能有其它来源或不含 noticeAfter 的记录，不能先过滤它们再挑一条。
          -- 歧义/缺证只唤醒原整单复查；真正入队仍重核原机会、同意和原发送账，既不提前发送也不给旧供给续期。
          SELECT CASE WHEN count(*)=1 THEN MAX(e."readyAt") END AS "readyAt",
            count(*)<>1 OR bool_or(e.source IS DISTINCT FROM 'preview'
              OR e.result->>'observedAt' IS DISTINCT FROM to_char(i."checkedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
              OR e.result ? 'noticeAfter' AND (e.result->>'status' IS DISTINCT FROM 'available'
                OR e."readyAt" IS NULL OR e."readyAt"<=i."checkedAt")) AS recheck
          FROM (
            SELECT o.result,o.source,CASE WHEN o.result->>'noticeAfter'
                ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}Z$'
                AND pg_input_is_valid(o.result->>'noticeAfter','timestamp with time zone')
              THEN (o.result->>'noticeAfter')::timestamptz AT TIME ZONE 'UTC' END AS "readyAt"
            FROM rental_waitlist_observations o
            WHERE NOT i.available AND i."checkedAt" IS NOT NULL AND i.fields#>>'{consent,sms}'='true'
              AND o."tenantId"=i."tenantId" AND o."workspaceId"=i."workspaceId" AND o."intentId"=i.id
              AND o.revision=i.revision AND o."observedAt"=i."checkedAt" AND o."locationId"=i."locationId"
              AND o."customerId"=i."customerId" AND o."demandKey"=i."demandKey" LIMIT 2
          ) e
        ) deferred ON NOT i.available AND i."checkedAt" IS NOT NULL AND i.fields#>>'{consent,sms}'='true'
        WHERE ${scope} AND i.status='active' AND NOT ${waitOrderBound}
          AND i."locationId"=${locationId} AND i."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC')
      ), ${waitPreviewChanges(actor, cutoff)}, ranked AS (
        SELECT w.*,c.changed,
          MAX(CASE WHEN c.changed THEN c.wake ELSE w.wake END)
            OVER (PARTITION BY "demandKey") AS latest FROM waiting w LEFT JOIN probed c ON c.id=w.id
      ), due_preview AS (
        SELECT id,"demandKey","queuedAt",actionable,COALESCE("previewedAt",TIMESTAMP '-infinity') AS turn,
          -- 旧机会过期不等于该需求已退出。同一池可能在两次预览之间失去又恢复，available 仍为真。
          -- 只有被唤醒、尚未补查的前序人才借位。单纯超过间隔仍按上次预览轮转，避免每批重查同一段。
          (unsealed OR revisit AND (ready OR recheck OR "checkedAt"<latest)
            OR NOT pending AND NOT "awaitingDispatch" AND (changed OR "checkedAt" IS NULL)) AS awakened
        FROM ranked
        WHERE pending OR ready OR recheck OR changed OR "checkedAt" IS NULL
          -- 下一批可早于上一批的展示截止。例行预览不改写已入队任务的定向检查时点；
          -- 原池有变仍由 changed 唤醒，派发前也要按该任务的原观察重核。
          OR (NOT "awaitingDispatch" AND "checkedAt"<${cutoff})
          OR (revisit AND "checkedAt"<latest)
      ), batch AS (
        -- 新人从未查过，不能只凭其补查位置越过同条件刚被唤醒的前序人。
        -- 仅本轮待核者借用后序的查货位置；已经查过仍缺货的、他人已封批的，继续正常轮转。
        SELECT id,"queuedAt",actionable,CASE WHEN awakened THEN MIN(turn) FILTER (WHERE awakened) OVER (
          PARTITION BY "demandKey",actionable ORDER BY "queuedAt" DESC,id DESC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
          ELSE turn END AS priority FROM due_preview
        ORDER BY actionable DESC,priority,"queuedAt",id LIMIT ${policy.limit * 3}
      ) SELECT i.*,EXISTS (SELECT 1 ${waitCustomerSource(actor, sql`i."customerId"`)}) AS "activeCustomer",
          (SELECT MAX(sequence) FROM rental_price_versions WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId}) AS "priceSequence"
        FROM batch b JOIN rental_waitlist_intents i ON i.id=b.id
        AND i."tenantId"=${actor.tenantId} AND i."workspaceId"=${actor.workspaceId}
        ORDER BY b.actionable DESC,b.priority,b."queuedAt",b.id`);
      const sources = await waitNoticeBasis(tx,actor,pending);
      const rows = pending.map(row => {
        const basis = sources.get(row.id);
        if (!basis) throw changed();
        return { ...row,basis };
      });
      return { rows, now: await batchClock(tx) };
    });
    const entries: WaitlistBatch["entries"] = [], accepted: { id: string; observationId: string; source: string; intentId: string; revision: number }[] = [];
    const deadline = performance.now() + 12000;
    for (const row of rows) {
      if (accepted.length >= policy.limit || performance.now() >= deadline) break;
      const at = now();
      if (effectiveStatus(row,at) !== "active") continue;
      // 客户资格已失效时不进入原报价。只记本次资格受限，不据此判断缺货，员工失权仍终止整批。
      const attemptedAt = at.toISOString();
      const result: WaitlistMatch = row.basis.loadingDigest === null
        ? { observedAt: attemptedAt, status: "unavailable", complete: false, candidates: [], shortages: [],
          reasons: ["原装车占用暂未核实，请保留需求稍后复查"] }
        : row.activeCustomer ? await this.match(matchInput(row)).catch(error => {
        if (!(error instanceof ServiceUnavailableException)) throw error;
        // 原读口明确不可用仍留一次失败观察，下一轮才能续到后面的人；不推断缺货，不取消原机会或自动发信。
        return { observedAt: attemptedAt, status: "unavailable" as const, complete: false, candidates: [], shortages: [],
          reasons: ["本次整单查货暂不可核实，请保留原需求稍后复核"] };
      }) : { observedAt: attemptedAt, status: "restricted", complete: false, candidates: [], shortages: [],
        reasons: ["资格、品类规则或原报价依据受限，请重新核对"] };
      const { id, observationId, source, reason } = await this.evaluate(actor, row, result, policy, channel?.template);
      if (id && observationId && source && !reason) accepted.push({ id, observationId, source, intentId: row.id, revision: row.revision });
      entries.push({ intentId: row.id, revision: row.revision, eligible: !!id && !!observationId && !!source && !reason, reason });
    }
    return this.store.access.run(actor, async tx => {
      await lockBatchLocation(tx, actor, locationId);
      await checkInterval(tx, actor, locationId, policy);
      // 另一份同人预览可能在本次整单查货期间先封定。优先回到完整原批次，不重绑其中几项。
      const retained = await this.retainedPreview(tx,actor,locationId,policy,channel?.template);
      if (retained) return retained;
      // 逐项查货完成后再封定可展示范围。复核期间只允许剔除已失效的机会；权限收窄则不返回残缺名单。
      const scope = await waitFilter(this.store, tx, actor);
      const visible = await tx.$queryRaw<Array<{ id: string; revision: number; opportunity: string | null; observationId: string | null }>>(sql`
        SELECT i.id,i.revision,p.id AS opportunity,p."observationId" FROM rental_waitlist_intents i
        LEFT JOIN rental_waitlist_opportunities p ON p."tenantId"=i."tenantId" AND p."workspaceId"=i."workspaceId"
          AND p."intentId"=i.id AND p.revision=i.revision AND p.supply=i.supply AND p."customerId"=i."customerId"
          AND i.status='active' AND i.available AND i."locationId"=${locationId} AND NOT ${waitOrderBound}
          AND i."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC') AND p."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC')
          AND p.reason IS NULL AND ${unqueued}
        WHERE ${scope} AND i.id IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(entries.map(e => e.intentId))} AS JSONB)))
        ORDER BY i."queuedAt",i.id FOR SHARE OF i`);
      if (visible.length !== entries.length) throw changed();
      const latest = new Map(visible.map(row => [row.id, row]));
      // 多份预览可以先后复查同一机会。封批只认本次保存的观察，不能将旧 source 配给较新观察并覆盖其批次。
      const current = accepted.filter(entry => latest.get(entry.intentId)?.opportunity === entry.id
        && latest.get(entry.intentId)?.observationId === entry.observationId
        && latest.get(entry.intentId)?.revision === entry.revision);
      // 未查过的后序项可以先得到查货结果，但不能越过另一份有效预览中的同条件前序人。
      // 单项暂缓不拖垮本批其他条件的合格项；确认事务还会沿同一原记录再核一次。
      const predecessors = current.length ? await tx.$queryRaw<{ id: string }[]>(
        earlierWaitOpportunities(actor, locationId, policy, scope, current.map(entry => entry.intentId))) : [];
      const blocked = new Set(predecessors.map(row => row.id));
      const eligible = current.filter(entry => !blocked.has(entry.intentId));
      const batchKey = hash([actor.tenantId, actor.workspaceId, actor.actorId, locationId, policy, eligible, randomUUID()]);
      for (const entry of eligible) {
        if (await tx.$executeRaw(sql`UPDATE rental_waitlist_opportunities p SET "previewKey"=${batchKey},"previewBy"=${actor.actorId},
          "previewSource"=${entry.source},"previewSize"=${eligible.length} WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId}
          AND id=${entry.id} AND "intentId"=${entry.intentId} AND revision=${entry.revision}
          AND "observationId"=${entry.observationId}
          AND ${unqueued} AND reason IS NULL AND "expiresAt">(clock_timestamp() AT TIME ZONE 'UTC')`) !== 1) throw changed();
      }
      return { ...policy, locationId, batchKey, entries: entries.map(entry => entry.eligible && !eligible.some(p => p.intentId === entry.intentId)
        ? { ...entry, eligible: false, reason: blocked.has(entry.intentId) ? "earlier_opportunity_pending" : "intent_changed" } : entry) };
    });
  }
  async notify(actor: WaitActor, input: Confirmation["input"]) {
    assertOperator(actor, input.locationId);
    const request: Confirmation = { action: "notify", input };
    try { return await this.confirmBatch(actor, request); }
    catch (error) {
      if (!(error instanceof ConflictException)) throw error;
      // 同键请求可能在预备后才排到地点锁；首个提交已使旧预览或批次间隔失效。
      // 退出失败事务后只核原号，避免把已入队显示成未办理；不放宽间隔、不再执行发送。
      const receipt = await this.store.access.run(actor, tx => this.priorBatch(tx, actor, request));
      if (receipt) return receipt;
      throw error;
    }
  }
  private async confirmBatch(actor: WaitActor, request: Confirmation) {
    const { operationId, locationId, batchKey } = request.input, { tenantId, workspaceId, actorId } = actor;
    const preparation = await this.store.access.run(actor, async tx => {
      // 同一员工的写请求沿成员身份锁串行。原号和批次间隔须在同一锁期裁定。
      const receipt = await this.priorBatch(tx, actor, request);
      if (receipt) return { receipt };
      const policy = await checkInterval(tx, actor, locationId);
      const scope = await waitFilter(this.store, tx, actor);
      const preview = await tx.$queryRaw<Array<WaitRow & { orderBound: boolean; ready: boolean; opportunityId: string; opportunityExpiresAt: Date;
        opportunityRevision: number; opportunitySupply: number; opportunityDemandKey: string; previewSize: number; previewSource: string;
        previewMatch: PreviewMatch | null }>>(sql`
        SELECT i.*,${waitOrderBound} AS "orderBound",p.id AS "opportunityId",p."expiresAt" AS "opportunityExpiresAt",
          p.revision AS "opportunityRevision",p.supply AS "opportunitySupply",p."demandKey" AS "opportunityDemandKey",
          p."previewSize",p."previewSource",o.result AS "previewMatch",
          (p.revision=i.revision AND p.supply=i.supply AND p."demandKey"=i."demandKey" AND p."locationId"=i."locationId"
            AND i.status='active' AND i.available AND i.fields#>>'{consent,sms}'='true'
            AND i."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC') AND p."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC')
            AND ${unqueued} AND p.reason IS NULL AND EXISTS (SELECT 1 ${waitCustomerSource(actor, sql`i."customerId"`)})) AS ready
        FROM rental_waitlist_intents i
        JOIN rental_waitlist_opportunities p ON p."tenantId"=i."tenantId" AND p."workspaceId"=i."workspaceId" AND p."intentId"=i.id
          AND p."customerId"=i."customerId"
        LEFT JOIN rental_waitlist_observations o ON ${waitNoticeObservation}
        WHERE ${scope} AND p."locationId"=${locationId} AND p."previewKey"=${batchKey} AND p."previewBy"=${actorId}
        ORDER BY i."queuedAt",i.id LIMIT ${policy.limit+1}`);
      if (!preview.length || preview.length > policy.limit || preview.some(p => p.previewSize !== preview.length)
        || new Set(preview.map(row => row.id)).size!==preview.length
        || new Set(preview.map(row => row.opportunityId)).size!==preview.length) throw changed();
      // 先核完整原批次，再剔除已明确结束的项。不能先用状态/截止过滤再把部分过期误判成原名单缺失。
      // 缺原选择/收据仍不当作未成交；真正缺项或权限收窄仍整批拒绝，不猜清单。
      const pending = preview.filter(row => row.ready && !row.orderBound);
      if (!pending.length) throw changed();
      const version = await tx.rentalPriceVersion.findFirst({ where: { tenantId, workspaceId },
        orderBy: { sequence: "desc" }, select: { sequence: true } });
      if (!version) throw changed();
      const supply = await waitNoticeBasis(tx, actor, pending);
      if (pending.some(row => !supply.has(row.id))) throw changed();
      return { rows: preview, pending, policy, priceSequence: version.sequence, supply, now: await batchClock(tx) };
    });
    if (preparation.receipt) return preparation.receipt;
    const { rows, pending, policy, priceSequence, supply, now } = preparation;
    const channel = await this.channel(tenantId);
    if (!channel) {
      const receipt = await this.store.access.run(actor, tx => this.priorBatch(tx, actor, request));
      if (receipt) return receipt;
      throw new ConflictException("候补短信渠道或有效模板未就绪");
    }
    const { context, template } = channel;
    const verified: Array<{ row: typeof rows[number]; result: WaitlistMatch }> = [];
    const skipped = new Map<string,WaitlistBatchOmission["reason"]>();
    for (const row of pending) {
      // 前一项查货可能已跨过本项的原截止；明确到期只撤去这一项，不把整批显示成来源冲突。
      const before = now();
      if (row.opportunityExpiresAt<=before) { skipped.set(row.id,"opportunity_expired"); continue; }
      if (supply.get(row.id)?.loadingDigest === null) { skipped.set(row.id,"notice_unavailable"); continue; }
      // 批次只确认其原观察中已展示的方案。原方案即使不再位于有限搜索的前列，也不能改选或误报缺货。
      const originalMatch = row.previewMatch, selected = originalMatch && waitNoticeCandidate(originalMatch,before);
      if (!originalMatch || !selected || previewSource(selected, template, policy) !== row.previewSource) throw changed();
      // 匹配器既可能返回 unavailable，也可能因该行的原库存/规格依据暂缺而抛 503。
      // 只在锁外隔离此项；原身份、范围拒绝和数据库异常仍使整批退出。
      const matched = await this.match(matchInput(row), structuredClone(selected)).catch(error => {
        if (error instanceof ServiceUnavailableException) return undefined;
        throw error;
      });
      const after = now();
      if (row.opportunityExpiresAt<=after) { skipped.set(row.id,"opportunity_expired"); continue; }
      // 定向复查缺证不等于整单缺货。保留该机会原来的排队位置和截止，仍由前序检查
      // 阻断同条件后来者；不同条件的已核项可继续。权限/原件异常照常抛出。
      if (!matched || matched.status === "incomplete" || matched.status === "unavailable") {
        skipped.set(row.id,"notice_unavailable");
        continue;
      }
      const candidate = matched.status === "available" ? matched.candidates.find(current => waitSameCandidate(selected, current)
        && Date.parse(current.expiresAt) > after.getTime()) : undefined;
      const result: WaitlistMatch = candidate ? { ...matched, complete: false, candidates: [candidate], shortages: [] } : matched;
      if (!candidate || previewSource(candidate, template, policy) !== row.previewSource) {
        const withdrawn = !!selected.allocations?.length && (result.status === "restricted" || result.status === "unsupported"
          || result.status === "shortage");
        const recheck = await this.store.access.run(actor, async tx => {
          const receipt = await this.priorBatch(tx, actor, request);
          if (receipt) return { receipt };
          if (withdrawn) await lockBatchLocation(tx,actor,locationId);
          const current = await waitRow(tx, actor, row.id, withdrawn);
          if (current.customerId !== row.customerId) throw changed();
          await this.store.access.visible(tx, actor, current.customerId, waitLocations(current.fields.demand));
          const at = await waitClock(tx);
          const ended = current.orderBound || current.orderId !== null || current.revision !== row.revision
            || effectiveStatus(current,at) !== "active" || !current.fields.consent?.sms || !current.available || current.supply!==row.supply
            || row.opportunityExpiresAt<=at;
          if (ended || !withdrawn) return { ended };
          if ((await supersededObservations(tx,actor,[{row:current,result}])).has(current.id)) return { ended:false };
          // 即使本批无人入队，下次预览也不能反复交回已经明确失效的名单。
          await withdrawPreview(tx,actor,current,batchKey,row.opportunityId,row.previewSource,new Date(result.observedAt));
          return { ended: true };
        });
        if (recheck.receipt) return recheck.receipt;
        // 可能正是本人刚转单占走了原库存。以当前意向绑定为依据撤去该项，
        // 不能让已经不该发信的人把同批其他合法项一起变成“查货失败”。失权仍整批拒绝。
        if (recheck.ended) continue;
        // 有其它方案不等于原方案可发。和缺证一样只从本批剔除，仍挡住同条件后序人；
        // 未取得任何可入队结果时在锁内统一返回待核，不能把未知封存成已发送或已缺货。
        skipped.set(row.id,"notice_unavailable");
        continue;
      }
      verified.push({ row, result });
    }
    return this.store.access.run(actor, tx => this.store.command(tx, actor, operationId, request, async () => {
      // 登记新意向会先锁客户、再由地点外键取锁。按稳定顺序锁定本批客户，再取地点锁；
      // 实际办理仍按预览的队列顺序，不能用取锁顺序重排或越过单项复验。
      const contacts = new Map<string, Awaited<ReturnType<typeof waitCustomer>> | undefined>();
      for (const customerId of [...new Set(verified.map(({ row }) => row.customerId))].sort())
        contacts.set(customerId, await waitCustomer(tx, actor, customerId).catch(error => {
          if (error instanceof ForbiddenException) return undefined;
          throw error;
        }));
      await lockBatchLocation(tx, actor, locationId);
      await checkInterval(tx, actor, locationId, policy);
      await channel.lock(tx);
      // 单项结束可以剔除，但原批次的当前可见范围不能因此少核；包括准备时已绑定而未再查货的行。
      const scope = await waitFilter(this.store, tx, actor);
      const readable = await tx.$queryRaw<Array<WaitRow & { orderBound: boolean }>>(sql`SELECT i.*,${waitOrderBound} AS "orderBound" FROM rental_waitlist_intents i
        WHERE ${scope} AND i.id IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(rows.map(row => row.id))} AS JSONB)))
        ORDER BY i.id FOR UPDATE OF i`);
      if (readable.length !== rows.length || rows.some(row => !readable.some(current => current.id===row.id && current.customerId===row.customerId)))
        throw changed();
      // 先按稳定的意向→机会锁序核全原名单。不能先过滤 reason/当前 supply 再把明确失效当成缺证，
      // 也不能在供给恢复时把同意向的新机会替补进旧确认。缺原机会、换批次或已入队均只回查原号。
      const original = await tx.$queryRaw<Opportunity[]>(sql`SELECT * FROM rental_waitlist_opportunities p
        WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "locationId"=${locationId}
          AND "previewKey"=${batchKey} AND "previewBy"=${actorId} AND ${unqueued}
          AND id IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(rows.map(row => row.opportunityId))} AS JSONB)))
        ORDER BY id FOR UPDATE`);
      const originals = new Map(original.map(op => [op.id,op]));
      if (original.length!==rows.length || rows.some(row => {
        const op = originals.get(row.opportunityId);
        return !op || op.intentId!==row.id || op.customerId!==row.customerId || op.revision!==row.opportunityRevision
          || op.supply!==row.opportunitySupply || op.demandKey!==row.opportunityDemandKey || op.previewSize!==rows.length
          || op.previewSource!==row.previewSource || op.logId!==null || op.queuedAt!==null || op.dispatchedAt!==null;
      })) throw changed();
      const specifications = await lockWaitSpecifications(tx,this.core,actor);
      const currents = new Map(readable.map(row => [row.id,row]));
      const superseded = await supersededObservations(tx,actor,verified);
      const lockedAt = await waitClock(tx);
      const remaining: Array<typeof verified[number] & { current: WaitRow; op: Opportunity;
        candidate: WaitlistCandidate; observed: Date; expiresAt: Date }> = [];
      for (const { row, result } of verified) {
        const contact = contacts.get(row.customerId);
        const current = currents.get(row.id), op = originals.get(row.opportunityId);
        if (!current || !op || current.customerId !== row.customerId) throw changed();
        await this.store.access.visible(tx, actor, current.customerId, waitLocations(current.fields.demand));
        // 查货与最终确认之间可转单、撤回同意或结束意向。当前范围仍逐项核验，
        // 已失效项只撤去本次新通知资格，不回滚其他合法项，也不覆盖任何原运输事实。
        if (current.orderBound || current.orderId !== null || current.revision !== row.revision || !current.available || current.supply !== row.supply
          || effectiveStatus(current,lockedAt) !== "active" || !current.fields.consent?.sms) continue;
        if (op.reason !== null || op.expiresAt<=lockedAt) continue;
        if (superseded.has(row.id)) { skipped.set(row.id,"notice_unavailable"); continue; }
        // 确认期间换号、停用或同需求刚被另一轮限频，只撤下原名单中的这一项。
        // 锁内不改收件人、不递补；先记原因再核前序，避免无资格的机会挡住同条件后续客户。
        const reason = !contact?.phone ? "contact_unavailable"
          : current.contactHash !== this.store.access.contactKey(actor,current.customerId,contact.phone) ? "contact_changed"
          : !await waitFrequency(tx,current,policy) ? "frequency_limited" : undefined;
        if (reason) {
          skipped.set(row.id,reason);
          await withdrawPreview(tx,actor,current,batchKey,op.id,row.previewSource,new Date(result.observedAt),reason);
          continue;
        }
        const at = await waitClock(tx), candidate = waitNoticeCandidate(result,at);
        if (effectiveStatus(current,at)!=="active" || op.expiresAt<=at || !candidate) { skipped.set(row.id,"opportunity_expired"); continue; }
        const observed = new Date(result.observedAt);
        if (op.revision !== current.revision || op.previewSize !== rows.length || op.observedAt > observed
          || current.checkedAt && current.checkedAt > observed || op.previewSource !== previewSource(candidate, template, policy)) throw changed();
        const expiresAt = new Date(Math.min(current.expiresAt.getTime(),op.expiresAt.getTime(),Date.parse(candidate.expiresAt),
          op.observedAt.getTime() + policy.displayMinutes * 60000));
        if (expiresAt <= at) { skipped.set(row.id,"opportunity_expired"); continue; }
        // 已锁原配置，这里只做本地规格比较。明确换版才撤下该预览；缺证仍保留前序，
        // 在下方判定同条件次序前就移出办理名单。身份变化和数据库异常不在此处消化。
        try { specifications(matchInput(current),candidate,expiresAt.getTime()); }
        catch (error) {
          if (error instanceof ServiceUnavailableException) {
            skipped.set(row.id,expiresAt<=await waitClock(tx) ? "opportunity_expired" : "notice_unavailable");
          } else if (error instanceof ConflictException) {
            skipped.set(row.id,"supply_changed");
            await withdrawPreview(tx,actor,current,batchKey,op.id,row.previewSource,observed);
          } else throw error;
          continue;
        }
        remaining.push({row,result,current,op,candidate,observed,expiresAt});
      }
      // 失效项的同意向新机会可成为别人的有效前序，但不能替补进旧批次。
      // 先逐项过滤被挡者，避免把混合条件中其他合法项也整批回滚；提交末尾仍复核前序。
      const predecessors = remaining.length ? await tx.$queryRaw<{ id: string }[]>(
        earlierWaitOpportunities(actor,locationId,policy,scope,remaining.map(({row}) => row.id))) : [];
      const blocked = new Set(predecessors.map(row => row.id));
      const batchId = randomUUID();
      const queued: string[] = [];
      const queuedLocations = new Set<string>();
      for (const {row,result,current,op,candidate,observed,expiresAt} of remaining) {
        const contact = contacts.get(row.customerId);
        if (!contact?.phone) throw changed();
        if (blocked.has(row.id)) { skipped.set(row.id,"earlier_opportunity_pending"); continue; }
        if (expiresAt <= await waitClock(tx)) { skipped.set(row.id,"opportunity_expired"); continue; }
        // 机会起点不随确认平移，实际发送依据单独定位到本次复查。
        // 只在内部定向凭证保存原幂等键，供派发者沿唯一索引核对批准的逐项名单。
        const evidence = { ...result, priceSequence, ...supply.get(row.id), partnerDigest: row.previewMatch?.partnerDigest,
          approvalKey: waitKey(actor, operationId) };
        if (await waitRecordedLoss(tx, current, observed) || !await waitPriceCurrent(tx, actor, candidate, priceSequence)
          || !await waitSupplyUnchanged(tx, current, candidate, evidence, this.store.access)) {
          skipped.set(row.id,"supply_changed");
          await withdrawPreview(tx,actor,current,batchKey,op.id,row.previewSource,observed);
          continue;
        }
        const variables = await waitSmsVariables(tx, actor, candidate, op.id, expiresAt, contact.serviceCode);
        if (!variables || variables.observedAt !== result.observedAt) throw changed();
        if (expiresAt <= await waitClock(tx)) { skipped.set(row.id,"opportunity_expired"); continue; }
        // 原通知服务在此事务只落任务，不发送。写任务期间跨过截止时，仅撤销该项观察、队列与原事件；
        // 其它冲突和 SQL 错误仍回滚整批，不能吞错或另选客户补位。
        await tx.$executeRaw(sql`SAVEPOINT rental_wait_notice`);
        const observation = await recordObservation(tx, matchInput(current), evidence, actorId, "preview", undefined, "candidate");
        // 补扫可使前次预览过期。确认已逐项重查，派发时应从这次观察继续核供给变化。
        await tx.$executeRaw(sql`UPDATE rental_waitlist_intents SET "checkedAt"=${postgresUtc(observed)}
          WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${current.id} AND revision=${current.revision}`);
        const log = await this.business.sendNotification(tenantId, context, { templateId: template.id, recipient: contact.phone, variables }, tx,
          { businessObjectType: "waitlist", businessObjectId: op.id, idempotencyKey: waitEvent + ":" + op.id });
        if (!log || log.status !== "queued" || log.businessObjectId !== op.id || log.eventCode !== waitEvent || log.templateVersion !== template.version) throw changed();
        const [link] = await tx.$queryRaw<{ queued: boolean; expired: boolean }[]>(sql`WITH tick AS MATERIALIZED (
            SELECT date_trunc('milliseconds',clock_timestamp() AT TIME ZONE 'UTC') AS moment
          ), linked AS (
            UPDATE rental_waitlist_opportunities p SET "logId"=${log.id},"queuedAt"=tick.moment,
              "approvedBy"=${actorId},"batchId"=${batchId},"observationId"=${observation},"expiresAt"=${postgresUtc(expiresAt)}
            FROM tick WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${op.id} AND ${waitNoticeUnlinked}
              AND tick.moment>=${postgresUtc(observed)} AND tick.moment<${postgresUtc(expiresAt)} RETURNING id
          ) SELECT EXISTS (SELECT 1 FROM linked) AS queued, moment>=${postgresUtc(expiresAt)} AS expired FROM tick`);
        if (!link?.queued && !link?.expired) throw changed();
        if (link.expired) await tx.$executeRaw(sql`ROLLBACK TO SAVEPOINT rental_wait_notice`);
        await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_wait_notice`);
        if (link.expired) { skipped.set(row.id,"opportunity_expired"); continue; }
        queued.push(current.id);
        for (const place of waitLocations(current.fields.demand)) queuedLocations.add(place);
      }
      if (!queued.length) {
        if ([...skipped.values()].includes("notice_unavailable"))
          throw new ServiceUnavailableException("原批次方案暂未核实，请保留原操作号核对");
        throw changed();
      }
      // 本批的 logId 已在同一事务中写入。只反查仍待确认的有效预览，不能把缺件、未同意或已通知
      // 的前序客户算作阻塞，也不能默默把另一批人塞进确认范围。冲突时原批次整笔回滚，不派发。
      const [earlier] = await tx.$queryRaw<{ id: string }[]>(sql`${earlierWaitOpportunities(actor, locationId, policy, scope, queued)} LIMIT 1`);
      if (earlier) throw changed();
      // 收据只计本次实际入队的原机会。对照原通知任务核人数与逐项身份，
      // 被剔除项、新轮次机会或别人的任务都不能混入本次批次收据。
      const queuedRows = await tx.$queryRaw<Array<Omit<WaitNotifyItem,"sourceHash"> & {immutableSource: unknown}>>(sql`
        SELECT p."intentId",p."customerId",p.revision,p.id AS "opportunityId",o.id AS "observationId",l.id AS "logId",
          ${waitNotifyImmutableSource} AS "immutableSource"
        FROM rental_waitlist_opportunities p JOIN rental_notification_logs l ON ${waitNoticeSource}
        JOIN rental_waitlist_revisions r ON r."tenantId"=p."tenantId" AND r."workspaceId"=p."workspaceId" AND r."intentId"=p."intentId" AND r.revision=p.revision
        JOIN rental_waitlist_observations o ON ${waitNoticeObservation}
        WHERE p."tenantId"=${tenantId} AND p."workspaceId"=${workspaceId} AND p."batchId"=${batchId}
          AND p."previewKey"=${batchKey} AND p."previewBy"=${actorId} AND p."approvedBy"=${actorId}
          AND p."queuedAt" IS NOT NULL AND p."dispatchedAt" IS NULL AND p.reason IS NULL AND l.status='queued'`);
      if (queuedRows.length!==queued.length || new Set(queuedRows.map(row => row.intentId)).size!==queued.length
        || new Set(queuedRows.map(row => row.logId)).size!==queued.length || new Set(queuedRows.map(row => row.observationId)).size!==queued.length
        || queuedRows.some(row => !queued.includes(row.intentId) || originals.get(row.opportunityId)?.intentId!==row.intentId))
        throw changed();
      const sources = new Map(queuedRows.map(row => [row.intentId,row]));
      // “未入队”只描述这一批。与后续重查共享机会号，但不共享新的原因、任务号或接收人。
      const confirmedAt = await waitClock(tx);
      const omitted = rows.filter(row => !sources.has(row.id)).map(row => {
        const op = originals.get(row.opportunityId), current = currents.get(row.id);
        if (!op || !current) throw changed();
        const reason = WAITLIST_OMISSION_REASONS.find(value=>value===op.reason)
          ?? (op.expiresAt<=confirmedAt ? "opportunity_expired"
            : current.orderBound || current.revision!==op.revision || effectiveStatus(current,confirmedAt)!=="active" ? "intent_changed"
            : !current.fields.consent?.sms ? "not_consented" : !current.available || current.supply!==op.supply ? "supply_lost"
            : skipped.get(row.id) ?? "notice_unavailable");
        return {intentId:op.intentId,revision:op.revision,opportunityId:op.id,reason,customerId:op.customerId,observationId:op.observationId};
      });
      // 本批一经提交，退出项不能继续被已使用的确认键占住。仅释放预览归属；
      // 后续重新办理必须查货和确认，原批次仍只认下面封存的原观察号及原因。
      if (omitted.length && await tx.$executeRaw(sql`UPDATE rental_waitlist_opportunities p SET "previewKey"=NULL,
          "previewBy"=NULL,"previewSize"=NULL,"previewSource"=NULL
        WHERE p."tenantId"=${tenantId} AND p."workspaceId"=${workspaceId} AND p."locationId"=${locationId}
          AND p."previewKey"=${batchKey} AND p."previewBy"=${actorId} AND ${unqueued}
          AND p.id IN (SELECT jsonb_array_elements_text(${JSON.stringify(omitted.map(item=>item.opportunityId))}::jsonb))`)!==omitted.length)
        throw changed();
      const notification: WaitNotifyBinding = {version:1,omitted,confirmation:{locationId,batchKey,
        ...(request.input.reason!==undefined ? {reason:request.input.reason} : {})},items:queued.map(intentId => {
        const source = sources.get(intentId);
        if (!source) throw changed();
        return {intentId,customerId:source.customerId,revision:source.revision,opportunityId:source.opportunityId,
          observationId:source.observationId,logId:source.logId,sourceHash:hash(source.immutableSource)};
      })};
      return { locations: [...queuedLocations],notification,
        receipt: { state: "committed", action: "notify", batchId, operationId, opportunities: queued.length } };
    }).then(receipt => batchReceipt(this.store, tx, actor, receipt, request)));
  }
  async open(actor: WaitActor, input: WaitlistCommand & { opportunityId: string }) {
    if (!actor.client) throw new ForbiddenException();
    const { tenantId, workspaceId, actorId } = actor, { opportunityId, operationId } = input;
    const request = { action: "open", input };
    const source = await this.store.access.run(actor, async tx => {
      const receipt = await this.store.original(tx, actor, operationId, request);
      if (receipt.state === "committed") return { receipt };
      const [op] = await tx.$queryRaw<{ intentId: string; logId: string }[]>(sql`SELECT p."intentId",p."logId" FROM rental_waitlist_opportunities p
        JOIN rental_notification_logs l ON ${waitNoticeSource}
        JOIN rental_waitlist_observations o ON ${waitNoticeObservation}
        WHERE p."tenantId"=${tenantId} AND p."workspaceId"=${workspaceId} AND p."customerId"=${actorId} AND p.id=${opportunityId}
          AND ${waitDispatchEvidence}`);
      if (!op) throw new NotFoundException("未找到本人提醒");
      const current = await waitRow(tx, actor, op.intentId);
      if (current.customerId !== actorId) throw new NotFoundException("提醒来源不可用");
      const at = await waitClock(tx);
      if (current.orderBound || effectiveStatus(current, at) !== "active") return { op };
      const available = !!await this.store.access.currentDemand(tx, actor, actorId, current.fields.demand);
      return { op, demand: matchInput(current), available, attemptedAt: at.toISOString() };
    });
    if (source.receipt) return source.receipt;
    // 消息只定位本人原记录，不继续使用发信时的候选。和主动查询一样，在原客户锁外查货。
    const { op, demand } = source;
    const result = demand && source.available ? await this.match(demand).catch(error => {
      // 临时查货失败不抹掉本人已打开的事实；仍须重新入原会话、复核范围及当前修订。
      if (!(error instanceof ServiceUnavailableException)) throw error;
      return { observedAt: source.attemptedAt, status: "unavailable" as const, complete: false, candidates: [], shortages: [],
        reasons: ["暂时无法核实整单供给，请在本人候补中重新查货"] };
    }) : undefined;
    return this.store.access.run(actor, tx => this.store.command(tx, actor, operationId, request, async () => {
      const row = await waitRow(tx, actor, op.intentId, true);
      if (row.customerId !== actorId) throw new NotFoundException("提醒来源不可用");
      const at = await waitClock(tx), status = effectiveStatus(row, at);
      if (demand && status === "active" && !row.orderBound && row.revision === demand.revision) {
        const current = await this.store.access.currentDemand(tx, actor, actorId, row.fields.demand);
        const observation: WaitlistMatch | undefined = current ? result : { observedAt: at.toISOString(),
          status: "unsupported", complete: true, reasons: ["候补地点、商品或地址不可用，请重新选择"], candidates: [], shortages: [] };
        if (observation && (!row.observation || row.observation.observedAt < observation.observedAt)) {
          // 摘要只保留原样库存；查货期间的更新也可能是定向确认或不可核实的观察。
          // 持意向锁时若有更新，保留其原件和本次打开，不让旧查货覆盖它或回滚打开收据。
          if (!(await supersededObservations(tx,actor,[{row,result:observation}])).has(row.id))
            await recordObservation(tx, demand, observation, actorId, "personal");
        }
      }
      // 旧消息仍可定位最新状态，但不能办理旧修订或恢复过期机会。只记本人实际打开，不推断送达。
      if (await tx.$executeRaw(sql`UPDATE rental_waitlist_opportunities p SET "openedAt"=COALESCE(p."openedAt",${postgresUtc(at)})
        FROM rental_notification_logs l,rental_waitlist_observations o WHERE ${waitNoticeSource} AND ${waitNoticeObservation}
          AND p."tenantId"=${tenantId} AND p."workspaceId"=${workspaceId} AND p."customerId"=${actorId} AND p.id=${opportunityId}
          AND p."intentId"=${row.id} AND p."logId"=${op.logId} AND ${waitDispatchEvidence}`) !== 1) throw new NotFoundException("提醒来源不可用");
      return { customerId: actorId, locations: waitLocations(row.fields.demand), opened: { opportunityId, logId: op.logId, checkedAt: at.toISOString() },
        receipt: { state: "committed", action: "open",
        operationId, intentId: row.id, revision: row.revision, status } };
    }));
  }
}
