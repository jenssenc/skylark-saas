/** 营业时点、原条件和缺口直接取本次受权观察。项目验收与库存恢复分开。 */
import type { PreventiveCondition, PreventiveDue, PreventiveGap, PreventivePhase, PreventiveProject, PreventiveReading,
  PreventiveResult, PreventiveVersion } from "@rental-os/rental-core/clients/staff";
import { workOrderStatusLabel, workOrderTypeLabel } from "../../core/labels";
export { canArrangePreventive as mayArrange } from "@rental-os/rental-core/clients/staff";
import { zoneSupported, zonedParts } from "../../core/time";

export const phases: Record<PreventivePhase, string> = {
  normal: "正常", upcoming: "即将到期", due: "已到期", overdue: "已逾期", insufficient: "依据不足"
};
const gaps: Record<PreventiveGap, string> = {
  baseline_missing: "缺少已核基线", baseline_changed: "原基线已变", reading_missing: "缺少核定读数", reading_ambiguous: "读数归属不唯一",
  reading_stale: "读数已过期", reading_changed: "读数依据变化", reading_backwards: "读数倒退待核", unit_mismatch: "计量单位或精度不符",
  partial_quantity: "数量份额依据不足", history_missing: "缺少原履约记录", scope_limited: "原件读取受限", retired: "对象已退出", target_changed: "养护对象已变化"
};
export const planActions = { draft: "草稿", activate: "已启用", disable: "已停用" };
export const decisions: Record<PreventiveResult["decision"], string> = { passed: "合格", failed: "不合格", not_performed: "未执行" };
const units = { days: "天", months: "个月", rentals: "次完成出租" };
const sources = { registration: "登记", inspection: "检查", acceptance: "已验收项目" };
export function momentText(value: string | undefined, zone: string) {
  if (!value || !Number.isFinite(Date.parse(value))) return "待核实";
  if (!zoneSupported(zone)) return value;
  const p = zonedParts(new Date(value), zone);
  const pad = (n: number) => String(n).padStart(2, "0");
  return [p.year, pad(p.month), pad(p.day)].join("-") + " " + [p.hour, p.minute, p.second].map(pad).join(":");
}
function ruleText(condition: PreventiveCondition) {
  const unit = condition.kind === "meter" ? condition.unit : units[condition.kind];
  return (condition.kind === "meter" ? condition.fieldCode + " · " : "") + "每 " + condition.every + " " + unit
    + "，提前 " + condition.advance + " " + (condition.kind === "months" ? "天" : unit)
    + (condition.kind === "meter" ? " · 精度 " + condition.precision + " · 最长有效 " + condition.maxAgeDays + " 天" : "");
}
export function projectText(item: PreventiveProject, conditions: PreventiveCondition[], zone: string) {
  return [item.name + " · " + workOrderTypeLabel(item.workType) + (item.mandatory ? " · 强制" : ""), "项目编号 " + item.id,
    "模板 " + item.templateId + " · " + item.templateVersion, "检查项 " + item.fieldCodes.join("、"),
    item.automaticWorkOrder ? "到期安排 · 自动创建普通工单" : "到期安排 · 人工安排",
    "触发条件（任一满足） " + conditions.map(ruleText).join(" / "), "预计工时 " + item.estimatedMinutes + " 分钟",
    "处理标准 " + item.treatment, "验收标准 " + item.acceptance,
    ...(item.commercialDeferral ? ["延期依据 " + item.commercialDeferral.basis, "最晚开始 " + momentText(item.commercialDeferral.latestStartAt, zone) + " · " + zone] : []),
    ...(item.qualifications.length ? ["必要资质 " + item.qualifications.join("、")] : []),
    ...(item.evidence.length ? ["必需凭证 " + item.evidence.join("、")] : []),
    ...item.supplies.map(row => "计划耗材 " + row.itemGroupId + " × " + row.quantity + " " + row.unit)].join("\n");
}
export function versionText(version: PreventiveVersion) {
  const { plan, basis } = version, { target } = plan;
  const targetText = target.kind === "asset" ? "单件 " + target.assetId : target.kind === "model" ? "型号 " + target.itemGroupId
    : target.kind === "category" ? "品类 " + target.categoryCode : "批次 " + target.lotId + " · 修订 " + target.revision + " · " + target.quantity + " " + target.unit;
  return [plan.name + " · " + planActions[version.action] + " · 修订 " + version.revision, version.planId, targetText,
    "地点 " + plan.locationId + " · " + basis.timeZone, "负责人 " + (plan.assigneeId ?? "未指派"), "登记 " + momentText(version.recordedAt, basis.timeZone),
    "登记人 " + version.recordedBy, "原因 " + version.reason, "原操作 " + version.operationId].join("\n");
}
function readingText(row: PreventiveReading, zone: string) {
  return [row.fieldCode, row.value + " " + row.unit, row.quality === "corrected" ? "已更正" : "已核实",
    "采集 " + momentText(row.collectedAt, zone), "接收 " + momentText(row.receivedAt, zone), row.source.id + " · 修订 " + row.source.revision].join(" · ");
}
export function progressText(lot: NonNullable<PreventiveDue["lotProgress"]>) {
  return "本期 " + lot.quantity + " " + lot.unit + " · 累计通过 " + lot.acceptedQuantity + " " + lot.unit
    + " · 剩余 " + lot.remainingQuantity + " " + lot.unit;
}
export function dueText(row: PreventiveDue, zone: string) {
  const parts = row.portions?.length ? row.portions : [row];
  const work = row.workOrderId ? workOrderStatusLabel(row.workStatus ?? "") + " · " + row.workOrderId
    : row.executionRevision > 0 ? "工单依据受限" : row.pendingRevision === null ? "暂无本期待办" : "待安排";
  return ["养护对象 " + row.target.id, "型号 " + row.target.itemGroupId, "项目 " + row.projectId,
    "周期 " + row.generation + " · " + row.cycleId, "工单 " + work,
    ...(row.pendingRevision !== null ? ["待办原计划修订 " + row.pendingRevision] : []),
    ...(row.automaticOperationId ? ["自动建单原号 " + row.automaticOperationId] : []),
    ...(row.controlId ? ["关联管控 " + row.controlId] : []),
    ...(row.lotProgress ? [progressText(row.lotProgress)] : []),
    ...row.gaps.map(code => "待核 · " + (gaps[code] ?? "原依据待核实")),
    ...parts.flatMap(part => {
      const { baseline } = part;
      return [ ...("quantity" in part ? [part.quantity + " " + row.target.unit + " · " + phases[part.phase],
        ...part.gaps.map(code => "待核 · " + (gaps[code] ?? "原依据待核实"))] : []),
        "基线 " + (baseline ? [sources[baseline.source.type], baseline.source.id, "修订 " + baseline.source.revision, momentText(baseline.at, zone)].join(" · ") : "待核实"),
        ...part.triggers.flatMap(trigger => {
      const rule = trigger.condition;
      const unit = rule.kind === "meter" ? rule.unit : units[rule.kind];
      return [ruleText(rule) + " · " + phases[trigger.phase],
        ...(trigger.gap ? [gaps[trigger.gap] ?? "触发条件待核实"] : []),
        ...(rule.kind === "days" || rule.kind === "months" ? ["到期营业日 " + (trigger.dueDate ?? "待核实")]
          : ["当前 " + (trigger.current ?? "待核实") + " / 阈值 " + (trigger.threshold ?? "待核实") + " " + unit]),
        ...(trigger.baselineReading ? ["基线读数 " + readingText(trigger.baselineReading, zone)] : []),
        ...(trigger.reading ? ["最近读数 " + readingText(trigger.reading, zone)] : [])];
        })];
    })].join("\n");
}
