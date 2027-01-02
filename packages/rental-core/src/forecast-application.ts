/** 获权固定输入。只在原可重复读事务取数，不改库存、报价、价格、候补或资金。 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { getRequestIdentity } from "@rental-os/platform-server/request-identity";
import { DEFAULT_BUSINESS_TIME_ZONE, isValidTimeZone } from "./business-day";
import { periodAuthority } from "./postgres-asset-accounting";
import { requestFingerprint } from "./postgres-idempotency";
import { forecastOrderSources } from "./postgres-forecast-orders";
import { forecastWaitlistSources } from "./postgres-forecast-waitlist";
import { readForecastCapacity } from "./forecast-capacity";
import { assertForecastCurrent, enterForecast, forecastAllows, forecastActor, type ForecastActor } from "./forecast-access";
import { FORECAST_RUN, FORECAST_SOURCE_VERSION, type ForecastSourceCoverage, type ForecastSourceInput, type ForecastSourceQuery,
  type ForecastCaptureInput, type ForecastCaptureReceipt, type ForecastOriginal, type ForecastRunListQuery,
  type ForecastRunPage, type ForecastRun, type ForecastEvaluationInput, type ForecastEvaluationReceipt } from "./forecast";
import { forecastCapture, forecastEvaluate, forecastList, forecastOperation, forecastQuery, readForecastInput } from "./forecast-validation";
import { ForecastRuns } from "./postgres-forecast-runs";
import { ForecastAdviceApplication } from "./forecast-advice-application";
import { lockRentalBusinessTenant } from "./postgres-business-fence";
import { WAITLIST_ANALYZE, WAITLIST_VIEW } from "./waitlist";
import { RENTAL_INDUSTRY_FEATURES, type RentalIndustryEntitlement } from "./industry-entitlements";
import type { RentalApplication } from "./application";
import type { Prisma } from "@prisma/client";
import type { PreventiveServices } from "./preventive-maintenance-access";
import type { DispatchServices } from "./transport-dispatch-access";

export type ForecastServices = Pick<RentalApplication, "database" | "primary" | "customers" | "foundation" | "preventive" | "dispatch">
  & { preventiveServices: PreventiveServices; dispatchServices: DispatchServices };
export class RentalForecastApplication {
  private readonly runs: ForecastRuns;
  readonly advice: ForecastAdviceApplication;
  constructor(readonly services: ForecastServices, readonly entitlement: RentalIndustryEntitlement<Prisma.TransactionClient>) {
    this.runs = new ForecastRuns(services);
    this.advice = new ForecastAdviceApplication(services, entitlement);
  }
  capture(value: ForecastCaptureInput): Promise<ForecastCaptureReceipt> {
    const actor = forecastActor(), request = readForecastInput(forecastCapture, value);
    if (!forecastAllows(actor, FORECAST_RUN)) throw new ForbiddenException("当前账号不可固定预测运行");
    return this.services.database.$transaction(async (tx: Prisma.TransactionClient) => {
      await enterForecast(tx, actor, request.input.locationId, this.entitlement);
      const receipt = await this.runs.capture(tx, actor, request, () => this.sourcesIn(tx, actor, request.input));
      assertForecastCurrent(actor, request.input.locationId);
      return receipt;
    }, { isolationLevel: "RepeatableRead", timeout: 20000 });
  }
  private history<T>(work: (tx: Prisma.TransactionClient, actor: ForecastActor) => Promise<T>): Promise<T> {
    const actor = forecastActor();
    return this.services.database.$transaction(async (tx: Prisma.TransactionClient) => {
      await lockRentalBusinessTenant(tx, actor.tenantId);
      const result = await work(tx, actor);
      if (forecastActor().identityHash !== actor.identityHash) throw new ForbiddenException("历史运行读取期间授权变化");
      return result;
    }, { isolationLevel: "RepeatableRead", timeout: 20000 });
  }
  detail(runId: string): Promise<ForecastRun> {
    return this.history((tx, actor) => this.runs.read(tx, actor, runId));
  }
  async original(value: string): Promise<ForecastOriginal> {
    const operationId = readForecastInput(forecastOperation, value);
    try { return await this.history((tx, actor) => this.runs.original(tx, actor, operationId)); }
    catch (error) {
      if (!(error instanceof ConflictException)) throw error;
      return { state: "unknown", operationId, retryable: false };
    }
  }
  list(value: ForecastRunListQuery): Promise<ForecastRunPage> {
    const query = readForecastInput(forecastList, value);
    return this.history(async (tx, actor) => {
      assertForecastCurrent(actor, query.locationId);
      return this.runs.list(tx, actor, query);
    });
  }
  evaluate(value: ForecastEvaluationInput): Promise<ForecastEvaluationReceipt> {
    const actor = forecastActor(), request = readForecastInput(forecastEvaluate, value);
    if (!forecastAllows(actor, FORECAST_RUN)) throw new ForbiddenException("当前账号不可创建预测评估");
    return this.services.database.$transaction(async (tx: Prisma.TransactionClient) => {
      await lockRentalBusinessTenant(tx, actor.tenantId);
      await this.entitlement(tx, actor, RENTAL_INDUSTRY_FEATURES.forecast);
      const receipt = await this.runs.evaluate(tx, actor, request);
      if (forecastActor().identityHash !== actor.identityHash) throw new ForbiddenException("评估期间授权变化");
      return receipt;
    }, { isolationLevel: "RepeatableRead", timeout: 20000 });
  }
  sources(value: ForecastSourceQuery): Promise<ForecastSourceInput> {
    const actor = forecastActor(), query = readForecastInput(forecastQuery, value);
    return this.services.database.$transaction(async (tx: Prisma.TransactionClient) => {
      await enterForecast(tx, actor, query.locationId, this.entitlement);
      const input = await this.sourcesIn(tx, actor, query);
      assertForecastCurrent(actor, query.locationId);
      return input;
    }, { isolationLevel: "RepeatableRead", timeout: 20000 });
  }
  private async optionalFeature(tx: Prisma.TransactionClient, actor: ForecastActor,
    feature: typeof RENTAL_INDUSTRY_FEATURES.waitlist | typeof RENTAL_INDUSTRY_FEATURES.assetLifecycle) {
    try { await this.entitlement(tx, actor, feature); return true; }
    catch (error) {
      // 可选来源未开通时保留其缺口。数据库与其他依赖错误继续抛出，不能交半张完整报表。
      if (!(error instanceof ForbiddenException)) throw error;
      return false;
    }
  }
  private async sourcesIn(tx: Prisma.TransactionClient, actor: ForecastActor, query: ForecastSourceQuery): Promise<ForecastSourceInput> {
    const { tenantId, workspaceId } = actor;
    assertForecastCurrent(actor, query.locationId);
    const [clock] = await tx.$queryRaw<Array<{ at: Date }>>(sql`SELECT date_trunc('milliseconds', transaction_timestamp() AT TIME ZONE 'UTC') AS at`);
    if (!clock?.at || !Number.isFinite(clock.at.getTime())) throw new BadRequestException("无法确定输入观察时点");
    const asOf = query.asOf ?? clock.at.toISOString(), cutoff = new Date(asOf);
    if (cutoff > clock.at || query.before > asOf) throw new BadRequestException("来源截止不能晚于本次数据库快照");
    const [configuration] = await tx.$queryRaw<Array<{ timeZone: string | null }>>(sql`SELECT settings#>>'{calendar,timeZone}' AS "timeZone"
      FROM rental_tenant_business_settings WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}`);
    const location = await tx.rentalFulfillmentLocation.findFirst({ where: { tenantId, workspaceId, id: query.locationId }, select: { id: true } });
    if (!location) throw new NotFoundException("当前范围未找到预测地点");
    const timeZone = configuration?.timeZone ?? DEFAULT_BUSINESS_TIME_ZONE;
    if (!configuration || !isValidTimeZone(timeZone)) throw new BadRequestException("缺少有效的经营时区配置");
    const orders = await forecastOrderSources(tx, actor, query, cutoff);
    const coverage: ForecastSourceCoverage[] = [];
    const source = (kind: ForecastSourceCoverage["source"], state: ForecastSourceCoverage["state"], rows: number | null,
      identity: string, gaps: string[] = []) => coverage.push({ source: kind, state, rows, occurredFrom: query.from,
        occurredBefore: query.before, knownThrough: asOf, identity, gaps: [...new Set(gaps)].sort() });
    source("orders", orders.some(o => o.gaps.length) ? "partial" : "observed", orders.length,
      "orderId; original quoteLine identifies requested quantities", orders.flatMap(o => o.gaps));
    const priceGaps = orders.flatMap(o => o.gaps.filter(gap => ["original_price_unverified", "original_promotion_basis_missing",
      "original_adjustments_invalid", "legacy_security_unverified", "original_price_version_missing"].includes(gap)));
    if (orders.some(o => !o.price)) priceGaps.push("original_price_missing");
    if (orders.some(o => o.price?.taxRate === null)) priceGaps.push("historical_tax_basis_missing");
    source("prices", priceGaps.length ? "partial" : "observed", orders.filter(o => o.price).length,
      "quoteId; order amounts counted once regardless of selected models", priceGaps);
    let waitlist: ForecastSourceInput["waitlist"] = [];
    if (!query.include?.includes("waitlist")) source("waitlist", "not_requested", null, "customer and normalized demand identity");
    else if (!forecastAllows(actor, WAITLIST_VIEW, WAITLIST_ANALYZE, "rental-os:member:view"))
      source("waitlist", "not_authorized", null, "customer and normalized demand identity");
    else if (!await this.optionalFeature(tx, actor, RENTAL_INDUSTRY_FEATURES.waitlist))
      source("waitlist", "unavailable", null, "customer and normalized demand identity", ["source_feature_unavailable"]);
    else {
      waitlist = await forecastWaitlistSources(tx, actor, query, cutoff, this.services.customers.customerOperations);
      source("waitlist", waitlist.some(w => w.gaps.length) ? "partial" : "observed", new Set(waitlist.map(w => w.demandIdentity)).size,
        "customer and normalized demand identity; notifications, quotes and orders add no demand", waitlist.flatMap(w => w.gaps));
    }
    let capacity: ForecastSourceInput["capacity"] = null;
    if (!query.capacity) source("capacity", "not_requested", null, "original inventory result for one target period");
    else if (!forecastAllows(actor, "rental-core:asset:view")) source("capacity", "not_authorized", null, "original inventory result for one target period");
    else if (query.asOf) source("capacity", "unavailable", null, "original inventory result for one target period", ["historical_capacity_not_recorded"]);
    else {
      capacity = await readForecastCapacity(tx, this.services, actor, query.locationId, query.itemGroupIds, query.capacity, asOf);
      source("capacity", "observed", capacity.lines.length, "owner inventory result; do not subtract reservations again");
      const entry = coverage.at(-1)!; entry.occurredFrom = query.capacity.startAt; entry.occurredBefore = query.capacity.endAt;
    }
    const costs: ForecastSourceInput["costs"] = [];
    let costAccess = true;
    if (query.include?.includes("costs")) {
      try { for (const kind of ["asset", "lot"] as const) periodAuthority(getRequestIdentity(), tenantId, workspaceId, { kind }); }
      catch (error) { if (!(error instanceof ForbiddenException)) throw error; costAccess = false; }
    }
    if (!query.include?.includes("costs")) source("costs", "not_requested", null, "original asset or lot and accounting period");
    else if (!costAccess) source("costs", "not_authorized", null, "original asset or lot and accounting period");
    else if (!await this.optionalFeature(tx, actor, RENTAL_INDUSTRY_FEATURES.assetLifecycle))
      source("costs", "unavailable", null, "original asset or lot and accounting period", ["source_feature_unavailable"]);
    else {
      for (const itemGroupId of query.itemGroupIds) {
        const original = await this.services.primary.core.operatingComparison(tx, tenantId,
          { locationId: query.locationId, itemGroupId }, { startAt: query.from, endAt: query.before, asOf }, timeZone);
        costs.push({ result: original.result, sourceVersion: original.version });
      }
      source("costs", costs.some(c => c.result.gaps.length || c.result.assets.some(a => a.gaps.length)) ? "partial" : "observed", costs.length,
        "original asset or lot and accounting period; parent and member amounts cannot be added", costs.flatMap(c => [...c.result.gaps, ...c.result.assets.flatMap(a => a.gaps)]));
    }
    source("calendar", "partial", orders.filter(o => o.price?.calendarVersion).length, "calendar version frozen in original quote", ["calendar_effect_not_estimated"]);
    source("external", "missing", null, "no licensed external data source selected", ["external_factors_not_recorded"]);
    const input: Omit<ForecastSourceInput, "inputSha256"> = { version: FORECAST_SOURCE_VERSION, from: query.from, before: query.before,
      visibility: { dataScope: actor.dataScope, locationIds: actor.locations ? [...new Set(actor.locations)].sort() : null },
      asOf, capturedAt: clock.at.toISOString(), tenantId, workspaceId, locationId: query.locationId, itemGroupIds: [...query.itemGroupIds].sort(), timeZone,
      coverage, orders, waitlist, capacity, costs, interpretation: { demand: "observed_order_bookings", waitlist: "separate_unfulfilled_intents",
        price: "original_quote_order_amounts", capacity: "owner_observation", missingIsZero: false } };
    assertForecastCurrent(actor, query.locationId);
    return { ...input, inputSha256: requestFingerprint(input) };
  }
}
