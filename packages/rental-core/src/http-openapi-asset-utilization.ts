/** 历史覆盖沿用经营对象及实际交接的合同。观察时间来自宿主，缺口与原始异常比值分别返回。 */
import { ASSET_ACCOUNTING_EXPORT, ASSET_ACCOUNTING_VIEW } from "./asset-accounting-period";
import type { AssetTimeFilter, AssetTimeReport, AssetTimeReportRow, AssetTimeSummary } from "./asset-time-report";
import { ASSET_PROFILE_ID_PATTERN } from "./asset-operating-profile";
import { ASSET_TIME_GAPS, ASSET_TIME_KINDS, type AssetTimeFact, type AssetTimeGap, type AssetTimeSlice,
  type AssetUtilizationView } from "./asset-utilization";
import { arrayOf, objectOf, queryParam, type ContractOperation, type SchemaObject } from "./http-openapi-contract";

const complete = (fields: Record<string, SchemaObject>) => objectOf(fields, Object.keys(fields), false);
const id = { type: "string", pattern: ASSET_PROFILE_ID_PATTERN };
const lotId = { type: "string", format: "uuid" };
const instant = { type: "string", format: "date-time" };
const period = { startAt: instant, endAt: instant };
const integer = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const integral = { type: "string", pattern: "^(0|[1-9][0-9]*)$" };
const percent = { type: "number", nullable: true, minimum: 0 };
const issue = { type: "string", enum: [...ASSET_TIME_GAPS] };
const quantities = (schema: SchemaObject) => Object.fromEntries(ASSET_TIME_KINDS.map(kind => [kind, schema]));
const target = { oneOf: [
  objectOf({ kind: { type: "string", enum: ["asset"] }, assetId: id, locationId: id }, ["kind", "assetId"], false),
  complete({ kind: { type: "string", enum: ["stock"] }, itemGroupId: id, locationId: id }),
  complete({ kind: { type: "string", enum: ["lot"] }, lotId })
] };
const source = complete({ ...period, kind: { type: "string", enum: [...ASSET_TIME_KINDS] }, quantity: { ...integer, minimum: 1 },
  sourceId: id, locationId: { ...id, nullable: true } } satisfies Record<keyof AssetTimeFact, SchemaObject>);
const gap = objectOf({ ...period, reason: issue, sourceId: id } satisfies Record<keyof AssetTimeGap, SchemaObject>,
  ["startAt", "endAt", "reason"], false);
const slice = complete({ ...period, quantities: complete(quantities(integer)), idle: { ...integer, nullable: true },
  overlap: { type: "boolean" }, issues: arrayOf(issue) } satisfies Record<keyof AssetTimeSlice, SchemaObject>);

const status = { type: "string", enum: ["complete", "partial", "missing", "not_applicable", "conflict"] };
const quantityMillis = complete({ ...quantities(integral), idle: { ...integral, nullable: true } });
export const ASSET_UTILIZATION_SCHEMA = complete({
  target, unit: { type: "string" }, timeZone: { type: "string" }, window: complete({ ...period, asOf: instant }),
  status,
  utilizationPercent: { ...percent, maximum: 100 }, rawPercent: percent, coveredMillis: integer,
  quantityMillis,
  sources: arrayOf(source), gaps: arrayOf(gap), slices: arrayOf(slice)
} satisfies Record<keyof AssetUtilizationView, SchemaObject>);

const month = { type: "string", pattern: "^[1-9][0-9]{3}-(0[1-9]|1[0-2])$" };
const filter = { kind: { type: "string", enum: ["asset", "lot", "stock"] }, itemGroupId: id, locationId: id,
  fromMonth: month, throughMonth: month } satisfies Record<keyof AssetTimeFilter, SchemaObject>;
const required = ["kind", "itemGroupId", "fromMonth", "throughMonth"];
const version = { observedAt: instant, previewToken: { type: "string", pattern: "^[a-f0-9]{64}$" } };
const summary = { ...period, unit: { type: "string" }, status, quantityMillis, utilizationPercent: { ...percent, maximum: 100 },
  overlap: { type: "boolean" }, issues: arrayOf(issue) } satisfies Record<keyof AssetTimeSummary, SchemaObject>;
export const ASSET_TIME_SUMMARY_SCHEMA = complete(summary);
const page = { ...integer, minimum: 1, maximum: 100000 };
export const ASSET_TIME_REPORT_SCHEMA = complete({
  detail: { ...ASSET_UTILIZATION_SCHEMA, nullable: true },
  filter: objectOf(filter, required, false), ...period, ...version, timeZone: { type: "string" }, canExport: { type: "boolean" },
  page, pageSize: integer, total: integer, rows: arrayOf(complete({ ...summary, month, target, label: { type: "string" },
    rawPercent: percent, coveredMillis: integer } satisfies Record<keyof AssetTimeReportRow, SchemaObject>)),
  groups: arrayOf(complete({ ...summary, month: { ...month, nullable: true }, targets: integer,
    incomplete: integer } satisfies Record<keyof AssetTimeReport["groups"][number], SchemaObject>))
} satisfies Record<keyof AssetTimeReport, SchemaObject>);

const filters = Object.entries(filter).map(([name, schema]) => ({ ...queryParam(name, schema), required: required.includes(name),
  ...(name === "locationId" ? { description: "数量池必填，单件按原交接地点，批次按登记地点" } : {}) }));
const original = Object.entries(version).map(([name, schema]) => queryParam(name, schema));
export const ASSET_TIME_REPORT_OPERATIONS: ContractOperation[] = [
  { method: "get", path: "/api/rental/v1/asset-time-report", tag: "RentalCore", operationId: "assetTimeReport",
    summary: "按型号和营业月核对历史利用率，翻页带回观察时间和原版本", permissions: [ASSET_ACCOUNTING_VIEW],
    responseSchema: "AssetTimeReport", parameters: [...filters, ...original, queryParam("page", page), queryParam("pageSize", { ...page, maximum: 100 }),
      { ...queryParam("detailRow", { ...page, maximum: 100 }), description: "当前页从 1 起的明细行号，须带回原时点、版本、页码和每页条数" }] },
  { method: "get", path: "/api/rental/v1/asset-time-report/export", tag: "RentalCore", operationId: "exportAssetTimeReport",
    summary: "复核原观察范围、全部历史来源和导出权后返回所有对象月", permissions: [ASSET_ACCOUNTING_EXPORT],
    responseSchema: "AssetTimeReport", parameters: [...filters, ...original.map(field => ({ ...field, required: true }))] }
];

export const ASSET_UTILIZATION_OPERATION: ContractOperation = {
  method: "get", path: "/api/rental/v1/asset-utilization", tag: "RentalCore", operationId: "assetUtilization",
  summary: "核对单件、经营批次或地点库存的历史利用率、数量时间与原件缺口，另核资产、订单和地点范围",
  permissions: [ASSET_ACCOUNTING_VIEW], responseSchema: "AssetUtilizationView",
  parameters: [
    { ...queryParam("kind", { type: "string", enum: ["asset", "stock", "lot"] }), required: true },
    { ...queryParam("assetId", id), description: "仅单件必填" },
    { ...queryParam("itemGroupId", id), description: "仅地点数量库存必填" },
    { ...queryParam("locationId", id), description: "地点数量库存必填，单件可按历史地点筛选，批次由原件确定" },
    { ...queryParam("lotId", lotId), description: "仅经营批次必填" },
    { ...queryParam("startAt", instant), required: true, description: "含起点，须带时区" },
    { ...queryParam("endAt", instant), required: true, description: "不含终点，须带时区且不得晚于观察时点" }
  ]
};
