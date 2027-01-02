/** 保险核款同案勾稽。调用方已核原案、订单和地点，本读口复用原事务逐账取证，原分款及资金保持各自权威。 */
import { ConflictException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import type { InspectionClaimItem } from "./inspection-claims";
import type { InsuranceClaimDetail } from "./insurance-claim";
import { projectClaimFundScope, reconcileClaimFundScopes, type ClaimFundReconciliationSource,
  type projectInsuranceClaimFunds } from "./insurance-claim-fund-projection";
import { claimFundAccess, claimFundLinks, readCaseClaimFundLedgers } from "./postgres-insurance-claim-fund-links";
import { claimPaymentFacts, type ClaimIdentity, type ClaimLedger } from "./postgres-insurance-claims";
import { readRentalInsurance } from "./postgres-rental-insurance";
import { requestFingerprint as hash } from "./postgres-idempotency";
import type { RentCashOccupationReader } from "./postgres-rent-cash-occupation";

type Tx = Prisma.TransactionClient;
type Projection = ReturnType<typeof projectInsuranceClaimFunds>;
type Funds = Parameters<typeof projectClaimFundScope>[5];
const unavailable = () => new ConflictException("同案原保险、分款或资金依据无法完整核对");

function payments(ledger: ClaimLedger): InsuranceClaimDetail["payments"] {
  return claimPaymentFacts(ledger).map(payment => ({ ...payment,
    conflict: ledger.paymentConflicts.has(payment.transactionId)
      || payment.originalTransactionId !== null && ledger.paymentConflicts.has(payment.originalTransactionId) }));
}

/** 仅保险核款调用。普通案件原账参加勾稽，普通视图不因此取得其他保单、受益方或理赔资料。 */
export async function readInsuranceClaimFundReconciliation(tx: Tx, scope: ClaimIdentity,
  items: readonly InspectionClaimItem[], funds: Funds, current: Projection, sameLoss: readonly ClaimLedger[], rental?: RentCashOccupationReader) {
  const currentAccess = claimFundAccess(tx, scope);
  const own: ClaimFundReconciliationSource = { scope, projection: current };
  const sources: ClaimFundReconciliationSource[] = [own];
  const originals = new Map<string, ClaimLedger>();
  for (const ledger of sameLoss) {
    const request = ledger.latest?.request;
    if (!request || request.orderId !== scope.orderId || request.caseId !== scope.caseId
      || request.insuranceId === scope.insuranceId || originals.has(request.insuranceId)) throw unavailable();
    originals.set(request.insuranceId, ledger);
  }
  const versions: unknown[] = [...originals].sort(([a], [b]) => a.localeCompare(b))
    .map(([id, ledger]) => [id, ledger.fingerprint]);
  let result: ReturnType<typeof reconcileClaimFundScopes>;
  try {
    const ledgers = await readCaseClaimFundLedgers(tx, scope, [...originals.keys()], rental);
    versions.push([...ledgers].sort(([a], [b]) => (a ?? "").localeCompare(b ?? ""))
      .map(([id, ledger]) => [id, ledger.fingerprint, ledger.conservationVersion, ledger.correctionRequired]));
    for (const [id, ledger] of [...ledgers].sort(([a], [b]) => (a ?? "").localeCompare(b ?? ""))) {
      if (id === scope.insuranceId) {
        const links = claimFundLinks(scope, ledger);
        if (current.linkRevision !== links.revision || current.linkSourceVersion !== links.sourceVersion
          || !!current.correctionRequired !== ledger.correctionRequired) throw unavailable();
        continue;
      }
      if (id === null) {
        const ordinary = { ...scope, insuranceId: null }, links = claimFundLinks(ordinary, ledger);
        if (ledger.correctionRequired) links.correctionRequired = true;
        const source = { orderId: scope.orderId, caseId: scope.caseId };
        sources.push({ scope: source, projection: projectClaimFundScope(source, hash([ordinary, ledger.fingerprint]),
          null, [], items, funds, links) });
        continue;
      }
      // 同一原单的保险仍需核其独立原件和官方收据，不能用当前保单的存在替另一保单背书。
      const related = { ...scope, insuranceId: id }, insurance = await readRentalInsurance(tx, scope, id);
      if (!insurance) throw unavailable();
      const claim = originals.get(id), links = claimFundLinks(related, ledger);
      if (ledger.correctionRequired) links.correctionRequired = true;
      versions.push([id, insurance.fingerprint]);
      sources.push({ scope: related, projection: projectClaimFundScope(related,
        hash([related, insurance.fingerprint, claim?.fingerprint ?? null]), claim ?? null,
        claim ? payments(claim) : [], items, funds, links) });
    }
    result = reconcileClaimFundScopes(items, funds, sources, true);
  } catch (error) {
    if (!(error instanceof ConflictException) && !(error instanceof NotFoundException)
      && !(error instanceof ServiceUnavailableException)) throw error;
    // 范围不全时保留当前获权原款，不拼一个貌似完整的部分合计。撤权继续沿原 Forbidden 拒绝。
    result = reconcileClaimFundScopes(items, funds, [own], false);
  }
  currentAccess();
  return { ...result, sourceVersion: hash([scope, versions, result.sourceVersion]) };
}
