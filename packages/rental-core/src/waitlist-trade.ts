/** 选择只引用本人观察。原报价保存、原建单及其收据分别在原交易内写入来源，不在此重算交易或补建订单。 */
import { BadRequestException, ConflictException, ForbiddenException, HttpException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { CoreAccessError } from "@rental-os/core-host";
import { randomUUID } from "node:crypto";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { getRequestIdentity } from "@rental-os/platform-server/request-identity";
import { postgresUtc } from "./postgres-utc";
import type { ClientApiService } from "./postgres-client-application";
import type { RentalHttpApplications } from "./http-applications";
import type { RentalBusinessContext } from "./configuration-basis";
import { requestFingerprint as hash } from "./postgres-idempotency";
import type { WaitActor, WaitTx, WaitScope } from "./waitlist-authority";
import { assertWaitServiceLines, demandSchema, waitDemandKey, waitItems, waitLocations, waitServiceIdsUnique } from "./waitlist-validation";
import { WaitStore, waitClock, waitRow, requireActive, type WaitRow } from "./postgres-waitlist";
import { completeWaitOrderLinks, waitUnitInPool } from "./postgres-waitlist-scan";
import { bindWaitConsumption, waitActiveObservationRevision, waitKey, waitOrderProof, waitQuoteComparison, waitSelectionBound,
  waitSelectionHash, waitSelectionSource } from "./postgres-waitlist-order";
import { assertWaitlistCandidateSpecifications, waitlistCandidateMatchesQuote, type WaitlistMatchInput } from "./waitlist-matching";
import { waitOriginalStockEvidence } from "./postgres-waitlist-observations";
import { readWaitPricePreview, waitPricePreviewUnchanged } from "./waitlist-price-preview";
import { readWaitServicePreview, waitServicePreviewUnchanged } from "./waitlist-service-preview";
import type { WaitlistCandidate, WaitlistDelegated, WaitlistMatch, WaitlistOrderInput, WaitlistQuote,
  WaitlistQuoteInput, WaitlistReceipt, WaitlistSearch, WaitlistTarget } from "./waitlist";

export type WaitMatcher = (input: WaitlistMatchInput, selected?: WaitlistCandidate) => Promise<WaitlistMatch>;
/** 标准 PG 配置读取持原经营空间锁至提交，且不发布未提交缓存。返回纯规格复核，不调用查货、报价或外部服务。
 * 作业只按自身原范围读配置，不构造客户会话。旧身份是否需要规格依据仍由匹配器的原版本规则裁定。 */
export async function lockWaitSpecifications(tx: WaitTx, core: Pick<RentalHttpApplications["core"], "readBusinessContext">, scope: WaitScope) {
  const identity = getRequestIdentity();
  if (!identity || identity.tenantId !== scope.tenantId || identity.workspaceId !== scope.workspaceId)
    throw new ForbiddenException("原选择规格核对缺少当前经营空间");
  const binding = hash(identity);
  const assertScope = () => {
    const current = getRequestIdentity();
    if (!current || current.tenantId !== scope.tenantId || current.workspaceId !== scope.workspaceId || hash(current) !== binding)
      throw new ForbiddenException("原选择规格核对期间身份或经营空间变化");
  };
  let context: RentalBusinessContext;
  try { context = await core.readBusinessContext(scope.tenantId,tx); }
  catch (error) {
    // 配置版本或原件不可读不能封存为已证实的方案变化；原事务退出，客户端仍沿原号核对。
    if (error instanceof ConflictException || error instanceof NotFoundException || error instanceof BadRequestException)
      throw new ServiceUnavailableException("原选择的当前业务配置暂不可核实，请保留原操作号");
    throw error;
  }
  assertScope();
  if (context.profile.tenantId !== scope.tenantId) throw new ServiceUnavailableException("原选择的业务配置范围暂不可核实");
  return (input: WaitlistMatchInput, candidate: WaitlistCandidate, deadline = Number.POSITIVE_INFINITY) => {
    assertScope();
    if (input.tenantId !== scope.tenantId || input.workspaceId !== scope.workspaceId)
      throw new ForbiddenException("原选择不属于当前规格核对范围");
    // 只采用原业务规格摘要；不比较媒体、整份配置更新时间或共享缓存，纯图片更新不触发重确认。
    assertWaitlistCandidateSpecifications(input,candidate,context,deadline);
  };
}
export async function recordObservation(tx: WaitTx, input: WaitlistMatchInput, result: WaitlistMatch,
  actorId: string, source: "personal" | "delegated" | "preview", delegationId?: string,
  observationScope: "demand" | "candidate" = "demand") {
  const { tenantId, workspaceId, customerId, intentId, revision, demand } = input, id = randomUUID();
  for (const candidate of result.candidates) {
    readWaitPricePreview(candidate); readWaitServicePreview(candidate);
    if (!waitServiceIdsUnique(candidate.request.services) || !waitServiceIdsUnique(candidate.servicePreview))
      throw new ServiceUnavailableException("原候选服务行重复，不能保存为可办理方案，请重新核对");
  }
  // 有意向可沿修订回读；当次找货则保存原清单，不能从替代后的候选反推原需求。凭据不随匹配响应返回。
  const evidence = { ...result, observationScope, ...(!intentId ? { demand } : {}), ...(delegationId ? { delegationId } : {}) };
  await tx.$executeRaw(sql`INSERT INTO rental_waitlist_observations
    (id,"tenantId","workspaceId","customerId","intentId",revision,"locationId","observedAt","actorId",source,"demandKey",items,places,result)
    VALUES (${id},${tenantId},${workspaceId},${customerId},${intentId ?? null},${revision ?? null},${demand.fulfillmentLocationId},
      ${postgresUtc(new Date(result.observedAt))},${actorId},${source},${waitDemandKey(demand)},CAST(${JSON.stringify(waitItems(demand))} AS JSONB),
      CAST(${JSON.stringify(waitLocations(demand))} AS JSONB),CAST(${JSON.stringify(evidence)} AS JSONB)
        ${source === "preview" ? sql`|| jsonb_build_object('supplyRecordedAt',clock_timestamp() AT TIME ZONE 'UTC')` : sql``})`);
  if (intentId) {
    const { observedAt, status, shortages, reasons } = result;
    // 本人主动查货只记原观察；明确整单缺货使旧提醒失效，独立出现的再次有货仍须先预览。
    const lost = observationScope === "demand" && status === "shortage" && result.complete;
    // 库存可能只因时间推移而恢复。本人或受托人先查到可办方案时，唤醒待复核队列，
    // 不在这里创建机会，也不让重复刷新改写已预览或已入队的同一轮供给。
    const latest = source !== "preview" && observationScope === "demand" && status === "available"
      ? result.candidates.reduce((end,candidate) => Math.max(end,Date.parse(candidate.expiresAt)),0) : 0;
    const recovered = Number.isFinite(latest) && latest>0;
    const wake = sql`(${lost} OR (${postgresUtc(recovered ? new Date(latest) : null)}>(statement_timestamp() AT TIME ZONE 'UTC')
      AND NOT available AND observation->>'status' IS DISTINCT FROM 'available'))`;
    // 同毫秒的两次整单观察无法按时间分先后，不能让后写者重置供给轮次或让历史查询按随机 ID 选赢家。
    // 单方案确认仍留原派发凭证，但不替换原样缺件。未知的整单观察也不把旧缺量清零或改写其观察时间。
    const changed = await tx.$executeRaw(sql`UPDATE rental_waitlist_intents i SET observation=CASE
        WHEN ${waitOriginalStockEvidence(sql`o.result`, sql`o."observedAt"`, sql`original_input.demand`)}
          THEN CAST(${JSON.stringify({ observedAt, status, shortages, reasons })} AS JSONB) ELSE i.observation END,
      available=CASE WHEN ${lost} THEN FALSE ELSE available END
      ${source !== "preview" && (lost || recovered) ? sql`,
        "checkedAt"=CASE WHEN ${wake} THEN NULL ELSE "checkedAt" END,
        "sweptAt"=CASE WHEN ${wake} THEN clock_timestamp() AT TIME ZONE 'UTC' ELSE "sweptAt" END` : sql``}
      FROM rental_waitlist_observations o CROSS JOIN (SELECT CAST(${JSON.stringify(demand)} AS JSONB) AS demand) original_input
      WHERE o."tenantId"=i."tenantId" AND o."workspaceId"=i."workspaceId" AND o.id=${id}
        AND i."tenantId"=${tenantId} AND i."workspaceId"=${workspaceId} AND i.id=${intentId} AND i.revision=${revision}
        AND NOT EXISTS (SELECT 1 FROM rental_waitlist_observations later WHERE later."tenantId"=i."tenantId"
          AND later."workspaceId"=i."workspaceId" AND later."intentId"=i.id AND later.revision=i.revision AND later.id<>o.id
          AND later."observedAt">=o."observedAt")`);
    if (changed !== 1) throw new ConflictException("候补已有同时或更新的观察，请重新查询");
    // 原批次仍须能核全名单；缺货立即撤去资格，但不让单项退出变成同批原记录丢失。
    if (lost) await tx.$executeRaw(sql`UPDATE rental_waitlist_opportunities SET reason='supply_lost'
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "intentId"=${intentId} AND revision=${revision}
        AND reason IS NULL AND "dispatchedAt" IS NULL`);
  }
  return id;
}
export function matchInput(row: WaitRow): WaitlistMatchInput {
  return { tenantId: row.tenantId, workspaceId: row.workspaceId, customerId: row.customerId,
    intentId: row.id, revision: row.revision, demand: row.fields.demand, expiresAt: row.expiresAt.toISOString() };
}
interface Selection extends WaitScope {
  intentId: string | null; revision: number | null; orderId: string | null; quoteId: string; customerId: string;
  orderOperationId: string | null; orderKey: string | null; orderRequest: { fingerprint: string } | null;
}
// 原建单已锁住库存池，v.moment 是本次关联时刻。实物上限与覆盖本单全期的其他占用分开留数，
// 不记录其他客户或订单，也不把前后两笔部分重叠的预占相加。仅供核实两次巡检之间的中断。
function lockedPoolLimits({ tenantId, workspaceId }: WaitScope, orderId: string) {
  return sql`(SELECT COALESCE(jsonb_object_agg(r.id,jsonb_build_object(
    'item',r."itemGroupId",'place',r."locationId",'quantity',r.quantity,'mode',m."inventoryMode",
    'covered',jsonb_build_object('at',v.moment,'from',r."startAt",'until',r."endAt",'held',(
      SELECT COALESCE(sum(other.quantity-other."releasedQuantity"),0) FROM rental_reservations other
      JOIN rental_orders owner ON owner."tenantId"=other."tenantId" AND owner."workspaceId"=other."workspaceId" AND owner.id=other."orderId"
      WHERE other."tenantId"=r."tenantId" AND other."workspaceId"=r."workspaceId" AND other."orderId"<>r."orderId"
        AND other."itemGroupId"=r."itemGroupId" AND other."locationId"=r."locationId"
        AND other."releasedQuantity">=0 AND other.quantity>other."releasedQuantity" AND other."startAt"<other."endAt"
        AND other."createdAt"<=v.moment AND other."updatedAt"<=v.moment AND owner."createdAt"<=v.moment AND owner."cancelledAt" IS NULL
        AND (other.status='soft' AND other."expiresAt">GREATEST(v.moment,statement_timestamp() AT TIME ZONE 'UTC')
          OR other.status IN ('confirmed','fulfilled') AND other."expiresAt" IS NULL)
        AND (m."inventoryMode"='consumable' OR other."startAt"<=r."startAt" AND other."endAt">=r."endAt"))),
    'ceiling',CASE WHEN m."inventoryMode"='serialized' THEN (SELECT count(*) FROM rental_assets a
      WHERE a."tenantId"=r."tenantId" AND a."workspaceId"=r."workspaceId" AND a."locationId"=r."locationId"
        AND a."itemGroupId"=r."itemGroupId" AND ${waitUnitInPool(sql`r."endAt"`,sql`r."startAt"`)})
      WHEN b."maintenanceQuantity" BETWEEN 0 AND b."onHandQuantity" THEN b."onHandQuantity"-b."maintenanceQuantity" END)), '{}'::jsonb)
    FROM rental_reservations r JOIN rental_item_groups m ON m."tenantId"=r."tenantId" AND m."workspaceId"=r."workspaceId"
      AND m.id=r."itemGroupId" AND m."inventoryMode" IN ('serialized','quantity','consumable')
    LEFT JOIN rental_stock_balances b ON b."tenantId"=r."tenantId" AND b."workspaceId"=r."workspaceId"
      AND b."locationId"=r."locationId" AND b."itemGroupId"=r."itemGroupId"
    WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId} AND r."orderId"=${orderId}
      AND r.status='soft' AND r."releasedQuantity"=0 AND r.quantity>0 AND r."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC'))`;
}
const conflict = () => new ConflictException("原候选或报价依据已变化，请回原清单重新选择");
// 只有原事务内的末次复核已经结束，且异常不是准入或明确的业务响应，才补读一次。
function mayHaveCommitted(error: unknown) {
  return !(error instanceof CoreAccessError) && (!(error instanceof HttpException) || error.getStatus() >= 500);
}
// 等锁、价格复核、落收据和最终复权均会耗时。只在新交易的原事务末尾核数据库时钟，
// 已提交的历史原号不受今天的期限影响。
async function assertTradeDeadline(tx: WaitTx, deadline: Date) {
  const [clock] = await tx.$queryRaw<{ valid: boolean }[]>(sql`SELECT (clock_timestamp() AT TIME ZONE 'UTC')<${postgresUtc(deadline)} AS valid`);
  if (!clock?.valid) throw conflict();
}
// 当次找货没有可置为 converted 的意向行。已成交或仍在核对原单的观察不能在另一标签继续报新价。
// 只封这一份本人观察；重新找货产生的新观察仍可选。原号回读先于这里，不受后续成交影响。
async function assertInstantAvailable(tx: WaitTx, actor: WaitActor, observationId: string) {
  const [linked] = await tx.$queryRaw<{ id: string }[]>(sql`SELECT linked."quoteId" AS id FROM rental_waitlist_selections linked
    WHERE linked."tenantId"=${actor.tenantId} AND linked."workspaceId"=${actor.workspaceId} AND linked."customerId"=${actor.actorId}
      AND linked."observationId"=${observationId} AND ${waitSelectionBound} LIMIT 1`);
  if (linked) throw conflict();
}
/** 原候选内容比较；观察时刻可更新，不能由新的搜索排名替换本人或本批已选方案。 */
export function waitSameCandidate(a: WaitlistCandidate, b: WaitlistCandidate) {
  const allocations = (plan: WaitlistCandidate) => plan.allocations?.map(({ lineId, itemGroupId, quantity }) => ({ lineId, itemGroupId, quantity }))
    .sort((left, right) => left.lineId.localeCompare(right.lineId) || left.itemGroupId.localeCompare(right.itemGroupId)
      || left.quantity - right.quantity) ?? null;
  return a.candidateId === b.candidateId && a.kind === b.kind && hash(a.request) === hash(b.request)
    && hash(a.differences) === hash(b.differences) && hash(a.basis) === hash(b.basis) && waitPricePreviewUnchanged(a,b)
    && waitServicePreviewUnchanged(a,b)
    // 旧原件未保存映射时仍须通过原 ID、完整请求、差异和依据；新原件不得丢失或更换逐行分配。
    && (a.allocations === undefined || hash(allocations(a)) === hash(allocations(b)));
}
export class WaitTrade {
  constructor(private readonly store: WaitStore, private readonly api: ClientApiService, readonly match: WaitMatcher,
    private readonly core: Pick<RentalHttpApplications["core"], "readBusinessContext">) {}
  /** 事务内拿到编号不证明提交成功。只认新事务中可见的同一原键和原件，缺证时不能改记拒绝或再次提交。 */
  private async originalAfterCommit(actor: WaitActor,
    request: { action: "quote"; input: WaitlistQuoteInput } | { action: "order"; input: WaitlistOrderInput },
    expectedId: string): Promise<WaitlistReceipt> {
    const { operationId } = request.input;
    const unknown = (cause?: unknown) => new ServiceUnavailableException({ state: "unknown", operationId, retryable: false,
      message: "原交易结果暂未核齐；请保留原操作号只读核对，禁止重新办理" }, { cause });
    try {
      const receipt = await this.store.access.run(actor, tx => this.store.original(tx, actor, operationId, request));
      if (receipt.state === "committed" && receipt.action === request.action && receipt.operationId === operationId
        && (request.action === "quote" ? receipt.quote?.quoteId : receipt.orderId) === expectedId) return receipt;
    } catch (error) {
      // 当前身份/权限拒绝不能被恢复读口吞掉；其余读回异常不否定已经返回的原提交。
      if (error instanceof HttpException && [401,403].includes(error.getStatus())
        || error instanceof CoreAccessError && error.code === "denied") throw error;
      throw unknown(error);
    }
    throw unknown();
  }
  private async source(tx: WaitTx, actor: WaitActor, source: WaitlistSearch, grant?: WaitlistDelegated, lock = false) {
    const { tenantId, workspaceId } = actor, customerId = actor.client ? actor.actorId : grant?.customerId;
    if (!customerId) throw new ForbiddenException("缺少受托客户");
    if ("demand" in source) {
      assertWaitServiceLines(source.demand);
      await this.store.access.demand(tx, actor, customerId, source.demand, grant);
      return { tenantId, workspaceId, customerId, demand: source.demand };
    }
    // 核清原委托、客户和地点后才能披露转单或修订状态。员工按代改的客户→意向顺序取锁。
    const row = await waitRow(tx, actor, source.intentId, lock && !!actor.client, customerId);
    const input = matchInput(row);
    await this.store.access.demand(tx, actor, customerId, input.demand, grant);
    if (row.orderBound && !row.orderId) throw new ConflictException("原建单关联待核对，请查看原操作结果");
    if (lock && !actor.client) {
      const current = await waitRow(tx, actor, source.intentId, true, customerId);
      if (current.orderBound || hash(matchInput(current)) !== hash(input)) throw conflict();
      requireActive(current, source.expectedRevision, await waitClock(tx));
    } else requireActive(row, source.expectedRevision, await waitClock(tx));
    return input;
  }
  async search(actor: WaitActor, source: WaitlistSearch, grant?: WaitlistDelegated) {
    const input = await this.store.access.run(actor, tx => this.source(tx, actor, source, grant));
    // 原整单观察自持库存读事务，不持有客户或队列行锁跨越查货。
    const result = await this.match(input);
    return this.store.access.run(actor, async tx => {
      const current = await this.source(tx, actor, source, grant, true);
      if (hash(current) !== hash(input)) throw conflict();
      await recordObservation(tx, current, result, actor.actorId, actor.client ? "personal" : "delegated", grant?.delegationId);
      return result;
    });
  }
  /** 报价及提交只定向核原选择，不在有限搜索结果中重新挑选。完整查货观察仍由 search 单独写入。 */
  private async confirmChoice(original: WaitlistMatchInput, candidate: WaitlistCandidate) {
    const current = await this.match(original, structuredClone(candidate));
    const choice = current.status === "available" ? current.candidates.find(row => waitSameCandidate(candidate, row)) : undefined;
    if (choice && Date.parse(choice.expiresAt) > Date.parse(current.observedAt)) return choice;
    // 超时、缺依赖及旧候选缺映射不能证明原方案失效。保留原号待核，不封存成明确业务拒绝。
    if (current.status === "incomplete" || current.status === "unavailable" || !candidate.allocations
      || current.status === "available" && !choice)
      throw new ServiceUnavailableException("原选择暂未核实，请保留原操作号并重新查询本人清单");
    // 定向失败只说明本方案未获确认，不能据此断言整单缺货或中断原供给轮次。
    throw conflict();
  }
  async quote(actor: WaitActor, input: WaitlistQuoteInput): Promise<WaitlistReceipt> {
    if (!actor.client) throw new ForbiddenException();
    const request = { action: "quote", input } as const;
    const prior = await this.store.access.run(actor, tx => this.store.original(tx, actor, input.operationId, request));
    if (prior.state === "committed") return prior;
    return this.createQuote(actor, request).catch(error => this.store.tradeRejected(actor, request, error));
  }
  private async createQuote(actor: WaitActor, request: { action: "quote"; input: WaitlistQuoteInput }): Promise<WaitlistReceipt> {
    if (!actor.client) throw new ForbiddenException();
    const { input } = request;
    const { tenantId, workspaceId, actorId: customerId } = actor, { operationId, source } = input;
    const { original, candidate, observationId } = await this.store.access.run(actor, async tx => {
      const original = await this.source(tx, actor, source);
      // 历史意向仍可查看/查货并修正；只有这次新报价要求服务行能交给原报价。已提交原号此前已先核回。
      assertWaitServiceLines(original.demand);
      // 原观察只追加。先以本人、原号和观察时间定位，再核整份原件，不能通过过滤坏索引从同刻两份记录中挑一份。
      const rows = await tx.$queryRaw<{ id: string; result: WaitlistMatch; valid: boolean | null }[]>(sql`SELECT id,result,
          "locationId"=${original.demand.fulfillmentLocationId} AND places=CAST(${JSON.stringify(waitLocations(original.demand))} AS JSONB)
          AND items=CAST(${JSON.stringify(waitItems(original.demand))} AS JSONB)
          AND ${original.intentId ? sql`EXISTS (SELECT 1 FROM rental_waitlist_revisions source_revision
            WHERE source_revision."tenantId"=v."tenantId" AND source_revision."workspaceId"=v."workspaceId"
              AND source_revision."intentId"=v."intentId" AND source_revision.revision=v.revision AND ${waitActiveObservationRevision}
              AND source_revision.snapshot->>'expiresAt'=${original.expiresAt}
              AND source_revision.snapshot#>'{fields,demand}'=CAST(${JSON.stringify(original.demand)} AS JSONB))` : sql`TRUE`} AS valid
        FROM rental_waitlist_observations v
        WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "customerId"=${customerId} AND "actorId"=${customerId}
          AND source='personal' AND result->>'status'='available' AND result->>'observedAt'=${input.observedAt}
          AND (NOT (result ? 'observationScope') OR result->>'observationScope'='demand')
          AND "observedAt"=${postgresUtc(new Date(input.observedAt))} AND "demandKey"=${waitDemandKey(original.demand)}
          AND "intentId" IS NOT DISTINCT FROM ${original.intentId ?? null} AND revision IS NOT DISTINCT FROM ${original.revision ?? null}::int
          ${original.intentId ? sql`` : sql`AND result->'demand'=CAST(${JSON.stringify(original.demand)} AS JSONB)`}
          AND result->'candidates' @> CAST(${JSON.stringify([{ candidateId: input.candidateId }])} AS JSONB) LIMIT 2`);
      if (rows.length === 1 && !rows[0].valid) throw new ServiceUnavailableException("候补原清单与观察依据不一致，暂不能报价");
      const matches = rows[0]?.result.candidates.filter(c => c.candidateId === input.candidateId);
      const candidate = matches?.[0];
      if (rows.length !== 1 || matches?.length !== 1 || !candidate || candidate.observedAt !== input.observedAt
        || !(Date.parse(candidate.expiresAt) > (await waitClock(tx)).getTime())) throw conflict();
      if (!original.intentId) await assertInstantAvailable(tx, actor, rows[0].id);
      return { original, candidate, observationId: rows[0].id };
    });
    const choice = await this.confirmChoice(original, candidate);
    const preparation = await this.api.prepareQuoteForOriginalOperation(actor.client, candidate.request);
    const reference = "waitlist:" + waitKey(actor, operationId);
    let preparedQuoteId: string | undefined;
    const expectedQuoteId = await this.api.createQuoteForOriginalOperation(actor.client, candidate.request, reference, preparation, undefined,
      async (tx, save) => {
        const check = await this.store.access.enter(tx, actor);
        const active = await this.source(tx, actor, source, undefined, true);
        if (hash(active) !== hash(original)) throw conflict();
        if (!active.intentId) await assertInstantAvailable(tx, actor, observationId);
        const deadline = Math.min(Date.parse(candidate.expiresAt),Date.parse(choice.expiresAt),
          original.expiresAt ? Date.parse(original.expiresAt) : Infinity);
        if (!(deadline > (await waitClock(tx)).getTime())) throw conflict();
        const specifications = await lockWaitSpecifications(tx,this.core,actor);
        specifications(original,candidate,deadline);
        const quote = await save();
        // 与定向复核共用候选版本判定，不能漏掉新身份绑定的逐行份额。
        if (!waitlistCandidateMatchesQuote(original, candidate, quote)
          || quote.request.customerType !== "personal" || (quote.request.bookingIdentity?.bookingIdentity ?? "personal") !== "personal"
          || quote.request.bookingIdentity?.corporateCustomerId != null || quote.request.bookingIdentity?.enterpriseContractAndPayer
          || quote.membershipSnapshot && (quote.membershipSnapshot.personalCustomerId !== customerId
            || quote.membershipSnapshot.bookingIdentity !== "personal" || quote.membershipSnapshot.corporateCustomerId != null
            || quote.membershipSnapshot.enterpriseContractAndPayer !== false)
          || !quote.currency || quote.request.customerId !== customerId || !Number.isFinite(Date.parse(quote.expiresAt))
          || quote.sourceSnapshot?.actor.id !== customerId) throw conflict();
        const { id, expiresAt, currency, payableAmount, depositAmount, receivableAmount, preAuthAmount } = quote;
        const projection: WaitlistQuote = { quoteId: id, expiresAt, currency, payableAmount, depositAmount, receivableAmount, preAuthAmount };
        await this.store.command(tx, actor, operationId, request, async () => {
          await tx.$executeRaw(sql`INSERT INTO rental_waitlist_selections
            ("tenantId","workspaceId","customerId","quoteId","quoteOperationId","observationId",candidate,"intentId",revision,"createdAt")
            VALUES (${tenantId},${workspaceId},${customerId},${id},${operationId},${observationId},CAST(${JSON.stringify(candidate)} AS JSONB),
              ${original.intentId ?? null},${original.revision ?? null},${postgresUtc(new Date(quote.createdAt))})`);
          if (candidate.kind !== "original" && quote.taxRate !== undefined)
            Object.assign(projection, await waitQuoteComparison(tx, actor, projection));
          return { customerId, locations: waitLocations(active.demand),
            selectionHash: waitSelectionHash(active, observationId, candidate, id, hash(quote.request)),
            receipt: { state: "committed", action: "quote", operationId, quote: projection,
              ...(active.intentId ? { intentId: active.intentId, revision: active.revision } : {}) } };
        });
        await check();
        specifications(original,candidate,deadline);
        await assertTradeDeadline(tx, new Date(Math.min(Date.parse(candidate.expiresAt), Date.parse(choice.expiresAt), Date.parse(expiresAt),
          original.expiresAt ? Date.parse(original.expiresAt) : Infinity)));
        preparedQuoteId = id;
        return quote;
      }).then(saved => saved.id, error => {
        if (preparedQuoteId && mayHaveCommitted(error)) return preparedQuoteId;
        throw error;
      });
    return this.originalAfterCommit(actor, request, expectedQuoteId);
  }
  private async orderChoice(actor: WaitActor, input: WaitlistOrderInput) {
    return this.store.access.run(actor, async tx => {
      const [row] = await tx.$queryRaw<Array<{ candidate: WaitlistCandidate; intentId: string | null; revision: number | null;
        observationId: string; demand: unknown; demandKey: string; expiresAt: Date }>>(sql`SELECT s.candidate,s."intentId",s.revision,q."expiresAt",
          s."observationId",v.result->'demand' AS demand,v."demandKey" ${waitSelectionSource}
        WHERE s."tenantId"=${actor.tenantId} AND s."workspaceId"=${actor.workspaceId} AND s."customerId"=${actor.actorId}
          AND s."quoteId"=${input.quoteId} AND s."quoteOperationId"=${input.quoteOperationId} AND s."orderKey" IS NULL
          AND q."consumedAt" IS NULL AND q."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC')`);
      if (!row) throw conflict();
      // 当次替代沿保存的原清单复查，不能从已换型的报价行倒推硬条件。
      let source: WaitlistSearch;
      if (row.intentId && row.revision) source = { intentId: row.intentId, expectedRevision: row.revision };
      else {
        const demand = demandSchema.safeParse(row.demand);
        if (row.intentId !== null || row.revision !== null || !demand.success) throw conflict();
        await assertInstantAvailable(tx, actor, row.observationId);
        source = { demand: demand.data };
      }
      const original = await this.source(tx, actor, source);
      if (row.demandKey !== waitDemandKey(original.demand) || !(Date.parse(row.candidate.expiresAt) > (await waitClock(tx)).getTime())) throw conflict();
      assertWaitServiceLines(original.demand);
      return { original, source, candidate: row.candidate, observationId: row.observationId, quoteExpiresAt: row.expiresAt };
    });
  }
  async order(actor: WaitActor, input: WaitlistOrderInput): Promise<WaitlistReceipt> {
    if (!actor.client) throw new ForbiddenException();
    const { tenantId, workspaceId, actorId: customerId } = actor, { quoteId, quoteOperationId, operationId } = input;
    const request = { action: "order", input } as const, key = "waitlist:" + waitKey(actor, operationId);
    const previous = await this.store.access.run(actor, async tx => {
      const receipt = await this.store.original(tx, actor, operationId, request);
      if (receipt.state === "committed") return receipt;
      const selection = await this.store.original(tx, actor, quoteOperationId);
      if (selection.state === "unknown") throw new ConflictException("原报价结果待核对，不能继续建单");
      if (selection.state === "rejected" || selection.action !== "quote" || selection.quote?.quoteId !== quoteId)
        return "quote_mismatch" as const;
    });
    // 只有本人已核实的原收据能证明报价引用不匹配。沿本次建单号封存明确拒绝，
    // 原报价缺证、同号异请求和撤权仍留在上面的原核对路径，不由新操作推断。
    if (previous === "quote_mismatch") return this.store.tradeRejected(actor, request, conflict());
    if (previous) return previous;
    let target: WaitlistTarget | undefined;
    let preparedOrderId: string | undefined;
    let checked: { original: WaitlistMatchInput; candidate: WaitlistCandidate; observationId: string; expiresAt: number } | undefined;
    const submitted = await this.api.createOrder(actor.client, { quoteId }, { headers: { "idempotency-key": key } }, async () => {
      // 查货会另开库存读事务，必须在原订单取得任何锁之前结束。
      const selected = await this.orderChoice(actor, input);
      // 末件也可能在选定后、定向查货前就已被占走。先记下已核的原修订，明确拒绝落账后才复查整单。
      if ("intentId" in selected.source) target = selected.source;
      const choice = await this.confirmChoice(selected.original, selected.candidate);
      checked = { original: selected.original, candidate: selected.candidate, observationId: selected.observationId,
        expiresAt: Math.min(selected.quoteExpiresAt.getTime(), Date.parse(selected.candidate.expiresAt), Date.parse(choice.expiresAt),
          selected.original.expiresAt ? Date.parse(selected.original.expiresAt) : Infinity) };
    }, {
      begin: async (tx, binding) => {
        if (binding.tenantId !== tenantId || binding.workspaceId !== workspaceId || binding.idempotencyKey !== key
          || binding.request.quoteId !== quoteId || binding.request.customerType !== "personal" || binding.request.customerId !== customerId
          || (binding.request.bookingIdentity?.bookingIdentity ?? "personal") !== "personal"
          || binding.request.bookingIdentity?.corporateCustomerId != null || binding.request.bookingIdentity?.enterpriseContractAndPayer) throw conflict();
        const check = await this.store.access.enter(tx, actor);
        if (!checked || !(checked.expiresAt > (await waitClock(tx)).getTime())) throw conflict();
        const confirmed = checked, deadline = new Date(confirmed.expiresAt);
        const specifications = await lockWaitSpecifications(tx,this.core,actor);
        specifications(confirmed.original,confirmed.candidate,confirmed.expiresAt);
        // 已持原客户锁。同一持续意向或同一当次观察只可成交一次；未补齐的原建单也占用这次选择。
        const [selection] = await tx.$queryRaw<Selection[]>(sql`UPDATE rental_waitlist_selections s SET "orderKey"=${key},
          "orderOperationId"=${operationId},"orderRequest"=CAST(${JSON.stringify({ fingerprint: binding.requestFingerprint })} AS JSONB)
          WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "customerId"=${customerId} AND "quoteId"=${quoteId}
          AND "quoteOperationId"=${quoteOperationId} AND "orderKey" IS NULL AND "orderId" IS NULL
          AND "observationId"=${confirmed.observationId} AND candidate->>'candidateId'=${confirmed.candidate.candidateId}
          AND candidate=CAST(${JSON.stringify(confirmed.candidate)} AS JSONB)
          AND NOT EXISTS (SELECT 1 FROM rental_waitlist_selections linked WHERE linked."tenantId"=s."tenantId"
            AND linked."workspaceId"=s."workspaceId" AND linked."customerId"=s."customerId"
            AND (linked."intentId"=s."intentId" OR linked."observationId"=s."observationId")
            AND ${waitSelectionBound}) RETURNING s.*`);
        if (!selection) throw conflict();
        bindWaitConsumption(tx, key, quoteId);
        const row = selection.intentId ? await waitRow(tx, actor, selection.intentId, true) : undefined;
        if (row) {
          if (row.customerId !== customerId || hash(matchInput(row)) !== hash(confirmed.original)) throw conflict();
          requireActive(row, selection.revision!, await waitClock(tx));
        }
        return { revalidate: async () => {
          // 配置锁仍在原事务内，末次纯内容/时限复核不重开连接，也不把今天配置用于历史原单。
          specifications(confirmed.original,confirmed.candidate,confirmed.expiresAt);
          const proof = await waitOrderProof(tx, actor, customerId, operationId, request);
          if (!proof || proof.quoteId !== quoteId || proof.key !== key || proof.intentId !== selection.intentId
            || proof.revision !== selection.revision || selection.orderRequest?.fingerprint !== binding.requestFingerprint) throw conflict();
          const { orderId } = proof;
          await this.store.command(tx, actor, operationId, request, async () => {
            // 原报价消费、订单和建单收据此时已写入，选择尚未关联；与存量断点走同一补齐路径。
            await completeWaitOrderLinks(tx, actor, [{ ...proof, customerId, orderOperationId: operationId }], row ? [row] : [],
              { deadline, poolLimits: lockedPoolLimits(actor, orderId) });
            return { customerId, locations: row ? waitLocations(row.fields.demand) : [binding.request.fulfillmentLocationId],
              receipt: proof.receipt };
          });
          await check();
          await assertTradeDeadline(tx, deadline);
          preparedOrderId = orderId;
        } };
      }
    }).catch(error => {
      // 提交应答、原单缓存或履约投影可能在参加者返回后失联。只沿原号再读一次，
      // 不用事务内的编号直报成功；身份/权限、对象不可见和明确业务拒绝仍走原处理。
      if (preparedOrderId && mayHaveCommitted(error)) return this.originalAfterCommit(actor, request, preparedOrderId);
      // 末件可能在查货和原库存提交之间被占走。冲突本身不是缺货证据，不能重排或换键再下单。
      // 只对仍是同一修订的持续意向复查；当次找货不增查询分母，原号回放不再次观察。
      const original = target;
      return this.store.tradeRejected(actor, request, error, original && (async () => {
        try { await this.search(actor, original); }
        catch (failure) {
          // 已转单、修改或有更新观察时保留最新事实。失权或依赖失败仍沿原号核实已落盘的拒绝。
          if (!(failure instanceof ConflictException)) throw failure;
        }
      }));
    });
    if ("state" in submitted) return submitted;
    return this.originalAfterCommit(actor, request, submitted.order.id);
  }
}
