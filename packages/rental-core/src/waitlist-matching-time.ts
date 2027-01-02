/** 候补只抽取客户许可内的真实取货时刻。复用原营业时区换算，连续租长仍按原绝对时差保留。 */
import { businessDateKeyFromIndex, businessDayIndex, businessInstantsFromLocal, businessLocalDateTime } from "./business-day";
import type { WaitlistDemand } from "./waitlist";

const hour = 3_600_000;
const maxDates = 9;
// 从中部向两侧交错细分，空余名额继续覆盖原时刻之外的区间。
const fractions = [1 / 2, 1 / 4, 3 / 4, 1 / 8, 7 / 8, 3 / 8, 5 / 8,
  1 / 16, 15 / 16, 3 / 16, 13 / 16, 5 / 16, 11 / 16, 7 / 16, 9 / 16];

export function waitlistTimes(demand: WaitlistDemand, observed: number, selectedStart?: number) {
  const start = Date.parse(demand.startAt), end = Date.parse(demand.endAt);
  const earliest = Date.parse(demand.earliestStartAt ?? demand.startAt);
  const latest = Date.parse(demand.latestStartAt ?? demand.startAt);
  const period = { start, end, duration: end - start, flexible: earliest !== latest };
  const from = Math.max(earliest, observed + 1);
  if (from > latest) return { ...period, options: [], clockGap: false, clockOverlap: false };
  const options = new Set<number>();
  const offer = (time: number) => {
    if (time >= from && time <= latest && options.size < maxDates) options.add(time);
  };
  // 已选旧方案由匹配器核过原窗口，复核只使用保存的时刻。
  if (selectedStart !== undefined) {
    offer(selectedStart);
    return { ...period, flexible: false, options: [...options], clockGap: false, clockOverlap: false };
  }
  offer(start);
  if (!period.flexible) return { ...period, options: [...options], clockGap: false, clockOverlap: false };
  const anchor = start > observed ? start : Math.min(latest, start + Math.ceil((from - start) / hour) * hour);
  if (start <= observed) offer(anchor);
  // 先保留客户精确允许的未来端点，余下名额再覆盖当地钟点、邻日和中段。
  offer(earliest);
  offer(latest);

  const zone = demand.timeZone;
  const firstDay = businessDayIndex(new Date(from).toISOString(), zone);
  const lastDay = businessDayIndex(new Date(latest).toISOString(), zone);
  const pivot = Math.max(firstDay, Math.min(lastDay, businessDayIndex(demand.startAt, zone)));
  const clock = businessLocalDateTime(demand.startAt, zone).slice(10);
  const milliseconds = new Date(start).getUTCMilliseconds();
  const days = new Map<number, number[]>();
  let clockGap = false, clockOverlap = false;
  const readDay = (day: number) => {
    if (day < firstDay || day > lastDay) return [];
    const cached = days.get(day);
    if (cached) return cached;
    const instants = businessInstantsFromLocal(businessDateKeyFromIndex(day) + clock, zone);
    if (!instants.length) clockGap = true;
    if (instants.length > 1) clockOverlap = true;
    const times = instants.map(at => Date.parse(at) + milliseconds).filter(at => at >= from && at <= latest);
    days.set(day, times);
    return times;
  };
  const offerDay = (day: number) => {
    const before = options.size;
    for (const time of readDay(day)) offer(time);
    return options.size > before;
  };
  const edgeDay = (day: number, step: number) => {
    for (; day >= firstDay && day <= lastDay; day += step) {
      if (readDay(day).length) return day;
    }
    return undefined;
  };
  const firstClock = edgeDay(firstDay, 1), lastClock = edgeDay(lastDay, -1);
  const neighbors = [pivot, pivot - 1, pivot + 1].flatMap(readDay).filter(at => !options.has(at))
    .sort((a, b) => Math.abs(a - start) - Math.abs(b - start) || a - b);
  if (neighbors.length) offer(neighbors[0]);
  const middleDays = [...new Set(fractions.map(part => Math.round(firstDay + (lastDay - firstDay) * part)))]
    .filter(day => day > firstDay && day < lastDay);
  // 中段同一当地取货时刻在相邻日之后就参与，便于与换店和部分替代共同进入有限报价名额。
  for (const day of middleDays) if (offerDay(day)) break;
  for (const time of neighbors.slice(1)) offer(time);
  if (firstClock !== undefined) offerDay(firstClock);
  if (lastClock !== undefined) offerDay(lastClock);
  for (const day of middleDays) {
    if (options.size === maxDates) break;
    offerDay(day);
  }
  // 短窗及同一自然日继续覆盖相邻小时和区间中部，秒与毫秒均按实际时刻处理。
  offer(anchor - hour);
  offer(anchor + hour);
  for (const part of fractions) {
    if (options.size === maxDates) break;
    offer(Math.floor(from + (latest - from) * part));
  }
  return { ...period, options: [...options], clockGap, clockOverlap };
}
