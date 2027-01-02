/** 异常站点的明确通知确认及本人原号回读。原通知账保存投递事实，HTTP 不接收任意号码。 */
import { arrayOf, objectOf, ref, type ContractOperation, type SchemaObject } from "./http-openapi-contract";
import { ASSET_PROFILE_ID_PATTERN, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import { DISPATCH_MANAGE, DISPATCH_VIEW } from "./transport-dispatch";
import { DISPATCH_NOTIFICATION_DELIVERY } from "./transport-dispatch-notifications";

const text: SchemaObject = { type: "string" }, id = { ...text, pattern: ASSET_PROFILE_ID_PATTERN };
const operationId = { ...text, pattern: ASSET_PROFILE_OPERATION_PATTERN }, time = { ...text, format: "date-time" };
const positive = { type: "integer", minimum: 1, maximum: 2147483647 };
const values = (...items: string[]): SchemaObject => ({ ...text, enum: items });
const obj = (fields: Record<string, SchemaObject>, required = Object.keys(fields)) => objectOf(fields, required, false);
const source = { routeId: { ...text, format: "uuid" }, revision: positive, incidentRevision: positive,
  incidentOperationId: operationId, stop: { ...positive, maximum: 100 } };
const original = obj({ id, eventCode: text, channel: values("sms"), createdAt: time,
  status: values("queued", "sent", "delivery_pending", "delivered", "failed", "delivery_failed", "delivery_uncertain") });

export const DISPATCH_NOTIFICATION_SCHEMAS: Record<string, SchemaObject> = {
  DispatchNotificationTemplate: { ...obj({ templateId: id, templateVersion: { ...text, minLength: 1, maxLength: 191 },
    name: text, title: text, body: text, variables: arrayOf(obj({ name: text, label: text, required: { type: "boolean" } })) }),
    description: "当前获权运输异常短信模板的原名称、正文和变量定义。供应商编码、配置和原订单联系资料留在服务端。" },
  DispatchNotificationSend: { ...obj({ ...source, operationId, templateId: id,
    templateVersion: { ...text, minLength: 1, maxLength: 191 },
    variables: { type: "object", additionalProperties: { ...text, maxLength: 1000 }, maxProperties: 30 },
    confirmed: { type: "boolean", enum: [true] } }),
    description: "只向当前获权原订单联系人明确确认。异常原操作、派单修订、站点和模板同事务核对后入原通知队列，发送仍由原渠道逐次复核。" },
  DispatchNotificationOriginal: obj({ operationId }),
  DispatchNotificationReference: obj({ ...source, planRevision: positive, orderId: id, notificationId: id,
    operationId, recipientScope: values("order_contact"), recordedAt: time }),
  DispatchNotificationObservation: obj({ reference: ref("DispatchNotificationReference"),
    incidentDelivery: { ...values(...DISPATCH_NOTIFICATION_DELIVERY),
      description: "queued 为已登记待派，accepted 为原渠道受理，delivered 只取原回执，unknown 只能查原号。" },
    original, reasons: arrayOf(text) }),
  DispatchNotificationReceipt: { oneOf: [obj({ status: values("unknown") }),
    obj({ status: values("queued"), operationId, observation: ref("DispatchNotificationObservation") }),
    obj({ status: values("rejected"), operationId, message: text, source: { ...obj(source),
      description: "原请求中的路线、修订、站点与异常操作。旧版可缺，拒绝不产生通知绑定。" } },
      ["status", "operationId", "message"])],
    description: "queued 表示本次确认已提交原通知队列。实际投递须核 observation，查询不新发、不改变原收件范围。" }
};
export const DISPATCH_NOTIFICATION_OPERATIONS: ContractOperation[] = [
  { method: "post", path: "/api/rental/v1/dispatch/notifications/send", tag: "RentalCore",
    operationId: "rentalDispatchNotificationSend", summary: "明确确认本次运输异常站点的原订单联系人通知，缺正式配置保留异常待办",
    permissions: [DISPATCH_VIEW, DISPATCH_MANAGE, "rental-os:order:view", "system:integration:manage"],
    requestSchema: "DispatchNotificationSend", responseSchema: "DispatchNotificationReceipt",
    parameters: [{ name: "Idempotency-Key", in: "header", required: true, schema: operationId }] },
  { method: "post", path: "/api/rental/v1/dispatch/notifications/original", tag: "RentalCore",
    operationId: "rentalDispatchNotificationOriginal", summary: "按本人原操作号核本次异常通知的来源和实际投递状态，未知不另号发送",
    permissions: [DISPATCH_VIEW, "rental-os:order:view", "system:integration:manage"],
    requestSchema: "DispatchNotificationOriginal", responseSchema: "DispatchNotificationReceipt" }
];
