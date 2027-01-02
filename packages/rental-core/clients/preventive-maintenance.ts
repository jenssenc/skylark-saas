/** 员工和后台均由宿主提供当前授权，请求失去结果时只能核对原操作号。 */
import type { PreventiveAssetQuery, PreventiveAssetSchedule, PreventiveCommand, PreventiveDue, PreventiveList, PreventiveListInput, PreventiveOptions, PreventivePreview,
  PreventiveLotProgress, PreventivePlan, PreventivePreviewInput, PreventiveReceipt, PreventiveSchedulePage,
  PreventiveScheduleQuery, PreventiveView } from "../src/preventive-maintenance";
import type { RentalStaffClientPorts } from "./staff/ports";
import { commercialDeferralLimit } from "../src/preventive-deferral";
import type { PreventiveExecution, PreventiveExecutionReceipt, PreventiveWorkView } from "../src/preventive-execution";
import type { PreventiveMaterialCommand, PreventiveMaterialReceipt, PreventiveMaterialsQuery, PreventiveMaterialsView,
  PreventiveTaskProjection, PreventiveTaskQuery } from "../src/preventive-materials";

const base = "/rental/v1/preventive";

// 批次的计划范围、本期到期数量、重排余量可能各不相同。缺少本期依据时不可沿用整批数量。
export function validPreventiveProgress(progress: PreventiveLotProgress | undefined, id: string, unit: string, total: number) {
  return !!progress && progress.lotId === id && progress.unit === unit && progress.quantity <= total && progress.quantity > 0
    && [progress.quantity, progress.acceptedQuantity, progress.remainingQuantity].every(n => Number.isSafeInteger(n) && n >= 0)
    && progress.acceptedQuantity + progress.remainingQuantity === progress.quantity;
}

export function canArrangePreventive(row: PreventiveDue) {
  const { target, lotProgress } = row;
  if (!row.pendingRevision || row.phase !== "due" && row.phase !== "overdue"
    || !(row.executionRevision === 0 && !row.workOrderId || row.executionRevision > 0 && row.workOrderId && row.workStatus === "cancelled")) return false;
  return target.kind === "asset" ? !lotProgress : !!lotProgress && lotProgress.remainingQuantity > 0
    && validPreventiveProgress(lotProgress, target.id, target.unit, target.quantity);
}

export function preventiveArrangementTarget(row: PreventiveDue, plan: PreventivePlan) {
  const { target } = plan;
  if (!canArrangePreventive(row) || plan.locationId !== row.target.locationId) return;
  if (target.kind === "lot") {
    if (row.target.kind === "lot" && target.lotId === row.target.id && target.quantity === row.target.quantity
      && target.unit === row.target.unit) return target;
  } else if (row.target.kind === "asset" && (target.kind !== "asset" || target.assetId === row.target.id)) {
    return { kind: "asset" as const, assetId: row.target.id };
  }
}

export function matchesPreventiveWork(view: PreventiveWorkView, plan: PreventivePlan,
  work: { assetId?: string; orderId?: string; dispositionId?: string; quantity: number; locationId: string }) {
  const { target } = plan, { lotProgress } = view;
  if (plan.locationId !== work.locationId || work.orderId || work.dispositionId) return false;
  if (target.kind !== "lot") return !!work.assetId && !lotProgress && (target.kind !== "asset" || target.assetId === work.assetId);
  return !work.assetId && !view.controlId && view.projects.length === 1 && !!lotProgress
    && validPreventiveProgress(lotProgress, target.lotId, target.unit, target.quantity)
    && work.quantity >= lotProgress.remainingQuantity && work.quantity <= lotProgress.quantity;
}

export function preventiveProjectComplete(view: PreventiveWorkView, item: PreventiveWorkView["projects"][number]) {
  return item.result?.decision === "passed" && (!view.lotProgress || view.lotProgress.remainingQuantity === 0);
}

export function createRentalStaffPreventiveApi({ request }: RentalStaffClientPorts) {
  const executionOriginal = (id: string) => request<PreventiveExecutionReceipt>(base + "/executions/" + encodeURIComponent(id), { replayAfterRefresh: false });
  return {
    // 只供展示原项目的共同上限。延期沿 execute 的 arrange 和原操作号处理。
    deferralLimit: commercialDeferralLimit,
    options: (locationId: string) => request<PreventiveOptions>(base + "/options/" + encodeURIComponent(locationId)),
    list: (data: PreventiveListInput) => request<PreventiveList>(base + "/list", { method: "POST", data }),
    schedule: (data: PreventiveScheduleQuery) => request<PreventiveSchedulePage>(base + "/schedule", { method: "POST", data }),
    assetSchedule: (data: PreventiveAssetQuery) => request<PreventiveAssetSchedule>(base + "/asset-schedule", { method: "POST", data }),
    detail: (id: string, revision?: number) => request<PreventiveView>(base + "/plans/" + encodeURIComponent(id)
      + (revision === undefined ? "" : "/versions/" + revision)),
    preview: (data: PreventivePreviewInput) => request<PreventivePreview>(base + "/preview", { method: "POST", data }),
    command: (data: PreventiveCommand) => request<PreventiveReceipt>(base + "/" + encodeURIComponent(data.action),
      { method: "POST", data, idempotencyKey: data.operationId, replayAfterRefresh: false }),
    original: (id: string) => request<PreventiveReceipt>(base + "/operations/" + encodeURIComponent(id), { replayAfterRefresh: false }),
    work: (id: string) => request<PreventiveWorkView>(base + "/work/" + encodeURIComponent(id)),
    materials: (data: PreventiveMaterialsQuery) => request<PreventiveMaterialsView>(base + "/materials", { method: "POST", data }),
    recordMaterial: (data: PreventiveMaterialCommand) => request<PreventiveMaterialReceipt>(base + "/materials/record",
      { method: "POST", data, idempotencyKey: data.operationId, replayAfterRefresh: false }),
    materialOriginal: (id: string) => request<PreventiveMaterialReceipt>(base + "/materials/operations/" + encodeURIComponent(id),
      { replayAfterRefresh: false }),
    providerTask: (data: PreventiveTaskQuery) => request<PreventiveTaskProjection>(base + "/materials/task", { method: "POST", data }),
    execute: (data: PreventiveExecution) => request<PreventiveExecutionReceipt>(base + "/" + encodeURIComponent(data.action),
      { method: "POST", data, idempotencyKey: data.operationId, replayAfterRefresh: false }),
    executionOriginal,
    // 自动安排只认该周期的第一次单件安排。取消后人工重排的工单不能替代原收据。
    async automaticOriginal(row: PreventiveDue): Promise<PreventiveExecutionReceipt> {
      const { automaticOperationId, cycleId } = row;
      if (row.target.kind !== "asset" || !row.pendingRevision || !/^[0-9a-f]{64}$/.test(cycleId)
        || automaticOperationId !== "pm_auto_" + cycleId) return { status: "unknown" };
      const result = await executionOriginal(automaticOperationId);
      if (result.status === "unknown" || result.operationId !== automaticOperationId || result.action !== "arrange") return { status: "unknown" };
      if (result.status === "rejected") return result;
      if (result.status !== "committed" || !result.workOrderId || result.controlId !== null || result.cycles?.length !== 1
        || result.cycles[0]?.cycleId !== cycleId || result.cycles[0].revision !== 1) return { status: "unknown" };
      return result;
    }
  };
}
