/** 运输实际费用原件、审批与未归集份额的公开合同。金额不表示付款或客户应付。 */
import { arrayOf, objectOf, ref, type SchemaObject, type ContractOperation } from "./http-openapi-contract";
import { ASSET_PROFILE_ID_PATTERN, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import { ACQUISITION_COST_VIEW } from "./acquisition-cost-basis";
import { RENTAL_CURRENCY_CODES } from "./contracts";
import { DISPATCH_COST_ACTIONS, DISPATCH_CARRIER_CONTENTS_VERSION } from "./transport-dispatch-costs";
import { RENTAL_CARRIER_PARCEL_VERSION } from "./carrier-parcel-contents";

const text: SchemaObject = { type: "string" }, id = { ...text, pattern: ASSET_PROFILE_ID_PATTERN };
const uuid = { ...text, format: "uuid" }, time = { ...text, format: "date-time" };
const revision = { type: "integer", minimum: 1, maximum: 2_000_000_000 }, version = { ...revision, minimum: 0 };
const amount = { type: "number", minimum: 0, maximum: 1_000_000_000, multipleOf: 0.01 };
const hash = { ...text, pattern: "^[a-f0-9]{64}$" }, operationId = { ...text, pattern: ASSET_PROFILE_OPERATION_PATTERN };
const note = (maxLength: number): SchemaObject => ({ ...text, minLength: 1, maxLength, pattern: "\\S" });
const values = (...items: string[]): SchemaObject => ({ ...text, enum: items });
const obj = (fields: Record<string, SchemaObject>, required = Object.keys(fields)) => objectOf(fields, required, false);
const list = (items: SchemaObject, maximum: number, minimum = 0): SchemaObject => ({ ...arrayOf(items), maxItems: maximum, minItems: minimum });
const nullable = (schema: SchemaObject): SchemaObject => ({ ...schema, nullable: true });
const task: SchemaObject = { oneOf: [obj({ kind: values("route"), routeId: uuid, revision }),
  obj({ kind: values("carrier"), orderId: id, eventId: id, contentsVersion: { ...values(DISPATCH_CARRIER_CONTENTS_VERSION),
    description: "显式沿该运单的原签收检查或仓库实收核内容；省略时保留旧版待核成本依据及原摘要。" } }, ["kind", "orderId", "eventId"]),
  obj({ kind: values("transfer"), assetId: id, transferId: id, eventId: id })] };
const classification = obj({ allocations: list(obj({ classification: values("capital", "expense"), amount }), 2, 1),
  serviceFrom: time, serviceTo: time, evidence: note(1000) });
const fields = obj({ sourceKind: { ...values("carrier_bill", "driver_voucher"),
  description: "只登记对应已执行运输的原承运账单或司机费用凭证，履约费、服务费、客户押金和实付分别沿原来源核对。" },
  currency: values(...RENTAL_CURRENCY_CODES),
  lines: list(obj({ issuer: note(191), document: note(191), line: note(191), amount, includedTax: nullable(amount) }), 30, 1),
  classification, allocationMethod: values("actual_quantity_v1", "unassigned") });
const receipt = { id: uuid, operationId, action: values(...DISPATCH_COST_ACTIONS) };
const command = { id: uuid, task: ref("DispatchCostTask"), basisHash: hash, expectedRevision: version,
  operationId, reason: note(500), confirmed: { type: "boolean", enum: [true] } as SchemaObject };
const record = obj({ id: uuid, tenantId: id, workspaceId: id, revision, status: values("draft", "pending_review", "confirmed", "reversed"),
  source: ref("DispatchCostBasis"), fields: ref("DispatchCostFields"),
  shares: arrayOf(obj({ kind: values("asset", "lot"), id, itemGroupId: id, locationId: id, unit: note(191), quantity: revision,
    amount, capital: amount, expense: amount, evidenceHash: hash })),
  unassigned: obj({ amount, capital: amount, expense: amount, reasons: arrayOf(note(200)) }), createdBy: id, recordedBy: id, recordedAt: time });
export const DISPATCH_COST_SCHEMAS: Record<string, SchemaObject> = {
  DispatchCostTask: task,
  DispatchCostBasis: obj({ task, hash, locationId: id, locationIds: { ...arrayOf(id), minItems: 1 }, startedAt: time, throughAt: time,
    goods: arrayOf(obj({ key: note(1000), orderId: nullable(id), orderLineId: nullable(id), allocationId: nullable(id), itemGroupId: id,
      locationId: id, assetId: nullable(id), quantity: revision, loadedAt: time, unloadedAt: time })), gaps: arrayOf(note(200)),
    parcelContents: { ...obj({ version: values(DISPATCH_CARRIER_CONTENTS_VERSION), direction: values("outbound", "collection"),
      eventId: id, receiptId: id, inspectionId: id, inspectedAt: time, complete: { type: "boolean" } }),
      description: "只关联本运单、本方向原交接。部分实收或内容未核全保留可证数量，整份费用仍待归集；该依据不代表库存恢复。" },
    parcelManifest: { ...obj({ version: values(RENTAL_CARRIER_PARCEL_VERSION), direction: values("outbound", "collection"),
      eventId: id, receiptId: id, recordedAt: time, hash }), description: "原发运或交寄明确确认的清单，只认原成功收据。签收、仓库实收、库存恢复各自核原件。" }
    }, ["task", "hash", "locationId", "locationIds", "startedAt", "throughAt", "goods", "gaps"]),
  DispatchCostFields: fields, DispatchCostRecord: record,
  DispatchCostCommand: { oneOf: [obj({ ...command, action: values("save", "correct"), fields }),
    obj({ ...command, action: values("submit", "return_draft", "confirm", "reverse") })],
    description: "登记和送核须成本登记权，退回、确认、更正和撤销须运营端成本确认权，均另核调度、原对象和地点。" },
  DispatchCostList: obj({ locationId: id, after: uuid, task }, ["locationId"]),
  DispatchCostPage: obj({ rows: list(record, 50), nextAfter: nullable(uuid) }),
  DispatchCostOriginal: obj({ id: uuid, operationId }),
  DispatchCostView: obj({ record, historyTruncated: { type: "boolean" }, history: list(obj({ before: nullable(record), after: record,
    action: values(...DISPATCH_COST_ACTIONS), operationId, reason: note(500) }), 50) }),
  DispatchCostReceipt: { oneOf: [obj({ status: values("unknown") }), obj({ ...receipt, status: values("committed"), revision }),
    obj({ ...receipt, status: values("rejected"), expectedRevision: version, message: text })] }
};
function endpoint(suffix: string, name: string, summary: string, response: string, request?: string): ContractOperation {
  return { method: request ? "post" : "get", path: "/api/rental/v1/dispatch/costs/" + suffix,
    tag: "RentalCore", operationId: "rentalDispatchCost" + name, summary, permissions: [ACQUISITION_COST_VIEW],
    responseSchema: "DispatchCost" + response, ...(request && { requestSchema: "DispatchCost" + request }),
    ...(suffix === "commands" && { parameters: [{ name: "Idempotency-Key", in: "header", required: true, schema: operationId }] }) };
}
export const DISPATCH_COST_OPERATIONS: ContractOperation[] = [
  endpoint("basis", "Basis", "核已执行原运输、实际装载及交接区间，包裹缺内容保持待核", "Basis", "Task"),
  endpoint("list", "List", "沿全部原地点和本人范围读取实际运输费用", "Page", "List"),
  endpoint("{id}", "Detail", "读取运输费用原件与近50次审批修订", "View"),
  endpoint("original", "Original", "按本人原号核费用办理结果，未知不重做", "Receipt", "Original"),
  endpoint("commands", "Command", "登记、送核、审批、更正或撤销原运输费用，原凭证跨工单防重复", "Receipt", "Command")
];
