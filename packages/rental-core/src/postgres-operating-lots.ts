/** 原接收根份额、经营批次区间及拆并前后像；与原幂等账处于同一业务事务。 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql, join } from "@prisma/client/runtime/library";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { RequestIdentity } from "@rental-os/platform-server/request-identity";
import type { RentalCoreFactContacts, RentalCoreFactStorage, RentalCoreFactTransaction } from "./core-fact-storage";
import { lockRentalBusinessTenant } from "./postgres-business-fence";
import { postgresUtc } from "./postgres-utc";
import { retainPartnerLots } from "./postgres-partner-custody";
import { RENTAL_CURRENCY_CODES, type RentalCurrency } from "./contracts";
import { exitedQuantity, exitHandoverTotals, type AssetExitSubject } from "./postgres-asset-exit-facts";
import { verifiedLotHistory } from "./postgres-asset-utilization-lineage";
import { requireRentalIndustryEntitlement, RENTAL_INDUSTRY_FEATURES } from "./industry-entitlements";
import { inheritedLotCost, legacyLotRanges, type OperatingLotCosts, type OperatingLotCostRow } from "./operating-lot-costs";
import { lotCostForRestructure, lotHandover, lotPeriodHistory } from "./postgres-operating-lot-handover";
import type { ReceiptCostRecord } from "./receipt-costs";
import { LOT_READ_CODES, LOT_ACTIONS, lotActionSchema, lotPortionTotals, OperatingLotSchema, OperatingLotEventSchema, OperatingLotRootSchema,
  OperatingLotSourceSchema, type OperatingLot, type OperatingLotSource, type OperatingLotEvent, type OperatingLotList,
  type OperatingLotView, type RegisterLot, type RestructureLot, type LotAction } from "./operating-lots";
export function assertLotAuthority(identity: Partial<RequestIdentity> | undefined, tenantId: string, workspaceId: string, write = false) {
  if (!identity?.userId || identity.tenantId !== tenantId || identity.workspaceId !== workspaceId || !workspaceId || identity.isSaasAdmin
    || !["operator", "staff"].includes(identity.audience ?? "") || !Array.isArray(identity.permissions)
    || !(write ? ["rental-core:asset:batch:manage"] : LOT_READ_CODES).some(code => identity.permissions!.includes(code)) && !identity.permissions.includes("*"))
    throw new ForbiddenException("当前身份缺少经营批次权限");
  return identity.userId;
}
const uuid = z.string().uuid(), invalid = () => new ServiceUnavailableException("经营批次原谱系不完整或来源冲突");
const decode = (value: unknown) => { try { return typeof value === "string" ? JSON.parse(value) : value; } catch { throw invalid(); } };
type Row = { id: string; tenantId: string; workspaceId: string; itemGroupId: string; locationId: string; revision: number;
  quantity: number; effectiveFrom: Date; effectiveTo: Date | null; createdBy: string; body: unknown };
type RootRow = { id: string; acquisitionId: string; claimId: string; quantity: number; body: unknown };
type LotScope<Tx extends RentalCoreFactTransaction> = ReturnType<RentalOperatingLotRepository<Tx>["scope"]>;
type LotRoot = z.infer<typeof OperatingLotRootSchema>;
type LotHistoryRow = { revision: number; body: unknown };
type LotCostBatch<Tx extends RentalCoreFactTransaction> = { tx: Tx; scope: LotScope<Tx>; lots: Map<string, OperatingLot>;
  roots: Map<string, LotRoot[]>; allRoots: LotRoot[] };
export interface OperatingLotAccountingSource {
  source: AssetExitSubject["source"]; basis: OperatingLotCosts; inherited: Awaited<ReturnType<typeof lotHandover>>;
  conflictingSnapshots: ReadonlySet<string>;
}
/** 存量关期若跨层冻结了同一接收份额，汇总不能同时采用两层，也不能篡改任一原版。
 * 只传有歧义的口径和月份，原批次单查继续可追溯。 */
function conflictingSnapshots(lot: OperatingLot, roots: Map<string, LotRoot[]>,
  history: Awaited<ReturnType<typeof lotPeriodHistory>>["history"]) {
  const conflicts = new Set<string>();
  if (!lot.parentIds.length) return conflicts;
  const rootIds = new Set(lot.portions.map(row => row.rootId));
  const snapshots = (id: string) => {
    const shared = new Set(roots.get(id)!.filter(row => rootIds.has(row.id)).map(row => row.source.claimId));
    const versions = new Map<string, Set<string>>();
    for (const { input, snapshot } of history.get(id) ?? []) {
      if (!snapshot) continue;
      const keys = new Set(snapshot.entries.filter(entry => entry.source === "receipt" && shared.has(entry.sourceId))
        .map(entry => entry.metric === "capital" || entry.metric === "expense" ? "cost:" + entry.sourceId : "payment:" + entry.key));
      if (input.action === "close") versions.set("closed:" + input.month, keys);
      versions.set("adjusted:" + input.month, keys);
    }
    return versions;
  };
  const current = snapshots(lot.id);
  if (!current.size) return conflicts;
  for (const id of history.keys()) {
    if (id === lot.id) continue;
    for (const [period, keys] of snapshots(id)) {
      const own = current.get(period);
      if (own && [...keys].some(key => own.has(key))) conflicts.add(period);
    }
  }
  return conflicts;
}
function verifyPortions(record: OperatingLot, portions: OperatingLot["portions"]) {
  if (!isDeepStrictEqual(portions, [...record.portions].sort((a,b) => a.rootId.localeCompare(b.rootId)))) throw invalid();
}
export class RentalOperatingLotRepository<Tx extends RentalCoreFactTransaction> {
  constructor(private readonly store: RentalCoreFactStorage<Tx>, private readonly contacts: RentalCoreFactContacts<Tx>,
    private readonly source: (tx: Tx, tenantId: string, id: string, revision: number, claimId: string) => Promise<OperatingLotSource>) {}
  private scope(tx: Tx, tenantId: string, write = false) {
    const identity = structuredClone(this.contacts.getRequestIdentity()) as Partial<RequestIdentity> | undefined,
      workspaceId = this.contacts.getRequestWorkspaceId() ?? "", locations = structuredClone(this.contacts.getRequestLocationIds()),
      dataScope = this.contacts.getRequestDataScope(), actor = assertLotAuthority(identity, tenantId, workspaceId, write);
    const current = async () => {
      const resolved = await this.contacts.resolveWorkspaceId(tx, tenantId);
      assertLotAuthority(this.contacts.getRequestIdentity() as Partial<RequestIdentity>, tenantId, workspaceId, write);
      if (!isDeepStrictEqual(identity, this.contacts.getRequestIdentity()) || !isDeepStrictEqual(locations, this.contacts.getRequestLocationIds())
        || dataScope !== this.contacts.getRequestDataScope() || actor !== this.contacts.getRequestUserId()
        || resolved !== workspaceId || workspaceId !== this.contacts.getRequestWorkspaceId()) throw new ForbiddenException("经营批次身份或范围已变化");
    };
    const visible = (row: OperatingLot) => {
      if (row.tenantId !== tenantId || row.workspaceId !== workspaceId || locations !== undefined && !locations.includes(row.locationId)
        || dataScope === "own" && row.recordedBy !== actor) throw new ForbiddenException("经营批次不在当前地点或本人范围");
    };
    return { tenantId, workspaceId, locations, dataScope, actor, current, visible };
  }
  private parse(row: Row) {
    const value = OperatingLotSchema.safeParse(decode(row.body)); if (!value.success) throw invalid();
    const lot = value.data;
    if (lot.id !== row.id || lot.tenantId !== row.tenantId || lot.workspaceId !== row.workspaceId || lot.itemGroupId !== row.itemGroupId
      || lot.locationId !== row.locationId || lot.revision !== row.revision || lot.quantity !== row.quantity || lot.recordedBy !== row.createdBy
      || !(row.effectiveFrom instanceof Date) || row.effectiveFrom.toISOString() !== lot.effectiveFrom
      || (row.effectiveTo?.toISOString() ?? null) !== lot.effectiveTo) throw invalid();
    return lot;
  }
  private async load(tx: Tx, scope: ReturnType<RentalOperatingLotRepository<Tx>["scope"]>, id: string, lock = false) {
    if (!uuid.safeParse(id).success) throw new BadRequestException("经营批次标识无效");
    const rows = await tx.$queryRaw<Row[]>(sql`SELECT * FROM rental_operating_lots WHERE "tenantId"=${scope.tenantId}
      AND "workspaceId"=${scope.workspaceId} AND id=${id} ${lock ? sql`FOR UPDATE` : sql``}`);
    if (rows.length > 1) throw invalid(); if (!rows.length) return null;
    const record = this.parse(rows[0]); scope.visible(record);
    const portions = await tx.$queryRaw<Array<{ rootId: string; quantity: number }>>(sql`SELECT "rootId",quantity FROM rental_operating_lot_portions
      WHERE "tenantId"=${scope.tenantId} AND "workspaceId"=${scope.workspaceId} AND "lotId"=${id} ORDER BY "rootId"`);
    verifyPortions(record, portions);
    return record;
  }
  private async roots(tx: Tx, scope: LotScope<Tx>, record: OperatingLot) {
    const roots = await tx.$queryRaw<RootRow[]>(sql`
      SELECT id,"acquisitionId","claimId",quantity,body FROM rental_operating_lot_roots WHERE "tenantId"=${scope.tenantId}
      AND "workspaceId"=${scope.workspaceId} AND id IN (${join(record.portions.map(part => part.rootId))}) ORDER BY id`);
    return this.verifyRoots(scope, record, roots);
  }
  private verifyRoots(scope: LotScope<Tx>, record: OperatingLot, roots: RootRow[]) {
    if (roots.length !== record.portions.length) throw invalid();
    return roots.map(row => {
      const parsed = OperatingLotRootSchema.safeParse(decode(row.body)); if (!parsed.success) throw invalid(); const root = parsed.data;
      if (row.id !== root.id || row.quantity !== root.quantity || row.acquisitionId !== root.source.acquisitionId || row.claimId !== root.source.claimId
        || root.tenantId !== scope.tenantId || root.workspaceId !== scope.workspaceId || root.source.itemGroupId !== record.itemGroupId
        || root.source.locationId !== record.locationId || root.source.unit !== record.unit || root.source.currency !== record.currency
        || record.portions.find(part => part.rootId === root.id)!.quantity > root.quantity) throw invalid();
      return root;
    });
  }
  /** 只在同租户/空间内部核数量与边界，不将相邻批次详情泄露给当前对象的读取者。 */
  private async lineage(tx: Tx, scope: LotScope<Tx>, record: OperatingLot,
    batch?: { lots: ReadonlyMap<string, OperatingLot>; roots: ReturnType<RentalOperatingLotRepository<Tx>["verifyRoots"]> }) {
    const related = async (ids: string[]) => {
      if (batch) return ids.map(id => {
        const value = batch.lots.get(id);
        if (!value) throw invalid();
        return value;
      });
      const rows = await tx.$queryRaw<Row[]>(sql`SELECT * FROM rental_operating_lots WHERE "tenantId"=${scope.tenantId}
        AND "workspaceId"=${scope.workspaceId} AND id IN (${join(ids)}) ORDER BY id`);
      if (rows.length !== ids.length) throw invalid();
      const result = rows.map(row => this.parse(row));
      if (!isDeepStrictEqual(result.map(row => row.id).sort(), [...ids].sort())) throw invalid();
      return result;
    };
    const transition = async (parentIds: string[], childIds: string[]) => {
      const parents = await related(parentIds), children = await related(childIds), at = parents[0].effectiveTo;
      const basis = (row: OperatingLot) => [row.itemGroupId, row.locationId, row.unit, row.currency, row.owner];
      if (!at || parents.some(row => !isDeepStrictEqual([...row.childIds].sort(), [...childIds].sort()) || row.effectiveTo !== at)
        || children.some(row => !isDeepStrictEqual([...row.parentIds].sort(), [...parentIds].sort()) || row.effectiveFrom !== at)
        || [...parents, ...children].some(row => !isDeepStrictEqual(basis(row), basis(record)))) throw invalid();
      try { if (!isDeepStrictEqual(lotPortionTotals(parents), lotPortionTotals(children))) throw invalid(); } catch { throw invalid(); }
    };
    if (!record.parentIds.length) {
      if (record.portions.length !== 1 || record.portions[0].rootId !== record.id) throw invalid();
      const [root] = batch?.roots ?? await this.roots(tx, scope, record);
      if (root.quantity !== record.quantity || root.recordedAt !== record.recordedAt || root.recordedBy !== record.recordedBy
        || Date.parse(record.effectiveFrom) < Date.parse(root.source.receiptRecordedAt)
        || Date.parse(record.effectiveFrom) > Date.parse(record.recordedAt)) throw invalid();
    } else {
      const parents = await related(record.parentIds);
      if (!parents[0].childIds.includes(record.id)) throw invalid();
      await transition(record.parentIds, parents[0].childIds);
    }
    if (record.childIds.length) {
      const children = await related(record.childIds);
      if (!children[0].parentIds.includes(record.id)) throw invalid();
      await transition(children[0].parentIds, record.childIds);
    }
  }
  private async history(tx: Tx, scope: ReturnType<RentalOperatingLotRepository<Tx>["scope"]>, record: OperatingLot, prepared?: LotHistoryRow[]) {
    const { tenantId, workspaceId, id } = record;
    const rows = prepared ?? await tx.$queryRaw<LotHistoryRow[]>(sql`SELECT revision,body FROM rental_operating_lot_events
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "lotId"=${id} ORDER BY revision`);
    if (rows.length !== record.revision) throw invalid();
    const history = rows.map((row, index) => {
      const parsed = OperatingLotEventSchema.safeParse(decode(row.body));
      if (!parsed.success) throw invalid();
      const event = parsed.data;
      if (row.revision !== index + 1 || event.after.revision !== row.revision || event.after.id !== id
        || event.action !== (index === 0 && record.parentIds.length === 0 ? "register" : "restructure")
        || event.recordedAt !== event.after.updatedAt || index === 0 && event.recordedBy !== event.after.recordedBy
        || event.after.tenantId !== tenantId || event.after.workspaceId !== workspaceId) throw invalid();
      scope.visible(event.after);
      if (event.before) scope.visible(event.before);
      return event;
    });
    const [created, closed] = history;
    if (created.before !== null || created.recordedAt !== record.recordedAt || !isDeepStrictEqual(history.at(-1)!.after, record))
      throw invalid();
    // 拆并只关闭父区间，原权属和成本根份额必须与第一次登记完全相同。
    if (closed && (!isDeepStrictEqual(closed.before, created.after) || closed.recordedAt < created.recordedAt
      || !isDeepStrictEqual(record, { ...created.after, revision: 2, childIds: record.childIds,
        effectiveTo: closed.recordedAt, updatedAt: closed.recordedAt }))) throw invalid();
    return history;
  }
  async read(tenantId: string, id: string, allowMissing = false, receiptOnly = false): Promise<Omit<OperatingLotView,"timeZone"> | null> {
    return this.store.$transaction(async tx => {
      const scope = this.scope(tx, tenantId);
      if (!receiptOnly) await requireRentalIndustryEntitlement(this.contacts.industryEntitlement, tx, scope, RENTAL_INDUSTRY_FEATURES.assetLifecycle);
      await scope.current(); const record = await this.load(tx, scope, id);
      if (!record) { await scope.current(); if (allowMissing) return null; throw new NotFoundException("经营批次不在当前范围"); }
      const roots = await this.roots(tx, scope, record);
      // 只返回已获权的本批原文。相邻数量相等仍须能追到每个原接收和历次拆并的前后像。
      if (!(await verifiedLotHistory(tx, scope, [record])).has(id)) throw invalid();
      const history = await this.history(tx, scope, record);
      await scope.current(); return { record, roots: roots.map(({ claimOffset, ...publicRoot }) => publicRoot), history };
    }, { isolationLevel: "RepeatableRead" });
  }
  async costs(tenantId: string, id: string, revision: number, confirmed: (tx: Tx, claimId: string) => Promise<ReceiptCostRecord | null>,
    existingTx?: Tx, batch?: LotCostBatch<Tx>): Promise<OperatingLotCosts> {
    if (!Number.isSafeInteger(revision) || revision < 1 || revision > 2) throw new BadRequestException("经营批次修订无效");
    const read = async (tx: Tx): Promise<OperatingLotCosts> => {
      const scope = batch?.scope ?? this.scope(tx, tenantId);
      if (batch && (batch.tx !== tx || scope.tenantId !== tenantId)) throw invalid();
      if (!batch) {
        await requireRentalIndustryEntitlement(this.contacts.industryEntitlement, tx, scope, RENTAL_INDUSTRY_FEATURES.assetLifecycle);
        await scope.current();
      }
      const lot = batch ? batch.lots.get(id) : await this.load(tx, scope, id);
      if (!lot) throw new NotFoundException("经营批次不在当前范围");
      scope.visible(lot);
      if (lot.revision !== revision) throw new ConflictException("经营批次已变化，请重新准备");
      const roots = batch ? batch.roots.get(id)! : await this.roots(tx, scope, lot);
      await this.lineage(tx, scope, lot, batch ? { lots: batch.lots, roots } : undefined);
      const loaded = batch?.lots ?? new Map([[lot.id, lot]]);
      const readLots = async (ids: string[]) => {
        const missing = ids.filter(key => !loaded.has(key));
        if (missing.length && !batch) {
          const rows = await tx.$queryRaw<Row[]>(sql`SELECT * FROM rental_operating_lots WHERE "tenantId"=${tenantId}
            AND "workspaceId"=${scope.workspaceId} AND id IN (${join(missing)})`);
          for (const row of rows) {
            const related = this.parse(row);
            if (related.tenantId !== tenantId || related.workspaceId !== scope.workspaceId || !missing.includes(related.id)
              || related.locationId !== lot.locationId || related.currency !== lot.currency || related.unit !== lot.unit
              || related.itemGroupId !== lot.itemGroupId || !isDeepStrictEqual(related.owner, lot.owner)) throw invalid();
            loaded.set(related.id, related);
          }
        }
        return ids.map(key => {
          const value = loaded.get(key);
          if (!value || value.locationId !== lot.locationId || value.currency !== lot.currency || value.unit !== lot.unit
            || value.itemGroupId !== lot.itemGroupId || !isDeepStrictEqual(value.owner, lot.owner)) throw invalid();
          return value;
        });
      };
      const rows: OperatingLotCostRow[] = [];
      const claims = new Map<string, ReceiptCostRecord | null>();
      for (const root of roots) {
        const { claimId, acquisitionId, claimQuantity } = root.source;
        if (!claims.has(claimId)) claims.set(claimId, await confirmed(tx, claimId));
        const cost = claims.get(claimId);
        const row: OperatingLotCostRow = { rootId: root.id, acquisitionId, claimId, claimQuantity,
          quantity: lot.portions.find(part => part.rootId === root.id)!.quantity,
          confirmedCostRevision: cost?.revision ?? null, capital: null, expense: null };
        if (cost) {
          const source = cost.source;
          if (source.acquisitionId !== acquisitionId || source.claimId !== claimId || source.lineId !== root.source.lineId
            || source.receiptType !== "stock_receive" || source.receiptId !== root.source.receiptId
            || source.quantity !== claimQuantity || source.currency !== lot.currency || source.locationId !== lot.locationId
            || source.groupId !== lot.itemGroupId || source.unit !== lot.unit) throw invalid();
          let rootRanges;
          if (root.claimOffset === undefined && batch) {
            const siblings = batch.allRoots.filter(row => row.source.acquisitionId === acquisitionId && row.source.claimId === claimId);
            const preceding = siblings.filter(row => row.claimOffset === undefined && (row.recordedAt < root.recordedAt
              || row.recordedAt === root.recordedAt && row.id < root.id)).reduce((sum, row) => sum + row.quantity, 0);
            const reserved = siblings.flatMap(row => row.claimOffset === undefined ? [] : [{ offset: row.claimOffset, quantity: row.quantity }])
              .sort((a, b) => a.offset - b.offset);
            rootRanges = legacyLotRanges(preceding, root.quantity, claimQuantity, reserved);
          } else if (root.claimOffset === undefined) {
            // UUID breaks ties between legacy registrations with the same recorded instant.
            const totals = await tx.$queryRaw<Array<{ preceding: unknown }>>(sql`SELECT COALESCE(SUM(quantity),0) AS preceding
              FROM rental_operating_lot_roots WHERE "tenantId"=${tenantId} AND "workspaceId"=${scope.workspaceId}
              AND "acquisitionId"=${acquisitionId} AND "claimId"=${claimId} AND (body -> 'claimOffset') IS NULL
              AND ((body ->> 'recordedAt') < ${root.recordedAt}
                OR ((body ->> 'recordedAt') = ${root.recordedAt} AND id < ${root.id}))`);
            if (totals.length !== 1 || totals[0].preceding == null) throw invalid();
            const reserved = await tx.$queryRaw<Array<{ startOffset: unknown; quantity: number }>>(sql`SELECT
              CAST((body ->> 'claimOffset') AS BIGINT) AS "startOffset",quantity
              FROM rental_operating_lot_roots WHERE "tenantId"=${tenantId} AND "workspaceId"=${scope.workspaceId}
              AND "acquisitionId"=${acquisitionId} AND "claimId"=${claimId} AND (body -> 'claimOffset') IS NOT NULL ORDER BY "startOffset"`);
            rootRanges = legacyLotRanges(Number(totals[0].preceding), root.quantity, claimQuantity,
              reserved.map(row => ({ offset: Number(row.startOffset), quantity: row.quantity })));
          } else rootRanges = [{ offset: root.claimOffset, quantity: root.quantity }];
          const cents = { capital: 0, expense: 0 };
          for (const allocation of cost.fields.allocations) cents[allocation.classification] = Math.round(allocation.amount * 100);
          const value = await inheritedLotCost({ lot, rootId: root.id, rootQuantity: root.quantity,
            rootRanges, claimQuantity, cents, readLots });
          row.capital = value.capital / 100;
          row.expense = value.expense / 100;
        }
        rows.push(row);
      }
      if (!batch) await scope.current();
      return { lotId: lot.id, lotRevision: lot.revision, currency: lot.currency, unit: lot.unit,
        effectiveFrom: lot.effectiveFrom, effectiveTo: lot.effectiveTo, method: "root_quantity_transition_v1", rows };
    };
    return existingTx ? read(existingTx) : this.store.$transaction(read, { isolationLevel: "RepeatableRead" });
  }
  private handoverReaders(tx: Tx, scope: ReturnType<RentalOperatingLotRepository<Tx>["scope"]>,
    confirmed: (client: Tx, claimId: string) => Promise<ReceiptCostRecord | null>, basis?: OperatingLotCosts) {
    const receipts = new Map<string, ReceiptCostRecord | null>();
    const receipt = async (client: Tx, id: string) => {
      if (!receipts.has(id)) receipts.set(id, await confirmed(client, id));
      return receipts.get(id)!;
    };
    const read = async (id: string) => {
      const lot = await this.load(tx, scope, id);
      if (!lot) throw invalid();
      return { lot, history: await this.history(tx, scope, lot) };
    };
    const costs = async (lot: OperatingLot) => lot.id === basis?.lotId ? basis
      : this.costs(scope.tenantId, lot.id, lot.revision, receipt, tx);
    return { read, costs };
  }

  async accountingHandover(tx: Tx, tenantId: string, basis: OperatingLotCosts, zone: string, lock: boolean,
    confirmed: (client: Tx, claimId: string) => Promise<ReceiptCostRecord | null>) {
    const scope = this.scope(tx, tenantId);
    await scope.current();
    const target = await this.load(tx, scope, basis.lotId);
    if (!target || target.revision !== basis.lotRevision) throw invalid();
    if (lock && target.effectiveTo) throw new ConflictException("已拆并的原批次只供追溯，请在相应后继批次核对经营凭证");
    const result = await lotHandover(tx, { target, zone, lock, ...this.handoverReaders(tx, scope, confirmed, basis) });
    if (target.effectiveTo) result.gaps.add("lot_restructured");
    await scope.current();
    return result;
  }

  async list(tenantId: string, after?: string, acquisitionId?: string): Promise<Omit<OperatingLotList,"timeZone">> {
    if (after && !uuid.safeParse(after).success || acquisitionId && !uuid.safeParse(acquisitionId).success) throw new BadRequestException("经营批次筛选无效");
    return this.store.$transaction(async tx => {
      const scope=this.scope(tx,tenantId);
      await requireRentalIndustryEntitlement(this.contacts.industryEntitlement,tx,scope,RENTAL_INDUSTRY_FEATURES.assetLifecycle); await scope.current();
      const rows=await tx.$queryRaw<Row[]>(sql`SELECT l.* FROM rental_operating_lots l WHERE l."tenantId"=${tenantId} AND l."workspaceId"=${scope.workspaceId}
        ${scope.locations !== undefined ? scope.locations.length ? sql`AND l."locationId" IN (${join(scope.locations)})` : sql`AND 1=0` : sql``}
        ${scope.dataScope === "own" ? sql`AND l."createdBy"=${scope.actor}` : sql``} ${after ? sql`AND l.id>${after}` : sql``}
        ${acquisitionId ? sql`AND EXISTS(SELECT 1 FROM rental_operating_lot_portions p JOIN rental_operating_lot_roots r ON r.id=p."rootId"
          AND r."tenantId"=p."tenantId" AND r."workspaceId"=p."workspaceId" WHERE p."tenantId"=l."tenantId" AND p."workspaceId"=l."workspaceId" AND p."lotId"=l.id AND r."acquisitionId"=${acquisitionId})` : sql``}
        ORDER BY l.id LIMIT 51`);
      if(rows.length>51)throw invalid(); const records=rows.slice(0,50).map(row=>{const record=this.parse(row);scope.visible(record);return record;});
      await scope.current(); return { rows:records, after:after??null, nextAfter:rows.length>50?records.at(-1)!.id:null };
    },{isolationLevel:"RepeatableRead"});
  }
  /** 仅用于同一只读快照的经营期间。先验本批权限，再补齐拆并两侧的邻接批次。旁支只作数量核验，不返回。 */
  async timeSources(tx: Tx, tenantId: string, ids: readonly string[]) {
    const scope = this.scope(tx, tenantId);
    await scope.current();
    const requested = [...new Set(ids)];
    if (!requested.length || requested.length > 100 || requested.some(id => !uuid.safeParse(id).success))
      throw new BadRequestException("历史批次标识或数量无效");
    const lots = new Map<string, OperatingLot>();
    const load = async (keys: string[]) => {
      const missing = [...new Set(keys)].filter(id => !lots.has(id));
      if (!missing.length) return;
      const rows = await tx.$queryRaw<Row[]>(sql`SELECT * FROM rental_operating_lots WHERE "tenantId"=${tenantId}
        AND "workspaceId"=${scope.workspaceId} AND id IN (${join(missing)})`);
      for (const row of rows) lots.set(row.id, this.parse(row));
      if (rows.length !== missing.length || missing.some(id => !lots.has(id))) throw invalid();
    };
    await load(requested);
    const records = requested.map(id => lots.get(id)!);
    records.forEach(scope.visible);
    const parts = await tx.$queryRaw<Array<{ lotId: string; rootId: string; quantity: number }>>(sql`
      SELECT "lotId","rootId",quantity FROM rental_operating_lot_portions WHERE "tenantId"=${tenantId}
      AND "workspaceId"=${scope.workspaceId} AND "lotId" IN (${join(requested)}) ORDER BY "lotId","rootId"`);
    const byLot = new Map<string, OperatingLot["portions"]>();
    for (const { lotId, rootId, quantity } of parts) {
      const portions = byLot.get(lotId) ?? [];
      portions.push({ rootId, quantity });
      byLot.set(lotId, portions);
    }
    for (const lot of records) verifyPortions(lot, byLot.get(lot.id) ?? []);
    const rootIds = [...new Set(parts.map(part => part.rootId))];
    const roots = await tx.$queryRaw<RootRow[]>(sql`SELECT id,"acquisitionId","claimId",quantity,body FROM rental_operating_lot_roots
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${scope.workspaceId} AND id IN (${join(rootIds)})`);
    const byRoot = new Map(roots.map(row => [row.id, row]));
    if (byRoot.size !== rootIds.length || roots.length !== rootIds.length) throw invalid();
    await load(records.flatMap(row => row.parentIds.concat(row.childIds)));
    // 任一父批应指向同一组子批，任一子批也应指向同一组父批。复用单件读口的双向一致性与份额守恒校验。
    await load(records.flatMap(row => [
      ...(row.parentIds.length ? lots.get(row.parentIds[0])!.childIds : []),
      ...(row.childIds.length ? lots.get(row.childIds[0])!.parentIds : [])
    ]));
    for (const record of records) {
      const verified = this.verifyRoots(scope, record, record.portions.map(part => {
        const root = byRoot.get(part.rootId);
        if (!root) throw invalid();
        return root;
      }));
      await this.lineage(tx, scope, record, { lots, roots: verified });
    }
    await scope.current();
    return records;
  }
  /** 多批分配须先核全体范围，再按稳定顺序锁定。锁后核对原修订和祖先份额，旁支只参与守恒校验。 */
  private async verifiedTargets(tx: Tx, scope: LotScope<Tx>, ids: readonly string[], lock: boolean) {
    const keys = [...new Set(ids)].sort();
    if (!keys.length || keys.some(id => !uuid.safeParse(id).success)) throw new BadRequestException("经营批次标识无效");
    await scope.current();
    const rows = await tx.$queryRaw<Row[]>(sql`SELECT * FROM rental_operating_lots WHERE "tenantId"=${scope.tenantId}
      AND "workspaceId"=${scope.workspaceId} AND id IN (${join(keys)})`);
    const targets = new Map<string, OperatingLot>();
    for (const row of rows) {
      const record = this.parse(row);
      scope.visible(record);
      targets.set(record.id, record);
    }
    if (rows.length !== keys.length || keys.some(id => !targets.has(id))) throw new NotFoundException("经营批次不在当前范围");
    if (lock) {
      await scope.current();
      const locked = await tx.$queryRaw<Row[]>(sql`SELECT * FROM rental_operating_lots WHERE "tenantId"=${scope.tenantId}
        AND "workspaceId"=${scope.workspaceId} AND id IN (${join(keys)}) ORDER BY id FOR UPDATE`);
      if (locked.length !== keys.length || locked.some(row => !isDeepStrictEqual(this.parse(row), targets.get(row.id))))
        throw new ConflictException("经营批次已变化，请重新核对原分配");
    }
    for (let offset = 0; offset < keys.length; offset += 100) {
      const batch = keys.slice(offset, offset + 100).map(id => targets.get(id)!);
      const verified = await verifiedLotHistory(tx, scope, batch);
      if (batch.some(record => !verified.has(record.id))) throw invalid();
    }
    await scope.current();
    return targets;
  }
  /** 原交接可早于拆并。原费用行及收退只核当时的目标，不能把原批替换成现在的子批。 */
  rentSources(tx: Tx, tenantId: string, ids: readonly string[], lock: boolean, mapping: boolean) {
    return this.verifiedTargets(tx, this.scope(tx, tenantId, mapping), ids, lock);
  }
  /** 时长等查询在收集一组对象后另行核祖先并分项标缺，单条定位阶段只核本批及相邻份额。 */
  async rentSource(tx: Tx, tenantId: string, id: string, lock: boolean, mapping: boolean) {
    if (lock || mapping) return (await this.rentSources(tx, tenantId, [id], lock, mapping)).get(id)!;
    const scope = this.scope(tx, tenantId);
    await scope.current();
    const record = await this.load(tx, scope, id);
    if (!record) throw new NotFoundException("经营批次不在当前范围");
    await this.roots(tx, scope, record);
    await this.lineage(tx, scope, record);
    await scope.current();
    return record;
  }
  async exitSource(tx: Tx, tenantId: string, id: string, lock: boolean): Promise<AssetExitSubject> {
    const scope = this.scope(tx, tenantId);
    await scope.current();
    const record = await this.load(tx, scope, id, lock);
    if (!record) throw new NotFoundException("经营批次不在当前范围");
    const roots = await this.roots(tx, scope, record);
    await this.lineage(tx, scope, record);
    const count = await exitedQuantity(tx, tenantId, scope.workspaceId, "lot", id);
    await scope.current();
    return this.exitResult(record, roots, count);
  }
  private exitResult(record: OperatingLot, roots: LotRoot[], count: number): AssetExitSubject {
    const currency = RENTAL_CURRENCY_CODES.find(code => code === record.currency);
    if (count > record.quantity || !currency) throw invalid();
    return { ended: record.effectiveTo !== null || count === record.quantity, restructuredAt: record.effectiveTo,
      serviceStart: { at: record.effectiveFrom, recordedAt: record.recordedAt },
      ownershipKnown: record.owner.kind !== "unknown",
      portions: roots.map(root => ({ source: root.source, quantity: record.portions.find(part => part.rootId === root.id)!.quantity })),
      source: { target: { kind: "lot", id: record.id, revision: record.revision, locationId: record.locationId }, label: record.label,
        itemGroupId: record.itemGroupId, unit: record.unit, quantity: record.quantity, exitedQuantity: count,
        remainingQuantity: record.effectiveTo ? 0 : record.quantity - count, ownerKind: record.owner.kind, ownerName: record.owner.name,
        sourceReference: record.evidenceReference, acquisitionSources: [...new Set(roots.map(root => root.source.source))].sort(),
        currency: currency as RentalCurrency, effectiveFrom: record.effectiveFrom,
        requiresOwnerAuthorization: record.owner.kind === "external" || roots.some(root => ["entrusted", "leased"].includes(root.source.source)) } };
  }
  /** 同一经营快照批读整组祖先及相邻份额。成本、实付承接仍复用原算法，内存快照仅在本次 tx 内有效。 */
  async accountingSources(tx: Tx, tenantId: string, value: readonly string[], zone: string,
    confirmed: (tx: Tx, ids: readonly string[]) => Promise<Map<string, ReceiptCostRecord | null>>) {
    const ids = [...new Set(value)], scope = this.scope(tx, tenantId), { workspaceId } = scope;
    if (ids.some(id => !uuid.safeParse(id).success)) throw new BadRequestException("经营批次标识无效");
    const result = new Map<string, OperatingLotAccountingSource>();
    await scope.current();
    if (!ids.length) return result;
    await requireRentalIndustryEntitlement(this.contacts.industryEntitlement, tx, scope, RENTAL_INDUSTRY_FEATURES.assetLifecycle);
    const rows = await tx.$queryRaw<Row[]>(sql`WITH RECURSIVE ancestors(id) AS (
      SELECT jsonb_array_elements_text(CAST(${JSON.stringify(ids)} AS JSONB))
      UNION
      SELECT p.id FROM ancestors a JOIN rental_operating_lots l ON l.id=a.id AND l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId}
        CROSS JOIN LATERAL jsonb_array_elements_text(l.body->'parentIds') p(id)
    ), neighbors(id) AS (
      SELECT id FROM ancestors UNION
      SELECT p.id FROM ancestors a JOIN rental_operating_lots l ON l.id=a.id AND l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId}
        CROSS JOIN LATERAL jsonb_array_elements_text(l.body->'childIds') p(id)
    ), required(id) AS (
      SELECT id FROM neighbors UNION
      SELECT p.id FROM neighbors n JOIN rental_operating_lots l ON l.id=n.id AND l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId}
        CROSS JOIN LATERAL jsonb_array_elements_text(l.body->'parentIds') p(id)
    ) SELECT l.* FROM rental_operating_lots l JOIN required r ON r.id=l.id
      WHERE l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId}`);
    const lots = new Map(rows.map(row => [row.id, this.parse(row)]));
    for (const id of ids) {
      const record = lots.get(id);
      if (!record) throw new NotFoundException("经营批次不在当前范围");
      scope.visible(record);
    }
    const keys = JSON.stringify([...lots.keys()]);
    const parts = await tx.$queryRaw<Array<{ lotId: string; rootId: string; quantity: number }>>(sql`
      SELECT "lotId","rootId",quantity FROM rental_operating_lot_portions WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
        AND "lotId" IN (SELECT jsonb_array_elements_text(CAST(${keys} AS JSONB))) ORDER BY "lotId","rootId"`);
    const portionsByLot = new Map<string, Array<{ rootId: string; quantity: number }>>();
    for (const { lotId, rootId, quantity } of parts) {
      const rows = portionsByLot.get(lotId) ?? [];
      rows.push({ rootId, quantity });
      portionsByLot.set(lotId, rows);
    }
    const rootRows = await tx.$queryRaw<RootRow[]>(sql`SELECT r.id,r."acquisitionId",r."claimId",r.quantity,r.body FROM rental_operating_lot_roots r
      WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId} AND r."claimId" IN (
        SELECT source."claimId" FROM rental_operating_lot_roots source JOIN rental_operating_lot_portions p
          ON p."tenantId"=source."tenantId" AND p."workspaceId"=source."workspaceId" AND p."rootId"=source.id
        WHERE p."tenantId"=${tenantId} AND p."workspaceId"=${workspaceId}
          AND p."lotId" IN (SELECT jsonb_array_elements_text(CAST(${keys} AS JSONB))))`);
    const rootMap = new Map(rootRows.map(row => [row.id, row]));
    const roots = new Map<string, LotRoot[]>();
    for (const lot of lots.values()) {
      verifyPortions(lot, portionsByLot.get(lot.id) ?? []);
      roots.set(lot.id, this.verifyRoots(scope, lot, lot.portions.map(part => {
        const root = rootMap.get(part.rootId);
        if (!root) throw invalid();
        return root;
      }).sort((a, b) => a.id.localeCompare(b.id))));
    }
    const allRoots = rootRows.map(row => {
      const root = OperatingLotRootSchema.safeParse(decode(row.body));
      if (!root.success || root.data.id !== row.id || root.data.quantity !== row.quantity || root.data.tenantId !== tenantId
        || root.data.workspaceId !== workspaceId || root.data.source.claimId !== row.claimId || root.data.source.acquisitionId !== row.acquisitionId) throw invalid();
      return root.data;
    });
    const ancestors = new Set(ids), queue = [...ids];
    for (const id of queue) {
      const lot = lots.get(id);
      if (!lot) throw invalid();
      for (const parent of lot.parentIds) if (!ancestors.has(parent)) { ancestors.add(parent); queue.push(parent); }
    }
    const receiptIds = [...new Set([...ancestors].flatMap(id => roots.get(id)!.map(root => root.source.claimId)))];
    const receipts = await confirmed(tx, receiptIds);
    const receipt = async (client: Tx, id: string) => {
      if (client !== tx || !receipts.has(id)) throw invalid();
      return receipts.get(id)!;
    };
    const batch: LotCostBatch<Tx> = { tx, scope, lots, roots, allRoots };
    const bases = new Map<string, OperatingLotCosts>();
    const costs = async (lot: OperatingLot) => {
      if (!bases.has(lot.id)) bases.set(lot.id, await this.costs(tenantId, lot.id, lot.revision, receipt, tx, batch));
      return bases.get(lot.id)!;
    };
    const events = await tx.$queryRaw<Array<LotHistoryRow & { lotId: string }>>(sql`SELECT "lotId",revision,body FROM rental_operating_lot_events
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
        AND "lotId" IN (SELECT jsonb_array_elements_text(CAST(${keys} AS JSONB))) ORDER BY "lotId",revision`);
    const eventRows = new Map<string, LotHistoryRow[]>();
    for (const event of events) {
      const rows = eventRows.get(event.lotId) ?? [];
      rows.push(event);
      eventRows.set(event.lotId, rows);
    }
    const histories = new Map<string, OperatingLotEvent[]>();
    const read = async (id: string) => {
      const lot = lots.get(id);
      if (!lot) throw invalid();
      scope.visible(lot);
      if (!histories.has(id)) histories.set(id, await this.history(tx, scope, lot, eventRows.get(id) ?? []));
      return { lot, history: histories.get(id)! };
    };
    const totals = await exitHandoverTotals(tx, tenantId, workspaceId, "lot", ids);
    const periods = await lotPeriodHistory(tx, scope, ids);
    for (const id of ids) {
      // 即使尚无实付可承接，跨批汇总采用的原登记和终止边界也必须与同版拆并事件一致。
      const { lot } = await read(id);
      const basis = await costs(lot);
      // 单目标与批读只核同一条祖先链。其他目标的租金或资金不能改变本批次是否展开交接的判断。
      const related = new Set([id]);
      for (const key of related) {
        const original = lots.get(key);
        if (!original) throw invalid();
        for (const parentId of original.parentIds) related.add(parentId);
      }
      const selected = { history: new Map([...related].flatMap(key => {
        const rows = periods.history.get(key);
        return rows ? [[key, rows] as const] : [];
      })), rented: new Set([...related].filter(key => periods.rented.has(key))), unverified: periods.unverified };
      const inherited = await lotHandover(tx, { target: lot, zone, lock: false, read, costs, periods: selected });
      if (lot.effectiveTo) inherited.gaps.add("lot_restructured");
      const source = this.exitResult(lot, roots.get(id)!, totals.get(id)?.quantity ?? 0).source;
      result.set(id, { source, basis, inherited, conflictingSnapshots: conflictingSnapshots(lot, roots, selected.history) });
    }
    await scope.current();
    return result;
  }
  /** 新入组须能沿历次拆并核到原接收。历史成员只复核当前可见范围，数量仍沿组合当时冻结的原件。 */
  async compositionSource(tx: Tx, tenantId: string, id: string, active: boolean, lock = false): Promise<import("./fixed-compositions").CompositionMemberSource> {
    const scope = this.scope(tx, tenantId);
    let record: OperatingLot;
    if (active) {
      record = (await this.verifiedTargets(tx, scope, [id], lock)).get(id)!;
      if (record.effectiveTo !== null) throw new ConflictException("组合不能采用已结束的批次");
    } else {
      await scope.current();
      const original = await this.load(tx, scope, id, lock);
      if (!original) throw new NotFoundException("组合批次成员不在当前范围");
      await this.roots(tx, scope, original);
      await this.lineage(tx, scope, original);
      record = original;
    }
    const quantity = active ? record.quantity - await exitedQuantity(tx, tenantId, scope.workspaceId, "lot", id) : record.quantity;
    await scope.current();
    if (quantity <= 0) throw new ConflictException("组合不能采用已全部处置的批次");
    return { kind: "lot", id, revision: record.revision, label: record.label, itemGroupId: record.itemGroupId, locationId: record.locationId,
      unit: record.unit, quantity, effectiveFrom: record.effectiveFrom, sourceRecordedAt: record.recordedAt };
  }
  private async persist(tx:Tx, before:OperatingLot|null, after:OperatingLot, event:Omit<OperatingLotEvent,"before"|"after">) {
    if(!OperatingLotSchema.safeParse(after).success)throw invalid();
    if(before){const count=await tx.$executeRaw(sql`UPDATE rental_operating_lots SET revision=${after.revision},"effectiveTo"=${postgresUtc(new Date(after.effectiveTo!))},body=CAST(${JSON.stringify(after)} AS JSONB)
      WHERE "tenantId"=${after.tenantId} AND "workspaceId"=${after.workspaceId} AND id=${after.id} AND revision=${before.revision} AND "effectiveTo" IS NULL`);
      if(count!==1)throw new ConflictException("经营批次已被其他操作拆分或合并");
    }else{
      await tx.$executeRaw(sql`INSERT INTO rental_operating_lots (id,"tenantId","workspaceId","itemGroupId","locationId",revision,quantity,"effectiveFrom","effectiveTo","createdBy",body)
        VALUES (${after.id}, ${after.tenantId}, ${after.workspaceId}, ${after.itemGroupId}, ${after.locationId}, 1, ${after.quantity}, ${postgresUtc(new Date(after.effectiveFrom))}, NULL, ${after.recordedBy}, CAST(${JSON.stringify(after)} AS JSONB))`);
      for(const part of after.portions)await tx.$executeRaw(sql`INSERT INTO rental_operating_lot_portions ("tenantId","workspaceId","lotId","rootId",quantity)
        VALUES (${after.tenantId},${after.workspaceId},${after.id},${part.rootId},${part.quantity})`);
    }
    await tx.$executeRaw(sql`INSERT INTO rental_operating_lot_events ("tenantId","workspaceId","lotId",revision,body)
      VALUES (${after.tenantId}, ${after.workspaceId}, ${after.id}, ${after.revision}, CAST(${JSON.stringify({...event,before,after})} AS JSONB))`);
  }
  async command(tenantId:string,id:string,action:LotAction,value:unknown,tx:Tx) {
    if(!LOT_ACTIONS.includes(action)||!uuid.safeParse(id).success)throw new BadRequestException("经营批次动作或标识无效");
    const parsed=lotActionSchema(action).safeParse(structuredClone(value));if(!parsed.success)throw new BadRequestException("经营批次字段无效");
    const input=parsed.data,scope=this.scope(tx,tenantId,true);await lockRentalBusinessTenant(tx,tenantId);
    await requireRentalIndustryEntitlement(this.contacts.industryEntitlement,tx,scope,RENTAL_INDUSTRY_FEATURES.assetLifecycle);
    const spaces=await tx.$queryRaw<Array<{id:string}>>(sql`SELECT id FROM business_workspaces WHERE "tenantId"=${tenantId} AND id=${scope.workspaceId} FOR UPDATE`);
    if(spaces.length!==1)throw new ForbiddenException("经营空间已变化"); await scope.current();
    const now=new Date().toISOString(),event={action,operationId:input.operationId,reason:input.reason,recordedAt:now,recordedBy:scope.actor};
    if(action==="register"){
      const create=input as RegisterLot;
      if(create.expectedRevision!==0 || await this.load(tx,scope,id,true))throw new ConflictException("经营批次已登记");
      const source=OperatingLotSourceSchema.parse(await this.source(tx,tenantId,create.acquisitionId,create.acquisitionRevision,create.claimId));
      if(Date.parse(create.effectiveFrom)>Date.parse(now)||Date.parse(create.effectiveFrom)<Date.parse(source.receiptRecordedAt))throw new BadRequestException("经营批次生效时间须在原接收登记之后且不在未来");
      const used=await tx.$queryRaw<Array<{quantity:number}>>(sql`SELECT quantity FROM rental_operating_lot_roots WHERE "tenantId"=${tenantId}
        AND "workspaceId"=${scope.workspaceId} AND "acquisitionId"=${create.acquisitionId} AND "claimId"=${create.claimId} FOR UPDATE`);
      const claimOffset = used.reduce((sum, row) => sum + row.quantity, 0);
      if(used.some(row=>!Number.isSafeInteger(row.quantity)||row.quantity<1)||claimOffset+create.quantity>source.claimQuantity)
        throw new ConflictException("原接收关联已被登记或本次超过可登记数量");
      const root: z.infer<typeof OperatingLotRootSchema> = {id,tenantId,workspaceId:scope.workspaceId,quantity:create.quantity,claimOffset,source,recordedAt:now,recordedBy:scope.actor};
      const record:OperatingLot={id,tenantId,workspaceId:scope.workspaceId,revision:1,label:create.label,owner:create.owner,
        itemGroupId:source.itemGroupId,locationId:source.locationId,unit:source.unit,currency:source.currency,quantity:create.quantity,
        portions:[{rootId:id,quantity:create.quantity}],parentIds:[],childIds:[],effectiveFrom:new Date(create.effectiveFrom).toISOString(),effectiveTo:null,
        evidenceReference:create.evidenceReference,recordedAt:now,recordedBy:scope.actor,updatedAt:now};
      scope.visible(record);if(!OperatingLotRootSchema.safeParse(root).success)throw invalid();
      await tx.$executeRaw(sql`INSERT INTO rental_operating_lot_roots (id,"tenantId","workspaceId","acquisitionId","claimId",quantity,body)
        VALUES (${id}, ${tenantId}, ${scope.workspaceId}, ${source.acquisitionId}, ${source.claimId}, ${create.quantity}, CAST(${JSON.stringify(root)} AS JSONB))`);
      await this.persist(tx, null, record, event);
      if (!(await verifiedLotHistory(tx, scope, [record])).has(id)) throw invalid();
      await scope.current();
      return { revision: 1, createdIds: [id] };
    }
    const change=input as RestructureLot;
    if(!change.parents.some(parent=>parent.id===id&&parent.revision===input.expectedRevision))throw new BadRequestException("拆并缺少原目标与修订");
    const parentIds = change.parents.map(parent => parent.id).sort((a, b) => a.localeCompare(b));
    const targets = await this.verifiedTargets(tx, scope, parentIds, true);
    const parents = parentIds.map(parentId => targets.get(parentId)!);
    if (change.parents.some(ref => targets.get(ref.id)!.revision !== ref.revision)
      || parents.some(parent => parent.effectiveTo !== null || Date.parse(parent.effectiveFrom) > Date.parse(now)))
      throw new ConflictException("原批次已变化或已结束");
    if ((await exitHandoverTotals(tx, tenantId, scope.workspaceId, "lot", parentIds)).size)
      throw new ConflictException("原批次已有实际处置份额，不能按原登记全量拆并");
    // 经营登记、组合、退出与拆并都已先取得同一个空间行锁。在父批次锁内复核，防止审批和拆并同时生效。
    await retainPartnerLots(tx, { tenantId, workspaceId: scope.workspaceId }, parentIds);
    const pendingExit = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM rental_asset_exits
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${scope.workspaceId} AND kind='lot'
        AND "targetId" IN (${join(parentIds)}) AND status IN ('approved','disposed') LIMIT 1 FOR UPDATE`);
    if (pendingExit.length) throw new ConflictException("原批次已有批准或已交接的退出单，请先核对原处置");
    const basis=parents[0],same=(row:OperatingLot)=>({itemGroupId:row.itemGroupId,locationId:row.locationId,unit:row.unit,currency:row.currency,owner:row.owner});
    const composed=await tx.$queryRaw<Array<{memberId:string}>>(sql`SELECT "memberId" FROM rental_fixed_composition_members
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${scope.workspaceId} AND kind='lot' AND "memberId" IN (${join(parentIds)})
      AND "effectiveTo" IS NULL LIMIT 1 FOR UPDATE`);
    if(composed.length)throw new ConflictException("批次仍属于有效固定组合，请先沿原组合结束或重组");
    if(parents.some(row=>!isDeepStrictEqual(same(row),same(basis))))throw new ConflictException("只可合并相同型号、原地点、单位、币种及权属的批次");
    let conserved = false;
    try { conserved = isDeepStrictEqual(lotPortionTotals(parents),lotPortionTotals(change.children)); }
    catch { throw new BadRequestException("来源份额数量无效"); }
    if(!conserved)throw new ConflictException("拆并必须逐原来源保留全部数量，不能丢失或重复份额");
    const children:OperatingLot[]=change.children.map(child=>({...basis,id:child.id,revision:1,label:child.label,quantity:child.portions.reduce((sum,part)=>sum+part.quantity,0),
      portions:child.portions,parentIds,childIds:[],effectiveFrom:now,effectiveTo:null,evidenceReference:change.evidenceReference,
      recordedAt:now,recordedBy:scope.actor,updatedAt:now}));
    for(const child of children){scope.visible(child);if(!OperatingLotSchema.safeParse(child).success)throw new BadRequestException("子批次数量或来源超过上限");
      if(await this.load(tx,scope,child.id,true))throw new ConflictException("子批次标识已经存在");}
    const readers = this.handoverReaders(tx, scope, (client, claim) => lotCostForRestructure(client, scope, claim));
    await lotHandover(tx, { target: children[0], proposed: children, lock: true, ...readers });
    await scope.current();
    for(const parent of parents)await this.persist(tx,parent,{...parent,revision:2,effectiveTo:now,childIds:children.map(child=>child.id),updatedAt:now},event);
    for(const child of children)await this.persist(tx,null,child,event);
    await scope.current();return {revision:2,createdIds:children.map(child=>child.id)};
  }
}
