/** 计划快照、周期观察和工单进度分列。仅按原触发依据展示到期，不以提醒或工单状态推断库存。 */
import { useState, type ReactNode } from "react";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, DataTableStatus, DataTableText, DatePicker, Input, ListFilterBar, ListFilterItem, ListSection,
  RecordDetailStack, RecordDisclosure, RecordFacts, Select, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { isValidTimeZone } from "@rental-os/rental-core/business-day";
import type { PreventiveCondition, PreventiveDue, PreventiveGap, PreventivePhase, PreventivePreview,
  PreventiveProject, PreventiveReading, PreventiveVersion } from "@rental-os/rental-core";
import { WORK_ORDER_STATUS_LABELS, WORK_ORDER_TYPE_LABELS } from "./work-order-labels";
import { pmActions, pmConditions, pmGaps, pmPhases, pmSources, pmTargets } from "./preventive-messages";

export function usePreventiveTime(zone: string) {
  const { t, locale } = useLocale();
  const format = isValidTimeZone(zone) ? new Intl.DateTimeFormat(locale, { timeZone: zone, dateStyle: "medium", timeStyle: "medium" }) : undefined;
  return (value?: string | null) => value && Number.isFinite(Date.parse(value)) && format
    ? format.format(new Date(value)) : t("待核实");
}

function Condition({ rule }: { rule: PreventiveCondition }) {
  const { t } = useLocale();
  const unit = rule.kind === "meter" ? rule.unit : t(pmConditions[rule.kind]);
  const lead = rule.kind === "months" ? t("天") : unit;
  return <DataTableText primary={[rule.kind === "meter" && rule.fieldCode, rule.every + " " + unit,
    t("提前量") + " " + rule.advance + " " + lead].filter(Boolean).join(" · ")}
    secondary={rule.kind === "meter" ? [t("读数精度"), rule.precision, t("读数最长有效天数"), rule.maxAgeDays].join(" · ") : undefined} />;
}

export function PreventiveProjectFacts({ project, conditions, zone }: { project: PreventiveProject; conditions?: PreventiveCondition[]; zone: string }) {
  const { t } = useLocale();
  const at = usePreventiveTime(zone);
  return <RecordFacts items={[
    { key: "id", label: "养护项目编号", value: project.id },
    { key: "type", label: "工单类型", value: t(WORK_ORDER_TYPE_LABELS[project.workType]) },
    { key: "template", label: "检查模板及版本", value: project.templateId + " · " + project.templateVersion },
    { key: "fields", label: "原检查项", value: project.fieldCodes.join(" · ") },
    { key: "mandatory", label: "强制项目", value: t(project.mandatory ? "是" : "否") },
    ...(project.commercialDeferral ? [
      { key: "limit", label: "最晚开始时间", value: at(project.commercialDeferral.latestStartAt) + " · " + zone },
      { key: "basis", label: "延期依据", value: project.commercialDeferral.basis, wide: true }
    ] : []),
    { key: "arrangement", label: "到期安排", value: t(project.automaticWorkOrder ? "自动创建普通工单" : "人工安排") },
    { key: "duration", label: "预计工时（分钟）", value: project.estimatedMinutes },
    { key: "process", label: "处理标准", value: project.treatment, wide: true },
    { key: "accept", label: "验收标准", value: project.acceptance, wide: true },
    { key: "skills", label: "必要资质", value: project.qualifications.join(" · ") || t("无") },
    { key: "evidence", label: "必需凭证", value: project.evidence.join(" · ") || t("无") },
    { key: "parts", label: "计划耗材", value: project.supplies.map(row => row.itemGroupId + " × " + row.quantity + " " + row.unit).join(" · ") || t("无"), wide: true },
    { key: "source", label: "周期来源", value: t(pmSources[project.schedule.source]) + (project.schedule.source === "custom" ? "" : " · " + project.schedule.version) },
    ...(conditions ? [{ key: "rules", label: "触发条件（任一满足）", value: conditions.map(rule =>
      <Condition key={rule.kind === "meter" ? rule.fieldCode + ":meter" : rule.kind} rule={rule} />), wide: true }] : [])
  ]} />;
}

export function PreventiveVersionFacts({ version }: { version: PreventiveVersion }) {
  const { t } = useLocale();
  const { plan, basis } = version, { target } = plan;
  const at = usePreventiveTime(basis.timeZone);
  const targetId = target.kind === "asset" ? target.assetId : target.kind === "category" ? target.categoryCode
    : target.kind === "model" ? target.itemGroupId : [target.lotId, t("修订") + " " + target.revision, target.quantity + " " + target.unit].join(" · ");
  return <RecordDetailStack>
    <RecordFacts items={[
      { key: "plan", label: "养护计划编号", value: version.planId },
      { key: "revision", label: "计划修订", value: version.revision + " · " + t(pmActions[version.action]) },
      { key: "target", label: t(pmTargets[target.kind]), value: targetId },
      { key: "place", label: "地点编号", value: plan.locationId },
      { key: "category", label: "采用品类与修订", value: [basis.categoryCode, basis.categoryVersionId, basis.adoptionRevision].join(" · ") },
      { key: "assignee", label: "负责人", value: plan.assigneeId ?? t("未指派") },
      { key: "by", label: "登记人", value: version.recordedBy },
      { key: "at", label: "登记时间", value: at(version.recordedAt) + " · " + basis.timeZone },
      { key: "reason", label: "办理原因", value: version.reason, wide: true },
      { key: "operation", label: "原操作号", value: version.operationId, wide: true }
    ]} />
    {plan.projects.map(project => <RecordDisclosure key={project.id} title={project.name + " · " + t(WORK_ORDER_TYPE_LABELS[project.workType])}>
      <PreventiveProjectFacts project={project} zone={basis.timeZone} conditions={basis.projects.find(row => row.id === project.id)?.conditions} />
    </RecordDisclosure>)}
    {!!plan.baselines.length && <RecordDisclosure title={t("核定的初始基线")}>
      <Table rowKey={row => JSON.stringify([row.targetId, row.projectId])} dataSource={plan.baselines} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }} columns={[
        { title: t("对象编号"), dataIndex: "targetId" }, { title: t("养护项目编号"), dataIndex: "projectId" },
        { title: t("来源"), render: (_, row) => t(pmSources[row.source.type]) + " · " + row.source.id },
        { title: t("修订"), render: (_, row) => row.source.revision }
      ]} />
    </RecordDisclosure>}
  </RecordDetailStack>;
}

function Reading({ row, at }: { row: PreventiveReading; at: (value: string) => string }) {
  const { t } = useLocale();
  return <DataTableText primary={[row.fieldCode, row.value + " " + row.unit, t(row.quality === "corrected" ? "已更正" : "已核实")].join(" · ")}
    secondary={[row.source.id, t("修订") + " " + row.source.revision, t("采集时间") + " " + at(row.collectedAt), t("接收时间") + " " + at(row.receivedAt)].join(" · ")} />;
}

export function DueFacts({ row, at }: { row: PreventiveDue; at: (value: string) => string }) {
  const { t } = useLocale();
  const { baseline, lotProgress } = row;
  const portions = row.portions?.length ? row.portions : undefined;
  return <RecordDetailStack>
    <RecordFacts items={[
      { key: "cycle", label: "养护周期编号", value: row.cycleId, wide: true },
      { key: "location", label: "地点编号", value: row.target.locationId }, { key: "model", label: "型号编号", value: row.target.itemGroupId },
      { key: "project", label: "养护项目编号", value: row.projectId }, { key: "generation", label: "周期序号", value: row.generation },
      ...(lotProgress ? [{ key: "quantity", label: "本期数量", value: lotProgress.quantity + " " + lotProgress.unit },
        { key: "accepted", label: "本期累计通过", value: lotProgress.acceptedQuantity + " " + lotProgress.unit },
        { key: "remaining", label: "本期剩余", value: lotProgress.remainingQuantity + " " + lotProgress.unit }] : []),
      ...(!portions ? [{ key: "baseline", label: "本周期基线", value: baseline ? [t(pmSources[baseline.source.type]), baseline.source.id,
        t("修订") + " " + baseline.source.revision, at(baseline.at)].join(" · ") : t("依据不足"), wide: true }] : []),
      ...(row.pendingRevision !== null ? [{ key: "pending", label: "待办原计划修订", value: row.pendingRevision }] : []),
      ...(row.workOrderId ? [{ key: "work", label: "工单编号", value: row.workOrderId }] : []),
      ...(row.automaticOperationId ? [{ key: "automatic", label: "自动建单原号", value: row.automaticOperationId, wide: true }] : []),
      ...(row.controlId ? [{ key: "control", label: "管控编号", value: row.controlId }] : [])
    ]} />
    {(portions ?? [row]).map((part, index) => <RecordDetailStack key={index}>
    {"quantity" in part && <RecordFacts items={[
      { key: "part", label: "分次基线数量", value: part.quantity + " " + row.target.unit },
      { key: "phase", label: "到期状态", value: t(pmPhases[part.phase]) },
      { key: "baseline", label: "本周期基线", value: [t(pmSources[part.baseline.source.type]), part.baseline.source.id,
        t("修订") + " " + part.baseline.source.revision, at(part.baseline.at)].join(" · "), wide: true },
      ...(part.gaps.length ? [{ key: "gaps", label: "待核原因", value: part.gaps.map(code => t(pmGaps[code])).join(" · ") }] : [])
    ]} />}
    {part.triggers.map(trigger => {
      const rule = trigger.condition;
      const unit = rule.kind === "meter" ? rule.unit : t(pmConditions[rule.kind]);
      return <RecordFacts key={rule.kind === "meter" ? rule.fieldCode + ":meter" : rule.kind} items={[
        { key: "condition", label: "触发条件", value: <Condition rule={rule} /> },
        { key: "phase", label: "到期状态", value: t(pmPhases[trigger.phase]) },
        ...(trigger.gap ? [{ key: "gap", label: "待核原因", value: t(pmGaps[trigger.gap]) }] : []),
        ...(rule.kind === "months" || rule.kind === "days" ? [{ key: "date", label: "到期营业日", value: trigger.dueDate ?? t("待核实") }] : [
          { key: "current", label: "当前值", value: trigger.current == null ? t("待核实") : trigger.current + " " + unit },
          { key: "threshold", label: "到期阈值", value: trigger.threshold == null ? t("待核实") : trigger.threshold + " " + unit }
        ]),
        ...(trigger.baselineReading ? [{ key: "initial", label: "基线读数", value: <Reading row={trigger.baselineReading} at={at} />, wide: true }] : []),
        ...(trigger.reading ? [{ key: "reading", label: "最近读数", value: <Reading row={trigger.reading} at={at} />, wide: true }] : [])
      ]} />;
    })}
    </RecordDetailStack>)}
  </RecordDetailStack>;
}

export function PreventiveObservations({ preview, projects, actions, title }: {
  preview: PreventivePreview; projects: PreventiveProject[]; actions?: (row: PreventiveDue) => ReactNode; title: string;
}) {
  const { t } = useLocale(), { compact, toggle } = useCompactList();
  const at = usePreventiveTime(preview.basis.timeZone);
  const [phase, setPhase] = useState<PreventivePhase>(), [keyword, setKeyword] = useState("");
  const [gap, setGap] = useState<PreventiveGap>(), [from, setFrom] = useState(""), [to, setTo] = useState("");
  const name = (row: PreventiveDue) => projects.find(item => item.id === row.projectId)?.name ?? row.projectId;
  const parts = (row: PreventiveDue) => row.portions?.length ? row.portions : [row];
  const dates = (row: PreventiveDue) => [...new Set(parts(row).flatMap(part => part.triggers.flatMap(item => item.dueDate ? [item.dueDate] : [])))].sort();
  const rows = preview.rows.filter(row => parts(row).some(part => (!phase || part.phase === phase)
    && (!gap || part.gaps.includes(gap) || row.gaps.includes(gap) && !row.portions?.some(item => item.gaps.includes(gap)))
    && (!from && !to || part.triggers.some(({ dueDate }) => dueDate && (!from || dueDate >= from) && (!to || dueDate <= to))))
    && [row.target.label, row.target.id, row.target.itemGroupId, name(row), row.workOrderId].join(" ").toLocaleLowerCase().includes(keyword.trim().toLocaleLowerCase()));
  const target = (row: PreventiveDue) => <DataTableText primary={row.target.label + " × " + row.target.quantity + " " + row.target.unit}
    secondary={row.lotProgress ? [row.target.id, t("本期剩余") + " " + row.lotProgress.remainingQuantity + " " + row.target.unit].join(" · ") : row.target.id} />;
  const due = (row: PreventiveDue) => <><DataTableStatus variant="soft" tone={row.phase === "overdue" ? "error" : row.phase === "normal" ? "success" : "warning"}>
    {t(pmPhases[row.phase])}</DataTableStatus>{dates(row).length > 0 && <div>{dates(row).join(" · ")}</div>}
    {row.gaps.length > 0 && <div>{row.gaps.map(code => t(pmGaps[code] ?? "待核实")).join(" · ")}</div>}</>;
  const work = (row: PreventiveDue) => row.workOrderId ? t(WORK_ORDER_STATUS_LABELS[row.workStatus ?? ""]?.label ?? "待核实")
    : t(row.executionRevision > 0 ? "工单依据受限" : row.pendingRevision === null ? "暂无本期待办" : "待安排");
  const detail = (row: PreventiveDue) => <DueFacts row={row} at={at} />;
  return <ListSection title={title} extra={toggle}>
    <RecordFacts items={[
      { key: "time", label: "核对时点", value: at(preview.observedAt) + " · " + preview.basis.timeZone, wide: true },
      { key: "targets", label: "适用对象数", value: preview.targetCount },
      { key: "missing", label: "缺基线对象数", value: preview.missingBaselineCount }
    ]} />
    <Alert type="info" title={t("提醒、工单与阻租分别核对。预计结束时间不自动解除限制。")}/>
    <ListFilterBar>
      <ListFilterItem width="search"><Input allowClear aria-label={t("查找养护对象或项目")} placeholder={t("查找养护对象或项目")} value={keyword} onChange={e => setKeyword(e.target.value)} /></ListFilterItem>
      <ListFilterItem label={t("到期状态")}><Select allowClear value={phase} onChange={setPhase} options={Object.entries(pmPhases).map(([value, label]) => ({ value, label: t(label) }))} /></ListFilterItem>
      <ListFilterItem label={t("待核原因")}><Select allowClear value={gap} onChange={setGap} options={Object.entries(pmGaps).map(([value, label]) => ({ value, label: t(label) }))} /></ListFilterItem>
      <ListFilterItem label={t("到期日从")}><DatePicker onChange={value => setFrom(value?.format("YYYY-MM-DD") ?? "")} /></ListFilterItem>
      <ListFilterItem label={t("到期日至")}><DatePicker onChange={value => setTo(value?.format("YYYY-MM-DD") ?? "")} /></ListFilterItem>
    </ListFilterBar>
    {from && to && from > to && <Alert type="warning" title={t("开始日期不能晚于结束日期")} />}
    <Table rowKey="cycleId" dataSource={rows} scroll={{ x: "max-content" }} pagination={{ pageSize: 10 }}
      expandable={compact ? undefined : { expandedRowRender: detail }}
      compactRow={compact ? row => <RecordDetailStack><RecordFacts items={[
        { key: "target", label: "养护对象", value: target(row), wide: true }, { key: "project", label: "养护项目", value: name(row) },
        { key: "work", label: "工单进度", value: work(row) }, { key: "phase", label: "到期状态", value: due(row), wide: true }
      ]} /><RecordDisclosure title={t("到期依据")}>{detail(row)}</RecordDisclosure>{actions?.(row)}</RecordDetailStack> : undefined}
      columns={[
        { title: t("养护对象"), render: (_, row) => target(row) }, { title: t("养护项目"), render: (_, row) => name(row) },
        { title: t("到期状态"), render: (_, row) => due(row) }, { title: t("工单进度"), render: (_, row) => work(row) },
        { title: t("操作"), hidden: !actions, render: (_, row) => actions?.(row) }
      ]} />
  </ListSection>;
}
