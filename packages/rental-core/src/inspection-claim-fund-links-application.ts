/** 普通案件在原订单事务内登记分款，复用原款互斥和官方收据。结案可补关联，原责任及资金保持原办理。 */
import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { isPrismaKnownRequestError } from "@rental-os/platform-server/prisma-runtime";
import type { RentalApplication } from "./application";
import { assetProfileId } from "./asset-operating-profile";
import { CLAIM_VERIFY } from "./insurance-claim";
import { claimOperationId, type InspectionClaimFundsView } from "./inspection-claims";
import { inspectionClaimFundLink, type InspectionClaimFundAllocationView, type InspectionClaimFundLinks,
  type InspectionClaimFundOriginal } from "./inspection-claim-fund-links";
import { readInspectionClaimFunds } from "./inspection-claim-funds";
import type { InsuranceClaimSourceReads } from "./insurance-claim-application";
import { projectInspectionClaimFunds, claimFundReferenceKey, reconciledCustomerFundGaps } from "./insurance-claim-fund-projection";
import { readRentCashOccupation, type RentCashOccupationReader } from "./postgres-rent-cash-occupation";
import { customerClaimFundEvidence } from "./insurance-claim-fund-link-evidence";
import { appendClaimFundLink, claimFundAccess, claimFundAction, claimFundLinks, claimFundOperationKey, claimFundRequest,
  readClaimFundLedger, readClaimFundOriginal, rejectedClaimFundLink, type CaseFundIdentity, type CaseFundStored }
  from "./postgres-insurance-claim-fund-links";
import type { inspectionClaimBook, ClaimScope } from "./postgres-inspection-claims";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { getRentalHumanRequestIdentity } from "./server-fact-context";

type Tx = Prisma.TransactionClient;
type Book = Awaited<ReturnType<typeof inspectionClaimBook>>;
type Run = <T>(orderId: string, mode: "read" | "write" | "original",
  work: (tx: Tx, actor: ClaimScope, book: Book) => Promise<T>) => Promise<T>;
type Services = Pick<RentalApplication, "foundation"> & InsuranceClaimSourceReads;
const same = (a: unknown, b: unknown) => hash(a) === hash(b);
const changed = () => new ConflictException("原资金、损失或分款依据已变化，请读取当前原件后核原号");

export class InspectionClaimFundLinksApplication {
  constructor(private readonly services: Services, private readonly run: Run) {}

  private rental(scope: CaseFundIdentity): RentCashOccupationReader {
    return tx => readRentCashOccupation(tx, scope, (tenantId, workspaceId, orderId, originalTx) =>
      this.services.foundation.funding.readOrderExplanationFacts(tenantId, workspaceId, orderId, originalTx));
  }

  private scope(actor: ClaimScope, book: Book, caseId: string): CaseFundIdentity {
    if (!assetProfileId.safeParse(caseId).success) throw new BadRequestException("请核对原争议案件号");
    if (!book.groups.has(caseId)) throw new NotFoundException("当前订单未找到该争议案件");
    return { tenantId: actor.tenantId, workspaceId: actor.workspaceId, orderId: book.view.orderId, caseId, insuranceId: null };
  }

  private async load(tx: Tx, actor: ClaimScope, book: Book, caseId: string, funds?: InspectionClaimFundsView) {
    const scope = this.scope(actor, book, caseId), current = claimFundAccess(tx, scope);
    const { insuranceId: _, ...fundScope } = scope;
    const source = funds ?? await readInspectionClaimFunds(tx, fundScope, book,
      this.services.foundation.funding, this.services.insuranceClaimPartnerSources);
    const ledger = await readClaimFundLedger(tx, scope, { allowCorrection: true, rental: this.rental(scope) });
    const links = claimFundLinks(scope, ledger);
    if (ledger.correctionRequired) links.correctionRequired = true;
    const projected = projectInspectionClaimFunds(scope, source.sourceVersion, book.groups.get(caseId)!.items,
      { customerFunds: source.customerFunds, partner: source.partner, currency: source.currency }, links);
    const reconciled = reconciledCustomerFundGaps(source.customerFunds, projected.allocations,
      !ledger.correctionRequired && !!projected.linkSourceVersion && !projected.gaps.includes("fund_link_source_changed"),
      [...source.gaps, ...projected.gaps]);
    const view: InspectionClaimFundAllocationView = { orderId: scope.orderId, caseId, caseRevision: source.caseRevision,
      currency: source.currency, sourceVersion: hash([source.sourceVersion, links.sourceVersion, projected.sourceVersion]),
      links, allocations: projected.allocations, losses: projected.losses, gaps: reconciled.gaps };
    current();
    return { scope, ledger, source, view, reconciled };
  }

  /** 已有案件资金读者保持原投影。分款明细只在同次当前核款权下追加。 */
  async readFunds(tx: Tx, actor: ClaimScope, book: Book, caseId: string): Promise<InspectionClaimFundsView> {
    const scope = this.scope(actor, book, caseId);
    const { insuranceId: _, ...fundScope } = scope;
    const source = await readInspectionClaimFunds(tx, fundScope, book,
      this.services.foundation.funding, this.services.insuranceClaimPartnerSources);
    const identity = getRentalHumanRequestIdentity();
    if (!identity?.permissions?.some(code => code === "*" || code === CLAIM_VERIFY)) return source;
    const { view, reconciled } = await this.load(tx, actor, book, caseId, source);
    return { ...source, customerFunds: reconciled.customerFunds, gaps: reconciled.gaps,
      sourceVersion: hash([source.sourceVersion, view.sourceVersion, reconciled.gaps]), allocation: view };
  }

  detail(orderId: string, caseId: string): Promise<InspectionClaimFundAllocationView> {
    return this.run(orderId, "read", async (tx, actor, book) => (await this.load(tx, actor, book, caseId)).view);
  }

  original(orderId: string, caseId: string, operationId: string): Promise<InspectionClaimFundOriginal> {
    if (!claimOperationId.safeParse(operationId).success) throw new BadRequestException("请核对分款原操作号");
    return this.run(orderId, "original", async (tx, actor, book) => {
      const scope = this.scope(actor, book, caseId), current = claimFundAccess(tx, scope);
      const saved = await this.services.foundation.receipts.find(scope.tenantId, claimFundAction,
        claimFundOperationKey(actor.userId, operationId), tx);
      if (!saved) { current(); return { status: "unknown", retryable: false }; }
      const receipt = await readClaimFundOriginal(tx, scope, actor.userId, operationId, saved);
      current();
      return receipt;
    });
  }

  record(orderId: string, caseId: string, value: unknown, header: string | undefined): Promise<InspectionClaimFundOriginal> {
    const input = inspectionClaimFundLink.safeParse(value).data;
    if (!input || input.operationId !== header) throw new BadRequestException("请核对分款原号、原款、逐项金额及合同依据");
    return this.run(orderId, "write", async (tx, actor, book) => {
      const scope = this.scope(actor, book, caseId), current = claimFundAccess(tx, scope);
      const key = claimFundOperationKey(actor.userId, input.operationId);
      const { result } = await this.services.foundation.idempotent.executeInTransaction<CaseFundStored>({
        tenantId: scope.tenantId, orderId, action: claimFundAction, key, fallbackKey: key,
        request: claimFundRequest(scope, actor.userId, input), replay: async response => {
          const saved = await this.services.foundation.receipts.find(scope.tenantId, claimFundAction, key, tx);
          if (!saved || !same(saved.response, response)) throw changed();
          await readClaimFundOriginal(tx, scope, actor.userId, input.operationId, saved);
          current();
          return saved.response as CaseFundStored;
        }, run: async () => {
          await tx.$executeRaw(sql`SAVEPOINT rental_case_fund_link`);
          try {
            const { ledger, source, view } = await this.load(tx, actor, book, caseId);
            if (view.sourceVersion !== input.sourceVersion || ledger.revision !== input.expectedRevision
              || source.currency !== input.currency) throw changed();
            const byLoss = new Map(book.groups.get(caseId)!.items.map(item => [JSON.stringify([item.inspectionId, item.exceptionIndex]), item]));
            for (const part of input.allocations) {
              const item = byLoss.get(JSON.stringify([part.source.inspectionId, part.source.exceptionIndex]));
              if (!item || item.caseId !== caseId || item.revision !== part.inspectionRevision) throw changed();
              if (part.purpose === "independent_cost" && (item.review === "pending" || item.chargeNet === null
                || item.assessed === null || !item.reviewReason))
                throw new ConflictException("独立费用须先具备原裁定、费用及明确合同依据");
            }
            const reference = claimFundReferenceKey(input.reference);
            const line = view.allocations.find(row => claimFundReferenceKey(row.reference) === reference);
            if (!line || !same(line.reference, input.reference) || line.currency !== input.currency) throw changed();
            const evidence = customerClaimFundEvidence(scope, line, source.customerFunds);
            const candidate: InspectionClaimFundLinks = { ...view.links, revision: ledger.revision + 1,
              links: [...view.links.links.filter(row => claimFundReferenceKey(row.input.reference) !== reference),
                { revision: ledger.revision + 1, recordedAt: new Date().toISOString(), input }] };
            if (candidate.links.length > 400) throw new ConflictException("原分款交易已达完整核对范围");
            const projected = projectInspectionClaimFunds(scope, source.sourceVersion, book.groups.get(caseId)!.items,
              { customerFunds: source.customerFunds, partner: source.partner, currency: source.currency }, candidate);
            const checked = projected.allocations.find(row => claimFundReferenceKey(row.reference) === reference);
            if (!checked || !checked.verified || checked.unassignedAmount || checked.gaps.some(gap =>
              !ledger.correctionRequired || gap !== "original_fund_allocation_overdrawn")) throw changed();
            const saved = await appendClaimFundLink(tx, scope, actor.userId, ledger, source.caseRevision, 0, input, evidence);
            current();
            await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_case_fund_link`);
            return saved;
          } catch (error) {
            if (!(error instanceof ConflictException) && !(error instanceof BadRequestException)) throw error;
            current();
            await tx.$executeRaw(sql`ROLLBACK TO SAVEPOINT rental_case_fund_link`);
            await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_case_fund_link`);
            return rejectedClaimFundLink(scope, actor.userId, input, error.message);
          }
        }
      }, tx);
      current();
      return result.receipt;
    }).catch(error => {
      if (isPrismaKnownRequestError(error) && (error.code === "P2034" || error.code === "P2002"
        || error.code === "P2010" && ["40001", "40P01", "23505"].includes(String(error.meta?.code))))
        throw new ConflictException("原分款或同源份额发生并发变化，请只核对本次原操作号");
      throw error;
    });
  }
}
