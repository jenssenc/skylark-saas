/** 经营联查按需读取原出租交接。原分配、领取守恒和冻结份额沿履约读口，组合身份仍须由原组合证据证明。 */
import { ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { getRequestIdentity } from "@rental-os/platform-server/request-identity";
import type { RentalCoreFactContacts, RentalCoreFactTransaction } from "./core-fact-storage";
import type { AssetPeriodTarget } from "./asset-accounting-period";
import type { AssetTimeFact, AssetTimeGap, AssetUtilizationWindow } from "./asset-utilization";
import type { OperatingLot } from "./operating-lots";
import { UtilizationHistory, UtilizationReadLimit } from "./asset-utilization-history";
import { readAssetPossessions, readLotPossessions, type RentalPossessionHandover, type UtilizationSourceScope } from "./postgres-asset-utilization-possession";
import { readLotMappings, type LotRead } from "./postgres-asset-utilization-lot";
import { utilizationContext } from "./postgres-asset-utilization";
import { verifiedLotHistory } from "./postgres-asset-utilization-lineage";
import { readLotRegistered } from "./postgres-asset-utilization-stock";
import { accountingOrderLinks } from "./postgres-asset-accounting-links";
import { accountingOrderBatch, type AccountingOrder } from "./postgres-asset-accounting-orders";
import type { AccountingScope, AccountingSources } from "./postgres-asset-accounting-sources";
import { confirmedRentSchema, LOT_RENT_METHOD, type ConfirmedRent } from "./order-rent-confirmation";
import { decodePossessionJson } from "./postgres-asset-possession";
import { requestFingerprint } from "./postgres-idempotency";
import { gapPoolKey, poolGapSources } from "./postgres-asset-accounting-gap-sources";
import { accountingFactRevision, accountingFactRows, type AccountingFactObserver } from "./asset-accounting-fact-version";
import type { AssetRentSlice } from "./order-asset-rent";
import type { OrderRentBasis } from "./order-rent-basis";
import { RentConfirmationSourceInvalid } from "./asset-accounting-rent-source";

export interface AccountingRentalSlice {
  quoteLine: number; method: ConfirmedRent["method"]; recordedAt: string; version: string; lotRevision: number | null;
  allocationId: string; quantity: number; startAt: string; endAt: string;
  pickupBatchId: string; returnId: string; returnKind: "return_receipt" | "carrier_handoff" | "return_disposition";
}
export interface AccountingRentalHandover extends RentalPossessionHandover {
  /** 原确认计租切片的完整区间及修订；当前查询窗的交集由消费者取用。 */
  orderVersion: string; rent: AccountingRentalSlice[];
}
export interface AccountingRentalCapacityConflict {
  startAt: string; endAt: string; rentedQuantity: number; registeredQuantity: number;
}
export interface AccountingRentalHandovers {
  /** 交接原发生时点完整保留，gaps 仅标记本查询窗内的覆盖。 */
  target: AssetPeriodTarget; window: AssetUtilizationWindow; entries: AccountingRentalHandover[]; version: string;
  /** 同目标、逻辑期间及获权来源集合下可跨观察推进比较，含原时刻、缺口依据及数量。窗口裁剪沿 version 核对。 */
  factsVersion: string;
  /** 当前可见目标修订。原出租事件仍以自身原件及时点核对。 */
  currentTargetRevision: number; sourceVersion: string;
  /** 批次按原接收、拆并及实际退出的在册投影段，完整性沿 gaps 核对。单件结果可缺省。 */
  registered?: AssetTimeFact[];
  /** 已核出租份额超出当段原在册量的证据。缺证段沿 gaps 单列。 */
  capacityConflicts?: AccountingRentalCapacityConflict[];
  /** 原领取批号、原单和原行均不证明一次组套交付。当前履约原件未登记组合身份。 */
  compositionIdentity: "not_recorded";
  gaps: Array<Omit<AssetTimeGap, "reason"> & { reason: AssetTimeGap["reason"] | "rent_confirmation_missing" }>;
}
type Scope = Omit<AccountingScope, "target">;
type FrozenSlice = AccountingRentalSlice & { orderLineId: string; kind: AssetPeriodTarget["kind"] };
type SliceEvidence = Pick<FrozenSlice, keyof AssetRentSlice>;
type FrozenLine = { orderLineId: string; itemGroupId: string; net: number | null; targets: Map<string, AssetRentSlice[]> | null;
  term?: { startAt: string; endAt: string } };
type FrozenConflict = { quoteLine: number; scope: FrozenLine | null };
type FrozenRent = { slices: Map<string, Map<string, FrozenSlice[]>>; conflicts: FrozenConflict[];
  confirmations: string[]; basisVersion: string };
type RentalOrderSource = { accounting: AccountingOrder | null; rentBasis?: OrderRentBasis;
  updatedAt: string; currency: string; version: string; unavailableQuoteLine?: number };
const invalid = () => new ServiceUnavailableException("原出租交接超出经营范围或版本不一致");

/** 调用方已固定当前经营权限、时区和原事务。此入口单独触发，普通来源查询不加载领取链。 */
export async function readAccountingRentalHandovers<Tx extends RentalCoreFactTransaction>(tx: Tx, contacts: RentalCoreFactContacts<Tx>,
  scope: Scope, deps: AccountingSources<Tx>, kind: AssetPeriodTarget["kind"], ids: readonly string[],
  window: AssetUtilizationWindow): Promise<Map<string, AccountingRentalHandovers>> {
  const histories = new Map(ids.map(id => [id, new UtilizationHistory(window)]));
  const basis = new Map(ids.map(id => [id, new Map<string, string>()]));
  const observeSource: AccountingFactObserver = (id, key, revision) => {
    const target = basis.get(id);
    if (!target || target.has(key) && target.get(key) !== revision) throw invalid();
    target.set(key, revision);
  };
  const authorization = authorityVersion(scope);
  const lots = new Map<string, OperatingLot>();
  const sources = new Map<string, { revision: number; version: string; itemGroupId: string }>();
  if (kind === "asset") {
    for (const [id, source] of await deps.profiles.accountingSources(tx, scope.tenantId, ids)) {
      observeSource(id, "target", accountingFactRevision(source));
      sources.set(id, { revision: source.profile.revision, version: requestFingerprint(source), itemGroupId: source.member.itemGroupId });
      if (!Number.isFinite(Date.parse(source.profile.recordedAt)) || Date.parse(source.profile.recordedAt) > histories.get(id)!.asOf)
        histories.get(id)!.gap("history_missing");
    }
  } else if (ids.length) {
    for (const lot of await deps.lots.timeSources(tx, scope.tenantId, ids)) {
      observeSource(lot.id, "target", accountingFactRevision(lot));
      lots.set(lot.id, lot);
      sources.set(lot.id, { revision: lot.revision, version: requestFingerprint(lot), itemGroupId: lot.itemGroupId });
    }
    // 无逐批冻结归属时，只提示相交数量池缺证，不暴露未获权原单或推分到某一批。
    const pending = await poolGapSources(tx, scope, [...lots.values()].map(lot => ({ group: lot.itemGroupId, location: lot.locationId })), false);
    for (const lot of lots.values()) {
      const history = histories.get(lot.id)!;
      for (const source of pending.get(gapPoolKey({ group: lot.itemGroupId, location: lot.locationId })) ?? []) {
        if (source.code !== "lot_order_unlinked") continue;
        observeSource(lot.id, "pool:" + gapPoolKey({ group: lot.itemGroupId, location: lot.locationId }),
          accountingFactRevision({ code: source.code, basis: source.basis,
            evidence: accountingFactRows(source.evidence, row => row.id) }));
        const original = sources.get(lot.id)!;
        original.version = requestFingerprint({ lot: original.version, deliveries: source.revision });
        if (source.evidence.length && (source.recordedThrough === null || source.recordedThrough > history.asOf)) {
          history.gap("history_missing", Date.parse(lot.effectiveFrom), lot.effectiveTo ? Date.parse(lot.effectiveTo) : history.end);
          continue;
        }
        for (const range of source.ranges) history.gap("lot_untraced", Math.max(range.from, Date.parse(lot.effectiveFrom)),
          Math.min(range.until, lot.effectiveTo ? Date.parse(lot.effectiveTo) : history.end));
      }
    }
  }
  const links = await accountingOrderLinks(tx, scope, kind, ids);
  const reader = await accountingOrderBatch(tx, scope, deps);
  const orderIds = [...new Set([...links.values()].flat())].sort();
  if (orderIds.length > 10000) throw new UtilizationReadLimit("出租交接原单");
  const orders = new Map<string, RentalOrderSource>();
  for (const [id, source] of await reader.handoverMany(orderIds)) {
    if (source instanceof RentConfirmationSourceInvalid) {
      const original = source.original;
      if (!original) throw invalid();
      orders.set(id, { accounting: null, rentBasis: original, updatedAt: original.orderUpdatedAt, currency: original.currency,
        unavailableQuoteLine: source.quoteLine, version: accountingFactRevision({ orderId: id, updatedAt: original.orderUpdatedAt,
          currency: original.currency, unavailableQuoteLine: source.quoteLine }) });
    } else orders.set(id, { accounting: source, rentBasis: source.rentBasis, updatedAt: source.projection.orderUpdatedAt,
      currency: source.projection.currency, version: source.version });
  }
  const visibility = { id: { in: [...orders.keys()] } };
  const { scope: authorized, current } = await utilizationContext(tx, contacts, scope.tenantId, ids.map(id =>
    kind === "asset" ? { kind, assetId: id } : { kind, lotId: id }), { orderWhere: () => visibility });
  const registration = kind === "lot" ? await rentalRegistration(tx, authorized, [...lots.values()], window, observeSource) : undefined;
  const records = new Map(ids.map(id => [id, new Map<string, RentalPossessionHandover>()]));
  const rejected = new Map(ids.map(id => [id, new Set<string>()]));
  const observe = (id: string, row: RentalPossessionHandover) => {
    const history = histories.get(id), target = records.get(id), denied = rejected.get(id);
    const order = orders.get(row.orderId);
    if (!history || !target || !denied || !order) throw invalid();
    const through = row.returned ? Date.parse(row.returned.occurredAt) : history.end;
    const revisions = [row.orderUpdatedAt, row.allocationCreatedAt, row.allocationUpdatedAt, row.sourceCreatedAt, row.sourceUpdatedAt];
    if (revisions.some(at => at === null || !Number.isFinite(Date.parse(at)) || Date.parse(at) > history.asOf)
      || row.returned && (row.returned.recordedAt === null || Date.parse(row.returned.recordedAt) > history.asOf)) {
      history.gap("history_missing", Date.parse(row.pickup.pickedUpAt), through, row.allocationId);
      return;
    }
    if (row.orderUpdatedAt !== order.updatedAt || row.quantity <= 0 || row.quantity > row.allocationQuantity
      || row.returned?.recordedAt && Date.parse(row.returned.occurredAt) > Date.parse(row.returned.recordedAt)
      || row.received && (!row.received.recordedAt || Date.parse(row.received.recordedAt) > history.asOf
        || Date.parse(row.received.occurredAt) > Date.parse(row.received.recordedAt)) || denied.has(row.allocationId)
      || target.has(row.allocationId)) {
      history.gap("source_conflict", Date.parse(row.pickup.pickedUpAt), through, row.allocationId);
      target.delete(row.allocationId);
      denied.add(row.allocationId);
      return;
    }
    target.set(row.allocationId, row);
  };
  if (kind === "asset" && ids.length) {
    await readAssetPossessions(tx, authorized, ids.map(assetId => ({ assetId, history: histories.get(assetId)!, sites: [] })), observe, observeSource);
  } else if (ids.length) {
    const reads = ids.map(id => {
      const lot = lots.get(id), history = histories.get(id)!;
      if (!lot) throw invalid();
      return { lot, history, until: Math.min(history.end, lot.effectiveTo ? Date.parse(lot.effectiveTo) : history.end) };
    });
    const mappings = await readLotMappings(tx, authorized, reads, async id => {
      const lot = lots.get(id);
      if (!lot) throw invalid();
      return lot;
    }, async ids => {
      const loaded = await deps.lots.timeSources(tx, scope.tenantId, ids);
      for (const lot of loaded) lots.set(lot.id, lot);
      return loaded;
    }, observeSource);
    await readLotPossessions(tx, authorized, [...mappings.values()], observe, observeSource);
  }
  const frozen = await frozenRent(tx, scope, orders,
    new Map(ids.map(id => [kind === "lot" ? "lot:" + id : id, records.get(id)!])), window);
  const result = new Map<string, AccountingRentalHandovers>();
  for (const id of ids) {
    const history = histories.get(id)!, source = sources.get(id);
    const registered = registration?.get(id);
    if (!source || registration && !registered) throw invalid();
    const originals = [...records.get(id)!.values()];
    const targetKey = kind === "lot" ? "lot:" + id : id;
    const byLine = new Map<string, RentalPossessionHandover[]>();
    for (const row of originals) {
      const key = JSON.stringify([row.orderId, row.orderLineId]), rows = byLine.get(key) ?? [];
      rows.push(row);
      byLine.set(key, rows);
    }
    if (registered) history.gaps.push(...registered.gaps);
    const capacityConflicts = rentalConflicts(history, originals, registered);
    for (const orderId of links.get(id) ?? []) {
      const confirmation = frozen.get(orderId);
      for (const issue of confirmation?.conflicts ?? [])
        frozenConflict(history, kind, id, source.itemGroupId, orderId, issue, byLine);
      // 已冻结切片仍引用的分配丢失时，不能因本次未返回交接而认定该期没有出租。
      for (const [allocationId, slices] of confirmation?.slices.get(targetKey) ?? [])
        if (!records.get(id)!.has(allocationId)) for (const slice of slices)
          if (Date.parse(slice.recordedAt) <= history.asOf)
            history.gap("history_missing", Date.parse(slice.startAt), Date.parse(slice.endAt), allocationId);
    }
    const rentGaps: AccountingRentalHandovers["gaps"] = [];
    const entries = originals.map(row => {
      const candidates = frozen.get(row.orderId)?.slices.get(targetKey)?.get(row.allocationId) ?? [];
      const rent = rentSlices(kind, row, candidates, history);
      const start = Math.max(history.start, Date.parse(row.pickup.pickedUpAt));
      const end = Math.min(history.end, row.returned ? Date.parse(row.returned.occurredAt) : history.end);
      if (!rent.length && start < end) rentGaps.push({ reason: "rent_confirmation_missing", sourceId: row.allocationId,
        startAt: new Date(start).toISOString(), endAt: new Date(end).toISOString() });
      return { ...row, orderVersion: orders.get(row.orderId)!.version, rent };
    }).sort((a,b) => a.pickup.pickedUpAt.localeCompare(b.pickup.pickedUpAt) || a.allocationId.localeCompare(b.allocationId));
    const uniqueGaps = [...new Map([...history.gaps, ...rentGaps].map(gap => [JSON.stringify(gap), { ...gap }])).values()]
      .sort((a,b) => a.startAt.localeCompare(b.startAt) || a.endAt.localeCompare(b.endAt)
        || a.reason.localeCompare(b.reason) || (a.sourceId ?? "").localeCompare(b.sourceId ?? ""));
    const value = { target: { kind, id }, window: { ...window }, entries, gaps: uniqueGaps, compositionIdentity: "not_recorded" as const,
      currentTargetRevision: source.revision, sourceVersion: source.version,
      ...(registered && { registered: registered.facts.map(row => ({ ...row })), capacityConflicts }) };
    const targetBasis = basis.get(id)!;
    const factsVersion = accountingFactRevision({ format: "rental-handover-facts-v2", target: value.target, authorization,
      sources: [...targetBasis.keys()].sort().map(key => ({ key, revision: targetBasis.get(key)! })),
      handovers: accountingFactRows(entries.map(({ orderVersion: _orderVersion, ...entry }) => entry), row => row.allocationId),
      // 缺口按造成它的原件与校验依据比较，裁剪到移动观察尾端的缺口区间只属于投影版本。
      orders: [...new Set(links.get(id) ?? [])].sort().map(key => ({ id: key, version: orders.get(key)!.version,
        frozen: frozen.get(key)?.basisVersion ?? null })) });
    result.set(id, { ...value, factsVersion, version: requestFingerprint({ ...value, factsVersion,
      orders: (links.get(id) ?? []).map(orderId => orders.get(orderId)!.version),
      confirmations: (links.get(id) ?? []).flatMap(orderId => frozen.get(orderId)?.confirmations ?? []) }) });
  }
  await reader.current();
  await current();
  return result;
}

/** 授权按当前已核主体与有效范围比较，会话续期沿原授权复核。 */
function authorityVersion(scope: Scope) {
  const identity = getRequestIdentity();
  const locations = (value: { mode: string; locationIds: readonly string[] } | undefined) => value
    ? { mode: value.mode, ids: [...new Set(value.locationIds)].sort() } : null;
  return accountingFactRevision({ tenantId: scope.tenantId, workspaceId: scope.workspaceId, actor: scope.actor,
    own: scope.own, zone: scope.zone, locations: scope.locations ? [...new Set(scope.locations)].sort() : null,
    identity: { tenantId: identity?.tenantId, userId: identity?.userId, workspaceId: identity?.workspaceId,
      kind: identity?.kind, audience: identity?.audience, permissions: [...new Set(identity?.permissions ?? [])].sort(),
      isPlatformAdmin: identity?.isPlatformAdmin, isSaasAdmin: identity?.isSaasAdmin, organizationId: identity?.organizationId,
      dataScope: identity?.dataScope, locationScope: locations(identity?.locationScope),
      staffLocationScope: locations(identity?.staffLocationScope), staffApi: identity?.staffApi } });
}

async function rentalRegistration(tx: RentalCoreFactTransaction, scope: UtilizationSourceScope, lots: OperatingLot[], window: AssetUtilizationWindow,
  observe?: AccountingFactObserver) {
  const result = new Map(lots.map(lot => [lot.id, new UtilizationHistory(window)]));
  if (!lots.length) return result;
  const verified = await verifiedLotHistory(tx, scope, lots, observe);
  const active: LotRead[] = [];
  for (const lot of lots) {
    const history = result.get(lot.id)!;
    const until = Math.min(history.end, lot.effectiveTo ? Date.parse(lot.effectiveTo) : history.end);
    if (!verified.has(lot.id)) history.gap("source_conflict");
    else if (Date.parse(lot.recordedAt) > history.asOf) history.gap("history_missing");
    else if (Date.parse(lot.effectiveFrom) < until && until > history.start) active.push({ lot, history, until });
  }
  await readLotRegistered(tx, scope, active, observe);
  return result;
}

/** 只在原在册余量可证明的区间判断超量。相同毫秒的退回、换入和减量共同作用于下一段。 */
function rentalConflicts(history: UtilizationHistory, rows: RentalPossessionHandover[], registration?: UtilizationHistory) {
  const conflicts: AccountingRentalCapacityConflict[] = [];
  type Change = { rented: number; registered: number; unknown: number };
  const changes = new Map<number, Change>();
  const add = (at: number, kind: keyof Change, value: number) => {
    const change = changes.get(at) ?? { rented: 0, registered: 0, unknown: 0 };
    change[kind] += value;
    changes.set(at, change);
  };
  for (const row of rows) {
    const start = Math.max(history.start, Date.parse(row.pickup.pickedUpAt));
    const until = Math.min(history.end, row.returned ? Date.parse(row.returned.occurredAt) : history.end);
    if (start >= until) continue;
    add(start, "rented", row.quantity);
    add(until, "rented", -row.quantity);
  }
  if (registration) {
    for (const row of registration.facts) {
      add(Date.parse(row.startAt), "registered", row.quantity);
      add(Date.parse(row.endAt), "registered", -row.quantity);
    }
    for (const gap of registration.gaps) {
      add(Date.parse(gap.startAt), "unknown", 1);
      add(Date.parse(gap.endAt), "unknown", -1);
    }
  } else {
    add(history.start, "registered", 1);
    add(history.end, "registered", -1);
  }
  let active = 0, available = 0, unknown = 0, before = history.start;
  for (const [at, change] of [...changes].sort(([a],[b]) => a-b)) {
    if (before < at && !unknown && active > available) {
      history.gap("overlapping_rent", before, at);
      conflicts.push({ startAt: new Date(before).toISOString(), endAt: new Date(at).toISOString(),
        rentedQuantity: active, registeredQuantity: available });
    }
    active += change.rented;
    available += change.registered;
    unknown += change.unknown;
    before = at;
  }
  return conflicts;
}

async function frozenRent(tx: RentalCoreFactTransaction, scope: Scope, orders: ReadonlyMap<string, RentalOrderSource>,
  targets: ReadonlyMap<string, ReadonlyMap<string, RentalPossessionHandover>>, window: AssetUtilizationWindow) {
  const empty = accountingFactRevision([]);
  const result = new Map<string, FrozenRent>([...orders.keys()].map(id => [id,
    { slices: new Map(), conflicts: [], confirmations: [], basisVersion: empty }]));
  if (!orders.size) return result;
  const bounds = new UtilizationHistory(window);
  type FrozenRow = { orderId: string; quoteLine: number; body: unknown; basisVersion: string };
  const rows = await tx.$queryRaw<FrozenRow[]>(sql`SELECT "orderId","quoteLine",
    encode(sha256(convert_to(body::text,'UTF8')),'hex') AS "basisVersion",
    CASE WHEN octet_length(body::text)<=262144 THEN body END AS body FROM rental_confirmed_rent
    WHERE "tenantId"=${scope.tenantId} AND "workspaceId"=${scope.workspaceId}
      AND "orderId" IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify([...orders.keys()])} AS JSONB)))
    ORDER BY "orderId","quoteLine" LIMIT 10001`);
  if (rows.length > 10000) throw new UtilizationReadLimit("出租交接冻结切片");
  const originals = new Map<string, FrozenRow[]>();
  for (const row of rows) {
    if (!orders.has(row.orderId)) throw invalid();
    const original = originals.get(row.orderId) ?? [];
    original.push(row);
    originals.set(row.orderId, original);
  }
  let sliceCount = 0;
  for (const [id, target] of result) {
    const order = orders.get(id)!, sources = originals.get(id) ?? [], scopes = frozenLineScopes(order, bounds.asOf);
    const rowsByLine = new Map<number, FrozenRow[]>();
    const lines = new Map<number, AccountingOrder["projection"]["lines"]>();
    for (const line of order.accounting?.projection.lines ?? []) if (!line.reductionCode && !line.target) {
      const group = lines.get(line.quoteLine) ?? [];
      group.push(line);
      lines.set(line.quoteLine, group);
    }
    for (const row of sources) {
      const group = rowsByLine.get(row.quoteLine) ?? [];
      group.push(row);
      rowsByLine.set(row.quoteLine, group);
    }
    for (const [quoteLine, group] of rowsByLine) {
      const scoped = scopes.get(quoteLine) ?? null, projected = lines.get(quoteLine) ?? [];
      const record = group.length === 1 ? confirmedRentSchema.safeParse(decodePossessionJson(group[0].body)).data : undefined;
      const line = projected.length === 1 ? projected[0] : undefined;
      const matches = record && (order.accounting
        ? line && line.orderLineId === record.orderLineId && line.recordedAt === record.recordedAt && line.amount === record.amount
          && line.feeStartAt === record.feeStartAt && line.feeEndAt === record.feeEndAt
        : scoped && scoped.net !== null && scoped.net === record.amount);
      // 定位只采用原报价行和独立交接。原冻结正文失配时，保留原租金、现金的核对限制。
      if (!record || record.orderId !== id || record.quoteLine !== quoteLine || record.currency !== order.currency
        || order.rentBasis && record.quoteId !== order.rentBasis.quoteId
        || !matches || order.unavailableQuoteLine === quoteLine
        || !frozenSlicesConsistent(record, scoped)) {
        target.conflicts.push({ quoteLine, scope: scoped });
        continue;
      }
      const version = requestFingerprint(record);
      target.confirmations.push(version);
      for (const share of record.assets) {
        if (!targets.has(share.assetId)) continue;
        const allocations = target.slices.get(share.assetId) ?? new Map<string, FrozenSlice[]>();
        for (const slice of share.slices) {
          // 实物已核时保留完整原计租切片；缺失分配只在本查询窗内产生待核依据。
          if (!targets.get(share.assetId)!.has(slice.allocationId)
            && (Date.parse(slice.endAt) <= bounds.start || Date.parse(slice.startAt) >= bounds.end)) continue;
          if (++sliceCount > 10000) throw new UtilizationReadLimit("出租交接冻结份额");
          const slices = allocations.get(slice.allocationId) ?? [];
          slices.push({ quoteLine, method: record.method, recordedAt: record.recordedAt, version,
            kind: record.method === LOT_RENT_METHOD ? "lot" : "asset", orderLineId: record.orderLineId,
            lotRevision: "lotRevision" in share ? share.lotRevision : null, allocationId: slice.allocationId, quantity: slice.quantity,
            startAt: slice.startAt, endAt: slice.endAt, pickupBatchId: slice.pickupBatchId, returnId: slice.returnId, returnKind: slice.returnKind });
          allocations.set(slice.allocationId, slices);
        }
        target.slices.set(share.assetId, allocations);
      }
    }
    if (order.unavailableQuoteLine !== undefined && !rowsByLine.has(order.unavailableQuoteLine))
      target.conflicts.push({ quoteLine: order.unavailableQuoteLine, scope: scopes.get(order.unavailableQuoteLine) ?? null });
    target.conflicts.sort((a,b) => a.quoteLine-b.quoteLine);
    target.confirmations.sort();
    for (const allocations of target.slices.values()) for (const slices of allocations.values())
      slices.sort((a,b) => a.quoteLine-b.quoteLine || a.version.localeCompare(b.version));
    const original = order.rentBasis;
    target.basisVersion = accountingFactRevision({
      original: original ? { quoteId: original.quoteId, orderUpdatedAt: original.orderUpdatedAt, status: original.status,
        lineLinkStatus: original.lineLinkStatus, groups: original.groups, assetAttributions: original.assetAttributions } : null,
      conflicts: target.conflicts.map(issue => ({ quoteLine: issue.quoteLine, orderLineId: issue.scope?.orderLineId ?? null })),
      unavailableQuoteLine: order.unavailableQuoteLine,
      records: accountingFactRows(sources, row => String(row.quoteLine)) });
  }
  return result;
}

/** 原行和全体交接由原订单读口同版返回；未提供该依据的消费者继续保守核对。 */
function frozenLineScopes(order: RentalOrderSource, asOf: number) {
  const original = order.rentBasis, result = new Map<number, FrozenLine>();
  if (!original || original.status !== "available" || original.lineLinkStatus !== "available"
    || !Number.isFinite(Date.parse(original.orderUpdatedAt)) || Date.parse(original.orderUpdatedAt) > asOf) return result;
  const previews = new Map(original.assetAttributions.map(row => [row.quoteLine, row]));
  const seen = new Set<number>();
  for (const line of original.groups.flatMap(group => group.lines)) {
    if (seen.has(line.quoteLine)) { result.delete(line.quoteLine); continue; }
    seen.add(line.quoteLine);
    if (!line.originalOrderLineId) continue;
    const preview = previews.get(line.quoteLine);
    const known = preview?.status === "preview" ? preview : null;
    result.set(line.quoteLine, { orderLineId: line.originalOrderLineId, itemGroupId: line.itemGroupId, net: line.net,
      targets: known ? new Map(known.assets.map(asset => [asset.assetId, asset.slices])) : null,
      ...(known && { term: { startAt: known.feeStartAt, endAt: known.feeEndAt } }) });
  }
  return result;
}

function frozenSlicesConsistent(record: ConfirmedRent, source: FrozenLine | null) {
  const from = Date.parse(record.feeStartAt), until = Date.parse(record.feeEndAt);
  const recorded = Date.parse(record.recordedAt), updated = Date.parse(record.orderUpdatedAt);
  if (!Number.isFinite(from) || !Number.isFinite(until) || from >= until
    || !Number.isFinite(recorded) || !Number.isFinite(updated) || updated > recorded
    || source && (record.orderLineId !== source.orderLineId || record.amount !== source.net)
    || source?.term && (from !== Date.parse(source.term.startAt) || until !== Date.parse(source.term.endAt))) return false;
  return record.assets.every(share => {
    if (new Set(share.slices.map(slice => slice.allocationId)).size !== share.slices.length
      || share.slices.some(slice => {
        const start = Date.parse(slice.startAt), end = Date.parse(slice.endAt);
        return !Number.isFinite(start) || !Number.isFinite(end) || start < from || end > until || start >= end || end > recorded;
      })) return false;
    if (!source?.targets) return true;
    const slices = source.targets.get(share.assetId);
    return record.method !== LOT_RENT_METHOD && slices !== undefined
      && sliceEvidenceVersion(share.slices) === sliceEvidenceVersion(slices);
  }) && (!source?.targets || source.targets.size === record.assets.length);
}

/** 同一时刻的合法 offset 写法按毫秒核对，原字符串仍完整参与原件指纹。 */
function sliceEvidenceVersion(slices: readonly SliceEvidence[]) {
  return accountingFactRevision(accountingFactRows(slices.map(slice => ({
    allocationId: slice.allocationId, quantity: slice.quantity,
    startAt: Date.parse(slice.startAt), endAt: Date.parse(slice.endAt),
    pickupBatchId: slice.pickupBatchId, returnId: slice.returnId, returnKind: slice.returnKind
  })), slice => slice.allocationId));
}

/** 坏正文的对象与时刻均由原报价行和实际交接限定，未知范围沿原订单保守标缺。 */
function frozenConflict(history: UtilizationHistory, kind: AssetPeriodTarget["kind"], id: string, itemGroupId: string,
  orderId: string, issue: FrozenConflict, byLine: ReadonlyMap<string, RentalPossessionHandover[]>) {
  const source = issue.scope;
  if (source?.targets) {
    if (kind === "asset") for (const slice of source.targets.get(id) ?? [])
      history.gap("source_conflict", Date.parse(slice.startAt), Date.parse(slice.endAt), orderId);
    return;
  }
  const rows = source ? byLine.get(JSON.stringify([orderId, source.orderLineId])) : undefined;
  // 套装父型号不同于已核子件，实际同行交接仍能精确界定受影响份额。
  if (!rows?.length && source && kind === "lot" && source.itemGroupId !== itemGroupId) return;
  if (rows?.length) {
    for (const row of rows) history.gap("source_conflict", Date.parse(row.pickup.pickedUpAt),
      row.returned ? Date.parse(row.returned.occurredAt) : history.end, orderId);
  } else history.gap("source_conflict", history.start, history.end, orderId);
}

function rentSlices(kind: AssetPeriodTarget["kind"], row: RentalPossessionHandover, slices: FrozenSlice[], history: UtilizationHistory) {
  const result: AccountingRentalSlice[] = [];
  if (!row.returned) return result;
  for (const slice of slices) {
    if (Date.parse(slice.recordedAt) > history.asOf) continue;
    if (slice.kind !== kind || slice.orderLineId !== row.orderLineId || slice.quantity !== row.quantity
      || slice.pickupBatchId !== row.pickup.batchId || slice.returnId !== row.returned.id || slice.returnKind !== row.returned.kind
      || row.returned.recordedAt === null || Date.parse(row.returned.recordedAt) > Date.parse(slice.recordedAt)
      || Date.parse(row.pickup.recordedAt) > Date.parse(slice.recordedAt)
      || Date.parse(slice.startAt) < Date.parse(row.pickup.pickedUpAt) || Date.parse(slice.endAt) > Date.parse(row.returned.occurredAt)) {
      history.gap("source_conflict", Date.parse(row.pickup.pickedUpAt), Date.parse(row.returned.occurredAt), row.allocationId);
      continue;
    }
    const { kind: _kind, orderLineId: _orderLineId, ...original } = slice;
    result.push(original);
  }
  return result;
}
