/** 原受损事件和承保记录共同确定一个外部理赔案。逐修订验证原操作和累计回复，核款只追加交易证据。 */
import { ConflictException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { claimPaymentCheck, claimProviderEvidence, claimRequest, claimSubmission, type ClaimProviderEvidence,
  type InsuranceClaimDetail, type InsuranceClaimReceipt, type InsuranceClaimPayment, type InsuranceClaimCallbackReceipt } from "./insurance-claim";
import type { InsuranceClaimRequest } from "./insurance-claim-ports";
import { checkClaimEvidence, claimMismatch, claimPolicyCoversIncident, claimPolicyVersionAtIncident, eventIdentity,
  netClaimPayments, paymentIdentity, type ClaimLimitBasis } from "./insurance-claim-evidence";
import { insurancePolicy, type InsurancePolicy } from "./rental-insurance";
import { insuranceCompareTime } from "./rental-insurance-policy";
import type { InsuranceScope } from "./rental-insurance-ports";
import { readRentalInsurance } from "./postgres-rental-insurance";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { sumMoney } from "./money";

type Tx = Prisma.TransactionClient;
export type ClaimIdentity = InsuranceScope & { caseId: string; insuranceId: string };
export const claimAction = "rental.insurance.claim";
export const claimKey = (userId: string, operationId: string) => hash([userId, operationId]);
const eventBody = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("submit"), command: claimSubmission, request: claimRequest, policy: insurancePolicy }).strict(),
  // 原观察保持首次登记的状态顺序，新版观察另存迟到原交易而不覆盖后续申请。
  z.object({ kind: z.literal("observation"), evidence: claimProviderEvidence, schemaVersion: z.literal(2).optional() }).strict(),
  z.object({ kind: z.literal("unknown") }).strict(),
  z.object({ kind: z.literal("verify_payment"), command: claimPaymentCheck }).strict()
]);
export type InsuranceClaimEvent = z.infer<typeof eventBody>;
export type ClaimStored = { receipt: InsuranceClaimReceipt; fingerprint: string };
interface ClaimRow extends ClaimIdentity {
  revision: number; caseRevision: number; action: InsuranceClaimDetail["history"][number]["action"];
  requestId: string; operationId: string | null; actorId: string; recordedAt: Date; limitKey: string;
  submission: boolean; externalCaseKey: string | null; externalEventKey: string | null; paymentKey: string | null;
  previousHash: string | null; fingerprint: string; body: unknown;
}
type Submitted = { request: InsuranceClaimRequest; sentAt: string; revision: number; caseRevision: number; policy: InsurancePolicy };
type Observed = { content: string; receipt: InsuranceClaimCallbackReceipt; evidence: ClaimProviderEvidence };
export type ClaimLedger = {
  revision: number; fingerprint: string | null; history: InsuranceClaimDetail["history"];
  limitKey?: string; latest?: Submitted; applications: Map<string, Submitted>; observations: Map<string, Observed>;
  pending: InsuranceClaimDetail["pending"]; decision?: ClaimProviderEvidence;
  payments: Map<string, InsuranceClaimPayment>; paymentOrigins: Map<string, Map<string, ClaimProviderEvidence>>;
  paymentChecks: Map<string, { requestId: string; transactionVersion: string; revision: number }>;
  verified: Map<string, string>; originals: Map<string, ClaimStored>; committedAmount: number;
  /** 含超额追回的原款与追回，以及跨案重复归属的交易及其原款。历史收据仍沿首次原版核对。 */
  limitUnverified: boolean; paymentConflicts: Set<string>;
};
const emptyLedger = (): ClaimLedger => ({ revision: 0, fingerprint: null, pending: null, history: [],
  applications: new Map(), observations: new Map(), payments: new Map(), paymentOrigins: new Map(), paymentChecks: new Map(),
  verified: new Map(), originals: new Map(), committedAmount: 0, limitUnverified: false, paymentConflicts: new Set() });
// 原保险人多次查询同一事件时观察时刻会变化，其余字段必须与第一份凭据一致。
const observationContent = (evidence: ClaimProviderEvidence) => hash({ ...evidence, observedAt: undefined });
const externalCaseKey = (evidence: ClaimProviderEvidence) =>
  hash([evidence.binding.provider, evidence.binding.merchantReference, evidence.externalClaimId]);
export const claimRequestDigest = (request: InsuranceClaimRequest) => hash({ ...request, requestHash: undefined });
export const claimTransactionDigest = (evidence: ClaimProviderEvidence, payment: InsuranceClaimPayment) =>
  hash([evidence.binding, evidence.externalClaimId, evidence.requestId, payment]);
export const claimLimit = (request: Pick<InsuranceClaimRequest, "binding">, policy: InsurancePolicy) =>
  hash([request.binding.provider, request.binding.merchantReference, policy.product.insurer.id, policy.limitId]);
export const commandInput = (scope: ClaimIdentity, actorId: string, body: Extract<InsuranceClaimEvent, { command: unknown }>['command']) =>
  ({ ...scope, actorId, command: body });
const digest = ({ fingerprint: _, ...row }: ClaimRow) => hash({ ...row, recordedAt: row.recordedAt.toISOString() });

/** 核款及分款沿原摘要取证。分款引用未带申请号时传 null，仍须精确匹配已保存的原版本。 */
export function claimPaymentEvidence(ledger: ClaimLedger, requestId: string | null, transactionId: string, version: string) {
  const payment = ledger.payments.get(transactionId);
  if (!payment) throw claimMismatch();
  const origins = ledger.paymentOrigins.get(transactionId);
  const evidence = requestId === null
    ? [...origins?.values() ?? []].find(value => claimTransactionDigest(value, payment) === version)
    : origins?.get(requestId);
  const request = evidence && ledger.applications.get(evidence.requestId)?.request;
  if (!payment || !request || !evidence || claimTransactionDigest(evidence, payment) !== version) throw claimMismatch();
  return { payment, request, evidence };
}

/** 当前案件的累计原交易。已核交易使用首次核款的原申请，迟到交易仍返回其独立原件。 */
export function claimPaymentFacts(ledger: ClaimLedger): InsuranceClaimDetail["payments"] {
  return [...ledger.payments.values()].sort((a, b) => insuranceCompareTime(a.occurredAt, b.occurredAt)
    || a.transactionId.localeCompare(b.transactionId)).map(payment => {
    const check = ledger.paymentChecks.get(payment.transactionId);
    const evidence = check
      ? claimPaymentEvidence(ledger, check.requestId, payment.transactionId, check.transactionVersion).evidence
      : ledger.paymentOrigins.get(payment.transactionId)?.values().next().value;
    if (!evidence) throw claimMismatch();
    return { ...payment, requestId: evidence.requestId, transactionVersion: claimTransactionDigest(evidence, payment),
      verifiedAt: ledger.verified.get(payment.transactionId) ?? null };
  });
}

function paymentConflicts(ledger: ClaimLedger, conflicts = new Set<string>()) {
  const recovered = new Map<string, number>();
  for (const payment of ledger.payments.values()) {
    if (payment.direction !== "recovery") continue;
    const original = ledger.payments.get(payment.originalTransactionId!);
    if (!original || original.direction !== "payment" || original.currency !== payment.currency
      || original.recipientId !== payment.recipientId || original.beneficiary !== payment.beneficiary) throw claimMismatch();
    const amount = sumMoney([recovered.get(original.transactionId) ?? 0, payment.amount]);
    recovered.set(original.transactionId, amount);
    if (amount > original.amount) conflicts.add(original.transactionId);
  }
  for (const payment of ledger.payments.values()) {
    if (payment.originalTransactionId && conflicts.has(payment.originalTransactionId)) conflicts.add(payment.transactionId);
  }
  return conflicts;
}

function committedPayments(ledger: ClaimLedger) {
  return netClaimPayments([...ledger.payments.values()].filter(payment => {
    const root = payment.originalTransactionId ?? payment.transactionId;
    return payment.direction === "payment" || ledger.verified.has(payment.transactionId)
      && !ledger.paymentConflicts.has(payment.transactionId) && !ledger.paymentConflicts.has(root);
  }));
}

function summarize(ledger: ClaimLedger, incomingEvent?: string) {
  const entries = [...ledger.observations.values()].sort((a, b) => a.evidence.sequence - b.evidence.sequence);
  const requests = new Map<string, ClaimProviderEvidence>();
  const timeConflicts = new Set<string>();
  let uncertainTime = false;
  let previous: ClaimProviderEvidence | undefined;
  for (const { evidence, receipt } of entries) {
    if (previous && (externalCaseKey(previous) !== externalCaseKey(evidence) || previous.currency !== evidence.currency
      || previous.sequence === evidence.sequence || Date.parse(previous.occurredAt) > Date.parse(evidence.occurredAt)))
      throw claimMismatch();
    // 迟到事件须同时满足前后两条原序号的时点。旧账保留原收据，精度不足的历史不能释放额度或确认相关款。
    if (previous && insuranceCompareTime(previous.occurredAt, evidence.occurredAt) > 0) {
      if (previous.eventId === incomingEvent || evidence.eventId === incomingEvent) throw claimMismatch();
      uncertainTime = true;
    }
    const application = ledger.applications.get(evidence.requestId)!;
    const timingGap = insuranceCompareTime(evidence.occurredAt, evidence.observedAt) > 0
      || insuranceCompareTime(evidence.observedAt, receipt.recordedAt) > 0;
    uncertainTime ||= timingGap;
    for (const payment of evidence.payments) {
      const root = payment.originalTransactionId ?? payment.transactionId;
      if (timingGap || insuranceCompareTime(payment.occurredAt, application.request.incidentAt) < 0
        || insuranceCompareTime(payment.occurredAt, evidence.observedAt) > 0
        || payment.originalTransactionId && insuranceCompareTime(ledger.payments.get(root)!.occurredAt, payment.occurredAt) > 0)
        timeConflicts.add(root);
    }
    const original = requests.get(evidence.requestId);
    if (original && original.state !== "reported" && evidence.state === "reported") throw claimMismatch();
    requests.set(evidence.requestId, evidence);
    previous = evidence;
  }
  const observations = entries.map(entry => entry.evidence).sort((a, b) => ledger.applications.get(a.requestId)!.revision
    - ledger.applications.get(b.requestId)!.revision || a.sequence - b.sequence);
  let approved = 0, assessed = false;
  for (const evidence of observations) {
    if (evidence.approved === null) continue;
    // 部分核定尚未证明原剩余责任已解除，不能释放重开前已经核定的占用。
    approved = evidence.state === "partial" ? Math.max(approved, evidence.approved) : evidence.approved;
    assessed = true;
  }
  const lateDecisions = observations.filter(evidence => ledger.decision && evidence.sequence > ledger.decision.sequence);
  for (const evidence of lateDecisions) approved = Math.max(approved, evidence.approved ?? 0);
  ledger.paymentConflicts = paymentConflicts(ledger, timeConflicts);
  const payments = [...ledger.payments.values()];
  // 未核实的追回保留原件并继续占用原款，完成核款后才可能释放原限额。
  ledger.committedAmount = Math.max(approved, committedPayments(ledger));
  const current = new Set(ledger.decision?.payments.map(payment => payment.transactionId));
  const state = ledger.decision?.state;
  const overApproved = ledger.decision?.approved != null
    && ledger.decision.approved > ledger.applications.get(ledger.decision.requestId)!.policy.sumInsured;
  ledger.limitUnverified = uncertainTime || !!ledger.pending || !assessed || !state || lateDecisions.length > 0
    || !["approved", "denied", "closed"].includes(state) || overApproved || ledger.paymentConflicts.size > 0
    || ledger.committedAmount > (ledger.latest?.policy.sumInsured ?? 0)
    || payments.some(payment => payment.direction === "recovery" && !ledger.verified.has(payment.transactionId))
    || [...ledger.payments.keys()].some(id => !current.has(id));
}

function observe(ledger: ClaimLedger, original: Submitted, evidence: ClaimProviderEvidence, recordedAt: number, legacy: boolean,
  timing: "incoming" | "recorded") {
  checkClaimEvidence(original.request, original.policy, evidence, legacy ? ledger.decision : undefined,
    original.sentAt, recordedAt, ledger.payments, !legacy, timing);
  const decision = ledger.decision, decided = decision && ledger.applications.get(decision.requestId);
  // 新申请答复沿申请修订取代旧状态，旧申请的迟到交易另行累计。全案序号和时序仍逐件核对。
  const advances = legacy || !decision || !decided
    || original.revision > decided.revision
    || original.revision === decided.revision && evidence.sequence > decision.sequence;
  let added = false;
  for (const payment of evidence.payments) {
    if (!ledger.payments.has(payment.transactionId)) added = true;
    ledger.payments.set(payment.transactionId, payment);
    const origins = ledger.paymentOrigins.get(payment.transactionId) ?? new Map<string, ClaimProviderEvidence>();
    if (!origins.has(evidence.requestId)) origins.set(evidence.requestId, evidence);
    ledger.paymentOrigins.set(payment.transactionId, origins);
  }
  if (ledger.payments.size > 200) throw new ConflictException("原案件累计交易超过单次完整核对范围");
  if (advances) {
    ledger.decision = evidence;
    if (ledger.pending?.requestId === evidence.requestId) ledger.pending = null;
  }
  return advances || added || evidence.sequence > (decision?.sequence ?? 0) ? "recorded" as const : "superseded" as const;
}

function applyRow(ledger: ClaimLedger, row: ClaimRow, timing: "incoming" | "recorded") {
  const body = eventBody.safeParse(row.body).data, recordedAt = row.recordedAt.toISOString();
  if (!body || row.revision !== ledger.revision + 1 || row.previousHash !== ledger.fingerprint
    || ledger.limitKey && ledger.limitKey !== row.limitKey || row.fingerprint !== digest(row)
    || row.submission !== (body.kind === "submit") || row.action !== (body.kind === "submit" ? body.command.action : body.kind)
    || row.operationId !== ("command" in body ? body.command.operationId : null)
    || (row.paymentKey !== null) !== (body.kind === "verify_payment")
    || (row.externalEventKey !== null) !== (body.kind === "observation")
    || row.externalCaseKey !== (body.kind === "observation" && !ledger.decision ? externalCaseKey(body.evidence) : null)
    || "command" in body && body.command.expectedRevision !== ledger.revision) throw claimMismatch();
  const stamp: ClaimLedger["history"][number] = { revision: row.revision, action: row.action, requestId: row.requestId, recordedAt };
  if (body.kind === "submit") {
    const { command, request, policy } = body, prior = ledger.decision;
    if (ledger.applications.has(row.requestId) || request.requestId !== row.requestId || row.orderId !== request.orderId || row.caseId !== request.caseId
      || row.insuranceId !== request.insuranceId || request.operationId !== row.operationId || request.action !== row.action
      || request.requestHash !== claimRequestDigest(request) || claimLimit(request, policy) !== row.limitKey
      || request.policyNo !== policy.policyNo || request.policyVersion !== policy.policyVersion || request.limitId !== policy.limitId
      || request.currency !== policy.currency || request.recipient !== command.recipient || request.permissionReference !== command.permissionReference
      || hash(request.materials) !== hash(command.materials) || request.requirementId !== command.requirementId
      || request.externalClaimId !== (prior?.externalClaimId ?? null) || ledger.pending
      || (command.action === "report") !== (ledger.revision === 0)
      || (command.action === "supplement" ? !command.requirementId || prior?.state !== "materials_requested" || command.requirementId !== prior.requirementId
        : command.requirementId !== null)
      || command.action === "reopen" && prior?.state !== "closed" && prior?.state !== "denied") throw claimMismatch();
    if (ledger.latest && ledger.latest.request.currency !== request.currency) throw claimMismatch();
    ledger.latest = { request, sentAt: recordedAt, revision: row.revision, caseRevision: row.caseRevision, policy };
    ledger.applications.set(request.requestId, ledger.latest);
    ledger.pending = { requestId: row.requestId, action: command.action, status: "dispatching" };
    stamp.reason = command.reason;
  } else if (body.kind === "verify_payment") {
    const command = body.command;
    const { payment, request } = claimPaymentEvidence(ledger, command.requestId, command.transactionId, command.transactionVersion);
    if (command.requestId !== row.requestId || ledger.verified.has(payment.transactionId)
      || paymentIdentity(request, command.transactionId) !== row.paymentKey
      || payment.originalTransactionId && !ledger.verified.has(payment.originalTransactionId)) throw claimMismatch();
    const root = payment.originalTransactionId ?? payment.transactionId;
    if (paymentConflicts(ledger).has(root)) throw claimMismatch();
    ledger.verified.set(payment.transactionId, recordedAt);
    ledger.paymentChecks.set(payment.transactionId, { requestId: command.requestId, transactionVersion: command.transactionVersion, revision: row.revision });
    stamp.evidenceReference = payment.evidenceReference;
    stamp.reason = command.reason;
  } else {
    const original = ledger.applications.get(row.requestId);
    if (!original || original.caseRevision !== row.caseRevision) throw claimMismatch();
    if (body.kind === "unknown") {
      if (ledger.pending?.status !== "dispatching" || ledger.pending.requestId !== row.requestId) throw claimMismatch();
      ledger.pending.status = "unknown";
    } else {
      const { evidence } = body;
      const eventKey = eventIdentity(original.request, evidence.eventId);
      if (eventKey !== row.externalEventKey || ledger.observations.has(eventKey)) throw claimMismatch();
      const status = observe(ledger, original, evidence, row.recordedAt.getTime(), body.schemaVersion !== 2, timing);
      ledger.observations.set(eventKey, { content: observationContent(evidence), evidence, receipt: {
        status, orderId: row.orderId, caseId: row.caseId, insuranceId: row.insuranceId, requestId: row.requestId,
        eventId: evidence.eventId, sequence: evidence.sequence, revision: row.revision, recordedAt } });
      stamp.state = evidence.state;
      stamp.reason = evidence.reason;
      stamp.evidenceReference = evidence.evidenceReference;
    }
  }
  if ("command" in body) {
    const key = claimKey(row.actorId, body.command.operationId);
    if (ledger.originals.has(key)) throw claimMismatch();
    ledger.originals.set(key, { fingerprint: row.fingerprint, receipt: { orderId: row.orderId, caseId: row.caseId,
      insuranceId: row.insuranceId, operationId: body.command.operationId, revision: row.revision, recordedAt, requestId: row.requestId,
      action: body.kind === "submit" ? body.command.action : "verify_payment", status: "committed" } });
  }
  ledger.revision = row.revision;
  ledger.limitKey = row.limitKey;
  ledger.fingerprint = row.fingerprint;
  ledger.history.push(stamp);
  return body;
}

const columns = sql`"tenantId","workspaceId","orderId","caseId","insuranceId",revision,"caseRevision",action,"requestId",submission,
  "operationId","actorId","recordedAt","limitKey","externalCaseKey","externalEventKey","paymentKey","previousHash",fingerprint,body`;
const bookId = (scope: ClaimIdentity) => JSON.stringify([scope.workspaceId, scope.orderId, scope.caseId, scope.insuranceId]);

async function readClaimBooks(tx: Tx, tenantId: string, rows: ClaimRow[]) {
  const books = new Map<string, ClaimLedger>();
  const receiptKey = (workspace: string, key: string) => JSON.stringify([workspace, key]);
  const operations = rows.flatMap(row => row.operationId ? [claimKey(row.actorId, row.operationId)] : []);
  const workspaces = [...new Set(rows.map(row => row.workspaceId))];
  const saved = operations.length ? await tx.rentalOrderIdempotencyRecord.findMany({ where: { tenantId, workspaceId: { in: workspaces },
    status: "succeeded", action: claimAction, idempotencyKey: { in: operations } }, select: {
    workspaceId: true, idempotencyKey: true, orderId: true, response: true, requestHash: true } }) : [];
  const originals = new Map(saved.map(row => [receiptKey(row.workspaceId, row.idempotencyKey), row]));
  for (const row of rows) {
    const ledger = books.get(bookId(row)) ?? emptyLedger();
    const body = applyRow(ledger, row, "recorded");
    if ("command" in body) {
      const key = claimKey(row.actorId, body.command.operationId), saved = originals.get(receiptKey(row.workspaceId, key));
      const identity = { tenantId, workspaceId: row.workspaceId, orderId: row.orderId, caseId: row.caseId, insuranceId: row.insuranceId };
      if (!saved || saved.orderId !== row.orderId || saved.requestHash !== hash(commandInput(identity, row.actorId, body.command))
        || hash(ledger.originals.get(key)) !== hash(saved.response)) throw claimMismatch();
    }
    books.set(bookId(row), ledger);
  }
  return books;
}

/** 按官方核款键查其他限额的原归属，原账和官方收据完整核过才用于冲突判定。 */
async function readPaymentOwners(tx: Tx, tenantId: string, books: Map<string, ClaimLedger>, rowCount: number) {
  const keys = new Set<string>();
  for (const value of books.values()) {
    for (const payment of value.payments.values()) keys.add(paymentIdentity(value.latest!.request, payment.transactionId));
  }
  if (!keys.size) return new Map<string, ClaimLedger>();
  const rows = await tx.$queryRaw<ClaimRow[]>(sql`SELECT ${columns} FROM rental_insurance_claim_events
    WHERE "tenantId"=${tenantId} AND ("workspaceId","orderId","caseId","insuranceId") IN
      (SELECT "workspaceId","orderId","caseId","insuranceId" FROM rental_insurance_claim_events
        WHERE "tenantId"=${tenantId} AND "paymentKey" IN
          (SELECT jsonb_array_elements_text(CAST(${JSON.stringify([...keys])} AS JSONB))))
    ORDER BY "workspaceId","orderId","caseId","insuranceId",revision LIMIT 2001`);
  const additional = rows.filter(row => !books.has(bookId(row)));
  if (rows.length > 2000 || rowCount + additional.length > 2000)
    throw new ConflictException("原保险交易归属超过单次完整核对范围");
  const latest = new Map(rows.map(row => [bookId(row), row]));
  for (const [key, row] of latest) {
    const previous = books.get(key);
    if (previous && (previous.revision !== row.revision || previous.fingerprint !== row.fingerprint))
      throw new ConflictException("原核款归属已变化，请按原操作号重读");
  }
  return readClaimBooks(tx, tenantId, additional);
}

async function readSharedLimit(tx: Tx, scope: ClaimIdentity, rows: ClaimRow[], books: Map<string, ClaimLedger>,
  limitKey: string | undefined, candidate: ClaimLimitBasis | undefined) {
  const sources = new Map<string, { scope: ClaimIdentity; basis: ClaimLimitBasis }>();
  const add = (identity: ClaimIdentity, basis: ClaimLimitBasis) =>
    sources.set(hash([identity.workspaceId, identity.orderId, identity.insuranceId, basis]), { scope: identity, basis });
  const identities = new Map(rows.map(row => [bookId(row), row]));
  for (const [key, value] of books) {
    if (!limitKey || value.limitKey !== limitKey) continue;
    for (const original of value.applications.values()) add(identities.get(key)!, { binding: original.request.binding,
      policy: original.policy, incidentAt: original.request.incidentAt });
  }
  if (candidate) add(scope, candidate);
  const versions = [...sources.keys()].sort(), currencies = new Set<string>(), amounts = new Set<number>();
  const policyVersions = new Map<string, string>();
  let invalid = !limitKey || !candidate;
  for (const { basis } of sources.values()) {
    const policy = basis.policy;
    currencies.add(policy.currency);
    amounts.add(policy.sumInsured);
    const identity = hash([basis.binding.provider, basis.binding.merchantReference, policy.product.insurer.id,
      policy.externalApplicationId, policy.policyNo, policy.sequence]);
    const fingerprint = hash(policy), previous = policyVersions.get(identity);
    invalid ||= claimLimit(basis, policy) !== limitKey || !claimPolicyCoversIncident(basis)
      || previous !== undefined && previous !== fingerprint;
    policyVersions.set(identity, fingerprint);
  }
  invalid ||= currencies.size !== 1;
  let insuranceVersion: string | null = null;
  if (!invalid && amounts.size > 1) {
    // 不同原保单即使共享限额号，也不能用其中一份较大保额扩大整池。
    invalid = [...sources.values()].some(value => value.scope.workspaceId !== scope.workspaceId
      || value.scope.orderId !== scope.orderId || value.scope.insuranceId !== scope.insuranceId);
    if (!invalid) {
      try {
        const insurance = await readRentalInsurance(tx, scope, scope.insuranceId);
        insuranceVersion = insurance?.fingerprint ?? null;
        invalid = !insurance || [...sources.values()].some(value => !claimPolicyVersionAtIncident(insurance, value.basis));
      } catch (error) {
        if (!(error instanceof ConflictException)) throw error;
        invalid = true;
      }
    }
  }
  return { limitAmount: invalid ? null : candidate!.policy.sumInsured, limitAmountUnverified: invalid,
    limitBasisVersion: hash([limitKey ?? null, versions, insuranceVersion, invalid]),
    limitCurrency: currencies.size === 1 ? currencies.values().next().value! : null };
}

/** 同租户同原限额跨空间核占用。他案仅返回合计和摘要，原件仍沿原案授权。
 * 新报案须传同事务已核的 basis，已有案件缺省沿其原申请。不同保额须有同一原保单批改链。 */
export async function readClaimLedger(tx: Tx, scope: ClaimIdentity, limitKey?: string, basis?: ClaimLimitBasis) {
  const { tenantId, workspaceId, orderId, caseId, insuranceId } = scope;
  const rows = await tx.$queryRaw<ClaimRow[]>(sql`SELECT ${columns} FROM rental_insurance_claim_events
    WHERE "tenantId"=${tenantId} AND
      (("workspaceId"=${workspaceId} AND "orderId"=${orderId} AND "caseId"=${caseId}) OR "limitKey"=${limitKey ?? null})
    ORDER BY "workspaceId","orderId","caseId","insuranceId",revision LIMIT 2001`);
  if (rows.length > 2000) throw new ConflictException("理赔额度和原件超过单次核对范围");
  const books = await readClaimBooks(tx, tenantId, rows);
  const owners = await readPaymentOwners(tx, tenantId, books, rows.length);
  const ledger = books.get(bookId(scope)) ?? emptyLedger();
  const used: number[] = [], sameLoss: ClaimLedger[] = [], versions: string[] = [], elsewhereVersions: string[] = [];
  const ownershipVersions: string[] = [], ownership = new Map<string, Set<string>>();
  for (const [key, value] of [...books, ...owners]) {
    for (const [transactionId, check] of value.paymentChecks) {
      const request = value.applications.get(check.requestId)!.request, identity = paymentIdentity(request, transactionId);
      const recorded = ownership.get(identity) ?? new Set<string>();
      recorded.add(key);
      ownership.set(identity, recorded);
      if (key !== bookId(scope)) ownershipVersions.push(JSON.stringify([identity, key, value.revision, value.fingerprint]));
    }
  }
  let elsewhereUnverified = false;
  const paymentBooks = new Map<string, ClaimLedger>();
  for (const value of books.values()) {
    summarize(value);
    for (const payment of value.payments.values()) {
      const key = paymentIdentity(value.latest!.request, payment.transactionId), prior = paymentBooks.get(key);
      if (prior && prior !== value) {
        const other = prior.payments.get(payment.transactionId)!;
        prior.paymentConflicts.add(other.transactionId);
        value.paymentConflicts.add(payment.transactionId);
        if (other.originalTransactionId) prior.paymentConflicts.add(other.originalTransactionId);
        if (payment.originalTransactionId) value.paymentConflicts.add(payment.originalTransactionId);
        prior.limitUnverified = true;
        value.limitUnverified = true;
      } else paymentBooks.set(key, value);
    }
  }
  for (const [key, value] of books) {
    for (const payment of value.payments.values()) {
      const verifiedOwners = ownership.get(paymentIdentity(value.latest!.request, payment.transactionId));
      if (verifiedOwners && (verifiedOwners.size > 1 || !verifiedOwners.has(key))) {
        value.paymentConflicts.add(payment.transactionId);
        if (payment.originalTransactionId) value.paymentConflicts.add(payment.originalTransactionId);
        value.limitUnverified = true;
      }
    }
    for (const payment of value.payments.values()) {
      if (payment.originalTransactionId && value.paymentConflicts.has(payment.originalTransactionId))
        value.paymentConflicts.add(payment.transactionId);
    }
    if (value.paymentConflicts.size) value.committedAmount = Math.max(value.committedAmount, committedPayments(value));
    if (value.limitKey === limitKey) {
      versions.push(hash([key, value.fingerprint]));
    }
    if (key === bookId(scope)) continue;
    if (value.limitKey === limitKey) {
      used.push(value.committedAmount);
      elsewhereUnverified ||= value.limitUnverified;
      elsewhereVersions.push(JSON.stringify([key, value.revision, value.fingerprint]));
    }
    if (value.latest && value.latest.request.insuranceId !== insuranceId
      && key === bookId({ ...scope, insuranceId: value.latest.request.insuranceId })) sameLoss.push(value);
  }
  const original = ledger.latest;
  const shared = await readSharedLimit(tx, scope, rows, books, limitKey, basis ?? (original
    ? { binding: original.request.binding, policy: original.policy, incidentAt: original.request.incidentAt } : undefined));
  // 排除本案的所有修订及派发状态，只核同限额他案的定位和原账版本。
  return { ledger, elsewhere: sumMoney(used), elsewhereUnverified, elsewhereVersion: hash(elsewhereVersions.sort()),
    sameLoss, limitVersion: hash(versions), paymentOwnershipVersion: hash(ownershipVersions.sort()), ...shared };
}

export async function appendClaim(tx: Tx, scope: ClaimIdentity, ledger: ClaimLedger, actorId: string, caseRevision: number,
  requestId: string, limitKey: string, body: InsuranceClaimEvent) {
  const { tenantId, workspaceId, orderId, caseId, insuranceId } = scope;
  const request = body.kind === "submit" ? body.request : ledger.applications.get(requestId)?.request;
  if (!request) throw claimMismatch();
  if (body.kind === "submit" && body.command.action === "report") {
    // 沿原 Serializable 事务重读同限额谓词，包含尚无核定金额的原申请。
    const current = await readClaimLedger(tx, scope, limitKey, { binding: request.binding,
      policy: body.policy, incidentAt: request.incidentAt });
    if (current.ledger.fingerprint !== ledger.fingerprint || current.elsewhereUnverified || current.limitAmountUnverified
      || current.limitCurrency !== null && current.limitCurrency !== request.currency
      || current.limitAmount === null || sumMoney([current.limitAmount, -current.ledger.committedAmount, -current.elsewhere]) <= 0)
      throw new ConflictException("原共享额度存在待核申请或不足，请先核对原报案");
  }
  if (body.kind === "verify_payment") {
    const payment = ledger.payments.get(body.command.transactionId);
    if (!payment || ledger.paymentConflicts.has(payment.transactionId)
      || payment.originalTransactionId && ledger.paymentConflicts.has(payment.originalTransactionId))
      throw new ConflictException("原保险交易存在重复归属或追回冲突，请核对原款及原案");
    // 同一保险商户的原交易不能换案或换空间再核款，原 Serializable 谓词覆盖并发首次核验。
    const key = paymentIdentity(request, body.command.transactionId);
    const existing = await tx.$queryRaw<{ revision: number }[]>(sql`SELECT revision FROM rental_insurance_claim_events
      WHERE "tenantId"=${tenantId} AND "paymentKey"=${key} LIMIT 1`);
    if (existing.length) throw new ConflictException("该原保险交易已有核款收据，请核对原款归属");
  }
  const row: ClaimRow = { ...scope, revision: ledger.revision + 1, caseRevision, submission: body.kind === "submit",
    operationId: "command" in body ? body.command.operationId : null, actorId, recordedAt: new Date(), limitKey,
    externalCaseKey: body.kind === "observation" && !ledger.decision ? externalCaseKey(body.evidence) : null,
    externalEventKey: body.kind === "observation" ? eventIdentity(request, body.evidence.eventId) : null,
    paymentKey: body.kind === "verify_payment" ? paymentIdentity(request, body.command.transactionId) : null,
    previousHash: ledger.fingerprint, fingerprint: "", body, requestId, action: body.kind === "submit" ? body.command.action : body.kind };
  row.fingerprint = digest(row);
  applyRow(ledger, row, "incoming");
  summarize(ledger, body.kind === "observation" ? body.evidence.eventId : undefined);
  await tx.$executeRaw(sql`INSERT INTO rental_insurance_claim_events (${columns}) VALUES
    (${tenantId},${workspaceId},${orderId},${caseId},${insuranceId}::uuid,${row.revision},${caseRevision},${row.action},${requestId}::uuid,
      ${row.submission},${row.operationId},${actorId},${row.recordedAt},${limitKey},${row.externalCaseKey},${row.externalEventKey},${row.paymentKey},${row.previousHash},
      ${row.fingerprint},CAST(${JSON.stringify(body)} AS JSONB))`);
  return row.operationId ? ledger.originals.get(claimKey(actorId, row.operationId)) : undefined;
}

/** 提交答复、原号查询和已验签回调走同一判定。无论从哪个入口收到，均核最初的申请与案号。 */
export async function recordClaimObservation(tx: Tx, scope: ClaimIdentity, actorId: string, ledger: ClaimLedger,
  requestId: string, input: unknown): Promise<InsuranceClaimCallbackReceipt> {
  const evidence = claimProviderEvidence.safeParse(input).data, original = ledger.applications.get(requestId);
  if (!evidence || !original || !ledger.limitKey) throw claimMismatch();
  const key = eventIdentity(original.request, evidence.eventId), prior = ledger.observations.get(key);
  if (prior) {
    if (prior.content !== observationContent(evidence)) throw claimMismatch();
    checkClaimEvidence(original.request, original.policy, evidence, undefined, original.sentAt, Date.now(), ledger.payments, true, "recorded");
    return prior.receipt;
  }
  await appendClaim(tx, scope, ledger, actorId, original.caseRevision, requestId, ledger.limitKey,
    { kind: "observation", evidence, schemaVersion: 2 });
  const receipt = ledger.observations.get(key)?.receipt;
  if (!receipt) throw claimMismatch();
  return receipt;
}
