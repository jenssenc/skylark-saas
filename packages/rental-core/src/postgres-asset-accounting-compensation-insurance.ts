/** 经营赔偿只读原保险交易及分款。沿原案、原单和保险财务读权取证，逐项份额缺证保持未知。 */
import { ConflictException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { AssetCompensation, AssetCompensationInsuranceFund } from "./asset-accounting-compensation";
import { CLAIM_VERIFY } from "./insurance-claim";
import { claimPolicyVersionAtIncident, paymentIdentity } from "./insurance-claim-evidence";
import { insuranceClaimFundEvidence } from "./insurance-claim-fund-link-evidence";
import { projectClaimFundScope } from "./insurance-claim-fund-projection";
import type { inspectionClaimBook } from "./postgres-inspection-claims";
import { claimPaymentEvidence, claimPaymentFacts, claimTransactionDigest, readClaimLedger, type ClaimLedger } from "./postgres-insurance-claims";
import { claimFundEvents, claimFundLinks, type ClaimFundLedger } from "./postgres-insurance-claim-fund-links";
import { readRentalInsurance, type InsuranceEventBody, type InsuranceRecord } from "./postgres-rental-insurance";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { INSURANCE_VIEW } from "./rental-insurance";
import { insuranceCompareTime } from "./rental-insurance-policy";
import { sumMoney } from "./money";

type Scope = { tenantId: string; workspaceId: string; orderId: string };
type Book = Awaited<ReturnType<typeof inspectionClaimBook>>;
export type CompensationFundLedgerReader = (subject: { caseId: string; insuranceId: string | null }) => Promise<ClaimFundLedger>;
const sourceKey = (source: AssetCompensation["source"]) => JSON.stringify([source.inspectionId, source.exceptionIndex]);
const invalid = () => new ConflictException("赔偿保险原款、原保单或逐项分款无法完整核对");

// 核款可选择后续申请中的同一原款。首次登记保持稳定，当前核款和分款另沿 basisRecordedAt 截止。
function paymentRegistrations(ledger: ClaimLedger) {
  const origins = new Map<string, { recordedAt: string; requestId: string; version: string; revision: number }>();
  for (const observation of ledger.observations.values()) for (const payment of observation.evidence.payments) {
    const current = ledger.payments.get(payment.transactionId);
    if (!current || hash(current) !== hash(payment)) throw invalid();
    const origin = { recordedAt: observation.receipt.recordedAt, requestId: observation.evidence.requestId, revision: observation.receipt.revision,
      version: claimTransactionDigest(observation.evidence, payment) };
    const previous = origins.get(payment.transactionId);
    if (!previous || origin.revision < previous.revision) origins.set(payment.transactionId, origin);
  }
  return origins;
}

// 事故后的无关保单修订不参与本笔依据。回溯生效的批改及仍待核的申请继续限制原事故。
function policyBasis(record: InsuranceRecord, incidentAt: string) {
  const requests = new Set(record.requests.filter(request => {
    if (insuranceCompareTime(request.dispatch.plan.effectiveAt, incidentAt) <= 0) return true;
    const policy = request.observation?.policy;
    return request.observation?.outcome === "accepted" && policy !== null && policy !== undefined
      && insuranceCompareTime(policy.cancelledAt ?? policy.effectiveAt, incidentAt) <= 0;
  }).map(request => request.id));
  const events = record.events.filter(event => {
    const body = event.body as InsuranceEventBody;
    return "requestId" in body && requests.has(body.requestId);
  });
  return { version: hash(events.map(event => event.fingerprint)),
    revision: events.length ? Math.max(...events.map(event => event.revision)) : null,
    recordedAt: events.length ? Math.max(...events.map(event => event.recordedAt.getTime())) : null };
}

// 无人工分款时，唯一损失推断依赖历次申请的标的清单。同一清单重复补件不改变原归属依据。
function lossRequestBasis(ledger: ClaimLedger) {
  const versions = new Map<string, { revision: number; recordedAt: number }>();
  for (const application of ledger.applications.values()) {
    const version = hash(application.request.losses.map(loss => hash([loss.source, loss.allocationId,
      loss.itemGroupId, loss.assetId, loss.quantity])).sort());
    if (!versions.has(version)) versions.set(version, { revision: application.revision, recordedAt: Date.parse(application.sentAt) });
  }
  const proofs = [...versions].sort(([a], [b]) => a.localeCompare(b));
  return { version: hash(proofs), revision: Math.max(0, ...proofs.map(([, proof]) => proof.revision)),
    recordedAt: Math.max(0, ...proofs.map(([, proof]) => proof.recordedAt)) };
}

/** 调用方已核原订单、案件和地点；分款读口再核当前保险、财务及核款权限，整片使用原事务。 */
export async function attachInsuranceCompensationFunds(tx: Prisma.TransactionClient, scope: Scope, book: Book,
  result: AssetCompensation[], has: (code: string) => boolean, readLinks: CompensationFundLedgerReader) {
  for (const row of result) row.insuranceFunds = null;
  if (!has(INSURANCE_VIEW) || !has(CLAIM_VERIFY)
    || !has("rental-os:finance:view") && !has("rental-os:finance:reconcile")) {
    for (const row of result) row.gaps.push("compensation_insurance_funds_restricted");
    return;
  }
  // 无分款的实际交易也须返回待核，不能以关联表为空推定保险没有到账。
  const subjects = await tx.$queryRaw<Array<{ caseId: string; insuranceId: string; limitKey: string | null }>>(sql`
    SELECT "caseId","insuranceId"::text AS "insuranceId",MIN("limitKey") AS "limitKey" FROM (
      SELECT "caseId","insuranceId","limitKey" FROM rental_insurance_claim_events
      WHERE "tenantId"=${scope.tenantId} AND "workspaceId"=${scope.workspaceId} AND "orderId"=${scope.orderId}
      UNION ALL SELECT "caseId","insuranceId",NULL::text AS "limitKey" FROM ${claimFundEvents} AS events
      WHERE "tenantId"=${scope.tenantId} AND "workspaceId"=${scope.workspaceId} AND "orderId"=${scope.orderId}
        AND "insuranceId" IS NOT NULL
    ) AS subjects GROUP BY "caseId","insuranceId" ORDER BY "caseId","insuranceId" LIMIT 401`);
  if (subjects.length > 400) throw new ConflictException("赔偿保险原款超过完整读取上限");
  const byCase = new Map<string, AssetCompensation[]>();
  for (const row of result) {
    row.insuranceFunds = [];
    if (row.caseId) {
      const items = byCase.get(row.caseId) ?? [];
      items.push(row); byCase.set(row.caseId, items);
    }
  }
  for (const { caseId, insuranceId, limitKey } of subjects) {
    const group = book.groups.get(caseId), items = byCase.get(caseId);
    if (!group) throw invalid();
    if (!items?.length) continue;
    const actor = { ...scope, caseId, insuranceId };
    // 先走原分款授权，读取保单原件不依赖当前配置、适配者可用性或外部查询。
    const links = await readLinks({ caseId, insuranceId }), insurance = await readRentalInsurance(tx, actor, insuranceId);
    if (!insurance) throw invalid();
    // 限额索引只用于选取同池原账，正式读取仍核原申请、官方收据及连续修订。
    const { ledger } = await readClaimLedger(tx, actor, limitKey ?? undefined);
    if ((ledger.limitKey ?? null) !== limitKey) throw invalid();
    const payments = claimPaymentFacts(ledger).map(payment => ({ ...payment,
      conflict: ledger.paymentConflicts.has(payment.transactionId)
        || payment.originalTransactionId !== null && ledger.paymentConflicts.has(payment.originalTransactionId) }));
    const paymentById = new Map(payments.map(payment => [payment.transactionId, payment]));
    const registrations = paymentRegistrations(ledger);
    const cashBases = new Map<string, { revision: number; recordedAt: number; facts: unknown[] }>();
    for (const payment of payments) {
      const registration = registrations.get(payment.transactionId);
      if (!registration) throw invalid();
      const check = ledger.paymentChecks.get(payment.transactionId);
      cashBases.set(payment.transactionId, { revision: Math.max(registration.revision, check?.revision ?? 0),
        recordedAt: Math.max(Date.parse(registration.recordedAt), Date.parse(payment.verifiedAt ?? registration.recordedAt)),
        facts: [registration, check ?? null, payment.verifiedAt, payment.conflict] });
    }
    const localRootEvents = new Map<string, string[]>();
    for (const event of links.events) {
      const fingerprints = localRootEvents.get(event.rootKey) ?? [];
      fingerprints.push(event.fingerprint);
      localRootEvents.set(event.rootKey, fingerprints);
    }
    const localRootVersions = new Map([...localRootEvents].map(([key, fingerprints]) => [key, hash(fingerprints)]));
    const requestedLosses = lossRequestBasis(ledger);
    const policyBases = new Map<string, ReturnType<typeof policyBasis>>();
    const policyFor = (requestId: string) => {
      let basis = policyBases.get(requestId);
      if (!basis) {
        const application = ledger.applications.get(requestId);
        if (!application) throw invalid();
        basis = policyBasis(insurance, application.request.incidentAt);
        policyBases.set(requestId, basis);
      }
      return basis;
    };
    const projected = projectClaimFundScope(actor, hash([insurance.fingerprint, ledger.fingerprint]), ledger, payments,
      group.items, { customerFunds: null, partner: null, currency: book.view.currency }, claimFundLinks(actor, links));
    for (const line of projected.allocations) {
      if (line.reference.kind !== "insurance_transaction") continue;
      const payment = paymentById.get(line.reference.transactionId), registration = registrations.get(line.reference.transactionId);
      if (!payment || !registration) throw invalid();
      const original = claimPaymentEvidence(ledger, payment.requestId, payment.transactionId, payment.transactionVersion);
      const application = ledger.applications.get(original.request.requestId);
      const first = claimPaymentEvidence(ledger, registration.requestId, payment.transactionId, registration.version);
      const firstApplication = ledger.applications.get(first.request.requestId);
      if (!application || !firstApplication) throw invalid();
      const key = hash(["insurance_transaction", paymentIdentity(original.request, payment.transactionId)]);
      const linked = links.current.get(key), gaps = new Set(line.gaps);
      const rootKey = hash(["insurance_transaction", paymentIdentity(original.request, payment.originalTransactionId ?? payment.transactionId)]);
      // 每笔追回分别绑定自身及对应原款的首次登记与核款依据。
      const cashEvidence = [cashBases.get(payment.transactionId)!];
      if (payment.originalTransactionId !== null) {
        const originalBasis = cashBases.get(payment.originalTransactionId);
        if (!originalBasis) throw invalid();
        cashEvidence.push(originalBasis);
      }
      const policy = policyFor(original.request.requestId), firstPolicy = policyFor(first.request.requestId);
      const root = links.insuranceRoots?.get(rootKey);
      // 全组指纹与本账原件完全一致时，才能使用本账逐笔时点。跨案组继续核原共享依据。
      const localRoot = root !== undefined && root.version === localRootVersions.get(rootKey);
      const originalLink = payment.originalTransactionId !== null ? links.current.get(rootKey) : undefined;
      const inferred = !links.current.has(rootKey) ? requestedLosses : null;
      const localRecordedAt = Math.max(...cashEvidence.map(basis => basis.recordedAt),
        policy.recordedAt ?? 0, firstPolicy.recordedAt ?? 0, inferred?.recordedAt ?? 0,
        linked ? Date.parse(linked.recordedAt) : 0, originalLink ? Date.parse(originalLink.recordedAt) : 0,
        localRoot && root.correctionRequired ? Date.parse(root.recordedAt) : 0);
      // 他案原件参与守恒，但具体时间不属于本案投影。无法用本案已知时点覆盖时保留历史待核。
      const basisRecordedAt = payment.conflict || root && !localRoot && Date.parse(root.recordedAt) > localRecordedAt
        ? null : new Date(localRecordedAt).toISOString();
      if (line.currency !== book.view.currency) gaps.add("fund_currency_conflict");
      if (!claimPolicyVersionAtIncident(insurance, { policy: application.policy, binding: original.request.binding,
        incidentAt: original.request.incidentAt }) || !claimPolicyVersionAtIncident(insurance, { policy: firstApplication.policy,
        binding: first.request.binding, incidentAt: first.request.incidentAt })) gaps.add("insurance_policy_source_changed");
      if (root?.correctionRequired) gaps.add("fund_links_require_correction");
      if (linked && !root) gaps.add("fund_links_unverified");
      if (basisRecordedAt === null) gaps.add("insurance_fund_history_unverified");
      if (linked && linked.caseRevision !== group.target.revision) gaps.add("fund_link_source_changed");
      if (line.verified) {
        const evidence = insuranceClaimFundEvidence(actor, line, ledger, null);
        if (linked && hash(linked.body.source) !== hash(evidence)) gaps.add("fund_link_source_changed");
      }
      // 本账已核平的原款组使用逐笔版本，超占及跨案组继续绑定全组依据。
      const rootVersion = localRoot && !root.correctionRequired ? null : root?.version ?? null;
      const linkVersion = hash([cashEvidence.map(basis => basis.facts), policy.version, firstPolicy.version, inferred?.version ?? null,
        rootVersion, linked?.fingerprint ?? null, originalLink?.fingerprint ?? null, line, [...gaps].sort()]);
      for (const item of items) {
        const parts = line.allocations.filter(part => sourceKey(part.source) === sourceKey(item.source));
        const allocations: AssetCompensationInsuranceFund["allocations"] = linked?.body.input.allocations
          .filter(part => sourceKey(part.source) === sourceKey(item.source)).map(part => ({ revision: linked.revision,
            recordedAt: linked.recordedAt, inspectionRevision: part.inspectionRevision, amount: part.amount,
            purpose: part.purpose, contractReference: linked.body.input.contractReference })) ?? [];
        const fund: AssetCompensationInsuranceFund = { caseId, insuranceId,
          requestId: registration.requestId, policyVersion: firstApplication.policy.policyVersion,
          insuranceRevision: Math.max(policy.revision ?? 0, firstPolicy.revision ?? 0) || null,
          claimRevision: Math.max(...cashEvidence.map(basis => basis.revision), inferred?.revision ?? 0),
          transactionId: payment.transactionId, originalTransactionId: payment.originalTransactionId,
          transactionVersion: registration.version, beneficiary: payment.beneficiary, direction: payment.direction,
          currency: payment.currency, transactionAmount: payment.amount, allocatedAmount: line.verified && !gaps.size
            ? sumMoney(parts.map(part => part.amount)) : null, occurredAt: payment.occurredAt, recordedAt: registration.recordedAt,
          verifiedAt: payment.verifiedAt, basisRecordedAt, linkRecordedAt: linked?.recordedAt ?? null, linkVersion,
          allocations, gaps: [...gaps].sort() };
        item.insuranceFunds!.push(fund);
      }
    }
  }
  for (const item of result) {
    item.insuranceFunds!.sort((a, b) => JSON.stringify([a.caseId, a.insuranceId, a.transactionId])
      .localeCompare(JSON.stringify([b.caseId, b.insuranceId, b.transactionId])));
    if (item.insuranceFunds!.some(fund => fund.gaps.length)) item.gaps.push("compensation_insurance_funds_unverified");
  }
}
