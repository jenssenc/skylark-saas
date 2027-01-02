/** 单件养护展示服务端同次核定的各计划周期。验收基线、当前待办和实际管控各自回到原件。 */
import { useLocale } from "@rental-os/platform-admin/locale";
import { Button, DataTableStatus, DataTableText, ListFilterBar, ListSection, RecordDetailStack, RecordDisclosure,
  RecordFacts, Table, useCompactList } from "@rental-os/platform-admin/ui";
import type { PreventiveAssetSchedule } from "@rental-os/rental-core";
import { DueFacts, usePreventiveTime } from "../work-orders/PreventiveFacts";
import { pmGaps, pmPhases } from "../work-orders/preventive-messages";
import { WORK_ORDER_STATUS_LABELS } from "../work-orders/work-order-labels";

type Row = PreventiveAssetSchedule["rows"][number];
function Evidence({ row, observedAt }: { row: Row; observedAt: string }) {
  const at = usePreventiveTime(row.timeZone);
  return <RecordDetailStack>
    <RecordFacts items={[{ key: "observed", label: "核对时点", value: at(observedAt) + " · " + row.timeZone, wide: true }]} />
    <DueFacts row={row.due} at={at} />
  </RecordDetailStack>;
}

export function AssetPreventivePanel({ page, after, open, change, canOpenControl }: {
  page: PreventiveAssetSchedule; after?: string; change(cursor?: string): void; canOpenControl(id: string): boolean;
  open(row: Row, action: "plan" | "work" | "baseline" | "control"): void;
}) {
  const { t } = useLocale(), { compact, toggle } = useCompactList();
  const name = (row: Row) => <DataTableText primary={[row.projectName, row.mandatory && t("强制项目")].filter(Boolean).join(" · ")}
    secondary={[row.planName, t("修订") + " " + row.revision, t("周期序号") + " " + row.due.generation].join(" · ")} />;
  const phase = ({ due }: Row) => {
    const dates = due.triggers.flatMap(trigger => trigger.dueDate ? [trigger.dueDate] : []).sort();
    return <DataTableText primary={<DataTableStatus variant="soft" tone={due.phase === "overdue" ? "error" : due.phase === "normal" ? "success" : "warning"}>
      {t(pmPhases[due.phase])}</DataTableStatus>} secondary={[dates[0], ...due.gaps.map(code => t(pmGaps[code] ?? "待核实"))].filter(Boolean).join(" · ")} />;
  };
  const current = ({ due }: Row) => t(due.workOrderId ? WORK_ORDER_STATUS_LABELS[due.workStatus ?? ""]?.label ?? "待核实"
    : due.executionRevision ? "工单依据受限" : due.pendingRevision === null ? "暂无本期待办" : "待安排");
  const evidence = (row: Row) => <Evidence row={row} observedAt={page.observedAt} />;
  const links = (row: Row) => <ListFilterBar>
    <Button type="link" onClick={() => open(row, "plan")}>{t("打开原计划")}</Button>
    {row.baselineWorkOrderId && <Button type="link" onClick={() => open(row, "baseline")}>{t("上次验收工单")}</Button>}
    {row.due.workOrderId && <Button type="link" onClick={() => open(row, "work")}>{t("本期工单")}</Button>}
    {row.due.controlId && canOpenControl(row.due.controlId) && <Button type="link" onClick={() => open(row, "control")}>{t("本期管控")}</Button>}
  </ListFilterBar>;
  return <ListSection title={t("适用的养护项目")} extra={toggle}>
    <p className="muted">{t("养护到期不代表停租，实际限制请查看管控和工单。")}</p>
    <Table<Row> rowKey={row => row.due.cycleId} dataSource={page.rows} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
      locale={{ emptyText: t("当前范围内没有适用的生效养护项目") }} expandable={compact ? undefined : { expandedRowRender: evidence }}
      compactRow={compact ? row => <RecordDetailStack><RecordFacts items={[
        { key: "project", label: "计划与项目", value: name(row), wide: true }, { key: "phase", label: "到期状态", value: phase(row) },
        { key: "work", label: "本期执行", value: current(row) }
      ]} /><RecordDisclosure title={t("本期依据")}>{evidence(row)}</RecordDisclosure>{links(row)}</RecordDetailStack> : undefined}
      columns={[
        { title: t("计划与项目"), render: (_, row) => name(row) }, { title: t("到期状态"), render: (_, row) => phase(row) },
        { title: t("本期执行"), render: (_, row) => current(row) }, { title: t("操作"), render: (_, row) => links(row) }
      ]} />
    {(after || page.nextAfter) && <ListFilterBar>
      {after && <Button onClick={() => change()}>{t("回到首批")}</Button>}
      {page.nextAfter && <Button onClick={() => change(page.nextAfter!)}>{t("读取下一批")}</Button>}
    </ListFilterBar>}
  </ListSection>;
}
