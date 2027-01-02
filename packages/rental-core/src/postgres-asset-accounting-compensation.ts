/** 原订单核权后读取逐项赔偿。复用检查、分款及客户资金原件，缺少原能力时保持待核，不办理任何资金。 */
import { ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { getRequestLocationIds } from "@rental-os/platform-server/request-identity";
import type { RentalApplication } from "./application";
import type { RentalOrder } from "./contracts";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { AssetAccounting } from "./asset-accounting";
import type { AssetCompensation, AssetCompensationFund } from "./asset-accounting-compensation";
import type { OrderFundingCashSource } from "./confirmed-rent-cash";
import { CLAIM_VIEW, type InspectionClaimItem } from "./inspection-claims";
import { CLAIM_VERIFY } from "./insurance-claim";
import { INSURANCE_VIEW } from "./rental-insurance";
import { inspectionClaimBook } from "./postgres-inspection-claims";
import { readInsuranceClaimCustomerFunds } from "./postgres-insurance-claim-funds";
import { claimFundEvents, readClaimFundLedger } from "./postgres-insurance-claim-fund-links";
import { requestFingerprint as hash } from "./postgres-idempotency";
import type { AccountingRentBasis } from "./postgres-rent-cash-basis";
import { getRentalHumanRequestIdentity } from "./server-fact-context";
import { sumMoney } from "./money";
import { insuranceCompareTime } from "./rental-insurance-policy";
import { insuranceAllocationOrigins, type InsuranceAllocationOrigin } from "./rental-insurance-subject-origins";
import { attachInsuranceCompensationFunds, type CompensationFundLedgerReader } from "./postgres-asset-accounting-compensation-insurance";

type Funding = RentalApplication["foundation"]["funding"];
type FundingFacts = Awaited<ReturnType<Funding["readOrderExplanationFacts"]>>;
type CustomerEvent = Awaited<ReturnType<typeof readInsuranceClaimCustomerFunds>>["customer"]["events"][number];
const sourceKey = (source: { inspectionId: string; exceptionIndex: number }) => JSON.stringify([source.inspectionId, source.exceptionIndex]);
const invalid = () => new ConflictException("赔偿费用与原订单、检查或资金修订不一致");

// 原宿主返回完整资金解释，旧参加者只承诺租金子集。只有完整原能力在场时才复用其押金和收退原件。
function explanation(value: OrderFundingCashSource): FundingFacts | null {
  const facts = value as Partial<FundingFacts>;
  return facts.source === "persisted_original_funding_domain" && facts.coverage === "complete_within_200_row_caps"
    && facts.consistency === "repeatable_read_snapshot_not_provider_refresh" && Array.isArray(facts.offlineRegistrations)
    && facts.deposit && facts.preauthorization && facts.legacySecurity && facts.corporateAllocations === "not_cash_not_loaded"
    && facts.settlementBalance === "not_computed" && facts.execution === "not_attempted" ? facts as FundingFacts : null;
}

function targetOf(item: InspectionClaimItem, bases: readonly AccountingRentBasis[],
  origins: ReadonlyMap<string, InsuranceAllocationOrigin>, at: string | null): AssetCompensation["target"] {
  if (item.gaps.includes("allocation_unknown") || !item.allocationId || item.quantity === null) return null;
  if (item.assetId) return item.quantity === 1 ? { kind: "asset", id: item.assetId } : null;
  const origin = origins.get(item.allocationId);
  const candidates = new Set<string>();
  const originTargets = new Set<string>();
  for (const basis of bases) for (const share of basis.assets) {
    if (!("lotId" in share)) continue;
    for (const slice of share.slices) {
      if (origin?.status === "available" && slice.allocationId === origin.pickup.sourceAllocationId) originTargets.add(share.lotId);
      const direct = slice.allocationId === item.allocationId && slice.quantity === item.quantity;
      // 原冻结整份领取只归一个批次时，已核拆行可沿原领取份额反查。多批共享同一领取仍不能猜损失份额。
      const inherited = origin?.status === "available" && origin.quantity === item.quantity
        && slice.allocationId === origin.pickup.sourceAllocationId && slice.quantity === origin.pickup.quantity;
      if ((direct || inherited) && insuranceCompareTime(slice.pickedUpAt, item.discoveredAt) <= 0
        && (!at || insuranceCompareTime(slice.pickedUpAt, at) <= 0 && insuranceCompareTime(at, slice.returnedAt) <= 0))
        candidates.add(share.lotId);
    }
  }
  return candidates.size === 1 && originTargets.size <= 1 ? { kind: "lot", id: [...candidates][0] } : null;
}

function itemRecordedAt(item: InspectionClaimItem): string {
  const times = [item.discoveredAt, item.reviewedAt, ...item.adjustments.map(row => row.adjustedAt),
    ...item.responses.map(row => row.respondedAt)].filter((time): time is string => time !== null);
  return times.reduce((latest, time) => insuranceCompareTime(time, latest) > 0 ? time : latest, item.discoveredAt);
}

function compensation(item: InspectionClaimItem, order: RentalOrder, bases: readonly AccountingRentBasis[],
  origins: ReadonlyMap<string, InsuranceAllocationOrigin>,
  book: Awaited<ReturnType<typeof inspectionClaimBook>>): AssetCompensation {
  const group = item.caseId ? book.groups.get(item.caseId)?.target : undefined;
  const gaps = new Set<string>(item.gaps);
  let occurredAt = item.gaps.some(code => code === "incident_unverified" || code === "incident_conflict") ? null : item.incidentAt;
  let incidentRecordedAt = occurredAt ? item.reviewedAt : null;
  if (group?.gaps.includes("incident_conflict")) {
    occurredAt = null; incidentRecordedAt = null; gaps.add("incident_conflict");
  } else if (!occurredAt && group?.timing && !item.gaps.includes("incident_conflict")) {
    occurredAt = group.timing.occurredAt;
    incidentRecordedAt = group.history.filter(event => event.timing !== null).at(-1)?.recordedAt ?? null;
    gaps.delete("incident_unverified");
  }
  if (occurredAt && !incidentRecordedAt) gaps.add("compensation_timing_recorded_unverified");
  const target = targetOf(item, bases, origins, occurredAt);
  if (!target) gaps.add("compensation_target_unverified");
  if (item.approved !== null && item.approved > 0 && item.response !== "confirmed") gaps.add("compensation_response_pending");
  const changes: AssetCompensation["changes"] = [];
  if (item.chargeNet !== null && item.reviewedAt) {
    const original = item.adjustments[0]?.fromAmount ?? item.chargeNet;
    changes.push({ key: "review", amount: original, occurredAt, recordedAt: item.reviewedAt });
    for (const [index, adjustment] of item.adjustments.entries()) changes.push({ key: "adjustment:" + (index + 1),
      amount: sumMoney([adjustment.toAmount, -adjustment.fromAmount]), occurredAt, recordedAt: adjustment.adjustedAt });
  }
  const times = [itemRecordedAt(item), ...(group?.history.map(row => row.recordedAt) ?? [])];
  const recordedAt = times.reduce<string | null>((latest, time) =>
    latest === null || insuranceCompareTime(time, latest) > 0 ? time : latest, null);
  const caseRevision = group?.revision ?? null;
  return { orderId: order.id, source: { inspectionId: item.inspectionId, exceptionIndex: item.exceptionIndex },
    inspectionRevision: item.revision, caseId: item.caseId, caseRevision, caseSourceVersion: book.view.sourceVersion,
    target, allocationId: item.allocationId, quantity: item.quantity, locationId: item.locationId, currency: order.currency!,
    incidentAt: occurredAt, incidentRecordedAt, incidentNotBefore: item.incidentNotBefore, discoveredAt: item.discoveredAt,
    recordedAt, review: item.review, reviewedAt: item.reviewedAt, waiver: item.waiver ? { ...item.waiver } : null,
    liability: item.liability, response: item.response,
    assessed: item.assessed, approved: item.approved, chargeNet: item.chargeNet, charges: item.charges.map(row => ({ ...row })),
    changes, funds: [], partner: null, gaps: [...gaps].sort(), sourceVersion: "" };
}

/** 当前原客户款必须仍与正式分款冻结的同一原证一致。核对不依赖金额相似或发生日期相同。 */
function sameCustomerSource(source: Awaited<ReturnType<typeof readClaimFundLedger>>["events"][number]["body"]["source"],
  event: CustomerEvent, orderId: string) {
  const key = hash(["customer_funding_event", orderId, event.id]);
  return source.key === key && source.reference.kind === "customer_funding_event" && source.reference.eventId === event.id
    && source.reference.version === hash(event) && source.identity === hash([key, event.instrument, event.action, event.amount,
      event.currency, event.occurredAt, event.recordedAt, event.originalEventId, event.receipt]);
}

const needsFundEvidence = (row: AssetCompensation) => row.chargeNet !== 0
  || row.changes.some(change => change.amount !== 0);

async function attachFunds(tx: RentalCoreFactTransaction, scope: { tenantId: string; workspaceId: string },
  book: Awaited<ReturnType<typeof inspectionClaimBook>>, projection: AssetAccounting, funding: OrderFundingCashSource,
  result: AssetCompensation[], has: (code: string) => boolean, readLinks: CompensationFundLedgerReader) {
  const facts = explanation(funding);
  const caseId = result.find(row => row.caseId !== null)?.caseId;
  const first = caseId ? book.groups.get(caseId) : undefined;
  if (!facts || !first) {
    for (const row of result) if (needsFundEvidence(row)) row.gaps.push("compensation_funds_unverified");
    return;
  }
  if (facts.tenantId !== scope.tenantId || facts.workspaceId !== scope.workspaceId || facts.orderId !== projection.orderId
    || facts.currency !== projection.currency || facts.sourceOrderUpdatedAt !== projection.orderUpdatedAt) throw invalid();
  const originalTx = tx as Prisma.TransactionClient;
  const { customer } = await readInsuranceClaimCustomerFunds(originalTx, { ...scope, orderId: projection.orderId, caseId: first.target.id },
    first.items, { async readOrderExplanationFacts(tenant, workspace, orderId, transaction) {
      if (tenant !== scope.tenantId || workspace !== scope.workspaceId || orderId !== projection.orderId || transaction !== originalTx) throw invalid();
      return facts;
    } });
  const events = new Map(customer.events.map(event => [event.id, event]));
  for (const row of result) {
    row.sourceVersion = customer.sourceVersion;
    if (needsFundEvidence(row) && (customer.pending.length || customer.gaps.some(code => code !== "order_funds_not_allocated_to_loss")))
      row.gaps.push("compensation_funding_incomplete");
    if (!has(CLAIM_VERIFY)) row.gaps.push("compensation_fund_links_restricted");
  }
  type Allocation = { amount: number; parts: AssetCompensationFund["allocations"]; recordedAt: string; gaps: string[] };
  const allocated = new Map<string, Map<string, Allocation>>(), conflicts = new Set<string>();
  // 普通案件的完整原分款可证明同版已归案异常的零份额。另一案、单张保单或未知修订不能作此证明。
  const exclusions = new Map<string, { revision: number; recordedAt: string }>();
  const exclusionKey = (eventId: string, caseId: string, key: string) => JSON.stringify([eventId, caseId, key]);
  const linkStates = new Map<string, { recordedAt: string; versions: string[] }>();
  if (has(CLAIM_VERIFY)) {
    const subjects = await tx.$queryRaw<Array<{ caseId: string; insuranceId: string | null }>>(sql`
      SELECT DISTINCT "caseId","insuranceId"::text AS "insuranceId" FROM ${claimFundEvents} AS events
      WHERE "tenantId"=${scope.tenantId} AND "workspaceId"=${scope.workspaceId} AND "orderId"=${projection.orderId}
      ORDER BY "caseId","insuranceId" LIMIT 401`);
    if (subjects.length > 400) throw new ConflictException("原损失分款范围超过完整读取上限");
    for (const subject of subjects) {
      if (subject.insuranceId !== null && !has(INSURANCE_VIEW)) {
        for (const row of result) row.gaps.push("compensation_fund_links_restricted");
        continue;
      }
      const group = book.groups.get(subject.caseId);
      if (!group) throw invalid();
      const registered = new Map(group.target.history.flatMap(event => event.source ? [[sourceKey(event.source), event] as const] : []));
      const sourceChange = group.target.history.filter(event => event.action !== "close" && event.action !== "supplement").at(-1);
      const ledger = await readLinks(subject);
      for (const event of ledger.current.values()) {
        const { source, input } = event.body;
        if (source.reference.kind !== "customer_funding_event") continue;
        const current = events.get(source.reference.eventId);
        if (current) {
          const previous = linkStates.get(current.id);
          linkStates.set(current.id, { recordedAt: previous && insuranceCompareTime(previous.recordedAt, event.recordedAt) > 0
            ? previous.recordedAt : event.recordedAt, versions: [...(previous?.versions ?? []), event.fingerprint] });
        }
        if (!current || current.gaps.length || !current.receipt || current.accounting !== "original_recorded_funds"
          || !sameCustomerSource(source, current, projection.orderId) || ledger.correctionRequired) {
          if (current) conflicts.add(current.id);
          continue;
        }
        const revisions = new Map<string, number>();
        const currentAllocations = input.allocations.every(part => {
          const valid = book.bySource.get(sourceKey(part.source));
          if (valid?.caseId !== subject.caseId || valid.revision !== part.inspectionRevision) return false;
          revisions.set(part.source.inspectionId, part.inspectionRevision);
          return true;
        });
        const caseBasis = group.target.history[event.caseRevision - 1];
        if (subject.insuranceId === null && currentAllocations && current.amount > 0
          && caseBasis?.revision === event.caseRevision && sourceChange && sourceChange.revision <= event.caseRevision
          && insuranceCompareTime(caseBasis.recordedAt, event.recordedAt) <= 0) {
          const unrelated = input.allocations.length === 0 && input.unrelatedAmount === current.amount;
          const assigned = new Set(input.allocations.map(part => sourceKey(part.source)));
          for (const item of group.items) {
            const key = sourceKey(item), registration = registered.get(key);
            // 已分给同一检查其他项的全款明确排除本项，原检查修订也须由分款原文见证。
            // 结案或纯说明可沿用已核排除，后补成员、时点重核、重开及本项后来复核仍须重新核定。
            if (assigned.has(key) || !registration || registration.revision > event.caseRevision
              || insuranceCompareTime(registration.recordedAt, event.recordedAt) > 0
              || insuranceCompareTime(itemRecordedAt(item), event.recordedAt) > 0
              || !unrelated && revisions.get(item.inspectionId) !== item.revision) continue;
            exclusions.set(exclusionKey(current.id, subject.caseId, key), { revision: event.revision, recordedAt: event.recordedAt });
          }
        }
        const rows = allocated.get(current.id) ?? new Map<string, Allocation>();
        for (const part of input.allocations) {
          const key = sourceKey(part.source), previous = rows.get(key);
          const valid = book.bySource.get(key);
          const gaps = valid?.caseId === subject.caseId && valid.revision === part.inspectionRevision
            ? [] : ["fund_link_source_changed"];
          const allocation = { revision: event.revision, recordedAt: event.recordedAt, amount: part.amount,
            purpose: part.purpose, contractReference: input.contractReference };
          rows.set(key, { amount: sumMoney([previous?.amount ?? 0, part.amount]), parts: [...(previous?.parts ?? []), allocation],
            recordedAt: previous && insuranceCompareTime(previous.recordedAt, event.recordedAt) > 0 ? previous.recordedAt : event.recordedAt,
            gaps: [...(previous?.gaps ?? []), ...gaps] });
        }
        allocated.set(current.id, rows);
      }
    }
  }
  for (const event of customer.events) {
    // 退款依赖其原分款，后到的另一笔退款不改写原抵扣或此前退款的依据。
    // 跨案超占仍由原读口核验，抵扣实退只沿抵扣，退余押继续归原收押。
    const isRefund = event.instrument === "rental" && event.action === "refund"
      || event.instrument === "deposit" && event.action === "capture_refund";
    const original = isRefund && event.originalEventId ? linkStates.get(event.originalEventId) : undefined;
    if (!original) continue;
    const previous = linkStates.get(event.id);
    linkStates.set(event.id, { recordedAt: previous && insuranceCompareTime(previous.recordedAt, original.recordedAt) > 0
      ? previous.recordedAt : original.recordedAt, versions: [...new Set([...(previous?.versions ?? []), ...original.versions])] });
  }
  // 原租金分配与损失分配共用一笔原款时，各自只消费有据份额，不能都认作整笔实收。
  const rent = new Map<string, number>();
  for (const line of projection.lines) for (const asset of line.assets) for (const part of asset.cashEntries ?? [])
    if (!part.reversalId) rent.set(part.eventId, sumMoney([rent.get(part.eventId) ?? 0, part.amount]));
  for (const [id, rows] of allocated) if (sumMoney([rent.get(id) ?? 0, ...[...rows.values()].map(row => row.amount)]) > events.get(id)!.amount)
    conflicts.add(id);
  for (const item of result) for (const event of customer.events) {
    const receipt = event.instrument === "rental" && ["initiate", "append"].includes(event.action);
    const capture = event.instrument === "deposit" && event.action === "capture";
    const captureRefund = event.instrument === "deposit" && event.action === "capture_refund";
    const refund = event.instrument === "rental" && event.action === "refund" || captureRefund;
    // 与原分款入口采用同一资金范围，退余押继续沿订单押金原件核对。
    if (!receipt && !capture && !refund) continue;
    const part = allocated.get(event.id)?.get(sourceKey(item.source)), gaps = [...event.gaps, ...(part?.gaps ?? [])];
    if (captureRefund) {
      const captured = event.originalEventId ? events.get(event.originalEventId) : undefined;
      const deposit = captured?.originalEventId ? events.get(captured.originalEventId) : undefined;
      if (!captured || captured.instrument !== "deposit" || captured.action !== "capture"
        || captured.currency !== event.currency || captured.gaps.length || !captured.receipt
        || captured.accounting !== "original_recorded_funds"
        || !deposit || deposit.instrument !== "deposit" || !["initiate", "append"].includes(deposit.action)
        || deposit.currency !== event.currency || deposit.gaps.length || !deposit.receipt
        || deposit.accounting !== "original_recorded_funds"
        || !(insuranceCompareTime(captured.occurredAt, event.occurredAt) <= 0
          && insuranceCompareTime(deposit.occurredAt, captured.occurredAt) <= 0))
        gaps.push("fund_original_capture_unverified");
    }
    const excluded = !part && item.caseId && !item.gaps.includes("compensation_fund_links_restricted")
      ? exclusions.get(exclusionKey(event.id, item.caseId, sourceKey(item.source))) : undefined;
    // 明确零裁定、免赔且无历史收费的异常不消费无关订单款。已有明确分款仍须保留核对。
    if (!part && !needsFundEvidence(item)) continue;
    // 已核租金份额完整消费原款时，余量已有原证；冲突或仍有未归属份额继续列待核。
    if (!part && !excluded && !conflicts.has(event.id) && !event.gaps.length && event.receipt
      && event.accounting === "original_recorded_funds" && rent.get(event.id) === event.amount) continue;
    const link = linkStates.get(event.id);
    if (!part && !excluded) gaps.push("fund_loss_allocation_unverified");
    if (conflicts.has(event.id)) gaps.push("fund_source_overlap");
    if (link && !(insuranceCompareTime(link.recordedAt, projection.observedAt) <= 0)) gaps.push("fund_link_history_unverified");
    const fund: AssetCompensationFund = { eventId: event.id, originalEventId: event.originalEventId, instrument: event.instrument,
      action: capture ? "capture" : refund ? "refund" : "receipt", currency: event.currency, occurredAt: event.occurredAt,
      recordedAt: event.recordedAt, linkRecordedAt: link?.recordedAt ?? null, linkVersion: link ? hash([...link.versions].sort()) : null,
      orderAmount: event.amount, allocatedAmount: gaps.length ? null : part?.amount ?? (excluded ? 0 : null),
      linkRevision: gaps.length ? null : part?.parts.length === 1 ? part.parts[0].revision : excluded ? excluded.revision : null,
      allocations: gaps.length ? [] : part?.parts ?? [],
      receipt: event.receipt ? { ...event.receipt } : null,
      accounting: event.accounting,
      gaps: [...new Set(gaps)].sort() };
    item.funds.push(fund);
  }
}

export async function accountingCompensations(tx: RentalCoreFactTransaction, scope: { tenantId: string; workspaceId: string },
  order: RentalOrder, bases: readonly AccountingRentBasis[], projection: AssetAccounting, funding: OrderFundingCashSource) {
  const identity = getRentalHumanRequestIdentity(), binding = hash([identity, getRequestLocationIds()]);
  const has = (code: string) => !!identity?.permissions?.some(value => value === "*" || value === code);
  if (!identity?.userId || !has(CLAIM_VIEW)) return undefined;
  if (identity.tenantId !== scope.tenantId || identity.workspaceId !== scope.workspaceId)
    throw new ForbiddenException("赔偿原件不在当前经营空间");
  if (!order.chargeLines.some(row => row.type === "damage")) {
    // 零裁定、免赔和待核异常没有费用行。普通无异常订单只做同单索引探测，避免完整案件和资金读取。
    const [source] = await tx.$queryRaw<Array<{ present: boolean }>>(sql`SELECT EXISTS (
      SELECT 1 FROM rental_inspection_records
      WHERE "tenantId"=${scope.tenantId} AND "workspaceId"=${scope.workspaceId} AND "orderId"=${order.id}
        AND CASE WHEN jsonb_typeof(exceptions)='array' THEN jsonb_array_length(exceptions)>0 ELSE TRUE END
    ) OR EXISTS (SELECT 1 FROM rental_inspection_claim_events
      WHERE "tenantId"=${scope.tenantId} AND "workspaceId"=${scope.workspaceId} AND "orderId"=${order.id}
    ) AS present`);
    if (source?.present === false) {
      if (hash([getRentalHumanRequestIdentity(), getRequestLocationIds()]) !== binding)
        throw new ForbiddenException("读取赔偿期间当前身份或地点范围已变化");
      return [];
    }
  }
  let book: Awaited<ReturnType<typeof inspectionClaimBook>>;
  try { book = await inspectionClaimBook(tx as Prisma.TransactionClient, { ...scope, userId: identity.userId, manage: false }, order.id); }
  catch (error) {
    if (!(error instanceof ForbiddenException) && !(error instanceof NotFoundException)) throw error;
    return undefined;
  }
  if (book.view.currency !== projection.currency || book.view.orderNo !== order.orderNo) throw invalid();
  const origins = new Map(insuranceAllocationOrigins(order.allocations.flatMap(row => row.itemGroupId ? [{
    subject: { kind: "allocation" as const, allocationId: row.id, orderLineId: row.orderLineId,
      itemGroupId: row.itemGroupId, assetId: row.assetId ?? null, quantity: row.quantity }, status: row.status, metadata: row.metadata
  }] : [])).map(row => [row.allocationId, row]));
  const result = book.view.items.map(item => compensation(item, order, bases, origins, book));
  const ledgers = new Map<string, ReturnType<CompensationFundLedgerReader>>();
  const readLinks: CompensationFundLedgerReader = subject => {
    const key = JSON.stringify([subject.caseId, subject.insuranceId]);
    let pending = ledgers.get(key);
    if (!pending) {
      pending = readClaimFundLedger(tx as Prisma.TransactionClient, { ...scope, ...subject, orderId: order.id }, { allowCorrection: true });
      ledgers.set(key, pending);
    }
    return pending;
  };
  try { await attachFunds(tx, scope, book, projection, funding, result, has, readLinks); }
  catch (error) {
    if (!(error instanceof ConflictException) && !(error instanceof ServiceUnavailableException)) throw error;
    result.forEach(row => { row.funds = []; row.gaps.push("compensation_funds_unverified"); });
  }
  try { await attachInsuranceCompensationFunds(tx as Prisma.TransactionClient, { ...scope, orderId: order.id }, book, result, has, readLinks); }
  catch (error) {
    if (!(error instanceof ConflictException) && !(error instanceof ServiceUnavailableException)) throw error;
    result.forEach(row => { row.insuranceFunds = null; row.gaps.push("compensation_insurance_funds_unverified"); });
  }
  for (const row of result) {
    if (row.funds.some(fund => fund.gaps.length)) row.gaps.push("compensation_funds_unverified");
    row.gaps = [...new Set(row.gaps)].sort();
    row.sourceVersion = hash(row);
  }
  if (hash([getRentalHumanRequestIdentity(), getRequestLocationIds()]) !== binding)
    throw new ForbiddenException("读取赔偿期间当前身份或地点范围已变化");
  return result;
}
