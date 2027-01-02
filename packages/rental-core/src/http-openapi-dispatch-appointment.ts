/** 普通配送地址及预约更正合同；准备不锁货，明确确认仍须原订单办理权与调度管理权。 */
import { arrayOf, objectOf, ref, type ContractOperation, type SchemaObject } from "./http-openapi-contract";
import { ASSET_PROFILE_ID_PATTERN, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import { RENTAL_CURRENCY_CODES } from "./contracts";
import { DISPATCH_MANAGE, DISPATCH_VIEW } from "./transport-dispatch";

const text: SchemaObject = { type: "string" }, id = { ...text, pattern: ASSET_PROFILE_ID_PATTERN };
const operationId = { ...text, pattern: ASSET_PROFILE_OPERATION_PATTERN }, time = { ...text, format: "date-time" };
const hash = { ...text, pattern: "^[a-f0-9]{64}$" }, bool = { type: "boolean" };
const note = (maxLength: number): SchemaObject => ({ ...text, minLength: 1, maxLength });
const values = (...items: string[]): SchemaObject => ({ ...text, enum: items });
const obj = (fields: Record<string, SchemaObject>, required = Object.keys(fields)) => objectOf(fields, required, false);
const amount = { type: "number", minimum: 0, multipleOf: 0.01 };
const address = { recipient: note(120), countryCode: note(8), province: note(100), city: note(100),
  district: note(100), detail: note(500), postalCode: note(20) };
const scheduled = { occurrenceId: note(640), scheduledStartAt: time, scheduledEndAt: time, serviceLocationId: id };
const original = { orderId: id, operationId };
const preview = obj({ ...original, status: values("prepared"), expectedUpdatedAt: time, previewHash: hash, expiresAt: time,
  currency: { ...text, enum: [...RENTAL_CURRENCY_CODES] }, payableAmount: amount, depositAmount: amount, preAuthAmount: amount,
  differenceAmount: { ...amount, enum: [0] },
  collectionAt: { ...time, description: "原客户明确确认的普通本地余量回收时点，仅用于未单列配送服务的已领取原单。" },
  deliveryAddressSnapshot: obj({ ...address, addressId: id, phoneMasked: text,
    latitude: { type: "number" }, longitude: { type: "number" } }, ["recipient", "phoneMasked", "countryCode", "province", "city", "detail"]),
  services: { ...arrayOf(obj({ ...scheduled, serviceId: id, name: text, quantity: { type: "integer", minimum: 1 }, changed: bool })), maxItems: 100 },
  confirmationChannel: values("admin_recorded"), inventory: values("recheck_on_confirm") },
  ["orderId", "operationId", "status", "expectedUpdatedAt", "previewHash", "expiresAt", "currency", "payableAmount", "depositAmount",
    "preAuthAmount", "differenceAmount", "services", "confirmationChannel", "inventory"]);

export const DISPATCH_APPOINTMENT_SCHEMAS: Record<string, SchemaObject> = {
  DispatchAppointmentPreparation: { ...obj({ ...original, expectedUpdatedAt: time, deliveryAddressId: id,
    collectionAt: { ...time, description: "仅重新约定无单列配送服务的普通本地余量回收时点，与地址和 services 字段互斥。原分批实收产生且未裁定入账的逾期建议须有原收据，准备与确认绑定同一依据，原审核继续保留。原租期、地址、费用、押金和逾期不变，确认后仍须正式派单。" },
    deliveryAddressDraft: obj({ ...address, phone: { ...note(40), pattern: "^\\+?[0-9][0-9\\s()-]{5,38}$" } },
      ["recipient", "phone", "province", "city", "detail"]),
    services: { ...arrayOf(obj(scheduled)), maxItems: 100,
      description: "按原发生项分别更正配送服务预约，发生项须唯一。省略的原服务保留原安排，时段仍由正式服务规则裁定。" } },
    ["orderId", "operationId", "expectedUpdatedAt"]),
    description: "原商品、租期及逐项费用不变的普通配送更正。未领取配送可更正地址和原服务；已领取余量仅可独立提交 collectionAt，核原领取、分批实收、在途、原地点服务区域与营业承接能力，按原准备和客户明确同意确认。",
    not: { anyOf: [{ required: ["deliveryAddressId", "deliveryAddressDraft"] },
      { required: ["collectionAt", "deliveryAddressId"] }, { required: ["collectionAt", "deliveryAddressDraft"] },
      { required: ["collectionAt", "services"] }] },
    anyOf: [{ required: ["deliveryAddressId"] }, { required: ["deliveryAddressDraft"] },
      { required: ["services"], properties: { services: { type: "array", minItems: 1 } } }, { required: ["collectionAt"] }] },
  DispatchAppointmentConfirmation: obj({ ...original, preparedOperationId: operationId, previewHash: hash,
    customerConfirmed: { ...bool, enum: [true] }, confirmationReference: note(191), reason: note(500) }),
  DispatchAppointmentOriginal: obj({ ...original, phase: values("prepare", "apply") }),
  DispatchAppointmentPreview: preview,
  DispatchAppointmentReceipt: { oneOf: [ref("DispatchAppointmentPreview"), obj({ ...original, status: values("committed"), changeId: id, updatedAt: time }),
    obj({ ...original, status: values("rejected"), phase: values("prepare", "apply"), message: text }), obj({ status: values("unknown") })] }
};
function endpoint(phase: "prepare" | "confirm" | "original", summary: string, request: string): ContractOperation {
  const reading = phase === "original";
  return { method: "post", path: "/api/rental/v1/dispatch/appointments/" + phase, tag: "RentalCore",
    operationId: "rentalDispatchAppointment" + (phase === "prepare" ? "Prepare" : phase === "confirm" ? "Confirm" : "Original"),
    summary, permissions: reading ? [DISPATCH_VIEW, "rental-os:order:view"]
      : [DISPATCH_MANAGE, "rental-os:order:view", "rental-os:order:operate"],
    requestSchema: "DispatchAppointment" + request, responseSchema: "DispatchAppointmentReceipt",
    ...(!reading && { parameters: [{ name: "Idempotency-Key", in: "header", required: true, schema: operationId }] }) };
}
export const DISPATCH_APPOINTMENT_OPERATIONS: ContractOperation[] = [
  endpoint("prepare", "按原商品、租期与逐项费用准备普通配送地址、服务预约或无单列服务的余量回收改约，确认时再核原件", "Preparation"),
  endpoint("confirm", "后台明确代录客户同意后确认原准备，订单版本、在途、服务区域、价格、库存及容量同事务复核", "Confirmation"),
  endpoint("original", "只按本人原操作号和原阶段核配送更正收据，未知不重做", "Original")
];
