/** 将原库存流水和状态事件还原为经营区间。每个来源保留原键，不能跨过断链延续上一个余额。 */
import { ServiceUnavailableException } from "@nestjs/common";
import { assetUtilizationBounds, type AssetTimeFact, type AssetTimeGap, type AssetTimeGapReason,
  type AssetTimeKind, type AssetUtilizationWindow } from "./asset-utilization";
import { bufferedRentalPeriod } from "./occupancy";
import type { RentalRuleConfig } from "./contracts";

export class UtilizationReadLimit extends ServiceUnavailableException {
  constructor(source: string) { super(`${source}超过读取上限，请缩小经营期间或对象范围`); }
}

export class UtilizationHistory {
  readonly facts: AssetTimeFact[] = [];
  readonly gaps: AssetTimeGap[] = [];
  /** 原分配所用型号及办理时点。月份裁剪后仍按同一依据核单位，不向结果返回订单资料。 */
  readonly rentalBasis = new Map<string, { itemGroupId: string | null; at: number }>();
  private readonly instants = new Map<number, string>();
  readonly start: number;
  readonly end: number;
  readonly asOf: number;

  constructor(readonly window: AssetUtilizationWindow) {
    const { start, end, asOf } = assetUtilizationBounds(window);
    this.start = start;
    this.end = end;
    this.asOf = asOf;
  }

  // 同一交接往往同时截断在册、出租、在途和限制。相同的 UTC 边界只格式化一次。
  private iso(at: number) {
    let label = this.instants.get(at);
    if (label === undefined) {
      label = new Date(at).toISOString();
      this.instants.set(at, label);
    }
    return label;
  }

  add(kind: AssetTimeKind, sourceId: string, locationId: string | null, start: number, end: number, quantity = 1) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || !Number.isSafeInteger(quantity) || quantity < 0) {
      this.gap("source_conflict", this.start, this.end, sourceId);
      return;
    }
    if (start === end || end <= this.start || start >= this.end || !quantity) return;
    this.facts.push({ kind, sourceId, locationId, quantity,
      startAt: this.iso(Math.max(this.start, start)), endAt: this.iso(Math.min(this.end, end)) });
  }

  gap(reason: AssetTimeGapReason, start = this.start, end = this.end, sourceId?: string) {
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      reason = "source_conflict";
      start = this.start;
      end = this.end;
    }
    if (start >= end || end <= this.start || start >= this.end) return;
    this.gaps.push({ reason, sourceId, startAt: this.iso(Math.max(this.start, start)), endAt: this.iso(Math.min(this.end, end)) });
  }
}

function reservationWindow(start: number, end: number, rule: RentalRuleConfig) {
  const minutes = rule?.fulfillment?.pickupBufferMinutes ?? 0;
  const turnaround = rule?.fulfillment?.returnBufferMinutes ?? 0;
  if (!(start < end) || !Number.isSafeInteger(minutes) || minutes < 0 || minutes > 43200
    || !Number.isSafeInteger(turnaround) || turnaround < 0 || turnaround > 43200
    || !Number.isFinite(new Date(start - minutes * 60_000).getTime())
    || !Number.isFinite(new Date(end + turnaround * 60_000).getTime())) return;
  const period = bufferedRentalPeriod(new Date(start).toISOString(), new Date(end).toISOString(), rule);
  return { from: Date.parse(period.startAt), until: Date.parse(period.endAt) };
}

/** 确认会清空软预占期限。只有未确认即取消的订单可能同时留下原期限和取消时点。 */
export function reservationCutoff(status: string | null, createdAt: Date | null, expiresAt: Date | null,
  cancelledAt: Date | null, end: number) {
  if (!createdAt || !status || expiresAt && expiresAt < createdAt || cancelledAt && cancelledAt < createdAt) return;
  if (status === "CANCELLED") {
    if (!cancelledAt) return;
    return Math.min(end, cancelledAt.getTime(), expiresAt?.getTime() ?? end);
  }
  if (status === "SOFT" || status === "EXPIRED") {
    if (!expiresAt) return;
    return Math.min(end, expiresAt.getTime(), cancelledAt?.getTime() ?? end);
  }
  if (expiresAt || cancelledAt || !["CONFIRMED", "FULFILLED", "RELEASED"].includes(status)) return;
  return end;
}

/** 绑定或释放依据缺失时，保留可能受影响的两端缓冲，不把本次未核延伸到以后的营业月。 */
export function missingReservation(history: UtilizationHistory, sourceId: string, start: number, end: number,
  created: number | undefined, released: number, rule: RentalRuleConfig) {
  const period = reservationWindow(start, end, rule);
  history.gap("reservation_missing", Math.max(created ?? history.start, period?.from ?? history.start),
    Math.min(released, period?.until ?? history.end), sourceId);
}

/** 未交接的预约沿原库存保留两端缓冲。领取、撤销或失效即终止，此后只取实际交接和归还处置。 */
export function readReservationTimeline(history: UtilizationHistory, sourceId: string, locationId: string, quantity: number,
  start: number, end: number, boundAt: number, releasedAt: number, rule: RentalRuleConfig) {
  if (![start, end, boundAt, releasedAt].every(Number.isFinite) || start >= end) {
    history.gap("reservation_missing", history.start, history.end, sourceId);
    return;
  }
  const until = Math.min(releasedAt, history.end);
  if (boundAt >= until || until <= history.start) return;
  const period = reservationWindow(start, end, rule);
  if (!period) {
    history.gap("reservation_missing", boundAt, until, sourceId);
    return;
  }
  const preparation = Math.max(period.from, boundAt);
  if (preparation < Math.min(start, until)) history.add("buffer", sourceId, locationId, preparation, Math.min(start, until), quantity);
  const reservedFrom = Math.max(start, boundAt), reservedUntil = Math.min(end, until);
  if (reservedFrom < reservedUntil) history.add("reserved", sourceId, locationId, reservedFrom, reservedUntil, quantity);
  const bufferFrom = Math.max(end, boundAt), bufferUntil = Math.min(period.until, until);
  if (bufferFrom < bufferUntil) history.add("buffer", sourceId, locationId, bufferFrom, bufferUntil, quantity);
}

export interface StockTimeEntry {
  id: string;
  createdAt: Date;
  onHandBefore: number;
  onHandAfter: number;
  quantityDelta: number;
  maintenanceQuantity: number;
  maintenanceDelta: number;
}

export interface StockTimeAdjustment {
  id: string;
  at: Date | null;
  postedAt: Date | null;
  quantityDelta: number;
  maintenanceDelta: number;
  verified: boolean;
}

const beforeKey = (row: StockTimeEntry) => row.onHandBefore + ":" + (row.maintenanceQuantity - row.maintenanceDelta);
const afterKey = (row: StockTimeEntry) => row.onHandAfter + ":" + row.maintenanceQuantity;

function lastStockEntry(batch: StockTimeEntry[], previous?: StockTimeEntry) {
  if (batch.length === 1) return !previous || afterKey(previous) === beforeKey(batch[0]) ? batch[0] : undefined;
  const next = new Map(batch.map(row => [beforeKey(row), row]));
  if (next.size !== batch.length) return;
  // 查询只带期初前最后一批，同毫秒转入再隔离时原余额可能非零。沿唯一链头衔接，环或分叉均不能猜。
  let key: string;
  if (previous) key = afterKey(previous);
  else {
    const endings = new Set(batch.map(afterKey));
    const heads = [...next.keys()].filter(value => !endings.has(value));
    if (heads.length !== 1) return;
    key = heads[0];
  }
  let last: StockTimeEntry | undefined;
  while (next.size) {
    last = next.get(key);
    if (!last) return;
    next.delete(key);
    key = afterKey(last);
  }
  return last;
}

/** 同一地点同一事务可同时有归还转入、隔离。只有前后像能唯一串起才决定该时刻的余额，不能按 UUID 猜顺序。 */
export function readStockTimeline(history: UtilizationHistory, locationId: string, entries: readonly StockTimeEntry[],
  balance: { onHandQuantity: number; maintenanceQuantity: number; updatedAt: Date } | null, adjustments: readonly StockTimeAdjustment[] = []) {
  if (!entries.length) {
    history.gap("ledger_missing");
    return;
  }
  // 前后像按原流水顺序核对。实收、隔离或退出的实际时点和记账时点之间，只补一次有凭据的差量。
  const changes: Array<{ at: number; stock: number; maintenance: number }> = [];
  const posted = new Map<string, StockTimeEntry>();
  if (adjustments.length) for (const row of entries) posted.set(row.id, row);
  const shifted = new Set<string>();
  let firstArrival: { id: string; at: number } | undefined;
  for (const { id, at, postedAt, quantityDelta, maintenanceDelta, verified } of adjustments) {
    const entry = posted.get(id);
    if (!verified || !at || !postedAt || !Number.isFinite(at.getTime()) || !Number.isFinite(postedAt.getTime())
      || at.getTime() > history.asOf || postedAt.getTime() > history.asOf
      || entry && (entry.createdAt.getTime() !== postedAt.getTime() || entry.quantityDelta !== quantityDelta
        || entry.maintenanceDelta !== maintenanceDelta) || shifted.has(id)
      || !Number.isSafeInteger(quantityDelta) || !Number.isSafeInteger(maintenanceDelta)) {
      history.gap("ledger_conflict", history.start, history.end, id);
      continue;
    }
    shifted.add(id);
    if (at.getTime() === postedAt.getTime() || Math.max(at.getTime(), postedAt.getTime()) <= history.start
      || Math.min(at.getTime(), postedAt.getTime()) >= history.end) continue;
    if (quantityDelta > 0 && at < postedAt && (!firstArrival || at.getTime() < firstArrival.at))
      firstArrival = { id, at: at.getTime() };
    changes.push({ at: at.getTime(), stock: quantityDelta, maintenance: maintenanceDelta },
      { at: postedAt.getTime(), stock: -quantityDelta, maintenance: -maintenanceDelta });
  }
  changes.sort((a, b) => a.at - b.at);
  let offset = 0, stock = 0, maintenance = 0;
  let previous: StockTimeEntry | undefined;
  const emit = (entry: StockTimeEntry, until: number, opening?: { id: string; at: number }) => {
    const from = Math.max(opening?.at ?? entry.createdAt.getTime(), history.start);
    const sourceId = opening?.id ?? entry.id;
    const onHand = opening ? 0 : entry.onHandAfter;
    const isolated = opening ? 0 : entry.maintenanceQuantity;
    until = Math.min(history.end, until);
    if (from >= until) return;
    for (let cursor = from; cursor < until;) {
      while (offset < changes.length && changes[offset].at <= cursor) {
        const change = changes[offset++];
        stock += change.stock;
        maintenance += change.maintenance;
      }
      const next = Math.min(until, changes[offset]?.at ?? until);
      const registered = onHand + stock, held = isolated + maintenance;
      if (held < 0 || registered < held) history.gap("ledger_conflict", cursor, next, sourceId);
      else {
        history.add("registered", sourceId, locationId, cursor, next, registered);
        history.add("maintenance", sourceId, locationId, cursor, next, held);
      }
      cursor = next;
    }
  };
  let unknownFrom = Math.min(entries[0].createdAt.getTime(), history.start);
  for (let i = 0; i < entries.length;) {
    const at = entries[i].createdAt.getTime();
    if (!Number.isFinite(at) || i > 0 && at < unknownFrom) throw new RangeError("库存流水时序无效");
    const batch: StockTimeEntry[] = [];
    while (i < entries.length && entries[i].createdAt.getTime() === at) batch.push(entries[i++]);
    const valid = batch.every(row => row.onHandBefore >= 0 && row.onHandAfter >= 0
      && row.onHandBefore + row.quantityDelta === row.onHandAfter && row.maintenanceQuantity >= 0
      && row.maintenanceQuantity <= row.onHandAfter && row.maintenanceQuantity - row.maintenanceDelta >= 0
      && row.maintenanceQuantity - row.maintenanceDelta <= row.onHandBefore);
    const last = valid ? lastStockEntry(batch, previous) : undefined;
    if (previous && last) emit(previous, at);
    else if (previous) history.gap("ledger_conflict", unknownFrom, at, batch[0].id);
    else if (unknownFrom < at) {
      // 先签收的转入可能晚于其他入库才记账。只有完整首批的链头前像为零，才可从实际签收起补量。
      if (last && batch[0] === entries[0] && firstArrival && firstArrival.at < at
        && batch.some(row => row.onHandBefore === 0) && !batch.some(row => row.onHandAfter === 0)) {
        history.gap("ledger_missing", unknownFrom, firstArrival.at);
        emit(last, at, firstArrival);
      } else history.gap("ledger_missing", unknownFrom, at);
    }
    unknownFrom = at;
    // 前像与上一批断链时仅拒绝中间区间，完整的新后像仍可成为恢复起点。
    previous = last ?? (valid ? lastStockEntry(batch) : undefined);
    if (!previous) history.gap("ledger_conflict", at, entries[i]?.createdAt.getTime() ?? history.end, batch[0].id);
  }
  if (!previous) history.gap("ledger_missing", unknownFrom);
  else if (previous.createdAt.getTime() >= history.end) return;
  else if (!balance || balance.updatedAt.getTime() <= history.asOf && (balance.onHandQuantity !== previous.onHandAfter
    || balance.maintenanceQuantity !== previous.maintenanceQuantity)) {
    history.gap("ledger_conflict", previous.createdAt.getTime(), history.end, previous.id);
  } else emit(previous, history.end);
}

export interface AssetSiteChange {
  at: number;
  locationId: string;
  sourceId: string;
  fromLocationId?: string;
  restriction?: { kind: "control" | "maintenance"; start: number; end: number };
}
interface CurrentAsset { updatedAt: Date; locationId: string; status: string }
export interface AssetStateEntry { id: string; createdAt: Date; fromStatus: string | null; toStatus: string; source: string; sourceId: string | null }
export interface AssetOrderEvidence { reservationOrders: ReadonlySet<string>; pickupOrders: ReadonlySet<string> }

/** 同一事务可能写入多条同毫秒事件。顺序只由前后状态推导，分叉或断链的这段时间留待核。 */
function assetTransitions(rows: readonly AssetStateEntry[], startAt: number) {
  const transitions: Array<{ at: number; first?: AssetStateEntry; last?: AssetStateEntry }> = [];
  for (let i = 0; i < rows.length;) {
    const start = i, at = rows[i++].createdAt.getTime();
    while (i < rows.length && rows[i].createdAt.getTime() === at) i++;
    if (i === start + 1) {
      transitions.push({ at, first: rows[start], last: rows[start] });
      continue;
    }
    const next = new Map(rows.slice(start, i).map(row => [row.fromStatus, row]));
    if (next.size !== i - start) {
      transitions.push({ at });
      continue;
    }
    let first = next.get(transitions.at(-1)?.last?.toStatus ?? null);
    if (!first || at < startAt && start > 0) {
      // 期初前可能省略中间事件，存量也可能缺最初登记。仅从本批唯一的前后像链头恢复。
      const endings = new Set([...next.values()].map(row => row.toStatus));
      const heads = [...next.values()].filter(row => row.fromStatus === null || !endings.has(row.fromStatus));
      first = heads.length === 1 ? heads[0] : undefined;
    }
    let last = first;
    while (last) {
      next.delete(last.fromStatus);
      if (!next.size) break;
      last = next.get(last.toStatus);
    }
    transitions.push(last ? { at, first, last } : { at });
  }
  return transitions;
}

/** 同毫秒可有调出、签收和停租登记。仅有一条连续的交接链时，限制随实物进入最后一个地点。 */
function siteAt(rows: AssetSiteChange[]) {
  const moves = new Map<string, string>(), arrivals = new Set<string>();
  for (const { fromLocationId, locationId } of rows) {
    if (!fromLocationId || fromLocationId === locationId) continue;
    if (moves.has(fromLocationId) || arrivals.has(locationId)) return;
    moves.set(fromLocationId, locationId);
    arrivals.add(locationId);
  }
  if (!moves.size) {
    const id = rows[0].locationId;
    return rows.every(row => row.locationId === id) ? { from: id, to: id } : undefined;
  }
  const origins = [...moves.keys()].filter(id => !arrivals.has(id));
  if (origins.length !== 1 || rows.some(row => row.locationId !== origins[0] && !arrivals.has(row.locationId))) return;
  const from = origins[0];
  let to = from;
  while (moves.has(to)) {
    const next = moves.get(to)!;
    moves.delete(to);
    to = next;
  }
  if (!moves.size) return { from, to };
}

/** 两次观察之间换店，只有签收或实收记录能证明归属切换的时点。 */
function assetSites(history: UtilizationHistory, sites: AssetSiteChange[], start: number, until: number, current?: CurrentAsset) {
  sites.sort((a, b) => a.at - b.at);
  const timeline: Array<{ at: number; locationId: string | null }> = [];
  // 终点交接只校验左侧来源，右侧的新地点不进入本期时长。
  for (let i = 0; i < sites.length && sites[i].at <= until;) {
    const first = i, at = sites[i++].at;
    while (i < sites.length && sites[i].at === at) i++;
    const row = sites[first];
    const site = i === first + 1 ? { from: row.fromLocationId ?? row.locationId, to: row.locationId } : siteAt(sites.slice(first, i));
    if (!site) history.gap("source_conflict", Math.max(start, at), Math.min(until, sites[i]?.at ?? until), row.sourceId);
    const previous = timeline.at(-1);
    if (previous && previous.locationId !== site?.from) previous.locationId = null;
    timeline.push({ at, locationId: site?.to ?? null });
  }
  // 资料维护也可能改保管地点。当前投影只能揭示断链，不能充当历史交接，更不能覆盖已核实的早期地点。
  // 半开期间的终点更新归后续期间，期末交接的左侧来源由上面的原链核对。
  const last = timeline.at(-1);
  if (last && current && current.updatedAt.getTime() >= last.at && current.updatedAt.getTime() < until
    && current.locationId !== last.locationId) last.locationId = null;
  // 先核完整交接链，再合并连续的同店观察。工单或归还本身仍各自保留原件和时间。
  return timeline.filter((site, index) => site.locationId !== timeline[index - 1]?.locationId);
}

/** 在途时可以紧急停租。创建地点只证明登记当时的归属，签收后的限制仍随同一实物继续。 */
function readRestrictions(history: UtilizationHistory, sites: AssetSiteChange[], timeline: ReturnType<typeof assetSites>,
  activeFrom: number, activeUntil: number, locations?: ReadonlySet<string>) {
  let splits = 0;
  for (const { restriction, sourceId, at } of sites) {
    if (!restriction) continue;
    const { kind, start, end } = restriction;
    if (!(at <= start && start <= end)) {
      history.gap("source_conflict", at, history.end, sourceId);
      continue;
    }
    if (activeUntil < history.end && end > activeUntil)
      history.gap("source_conflict", Math.max(start, activeUntil), end, sourceId);
    const until = Math.min(end, activeUntil);
    let from = Math.max(start, activeFrom);
    if (from >= until) continue;
    // 延期、计划开始和工单实际开工的顺序与登记顺序不同，逐条定位首个晚于起点的交接。
    let lo = 0, hi = timeline.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (timeline[mid].at <= from) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; from < until; i++) {
      // 原件条数有限，多份同时生效的限制跨越多次交接时，拆出的额外时间段也须受控。
      if (i > lo && ++splits > 10000) throw new UtilizationReadLimit("跨地点管控与养护区间");
      const to = Math.min(until, timeline[i]?.at ?? until);
      const locationId = timeline[i - 1]?.locationId ?? null;
      if (!locations || locationId && locations.has(locationId)) history.add(kind, sourceId, locationId, from, to);
      else history.gap(locationId ? "scope_limited" : "location_missing", from, to);
      from = to;
    }
  }
}

/** 地点只从交接、调拨、签收等原时点向后延续。仅全空间读取可以在地点未知时核实单件的在册时间。 */
export function readAssetTimeline(history: UtilizationHistory, states: readonly AssetStateEntry[], sites: AssetSiteChange[],
  activatedAt: number | null, exitedAt: number | null, locations: ReadonlySet<string> | undefined, orders: AssetOrderEvidence,
  current?: CurrentAsset) {
  const until = Math.min(history.end, exitedAt ?? history.end);
  const start = Math.max(activatedAt ?? history.start, history.start);
  const timeline = assetSites(history, sites, start, until, current);
  readRestrictions(history, sites, timeline, start, until, locations);
  if (activatedAt === null) {
    history.gap("activation_missing", history.start, until);
    return;
  }
  if (exitedAt !== null && exitedAt < activatedAt) history.gap("source_conflict", exitedAt, activatedAt);
  if (activatedAt >= until || until <= history.start) return;
  const transitions = assetTransitions(states, history.start);
  const first = transitions[0];
  if (states.filter(row => row.source === "onboarding").length > 1) history.gap("source_conflict", start, until);
  if (!first) {
    history.gap("status_missing", start, until);
    return;
  }
  // 缺最初登记只留下未证前缀。后续原状态事件可以证明该时点之后，地点仍由原交接独立核实。
  history.gap("status_missing", start, Math.min(until, first.at));
  let site = 0;
  for (const [i, transition] of transitions.entries()) {
    const state = transition.last, next = transitions[i + 1];
    const from = Math.max(start, transition.at), to = Math.min(until, next?.at ?? until);
    if (from >= to) continue;
    if (!state) {
      history.gap("source_conflict", from, to);
      continue;
    }
    const initial = transition.first;
    if (!initial || initial.fromStatus === null && initial.source !== "onboarding"
      || initial.source === "onboarding" && initial.fromStatus !== null) {
      history.gap("status_missing", from, to, state.id);
      continue;
    }
    if (next?.first && next.first.fromStatus !== state.toStatus || !next && current && current.status !== state.toStatus)
      history.gap("status_missing", from, to, state.id);
    // 提前配货就写入 RESERVED。起租、准备缓冲与提前释放只按该单原预占计时，不能把整个状态段再算一次。
    if (state.toStatus === "RESERVED" && (state.source !== "order" || !state.sourceId || !orders.reservationOrders.has(state.sourceId)))
      history.gap("reservation_missing", from, to, state.id);
    if (state.toStatus === "RENTED" && (state.source !== "order" || !state.sourceId || !orders.pickupOrders.has(state.sourceId)))
      history.gap("pickup_missing", from, to, state.id);
    for (let at = from; at < to;) {
      while (site < timeline.length && timeline[site].at <= at) site++;
      const end = Math.min(to, timeline[site]?.at ?? to);
      const known = timeline[site - 1]?.locationId ?? null;
      // 受限地点的区间也须保留缺口，避免局部分母被当作完整全局分母。缺口仅含原因和区间。
      if (locations && (!known || !locations.has(known))) history.gap(known ? "scope_limited" : "location_missing", at, end);
      else {
        history.add("registered", state.id, known, at, end);
        switch (state.toStatus) {
          case "MAINTENANCE": case "INSPECTION": history.add("maintenance", state.id, known, at, end); break;
          case "DISABLED": history.add("disabled", state.id, known, at, end); break;
        }
      }
      at = end;
    }
  }
}
