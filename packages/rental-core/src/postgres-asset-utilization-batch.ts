/** 同一获权快照内按实物或库存池合并相邻期间，再按请求地点和原顺序裁剪。间断区间各取期初。 */
import { BadRequestException, ServiceUnavailableException } from "@nestjs/common";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { postgresUtc } from "./postgres-utc";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import { assetUtilizationBounds, calculateAssetUtilization, type AssetTimeRange, type AssetTimeFact, type AssetTimeGap,
  type AssetUtilization, type AssetUtilizationQuery, type AssetUtilizationTarget, type AssetUtilizationWindow,
  type CompositionUtilizationView } from "./asset-utilization";
import { UtilizationHistory, UtilizationReadLimit } from "./asset-utilization-history";
import type { CompositionMemberSource, FixedCompositionEvent } from "./fixed-compositions";

export { UtilizationReadLimit };

type Projection = { index: number; window: AssetUtilizationWindow; target: AssetUtilizationTarget };
type Period = Projection & { start: number; end: number; copies?: Projection[] };
export interface UtilizationRead {
  target: AssetUtilizationTarget;
  history: UtilizationHistory;
  periods: Period[];
  /** 按请求序号记受限窗口。批次只覆盖其在册期间，相邻或嵌套的查询各自核对。 */
  limitedViews: Map<number, AssetTimeRange>;
}

export function utilizationReads(queries: readonly AssetUtilizationQuery[], asOf: string) {
  const objects = new Map<string, { target: AssetUtilizationTarget; byWindow: Map<string, Period> }>();
  const bounds = new Map<string, ReturnType<typeof assetUtilizationBounds>>();
  for (const [index, { startAt, endAt, ...target }] of queries.entries()) {
    const key = JSON.stringify(target.kind === "stock" ? [target.kind, target.itemGroupId, target.locationId]
      : [target.kind, target.kind === "lot" ? target.lotId : target.assetId]);
    const window = { startAt, endAt, asOf };
    const range = JSON.stringify([startAt, endAt]);
    let times = bounds.get(range);
    if (!times) {
      times = assetUtilizationBounds(window);
      bounds.set(range, times);
    }
    const { start, end } = times;
    let item = objects.get(key);
    if (!item) {
      item = { target, byWindow: new Map() };
      objects.set(key, item);
    }
    // 同一真实区间允许不同的时区写法。只有同一门店的投影可以复用，整空间与门店须分别裁剪。
    const view = JSON.stringify([start, end, target.kind === "asset" ? target.locationId : null]);
    const previous = item.byWindow.get(view);
    if (previous) (previous.copies ??= []).push({ index, window, target });
    else item.byWindow.set(view, { index, window, target, start, end });
  }
  const reads: UtilizationRead[] = [];
  for (const { target, byWindow } of objects.values()) {
    const periods = [...byWindow.values()];
    periods.sort((a, b) => a.start - b.start || a.end - b.end);
    for (let offset = 0; offset < periods.length;) {
      const first = offset;
      let last = periods[offset++];
      while (offset < periods.length && periods[offset].start <= last.end) {
        const part = periods[offset++];
        if (part.end > last.end) last = part;
      }
      const history = new UtilizationHistory({ ...periods[first].window, endAt: last.window.endAt });
      reads.push({ target, history, periods: periods.slice(first, offset), limitedViews: new Map() });
    }
  }
  return reads;
}

/** 只有合读触及来源上限才拆批；每一子批仍在同一事务，单一期间越界向调用方明确报错。 */
export async function readBounded<T extends UtilizationRead>(batch: T[], run: (items: T[]) => Promise<void>): Promise<void> {
  try {
    await run(batch);
  } catch (error) {
    if (!(error instanceof UtilizationReadLimit)) throw error;
    // 丢弃失败合读期间已追加的事实，同一原件不能在重读时再积分一次。
    if (batch.length > 1) {
      const middle = Math.floor(batch.length / 2);
      for (const part of [batch.slice(0, middle), batch.slice(middle)]) {
        await readBounded(part.map(item => ({ ...item, history: new UtilizationHistory(item.history.window), limitedViews: new Map() })), run);
      }
      return;
    }
    const item = batch[0], { periods, history } = item;
    if (periods.some(part => part.start === history.start && part.end === history.end)) throw error;
    const middle = Math.floor(periods.length / 2);
    for (const part of [periods.slice(0, middle), periods.slice(middle)]) {
      const last = part.reduce((a, b) => a.end > b.end ? a : b);
      const narrower = new UtilizationHistory({ ...part[0].window, endAt: last.window.endAt });
      await readBounded([{ ...item, history: narrower, periods: part, limitedViews: new Map() }], run);
    }
  }
}

/** 同一物件可能因改组而间隔多期出现，每轮最多带一个连续区间，便于按原键分发。 */
export function distinctBatches<T>(reads: T[], key: (read: T) => string, size = 100) {
  const rounds: T[][] = [], counts = new Map<string, number>();
  for (const read of reads) {
    const id = key(read), index = counts.get(id) ?? 0;
    (rounds[index] ??= []).push(read);
    counts.set(id, index + 1);
  }
  const batches: T[][] = [];
  for (const round of rounds) for (let i = 0; i < round.length; i += size) batches.push(round.slice(i, i + size));
  return batches;
}

/** 单次查询中每件实物都有独立的上下界，改组前后的资产无需共用最宽窗口。 */
export function assetWindows(items: { assetId: string; history: UtilizationHistory }[]) {
  const rows = items.map(({ assetId, history }) => sql`(${assetId}::text,${postgresUtc(new Date(history.start))},${postgresUtc(new Date(history.end))})`);
  return sql`(VALUES ${join(rows)}) AS requested("assetId",lo,hi)`;
}

/** 只把原请求序号从库内带回。受限来源的实际时间、门店、编号均不能进入各月明细。 */
export async function markLimitedViews(tx: RentalCoreFactTransaction, reads: readonly UtilizationRead[], condition: ReturnType<typeof sql>) {
  const owners = new Map<number, UtilizationRead>();
  const periods = reads.flatMap(read => read.periods.map(({ index, target, start, end }) => {
    owners.set(index, read);
    const id = target.kind === "asset" ? target.assetId : target.kind === "lot" ? target.lotId : target.itemGroupId;
    return sql`(${index}::int,${id}::text,${target.kind === "stock" ? target.locationId : null}::text,
      ${postgresUtc(new Date(start))},${postgresUtc(new Date(end))})`;
  }));
  if (!periods.length) return;
  const hidden = await tx.$queryRaw<{ idx: number }[]>(sql`
    SELECT p.idx FROM (VALUES ${join(periods)}) AS p(idx,id,"locationId",lo,hi) WHERE ${condition}`);
  for (const { idx } of hidden) {
    const owner = owners.get(idx)!;
    owner.limitedViews.set(idx, owner.history.window);
  }
}

// 多月连续时每条原件只分派给实际相交的月份。重叠窗口也各自得到完整原件，异常和百分比按本窗重新核算。
function partition<T extends AssetTimeRange & { locationId?: string | null }>(sources: T[], periods: Period[], ends: number[]) {
  if (periods.length === 1) return [sources];
  const buckets = periods.map((): T[] => []);
  for (const source of sources) {
    const start = Date.parse(source.startAt), end = Date.parse(source.endAt);
    let lo = 0, hi = periods.length;
    while (lo < hi) {
      const middle = Math.floor((lo + hi) / 2);
      if (ends[middle] <= start) lo = middle + 1;
      else hi = middle;
    }
    for (let i = lo; i < periods.length && periods[i].start < end; i++) {
      const { target } = periods[i];
      if (periods[i].end > start && (source.locationId == null || target.kind === "lot"
        || !target.locationId || target.locationId === source.locationId)) buckets[i].push(source);
    }
  }
  return buckets;
}

type MeasuredRead = { read: UtilizationRead; measure: { unit: string; updatedAt: Date }; itemGroupId: string };
type UnitEvidence = { since: string; invalid: Map<string, "source_conflict" | "history_missing"> };

/** 仅当型号在原交接后修订，才按本批已核权的分配取原计量单位。换入件不能借原型号的报价。 */
export async function collectMeasuredBatch(tx: RentalCoreFactTransaction, tenantId: string, workspaceId: string,
  batch: MeasuredRead[], results: AssetUtilization[]) {
  // 沿同一快照已核实的分配和原预占型号查报价。单件旧分配本身可能没有型号。
  const groups = new Map<string, string>();
  for (const { read: { history }, measure, itemGroupId } of batch) {
    const since = measure.updatedAt.getTime();
    for (const [id, basis] of history.rentalBasis) {
      if (basis.at < since && basis.itemGroupId === itemGroupId) groups.set(id, basis.itemGroupId);
    }
  }
  const rows = groups.size ? await tx.$queryRaw<{ id: string; unit: string }[]>(sql`
    SELECT a.id,min(g->>'unit') AS unit
    FROM jsonb_each_text(${JSON.stringify(Object.fromEntries(groups))}::jsonb) AS basis(id,"itemGroupId")
    JOIN rental_allocations a ON a.id=basis.id
    JOIN rental_orders o ON o.id=a."orderId"
    JOIN rental_quotes q ON q.id=o."quoteId" AND q."tenantId"=o."tenantId" AND q."workspaceId"=o."workspaceId"
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(q."inventoryBasis"->'groups')='array'
      THEN q."inventoryBasis"->'groups' END) g
    WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId}
      AND a.metadata#>>'{pickupReceipt,basis}'<>'exchange' AND q."inventoryBasis"->>'version'='rental-quote-inventory-1'
      AND q."inventoryBasis"->>'tenantId'=o."tenantId" AND q."inventoryBasis"->>'workspaceId'=o."workspaceId"
      AND g->>'id'=basis."itemGroupId"
    GROUP BY a.id HAVING count(*)=1 AND bool_and(g->>'tenantId'=o."tenantId"
      AND g->>'inventoryMode'=CASE WHEN a."assetId" IS NULL THEN 'quantity' ELSE 'serialized' END
      AND jsonb_typeof(g->'unit')='string' AND length(g->>'unit') BETWEEN 1 AND 191)`) : [];
  const original = new Map(rows.map(row => [row.id, row.unit]));
  for (const { read, itemGroupId, measure } of batch) {
    const { history } = read, { unit, updatedAt } = measure;
    const invalid: UnitEvidence["invalid"] = new Map();
    for (const [id, basis] of history.rentalBasis) {
      if (basis.itemGroupId !== itemGroupId) invalid.set(id, "source_conflict");
      else if (basis.at < updatedAt.getTime() && original.get(id) !== unit)
        invalid.set(id, original.has(id) ? "source_conflict" : "history_missing");
    }
    const check = invalid.size || updatedAt.getTime() > history.start ? { since: updatedAt.toISOString(), invalid } : undefined;
    collectUtilization(read, unit, results, check);
  }
}

// 型号更新时间只证明现版本从那时起有效。单件在原报价核准的实际交接段内仍有独立的单位依据，
// 同一份领取不能替数量池中其他份额作证，也不能替另一家店补历史。
function confirmedUnitRanges(facts: AssetTimeFact[], { since, invalid }: UnitEvidence) {
  const confirmed = new Map<string, AssetTimeRange[]>();
  const rentals = facts.filter(row => row.kind === "rented" && row.startAt < since && !invalid.has(row.sourceId))
    .sort((a, b) => a.startAt < b.startAt ? -1 : a.startAt > b.startAt ? 1 : 0);
  for (const { locationId, startAt, endAt } of rentals) {
    if (!locationId) continue;
    const ranges = confirmed.get(locationId) ?? [], last = ranges.at(-1);
    if (!last || last.endAt < startAt) ranges.push({ startAt, endAt });
    else if (endAt > last.endAt) last.endAt = endAt;
    confirmed.set(locationId, ranges);
  }
  return confirmed;
}

function measuredFacts({ target, start, end }: Pick<Period, "target" | "start" | "end">, facts: AssetTimeFact[], { since, invalid }: UnitEvidence,
  gaps: AssetTimeGap[], confirmed?: ReadonlyMap<string, readonly AssetTimeRange[]>) {
  const from = new Date(start).toISOString(), through = new Date(end).toISOString();
  const measured: AssetTimeFact[] = [];
  let splits = 0;
  for (const fact of facts) {
    const { locationId, sourceId } = fact;
    if (target.kind === "asset" && target.locationId && target.locationId !== locationId) continue;
    const startAt = fact.startAt < from ? from : fact.startAt, endAt = fact.endAt > through ? through : fact.endAt;
    if (startAt >= endAt) continue;
    if (fact.kind === "rented" || startAt >= since) {
      const reason = fact.kind === "rented" && invalid.get(sourceId);
      if (reason) gaps.push({ reason, sourceId, startAt, endAt });
      else measured.push({ ...fact, startAt, endAt });
      continue;
    }
    const ranges = locationId ? confirmed?.get(locationId) ?? [] : [];
    let lo = 0, hi = ranges.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (ranges[mid].endAt <= startAt) lo = mid + 1;
      else hi = mid;
    }
    let cursor = startAt;
    const until = endAt < since ? endAt : since;
    for (let i = lo; i < ranges.length && ranges[i].startAt < until; i++) {
      if (++splits > 10000) throw new UtilizationReadLimit("单件历史单位区间");
      const range = ranges[i];
      if (cursor < range.startAt) gaps.push({ reason: "history_missing", sourceId, startAt: cursor, endAt: range.startAt });
      measured.push({ ...fact, startAt: cursor > range.startAt ? cursor : range.startAt,
        endAt: range.endAt < until ? range.endAt : until });
      cursor = range.endAt;
    }
    if (cursor < until) gaps.push({ reason: "history_missing", sourceId, startAt: cursor, endAt: until });
    if (endAt > since) measured.push({ ...fact, startAt: since, endAt });
  }
  return measured;
}

export function collectUtilization(read: UtilizationRead, unit: string, results: AssetUtilization[], check?: UnitEvidence) {
  const { history, periods } = read;
  if (!unit?.trim() || unit !== unit.trim()) throw new ServiceUnavailableException("经营对象缺少计量单位");
  const locations = new Map<string | undefined, Period[]>();
  for (const period of periods) {
    const location = period.target.kind === "asset" ? period.target.locationId : undefined;
    const views = locations.get(location) ?? [];
    views.push(period);
    locations.set(location, views);
  }
  // 各地点先核一次原单位区间和缺口，月份只作裁剪。全空间与指定门店保留各自的缺证边界。
  const confirmed = check && read.target.kind === "asset" ? confirmedUnitRanges(history.facts, check) : undefined;
  for (const [location, views] of locations) {
    let latest = -Infinity;
    const ends = views.map(period => latest = Math.max(latest, period.end));
    const missing: AssetTimeGap[] = [];
    if (location) for (const fact of history.facts) {
      if (fact.locationId === null) missing.push({ reason: "location_missing", startAt: fact.startAt, endAt: fact.endAt });
    }
    const measured = check ? measuredFacts({ target: views[0].target, start: views[0].start, end: latest },
      history.facts, check, missing, confirmed) : history.facts;
    const facts = partition(measured, views, ends);
    const gaps = partition(missing.length ? history.gaps.concat(missing) : history.gaps, views, ends);
    for (const [i, { index, window, target, copies }] of views.entries()) {
      const limited = read.limitedViews.get(index);
      const issues = limited ? gaps[i].concat({ reason: "scope_limited", startAt: limited.startAt, endAt: limited.endAt }) : gaps[i];
      results[index] = calculateAssetUtilization(target, unit, window, facts[i], issues);
      if (copies) for (const copy of copies) {
        results[copy.index] = { ...structuredClone(results[index]), target: copy.target, window: copy.window };
      }
    }
  }
}

type Member = CompositionUtilizationView["intervals"][number]["members"][number];

/** 档案在改组后仍可修订。同一份旧修订只核一次，查询仅返回匹配结果，不向组合暴露档案内容。 */
async function verifyEarlierProfiles(tx: RentalCoreFactTransaction, scope: FixedCompositionEvent["after"],
  earlier: Map<string, { frozen: CompositionMemberSource; members: Member[] }>) {
  if (!earlier.size) return;
  const revisions = [...earlier.values()];
  const expected = revisions.map(({ frozen }, index) => ({ index, id: frozen.id, revision: frozen.revision,
    effective: frozen.effectiveFrom, recorded: frozen.sourceRecordedAt }));
  const matches = await tx.$queryRaw<{ position: number }[]>(sql`
    SELECT original.index AS position FROM jsonb_to_recordset(${JSON.stringify(expected)}::jsonb)
      AS original(index integer,id text,revision bigint,effective text,recorded text)
    JOIN rental_asset_operating_profile_events e ON e."tenantId"=${scope.tenantId} AND e."workspaceId"=${scope.workspaceId}
      AND e."assetId"=original.id AND e.revision=original.revision
      AND e.body->'after' @> jsonb_build_object('tenantId',e."tenantId",'workspaceId',e."workspaceId",'assetId',e."assetId",
        'revision',e.revision,'effectiveFrom',original.effective,'recordedAt',original.recorded)
      AND to_char(e."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')=original.recorded`);
  const verified = new Set(matches.map(row => row.position));
  for (const [i, { members }] of revisions.entries()) {
    if (!verified.has(i)) for (const member of members) member.gap = "source_changed";
  }
}

/** history 来自原组合仓储的完整修订及索引核对。后继版本的登记时刻同时结束前一版，关闭本身不新开区间。 */
export async function compositionUtilization(tx: RentalCoreFactTransaction, history: FixedCompositionEvent[],
  window: AssetUtilizationWindow, timeZone: string,
  source: (kind: "lot" | "asset", id: string) => Promise<CompositionMemberSource & { effectiveTo?: string | null }>,
  read: (queries: AssetUtilizationQuery[]) => Promise<AssetUtilization[]>): Promise<CompositionUtilizationView> {
  const { start, end, asOf } = assetUtilizationBounds(window);
  const intervals: CompositionUtilizationView["intervals"] = [];
  const earlier = new Map<string, { frozen: CompositionMemberSource; members: Member[] }>();
  const sources = new Map<string, Awaited<ReturnType<typeof source>>>();
  let headRevision = 0;
  for (const [index, event] of history.entries()) {
    const version = event.after;
    const recordedAt = Date.parse(version.recordedAt);
    if (recordedAt > asOf) break;
    headRevision = version.revision;
    if (event.action === "close") break;
    const from = Math.max(start, Date.parse(version.effectiveFrom));
    const until = Math.min(end, history[index + 1] ? Date.parse(history[index + 1].after.recordedAt) : end);
    if (from >= until) continue;
    const range = { startAt: new Date(from).toISOString(), endAt: new Date(until).toISOString() };
    const members: Member[] = [];
    for (const { source: frozen, quantity } of version.members) {
      const { kind, id, revision, label, unit } = frozen;
      const member: Member = { kind, id, revision, label, quantity, unit, gap: null, result: null };
      members.push(member);
      // 原仓储已在同一只读事务核过成员范围。只复用这一份原件，各版仍按冻结修订逐一比对。
      const key = kind + ":" + id;
      let current = sources.get(key);
      if (!current) {
        current = await source(kind, id);
        sources.set(key, current);
      }
      if (current.kind !== kind || current.id !== id || current.revision < revision || unit !== current.unit
        || current.itemGroupId !== frozen.itemGroupId || Date.parse(frozen.sourceRecordedAt) > recordedAt
        || (kind === "lot" || current.revision === revision) && (frozen.effectiveFrom !== current.effectiveFrom
          || frozen.sourceRecordedAt !== current.sourceRecordedAt)
        || kind === "lot" && (revision !== 1 || frozen.quantity > current.quantity || frozen.locationId !== current.locationId
          || current.effectiveTo && until > Date.parse(current.effectiveTo))) {
        member.gap = "source_changed";
      } else if (kind === "asset" && current.revision > revision) {
        const key = JSON.stringify([id, revision, frozen.effectiveFrom, frozen.sourceRecordedAt]);
        const entry = earlier.get(key) ?? { frozen, members: [] as Member[] };
        entry.members.push(member);
        earlier.set(key, entry);
      }
    }
    intervals.push({ ...range, revision: version.revision, label: version.label, recordedAt: version.recordedAt, members });
  }
  if (!headRevision) throw new BadRequestException("观察时点尚无此组合的已登记版本");
  await verifyEarlierProfiles(tx, history[0].after, earlier);
  const queries: AssetUtilizationQuery[] = [], consumers: Member[] = [];
  for (const { startAt, endAt, members } of intervals) for (const member of members) {
    if (member.gap) continue;
    const { kind, id } = member;
    consumers.push(member);
    queries.push(kind === "asset" ? { kind, assetId: id, startAt, endAt } : { kind, lotId: id, startAt, endAt });
  }
  const results = await read(queries);
  if (results.length !== consumers.length) throw new ServiceUnavailableException("组合成员期间不完整");
  for (const [i, member] of consumers.entries()) {
    const result = results[i];
    // 一个成员跨修订可出现多次，单核条数无法识别同物错期、错店或计量单位变化。
    if (!result || result.window.startAt !== queries[i].startAt
      || result.window.endAt !== queries[i].endAt || result.window.asOf !== window.asOf
      || result.target.kind !== member.kind
      || result.target.kind === "asset" && (result.target.assetId !== member.id || result.target.locationId !== undefined)
      || result.target.kind === "lot" && result.target.lotId !== member.id)
      throw new ServiceUnavailableException("组合成员与原经营对象或期间不一致");
    // 退出一块后，余下一块可成为整份成员。逐段核在册数，不能用初始数量否定退出后的全量登记，
    // 也不能把改组前的部分成员分摊成整个批次的出租量。
    if (result.unit !== member.unit || member.kind === "lot" && result.slices.some(slice =>
      slice.quantities.registered < member.quantity && slice.issues.every(issue => issue === "lot_untraced" || issue === "scope_limited")))
      member.gap = "source_changed";
    else if (member.kind === "lot" && result.slices.some(slice => slice.quantities.registered > member.quantity))
      member.gap = "partial_quantity";
    else member.result = result;
  }
  return { compositionId: history[0].after.id, headRevision, window, timeZone, intervals };
}
