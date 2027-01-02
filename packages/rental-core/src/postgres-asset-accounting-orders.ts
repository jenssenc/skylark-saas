/** 同一经营快照仅核一次原订单。缓存绑定原事务、读取端口和当前身份，写入或范围变化即失效。 */
import { ConflictException, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { getRequestDataScope, getRequestIdentity, getRequestLocationIds } from "@rental-os/platform-server/request-identity";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { AccountingScope, AccountingSources } from "./postgres-asset-accounting-sources";
import type { AssetAccounting } from "./asset-accounting";
import type { AssetCompensation } from "./asset-accounting-compensation";
import { compensationFeeGaps } from "./asset-accounting-compensation-projection";
import type { OrderRentBasis } from "./order-rent-basis";
import { RentConfirmationSourceInvalid } from "./asset-accounting-rent-source";
import type { AssetPeriodEntry } from "./asset-accounting-period";
import type { ConfirmedRentCash } from "./confirmed-rent-cash";
import type { AccountingRentBasis } from "./postgres-rent-cash-basis";
import { rentCashTargetKey } from "./rent-cash-reconciliation";
import { orderEntries } from "./asset-accounting-ledger";
import { requestFingerprint } from "./postgres-idempotency";
import type { WorkCostRecord } from "./work-order-costs";
import { accountingCashRecordedAt, accountingOrderCashGaps, type AccountingOrderCashGaps } from "./asset-accounting-order-cash";
import type { AccountingGapSource } from "./asset-accounting-gaps";
import { assetProfileId } from "./asset-operating-profile";
import { sumMoney } from "./money";

type Scope = Omit<AccountingScope, "target">;
type OrderPortion = { entries: AssetPeriodEntry[]; gaps: Set<string>; gapSources: AccountingGapSource[] };
type OrderLocation = { locationId: string; returnLocationId: string | null };
export type AccountingServiceSlice = { startAt: string; endAt: string; quantity: number };
type TargetLine = AssetAccounting["lines"][number] & { serviceSlices: AccountingServiceSlice[] };
type AllocationWithdrawal = {
  id: string; allocationId: string; recordedAt: string; allocatedAt: string; amount: number;
  occurredAt: string; metric: "received" | "refunded" | "voided";
};
export interface AccountingOrder {
  projection: AssetAccounting;
  /** 全部租金调整已关联，另列的损失费仍保留原经营缺口。 */
  rentFeeLinkageComplete: boolean;
  /** 原订单的取还地点，同版核权后透传，实物途中地点沿交接原件读取。 */
  location: OrderLocation;
  /** 原读口已核的报价行与完整交接，可用于限定冻结行缺证的影响范围。 */
  rentBasis?: OrderRentBasis;
  funds: ConfirmedRentCash;
  version: string;
  recordedAt: string;
  lines: Map<string, TargetLine[]>;
  sources: Map<string, ConfirmedRentCash["sources"][number]>;
  withdrawals: ReadonlyMap<string, AllocationWithdrawal>;
  portions: Map<string, OrderPortion>;
  cashGaps: AccountingOrderCashGaps;
  compensations: Map<string | null, AssetCompensation[]>;
  feeGaps: Set<string | null>;
}
type Snapshot = { isolation: string; snapshot: string; writes: string; tracking: string };
type Cache = { binding: string; stamp: Snapshot; orderReader: object; workReader: object;
  orders: Map<string, Promise<AccountingOrder | RentConfirmationSourceInvalid>>; works: Map<string, WorkCostRecord | null> };
const caches = new WeakMap<RentalCoreFactTransaction, WeakMap<object, Cache>>();
const invalid = () => new ServiceUnavailableException("原订单、资金或经营快照不一致");

function binding(scope: Scope) {
  const { tenantId, workspaceId, actor, zone, own, locations } = scope;
  return requestFingerprint({ tenantId, workspaceId, actor, zone, own, locations,
    identity: getRequestIdentity(), requestLocations: getRequestLocationIds(), dataScope: getRequestDataScope() });
}
async function snapshot(tx: RentalCoreFactTransaction) {
  const rows = await tx.$queryRaw<Snapshot[]>(sql`SELECT current_setting('transaction_isolation') AS isolation,current_setting('track_counts') AS tracking,
    pg_current_snapshot()::text AS snapshot,
    (SELECT coalesce(sum(n_tup_ins+n_tup_upd+n_tup_del),0)::text FROM pg_stat_xact_user_tables) AS writes`);
  if (rows.length !== 1 || typeof rows[0].snapshot !== "string" || !/^\d+$/u.test(rows[0].writes)) throw invalid();
  return rows[0];
}

/** 内置事务统计识别本事务自身写入。原企业账的行锁仍可保留，读已提交事务逐次重读。 */
export async function accountingOrderBatch<Tx extends RentalCoreFactTransaction>(tx: Tx, scope: Scope, deps: AccountingSources<Tx>) {
  if (!tx || "$transaction" in tx) throw invalid();
  const identity = binding(scope), before = await snapshot(tx);
  let sessions = caches.get(tx);
  if (!sessions) { sessions = new WeakMap(); caches.set(tx, sessions); }
  const reusable = before.tracking === "on" && (before.isolation === "repeatable read" || before.isolation === "serializable");
  let cached = reusable ? sessions.get(deps) : undefined;
  if (!cached || cached.binding !== identity || cached.stamp.snapshot !== before.snapshot
    || cached.stamp.writes !== before.writes || cached.stamp.isolation !== before.isolation
    || cached.orderReader !== deps.order || cached.workReader !== deps.works) {
    cached = { binding: identity, stamp: before, orderReader: deps.order, workReader: deps.works, orders: new Map(), works: new Map() };
    if (reusable) sessions.set(deps, cached);
    else sessions.delete(deps);
  }
  const cache = cached;
  const outcomes = async (ids: readonly string[]) => {
    const selected = [...new Set(ids)], missing = selected.filter(id => !cache.orders.has(id));
    if (missing.length) {
      const loading = readOrders(tx, scope, deps, missing);
      for (const id of missing) cache.orders.set(id, loading.then(orders => orders.get(id)!));
    }
    const values = await Promise.all(selected.map(async id => {
      const result = cache.orders.get(id)!;
      try { return [id, await result] as const; }
      catch (error) {
        if (cache.orders.get(id) === result) cache.orders.delete(id);
        throw error;
      }
    }));
    return new Map(values);
  };
  return {
    stableSnapshot: reusable,
    async workCosts(ids: readonly string[]) {
      const missing = ids.filter(id => !cache.works.has(id));
      if (missing.length) {
        const records = await deps.works.accountingSources(tx, scope.tenantId, missing);
        for (const id of missing) {
          if (!records.has(id)) throw invalid();
          cache.works.set(id, records.get(id)!);
        }
      }
      return new Map(ids.map(id => [id, cache.works.get(id)!]));
    },
    async readMany(ids: readonly string[]) {
      const results = await outcomes(ids);
      return new Map([...results].map(([id, result]) => {
        if (result instanceof RentConfirmationSourceInvalid) throw result;
        return [id, result] as const;
      }));
    },
    /** 原财务缺证按专用结果交给实物交接读取，原金额读取继续沿 readMany 的拒绝。 */
    handoverMany: outcomes,
    async current() {
      if (binding(scope) !== identity) { sessions.delete(deps); throw new ForbiddenException("经营原订单读取期间身份或范围已变化"); }
      if (!reusable) return;
      const after = await snapshot(tx);
      if (after.isolation !== before.isolation || after.snapshot !== before.snapshot || after.writes !== before.writes || after.tracking !== before.tracking
        || cache.orderReader !== deps.order || cache.workReader !== deps.works) {
        sessions.delete(deps);
        throw new ConflictException("经营读取期间原事务快照或写入已变化，请重新核对");
      }
    }
  };
}

type OriginalOrder = { projection: AssetAccounting; funds: ConfirmedRentCash; rentBasis?: OrderRentBasis;
  bases?: readonly AccountingRentBasis[] };
async function readOrders<Tx extends RentalCoreFactTransaction>(tx: Tx, scope: Scope, deps: AccountingSources<Tx>, ids: readonly string[]) {
  const originals = new Map<string, OriginalOrder>();
  const unavailable = new Map<string, RentConfirmationSourceInvalid>();
  for (const id of ids) {
    let funds: ConfirmedRentCash | undefined, rentBasis: OrderRentBasis | undefined, bases: readonly AccountingRentBasis[] | undefined;
    let projection: AssetAccounting;
    try {
      projection = await deps.order(tx, scope.tenantId, id, scope.zone, (cash, original, frozen) => {
        funds = cash;
        rentBasis = original;
        bases = frozen;
      });
    } catch (error) {
      if (!(error instanceof RentConfirmationSourceInvalid) || !error.original) throw error;
      if (error.original.orderId !== id || !Number.isFinite(Date.parse(error.original.orderUpdatedAt))) throw invalid();
      unavailable.set(id, error);
      continue;
    }
    if (!funds || projection.orderId !== id || funds.orderId !== id || projection.orderUpdatedAt !== funds.orderUpdatedAt
      || projection.currency !== funds.currency || projection.timeZone !== scope.zone) throw invalid();
    if (rentBasis && (rentBasis.orderId !== id || rentBasis.orderUpdatedAt !== projection.orderUpdatedAt
      || rentBasis.currency !== projection.currency)) throw invalid();
    originals.set(id, { projection, funds, rentBasis, bases });
  }
  // 完整原单先经原读口核权，再集合读取其原款登记时间。跨块复用同一份已核来源。
  const versions = new Map(ids.map(id => [id, originals.get(id)?.projection.orderUpdatedAt
    ?? unavailable.get(id)!.original!.orderUpdatedAt]));
  const locations = await orderLocations(tx, scope, versions);
  const recorded = await fundingRegistrations(tx, scope, originals);
  const result = new Map<string, AccountingOrder | RentConfirmationSourceInvalid>(unavailable);
  for (const [id, original] of originals)
    result.set(id, projectOrder(original, recorded.get(id)!, locations.get(id)!));
  return result;
}

/** 普通订单可见性核过后，经营金额与经营时长仍共同要求取还两端地点受权。 */
async function orderLocations(tx: RentalCoreFactTransaction, scope: Scope, versions: ReadonlyMap<string, string>) {
  const result = new Map<string, OrderLocation>();
  if (!versions.size) return result;
  const rows = await tx.$queryRaw<Array<OrderLocation & { id: string; updatedAt: Date }>>(sql`
    SELECT id,"updatedAt","fulfillmentLocationId" AS "locationId","returnLocationId" FROM rental_orders
    WHERE "tenantId"=${scope.tenantId} AND "workspaceId"=${scope.workspaceId}
      AND id IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify([...versions.keys()])} AS JSONB)))`);
  for (const row of rows) {
    if (!versions.has(row.id) || result.has(row.id) || row.updatedAt.toISOString() !== versions.get(row.id)
      || !assetProfileId.safeParse(row.locationId).success
      || row.returnLocationId !== null && !assetProfileId.safeParse(row.returnLocationId).success) throw invalid();
    if (scope.locations && (!scope.locations.includes(row.locationId)
      || row.returnLocationId !== null && !scope.locations.includes(row.returnLocationId)))
      throw new ForbiddenException("经营金额需要原订单取还两端地点的当前权限");
    result.set(row.id, { locationId: row.locationId, returnLocationId: row.returnLocationId });
  }
  if (result.size !== versions.size) throw invalid();
  return result;
}

async function fundingRegistrations(tx: RentalCoreFactTransaction, scope: Scope, originals: ReadonlyMap<string, OriginalOrder>) {
  const result = new Map<string, Map<string, string | null>>(), sources = new Map<string, Map<string, ConfirmedRentCash["sources"][number]>>();
  const requested: Array<{ orderId: string; id: string }> = [];
  for (const [orderId, { funds }] of originals) {
    result.set(orderId, new Map(funds.sources.map(event => [event.id, event.origin
      && Date.parse(event.at) <= Date.parse(funds.observedAt) ? event.at : null])));
    sources.set(orderId, new Map(funds.sources.map(event => [event.id, event])));
    for (const event of funds.sources) if (!event.origin) requested.push({ orderId, id: event.id });
  }
  for (let offset = 0; offset < requested.length; offset += 2000) {
    const batch = requested.slice(offset, offset + 2000);
    const rows = await tx.$queryRaw<Array<{ orderId: string; id: string; action: string; amount: string; at: Date; recordedAt: Date }>>(sql`
      SELECT f."orderId",f.id,f.action,f.amount::text AS amount,f.at,f."createdAt" AS "recordedAt"
      FROM jsonb_to_recordset(CAST(${JSON.stringify(batch)} AS JSONB)) AS requested("orderId" text,id text)
      JOIN rental_funding_events f ON f."tenantId"=${scope.tenantId} AND f."workspaceId"=${scope.workspaceId}
        AND f."orderId"=requested."orderId" AND f.id=requested.id AND f.instrument='rental' ORDER BY f."orderId",f.id`);
    for (const row of rows) {
      const event = sources.get(row.orderId)?.get(row.id);
      if (!event || event.action !== row.action || event.amount !== Number(row.amount)
        || row.at.getTime() !== Date.parse(event.at) || !Number.isFinite(row.recordedAt.getTime())
        || row.recordedAt.getTime() > Date.parse(originals.get(row.orderId)!.funds.observedAt)) continue;
      result.get(row.orderId)!.set(row.id, row.recordedAt.toISOString());
    }
  }
  return result;
}

/** 调节域已按修订逐笔复核原分配和撤销。只为旧结算保留原分录键及撤销依据，不能再生成一笔退款。 */
function allocationWithdrawals(funds: ConfirmedRentCash, events: AccountingOrder["sources"]) {
  const result = new Map<string, AllocationWithdrawal>();
  const entries = funds.reconciliation?.entries;
  if (!entries?.length) return result;
  const allocations = new Map(entries.flatMap(row => row.kind === "allocate" ? [[row.id, row] as const] : []));
  for (const row of entries) {
    if (row.kind !== "reverse") continue;
    const original = allocations.get(row.allocationId), event = events.get(row.eventId);
    if (!original || !event || !(Date.parse(original.recordedAt) <= Date.parse(row.recordedAt))) continue;
    const ref = [rentCashTargetKey(original), event.id, original.id];
    const proof = { id: row.id, allocationId: original.id, recordedAt: row.recordedAt,
      allocatedAt: original.recordedAt, amount: original.amount };
    result.set(JSON.stringify([...ref, null]), { ...proof, occurredAt: event.at,
      metric: event.action === "refund" ? "refunded" : "received" });
    if (event.reversal) result.set(JSON.stringify([...ref, event.reversal.id]), {
      ...proof, occurredAt: event.reversal.at, metric: "voided" });
  }
  return result;
}

function projectOrder({ projection, funds, rentBasis, bases }: OriginalOrder,
  recorded: ReadonlyMap<string, string | null>, location: OrderLocation): AccountingOrder {
  const rentFeeLinkageComplete = projection.fees.every(row => row.linked || row.type === "damage")
    && sumMoney(projection.fees.filter(row => row.linked).map(row => row.amount)) === (projection.confirmedAdjustments ?? 0);
  const compensations = new Map<string | null, AssetCompensation[]>();
  const targetKey = (row: AssetCompensation) => row.target ? (row.target.kind === "lot" ? "lot:" : "") + row.target.id : null;
  for (const row of projection.compensations ?? []) {
    const key = targetKey(row), items = compensations.get(key) ?? [];
    items.push(row);
    compensations.set(key, items);
  }
  const feeGaps = compensationFeeGaps(projection);
  const cashGaps = accountingOrderCashGaps(projection, funds, recorded);
  const sourceEvents = new Map(funds.sources.map(row => [row.id, row]));
  const lines = new Map<string, TargetLine[]>();
  const frozen = new Map(bases?.map(basis => [rentCashTargetKey(basis), basis]));
  for (const line of projection.lines) {
    // 交回、换货可让同一费用行的成员具有不同服务段。只传已核目标的区间，原交接标识仍留在履约域。
    const basis = line.reductionCode ? undefined : frozen.get(rentCashTargetKey(line));
    const shares = new Map(basis?.assets.map(share => [share.assetId, share] as const));
    const seen = new Set<string>();
    for (const asset of line.assets) {
      // 原单件算法取同一行的首个匹配。仍由原交易验证份额身份，这里仅建立读取索引。
      if (seen.has(asset.assetId)) continue;
      seen.add(asset.assetId);
      const rows = lines.get(asset.assetId) ?? [];
      const cashEntries = asset.cashEntries?.flatMap(part => {
        const recordedAt = accountingCashRecordedAt(part, sourceEvents.get(part.eventId), recorded);
        return recordedAt ? [{ ...part, recordedAt }] : [];
      }) ?? null;
      const receiptKeys = new Set(cashEntries?.filter(part => part.metric === "received")
        .map(part => JSON.stringify([part.eventId, part.allocationId, part.amount])));
      // 原收款登记缺证时，不能只把依赖它的冲销投到期间。原总额与缺口仍由完整原单保留。
      const verifiedCashEntries = cashEntries?.filter(part => !part.reversalId
        || receiptKeys.has(JSON.stringify([part.eventId, part.allocationId, part.amount]))) ?? null;
      const share = shares.get(asset.assetId);
      const serviceSlices = share && share.amount === asset.amount && basis?.orderLineId === line.orderLineId
        && basis.recordedAt === line.recordedAt && basis.feeStartAt === line.feeStartAt && basis.feeEndAt === line.feeEndAt
        ? share.slices.map(({ startAt, endAt, quantity }) => ({ startAt, endAt, quantity })) : [];
      rows.push({ ...line, serviceSlices, assets: [{ ...asset, cashEntries: verifiedCashEntries }] });
      lines.set(asset.assetId, rows);
    }
  }
  const times = [projection.orderUpdatedAt, funds.orderUpdatedAt, ...projection.lines.map(row => row.recordedAt),
    ...recorded.values(),
    ...(funds.reconciliation?.entries.map(row => row.recordedAt) ?? []),
    ...funds.sources.flatMap(row => [row.at, ...(row.reversal ? [row.reversal.at] : []), ...(row.origin ? [row.origin.paymentAt] : [])])];
  let latest = Number.NEGATIVE_INFINITY;
  for (const time of times) latest = Math.max(latest, time === null ? NaN : Date.parse(time));
  return { projection, rentFeeLinkageComplete, compensations, feeGaps, location, funds, rentBasis, lines, recordedAt: Number.isFinite(latest) ? new Date(latest).toISOString() : "",
    sources: sourceEvents, withdrawals: allocationWithdrawals(funds, sourceEvents), portions: new Map(), cashGaps,
    version: requestFingerprint({ ...projection, observedAt: undefined, location, cashRevision: cashGaps.revision }) };
}

/** 哈希保留整单原文。逐对象只遍历本件原行和原款，仍调用原归属算法核日期、差额和冲销。 */
export function accountingOrderPortion(order: AccountingOrder, id: string, gaps: Set<string>, sources: AccountingGapSource[]) {
  let portion = order.portions.get(id);
  if (!portion) {
    const lines = order.lines.get(id) ?? [], sourceIds = new Set<string>();
    for (const line of lines) for (const asset of line.assets) for (const row of asset.cashEntries ?? []) sourceIds.add(row.eventId);
    const funds: ConfirmedRentCash = { ...order.funds, sources: [...sourceIds].flatMap(key => order.sources.get(key) ?? []) };
    const issues = new Set<string>();
    // 资金缺口已按完整原单核对。部分行投影不能继承其他目标的现金缺口或整单到账合计。
    const cashGaps = new Set(order.cashGaps.global);
    const gapSources = order.cashGaps.shared.concat(order.cashGaps.targets.get(id) ?? []);
    for (const source of gapSources) cashGaps.add(source.code);
    // 独立损失沿原检查和实物核对，不能将其加到租金调整，也不把别件已定位的费用缺证传给本件。
    const linkedFees = !order.feeGaps.has(null) && !order.feeGaps.has(id);
    const orderIssues = linkedFees ? order.projection.issues.filter(code => code !== "fee_unlinked") : order.projection.issues;
    const entries = orderEntries({ ...order.projection, lines, issues: orderIssues }, funds, id, issues, cashGaps);
    portion = { entries, gaps: issues, gapSources };
    order.portions.set(id, portion);
  }
  for (const code of portion.gaps) gaps.add(code);
  sources.push(...portion.gapSources);
  return portion.entries.map(entry => ({ ...entry }));
}
