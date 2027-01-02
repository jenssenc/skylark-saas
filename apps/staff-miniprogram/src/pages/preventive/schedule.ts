/** 门店日程与单件档案分别沿正式读口。只向页面交付本页摘要，计划与工单必须重新核权。 */
import { matchesPreventiveSchedule, preventiveDates, type PreventiveAssetSchedule, type PreventiveSchedulePage,
  type PreventiveScheduleQuery, type PreventiveScheduleRow } from "@rental-os/rental-core/clients/staff";
import { originalId, planUuid, preventive } from "../../api/preventive";
import { currentSession } from "../../core/session";
import { workOrderStatusLabel, workOrderTypeLabel } from "../../core/labels";
import { momentText, phases } from "./presentation";

type Row = PreventiveAssetSchedule["rows"][number];
type Cursor = PreventiveSchedulePage["nextAfter"] | string;
const phaseCodes = Object.keys(phases) as Row["due"]["phase"][];
const statuses = ["pending", "in_progress", "pending_review", "completed", "rejected", "cancelled"] as const;
const kinds = ["cleaning", "restock", "calibration", "repair"] as const;
export const controls = [
  { field: "phase", choices: ["全部到期状态", ...phaseCodes.map(code => phases[code])] },
  { field: "kind", choices: ["全部工单类型", ...kinds.map(code => workOrderTypeLabel(code))] },
  { field: "status", choices: ["全部工单进度", ...statuses.map(code => workOrderStatusLabel(code))] },
  { field: "person", choices: ["全部负责人", "由我负责", "尚未指派"] }
] as const;
export const initialFilter = () => ({ phase: 0, kind: 0, status: 0, person: 0, from: "", to: "", categoryCode: "" });
export type Filter = ReturnType<typeof initialFilter>;

function controlText({ control, due, timeZone }: PreventiveScheduleRow, observedAt: string) {
  if (!control) return due.executionRevision && !due.workOrderId ? "原管控待核" : "未关联管控";
  const state = control.status === "released" ? "已解除" : control.status === "cancelled" ? "已取消"
    : Date.parse(control.startAt) > Date.parse(observedAt) ? "尚未开始" : "生效中";
  return "管控" + state + " · " + control.id + " · 起点 " + momentText(control.startAt, timeZone);
}

function display(row: Row, observedAt: string, query?: PreventiveScheduleQuery) {
  const { due, timeZone } = row;
  const place = "assigneeSource" in row && query ? row as PreventiveScheduleRow : undefined;
  const matches = place && query ? preventiveDates(place, query) : [{ days: [...new Set(due.triggers.flatMap(t => t.dueDate ? [t.dueDate] : []))].sort(),
    phase: due.phase, quantity: due.target.quantity, origin: row.baselineWorkOrderId }];
  const origins = new Set(matches.flatMap(part => part.origin ? [part.origin] : []));
  if (row.baselineWorkOrderId) origins.add(row.baselineWorkOrderId);
  const work = due.workOrderId ? workOrderStatusLabel(due.workStatus ?? "") + " · " + due.workOrderId
    : due.executionRevision ? "工单依据受限" : due.pendingRevision ? "待安排" : "暂无本期待办";
  return { id: due.cycleId, planId: row.planId, revision: row.revision, assetId: due.target.kind === "asset" ? due.target.id : "",
    workId: due.workOrderId ?? "", origins: [...origins], day: matches.flatMap(part => part.days).sort()[0] ?? "",
    title: [due.target.label, row.projectName, row.mandatory && "强制项目"].filter(Boolean).join(" · "),
    text: [row.planName + " · 修订 " + row.revision + " · 周期 " + due.generation,
      ...matches.map(part => [part.days.join("、") || "无日历日期", phases[part.phase], part.quantity + " " + due.target.unit,
        part.origin && "上次验收 " + part.origin].filter(Boolean).join(" · ")),
      ...(place ? [[place.categoryCode, workOrderTypeLabel(place.workType), place.assigneeSource === "restricted" ? "负责人受限"
        : place.assigneeId === currentSession()?.user.id ? "由我负责" : place.assigneeId || "未指派"].join(" · "), controlText(place, observedAt)]
        : due.controlId ? ["关联管控 " + due.controlId] : []),
      ...(place?.latestStartAt ? ["最晚开始 " + momentText(place.latestStartAt, timeZone)] : []),
      "本期工单 " + work, "核对时点 " + momentText(observedAt, timeZone) + " · " + timeZone].join("\n") };
}

export async function readSchedule(locationId: string, assetId: string | undefined, filter: Filter, after: Cursor) {
  if (!originalId.test(locationId)) throw new Error("请先选择履约地点");
  if (assetId) {
    if (after && typeof after !== "string") throw new Error("请回到资产档案首批");
    const page = await preventive.assetSchedule({ locationId, assetId, ...(after && { after }) });
    if (page.assetId !== assetId || page.locationId !== locationId || !Number.isFinite(Date.parse(page.observedAt))
      || page.rows.some(row => row.due.target.kind !== "asset" || row.due.target.id !== assetId || row.due.target.locationId !== locationId
        || !planUuid.test(row.planId) || row.due.pendingRevision !== null && row.due.pendingRevision !== row.revision)
      || new Set(page.rows.map(row => row.due.cycleId)).size !== page.rows.length
      || page.nextAfter && (!planUuid.test(page.nextAfter) || page.nextAfter === after)) throw new Error("养护档案与原资产不符");
    const rows = page.rows.map(row => display(row, page.observedAt));
    return { rows: rows.sort(byDay), incomplete: false, next: page.nextAfter };
  }
  const { from, to, categoryCode, phase, kind, status, person } = filter;
  const owner = currentSession()?.user.id;
  if (typeof after === "string" || from && to && from > to || categoryCode && !originalId.test(categoryCode) || person === 1 && !owner)
    throw new Error("请核对日期、品类和当前负责人");
  const query: PreventiveScheduleQuery = { locationId, ...(after && { after }), ...(from && { from }), ...(to && { to }),
    ...(categoryCode && { categoryCode }), ...(person && { assigneeId: person === 1 ? owner : null }),
    phase: phaseCodes[phase - 1], workType: kinds[kind - 1], workStatus: statuses[status - 1] };
  const page = await preventive.schedule(query);
  if (!matchesPreventiveSchedule(page, query)) throw new Error("日程与原地点或筛选条件不符，请回首批核对");
  const rows = page.rows.map(row => display(row, page.observedAt, query));
  return { rows: rows.sort(byDay), incomplete: page.incomplete, next: page.nextAfter };
}
function byDay(a: { day: string }, b: { day: string }) {
  return a.day && b.day ? a.day.localeCompare(b.day) : a.day ? -1 : b.day ? 1 : 0;
}
export type Schedule = Awaited<ReturnType<typeof readSchedule>>;
