/** 经营时间只计算同一对象、地点及单位的半开区间。数量毫秒用十进制整数字符串传递，避免跨期累计丢精度。 */
import { z } from "zod";
import { assetProfileId } from "./asset-operating-profile";

const period = { startAt: z.string().datetime({ offset: true }), endAt: z.string().datetime({ offset: true }) };
/** GET /api/rental/v1/asset-utilization。观察时点由服务端确定。 */
export const AssetUtilizationQuerySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("asset"), assetId: assetProfileId, locationId: assetProfileId.optional(), ...period }).strict(),
  z.object({ kind: z.literal("stock"), itemGroupId: assetProfileId, locationId: assetProfileId, ...period }).strict(),
  z.object({ kind: z.literal("lot"), lotId: z.string().uuid(), ...period }).strict()
]);
export type AssetUtilizationQuery = z.infer<typeof AssetUtilizationQuerySchema>;
export type AssetUtilizationView = AssetUtilization & { timeZone: string };
/** 组合只按当版成员展开，禁止把组合和成员再次相加。部分批次没有逐件映射时不能按比例分配出租时间。 */
export const CompositionUtilizationQuerySchema = z.object({ compositionId: z.string().uuid(), ...period }).strict();
export type CompositionUtilizationQuery = z.infer<typeof CompositionUtilizationQuerySchema>;
export interface CompositionUtilizationView {
  compositionId: string;
  headRevision: number;
  window: AssetUtilizationWindow;
  timeZone: string;
  intervals: Array<AssetTimeRange & {
    revision: number; label: string; recordedAt: string;
    members: Array<{
      kind: "asset" | "lot"; id: string; revision: number; label: string; quantity: number; unit: string;
      result: AssetUtilization | null;
      gap: "partial_quantity" | "source_changed" | null;
    }>;
  }>;
}
export type AssetUtilizationTarget =
  | { kind: "asset"; assetId: string; locationId?: string }
  | { kind: "stock"; itemGroupId: string; locationId: string }
  | { kind: "lot"; lotId: string };

export interface AssetUtilizationWindow {
  startAt: string;
  endAt: string;
  asOf: string;
}
export const ASSET_TIME_KINDS = ["registered", "rented", "reserved", "buffer", "maintenance", "control", "transit", "disabled"] as const;
export type AssetTimeKind = typeof ASSET_TIME_KINDS[number];
export const ASSET_TIME_GAPS = ["activation_missing", "status_missing", "location_missing", "ledger_missing",
  "pickup_missing", "return_missing", "lot_untraced", "reservation_missing", "history_missing", "scope_limited",
  "ledger_conflict", "source_conflict", "over_capacity", "overlapping_rent"] as const;
export type AssetTimeGapReason = typeof ASSET_TIME_GAPS[number];
export interface AssetTimeRange { startAt: string; endAt: string }
export interface AssetTimeFact extends AssetTimeRange {
  kind: AssetTimeKind;
  quantity: number;
  sourceId: string;
  locationId: string | null;
}
export interface AssetTimeGap extends AssetTimeRange {
  reason: AssetTimeGapReason;
  sourceId?: string;
}
export type AssetTimeQuantities = Record<AssetTimeKind, number>;
export interface AssetTimeSlice extends AssetTimeRange {
  quantities: AssetTimeQuantities;
  idle: number | null;
  overlap: boolean;
  issues: AssetTimeGapReason[];
}
export interface AssetUtilization {
  target: AssetUtilizationTarget;
  unit: string;
  window: AssetUtilizationWindow;
  status: "complete" | "partial" | "missing" | "not_applicable" | "conflict";
  /** 只有完整、无冲突且分母大于零时作为经营成绩。rawPercent 保留异常原值。 */
  utilizationPercent: number | null;
  rawPercent: number | null;
  quantityMillis: Record<AssetTimeKind, string> & { idle: string | null };
  coveredMillis: number;
  slices: AssetTimeSlice[];
  gaps: AssetTimeGap[];
  sources: AssetTimeFact[];
}

const counts = (): AssetTimeQuantities => ({ registered: 0, rented: 0, reserved: 0, buffer: 0,
  maintenance: 0, control: 0, transit: 0, disabled: 0 });
const kinds = ASSET_TIME_KINDS;
const conflicts = new Set<AssetTimeGapReason>(["over_capacity", "ledger_conflict", "source_conflict", "overlapping_rent"]);
// 这些缺口影响占用的完整性，不能抹去已经核实的在册量和超额交接。
const occupancyGaps = new Set<AssetTimeGapReason>(["reservation_missing", "pickup_missing", "return_missing", "lot_untraced"]);
const instant = (value: string) => {
  const time = Date.parse(value);
  if (!Number.isFinite(time) || !/(?:Z|[+-]\d\d:?\d\d)$/u.test(value)) throw new RangeError("经营时间须含明确时区");
  return time;
};

export function assetUtilizationBounds(window: AssetUtilizationWindow) {
  const start = instant(window.startAt), end = instant(window.endAt), asOf = instant(window.asOf);
  if (start >= end || end > asOf || !Number.isSafeInteger(end - start)) throw new RangeError("经营期间无效或超过观察时点");
  return { start, end, asOf };
}

/** 一次扫过所有边界。同一毫秒的退出、接收和移库一起生效。序列化的同类限制取并集，实际交接重复须另报冲突。 */
export function calculateAssetUtilization(target: AssetUtilizationTarget, unit: string, window: AssetUtilizationWindow,
  facts: readonly AssetTimeFact[], missing: readonly AssetTimeGap[]): AssetUtilization {
  const { start, end } = assetUtilizationBounds(window);
  const sources: AssetTimeFact[] = [], gaps: AssetTimeGap[] = [], slices: AssetTimeSlice[] = [];
  // 事件、来源和切片共用归一化的时刻。原请求的偏移量仍原样保留在 window 中。
  const labels = new Map<number, string>();
  const iso = (at: number) => {
    let label = labels.get(at);
    if (label === undefined) {
      label = new Date(at).toISOString();
      labels.set(at, label);
    }
    return label;
  };
  type Boundary = { at: number; delta: number; kind: AssetTimeKind } | { at: number; delta: number; issue: AssetTimeGapReason };
  const events: Boundary[] = [];
  const clip = (range: AssetTimeRange) => {
    const from = instant(range.startAt), until = instant(range.endAt);
    if (from > until) throw new RangeError("经营来源时间倒置");
    return [Math.max(start, from), Math.min(end, until)];
  };
  for (const fact of facts) {
    if (target.kind !== "lot" && target.locationId && fact.locationId !== target.locationId) continue;
    const [from, until] = clip(fact);
    if (from >= until) continue;
    if (!Number.isSafeInteger(fact.quantity) || fact.quantity <= 0 || !fact.sourceId || !kinds.includes(fact.kind))
      throw new RangeError("经营数量或来源无效");
    sources.push({ ...fact, startAt: iso(from), endAt: iso(until) });
    events.push({ at: from, delta: fact.quantity, kind: fact.kind }, { at: until, delta: -fact.quantity, kind: fact.kind });
  }
  for (const gap of missing) {
    const [from, until] = clip(gap);
    if (from >= until) continue;
    gaps.push({ ...gap, startAt: iso(from), endAt: iso(until) });
    events.push({ at: from, delta: 1, issue: gap.reason }, { at: until, delta: -1, issue: gap.reason });
  }
  events.sort((a, b) => a.at - b.at || a.delta - b.delta);
  const active = counts(), issues = new Map<AssetTimeGapReason, number>();
  const totals = { registered: 0n, rented: 0n, reserved: 0n, buffer: 0n, maintenance: 0n, control: 0n, transit: 0n, disabled: 0n };
  let duplicateRentalMillis = 0n;
  let coveredMillis = 0, idleMillis: bigint | null = 0n, conflict = false;
  const serialized = target.kind === "asset";
  let startAt = iso(start);
  for (let i = 0, from = start; from < end;) {
    while (i < events.length && events[i].at === from) {
      const event = events[i++];
      if ("kind" in event) {
        active[event.kind] += event.delta;
        if (!Number.isSafeInteger(active[event.kind]) || active[event.kind] < 0) throw new RangeError("经营数量溢出");
      } else {
        const count = (issues.get(event.issue) ?? 0) + event.delta;
        if (count > 0) issues.set(event.issue, count);
        else issues.delete(event.issue);
      }
    }
    const until = events[i]?.at ?? end, endAt = iso(until), duration = BigInt(until - from);
    const quantities = { ...active }, problems = [...issues.keys()];
    const report = (reason: AssetTimeGapReason, sourceId?: string) => {
      if (problems.includes(reason)) return;
      problems.push(reason);
      gaps.push({ startAt, endAt, reason, ...(sourceId && { sourceId }) });
    };
    if (serialized && active.registered > 1) report("source_conflict");
    if (serialized && active.rented > 1) {
      report("overlapping_rent");
      // 单件时间按并集计量，重复交接的额外份数只进入异常原始比值。
      duplicateRentalMillis += BigInt(active.rented - 1) * duration;
    }
    let held = 0, overlap = false;
    for (const kind of kinds) {
      if (!active[kind]) continue;
      const quantity = serialized ? 1 : active[kind];
      quantities[kind] = quantity;
      totals[kind] += quantity === 1 ? duration : BigInt(quantity) * duration;
      if (kind === "registered") continue;
      if (held > 0 || serialized && active[kind] > 1) overlap = true;
      held = Math.max(held, quantity);
    }
    // 批次归属只证明被点明的份额。未映射的余量不能按闲置填满，全部有据的区间仍可单独覆盖。
    if (target.kind === "lot" && quantities.rented < quantities.registered) report("lot_untraced", target.lotId);
    // 批次退出断链时在册数量未知。其他占用待核时，仍可用完整的在册依据识别超额交接。
    if (quantities.rented > quantities.registered) {
      const registeredKnown = target.kind === "lot" ? !issues.has("ledger_conflict") && !issues.has("ledger_missing")
        : problems.every(reason => occupancyGaps.has(reason) || reason === "overlapping_rent");
      if (registeredKnown) report("over_capacity");
    }
    if (problems.some(reason => conflicts.has(reason))) conflict = true;
    if (!problems.length) coveredMillis += until - from;
    // 数量池的同时限制可能指向同一件。没有共同实物依据就不把差额判作闲置。
    const idle = problems.length || (!serialized && overlap) || held > quantities.registered ? null : quantities.registered - held;
    if (idle === null) idleMillis = null;
    else if (idleMillis !== null && idle > 0) idleMillis += BigInt(idle) * duration;
    slices.push({ startAt, endAt, quantities, idle, overlap, issues: problems });
    from = until;
    startAt = endAt;
  }
  const rawRentedMillis = totals.rented + duplicateRentalMillis;
  // 只有已核的出租本身就超过完整分母，才在其余占用待核时保留这个异常原值。
  const excess = rawRentedMillis > totals.registered && conflict;
  const rawPercent = totals.registered > 0n && gaps.every(gap => gap.reason === "over_capacity" || gap.reason === "overlapping_rent"
    || excess && occupancyGaps.has(gap.reason))
    ? Number((rawRentedMillis * 10_000n + totals.registered / 2n) / totals.registered) / 100 : null;
  const partialLot = target.kind === "lot" && totals.rented > 0n;
  const status = conflict ? "conflict" : coveredMillis === 0 && !partialLot ? "missing" : coveredMillis < end - start ? "partial"
    : totals.registered === 0n ? "not_applicable" : "complete";
  const quantityMillis = Object.fromEntries(kinds.map(kind => [kind, totals[kind].toString()])) as Record<AssetTimeKind, string>;
  return { target, unit, window, status, rawPercent, utilizationPercent: status === "complete" ? rawPercent : null,
    quantityMillis: { ...quantityMillis, idle: idleMillis?.toString() ?? null }, coveredMillis, slices, gaps, sources };
}
