/** 后台和员工端共用日程核对。筛选只定位命中的原份额，办理仍以回读的整个周期为准。 */
import type { PreventiveSchedulePage, PreventiveScheduleQuery, PreventiveScheduleRow } from "../../src/preventive-maintenance";

export function preventiveDates({ due }: PreventiveScheduleRow, filter: PreventiveScheduleQuery) {
  const portions = due.portions?.length ? due.portions : [due];
  return portions.flatMap(part => {
    if (filter.phase && filter.phase !== part.phase) return [];
    const days = [...new Set(part.triggers.flatMap(({ dueDate }) => dueDate && (!filter.from || dueDate >= filter.from)
      && (!filter.to || dueDate <= filter.to) ? [dueDate] : []))].sort();
    if (!days.length && (filter.from || filter.to)) return [];
    return [{ days, phase: part.phase, quantity: "quantity" in part ? part.quantity : due.target.quantity,
      origin: "quantity" in part ? part.baselineWorkOrderId : undefined }];
  });
}

export function matchesPreventiveSchedule(page: PreventiveSchedulePage, filter: PreventiveScheduleQuery) {
  const { after, locationId } = filter;
  const next = page.nextAfter;
  if (page.locationId !== locationId || !Number.isFinite(Date.parse(page.observedAt)) || !Array.isArray(page.rows)
    || next && (!Number.isSafeInteger(next.planOffset) || next.planOffset < (after?.planOffset ?? 0)
      || !/^[a-f0-9]{64}$/.test(next.anchor) || after && (after.anchor === next.anchor || after.planOffset === next.planOffset
        && after.assetId === next.assetId))) return false;
  const seen = new Set<string>();
  for (const row of page.rows) {
    const { due, control } = row;
    if (!due?.cycleId || seen.has(due.cycleId) || due.target.locationId !== locationId
      || !row.planId || !Number.isSafeInteger(row.revision) || row.revision < 1
      || due.pendingRevision !== null && due.pendingRevision !== row.revision
      || (control?.id ?? null) !== due.controlId || control && (due.target.kind !== "asset" || !due.workOrderId)
      || filter.assigneeId !== undefined && (row.assigneeSource === "restricted" || row.assigneeId !== filter.assigneeId)
      || filter.workType && row.workType !== filter.workType || filter.workStatus && due.workStatus !== filter.workStatus
      || !preventiveDates(row, filter).length) return false;
    seen.add(due.cycleId);
  }
  return true;
}
