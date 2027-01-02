/** 调度查询只读原对象。核定丢失响应后只按原操作号查回，身份更新不重放写入。 */
import type { DispatchAssessment, DispatchAssignment, DispatchCancellation, DispatchDecision, DispatchExecution, DispatchPreview,
  DispatchIntake, DispatchOrigin, DispatchReceipt, DispatchResourceCommand, DispatchResourceKey, DispatchResourceList,
  DispatchList, DispatchPage, DispatchPendingList, DispatchPendingPage, DispatchResourcePage, DispatchResourceVersion, DispatchRouteKey, DispatchRouteDetail,
  DispatchSource, DispatchCapabilities, DispatchCarrierQuery, DispatchCarrierQueryResult,
  DispatchRoutingQuery, DispatchRoutingQueryResult, DispatchCarrierCallbackLookup, DispatchCarrierCallbackResult } from "../../src/transport-dispatch";
import type { RentalStaffClientPorts } from "./ports";
import type { DispatchAppointmentPreparation, DispatchAppointmentConfirmation, DispatchAppointmentOriginal,
  DispatchAppointmentReceipt } from "../../src/transport-dispatch-appointment";
import type { DispatchFollowUpQuery, DispatchFollowUpView } from "../../src/transport-dispatch-follow-up";
import type { DispatchNotificationSend, DispatchNotificationOriginal, DispatchNotificationReceipt } from "../../src/transport-dispatch-notifications";
export type { DispatchNotificationTemplate } from "../../src/transport-dispatch-notifications";
import type { DispatchCostBasis, DispatchCostCommand, DispatchCostList, DispatchCostOriginal,
  DispatchCostPage, DispatchCostReceipt, DispatchCostTask, DispatchCostView } from "../../src/transport-dispatch-costs";
import type { DispatchReliefAssessment, DispatchReliefAssignment, DispatchReliefAcceptance, DispatchReliefCancellation,
  DispatchReliefCommand, DispatchReliefDecline, DispatchReliefPreview } from "../../src/transport-dispatch-relief";

const base = "/rental/v1/dispatch";

export function createRentalStaffDispatchApi({ request }: RentalStaffClientPorts) {
  const write = (suffix: string, data: DispatchResourceCommand | DispatchAssignment | DispatchDecision | DispatchCancellation | DispatchExecution | DispatchIntake | DispatchReliefCommand) =>
    request<DispatchReceipt>(base + suffix, { method: "POST", data, idempotencyKey: data.operationId, replayAfterRefresh: false });
  return {
    notificationSend: (data: DispatchNotificationSend) => request<DispatchNotificationReceipt>(base + "/notifications/send",
      { method: "POST", data, idempotencyKey: data.operationId, replayAfterRefresh: false }),
    notificationOriginal: (data: DispatchNotificationOriginal) => request<DispatchNotificationReceipt>(base + "/notifications/original",
      { method: "POST", data, replayAfterRefresh: false }),
    /** 已领取且无单列配送服务时仅传 collectionAt。准备后沿同一原件确认，未知只查原号。 */
    appointmentPrepare: (data: DispatchAppointmentPreparation) => request<DispatchAppointmentReceipt>(base + "/appointments/prepare",
      { method: "POST", data, idempotencyKey: data.operationId, replayAfterRefresh: false }),
    appointmentConfirm: (data: DispatchAppointmentConfirmation) => request<DispatchAppointmentReceipt>(base + "/appointments/confirm",
      { method: "POST", data, idempotencyKey: data.operationId, replayAfterRefresh: false }),
    appointmentOriginal: (data: DispatchAppointmentOriginal) => request<DispatchAppointmentReceipt>(base + "/appointments/original",
      { method: "POST", data, replayAfterRefresh: false }),
    /** 新承运内容核对显式带 contentsVersion；原成本修订及原号恢复保留其原任务版本。 */
    costBasis: (data: DispatchCostTask) => request<DispatchCostBasis>(base + "/costs/basis", { method: "POST", data }),
    costs: (data: DispatchCostList) => request<DispatchCostPage>(base + "/costs/list", { method: "POST", data }),
    cost: (id: string) => request<DispatchCostView>(base + "/costs/" + encodeURIComponent(id)),
    costCommand: (data: DispatchCostCommand) => request<DispatchCostReceipt>(base + "/costs/commands",
      { method: "POST", data, idempotencyKey: data.operationId, replayAfterRefresh: false }),
    costOriginal: (data: DispatchCostOriginal) => request<DispatchCostReceipt>(base + "/costs/original",
      { method: "POST", data, replayAfterRefresh: false }),
    reliefPreview: (data: DispatchReliefAssessment) => request<DispatchReliefPreview>(base + "/relief/preview", { method: "POST", data }),
    assignRelief: (data: DispatchReliefAssignment) => write("/relief/assign", data),
    acceptRelief: (data: DispatchReliefAcceptance) => write("/relief/accept", data),
    cancelRelief: (data: DispatchReliefCancellation) => write("/relief/cancel", data),
    declineRelief: (data: DispatchReliefDecline) => write("/relief/decline", data),
    capabilities: (id: string) => request<DispatchCapabilities>(base + "/capabilities/" + encodeURIComponent(id)),
    /** 后续查询带回已核 sourceHash，原申请变化时沿原号核对。超时保留本次原件引用。 */
    carrierQuery: (data: DispatchCarrierQuery) => request<DispatchCarrierQueryResult>(base + "/carrier/query",
      { method: "POST", data, replayAfterRefresh: false }),
    carrierCallbackOriginal: (data: DispatchCarrierCallbackLookup) => request<DispatchCarrierCallbackResult>(base + "/carrier/callbacks/original",
      { method: "POST", data, replayAfterRefresh: false }),
    routingQuery: (data: DispatchRoutingQuery) => request<DispatchRoutingQueryResult>(base + "/routing/query",
      { method: "POST", data, replayAfterRefresh: false }),
    pending: (data: DispatchPendingList) => request<DispatchPendingPage>(base + "/pending", { method: "POST", data }),
    origin: (data: DispatchSource) => request<DispatchOrigin>(base + "/origin", { method: "POST", data }),
    routes: (data: DispatchList) => request<DispatchPage>(base + "/routes", { method: "POST", data }),
    route: (data: DispatchRouteKey) => request<DispatchRouteDetail>(base + "/route", { method: "POST", data }),
    followUp: (data: DispatchFollowUpQuery) => request<DispatchFollowUpView>(base + "/follow-up",
      { method: "POST", data, replayAfterRefresh: false }),
    resources: (data: DispatchResourceList) => request<DispatchResourcePage>(base + "/resources", { method: "POST", data }),
    resource: (data: DispatchResourceKey) => request<DispatchResourceVersion>(base + "/resource", { method: "POST", data }),
    recordResource: (data: DispatchResourceCommand) => write("/resources/record", data),
    preview: (data: DispatchAssessment) => request<DispatchPreview>(base + "/preview", { method: "POST", data }),
    assign: (data: DispatchAssignment) => write("/assign", data),
    decide: (data: DispatchDecision) => write("/decide", data),
    execute: (data: DispatchExecution) => write("/execute", data),
    /** 独立收货人与原库存权限共同核数量异常，stockDispositions 随原接收提交；结果未知只查原操作号。 */
    receiveReturn: (data: DispatchIntake) => write("/receive-return", data),
    cancel: (data: DispatchCancellation) => write("/cancel", data),
    original: (id: string) => request<DispatchReceipt>(base + "/operations/" + encodeURIComponent(id), { replayAfterRefresh: false })
  };
}
