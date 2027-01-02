/** 只核有实际装卸或交接的经营时段。时区、周模板和已发布例外取自同一次观察。 */
import { ConflictException } from "@nestjs/common";
import { z } from "zod";
import { DEFAULT_BUSINESS_TIME_ZONE, businessDayIndex, businessHoursError, businessLocalDateTime, isValidTimeZone } from "./business-day";
import type { DispatchActor, DispatchTx } from "./transport-dispatch-access";
import { matchesRentalCategoryCode } from "./category-identity";
import { coversDispatchInterval } from "./transport-dispatch-load";

const hour = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u);
const windows = z.array(z.object({ start: hour, end: hour }));
const hours = z.object({ windows, delivery: windows.optional() });
const day = z.object({ date: z.string(), closed: z.boolean(), businessStatus: z.enum(["open", "limited", "closed", "self_service"]).optional(),
  hours: hours.optional() });
const area = z.object({ province: z.string().min(1), city: z.string().min(1), district: z.string().optional() });
const settings = z.object({ calendar: z.object({ timeZone: z.string().refine(isValidTimeZone).default(DEFAULT_BUSINESS_TIME_ZONE),
    weeklyHours: z.array(hours).refine(week => week.length === 0 || week.length === 7).optional() }),
  fulfillment: z.object({ enabledModes: z.array(z.string()), deliveryServiceArea: z.object({ mode: z.enum(["all", "allowlist"]),
    areas: z.array(area) }).optional() }) });

/** 按实际占用的 [from, to) 切开营业日界和时区跳变。回拨两侧分别核对，不能只比首尾的挂钟值。 */
function visitIntervals(from: number, to: number, timeZone: string) {
  const days = businessDayIndex(new Date(to - 1).toISOString(), timeZone) - businessDayIndex(new Date(from).toISOString(), timeZone);
  if (to <= from || !Number.isFinite(days) || Math.abs(days) > 366) throw new ConflictException("单站装卸时段超出可核营业范围");
  const local = (second: number) => businessLocalDateTime(new Date(second * 1000).toISOString(), timeZone);
  const parts: { date: string; start: string; last: string }[] = [];
  const end = Math.floor((to - 1) / 1000);
  let first = Math.floor(from / 1000);
  while (first <= end) {
    const start = local(first), date = start.slice(0, 10);
    // 挂钟只用于定位下一个当地午夜。在真实时间轴上二分查找偏移发生变化的那一秒。
    const offset = Date.parse(start + "Z") / 1000 - first;
    const midnight = Date.parse(date + "T00:00:00Z") / 1000 + 86400 - offset;
    if (!(midnight > first)) throw new ConflictException("装卸时段缺少有效的营业日期");
    let last = Math.min(end, midnight - 1);
    let finish = local(last);
    if (Date.parse(finish + "Z") / 1000 - last !== offset) {
      let low = first, high = last;
      while (high - low > 1) {
        const mid = Math.floor((low + high) / 2);
        if (Date.parse(local(mid) + "Z") / 1000 - mid === offset) low = mid;
        else high = mid;
      }
      last = low;
      finish = local(last);
    }
    parts.push({ date, start: start.slice(11, 16), last: finish.slice(11, 16) });
    first = last + 1;
  }
  return parts;
}

// 原履约按 HH:mm 核对，结束分钟仍可办。先转为半开分钟区间，再核定整段装卸是否连续。
function coversVisit(schedule: z.infer<typeof windows>, start: string, last: string) {
  const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  return coversDispatchInterval(minutes(start), minutes(last) + 1,
    schedule.map(window => ({ from: minutes(window.start), to: minutes(window.end) + 1 })));
}

export async function dispatchCalendar(tx: DispatchTx, actor: DispatchActor, categoryCode: string, visits: { from: number; to: number }[]) {
  const { tenantId, workspaceId } = actor;
  const row = await tx.rentalTenantBusinessSettings.findFirst({ where: { tenantId, workspaceId },
    select: { settings: true, settingsRevision: true, categoryCode: true } });
  const config = settings.safeParse(row?.settings).data;
  if (!config || !row || !matchesRentalCategoryCode(row.categoryCode, categoryCode)) throw new ConflictException("调度缺少有效经营设置或品类依据");
  const { timeZone, weeklyHours } = config.calendar;
  const intervals = visits.flatMap(({ from, to }) => visitIntervals(from, to, timeZone));
  const years = [...new Set(intervals.map(row => Number(row.date.slice(0, 4))))];
  const calendars = await tx.rentalBusinessCalendar.findMany({ where: { tenantId, workspaceId, status: "published", year: { in: years } },
    select: { year: true, days: true, version: true, revision: true }, orderBy: { year: "asc" } });
  const byYear = new Map<number, Map<string, z.infer<typeof day>>>();
  for (const calendar of calendars) {
    const days = z.array(day).safeParse(calendar.days).data;
    const index = new Map(days?.map(row => [row.date, row]));
    if (!days || index.size !== days.length || byYear.has(calendar.year)) throw new ConflictException("原营业日历存在重复或缺失的依据");
    byYear.set(calendar.year, index);
  }
  for (const part of intervals) {
    const published = byYear.get(Number(part.date.slice(0, 4))), entry = published?.get(part.date);
    const schedule = entry?.hours ?? weeklyHours?.[new Date(part.date + "T00:00:00Z").getUTCDay()];
    const status = entry?.businessStatus ?? (entry?.closed ? "closed" : "open");
    if (published && !entry || status === "closed" || status === "self_service" || status === "limited" && !schedule
      || weeklyHours?.length && !schedule || part.start > part.last) throw new ConflictException(`${part.date} 装卸或交接缺少可核营业时段`);
    if (!schedule) continue;
    if (businessHoursError(schedule, part.date) || !coversVisit(schedule.windows, part.start, part.last)
      || schedule.delivery !== undefined && !coversVisit(schedule.delivery, part.start, part.last))
      throw new ConflictException(`${part.date} 装卸或交接跨出原营业或配送时段`);
  }
  return { timeZone, fulfillment: config.fulfillment, settingsRevision: row.settingsRevision,
    versions: calendars.map(({ year, version, revision }) => ({ year, version, revision })) };
}
