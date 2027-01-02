/** 养护操作与 Guard 同源。预览明确列出缺失的初始基线、已触发条件和仍待核的其他条件。 */
import { arrayOf, objectOf, ref, type ContractOperation, type SchemaObject } from "./http-openapi-contract";
import { ASSET_PROFILE_ID_PATTERN, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import { RENTAL_WORK_ORDER_STATUSES, RENTAL_WORK_ORDER_TYPES } from "./contracts";
import { PREVENTIVE_GAPS, PREVENTIVE_PHASES } from "./preventive-maintenance";
import { preventivePermission } from "./http-preventive-policy";

const obj = (fields: Record<string, SchemaObject>, required = Object.keys(fields)) => objectOf(fields, required, false);
const text = { type: "string" }, bool = { type: "boolean" }, id = { ...text, pattern: ASSET_PROFILE_ID_PATTERN };
const token = { ...text, pattern: "^[a-f0-9]{64}$" }, operationId = { ...text, pattern: ASSET_PROFILE_OPERATION_PATTERN };
const time = { ...text, format: "date-time" }, uuid = { ...text, format: "uuid" };
const count = { type: "integer", minimum: 0, maximum: 2147483647 }, positive = { ...count, minimum: 1 };
const number = { type: "number", minimum: 0 }, nullable = (schema: SchemaObject) => ({ ...schema, nullable: true });
const bounded = (maxLength: number) => ({ ...text, minLength: 1, maxLength, pattern: "\\S" });
const values = (...items: string[]) => ({ ...text, enum: items });
const list = (item: SchemaObject, maxItems: number, minItems = 0) => ({ ...arrayOf(item), minItems, maxItems });
const lot = obj({ kind: values("lot"), lotId: uuid, revision: positive, quantity: positive, unit: bounded(191) });
const target = { oneOf: [obj({ kind: values("category"), categoryCode: id }), obj({ kind: values("model"), itemGroupId: id }),
  obj({ kind: values("asset"), assetId: id }), lot] };
const meter = { precision: { ...count, maximum: 6 }, maxAgeDays: { ...count, maximum: 36500 } };
const condition = { oneOf: [
  obj({ kind: values("days"), every: { ...positive, maximum: 36500 }, advance: { ...count, maximum: 36500 } }),
  obj({ kind: values("months"), every: { ...positive, maximum: 1200 }, advance: { ...count, maximum: 36500 } }),
  obj({ kind: values("rentals"), every: positive, advance: count }),
  obj({ kind: values("meter"), fieldCode: id, unit: bounded(64), ...meter, every: { ...number, exclusiveMinimum: true }, advance: number })
] };
const conditions = list(condition, 16, 1);
const schedule = { oneOf: [obj({ source: values("custom"), conditions }), obj({ source: values("fleetCleaning"), version: positive }),
  obj({ source: values("fleetMaintenance"), version: positive, ...meter })] };
const source = obj({ type: values("registration", "inspection"), id, revision: positive });
const projectFields = { id, name: bounded(120), workType: values(...RENTAL_WORK_ORDER_TYPES), templateId: id, templateVersion: bounded(191),
  fieldCodes: list(id, 100, 1), schedule, mandatory: bool, treatment: bounded(1000), acceptance: bounded(1000),
  qualifications: list(bounded(120), 32), estimatedMinutes: positive, supplies: list(obj({ itemGroupId: id, unit: bounded(191), quantity: positive }), 100),
  evidence: list(bounded(120), 32) };
const project = obj({ ...projectFields,
  commercialDeferral: { ...obj({ basis: bounded(500), latestStartAt: time }),
    description: "由租户随计划核定的商业延期依据与最晚开始时刻。缺省、强制项目及批次均不可延期" },
  automaticWorkOrder: { ...bool, description: "到期后由登记作业按本项目生成普通单件工单，缺省由人员安排" } }, Object.keys(projectFields));
const plan = obj({ name: bounded(120), locationId: id, target, assigneeId: nullable(id), projects: list(project, 32, 1),
  baselines: list(obj({ targetId: id, projectId: id, source }), 32000) });
const context = { categoryCode: text, categoryVersionId: id, adoptionRevision: count, timeZone: text };
const basis = obj({ ...context, projects: arrayOf(obj({ id, templateCode: text, templateHash: token, conditions })) });
const reading = obj({ source, fieldCode: id, collectedAt: time, receivedAt: time, unit: text, value: number, quality: values("verified", "corrected") });
const baseline = nullable(obj({ source: obj({ type: values("registration", "inspection", "acceptance"), id, revision: positive }),
  at: time, readings: arrayOf(reading) }));
const phase = values(...PREVENTIVE_PHASES), gap = values(...PREVENTIVE_GAPS);
const trigger = obj({ condition, phase, gap: { ...nullable(gap), enum: [...PREVENTIVE_GAPS, null] },
  dueDate: nullable({ ...text, format: "date" }), threshold: nullable(number), current: nullable(number),
  baselineReading: nullable(reading), reading: nullable(reading) });
const subject = obj({ kind: values("asset", "lot"), id, itemGroupId: id, locationId: id, label: text, unit: text, quantity: positive });
const dueFields = { target: subject, projectId: id, cycleId: token, phase, gaps: arrayOf(gap), baseline,
  triggers: arrayOf(trigger), pendingRevision: nullable(positive), generation: positive, executionRevision: count,
  workOrderId: nullable(id), controlId: nullable(id), workStatus: nullable(text) };
const lotProgress = obj({ lotId: uuid, unit: bounded(191), quantity: positive, acceptedQuantity: count, remainingQuantity: count });
const portion = { quantity: positive, baseline, phase, gaps: arrayOf(gap), triggers: arrayOf(trigger) };
const due = obj({ ...dueFields, automaticOperationId: operationId, lotProgress,
  portions: arrayOf(obj({ ...portion, baselineWorkOrderId: nullable(id) }, Object.keys(portion))) }, Object.keys(dueFields));
const scheduleProject = { planId: uuid, revision: positive, planName: text, projectName: text, mandatory: bool,
  timeZone: text, baselineWorkOrderId: nullable(id), due };
const scheduleCursor = obj({ planOffset: count, assetId: nullable(id), anchor: token });
const heading = { planId: uuid, revision: positive, recordedAt: time, action: values("draft", "activate", "disable") };
const version = obj({ ...heading, operationId, recordedBy: id, reason: bounded(500), plan: ref("PreventivePlan"), basis });
const preview = obj({ planId: uuid, revision: count, observedAt: time, previewHash: token, basis, targetCount: count,
  missingBaselineCount: count, rows: arrayOf(due), sources: arrayOf(obj({ targetId: id, registration: baseline, latestInspection: baseline })) });
const command = { planId: uuid, expectedRevision: positive, operationId, reason: bounded(500), confirmed: { ...bool, enum: [true] } };
const receipt = { planId: uuid, operationId, action: values("draft", "activate", "disable", "scan") };
const execution = { operationId, reason: bounded(500), confirmed: command.confirmed };
const deferral = obj({ reason: bounded(500), startAt: time, plannedEndAt: nullable(time), latestStartAt: time,
  typeCode: id, typeRevision: count, releaseRequiresAcceptance: { ...bool, enum: [true] } });
const cycle = { cycleId: token, expectedRevision: count };
const pending = obj({ ...cycle, planId: uuid, planRevision: positive });
const resultFields = { ...cycle, decision: values("passed", "failed", "not_performed"), occurredAt: time,
  description: bounded(1000), inspection: nullable(obj({ id, revision: positive })),
  evidence: list(obj({ requirement: bounded(120), attachment: id }), 32) };
const result = obj({ ...resultFields, quantity: { ...positive, description: "批次通过时填写本次实际验收数量" } }, Object.keys(resultFields));
const executionRef = { operationId, action: values("arrange", "review") };
const materialFiles = { ...list(id, 32), uniqueItems: true };
const materialDetail = { cycleId: nullable(token), fileIds: materialFiles };
const part = { ...materialDetail, itemGroupId: id, unit: bounded(191), quantity: positive };
const provider = { providerId: id, providerName: bounded(200), task: bounded(500) };
const entries = [
  obj({ kind: values("consume"), ...part, ledgerEntryId: id }),
  obj({ kind: values("purchase"), ...part, acquisitionId: uuid, revision: positive, lineId: uuid }),
  obj({ kind: values("outsource"), ...materialDetail, ...provider, authorizationReference: bounded(191) }),
  obj({ kind: values("evidence"), ...materialDetail, fileIds: { ...materialFiles, minItems: 1 }, purpose: bounded(120) }),
  obj({ kind: values("void"), targetRevision: positive })
];
const materialRow = obj({ revision: positive, recordedAt: time, recordedBy: id, voidedByRevision: nullable(positive),
  state: values("verified", "source_changed", "evidence_missing", "scope_limited"), reason: nullable(bounded(500)),
  entry: { oneOf: [...entries, { type: "object", nullable: true, enum: [null] }] } });
const materialRef = { operationId, workOrderId: id };
const template = obj({ id, code: text, name: text, version: text,
  fields: arrayOf(obj({ code: id, label: text, unit: text, type: text, usageMetric: bool }, ["code", "label", "type"])) });
const defaults = obj({ version: positive, fleet: obj({ maintenance: obj({ thresholdMileage: number, thresholdMonths: number,
  advanceKm: number, advanceDays: number }), cleaning: obj({ thresholdCount: number, thresholdDays: number, advanceCount: number, advanceDays: number }) }) });

export const PREVENTIVE_SCHEMAS: Record<string, SchemaObject> = {
  PreventiveMaterialsQuery: obj({ workOrderId: id, beforeRevision: positive }, ["workOrderId"]),
  PreventiveMaterialsView: obj({ workOrderId: id, workOrderUpdatedAt: time, revision: count, rows: list(materialRow, 50),
    nextBeforeRevision: nullable(positive), cost: { oneOf: [obj({ status: values("confirmed"), workOrderId: id, revision: positive }),
      obj({ status: values("unconfirmed", "restricted") })] } }),
  PreventiveMaterialCommand: obj({ ...execution, workOrderId: id, workOrderUpdatedAt: time,
    expectedRevision: { ...count, maximum: 2147483646 }, entry: { oneOf: entries } }),
  PreventiveMaterialReceipt: { oneOf: [obj({ status: values("unknown") }),
    obj({ ...materialRef, status: values("committed"), revision: positive }),
    obj({ ...materialRef, status: values("rejected"), expectedRevision: count, message: bounded(500) })] },
  PreventiveTaskQuery: obj({ workOrderId: id, revision: positive, providerId: id }),
  PreventiveTaskProjection: obj({ ...provider, revision: positive, recordedAt: time }),
  PreventiveOptions: obj({ ...context, templates: arrayOf(template), vehicleDefaults: nullable(defaults) }),
  PreventivePlan: plan, PreventiveListInput: obj({ locationId: id, after: uuid }, ["locationId"]),
  PreventiveAssetQuery: obj({ assetId: id, locationId: id, after: uuid }, ["assetId", "locationId"]),
  PreventiveAssetSchedule: obj({ assetId: id, locationId: id, observedAt: time, nextAfter: nullable(uuid),
    rows: arrayOf(obj(scheduleProject)) }),
  PreventiveScheduleQuery: obj({ locationId: id, categoryCode: id, workType: values(...RENTAL_WORK_ORDER_TYPES),
    assigneeId: nullable(id), phase, workStatus: values(...RENTAL_WORK_ORDER_STATUSES), from: { ...text, format: "date" },
    to: { ...text, format: "date" }, after: scheduleCursor }, ["locationId"]),
  PreventiveSchedulePage: obj({ locationId: id, observedAt: time, incomplete: bool, nextAfter: nullable(scheduleCursor),
    rows: arrayOf(obj({ ...scheduleProject, categoryCode: id, workType: values(...RENTAL_WORK_ORDER_TYPES),
      assigneeId: nullable(id), assigneeSource: values("work", "plan", "restricted"), latestStartAt: nullable(time),
      control: nullable(obj({ id, status: values("active", "cancelled", "released"), startAt: time, releaseRequiresAcceptance: bool })) })) }),
  PreventiveList: obj({ rows: arrayOf(obj({ ...heading, name: text, activeRevision: nullable(positive), locationId: id })), nextAfter: nullable(uuid) }),
  PreventiveView: obj({ latest: version, active: nullable(version), preview: nullable(preview) }),
  PreventivePreviewInput: obj({ planId: uuid, expectedRevision: count, plan: ref("PreventivePlan") }),
  PreventivePreview: preview,
  PreventiveDraft: obj({ ...command, expectedRevision: count, action: values("draft"), plan: ref("PreventivePlan") }),
  PreventiveActivate: obj({ ...command, action: values("activate"), previewHash: token,
    confirmCommercialDeferral: { ...command.confirmed, description: "含商业延期政策时须由养护发布人显式核定" },
    confirmAutomaticWorkOrders: { ...command.confirmed, description: "草稿包含自动建单项目时须显式确认" } },
    [...Object.keys(command), "action", "previewHash"]),
  PreventiveDisable: obj({ ...command, action: values("disable") }),
  PreventiveScan: obj({ ...command, action: values("scan") }),
  PreventiveArrange: { oneOf: [obj({ ...execution, action: values("arrange"), assetId: id, assigneeId: nullable(id),
    cycles: list(pending, 32, 1),
    control: nullable(obj({ typeCode: id, revision: count, startAt: { ...nullable(time),
      description: "留空立即办理。未来起点须符合所有项目的已发布商业延期政策，reason 为延期理由" },
      plannedEndAt: nullable(time), emergency: bool })) }),
    obj({ ...execution, action: values("arrange"), lot, assigneeId: nullable(id), cycles: list(pending, 1, 1),
      control: { type: "object", nullable: true, enum: [null] } })] },
  PreventiveReview: obj({ ...execution, action: values("review"), workOrderId: id, submissionHash: token, results: list(result, 32, 1) }),
  PreventiveWork: obj({ workOrderId: id, status: text, controlId: nullable(id), submissionHash: nullable(token), lotProgress, deferral,
    projects: list(obj({ planId: uuid, planRevision: positive, cycleId: token, project, revision: positive, result: nullable(result),
      recordedAt: time, recordedBy: id }), 32, 1) }, ["workOrderId", "status", "controlId", "submissionHash", "projects"]),
  PreventiveExecutionReceipt: { oneOf: [obj({ status: values("unknown") }),
    obj({ ...executionRef, status: values("committed"), workOrderId: id, controlId: nullable(id), lotProgress, acceptedNow: positive, deferral,
      cycles: list(obj({ cycleId: token, revision: positive }), 32, 1) },
      [...Object.keys(executionRef), "status", "workOrderId", "controlId", "cycles"]),
    obj({ ...executionRef, status: values("rejected"), message: text })] },
  PreventiveReceipt: { oneOf: [obj({ status: values("unknown") }), obj({ ...receipt, status: values("committed"), revision: positive, opened: count }),
    obj({ ...receipt, status: values("rejected"), expectedRevision: count, message: text })] }
};

function endpoint(suffix: string, name: string, summary: string, response: string, body?: string): ContractOperation {
  const path = "/rental/v1/preventive/" + suffix, method = body ? "post" : "get";
  const permission = preventivePermission(method, path);
  if (!permission) throw new Error("养护路径未登记权限");
  return { path: "/api" + path, method, tag: "RentalCore", operationId: "rentalPreventive" + name, summary,
    responseSchema: "Preventive" + response, requestSchema: body && "Preventive" + body, permissions: [permission],
    parameters: body && response.endsWith("Receipt") ? [{ name: "Idempotency-Key", in: "header", required: true,
      schema: operationId, description: "须与原操作号一致" }] : [] };
}
export const PREVENTIVE_OPERATIONS: ContractOperation[] = [
  endpoint("materials", "Materials", "按原工单读取用料、委托、凭证与已确认成本引用", "MaterialsView", "MaterialsQuery"),
  endpoint("materials/record", "RecordMaterial", "登记或撤销原工单材料引用，人工委托另核安排权", "MaterialReceipt", "MaterialCommand"),
  endpoint("materials/operations/{operationId}", "MaterialOriginal", "按本人原号核对工单材料结果", "MaterialReceipt"),
  endpoint("materials/task", "ProviderTask", "由内部获权人员核对该服务商的指定委托任务", "TaskProjection", "TaskQuery"),
  endpoint("options/{locationId}", "Options", "读取当前地点的检查项目、营业时区与可采用参数", "Options"),
  endpoint("plans/{planId}", "Detail", "读取养护计划与生效项目的到期依据", "View"),
  endpoint("plans/{planId}/versions/{revision}", "Version", "按原修订读取养护版本", "View"),
  endpoint("operations/{operationId}", "Original", "按本人原操作号核对养护结果", "Receipt"),
  endpoint("list", "List", "按地点查询养护计划", "List", "ListInput"),
  endpoint("schedule", "Schedule", "按地点、负责人、作业和到期营业日核对养护日程及原工单管控", "SchedulePage", "ScheduleQuery"),
  endpoint("asset-schedule", "AssetSchedule", "按单件原资产查询适用的生效养护项目和到期依据", "AssetSchedule", "AssetQuery"),
  endpoint("preview", "Preview", "核对适用对象、基线和触发条件", "Preview", "PreviewInput"),
  endpoint("draft", "Draft", "保存养护计划草稿", "Receipt", "Draft"),
  endpoint("activate", "Activate", "按试算依据启用养护计划", "Receipt", "Activate"),
  endpoint("disable", "Disable", "停用养护计划并保留原工单", "Receipt", "Disable"),
  endpoint("scan", "Scan", "核对生效计划并登记到期待办", "Receipt", "Scan"),
  endpoint("arrange", "Arrange", "按到期项目安排原工单或原管控", "ExecutionReceipt", "Arrange"),
  endpoint("work/{workOrderId}", "Work", "核对原工单的养护项目和待验收提交", "Work"),
  endpoint("review", "Review", "按当前提交逐项验收或退回原工单", "ExecutionReceipt", "Review"),
  endpoint("executions/{operationId}", "ExecutionOriginal", "按原操作号核对养护安排或验收结果", "ExecutionReceipt")
];
