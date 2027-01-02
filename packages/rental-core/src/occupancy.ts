import type { RentalRuleConfig } from "./contracts";

/** 库存占用包含交付前准备与归还后周转；缓冲不计租金。历史快照缺省为 0。 */
export function bufferedRentalPeriod(startAt: string, endAt: string, rule?: RentalRuleConfig) {
  const before = Math.max(0, rule?.fulfillment?.pickupBufferMinutes ?? 0);
  const after = Math.max(0, rule?.fulfillment?.returnBufferMinutes ?? 0);
  return {
    startAt: new Date(new Date(startAt).getTime() - before * 60_000).toISOString(),
    endAt: new Date(new Date(endAt).getTime() + after * 60_000).toISOString()
  };
}

export type DispatchLoading = { startAt: string; departed: boolean; awaitingIntake: boolean };

/** 装车与取货准备取较早时点，不叠加缓冲。实际发出或已履约的逾期实物不能按计划结束释放。 */
export function reservedRentalPeriod(startAt: string, endAt: string, status: string, rule: RentalRuleConfig | undefined,
  now: Date, loading?: DispatchLoading) {
  const overdue = (status === "FULFILLED" || loading?.departed) && new Date(endAt) <= now;
  const period = bufferedRentalPeriod(startAt, endAt, rule);
  if (overdue || loading?.awaitingIntake) period.endAt = "9999-12-31T00:00:00.000Z";
  if (loading && loading.startAt < period.startAt) period.startAt = loading.startAt;
  return period;
}

type Occupancy = { startAt: string; endAt: string; quantity: number };
function occupancyEvents(rows: readonly Occupancy[], startAt: string, endAt: string) {
  const from = new Date(startAt).getTime();
  const to = new Date(endAt).getTime();
  const events: Array<{ at: number; delta: number }> = [];
  for (const row of rows) {
    const start = Math.max(from, new Date(row.startAt).getTime());
    const end = Math.min(to, new Date(row.endAt).getTime());
    if (start < end && row.quantity > 0) {
      events.push({ at: start, delta: row.quantity }, { at: end, delta: -row.quantity });
    }
  }
  events.sort((a, b) => a.at - b.at || a.delta - b.delta);
  return events;
}

/** 半开区间内的最大同时占用量；前后串行的订单不能被简单求和成并发占用。 */
export function peakReservedQuantity(rows: readonly Occupancy[], startAt: string, endAt: string) {
  const events = occupancyEvents(rows, startAt, endAt);
  let peak = 0;
  let current = 0;
  for (const event of events) { current += event.delta; peak = Math.max(peak, current); }
  return peak;
}

/** 将原库存事件投影为查询视窗内的占用分段。只解释已登记事实，不授予调度或库存释放。 */
export function reservedQuantityPeriods(rows: Occupancy[], startAt: string, endAt: string): Occupancy[] {
  const events = occupancyEvents(rows, startAt, endAt), periods: Occupancy[] = [];
  let quantity = 0, previous: number | undefined;
  for (let index = 0; index < events.length;) {
    const at = events[index]!.at;
    if (previous !== undefined && previous < at && quantity > 0) {
      const start = new Date(previous).toISOString(), end = new Date(at).toISOString(), last = periods.at(-1);
      if (last?.endAt === start && last.quantity === quantity) last.endAt = end;
      else periods.push({ startAt: start, endAt: end, quantity });
    }
    // 同一边界上的离开/进入全部处理后才形成下一段，邻接预占不产生瞬时冲突。
    while (index < events.length && events[index]!.at === at) quantity += events[index++]!.delta;
    previous = at;
  }
  return periods;
}

type Span = { start: number; end: number };
type SerialDemand = Span & { quantity: number };
export type SerializedOccupancy = SerialDemand & { assetIds?: readonly string[] };

/** 按空档的截止时点分桶。同一未配行的多台需求整段取走、原样归还，按端点拆并，避免逐台展开数量。 */
class OpenGaps {
  count = 0;
  private earlier?: OpenGaps;
  private later?: OpenGaps;

  constructor(private readonly first: number, private readonly last: number) {}

  add(until: number) {
    this.count++;
    if (this.first === this.last) return;
    const middle = Math.floor((this.first + this.last) / 2);
    if (until <= middle) (this.earlier ??= new OpenGaps(this.first, middle)).add(until);
    else (this.later ??= new OpenGaps(middle + 1, this.last)).add(until);
  }

  restore(held: OpenGaps) {
    if (!this.count) {
      this.count = held.count;
      this.earlier = held.earlier;
      this.later = held.later;
      return;
    }
    this.count += held.count;
    if (held.earlier) {
      if (this.earlier) this.earlier.restore(held.earlier);
      else this.earlier = held.earlier;
    }
    if (held.later) {
      if (this.later) this.later.restore(held.later);
      else this.later = held.later;
    }
  }

  take(until: number, quantity: number): OpenGaps | undefined {
    if (!quantity || !this.count || this.last < until) return;
    const held = new OpenGaps(this.first, this.last);
    if (this.first === this.last) held.count = Math.min(quantity, this.count);
    else if (this.first >= until && this.count <= quantity) {
      held.count = this.count;
      held.earlier = this.earlier;
      held.later = this.later;
      this.earlier = this.later = undefined;
    } else {
      held.earlier = this.earlier?.take(until, quantity);
      held.later = this.later?.take(until, quantity - (held.earlier?.count ?? 0));
      held.count = (held.earlier?.count ?? 0) + (held.later?.count ?? 0);
    }
    this.count -= held.count;
    return held.count ? held : undefined;
  }
}

/** 已指定实物的前后空档可承接整笔未配需求。先取最早到期而能容纳全程的空档，
 * 其余份额只能另留整窗实物，按同时在用的峰值计。同刻先归还再借出。 */
function placeSerialDemand(gaps: Span[], demand: SerialDemand[], last: number) {
  type Step = { openings: number[]; orders: SerialDemand[]; held?: OpenGaps; released: number };
  const steps = Array.from({ length: last + 1 }, (): Step => ({ openings: [], orders: [], released: 0 }));
  for (const gap of gaps) steps[gap.start].openings.push(gap.end);
  for (const order of demand) steps[order.start].orders.push(order);
  const available = new OpenGaps(0, last);
  let extra = 0, peak = 0, at = 0;
  for (const [index, step] of steps.entries()) {
    if (step.held) {
      available.restore(step.held);
      step.held = undefined;
    }
    extra -= step.released;
    for (const until of step.openings) available.add(until);
    for (const order of step.orders.sort((a, b) => b.end - a.end)) {
      const held = available.take(order.end, order.quantity);
      const release = steps[order.end];
      if (held) {
        if (release.held) release.held.restore(held);
        else release.held = held;
      }
      const remainder = order.quantity - (held?.count ?? 0);
      extra += remainder;
      release.released += remainder;
    }
    if (extra > peak) { peak = extra; at = index; }
  }
  return { peak, at };
}

/** 整窗试排证明能排下的量。再单取峰值时同时在用的订单，互相不能接续，
 * 按开始先后取最早能容纳的空档即为最大匹配，证明至少需留几台。两者不合先从另一端复核。 */
function serialUnitBounds(gaps: Span[], demand: SerialDemand[], last: number, occupied: number, peak: number) {
  let minimum = Math.max(occupied, peak), sufficient = Infinity;
  for (const reverse of [false, true]) {
    const windows = reverse ? gaps.map(row => ({ start: last - row.end, end: last - row.start })) : gaps;
    const orders = reverse ? demand.map(row => ({ start: last - row.end, end: last - row.start, quantity: row.quantity })) : demand;
    const placed = placeSerialDemand(windows, orders, last);
    sufficient = Math.min(sufficient, Math.max(peak, occupied + placed.peak));
    if (sufficient === minimum) break;
    const simultaneous = orders.filter(row => row.start <= placed.at && placed.at < row.end);
    minimum = Math.max(minimum, occupied + placeSerialDemand(windows, simultaneous, last).peak);
    if (sufficient === minimum) break;
  }
  return { minimum, sufficient };
}

/** 已裁剪到观察窗的单件占用，数量包含已指定机号。整段可行解可供签收准入，精确余量还需上下界相等。 */
export function serializedOccupancyBounds(holds: readonly SerializedOccupancy[]) {
  const deltas = new Map<number, number>();
  for (const { start, end, quantity } of holds) {
    deltas.set(start, (deltas.get(start) ?? 0) + quantity);
    deltas.set(end, (deltas.get(end) ?? 0) - quantity);
  }
  const index = new Map<number, number>();
  let current = 0, peak = 0;
  for (const [at, change] of [...deltas].sort(([a], [b]) => a - b)) {
    index.set(at, index.size);
    current += change;
    peak = Math.max(peak, current);
  }
  const gaps: Span[] = [], demand: SerialDemand[] = [];
  const lastEnd = new Map<string, number>();
  for (const hold of [...holds].sort((a, b) => a.start - b.start)) {
    const start = index.get(hold.start)!, end = index.get(hold.end)!;
    for (const id of hold.assetIds ?? []) {
      const previous = lastEnd.get(id) ?? 0;
      if (previous < start) gaps.push({ start: previous, end: start });
      lastEnd.set(id, Math.max(end, previous));
    }
    const quantity = hold.quantity - (hold.assetIds?.length ?? 0);
    if (quantity) demand.push({ start, end, quantity });
  }
  if (!lastEnd.size || !demand.length) {
    const minimum = Math.max(peak, lastEnd.size);
    return { peak, minimum, sufficient: minimum };
  }
  const last = index.size - 1;
  for (const start of lastEnd.values()) if (start < last) gaps.push({ start, end: last });
  return { peak, ...serialUnitBounds(gaps, demand, last, lastEnd.size, peak) };
}
