/** 登记作业只定位需复核的行、兑现已到期的状态；库存变化不是可售证明，更不是发信许可。 */
import { ConflictException, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { orderChangeReceipt } from "./postgres-order-change-receipt";
import { ACTIVE_ASSIGNMENTS } from "./allocation-policy";
import { businessDateKey, businessInstantAt, isValidTimeZone } from "./business-day";
import { postgresUtc } from "./postgres-utc";
import { RENTAL_INDUSTRY_FEATURES } from "./industry-entitlements";
import { hasRentalBusinessTenantFence, lockRentalBusinessTenant } from "./postgres-business-fence";
import { saveWaitRevisions, waitNoticeObservation, waitOrderBound, waitRevisionSnapshot, type WaitRow } from "./postgres-waitlist";
import { requestFingerprint } from "./postgres-idempotency";
import { readPartnerSupply } from "./postgres-partner-supply";
import { controlFields } from "./postgres-asset-control-read";
import { originalAssetTime } from "./postgres-asset-control-time";
import { transferEvidence } from "./postgres-asset-transfer-read";
import { lotTrails } from "./postgres-preventive-lot";
import { activeDispatchStates, outgoingDispatchForOrder, readDispatchLoads } from "./postgres-dispatch-occupancy";
import { bufferedRentalPeriod } from "./occupancy";
import { matchRuleVersionAt, RULE_VERSION_ISSUED_STATUSES } from "./rule-version-chain";
import type { RentalRuleConfig, RentalRuleVersionStatus } from "./contracts";
import { waitIntentSource, waitOrderProofs } from "./postgres-waitlist-order";
import type { WaitAuthority, WaitScope, WaitTx } from "./waitlist-authority";
import type { WaitlistCandidate } from "./waitlist";

type WaitOrderPosition = { createdAt: Date; quoteId: string };
type WaitOrderScan = { after: WaitOrderPosition; through: WaitOrderPosition };
const orderPageSize = 20;
// 仅保存本应用的扫描位置，不保存授权或成交事实。每轮固定上界，新增行留待下一轮，
// 避免不断追加的尾页使本轮跳过的忙锁/缺证行永远得不到回查；重启从头核原账即可。
const waitOrderScans = new WeakMap<WaitAuthority, Map<string, WaitOrderScan>>();

/** 正常交易与转化同提交。只修有完整旧来源、订单消费和原交易收据的投影；不从最新订单认领来源。 */
async function reconcileWaitOrders(tx: WaitTx, scope: WaitScope, scan: { previous?: WaitOrderScan; next?: WaitOrderScan }): Promise<boolean> {
  const { tenantId, workspaceId } = scope;
  const previous = scan.previous;
  // 每次实际执行续读最多 20 个原选择，不依赖全局时钟或候选总数取模。
  // 先读取轻量页及续读位置，再 SKIP LOCKED：忙锁、缺证也算本页已探查，不能钉住后面的合法原单。
  const page = await tx.$queryRaw<Array<WaitOrderPosition & { throughAt: Date; throughQuoteId: string }>>(sql`WITH candidates AS MATERIALIZED (
    SELECT s."quoteId",s."createdAt"
    FROM rental_waitlist_selections s
    ${waitIntentSource}
    LEFT JOIN rental_waitlist_revisions h ON h."tenantId"=s."tenantId" AND h."workspaceId"=s."workspaceId"
      AND h."intentId"=s."intentId" AND h.revision=s.revision+1
    WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId} AND s."orderKey" IS NOT NULL AND s."orderOperationId" IS NOT NULL
      AND (s."orderId" IS NULL
        OR (i."orderId" IS NULL AND i.status='active' AND i.revision=s.revision)
        OR (i."orderId"=s."orderId" AND i.status='converted' AND i.revision=s.revision+1 AND h.revision IS NULL))
    ), ceiling AS (${previous ? sql`SELECT ${postgresUtc(previous.through.createdAt)} AS "createdAt",${previous.through.quoteId}::text AS "quoteId"`
      : sql`SELECT "createdAt","quoteId" FROM candidates ORDER BY "createdAt" DESC,"quoteId" DESC LIMIT 1`})
    SELECT c."quoteId",c."createdAt",ceiling."createdAt" AS "throughAt",ceiling."quoteId" AS "throughQuoteId"
      FROM candidates c CROSS JOIN ceiling
      WHERE (c."createdAt",c."quoteId")<=(ceiling."createdAt",ceiling."quoteId")
        ${previous ? sql`AND (c."createdAt",c."quoteId")>(${postgresUtc(previous.after.createdAt)},${previous.after.quoteId}::text)` : sql``}
      ORDER BY c."createdAt",c."quoteId" LIMIT ${orderPageSize}`);
  const last = page.at(-1);
  // 不足一页或已抵达上界就是末页。下一次作业直接回查忙锁或新选择，不空跑一个节拍。
  scan.next = last && page.length === orderPageSize && last.quoteId !== last.throughQuoteId
    ? { after: { createdAt: last.createdAt,quoteId: last.quoteId },
    through: { createdAt: last.throughAt,quoteId: last.throughQuoteId } } : undefined;
  if (!page.length) return false;
  const pending = await tx.$queryRaw<Array<{ customerId: string; operationId: string; quoteId: string }>>(sql`
    SELECT s."customerId",s."orderOperationId" AS "operationId",s."quoteId" FROM rental_waitlist_selections s
      WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId}
        AND s."quoteId" IN (${join(page.map(row => row.quoteId))})
      ORDER BY s."createdAt",s."quoteId" FOR UPDATE OF s SKIP LOCKED`);
  if (!pending.length) return false;
  // 先按稳定顺序锁住本页意向。正在办理的行留至下一轮，不能把未锁到误当作即时找货。
  const states = await tx.$queryRaw<WaitRow[]>(sql`SELECT i.* FROM rental_waitlist_intents i
    WHERE i."tenantId"=${tenantId} AND i."workspaceId"=${workspaceId} AND i.id IN (
      SELECT s."intentId" FROM rental_waitlist_selections s WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId}
        AND s."quoteId" IN (${join(pending.map(row => row.quoteId))})) ORDER BY i.id FOR UPDATE OF i SKIP LOCKED`);
  const proofs = (await waitOrderProofs(tx, scope, pending)).filter(row => !row.linked
    && pending.some(p => p.quoteId === row.quoteId && p.customerId === row.customerId && p.operationId === row.orderOperationId));
  if (proofs.length) await completeWaitOrderLinks(tx, scope, proofs, states);
  return true; // 持有选择锁，即使暂缺原件，也先释放再扫库存。
}

type OrderLink = Pick<Awaited<ReturnType<typeof waitOrderProofs>>[number],
  "customerId" | "orderOperationId" | "quoteId" | "intentId" | "revision" | "key" | "orderId" | "createdAt" | "convertedAt">;
/** 原建单收据已成立、选择和意向已锁定后才可调用。首次关联与补扫共用一个投影写口，
 * 不消费报价、不写订单。只有原建单持有当时的库存锁，补扫不能用今天的库存补造上限。 */
export async function completeWaitOrderLinks(tx: WaitTx, scope: WaitScope, proofs: readonly OrderLink[], states: readonly WaitRow[],
  submission?: { deadline: Date; poolLimits: ReturnType<typeof sql> }) {
  const { tenantId, workspaceId } = scope;
  const byIntent = new Map(states.map(row => [row.id, row]));
  const revisions = await tx.$queryRaw<Array<{ quoteId: string; revision: number; occurredAt: Date; original: boolean; snapshot: unknown }>>(sql`
    SELECT s."quoteId",h.revision,h."occurredAt",h.snapshot,h.action='order' AND h.source IN ('personal','system') AND h."delegationId" IS NULL
      AND h."operationId"=s."orderOperationId" AND h."actorId"=s."customerId" AS original FROM rental_waitlist_selections s
    CROSS JOIN LATERAL (SELECT * FROM rental_waitlist_revisions WHERE "tenantId"=s."tenantId" AND "workspaceId"=s."workspaceId"
      AND "intentId"=s."intentId" AND revision>s.revision ORDER BY revision DESC LIMIT 1 FOR SHARE) h
    WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId} AND s."quoteId" IN (${join(proofs.map(row => row.quoteId))})`);
  const byQuote = new Map(revisions.map(row => [row.quoteId, row]));
  // 原单成立时刻不能代替候补关联完成时刻，否则恢复后会把历史待核区间抹掉。
  // 已有选择、转单修订或已转意向记载了原关联时间的，只补缺失一侧，绝不重写原时间。
  const [{ repairedAt }] = await tx.$queryRaw<{ repairedAt: Date }[]>(sql`SELECT
    date_trunc('milliseconds',clock_timestamp() AT TIME ZONE 'UTC') AS "repairedAt"`);
  const selections = [], intents = [], missing = [];
  for (const proof of proofs) {
    const { customerId, orderOperationId: operationId } = proof;
    const { quoteId, intentId, revision, key, orderId, createdAt } = proof;
    const row = intentId ? byIntent.get(intentId) : undefined;
    if (intentId && !row) continue;
    const history = byQuote.get(quoteId);
    const at = proof.convertedAt ?? history?.occurredAt ?? (row?.orderId ? row.updatedAt : repairedAt);
    // 到期只约束原订单成立时点；已有合法原单的关联和历史可在到期后补齐。
    if (at < createdAt || at > repairedAt || row && (row.customerId !== customerId || !revision || row.expiresAt <= createdAt || (row.orderId
      ? row.orderId !== orderId || row.status !== "converted" || row.revision !== revision+1 || row.updatedAt.getTime() !== at.getTime()
      : row.revision !== revision || row.status !== "active" || row.updatedAt > createdAt))) continue;
    if (history && (!row || !revision || !history.original || history.revision !== revision + 1 || history.occurredAt.getTime() !== at.getTime()
      || requestFingerprint(history.snapshot) !== requestFingerprint(waitRevisionSnapshot({ ...row, revision: revision + 1,
        status: "converted", updatedAt: at, orderId })))) continue;
    if (!proof.convertedAt) selections.push(sql`(${quoteId}::text,${key}::text,${orderId}::text,${postgresUtc(at)})`);
    if (row && revision) {
      if (!row.orderId) intents.push(sql`(${row.id}::text,${revision}::integer,${orderId}::text,${postgresUtc(at)})`);
      if (!history) missing.push({ row: { ...row, status: "converted" as const, revision: revision+1, updatedAt: at, orderId },
        event: { source: submission ? "personal" as const : "system" as const, actorId: customerId, operationId, action: "order" } });
    }
  }
  // 首次办理必须完整推进原选择及其可选意向；已过期、缺行或历史冲突都回滚原交易。
  if (submission && (proofs.length !== 1 || selections.length !== 1 || repairedAt >= submission.deadline
    || intents.length !== Number(proofs[0].intentId !== null) || missing.length !== intents.length
    || states.length !== intents.length || states.some(row => row.expiresAt <= repairedAt)))
    throw new ConflictException("原候补选择已失效或关联不完整，请核对原单");
  if (selections.length && await tx.$executeRaw(sql`UPDATE rental_waitlist_selections s SET
      "orderId"=v.placed,"convertedAt"=v.moment,"convertedIntent"=s."intentId"
      ${submission ? sql`,"orderRequest"=s."orderRequest"||jsonb_build_object('poolLimits',${submission.poolLimits})` : sql``}
    FROM (VALUES ${join(selections)}) v(quote,original,placed,moment)
    WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId} AND s."quoteId"=v.quote
      AND s."orderKey"=v.original AND s."orderId" IS NULL`) !== selections.length)
    throw new ConflictException("候补选择已变化，请沿原单核对");
  if (intents.length && await tx.$executeRaw(sql`UPDATE rental_waitlist_intents i SET
      "orderId"=v.placed,"activeKey"=NULL,status='converted',revision=i.revision+1,"updatedAt"=v.moment
    FROM (VALUES ${join(intents)}) v(intent,original,placed,moment)
    WHERE i."tenantId"=${tenantId} AND i."workspaceId"=${workspaceId} AND i.id=v.intent
      AND i.revision=v.original AND i.status='active' AND i."orderId" IS NULL`) !== intents.length)
    throw new ConflictException("候补修订已变化，请沿原单核对");
  await saveWaitRevisions(tx, missing);
}

/** 按原库存读口定位同池承运和自营送货单。数量库存看本店预占，单件还要看本店实物在其他店发出的前单。
 * 装车、交寄可以只追加路线或里程碑，不改预占和配货。这里只取交接引用，不读取运单和凭证正文。 */
function relatedSupply({ tenantId, workspaceId }: WaitScope) {
  return sql`related(id,item) AS (
    SELECT id,jsonb_array_elements_text(items) FROM due
    UNION SELECT p.id,b."componentItemGroupId" FROM related p JOIN rental_bundle_components b ON b."bundleItemGroupId"=p.item
      JOIN rental_item_groups child ON child.id=b."componentItemGroupId" AND child."tenantId"=${tenantId} AND child."workspaceId"=${workspaceId}
      WHERE NOT b.optional),
    transport_refs(id,"orderId") AS (
      SELECT d.id,r."orderId" FROM due d JOIN related g ON g.id=d.id
      JOIN rental_reservations r ON r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId}
        AND r."itemGroupId"=g.item AND d.places ? r."locationId" AND r.status IN ('soft','confirmed','fulfilled')
        AND r.quantity>r."releasedQuantity" AND (r."expiresAt" IS NULL OR r."expiresAt">=(statement_timestamp() AT TIME ZONE 'UTC'))
      UNION SELECT d.id,a."orderId" FROM due d JOIN related g ON g.id=d.id
      JOIN rental_assets x ON x."tenantId"=${tenantId} AND x."workspaceId"=${workspaceId} AND x."itemGroupId"=g.item AND d.places ? x."locationId"
      JOIN rental_allocations a ON a."assetId"=x.id AND a.status IN (${join(ACTIVE_ASSIGNMENTS)})),
    -- 已完成交接的前站沿 fulfilled 原占用。不能把同一路线上其余站的在途/异常加到这批货上。
    local_orders AS (SELECT c.id,c."orderId",held."endAt",${outgoingDispatchForOrder} AS loading FROM transport_refs c
      JOIN rental_orders o ON o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} AND o.id=c."orderId"
        AND o."fulfillmentMode" IN ('delivery','onsite_delivery')
      CROSS JOIN LATERAL (SELECT min(r."endAt") AS "endAt" FROM rental_reservations r
        JOIN related g ON g.id=c.id AND g.item=r."itemGroupId"
        WHERE r."tenantId"=o."tenantId" AND r."workspaceId"=o."workspaceId" AND r."orderId"=o.id
          AND r.status='confirmed' AND r.quantity>r."releasedQuantity" HAVING count(*)>0) held),
    crossings AS (SELECT c.id,c."orderId",o."actualRentalStartAt",e.id AS event,e.type,e."occurredAt" FROM transport_refs c
      JOIN rental_orders o ON o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} AND o.id=c."orderId" AND o."fulfillmentMode"='carrier_shipping'
      LEFT JOIN rental_carrier_shipment_events e ON e."tenantId"=o."tenantId" AND e."workspaceId"=o."workspaceId" AND e."orderId"=o.id)`;
}

/** 交接可补录更早的发生时间。确认前与派发前比较同一组事实，不依赖录入会话的时区或取最新一条时间。 */
const carrierBasis = sql`(SELECT encode(sha256(convert_to(jsonb_agg(jsonb_build_array(c."orderId",c."actualRentalStartAt",c.event,c.type,c."occurredAt")
  ORDER BY c."orderId",c.event)::text,'UTF8')),'hex') FROM crossings c WHERE c.id=d.id)`;
// 经营权事件只作变更检测，纯付款或结算不自行撤回通知。
const partnerChanges = sql`('activate','extend','receive','inspect','recall','return','terminate')`;
/** 沿原供给服务核实际选中的取货池及必需成员。接收凭据、批次拆并、部分退出、授权窗口和召回
 * 都能改变整店可租数量而不改变挂牌库存。只保留本次变化检测所需的摘要，不把权属或供应商传给客户。 */
export async function waitPartnerDigest(tx: WaitTx, scope: WaitScope, candidate: WaitlistCandidate, access: WaitAuthority) {
  const { tenantId, workspaceId } = scope;
  const { lines, fulfillmentLocationId: locationId, returnLocationId, fulfillmentMode, startAt, endAt } = candidate.request;
  const requested = new Set<string>();
  for (const line of lines) {
    if (!line.itemGroupId) throw new ConflictException("原候补方案缺少已选型号");
    requested.add(line.itemGroupId);
  }
  const groups = await tx.rentalItemGroup.findMany({ where: { tenantId, workspaceId, id: { in: [...requested] }, status: "enabled" },
    select: { id:true, inventoryMode:true, bundleComponents:{ where:{ optional:false }, select:{ componentItemGroupId:true } } } });
  if (!requested.size || groups.length!==requested.size) throw new ConflictException("原候补供给型号已变化");
  for (const group of groups) if (group.inventoryMode==="BUNDLE") {
    for (const part of group.bundleComponents) requested.add(part.componentItemGroupId);
  }
  const supply = await readPartnerSupply(tx,{tenantId,workspaceId},[...requested].map(itemGroupId => ({ itemGroupId,locationId })),access.entitlement);
  // 规则按租期开始而非发信时点选取。只读最后两条仍可判出同刻双版本冲突，不能从展示文案解析时间。
  const versions = await tx.$queryRaw<Array<{ id:string; version:string; status:RentalRuleVersionStatus; effectiveFrom:Date;
    config:RentalRuleConfig }>>(sql`SELECT id,version,status,"effectiveFrom",config FROM rental_rule_versions
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND status IN (${join([...RULE_VERSION_ISSUED_STATUSES])})
      AND "effectiveFrom"<=${postgresUtc(new Date(startAt))} ORDER BY "effectiveFrom" DESC,id LIMIT 2`);
  const rule = matchRuleVersionAt(versions.map(v => ({ ...v,effectiveFrom:v.effectiveFrom.toISOString() })),startAt);
  const period = bufferedRentalPeriod(startAt,endAt,rule.config);
  const { evidence } = supply({ ...period, returnLocationId, fulfillmentMode });
  return evidence.size ? requestFingerprint([rule.id,period,[...evidence]]) : undefined;
}
// 只核原送货占用，不比较经办人、备注或路线修订号。到期但未交接的在途订单仍会延长占用；
// 不得只看计划到达时刻。旧预览无自营依据时仅在当前确实没有装车占用的情况下兼容。
const loadingRefs = sql`(SELECT COALESCE(jsonb_agg(jsonb_build_object('id',l."orderId",'ended',
    l."endAt"<=(statement_timestamp() AT TIME ZONE 'UTC')) ORDER BY l."orderId"),'[]'::jsonb)
  FROM local_orders l WHERE l.id=d.id AND l.loading)`;
type LoadingRefs = { id: string; loads: { id: string; ended: boolean }[] };
async function loadingEvidence(tx: WaitTx, {tenantId,workspaceId}: WaitScope, rows: LoadingRefs[]) {
  const evidence = new Map<string,string | null>();
  const affected = rows.filter(row => row.loads.length);
  if (!affected.length) return evidence;
  const ids = [...new Set(affected.flatMap(row => row.loads.map(ref => ref.id)))];
  const read = (orders: string[]) => readDispatchLoads(tx,tenantId,workspaceId,orders).catch(error => {
    // 原装车读口完成查询后明确报告重复派单或时间缺证。SQL 异常一律退出原事务。
    if (!(error instanceof ServiceUnavailableException)) throw error;
  });
  const batch = await read(ids);
  const groups = new Map<string, Awaited<ReturnType<typeof read>>>();
  for (const row of affected) {
    // 正常只批读一次。整批来源冲突时再按已选意向的不同订单组隔离，至多本次有限预览的行数。
    let loads = batch;
    if (!loads && row.loads.length < ids.length) {
      const orders = row.loads.map(ref => ref.id), key = JSON.stringify(orders);
      if (!groups.has(key)) groups.set(key,await read(orders));
      loads = groups.get(key);
    }
    // 两次批读之间撤单、改派不能当作从未派车。只有已出发才按原口径在逾期后延长占用。
    const current = loads;
    if (!current || row.loads.some(ref => !current.has(ref.id))) { evidence.set(row.id,null); continue; }
    evidence.set(row.id,requestFingerprint(row.loads.map(({id,ended}) => {
      const load = current.get(id)!;
      return [id,load,load.departed && ended];
    })));
  }
  return evidence;
}
export type WaitNoticeBasis = { carrierDigest?: string | null; partnerDigest?: string; loadingDigest?: string | null };
export async function waitNoticeBasis(tx: WaitTx, scope: WaitScope, rows: readonly WaitRow[]) {
  if (!rows.length) return new Map<string,WaitNoticeBasis>();
  const basis = await tx.$queryRaw<Array<LoadingRefs & { digest: string | null }>>(sql`WITH RECURSIVE due AS (
    SELECT id,items,places FROM rental_waitlist_intents WHERE "tenantId"=${scope.tenantId} AND "workspaceId"=${scope.workspaceId}
      AND id IN (${join(rows.map(row => row.id))})), ${relatedSupply(scope)}
    SELECT d.id,${carrierBasis} AS digest,${loadingRefs} AS loads FROM due d`);
  const loading = await loadingEvidence(tx,scope,basis);
  return new Map<string,WaitNoticeBasis>(basis.map(entry => [entry.id,{ carrierDigest: entry.digest, loadingDigest: loading.get(entry.id) }]));
}

// 原任务已有定向查货凭据。定时补查或原接收凭证的普通修订不应清除它；真正的占用变化、
// 硬缺口仍由补扫优先拦截，派发还要用原候选重新核对整段经营授权及实际供给摘要。
export const waitAwaitingDispatch = sql`(i.available AND i."checkedAt" IS NOT NULL AND EXISTS (SELECT 1 FROM rental_waitlist_opportunities p
  JOIN rental_waitlist_observations o ON ${waitNoticeObservation}
  WHERE p."tenantId"=i."tenantId" AND p."workspaceId"=i."workspaceId" AND p."intentId"=i.id
    AND p."customerId"=i."customerId" AND p.revision=i.revision AND p.supply=i.supply AND p."demandKey"=i."demandKey"
    AND p."logId" IS NOT NULL AND p."queuedAt" IS NOT NULL AND p."dispatchedAt" IS NULL AND p.reason IS NULL
    AND o."observedAt"=i."checkedAt" AND p."expiresAt">(statement_timestamp() AT TIME ZONE 'UTC')))`;

// 只消费原订单在查货时也会读取的两项分钟数。缺省为零；异常值只唤醒复核，不能证明断供。
function frozenMinutes(value: ReturnType<typeof sql>) {
  return sql`CASE WHEN ${value} IS NULL OR ${value}='null'::jsonb THEN 0
    WHEN jsonb_typeof(${value})='number' THEN CASE WHEN (${value})::numeric BETWEEN 0 AND 43200
      AND trunc((${value})::numeric)=(${value})::numeric THEN (${value})::integer END END`;
}
// 历史撤行只看建单时已冻结的区间。不能用剩余件今天的逾期或派车状态延长当时已释放的部分。
function reservationWindow(current: boolean) {
  const start = sql`r."startAt"-make_interval(mins=>minutes.prep)`;
  const end = sql`r."endAt"+make_interval(mins=>minutes.turnaround)`;
  return sql`CROSS JOIN LATERAL (SELECT
    ${frozenMinutes(sql`ord."ruleSnapshot"#>'{fulfillment,pickupBufferMinutes}'`)} AS prep,
    ${frozenMinutes(sql`ord."ruleSnapshot"#>'{fulfillment,returnBufferMinutes}'`)} AS turnaround) minutes
  CROSS JOIN LATERAL (SELECT ${current ? sql`LEAST(${start},loading.departure)` : start} AS from_at,
    ${current ? sql`CASE WHEN loading.awaiting OR (r.status='fulfilled' OR loading.departed)
      AND r."endAt"<=(statement_timestamp() AT TIME ZONE 'UTC') THEN TIMESTAMP '9999-12-31 00:00:00'
      ELSE ${end} END` : end} AS until_at) occupied_window`;
}

// 调拨旧列可能记录会话墙钟。原件和事件链可互证时按原 UTC 唤醒，核不齐时不忽略任一较晚的变化。
function transferChanged(column: ReturnType<typeof sql>, value: ReturnType<typeof sql>) {
  const original = originalAssetTime(value);
  return sql`(${original}>d."checkedAt" OR (${column}>d."checkedAt" AND
    (${original} IS NULL OR ${transferEvidence} IS NOT TRUE)))`;
}

/** 仅用变动使旧观察失效，不用变动推断恢复。递归 UNION 消除同池和循环，地点/组件始终在原空间。 */
function supplyChanges({ tenantId, workspaceId }: WaitScope, beforeSend = false) {
  // 补扫按意向租期定位；发送前不能把两笔订单之间的准备/周转空档当作安全间隔。
  // 分批归还可能只增加已释放数量，也可能把占用改成 released。此时不能再用当前状态或
  // 计划归还时刻排除刚刚解除的逾期占用；是否可租仍由原库存口径（含周转和隔离）判定。
  const window = beforeSend ? sql`` : sql`AND (r."releasedQuantity">0 OR r.status IN ('fulfilled','released','cancelled','expired')
    OR r."startAt"<d."endAt" AND r."endAt">d."startAt"
    OR EXISTS (SELECT 1 FROM rental_orders ord ${reservationWindow(false)}
      WHERE ord."tenantId"=r."tenantId" AND ord."workspaceId"=r."workspaceId" AND ord.id=r."orderId"
        AND (occupied_window.from_at IS NULL OR occupied_window.until_at IS NULL
          OR occupied_window.from_at<d."endAt" AND occupied_window.until_at>d."startAt"))
    OR EXISTS (SELECT 1 FROM rental_item_groups m WHERE m.id=g.item AND m."tenantId"=${tenantId}
      AND m."workspaceId"=${workspaceId} AND m."inventoryMode"='consumable'))`;
  return sql`${relatedSupply({ tenantId, workspaceId })},
  changed AS (SELECT DISTINCT d.id FROM due d JOIN related g ON d.id=g.id WHERE
    EXISTS (SELECT 1 FROM rental_reservations r WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId}
      AND r."itemGroupId"=g.item AND d.places ? r."locationId"
      AND ((r."updatedAt">d."checkedAt" ${window})
        -- 软占用自然过期不会更新行。即便原租期不交叠，周转、承运或耗材仍可能占用同一池。
        OR (r.status='soft' AND r.quantity>r."releasedQuantity" AND r."expiresAt">=d."checkedAt"
          AND r."expiresAt"<(statement_timestamp() AT TIME ZONE 'UTC'))
        OR (r.status='fulfilled' AND r."endAt">d."checkedAt"
        AND r."endAt"<=(clock_timestamp() AT TIME ZONE 'UTC'))))
    OR EXISTS (SELECT 1 FROM rental_allocations a JOIN rental_orders o ON o.id=a."orderId"
      AND o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId}
      WHERE a."itemGroupId"=g.item AND (d.places ? o."fulfillmentLocationId" OR d.places ? o."returnLocationId") AND a."updatedAt">d."checkedAt")
    OR EXISTS (SELECT 1 FROM rental_order_lines r JOIN rental_orders o ON o.id=r."orderId"
      AND o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId}
      JOIN rental_allocations a ON a."orderId"=o.id AND a."orderLineId"=r.id
      WHERE r."itemGroupId"=g.item AND a."itemGroupId" IS NULL AND a."updatedAt">d."checkedAt"
        AND (d.places ? o."fulfillmentLocationId" OR d.places ? o."returnLocationId"))
    OR EXISTS (SELECT 1 FROM crossings c WHERE c.id=d.id AND c."occurredAt">d."checkedAt")
    -- 原排程的站点保留不删。检查排程本身与下一次换计划，才能同时唤醒改派移出和移入的订单。
    -- 已入队时只比对实际装车依据，避免无关的签到或备注使同一机会失效。
    ${beforeSend ? sql`` : sql`OR (NOT d."awaitingDispatch" AND EXISTS (
      SELECT 1 FROM local_orders l JOIN rental_dispatch_stops stop ON stop."tenantId"=${tenantId} AND stop."workspaceId"=${workspaceId}
        AND stop."orderId"=l."orderId" AND stop.direction='outbound'
      JOIN rental_dispatch_routes route ON route."tenantId"=stop."tenantId" AND route."workspaceId"=stop."workspaceId"
        AND route."routeId"=stop."routeId" AND route."isCurrent"
      WHERE l.id=d.id AND ((l.loading AND l."endAt">d."checkedAt" AND l."endAt"<=(statement_timestamp() AT TIME ZONE 'UTC'))
        OR route.body->>'recordedAt'>to_char(d."checkedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        AND (route."planRevision"=stop."planRevision" OR EXISTS (
          SELECT 1 FROM rental_dispatch_routes replacement WHERE replacement."tenantId"=route."tenantId"
            AND replacement."workspaceId"=route."workspaceId" AND replacement."routeId"=route."routeId"
            AND replacement.revision=route."planRevision" AND replacement.revision>stop."planRevision"
            AND replacement.body->>'recordedAt'>to_char(d."checkedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))))))`}
    -- 合作验收、延约或召回可能只修改经营权，原件既不移库也不改余额。按同池唤醒，
    -- 在核对前不宣布已恢复。合作事件存有时区瞬间，候补观察则为 UTC 墙钟。
    OR EXISTS (SELECT 1 FROM rental_partner_agreements a
      WHERE a."tenantId"=${tenantId} AND a."workspaceId"=${workspaceId} AND a."itemGroupId"=g.item AND d.places ? a."locationId"
        AND (EXISTS (SELECT 1 FROM rental_partner_events e
          WHERE e."tenantId"=a."tenantId" AND e."workspaceId"=a."workspaceId" AND e."agreementId"=a.id
            AND e.action IN ${partnerChanges}
            AND e."recordedAt">(d."checkedAt" AT TIME ZONE 'UTC'))
          -- 供给方可能并非取还门店的经营主体。独立停启不一定产生协议修订。
          OR a.status='active' AND EXISTS (SELECT 1 FROM rental_fulfillment_operators op
            WHERE op."tenantId"=a."tenantId" AND op."workspaceId"=a."workspaceId" AND op.id=a."operatorId"
              AND op."updatedAt">d."checkedAt")))
    OR EXISTS (SELECT 1 FROM rental_item_groups m WHERE m."tenantId"=${tenantId} AND m."workspaceId"=${workspaceId}
      AND m.id=g.item AND m."updatedAt">d."checkedAt")
    OR EXISTS (SELECT 1 FROM rental_pricing_group_members m JOIN rental_pricing_groups p ON p.id=m."pricingGroupId"
      WHERE m."itemGroupId"=g.item AND p."tenantId"=${tenantId} AND p."workspaceId"=${workspaceId} AND p."updatedAt">d."checkedAt")
    OR EXISTS (SELECT 1 FROM rental_stock_balances s WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId}
      AND s."itemGroupId"=g.item AND d.places ? s."locationId" AND s."updatedAt">d."checkedAt")
    -- 接收补录、撤销关联和批次拆并可能只改变合作供给份额。按原件的 UTC 记录时点唤醒，
    -- 不按可追溯到过去的生效日期判断。派发复核另比原供给服务的实际摘要，不让纯财务修订撤回提醒。
    ${beforeSend ? sql`` : sql`OR (NOT d."awaitingDispatch" AND (EXISTS (SELECT 1 FROM rental_operating_lots l
      WHERE l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId} AND l."itemGroupId"=g.item AND d.places ? l."locationId"
        AND l.body->>'updatedAt'>to_char(d."checkedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        AND (l.body#>>'{owner,kind}'='external' OR EXISTS (SELECT 1 FROM rental_partner_receipts pr
          WHERE pr."tenantId"=l."tenantId" AND pr."workspaceId"=l."workspaceId" AND pr.kind='lot' AND pr."targetId"=l.id)))
    OR EXISTS (SELECT 1 FROM rental_asset_acquisition_lines line JOIN rental_asset_acquisitions a
        ON a."tenantId"=line."tenantId" AND a."workspaceId"=line."workspaceId" AND a.id=line."acquisitionId"
      WHERE line."tenantId"=${tenantId} AND line."workspaceId"=${workspaceId} AND line."itemGroupId"=g.item AND d.places ? line."locationId"
        AND a.body#>>'{fields,source}' IN ('entrusted','leased')
        AND a.body->>'updatedAt'>to_char(d."checkedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))))`}
    -- 原库存、归还调拨、消耗与清洁均在同一事务更新余额及其显式 UTC updatedAt。
    -- 不再用旧流水的会话默认时间重复判变，避免非 UTC 会话把同一条记录当作未来八小时的持续变化。
    OR EXISTS (SELECT 1 FROM rental_stock_dispositions s WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId}
      AND s."itemGroupId"=g.item AND d.places ? s."locationId" AND (s."updatedAt">d."checkedAt"
        OR s.status='buffered' AND s."bufferUntil">d."checkedAt" AND s."bufferUntil"<=(statement_timestamp() AT TIME ZONE 'UTC')))
    OR EXISTS (SELECT 1 FROM rental_work_orders w WHERE w."tenantId"=${tenantId} AND w."workspaceId"=${workspaceId}
      AND w."itemGroupId"=g.item AND d.places ? w."locationId" AND w."updatedAt">d."checkedAt")
    OR EXISTS (SELECT 1 FROM rental_asset_transfers t JOIN rental_asset_transfer_events e
      ON e."tenantId"=t."tenantId" AND e."workspaceId"=t."workspaceId" AND e."transferId"=t.id
      WHERE t."tenantId"=${tenantId} AND t."workspaceId"=${workspaceId}
        AND ${transferChanged(sql`e."createdAt"`,sql`e.body->>'createdAt'`)}
        AND e.body#>>'{after,itemGroupId}'=g.item
        AND (d.places ? (e.body#>>'{after,fromLocationId}') OR d.places ? (e.body#>>'{after,toLocationId}')))
    OR EXISTS (SELECT 1 FROM rental_assets a WHERE a."tenantId"=${tenantId} AND a."workspaceId"=${workspaceId}
      AND a."itemGroupId"=g.item AND d.places ? a."locationId" AND (a."updatedAt">d."checkedAt"
        OR EXISTS (SELECT 1 FROM rental_asset_controls c WHERE c."tenantId"=a."tenantId" AND c."workspaceId"=a."workspaceId"
          AND c."assetId"=a.id AND c."updatedAt">d."checkedAt")
        OR EXISTS (SELECT 1 FROM rental_asset_operating_profiles f WHERE f."tenantId"=a."tenantId" AND f."workspaceId"=a."workspaceId"
          AND f."assetId"=a.id AND f."updatedAt">d."checkedAt"
          AND (f.body->>'ownerKind'='external' OR f.body->>'source' IN ('entrusted','leased')
            OR EXISTS (SELECT 1 FROM rental_partner_receipts pr WHERE pr."tenantId"=a."tenantId" AND pr."workspaceId"=a."workspaceId"
              AND pr.kind='asset' AND pr."targetId"=a.id)))
        -- 单件限制随实物。借出、验收和工单原店未必等于这台设备目前所在的门店。
        OR EXISTS (SELECT 1 FROM rental_stock_dispositions s WHERE s."tenantId"=a."tenantId" AND s."workspaceId"=a."workspaceId"
          AND s."assetId"=a.id AND s."updatedAt">d."checkedAt")
        OR EXISTS (SELECT 1 FROM rental_work_orders w WHERE w."tenantId"=a."tenantId" AND w."workspaceId"=a."workspaceId"
          AND w."assetId"=a.id AND w."updatedAt">d."checkedAt")
        OR EXISTS (SELECT 1 FROM rental_allocations alloc JOIN rental_orders ord ON ord.id=alloc."orderId"
          AND ord."tenantId"=a."tenantId" AND ord."workspaceId"=a."workspaceId"
          WHERE alloc."assetId"=a.id AND alloc."updatedAt">d."checkedAt")
        OR EXISTS (SELECT 1 FROM rental_asset_transfers t WHERE t."tenantId"=a."tenantId" AND t."workspaceId"=a."workspaceId"
          AND t."assetId"=a.id AND ${transferChanged(sql`t."updatedAt"`,sql`t.body->>'updatedAt'`)})))
    OR EXISTS (SELECT 1 FROM rental_fulfillment_locations l WHERE l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId}
      AND d.places ? l.id AND (l."updatedAt">d."checkedAt" OR EXISTS (SELECT 1 FROM rental_fulfillment_operators op
        WHERE op."tenantId"=l."tenantId" AND op."workspaceId"=l."workspaceId" AND op.id=l."operatorId" AND op."updatedAt">d."checkedAt")))
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(d.fields->'demand'->'services') svc
      JOIN rental_value_added_services v ON v.id=svc->>'serviceId' AND v."tenantId"=${tenantId} AND v."workspaceId"=${workspaceId}
      WHERE v."updatedAt">d."checkedAt" OR EXISTS (SELECT 1 FROM rental_service_capacities k WHERE k."tenantId"=v."tenantId"
        AND k."workspaceId"=v."workspaceId" AND k."serviceId"=v.id AND d.places ? k."locationId"
        AND (k."updatedAt">d."checkedAt" OR EXISTS (SELECT 1 FROM rental_service_reservations z
          WHERE z."capacityId"=k.id AND z."tenantId"=k."tenantId" AND z."workspaceId"=k."workspaceId" AND z."serviceId"=k."serviceId"
            AND (GREATEST(z."reservedAt",z."confirmedAt",z."usedAt",z."releasedAt")>d."checkedAt"
              OR z.status='reserved' AND z."expiresAt">=d."checkedAt" AND z."expiresAt"<=(statement_timestamp() AT TIME ZONE 'UTC'))
        )))
    ))`;
}
/** 人工预览不等下一次 tick。只复查当前受权地点内近期查过或仍标有供给的有限队列；
 * 事件只唤醒原整单匹配，不能由归还、清洁验收、调拨发出或签收自行签发提醒。 */
export function waitPreviewChanges(scope: WaitScope, cutoff: ReturnType<typeof sql>) {
  return sql`due AS MATERIALIZED (
    SELECT i.id,i.items,i.places,i.fields,i."startAt",i."endAt",i."checkedAt",w."awaitingDispatch" FROM waiting w
    JOIN rental_waitlist_intents i ON i.id=w.id AND i."tenantId"=${scope.tenantId} AND i."workspaceId"=${scope.workspaceId}
    WHERE NOT w.pending AND (w."checkedAt">=${cutoff} OR i.available) AND i.revision=w.revision AND i."checkedAt"=w."checkedAt"
    ORDER BY i."sweptAt" NULLS FIRST,w."checkedAt",w."queuedAt",w.id LIMIT 50 FOR UPDATE OF i SKIP LOCKED),
    ${supplyChanges(scope)},
    -- 本批未轮到整单查货的变动也要记住。否则每次预览都会重复查前 50 条，
    -- 且一个尚未处理的变动会用新的查询时间反复唤醒排在前面的人。
    probed AS (UPDATE rental_waitlist_intents i SET "sweptAt"=statement_timestamp() AT TIME ZONE 'UTC',
      "checkedAt"=CASE WHEN c.id IS NULL THEN i."checkedAt" END
      FROM due d LEFT JOIN changed c ON c.id=d.id
      WHERE i."tenantId"=${scope.tenantId} AND i."workspaceId"=${scope.workspaceId} AND i.id=d.id
      RETURNING i.id,i."sweptAt" AS wake,c.id IS NOT NULL AS changed)`;
}
export async function waitSupplyUnchanged(tx: WaitTx, row: WaitRow, candidate: WaitlistCandidate,
  basis: WaitNoticeBasis, access: WaitAuthority) {
  // 原查货已按整个租期核资格。排队期间证件复审、适用范围或报价规则换版时，
  // 即使库存未动也要停止这条旧提醒；作业不读取证件内容或另行裁定客户资格。
  const since = postgresUtc(new Date(candidate.observedAt));
  const priced = candidate.request.lines.flatMap(({ itemGroupId, pricingGroupId }) => pricingGroupId ? [{ itemGroupId, pricingGroupId }] : []);
  const [updated] = await tx.$queryRaw<{ changed: boolean }[]>(sql`SELECT EXISTS (
    SELECT 1 FROM customer_qualification_refs WHERE "tenantId"=${row.tenantId} AND "customerId"=${row.customerId}
      AND ("updatedAt">${since} OR (status='approved' AND "expiresAt">${since} AND "expiresAt"<=(statement_timestamp() AT TIME ZONE 'UTC')))
    UNION ALL SELECT 1 FROM customer_membership_plan_assignments WHERE "tenantId"=${row.tenantId} AND "customerId"=${row.customerId}
      AND ("updatedAt">${since} OR (status='active' AND (("effectiveFrom">${since} AND "effectiveFrom"<=(statement_timestamp() AT TIME ZONE 'UTC'))
        OR ("effectiveTo">${since} AND "effectiveTo"<=(statement_timestamp() AT TIME ZONE 'UTC')))))
    UNION ALL SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(priced)}::jsonb) lines("itemGroupId" text, "pricingGroupId" text)
      WHERE NOT EXISTS (SELECT 1 FROM rental_pricing_groups p JOIN rental_pricing_group_members m ON m."pricingGroupId"=p.id
        WHERE p.id=lines."pricingGroupId" AND m."itemGroupId"=lines."itemGroupId"
          AND p."tenantId"=${row.tenantId} AND p."workspaceId"=${row.workspaceId} AND p.status='enabled')
    UNION ALL SELECT 1 FROM customer_membership_qualification_types WHERE "tenantId"=${row.tenantId}
      AND "workspaceId"=${row.workspaceId} AND "updatedAt">${since}
    UNION ALL SELECT 1 FROM rental_rule_version_audits WHERE "tenantId"=${row.tenantId}
      AND "workspaceId"=${row.workspaceId} AND "at">${since} AND action IN ('publish','void','supersede')
    UNION ALL SELECT 1 FROM rental_tenant_business_settings WHERE "tenantId"=${row.tenantId}
      AND "workspaceId"=${row.workspaceId} AND "updatedAt">${since}
  ) AS changed`);
  if (updated?.changed !== false) return false;
  // 配送地址可在不改候补的情况下被本人编辑或删除。只锁原客户的有效依据，不读取地址正文。
  const addressId = row.fields.demand.deliveryAddressId;
  if (addressId) {
    const [address] = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM customer_delivery_addresses
      WHERE "tenantId"=${row.tenantId} AND "customerId"=${row.customerId} AND id=${addressId}
        AND status='active' AND "updatedAt"<=${since} FOR SHARE NOWAIT`);
    if (!address) return false;
  }
  const [result] = await tx.$queryRaw<Array<LoadingRefs & { safe: boolean }>>(sql`WITH RECURSIVE due AS (
    SELECT id,items,places,fields,"startAt","endAt",${since} AS "checkedAt" FROM rental_waitlist_intents
      WHERE "tenantId"=${row.tenantId} AND "workspaceId"=${row.workspaceId} AND id=${row.id} AND revision=${row.revision}),
    ${supplyChanges(row, true)} SELECT d.id,${loadingRefs} AS loads,NOT EXISTS (SELECT 1 FROM changed) AND
      ${carrierBasis} IS NOT DISTINCT FROM ${basis.carrierDigest ?? null}::text AS safe FROM due d`);
  if (result?.safe !== true) return false;
  try {
    const loading = await loadingEvidence(tx,row,[result]);
    return basis.loadingDigest !== null && loading.get(row.id) === basis.loadingDigest
      && await waitPartnerDigest(tx,row,candidate,access) === basis.partnerDigest;
  }
  catch (error) {
    if (error instanceof ConflictException) return false;
    throw error;
  }
}

/** 巡检只作单向否定。原地点不可替代的必需行，连实物上限也不够时才能中断旧轮次。
 * 忽略其他行和缓冲只会高估上限。下一轮仍须受权人重新核整单，作业不生成候选。 */
function requiredPools(scope: WaitScope) {
  return sql`mandatory_lines AS (
    SELECT d.id,d."locationId",d.supply,
      line->>'itemGroupId' AS item,sum((line->>'quantity')::bigint) AS quantity
    FROM due d CROSS JOIN LATERAL jsonb_array_elements(d.fields#>'{demand,lines}') line
    WHERE d.available AND d.fields#>>'{demand,fulfillmentLocationId}'=d."locationId"
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(d.fields#>'{demand,alternativeLocations}') other
        WHERE other->>'fulfillmentLocationId' IS DISTINCT FROM d."locationId")
      AND NOT (line ? 'pricingGroupId') AND COALESCE(jsonb_array_length(line->'alternativeItemGroupIds'),0)=0
    GROUP BY d.id,d."locationId",d.supply,line->>'itemGroupId'
  ), mandatory AS (
    -- 与原预占一样，只展开套装的直接必需成员。共享件和散租件同池求和，
    -- 不把套装本身再当成一件实物。缺口只用于判定中断，不能反向签发可用结论。
    SELECT l.id,l."locationId",l.supply,COALESCE(b."componentItemGroupId",l.item) AS item,
      SUM(l.quantity * COALESCE(b.quantity,1)) AS quantity,
      MAX(g."updatedAt") FILTER (WHERE b.id IS NOT NULL) AS "bundleUpdatedAt"
    FROM mandatory_lines l JOIN rental_item_groups g ON g."tenantId"=${scope.tenantId} AND g."workspaceId"=${scope.workspaceId}
      AND g.id=l.item AND g.status='enabled'
    LEFT JOIN rental_bundle_components b ON g."inventoryMode"='bundle' AND b."bundleItemGroupId"=g.id AND NOT b.optional
    WHERE g."inventoryMode"<>'bundle' OR b.quantity>0
    GROUP BY l.id,l."locationId",l.supply,COALESCE(b."componentItemGroupId",l.item)
  ), required AS (
    SELECT m.*,d."startAt"+period.duration AS "firstEnd",d."endAt"-period.duration AS "lastStart"
    FROM mandatory m JOIN due d ON d.id=m.id
    CROSS JOIN LATERAL (SELECT (d.fields#>>'{demand,endAt}')::timestamptz-(d.fields#>>'{demand,startAt}')::timestamptz AS duration) period
  )`;
}

// 耗材预留跨档期。其余只认含原取还缓冲的占用与每种可选租期相交的硬缺口，邻接不算。
// 不将不同时段的记录、已释放的数量或同一件的预占和配货分别相加。
const blocksAllWindows = sql`minutes.prep IS NOT NULL AND minutes.turnaround IS NOT NULL
  AND (m."inventoryMode"='consumable' OR occupied_window.from_at<q."firstEnd" AND occupied_window.until_at>q."lastStart")`;

// 原建单后、下一次查货前可以只撤掉一行。订单仍然有效，不能靠 cancelledAt 判定这一段占用。
// 只认同一预占从零释放到本次数量的前后像和原成功收据。套装撤的是整行，释放的是各自成员数。
// 不取别人的金额和联系信息，也不把交接、换货或普通归还的累计释放量解释为撤行。
function partialRelease(before: Date) {
  return sql`SELECT c."appliedAt" AS at FROM rental_order_changes c
    JOIN rental_order_idempotency_records ack ON ack."tenantId"=c."tenantId" AND ack."workspaceId"=c."workspaceId"
      AND ack."orderId"=c."orderId" AND ack.action='order.change.partial-cancel' AND ack.status='succeeded'
      AND ack."idempotencyKey"=c."idempotencyKey"
      AND ${orderChangeReceipt(sql`ack.response`,sql`ord."customerId"`,sql`ord."quoteId"`)}
    WHERE c."tenantId"=ord."tenantId" AND c."workspaceId"=ord."workspaceId" AND c."orderId"=ord.id
      AND c.type='partial_line_cancel' AND c.status='applied' AND c."appliedAt">evidence.occupied
      AND c."appliedAt"<${postgresUtc(before)} AND (ord."cancelledAt" IS NULL OR c."appliedAt"<=ord."cancelledAt")
      AND c.request->'customerConfirmed'='true'::jsonb AND c.request->'items'=c.diff->'items'
      AND c.diff->'items' @> jsonb_build_array(jsonb_build_object('lineId',line.id,'quantity',line."cancelledQuantity"))
      AND line."cancelledQuantity" BETWEEN 1 AND line.quantity AND r."releasedQuantity" BETWEEN 1 AND r.quantity
      AND CASE WHEN line."inventoryMode"='bundle' THEN line."cancelledQuantity"=line.quantity AND r."releasedQuantity"=r.quantity
        ELSE r."releasedQuantity"=line."cancelledQuantity" END
      AND c."beforeSnapshot"->'reservations' @> jsonb_build_array(jsonb_build_object(
        'id',r.id,'quantity',r.quantity,'releasedQuantity',0,'status','confirmed'))
      AND c."afterSnapshot"->'reservations' @> jsonb_build_array(jsonb_build_object(
        'id',r.id,'quantity',r.quantity,'releasedQuantity',r."releasedQuantity",
        'status',CASE WHEN r."releasedQuantity"=r.quantity THEN 'released' ELSE 'confirmed' END))`;
}

// 竞争订单可能在两次观察间已领取并交回部分或全部实物。只证明这次预占确实发生过且有原件交回；
// 仓库实收不等于通过清洁、调拨签收或可租。新机会仍须由当前整单查货裁定。
function returnedReservation(before: Date) {
  const pickup = originalAssetTime(sql`a.metadata#>>'{pickupReceipt,pickedUpAt}'`);
  const recorded = originalAssetTime(sql`a.metadata#>>'{pickupReceipt,recordedAt}'`);
  const returned = originalAssetTime(sql`a.metadata#>>'{returnReceipt,returnedAt}'`);
  const opened = sql`evidence.occupied`;
  // 旧整单分配不一定有 reservationId。沿履约详情的唯一原预占规则，不能用同型号的另一份补证。
  const allocation = (meta: ReturnType<typeof sql>) => sql`(NOT (${meta} ? 'locationId') OR ${meta}->>'locationId'=r."locationId")
    AND (CASE WHEN ${meta} ? 'reservationId' THEN ${meta}->>'reservationId'=r.id ELSE NOT EXISTS (
      SELECT 1 FROM rental_reservations other WHERE other."tenantId"=r."tenantId" AND other."workspaceId"=r."workspaceId"
        AND other."orderId"=r."orderId" AND other."orderLineId"=r."orderLineId" AND other."itemGroupId"=r."itemGroupId" AND other.id<>r.id) END)`;
  return sql`SELECT min(d."receivedAt") AS at,min(${pickup}) AS picked FROM rental_stock_dispositions d
    JOIN rental_allocations a ON a."orderId"=d."orderId" AND a."orderLineId"=r."orderLineId" AND a.status='returned'
      AND a."itemGroupId"=d."itemGroupId" AND a."assetId" IS NOT DISTINCT FROM d."assetId" AND a.quantity=d.quantity
      AND d."dedupeKey"=d."returnBatchKey"||':'||r.id||':'||a.id
    JOIN rental_allocations origin ON origin.id=a.metadata#>>'{pickupReceipt,sourceAllocationId}' AND origin."orderId"=a."orderId"
      AND origin."orderLineId"=a."orderLineId" AND origin."itemGroupId"=a."itemGroupId" AND origin.status IN ('picked_up','returned')
      AND origin.metadata->'pickupReceipt'=a.metadata->'pickupReceipt' AND origin."assetId" IS NOT DISTINCT FROM a."assetId"
    LEFT JOIN rental_inspection_records checkin ON checkin.id=d."inspectionId" AND checkin."orderId"=ord.id
      AND checkin."tenantId"=d."tenantId" AND checkin."workspaceId"=d."workspaceId" AND checkin.stage='return'
      AND checkin."createdAt" BETWEEN ord."createdAt" AND d."receivedAt"
    WHERE line."cancelledQuantity"=0 AND r."releasedQuantity" BETWEEN 1 AND r.quantity AND ord."cancelledAt" IS NULL
      AND (r.status='fulfilled' AND r."releasedQuantity"<r.quantity OR r.status='released' AND r."releasedQuantity"=r.quantity)
      AND d."tenantId"=r."tenantId" AND d."workspaceId"=r."workspaceId" AND d."orderId"=r."orderId"
      AND d."itemGroupId"=r."itemGroupId" AND d."locationId"=COALESCE(ord."returnLocationId",r."locationId")
      AND d.quantity>0 AND d."receivedAt">${opened} AND d."createdAt">=d."receivedAt" AND d."createdAt"<${postgresUtc(before)}
      AND d."returnBatchKey" NOT LIKE 'exchange:%' AND ${allocation(sql`a.metadata`)} AND ${allocation(sql`origin.metadata`)}
      AND ((m."inventoryMode"='quantity' AND a."assetId" IS NULL)
        OR (m."inventoryMode"='serialized' AND a."assetId" IS NOT NULL AND a.id=origin.id AND a.quantity=1))
      AND a.metadata#>>'{pickupReceipt,orderLineId}'=r."orderLineId" AND ${pickup} BETWEEN ${opened} AND ${recorded}
      AND a.metadata#>'{pickupReceipt,quantity}' BETWEEN to_jsonb(a.quantity) AND to_jsonb(r.quantity)
      AND a.metadata#>>'{pickupReceipt,basis}' IN ('direct_handover','inspection','carrier_signature')
      AND ${recorded}<=d."receivedAt" AND (d."inspectionId" IS NULL AND ord."ruleSnapshot"#>'{fulfillment,returnInspectionRequired}'='false'::jsonb
        OR checkin.id IS NOT NULL)
      AND (a.metadata->'returnReceipt' @> jsonb_build_object('batchId',d."returnBatchKey",'sourceAllocationId',origin.id,
            'orderLineId',r."orderLineId",'quantity',d.quantity) AND ${returned} BETWEEN ${pickup} AND d."receivedAt"
          AND (d."inspectionId" IS NULL OR checkin.results#>'{__r1InspectionMeta,returnedItems}' @>
            jsonb_build_array(jsonb_build_object('allocationId',a.id,'quantity',a.quantity)))
        OR NOT (a.metadata ? 'returnReceipt') AND origin.id=a.id AND ord.status IN ('settling','completed')
          AND (checkin.results#>'{__r1InspectionMeta,returnedItems}'='[]'::jsonb
            OR d."inspectionId" IS NULL AND d."returnBatchKey" ~ '^handover-return_[0-9a-f]{8}$'))
    HAVING count(*)=count(DISTINCT a.id) AND sum(d.quantity)=r."releasedQuantity"`;
}

// 两次查货间跌破需求又恢复，须能定位到本轮机会落账后的原件。
// 缺少落账时钟的旧观察只接受实际查货结果，不从刷新时间推断中断。
export async function waitRecordedLoss(tx: WaitTx, row: WaitRow, before: Date) {
  const [loss] = await tx.$queryRaw<{ id: string; reservations: string[] | null; cycle: string | null;
    original: { customerId: string; operationId: string; quoteId: string; orderId: string } | null }[]>(sql`WITH due AS (
    SELECT id,"locationId",fields,available,supply,"startAt","endAt" FROM rental_waitlist_intents WHERE "tenantId"=${row.tenantId}
      AND "workspaceId"=${row.workspaceId} AND id=${row.id} AND revision=${row.revision} AND supply=${row.supply}
  ), ${requiredPools(row)}, watched AS (
    SELECT q.*,recorded.since
    FROM required q JOIN rental_waitlist_opportunities p ON p."tenantId"=${row.tenantId}
      AND p."workspaceId"=${row.workspaceId} AND p."intentId"=q.id AND p.supply=q.supply AND p."demandKey"=${row.demandKey}
    JOIN rental_waitlist_observations o ON ${waitNoticeObservation}
    -- 只认原预览在 PG 写入的 UTC 墙钟，不能接受相对日期、带偏移的文本或早于查货的时点。
    -- 缺证的旧记录留给下一次实际库存观察，不让一次坏转换中止整批或复用早先的释放流水。
    CROSS JOIN LATERAL (SELECT CASE WHEN o.result->>'supplyRecordedAt'
        ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]{1,6})?$'
        AND pg_input_is_valid(o.result->>'supplyRecordedAt','timestamp without time zone')
      THEN (o.result->>'supplyRecordedAt')::timestamp END AS since) recorded
    -- 组成在本轮机会产生后换版时不能用今天的套装倒推过去缺货。
    WHERE recorded.since>=o."observedAt" AND recorded.since<${postgresUtc(before)}
      AND (q."bundleUpdatedAt" IS NULL OR q."bundleUpdatedAt"<p."observedAt")
  ), losses AS (
    SELECT l.id,l."createdAt",NULL::text[] AS reservations,
      CASE WHEN l."operationType"='maintenance_quarantine' THEN l."sourceDocumentNo" END AS cycle,NULL::jsonb AS original FROM watched q
    JOIN rental_item_groups m ON m."tenantId"=${row.tenantId} AND m."workspaceId"=${row.workspaceId} AND m.id=q.item
      AND m."inventoryMode" IN ('quantity','consumable') AND m.status='enabled'
    JOIN rental_stock_ledger_entries l ON l."tenantId"=m."tenantId" AND l."workspaceId"=m."workspaceId"
      AND l."locationId"=q."locationId" AND l."itemGroupId"=q.item
    WHERE l."createdAt">q.since AND l."createdAt"<${postgresUtc(before)}
      -- 旧普通库存作业省略 createdAt，数据库会话默认时区不能证明真实先后。
      -- 只认有明确 UTC 写入点的原损耗流水或能与交接事件互证的原件；其余仍靠实际缺货观察中断轮次。
      AND ((l."operationType"='maintenance_write_off' AND l."sourceDispositionId" IS NOT NULL)
        -- 批次养护从安排到分次通过可能都发生在两次巡检之间。这里只定位令原池跌破需求的隔离，
        -- 另沿该周期的原工单和验收流水核证；普通维修或旧会话时钟不能借用这一分支。
        OR (m."inventoryMode"='quantity' AND l."operationType"='maintenance_quarantine'
          AND l."maintenanceDelta">0 AND l."sourceDocumentNo"<>'' AND starts_with(l."idempotencyKey",'preventive:'))
        OR EXISTS (SELECT 1 FROM rental_asset_exit_events e WHERE e."tenantId"=l."tenantId" AND e."workspaceId"=l."workspaceId"
          AND e."exitId"=l."sourceDocumentNo" AND e.action='dispose' AND e."recordedAt"=l."createdAt"
          AND e.body#>>'{after,disposition,sourceType}'='stock_ledger' AND e.body#>>'{after,disposition,sourceId}'=l.id
          AND e.body#>>'{after,disposition,recordedAt}'=to_char(l."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
      AND l."onHandAfter"::bigint-l."onHandBefore"=l."quantityDelta"
      AND l."maintenanceQuantity" BETWEEN 0 AND l."onHandAfter"
      AND l."maintenanceQuantity"::bigint-l."maintenanceDelta" BETWEEN 0 AND l."onHandBefore"
      AND l."onHandBefore"::bigint-l."maintenanceQuantity"+l."maintenanceDelta">=q.quantity
      AND l."onHandAfter"-l."maintenanceQuantity"<q.quantity
    UNION ALL
    -- 另一单在两次巡检之间占走末件又撤单，余额本身不会变。核原报价消费、原预占和释放。
    -- 优先使用原建单锁内证据。没有快照时仅允许使用从建单起未变的数量余额，不能倒推单件所在店。
    SELECT min(r.id) AS id,r."createdAt",array_agg(r.id ORDER BY r.id) AS reservations,NULL::text AS cycle,
      CASE WHEN s."quoteId" IS NOT NULL AND NOT (s."orderRequest" ? 'poolLimits')
        AND bool_or(s."convertedAt">=LEAST(price."expiresAt",ord."cancelledAt",r."expiresAt",reduction.at,handback.at)
          OR handback.picked<s."convertedAt") THEN
        jsonb_build_object('customerId',s."customerId",'operationId',s."orderOperationId",'quoteId',s."quoteId",'orderId',r."orderId")
      END AS original FROM watched q
    JOIN rental_item_groups m ON m."tenantId"=${row.tenantId} AND m."workspaceId"=${row.workspaceId} AND m.id=q.item
      AND m."inventoryMode" IN ('serialized','quantity','consumable') AND m.status='enabled'
    JOIN rental_reservations r ON r."tenantId"=m."tenantId" AND r."workspaceId"=m."workspaceId"
      AND r."itemGroupId"=q.item AND r."locationId"=q."locationId" AND r."createdAt">q.since AND r."createdAt"<${postgresUtc(before)}
    LEFT JOIN rental_stock_balances b ON b."tenantId"=r."tenantId" AND b."workspaceId"=r."workspaceId"
      AND b."locationId"=r."locationId" AND b."itemGroupId"=r."itemGroupId" AND b."updatedAt"<r."createdAt"
    JOIN rental_orders ord ON ord."tenantId"=r."tenantId" AND ord."workspaceId"=r."workspaceId" AND ord.id=r."orderId"
      AND ord."createdAt"=r."createdAt" AND ord."fulfillmentLocationId"=r."locationId" AND ord."startAt"=r."startAt" AND ord."endAt"=r."endAt"
    JOIN rental_order_lines line ON line."orderId"=ord.id AND line.id=r."orderLineId"
    -- 原报价先固定消费判定时刻，再 prepareOrder 生成订单和预占，两个时刻都必须在本轮观察之后。
    JOIN rental_quotes price ON price."tenantId"=ord."tenantId" AND price."workspaceId"=ord."workspaceId" AND price.id=ord."quoteId"
      AND price."consumedOrderId"=ord.id AND price."consumedAt">q.since AND price."consumedAt"<=ord."createdAt"
      AND price."consumedAt">=price."createdAt" AND price."consumedAt"<price."expiresAt"
      -- 不能用后来变更的准备或周转时长解释过去的争抢。两端必须来自同一份原报价。
      AND (price."ruleSnapshot"#>'{fulfillment,pickupBufferMinutes}') IS NOT DISTINCT FROM (ord."ruleSnapshot"#>'{fulfillment,pickupBufferMinutes}')
      AND (price."ruleSnapshot"#>'{fulfillment,returnBufferMinutes}') IS NOT DISTINCT FROM (ord."ruleSnapshot"#>'{fulfillment,returnBufferMinutes}')
    ${reservationWindow(false)}
    LEFT JOIN rental_waitlist_selections s ON s."tenantId"=ord."tenantId" AND s."workspaceId"=ord."workspaceId"
      AND s."quoteId"=price.id
    LEFT JOIN rental_order_idempotency_records receipt ON receipt."tenantId"=s."tenantId" AND receipt."workspaceId"=s."workspaceId"
      AND receipt.action='rental.order.create' AND receipt."idempotencyKey"=s."orderKey" AND receipt.status='succeeded'
      AND receipt."orderId"=ord.id AND receipt.response->>'orderId'=ord.id AND receipt."requestHash"=s."orderRequest"->>'fingerprint'
    -- 有库存快照时用锁内时点。补关联不会补写快照；撤行、交回或整单撤销可以早于补关联，
    -- 此时只沿原订单和预占共同的建立时点核未变的数量余额，返回前再按原操作核完整来源。
    CROSS JOIN LATERAL (SELECT s."orderRequest"->'poolLimits'->r.id AS pool,
      CASE WHEN s."orderRequest" ? 'poolLimits' THEN s."convertedAt" ELSE ord."createdAt" END AS occupied) evidence
    LEFT JOIN LATERAL (SELECT max(ch.at) AS at FROM (${partialRelease(before)}) ch HAVING count(*)=1) reduction
      ON line."cancelledQuantity">0 AND r."releasedQuantity">0
    LEFT JOIN LATERAL (${returnedReservation(before)}) handback ON TRUE
    CROSS JOIN LATERAL (SELECT CASE
      WHEN s."orderRequest" ? 'poolLimits' THEN CASE WHEN receipt.id IS NOT NULL AND s."orderId"=ord.id AND s."customerId"=ord."customerId"
        AND s."convertedAt" BETWEEN ord."createdAt" AND ${postgresUtc(before)}
        AND s."convertedAt"<price."expiresAt" AND s."convertedAt"<LEAST(ord."cancelledAt",r."expiresAt",reduction.at,handback.at)
        AND pool->>'item'=q.item AND pool->>'place'=q."locationId" AND pool->>'mode'=m."inventoryMode"::text
        AND pool->'quantity'=to_jsonb(r.quantity) AND jsonb_typeof(pool->'ceiling')='number'
        AND (pool->>'ceiling') ~ '^[0-9]{1,19}$' THEN (pool->>'ceiling')::numeric END
      -- 普通原单也可能在两次巡检间撤行、交回或取消。只有从建单起未变的数量余额和唯一原建单收据
      -- 才能共同证明当时的上限。缺关联的候补单不得回退成普通单，单件资产也不能沿用今天的地点。
      WHEN m."inventoryMode" IN ('quantity','consumable') AND b."maintenanceQuantity" BETWEEN 0 AND b."onHandQuantity"
        AND CASE WHEN s."quoteId" IS NULL THEN (
          SELECT count(*)=1 AND bool_and((original.status='succeeded' AND original.response->>'orderId'=ord.id
            AND NOT starts_with(original."idempotencyKey",'waitlist:')) IS TRUE)
          FROM rental_order_idempotency_records original WHERE original."tenantId"=ord."tenantId"
            AND original."workspaceId"=ord."workspaceId" AND original."orderId"=ord.id AND original.action='rental.order.create')
          ELSE receipt.id IS NOT NULL AND s."orderId"=ord.id AND s."customerId"=ord."customerId" AND s."orderOperationId" IS NOT NULL
            AND s."convertedAt" BETWEEN ord."createdAt" AND ${postgresUtc(before)}
            AND evidence.occupied<LEAST(price."expiresAt",ord."cancelledAt",r."expiresAt",reduction.at,handback.at) END
        THEN b."onHandQuantity"-b."maintenanceQuantity" END AS capacity,
      -- 仅重叠准备/周转时段时，不能借用覆盖原租期的第三方占用。旧快照仍只核原实物上限。
      CASE WHEN (m."inventoryMode"='consumable' OR r."startAt"<q."firstEnd" AND r."endAt">q."lastStart")
        AND pool#>'{covered,at}'=to_jsonb(s."convertedAt") AND pool#>'{covered,from}'=to_jsonb(r."startAt")
        AND pool#>'{covered,until}'=to_jsonb(r."endAt") AND jsonb_typeof(pool#>'{covered,held}')='number'
        AND (pool#>>'{covered,held}') ~ '^[0-9]{1,19}$' THEN (pool#>>'{covered,held}')::numeric END AS held) bound
    WHERE r.quantity>0 AND r."startAt"<r."endAt" AND ${blocksAllWindows}
      AND ((line."itemGroupId"=q.item AND line."inventoryMode"=m."inventoryMode" AND line.quantity=r.quantity)
        -- 套装预占指向成员而订单行指向父型号。只认当时原报价固定的必需成员与对应实物数量。
        OR (line."inventoryMode"='bundle' AND line.quantity>0 AND r.quantity%NULLIF(line.quantity,0)=0
          AND s."orderRequest" ? 'poolLimits' AND price."inventoryBasis" @> jsonb_build_object(
            'version','rental-quote-inventory-1','tenantId',ord."tenantId",'workspaceId',ord."workspaceId",
            'groups',jsonb_build_array(jsonb_build_object('id',line."itemGroupId",'inventoryMode','bundle',
              'bundleComponents',jsonb_build_array(jsonb_build_object('itemGroupId',q.item,'optional',false,
                'quantity',r.quantity/NULLIF(line.quantity,0))))))))
      AND (r."expiresAt" IS NULL OR r."expiresAt">r."createdAt")
      AND (reduction.at IS NOT NULL OR handback.at IS NOT NULL OR line."cancelledQuantity"=0 AND r."releasedQuantity"=0 AND (
        r.status='cancelled' AND ord.status IN ('cancelled','no_show') AND ord."cancelledAt">r."createdAt" AND ord."cancelledAt"<${postgresUtc(before)}
        OR r.status='soft' AND r."expiresAt"<${postgresUtc(before)}))
    -- 只加同一建单锁内同时成立、此后各自有释放凭据的原预占。无快照旧件仍按单条窄证据判定。
    GROUP BY r."orderId",r."createdAt",q.item,q.quantity,s."tenantId",s."workspaceId",s."quoteId",
      CASE WHEN s."orderRequest" ? 'poolLimits' THEN NULL ELSE r.id END
    HAVING count(*)=count(DISTINCT r."orderLineId") AND count(*)=count(bound.capacity)
      AND min(bound.capacity)=max(bound.capacity) AND min(bound.capacity)>=GREATEST(q.quantity,sum(r.quantity))
      -- 同一池的外部占用是一次快照，多条套装成员和散租预占不能各扣一次。
      AND (min(bound.capacity)-sum(r.quantity)<q.quantity OR count(*)=count(bound.held)
        AND min(bound.held)=max(bound.held) AND min(bound.capacity)-sum(r.quantity)-min(bound.held) BETWEEN 0 AND q.quantity-1)
  ) SELECT id,reservations,cycle,original FROM losses
    ORDER BY (cycle IS NULL) DESC,(original IS NULL) DESC,"createdAt" DESC,id LIMIT 1`);
  if (loss?.original) {
    const [proof] = await waitOrderProofs(tx, row, [loss.original]);
    if (!proof?.linked || proof.orderId !== loss.original.orderId || proof.quoteId !== loss.original.quoteId) return;
  }
  if (loss?.cycle != null) {
    // 已有其他强依据时不另读养护历史。原账按毫秒保存，排除本次查货同刻及稍后通过的份额。
    // 验收本身不证明可租；是否满足整单仍取本次查货。只留原隔离/释放引用，不公开工单内容。
    const trails = await lotTrails(tx,row,[loss.cycle],new Date(before.getTime()-1)).catch(error => {
      if (!(error instanceof ServiceUnavailableException)) throw error;
    });
    const trail = trails?.get(loss.cycle), held = trail?.moves.get(1);
    if (!trail || !held || held.ledgerId !== loss.id || !trail.progress.acceptedQuantity) return;
    const restored = [...trail.moves.values()].filter(move => move.event.recordedAt > held.event.recordedAt
      && move.event.result?.decision === "passed").map(move => move.ledgerId);
    return restored.length ? { quarantine: held.ledgerId, restored } : undefined;
  }
  // 多笔共同形成的中断保留全部原预占引用，不能只把首件当作缺口依据。
  return loss?.reservations && loss.reservations.length>1 ? { reservations: loss.reservations } : loss?.id;
}

/** 库存锁内快照和巡检共用的实物上限。a 是原地点资产。已分配、租出按原预占扣除，
 * 不能再按状态扣一次；待检、隔离、周转和在途随实物，计划结束不能代替实际放行。 */
export function waitUnitInPool(firstEnd: ReturnType<typeof sql>, lastStart: ReturnType<typeof sql>) {
  const sent = originalAssetTime(sql`t.body->>'dispatchedAt'`);
  const started = originalAssetTime(sql`restriction.body->>'startAt'`);
  const through = sql`LEAST(${lastStart},statement_timestamp() AT TIME ZONE 'UTC')`;
  return sql`a.status NOT IN ('maintenance','disabled','inspection')
    AND NOT EXISTS (SELECT 1 FROM rental_stock_dispositions hold WHERE hold."tenantId"=a."tenantId"
      AND hold."workspaceId"=a."workspaceId" AND hold."assetId"=a.id AND hold.status IN ('blocked','buffered'))
    -- 对齐 readWaitlistAssetHolds：无活动管控承接的未完工单直接挡住实物。
    -- 有管控时只按已生效的原阻租区间核对，不因工单仍在审核或仅有计划而额外扣减。
    AND NOT EXISTS (SELECT 1 FROM rental_work_orders w WHERE w."tenantId"=a."tenantId"
      AND w."workspaceId"=a."workspaceId" AND w."assetId"=a.id AND w.status IN ('pending','in_progress','pending_review')
      AND NOT EXISTS (SELECT 1 FROM rental_asset_controls c WHERE c."tenantId"=w."tenantId" AND c."workspaceId"=w."workspaceId"
        AND c."assetId"=a.id AND c."workOrderId"=w.id AND c.status='active'))
    AND NOT EXISTS (SELECT 1 FROM (SELECT ${controlFields} FROM rental_asset_controls c
      WHERE c."tenantId"=a."tenantId" AND c."workspaceId"=a."workspaceId" AND c."assetId"=a.id
        AND c.status='active' AND c."blocksRental" AND c."endedAt" IS NULL) restriction
      WHERE restriction.linked AND restriction.body @> jsonb_build_object('id',restriction.id,'tenantId',a."tenantId",
        'workspaceId',a."workspaceId",'assetId',a.id,'status','active','policy',jsonb_build_object('blocksRental',true))
        AND NOT (restriction.body ? 'endedAt') AND ${started}<${firstEnd} AND ${started}<=${through})
    AND NOT EXISTS (SELECT 1 FROM rental_asset_transfers t WHERE t."tenantId"=a."tenantId" AND t."workspaceId"=a."workspaceId"
      AND t."activeAssetId"=a.id AND t."assetId"=a.id AND t.body->>'assetId'=a.id AND t.status='in_transit' AND t."endedAt" IS NULL
      AND ${sent}<${firstEnd} AND ${sent}<=${through}
      AND t.body->>'fromLocationId'=a."locationId" AND t.body->>'itemGroupId'=a."itemGroupId" AND ${transferEvidence})`;
}

function interruptedSupply({ tenantId, workspaceId }: WaitScope) {
  return sql`${requiredPools({tenantId,workspaceId})},
  -- 与 readDispatchLoads 共用现行派单范围。按订单只延长原预占，不能按站点再扣数量。
  -- 同一语句快照内核出发、异常返仓及已交接站点，重叠路线只唤醒重查，不用来证明中断。
  loading_windows AS (
    SELECT l.id,l."orderId",min(d."startsAt" AT TIME ZONE 'UTC') AS departure,
      bool_and(d.state NOT IN ('assigned','accepted')) AS departed,
      bool_and(d.state IN ('incident','returning') AND to_jsonb(s.stop)>=d.body->'stop') AS awaiting
    FROM local_orders l JOIN rental_dispatch_stops s ON s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId}
      AND s."orderId"=l."orderId" AND s.direction='outbound'
    JOIN rental_dispatch_routes d ON d."tenantId"=s."tenantId" AND d."workspaceId"=s."workspaceId"
      AND d."routeId"=s."routeId" AND d."planRevision"=s."planRevision" AND d."isCurrent" AND d.state IN ${activeDispatchStates}
    WHERE l.loading GROUP BY l.id,l."orderId" HAVING count(*)=1
      AND bool_and(d.body->>'state'=d.state AND d.body->>'routeId'=d."routeId"
        AND d.body->'revision'=to_jsonb(d.revision) AND d.body->'planRevision'=to_jsonb(s."planRevision")
        AND jsonb_typeof(d.body->'stop')='number' AND d.body->>'stop' ~ '^[1-9][0-9]{0,2}$')
  ), interrupted AS (
    SELECT DISTINCT q.id FROM required q JOIN rental_item_groups m
      ON m."tenantId"=${tenantId} AND m."workspaceId"=${workspaceId} AND m.id=q.item AND m.status='enabled'
    LEFT JOIN rental_stock_balances b ON b."tenantId"=m."tenantId" AND b."workspaceId"=m."workspaceId"
      AND b."locationId"=q."locationId" AND b."itemGroupId"=q.item
    LEFT JOIN LATERAL (
      -- 只取与每个可选租期都相交的预占。它们同时生效的交集也必然与每个可选期相交。
      -- 沿原半开区间口径，同一时刻的进入和离开一起结算；不要求两笔预占同起同止。
      -- 耗材只记未释放的正量，不依赖计划结束；同一实物的配货不再另加一次。
      SELECT max(peak.held) AS held FROM (
        SELECT sum(event.delta) OVER (ORDER BY event.moment RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS held
        FROM rental_reservations r
        JOIN rental_orders ord ON ord."tenantId"=r."tenantId" AND ord."workspaceId"=r."workspaceId" AND ord.id=r."orderId"
        LEFT JOIN loading_windows loading ON loading.id=q.id AND loading."orderId"=r."orderId" AND r.status='confirmed'
        -- 与 reservedRentalPeriod 一致：已交付而逾期的余量不能按计划归还释放。
        -- 同一结束时刻既用于筛选又用于峰值；否则会漏掉与下一单共同形成的缺口。
        -- 这里只核仍有效的原预占，不能把当前逾期状态倒推给历史已撤销的订单。
        ${reservationWindow(true)}
        CROSS JOIN LATERAL (VALUES (occupied_window.from_at,r.quantity-r."releasedQuantity"),
          (occupied_window.until_at,r."releasedQuantity"-r.quantity)) event(moment,delta)
        WHERE r."tenantId"=m."tenantId" AND r."workspaceId"=m."workspaceId" AND r."itemGroupId"=q.item AND r."locationId"=q."locationId"
          AND r."releasedQuantity">=0 AND r.quantity>r."releasedQuantity" AND r."startAt"<r."endAt"
          AND ${blocksAllWindows}
          AND (m."inventoryMode"<>'consumable' OR event.delta>0)
          AND (r.status='soft' AND r."expiresAt">(statement_timestamp() AT TIME ZONE 'UTC')
            OR r.status IN ('confirmed','fulfilled') AND r."expiresAt" IS NULL)
      ) peak
    ) occupied ON TRUE
    WHERE CASE
      WHEN m."inventoryMode" IN ('quantity','consumable') AND b."maintenanceQuantity" BETWEEN 0 AND b."onHandQuantity"
        THEN b."onHandQuantity"-b."maintenanceQuantity"-COALESCE(occupied.held,0)
      -- 所有计入峰值的预占都结束于 lastStart 之后。在途从实际发运持续到签收，不用预计到达。
      WHEN m."inventoryMode"='serialized' THEN (
        SELECT count(*) FILTER (WHERE ${waitUnitInPool(sql`q."firstEnd"`,sql`q."lastStart"`)})
        FROM rental_assets a WHERE a."tenantId"=m."tenantId" AND a."workspaceId"=m."workspaceId"
          AND a."locationId"=q."locationId" AND a."itemGroupId"=q.item
        -- 本店原件已全部移出时要能核到原调出和异店签收，不能把空查询直接解释为断供。
        HAVING count(*)>0 OR EXISTS (SELECT 1 FROM rental_asset_transfers t
          WHERE t."tenantId"=m."tenantId" AND t."workspaceId"=m."workspaceId" AND t.body->>'itemGroupId'=q.item
            AND t.body->>'fromLocationId'=q."locationId" AND t.status='received' AND t."activeAssetId" IS NULL
            AND ${originalAssetTime(sql`t.body->>'endedAt'`)}<=(statement_timestamp() AT TIME ZONE 'UTC') AND ${transferEvidence})
        ) - COALESCE(occupied.held,0)
      END < q.quantity
  )`;
}

export async function scanWaitlist(access: WaitAuthority, tenantId: string, workspaceId: string) {
  if (!hasRentalBusinessTenantFence()) throw new ForbiddenException("缺少当前作业准入");
  let scans = waitOrderScans.get(access);
  if (!scans) { scans = new Map(); waitOrderScans.set(access,scans); }
  const key = JSON.stringify([tenantId,workspaceId]), previous = scans.get(key);
  const scan: { previous?: WaitOrderScan; next?: WaitOrderScan } = { previous };
  // 拿到原单选择锁时先独立提交关联，跨店库存巡检超时不能回滚已核实的修复。
  // 原作业的命名锁仍覆盖两个阶段；每个事务均重新进入当前授权并在退出前复权。
  const run = (includeOrders: boolean) => access.db.$transaction(async tx => {
      await lockRentalBusinessTenant(tx, tenantId);
      await access.entitlement(tx, { tenantId, workspaceId }, RENTAL_INDUSTRY_FEATURES.waitlist);
      if (includeOrders && await reconcileWaitOrders(tx, { tenantId, workspaceId },scan)) {
        await lockRentalBusinessTenant(tx, tenantId);
        return "supply_pending";
      }
      const expired = await tx.$queryRaw<WaitRow[]>(sql`WITH due AS MATERIALIZED (
          SELECT i.id,i.revision FROM rental_waitlist_intents i WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
            AND status IN ('paused','active') AND "expiresAt"<=(statement_timestamp() AT TIME ZONE 'UTC')
            AND NOT ${waitOrderBound} ORDER BY "expiresAt",id LIMIT 50 FOR UPDATE OF i SKIP LOCKED)
        UPDATE rental_waitlist_intents i SET status='expired',"activeKey"=NULL,revision=i.revision+1,"updatedAt"=i."expiresAt"
        FROM due d WHERE i."tenantId"=${tenantId} AND i."workspaceId"=${workspaceId} AND i.id=d.id AND i.revision=d.revision
          AND NOT ${waitOrderBound}
        RETURNING i.*`);
      await saveWaitRevisions(tx, expired.map(row => ({ row,
        event: { source: "system", actorId: "waitlist.expiry", action: "expire", operationId: row.id } })));
      // 营业日沿本空间的原日历。夜间没有任何写入也须唤醒上一营业日的观察，不能用服务器零点或固定 24 小时推算。
      // 缺少有效日历仍执行定时补扫，不用默认时区裁定营业时间或改变已入队短信的期限。
      const [calendar] = await tx.$queryRaw<{ zone: string | null; at: Date }[]>(sql`
        SELECT settings #>> '{calendar,timeZone}' AS zone,(statement_timestamp() AT TIME ZONE 'UTC') AS at
        FROM rental_tenant_business_settings WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}`);
      const day = calendar?.zone && isValidTimeZone(calendar.zone)
        ? new Date(businessInstantAt(businessDateKey(calendar.at.toISOString(), calendar.zone), 0, calendar.zone)) : undefined;
      // 分段轮转，有限窗口内按组件、地点和租期读取原变动，未观察到恢复仍按固定间隔复查。
      await tx.$executeRaw(sql`WITH RECURSIVE due AS MATERIALIZED (
        SELECT id,items,places,fields,"startAt","endAt","checkedAt",available,supply,"locationId",${waitAwaitingDispatch} AS "awaitingDispatch"
        FROM rental_waitlist_intents i
        WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND status='active' AND NOT ${waitOrderBound}
          AND "expiresAt">(clock_timestamp() AT TIME ZONE 'UTC') AND ("checkedAt" IS NOT NULL OR available)
          AND ("sweptAt" IS NULL OR "sweptAt"<(clock_timestamp() AT TIME ZONE 'UTC')-INTERVAL '1 minute'
            ${day ? sql`OR ("checkedAt"<${postgresUtc(day)} AND "sweptAt"<${postgresUtc(day)})` : sql``})
        ORDER BY "sweptAt" NULLS FIRST,id LIMIT 50 FOR UPDATE SKIP LOCKED),
      ${supplyChanges({ tenantId, workspaceId })}, ${interruptedSupply({ tenantId, workspaceId })}, swept AS (
      UPDATE rental_waitlist_intents i SET "sweptAt"=(clock_timestamp() AT TIME ZONE 'UTC'),
        available=i.available AND loss.id IS NULL,
        -- 定时唤醒不是需求撤回。已入队的短时机会跨营业日时仍沿原观察发送前复核；
        -- 真实变动优先失效，不能用队列保留旧供给。其它意向仍按营业日及间隔补查。
        "checkedAt"=CASE WHEN loss.id IS NOT NULL OR d.id IN (SELECT id FROM changed) THEN NULL
          WHEN d."awaitingDispatch" THEN i."checkedAt"
          WHEN d."checkedAt"<(clock_timestamp() AT TIME ZONE 'UTC')-INTERVAL '15 minutes'
          ${day ? sql`OR d."checkedAt"<${postgresUtc(day)}` : sql``}
          THEN NULL ELSE i."checkedAt" END FROM due d LEFT JOIN interrupted loss ON loss.id=d.id
        WHERE i.id=d.id AND i."tenantId"=${tenantId} AND i."workspaceId"=${workspaceId}
        RETURNING loss.id AS interrupted,i.supply)
      UPDATE rental_waitlist_opportunities p SET reason='supply_lost' FROM swept
        WHERE p."tenantId"=${tenantId} AND p."workspaceId"=${workspaceId} AND p."intentId"=swept.interrupted
          AND p.supply=swept.supply AND p."dispatchedAt" IS NULL AND p.reason IS NULL`);
      await lockRentalBusinessTenant(tx, tenantId);
      return "done";
    }, { isolationLevel: "ReadCommitted", timeout: 15000 });
  try {
    const phase = await run(true);
    // 只有原事务成功返回才发布进度。回滚或失联保持旧位置；迟到调用不能覆盖已经推进的扫描。
    // 读完本轮上界后清除位置，下次从头复核忙锁/缺证行以及后来新增的选择。
    if (scans.get(key) === previous) {
      if (scan.next) scans.set(key,scan.next);
      else scans.delete(key);
    }
    if (phase === "supply_pending") await run(false);
  } catch (error) {
    // 未选装空间没有待触发业务，其他准入或数据异常仍由原调度器记录。
    if (!(error instanceof ForbiddenException) || (error.getResponse() as { code?: string }).code !== "RENTAL_INDUSTRY_NOT_ENABLED") throw error;
  }
}
