/** 配送、承运、调拨分别引用原发生项。人工路线只组织自营任务，不能据此签收、计费或释放实物。 */
import { z } from "zod";
import { assetProfileId as id, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import type { RentalOrderServiceOccurrence } from "./contracts";
import type { DispatchExternalAvailability } from "./transport-dispatch-external";
import { dispatchReliefAssignment, dispatchReliefAcceptance, dispatchReliefCancellation, dispatchReliefDecline,
  type DispatchReliefExecution, type DispatchReliefPreview } from "./transport-dispatch-relief";
export * from "./transport-dispatch-external";
export * from "./transport-dispatch-relief";
export * from "./transport-dispatch-follow-up";

export const DISPATCH_VIEW = "rental-core:dispatch:view";
export const DISPATCH_RESOURCE = "rental-core:dispatch:resource";
// 原调度管理已映射到 rental:dispatch:manage，沿用已发布角色码。
export const DISPATCH_MANAGE = "rental-os:dispatch:manage";
export const DISPATCH_EXECUTE = "rental-core:dispatch:execute";
export const dispatchOperation = z.string().regex(new RegExp(ASSET_PROFILE_OPERATION_PATTERN));
const text = (max: number) => z.string().trim().min(1).max(max);
const time = z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)));
const revision = z.number().int().min(0).max(2147483647);
const positive = revision.min(1);
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const direction = z.enum(["outbound", "collection"]);
export const dispatchSource = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("local"), orderId: id, direction, occurrenceId: text(640).nullable() }).strict(),
  z.object({ kind: z.literal("carrier"), orderId: id }).strict(),
  z.object({ kind: z.literal("transfer"), assetId: id, transferId: id }).strict()
]);
export type DispatchSource = z.infer<typeof dispatchSource>;
export type DispatchLocal = Extract<DispatchSource, { kind: "local" }>;
/** 承运与地图分别按当前宿主参加者和租户政策观察，原人工办理入口随能力保留。 */
export interface DispatchCapabilities {
  locationId: string; observedAt: string;
  carrier: DispatchExternalAvailability & { fallback: "original_shipments" };
  routing: DispatchExternalAvailability & { fallback: "manual_schedule" };
}
const pendingCursor = z.object({ appointmentAt: time, orderId: id }).strict();
export const DISPATCH_PENDING_PAGE = { default: 20, maximum: 100 } as const;
export const dispatchPendingList = z.object({ locationId: id, direction, after: pendingCursor.optional(),
  pageSize: positive.max(DISPATCH_PENDING_PAGE.maximum).optional() }).strict();
export type DispatchPendingList = z.infer<typeof dispatchPendingList>;
/** 原单预约时点用于排序。命中待派目录后仍须核对原服务发生项、实物及试排结果。 */
export interface DispatchPendingPage {
  rows: { source: DispatchLocal; orderNo: string; appointmentAt: string; mode: string }[];
  nextAfter: z.infer<typeof pendingCursor> | null;
}
export interface DispatchItem {
  allocationId: string; orderLineId: string; itemGroupId: string; assetId: string | null; quantity: number;
}
/** 承运核物只读本方向原包裹，不附订单行、文件、经办人或费用依据。 */
export type DispatchParcelItem = Omit<DispatchItem, "orderLineId">;
export type DispatchManifestItem = DispatchItem & { sourceQuantity: number };
/** 同一服务可随续租或换货再次约定。来源沿原发生项，旧响应缺项时不能拆解编号推算。 */
export type DispatchOccurrence = Pick<RentalOrderServiceOccurrence, "origin" | "extensionId" | "extensionSequence" | "exchangeId"> & {
  occurrenceId: string; serviceId: string; name: string; quantity: number; executionStatus: string;
  /** 原服务已核执行份数。缺证时省略，与装载和回收的实物数量分开。 */
  executedQuantity?: number;
  startAt: string; endAt: string; locationId: string;
};
export interface DispatchSchedulingCheck {
  status: "review_required" | "blocked" | "unverified";
  reasons: string[];
}
/** 点查时的当前方向安排。正式更正、派单及改派继续逐次核验原单、库存和容量。 */
export interface DispatchOriginScheduling {
  observedAt: string;
  occupancy: "clear" | "occupied" | "unverified";
  newAssignment: DispatchSchedulingCheck;
  appointmentChange: DispatchSchedulingCheck;
  /** 原路线及全部原单均可见时返回，引用仅含本站与当前修订。 */
  currentRoute?: { routeId: string; revision: number; planRevision: number; stop: number;
    state: typeof DISPATCH_STATES[number]; reassignment: "review_required" | "not_supported" };
}
export interface DispatchOrigin {
  source: DispatchSource; sourceHash: string; locationIds: string[]; status: string;
  windowStart: string | null; windowEnd: string | null; items: DispatchItem[];
  /** 本事件及其前序原件均可核实。后续缺证时整单仍可为 unknown，库存恢复须另核原验收。 */
  events: { id: string; type: string; occurredAt: string; verified: boolean }[];
  occurrences: DispatchOccurrence[];
  /** 当前本地来源的独立观察，历史来源仍沿原 sourceHash 核对。 */
  scheduling?: DispatchOriginScheduling;
  local?: { locationId: string; mode: string; categoryCode: string; appointmentAt: string; hasDestination: boolean;
    destinationKind?: "customer_address" | "tenant_location" };
  transfer?: { assetId: string; itemGroupId: string; fromLocationId: string; toLocationId: string; revision: number };
  // 只列原运单确有的方向与凭证关联，去程和回程同号仍分开。包裹内的数量不能从订单总量推算。
  carrier?: { orderStatus: string; parcels: { direction: DispatchLocal["direction"]; carrierName: string;
    trackingNumber: string; eventIds: string[];
    /** 仅点查已核实的发运或交寄原件。旧单缺此项时不可根据签收或当前配货补写。 */
    contents?: { eventId: string; items: DispatchParcelItem[] } }[] };
  gaps: string[];
}

const window = z.object({ startAt: time, endAt: time }).strict();
const tags = z.array(text(120)).max(32);
const common = { id, name: text(120), locationId: id, enabled: z.boolean(), authorityRef: text(191),
  shifts: z.array(window).min(1).max(366), categories: z.array(id).min(1).max(64),
  // 据点承接范围按已核定地点明确登记，不从地点名称、展示行政区或客户地址倒推。
  areas: z.array(z.object({ province: text(80), city: text(80), district: text(80).optional(), locationId: id.optional() }).strict()).min(1).max(100) };
// 运力用核定资源编号，不能把一辆在租商品直接登记为可派车辆。重量、容积和件数均独立核定。
export const transportLimits = z.object({ pieces: positive, grams: positive, cubicCentimeters: positive }).strict();
export type TransportLoad = z.infer<typeof transportLimits>;
export const dispatchResource = z.discriminatedUnion("kind", [
  z.object({ ...common, kind: z.literal("driver"), qualifications: z.array(z.object({ code: text(120), reference: text(191),
    validFrom: time, validUntil: time }).strict()).min(1).max(32) }).strict(),
  z.object({ ...common, kind: z.literal("capacity"), limits: transportLimits, handling: tags,
    position: z.object({ locationId: id, observedAt: time, evidenceRef: text(191) }).strict() }).strict()
]);
export type DispatchResource = z.infer<typeof dispatchResource>;
export const dispatchResourceRecord = z.object({ resource: dispatchResource, revision: positive, recordedBy: id,
  recordedAt: time, operationId: dispatchOperation, reason: text(500) }).strict();
export type DispatchResourceVersion = z.infer<typeof dispatchResourceRecord>;
const source = dispatchSource.options[0];
const check = z.object({ allocationId: id, quantity: positive }).strict();
const stop = z.object({ source, sourceHash: hash, arrivalAt: time, travelMinutes: positive, handlingMinutes: positive,
  goods: z.array(check).min(1).max(1000), load: transportLimits, loadReference: text(191),
  siteConditions: text(500), requiredQualifications: tags.min(1), requiredHandling: tags }).strict();
export const dispatchPlan = z.object({ routeId: z.string().uuid(), locationId: id, driverId: id, driverRevision: positive,
  capacityId: id, capacityRevision: positive, startsAt: time, loadingMinutes: positive,
  stops: z.array(stop).min(1).max(100), returnMinutes: positive, unloadingMinutes: positive,
  manualTravelBasis: text(500), manualTravelConfirmed: z.literal(true) }).strict();
export type DispatchPlan = z.infer<typeof dispatchPlan>;
export interface DispatchPreview {
  planHash: string; timeZone: string; startsAt: string; endsAt: string; peak: TransportLoad;
  /** 新试排明确采用已确认的人工行驶缓冲；旧修订缺项沿原保存内容回读。 */
  travelSource?: "manual";
  legs: { fromStop: number; departAt: string; earliestArrivalAt: string; load: TransportLoad }[];
  /** 与站序一一对应，按本次实际安排的份额冻结原行和实物。旧修订没有清单时不能用今天的分配补写。 */
  manifest?: { orderId: string; orderStatus: string; appointmentHash: string; collectionHash?: string; windowStart: string; windowEnd: string;
    items: DispatchManifestItem[] }[];
}

export const DISPATCH_STATES = ["assigned", "accepted", "en_route", "in_review", "returning", "completed", "cancelled", "declined", "incident"] as const;
export const DISPATCH_EXCEPTIONS = ["refused", "absent", "address", "window", "vehicle", "driver", "missing", "damage", "lost"] as const;
const command = z.object({ operationId: dispatchOperation, expectedRevision: revision, confirmed: z.literal(true), reason: text(500) }).strict();
export const dispatchResourceCommand = command.extend({ action: z.literal("resource"), resource: dispatchResource });
export type DispatchResourceCommand = z.infer<typeof dispatchResourceCommand>;
export const dispatchAssessment = z.object({ expectedRevision: revision, plan: dispatchPlan }).strict();
export type DispatchAssessment = z.infer<typeof dispatchAssessment>;
export const dispatchAssignment = command.extend({ action: z.literal("assign"), plan: dispatchPlan, planHash: hash });
export type DispatchAssignment = z.infer<typeof dispatchAssignment>;
const event = command.extend({ expectedRevision: positive, routeId: z.string().uuid(), occurredAt: time });
export const dispatchDecision = z.discriminatedUnion("action", [
  event.extend({ action: z.literal("accept") }), event.extend({ action: z.literal("decline") })
]);
export type DispatchDecision = z.infer<typeof dispatchDecision>;
export const dispatchCancellation = event.extend({ action: z.literal("cancel") });
export type DispatchCancellation = z.infer<typeof dispatchCancellation>;
const warehouseReceipts = z.array(z.object({ stop: positive, reference: text(191) }).strict()).max(100);
const incident = event.extend({ action: z.literal("incident"), kind: z.enum(DISPATCH_EXCEPTIONS), reference: text(191),
  custody: text(500), contactAttempt: text(500).nullable(), positionReference: text(191).optional(),
  affected: z.array(check).min(1).max(1000).optional() });
export type DispatchIncident = z.infer<typeof incident>;
// 司机提回与仓库接收是两个不同的事实。未交付货物没有客户领取，不能借用租赁归还释放预占。
const backhaul = event.extend({ action: z.literal("backhaul"), reference: text(191), goods: z.array(check).max(1000) });
export const dispatchIntake = backhaul.extend({ action: z.literal("receive_return"), returns: warehouseReceipts,
  /** 独立收货人核对未交付数量件或耗材的有据损失。数量件损坏走维修隔离，耗材不进入维修；均保留客户原预占。 */
  stockDispositions: z.array(check.extend({ action: z.enum(["loss", "repair"]), reference: text(191) }))
    .min(1).max(1000).optional() });
export type DispatchIntake = z.infer<typeof dispatchIntake>;
export const dispatchExecution = z.discriminatedUnion("action", [
  event.extend({ action: z.literal("depart"), loaded: z.array(check).max(1000) }),
  event.extend({ action: z.literal("arrive"), stop: positive }),
  event.extend({ action: z.literal("handover"), stop: positive, goods: z.array(check).min(1).max(1000), reference: text(191) }),
  event.extend({ action: z.literal("warehouse"), reference: text(191), returns: warehouseReceipts.optional() }),
  incident, backhaul
]);
export type DispatchExecution = z.infer<typeof dispatchExecution>;
export const dispatchCommand = z.discriminatedUnion("action", [
  dispatchResourceCommand, dispatchAssignment, ...dispatchDecision.options, dispatchCancellation, ...dispatchExecution.options, dispatchIntake,
  dispatchReliefAssignment, dispatchReliefAcceptance, dispatchReliefCancellation, dispatchReliefDecline
]);
export type DispatchCommand = z.infer<typeof dispatchCommand>;
export type DispatchProgress = Exclude<DispatchCommand, { action: "resource" | "assign" }>;
export interface DispatchRoute {
  routeId: string; revision: number; plan: DispatchPlan; preview: DispatchPreview; state: typeof DISPATCH_STATES[number];
  stop: number; createdBy: string; recordedBy: string; recordedAt: string; operationId: string;
  command: DispatchCommand; occurredAt: string; originReceipts: string[];
  incidentRevision?: number;
  returnIncidentRevision?: number;
  reliefPreview?: DispatchReliefPreview;
  execution?: DispatchReliefExecution;
}
export type DispatchReceipt = { status: "unknown" } | {
  status: "committed"; operationId: string; action: DispatchCommand["action"]; id: string; revision: number;
} | { status: "rejected"; operationId: string; action: DispatchCommand["action"]; message: string };
export const dispatchResourceKey = z.object({ kind: z.enum(["driver", "capacity"]), id, revision: positive.optional() }).strict();
export type DispatchResourceKey = z.infer<typeof dispatchResourceKey>;
export const dispatchResourceList = dispatchResourceKey.pick({ kind: true }).extend({ locationId: id, after: id.optional() });
export type DispatchResourceList = z.infer<typeof dispatchResourceList>;
export interface DispatchResourcePage {
  rows: { id: string; name: string; enabled: boolean; revision: number; recordedAt: string }[];
  nextAfter: string | null;
}
/** 每个方向投影当前执行中的安排，或最近一份已办结果。plannedAt 沿已确认接管安排，已办站取当次交接所用安排，旧件沿初始派单。
 * stops 只覆盖自营车辆。承运寄送沿本单原交接另读，不能从空站点推断尚未发出。 */
export interface DispatchPersonalProgress {
  orderId: string;
  stops: {
    direction: DispatchLocal["direction"]; plannedAt: string;
    status: "scheduled" | "travelling" | "arrived" | "in_transit" | "completed" | "follow_up";
    /** 本方向仍待履约且已没有有效派车，所列时点只属于前一趟。旧响应缺此字段时不推断。 */
    previousPlanOnly?: boolean;
  }[];
  /** 原预约独立于是否排车。original 按本人订单的已生效变更号回读，不表示仍为当前安排。 */
  appointment?: DispatchPersonalAppointment;
  /** 旧响应缺此字段时，客户端不得据此判定未发运。 */
  carrier?: DispatchPersonalCarrier;
}
/** 本人订单的已核时点。原件不完整时只保留可核的前序交接，不返回运单、人员、附件或费用。 */
export interface DispatchPersonalCarrier {
  billingStage: "not_recorded" | "awaiting_signature" | "started" | "stopped" | "unverified";
  dispatchedAt: string | null;
  signedAt: string | null;
  dueAt: string | null;
  handedOffAt: string | null;
  warehouseReceivedAt: string | null;
}
/** 本人只读的配送预约与更正，不包含地址、联系方式、人员、原内部操作号或路线。 */
export interface DispatchPersonalAppointment {
  state: "available" | "unverified";
  selection: "current" | "original";
  changeId: string | null;
  changedAt: string | null;
  addressChanged: boolean | null;
  /** 原客户已确认的无单列服务回收时点，独立于租期和是否已排车。 */
  collectionAt?: string;
  windows: Array<{ occurrenceId: string; serviceId: string; name: string; quantity: number;
    scheduledStartAt: string; scheduledEndAt: string }>;
  reasons: string[];
}
export const dispatchRouteKey = z.object({ routeId: z.string().uuid(), revision: positive.optional() }).strict();
export type DispatchRouteKey = z.infer<typeof dispatchRouteKey>;
export type DispatchRouteIncident = Pick<DispatchIncident, "kind" | "reference" | "custody" | "contactAttempt" | "positionReference" | "affected">
  & { revision?: number; stockSourceDocumentNo?: string };
export type DispatchRouteDetail = Pick<DispatchRoute, "routeId" | "revision" | "state" | "stop" | "recordedAt" | "occurredAt" | "plan" | "preview"> & {
  planRevision: number; action: Exclude<DispatchCommand["action"], "resource">; reason?: string; originReceipts: string[];
  execution?: DispatchReliefExecution;
  relief?: { revision: number; operationId: string; plan: DispatchReliefExecution["plan"]; preview: DispatchReliefPreview };
  /** 当前异常原件供获权调度人和现责任司机办理；库存来源单号按调度管理范围返回。 */
  incident?: DispatchRouteIncident;
  /** 退回起因保留原异常修订，退回途中再次故障沿 incident 分别核对。 */
  returnIncident?: DispatchRouteIncident;
  /** 原返仓清单可在随后故障和救援办理中按原修订回读，接收与释放另沿实际原件核对。 */
  returnLoad?: Pick<DispatchIntake, "reference" | "goods">;
};
export const dispatchList = z.object({ locationId: id, orderId: id.optional(), driverId: id.optional(), capacityId: id.optional(),
  activeOnly: z.boolean().optional(), after: z.string().uuid().optional(), state: z.enum(DISPATCH_STATES).optional() }).strict();
export type DispatchList = z.infer<typeof dispatchList>;
export interface DispatchPage {
  /** 取本路线当前计划核定的人车修订。预计卸货结束不能证明已经回仓。 */
  rows: Array<Pick<DispatchRoute, "routeId" | "revision" | "state" | "stop" | "recordedAt"> & {
    planRevision: number; driverId: string; driverRevision: number; capacityId: string; capacityRevision: number;
    plannedStartAt: string; plannedEndAt: string;
    responsibilityStartAt?: string; offeredDriverId?: string;
  }>;
  nextAfter: string | null;
}
