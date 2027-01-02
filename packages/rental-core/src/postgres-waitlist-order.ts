/** 只读原订单来源。来自普通建单的同号、同报价、甚至同一客户，均不能单独证明候补成交。 */
import { ConflictException, ForbiddenException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { postgresUtc } from "./postgres-utc";
import { sumMoney } from "./money";
import { assertQuoteReadAccess } from "./server-quote-access";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { waitServicePreviewMatchesQuote } from "./waitlist-service-preview";
import { demandSchema, waitDemandKey, waitItems, waitLocations } from "./waitlist-validation";
import type { WaitActor, WaitScope, WaitTx } from "./waitlist-authority";
import type { WaitlistMatchInput } from "./waitlist-matching";
import type { WaitlistCandidate, WaitlistInsight, WaitlistQuote, WaitlistReceipt } from "./waitlist";

function personalKey(scope: WaitScope, customerId: string, operationId: string) {
  return hash([scope.tenantId, scope.workspaceId, "client", customerId, operationId]);
}
function tradeKey(scope: WaitScope, customerId: string, operationId: string) {
  return "waitlist:" + personalKey(scope, customerId, operationId);
}
export function waitEmployeeKey(scope: WaitScope, actorId: string, operationId: string) {
  return hash([scope.tenantId, scope.workspaceId, "employee", actorId, operationId]);
}
export function waitKey(actor: WaitActor, operationId: string) {
  return actor.client ? personalKey(actor, actor.actorId, operationId)
    : waitEmployeeKey(actor, actor.actorId, operationId);
}
// 这里只作单向阻断。即便选择投影不完整，原报价消费或原订单也不允许同一意向/当次观察换号再成交。
// 不能用此条件认领成功，成功另查原始请求、报价、订单和收据。
export const waitSelectionBound = sql`(linked."orderKey" IS NOT NULL OR linked."orderOperationId" IS NOT NULL
  OR linked."orderRequest" IS NOT NULL OR linked."orderId" IS NOT NULL
  OR EXISTS (SELECT 1 FROM rental_quotes consumed WHERE consumed.id=linked."quoteId" AND consumed."tenantId"=linked."tenantId"
    AND consumed."workspaceId"=linked."workspaceId" AND (consumed."consumedAt" IS NOT NULL OR consumed."consumedOrderId" IS NOT NULL))
  OR EXISTS (SELECT 1 FROM rental_orders placed WHERE placed."tenantId"=linked."tenantId"
    AND placed."workspaceId"=linked."workspaceId" AND placed."quoteId"=linked."quoteId"))`;
// 只返回同源另一选择是否已绑定，不泄露其报价、操作或订单号；缺证绑定也不能释放旧链接的成交资格。
export const waitOtherSelectionBound = sql`EXISTS (SELECT 1 FROM rental_waitlist_selections linked
  WHERE linked."tenantId"=s."tenantId" AND linked."workspaceId"=s."workspaceId" AND linked."quoteId"<>s."quoteId"
    AND (linked."intentId"=s."intentId" OR linked."observationId"=s."observationId") AND ${waitSelectionBound})`;
// 原消费只接受本次建单参加者绑定的事务；先前留下的来源字段不是其他渠道的下单许可。
const binding = new WeakMap<object, { key: string; quoteId: string }>();
export function bindWaitConsumption(tx: WaitTx, key: string, quoteId: string) {
  if (binding.has(tx)) throw new ConflictException("原事务已有候补选择");
  binding.set(tx, { key, quoteId });
}
export function verifyWaitConsumption(tx: object, key: string | null, quoteId: string) {
  const original = binding.get(tx);
  if (!original || original.key !== key || original.quoteId !== quoteId) throw new ConflictException("候补方案请从原选择确认下单");
  binding.delete(tx);
}
interface QuoteProof { request: unknown; originalInputHash: string; originalOperationKey: string }
export type WaitConversionSelection = Pick<WaitlistInsight["trades"][number], "quoteId" | "intentId" | "kind" | "currency" | "orderId" | "cancelled"> & {
  instant: boolean; customerId: string; observationId: string; quoteOperationId: string; orderOperationId: string | null;
  quoted: string; taxRate: string;
};
// 报价和建单共用同一来源链。当次找货也必须回到本人原观察，不能认领员工预览。
// JSONB 包含关系允许字段子集，且不区分数组顺序或重复项；来源核对必须整份候选相等。
function recordedDeadline(value: ReturnType<typeof sql>) {
  // 只认原件中的明确 UTC 毫秒；坏原件返回 NULL，不因一次无效 cast 中断整页核对。
  return sql`CASE WHEN ${value} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}Z$'
    AND pg_input_is_valid(${value}, 'timestamp with time zone') THEN (${value})::timestamptz AT TIME ZONE 'UTC' END`;
}
const candidateDeadline = recordedDeadline(sql`s.candidate->>'expiresAt'`);
const intentDeadline = recordedDeadline(sql`source_revision.snapshot->>'expiresAt'`);
/** s/q/source_revision 同一来源束内的最早办理截止；PG LEAST 会忽略 NULL，缺原件须先明确拒绝。 */
export const waitSelectionDeadline = sql`CASE WHEN q."expiresAt" IS NOT NULL AND ${candidateDeadline} IS NOT NULL
    AND (s."intentId" IS NULL OR ${intentDeadline} IS NOT NULL)
  THEN LEAST(q."expiresAt", ${candidateDeadline}, CASE WHEN s."intentId" IS NOT NULL THEN ${intentDeadline} ELSE q."expiresAt" END) END`;
// 缺省是旧原件；有值须与当时原报价逐项一致，不能用当前价格、差异文案或另一笔报价补齐。
const pricePreviewEvidence = sql`(NOT (s.candidate ? 'pricePreview') OR s.candidate->'pricePreview'=jsonb_build_object(
  'currency',q.currency,'payableAmount',q."payableAmount",'depositAmount',q."depositAmount",'preAuthAmount',q."preAuthAmount"))`;
// 候补查货只使用个人预约。原客户也可能是企业员工，客户号一致不能证明签约与付款仍属本人。
// 旧单未启用会员时沿原请求判断，不查今天的会员关系倒填历史。
function personalMembership(snapshot: ReturnType<typeof sql>) {
  return sql`(${snapshot} IS NULL OR ${snapshot}='null'::jsonb OR (
    ${snapshot}->>'bookingIdentity'='personal' AND ${snapshot}->>'personalCustomerId'=s."customerId"
    AND ${snapshot}->'enterpriseContractAndPayer'='false'::jsonb AND ${snapshot}->>'corporateCustomerId' IS NULL))`;
}
const personalQuote = sql`q.request->>'customerId'=s."customerId" AND q.request->>'customerType'='personal'
  AND COALESCE(q.request#>>'{bookingIdentity,bookingIdentity}','personal')='personal'
  AND q.request#>>'{bookingIdentity,corporateCustomerId}' IS NULL
  AND COALESCE(q.request#>'{bookingIdentity,enterpriseContractAndPayer}','false'::jsonb)='false'::jsonb
  AND ${personalMembership(sql`q."membershipSnapshot"`)}`;
// 新报价、历史选择、原单及统计都以查货当时的修订为准。即使地点相同，另一修订也不能补证。
export const waitActiveObservationRevision = sql`source_revision.snapshot->>'intentId'=v."intentId"
  AND source_revision.snapshot->'revision'=to_jsonb(v.revision) AND source_revision."occurredAt"<=v."observedAt"
  AND source_revision.snapshot->>'status'='active' AND source_revision.snapshot->'places'=v.places
  AND source_revision.snapshot->'items'=v.items AND source_revision.snapshot#>>'{fields,demand,fulfillmentLocationId}'=v."locationId"`;
function selectionSource(join: ReturnType<typeof sql>) {
  return sql`FROM rental_waitlist_selections s
  LEFT JOIN rental_waitlist_revisions source_revision ON source_revision."tenantId"=s."tenantId"
    AND source_revision."workspaceId"=s."workspaceId" AND source_revision."intentId"=s."intentId" AND source_revision.revision=s.revision
  ${join} rental_waitlist_observations v ON v.id=s."observationId" AND v."tenantId"=s."tenantId" AND v."workspaceId"=s."workspaceId"
    AND v."intentId" IS NOT DISTINCT FROM s."intentId" AND v.revision IS NOT DISTINCT FROM s.revision
    AND v."customerId"=s."customerId" AND v."actorId"=s."customerId" AND v.source='personal'
    AND (NOT (v.result ? 'observationScope') OR v.result->>'observationScope'='demand')
    AND v.result->>'status'='available' AND v.result->>'observedAt'=s.candidate->>'observedAt'
    AND v.result->>'observedAt'=to_char(v."observedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AND v."observedAt"<=s."createdAt"
    AND (s."intentId" IS NULL OR (${waitActiveObservationRevision}))
    AND s.candidate->>'kind' IN ('original','substitute','location','reschedule')
    AND (SELECT count(*)=1 AND bool_and(choices.plan=s.candidate)
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v.result->'candidates')='array'
        THEN v.result->'candidates' ELSE '[]'::jsonb END) AS choices(plan)
      WHERE choices.plan->>'candidateId'=s.candidate->>'candidateId')
  ${join} rental_quotes q ON q.id=s."quoteId" AND q."tenantId"=s."tenantId" AND q."workspaceId"=s."workspaceId"
    AND ${pricePreviewEvidence}
    AND ${personalQuote}
    AND q."createdAt"=s."createdAt" AND ${waitSelectionDeadline}>s."createdAt"
    AND q."sourceSnapshot"->>'version'='rental-quote-source-1'
    AND q."sourceSnapshot"->>'audience'='client' AND q."sourceSnapshot"->'actor'->>'kind'='customer'
    AND q."sourceSnapshot"->'actor'->>'id'=s."customerId" AND q."sourceSnapshot"->>'workspaceId'=s."workspaceId"
    AND q."sourceSnapshot"->>'tenantId'=s."tenantId"`;
}
export const waitSelectionSource = selectionSource(sql`JOIN`);
const orderEvidence = sql`
  LEFT JOIN rental_orders o ON o.id=q."consumedOrderId" AND o."quoteId"=s."quoteId" AND o."tenantId"=s."tenantId"
    AND o."workspaceId"=s."workspaceId" AND o."customerId"=s."customerId" AND q."consumedAt" IS NOT NULL
    AND o."customerType"='personal' AND o."createdBy"=s."customerId" AND ${personalMembership(sql`o."membershipSnapshot"`)}
    AND COALESCE(o."contractSubjectCustomerId",o."customerId")=s."customerId"
    AND COALESCE(o."payerSubjectCustomerId",o."customerId")=s."customerId"
    AND COALESCE(o."userSubjectCustomerId",o."customerId")=s."customerId" AND o."agentId" IS NULL
    AND (s."orderId" IS NULL OR s."orderId"=o.id)
  LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=s."tenantId" AND r."workspaceId"=s."workspaceId" AND r."orderId"=o.id
    AND r.action='rental.order.create' AND r."idempotencyKey"=s."orderKey" AND r.status='succeeded'
    AND r."requestHash"=s."orderRequest"->>'fingerprint' AND r.response->>'orderId'=o.id`;
// 报价号在订单上只有普通索引。按消费号正查和按报价反查必须一致，不能在补关联时替冲突订单选赢家。
// 历史汇总只核截至当时已出现的订单；提交和原号回读则核当前全部同源订单。
export function waitQuoteHasOtherOrder(cutoff?: ReturnType<typeof sql>) {
  return sql`EXISTS (SELECT 1 FROM rental_orders actual WHERE actual."tenantId"=s."tenantId" AND actual."workspaceId"=s."workspaceId"
    AND actual."quoteId"=s."quoteId" AND actual.id IS DISTINCT FROM o.id ${cutoff ? sql`AND actual."createdAt"<=${cutoff}` : sql``})`;
}
// 原消费和订单须在当时的最早截止内成立；补关联可以更晚，撤单也不能倒推成未成交。
export const waitOrderTimeline = sql`q."consumedAt" BETWEEN s."createdAt" AND o."createdAt" AND o."createdAt"<${waitSelectionDeadline}
    AND o.currency=q.currency AND o."taxRate"=q."taxRate"
    AND (s."convertedAt" IS NULL OR o."createdAt"<=s."convertedAt")
    AND (o.status IN ('cancelled','no_show'))=(o."cancelledAt" IS NOT NULL)
    AND (o."cancelledAt" IS NULL OR o."cancelledAt">=o."createdAt")`;
const waitOrderSource = sql`${waitSelectionSource} ${orderEvidence}
    AND NOT ${waitQuoteHasOtherOrder()} AND ${waitOrderTimeline}`;
// 汇总不能让缺少有效报价或观察的选择在内连接中消失。逐单回读和补关联仍要求完整来源。
export const waitConversionSource = sql`${selectionSource(sql`LEFT JOIN`)} ${orderEvidence}`;
function quoteKey(scope: WaitScope, customerId: string, operationId: string) {
  const reference = tradeKey(scope, customerId, operationId);
  return hash({ version: "client-quote-original-1", tenantId: scope.tenantId,
    workspaceId: scope.workspaceId, customerId, customerType: "personal", reference });
}
export function originalQuote(proof: QuoteProof, scope: WaitScope, customerId: string, operationId: string) {
  return proof.originalOperationKey === quoteKey(scope, customerId, operationId) && proof.originalInputHash === hash(proof.request);
}
// 候选号由匹配器核定，选择还包含实际观察、清单、逐行分配和期限。原报价收据只存摘要，
// 使批量补关联和汇总也能核对本人当时确认的那一份，不复制地址或重新计算价格。
export function waitSelectionHash(input: WaitlistMatchInput, observationId: string, candidate: WaitlistCandidate,
  quoteId: string, originalInputHash: string) {
  return hash(["waitlist-selection-1", input, observationId, candidate, quoteId, originalInputHash]);
}
type TradeReference = Pick<WaitConversionSelection, "customerId" | "intentId" | "quoteId" | "quoteOperationId" | "orderId" | "orderOperationId">;
// 首次提交和已落账的转单收据使用同一形状。关联待补只影响读回投影，不是另一种落账结果。
function committedOrder(operationId: string, orderId: string, intentId: string | null, revision: number | null): WaitlistReceipt {
  return { state: "committed", action: "order", operationId, orderId,
    ...(intentId && revision ? { intentId, revision: revision + 1, status: "converted" as const } : {}) };
}
/** 原号、补关联与统计按同一条件验本人收据。仅核来源，读取报价仍须调用者另验当前读权。
 * 转单收据可在原事务中尚未写入，也可在断线时缺失。若存在，必须指向原消费号，不能以待修复的选择投影作证。 */
async function tradeEvidence(tx: WaitTx, scope: WaitScope, batch: readonly TradeReference[], cutoff?: Date) {
  type Proof = QuoteProof & Parameters<typeof assertQuoteReadAccess>[0] & {
    quoteId: string; candidateId: string; revision: number | null; observedAt: Date; demand: unknown;
    demandKey: string; locationId: string; places: unknown; items: unknown;
    candidate: WaitlistCandidate; observationId: string; intentExpiresAt: string | null; selectionHash: string | null;
    orderKey: string | null; quoteHash: string; orderHash: string | null; orderReceipt: unknown; valid: boolean | null };
  const proofs = new Map<string, Proof>();
  if (!batch.length) return proofs;
  const keys = batch.map(source => ({ quoteId: source.quoteId, orderId: source.orderId,
    customerId: source.customerId, intentId: source.intentId,
    quoteKey: personalKey(scope, source.customerId, source.quoteOperationId),
    orderKey: source.orderOperationId ? personalKey(scope, source.customerId, source.orderOperationId) : null }));
  const rows = await tx.$queryRaw<Proof[]>(sql`SELECT s."quoteId",s.revision,s."orderKey",s.candidate,s.candidate->>'candidateId' AS "candidateId",
      v.id AS "observationId",v."observedAt",v."demandKey",v."locationId",v.places,v.items,
      h.snapshot->>'expiresAt' AS "intentExpiresAt",
      CASE WHEN a.response ? 'selectionHash' THEN COALESCE(a.response->>'selectionHash','') END AS "selectionHash",
      CASE WHEN s."intentId" IS NULL THEN v.result->'demand' ELSE h.snapshot#>'{fields,demand}' END AS demand,
      q.request,q."originalOperationKey",q."originalInputHash",q."tenantId",
      q."sourceSnapshot",q."serviceSnapshots",a."requestHash" AS "quoteHash",b."requestHash" AS "orderHash",b.response->'receipt' AS "orderReceipt",
      ${personalQuote} AND ${pricePreviewEvidence} AND a.status='succeeded' AND a."orderId" IS NULL AND a.response->>'tenantId'=s."tenantId" AND a.response->>'workspaceId'=s."workspaceId"
        AND a.response->>'actorId'=s."customerId" AND a.response->>'customerId'=s."customerId" AND a.response->>'requestHash'=a."requestHash"
        AND a.response->'locations'=v.places AND a.response#>>'{receipt,state}'='committed' AND a.response#>>'{receipt,action}'='quote'
        AND a.response#>>'{receipt,operationId}'=s."quoteOperationId" AND a.response#>>'{receipt,quote,quoteId}'=q.id
        AND a.response#>>'{receipt,intentId}' IS NOT DISTINCT FROM s."intentId"
        AND a.response#>>'{receipt,revision}' IS NOT DISTINCT FROM s.revision::text
        AND a.response#>>'{receipt,quote,expiresAt}'=to_char(q."expiresAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        AND a.response#>>'{receipt,quote,currency}'=q.currency
        AND a.response#>'{receipt,quote,payableAmount}'=to_jsonb(q."payableAmount")
        AND a.response#>'{receipt,quote,receivableAmount}'=to_jsonb(q."receivableAmount")
        AND a.response#>'{receipt,quote,depositAmount}'=to_jsonb(q."depositAmount")
        AND a.response#>'{receipt,quote,preAuthAmount}'=to_jsonb(q."preAuthAmount")
        AND (b.id IS NULL OR (b.status='succeeded' AND b."orderId" IS NULL AND b.response->>'tenantId'=s."tenantId"
          AND b.response->>'workspaceId'=s."workspaceId" AND b.response->>'actorId'=s."customerId"
          AND b.response->>'customerId'=s."customerId" AND b.response->>'requestHash'=b."requestHash"
          AND b.response->'locations'=CASE WHEN s."intentId" IS NULL THEN jsonb_build_array(q.request->>'fulfillmentLocationId')
            ELSE v.places END)) AS valid
      FROM jsonb_to_recordset(CAST(${JSON.stringify(keys)} AS JSONB))
        k("quoteId" text,"quoteKey" text,"orderKey" text,"orderId" text,"customerId" text,"intentId" text)
      JOIN rental_waitlist_selections s ON s."quoteId"=k."quoteId" AND s."tenantId"=${scope.tenantId} AND s."workspaceId"=${scope.workspaceId}
        AND s."customerId"=k."customerId" AND s."intentId" IS NOT DISTINCT FROM k."intentId"
        AND (k."orderId" IS NULL OR s."orderId" IS NULL OR s."orderId"=k."orderId")
      JOIN rental_quotes q ON q.id=s."quoteId" AND q."tenantId"=s."tenantId" AND q."workspaceId"=s."workspaceId"
        AND (k."orderId" IS NULL OR q."consumedOrderId"=k."orderId")
      JOIN rental_waitlist_observations v ON v."tenantId"=s."tenantId" AND v."workspaceId"=s."workspaceId" AND v.id=s."observationId"
        AND v."customerId"=s."customerId" AND v."actorId"=s."customerId" AND v.source='personal'
        AND v."intentId" IS NOT DISTINCT FROM s."intentId" AND v.revision IS NOT DISTINCT FROM s.revision
        AND (NOT (v.result ? 'observationScope') OR v.result->>'observationScope'='demand')
      LEFT JOIN rental_waitlist_revisions h ON h."tenantId"=s."tenantId" AND h."workspaceId"=s."workspaceId"
        AND h."intentId"=s."intentId" AND h.revision=s.revision
      LEFT JOIN rental_order_idempotency_records a ON a."tenantId"=s."tenantId" AND a."workspaceId"=s."workspaceId"
        AND a.action='waitlist.command' AND a."idempotencyKey"=k."quoteKey"
        ${cutoff ? sql`AND a."updatedAt" BETWEEN s."createdAt" AND ${postgresUtc(cutoff)}` : sql``}
      LEFT JOIN rental_order_idempotency_records b ON b."tenantId"=s."tenantId" AND b."workspaceId"=s."workspaceId"
        AND b.action='waitlist.command' AND b."idempotencyKey"=k."orderKey"
        ${cutoff ? sql`AND b."updatedAt"<=${postgresUtc(cutoff)}` : sql``}`);
  // 缺原观察/报价的旧选择会在内连接中缺席，只能使该选择缺证，不能清空同批其余原单证明。
  // 同一报价重复返回或重复请求也仅隔离该键；统计调用方仍以全批证明数核完整性，不能漏计。
  const indexed = new Map<string, Proof>(), ambiguous = new Set<string>(), requested = new Set<string>();
  for (const row of rows) {
    if (indexed.has(row.quoteId)) ambiguous.add(row.quoteId);
    else indexed.set(row.quoteId,row);
  }
  for (const { quoteId } of batch) {
    if (requested.has(quoteId)) ambiguous.add(quoteId);
    requested.add(quoteId);
  }
  for (const { quoteId, customerId, intentId, quoteOperationId, orderId, orderOperationId } of batch) {
    const row = indexed.get(quoteId);
    if (ambiguous.has(quoteId) || !row?.valid || !row.sourceSnapshot || !Array.isArray(row.serviceSnapshots) || !row.candidateId || !quoteOperationId
      || !(row.observedAt instanceof Date) || !Number.isFinite(row.observedAt.getTime())
      || (intentId ? !row.revision : !row.demand) || !originalQuote(row, scope, customerId, quoteOperationId)) continue;
    if (!row.candidate || !waitServicePreviewMatchesQuote(row.candidate,row)) continue;
    // 不能只让两份索引互证。即时找货按原观察、持续候补按选中时的修订复核完整清单，
    // 即使后来改了地点或已转单也不取当前意向。缺证只隔离本选择，汇总会整批拒绝。
    const parsed = demandSchema.safeParse(row.demand);
    if (!parsed.success || row.demandKey !== waitDemandKey(parsed.data) || row.locationId !== parsed.data.fulfillmentLocationId
      || hash(row.places) !== hash(waitLocations(parsed.data)) || hash(row.items) !== hash(waitItems(parsed.data))) continue;
    // 旧收据没有该字段，仍逐项核原观察、报价及操作。已有摘要的原件不可用空值回退到旧路径。
    if (row.selectionHash !== null) {
      const input = { tenantId: scope.tenantId, workspaceId: scope.workspaceId, customerId, demand: parsed.data,
        ...(intentId && row.revision && row.intentExpiresAt ? { intentId, revision: row.revision, expiresAt: row.intentExpiresAt } : {}) };
      if (row.selectionHash !== waitSelectionHash(input,row.observationId,row.candidate,quoteId,row.originalInputHash)) continue;
    }
    const source = intentId ? { intentId, expectedRevision: row.revision } : { demand: row.demand };
    if (row.quoteHash !== hash({ action: "quote", input: { operationId: quoteOperationId, source,
      candidateId: row.candidateId, observedAt: row.observedAt.toISOString(), confirmed: true } })) continue;
    if (orderId && (!orderOperationId || row.orderKey !== tradeKey(scope, customerId, orderOperationId)
      || row.orderHash !== null && (row.orderHash !== hash({ action: "order", input: {
        operationId: orderOperationId, quoteId, quoteOperationId, confirmed: true } })
        || hash(row.orderReceipt) !== hash(committedOrder(orderOperationId, orderId, intentId, row.revision))))) continue;
    proofs.set(quoteId, row);
  }
  return proofs;
}
/** 已按 waitSelectionSource 核完候选后，单笔展示仍要有原操作收据和当前报价读权。 */
export async function readableWaitQuote(tx: WaitTx, scope: WaitScope,
  reference: Pick<TradeReference, "intentId" | "customerId" | "quoteId" | "quoteOperationId">) {
  const proofs = await tradeEvidence(tx, scope, [{ ...reference, orderId: null, orderOperationId: null }]);
  const evidence = proofs.get(reference.quoteId);
  if (!evidence) return false;
  assertQuoteReadAccess(evidence);
  return true;
}
/** 统计不得跳过缺证的行。原请求只在本批内核对，不随汇总结果保留。 */
export async function verifyWaitTradeKeys(tx: WaitTx, scope: WaitScope, sources: readonly WaitConversionSelection[]) {
  for (let start = 0; start < sources.length; start += 256) {
    const batch = sources.slice(start, start + 256);
    const proofs = await tradeEvidence(tx, scope, batch);
    if (proofs.size !== batch.length) throw new ConflictException("候补原报价或原建单操作依据不一致，暂不能汇总");
    for (const row of proofs.values()) assertQuoteReadAccess(row);
  }
}
/** 固定截止的可核原键集合。缺证或当前缺报价读权只隔离该原件，不让另一人的失败意向消失；
 * 调用方仍须独立核原单、源修订和截至当时的消费/关联，不能把缺席解释成未成交。 */
export async function verifiedWaitTradeKeysAt(tx: WaitTx, scope: WaitScope, sources: readonly TradeReference[], cutoff: Date) {
  const verified = new Set<string>();
  for (let start = 0; start < sources.length; start += 256) {
    const proofs = await tradeEvidence(tx, scope, sources.slice(start, start + 256), cutoff);
    for (const [quoteId, proof] of proofs) {
      try { assertQuoteReadAccess(proof); }
      catch (error) { if (error instanceof ForbiddenException) continue; throw error; }
      verified.add(quoteId);
    }
  }
  return verified;
}
/** 新比较先定位同修订（或同次观察）的最近原价，再核原件与本次比较时的办理截止。
 * 历史收据只核已固定的原比较号和原差额；不套用新比较的时限、消费及选价规则。 */
export async function waitQuoteComparison(tx: WaitTx, actor: WaitActor, quote: WaitlistQuote) {
  if (!actor.client) return;
  const historical = quote.comparedQuoteId !== undefined;
  let comparedQuoteId = quote.comparedQuoteId;
  if (!historical) {
    // 新报价参加者已持原本人提交锁。先看原选择，不用报价/观察/收据的内连接
    // 过滤掉最新的坏原件后退到旧价，也不能按报价号解释同毫秒的业务先后。
    const recent = await tx.$queryRaw<Array<{ quoteId: string; createdAt: Date }>>(sql`
      SELECT s."quoteId",s."createdAt" FROM rental_waitlist_selections s
      JOIN rental_waitlist_selections picked ON picked."tenantId"=s."tenantId" AND picked."workspaceId"=s."workspaceId"
        AND picked."customerId"=s."customerId" AND picked."quoteId"=${quote.quoteId}
        AND picked."intentId" IS NOT DISTINCT FROM s."intentId" AND picked.revision IS NOT DISTINCT FROM s.revision
        AND (s."intentId" IS NOT NULL OR picked."observationId"=s."observationId")
      WHERE s."tenantId"=${actor.tenantId} AND s."workspaceId"=${actor.workspaceId} AND s."customerId"=${actor.actorId}
        AND s.candidate->>'kind'='original' AND picked.candidate->>'kind'<>'original'
      ORDER BY s."createdAt" DESC LIMIT 2`);
    const latest = recent[0];
    if (!latest || !Number.isFinite(latest.createdAt.getTime())
      || recent[1]?.createdAt.getTime() === latest.createdAt.getTime()) return;
    comparedQuoteId = latest.quoteId;
  }
  if (typeof comparedQuoteId !== "string" || !comparedQuoteId) return;
  const [base] = await tx.$queryRaw<Array<{ quoteOperationId: string; amount: string; quoteId: string; intentId: string | null }>>(sql`
    SELECT s."quoteOperationId",s."intentId",q.id AS "quoteId",q."payableAmount"::text AS amount
    ${waitSelectionSource}
    JOIN rental_waitlist_selections picked ON picked."tenantId"=s."tenantId" AND picked."workspaceId"=s."workspaceId"
      AND picked."customerId"=s."customerId" AND picked."quoteId"=${quote.quoteId} AND picked."createdAt">=s."createdAt"
      AND picked."intentId" IS NOT DISTINCT FROM s."intentId" AND picked.revision IS NOT DISTINCT FROM s.revision
      AND (s."intentId" IS NOT NULL OR picked."observationId"=s."observationId")
    JOIN rental_quotes target ON target.id=picked."quoteId" AND target."tenantId"=q."tenantId" AND target."workspaceId"=q."workspaceId"
      AND target.currency=q.currency AND target."taxRate"=q."taxRate"
      AND target.currency=${quote.currency} AND target."payableAmount"=${String(quote.payableAmount)}::numeric
    WHERE s."tenantId"=${actor.tenantId} AND s."workspaceId"=${actor.workspaceId} AND s."customerId"=${actor.actorId}
      AND s.candidate->>'kind'='original' AND picked.candidate->>'kind'<>'original'
      AND q.id=${comparedQuoteId}
      ${historical ? sql`` : sql`AND ${waitSelectionDeadline}>(clock_timestamp() AT TIME ZONE 'UTC')
        AND q."consumedAt" IS NULL AND q."consumedOrderId" IS NULL
        AND s."orderKey" IS NULL AND s."orderOperationId" IS NULL AND s."orderRequest" IS NULL AND s."orderId" IS NULL
        AND NOT EXISTS (SELECT 1 FROM rental_orders placed WHERE placed."tenantId"=s."tenantId"
          AND placed."workspaceId"=s."workspaceId" AND placed."quoteId"=s."quoteId")`}`);
  if (!base) return;
  try {
    if (!await readableWaitQuote(tx, actor, { ...base, customerId: actor.actorId })) return;
  } catch (error) {
    // 只缺比较原价的读权时不妨碍合法新报价；原报价/本人写权仍由原参加者复验。
    // 数据库错误不能在事务内吞掉继续执行，历史原号也不能靠空比较绕过当前读权。
    if (!historical && error instanceof ForbiddenException) return;
    throw error;
  }
  try {
    const amount = Number(base.amount);
    if (!Number.isFinite(amount) || sumMoney([amount]) !== amount || sumMoney([quote.payableAmount]) !== quote.payableAmount) return;
    const difference = sumMoney([quote.payableAmount,-amount]);
    if (historical && difference !== quote.difference) return;
    return { difference,comparedQuoteId:base.quoteId };
  } catch (error) {
    if (error instanceof RangeError) return;
    throw error;
  }
}
/** 只在已持本人原提交锁时排除残留来源；任何一项存在都不能用业务拒绝覆盖未核定的结果。 */
export async function waitTradeStarted(tx: WaitTx, actor: WaitActor, operationId: string) {
  const { tenantId, workspaceId, actorId } = actor;
  const [row] = await tx.$queryRaw<{ started: boolean }[]>(sql`SELECT EXISTS (
    SELECT 1 FROM rental_waitlist_selections WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
      AND "customerId"=${actorId} AND ("quoteOperationId"=${operationId} OR "orderOperationId"=${operationId})
    UNION ALL SELECT 1 FROM rental_quotes WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
      AND "originalOperationKey"=${quoteKey(actor, actorId, operationId)}
    UNION ALL SELECT 1 FROM rental_order_idempotency_records WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
      AND action='rental.order.create' AND "idempotencyKey"=${tradeKey(actor, actorId, operationId)}
  ) AS started`);
  return row?.started !== false;
}
// 只比原持久化交易字段。后续过期、消费、取消均不重定价，也不让本人丢失历史报价收据。
export async function waitQuoteProof(tx: WaitTx, actor: WaitActor, receipt: WaitlistReceipt, quote: WaitlistQuote) {
  if (!quote.quoteId || !quote.currency || !Number.isFinite(Date.parse(quote.expiresAt))
    || ![quote.payableAmount, quote.depositAmount, quote.receivableAmount, quote.preAuthAmount].every(Number.isFinite)) return false;
  const [row] = await tx.$queryRaw<{ quoteId: string }[]>(sql`SELECT s."quoteId"
    ${waitSelectionSource}
    WHERE s."tenantId"=${actor.tenantId} AND s."workspaceId"=${actor.workspaceId} AND s."customerId"=${actor.actorId}
      AND s."intentId" IS NOT DISTINCT FROM ${receipt.intentId ?? null}::text AND s.revision IS NOT DISTINCT FROM ${receipt.revision ?? null}::int
      AND s."quoteOperationId"=${receipt.operationId} AND q.id=${quote.quoteId}
      AND q."expiresAt"=${postgresUtc(new Date(quote.expiresAt))} AND q.currency=${quote.currency}
      AND q."payableAmount"=${String(quote.payableAmount)}::numeric AND q."depositAmount"=${String(quote.depositAmount)}::numeric
      AND q."receivableAmount"=${String(quote.receivableAmount)}::numeric AND q."preAuthAmount"=${String(quote.preAuthAmount)}::numeric`);
  if (!row || !await readableWaitQuote(tx, actor, { quoteId: row.quoteId, quoteOperationId: receipt.operationId,
    customerId: actor.actorId, intentId: receipt.intentId ?? null })) return false;
  if (quote.comparedQuoteId === undefined) return quote.difference === undefined;
  const comparison = await waitQuoteComparison(tx, actor, quote);
  return comparison?.comparedQuoteId === quote.comparedQuoteId && comparison.difference === quote.difference;
}
interface OrderProof {
  quoteId: string; quoteOperationId: string; intentId: string | null; revision: number | null;
  orderId: string; createdAt: Date; convertedAt: Date | null; linked: boolean;
}
// 原号和汇总共用关联判定。不能只凭成交历史把尚待修复的当前意向算成已关联。
export const waitIntentSource = sql`LEFT JOIN rental_waitlist_intents i ON i."tenantId"=s."tenantId" AND i."workspaceId"=s."workspaceId"
  AND i.id=s."intentId" AND i."customerId"=s."customerId"`;
// 后补关联只能推进原报价锁定的排队期。相同客户、商品和地点无法证明数量、附件、租期及同意未变。
const originalQueue = sql`i."demandKey"=v."demandKey" AND i.fields=source_revision.snapshot->'fields'
  AND i.places=v.places AND i.items=v.items AND i."locationId"=v."locationId"
  AND source_revision.snapshot->>'intentId'=i.id AND source_revision.snapshot->'revision'=to_jsonb(s.revision)
  AND source_revision.snapshot->>'source'=i.source AND source_revision.snapshot->'reserved'='false'::jsonb
  AND source_revision.snapshot->>'createdAt'=to_char(i."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  AND source_revision.snapshot->>'updatedAt'=to_char(source_revision."occurredAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  AND i."createdAt"<=i."queuedAt" AND i."queuedAt"<=source_revision."occurredAt"
  AND source_revision.snapshot->>'queuedAt'=to_char(i."queuedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  AND source_revision.snapshot->>'expiresAt'=to_char(i."expiresAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const currentOrderIntent = sql`${originalQueue} AND (
    (i.status='active' AND i."orderId" IS NULL AND i.revision=s.revision AND i."updatedAt"=source_revision."occurredAt")
    OR (i.status='converted' AND i."orderId"=o.id AND i.revision=s.revision+1 AND i."updatedAt">=o."createdAt"
      AND (s."convertedAt" IS NULL OR i."updatedAt"=s."convertedAt")))`;
export const waitIntentConverted = sql`${originalQueue} AND i."orderId"=s."orderId" AND i.status='converted'
  AND i.revision=s.revision+1 AND i."updatedAt"=s."convertedAt" AND EXISTS (SELECT 1 FROM rental_waitlist_revisions h
  WHERE h."tenantId"=s."tenantId" AND h."workspaceId"=s."workspaceId" AND h."intentId"=s."intentId"
    AND h.revision=s.revision+1 AND h.action='order' AND h."operationId"=s."orderOperationId" AND h."actorId"=s."customerId"
    AND h.source IN ('personal','system') AND h."delegationId" IS NULL
    AND h."occurredAt"=s."convertedAt"
    -- 与补关联的 waitRevisionSnapshot 对齐。修订后的查货摘要可以更新，不能用登记时的摘要替代转单时的末次观察。
    AND h.snapshot=(jsonb_build_object('intentId',i.id,'revision',i.revision,'status','converted','orderId',s."orderId",
      'source',i.source,'reserved',false,'fields',i.fields,'items',i.items,'places',i.places,
      'createdAt',source_revision.snapshot->'createdAt','queuedAt',source_revision.snapshot->'queuedAt',
      'expiresAt',source_revision.snapshot->'expiresAt','updatedAt',to_char(h."occurredAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
      || CASE WHEN i.observation IS NULL OR i.observation='null'::jsonb THEN '{}'::jsonb
        ELSE jsonb_build_object('lastObservation',i.observation) END))`;
// 订单、选择和意向的唯一约束不能覆盖尚未写完的投影。当次选择没有意向，按原观察排除同源竞争。
const unambiguousOrder = sql`NOT EXISTS (SELECT 1 FROM rental_waitlist_selections linked
    WHERE linked."tenantId"=s."tenantId" AND linked."workspaceId"=s."workspaceId" AND linked."quoteId"<>s."quoteId"
      AND (linked."intentId"=s."intentId" OR linked."observationId"=s."observationId" OR linked."orderId"=o.id)
      AND ${waitSelectionBound})
  AND NOT EXISTS (SELECT 1 FROM rental_waitlist_intents claimed WHERE claimed."tenantId"=s."tenantId"
    AND claimed."workspaceId"=s."workspaceId" AND claimed."orderId"=o.id AND claimed.id IS DISTINCT FROM s."intentId")`;
export type WaitListedOrder = { orderState: "observed"; orderId: string; associationPending?: true }
  | { orderState: "not_observed" | "unknown"; orderId?: never; associationPending?: never };
/** 列表和详情同一口径。每意向最多定位两份绑定，异常只隔离该意向；原订单当前读权仍逐单核定。
 * unknown 不带原单号，也不表示可再次办理。页级权限读取失败仍原样向外抛出。 */
export async function listedWaitOrders(tx: WaitTx, scope: WaitScope, intentIds: readonly string[],
  authorized: (ids: string[]) => Promise<ReadonlySet<string>>) {
  const result = new Map<string, WaitListedOrder>();
  if (!intentIds.length) return result;
  const page = sql`SELECT jsonb_array_elements_text(CAST(${JSON.stringify([...new Set(intentIds)])} AS JSONB))`;
  type Bound = { intentId: string; customerId: string; declaredOrderId: string | null; status: string;
    quoteId: string | null; id: string | null; boundCustomerId: string | null; consumed: boolean | null };
  const bound = await tx.$queryRaw<Bound[]>(sql`SELECT i.id AS "intentId",i."customerId",i."orderId" AS "declaredOrderId",i.status,b.*
    FROM rental_waitlist_intents i LEFT JOIN LATERAL (
      SELECT linked."quoteId",linked."customerId" AS "boundCustomerId",q."consumedOrderId" AS id,
        linked."orderKey" IS NOT NULL AND linked."orderOperationId" IS NOT NULL
          AND q."consumedAt" IS NOT NULL AND q."consumedOrderId" IS NOT NULL AS consumed
      FROM rental_waitlist_selections linked
      LEFT JOIN rental_quotes q ON q."tenantId"=linked."tenantId" AND q."workspaceId"=linked."workspaceId" AND q.id=linked."quoteId"
      WHERE linked."tenantId"=i."tenantId" AND linked."workspaceId"=i."workspaceId" AND linked."intentId"=i.id
        AND ${waitSelectionBound}
      ORDER BY linked."quoteId" LIMIT 2
    ) b ON TRUE WHERE i."tenantId"=${scope.tenantId} AND i."workspaceId"=${scope.workspaceId} AND i.id IN (${page})`);
  const grouped = new Map<string, Bound[]>();
  for (const row of bound) {
    const entries = grouped.get(row.intentId) ?? [];
    entries.push(row); grouped.set(row.intentId,entries);
    result.set(row.intentId,{ orderState: row.quoteId !== null || row.declaredOrderId !== null || row.status === "converted"
      ? "unknown" : "not_observed" });
  }
  // 编号只用于有界取行，不在多份绑定中选择赢家；即便其中一份缺收据或不可见，也不能忽略后认领另一份。
  const unique = [...grouped.values()].flatMap(rows => rows.length === 1 && rows[0].consumed === true
    && rows[0].quoteId && rows[0].id && rows[0].boundCustomerId === rows[0].customerId
    && (rows[0].declaredOrderId === null || rows[0].declaredOrderId === rows[0].id) ? [rows[0]] : []);
  const visible = await authorized([...new Set(unique.flatMap(row => row.id ? [row.id] : []))]);
  if (!visible.size) return result;
  const selected = unique.filter(row => row.id && visible.has(row.id)).flatMap(row => row.quoteId ? [row.quoteId] : []);
  if (!selected.length) return result;
  const rows = await tx.$queryRaw<Array<TradeReference & { intentId: string; orderId: string; linked: boolean }>>(sql`
    SELECT s."intentId",s."customerId",o.id AS "orderId",s."orderId" IS NOT NULL AND (${waitIntentConverted}) AS linked,
    s."quoteId",s."quoteOperationId",s."orderOperationId"
    ${waitOrderSource} ${waitIntentSource}
    WHERE s."tenantId"=${scope.tenantId} AND s."workspaceId"=${scope.workspaceId}
      AND s."intentId" IN (${page}) AND o.id IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify([...visible])} AS JSONB)))
      AND s."quoteId" IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(selected)} AS JSONB)))
      AND r."orderId"=o.id AND s."orderOperationId" IS NOT NULL
      AND ${currentOrderIntent}
      AND ${unambiguousOrder}`);
  const proofs = await tradeEvidence(tx, scope, rows);
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.intentId,(counts.get(row.intentId) ?? 0)+1);
  for (const row of rows) if (counts.get(row.intentId) === 1 && proofs.has(row.quoteId))
    result.set(row.intentId, { orderState: "observed",orderId: row.orderId, associationPending: row.linked ? undefined : true });
  return result;
}
/** 原号与到期作业共用一个读口。作业先锁不超过 20 条选择，再按整页核对消费、原订单及两边收据。 */
export async function waitOrderProofs(tx: WaitTx, scope: WaitScope,
  references: readonly { customerId: string; operationId: string }[]) {
  if (!references.length) return [];
  const { tenantId, workspaceId } = scope;
  const keys = references.map(({ customerId, operationId }) => ({ customerId, operationId, key: tradeKey(scope, customerId, operationId) }));
  // 订单显式保存原建单时刻；幂等收据的 createdAt 则可能取决于写入会话时区，只用来核键、状态和原结果。
  const rows = await tx.$queryRaw<Array<OrderProof & { customerId: string; orderOperationId: string; key: string }>>(sql`
    SELECT s."customerId",s."orderOperationId",s."orderKey" AS key,s."quoteId",s."quoteOperationId",s."intentId",s.revision,
    r."orderId",o."createdAt",s."convertedAt",
    s."orderId" IS NOT NULL AND (s."intentId" IS NULL OR (${waitIntentConverted})) AS linked
    ${waitOrderSource}
    ${waitIntentSource}
    JOIN jsonb_to_recordset(CAST(${JSON.stringify(keys)} AS JSONB)) k("customerId" text,"operationId" text,key text)
      ON s."customerId"=k."customerId" AND s."orderOperationId"=k."operationId" AND s."orderKey"=k.key
    WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId} AND r."orderId" IS NOT NULL
      AND (s."intentId" IS NULL OR (${currentOrderIntent}))
      AND ${unambiguousOrder}`);
  const evidence = await tradeEvidence(tx, scope, rows);
  return rows.filter(row => evidence.has(row.quoteId));
}
export async function waitOrderProof(tx: WaitTx, scope: WaitScope, customerId: string, operationId: string, request?: unknown) {
  const [proof] = await waitOrderProofs(tx, scope, [{ customerId, operationId }]);
  if (!proof) return;
  const { quoteId, quoteOperationId, intentId, revision, orderId, createdAt, key } = proof;
  const expected = { action: "order", input: { operationId, quoteId, quoteOperationId, confirmed: true } };
  if (request !== undefined && hash(request) !== hash(expected)) throw new ConflictException("原建单或原报价依据不符");
  const receipt = committedOrder(operationId, orderId, intentId, revision);
  // 参加者在同一事务内先核原单、后写关联与收据。独立回读只报告已提交事实，不能预报下一修订。
  const observedReceipt: WaitlistReceipt = proof.linked ? receipt : { state: "committed", action: "order", operationId, orderId,
    ...(intentId ? { intentId } : {}), associationPending: true };
  return { receipt, observedReceipt, orderId, quoteId, createdAt, convertedAt: proof.convertedAt, intentId, revision, key };
}
