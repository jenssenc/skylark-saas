/** 核算的来源适配。只在调用者的业务事务内读取已获权原件，拒绝用用户可见的一部分推算整笔交易。 */
import { ConflictException, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { RentalAssetOperatingProfileRepository } from "./postgres-asset-operating-profile";
import type { OperatingLotAccountingSource, RentalOperatingLotRepository } from "./postgres-operating-lots";
import type { RentalReceiptCostRepository } from "./postgres-receipt-costs";
import type { RentalWorkOrderCostRepository } from "./postgres-work-order-costs";
import type { AssetPeriodCost, AssetPeriodEntry, AssetPeriodTarget } from "./asset-accounting-period";
import type { AssetAccounting } from "./asset-accounting";
import type { AssetCompensation } from "./asset-accounting-compensation";
import { compensationGapSources } from "./asset-accounting-compensation-projection";
import { RENTAL_CURRENCY_CODES } from "./contracts";
import { costEntries, costKey, periodEntry, type Payment } from "./asset-accounting-ledger";
import type { ConfirmedRentCash } from "./confirmed-rent-cash";
import type { OrderRentBasis } from "./order-rent-basis";
import type { ReceiptCostFields, ReceiptCostRecord, SerializedAcquisitionCost } from "./receipt-costs";
import type { WorkCostRecord } from "./work-order-costs";
import type { OperatingLotCosts } from "./operating-lot-costs";
import { readExitHandovers, readExitHandoversByTarget } from "./postgres-asset-exit-storage";
import type { PartnerCostBasis } from "./postgres-partner-costs";
import type { DispatchAccountingCost } from "./postgres-dispatch-cost-accounting";
import { businessDateKey } from "./business-day";
import { sumMoney } from "./money";
import { requestFingerprint } from "./postgres-idempotency";
import { accountingSourcesChangedAfter, type AccountingSourceChange, type AccountingSourceReference } from "./postgres-asset-accounting-cutoff";
import { accountingLinks, accountingWorkLinks } from "./postgres-asset-accounting-links";
import type { LotWorkOrigin } from "./postgres-asset-lot-work";
import { accountingOrderBatch, accountingOrderPortion, type AccountingOrder, type AccountingServiceSlice } from "./postgres-asset-accounting-orders";
import type { AccountingRentBasis } from "./postgres-rent-cash-basis";
import { rentCashTargetKey } from "./rent-cash-reconciliation";
import { accountingGapSource, type AccountingGapEvidence, type AccountingGapSource } from "./asset-accounting-gaps";
import { gapPoolKey, orderDeliveryGapEvidence, pendingWorkGapEvidence, poolGapSources } from "./postgres-asset-accounting-gap-sources";

export interface AccountingSources<Tx extends RentalCoreFactTransaction> {
  profiles: RentalAssetOperatingProfileRepository<Tx>;
  lots: RentalOperatingLotRepository<Tx>;
  receipts: RentalReceiptCostRepository<Tx>;
  works: RentalWorkOrderCostRepository<Tx>;
  order(tx: Tx, tenant: string, id: string, zone: string,
    consume: (cash: ConfirmedRentCash, original?: OrderRentBasis, bases?: readonly AccountingRentBasis[]) => void): Promise<AssetAccounting>;
}
export type AccountingScope = { tenantId: string; workspaceId: string; zone: string; actor: string; own: boolean;
  locations: readonly string[] | undefined; target: AssetPeriodTarget };
/** 原业务单据的地点依据。经营对象当前保管地点和实际调拨、分批归还的地点沿各自原件核对。 */
export interface AccountingSourceLocation {
  source: AssetPeriodCost["kind"] | "order" | "disposal";
  sourceId: string; revision: string; locationId: string; targetLocationId: string | null;
}
const invalid = () => new ServiceUnavailableException("原成本、交接或资金依据不一致，无法出具期间明细");
const forbidden = () => new ForbiddenException("经营核算缺少原对象或地点访问权限");
type PreparedSources<Tx extends RentalCoreFactTransaction> = {
  single: Awaited<ReturnType<RentalAssetOperatingProfileRepository<Tx>["accountingSource"]>> | null;
  lot: OperatingLotAccountingSource | null;
  acquisition?: SerializedAcquisitionCost; receipts: Map<string, ReceiptCostRecord | null>;
  works: WorkLink[];
  orders: AccountingOrder[];
  deliveries: Map<string, AccountingGapEvidence[]>;
  exits: Awaited<ReturnType<typeof readExitHandovers>>; gapSources: AccountingGapSource[];
};

/** 固定租入扣项与经营月账只认同一工单凭证、服务期间和受益份额。 */
function costProjection(zone: string, revisions: string[], sourceLocations: Map<string, AccountingSourceLocation>) {
  const costs = new Map<string, AssetPeriodCost>(), workExpenseTax = new Map<string, number | null>();
  const add = (kind: AssetPeriodCost["kind"], cost: { id: string; revision: number; recordedAt: string; source: { locationId: string } },
    fields: ReceiptCostFields, capital: number, expense: number, taxBasis: AssetPeriodCost["taxBasis"]) => {
    sourceLocations.set(JSON.stringify([kind, cost.id]), { source: kind, sourceId: cost.id, revision: String(cost.revision),
      locationId: cost.source.locationId, targetLocationId: null });
    for (const classification of ["capital", "expense"] as const) {
      if (!fields.allocations.some(row => row.classification === classification)) continue;
      const ref = { kind, classification, id: cost.id, revision: cost.revision };
      const key = costKey(ref), previous = costs.get(key);
      const amount = sumMoney([previous?.amount ?? 0, classification === "capital" ? capital : expense]);
      costs.set(key, { ...ref, amount, serviceFrom: fields.serviceFrom, serviceTo: fields.serviceTo, taxBasis,
        recordedAt: cost.recordedAt, paid: null, outstanding: amount });
    }
    revisions.push(requestFingerprint(cost));
  };
  function work(target: AssetPeriodTarget, subject: { itemGroupId: string; locationId: string; currency: string },
    link: { id: string; origin?: LotWorkOrigin }, cost: WorkCostRecord) {
    const share = cost.shares?.find(item => item.assetId === target.id);
    if (cost.id !== link.id || cost.fields.currency !== subject.currency) throw invalid();
    if (target.kind === "lot") {
      if (link.origin?.lotId !== target.id || link.origin.sourceHash !== requestFingerprint(cost.source)
        || cost.source.itemGroupId !== subject.itemGroupId || cost.source.locationId !== subject.locationId || cost.shares) throw invalid();
    } else if (cost.shares ? !share : cost.source.assetId !== target.id) throw invalid();
    const amount = (key: "capital" | "expense") => share?.[key] ?? cost.fields.classification.allocations.find(row => row.classification === key)?.amount ?? 0;
    const expense = amount("expense"), { lines } = cost.fields;
    const taxes = lines.flatMap(line => line.includedTax ?? []);
    const tax = taxes.length === lines.length ? sumMoney(taxes) : null;
    // 工单原税额只到凭证行。跨资产或混合资本化时，费用份额没有独立税拆分，不能按金额占比推算。
    workExpenseTax.set(cost.id, tax === 0 || !cost.shares && expense === sumMoney(lines.map(line => line.amount)) ? tax : null);
    add("work_order", cost, cost.fields.classification, amount("capital"), expense, tax === null ? "unspecified" : "tax_included");
  }
  function project(entries: AssetPeriodEntry[]) {
    for (const row of costs.values()) {
      const slices = costEntries(row, zone);
      // 即使某月因分摊尾差取到整笔金额，原工单也没有按月拆税的依据。
      if (row.kind === "work_order" && row.classification === "expense" && slices.length > 1 && workExpenseTax.get(row.id) !== 0)
        workExpenseTax.set(row.id, null);
      entries.push(...slices);
    }
    return { costs: [...costs.values()], workExpenseTax };
  }
  return { add, work, project };
}

export async function accountingSources<Tx extends RentalCoreFactTransaction>(tx: Tx, scope: AccountingScope,
  deps: AccountingSources<Tx>, lock: boolean, observedAt: string, prepared?: PreparedSources<Tx>) {
  const { tenantId, zone, target, locations } = scope, { kind, id } = target;
  const gaps = new Set<string>(), entries: AssetPeriodEntry[] = [], revisions: string[] = [];
  const gapSources: AccountingGapSource[] = prepared ? [...prepared.gapSources] : [];
  const inheritedPayments: Payment[] = [];
  const compensations: AssetCompensation[] = [];
  let compensationReadable = true;
  const rentPeriods: Array<{ orderId: string; key: string; orderLineId: string; quoteLine: number; feeAmount: number;
    attributedAmount: number; confirmedAt: string; from: string; until: string; slices: AccountingServiceSlice[] }> = [];
  const soleRentQuotes = new Map<string, { quoteId: string; receiptAmount: number; refunded: number }>();
  const rentWithdrawals = new Map<string, AccountingOrder["withdrawals"]>();
  let rentFeeLinkageComplete = true;
  // 原根份额用于辨认父子批次的承接余额，实际退出量另沿交接原件核对。
  let lotCostBasis: OperatingLotCosts | null = null;
  const sourceLocations = new Map<string, AccountingSourceLocation>();
  const receipts = new Map<string, ReceiptCostRecord>();
  const receipt = async (client: Tx, claim: string) => {
    if (prepared && (client !== tx || !prepared.receipts.has(claim))) throw invalid();
    const cost = prepared ? prepared.receipts.get(claim)! : await deps.receipts.confirmedSource(client, tenantId, claim);
    if (cost) receipts.set(claim,cost);
    return cost;
  };
  const single = prepared ? prepared.single : kind === "asset" ? await deps.profiles.accountingSource(tx, tenantId, id, lock) : null;
  const lot = prepared ? prepared.lot?.source ?? null : kind === "lot" ? (await deps.lots.exitSource(tx, tenantId, id, lock)).source : null;
  const source = single?.member ?? lot;
  const currency = single ? single.profile.currency : lot?.currency;
  if (!currency || !source) throw new ConflictException("请先在原经营档案明确币种和生效期间");
  const { itemGroupId, label, unit, quantity, effectiveFrom } = source;
  const locationId = "target" in source ? source.target.locationId : source.locationId;
  if (locations && !locations.includes(locationId)) throw forbidden();
  const linked = prepared ? null : await accountingLinks(tx, scope, kind, [id]);
  const owner = single ? single.profile.ownerKind : lot?.ownerKind;
  if (!owner || owner === "unknown" || single?.profile.source === "unknown") gaps.add("ownership_missing");
  const activation = single ? single.profile.activatedAt : effectiveFrom;
  const activatedAt = activation ? new Date(activation).toISOString() : null;
  let exitedAt: string | null = null;
  if (!activatedAt) gaps.add("activation_missing");
  revisions.push(requestFingerprint(single ?? lot));
  const projection = costProjection(zone, revisions, sourceLocations);
  const { add } = projection;
  if (single) {
    const row = prepared ? prepared.acquisition! : await deps.profiles.acquisitionCost(tenantId, id, receipt, tx);
    if (row.status !== "confirmed") gaps.add("acquisition_" + row.status);
    else {
      const cost = prepared ? prepared.receipts.get(row.claimId) : receipts.get(row.claimId);
      if (!cost || row.currency !== currency) throw invalid();
      add("receipt", cost, cost.fields, row.capital, row.expense, "unspecified");
    }
  } else if (lot) {
    const basis = prepared ? prepared.lot!.basis : await deps.lots.costs(tenantId, id, lot.target.revision, receipt, tx);
    lotCostBasis = { ...basis, rows: basis.rows.map(row => ({ ...row })) };
    revisions.push(requestFingerprint(basis));
    const inherited = prepared ? prepared.lot!.inherited : await deps.lots.accountingHandover(tx, tenantId, basis, zone, lock, receipt);
    inheritedPayments.push(...inherited.inheritedPayments);
    revisions.push(...inherited.revisions);
    for (const code of inherited.gaps) gaps.add(code);
    exitedAt = basis.effectiveTo ? new Date(basis.effectiveTo).toISOString() : null;
    for (const portion of basis.rows) {
      const cost = prepared ? prepared.receipts.get(portion.claimId) : receipts.get(portion.claimId);
      if (!cost || portion.capital === null || portion.expense === null) { gaps.add("acquisition_pending"); continue; }
      add("receipt", cost, cost.fields, portion.capital, portion.expense, "unspecified");
    }
  }
  const directLot = !prepared && lot ? (await lotSourceLinks(tx, scope,
    [{ id, location: locationId, group: itemGroupId }])).get(id) : undefined;
  const workRows: PreparedSources<Tx>["works"] = prepared?.works ?? directLot?.works ?? linked!.works.get(id)!.map(id => ({ id }));
  const pending: string[] = [];
  // 单件接受原分摊，批次只接受本工单明确核定的原批次。两者逐笔沿用同一成本授权、分类及实付。
  for (const work of workRows) {
    const cost = prepared ? work.cost : await deps.works.accountingSource(tx, tenantId, work.id);
    if (work.origin) revisions.push(work.origin.version);
    if (!cost) { gaps.add("work_cost_pending"); pending.push(work.id); continue; }
    projection.work(target, { itemGroupId, locationId, currency }, work, cost);
  }
  if (!prepared) {
    if (directLot) gapSources.push(...directLot.gaps);
    if (single || pending.length) gapSources.push(accountingGapSource("work_cost_pending",
      [...(await pendingWorkGapEvidence(tx, scope, pending)).values()], zone));
  }
  if (lot) for (const source of gapSources) if (source.evidence.length) gaps.add(source.code);
  const reader = prepared ? null : await accountingOrderBatch(tx, scope, deps);
  const projected = prepared ? prepared.orders : [...(await reader!.readMany(linked!.orders.get(id)!)).values()];
  const deliveries = prepared?.deliveries ?? (single && projected.length
    ? (await orderDeliveryGapEvidence(tx, scope, [id])).get(id)! : new Map<string, AccountingGapEvidence[]>());
  const pendingOrders = new Map<string, AccountingGapEvidence[]>();
  for (const order of projected) {
    if (order.projection.currency !== currency) throw invalid();
    rentFeeLinkageComplete = rentFeeLinkageComplete && order.rentFeeLinkageComplete;
    revisions.push(order.version);
    sourceLocations.set(JSON.stringify(["order", order.projection.orderId]), { source: "order",
      sourceId: order.projection.orderId, revision: order.version, locationId: order.location.locationId,
      targetLocationId: order.location.returnLocationId });
    const issues = new Set<string>();
    const targetKey = single ? id : "lot:" + id;
    entries.push(...accountingOrderPortion(order, targetKey, issues, gapSources));
    compensations.push(...(order.compensations.get(targetKey) ?? []), ...(order.compensations.get(null) ?? []));
    if (order.projection.compensations === undefined && order.projection.fees.some(fee => fee.type === "damage")) compensationReadable = false;
    // 只有原收款域已核整单唯一租金行、且原行仅归一个目标时，整单税额才可能归到这份接收。
    const { funds } = order;
    if (order.withdrawals.size) rentWithdrawals.set(funds.orderId, order.withdrawals);
    if (funds.status === "attributed" && funds.assets.length === 1 && funds.assets[0].assetId === targetKey) {
      // 原核销整笔冲回再整笔补收时，分别沿原笔的税额。多笔有效收款仍须独立拆税依据。
      const receipts = funds.sources.filter(row => row.action !== "refund");
      if (receipts.length && receipts.filter(row => !row.reversal).length <= 1
        && receipts.every(row => row.amount === receipts[0].amount)) {
        soleRentQuotes.set(funds.orderId, { quoteId: funds.quoteId, receiptAmount: receipts[0].amount, refunded: funds.totals.refunded });
      }
    }
    // 到账可在领取之前或交回之后。出租归属仍须引用本目标在原单的冻结服务段。
    for (const line of order.lines.get(targetKey) ?? []) {
      if (line.reductionCode) continue;
      // 原行金额与本目标的冻结份额分别留存，跨月收退不能用当月租金切片反推原分配。
      const [share] = line.assets;
      if (line.assets.length !== 1 || share.assetId !== targetKey) throw invalid();
      rentPeriods.push({ orderId: order.projection.orderId, key: rentCashTargetKey(line), orderLineId: line.orderLineId,
        quoteLine: line.quoteLine, feeAmount: line.amount, attributedAmount: share.amount, confirmedAt: line.recordedAt,
        from: line.feeStartAt, until: line.feeEndAt, slices: line.serviceSlices });
    }
    for (const code of issues) {
      gaps.add(code);
      if (!single || code !== "line_unconfirmed" && code !== "period_unverified") continue;
      const evidence = pendingOrders.get(code) ?? [];
      evidence.push(...(deliveries.get(order.projection.orderId) ?? [{ id: order.projection.orderId,
        revision: order.version, from: null, until: null, recordedAt: null }]));
      pendingOrders.set(code, evidence);
    }
  }
  for (const [code, evidence] of pendingOrders) gapSources.push(accountingGapSource(code, evidence, zone));
  // 拆并结束的是父批区间。实际退出另核原库存流水、连续余量和两端地点，不能把最后一笔日期套给整批。
  const restructuredAt = exitedAt;
  const compensationGaps = compensationGapSources(compensations, zone);
  for (const source of compensationGaps) gaps.add(source.code);
  gapSources.push(...compensationGaps);
  const exits = prepared ? prepared.exits : await readExitHandovers(tx, scope, observedAt);
  let remaining = quantity;
  const handovers = exits.map(({ exitId, revision, originalQuantity, quantity: count, remainingQuantity, handedOverAt, recordedAt, record, cash }) => {
    // 单件实物退役、报损或交回时允许尚未补齐经营币种。无金额的交接只终止在册，补录不改变原件。
    const physicalOnly = single && record.fields.type !== "sell" && record.source.currency === null
      && !record.fields.sale && !record.funds && !cash.length;
    if (restructuredAt || originalQuantity !== quantity || count > remaining || remaining - count !== remainingQuantity
      || (!physicalOnly && record.source.currency !== currency) || record.source.itemGroupId !== itemGroupId || record.source.unit !== unit
      || activatedAt && Date.parse(handedOverAt) < Date.parse(activatedAt)) throw invalid();
    remaining = remainingQuantity;
    revisions.push(requestFingerprint({ record, cash }));
    sourceLocations.set(JSON.stringify(["disposal", exitId]), { source: "disposal", sourceId: exitId,
      revision: String(revision), locationId: record.source.target.locationId, targetLocationId: record.fields.targetLocationId });
    if (!remaining) exitedAt = new Date(handedOverAt).toISOString();
    // 撤回纠正原收款归属，实际退款留在退款日。原办理的登记时间仍独立展示，不能冲掉退款前的首次回本。
    const payments = cash.map(item => periodEntry(zone, "disposal", exitId, item.id, String(item.revision), "disposal",
      item.action === "receive" ? item.amount : -item.amount, item.effectiveAt, item.recordedAt));
    entries.push(...payments);
    return { exitId, revision, quantity: count, remainingQuantity,
      handedOverAt: new Date(handedOverAt).toISOString(), recordedAt: new Date(recordedAt).toISOString(),
      date: businessDateKey(handedOverAt, zone), type: record.fields.type, sale: record.fields.sale, payments };
  });
  if (lot && !restructuredAt && lot.remainingQuantity !== remaining) throw invalid();
  const { costs, workExpenseTax } = projection.project(entries);
  const gapLifetime = { from: lot ? new Date(effectiveFrom).toISOString() : null, until: exitedAt };
  const locationsBySource = [...sourceLocations.values()].sort((a, b) => a.source.localeCompare(b.source) || a.sourceId.localeCompare(b.sourceId));
  revisions.push(...gapSources.map(source => source.revision), requestFingerprint(gapLifetime), requestFingerprint(locationsBySource));
  await reader?.current();
  return { currency, itemGroupId, locationId, label, owner, unit, quantity, activatedAt, exitedAt, entries, inheritedPayments, lotCostBasis,
    compensations: compensationReadable ? compensations : null,
    rentPeriods, soleRentQuotes, rentWithdrawals, rentFeeLinkageComplete, workExpenseTax, partnerCosts: null as PartnerCostBasis | null,
    transportCosts: null as DispatchAccountingCost | null, conflictingLotSnapshots: prepared?.lot?.conflictingSnapshots,
    handovers, restructuredAt, gaps, gapSources, gapLifetime, revisions, costs, sourceLocations: locationsBySource };
}

type WorkLink = { id: string; origin?: LotWorkOrigin; cost?: WorkCostRecord | null };
type WorkLinks = Map<string, { works: WorkLink[]; gaps: AccountingGapSource[] }>;

/** 共享工单按受益目标展开一次。原成本及全部分摊对象在同一事务批量核权。 */
async function prepareWorks(tx: RentalCoreFactTransaction, scope: Omit<AccountingScope, "target">,
  kind: AssetPeriodTarget["kind"], links: WorkLinks, read: (ids: string[]) => Promise<Map<string, WorkCostRecord | null>>) {
  const ids = [...new Set([...links.values()].flatMap(row => row.works.map(work => work.id)))];
  const costs = await read(ids);
  const missing = await pendingWorkGapEvidence(tx, scope, ids.filter(id => !costs.get(id)));
  for (const { works, gaps } of links.values()) {
    const pending: AccountingGapEvidence[] = [];
    for (const work of works) {
      if (!costs.has(work.id)) throw invalid();
      work.cost = costs.get(work.id)!;
      if (!work.cost) pending.push(missing.get(work.id)!);
    }
    if (kind === "asset" || pending.length) gaps.push(accountingGapSource("work_cost_pending", pending, scope.zone));
  }
}

function singleWorkLinks(ids: Map<string, string[]>): WorkLinks {
  return new Map([...ids].map(([id, works]) => [id, { works: works.map(id => ({ id })), gaps: [] }]));
}

export type AccountingWorkBasis = Pick<Awaited<ReturnType<typeof accountingSources>>,
  "currency" | "owner" | "itemGroupId" | "quantity" | "locationId" | "restructuredAt" | "entries" | "costs" | "workExpenseTax"
  | "revisions" | "gaps" | "gapSources" | "gapLifetime" | "sourceLocations">;

/** 固定费只需要获权实物和工单份额。接收、签退及计费窗口由合作协议原件提供。 */
export async function accountingWorkBasis<Tx extends RentalCoreFactTransaction>(tx: Tx, scope: Omit<AccountingScope, "target">,
  deps: AccountingSources<Tx>, kind: AssetPeriodTarget["kind"], targets: readonly string[]) {
  const { tenantId, zone } = scope;
  const result = new Map<string, AccountingWorkBasis>();
  if (!targets.length) return result;
  const subjects = new Map<string, Pick<AccountingWorkBasis,
    "currency" | "owner" | "itemGroupId" | "quantity" | "locationId" | "restructuredAt" | "gapLifetime"> & { revision: number }>();
  let links: WorkLinks;
  if (kind === "asset") {
    const singles = await deps.profiles.accountingSources(tx, tenantId, targets);
    for (const [id, { member, profile }] of singles) {
      if (!profile.currency) throw invalid();
      subjects.set(id, { currency: profile.currency, owner: profile.ownerKind, itemGroupId: member.itemGroupId,
        quantity: member.quantity, locationId: member.locationId, revision: member.revision, restructuredAt: null,
        gapLifetime: { from: null, until: null } });
    }
    links = singleWorkLinks(await accountingWorkLinks(tx, scope, targets));
  } else {
    const lots = await deps.lots.timeSources(tx, tenantId, targets);
    for (const lot of lots) {
      const currency = RENTAL_CURRENCY_CODES.find(code => code === lot.currency);
      if (!currency) throw invalid();
      subjects.set(lot.id, { currency, owner: lot.owner.kind, itemGroupId: lot.itemGroupId,
        quantity: lot.quantity, locationId: lot.locationId, revision: lot.revision, restructuredAt: lot.effectiveTo,
        gapLifetime: { from: lot.effectiveFrom, until: lot.effectiveTo } });
    }
    links = await lotSourceLinks(tx, scope, lots.map(row => ({ id: row.id, group: row.itemGroupId, location: row.locationId })), false);
  }
  await prepareWorks(tx, scope, kind, links, ids => deps.works.accountingSources(tx, tenantId, ids));
  for (const id of targets) {
    const subject = subjects.get(id), related = links.get(id);
    if (!subject || !related) throw invalid();
    if (scope.locations && !scope.locations.includes(subject.locationId)) throw forbidden();
    const revisions = [requestFingerprint(subject), ...related.gaps.map(row => row.revision)];
    const entries: AssetPeriodEntry[] = [], locations = new Map<string, AccountingSourceLocation>();
    const projection = costProjection(zone, revisions, locations);
    for (const link of related.works) {
      if (link.origin) revisions.push(link.origin.version);
      if (link.cost) projection.work({ kind, id }, subject, link, link.cost);
    }
    const gaps = new Set(related.gaps.filter(row => row.evidence.length).map(row => row.code));
    result.set(id, { ...subject, ...projection.project(entries), entries, revisions, gaps, gapSources: related.gaps,
      sourceLocations: [...locations.values()] });
  }
  return result;
}

/** 报表先核整批原对象，再按原交易去重读取。逐对象阶段只做投影，全部来源保留在调用方的同一快照。 */
export async function accountingSourcesByTarget<Tx extends RentalCoreFactTransaction>(tx: Tx, scope: Omit<AccountingScope, "target">,
  deps: AccountingSources<Tx>, kind: AssetPeriodTarget["kind"], ids: readonly string[], observedAt: string,
  cutoff?: { observedAt: string; changedTargets: Set<string>; changes?: Map<string, AccountingSourceChange> }) {
  const { tenantId, zone } = scope, targets = [...new Set(ids)];
  const result = new Map<string, Awaited<ReturnType<typeof accountingSources<Tx>>>>();
  if (!targets.length) return result;
  const receipts = new Map<string, ReceiptCostRecord | null>();
  const confirmed = async (client: Tx, claims: readonly string[]) => {
    if (client !== tx) throw invalid();
    const missing = [...new Set(claims)].filter(id => !receipts.has(id));
    for (const [id, record] of await deps.receipts.confirmedSources(tx, tenantId, missing)) receipts.set(id, record);
    return new Map(claims.map(id => {
      if (!receipts.has(id)) throw invalid();
      return [id, receipts.get(id)!];
    }));
  };
  const receipt = async (client: Tx, id: string) => {
    if (client !== tx || !receipts.has(id)) throw invalid();
    return receipts.get(id)!;
  };
  const singles: Map<string, NonNullable<PreparedSources<Tx>["single"]>> = kind === "asset"
    ? await deps.profiles.accountingSources(tx, tenantId, targets) : new Map();
  const acquisitions: Map<string, SerializedAcquisitionCost> = kind === "asset"
    ? await deps.profiles.acquisitionCosts(tx, tenantId, targets, receipt, confirmed) : new Map();
  const lots: Map<string, OperatingLotAccountingSource> = kind === "lot"
    ? await deps.lots.accountingSources(tx, tenantId, targets, zone, confirmed) : new Map();
  const reader = await accountingOrderBatch(tx, scope, deps);
  const links = await accountingLinks(tx, scope, kind, targets);
  const workLinks = kind === "lot" ? await lotSourceLinks(tx, scope, targets.map(id => {
    const lot = lots.get(id);
    if (!lot) throw invalid();
    return { id, location: lot.source.target.locationId, group: lot.source.itemGroupId };
  })) : singleWorkLinks(links.works);
  await prepareWorks(tx, scope, kind, workLinks, reader.workCosts);
  const prepared = new Map<string, PreparedSources<Tx>>();
  for (const id of targets) {
    if (kind === "asset" && (!singles.has(id) || !acquisitions.has(id)) || kind === "lot" && !lots.has(id)) throw invalid();
    const related = workLinks.get(id)!;
    prepared.set(id, { single: singles.get(id) ?? null, lot: lots.get(id) ?? null, acquisition: acquisitions.get(id), receipts,
      works: related.works, orders: [], deliveries: new Map(), exits: [], gapSources: related.gaps });
  }
  const orders = await reader.readMany([...new Set([...links.orders.values()].flat())]);
  const deliveries = kind === "asset" ? await orderDeliveryGapEvidence(tx, scope,
    targets.filter(id => links.orders.get(id)!.length)) : new Map();
  const exits = await readExitHandoversByTarget(tx, scope, kind, targets, observedAt);
  for (const [id, sources] of prepared) {
    sources.orders = links.orders.get(id)!.map(id => orders.get(id)!);
    sources.deliveries = deliveries.get(id) ?? new Map();
    const handovers = exits.get(id);
    if (!handovers) throw invalid();
    sources.exits = handovers;
    result.set(id, await accountingSources(tx, { ...scope, target: { kind, id } }, deps, false, observedAt, sources));
  }
  if (cutoff) {
    const references: AccountingSourceReference[] = [...prepared].map(([id, sources]) => {
      const facts = result.get(id)!, acquisition = sources.acquisition;
      const claimIds = sources.lot ? sources.lot.basis.rows.map(row => row.claimId)
        : acquisition && "claimId" in acquisition ? [acquisition.claimId] : [];
      return { id, claimIds: [...new Set(claimIds)],
        registrationId: acquisition && "registrationId" in acquisition ? acquisition.registrationId : null,
        workIds: sources.works.map(row => row.id), orderIds: sources.orders.map(row => row.projection.orderId),
        groupId: facts.itemGroupId, locationId: facts.locationId,
        startAt: sources.single?.profile.effectiveFrom ?? sources.lot!.source.effectiveFrom, endAt: facts.restructuredAt,
        recordedAt: [
          ...(sources.single ? [sources.single.profile.recordedAt] : []),
          ...facts.costs.map(row => row.recordedAt),
          ...facts.entries.map(row => row.recordedAt), ...facts.inheritedPayments.map(row => row.recordedAt),
          ...(facts.compensations ?? []).flatMap(row => [row.recordedAt ?? "",
            ...row.funds.flatMap(fund => [fund.recordedAt, ...(fund.linkRecordedAt ? [fund.linkRecordedAt] : [])])]),
          ...sources.exits.map(row => row.record.updatedAt),
          ...sources.orders.map(row => row.recordedAt),
          ...facts.gapSources.filter(row => row.evidence.length).map(row => row.recordedThrough === null
            ? "" : new Date(row.recordedThrough).toISOString())
        ] };
    });
    const changes = cutoff.changes ?? new Map<string, AccountingSourceChange>();
    for (const id of await accountingSourcesChangedAfter(tx, scope, kind, references, cutoff.observedAt, changes)) cutoff.changedTargets.add(id);
    // 缺可重复快照或事务写入依据时，不能据分次读取给历史作无变化保证。
    if (!reader.stableSnapshot) {
      for (const [id, change] of changes) {
        change.unknown = true;
        cutoff.changedTargets.add(id);
      }
    }
  }
  await reader.current();
  return result;
}

/** 数量池的交接和养护若缺少逐批映射，只提示来源缺口，不把同型号费用任意分给某一批次。 */
async function lotSourceLinks(tx: RentalCoreFactTransaction, scope: Pick<AccountingScope, "tenantId" | "workspaceId" | "zone">,
  requests: Array<{ id: string; location: string; group: string }>, includeDeliveries = true): Promise<WorkLinks> {
  const byLot = new Map(requests.map(({ id }) => [id, [] as LotWorkOrigin[]]));
  const pools = await poolGapSources(tx, scope, requests, byLot, includeDeliveries);
  return new Map(requests.map(row => {
    const sources = pools.get(gapPoolKey(row));
    if (!sources) throw invalid();
    return [row.id, { gaps: [...sources], works: byLot.get(row.id)!.map(origin => ({ id: origin.id, origin })) }];
  }));
}
