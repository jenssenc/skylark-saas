/** 只公布范围、原事实和缺口，不交付客户资料或经营执行许可。 */
import { arrayOf, objectOf, ref, type SchemaObject, type ContractOperation } from "./http-openapi-contract";
import { FORECAST_RUN, FORECAST_SOURCE_LIMITS, FORECAST_SOURCE_VERSION, FORECAST_VIEW, type ForecastOriginalPrice,
  type ForecastSourceInput, type ForecastWaitlistSource } from "./forecast";
import { WAITLIST_SCHEMAS } from "./http-openapi-waitlist";
import { FORECAST_ADVICE_SCHEMAS, FORECAST_ADVICE_OPERATIONS } from "./http-openapi-forecast-advice";
const text: SchemaObject = { type: "string" }, at: SchemaObject = { type: "string", format: "date-time" };
const id: SchemaObject = { ...text, pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$" };
const count: SchemaObject = { type: "integer", minimum: 0 }, amount: SchemaObject = { type: "number", minimum: 0 };
const values = (...items: string[]): SchemaObject => ({ ...text, enum: items });
const obj = (properties: Record<string, SchemaObject>, required = Object.keys(properties)) => objectOf(properties, required, false);
const nullable = (schema: SchemaObject): SchemaObject => ({ ...schema, nullable: true });
const range = { startAt: at, endAt: at };
const priceFields = { currency: text, taxRate: nullable(amount), rentalAmount: amount, payableAmount: amount, depositAmount: amount,
  preAuthAmount: amount, pricingPlanVersion: text, ruleVersion: text, calendarVersion: nullable(text), quoteCreatedAt: at, scope: values("order"),
  priceVersionId: nullable(id), priceVersion: nullable(text),
  adjustments: obj({ discountAmount: amount, couponAmount: amount, serviceAmount: amount, fulfillmentAmount: amount,
    discountPlanIds: nullable(arrayOf(id)), couponTemplate: nullable(obj({ id, version: text })) }) } satisfies Record<keyof ForecastOriginalPrice, SchemaObject>;
const price=obj(priceFields,Object.keys(priceFields).filter(key=>!["adjustments","priceVersionId","priceVersion"].includes(key)));
const waitlistFields = { intentId: id, revision: { type: "integer", minimum: 1 }, createdAt: at, revisionAt: at,
  demandIdentity: text, status: text, locationId: id, ...range, observedAt: nullable(at),
  originalMissing: arrayOf(obj({ itemGroupId: id, missingQuantity: nullable({ type: "integer", minimum: 1 }) })),
  conversion: { oneOf: [obj({ state: values("unknown", "not_observed") }), obj({ state: values("observed"), orderId: id,
    createdAt: at, cancelledAt: nullable(at), associationPending: { type: "boolean" } })] }, gaps: arrayOf(text)
} satisfies Record<keyof ForecastWaitlistSource, SchemaObject>;
const fields = {
  visibility: obj({ dataScope: values("all", "organization", "store", "own"), locationIds: nullable(arrayOf(id)) }),
  version: values(FORECAST_SOURCE_VERSION), from: at, before: at, asOf: at, capturedAt: at, tenantId: id, workspaceId: id,
  locationId: id, itemGroupIds: { ...arrayOf(id), minItems: 1, maxItems: FORECAST_SOURCE_LIMITS.itemGroups, uniqueItems: true }, timeZone: text,
  inputSha256: { ...text, pattern: "^[a-f0-9]{64}$" },
  coverage: arrayOf(obj({ source: values("orders", "prices", "waitlist", "capacity", "costs", "calendar", "external"),
    state: values("observed", "partial", "missing", "not_requested", "not_authorized", "unavailable"), rows: nullable(count),
    occurredFrom: nullable(at), occurredBefore: nullable(at), knownThrough: at, identity: text, gaps: arrayOf(text) })),
  orders: { ...arrayOf(obj({ orderId: id, quoteId: id, createdAt: at, knownAt: nullable(at), locationId: id,
    startAt: nullable(at), endAt: nullable(at), lines: arrayOf(obj({ quoteLine: { type: "integer", minimum: 1 },
      itemGroupId: nullable(id), pricingGroupId: nullable(id), quantity: { type: "integer", minimum: 1 },
      inventoryMode: nullable(text), unit: nullable(text) })), price: nullable(price), gaps: arrayOf(text),
    lifecycle: nullable(obj({ knownAt: at, status: text, cancelledAt: nullable(at), completedAt: nullable(at), actualStartAt: nullable(at) })) })), maxItems: FORECAST_SOURCE_LIMITS.orders },
  waitlist: { ...arrayOf(obj(waitlistFields,Object.keys(waitlistFields).filter(key=>key!=="conversion"))), maxItems: FORECAST_SOURCE_LIMITS.intents },
  capacity: nullable(obj({ observedAt: at, ...range, locationId: id, source: values("rental.readAvailabilityInTransaction"),
    lines: arrayOf(obj({ itemGroupId: id, inventoryMode: text, availableQuantity: count, reasons: arrayOf(text) })) })),
  costs: arrayOf(obj({ result: WAITLIST_SCHEMAS.WaitlistInsight.properties!.operating.items!, sourceVersion: text })),
  interpretation: obj({ demand: values("observed_order_bookings"), waitlist: values("separate_unfulfilled_intents"),
    price: values("original_quote_order_amounts"), capacity: values("owner_observation"), missingIsZero: { type: "boolean", enum: [false] } })
} satisfies Record<keyof ForecastSourceInput, SchemaObject>;
const reference = { runId: { ...text, format: "uuid" }, operationId: { ...text, pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$" },
  inputSha256: { ...text, pattern: "^[a-f0-9]{64}$" }, createdAt: at };
const cursor = obj({ createdAt: at, runId: reference.runId });
const receipt = obj({ ...reference, state: values("committed"), action: values("capture") });
const metric = obj({ key: text, kind: values("bookings", "requested_quantity", "quoted_rent"), itemGroupId: nullable(id),
  unit: text, currency: nullable(text), taxRate: nullable(amount) });
const observed = obj({ date: { ...text, format: "date" }, value: nullable(amount) });
const point = obj({ date: { ...text, format: "date" }, value: amount, baseline: amount, lower: nullable(amount), upper: nullable(amount),
  interval: values("empirical_absolute_residual", "unavailable"), intervalSamples: count }, ["date", "value", "baseline", "lower", "upper", "interval"]);
const fold = { origin: { ...text, format: "date" }, date: { ...text, format: "date" }, horizonDay: { type: "integer", minimum: 1, maximum: 7 } };
const estimate = { method: values("trailing_7_day_mean", "same_weekday_4_week_mean"), value: amount,
  selectionSamples: count, validationSamples: count, intervalSamples: count, lower: nullable(amount), upper: nullable(amount) };
const backtest = obj({ ...fold, actual: amount, baseline: amount, candidate: amount, assessment: obj({ ...estimate, actualKnownAt: at,
  bias: { type: "number" }, absoluteError: amount, covered: nullable({ type: "boolean" }), includedInQuality: { type: "boolean" } }) },
  [...Object.keys(fold), "actual", "baseline", "candidate"]);
const omitted = obj({ ...fold, reason: values("training_day_unverified", "target_day_unverified", "pricing_or_rule_version_changed", "original_price_version_missing"),
  estimate: obj(estimate), baseline: amount, candidate: amount }, [...Object.keys(fold), "reason"]);
const quality = { observations: count, meanAbsoluteError: nullable(amount), meanBias: nullable({ type: "number" }),
  baselineMeanAbsoluteError: nullable(amount), candidateMeanAbsoluteError: nullable(amount), empiricalCoverage: nullable({ type: "number", minimum: 0, maximum: 1 }) };
const seriesFields = { metric, state: values("forecast", "baseline", "insufficient"), validatedHorizonDays: { ...count, maximum: 7 },
  selected: values("trailing_7_day_mean", "same_weekday_4_week_mean", "none"), observed: arrayOf(observed), forecast: arrayOf(point),
  backtest: arrayOf(backtest), quality: obj({ ...quality, intervalObservations: count, intervalHits: count }, Object.keys(quality)), gaps: arrayOf(text) };
const series = obj({ ...seriesFields, backtestGaps: arrayOf(omitted) }, Object.keys(seriesFields));
export const FORECAST_SCHEMAS: Record<string, SchemaObject> = {
  ...FORECAST_ADVICE_SCHEMAS,
  ForecastSourceQuery: obj({ from: at, before: at, asOf: at, locationId: id,
    itemGroupIds: { ...arrayOf(id), minItems: 1, maxItems: FORECAST_SOURCE_LIMITS.itemGroups, uniqueItems: true },
    include: { ...arrayOf(values("waitlist", "costs")), maxItems: 2, uniqueItems: true }, capacity: obj(range) },
  ["from", "before", "locationId", "itemGroupIds"]), ForecastSourceInput: obj(fields, Object.keys(fields).filter(key => key !== "visibility")),
  ForecastCaptureInput: obj({ operationId: reference.operationId, input: ref("ForecastSourceQuery") }),
  ForecastCaptureReceipt: receipt,
  ForecastSourceRun: obj({ ...reference, version: values("rental-forecast-run-1"), algorithm: values("source-snapshot-1"), input: ref("ForecastSourceInput") }),
  ForecastEvaluationInput: obj({ operationId: reference.operationId, sourceRunId: reference.runId, horizonDays: { type: "integer", minimum: 1, maximum: 7 } }),
  ForecastEvaluation: obj({ version: values("rental-forecast-baseline-1"), sourceRunId: reference.runId, sourceInputSha256: reference.inputSha256,
    cutoff: at, timeZone: text, horizonDays: { type: "integer", minimum: 1, maximum: 7 }, maxValidatedHorizonDays: { ...count, maximum: 7 },
    parameters: obj({ granularity: values("business_day"), trainingDays: { type: "integer", enum: [28] }, baselineDays: { type: "integer", enum: [7] },
      weekdaySamples: { type: "integer", enum: [4] }, maxOrigins: { type: "integer", enum: [35] }, minOriginsPerHorizon: { type: "integer", enum: [7] },
      residualQuantile: { type: "number", enum: [0.9] }, intervalGuarantee: values("empirical_only"), samplePolicy: values("complete_known_day_2", "complete_known_day_3"),
      evaluationPolicy: values("rolling_origin_1"), pricePolicy: values("frozen_price_version_1") },
      ["granularity","trainingDays","baselineDays","weekdaySamples","maxOrigins","minOriginsPerHorizon","residualQuantile","intervalGuarantee"]),
    target: values("observed_visible_booking_creation"), series: arrayOf(series), gaps: arrayOf(text) }),
  ForecastEvaluationRun: obj({ ...reference, version: values("rental-forecast-run-1"), algorithm: values("rental-forecast-baseline-1"),
    evaluation: ref("ForecastEvaluation") }),
  ForecastEvaluationReceipt: obj({ ...reference, state: values("committed"), action: values("evaluate") }),
  ForecastRun: { oneOf: [ref("ForecastSourceRun"), ref("ForecastEvaluationRun")] },
  ForecastOriginal: { oneOf: [ref("ForecastCaptureReceipt"), ref("ForecastEvaluationReceipt"), obj({ state: values("unknown"), operationId: reference.operationId,
    retryable: { type: "boolean", enum: [false] } })] },
  ForecastRunListQuery: obj({ locationId: id, before: cursor }, ["locationId"]),
  ForecastRunPage: obj({ rows: { ...arrayOf(obj({ ...reference, asOf: at, from: at, before: at,
    algorithm: values("source-snapshot-1", "rental-forecast-baseline-1") })), maxItems: 20 }, next: nullable(cursor) })
};
export const FORECAST_OPERATIONS: ContractOperation[] = [...FORECAST_ADVICE_OPERATIONS, { operationId: "rentalForecastSources", method: "post",
  path: "/api/rental/v1/forecast/sources", tag: "RentalCore", summary: "核对获权预测来源与历史覆盖，不执行经营动作",
  permissions: [FORECAST_VIEW], requestSchema: ref("ForecastSourceQuery"), responseSchema: ref("ForecastSourceInput") },
  { operationId: "rentalForecastCapture", method: "post", path: "/api/rental/v1/forecast/runs", tag: "RentalCore",
    summary: "按原操作号固定分析输入，与收据同事务保存", permissions: [FORECAST_RUN],
    parameters: [{ name: "Idempotency-Key", in: "header", required: true, schema: reference.operationId }],
    requestSchema: ref("ForecastCaptureInput"), responseSchema: ref("ForecastCaptureReceipt") },
  { operationId: "rentalForecastRunList", method: "post", path: "/api/rental/v1/forecast/list", tag: "RentalCore",
    summary: "有界读取本人历史运行引用，详细原件另核当前读权", permissions: [FORECAST_VIEW],
    requestSchema: ref("ForecastRunListQuery"), responseSchema: ref("ForecastRunPage") },
  { operationId: "rentalForecastRun", method: "get", path: "/api/rental/v1/forecast/runs/{runId}", tag: "RentalCore",
    summary: "回读固定输入并重核当前原对象范围", permissions: [FORECAST_VIEW],
    parameters: [{ name: "runId", in: "path", required: true, schema: reference.runId }], responseSchema: ref("ForecastRun") },
  { operationId: "rentalForecastEvaluate", method: "post", path: "/api/rental/v1/forecast/evaluate", tag: "RentalCore",
    summary: "沿固定输入进行日基准与滚动回测，不重采历史或执行业务", permissions: [FORECAST_RUN],
    parameters: [{ name: "Idempotency-Key", in: "header", required: true, schema: reference.operationId }],
    requestSchema: ref("ForecastEvaluationInput"), responseSchema: ref("ForecastEvaluationReceipt") },
  { operationId: "rentalForecastOriginal", method: "get", path: "/api/rental/v1/forecast/operations/{operationId}", tag: "RentalCore",
    summary: "只查本人原分析号，不重采或重做", permissions: [FORECAST_VIEW],
    parameters: [{ name: "operationId", in: "path", required: true, schema: reference.operationId }], responseSchema: ref("ForecastOriginal") }
];
