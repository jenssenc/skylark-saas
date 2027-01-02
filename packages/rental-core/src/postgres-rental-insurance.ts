/** 真实保险的单一事件源。逐修订、命令原收据及保险人原版本核对后还原草稿、申请和保单。 */
import { ConflictException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { insuranceBinding, insuranceHash, insuranceObservation, insuranceOffer, insurancePlan, insurancePrepare, insuranceSubmit, insuranceRelated, insurancePolicy,
  type InsuranceOperationReceipt, type InsurancePolicy, type InsuranceRequest, type InsuranceCallbackReceipt } from "./rental-insurance";
import type { InsuranceDispatch, InsuranceScope } from "./rental-insurance-ports";
import { insuranceOrderSource, insuranceScope } from "./postgres-rental-insurance-source";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { insuranceCompareTime, insuranceSameCoveredSubject, insuranceSameProduct, insuranceSameTime } from "./rental-insurance-policy";

export const insuranceAction = "rental.insurance.command";
export const insuranceKey = (userId: string, operationId: string) => hash([userId, operationId]);
const insuranceEventLimit = 2000;
export const insuranceDraft = z.object({ binding: insuranceBinding, plan: insurancePlan, offer: insuranceOffer,
  source: insuranceOrderSource, related: z.array(insuranceRelated).max(100), version: insuranceHash }).strict();
export const insuranceQuoteBasis = z.object({ binding: insuranceBinding, source: insuranceOrderSource,
  related: z.array(insuranceRelated).max(100), priorPolicy: insurancePolicy.nullable() }).strict();
export const insuranceQuoteReservation = z.object({ basisHash: insuranceHash, basis: insuranceQuoteBasis,
  command: insurancePrepare, insuranceId: z.string().uuid(), recordedBy: z.string().min(1).max(191) }).strict();
const eventBody = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("prepare"), draft: insuranceDraft, command: insurancePrepare }).strict(),
  z.object({ kind: z.literal("submit"), requestId: z.string().uuid(), command: insuranceSubmit }).strict(),
  z.object({ kind: z.literal("observation"), requestId: z.string().uuid(), observation: insuranceObservation }).strict(),
  z.object({ kind: z.literal("unknown"), requestId: z.string().uuid() }).strict()
]);
export type InsuranceEventBody = z.infer<typeof eventBody>;
export type InsuranceDraft = z.infer<typeof insuranceDraft>;
type EventRow = { revision: number; kind: string; operationId: string | null; recordedBy: string; recordedAt: Date;
  requestHash: string | null; previousHash: string | null; fingerprint: string; body: unknown };
export type InsuranceRecord = InsuranceScope & { id: string; revision: number; fingerprint: string;
  state: "not_applied" | "submitted" | "insured" | "rejected" | "cancelling" | "cancelled";
  policy: InsurancePolicy | null; draft: InsuranceDraft | null;
  requests: Array<InsuranceRequest & { dispatch: InsuranceDispatch }>;
  sourceVersion: string; events: EventRow[] };
export const insuranceInconsistent = () => new ConflictException("原保险申请、修订或保险人收据不可核对，请保留原号");

/** 从已核的冻结事件还原动作依据，使旧报价的明确拒绝仍按原动作核权。 */
export function insurancePreparedDraft(record: InsuranceRecord, offerVersion: string): InsuranceDraft | null {
  for (const row of record.events) {
    if (row.kind !== "prepare") continue;
    const event = eventBody.parse(row.body);
    if (event.kind === "prepare" && event.draft.version === offerVersion) return event.draft;
  }
  return null;
}

function eventFingerprint(scope: InsuranceScope, id: string, row: Omit<EventRow, "fingerprint">) {
  return hash([insuranceScope(scope), id, { ...row, recordedAt: row.recordedAt.toISOString() }]);
}

/** 调用方先核当前主体的原单、保险读权和地点范围，本读口在同一事务核原件及历次收据。 */
export async function readRentalInsurance(tx: Prisma.TransactionClient, actor: InsuranceScope, id: string) {
  const scope = insuranceScope(actor);
  const headers = await tx.$queryRaw<Array<{ revision: number }>>(sql`SELECT revision FROM rental_insurance_records
    WHERE "tenantId"=${scope.tenantId} AND "workspaceId"=${scope.workspaceId} AND "orderId"=${scope.orderId} AND id=${id}::uuid`);
  if (!headers.length) return null;
  const rows = await tx.$queryRaw<EventRow[]>(sql`SELECT revision,kind,"operationId","recordedBy","recordedAt","requestHash",
      "previousHash",fingerprint,body FROM rental_insurance_events WHERE "tenantId"=${scope.tenantId}
      AND "workspaceId"=${scope.workspaceId} AND "orderId"=${scope.orderId} AND "insuranceId"=${id}::uuid ORDER BY revision LIMIT ${insuranceEventLimit + 1}`);
  if (rows.length > insuranceEventLimit || rows.length !== headers[0].revision) throw insuranceInconsistent();
  const keys = rows.filter(row => row.operationId).map(row => insuranceKey(row.recordedBy, row.operationId!));
  const receipts = await tx.rentalOrderIdempotencyRecord.findMany({ where: { tenantId: scope.tenantId, workspaceId: scope.workspaceId,
    orderId: scope.orderId, action: insuranceAction, status: "succeeded", idempotencyKey: { in: keys } },
    select: { idempotencyKey: true, requestHash: true, response: true } });
  const originals = new Map(receipts.map(receipt => [receipt.idempotencyKey, receipt]));
  const result: InsuranceRecord = { ...scope, id, revision: 0, fingerprint: "", state: "not_applied", policy: null,
    draft: null, requests: [], sourceVersion: "", events: rows };
  for (const row of rows) {
    const parsed = eventBody.safeParse(row.body).data;
    const { fingerprint, ...facts } = row;
    if (!parsed || parsed.kind !== row.kind || row.revision !== result.revision + 1
      || row.previousHash !== (result.fingerprint || null) || !Number.isFinite(row.recordedAt.getTime())
      || eventFingerprint(scope, id, facts) !== fingerprint) throw insuranceInconsistent();
    if (parsed.kind === "prepare" || parsed.kind === "submit") {
      const command = parsed.command, receipt = originals.get(insuranceKey(row.recordedBy, command.operationId));
      const request = { ...scope, insuranceId: id, action: parsed.kind, command, userId: row.recordedBy };
      const response = receipt?.response as { receipt?: InsuranceOperationReceipt; fingerprint?: string; eventFingerprint?: string | null } | undefined;
      if (command.operationId !== row.operationId || command.expectedRevision !== result.revision
        || row.requestHash !== hash(request) || receipt?.requestHash !== row.requestHash || !response
        || response.eventFingerprint !== row.fingerprint || response.fingerprint !== hash([response.receipt, response.eventFingerprint])
        || response.receipt?.status !== "committed"
        || response.receipt.revision !== row.revision || response.receipt.recordedAt !== row.recordedAt.toISOString()
        || response.receipt.orderId !== scope.orderId || response.receipt.insuranceId !== id
        || response.receipt.operationId !== row.operationId || response.receipt.action !== parsed.kind
        || response.receipt.requestId !== (parsed.kind === "submit" ? parsed.requestId : null)) throw insuranceInconsistent();
    }
    if (parsed.kind === "prepare") {
      if (result.requests.some(request => request.status !== "observed" || request.observation?.outcome === "pending")
        || hash(insuranceScope(parsed.draft.source)) !== hash(scope)
        || parsed.command.sourceVersion !== parsed.draft.source.sourceVersion
        || parsed.draft.offer.sourceVersion !== parsed.draft.source.sourceVersion
        || hash(parsed.command.plan) !== hash(parsed.draft.plan)
        || result.requests.length && hash(result.requests[0].binding) !== hash(parsed.draft.binding)
        || parsed.draft.plan.action === "apply" && result.requests.length
        || parsed.draft.plan.action !== "apply" && (!result.policy || result.state !== "insured")
        || parsed.draft.version !== hash([parsed.draft.binding, parsed.draft.plan, parsed.draft.offer, parsed.draft.source, parsed.draft.related])) throw insuranceInconsistent();
      result.draft = parsed.draft; result.sourceVersion = parsed.draft.source.sourceVersion;
    } else if (parsed.kind === "submit") {
      const draft = result.draft;
      if (!draft || parsed.command.offerVersion !== draft.version || parsed.command.sourceVersion !== draft.source.sourceVersion
        || result.requests.some(request => request.id === parsed.requestId)) throw insuranceInconsistent();
      const dispatch: InsuranceDispatch = { ...scope, insuranceId: id, requestId: parsed.requestId,
        operationId: parsed.command.operationId, binding: draft.binding, action: draft.plan.action, plan: draft.plan, offer: draft.offer,
        source: draft.source, priorPolicy: result.policy, related: draft.related, requestHash: "" };
      dispatch.requestHash = hash({ ...dispatch, requestHash: undefined });
      result.requests.push({ id: parsed.requestId, action: dispatch.action, operationId: parsed.command.operationId,
        status: "dispatching", createdAt: row.recordedAt.toISOString(), binding: draft.binding, requestHash: dispatch.requestHash,
        offer: draft.offer, offerVersion: draft.version, observation: null, dispatch });
      result.state = dispatch.action === "apply" ? "submitted" : dispatch.action === "cancel" ? "cancelling" : result.state;
      result.draft = null;
    } else {
      const request = result.requests.find(entry => entry.id === parsed.requestId);
      if (!request) throw insuranceInconsistent();
      if (parsed.kind === "unknown") {
        if (request.status === "observed") throw insuranceInconsistent();
        request.status = "unknown";
      } else {
        const observation = parsed.observation;
        assertInsuranceObservation(request, observation, row.recordedAt.toISOString(), precedingInsuranceSequence(result, request.id));
        request.status = "observed"; request.observation = observation;
        if (observation.outcome === "accepted") {
          result.policy = observation.policy;
          result.state = request.action === "cancel" ? "cancelled" : "insured";
        } else if (observation.outcome === "rejected") result.state = result.policy ? "insured" : "rejected";
      }
    }
    result.revision = row.revision; result.fingerprint = fingerprint;
  }
  return result;
}

function precedingInsuranceSequence(record: InsuranceRecord, requestId: string) {
  let sequence = 0;
  for (const request of record.requests) {
    if (request.id === requestId) return sequence;
    sequence = Math.max(sequence, request.observation?.sequence ?? 0);
  }
  throw insuranceInconsistent();
}

export function assertInsuranceObservation(request: InsuranceRecord["requests"][number], observation: z.infer<typeof insuranceObservation>,
  recordedAt = new Date().toISOString(), precedingSequence = request.dispatch.priorPolicy?.sequence ?? 0) {
  const { dispatch, offer } = request, previous = request.observation;
  if (observation.requestId !== request.id || observation.requestHash !== request.requestHash
    || hash(observation.binding) !== hash(request.binding) || Date.parse(observation.occurredAt) > Date.parse(observation.observedAt)
    || Date.parse(observation.occurredAt) < Date.parse(request.createdAt)
    || Date.parse(observation.observedAt) > Date.parse(recordedAt) || observation.sequence <= precedingSequence
    || dispatch.priorPolicy && observation.externalApplicationId !== dispatch.priorPolicy.externalApplicationId
    || previous && (observation.externalApplicationId !== previous.externalApplicationId || observation.sequence <= previous.sequence
      || previous.outcome !== "pending")) throw insuranceInconsistent();
  const policy = observation.policy;
  if (observation.outcome !== "accepted") { if (policy) throw insuranceInconsistent(); return; }
  if (!policy || policy.externalApplicationId !== observation.externalApplicationId || policy.currency !== offer.currency
    || policy.sequence !== observation.sequence || Date.parse(policy.issuedAt) > Date.parse(observation.observedAt)
    || !insuranceSameProduct(policy.product, offer.product) || policy.subjects.length !== offer.subjects.length
    || policy.subjects.some((subject, index) => !insuranceSameCoveredSubject(subject, offer.subjects[index]))
    || hash(policy.policyholder) !== hash(offer.policyholder) || hash(policy.insured) !== hash(offer.insured)
    || hash(policy.beneficiary) !== hash(offer.beneficiary) || policy.region !== offer.region
    || policy.premium !== offer.premium || policy.sumInsured !== offer.sumInsured || policy.deductible !== offer.deductible
    || !insuranceSameTime(policy.coverageFrom, offer.coverageFrom) || !insuranceSameTime(policy.coverageTo, offer.coverageTo)
    || !insuranceSameTime(policy.effectiveAt, dispatch.plan.effectiveAt)
    || (dispatch.action === "cancel") !== (policy.cancelledAt !== null)) throw insuranceInconsistent();
  const before = dispatch.priorPolicy;
  if (policy.cancelledAt && (Date.parse(policy.cancelledAt) < Date.parse(dispatch.plan.effectiveAt)
    || Date.parse(policy.cancelledAt) > Date.parse(observation.occurredAt))) throw insuranceInconsistent();
  if (before && (policy.policyNo !== before.policyNo || policy.limitId !== before.limitId
    || policy.externalApplicationId !== before.externalApplicationId || policy.sequence <= before.sequence
    || policy.product.insurer.id !== before.product.insurer.id || policy.currency !== before.currency
    || dispatch.action === "amend" && !before.product.changeSupported
    || dispatch.action === "cancel" && !before.product.cancellationSupported)) throw insuranceInconsistent();
}

/** 查询和已验签回调共用原事件核对。重复返回原修订，乱序只读较新事实，事件号或原序号异文均拒绝。 */
export async function recordInsuranceObservation(tx: Prisma.TransactionClient, scope: InsuranceScope, actorId: string,
  record: InsuranceRecord, requestId: string, value: unknown): Promise<InsuranceCallbackReceipt> {
  const observation = insuranceObservation.safeParse(value).data;
  const request = record.requests.find(entry => entry.id === requestId);
  if (!observation || !request || hash(insuranceScope(record)) !== hash(insuranceScope(scope))) throw insuranceInconsistent();
  // 批改拒绝也占原保险人的序号，下一申请不能只以上次承保版作为下限。
  const precedingSequence = precedingInsuranceSequence(record, requestId);
  // 重复回读仍核原申请和核验时刻；新观察的精确时序在原收据比对后另行校验。
  assertInsuranceObservation({ ...request, observation: null }, observation, undefined, precedingSequence);
  const content = (entry: z.infer<typeof insuranceObservation>) => hash({ ...entry, observedAt: undefined });
  const reference = { orderId: scope.orderId, insuranceId: record.id, requestId, eventId: observation.eventId, sequence: observation.sequence };
  for (const row of record.events) {
    const body = eventBody.parse(row.body);
    if (body.kind !== "observation" || body.observation.externalApplicationId !== observation.externalApplicationId
      || hash(body.observation.binding) !== hash(observation.binding)) continue;
    const sameEvent = body.observation.eventId === observation.eventId;
    const sameSequence = body.observation.sequence === observation.sequence;
    if (!sameEvent && !sameSequence) continue;
    if (!sameEvent || !sameSequence || body.requestId !== requestId
      || content(body.observation) !== content(observation)) throw insuranceInconsistent();
    // observedAt 可由本次核验更新，仍只复读原收据，不以新精度规则改写已存历史。
    return { ...reference, status: "recorded", revision: row.revision, recordedAt: row.recordedAt.toISOString() };
  }
  // 未见事件即使低序迟到，也须先核原申请与精确时序，不能把矛盾观察当作普通过时回执。
  const recordedAt = new Date().toISOString(), policy = observation.policy;
  assertInsuranceObservation({ ...request, observation: null }, observation, recordedAt, precedingSequence);
  if (insuranceCompareTime(observation.occurredAt, observation.observedAt) > 0
    || insuranceCompareTime(observation.occurredAt, request.createdAt) < 0
    || insuranceCompareTime(observation.observedAt, recordedAt) > 0
    || policy && (insuranceCompareTime(policy.issuedAt, observation.observedAt) > 0
      || policy.cancelledAt !== null && (insuranceCompareTime(policy.cancelledAt, request.dispatch.plan.effectiveAt) < 0
        || insuranceCompareTime(policy.cancelledAt, observation.occurredAt) > 0))) throw insuranceInconsistent();
  const previous = request.observation;
  if (previous && observation.sequence < previous.sequence) {
    if (previous.externalApplicationId !== observation.externalApplicationId) throw insuranceInconsistent();
    const last = record.events.at(-1);
    if (!last) throw insuranceInconsistent();
    return { ...reference, status: "superseded", revision: record.revision, recordedAt: last.recordedAt.toISOString() };
  }
  assertInsuranceObservation(request, observation, recordedAt, precedingSequence);
  const appended = await appendInsuranceEvent(tx, scope, record.id, actorId, record, { kind: "observation", requestId, observation });
  return { ...reference, status: "recorded", revision: appended.revision, recordedAt: appended.recordedAt };
}

export async function appendInsuranceEvent(tx: Prisma.TransactionClient, scope: InsuranceScope, id: string, actor: string,
  before: InsuranceRecord | null, body: InsuranceEventBody, requestHash: string | null = null) {
  const revision = (before?.revision ?? 0) + 1, recordedAt = new Date();
  if (revision > insuranceEventLimit) throw new ConflictException("原保险申请已达逐修订核验上限，请保留原申请号核对");
  const operationId = body.kind === "prepare" || body.kind === "submit" ? body.command.operationId : null;
  const facts = { revision, kind: body.kind, operationId, recordedBy: actor, recordedAt,
    requestHash, previousHash: before?.fingerprint ?? null, body };
  const fingerprint = eventFingerprint(scope, id, facts);
  const { tenantId, workspaceId, orderId } = scope;
  const count = before
    ? await tx.$executeRaw(sql`UPDATE rental_insurance_records SET revision=${revision},"updatedAt"=${recordedAt}
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "orderId"=${orderId} AND id=${id}::uuid AND revision=${before.revision}`)
    : await tx.$executeRaw(sql`INSERT INTO rental_insurance_records ("tenantId","workspaceId","orderId",id,revision,"createdBy","createdAt","updatedAt")
      VALUES (${tenantId},${workspaceId},${orderId},${id}::uuid,${revision},${actor},${recordedAt},${recordedAt}) ON CONFLICT DO NOTHING`);
  if (count !== 1) throw insuranceInconsistent();
  await tx.$executeRaw(sql`INSERT INTO rental_insurance_events
    ("tenantId","workspaceId","orderId","insuranceId",revision,kind,"operationId","recordedBy","recordedAt","requestHash","previousHash",fingerprint,body)
    VALUES (${tenantId},${workspaceId},${orderId},${id}::uuid,${revision},${body.kind},${operationId},${actor},${recordedAt},
      ${requestHash},${facts.previousHash},${fingerprint},CAST(${JSON.stringify(body)} AS JSONB))`);
  return { revision, recordedAt: recordedAt.toISOString(), eventFingerprint: fingerprint };
}
