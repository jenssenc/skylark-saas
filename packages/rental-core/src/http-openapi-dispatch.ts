/** 运输来源、核定人员与运力沿原 Guard 路径生成接口。原服务发生项和原运单各自保留身份。 */
import { arrayOf, clientOperation, objectOf, ref, type ContractOperation, type SchemaObject } from "./http-openapi-contract";
import { ASSET_PROFILE_ID_PATTERN, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import { RENTAL_CARRIER_PARCEL_LIMIT } from "./carrier-parcel-contents";
import { dispatchPermission } from "./http-dispatch-policy";
import { DISPATCH_EXTERNAL_SCHEMAS, dispatchExternalCapability } from "./http-openapi-dispatch-external";
import { DISPATCH_RELIEF_SCHEMAS } from "./http-openapi-dispatch-relief";
import { DISPATCH_COST_OPERATIONS, DISPATCH_COST_SCHEMAS } from "./http-openapi-dispatch-costs";
import { DISPATCH_APPOINTMENT_OPERATIONS, DISPATCH_APPOINTMENT_SCHEMAS } from "./http-openapi-dispatch-appointment";
import { DISPATCH_NOTIFICATION_OPERATIONS, DISPATCH_NOTIFICATION_SCHEMAS } from "./http-openapi-dispatch-notifications";
import { DISPATCH_NOTIFICATION_DELIVERY } from "./transport-dispatch-notifications";
import { DISPATCH_FOLLOW_UP_STATES } from "./transport-dispatch-follow-up";
import { DISPATCH_EXCEPTIONS, DISPATCH_PENDING_PAGE, DISPATCH_STATES, dispatchCommand } from "./transport-dispatch";

const obj = (fields: Record<string, SchemaObject>, required = Object.keys(fields)) => objectOf(fields, required, false);
const text = { type: "string" }, bool = { type: "boolean" }, id = { ...text, pattern: ASSET_PROFILE_ID_PATTERN };
const operationId = { ...text, pattern: ASSET_PROFILE_OPERATION_PATTERN }, time = { ...text, format: "date-time" };
const hash = { ...text, pattern: "^[a-f0-9]{64}$" };
const number = { type: "integer", minimum: 0, maximum: 2147483647 }, positive = { ...number, minimum: 1 };
const bounded = (maxLength: number) => ({ ...text, minLength: 1, maxLength, pattern: "\\S" });
const values = (...items: string[]) => ({ ...text, enum: items });
const nullable = (schema: SchemaObject) => ({ ...schema, nullable: true });
const list = (item: SchemaObject, maxItems: number, minItems = 0) => ({ ...arrayOf(item), minItems, maxItems });
const direction = values("outbound", "collection"), kind = values("driver", "capacity");
const local = obj({ kind: values("local"), orderId: id, direction, occurrenceId: nullable(bounded(640)) });
const pendingCursor = obj({ appointmentAt: time, orderId: id });
const source = { oneOf: [local, obj({ kind: values("carrier"), orderId: id }), obj({ kind: values("transfer"), assetId: id, transferId: id })] };
const item = { allocationId: id, orderLineId: id, itemGroupId: id, assetId: nullable(id), quantity: positive };
const check = obj({ allocationId: id, quantity: positive });
const origin = { source: ref("DispatchSource"), sourceHash: hash, locationIds: arrayOf(id), status: text,
  windowStart: nullable(time), windowEnd: nullable(time), gaps: arrayOf(text),
  items: arrayOf(obj(item)),
  events: arrayOf(obj({ id, type: text, occurredAt: time,
    verified: { ...bool, description: "本事件及其前序原件已核实。后续缺证时整单仍为待核，库存恢复沿原验收。" } })),
  occurrences: arrayOf(obj({ occurrenceId: text, serviceId: id, name: text, quantity: positive, executionStatus: text,
    origin: values("order", "extension", "exchange"), extensionId: id, extensionSequence: positive, exchangeId: id,
    executedQuantity: { ...number, description: "按原履约段核实的服务份数，实物数量另见原分配。缺证省略。" },
    startAt: time, endAt: time, locationId: id },
    ["occurrenceId", "serviceId", "name", "quantity", "executionStatus", "startAt", "endAt", "locationId"])) };
const limits = obj({ pieces: positive, grams: positive, cubicCentimeters: positive });
const area = obj({ province: bounded(80), city: bounded(80), district: bounded(80),
  locationId: { ...id, description: "指定时仅核定该履约据点，省市区沿本次核定依据。省略时适用于客户地址。" } }, ["province", "city"]);
const common = { id, name: bounded(120), locationId: id, enabled: bool, authorityRef: bounded(191),
  shifts: list(obj({ startAt: time, endAt: time }), 366, 1), categories: list(id, 64, 1), areas: list(area, 100, 1) };
const resource = { oneOf: [
  obj({ ...common, kind: values("driver"), qualifications: list(obj({ code: bounded(120), reference: bounded(191),
    validFrom: time, validUntil: time }), 32, 1) }),
  obj({ ...common, kind: values("capacity"), limits, handling: list(bounded(120), 32),
    position: obj({ locationId: id, observedAt: time, evidenceRef: bounded(191) }) })
] };
const actions = dispatchCommand.options.map(option => option.shape.action.value);
const receipt = { operationId, action: values(...actions) };
const routeId = { ...text, format: "uuid" }, state = values(...DISPATCH_STATES);
const command = { operationId, expectedRevision: number, confirmed: { ...bool, enum: [true] }, reason: bounded(500) };
const event = { ...command, expectedRevision: positive, routeId, occurredAt: time };
const routeFields = { routeId, revision: positive, state, stop: positive, recordedAt: time };
const routeActions = actions.filter(action => action !== "resource");
const stop = obj({ source: local, sourceHash: hash, arrivalAt: time, travelMinutes: positive, handlingMinutes: positive,
  goods: list(check, 1000, 1), load: limits, loadReference: bounded(191),
  siteConditions: bounded(500), requiredQualifications: list(bounded(120), 32, 1), requiredHandling: list(bounded(120), 32) });
const legLoad = obj({ pieces: number, grams: number, cubicCentimeters: number });
const warehouse = { ...event, action: values("warehouse"), reference: { ...bounded(191), description: "回仓依据，单笔回收可直接填原归还操作号" } };
const returns = list(obj({ stop: positive, reference: bounded(191) }), 100);
const incident = { kind: values(...DISPATCH_EXCEPTIONS), reference: bounded(191), custody: bounded(500), contactAttempt: nullable(bounded(500)) };
const extraEvidence = { positionReference: bounded(191), affected: list(check, 1000, 1) };
const routeIncident = obj({ ...incident, ...extraEvidence, revision: positive,
  stockSourceDocumentNo: { ...bounded(100), description: "获权调度人可核的未交付数量件原库存来源单号，关联该异常的原修订" }
}, Object.keys(incident));
const returnLoad = { reference: bounded(191), goods: { ...list(check, 1000),
  description: "逐项填写实际退回数量。已报缺件或丢失的数量单独沿原异常核对，受损实物计入清单。" } };
const routeDetail = { ...routeFields, planRevision: positive, occurredAt: time, plan: ref("DispatchPlan"),
  preview: ref("DispatchPreview"), originReceipts: arrayOf(text), action: values(...routeActions) };
const followUpState = values(...DISPATCH_FOLLOW_UP_STATES);
export const DISPATCH_SCHEMAS: Record<string, SchemaObject> = {
  ...DISPATCH_EXTERNAL_SCHEMAS,
  ...DISPATCH_RELIEF_SCHEMAS,
  ...DISPATCH_COST_SCHEMAS,
  ...DISPATCH_APPOINTMENT_SCHEMAS,
  ...DISPATCH_NOTIFICATION_SCHEMAS,
  DispatchPersonalAppointment: obj({ state: values("available", "unverified"), selection: values("current", "original"),
    changeId: nullable(id), changedAt: nullable(time), addressChanged: nullable(bool),
    collectionAt: { ...time, description: "已核客户同意的无单列服务回收时点，无路线也独立可读；原租期和费用沿原订单。" },
    windows: arrayOf(obj({ occurrenceId: text, serviceId: id, name: text, quantity: positive,
      scheduledStartAt: time, scheduledEndAt: time })), reasons: arrayOf(text) },
    ["state", "selection", "changeId", "changedAt", "addressChanged", "windows", "reasons"]),
  DispatchPersonalCarrier: obj({ billingStage: values("not_recorded", "awaiting_signature", "started", "stopped", "unverified"),
    dispatchedAt: nullable(time), signedAt: nullable(time), dueAt: nullable(time), handedOffAt: nullable(time),
    warehouseReceivedAt: nullable(time) }),
  DispatchPersonalProgress: obj({ orderId: id, stops: list(obj({ direction,
    plannedAt: { ...time, description: "本站已确认安排的计划到场时点。接管后采用该次安排，已办站保留当次交接依据；无接管原件沿初始派单。" },
    previousPlanOnly: { ...bool, description: "仅在 follow_up 且本方向仍待履约、无有效派车时为真，plannedAt 属于上次安排。缺省时不推断是否需要重排。" },
    status: values("scheduled", "travelling", "arrived", "in_transit", "completed", "follow_up") },
    ["direction", "plannedAt", "status"]), 2),
    carrier: { ...ref("DispatchPersonalCarrier"),
      description: "本人承运原单的已核时点。签收起租，退回揽收止租，仓库验收另列。缺省或 unverified 时不从空站点推断进度。" },
    appointment: { ...ref("DispatchPersonalAppointment"),
      description: "本人原预约和已生效更正独立于排车读取。original 为所选更正的当时原件，运输 stops 始终按方向投影当前安排或最近结果。" }
  }, ["orderId", "stops"]),
  DispatchCapabilities: obj({ locationId: id, observedAt: time,
    carrier: dispatchExternalCapability("original_shipments"), routing: dispatchExternalCapability("manual_schedule") }),
  DispatchSource: source,
  DispatchPendingList: obj({ locationId: id, direction, after: pendingCursor, pageSize: { ...positive, ...DISPATCH_PENDING_PAGE } },
    ["locationId", "direction"]),
  DispatchPendingPage: obj({ rows: list(obj({ source: local, orderNo: text, appointmentAt: time, mode: values("delivery", "onsite_delivery") }),
    DISPATCH_PENDING_PAGE.maximum),
    nextAfter: nullable(pendingCursor) }),
  DispatchList: obj({ locationId: id, orderId: id, driverId: id, capacityId: id, after: routeId, state,
    activeOnly: { ...bool, description: "只查当前已派和执行中的路线，含未交回的异常及退回任务。" } }, ["locationId"]),
  DispatchPage: obj({ rows: list(obj({ ...routeFields, planRevision: positive, driverId: id, driverRevision: positive,
    capacityId: id, capacityRevision: positive, plannedStartAt: time,
    plannedEndAt: { ...time, description: "计划卸货结束时间，实际占用沿原交接及回仓核对。" },
    responsibilityStartAt: time, offeredDriverId: id }, [...Object.keys(routeFields), "planRevision", "driverId", "driverRevision",
      "capacityId", "capacityRevision", "plannedStartAt", "plannedEndAt"]), 50), nextAfter: nullable(routeId) }),
  DispatchRouteKey: obj({ routeId, revision: { ...positive,
    description: "调度员按管理范围核对历史修订，司机仅可查看当前获派计划内的修订。" } }, ["routeId"]),
  DispatchFollowUpQuery: obj({ routeId, revision: positive, incidentRevision: { ...positive,
    description: "同一派单内明确的原异常修订，后续救援或返仓不能替换该原件。" },
    stop: { ...positive, maximum: 100 }, notificationId: { ...id,
      description: "可选的已持有原通知号，只核同一原订单，草稿沿原独立权限入口。" } },
    ["routeId", "incidentRevision", "stop"]),
  DispatchFollowUpInspection: obj({ inspectionId: id, revision: positive, stage: values("pickup", "return"), locationId: id,
    role: { ...values("baseline", "handover"), description: "baseline 早于异常或同刻，不能代替本次异常的事后检查。" },
    items: list(obj({ sourceAllocationId: id, allocationId: id, itemGroupId: id, assetId: nullable(id), quantity: positive }), 1000) }),
  DispatchFollowUpView: obj({ routeId, revision: positive, planRevision: positive, state, observedAt: time,
    incident: obj({ ...incident, ...extraEvidence, revision: positive, operationId, occurredAt: time, stop: positive },
      [...Object.keys(incident), "revision", "operationId", "occurredAt", "stop"]),
    stop: { ...positive, maximum: 100 }, source: local, locationId: id, items: list(obj({ ...item, sourceQuantity: positive }), 1000),
    inspection: obj({ state: { ...followUpState, description: "仅核到异常前或同刻的原基线时保留 pending，事后检查沿原订单核对。" }, canRecord: { ...bool,
      description: "仅代表当前原订单检查动作权限，实际办理阶段与资格仍由原订单逐次核定。" },
      references: list(ref("DispatchFollowUpInspection"), 1), reasons: arrayOf(text) }),
    claims: obj({ state: followUpState, sourceVersion: nullable(hash),
      references: arrayOf(obj({ inspectionId: id, exceptionIndex: number, allocationId: id, quantity: positive,
        caseId: nullable(id), caseRevision: nullable(positive), caseState: nullable(values("open", "closed")), canRegister: bool })),
      reasons: arrayOf(text) }),
    notifications: obj({ scope: values("order"), state: followUpState, canRead: bool, canSend: { ...bool,
      description: "仅在本次当前路线、异常站点、通知范围、联系依据、启用政策、正式渠道及有效模板可核且无原绑定时为真。正式发送仍重新裁定。" },
      incidentDelivery: { ...values(...DISPATCH_NOTIFICATION_DELIVERY), description: "只沿本次异常、派单修订、站点及原单的正式关联投影。历史同单通知继续 unverified，送达只核原渠道回执。" },
      reference: ref("DispatchNotificationReference"),
      templates: { ...arrayOf(ref("DispatchNotificationTemplate")),
        description: "发送准备通过时提供当前模板的填写资料。历史路线、指定通知号或已有绑定沿原号只读。旧版缺字段按原通知回读。" },
      original: nullable(obj({ id, eventCode: text, channel: values("sms", "app_push", "wechat", "email"),
        status: values("queued", "sent", "delivery_pending", "delivered", "delivery_failed", "failed", "delivery_uncertain", "simulated", "simulation_failed"),
        createdAt: time })), reasons: arrayOf(text) },
      ["scope", "state", "canRead", "canSend", "incidentDelivery", "original", "reasons"]) }),
  DispatchAssessment: obj({ expectedRevision: number, plan: ref("DispatchPlan") }),
  DispatchAssignment: obj({ ...command, action: values("assign"), plan: ref("DispatchPlan"), planHash: hash }),
  DispatchDecision: obj({ ...event, action: values("accept", "decline") }),
  DispatchExecution: { oneOf: [
    obj({ ...event, action: values("depart"), loaded: list(check, 1000) }),
    obj({ ...event, action: values("arrive"), stop: positive }),
    obj({ ...event, action: values("handover"), stop: positive, goods: list(check, 1000, 1), reference: { ...bounded(191),
      description: "送出填原领取或检查操作号，回收填本人按本次 operationId 上传的原订单归还签字文件编号" } }),
    obj({ ...warehouse, returns }, Object.keys(warehouse)),
    obj({ ...event, action: values("incident"), ...incident, ...extraEvidence }, [...Object.keys(event), "action", ...Object.keys(incident)]),
    obj({ ...event, action: values("backhaul"), ...returnLoad })
  ] },
  DispatchIntake: obj({ ...event, action: values("receive_return"), ...returnLoad, returns,
    stockDispositions: { ...list(obj({ allocationId: id, quantity: positive, action: values("loss", "repair"),
      reference: bounded(191) }), 1000, 1), description: "有库存管理权的独立收货人逐原异常分配核对实际份额。loss 用于未交付数量件或耗材的已证损失，repair 仅用于实际退回的损坏数量件并沿原处置和工单隔离。耗材不进入维修。与路线同事务入原库存账，保留客户原预占；省略沿旧原件核对。" }
  }, [...Object.keys(event), "action", ...Object.keys(returnLoad), "returns"]),
  DispatchCancellation: obj({ ...event, action: values("cancel") }),
  DispatchPlan: obj({ routeId, locationId: id, driverId: id, driverRevision: positive, capacityId: id, capacityRevision: positive,
    startsAt: time, loadingMinutes: positive, stops: list(stop, 100, 1), returnMinutes: positive, unloadingMinutes: positive,
    manualTravelBasis: bounded(500), manualTravelConfirmed: { ...bool, enum: [true] } }),
  DispatchPreview: obj({ planHash: hash, timeZone: text, startsAt: time, endsAt: time, peak: legLoad,
    travelSource: { ...values("manual"), description: "本次试排的行驶缓冲沿明确的人工核定，历史缺项按原修订回读" },
    legs: list(obj({ fromStop: number, departAt: time, earliestArrivalAt: time, load: legLoad }), 101, 2),
    manifest: list(obj({ orderId: id, orderStatus: text, appointmentHash: hash, collectionHash: hash, windowStart: time, windowEnd: time,
      items: list(obj({ ...item, sourceQuantity: positive }), 1000, 1) },
      ["orderId", "orderStatus", "appointmentHash", "windowStart", "windowEnd", "items"]), 100, 1)
  }, ["planHash", "timeZone", "startsAt", "endsAt", "peak", "legs"]),
  DispatchRouteDetail: obj({ ...routeDetail, reason: bounded(500),
    incident: { ...routeIncident, description: "供获权调度人和现责任司机核对当前异常，救援取消或拒绝后仍沿原异常修订回读。" },
    returnIncident: { ...routeIncident, description: "同趟退回起因的原异常及修订，返仓登记和随后故障分别保留原件。沿当前路线读权返回。" },
    returnLoad: { ...obj(returnLoad), description: "同趟原返仓登记清单，退回途中故障或救援后仍保留原凭证和逐项数量。" },
    execution: ref("DispatchReliefExecution"), relief: ref("DispatchReliefOffer") }, Object.keys(routeDetail)),
  DispatchOrigin: obj({ ...origin,
    scheduling: { ...ref("DispatchOriginScheduling"), description: "本地来源点查的当前方向安排。原来源摘要与历史收据沿原依据回读。" },
    local: obj({ locationId: id, mode: text, categoryCode: id, appointmentAt: time, hasDestination: bool,
      destinationKind: values("customer_address", "tenant_location") }, ["locationId", "mode", "categoryCode", "appointmentAt", "hasDestination"]),
    transfer: obj({ assetId: id, itemGroupId: id, fromLocationId: id, toLocationId: id, revision: positive }),
    carrier: obj({ orderStatus: text, parcels: arrayOf(obj({ direction, carrierName: text, trackingNumber: text, eventIds: arrayOf(id),
      contents: { ...obj({ eventId: id, items: list(obj({ allocationId: id, itemGroupId: id, assetId: nullable(id),
        quantity: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } }), RENTAL_CARRIER_PARCEL_LIMIT, 1) }),
        description: "获权点查中已核发运或交寄收据的原包裹。缺失时待核，不能视作空包裹。" }
    }, ["direction", "carrierName", "trackingNumber", "eventIds"])) })
  }, Object.keys(origin)),
  DispatchSchedulingCheck: obj({ status: { ...values("review_required", "blocked", "unverified"),
    description: "review_required 须沿原对象正式准备或核定，blocked 为当前限制，unverified 为依据待核。" }, reasons: arrayOf(text) }),
  DispatchOriginScheduling: obj({ observedAt: time, occupancy: { ...values("clear", "occupied", "unverified"),
    description: "同一原单当前方向在本次观察中的有效安排。clear 时仍须核原单、库存、人车、服务及容量。" },
    newAssignment: ref("DispatchSchedulingCheck"), appointmentChange: ref("DispatchSchedulingCheck"),
    currentRoute: { ...obj({ routeId: id, revision: positive, planRevision: positive, stop: positive,
      state: values(...DISPATCH_STATES), reassignment: values("review_required", "not_supported") }),
      description: "完整路线及全部原单均在当前读权内时返回，仅含本站引用。改派仍须沿该路线及当前修订核定。" }
  }, ["observedAt", "occupancy", "newAssignment", "appointmentChange"]),
  DispatchResource: resource,
  DispatchResourceList: obj({ kind, locationId: id, after: id }, ["kind", "locationId"]),
  DispatchResourcePage: obj({ rows: list(obj({ id, name: text, enabled: bool, revision: positive, recordedAt: time }), 50), nextAfter: nullable(id) }),
  DispatchResourceKey: obj({ kind, id, revision: positive }, ["kind", "id"]),
  DispatchResourceVersion: obj({ resource: ref("DispatchResource"), revision: positive, recordedBy: id, recordedAt: time, operationId, reason: bounded(500) }),
  DispatchResourceCommand: obj({ ...command, action: values("resource"), resource: ref("DispatchResource") }),
  DispatchReceipt: { oneOf: [obj({ status: values("unknown") }),
    obj({ ...receipt, status: values("committed"), id, revision: positive }), obj({ ...receipt, status: values("rejected"), message: text })] }
};

function endpoint(suffix: string, name: string, summary: string, response: string, body?: string): ContractOperation {
  const path = "/rental/v1/dispatch/" + suffix, method = body ? "post" : "get";
  const permission = dispatchPermission(method, path);
  if (!permission) throw new Error("调度路径未登记权限");
  return { path: "/api" + path, method, tag: "RentalCore", operationId: "rentalDispatch" + name, summary,
    responseSchema: "Dispatch" + response, requestSchema: body && "Dispatch" + body, permissions: [permission],
    parameters: body && response === "Receipt" ? [{ name: "Idempotency-Key", in: "header", required: true,
      schema: operationId, description: "须与原操作号一致" }] : [] };
}
export const DISPATCH_OPERATIONS: ContractOperation[] = [
  ...DISPATCH_COST_OPERATIONS,
  ...DISPATCH_APPOINTMENT_OPERATIONS,
  ...DISPATCH_NOTIFICATION_OPERATIONS,
  endpoint("relief/preview", "ReliefPreview", "沿原故障和在途清单核定救援人车、原剩余站序或退回安排", "ReliefPreview", "ReliefAssessment"),
  endpoint("relief/assign", "AssignRelief", "按试排原依据安排救援，实物接管另由接收人确认", "Receipt", "ReliefAssignment"),
  endpoint("relief/accept", "AcceptRelief", "接收人核对原位置、在途物品和原安排后确认实际责任交接", "Receipt", "ReliefAcceptance"),
  endpoint("relief/cancel", "CancelRelief", "撤回尚未实物接管的原救援安排，原路线和在途责任继续核对", "Receipt", "ReliefCancellation"),
  endpoint("relief/decline", "DeclineRelief", "本次接收人拒绝原救援安排，保留原责任和待办", "Receipt", "ReliefDecline"),
  clientOperation("get", "/api/client/v1/orders/{orderId}/dispatch", "getClientDispatchProgress",
    "读取本人配送预约、更正和自营进度，或本单承运签收、计租、交寄和仓库实收时点", {
      responseSchema: "DispatchPersonalProgress", parameters: [{ name: "appointmentChangeId", in: "query", schema: id,
        description: "可选的本人原订单已生效更正号。指定时 appointment 回读当时原件，stops 保留当前运输进度。" }] }),
  endpoint("capabilities/{locationId}", "Capabilities", "读取获权地点实际承运、地图参加者状态及原人工办理方式", "Capabilities"),
  endpoint("carrier/query", "CarrierQuery", "查询获权原单已登记的唯一外部运输单，未知沿原号核对", "CarrierQueryResult", "CarrierQuery"),
  endpoint("carrier/callbacks/original", "CarrierCallbackOriginal", "按获权原订单及原回执号或供应方事件号核承运观察原件，未见记录保持未知", "CarrierCallbackResult", "CarrierCallbackLookup"),
  endpoint("routing/query", "RoutingQuery", "核对原路线当版坐标来源、地图估计及采样质量，人工排程沿原核定", "RoutingQueryResult", "RoutingQuery"),
  endpoint("pending", "Pending", "按地点和方向翻阅待派原单，时点沿原约定，具体发生项与可派条件另核", "PendingPage", "PendingList"),
  endpoint("origin", "Origin", "按原订单、服务发生项、承运里程碑或调拨单核对交接依据", "Origin", "Source"),
  endpoint("preview", "Preview", "按原单、已核人车与人工缓冲试排逐段载荷及时间", "Preview", "Assessment"),
  endpoint("assign", "Assign", "按本次试排与当版原单派单或改派", "Receipt", "Assignment"),
  endpoint("decide", "Decide", "本人接单或说明拒单原因", "Receipt", "Decision"),
  endpoint("execute", "Execute", "按站核对装载、到场、原交付、实际回收、异常及退回", "Receipt", "Execution"),
  endpoint("receive-return", "ReceiveReturn", "有调度及原归还权限的收货人核清中止运输退回的实物与回收收据", "Receipt", "Intake"),
  endpoint("cancel", "Cancel", "取消尚未出发的原排程", "Receipt", "Cancellation"),
  endpoint("routes", "Routes", "按地点、原单、人员或运力查询获权路线与当前分配", "Page", "List"),
  endpoint("route", "Route", "核对当前或指定修订的站序、原交接及载荷", "RouteDetail", "RouteKey"),
  endpoint("follow-up", "FollowUp", "按原异常和原站核交接检查、普通案件及原订单通知入口；缺证保留待办，读取不执行办理", "FollowUpView", "FollowUpQuery"),
  endpoint("resources", "Resources", "按授权地点翻阅核定人员或运力的当前修订", "ResourcePage", "ResourceList"),
  endpoint("resource", "Resource", "核对人员资质、班次或运力原修订", "ResourceVersion", "ResourceKey"),
  endpoint("resources/record", "RecordResource", "核定或停用人员及运力排班", "Receipt", "ResourceCommand"),
  endpoint("operations/{operationId}", "Original", "只按当前经办人和原操作号核结果", "Receipt")
];
