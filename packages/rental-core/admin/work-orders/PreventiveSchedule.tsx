/** 只浏览当前地点的生效日程。拖动和键盘都只准备安排，提交前按原周期重读，不能改变到期依据。 */
import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, Button, DataTableStatus, DataTableText, DatePicker, Input, ListFilterBar, ListFilterItem,
  ListSection, RecordDetailStack, RecordDisclosure, RecordFacts, Select, Table, Tabs, useCompactList } from "@rental-os/platform-admin/ui";
import { preventiveScheduleQuery, type PreventiveScheduleQuery as Query, type PreventiveScheduleRow as Row } from "@rental-os/rental-core";
import { canArrangePreventive, matchesPreventiveSchedule, preventiveDates } from "@rental-os/rental-core/clients/staff";
import { businessInstantsFromLocal } from "@rental-os/rental-core/business-day";
import { rentalRecordRead } from "../orders/page-context";
import { DueFacts, usePreventiveTime } from "./PreventiveFacts";
import { pmPhases, pmGaps } from "./preventive-messages";
import { WORK_ORDER_STATUS_LABELS, WORK_ORDER_TYPE_LABELS } from "./work-order-labels";
import type { PreventiveOperation } from "./usePreventiveOperation";
import type { Destination } from "./PreventivePage";

const defaults = { ...rentalRecordRead, meta: { liveRefresh: false }, refetchOnWindowFocus: false, refetchOnReconnect: false };
type Navigation = { open(target: Destination): void; assets: boolean; controls: boolean };

function Evidence({ row, observedAt }: { row: Row; observedAt: string }) {
  const at = usePreventiveTime(row.timeZone);
  return <RecordDetailStack>
    <RecordFacts items={[
      { key: "at", label: "核对时点", value: at(observedAt) + " · " + row.timeZone },
      { key: "source", label: "原计划修订", value: row.planId + " · " + row.revision },
      ...(row.latestStartAt ? [{ key: "limit", label: "最晚开始时间", value: at(row.latestStartAt) }] : []),
      ...(row.control ? [{ key: "start", label: "管控开始时间", value: at(row.control.startAt) }] : [])
    ]} />
    <DueFacts row={row.due} at={at} />
  </RecordDetailStack>;
}

export function PreventiveSchedule({ operation, locationId, open, assets, controls }: Navigation & {
  operation: PreventiveOperation; locationId: string;
}) {
  const { work, catalog, orders } = operation.context;
  const { t } = useLocale(), { compact, toggle } = useCompactList();
  const [view, setView] = useState("days");
  const [filter, setFilter] = useState<Query>({ locationId });
  const [query, setQuery] = useState<Query>({ locationId });
  const [proposed, setProposed] = useState("");
  const drag = useRef<Row | undefined>(undefined);
  const staff = useQuery({ ...defaults, queryKey: ["rental-core", "preventive-staff", work.scopeKey, locationId],
    queryFn: () => operation.protect(() => work.api.workOrderAssignees(locationId)) });
  const people = staff.isSuccess && staff.fetchStatus === "idle" && !staff.isPlaceholderData ? staff.data : [];
  const list = useQuery({ ...defaults, queryKey: ["rental-core", "preventive-schedule", catalog.scopeKey, query],
    queryFn: () => operation.protect(async () => {
      const result = await operation.api.schedule(query);
      if (!matchesPreventiveSchedule(result, query)) throw new Error(t("养护原件读取失败"));
      return result;
    }) });
  const valid = preventiveScheduleQuery.safeParse(filter).success;
  const { after, ...applied } = query;
  const changed = JSON.stringify(applied) !== JSON.stringify(filter);
  const page = !changed && list.isSuccess && list.fetchStatus === "idle" && !list.isPlaceholderData ? list.data : undefined;
  const dates = (row: Row) => preventiveDates(row, query);
  const firstDay = (row: Row) => dates(row).flatMap(part => part.days).sort()[0] ?? "";
  const rows = page?.rows ?? [];
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const date = firstDay(row);
    const group = groups.get(date) ?? [];
    group.push(row); groups.set(date, group);
  }
  const apply = (next: Query) => {
    operation.check(); drag.current = undefined; setProposed("");
    if (JSON.stringify(query) === JSON.stringify(next)) void list.refetch();
    else setQuery(next);
  };
  const status = ({ due, control }: Row) => {
    const current = due.workOrderId ? WORK_ORDER_STATUS_LABELS[due.workStatus ?? ""]?.label ?? "待核实"
      : due.executionRevision ? "工单依据受限" : due.pendingRevision ? "待安排" : "暂无本期待办";
    const restriction = !control ? (due.executionRevision && !due.workOrderId ? "原件读取受限" : "未关联管控")
      : control.status === "released" ? "管控已解除" : control.status === "cancelled" ? "管控已取消"
        : Date.parse(control.startAt) > Date.parse(page!.observedAt) ? "管控尚未开始" : "管控生效中";
    return <DataTableText primary={t(current)} secondary={t(restriction)} />;
  };
  const canSelect = (row: Row) => operation.allowed("arrange") && canArrangePreventive(row.due) && !operation.disabled;
  const canMove = (row: Row) => canSelect(row) && !row.mandatory && row.due.target.kind === "asset" && !!row.latestStartAt
    && orders.session.hasPermission("rental-core:asset:control:manage");
  const planned = (row: Row) => {
    const times = proposed && canMove(row) ? businessInstantsFromLocal(proposed, row.timeZone) : [];
    if (row.latestStartAt && times.length === 1 && Date.parse(times[0]) > Date.now()
      && Date.parse(times[0]) <= Date.parse(row.latestStartAt)) return times[0];
  };
  const prepare = (row: Row, timed = false) => {
    const startAt = timed ? planned(row) : undefined;
    if (!rows.includes(row) || !canSelect(row) || timed && !startAt) return;
    open({ planId: row.planId, action: "arrange", cycle: row.due.cycleId, startAt,
      planRevision: row.revision, execution: row.due.executionRevision });
  };
  const links = (row: Row) => {
    const { due, planId, revision } = row;
    const origins = new Set(dates(row).map(part => part.origin).filter((id): id is string => !!id));
    if (row.baselineWorkOrderId) origins.add(row.baselineWorkOrderId);
    return <ListFilterBar>
      <Button type="link" onClick={() => open({ planId, revision })}>{t("打开原计划")}</Button>
      {assets && due.target.kind === "asset" && <Button type="link" onClick={() => open({ assetId: due.target.id })}>{t("查看养护档案")}</Button>}
      {[...origins].map(workId => <Button type="link" key={workId} onClick={() => open({ workId })}>{t("上次验收工单")} · {workId}</Button>)}
      {due.workOrderId && <Button type="link" onClick={() => open({ workId: due.workOrderId! })}>{t("本期工单")}</Button>}
      {controls && row.control && <Button type="link" onClick={() => open({ controlId: row.control!.id, assetId: due.target.id })}>{t("本期管控")}</Button>}
      {canSelect(row) && <Button onClick={() => prepare(row)}>{t("安排养护工单")}</Button>}
      {canMove(row) && proposed && <Button disabled={!planned(row)} onClick={() => prepare(row, true)}>{t("按拟定时间安排")}</Button>}
      {!due.pendingRevision && !due.executionRevision && (due.phase === "due" || due.phase === "overdue") && operation.allowed("scan") &&
        <Button onClick={() => open({ planId, action: "scan", planRevision: row.revision })}>{t("生成到期待办")}</Button>}
    </ListFilterBar>;
  };
  const subject = (row: Row) => <div draggable={!!planned(row)} onDragStart={event => {
    if (!planned(row)) { event.preventDefault(); return; }
    drag.current = row; event.dataTransfer.effectAllowed = "copy";
    event.dataTransfer.setData("text/plain", row.projectName);
  }} onDragEnd={() => { drag.current = undefined; }}>
    <DataTableText primary={row.due.target.label + " · " + row.projectName}
      secondary={[row.planName, row.categoryCode, t(WORK_ORDER_TYPE_LABELS[row.workType]), row.mandatory && t("强制项目"), row.due.target.id].filter(Boolean).join(" · ")} />
  </div>;
  const assignee = (row: Row) => row.assigneeSource === "restricted" ? t("原件读取受限") : !row.assigneeId ? t("未指派")
    : people.find(item => item.id === row.assigneeId)?.displayName ?? row.assigneeId;
  const due = (row: Row) => <RecordDetailStack>
    {dates(row).map((part, i) => <DataTableText key={i} primary={<>
      <DataTableStatus variant="soft" tone={part.phase === "overdue" ? "error" : part.phase === "normal" ? "success" : "warning"}>
        {t(pmPhases[part.phase])}</DataTableStatus> {part.quantity} {row.due.target.unit}</>}
      secondary={[part.days.join(" · ") || t("无日历日期"), row.timeZone, part.origin].filter(Boolean).join(" · ")} />)}
    {!!row.due.gaps.length && <span>{row.due.gaps.map(gap => t(pmGaps[gap] ?? "待核实")).join(" · ")}</span>}
  </RecordDetailStack>;
  const detail = (row: Row) => <Evidence row={row} observedAt={page!.observedAt} />;
  const table = (entries: Row[]) => <Table<Row> rowKey={row => row.due.cycleId} dataSource={entries} pagination={entries.length > 10 ? { pageSize: 10 } : false}
    scroll={{ x: "max-content" }} expandable={compact ? undefined : { expandedRowRender: detail }}
    compactRow={compact ? row => <RecordDetailStack><RecordFacts items={[
      { key: "name", label: "养护对象", value: subject(row), wide: true }, { key: "due", label: "到期依据", value: due(row), wide: true },
      { key: "owner", label: "负责人", value: assignee(row) }, { key: "work", label: "本期执行", value: status(row) }
    ]} /><RecordDisclosure title={t("本期依据")}>{detail(row)}</RecordDisclosure>{links(row)}</RecordDetailStack> : undefined}
    columns={[
      { title: t("养护对象"), render: (_, row) => subject(row) }, { title: t("到期依据"), render: (_, row) => due(row) },
      { title: t("负责人"), render: (_, row) => assignee(row) }, { title: t("本期执行"), render: (_, row) => status(row) },
      { title: t("操作"), render: (_, row) => links(row) }
    ]} />;
  return <RecordDetailStack>
    <ListSection title={t("养护日程")} extra={toggle}>
      <ListFilterBar>
        <ListFilterItem label={t("品类编码")}><Input allowClear maxLength={191} value={filter.categoryCode ?? ""}
          onChange={e => setFilter({ ...filter, categoryCode: e.target.value.trim() || undefined })} /></ListFilterItem>
        <ListFilterItem label={t("工单类型")}><Select allowClear value={filter.workType} onChange={workType => setFilter({ ...filter, workType })}
          options={Object.entries(WORK_ORDER_TYPE_LABELS).map(([value, label]) => ({ value, label: t(label) }))} /></ListFilterItem>
        <ListFilterItem label={t("负责人")}><Select allowClear showSearch optionFilterProp="label" value={filter.assigneeId === null ? "" : filter.assigneeId}
          onChange={value => setFilter({ ...filter, assigneeId: value === "" ? null : value })}
          options={[{ value: "", label: t("未指派") }, ...people.map(item => ({ value: item.id, label: item.displayName + " · " + item.account }))]} /></ListFilterItem>
        <ListFilterItem label={t("到期状态")}><Select allowClear value={filter.phase} onChange={phase => setFilter({ ...filter, phase })}
          options={Object.entries(pmPhases).map(([value, label]) => ({ value, label: t(label) }))} /></ListFilterItem>
        <ListFilterItem label={t("工单进度")}><Select allowClear value={filter.workStatus} onChange={workStatus => setFilter({ ...filter, workStatus })}
          options={Object.entries(WORK_ORDER_STATUS_LABELS).map(([value, item]) => ({ value, label: t(item.label) }))} /></ListFilterItem>
        <ListFilterItem label={t("到期日从")}><DatePicker onChange={value => setFilter({ ...filter, from: value?.format("YYYY-MM-DD") })} /></ListFilterItem>
        <ListFilterItem label={t("到期日至")}><DatePicker onChange={value => setFilter({ ...filter, to: value?.format("YYYY-MM-DD") })} /></ListFilterItem>
        <Button type="primary" disabled={!valid || list.isFetching} onClick={() => apply(filter)}>{t("查询")}</Button>
      </ListFilterBar>
      {!valid && <Alert type="warning" title={t("请核对品类编码和到期日范围")} />}
      {staff.isError && <Alert type="warning" title={t("负责人目录读取失败")} action={<ActionButton variant="secondary" label={t("重新读取")}
        onAction={() => staff.refetch({ throwOnError: true })} />} />}
      {changed ? valid && <p role="status">{t("筛选已变化，请重新查询")}</p> : list.isError
        ? <Alert type="error" title={t("养护日程已变化或读取失败，请从首批重新查询")} />
        : !page && <p role="status">{t("正在读取原件")}</p>}
      {page && <>
        {page.incomplete && <Alert type="warning" title={t("本批有原件待核，未显示的项目不能视为未到期")} />}
        <Tabs className="uxd-section-tabs" activeKey={view} onChange={setView} items={[
          { key: "days", label: t("按到期日分组") }, { key: "list", label: t("日程列表") }
        ]} />
        <p className="muted">{t("本批按命中的最早营业日分组。提醒与工单不表示已经阻租。")}</p>
      </>}
      {rows.some(canMove) && <ListFilterBar key={page?.observedAt}>
        <ListFilterItem label={t("拟定开始时间（项目营业时区）")}><DatePicker showTime showNow={false} needConfirm format="YYYY-MM-DD HH:mm:ss"
          onChange={value => setProposed(value?.format("YYYY-MM-DDTHH:mm:ss") ?? "")} /></ListFilterItem>
        {proposed && <div onDragOver={e => { if (drag.current && planned(drag.current)) e.preventDefault(); }}
          onDrop={e => { e.preventDefault(); const selected = drag.current; drag.current = undefined; if (selected) prepare(selected, true); }}>
          <Alert type="info" title={t("将待办拖到这里，或选择按拟定时间安排。提交前请核对管控类型和开始时间。")}/>
        </div>}
      </ListFilterBar>}
      {page && !rows.length && <p role="status">{t(page.nextAfter ? "本批没有匹配项，可继续读取下一批" : "本批没有匹配项")}</p>}
      {page && !!rows.length && view === "list" && table(rows)}
    </ListSection>
    {page && view === "days" && [...groups.keys()].sort((a, b) => a && b ? a.localeCompare(b) : a ? -1 : b ? 1 : 0).map(date =>
      <ListSection key={date} title={date || t("无日历日期")}>{table(groups.get(date)!)}</ListSection>)}
    {page && (after || page.nextAfter) && <ListFilterBar>
      {after && <Button onClick={() => apply(filter)}>{t("回到首批")}</Button>}
      {page.nextAfter && <Button onClick={() => apply({ ...filter, after: page.nextAfter! })}>{t("读取下一批")}</Button>}
    </ListFilterBar>}
  </RecordDetailStack>;
}
