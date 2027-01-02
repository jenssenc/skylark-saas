/** 协议主档为最新投影，修订与原操作收据同事务提交。占用索引只定位实物，不形成库存账。 */
import { ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { getRequestIdentity, getRequestLocationIds, type RequestIdentity } from "@rental-os/platform-server/request-identity";
import { isDeepStrictEqual } from "node:util";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import { requestFingerprint } from "./postgres-idempotency";
import { sumMoney } from "./money";
import { partnerPaymentPosition, paymentState } from "./partner-payments";
import { partnerLineAmounts, partnerSourceAmounts, type ConfirmedPartnerAmounts } from "./partner-settlement-amounts";
import { partnerClaimLineValid } from "./partner-claim-reference";
import { partnerCommand, partnerTermsSchema, PARTNER_WRITE_CODES, PARTNER_VIEW, PARTNER_MANAGE, PARTNER_ACCOUNT,
  PARTNER_PAY, PARTNER_SETTLE, PARTNER_RECEIVE, type PartnerAction, type PartnerAgreement, type PartnerAgreementSummary,
  type PartnerTerms, type PartnerCommand, type PartnerOperation, type PartnerAccount, type PartnerSettlement } from "./partner-assets";

export type PartnerTx = Pick<RentalCoreFactTransaction, "$queryRaw" | "$executeRaw">;
export interface PartnerScope { tenantId: string; workspaceId: string }
/** 允许拆分的对账单随原件冻结各接收的来源版本。旧单只有整单依据，继续完整比对。 */
type StoredSettlement = PartnerSettlement & { receiptVersions?: Record<string, string> };
export interface PartnerRecord extends Omit<PartnerAgreement,
  "terms" | "settlements" | "accounts" | "history" | "conflicts" | "versions" | "handovers" | "terminatedAt" | "ownershipChanges"> {
  createdBy: string; activatedAt: string | null; terms: PartnerTerms; accounts: PartnerAccount[]; settlements: StoredSettlement[];
}
export type PartnerActor = ReturnType<typeof partnerActor>;
export type PartnerSuccess = Extract<PartnerOperation, {status: "committed"}>;
export const partnerNamespace = "partner_agreement.command";
export const invalidPartner = () => new ServiceUnavailableException("合作协议、来源修订与原办理收据不一致");
export const partnerConflict = () => new ConflictException("协议修订或供给依据已变化，请重读原件");
export function partnerReturnLocation(terms: PartnerTerms, id: string) {
  return id === terms.locationId || terms.returnLocationIds.includes(id);
}

/** 预先通知只截短授权窗口。历史重放时使用办理当时已登记的通知。 */
export function partnerGrantEnd(endAt: string, recalledAt?: string | null, receiptRecall?: string | null) {
  return Math.min(Date.parse(endAt), Date.parse(recalledAt ?? endAt), Date.parse(receiptRecall ?? endAt));
}

export function partnerActor(tenantId: string, action?: PartnerAction) {
  const identity = structuredClone(getRequestIdentity()) as Partial<RequestIdentity> | undefined;
  const locations = structuredClone(getRequestLocationIds());
  const locationScope = identity?.locationScope ?? (identity?.staffApi ? identity.staffLocationScope : undefined);
  const has = (code: string) => !!identity?.permissions?.some(item => item === "*" || item === code);
  const operator = identity?.audience === "operator" && !identity.staffApi;
  const financial = operator && (has("rental-os:finance:view") || has("rental-os:finance:reconcile"));
  const seeSettlement = financial && (has(PARTNER_SETTLE) || has(PARTNER_PAY));
  const seeAccount = financial && has(PARTNER_ACCOUNT);
  const permission = action && PARTNER_WRITE_CODES[action];
  const needsCatalog = action === "draft" || action === "activate" || action === "extend" || action === "receive" || action === "inspect";
  if (!identity?.userId || identity.isSaasAdmin || identity.tenantId !== tenantId || !identity.workspaceId
    || !["operator", "staff"].includes(identity.audience ?? "") || !identity.dataScope || !locationScope
    || identity.dataScope === "organization" && locationScope.mode !== "selected"
    || locationScope.mode !== "all" && !locations?.length || !has(PARTNER_VIEW)
    || permission && (!has(permission) || !operator && permission !== PARTNER_RECEIVE)
    || needsCatalog && !has("rental-core:catalog:view") && !has("rental-core:catalog:manage")
    || permission === PARTNER_RECEIVE && !has("rental-core:asset:manage")
    || permission === PARTNER_SETTLE && (!seeSettlement || !has("rental-os:finance:reconcile"))
    || permission === PARTNER_ACCOUNT && (!seeAccount || !has("rental-os:finance:manage"))
    || permission === PARTNER_PAY && (!seeAccount || !seeSettlement || !has("rental-os:finance:reconcile")))
    throw new ForbiddenException("缺少合作供给或相应原业务授权");
  const { userId, workspaceId, audience } = identity;
  const own = identity.dataScope === "own";
  const current = () => {
    if (!isDeepStrictEqual(identity, getRequestIdentity()) || !isDeepStrictEqual(locations, getRequestLocationIds()))
      throw new ForbiddenException("合作办理期间当前身份或地点范围已变化");
  };
  const covers = (ids: readonly string[]) => !locations || ids.every(id => locations.includes(id));
  const visible = (terms: PartnerTerms, creator: string) => {
    if (own && userId !== creator || !covers([terms.locationId, ...terms.returnLocationIds]))
      throw new NotFoundException("合作协议不在当前范围");
  };
  return { tenantId, workspaceId, userId, audience, locations, own, has, current, visible, covers, seeSettlement, seeAccount,
    canManage: operator && has(PARTNER_MANAGE), seeTerms: seeSettlement || operator && has(PARTNER_MANAGE) };
}

export function partnerOperationKey(actor: PartnerActor, operationId: string) {
  return requestFingerprint([actor.workspaceId, actor.audience, actor.userId, operationId]);
}
export function partnerIntent(actor: PartnerActor, id: string, input: PartnerCommand) {
  const { tenantId, workspaceId, audience, userId } = actor;
  return { tenantId, workspaceId, audience, userId, id, input };
}
export function partnerSummary(record: PartnerRecord): PartnerAgreementSummary {
  const { id, revision, status, agreementNo, operatorId, partnerName, ownerName, locationId, itemGroupId, startAt, endAt,
    plannedQuantity, receivedQuantity, returnedQuantity, recalledAt } = record;
  return { id, revision, status, agreementNo, operatorId, partnerName, ownerName, locationId, itemGroupId, startAt, endAt,
    plannedQuantity, receivedQuantity, returnedQuantity, recalledAt };
}

export interface AgreementRow extends PartnerScope {
  id: string; operatorId: string; agreementNo: string; locationId: string; itemGroupId: string; createdBy: string;
  revision: number; status: string; endsAt: Date; body: PartnerRecord; fingerprint: string;
}
function digest({ tenantId, workspaceId }: PartnerScope, body: PartnerRecord) {
  return requestFingerprint({ tenantId, workspaceId, body });
}
export function decodePartner(scope: PartnerScope, row: AgreementRow) {
  const record = row.body;
  if (row.tenantId !== scope.tenantId || row.workspaceId !== scope.workspaceId || !record || row.fingerprint !== digest(scope, record)
    || row.id !== record.id || row.revision !== record.revision || row.status !== record.status || row.createdBy !== record.createdBy
    || row.operatorId !== record.operatorId || row.agreementNo !== record.agreementNo || row.locationId !== record.locationId
    || row.itemGroupId !== record.itemGroupId || row.endsAt.getTime() !== Date.parse(record.endAt)
    || !partnerTermsSchema.safeParse(record.terms).success || record.terms.operatorId !== record.operatorId
    || record.terms.agreementNo !== record.agreementNo || record.terms.locationId !== record.locationId
    || record.terms.itemGroupId !== record.itemGroupId || record.terms.ownerName !== record.ownerName
    || record.terms.startAt !== record.startAt || record.terms.endAt !== record.endAt || record.plannedQuantity !== record.terms.plannedQuantity
    || record.receivedQuantity !== record.receipts.reduce((sum, row) => sum + row.quantity, 0)
    || record.returnedQuantity !== record.receipts.flatMap(row => row.returns).reduce((sum, row) => sum + row.quantity, 0)
    || record.receipts.some(receipt => receipt.quantity !== receipt.receiptReferences.reduce((n, ref) => n + ref.quantity, 0)
      || receipt.quantity < receipt.returns.reduce((n, item) => n + item.quantity, 0))) throw invalidPartner();
  return record;
}
export async function readPartner(tx: PartnerTx, actor: PartnerActor, id: string, lock: boolean) {
  const [row] = await tx.$queryRaw<AgreementRow[]>(sql`SELECT * FROM rental_partner_agreements
    WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND id=${id} ${lock ? sql`FOR UPDATE` : sql``}`);
  if (!row) return null;
  const record = decodePartner(actor, row);
  actor.visible(record.terms, record.createdBy);
  return record;
}

type StoredEvent = { id: string; agreementId: string; revision: number; actorId: string; action: PartnerAction; recordedAt: Date;
  operationKey: string; requestHash: string; fingerprint: string; body: { input: PartnerCommand; audience: string };
  targetId: string | null; kind: string | null;
  paymentLine: string | null; exitId: string | null; response: PartnerOperation | null; receiptHash: string | null };
export async function partnerHistory(tx: PartnerTx, actor: PartnerActor, record: PartnerRecord) {
  return (await partnerHistories(tx, actor, [record])).get(record.id)!;
}

/** 经营批读与协议详情共用原事件、接收索引和正式收据核验。 */
export async function partnerHistories(tx: PartnerTx, actor: PartnerActor, records: PartnerRecord[]) {
  const grouped = await readEvents(tx, actor, records, false);
  const result = new Map<string, ReturnType<typeof verifiedHistory> & { confirmed: Map<string, ConfirmedPartnerAmounts> }>();
  for (const record of records) {
    const events = grouped.get(record.id)!;
    if (events.length !== record.revision || events.at(-1)?.fingerprint !== digest(actor, record)) throw invalidPartner();
    const history = verifiedHistory(actor, record, events, actor);
    const confirmed = verifyPartnerFinance(record, events);
    result.set(record.id, { ...history, confirmed });
  }
  actor.current();
  return result;
}

/** 出租与处置只核实物授权所需修订。按原接收号返回连续授权区间，不向调用端投影账户、金额或双方凭证。 */
export async function partnerGrantWindows(tx: Pick<PartnerTx, "$queryRaw">, scope: PartnerScope, records: PartnerRecord[]) {
  const events = await readEvents(tx, scope, records, true);
  const result = new Map<string, { start: number; end: number }>();
  for (const record of records) {
    const { authorizedFrom, accepted } = verifiedHistory(scope, record, events.get(record.id)!);
    if (record.status !== "active") continue;
    for (const receipt of record.receipts) {
      const acceptedAt = accepted.get(receipt.id);
      if (acceptedAt !== undefined) result.set(receipt.id, { start: Math.max(authorizedFrom, acceptedAt),
        end: partnerGrantEnd(record.endAt, record.recalledAt, receipt.recalledAt) });
    }
  }
  return result;
}

async function readEvents(tx: Pick<PartnerTx, "$queryRaw">, { tenantId, workspaceId }: PartnerScope,
  records: PartnerRecord[], grantsOnly: boolean) {
  const grouped = new Map<string, StoredEvent[]>(records.map(record => [record.id, []]));
  if (!records.length) return grouped;
  if (grouped.size !== records.length) throw invalidPartner();
  const events = await tx.$queryRaw<StoredEvent[]>(sql`SELECT e.*, i.response, i."requestHash" AS "receiptHash", r."targetId", r.kind
    FROM rental_partner_events e LEFT JOIN rental_order_idempotency_records i ON i."tenantId"=e."tenantId"
      AND i."workspaceId"=e."workspaceId" AND i.action=${partnerNamespace} AND i."idempotencyKey"=e."operationKey"
      AND i.status='succeeded' AND i."orderId" IS NULL
    LEFT JOIN rental_partner_receipts r ON r."tenantId"=e."tenantId" AND r."workspaceId"=e."workspaceId" AND r."receiptId"=e.id
      AND r."agreementId"=e."agreementId" AND r.revision=e.revision
    WHERE e."tenantId"=${tenantId} AND e."workspaceId"=${workspaceId}
      AND e."agreementId" IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify([...grouped.keys()])} AS JSONB)))
      ${grantsOnly ? sql`AND e.action IN ('draft','activate','extend','receive','inspect','recall','return','terminate')` : sql``}
    ORDER BY e."agreementId", e.revision`);
  for (const event of events) grouped.get(event.agreementId)!.push(event);
  return grouped;
}

function verifiedHistory({ tenantId, workspaceId }: PartnerScope, record: PartnerRecord, events: StoredEvent[], actor?: PartnerActor) {
  if (events[0]?.action !== "draft" || events[0].revision !== 1 || events[0].actorId !== record.createdBy) throw invalidPartner();
  const receipts = new Map(record.receipts.map(row => [row.id, row]));
  const received = new Set<string>(), accepted = new Map<string, number>(), recalls = new Map<string | null, string>();
  const returns = new Map(record.receipts.flatMap(receipt => receipt.returns.map(item => [item.exitId, { receipt, item }] as const)));
  let authorizedFrom = Date.parse(record.startAt);
  let terms: PartnerTerms | undefined, termsRevision = 0;
  let activatedAt: string | null = null, terminatedAt: string | null = null;
  const versions: PartnerAgreement["versions"] = [];
  const timeline = events.map((row, index) => {
    const { input, audience } = row.body;
    const { action, revision, actorId, response } = row;
    const recordedAt = row.recordedAt.toISOString();
    if ((actor && revision !== index + 1) || revision > record.revision || !partnerCommand.safeParse(input).success || action !== input.action
      || input.expectedRevision !== revision - 1 || row.receiptHash !== row.requestHash || index > 0 && row.recordedAt < events[index - 1].recordedAt
      || (row.targetId !== null) !== (input.action === "receive")
      || row.operationKey !== requestFingerprint([workspaceId, audience, actorId, input.operationId])
      || row.requestHash !== requestFingerprint({ tenantId, workspaceId, audience, userId: actorId, id: record.id, input })
      || row.paymentLine !== ("reference" in input ? input.reference : null) || row.exitId !== ("exitId" in input ? input.exitId : null)
      || !isDeepStrictEqual(response, { status: "committed", operationId: input.operationId, id: record.id,
        action, revision, eventId: row.id, recordedAt })) throw invalidPartner();
    if (input.action === "draft") {
      if (activatedAt || terminatedAt || revision !== index + 1) throw invalidPartner();
      terms = input.terms;
      termsRevision = revision;
    } else if (input.action === "activate" || input.action === "extend") {
      if (!terms || terminatedAt || (input.action === "activate") === !!activatedAt) throw invalidPartner();
      if (input.action === "activate") {
        if (revision !== termsRevision + 1 || row.recordedAt.getTime() >= Date.parse(terms.endAt)) throw invalidPartner();
        activatedAt = recordedAt;
        authorizedFrom = Math.max(authorizedFrom, row.recordedAt.getTime());
      } else {
        if (recalls.has(null) || Date.parse(input.endAt) <= Math.max(Date.parse(terms.endAt), row.recordedAt.getTime())
          || Date.parse(input.qualifiedUntil) < Date.parse(input.endAt)) throw invalidPartner();
        // 原期限内续签保持连续。到期后补签从新确认时点起算，不能倒填空档。
        if (row.recordedAt.getTime() > Date.parse(terms.endAt)) authorizedFrom = row.recordedAt.getTime();
        terms = { ...terms, endAt: input.endAt, qualification: input.qualification, qualifiedUntil: input.qualifiedUntil };
      }
      termsRevision = revision;
      actor?.visible(terms, record.createdBy);
      if (actor?.seeTerms) versions.push({ revision, action: input.action, recordedAt, terms,
        counterpartyConfirmation: input.counterpartyConfirmation, evidenceReference: input.evidenceReference });
    } else if (input.action === "terminate") {
      if (terminatedAt) throw invalidPartner();
      terminatedAt = input.effectiveAt;
    } else if (input.action === "receive") {
      const receipt = receipts.get(row.id);
      if (!receipt || !terms || !activatedAt || terminatedAt
        || row.recordedAt.getTime() >= partnerGrantEnd(terms.endAt, recalls.get(null))
        || receipt.recordedAt !== recordedAt || input.target.kind !== row.kind || input.target.id !== row.targetId
        || Date.parse(input.receivedAt) > row.recordedAt.getTime()
        || !isDeepStrictEqual(input.target, receipt.target) || input.quantity !== receipt.quantity
        || Date.parse(input.receivedAt) !== Date.parse(receipt.receivedAt) || input.replacesReceiptId !== receipt.replacesReceiptId
        || !isDeepStrictEqual(input.replacesAgreement, receipt.replacesAgreement)
        || input.replacesAgreement && (!input.replacesReceiptId || input.replacesAgreement.id === record.id)
        || !isDeepStrictEqual([...input.claimIds].sort(), receipt.receiptReferences.map(ref => ref.claimId).sort())) throw invalidPartner();
      received.add(row.id);
      if (input.condition === "accepted") {
        if (receipt.acceptedAt !== recordedAt) throw invalidPartner();
        accepted.set(row.id, row.recordedAt.getTime());
      }
    } else if (input.action === "inspect") {
      const receipt = receipts.get(input.receiptId);
      if (!receipt || !terms || !received.has(receipt.id) || accepted.has(receipt.id) || terminatedAt
        || row.recordedAt.getTime() >= partnerGrantEnd(terms.endAt, recalls.get(null), recalls.get(receipt.id))
        || Date.parse(input.inspectedAt) > row.recordedAt.getTime()
        || Date.parse(input.inspectedAt) < Date.parse(receipt.receivedAt) || receipt.acceptedAt !== new Date(input.inspectedAt).toISOString())
        throw invalidPartner();
      accepted.set(receipt.id, row.recordedAt.getTime());
    } else if (input.action === "recall") {
      const prior = recalls.get(input.receiptId);
      if (!activatedAt || terminatedAt || !terms || input.receiptId && !received.has(input.receiptId)
        || Date.parse(input.notifiedAt) > row.recordedAt.getTime() || Date.parse(input.effectiveAt) < Date.parse(input.notifiedAt)
        || Date.parse(input.effectiveAt) >= Date.parse(prior ?? terms.endAt)) throw invalidPartner();
      recalls.set(input.receiptId, new Date(input.effectiveAt).toISOString());
    } else if (input.action === "reenter") {
      const receipt = receipts.get(input.receiptId);
      if (!activatedAt || terminatedAt || !receipt || receipt.target.kind !== "asset" || returns.has(input.returnExitId)
        || !receipt.returns.some(item => item.exitId === input.returnExitId && item.exitRevision === input.exitRevision)) throw invalidPartner();
    } else if (input.action === "return") {
      const original = returns.get(input.exitId);
      if (!original || original.receipt.id !== input.receiptId || !received.has(input.receiptId) || terminatedAt) throw invalidPartner();
      const { item, receipt } = original;
      if (item.quantity !== input.quantity || item.exitRevision !== input.exitRevision || item.condition !== input.condition
        || !partnerReturnLocation(record.terms, item.locationId) || item.evidenceReference !== input.evidenceReference
        || !isDeepStrictEqual(item.attachmentReferences, input.attachmentReferences)
        || !(Date.parse(receipt.receivedAt) <= Date.parse(item.handedOverAt) && Date.parse(item.handedOverAt) <= row.recordedAt.getTime()))
        throw invalidPartner();
      returns.delete(input.exitId);
    }
    return { revision, action, recordedAt, recordedBy: actorId, reason: input.reason, evidenceReference: input.evidenceReference,
      eventId: row.id, operationId: input.operationId, input };
  });
  if (received.size !== record.receipts.length || returns.size || (recalls.get(null) ?? null) !== record.recalledAt
    || record.receipts.some(receipt => receipt.recalledAt !== (recalls.get(receipt.id) ?? null)
      || (receipt.acceptedAt !== null) !== accepted.has(receipt.id))
    || termsRevision !== record.termsRevision || !isDeepStrictEqual(terms, record.terms)
    || activatedAt !== record.activatedAt || record.status !== (terminatedAt ? "terminated" : activatedAt ? "active" : "draft"))
    throw invalidPartner();
  return { timeline, versions, terminatedAt, authorizedFrom, accepted };
}

/** 对账单可以先后跨月提交，计提须沿实际确认顺序。旧单保留原应付，只有已确认份额进入下一次累计。 */
function applyConfirmedAmounts(fee: PartnerTerms["fee"], bill: PartnerSettlement, revision: number,
  balances: Map<string, ConfirmedPartnerAmounts>) {
  for (const line of bill.lines) {
    if (!line.confirmed) continue;
    const totals = partnerSourceAmounts(fee, line.sources);
    if (!totals || totals.base !== line.base || totals.deductions !== line.deductions) throw invalidPartner();
    const balance: ConfirmedPartnerAmounts = balances.get(line.receiptId) ?? { byMonth: new Map(), basis: 0 };
    // 归属撤销只释放同一接收、同一月曾经确认的分配。以后再调整时原撤销标记原样保留。
    if (line.sources.some(source => source.rent?.withdrawal)) {
      const prior = new Map(balance.byMonth.get(bill.month)?.sources.map(row => [JSON.stringify([row.kind, row.sourceId, row.key]), row]));
      for (const row of line.sources) {
        if (!row.rent?.withdrawal) continue;
        const previous = prior.get(JSON.stringify([row.kind, row.sourceId, row.key]));
        const { withdrawal, ...rent } = row.rent;
        if (!previous || !bill.confirmedAt || !(Date.parse(row.recordedAt) <= Date.parse(bill.confirmedAt))
          || !isDeepStrictEqual(previous, previous.rent?.withdrawal ? row : { ...row, rent,
            amount: withdrawal.originalAmount, recordedAt: withdrawal.originalRecordedAt })) throw invalidPartner();
      }
    }
    const amounts = partnerLineAmounts(fee, balance, bill.month, line.base, line.deductions);
    if (amounts.difference === null || line.previouslyConfirmed !== amounts.previouslyConfirmed
      || line.difference === null || line.payable !== sumMoney([line.previouslyConfirmed, line.difference])
      || line.share && (!isDeepStrictEqual(amounts.share, line.share) || line.difference !== amounts.difference)
      || fee.mode === "fixed" && line.difference !== amounts.difference) throw invalidPartner();
    balance.basis = amounts.share?.basisAfter ?? 0;
    const firstConfirmedRevision = balance.byMonth.get(bill.month)?.firstConfirmedRevision ?? revision;
    balance.byMonth.set(bill.month, { ...line, firstConfirmedRevision });
    balances.set(line.receiptId, balance);
  }
}

/** 按修订还原提交、分行冻结和确认时的账户。现有账户与当前争议状态不能倒推历史。 */
function settlementEvidence(record: PartnerRecord, events: StoredEvent[]) {
  const confirmations = new Map<string, StoredEvent>();
  const balances = new Map<string, ConfirmedPartnerAmounts>();
  const submitted = new Set<string>();
  const frozen = new Map<string, PartnerAccount>();
  const disputed = new Set<string>();
  const receipts = new Map(record.receipts.map(receipt => [receipt.id, receipt]));
  const received = new Set<string>();
  const bills = new Map<string, PartnerSettlement>();
  const lines = new Map<string, { settlementId: string; receiptId: string }>();
  const payments = new Map<string, PartnerSettlement["payments"][number]>();
  for (const bill of record.settlements) {
    if (new Set(bill.lines.map(line => line.receiptId)).size !== bill.lines.length) throw invalidPartner();
    for (const line of bill.lines) {
      if (lines.has(line.id)) throw invalidPartner();
      lines.set(line.id, { settlementId: bill.id, receiptId: line.receiptId });
    }
    for (const payment of bill.payments) payments.set(payment.id, payment);
  }
  let accountCount = 0, paymentCount = 0, billCount = 0;
  let account: PartnerAccount | undefined;
  for (const event of events) {
    const { input } = event.body;
    if (input.action === "receive") received.add(event.id);
    if (input.action === "account") {
      account = record.accounts[accountCount++];
      if (!account || account.revision !== event.revision || account.accountReference !== input.accountReference
        || account.accountLastFour !== input.accountLastFour || account.beneficiary !== input.beneficiary
        || Date.parse(input.verifiedAt) > event.recordedAt.getTime()
        || account.verifiedAt !== input.verifiedAt || account.evidenceReference !== input.evidenceReference) throw invalidPartner();
    }
    if (input.action === "reconcile") {
      const bill = record.settlements[billCount++];
      if (bill?.id !== event.id || bills.has(event.id)) throw invalidPartner();
      // 还原开单当时的冻结范围，后续解除争议不能改写本次拆分凭据。
      const held = new Set([...disputed].filter(id => bills.get(lines.get(id)!.settlementId)?.month === bill.month));
      const deferred = new Set<string>();
      for (const ref of bill.deferredLines ?? []) {
        const original = lines.get(ref.lineId);
        if (!record.terms.splitDisputed || !held.delete(ref.lineId) || !confirmations.has(ref.settlementId)
          || original?.settlementId !== ref.settlementId || original.receiptId !== ref.receiptId) throw invalidPartner();
        deferred.add(ref.receiptId);
      }
      if (held.size) throw invalidPartner();
      // 逐接收复核原对账范围。后到的新接收不参与旧单，分行争议不能换成同型号的另一件。
      for (const line of bill.lines) {
        const receipt = receipts.get(line.receiptId);
        if (!receipt || !received.has(receipt.id) || deferred.has(receipt.id) || line.quantity !== receipt.quantity
          || !isDeepStrictEqual(line.target, receipt.target)) throw invalidPartner();
      }
      const versions = bill.receiptVersions;
      if (versions !== undefined && (!record.terms.splitDisputed || !versions || Object.keys(versions).length !== received.size - deferred.size
        || Object.entries(versions).some(([id, version]) => !received.has(id) || deferred.has(id) || !/^[a-f0-9]{64}$/u.test(version))))
        throw invalidPartner();
      bills.set(event.id, bill);
    }
    if (!("settlementId" in input)) continue;
    const bill = bills.get(input.settlementId);
    if (!bill) throw invalidPartner();
    if (input.action === "submit") {
      if (submitted.has(bill.id)) throw invalidPartner();
      submitted.add(bill.id);
    }
    if (input.action === "dispute" || input.action === "resolve") {
      if (lines.get(input.lineId)?.settlementId !== bill.id || disputed.has(input.lineId) === (input.action === "dispute")) throw invalidPartner();
      if (input.action === "resolve" && input.claimReferences?.length
        && !partnerClaimLineValid(bill.lines.find(line => line.id === input.lineId)!, input.claimReferences)) throw invalidPartner();
      if (input.action === "dispute") disputed.add(input.lineId);
      else disputed.delete(input.lineId);
    }
    if (input.action === "confirm") {
      if (!submitted.has(bill.id) || confirmations.has(bill.id) || bill.lines.some(line => line.confirmed === disputed.has(line.id)
        || !line.confirmed && !record.terms.splitDisputed)) throw invalidPartner();
      applyConfirmedAmounts(record.terms.fee, bill, event.revision, balances);
      confirmations.set(bill.id, event);
      if (account) frozen.set(bill.id, account);
    }
    if (input.action === "pay" || input.action === "reverse_payment") {
      const payment = payments.get(event.id);
      if (!confirmations.has(bill.id) || !payment || !account) throw invalidPartner();
      // 仅确认时无账户的结算单允许首次核款时绑定。中途改户或后来的争议不改写原付款。
      if (!frozen.has(bill.id)) frozen.set(bill.id, account);
      if (input.action === "pay" && (payment.allocations.some(row => disputed.has(row.lineId))
        || !record.terms.splitDisputed && bill.lines.some(line => disputed.has(line.id)))) throw invalidPartner();
      paymentCount++;
    }
  }
  if (record.accounts.length !== accountCount || record.settlements.length !== billCount) throw invalidPartner();
  return { confirmations, submitted, frozen, disputed, payments, paymentCount, balances };
}

/** 结算确认、原账户和每笔核款均有独立操作号。不能只凭最新投影的已付总数支撑经营现金。 */
function verifyPartnerFinance(record: PartnerRecord, events: StoredEvent[]) {
  const byId = new Map(events.map(event => [event.id, event]));
  const evidence = settlementEvidence(record, events);
  const { confirmations, submitted, frozen, disputed, payments } = evidence;
  let paymentCount = evidence.paymentCount;
  for (const bill of record.settlements) {
    const first = byId.get(bill.id), original = first?.body.input;
    if (!first || original?.action !== "reconcile" || original.month !== bill.month || original.previewToken !== bill.previewToken
      || bill.termsRevision >= first.revision || bill.currency !== record.terms.currency || !bill.lines.length
      || bill.lines.some(line => line.disputed !== disputed.has(line.id))
      || (frozen.get(bill.id)?.revision ?? null) !== bill.accountRevision
      || !["activate", "extend"].includes(events[bill.termsRevision - 1]?.action)) throw invalidPartner();
    byId.delete(bill.id);
    const confirmation = confirmations.get(bill.id);
    if (!confirmation) {
      if (bill.status !== "superseded" && bill.status !== (submitted.has(bill.id) ? "submitted" : "reconciling")
        || bill.confirmedAt || bill.paymentStatus || bill.payments.length || bill.paid !== null || bill.outstanding !== null
        || bill.lines.some(line => line.confirmed)) throw invalidPartner();
      continue;
    }
    confirmations.delete(bill.id);
    if (bill.status !== "confirmed" || confirmation.revision <= first.revision || bill.confirmedAt !== confirmation.recordedAt.toISOString())
      throw invalidPartner();
    const payable = new Map<string, number>();
    for (const line of bill.lines) if (line.confirmed) {
      if (line.difference === null || line.payable === null || line.gaps.length || payable.has(line.id)) throw invalidPartner();
      payable.set(line.id, line.difference);
    }
    const due = sumMoney(payable.values());
    const account = frozen.get(bill.id);
    const remaining = new Map<string, Map<string, number>>();
    let previousRevision = confirmation.revision;
    for (const payment of bill.payments) {
      const event = byId.get(payment.id), input = event?.body.input;
      if (!event || !input || input.action !== "pay" && input.action !== "reverse_payment" || input.action !== payment.action
        || input.settlementId !== bill.id || event.revision <= previousRevision || input.reference !== payment.reference
        || !account || account.revision >= event.revision || account.revision !== payment.accountRevision
        || Date.parse(account.verifiedAt) > Date.parse(payment.occurredAt)
        || payment.beneficiary !== account.beneficiary || input.evidenceReference !== payment.evidenceReference
        || input.amount !== payment.amount || input.currency !== bill.currency || payment.currency !== bill.currency
        || event.recordedAt.toISOString() !== payment.recordedAt || Date.parse(input.occurredAt) !== Date.parse(payment.occurredAt)
        || Date.parse(payment.occurredAt) > event.recordedAt.getTime() || Date.parse(payment.occurredAt) < confirmation.recordedAt.getTime()
        || input.allocations && !isDeepStrictEqual(input.allocations, payment.allocations)
        || sumMoney(payment.allocations.map(row => row.amount)) !== payment.amount) throw invalidPartner();
      if (input.action === "pay") {
        if (payment.paymentId || input.channel !== payment.channel || input.accountRevision !== account.revision
          || input.beneficiary !== account.beneficiary) throw invalidPartner();
        remaining.set(payment.id, new Map());
      } else {
        const original = payments.get(input.paymentId);
        if (payment.paymentId !== input.paymentId || original?.action !== "pay" || payment.channel !== original.channel
          || Date.parse(original.occurredAt) > Date.parse(payment.occurredAt)) throw invalidPartner();
      }
      const shares = remaining.get(payment.paymentId ?? payment.id);
      if (!shares) throw invalidPartner();
      for (const { lineId, amount } of payment.allocations) {
        if (!(amount > 0) || (payable.get(lineId) ?? 0) <= 0) throw invalidPartner();
        const next = sumMoney([shares.get(lineId) ?? 0, payment.paymentId ? -amount : amount]);
        if (next < 0) throw invalidPartner();
        shares.set(lineId, next);
      }
      previousRevision = event.revision;
      byId.delete(payment.id);
      paymentCount--;
    }
    // 存量状态按整单金额写入。原件可核时保留原值，查询与后续核款同时复核分行多付。
    const { paid, paymentStatus } = partnerPaymentPosition(bill);
    if (!payable.size || bill.difference !== due || bill.paid !== paid
      || bill.paymentStatus !== paymentStatus && bill.paymentStatus !== paymentState(due, paid)
      || bill.outstanding !== sumMoney([due, -(paid ?? 0)])) throw invalidPartner();
  }
  if (confirmations.size || paymentCount) throw invalidPartner();
  return evidence.balances;
}

export async function persistPartner(tx: PartnerTx, actor: PartnerActor, record: PartnerRecord, input: PartnerCommand,
  eventId: string, at: Date): Promise<PartnerSuccess> {
  const { tenantId, workspaceId, userId, audience } = actor;
  const { id, agreementNo, operatorId, locationId, itemGroupId, createdBy, revision, status, endAt } = record;
  const fingerprint = digest(actor, record), body = JSON.stringify(record);
  // 同一空间行锁内允许更正草稿索引。生效后的动作只能引用已冻结的主体、协议号和经营目标。
  const draft = input.action === "draft";
  const count = revision === 1 ? await tx.$executeRaw(sql`INSERT INTO rental_partner_agreements
    ("tenantId","workspaceId",id,"operatorId","agreementNo","locationId","itemGroupId","createdBy",revision,status,"endsAt",body,fingerprint)
    VALUES (${tenantId},${workspaceId},${id},${operatorId},${agreementNo},${locationId},${itemGroupId},${createdBy},${revision},${status},
      ${new Date(endAt)},CAST(${body} AS JSONB),${fingerprint}) ON CONFLICT DO NOTHING`)
    : await tx.$executeRaw(sql`UPDATE rental_partner_agreements SET revision=${revision}, status=${status}, "endsAt"=${new Date(endAt)},
      ${draft ? sql`"operatorId"=${operatorId},"agreementNo"=${agreementNo},"itemGroupId"=${itemGroupId},"locationId"=${locationId},` : sql``}
      body=CAST(${body} AS JSONB),fingerprint=${fingerprint} WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
      AND id=${id} AND revision=${input.expectedRevision}
      ${draft ? sql`AND status='draft' AND NOT EXISTS (SELECT 1 FROM rental_partner_agreements other
          WHERE other."tenantId"=${tenantId} AND other."workspaceId"=${workspaceId} AND other.id<>${id}
            AND other."operatorId"=${operatorId} AND other."agreementNo"=${agreementNo})`
        : sql`AND "operatorId"=${operatorId} AND "agreementNo"=${agreementNo}
          AND "itemGroupId"=${itemGroupId} AND "locationId"=${locationId}`}`);
  if (count !== 1) throw partnerConflict();
  const { action, operationId } = input;
  if (await tx.$executeRaw(sql`INSERT INTO rental_partner_events ("tenantId","workspaceId",id,"agreementId",revision,"actorId",action,
    "operationKey","recordedAt","requestHash",fingerprint,"paymentLine","exitId",body) VALUES
    (${tenantId},${workspaceId},${eventId},${id},${revision},${userId},${action},${partnerOperationKey(actor, operationId)},${at},
     ${requestFingerprint(partnerIntent(actor, id, input))},${fingerprint},${"reference" in input ? input.reference : null},
     ${"exitId" in input ? input.exitId : null},CAST(${JSON.stringify({ input, audience })} AS JSONB)) ON CONFLICT DO NOTHING`) !== 1)
    throw new ConflictException("原操作、交接或付款凭据已关联，请按原号核对");
  if (input.action === "receive" && await tx.$executeRaw(sql`INSERT INTO rental_partner_receipts
    ("tenantId","workspaceId","agreementId",revision,kind,"targetId","receiptId") VALUES
    (${tenantId},${workspaceId},${id},${revision},${input.target.kind},${input.target.id},${eventId}) ON CONFLICT DO NOTHING`) !== 1)
    throw new ConflictException("该实物已有来源关系，请核对原接收");
  return { status: "committed", operationId, id, action, revision, eventId, recordedAt: at.toISOString() };
}
