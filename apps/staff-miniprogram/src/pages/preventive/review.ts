/** 同一次员工工单提交可含多个计划。每个结果固定到原周期修订和提交依据，已通过项目不重验。 */
import type { PreventiveExecution, PreventiveResult, PreventiveWorkView } from "@rental-os/rental-core/clients/staff";
import { matchesPreventiveWork, preventiveProjectComplete } from "@rental-os/rental-core/clients/staff";
import { originalId, planUuid, preventive } from "../../api/preventive";
import { getWorkOrder } from "../../api/workOrders";
import { inCurrentLocation } from "../../core/context";
import { newKey } from "../../core/keys";
import { can, currentSession } from "../../core/session";
import { zonedToInstant, zoneSupported } from "../../core/time";
import { decisions, momentText, projectText } from "./presentation";

type Project = PreventiveWorkView["projects"][number];
export type WorkBasis = Awaited<ReturnType<typeof readWorkBasis>>;
export const decisionCodes: PreventiveResult["decision"][] = ["passed", "failed", "not_performed"];
export const decisionChoices = ["选择验收结论", ...decisionCodes.map(key => decisions[key])];
export async function readWorkBasis(id: string, current: () => boolean) {
  const invalid = () => new Error("工单、养护项目或原提交已变化，请回原工单重新核对");
  const work = await getWorkOrder(id);
  if (!current() || !work || work.id !== id || !inCurrentLocation(work.locationId)) throw invalid();
  const view = await preventive.work(id);
  if (!current() || view.workOrderId !== id || view.status !== work.status || view.controlId !== (work.assetControl?.id ?? null)
    || !view.projects.length || view.projects.length > 32 || new Set(view.projects.map(row => row.cycleId)).size !== view.projects.length) throw invalid();
  const versions = new Map(view.projects.map(item => [item.planId + ":" + item.planRevision, item]));
  const originals = await Promise.all([...versions.values()].map(async item => {
    if (!planUuid.test(item.planId) || !Number.isSafeInteger(item.planRevision) || item.planRevision < 1) throw invalid();
    const { latest } = await preventive.detail(item.planId, item.planRevision);
    if (!current() || latest.planId !== item.planId || latest.revision !== item.planRevision || latest.action !== "activate"
      || !matchesPreventiveWork(view, latest.plan, work)) throw invalid();
    return latest;
  }));
  const projects = view.projects.map(item => {
    const plan = originals.find(row => row.planId === item.planId && row.revision === item.planRevision);
    const conditions = plan?.basis.projects.find(row => row.id === item.project.id)?.conditions;
    if (!plan || !conditions?.length || item.project.workType !== work.type || !/^[a-f0-9]{64}$/.test(item.cycleId)
      || !Number.isSafeInteger(item.revision) || item.revision < 1 || item.result && item.result.cycleId !== item.cycleId) throw invalid();
    return { item, zone: plan.basis.timeZone, meter: conditions.some(row => row.kind === "meter"), text: projectText(item.project, conditions, plan.basis.timeZone) };
  });
  const pending = projects.filter(({ item }) => !preventiveProjectComplete(view, item));
  return { work, view, projects, pending };
}
export function mayReview(basis: WorkBasis) {
  return basis.work.status === "pending_review" && !!basis.view.submissionHash && /^[a-f0-9]{64}$/.test(basis.view.submissionHash)
    && !!basis.pending.length && basis.work.assigneeId !== currentSession()?.user.id && !!basis.work.startedAt && !!basis.work.submittedAt
    && basis.pending.every(row => zoneSupported(row.zone));
}
function lastResult({ result, recordedAt, recordedBy }: Project, zone: string) {
  return ["登记 " + momentText(recordedAt, zone) + " · " + recordedBy, ...(result ? ["上次验收 " + decisions[result.decision],
    "项目实际时点 " + momentText(result.occurredAt, zone), result.description,
    ...(result.inspection ? ["原检查 " + result.inspection.id + " · 修订 " + result.inspection.revision] : []),
    ...result.evidence.map(file => file.requirement + " · " + file.attachment)] : [])];
}
export function reviewRows(basis: WorkBasis) {
  const lot = basis.view.lotProgress;
  return basis.projects.map(({ item, meter, zone, text }) => ({ id: item.cycleId, zone, meter, planId: item.planId, revision: item.planRevision,
    title: item.project.name, text: [text, "计划 " + item.planId + " · 修订 " + item.planRevision, "执行修订 " + item.revision,
      ...(lot && item.result?.quantity ? ["上次通过 " + item.result.quantity + " " + lot.unit] : []),
      ...lastResult(item, zone)].join("\n"), passed: preventiveProjectComplete(basis.view, item), decision: 0, day: "", clock: "", seconds: "",
    quantity: "", remaining: lot?.remainingQuantity, unit: lot?.unit,
    description: "", inspectionId: "", inspectionRevision: "", files: item.project.evidence.map(label => ({ label, selection: 0 })) }));
}
export type ReviewRow = ReturnType<typeof reviewRows>[number];
export function reviewInput(basis: WorkBasis, drafts: ReviewRow[], reason: string): Extract<PreventiveExecution, { action: "review" }> {
  const { view, work } = basis;
  if (!mayReview(basis) || !view.submissionHash || !work.startedAt || !work.submittedAt) throw new Error("请先核对当前工单提交人、时区和处理依据");
  const start = Date.parse(work.startedAt), end = Date.parse(work.submittedAt);
  const results = basis.pending.map(({ item, meter, zone }): PreventiveResult => {
    const row = drafts.find(draft => draft.id === item.cycleId);
    if (!row || !row.description.trim() || !decisionCodes[row.decision - 1]) throw new Error(item.project.name + " · 请选择结论和填写处理说明");
    const decision = decisionCodes[row.decision - 1];
    const quantity = view.lotProgress && decision === "passed" ? Number(row.quantity) : undefined;
    if (quantity !== undefined && (!/^[1-9][0-9]*$/.test(row.quantity) || !Number.isSafeInteger(quantity)
      || quantity > view.lotProgress!.remainingQuantity)) throw new Error("请按本期剩余数量填写通过数量");
    if (!row.day || !row.clock || !/^[0-5]?[0-9]$/.test(row.seconds)) throw new Error(item.project.name + " · 请核对实际日期、时间和秒数");
    const actual = Date.parse(zonedToInstant(row.day, row.clock, zone)) + Number(row.seconds) * 1000;
    if (!(actual >= start && actual <= end && (!item.result || actual >= Date.parse(item.recordedAt))))
      throw new Error(item.project.name + " · 实际时点须在本次开始或返工后、工单提交前");
    const evidence = item.project.evidence.flatMap((requirement, index) => {
      const selection = row.files[index]?.selection, attachment = work.attachments[selection - 1];
      if (!selection && decision !== "passed") return [];
      if (row.files[index]?.label !== requirement || !attachment || !originalId.test(attachment))
        throw new Error(item.project.name + " · 请从本次工单提交中核对凭证「" + requirement + "」");
      return [{ requirement, attachment }];
    });
    let inspection: PreventiveResult["inspection"] = null;
    if (meter && decision === "passed") {
      const id = row.inspectionId.trim(), revision = Number(row.inspectionRevision);
      if (!can("rental-os:order:view") || !originalId.test(id) || !Number.isSafeInteger(revision) || revision < 1 || revision > 2147483647)
        throw new Error(item.project.name + " · 读数验收须有原订单权限、检查编号和有效修订");
      inspection = { id, revision };
    }
    return { cycleId: item.cycleId, expectedRevision: item.revision, decision, ...(quantity && { quantity }), description: row.description.trim(),
      occurredAt: new Date(actual).toISOString(), inspection, evidence };
  });
  return { action: "review", operationId: newKey("maintenance"), workOrderId: work.id, submissionHash: view.submissionHash, results, confirmed: true, reason };
}
