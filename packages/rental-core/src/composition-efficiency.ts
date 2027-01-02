/**
 * 固定组合整体经营效率与瓶颈识别纯领域引擎（REX-ALC-04 / 06）。
 * 严格遵循历史经营事实口径：
 * - 全部成员在同一原子子区间均无缺口、无冲突且可证闲置 >= 入组数量时，记为“全部成员同时可证闲置时长”；
 *   未经原整单库存、兼容、履约与资格裁定，绝不宣称“整套可租”“可成交”或“已有可售库存”；
 * - 严禁对成员利用率做简单平均推算整套出租率；
 * - 同一单件成员同时处于维修养护和人工管控时，分项分别展示，合计占用按有据区间并集计算，不重复叠加；
 *   数量批次存在重叠限制时保留不确定性，不猜测重合份额；
 * - 使用排序边界与成员游标推进扫描（时间复杂度 O((M*S) log(M*S) + B*M + B_mixed*M^2)，其中 M<=30 为组合成员数，
 *   B 为原子边界段数，B_mixed 为同时存在阻断与伴随闲置成员的段数；伴随矩阵使用扁平数组避免热循环 Map 分配；
 *   原件匹配采用排序双指针 O((W + F) log(W + F))），支持大组合与长切片；
 * - 缺租金依据时绝不判为零收入或投资失败；保留 >100% 异常原始比值、零分母与缺口证据。
 */
import { ASSET_TIME_KINDS, type AssetTimeFact, type AssetTimeGapReason, type AssetTimeKind, type AssetTimeSlice, type AssetUtilization, type CompositionUtilizationView } from "./asset-utilization";
import type {
  CompositionAccountingGroup,
  CompositionAccountingMember,
  CompositionAccountingView,
  CompositionTaxBasis,
} from "./composition-accounting";

export const COMPOSITION_BOTTLENECK_KINDS = [
  "kit_completeness_blocker",
  "long_maintenance",
  "long_idle",
  "utilization_imbalance",
  "high_burden_low_contribution",
  "utilization_anomaly",
  "evidence_incomplete",
] as const;
export type CompositionBottleneckKind = typeof COMPOSITION_BOTTLENECK_KINDS[number];

export type CompositionBlockerKind = Exclude<AssetTimeKind, "registered">;
export const COMPOSITION_BLOCKER_KINDS: readonly CompositionBlockerKind[] = [
  "rented",
  "reserved",
  "buffer",
  "maintenance",
  "control",
  "transit",
  "disabled",
];

/** 观察提示的默认参考口径（透明披露，非租户正式经营考核标准）。 */
export const COMPOSITION_OBSERVATION_HINTS = Object.freeze({
  blockerCoIdleSharePercent: 15,
  blockerSoleMinMillis: 86_400_000,
  maintenanceUnionSharePercent: 15,
  maintenanceMinMillis: 86_400_000,
  idleHighSharePercent: 50,
  imbalanceSpreadPercent: 25,
});

export interface CompositionBlockingWindow {
  startAt: string;
  endAt: string;
  blockers: CompositionBlockerKind[];
  sole: boolean;
  coIdlePartnerIds: string[];
}

export interface CompositionCoIdlePartner {
  kind: "asset" | "lot";
  id: string;
  label: string;
  coIdleMillis: string;
}

export interface CompositionEvidenceSource {
  kind: CompositionBlockerKind;
  sourceId: string;
  startAt: string;
  endAt: string;
}

export interface CompositionMemberEfficiency {
  kind: "asset" | "lot";
  id: string;
  label: string;
  unit: string;
  quantity: number;
  itemGroupId?: string;
  locationId?: string;
  /** 历史来源中实际观察到的去重非空地点集合，用于核验是否存在跨店或调拨。 */
  observedLocations: string[];
  /** 当历史来源中存在单一明确地点时返回该历史地点；缺少历史地点依据或跨店时为 null，绝不拿今日当前地点充数。 */
  provenHistoricalLocationId: string | null;
  /** 当存在调拨在途、跨店记录或缺少历史地点依据时为 true；严禁把今日当前地点当作历史经营地点。 */
  historicalLocationAmbiguous: boolean;
  gap: "partial_quantity" | "source_changed" | null;
  status: AssetUtilization["status"] | "blocked";
  /** 仅当原成员覆盖 complete 且分母 > 0 时有效，严禁在缺口下补算。 */
  utilizationPercent: number | null;
  /** 保留原始比值（含异常超过 100% 的情形），绝不截断掩盖。 */
  rawPercent: number | null;
  overCapacityAnomaly: boolean;
  registeredMillis: string;
  rentedMillis: string;
  reservedMillis: string;
  bufferMillis: string;
  idleMillis: string | null;
  maintenanceMillis: string;
  controlMillis: string;
  transitMillis: string;
  disabledMillis: string;
  /** 维修养护与人工管控的区间并集时长；数量批次出现重叠时无法证明重合份额，返回 null 保留不确定性。 */
  maintenanceOrControlUnionMillis: string | null;
  /** 全部非在册占用/限制（养护/管控/在途/停用）并集时长；数量批次重合不明时返回 null。 */
  unavailableUnionMillis: string | null;
  /** 是否存在维修与管控或多项限制同时重叠。 */
  hasOverlappingBlockers: boolean;
  /** 仅当 complete 且 registered > 0 且 idle 非空时计算。 */
  idleSharePercent: number | null;
  /** 按并集计算的养护/管控占在册时长比；若并集不确定或未完整核定则为 null。 */
  maintenanceOrControlSharePercent: number | null;
  /** 该成员在当版区间内因自身已证占用/限制影响组合完整性的总时长（ms）。 */
  blockingMillis: string;
  /** 唯一阻断时长：其余全部成员均可证闲置、仅该成员不可用的原子区间累计时长（ms）。 */
  soleBlockingMillis: string;
  /** 伴随他件闲置的阻断时长：此成员不可用且套内至少一件其他成员处于可证闲置的累计时长（ms）。 */
  blockedWhileOthersIdleMillis: string;
  blockerBreakdownMillis: Record<CompositionBlockerKind, string>;
  coIdlePartners: CompositionCoIdlePartner[];
  /** 合并相邻同因子的典型阻断区间（按时长降序保留前 10 段），供关联原件核对。 */
  blockingWindows: CompositionBlockingWindow[];
  /** 合并后的阻断区间真实总段数（当大于 blockingWindows.length 时明确披露受限展示）。 */
  totalBlockingWindowCount: number;
  evidenceGaps: string[];
  evidenceCompleteness: "complete" | "partial" | "missing";
}

export interface CompositionUtilizationImbalance {
  completeMemberCount: number;
  incompleteMemberCount: number;
  highest: {
    kind: "asset" | "lot";
    id: string;
    label: string;
    utilizationPercent: number;
    itemGroupId?: string;
    locationId?: string;
    historicalLocationAmbiguous: boolean;
  } | null;
  lowest: {
    kind: "asset" | "lot";
    id: string;
    label: string;
    utilizationPercent: number;
    itemGroupId?: string;
    locationId?: string;
    historicalLocationAmbiguous: boolean;
  } | null;
  /** 最高与最低完整成员利用率之差（百分点），仅当至少 2 件成员完整可核时返回。 */
  spreadPercent: number | null;
  notableSpread: boolean;
}

/** 严格互斥且之和等于总观察时长（totalMillis）的组合时间构成，供核对与透明披露重叠状态。 */
export interface CompositionTimelinePartition {
  simultaneousIdleMillis: string;
  allMembersFullQtyCoRentedMillis: string;
  partialMembersOrQtyRentedMillis: string;
  reservedNotDeliveredMillis: string;
  restrictedOnlyBlockedMillis: string;
  unprovenMillis: string;
  totalMillis: string;
  reconcilesToTotal: boolean;
  /** 同一原子区间内同时存在出租与维修/管控/低在册等多重限制时的重叠时长（单独说明，不重复计入总时长）。 */
  overlappingRestrictionAndRentalMillis: string;
}

export interface CompositionIntervalEfficiency {
  revision: number;
  label: string;
  startAt: string;
  endAt: string;
  totalMillis: string;
  /** 全部成员同时处于可证闲置（idle >= req）的历史经营时长（不代表经整单库存/兼容/履约裁定的可租承诺）。 */
  simultaneousIdleMillis: string;
  /** 全部必要成员同时达到入组足量在租（rented >= req）且无缺口的历史重合时长（仅反映同期在租现象，不自动证明同单整套交付）。 */
  allMembersFullQtyCoRentedMillis: string;
  /** 仅部分成员在租或某成员仅部分入组数量在租的拆套使用时长（排除已全员同时闲置的共池富余段）。 */
  partialMembersOrQtyRentedMillis: string;
  /** 兼容别名：等同 allMembersFullQtyCoRentedMillis。 */
  coRentedOverlapMillis: string;
  /** 兼容别名：等同 partialMembersOrQtyRentedMillis。 */
  splitRentedMillis: string;
  /** 存在成员因预约占用导致不足量闲置、且尚无在租交付证据的历史时长。 */
  reservedNotDeliveredMillis: string;
  /** 因维修养护、管控、在途、停用、退出或在册余量不足导致可用数量 < req、实际影响整套供给的时长（若 10 块中 1 块维修而 9 块闲置且仅需 2 块，不误判为受限）。 */
  restrictedUnavailableMillis: string;
  /** 至少一件成员因已证占用/养护/管控/在途/停用导致可用量 < req 进而使组合不完整的历史时长。 */
  incompleteIntervalMillis: string;
  /** 仅由单一成员独立造成组合受阻的总时长（其余全部成员可证闲置，ms）。 */
  soleMemberBlockedMillis: string;
  /** 由两名及以上成员同时受阻造成组合不完整的区间并集时长（ms，绝不直接相加各成员阻断时长）。 */
  multiMemberOverlapBlockedMillis: string;
  /** 明确区分全员同期在租现象与同单整套成交的口径说明。 */
  coRentedScopeNote: string;
  /** 未被已证阻断、但至少一件成员存在覆盖缺口/部分批次/来源冲突而无法证明同时闲置的时长。 */
  unprovenMillis: string;
  /** 严格互斥且可核对至 totalMillis 的组合时间构成。 */
  timelinePartition: CompositionTimelinePartition;
  /** 仅当 unprovenMillis === "0" 且 totalMillis > 0 且全员完整可核时返回同时闲置占比；零分母或有缺口时返回 null。 */
  simultaneousIdlePercent: number | null;
  provableComplete: boolean;
  unprovenReasons: string[];
  members: CompositionMemberEfficiency[];
  imbalance: CompositionUtilizationImbalance;
}

export interface CompositionBottleneckFinding {
  id: string;
  kind: CompositionBottleneckKind;
  severity: "warning" | "info" | "error";
  /** 标记该提示是否为默认参考观察口径（非租户正式政策）或纯数据异常/缺口提示。 */
  isObservationHint: boolean;
  revision: number;
  window: { startAt: string; endAt: string };
  evidenceCompleteness: "complete" | "partial" | "missing";
  memberKind?: "asset" | "lot";
  memberId?: string;
  memberLabel?: string;
  itemGroupId?: string;
  locationId?: string;
  /** 诊断对象是否存在历史跨店/调拨或地点不明，决定候补联查是否允许自动带入历史地点筛选。 */
  historicalLocationAmbiguous?: boolean;
  /** 利用率不均衡诊断中供经营者明确选择的最高/最低成员目标。 */
  imbalanceTargets?: Array<{
    role: "highest" | "lowest";
    kind: "asset" | "lot";
    id: string;
    label: string;
    utilizationPercent: number;
    itemGroupId?: string;
    locationId?: string;
    historicalLocationAmbiguous: boolean;
  }>;
  currency?: string;
  taxBasis?: CompositionTaxBasis;
  metrics: {
    durationMillis?: string;
    soleBlockingMillis?: string;
    blockedWhileOthersIdleMillis?: string;
    sharePercent?: number;
    spreadPercent?: number;
    highestPercent?: number;
    lowestPercent?: number;
    highestLabel?: string;
    lowestLabel?: string;
    rawPercent?: number;
    rent?: number | null;
    rentMissing?: boolean;
    rentNegativeAdjustment?: boolean;
    maintenanceExpense?: number | null;
    contribution?: number | null;
    depreciation?: number | null;
    afterDepreciation?: number | null;
    capital?: number | null;
    netCash?: number | null;
    unassignedCount?: number;
  };
  blockerKinds: CompositionBlockerKind[];
  coIdlePartners: CompositionCoIdlePartner[];
  relevantWindows: CompositionBlockingWindow[];
  /** 合并后阻断区间真实总数，防止把前若干段误作全部时段。 */
  totalRelevantWindowCount: number;
  evidenceGaps: string[];
  /** 严格按时间区间与阻断类型匹配的原件来源，绝不截取无关历史前 N 条。 */
  evidenceSources: CompositionEvidenceSource[];
  /** 匹配到的原件真实总数。 */
  totalEvidenceSourceCount: number;
}

const RENT_EVIDENCE_GAP_CODES = new Set([
  "line_unconfirmed",
  "original_missing",
  "original_conflict",
  "period_unverified",
  "fee_unlinked",
  "lot_order_unlinked",
  "partial_quantity",
  "source_changed",
  "source_conflict",
  "crosses_revision",
  "membership_unverified",
  "service_interval_unverified",
  "currency_missing",
  "not_closed",
]);

function parseBigIntMillis(value: string | null | undefined): bigint | null {
  if (value == null || !/^\d+$/u.test(value)) return null;
  return BigInt(value);
}

function roundPercent(numerator: bigint, denominator: bigint): number | null {
  if (denominator <= 0n) return null;
  return Number((numerator * 10000n + denominator / 2n) / denominator) / 100;
}

function emptyBlockerMap(): Record<CompositionBlockerKind, bigint> {
  return { rented: 0n, reserved: 0n, buffer: 0n, maintenance: 0n, control: 0n, transit: 0n, disabled: 0n };
}

function serializeBlockerMap(map: Record<CompositionBlockerKind, bigint>): Record<CompositionBlockerKind, string> {
  return {
    rented: map.rented.toString(),
    reserved: map.reserved.toString(),
    buffer: map.buffer.toString(),
    maintenance: map.maintenance.toString(),
    control: map.control.toString(),
    transit: map.transit.toString(),
    disabled: map.disabled.toString(),
  };
}

function memberAuthoritativeRate(result: AssetUtilization | null): number | null {
  if (!result || result.status !== "complete") return null;
  if (!/^[1-9]\d*$/u.test(result.quantityMillis.registered)) return null;
  const rate = result.utilizationPercent;
  return rate != null && Number.isFinite(rate) && rate >= 0 && rate <= 100 ? rate : null;
}

type ParsedSlice = { startMs: number; endMs: number; slice: AssetTimeSlice };
type SliceEvaluation =
  | { state: "idle_ready" }
  | { state: "blocked"; blockers: CompositionBlockerKind[] }
  | { state: "unproven"; reasons: string[] };

function evaluateParsedSlice(
  member: CompositionUtilizationView["intervals"][number]["members"][number],
  slice: AssetTimeSlice | undefined,
): SliceEvaluation {
  if (member.gap) return { state: "unproven", reasons: [member.gap] };
  if (!member.result || !slice) return { state: "unproven", reasons: ["history_missing"] };
  if (slice.issues.length > 0) {
    const concreteBlockers = COMPOSITION_BLOCKER_KINDS.filter(kind => slice.quantities[kind] > 0);
    if (
      slice.quantities.registered > 0
      && concreteBlockers.length > 0
      && slice.quantities.registered - Math.max(...concreteBlockers.map(k => slice.quantities[k])) < member.quantity
    ) {
      return { state: "blocked", blockers: concreteBlockers };
    }
    return { state: "unproven", reasons: slice.issues };
  }
  if (slice.quantities.registered < member.quantity) {
    return { state: "blocked", blockers: ["disabled"] };
  }
  if (!slice.overlap && slice.idle !== null && slice.idle >= member.quantity) {
    return { state: "idle_ready" };
  }
  const blockers = COMPOSITION_BLOCKER_KINDS.filter(kind => slice.quantities[kind] > 0);
  if (blockers.length > 0 && (slice.idle === null || slice.idle < member.quantity)) {
    return { state: "blocked", blockers };
  }
  return { state: "unproven", reasons: [slice.overlap ? "source_conflict" : "history_missing"] };
}

/** 从成员全部原件来源中，按排序双指针 O((W + F) log(W + F)) 筛选与指定时间窗口及阻断类型实际相交的原件依据。 */
function matchRelevantSources(
  sources: readonly AssetTimeFact[],
  windows: readonly { startAt: string; endAt: string }[],
  allowedKinds: ReadonlySet<CompositionBlockerKind>,
): CompositionEvidenceSource[] {
  if (!sources.length || !windows.length || !allowedKinds.size) return [];
  const rawWindows = windows
    .map(w => ({ start: Date.parse(w.startAt), end: Date.parse(w.endAt) }))
    .filter(w => Number.isFinite(w.start) && Number.isFinite(w.end) && w.end > w.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  if (!rawWindows.length) return [];
  // 合并重叠/相邻查询窗口，保证单调递增以便双指针扫描。
  const mergedWindows: Array<{ start: number; end: number }> = [rawWindows[0]];
  for (let i = 1; i < rawWindows.length; i++) {
    const cur = rawWindows[i];
    const last = mergedWindows[mergedWindows.length - 1];
    if (cur.start <= last.end) last.end = Math.max(last.end, cur.end);
    else mergedWindows.push({ ...cur });
  }

  const parsedSources: Array<{ start: number; end: number; src: AssetTimeFact & { kind: CompositionBlockerKind } }> = [];
  for (const src of sources) {
    if (src.kind === "registered" || !allowedKinds.has(src.kind)) continue;
    const sStart = Date.parse(src.startAt);
    const sEnd = Date.parse(src.endAt);
    if (!Number.isFinite(sStart) || !Number.isFinite(sEnd) || sEnd <= sStart) continue;
    parsedSources.push({ start: sStart, end: sEnd, src: src as AssetTimeFact & { kind: CompositionBlockerKind } });
  }
  parsedSources.sort((a, b) => a.start - b.start || a.end - b.end);

  const matched: CompositionEvidenceSource[] = [];
  const seen = new Set<string>();
  let wIdx = 0;
  for (const { start, end, src } of parsedSources) {
    while (wIdx < mergedWindows.length && mergedWindows[wIdx].end <= start) wIdx++;
    if (wIdx >= mergedWindows.length) break;
    if (mergedWindows[wIdx].start >= end) continue;
    const key = `${src.kind}:${src.sourceId}:${src.startAt}:${src.endAt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    matched.push({ kind: src.kind, sourceId: src.sourceId, startAt: src.startAt, endAt: src.endAt });
  }
  return matched;
}

/** 对单个组合版本的利用率区间执行排序边界+游标扫描，输出同时可证闲置、并集阻断、历史地点一致性与不均衡指标。 */
export function analyzeCompositionIntervalEfficiency(
  interval: CompositionUtilizationView["intervals"][number],
  memberMeta?: ReadonlyMap<string, { itemGroupId: string; locationId: string }>,
): CompositionIntervalEfficiency {
  const startMs = Date.parse(interval.startAt);
  const endMs = Date.parse(interval.endAt);
  const totalMillis = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs ? BigInt(endMs - startMs) : 0n;

  const memberCount = interval.members.length;
  const parsedByMember: ParsedSlice[][] = Array.from({ length: memberCount }, () => []);
  const boundarySet = new Set<number>();
  if (Number.isFinite(startMs)) boundarySet.add(startMs);
  if (Number.isFinite(endMs)) boundarySet.add(endMs);

  for (let m = 0; m < memberCount; m++) {
    const rawSlices = interval.members[m].result?.slices ?? [];
    const parsed: ParsedSlice[] = [];
    for (const slice of rawSlices) {
      const a = Date.parse(slice.startAt);
      const b = Date.parse(slice.endAt);
      if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) continue;
      parsed.push({ startMs: a, endMs: b, slice });
      if (a > startMs && a < endMs) boundarySet.add(a);
      if (b > startMs && b < endMs) boundarySet.add(b);
    }
    parsed.sort((x, y) => x.startMs - y.startMs || x.endMs - y.endMs);
    parsedByMember[m] = parsed;
  }

  const boundaries = [...boundarySet].sort((a, b) => a - b);
  const cursors = new Array<number>(memberCount).fill(0);

  const blocking = Array.from({ length: memberCount }, () => 0n);
  const soleBlocking = Array.from({ length: memberCount }, () => 0n);
  const blockedWithIdle = Array.from({ length: memberCount }, () => 0n);
  const blockerMaps = Array.from({ length: memberCount }, () => emptyBlockerMap());
  // 扁平 M×M BigInt 矩阵累计伴随闲置时长，避免热循环中频繁读写嵌套 Map。
  const coIdleMatrix = new Array<bigint>(memberCount * memberCount).fill(0n);
  const rawBlockingWindows: Array<Array<{ startMs: number; endMs: number; blockers: CompositionBlockerKind[]; sole: boolean; partnerIds: string[] }>> =
    Array.from({ length: memberCount }, () => []);

  // 并集占用统计（严格区分单件并集与批次不确定性，防止维修+管控双计）
  const maintOrControlUnion: Array<bigint | null> = Array.from({ length: memberCount }, () => 0n);
  const unavailableUnion: Array<bigint | null> = Array.from({ length: memberCount }, () => 0n);
  const hasOverlap = new Array<boolean>(memberCount).fill(false);

  const unprovenReasons = new Set<string>();
  let simultaneousIdleMillis = 0n;
  let allMembersFullQtyCoRentedMillis = 0n;
  let partialMembersOrQtyRentedMillis = 0n;
  let reservedNotDeliveredMillis = 0n;
  let restrictedOnlyBlockedMillis = 0n;
  let restrictedUnavailableMillis = 0n;
  let overlappingRestrictionAndRentalMillis = 0n;
  let incompleteIntervalMillis = 0n;
  let soleMemberBlockedMillis = 0n;
  let multiMemberOverlapBlockedMillis = 0n;
  let unprovenMillis = 0n;

  for (let i = 0; i + 1 < boundaries.length; i++) {
    const a = boundaries[i];
    const b = boundaries[i + 1];
    if (b <= a) continue;
    const dur = BigInt(b - a);

    const evals: SliceEvaluation[] = new Array(memberCount);
    let fullQtyRentedCount = 0;
    let anyRentedShortageOrActive = false;
    let anyReservedBlocking = false;
    let anyRestrictionBlockingKit = false;
    let anyCoverageMissing = false;

    for (let m = 0; m < memberCount; m++) {
      const list = parsedByMember[m];
      while (cursors[m] < list.length && list[cursors[m]].endMs <= a) {
        cursors[m]++;
      }
      const candidate = cursors[m] < list.length ? list[cursors[m]] : undefined;
      const activeSlice = candidate && candidate.startMs <= a && candidate.endMs >= b ? candidate.slice : undefined;
      evals[m] = evaluateParsedSlice(interval.members[m], activeSlice);

      // 严格结合组合要求数量与剩余可用量判断：
      // - 部分入组（member.gap === "partial_quantity"）绝不拿整个批次出租数量证明组合份额在租；
      // - 共池批次（如 10 块电池组合仅需 2 块）：若 1 块维修而 9 块闲置（idle >= 2），维修不影响整套可用，不误判为受限；
      // - 仅当可用量 idle < req 且非出租限制（维修/管控/在途/停用或退出后在册余量 < req）实际压缩了可用余量时，计入受限时长。
      if (!activeSlice || interval.members[m].gap !== null || activeSlice.idle === null || activeSlice.issues.length > 0) {
        anyCoverageMissing = true;
      } else {
        const q = activeSlice.quantities;
        const req = interval.members[m].quantity;
        const idleQty = activeSlice.idle;
        if (q.rented >= req) {
          fullQtyRentedCount++;
          anyRentedShortageOrActive = true;
        } else if (q.rented > 0) {
          anyRentedShortageOrActive = true;
        }
        if (idleQty < req) {
          if (q.reserved > 0) anyReservedBlocking = true;
          const nonRentalRestrictionQty = q.maintenance + q.control + q.transit + q.disabled + q.buffer;
          if (q.registered < req || nonRentalRestrictionQty > 0) {
            anyRestrictionBlockingKit = true;
          }
        }
      }

      // 逐成员按原子切片核定维修/管控并集与不可用并集
      if (activeSlice && !interval.members[m].gap) {
        const q = activeSlice.quantities;
        const isSerialized = interval.members[m].kind === "asset";
        const maintActive = q.maintenance > 0;
        const controlActive = q.control > 0;
        const unavailableKinds = (["maintenance", "control", "transit", "disabled"] as const).filter(k => q[k] > 0);
        if ((maintActive && controlActive) || unavailableKinds.length > 1 || activeSlice.overlap) {
          hasOverlap[m] = true;
        }
        if (maintActive || controlActive) {
          if (isSerialized) {
            if (maintOrControlUnion[m] !== null) maintOrControlUnion[m] = maintOrControlUnion[m]! + dur;
          } else if (maintActive && controlActive) {
            // 数量批次同时存在维修和管控，无法证明是否指向同一批件，保留不确定性
            maintOrControlUnion[m] = null;
          } else if (maintOrControlUnion[m] !== null) {
            const qty = BigInt(maintActive ? q.maintenance : q.control);
            maintOrControlUnion[m] = maintOrControlUnion[m]! + dur * qty;
          }
        }
        if (unavailableKinds.length > 0) {
          if (isSerialized) {
            if (unavailableUnion[m] !== null) unavailableUnion[m] = unavailableUnion[m]! + dur;
          } else if (unavailableKinds.length > 1 || activeSlice.overlap) {
            unavailableUnion[m] = null;
          } else if (unavailableUnion[m] !== null) {
            unavailableUnion[m] = unavailableUnion[m]! + dur * BigInt(q[unavailableKinds[0]]);
          }
        }
      }
    }

    const blockedIndices: number[] = [];
    const idleIndices: number[] = [];
    for (let idx = 0; idx < memberCount; idx++) {
      const ev = evals[idx];
      if (ev.state === "idle_ready") idleIndices.push(idx);
      else if (ev.state === "blocked") blockedIndices.push(idx);
      else for (const reason of ev.reasons) unprovenReasons.add(reason);
    }

    if (anyRestrictionBlockingKit) {
      restrictedUnavailableMillis += dur;
      if (anyRentedShortageOrActive) overlappingRestrictionAndRentalMillis += dur;
    }

    // 严格互斥时间划分：每个原子区间唯一落入 6 个互斥桶之一，确保总和可精确核对至 totalMillis。
    if (memberCount > 0 && idleIndices.length === memberCount) {
      simultaneousIdleMillis += dur;
    } else if (anyCoverageMissing && blockedIndices.length === 0) {
      unprovenMillis += dur;
    } else if (blockedIndices.length > 0) {
      incompleteIntervalMillis += dur;
      if (blockedIndices.length === 1 && idleIndices.length === memberCount - 1) {
        soleMemberBlockedMillis += dur;
      } else if (blockedIndices.length >= 2) {
        multiMemberOverlapBlockedMillis += dur;
      }
      if (!anyCoverageMissing && fullQtyRentedCount === memberCount) {
        allMembersFullQtyCoRentedMillis += dur;
      } else if (anyRentedShortageOrActive) {
        partialMembersOrQtyRentedMillis += dur;
      } else if (anyReservedBlocking) {
        reservedNotDeliveredMillis += dur;
      } else {
        restrictedOnlyBlockedMillis += dur;
      }

      for (const idx of blockedIndices) {
        const ev = evals[idx];
        if (ev.state !== "blocked") continue;
        blocking[idx] += dur;
        for (const kind of ev.blockers) blockerMaps[idx][kind] += dur;
        const isSole = blockedIndices.length === 1 && idleIndices.length === memberCount - 1;
        if (isSole) soleBlocking[idx] += dur;
        const partnerIds: string[] = [];
        if (idleIndices.length > 0) {
          blockedWithIdle[idx] += dur;
          const rowOffset = idx * memberCount;
          for (const partnerIdx of idleIndices) {
            coIdleMatrix[rowOffset + partnerIdx] += dur;
            const partner = interval.members[partnerIdx];
            partnerIds.push(`${partner.kind}:${partner.id}`);
          }
        }
        const winList = rawBlockingWindows[idx];
        const last = winList.at(-1);
        const sameBlockers = last && last.endMs === a && last.sole === isSole
          && last.blockers.length === ev.blockers.length
          && last.blockers.every((k, pos) => k === ev.blockers[pos])
          && last.partnerIds.length === partnerIds.length
          && last.partnerIds.every((id, pos) => id === partnerIds[pos]);
        if (sameBlockers && last) {
          last.endMs = b;
        } else {
          winList.push({ startMs: a, endMs: b, blockers: [...ev.blockers], sole: isSole, partnerIds });
        }
      }
    } else {
      unprovenMillis += dur;
    }
  }

  const members: CompositionMemberEfficiency[] = interval.members.map((member, idx) => {
    const result = member.result;
    const rate = memberAuthoritativeRate(result);
    const reg = parseBigIntMillis(result?.quantityMillis.registered) ?? 0n;
    const rented = parseBigIntMillis(result?.quantityMillis.rented) ?? 0n;
    const reserved = parseBigIntMillis(result?.quantityMillis.reserved) ?? 0n;
    const buffer = parseBigIntMillis(result?.quantityMillis.buffer) ?? 0n;
    const idle = parseBigIntMillis(result?.quantityMillis.idle);
    const maint = parseBigIntMillis(result?.quantityMillis.maintenance) ?? 0n;
    const control = parseBigIntMillis(result?.quantityMillis.control) ?? 0n;
    const transit = parseBigIntMillis(result?.quantityMillis.transit) ?? 0n;
    const disabled = parseBigIntMillis(result?.quantityMillis.disabled) ?? 0n;
    const complete = result?.status === "complete" && reg > 0n;
    const rawPercent = result?.rawPercent ?? null;
    const overCapacityAnomaly =
      (rawPercent !== null && rawPercent > 100)
      || result?.status === "conflict"
      || Boolean(result?.gaps.some(g => g.reason === "over_capacity" || g.reason === "overlapping_rent"));

    const evidenceGaps = new Set<string>();
    if (member.gap) evidenceGaps.add(member.gap);
    for (const gap of result?.gaps ?? []) evidenceGaps.add(gap.reason);

    const evidenceCompleteness: CompositionMemberEfficiency["evidenceCompleteness"] =
      member.gap || !result || result.status === "missing"
        ? "missing"
        : result.status === "complete" && evidenceGaps.size === 0
          ? "complete"
          : "partial";

    const rowOffset = idx * memberCount;
    const partnerPairs: Array<[number, bigint]> = [];
    for (let p = 0; p < memberCount; p++) {
      const ms = coIdleMatrix[rowOffset + p];
      if (ms > 0n) partnerPairs.push([p, ms]);
    }
    const partners: CompositionCoIdlePartner[] = partnerPairs
      .sort((x, y) => (y[1] > x[1] ? 1 : y[1] < x[1] ? -1 : x[0] - y[0]))
      .map(([partnerIdx, ms]) => {
        const partner = interval.members[partnerIdx];
        return { kind: partner.kind, id: partner.id, label: partner.label, coIdleMillis: ms.toString() };
      });

    const blockingWindows: CompositionBlockingWindow[] = [...rawBlockingWindows[idx]]
      .sort((x, y) => (y.endMs - y.startMs) - (x.endMs - x.startMs) || x.startMs - y.startMs)
      .slice(0, 10)
      .map(w => ({
        startAt: new Date(w.startMs).toISOString(),
        endAt: new Date(w.endMs).toISOString(),
        blockers: w.blockers,
        sole: w.sole,
        coIdlePartnerIds: w.partnerIds,
      }));

    const unionMaint = maintOrControlUnion[idx];
    const unionUnavail = unavailableUnion[idx];
    const meta = memberMeta?.get(`${member.kind}:${member.id}`);
    const locationSet = new Set<string>();
    let hasTransitFact = transit > 0n;
    let hasMissingLocationGap = evidenceGaps.has("location_missing");
    for (const src of result?.sources ?? []) {
      if (src.kind === "transit") hasTransitFact = true;
      if (src.locationId) locationSet.add(src.locationId);
    }
    const observedLocations = [...locationSet].sort();
    // 历史地点严格以时段内来源实际记录为准：缺少历史地点依据、多地点或存在调拨在途均视为地点不明，绝不拿今日地点冒充。
    const provenHistoricalLocationId =
      !hasTransitFact && !hasMissingLocationGap && observedLocations.length === 1
        ? observedLocations[0]
        : null;
    const historicalLocationAmbiguous = provenHistoricalLocationId === null;

    return {
      kind: member.kind,
      id: member.id,
      label: member.label,
      unit: member.unit,
      quantity: member.quantity,
      itemGroupId: meta?.itemGroupId,
      locationId: provenHistoricalLocationId ?? meta?.locationId,
      observedLocations,
      provenHistoricalLocationId,
      historicalLocationAmbiguous,
      gap: member.gap,
      status: member.gap ? "blocked" : result?.status ?? "missing",
      utilizationPercent: rate,
      rawPercent,
      overCapacityAnomaly,
      registeredMillis: reg.toString(),
      rentedMillis: rented.toString(),
      reservedMillis: reserved.toString(),
      bufferMillis: buffer.toString(),
      idleMillis: idle === null ? null : idle.toString(),
      maintenanceMillis: maint.toString(),
      controlMillis: control.toString(),
      transitMillis: transit.toString(),
      disabledMillis: disabled.toString(),
      maintenanceOrControlUnionMillis: unionMaint === null ? null : unionMaint.toString(),
      unavailableUnionMillis: unionUnavail === null ? null : unionUnavail.toString(),
      hasOverlappingBlockers: hasOverlap[idx],
      idleSharePercent: complete && idle !== null ? roundPercent(idle, reg) : null,
      maintenanceOrControlSharePercent: complete && unionMaint !== null ? roundPercent(unionMaint, reg) : null,
      blockingMillis: blocking[idx].toString(),
      soleBlockingMillis: soleBlocking[idx].toString(),
      blockedWhileOthersIdleMillis: blockedWithIdle[idx].toString(),
      blockerBreakdownMillis: serializeBlockerMap(blockerMaps[idx]),
      coIdlePartners: partners,
      blockingWindows,
      totalBlockingWindowCount: rawBlockingWindows[idx].length,
      evidenceGaps: [...evidenceGaps].sort(),
      evidenceCompleteness,
    };
  });

  const completeRated = members.filter(
    (m): m is CompositionMemberEfficiency & { utilizationPercent: number } => m.utilizationPercent !== null,
  );
  let highest: CompositionUtilizationImbalance["highest"] = null;
  let lowest: CompositionUtilizationImbalance["lowest"] = null;
  for (const m of completeRated) {
    if (!highest || m.utilizationPercent > highest.utilizationPercent) {
      highest = {
        kind: m.kind,
        id: m.id,
        label: m.label,
        utilizationPercent: m.utilizationPercent,
        itemGroupId: m.itemGroupId,
        locationId: m.locationId,
        historicalLocationAmbiguous: m.historicalLocationAmbiguous,
      };
    }
    if (!lowest || m.utilizationPercent < lowest.utilizationPercent) {
      lowest = {
        kind: m.kind,
        id: m.id,
        label: m.label,
        utilizationPercent: m.utilizationPercent,
        itemGroupId: m.itemGroupId,
        locationId: m.locationId,
        historicalLocationAmbiguous: m.historicalLocationAmbiguous,
      };
    }
  }
  const spreadPercent =
    completeRated.length >= 2 && highest && lowest
      ? Math.round((highest.utilizationPercent - lowest.utilizationPercent) * 100) / 100
      : null;

  const provableComplete = unprovenMillis === 0n && totalMillis > 0n && members.every(m => m.gap === null && m.status === "complete");

  const partitionSum =
    simultaneousIdleMillis
    + allMembersFullQtyCoRentedMillis
    + partialMembersOrQtyRentedMillis
    + reservedNotDeliveredMillis
    + restrictedOnlyBlockedMillis
    + unprovenMillis;

  return {
    revision: interval.revision,
    label: interval.label,
    startAt: interval.startAt,
    endAt: interval.endAt,
    totalMillis: totalMillis.toString(),
    simultaneousIdleMillis: simultaneousIdleMillis.toString(),
    allMembersFullQtyCoRentedMillis: allMembersFullQtyCoRentedMillis.toString(),
    partialMembersOrQtyRentedMillis: partialMembersOrQtyRentedMillis.toString(),
    coRentedOverlapMillis: allMembersFullQtyCoRentedMillis.toString(),
    splitRentedMillis: partialMembersOrQtyRentedMillis.toString(),
    reservedNotDeliveredMillis: reservedNotDeliveredMillis.toString(),
    restrictedUnavailableMillis: restrictedUnavailableMillis.toString(),
    incompleteIntervalMillis: incompleteIntervalMillis.toString(),
    soleMemberBlockedMillis: soleMemberBlockedMillis.toString(),
    multiMemberOverlapBlockedMillis: multiMemberOverlapBlockedMillis.toString(),
    coRentedScopeNote:
      "全员同时足量在租仅反映历史同期在租现象，不同订单各自租走不同成员不代表整套共同成交；实际同单足量共同持有请以履约分析为准。",
    unprovenMillis: unprovenMillis.toString(),
    timelinePartition: {
      simultaneousIdleMillis: simultaneousIdleMillis.toString(),
      allMembersFullQtyCoRentedMillis: allMembersFullQtyCoRentedMillis.toString(),
      partialMembersOrQtyRentedMillis: partialMembersOrQtyRentedMillis.toString(),
      reservedNotDeliveredMillis: reservedNotDeliveredMillis.toString(),
      restrictedOnlyBlockedMillis: restrictedOnlyBlockedMillis.toString(),
      unprovenMillis: unprovenMillis.toString(),
      totalMillis: totalMillis.toString(),
      reconcilesToTotal: partitionSum === totalMillis,
      overlappingRestrictionAndRentalMillis: overlappingRestrictionAndRentalMillis.toString(),
    },
    simultaneousIdlePercent: provableComplete ? roundPercent(simultaneousIdleMillis, totalMillis) : null,
    provableComplete,
    unprovenReasons: [...unprovenReasons].sort(),
    members,
    imbalance: {
      completeMemberCount: completeRated.length,
      incompleteMemberCount: members.length - completeRated.length,
      highest,
      lowest,
      spreadPercent,
      notableSpread: spreadPercent !== null && spreadPercent >= COMPOSITION_OBSERVATION_HINTS.imbalanceSpreadPercent,
    },
  };
}

/**
 * 结合成员时间效率与同源期间财务事实生成可核验的经营诊断列表。
 * - 所有固定比例阈值仅标示为参考观察提示（isObservationHint = true），不冒充租户正式经营政策；
 * - 严格按时间区间与阻断类型关联实际原件，绝不截取全部历史前 N 条充当证明；
 * - 严格区分租金依据缺失、负向租金更正与真实零租金，缺依据绝不判为零收入或投资失败；
 * - 异常超 100% 原始比值与来源冲突独立呈现，不截断或补零。
 */
export function diagnoseCompositionBottlenecks(
  accounting: CompositionAccountingView,
  efficiency: CompositionIntervalEfficiency | null,
  interval?: CompositionUtilizationView["intervals"][number] | null,
): CompositionBottleneckFinding[] {
  const findings: CompositionBottleneckFinding[] = [];
  const accountingByKey = new Map<string, CompositionAccountingMember>(
    accounting.members.map(m => [`${m.source.kind}:${m.source.id}`, m]),
  );
  const sourcesByKey = new Map<string, readonly AssetTimeFact[]>(
    (interval?.members ?? []).map(m => [`${m.kind}:${m.id}`, m.result?.sources ?? []]),
  );
  const defaultWindow = {
    startAt: efficiency?.startAt ?? accounting.startAt,
    endAt: efficiency?.endAt ?? accounting.endAt,
  };

  if (efficiency) {
    const total = parseBigIntMillis(efficiency.totalMillis) ?? 0n;
    const minSoleMs = BigInt(COMPOSITION_OBSERVATION_HINTS.blockerSoleMinMillis);
    const minMaintMs = BigInt(COMPOSITION_OBSERVATION_HINTS.maintenanceMinMillis);

    for (const member of efficiency.members) {
      const key = `${member.kind}:${member.id}`;
      const acc = accountingByKey.get(key);
      const rawSources = sourcesByKey.get(key) ?? [];

      // 0. 原始利用率异常 >100% 或来源冲突（严禁截断或掩盖）
      if (member.overCapacityAnomaly) {
        const matchedAnomalySources = matchRelevantSources(rawSources, [defaultWindow], new Set(["rented"]));
        findings.push({
          id: `anomaly:${key}`,
          kind: "utilization_anomaly",
          severity: "error",
          isObservationHint: false,
          revision: accounting.revision,
          window: defaultWindow,
          evidenceCompleteness: member.evidenceCompleteness,
          memberKind: member.kind,
          memberId: member.id,
          memberLabel: member.label,
          itemGroupId: acc?.source.itemGroupId ?? member.itemGroupId,
          locationId: member.provenHistoricalLocationId ?? undefined,
          historicalLocationAmbiguous: member.historicalLocationAmbiguous,
          metrics: {
            rawPercent: member.rawPercent ?? undefined,
            durationMillis: member.rentedMillis,
          },
          blockerKinds: ["rented"],
          coIdlePartners: [],
          relevantWindows: member.blockingWindows.slice(0, 5),
          totalRelevantWindowCount: member.totalBlockingWindowCount,
          evidenceGaps: member.evidenceGaps,
          evidenceSources: matchedAnomalySources.slice(0, 12),
          totalEvidenceSourceCount: matchedAnomalySources.length,
        });
      }

      // 1. 影响组合完整性的成员（伴随其他成员可证闲置，或唯一阻断）
      const sole = parseBigIntMillis(member.soleBlockingMillis) ?? 0n;
      const coIdle = parseBigIntMillis(member.blockedWhileOthersIdleMillis) ?? 0n;
      const blockShare = total > 0n ? roundPercent(coIdle, total) : null;
      if (
        coIdle > 0n
        && ((blockShare !== null && blockShare >= COMPOSITION_OBSERVATION_HINTS.blockerCoIdleSharePercent) || sole >= minSoleMs)
      ) {
        const activeBlockers = COMPOSITION_BLOCKER_KINDS.filter(k => (parseBigIntMillis(member.blockerBreakdownMillis[k]) ?? 0n) > 0n);
        const coIdleWindows = member.blockingWindows.filter(w => w.coIdlePartnerIds.length > 0);
        const matchedSources = matchRelevantSources(rawSources, coIdleWindows, new Set(activeBlockers));
        findings.push({
          id: `blocker:${key}`,
          kind: "kit_completeness_blocker",
          severity: sole > 0n ? "error" : "warning",
          isObservationHint: true,
          revision: accounting.revision,
          window: defaultWindow,
          evidenceCompleteness: member.evidenceCompleteness,
          memberKind: member.kind,
          memberId: member.id,
          memberLabel: member.label,
          itemGroupId: acc?.source.itemGroupId ?? member.itemGroupId,
          locationId: member.provenHistoricalLocationId ?? undefined,
          historicalLocationAmbiguous: member.historicalLocationAmbiguous,
          metrics: {
            durationMillis: member.blockingMillis,
            soleBlockingMillis: member.soleBlockingMillis,
            blockedWhileOthersIdleMillis: member.blockedWhileOthersIdleMillis,
            sharePercent: blockShare ?? undefined,
          },
          blockerKinds: activeBlockers,
          coIdlePartners: member.coIdlePartners,
          relevantWindows: coIdleWindows.slice(0, 5),
          totalRelevantWindowCount: coIdleWindows.length,
          evidenceGaps: member.evidenceGaps,
          evidenceSources: matchedSources.slice(0, 12),
          totalEvidenceSourceCount: matchedSources.length,
        });
      }

      // 2. 维修养护/管控时间较长（使用有据区间并集，绝不简单把 maintenance + control 相加）
      const unionMaint = parseBigIntMillis(member.maintenanceOrControlUnionMillis);
      const maintSingle = parseBigIntMillis(member.maintenanceMillis) ?? 0n;
      const controlSingle = parseBigIntMillis(member.controlMillis) ?? 0n;
      const effectiveMaintDuration = unionMaint ?? (maintSingle >= controlSingle ? maintSingle : controlSingle);
      const maintShare = member.maintenanceOrControlSharePercent;
      if (
        effectiveMaintDuration > 0n
        && ((maintShare !== null && maintShare >= COMPOSITION_OBSERVATION_HINTS.maintenanceUnionSharePercent)
          || effectiveMaintDuration >= minMaintMs)
      ) {
        const maintBlockers: CompositionBlockerKind[] = [
          ...(maintSingle > 0n ? (["maintenance"] as const) : []),
          ...(controlSingle > 0n ? (["control"] as const) : []),
        ];
        const maintWindows = member.blockingWindows.filter(w => w.blockers.includes("maintenance") || w.blockers.includes("control"));
        const targetWindows = maintWindows.length ? maintWindows : [defaultWindow];
        const matchedSources = matchRelevantSources(rawSources, targetWindows, new Set(maintBlockers));
        findings.push({
          id: `maintenance:${key}`,
          kind: "long_maintenance",
          severity: "warning",
          isObservationHint: true,
          revision: accounting.revision,
          window: defaultWindow,
          evidenceCompleteness: unionMaint === null ? "partial" : member.evidenceCompleteness,
          memberKind: member.kind,
          memberId: member.id,
          memberLabel: member.label,
          itemGroupId: acc?.source.itemGroupId ?? member.itemGroupId,
          locationId: member.provenHistoricalLocationId ?? undefined,
          historicalLocationAmbiguous: member.historicalLocationAmbiguous,
          metrics: {
            durationMillis: unionMaint === null ? undefined : unionMaint.toString(),
            sharePercent: maintShare ?? undefined,
          },
          blockerKinds: maintBlockers,
          coIdlePartners: [],
          relevantWindows: maintWindows.slice(0, 5),
          totalRelevantWindowCount: maintWindows.length,
          evidenceGaps: unionMaint === null ? [...new Set([...member.evidenceGaps, "source_conflict"])] : member.evidenceGaps,
          evidenceSources: matchedSources.slice(0, 12),
          totalEvidenceSourceCount: matchedSources.length,
        });
      }

      // 3. 长期闲置观察提示（仅基于 complete 且可证闲置时长）
      if (member.idleSharePercent !== null && member.idleSharePercent >= COMPOSITION_OBSERVATION_HINTS.idleHighSharePercent && member.idleMillis) {
        findings.push({
          id: `idle:${key}`,
          kind: "long_idle",
          severity: "info",
          isObservationHint: true,
          revision: accounting.revision,
          window: defaultWindow,
          evidenceCompleteness: member.evidenceCompleteness,
          memberKind: member.kind,
          memberId: member.id,
          memberLabel: member.label,
          itemGroupId: acc?.source.itemGroupId ?? member.itemGroupId,
          locationId: member.provenHistoricalLocationId ?? undefined,
          historicalLocationAmbiguous: member.historicalLocationAmbiguous,
          metrics: {
            durationMillis: member.idleMillis,
            sharePercent: member.idleSharePercent,
          },
          blockerKinds: [],
          coIdlePartners: [],
          relevantWindows: [],
          totalRelevantWindowCount: 0,
          evidenceGaps: member.evidenceGaps,
          evidenceSources: [],
          totalEvidenceSourceCount: 0,
        });
      }
    }

    // 4. 成员利用率差异明显（仅在至少 2 件完整覆盖成员之间比较，标示参考提示口径，并提供明确成员选择入口）
    if (efficiency.imbalance.notableSpread && efficiency.imbalance.highest && efficiency.imbalance.lowest && efficiency.imbalance.spreadPercent !== null) {
      findings.push({
        id: `imbalance:rev-${efficiency.revision}`,
        kind: "utilization_imbalance",
        severity: "warning",
        isObservationHint: true,
        revision: accounting.revision,
        window: defaultWindow,
        evidenceCompleteness: efficiency.imbalance.incompleteMemberCount > 0 ? "partial" : "complete",
        imbalanceTargets: [
          { role: "highest", ...efficiency.imbalance.highest },
          { role: "lowest", ...efficiency.imbalance.lowest },
        ],
        metrics: {
          spreadPercent: efficiency.imbalance.spreadPercent,
          highestPercent: efficiency.imbalance.highest.utilizationPercent,
          lowestPercent: efficiency.imbalance.lowest.utilizationPercent,
          highestLabel: efficiency.imbalance.highest.label,
          lowestLabel: efficiency.imbalance.lowest.label,
        },
        blockerKinds: [],
        coIdlePartners: [],
        relevantWindows: [],
        totalRelevantWindowCount: 0,
        evidenceGaps: efficiency.imbalance.incompleteMemberCount > 0 ? ["history_missing"] : [],
        evidenceSources: [],
        totalEvidenceSourceCount: 0,
      });
    }
  }

  // 5. 投入/折旧负担与当期贡献失衡观察（严格区分租金依据缺失、跨税口径有租金、负向更正与真实零收入）
  for (const member of accounting.members) {
    const key = `${member.source.kind}:${member.source.id}`;
    const hasRentGap =
      member.gaps.some(code => RENT_EVIDENCE_GAP_CODES.has(code))
      || member.unassigned.some(item => item.entry.metric === "rent");
    // 同一币种下若该成员在另一税口径分组中存在正向归属租金，绝不能因为某税口径分组只有养护费用就断言整期无租金收入！
    const currenciesWithRent = new Set(
      member.groups
        .filter(g => g.amounts.rent !== null && g.amounts.rent > 0)
        .map(g => g.currency),
    );
    for (const group of member.groups) {
      const { amounts, expenseBreakdown } = group;
      const hasBurden = (amounts.depreciation ?? 0) > 0 || (amounts.capital ?? 0) > 0 || (expenseBreakdown.maintenanceExpense ?? 0) > 0;
      if (!hasBurden) continue;
      if (amounts.rent === null && (hasRentGap || currenciesWithRent.has(group.currency))) continue;

      const rentNegativeAdjustment = amounts.rent !== null && amounts.rent < 0;
      const verifiedNoRent = amounts.rent === null && !hasRentGap && !currenciesWithRent.has(group.currency);
      const negativeAfterDep = amounts.afterDepreciation !== null && amounts.afterDepreciation < 0;
      const negativeContrib = amounts.contribution !== null && amounts.contribution < 0;
      if (negativeAfterDep || negativeContrib || rentNegativeAdjustment || verifiedNoRent) {
        findings.push({
          id: `burden:${key}:${group.currency}:${group.taxBasis}`,
          kind: "high_burden_low_contribution",
          severity: negativeContrib || negativeAfterDep ? "warning" : "info",
          isObservationHint: true,
          revision: accounting.revision,
          window: defaultWindow,
          evidenceCompleteness: member.gaps.length === 0 ? "complete" : "partial",
          memberKind: member.source.kind,
          memberId: member.source.id,
          memberLabel: member.source.label,
          itemGroupId: member.source.itemGroupId,
          locationId: undefined,
          historicalLocationAmbiguous: true,
          currency: group.currency,
          taxBasis: group.taxBasis,
          metrics: {
            rent: amounts.rent,
            rentMissing: false,
            rentNegativeAdjustment,
            maintenanceExpense: expenseBreakdown.maintenanceExpense,
            contribution: amounts.contribution,
            depreciation: amounts.depreciation,
            afterDepreciation: amounts.afterDepreciation,
            capital: amounts.capital,
            netCash: amounts.netCash,
          },
          blockerKinds: [],
          coIdlePartners: [],
          relevantWindows: [],
          totalRelevantWindowCount: 0,
          evidenceGaps: member.gaps,
          evidenceSources: [],
          totalEvidenceSourceCount: 0,
        });
      }
    }
  }

  // 6. 证据不完整 / 待归属原笔（显式列明缺口，不隐匿或补零）
  const totalUnassigned = accounting.unassignedSummary.reduce((sum, item) => sum + item.count, 0);
  const combinedGaps = new Set<string>(accounting.gaps);
  if (efficiency) {
    for (const reason of efficiency.unprovenReasons) combinedGaps.add(reason);
  }
  if (combinedGaps.size > 0 || totalUnassigned > 0 || (efficiency && !efficiency.provableComplete)) {
    findings.push({
      id: `evidence:rev-${accounting.revision}:${accounting.month}`,
      kind: "evidence_incomplete",
      severity: totalUnassigned > 0 ? "warning" : "info",
      isObservationHint: false,
      revision: accounting.revision,
      window: defaultWindow,
      evidenceCompleteness: totalUnassigned > 0 || combinedGaps.size > 0 ? "partial" : "complete",
      metrics: {
        unassignedCount: totalUnassigned,
        durationMillis: efficiency?.unprovenMillis,
      },
      blockerKinds: [],
      coIdlePartners: [],
      relevantWindows: [],
      totalRelevantWindowCount: 0,
      evidenceGaps: [...combinedGaps].sort(),
      evidenceSources: [],
      totalEvidenceSourceCount: 0,
    });
  }

  return findings;
}

export type { AssetTimeGapReason, CompositionAccountingGroup };
export { ASSET_TIME_KINDS };
