import { ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import type { RentalOrder } from "./contracts";
import { randomUUID } from "node:crypto";
import { hasOriginalRentalCurrency } from "./money";
import { exchangeRentAdjustment, type OrderExchangeRentAdjustments } from "./exchange-rent-adjustment";
import { exchangeRentDiff } from "./postgres-exchange-rent-diff";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactContacts, RentalCoreFactStorage, RentalCoreFactTransaction } from "./core-fact-storage";
import { requireRentalIndustryEntitlement, RENTAL_INDUSTRY_FEATURES } from "./industry-entitlements";
import { decodePossessionJson } from "./postgres-asset-possession";
import { orderRentScope, readOriginalOrderRentBasis } from "./postgres-order-rent-basis";
import type { OrderRentBasis } from "./order-rent-basis";
import { RentConfirmationSourceInvalid } from "./asset-accounting-rent-source";
import { confirmedRentSchema, RENTAL_REVENUE_CONFIRM, type ConfirmedRent, type ConfirmRentInput } from "./order-rent-confirmation";
import { RENT_CASH_FINANCE_READ, type OrderFundingCashSource } from "./confirmed-rent-cash";
import { originalRentCashSnapshot, readConfirmedRent, readRentCashEntries } from "./postgres-rent-cash-source";
import { readRentCashOccupation, rentCashOccupation, type ReadRentOccupationFunding } from "./postgres-rent-cash-occupation";
import { readOrderCashEvidence } from "./postgres-order-cash-evidence";
import { assertClaimFundRentChange } from "./postgres-insurance-claim-fund-links";
import { readRentCashBases, type AccountingRentBasis } from "./postgres-rent-cash-basis";
import { projectOrderAccounting } from "./asset-accounting-projection";
import { accountingCompensations } from "./postgres-asset-accounting-compensation";
import { compensationFeeGaps } from "./asset-accounting-compensation-projection";
import type { RentalOperatingLotRepository } from "./postgres-operating-lots";
import { previewLotRent } from "./postgres-order-lot-rent";
import type { LotRentPreviewInput } from "./order-rent-confirmation";
import type { CorporateRentCash } from "./confirmed-rent-cash";
export type ReadCorporateRentCash<Tx> = (tenantId: string, workspaceId: string, orderId: string, tx: Tx, order: RentalOrder) => Promise<CorporateRentCash | undefined>;

import { reconcileRentCash, RENT_CASH_ENTRY_LIMIT, RENT_CASH_RECONCILE,
  rentCashTargetKey, type RentCashBasis, type RentCashCommand, type RentCashEntry, type RentCashReceipt } from "./rent-cash-reconciliation";

export type ReadOrderFunding<Tx> = (tenantId: string, workspaceId: string, orderId: string, tx: Tx, order: RentalOrder) => Promise<OrderFundingCashSource>;
type ReadOrder<Tx> = (tenantId: string, orderId: string, tx: Tx) => Promise<RentalOrder | undefined>;

export class RentalOrderRentConfirmationRepository<Tx extends RentalCoreFactTransaction> {
  constructor(private readonly store: RentalCoreFactStorage<Tx>, private readonly contacts: RentalCoreFactContacts<Tx>,
    private readonly orderWhere: () => Prisma.RentalOrderWhereInput,
    private readonly assetWhere: (tx: Tx, workspaceId: string) => Promise<Prisma.RentalAssetWhereInput>,
    private readonly lockOrder: (tenantId: string, orderId: string, tx: Tx) => Promise<void>,
    private readonly lots: RentalOperatingLotRepository<Tx>) {}

  private async assertOrder(tx: Tx, tenantId: string, workspaceId: string, orderId: string) {
    if (await this.contacts.resolveWorkspaceId(tx, tenantId) !== workspaceId) throw new ForbiddenException("租金归集经营空间已变化");
    const order = await tx.rentalOrder.findFirst({ where: { id: orderId, tenantId, workspaceId, AND: [this.orderWhere()] }, select: { id: true } });
    if (order?.id !== orderId) throw new NotFoundException("订单不存在或当前不可读");
  }

  private async load(tx: Tx, tenantId: string, workspaceId: string, orderId: string, only?: number) {
    return readConfirmedRent(tx, tenantId, workspaceId, orderId, only);
  }

  private async assetsVisible(tx: Tx, tenantId: string, workspaceId: string, record: Pick<ConfirmedRent, "assets">, lock = false) {
    const ids = await this.serialIds(tx, tenantId, [record], lock);
    if (lock && ids.length) {
      const rows = await tx.$queryRaw<{ id: string }[]>(sql`
        SELECT id FROM rental_assets WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
          AND id IN (${join(ids)}) ORDER BY id FOR SHARE`);
      if (rows.length !== ids.length || rows.some(row => !ids.includes(row.id))) return false;
    }
    const visible = await this.visibleIds(tx, tenantId, workspaceId, ids);
    return ids.every(id => visible.has(id));
  }

  /** 批次标识只用于原金额分摊的稳定键。权限由批次原件裁定，不能将其作为单件资产查询。 */
  private async serialIds(tx: Tx, tenantId: string, rows: readonly Pick<ConfirmedRent, "assets">[], lock: boolean) {
    const ids = new Set<string>(), lots = new Map<string, number>();
    for (const row of rows) for (const item of row.assets) {
      if ("lotId" in item) lots.set(item.lotId, Math.max(lots.get(item.lotId) ?? 0, item.lotRevision));
      else ids.add(item.assetId);
    }
    if (lots.size) {
      const sources = await this.lots.rentSources(tx, tenantId, [...lots.keys()], lock, false);
      for (const [id, revision] of lots) {
        if (sources.get(id)!.revision < revision || ids.has("lot:" + id)) throw new ConflictException("批次修订或归集身份不一致");
      }
    }
    return [...ids].sort();
  }

  private async visibleIds(tx: Tx, tenantId: string, workspaceId: string, ids: string[]) {
    const visible = new Set<string>();
    if (ids.length === 0) return visible;
    const where = await this.assetWhere(tx, workspaceId);
    for (let offset = 0; offset < ids.length; offset += 400) {
      const batch = ids.slice(offset, offset + 400);
      const assets = await tx.rentalAsset.findMany({
        where: { tenantId, workspaceId, id: { in: batch }, AND: [where] }, select: { id: true }, take: batch.length
      });
      for (const asset of assets) visible.add(asset.id);
    }
    return visible;
  }

  async confirmed(tenantId: string, orderId: string, existingTx?: Tx): Promise<ConfirmedRent[]> {
    const scope = orderRentScope(this.contacts, tenantId, orderId);
    if (!scope.has("rental-core:asset:view") && !scope.has("rental-core:asset:manage")) throw scope.forbidden();
    const read = async (tx: Tx) => {
      await requireRentalIndustryEntitlement(this.contacts.industryEntitlement, tx, { tenantId, workspaceId: scope.workspaceId }, RENTAL_INDUSTRY_FEATURES.assetLifecycle);
      await this.assertOrder(tx, tenantId, scope.workspaceId, orderId);
      const { visible } = await this.visibleRecords(tx, tenantId, scope.workspaceId, orderId);
      scope.assertCurrent();
      return visible;
    };
    return existingTx ? read(existingTx) : this.store.$transaction(read, { isolationLevel: "RepeatableRead" });
  }

  private async visibleRecords(tx: Tx, tenantId: string, workspaceId: string, orderId: string) {
    const rows = await this.load(tx, tenantId, workspaceId, orderId);
    const ids = await this.serialIds(tx, tenantId, rows, false);
    const visibleIds = await this.visibleIds(tx, tenantId, workspaceId, ids);
    const visible = rows.filter(row => row.assets.every(asset => "lotId" in asset || visibleIds.has(asset.assetId)));
    return { visible, complete: visible.length === rows.length };
  }

  async cash(tenantId: string, orderId: string,
    readFunding: ReadOrderFunding<Tx>, readOrder: ReadOrder<Tx>) {
    const scope = orderRentScope(this.contacts, tenantId, orderId), { workspaceId } = scope;
    if (!RENT_CASH_FINANCE_READ.some(scope.has) || (!scope.has("rental-core:asset:view") && !scope.has("rental-core:asset:manage")))
      throw scope.forbidden();
    return this.store.$transaction(async tx => {
      // Corporate and direct cash writers both own order before credit. Lock
      // before snapshot reads so a new allocation cannot be joined to old cash.
      await this.lockOrder(tenantId, orderId, tx);
      await requireRentalIndustryEntitlement(this.contacts.industryEntitlement, tx, { tenantId, workspaceId }, RENTAL_INDUSTRY_FEATURES.assetLifecycle);
      await this.assertOrder(tx, tenantId, workspaceId, orderId);
      const { originals, bases, complete } = await this.cashBases(tx, tenantId, workspaceId, orderId);
      const cash = await this.cashSnapshot(tx, tenantId, workspaceId, orderId, originals, bases, readFunding, readOrder, complete);
      scope.assertCurrent();
      return cash;
    }, { isolationLevel: "RepeatableRead" });
  }


  async accounting(tenantId: string, orderId: string, timeZone: string, readFunding: ReadOrderFunding<Tx>, readOrder: ReadOrder<Tx>, existingTx?: Tx,
    consume?: (cash: import("./confirmed-rent-cash").ConfirmedRentCash, original?: OrderRentBasis,
      bases?: readonly AccountingRentBasis[]) => void) {
    const scope = orderRentScope(this.contacts, tenantId, orderId), { workspaceId } = scope;
    if (!RENT_CASH_FINANCE_READ.some(scope.has) || !(scope.has("rental-core:asset:view") || scope.has("rental-core:asset:manage")))
      throw scope.forbidden();
    const read = async (tx: Tx) => {
      // 费用、资产和企业核销必须来自同一一致性视图。不能用部分可见行反算其他地点的金额。
      if (!existingTx) await this.lockOrder(tenantId, orderId, tx);
      const quote = await readOriginalOrderRentBasis(this.store, this.contacts, tenantId, orderId, this.orderWhere, this.assetWhere, tx);
      if (quote.assetAttributions.some(row => row.status === "pending" && row.reason === "asset_scope_unavailable"))
        throw scope.forbidden();
      const currentOrder = async () => {
        const order = await readOrder(tenantId, orderId, tx);
        if (!order || order.tenantId !== tenantId || order.id !== orderId || order.updatedAt !== quote.orderUpdatedAt
          || order.quoteId !== quote.quoteId || !hasOriginalRentalCurrency(order.currency, quote.currency))
          throw new ConflictException("订单与原始费用版本不一致，无法汇总");
        return order;
      };
      let sources: Awaited<ReturnType<typeof this.cashBases>>;
      try {
        sources = await this.cashBases(tx, tenantId, workspaceId, orderId);
      } catch (error) {
        if (!(error instanceof RentConfirmationSourceInvalid)) throw error;
        // 缺证结果也须经过原完整对象读取，确认当前订单仍受权且与原行同版。
        await currentOrder();
        scope.assertCurrent();
        throw new RentConfirmationSourceInvalid(error.quoteLine, quote);
      }
      const { originals, bases, complete } = sources;
      if (!complete) throw scope.forbidden();
      const order = await currentOrder();
      let originalFunding: OrderFundingCashSource | undefined;
      const cash = await this.cashSnapshot(tx, tenantId, workspaceId, orderId, originals, bases, async (...args) => {
        originalFunding = await readFunding(...args);
        return originalFunding;
      }, async () => order);
      const duration = await tx.$queryRaw<{ line: number }[]>(sql`
        SELECT l.n::int AS line FROM rental_quotes q
        CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(q.request->'lines')='array'
          THEN q.request->'lines' ELSE '[]'::jsonb END) WITH ORDINALITY l(body,n)
        CROSS JOIN LATERAL (SELECT count(*) AS matches, min(r.body->>'unit') AS unit
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(q."rateSnapshot")='array'
            THEN q."rateSnapshot" ELSE '[]'::jsonb END) r(body)
          WHERE coalesce(r.body->>'pricingGroupId',r.body->>'itemGroupId') = coalesce(l.body->>'pricingGroupId',l.body->>'itemGroupId')
            AND (l.body->>'pricingUnit' IS NULL OR r.body->>'unit' = l.body->>'pricingUnit')) rate
        WHERE q.id=${quote.quoteId} AND q."tenantId"=${tenantId} AND q."workspaceId"=${workspaceId}
          AND q."pricingContext"->>'timeZone'=${timeZone} AND rate.matches=1 AND l.n<=200
          AND rate.unit IN ('hour','day_24h','calendar_day','week','month','night','shift')`);
      scope.assertCurrent();
      const projection = projectOrderAccounting(order, quote, bases, cash, timeZone, new Set(duration.map(row => row.line)), originals);
      if (!originalFunding) throw new ServiceUnavailableException("原订单资金快照未读取");
      projection.compensations = await accountingCompensations(tx, { tenantId, workspaceId }, order, bases, projection, originalFunding);
      if (!compensationFeeGaps(projection).size) projection.issues = projection.issues.filter(code => code !== "fee_unlinked");
      scope.assertCurrent();
      consume?.(cash, quote, bases);
      return projection;
    };
    return existingTx ? read(existingTx) : this.store.$transaction(read, { isolationLevel: "RepeatableRead" });
  }

  async exchangeAdjustments(tenantId: string, orderId: string, readOrder: ReadOrder<Tx>): Promise<OrderExchangeRentAdjustments> {
    const scope = orderRentScope(this.contacts, tenantId, orderId), { workspaceId } = scope;
    return this.store.$transaction(async tx => {
      const frozen = await this.confirmed(tenantId, orderId, tx);
      const order = await readOrder(tenantId, orderId, tx);
      if (!order || order.id !== orderId || order.tenantId !== tenantId) throw new NotFoundException("订单不存在或当前不可读");
      const currency = order.currency;
      if (!currency || !hasOriginalRentalCurrency(currency, currency)) throw new ConflictException("原换货费用的订单币种不可核对");
      const lines = new Map(frozen.map(row => [row.orderLineId, row]));
      if (lines.size !== frozen.length || frozen.some(row => row.currency !== currency || row.quoteId !== order.quoteId))
        throw new ConflictException("原换货费用和确认租金行无法核对");
      const rows = lines.size ? await tx.$queryRaw<{ id: string; orderLineId: string; appliedAt: Date | null; diff: unknown }[]>(sql`
        SELECT id, (request ->> 'orderLineId') AS "orderLineId", "appliedAt",
          ${exchangeRentDiff(sql`diff`)} AS diff
        FROM rental_order_changes
        WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "orderId"=${orderId}
        AND type='post_pickup_exchange' AND status='applied' ORDER BY sequence LIMIT 101`) : [];
      if (rows.length > 100 || new Set(rows.map(row => row.id)).size !== rows.length)
        throw new ConflictException("原换货费用已超过完整读取范围");
      const adjustments = rows.flatMap(row => {
        const line = lines.get(row.orderLineId);
        if (!line) return [];
        return [{ quoteLine: line.quoteLine, ...exchangeRentAdjustment(order, { id: row.id, orderLineId: row.orderLineId,
          appliedAt: row.appliedAt?.toISOString() ?? "", diff: decodePossessionJson(row.diff) }) }];
      });
      scope.assertCurrent();
      return { orderId, orderUpdatedAt: order.updatedAt, currency, adjustments };
    }, { isolationLevel: "RepeatableRead" });
  }

  private async cashEntries(tx: Tx, tenantId: string, workspaceId: string, orderId: string, entryId?: string) {
    return readRentCashEntries(tx, tenantId, workspaceId, orderId, entryId);
  }

  private async cashBases(tx: Tx, tenantId: string, workspaceId: string, orderId: string, lock = false) {
    const originals = await this.load(tx, tenantId, workspaceId, orderId);
    const bases = await readRentCashBases(tx, tenantId, workspaceId, orderId, originals);
    const ids = await this.serialIds(tx, tenantId, [...originals, ...bases], lock);
    if (lock) for (let offset = 0; offset < ids.length; offset += 400) {
      const batch = ids.slice(offset, offset + 400);
      const rows = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM rental_assets
        WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id IN (${join(batch)}) ORDER BY id FOR SHARE`);
      if (rows.length !== batch.length || rows.some(row => !batch.includes(row.id))) throw new ForbiddenException("租金现金资产范围已变化");
    }
    const visible = await this.visibleIds(tx, tenantId, workspaceId, ids);
    const originalVisible = originals.filter(row => row.assets.every(asset => "lotId" in asset || visible.has(asset.assetId)));
    const lines = new Set(originalVisible.map(row => row.quoteLine));
    const available = bases.filter(row => lines.has(row.quoteLine) && row.assets.every(asset => "lotId" in asset || visible.has(asset.assetId)));
    return { originals: originalVisible, bases: available, complete: available.length === bases.length };
  }

  private async cashSnapshot(tx: Tx, tenantId: string, workspaceId: string, orderId: string, frozen: ConfirmedRent[],
    bases: RentCashBasis[], readFunding: ReadOrderFunding<Tx>, readOrder: ReadOrder<Tx>, complete = true) {
    const order = await readOrder(tenantId, orderId, tx);
    if (!order || order.id !== orderId || order.tenantId !== tenantId) throw new NotFoundException("订单不存在或当前不可读");
    const funding = await readFunding(tenantId, workspaceId, orderId, tx, order);
    if (frozen.some(row => row.quoteId !== order.quoteId || row.currency !== order.currency)
      || funding.tenantId !== tenantId || funding.workspaceId !== workspaceId || funding.orderId !== orderId
      || funding.currency !== order.currency || funding.sourceOrderUpdatedAt !== order.updatedAt)
      throw new ConflictException("原资金和归集的订单修订无法核对");
    const entries = await this.cashEntries(tx, tenantId, workspaceId, orderId);
    return originalRentCashSnapshot(order, funding, frozen, bases, entries, complete);
  }

  async reconcileCash(tenantId: string, orderId: string, input: RentCashCommand, tx: Tx,
    readFunding: ReadOrderFunding<Tx>, readOrder: ReadOrder<Tx>) {
    const scope = orderRentScope(this.contacts, tenantId, orderId), { workspaceId } = scope;
    if (!scope.has(RENT_CASH_RECONCILE) || (!scope.has("rental-core:asset:view") && !scope.has("rental-core:asset:manage"))) throw scope.forbidden();
    await this.lockOrder(tenantId, orderId, tx);
    await requireRentalIndustryEntitlement(this.contacts.industryEntitlement, tx, { tenantId, workspaceId }, RENTAL_INDUSTRY_FEATURES.assetLifecycle);
    await this.assertOrder(tx, tenantId, workspaceId, orderId);
    const { originals, bases, complete } = await this.cashBases(tx, tenantId, workspaceId, orderId, true);
    if (!complete) throw scope.forbidden();
    let funding: OrderFundingCashSource | undefined;
    const cash = await this.cashSnapshot(tx, tenantId, workspaceId, orderId, originals, bases,
      async (...args) => { funding = await readFunding(...args); return funding; }, readOrder);
    const sheet = cash.reconciliation;
    if (!sheet || cash.orderUpdatedAt !== input.orderUpdatedAt || sheet.entries.length !== input.expectedSequence)
      throw new ConflictException("资金归属依据已变化，请刷新原订单");
    if (sheet.entries.length >= RENT_CASH_ENTRY_LIMIT || input.kind === "allocate"
      && sheet.entries.filter(row => row.kind === "allocate").length >= RENT_CASH_ENTRY_LIMIT / 2)
      throw new ConflictException("原资金归属履历已到核对上限");
    const common = { id: randomUUID(), sequence: sheet.entries.length + 1, actorId: scope.actorId,
      operationId: input.operationId, reason: input.reason, recordedAt: new Date().toISOString() };
    let entry: RentCashEntry;
    if (input.kind === "allocate") {
      const event = cash.sources.find(row => row.id === input.eventId);
      if (!event || event.reversal || !sheet.canAllocate) throw new ConflictException("当前原资金不可归属，请核对核销冲销和原归属");
      entry = { ...common, kind: input.kind, quoteLine: input.quoteLine, eventId: event.id,
        ...(input.target ? { target: input.target } : {}),
        ...(event.origin ? { origin: event.origin } : {}),
        eventAt: event.at, eventAmount: event.amount, action: event.action, amount: input.amount, evidence: input.evidence };
    } else {
      const prior = sheet.entries.find(row => row.id === input.allocationId && row.kind === "allocate");
      if (!prior) throw new ConflictException("当前缺少可撤销的原归属");
      entry = { ...common, kind: input.kind, allocationId: prior.id, quoteLine: prior.quoteLine,
        ...(prior.target ? { target: prior.target } : {}),
        ...(prior.origin ? { origin: prior.origin } : {}),
        eventId: prior.eventId, amount: prior.amount };
    }
    const candidate = reconcileRentCash(bases, cash.sources, [...sheet.entries, entry]);
    if (!candidate)
      throw new ConflictException("归属超出原流水、租金行或已归属实收，或原归属已经撤销");
    if (!funding) throw new ConflictException("原资金读取未完成，请核原号");
    const cashScope = { tenantId, workspaceId, orderId };
    const { events } = await readOrderCashEvidence(tx, cashScope, funding);
    const proposed = { ...cash, reconciliation: { ...candidate, canAllocate: sheet.canAllocate, canReverse: sheet.canReverse } };
    await assertClaimFundRentChange(tx, rentCashOccupation(cashScope, cash.currency, cash, events, sheet.entries),
      rentCashOccupation(cashScope, cash.currency, proposed, events, candidate.entries));
    await this.assertOrder(tx, tenantId, workspaceId, orderId);
    scope.assertCurrent();
    const written = await tx.$executeRaw(sql`
      INSERT INTO rental_rent_cash_reconciliation ("tenantId","workspaceId","orderId",sequence,"entryId","quoteLine",body)
      VALUES (${tenantId},${workspaceId},${orderId},${entry.sequence},${entry.id},${entry.quoteLine},CAST(${JSON.stringify(entry)} AS JSONB))`);
    if (Number(written) !== 1) throw new ServiceUnavailableException("原资金归属未保存");
    return entry.id;
  }

  async verifyCashReceipt(tenantId: string, orderId: string, receipt?: Extract<RentCashReceipt, { status: "committed" }>,
    readCorporate?: ReadCorporateRentCash<Tx>, readOrder?: ReadOrder<Tx>) {
    const scope = orderRentScope(this.contacts, tenantId, orderId), { workspaceId } = scope;
    if (!RENT_CASH_FINANCE_READ.some(scope.has) || (!scope.has("rental-core:asset:view") && !scope.has("rental-core:asset:manage")))
      throw scope.forbidden();
    return this.store.$transaction(async tx => {
      await this.assertOrder(tx, tenantId, workspaceId, orderId);
      if (receipt) {
        const [entry] = await this.cashEntries(tx, tenantId, workspaceId, orderId, receipt.entryId);
        if (!entry || entry.actorId !== scope.actorId || entry.operationId !== receipt.operationId || entry.kind !== receipt.kind) return false;
        if (entry.origin) {
          const order = await readOrder?.(tenantId, orderId, tx);
          if (!order || !readCorporate) throw new ServiceUnavailableException("原企业核销读取未装配");
          const corporate = await readCorporate(tenantId, workspaceId, orderId, tx, order);
          if (!corporate?.events.some(event => event.id === entry.eventId
            && JSON.stringify(event.origin) === JSON.stringify(entry.origin))) return false;
        }
        const [frozen] = await this.load(tx, tenantId, workspaceId, orderId, entry.quoteLine);
        if (!frozen) return false;
        if (!await this.assetsVisible(tx, tenantId, workspaceId, frozen)) throw scope.forbidden();
        if (entry.target) {
          const bases = await readRentCashBases(tx, tenantId, workspaceId, orderId, [frozen], entry.target);
          const selected = bases.find(row => rentCashTargetKey(row) === rentCashTargetKey(entry));
          if (!selected) return false;
          if (!await this.assetsVisible(tx, tenantId, workspaceId, selected)) throw scope.forbidden();
        }
      }
      scope.assertCurrent();
      return true;
    }, { isolationLevel: "RepeatableRead" });
  }

  async previewLot(tenantId: string, orderId: string, input: LotRentPreviewInput) {
    const scope = orderRentScope(this.contacts, tenantId, orderId), { workspaceId } = scope;
    if (!scope.has(RENTAL_REVENUE_CONFIRM) || !(scope.has("rental-core:asset:view") || scope.has("rental-core:asset:manage")))
      throw scope.forbidden();
    return this.store.$transaction(async tx => {
      const basis = await readOriginalOrderRentBasis(this.store, this.contacts, tenantId, orderId, this.orderWhere, this.assetWhere, tx);
      if ((await this.load(tx, tenantId, workspaceId, orderId, input.quoteLine)).length)
        throw new ConflictException("此原费用行已确认，请查看原归集记录");
      const preview = await previewLotRent(tx, tenantId, workspaceId, basis, input, this.lots, false);
      scope.assertCurrent();
      return preview;
    }, { isolationLevel: "RepeatableRead" });
  }

  /** The caller already holds the original tenant fence and owns the original receipt transaction. */
  async confirm(tenantId: string, orderId: string, input: ConfirmRentInput, tx: Tx,
    readFunding: ReadRentOccupationFunding<Tx>): Promise<void> {
    const scope = orderRentScope(this.contacts, tenantId, orderId), { workspaceId } = scope;
    if (!scope.has(RENTAL_REVENUE_CONFIRM) || !(scope.has("rental-core:asset:view") || scope.has("rental-core:asset:manage")))
      throw scope.forbidden();
    await requireRentalIndustryEntitlement(this.contacts.industryEntitlement, tx, { tenantId, workspaceId }, RENTAL_INDUSTRY_FEATURES.assetLifecycle);
    await this.assertOrder(tx, tenantId, workspaceId, orderId);
    await this.lockOrder(tenantId, orderId, tx);
    if ((await this.load(tx, tenantId, workspaceId, orderId, input.quoteLine)).length)
      throw new ConflictException("此原费用行已确认，请查看原归集记录");
    const basis = await readOriginalOrderRentBasis(this.store, this.contacts, tenantId, orderId, this.orderWhere, this.assetWhere, tx);
    const preview = basis.assetAttributions.find(row => row.quoteLine === input.quoteLine);
    const line = basis.groups.flatMap(group => group.lines).find(row => row.quoteLine === input.quoteLine);
    const lot = input.lotMapping && await previewLotRent(tx, tenantId, workspaceId, basis,
      { quoteLine: input.quoteLine, lotMapping: input.lotMapping }, this.lots, true);
    if (!line?.originalOrderLineId || (lot ? lot.previewToken !== input.previewToken
      : preview?.status !== "preview" || basis.previewTokens[input.quoteLine] !== input.previewToken))
      throw new ConflictException("试算依据已变，请重新查看");
    const { status: _status, ...frozen } = lot ? { ...lot, status: "preview" } : preview!;
    const record = confirmedRentSchema.parse({ ...frozen, orderId, orderLineId: line.originalOrderLineId, quoteId: basis.quoteId,
      currency: basis.currency, orderUpdatedAt: basis.orderUpdatedAt, previewToken: input.previewToken,
      recordedAt: new Date().toISOString(), actorId: scope.actorId, reason: input.reason });
    if (!await this.assetsVisible(tx, tenantId, workspaceId, record, true)) throw scope.forbidden();
    await this.assertOrder(tx, tenantId, workspaceId, orderId);
    scope.assertCurrent();
    const body = JSON.stringify(record);
    if (Buffer.byteLength(body) > 262144) throw new ConflictException("原分摊来源超过可核对范围");
    const cashScope = { tenantId, workspaceId, orderId };
    const previousCash = await readRentCashOccupation(tx, cashScope, readFunding);
    const written = await tx.$executeRaw(sql`
      INSERT INTO rental_confirmed_rent ("tenantId","workspaceId","orderId","quoteLine",body)
      VALUES (${tenantId},${workspaceId},${orderId},${input.quoteLine},CAST(${body} AS JSONB))`);
    if (Number(written) !== 1) throw new ServiceUnavailableException("原租金归集未保存");
    // 租金归属可能同时触发自动核销。仅在形成可核对的逐笔占用时核减原款余额。
    const currentCash = await readRentCashOccupation(tx, cashScope, readFunding);
    if (currentCash.assigned) await assertClaimFundRentChange(tx, previousCash, currentCash);
    await this.assertOrder(tx, tenantId, workspaceId, orderId);
    scope.assertCurrent();
  }

  async verifyReceipt(tenantId: string, orderId: string, key?: { quoteLine: number; previewToken: string }) {
    const scope = orderRentScope(this.contacts, tenantId, orderId);
    return this.store.$transaction(async tx => {
      await this.assertOrder(tx, tenantId, scope.workspaceId, orderId);
      if (key) {
        if (!scope.has("rental-core:asset:view") && !scope.has("rental-core:asset:manage")) throw scope.forbidden();
        const [row] = await this.load(tx, tenantId, scope.workspaceId, orderId, key.quoteLine);
        if (!row || row.previewToken !== key.previewToken) return false;
        if (!await this.assetsVisible(tx, tenantId, scope.workspaceId, row)) throw scope.forbidden();
      }
      scope.assertCurrent();
      return true;
    }, { isolationLevel: "RepeatableRead" });
  }
}
