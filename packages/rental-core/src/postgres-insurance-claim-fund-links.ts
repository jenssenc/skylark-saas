/** 原交易的分款关联账。官方收据与关联修订同事务提交，同原款互斥只保护份额，绝不产生收款、退款或责任。 */
import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql, type Sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { getRequestLocationIds } from "@rental-os/platform-server/request-identity";
import { assetProfileId } from "./asset-operating-profile";
import { CLAIM_VIEW } from "./inspection-claims";
import { CLAIM_VERIFY, claimFundLink, claimFundLinkReceipt, insuranceClaimFundLinks,
  type ClaimFundLink, type InsuranceClaimFundLinks, type InsuranceClaimFundReceipt } from "./insurance-claim";
import { INSURANCE_VIEW, insuranceHash, insuranceTime } from "./rental-insurance";
import { insuranceCompareTime } from "./rental-insurance-policy";
import { inspectionClaimFundLinks, inspectionClaimFundReceipt, type InspectionClaimFundLinks,
  type InspectionClaimFundReceipt } from "./inspection-claim-fund-links";
import { claimFundRoot, claimFundSource, customerFundingFact, type ClaimFundSource } from "./insurance-claim-fund-link-evidence";
import type { RentCashOccupation, RentCashOccupationReader } from "./postgres-rent-cash-occupation";
import { claimKey, type ClaimIdentity } from "./postgres-insurance-claims";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { getRentalHumanRequestIdentity } from "./server-fact-context";
import { sumMoney } from "./money";
import { RENTAL_REVENUE_CONFIRM } from "./order-rent-confirmation";

type Tx = Prisma.TransactionClient;
export const claimFundAction = "rental.insurance.claim.fund-link";
export const claimFundOperationKey = claimKey;
const identity = { tenantId: assetProfileId, workspaceId: assetProfileId, orderId: assetProfileId,
  caseId: assetProfileId, insuranceId: z.string().uuid().nullable() };
export type CaseFundIdentity = Omit<ClaimIdentity, "insuranceId"> & { insuranceId: null };
export type ClaimFundScope = ClaimIdentity | CaseFundIdentity;
const positive = z.number().int().positive().max(2147483647);
const body = z.object({ input: claimFundLink, source: claimFundSource }).strict();
const eventSchema = z.object({ ...identity, revision: positive, caseRevision: positive,
  claimRevision: z.number().int().nonnegative().max(2147483647), actorId: assetProfileId,
  operationId: claimFundLink.shape.operationId, receiptKey: insuranceHash,
  sourceKey: insuranceHash, rootKey: insuranceHash, recordedAt: insuranceTime,
  previousHash: insuranceHash.nullable(), fingerprint: insuranceHash, body });
type Event = z.infer<typeof eventSchema>;
type Raw = Omit<Event, "recordedAt" | "body"> & { recordedAt: Date; body: unknown;
  receiptOrderId: string | null; receiptRequestHash: string | null; receiptStatus: string | null; receiptResponse: unknown };
export type ClaimFundStored = { receipt: InsuranceClaimFundReceipt; fingerprint?: string; rejectionFingerprint?: string };
export type CaseFundStored = { receipt: InspectionClaimFundReceipt; fingerprint?: string; rejectionFingerprint?: string };
type FundStored = ClaimFundStored | CaseFundStored;
export type ClaimFundLedger = { revision: number; fingerprint: string | null; events: Event[]; current: Map<string, Event>;
  correctionRequired: boolean; conservationVersion: string;
  /** 只读原款组依据供期间核验，包含对应追回。跨案时间仅供内部判断，不能直接披露。 */
  insuranceRoots?: ReadonlyMap<string, { version: string; correctionRequired: boolean; recordedAt: string }>;
  rental?: { read: RentCashOccupationReader; evidence: RentCashOccupation } };
const broken = () => new ConflictException("原分款、官方收据或同源份额不可完整核对，请沿原号处理");
const overdrawn = () => new ConflictException("该原款或对应损失份额已被分配、退回或追回，请核对当前原件");
const target = (value: ClaimFundScope): ClaimFundScope => ({ tenantId: value.tenantId, workspaceId: value.workspaceId,
  orderId: value.orderId, caseId: value.caseId, insuranceId: value.insuranceId });
const scopeKey = (value: ClaimFundScope) => JSON.stringify([value.workspaceId, value.orderId, value.caseId, value.insuranceId]);
const lossKey = (value: ClaimFundLink["allocations"][number]) => JSON.stringify([value.source.inspectionId,
  value.source.exceptionIndex, value.purpose]);
const same = (a: unknown, b: unknown) => hash(a) === hash(b);
function matchesFundSource(scope: ClaimFundScope, input: ClaimFundLink, source: ClaimFundSource) {
  return same(source.reference, input.reference) && source.currency === input.currency
    && (input.reference.kind !== "insurance_transaction" || input.reference.insuranceId === scope.insuranceId)
    && sumMoney([input.unrelatedAmount, ...input.allocations.map(value => value.amount)]) === source.amount;
}
export const claimFundRequest = (scope: ClaimFundScope, actorId: string, input: ClaimFundLink) => ({ ...target(scope), actorId, input });
const digest = ({ fingerprint: _, ...event }: Event) => hash(event);
const stored = (event: Event): FundStored => ({ fingerprint: event.fingerprint, receipt: {
  orderId: event.orderId, caseId: event.caseId, ...(event.insuranceId !== null && { insuranceId: event.insuranceId }), status: "committed",
  operationId: event.operationId, revision: event.revision, recordedAt: event.recordedAt } });

/** 领域内部读口仍要求当前核款和财务读权；原订单、案件和地点对象权由调用方原事务逐次裁定。 */
export function claimFundAccess(tx: Tx, scope: ClaimFundScope) {
  const actor = structuredClone(getRentalHumanRequestIdentity()), locations = structuredClone(getRequestLocationIds());
  const has = (code: string) => !!actor?.permissions?.some(value => value === "*" || value === code);
  if (!tx || "$transaction" in tx || !z.object(identity).safeParse(scope).success)
    throw new BadRequestException("分款须沿原订单和案件事务办理");
  if (!actor?.userId || actor.tenantId !== scope.tenantId || actor.workspaceId !== scope.workspaceId
    || actor.isSaasAdmin || !["operator", "staff"].includes(actor.audience ?? "")
    || ![CLAIM_VIEW, CLAIM_VERIFY, "rental-os:order:view"].every(has) || scope.insuranceId !== null && !has(INSURANCE_VIEW)
    || !has("rental-os:finance:view") && !has("rental-os:finance:reconcile") || locations?.length === 0)
    throw new ForbiddenException("当前缺少原案件、原订单或财务核款读权");
  const version = hash([actor, locations]);
  return () => {
    if (version !== hash([getRentalHumanRequestIdentity(), getRequestLocationIds()]))
      throw new ForbiddenException("核款期间身份或可见范围已变化");
  };
}

function decode(row: Raw): Event {
  if (!(row.recordedAt instanceof Date) || !Number.isFinite(row.recordedAt.getTime())) throw broken();
  const event = eventSchema.safeParse({ ...row, recordedAt: row.recordedAt.toISOString() }).data;
  if (!event || event.recordedAt > new Date().toISOString() || event.fingerprint !== digest(event)
    || event.insuranceId === null && (event.claimRevision !== 0 || event.body.input.reference.kind !== "customer_funding_event")
    || event.revision !== event.body.input.expectedRevision + 1 || event.operationId !== event.body.input.operationId
    || event.receiptKey !== claimFundOperationKey(event.actorId, event.operationId)
    || event.sourceKey !== event.body.source.key || event.rootKey !== claimFundRoot(event.body.source)
    || !matchesFundSource(event, event.body.input, event.body.source)
    || row.receiptStatus !== "succeeded" || row.receiptOrderId !== event.orderId
    || row.receiptRequestHash !== hash(claimFundRequest(event, event.actorId, event.body.input))
    || !same(row.receiptResponse, stored(event))) throw broken();
  return event;
}

// 既有保险修订以保单为主键的一部分。普通修订只关联原案件，读取时还原同一事件合同。
// 逐损失分配、跨案原款余额和原号都从此处读取，避免分别消费同一份额。
const eventColumns = sql`"tenantId","workspaceId","orderId","caseId",revision,"caseRevision","actorId","operationId",
  "receiptKey","recordedAt","sourceKey","rootKey","previousHash",fingerprint,body`;
export const claimFundEvents = sql`(SELECT ${eventColumns},"insuranceId","claimRevision" FROM rental_claim_fund_link_events
  UNION ALL SELECT ${eventColumns},NULL::uuid AS "insuranceId",0 AS "claimRevision" FROM rental_case_fund_link_events)`;

async function rows(tx: Pick<Tx, "$queryRaw">, tenantId: string, where: Sql, limit: number) {
  const found = await tx.$queryRaw<Raw[]>(sql`SELECT e.*, r."orderId" AS "receiptOrderId", r."requestHash" AS "receiptRequestHash",
      r.status AS "receiptStatus", r.response AS "receiptResponse"
    FROM ${claimFundEvents} e LEFT JOIN rental_order_idempotency_records r
      ON r."tenantId"=e."tenantId" AND r."workspaceId"=e."workspaceId" AND r.action=${claimFundAction}
      AND r."idempotencyKey"=e."receiptKey"
    WHERE e."tenantId"=${tenantId} AND ${where}
    ORDER BY e."workspaceId",e."orderId",e."caseId",e."insuranceId",e.revision LIMIT ${limit + 1}`);
  if (found.length > limit) throw new ConflictException("原分款关联超过完整核对范围");
  return found.map(decode);
}

function selected(scope: ClaimFundScope) {
  return sql`e."workspaceId"=${scope.workspaceId} AND e."orderId"=${scope.orderId}
    AND e."caseId"=${scope.caseId} AND e."insuranceId" IS NOT DISTINCT FROM ${scope.insuranceId}::uuid`;
}

function restoreFundLedger(events: Event[]): ClaimFundLedger {
  const ledger: ClaimFundLedger = { revision: 0, fingerprint: null, events, current: new Map(),
    correctionRequired: false, conservationVersion: "" };
  for (const event of events) {
    if (event.revision !== ledger.revision + 1 || event.previousHash !== ledger.fingerprint) throw broken();
    ledger.current.set(event.sourceKey, event);
    ledger.revision = event.revision; ledger.fingerprint = event.fingerprint;
  }
  if (ledger.current.size > 400) throw new ConflictException("原分款交易超过单次完整读取范围");
  return ledger;
}

/** 更正模式仅返回已核官方原件及待更正标记。财务读取沿默认守恒校验，候选更正在原款锁内再次核对。 */
export async function readClaimFundLedger(tx: Tx, scope: ClaimFundScope,
  options: { allowCorrection?: boolean; rental?: RentCashOccupationReader } = {}): Promise<ClaimFundLedger> {
  const currentAccess = claimFundAccess(tx, scope), events = await rows(tx, scope.tenantId, selected(scope), 4000);
  const ledger = restoreFundLedger(events);
  const related = await rootEvents(tx, scope.tenantId, [...ledger.current.values()].map(event => event.rootKey));
  const rental = options.rental ? await options.rental(tx) : undefined;
  if (rental && (rental.tenantId !== scope.tenantId || rental.workspaceId !== scope.workspaceId || rental.orderId !== scope.orderId)) throw broken();
  if (rental && options.rental) ledger.rental = { read: options.rental, evidence: rental };
  const balance = conservation(related, rental);
  ledger.conservationVersion = balanceVersion(related, rental);
  ledger.correctionRequired = balance.gaps.size > 0;
  ledger.insuranceRoots = insuranceRootBases(related);
  if (ledger.correctionRequired && !options.allowCorrection) throw overdrawn();
  currentAccess();
  return ledger;
}

/** 保险核款专用。同案各账共用一次原件及跨案余额读取，普通案件读口不调用此方法。 */
export async function readCaseClaimFundLedgers(tx: Tx, scope: ClaimIdentity, insuranceIds: readonly string[] = [],
  rentalReader?: RentCashOccupationReader): Promise<Map<string | null, ClaimFundLedger>> {
  if (!z.string().uuid().safeParse(scope.insuranceId).success)
    throw new ForbiddenException("同案保障勾稽须有原保险核款读权");
  const currentAccess = claimFundAccess(tx, scope);
  const events = await rows(tx, scope.tenantId, sql`e."workspaceId"=${scope.workspaceId}
    AND e."orderId"=${scope.orderId} AND e."caseId"=${scope.caseId}`, 4000);
  const grouped = new Map<string | null, Event[]>([[null, []], [scope.insuranceId, []]]);
  for (const id of insuranceIds) {
    if (!z.string().uuid().safeParse(id).success) throw broken();
    grouped.set(id, []);
  }
  for (const event of events) {
    const group = grouped.get(event.insuranceId) ?? [];
    group.push(event);
    grouped.set(event.insuranceId, group);
  }
  if (grouped.size > 101) throw new ConflictException("同案保障分款超过完整核对范围");
  const ledgers = new Map([...grouped].map(([id, group]) => [id, restoreFundLedger(group)]));
  const related = await rootEvents(tx, scope.tenantId, events.map(event => event.rootKey));
  const rental = rentalReader ? await rentalReader(tx) : undefined;
  if (rental && (rental.tenantId !== scope.tenantId || rental.workspaceId !== scope.workspaceId || rental.orderId !== scope.orderId)) throw broken();
  for (const ledger of ledgers.values()) {
    const roots = new Set([...ledger.current.values()].map(event => event.rootKey));
    const original = related.filter(event => roots.has(event.rootKey));
    if (rental && rentalReader) ledger.rental = { read: rentalReader, evidence: rental };
    ledger.conservationVersion = balanceVersion(original, rental);
    ledger.correctionRequired = conservation(original, rental).gaps.size > 0;
    ledger.insuranceRoots = insuranceRootBases(original);
  }
  currentAccess();
  return ledgers;
}

export function claimFundLinks(scope: ClaimIdentity, ledger: ClaimFundLedger): InsuranceClaimFundLinks;
export function claimFundLinks(scope: CaseFundIdentity, ledger: ClaimFundLedger): InspectionClaimFundLinks;
export function claimFundLinks(scope: ClaimFundScope, ledger: ClaimFundLedger): InsuranceClaimFundLinks | InspectionClaimFundLinks {
  const current = [...ledger.current.values()].sort((a, b) => a.sourceKey.localeCompare(b.sourceKey));
  const schema = scope.insuranceId === null ? inspectionClaimFundLinks : insuranceClaimFundLinks;
  return schema.parse({ orderId: scope.orderId, caseId: scope.caseId,
    ...(scope.insuranceId !== null && { insuranceId: scope.insuranceId }),
    revision: ledger.revision, sourceVersion: hash([target(scope), ledger.fingerprint, ledger.conservationVersion]),
    links: current.map(event => ({ revision: event.revision, recordedAt: event.recordedAt, input: event.body.input })) });
}

const immutable = ({ reference: _, ...source }: ClaimFundSource) => source;

function balanceVersion(events: Event[], rental?: RentCashOccupation) {
  const originals = events.map(event => event.fingerprint);
  return rental ? hash([originals, rental.version]) : hash(originals);
}

// 沿已核的同源原件复用守恒判定，另一笔原款的修订不会改变本组依据。
function insuranceRootBases(events: Event[]): NonNullable<ClaimFundLedger["insuranceRoots"]> {
  const groups = new Map<string, Event[]>();
  for (const event of events) if (event.body.source.instrument === "insurance") {
    const group = groups.get(event.rootKey) ?? [];
    group.push(event); groups.set(event.rootKey, group);
  }
  return new Map([...groups].map(([root, group]) => [root, { version: balanceVersion(group),
    correctionRequired: conservation(group).gaps.size > 0,
    recordedAt: new Date(Math.max(...group.map(event => Date.parse(event.recordedAt)))).toISOString() }]));
}

function conservation(events: Event[], rental?: RentCashOccupation, rentalRoots?: ReadonlySet<string>) {
  const facts = new Map<string, ClaimFundSource>(), latest = new Map<string, Event>();
  const gaps = new Map<string, number>();
  const limit = (key: string[], amount: number, available: number) => {
    if (amount > available) gaps.set(JSON.stringify(key), sumMoney([amount, -available]));
  };
  for (const event of events) {
    const source = event.body.source, previous = facts.get(source.key);
    if (previous && !same(immutable(previous), immutable(source))) throw broken();
    facts.set(source.key, source);
    const key = JSON.stringify([scopeKey(event), source.key]), prior = latest.get(key);
    if (!prior || prior.revision < event.revision) latest.set(key, event);
  }
  const assigned = new Map<string, number>(), returns = new Map<string, number>();
  const consumed = new Map<string, Map<string, number>>();
  const returnedAssignments = new Map<string, number>(), netAllocations = new Map<string, number>();
  for (const source of facts.values()) if (source.original) {
    const original = facts.get(source.original.key);
    if (!original || original.original || !same(immutable(original), { ...source.original, original: null })) throw broken();
    const total = sumMoney([returns.get(original.key) ?? 0, source.amount]);
    limit(["returns", original.key], total, original.amount);
    returns.set(original.key, total);
  }
  for (const event of latest.values()) {
    const { source, input } = event.body;
    for (const allocation of input.allocations) {
      const key = JSON.stringify([scopeKey(event), event.rootKey, lossKey(allocation)]);
      netAllocations.set(key, sumMoney([netAllocations.get(key) ?? 0, source.original ? -allocation.amount : allocation.amount]));
    }
    const total = sumMoney([assigned.get(source.key) ?? 0, ...input.allocations.map(value => value.amount)]);
    limit(["assigned", source.key], total, source.amount);
    assigned.set(source.key, total);
    if (!source.original) continue;
    returnedAssignments.set(source.original.key, sumMoney([returnedAssignments.get(source.original.key) ?? 0,
      ...input.allocations.map(value => value.amount)]));
    const parentKey = JSON.stringify([scopeKey(event), source.original.key]), parent = latest.get(parentKey);
    if (!parent) {
      gaps.set(JSON.stringify(["parent_missing", parentKey, source.key]), 1);
      continue;
    }
    if (parent.body.source.identity !== source.original.identity || parent.body.source.currency !== source.currency
      || Date.parse(source.occurredAt) < Date.parse(parent.body.source.occurredAt)) throw broken();
    // 旧版接受过同毫秒的先后倒置。保留原收据和金额占用，禁止这份依据直接放行新分款。
    if (insuranceCompareTime(source.occurredAt, parent.body.source.occurredAt) < 0)
      gaps.set(JSON.stringify(["original_time_conflict", parentKey, source.key]), 1);
    const amounts = consumed.get(parentKey) ?? new Map<string, number>();
    const add = (key: string, amount: number, available: number) => {
      const next = sumMoney([amounts.get(key) ?? 0, amount]);
      limit(["consumed", parentKey, key], next, available);
      amounts.set(key, next);
    };
    const byLoss = new Map(parent.body.input.allocations.map(value => [lossKey(value), value.amount]));
    add("unrelated", input.unrelatedAmount, parent.body.input.unrelatedAmount);
    for (const allocation of input.allocations) add(lossKey(allocation), allocation.amount, byLoss.get(lossKey(allocation)) ?? 0);
    consumed.set(parentKey, amounts);
  }
  // 各案共用同一原款余额。退款中未归属损失的部分，也须占用可供其他保单分配的原款净额。
  for (const [originalKey, returned] of returns) {
    const occupied = sumMoney([assigned.get(originalKey) ?? 0, returned, -(returnedAssignments.get(originalKey) ?? 0)]);
    limit(["net_assigned", originalKey], occupied, facts.get(originalKey)!.amount);
  }
  if (rental) {
    const roots = rentalRoots ?? new Set([...facts.values()].filter(source => source.instrument === "rental").map(claimFundRoot));
    const evidence = new Map(rental.events.filter(row => row.instrument === "rental" && (facts.has(customerFundingFact(rental.orderId, row).key)
      || roots.has(hash(["customer_funding_event", rental.orderId, row.originalEventId ?? row.id]))))
      .map(row => [customerFundingFact(rental.orderId, row).key, row]));
    for (const source of facts.values()) if (source.instrument === "rental" && (assigned.get(source.key) ?? 0) > 0) {
      const original = evidence.get(source.key);
      if (!original || customerFundingFact(rental.orderId, original).identity !== source.identity
        || original.currency !== rental.currency || !original.receipt || original.gaps.length
        || original.accounting !== "original_recorded_funds" || rental.assigned === null)
        gaps.set(JSON.stringify(["rent_source_unverified", source.key]), 1);
    }
    const refunds = new Map<string, typeof rental.events>();
    for (const row of evidence.values()) {
      const key = customerFundingFact(rental.orderId, row).key;
      const rent = rental.assigned?.get(row.id) ?? 0, loss = assigned.get(key) ?? 0;
      const root = hash(["customer_funding_event", rental.orderId, row.originalEventId ?? row.id]);
      if ((!row.receipt || row.gaps.length || row.accounting !== "original_recorded_funds")
        && (loss > 0 || (assigned.get(root) ?? 0) > 0))
        gaps.set(JSON.stringify(["rent_source_unverified", root]), 1);
      limit(["rent_and_loss", key], sumMoney([rent, loss]), row.amount);
      if (row.action !== "refund") continue;
      if (!row.originalEventId) {
        if (rent > 0 || loss > 0) gaps.set(JSON.stringify(["rent_refund_original_unverified", key]), 1);
        continue;
      }
      const list = refunds.get(row.originalEventId) ?? [];
      list.push(row); refunds.set(row.originalEventId, list);
    }
    for (const row of evidence.values()) if (row.action === "initiate" || row.action === "append") {
      const key = customerFundingFact(rental.orderId, row).key, returned = refunds.get(row.id) ?? [];
      const rentReceived = rental.assigned?.get(row.id) ?? 0;
      const rentReturned = sumMoney(returned.map(refund => rental.assigned?.get(refund.id) ?? 0));
      const lossReturned = sumMoney(returned.map(refund => assigned.get(customerFundingFact(rental.orderId, refund).key) ?? 0));
      // 退款必须核原收款，其他收款的租金份额不能支持本笔退款。未分款退款仍占用原净额。
      limit(["rent_refunded", key], rentReturned, rentReceived);
      limit(["rent_and_loss_net", key], sumMoney([rentReceived, assigned.get(key) ?? 0,
        ...returned.map(refund => refund.amount), -rentReturned, -lossReturned]), row.amount);
    }
  }
  return { gaps, netAllocations };
}

/** 存量更正保留各损失和用途的原占用上限。可先释放自己的份额，再修正退款，未解除的超占继续待核。 */
function correctionReduces(ledger: ClaimFundLedger, source: ClaimFundSource, input: ClaimFundLink,
  before: ReturnType<typeof conservation>, after: ReturnType<typeof conservation>) {
  const previous = ledger.current.get(source.key);
  if (!ledger.correctionRequired || !previous || !before.gaps.size) return false;
  const assigned = new Map(previous.body.input.allocations.map(value => [lossKey(value), value.amount]));
  if (!source.original && input.allocations.some(value => value.amount > (assigned.get(lossKey(value)) ?? 0))) return false;
  if ([...after.gaps].some(([key, amount]) => amount > (before.gaps.get(key) ?? 0))) return false;
  // 退款可更正到原款已核的损失，只有净占用不增加且原份额缺口不恶化时才放行。
  if ([...after.netAllocations].some(([key, amount]) => Math.max(0, amount) > Math.max(0, before.netAllocations.get(key) ?? 0))) return false;
  const released = sumMoney(input.allocations.map(value => value.amount))
    < sumMoney(previous.body.input.allocations.map(value => value.amount));
  return released || [...before.gaps].some(([key, amount]) => (after.gaps.get(key) ?? 0) < amount);
}

/** 只读同源关联的原收据，不向调用者返回其他案件或空间的原件。过期来源仍占原份额，显式更正才能释放。 */
async function rootEvents(tx: Pick<Tx, "$queryRaw">, tenantId: string, roots: readonly string[]) {
  if (!roots.length) return [];
  return rows(tx, tenantId, sql`e."rootKey" IN
    (SELECT jsonb_array_elements_text(${JSON.stringify([...new Set(roots)])}::jsonb))`, 4000);
}

/** 原租金写入口已核订单及资产范围。本方法仅作内部互斥校验，不返回案件、保单或损失正文。 */
export async function assertClaimFundRentChange(tx: Pick<Tx, "$queryRaw" | "$executeRaw">, before: RentCashOccupation, after: RentCashOccupation) {
  const actor = getRentalHumanRequestIdentity(), binding = hash([actor, getRequestLocationIds()]);
  if (!tx || "$transaction" in tx || !actor?.userId || actor.isSaasAdmin
    || !["operator", "staff"].includes(actor.audience ?? "") || actor.tenantId !== before.tenantId
    || actor.workspaceId !== before.workspaceId || !actor.permissions?.some(code =>
      code === "*" || code === "rental-os:finance:reconcile" || code === RENTAL_REVENUE_CONFIRM)
    || !same([before.tenantId, before.workspaceId, before.orderId, before.currency, before.events],
      [after.tenantId, after.workspaceId, after.orderId, after.currency, after.events])
    || !after.assigned) throw broken();
  const roots = new Set(after.events.filter(row => row.instrument === "rental"
    && before.assigned?.get(row.id) !== after.assigned!.get(row.id))
    .map(row => hash(["customer_funding_event", after.orderId, row.originalEventId ?? row.id])));
  if (after.events.some(row => (after.assigned!.get(row.id) ?? 0) > (before.assigned?.get(row.id) ?? 0)
    && (!row.receipt || row.gaps.length || row.accounting !== "original_recorded_funds"))) throw overdrawn();
  for (const root of [...roots].sort()) await tx.$executeRaw(sql`INSERT INTO rental_claim_fund_link_roots ("tenantId","rootKey")
    VALUES (${before.tenantId},${root}) ON CONFLICT ("tenantId","rootKey") DO UPDATE SET "rootKey"=EXCLUDED."rootKey"`);
  const events = await rootEvents(tx, before.tenantId, [...roots]);
  const original = conservation(events, before, roots), candidate = conservation(events, after, roots);
  if (candidate.gaps.size) {
    const increased = [...after.assigned].some(([id, amount]) => amount > (before.assigned?.get(id) ?? 0));
    const worsened = [...candidate.gaps].some(([key, amount]) => amount > (original.gaps.get(key) ?? 0));
    if (increased || worsened || !original.gaps.size) throw overdrawn();
  }
  if (binding !== hash([getRentalHumanRequestIdentity(), getRequestLocationIds()])) throw new ForbiddenException("原资金归属期间身份变化");
}

export async function readInsuranceClaimFundLinks(tx: Tx, scope: ClaimIdentity): Promise<InsuranceClaimFundLinks> {
  const current = claimFundAccess(tx, scope), ledger = await readClaimFundLedger(tx, scope);
  current();
  return claimFundLinks(scope, ledger);
}

export function appendClaimFundLink(tx: Tx, scope: ClaimIdentity, actorId: string, ledger: ClaimFundLedger,
  caseRevision: number, claimRevision: number, input: ClaimFundLink, source: ClaimFundSource): Promise<ClaimFundStored>;
export function appendClaimFundLink(tx: Tx, scope: CaseFundIdentity, actorId: string, ledger: ClaimFundLedger,
  caseRevision: number, claimRevision: number, input: ClaimFundLink, source: ClaimFundSource): Promise<CaseFundStored>;
export async function appendClaimFundLink(tx: Tx, scope: ClaimFundScope, actorId: string, ledger: ClaimFundLedger,
  caseRevision: number, claimRevision: number, input: ClaimFundLink, source: ClaimFundSource): Promise<FundStored> {
  const current = claimFundAccess(tx, scope), rootKey = claimFundRoot(source);
  if (input.expectedRevision !== ledger.revision || actorId !== getRentalHumanRequestIdentity()?.userId) throw broken();
  const previous = ledger.current.get(source.key);
  if (previous && !same(immutable(previous.body.source), immutable(source))) throw broken();
  if (ledger.events.length >= 4000 || !ledger.current.has(source.key) && ledger.current.size >= 400)
    throw new ConflictException("原分款关联已达完整核对范围，请先核对原账");
  // 只锁原款标识，不锁他案订单。冲突行也写一次 MVCC 版本，使旧 Serializable 快照必须重读原号。
  await tx.$executeRaw(sql`INSERT INTO rental_claim_fund_link_roots ("tenantId","rootKey") VALUES (${scope.tenantId},${rootKey})
    ON CONFLICT ("tenantId","rootKey") DO UPDATE SET "rootKey"=EXCLUDED."rootKey"`);
  const event: Event = { ...target(scope), actorId, caseRevision, claimRevision, revision: ledger.revision + 1,
    operationId: input.operationId, receiptKey: claimFundOperationKey(actorId, input.operationId), recordedAt: new Date().toISOString(),
    sourceKey: source.key, rootKey, previousHash: ledger.fingerprint, fingerprint: "", body: { input, source } };
  event.fingerprint = digest(event);
  eventSchema.parse(event);
  if (scope.insuranceId === null && (claimRevision !== 0 || input.reference.kind !== "customer_funding_event")) throw broken();
  if (!matchesFundSource(scope, input, source)) throw broken();
  const priorRoots = new Set([...ledger.current.values()].map(value => value.rootKey));
  const originalEvents = await rootEvents(tx, scope.tenantId, [...priorRoots, rootKey]);
  if (originalEvents.length >= 4000) throw new ConflictException("同源分款关联已达完整核对范围，请先核对原账");
  const rental = ledger.rental ? await ledger.rental.read(tx) : undefined;
  if (rental && (rental.tenantId !== scope.tenantId || rental.workspaceId !== scope.workspaceId || rental.orderId !== scope.orderId)) throw broken();
  if (source.instrument === "rental" && !rental && (input.allocations.length || previous?.body.input.allocations.length))
    throw new ConflictException("原租金占用尚未核对，不能分配该笔实收");
  if (balanceVersion(originalEvents.filter(value => priorRoots.has(value.rootKey)), rental) !== ledger.conservationVersion)
    throw new ConflictException("原款关联依据已变化，请读取当前原件后沿原号核对");
  const related = originalEvents.filter(value => value.rootKey === rootKey);
  const existing = conservation(related, rental);
  const remaining = conservation([...related, event], rental);
  if ((existing.gaps.size || remaining.gaps.size)
    && !correctionReduces(ledger, source, input, existing, remaining)) throw overdrawn();
  const values = sql`${event.tenantId},${event.workspaceId},${event.orderId},${event.caseId},${event.revision},
    ${event.caseRevision},${event.actorId},${event.operationId},${event.receiptKey},${new Date(event.recordedAt)},
    ${event.sourceKey},${event.rootKey},${event.previousHash},${event.fingerprint},${JSON.stringify(event.body)}::jsonb`;
  const changed = await tx.$executeRaw(event.insuranceId === null
    ? sql`INSERT INTO rental_case_fund_link_events (${eventColumns}) VALUES (${values}) ON CONFLICT DO NOTHING`
    : sql`INSERT INTO rental_claim_fund_link_events (${eventColumns},"insuranceId","claimRevision")
        VALUES (${values},${event.insuranceId}::uuid,${event.claimRevision}) ON CONFLICT DO NOTHING`);
  if (changed !== 1) throw new ConflictException("原分款修订或操作号已被使用，请核对原号");
  current();
  return stored(event);
}

export function rejectedClaimFundLink(scope: ClaimIdentity, actorId: string, input: ClaimFundLink, message: string): ClaimFundStored;
export function rejectedClaimFundLink(scope: CaseFundIdentity, actorId: string, input: ClaimFundLink, message: string): CaseFundStored;
export function rejectedClaimFundLink(scope: ClaimFundScope, actorId: string, input: ClaimFundLink, message: string): FundStored {
  const receipt = { orderId: scope.orderId, caseId: scope.caseId,
    ...(scope.insuranceId !== null && { insuranceId: scope.insuranceId }),
    operationId: input.operationId, status: "rejected" as const, expectedRevision: input.expectedRevision, message };
  return { receipt, rejectionFingerprint: hash([target(scope), actorId, receipt, hash(claimFundRequest(scope, actorId, input))]) };
}

type SavedReceipt = { orderId: string | null; response: unknown; requestHash: string; status?: string };
export function readClaimFundOriginal(tx: Tx, scope: ClaimIdentity, actorId: string, operationId: string, saved: SavedReceipt): Promise<InsuranceClaimFundReceipt>;
export function readClaimFundOriginal(tx: Tx, scope: CaseFundIdentity, actorId: string, operationId: string, saved: SavedReceipt): Promise<InspectionClaimFundReceipt>;
export async function readClaimFundOriginal(tx: Tx, scope: ClaimFundScope, actorId: string, operationId: string,
  saved: SavedReceipt): Promise<InsuranceClaimFundReceipt | InspectionClaimFundReceipt> {
  const schema = scope.insuranceId === null ? inspectionClaimFundReceipt : claimFundLinkReceipt;
  const current = claimFundAccess(tx, scope), value = z.object({ receipt: schema,
    fingerprint: insuranceHash.optional(), rejectionFingerprint: insuranceHash.optional() }).strict().safeParse(saved.response).data;
  if (!value || saved.status !== "succeeded" || saved.orderId !== scope.orderId || actorId !== getRentalHumanRequestIdentity()?.userId
    || value.receipt.orderId !== scope.orderId || value.receipt.caseId !== scope.caseId
    || ("insuranceId" in value.receipt ? value.receipt.insuranceId : null) !== scope.insuranceId
    || value.receipt.operationId !== operationId) throw broken();
  if (value.receipt.status === "rejected") {
    if (value.fingerprint || value.rejectionFingerprint !== hash([target(scope), actorId, value.receipt, saved.requestHash])) throw broken();
  } else {
    const originals = await rows(tx, scope.tenantId,
      sql`${selected(scope)} AND e."actorId"=${actorId} AND e."operationId"=${operationId}`, 1);
    if (originals.length !== 1 || !same(stored(originals[0]), value)) throw broken();
  }
  current();
  return value.receipt;
}
