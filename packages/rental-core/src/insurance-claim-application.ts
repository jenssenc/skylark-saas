/** 同一案件、事故时点保单和原操作收据。受信外部调用仅在本地意图提交后进行，恢复不派第二次。 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { getRequestLocationIds } from "@rental-os/platform-server/request-identity";
import { isPrismaKnownRequestError } from "@rental-os/platform-server/prisma-runtime";
import type { RentalApplication } from "./application";
import { getRentalHumanRequestIdentity } from "./server-fact-context";
import { assetProfileId } from "./asset-operating-profile";
import { claimOperationId } from "./inspection-claims";
import { type ClaimScope, type inspectionClaimBook } from "./postgres-inspection-claims";
import { INSURANCE_VIEW, insuranceBinding, type InsuranceBinding } from "./rental-insurance";
import { insuranceScope, readInsuranceOrderSource } from "./postgres-rental-insurance-source";
import { readRentalInsurance } from "./postgres-rental-insurance";
import { CLAIM_SUBMIT, CLAIM_VERIFY, claimFundLink, insuranceClaimFundLinks, claimPaymentCheck, claimRequest, claimSubmission,
  type ClaimPaymentCheck, type ClaimSubmission, type InsuranceClaimDetail, type InsuranceClaimOriginal } from "./insurance-claim";
import type { InsuranceClaimFundLinks, InsuranceClaimFundOriginal, InsuranceClaimFundSources } from "./insurance-claim";
import { readInspectionClaimFunds, type ClaimPartnerReader } from "./inspection-claim-funds";
import { claimFundReferenceKey, projectInsuranceClaimFunds, reconciledCustomerFundGaps } from "./insurance-claim-fund-projection";
import { readRentCashOccupation, type RentCashOccupationReader } from "./postgres-rent-cash-occupation";
import { readInsuranceClaimFundReconciliation } from "./postgres-insurance-claim-fund-reconciliation";
import { insuranceClaimFundEvidence } from "./insurance-claim-fund-link-evidence";
import { appendClaimFundLink, claimFundAccess, claimFundAction, claimFundLinks, claimFundOperationKey,
  claimFundRequest, readClaimFundLedger, readClaimFundOriginal, rejectedClaimFundLink,
  type ClaimFundLedger, type ClaimFundStored } from "./postgres-insurance-claim-fund-links";
import type { InsuranceClaimRequest, InsuranceClaimResult } from "./insurance-claim-ports";
import type { InsuranceCallbackRequest, RentalInsuranceProvider } from "./rental-insurance-ports";
import type { RentalIndustryEntitlement } from "./industry-entitlements";
import { receiveInsuranceClaimCallback } from "./insurance-claim-callback";
import { waitForInsuranceProvider } from "./rental-insurance-provider-wait";
import { claimCoverage } from "./insurance-claim-source";
import { claimHistory, claimMaterialSelection } from "./insurance-claim-history";
import { claimMismatch, netClaimPayments } from "./insurance-claim-evidence";
import { appendClaim, claimAction, claimKey, claimPaymentFacts, claimRequestDigest, commandInput, readClaimLedger,
  recordClaimObservation, type ClaimIdentity, type ClaimStored } from "./postgres-insurance-claims";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { sumMoney } from "./money";
import { claimChargeReduction, type ClaimReductionOriginal } from "./insurance-claim";
import { applyClaimReduction, readReduction, reductionAction, reductionBasis, reductionRequest, refusedReduction,
  type ClaimChargeWriter, type ReductionStored } from "./postgres-insurance-claim-reduction";

type Tx = Prisma.TransactionClient;
type Book = Awaited<ReturnType<typeof inspectionClaimBook>>;
type Run = <T>(orderId: string, mode: "write" | "original" | "read", work: (tx: Tx, actor: ClaimScope, book: Book) => Promise<T>) => Promise<T>;
/** 合作仓储由原应用装配注入，读取沿理赔当前事务和合作域本身的授权。 */
export interface InsuranceClaimSourceReads {
  /** 仅原装配可交付检查费用裁定服务，旧宿主缺少此能力时仍可查原核款。 */
  chargeWriter?: ClaimChargeWriter;
  insuranceClaimPartnerSources?: ClaimPartnerReader;
  /** 原写入方在同事务核官方回执、跨案份额和当前读权，只返回每笔原交易的当前分款版。 */
  insuranceClaimFundLinks?: (tx: Tx, scope: ClaimIdentity) => Promise<InsuranceClaimFundLinks | null>;
}
type Services = Pick<RentalApplication, "foundation" | "claimMaterials"> & InsuranceClaimSourceReads & { entitlement: RentalIndustryEntitlement<Tx> };
type Intent = { request: InsuranceClaimRequest; originVersion: string; userId: string };
type QuerySource = { request: InsuranceClaimRequest; scope: ClaimIdentity; userId: string };
type Params = Pick<ClaimIdentity, "orderId" | "insuranceId" | "caseId">;
const uuid = z.string().uuid();
const scopeOf = (actor: ClaimScope, p: Params): ClaimIdentity => ({ tenantId: actor.tenantId, workspaceId: actor.workspaceId,
  orderId: p.orderId, insuranceId: p.insuranceId, caseId: p.caseId });
const known = (values: (number | null)[]) => !values.length || values.some(value => value === null) ? null : sumMoney(values as number[]);
const absent = () => new NotFoundException("当前原单范围未找到对应案件和保单");
const denied = () => new ForbiddenException("当前缺少理赔、原件或对外材料许可");
const has = (code: string) => !!getRentalHumanRequestIdentity()?.permissions?.some(p => p === code || p === "*");
const same = (a: unknown, b: unknown) => hash(a) === hash(b);

// 只有原核款入口可查看待更正的原分款。跨案仅带版本摘要，不返回他案明细。
function reviewLinks(scope: ClaimIdentity, ledger: ClaimFundLedger): InsuranceClaimFundLinks {
  const links = claimFundLinks(scope, ledger);
  return ledger.correctionRequired ? { ...links, correctionRequired: true } : links;
}

export class InsuranceClaimApplication {
  constructor(private readonly services: Services, private readonly provider: RentalInsuranceProvider | undefined, private readonly run: Run) {}

  private rental(scope: ClaimIdentity): RentCashOccupationReader {
    return tx => readRentCashOccupation(tx, scope, (tenantId, workspaceId, orderId, originalTx) =>
      this.services.foundation.funding.readOrderExplanationFacts(tenantId, workspaceId, orderId, originalTx));
  }

  private async currentFundLinks(tx: Tx, scope: ClaimIdentity): Promise<InsuranceClaimFundLinks | null> {
    const reader = this.services.insuranceClaimFundLinks;
    const supplied = reader ? await reader(tx, structuredClone(scope)) : undefined;
    if (supplied === null) return null;
    const original = reviewLinks(scope, await readClaimFundLedger(tx, scope, { allowCorrection: true, rental: this.rental(scope) }));
    if (!reader) return original;
    const checked = insuranceClaimFundLinks.safeParse(supplied).data;
    const ordered = (value: InsuranceClaimFundLinks) => [...value.links]
      .sort((a, b) => claimFundReferenceKey(a.input.reference).localeCompare(claimFundReferenceKey(b.input.reference)));
    if (!checked || !same([checked.orderId, checked.caseId, checked.insuranceId, checked.revision, ordered(checked)],
      [original.orderId, original.caseId, original.insuranceId, original.revision, ordered(original)]))
      throw new ConflictException("原分款端口与当前官方原件无法核对");
    // 存量端口的摘要未含租金占用。原事件逐项相符后，沿本次原件生成带互斥依据的新摘要。
    return checked.correctionRequired ? { ...original, correctionRequired: true } : original;
  }

  /** 宿主只可从验签回调入口调用，普通经营 API 不接收保险人结论。 */
  callback(input: InsuranceCallbackRequest) {
    return receiveInsuranceClaimCallback(this.services.entitlement, this.provider, input);
  }

  private async within<T>(p: Params, mode: "read" | "write" | "original", permission: string | undefined,
    work: (tx: Tx, scope: ClaimIdentity, actor: ClaimScope, book: Book) => Promise<T>) {
    if (!uuid.safeParse(p.insuranceId).success || !assetProfileId.safeParse(p.caseId).success) throw absent();
    return this.run(p.orderId, mode, async (tx, actor, book) => {
      if (!has(INSURANCE_VIEW) || permission && !has(permission)) throw denied();
      if (!book.groups.has(p.caseId)) throw absent();
      await this.services.foundation.coreFacts.assertFileOrderReadAccess(actor.tenantId, p.orderId, undefined, tx);
      return work(tx, scopeOf(actor, p), actor, book);
    });
  }

  private async configured(tx: Tx, scope: ClaimIdentity, binding: InsuranceBinding) {
    if (!this.provider?.claims) return false;
    const result = await this.provider.availability(tx, insuranceScope(scope), structuredClone(binding));
    return result.status === "available" && same(binding, insuranceBinding.parse(result.binding));
  }

  private async load(tx: Tx, scope: ClaimIdentity, book: Book, queryActor?: ClaimScope) {
    // 缓存只属于本次原单事务。同一绑定的多轮申请共用配置观察，各申请仍分别核披露许可。
    const configurations = new Map<string, boolean>();
    const configuredBinding = async (binding: InsuranceBinding) => {
      const key = hash(binding), known = configurations.get(key);
      if (known !== undefined) return known;
      const available = await this.configured(tx, scope, binding);
      configurations.set(key, available);
      return available;
    };
    const { orderId, insuranceId, caseId } = scope;
    const group = book.groups.get(caseId), insurance = await readRentalInsurance(tx, scope, insuranceId);
    if (!group || !insurance) throw absent();
    const order = await readInsuranceOrderSource(tx, scope);
    const coverage = claimCoverage(insurance, order, group.target, group.items);
    const { policy, binding, losses, incidentAt, limitKey } = coverage;
    // 首次报案还没有本案申请。上限取本事务核过的事故时段保单，并与同限额的历史保单一起核对。
    const basis = policy && binding && incidentAt ? { policy, binding, incidentAt } : undefined;
    const { ledger, elsewhere, elsewhereUnverified, elsewhereVersion, limitCurrency, limitVersion, sameLoss,
      limitAmount, limitAmountUnverified, limitBasisVersion, paymentOwnershipVersion }
      = await readClaimLedger(tx, scope, limitKey, basis);
    const { latest, decision, pending } = ledger;
    const gaps = [...coverage.gaps];
    const changedPolicy = !!latest && (!same(latest.policy, policy ?? null) || !same(latest.request.binding, binding ?? null)
      || latest.request.incidentAt !== incidentAt || ledger.limitKey !== coverage.limitKey);
    if (changedPolicy) gaps.push("事故时段原保单已变化，须核对首次申请");
    if (sameLoss.some(other => other.pending || !coverage.coordination?.precedingInsuranceIds.includes(other.latest!.request.insuranceId)))
      gaps.push("同一损失的其他保障、适用次序或分担待核");
    // 财务核验不授予材料读权。没有对外提交权时不返回材料引用或第三方许可。
    const canSubmit = has(CLAIM_SUBMIT), canVerify = has(CLAIM_VERIFY);
    const identity = getRentalHumanRequestIdentity();
    const canReadFiles = identity?.audience === "staff" ? group.items.every(item => has("rental-os:order:" + item.stage))
      : has("system:integration:manage");
    const materialView = canSubmit && canReadFiles ? await this.services.claimMaterials.forInsurance(tx, orderId, caseId) : undefined;
    const materials = materialView?.materials.flatMap(m => m.available && m.contentHash
      && losses.some(loss => same(loss.source, m.source)) ? [{ materialId: m.materialId, contentHash: m.contentHash, source: m.source }] : []) ?? [];
    if (canSubmit && !materials.length) gaps.push("尚无可核的报案材料");
    const configured = binding ? await configuredBinding(binding) : false;
    if (!configured) gaps.push("未取得原保险人的理赔接入许可");
    const currencyConflict = !!policy && limitCurrency !== null && policy.currency !== limitCurrency;
    if (currencyConflict) gaps.push("共享额度与事故保单币种不一致，须核对原保障");
    const balance = basis && limitKey && !changedPolicy && !currencyConflict && !limitAmountUnverified && limitAmount !== null
      ? sumMoney([limitAmount, -ledger.committedAmount, -elsewhere]) : null;
    // 未决申请不能假作零占用。原案补件和重开仍沿原外部案件办理，不再申请一份新额度。
    const remainingLimit = balance === null || balance < 0 || elsewhereUnverified || ledger.limitUnverified ? null : balance;
    const allowed: InsuranceClaimDetail["allowed"] = [];
    if (canSubmit && !gaps.length && !pending) {
      if (!latest && remainingLimit !== null && remainingLimit > 0) allowed.push("report");
      if (decision?.state === "materials_requested") allowed.push("supplement");
      if (decision?.state === "denied" || decision?.state === "closed") allowed.push("reopen");
    }
    const limitGap = limitAmountUnverified ? "共享额度的原保额、币种或批改依据待核" : "累计赔付与原保额待核";
    if (policy && remainingLimit === null) gaps.push(limitGap);
    if (!latest && remainingLimit === 0) gaps.push("同一保障的可用额度已用尽");
    // 本案先登记派发意图，随后每份材料发送前重核来源。他案换版会使意图失效，本案登记本身不会。
    const originVersion = hash([scope, order.sourceVersion, insurance.fingerprint, book.view.sourceVersion,
      group.target.revision, materialView?.sourceVersion ?? null, elsewhere, elsewhereUnverified, elsewhereVersion,
      limitBasisVersion, paymentOwnershipVersion, sameLoss.map(value => value.fingerprint), policy ?? null, losses, configured]);
    const sourceVersion = hash([originVersion, ledger.fingerprint, limitVersion, remainingLimit]);
    const payments: InsuranceClaimDetail["payments"] = canVerify ? claimPaymentFacts(ledger).map(payment => ({ ...payment,
      conflict: ledger.paymentConflicts.has(payment.transactionId)
        || payment.originalTransactionId !== null && ledger.paymentConflicts.has(payment.originalTransactionId) })) : [];
    const verified = payments.filter(row => row.verifiedAt !== null && !row.conflict);
    const total = (party: "tenant" | "order_customer" | "repairer") => {
      if (payments.some(row => row.beneficiary === party && row.conflict)) return null;
      const items = verified.filter(row => row.beneficiary === party);
      return items.length ? netClaimPayments(items) : null;
    };
    const totals = verified.length ? { tenant: total("tenant"), order_customer: total("order_customer"), repairer: total("repairer") } : null;
    const assessed = known(group.items.map(item => item.assessed)), customerCharge = known(group.items.map(item => item.chargeNet));
    const reasons: string[] = [];
    if (assessed === null || customerCharge === null) reasons.push("原核损或客户费用仍待核");
    if (decision?.decisions.some(row => {
      const item = losses.find(loss => same(loss.source, row.source));
      return item?.assessed != null && row.amount > item.assessed;
    })) reasons.push("保险人逐项核定高于原核损，请核对保障范围及独立费用");
    if (policy && remainingLimit === null) reasons.push(limitGap);
    if (payments.some(row => row.conflict)) reasons.push("赔款归属、交易时序或累计追回金额冲突，相关受益方净额待核");
    if (payments.some(row => row.verifiedAt === null)) reasons.push("尚有未核实的赔付或追回交易");
    if (totals?.tenant != null && totals.tenant > 0) {
      reasons.push("须按合同核对原债权、客户实收、押金抵扣及退款");
    }
    if (sameLoss.length) reasons.push("须与同一事件的其他保障逐项勾稽");
    if (decision?.approved != null && netClaimPayments(ledger.payments.values()) !== decision.approved)
      reasons.push("最新核定与保险人交易净额不符，须核后续支付或追回");
    let queryableRequestIds: string[] | undefined;
    if (queryActor) {
      queryableRequestIds = [];
      const claims = this.provider?.claims;
      if ((canSubmit || canVerify) && claims) {
        // 只遍历原申请，不按观察事件重复核许可；旧轮和已核定案件也可能有迟到款及追回。
        for (const { request } of ledger.applications.values()) {
          if (await configuredBinding(request.binding)
            && await claims.permits(tx, insuranceScope(scope), queryActor.userId, structuredClone(request), "query"))
            queryableRequestIds.push(request.requestId);
        }
      }
    }
    const detail: InsuranceClaimDetail = { orderId, insuranceId, caseId, sourceVersion, revision: ledger.revision,
      caseRevision: group.target.revision, insuranceRevision: insurance.revision, incidentAt, losses,
      policy: policy ? { policyNo: policy.policyNo, policyVersion: policy.policyVersion, sumInsured: policy.sumInsured,
        deductible: policy.deductible, currency: policy.currency } : null,
      recipient: policy && configured ? policy.product.insurer : null, materials, allowed, gaps,
      latestRequestId: latest?.request.requestId ?? null, pending, canVerify: canVerify && !!decision,
      // 旧客户端用 canQuery 打开最后一次申请，也必须取得该申请本身的查询许可。
      canQuery: !!latest && queryableRequestIds?.includes(latest.request.requestId) === true,
      ...(queryableRequestIds ? { queryableRequestIds } : {}),
      history: queryActor ? claimHistory(ledger, materials, canVerify)
        : ledger.history.filter(event => canVerify || event.action !== "verify_payment"),
      decision: decision ? { externalClaimId: decision.externalClaimId, state: decision.state, requirementId: decision.requirementId,
        approved: decision.approved, reason: decision.reason, observedAt: decision.observedAt, decisions: decision.decisions } : null,
      remainingLimit, payments, verified: totals,
      reconciliation: canVerify ? { assessed, customerCharge, verifiedTenantPayment: totals?.tenant ?? null,
        reviewRequired: reasons.length > 0, reasons } : null };
    return { ledger, detail, coverage, originVersion, sameLoss, changedPolicy };
  }

  detail(p: Params) {
    return this.within(p, "read", undefined, async (tx, scope, actor, book) => {
      return this.withFundSources(tx, scope, book, await this.load(tx, scope, book, actor));
    });
  }

  private async withFundSources(tx: Tx, scope: ClaimIdentity, book: Book,
    loaded: Awaited<ReturnType<InsuranceClaimApplication["load"]>>, knownLinks?: InsuranceClaimFundLinks) {
      const { detail, ledger } = loaded;
      // 原写入摘要只描述报案和核款依据。辅助账源单独投影，避免使资金读取成为报案派发的依赖。
      const identity = structuredClone(getRentalHumanRequestIdentity());
      const accessVersion = hash([identity, getRequestLocationIds()]);
      const financial = has("rental-os:finance:view") || has("rental-os:finance:reconcile");
      if (!detail.reconciliation || !financial) return detail;
      const { customerFunds, partner, gaps } = await readInspectionClaimFunds(tx, scope, book,
        this.services.foundation.funding, this.services.insuranceClaimPartnerSources);
      let links: InsuranceClaimFundLinks | null = knownLinks ?? null;
      try {
        if (!knownLinks) links = await this.currentFundLinks(tx, scope);
      } catch (error) {
        if (!(error instanceof ConflictException) && !(error instanceof ServiceUnavailableException)) throw error;
        gaps.push("fund_links_unverified");
      }
      const items = book.groups.get(scope.caseId)!.items;
      let projected: ReturnType<typeof projectInsuranceClaimFunds>;
      try {
        projected = projectInsuranceClaimFunds(detail, ledger, items, { customerFunds, partner, currency: book.view.currency }, links);
      } catch (error) {
        if (!(error instanceof ConflictException)) throw error;
        gaps.push("fund_links_unverified");
        projected = projectInsuranceClaimFunds(detail, ledger, items, { customerFunds, partner, currency: book.view.currency });
      }
      const reconciled = await readInsuranceClaimFundReconciliation(tx, scope, items,
        { customerFunds, partner, currency: book.view.currency }, projected, loaded.sameLoss, this.rental(scope));
      gaps.push(...reconciled.gaps);
      const summary = reconciledCustomerFundGaps(customerFunds, reconciled.allocations, reconciled.complete, gaps);
      const sourceGaps = summary.gaps;
      const sources: InsuranceClaimFundSources = { ...projected, sourceVersion: hash([scope, projected.sourceVersion,
        reconciled.sourceVersion, sourceGaps]), customerFunds: summary.customerFunds, partner, gaps: sourceGaps, losses: reconciled.losses,
        reconciliationAllocations: reconciled.allocations, reconciliationScope: { kind: "case_customer_and_insurance",
          complete: reconciled.complete, sourceVersion: reconciled.sourceVersion } };
      detail.reconciliation.sources = sources;
      if (this.services.chargeWriter && has("rental-os:order:fee-review")) {
        try {
          const unavailable = loaded.changedPolicy ? "事故时段保障已变化，请先核实原申请" : loaded.coverage.gaps[0] ?? null;
          sources.chargeReductions = await reductionBasis(tx, scope, book, detail, sources, unavailable);
        } catch (error) {
          if (!(error instanceof ConflictException)) throw error;
          // 原费用关系待核时仍允许按权限核回原交易。不能把一份空历史当作尚未核减。
          detail.reconciliation.reviewRequired = true;
          detail.reconciliation.reasons.push("原实赔核减依据不完整，请核对原检查和费用收据");
        }
      }
      detail.reconciliation.reviewRequired ||= sources.gaps.length > 0;
      if (sources.losses?.some(loss => loss.compensationExcess !== null && loss.compensationExcess > 0))
        detail.reconciliation.reasons.push("当前可见且有合同分款依据的同项实得超过原核损，请沿原款及费用复核");
      if (sources.gaps.length) detail.reconciliation.reasons.push("原客户资金、合作责任或保险交易仍有待核关联，请沿各自原件办理");
      if (accessVersion !== hash([getRentalHumanRequestIdentity(), getRequestLocationIds()])) throw denied();
      return detail;
  }

  async reductionOriginal(p: Params, operationId: string): Promise<ClaimReductionOriginal> {
    if (!claimOperationId.safeParse(operationId).success) throw new BadRequestException("请核对实赔核减操作号");
    return this.within<ClaimReductionOriginal>(p, "original", CLAIM_VERIFY, async (tx, scope, actor, book) => {
      if (!has("rental-os:order:fee-review")) throw denied();
      const current = claimFundAccess(tx, scope);
      const saved = await this.services.foundation.receipts.find(scope.tenantId, reductionAction, claimKey(actor.userId, operationId), tx);
      if (!saved || saved.orderId !== scope.orderId) { current(); return { status: "unknown", retryable: false }; }
      const original = await readReduction(tx, scope, actor.userId, operationId, book, saved);
      current();
      return original.receipt;
    });
  }

  reduceCharge(p: Params, raw: unknown, header: string | undefined): Promise<ClaimReductionOriginal> {
    const input = claimChargeReduction.safeParse(raw).data;
    if (!input || input.operationId !== header) throw new BadRequestException("请核对原号、原检查、实赔交易、核减金额和合同依据");
    return this.within(p, "write", CLAIM_VERIFY, async (tx, scope, actor, book) => {
      if (!has("rental-os:order:fee-review")) throw denied();
      const current = claimFundAccess(tx, scope), key = claimKey(actor.userId, input.operationId);
      const { result } = await this.services.foundation.idempotent.executeInTransaction<ReductionStored>({
        tenantId: scope.tenantId, orderId: scope.orderId, action: reductionAction, key, fallbackKey: key,
        request: reductionRequest(scope, actor.userId, input), replay: async response => {
          const saved = await this.services.foundation.receipts.find(scope.tenantId, reductionAction, key, tx);
          if (!saved || !same(saved.response, response)) throw claimMismatch();
          return readReduction(tx, scope, actor.userId, input.operationId, book, saved);
        }, run: async () => {
          const writer = this.services.chargeWriter;
          if (!writer) throw new ServiceUnavailableException("原费用裁定服务尚未接入");
          const loaded = await this.load(tx, scope, book);
          const detail = await this.withFundSources(tx, scope, book, loaded);
          current();
          // 费用行、检查修订和原收据必须同时生效。业务拒绝同样留在原操作下，失联只能查原号。
          await tx.$executeRaw(sql`SAVEPOINT rental_claim_reduction`);
          try {
            const entry = await applyClaimReduction(tx, writer, scope, actor.userId, book, detail, input);
            current();
            await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_claim_reduction`);
            return entry;
          } catch (error) {
            if (!(error instanceof ConflictException) && !(error instanceof BadRequestException)) throw error;
            await tx.$executeRaw(sql`ROLLBACK TO SAVEPOINT rental_claim_reduction`);
            await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_claim_reduction`);
            return refusedReduction(scope, actor.userId, input, error.message);
          }
        }
      }, tx);
      current();
      return result.receipt;
    }).catch(error => {
      if (isPrismaKnownRequestError(error) && (error.code === "P2034" || error.code === "P2002"
        || error.code === "P2010" && ["40001", "40P01", "23505"].includes(String(error.meta?.code))))
        throw new ConflictException("原费用或分款发生并发变化，请按原核减操作号核对");
      throw error;
    });
  }

  fundLinks(p: Params) {
    return this.within(p, "read", CLAIM_VERIFY, async (tx, scope) => {
      const current = claimFundAccess(tx, scope);
      if (!await readRentalInsurance(tx, scope, scope.insuranceId)) throw absent();
      const links = reviewLinks(scope, await readClaimFundLedger(tx, scope, { allowCorrection: true, rental: this.rental(scope) }));
      current();
      return links;
    });
  }

  async fundLinkOriginal(p: Params, operationId: string): Promise<InsuranceClaimFundOriginal> {
    if (!claimOperationId.safeParse(operationId).success) throw new BadRequestException("请核对原分款操作号");
    return this.within<InsuranceClaimFundOriginal>(p, "original", CLAIM_VERIFY, async (tx, scope, actor) => {
      const current = claimFundAccess(tx, scope), key = claimFundOperationKey(actor.userId, operationId);
      const saved = await this.services.foundation.receipts.find(scope.tenantId, claimFundAction, key, tx);
      if (!saved) { current(); return { status: "unknown", retryable: false }; }
      const receipt = await readClaimFundOriginal(tx, scope, actor.userId, operationId, saved);
      current();
      return receipt;
    });
  }

  linkFunds(p: Params, value: unknown, header: string | undefined): Promise<InsuranceClaimFundOriginal> {
    const input = claimFundLink.safeParse(value).data;
    if (!input || input.operationId !== header) throw new BadRequestException("请核对分款原号、逐项金额、合同依据及确认内容");
    return this.within(p, "write", CLAIM_VERIFY, async (tx, scope, actor, book) => {
      const current = claimFundAccess(tx, scope), key = claimFundOperationKey(actor.userId, input.operationId);
      const { result } = await this.services.foundation.idempotent.executeInTransaction<ClaimFundStored>({
        tenantId: scope.tenantId, orderId: scope.orderId, action: claimFundAction, key, fallbackKey: key,
        request: claimFundRequest(scope, actor.userId, input), replay: async response => {
          const saved = await this.services.foundation.receipts.find(scope.tenantId, claimFundAction, key, tx);
          if (!saved || !same(saved.response, response)) throw claimMismatch();
          await readClaimFundOriginal(tx, scope, actor.userId, input.operationId, saved);
          current();
          return saved.response as ClaimFundStored;
        }, run: async () => {
          await tx.$executeRaw(sql`SAVEPOINT rental_claim_fund_link`);
          try {
            const ledger = await readClaimFundLedger(tx, scope, { allowCorrection: true, rental: this.rental(scope) }), links = reviewLinks(scope, ledger);
            const loaded = await this.load(tx, scope, book), items = book.groups.get(scope.caseId)!.items;
            const detail = await this.withFundSources(tx, scope, book, loaded, links), sources = detail.reconciliation?.sources;
            if (!sources || sources.sourceVersion !== input.sourceVersion || sources.linkSourceVersion !== links.sourceVersion
              || ledger.revision !== input.expectedRevision)
              throw new ConflictException("原资金、损失或分款修订已变化，请读取当前依据");
            const byLoss = new Map(items.map(item => [JSON.stringify([item.inspectionId, item.exceptionIndex]), item]));
            for (const allocation of input.allocations) {
              const item = byLoss.get(JSON.stringify([allocation.source.inspectionId, allocation.source.exceptionIndex]));
              if (!item || item.caseId !== scope.caseId || item.revision !== allocation.inspectionRevision)
                throw new ConflictException("分款只能引用本案当前原检查异常及其修订");
              // 独立费用须由获权人员明确引用合同，并已有原裁定及费用依据；分款不能创建新费用。
              if (allocation.purpose === "independent_cost" && (item.review === "pending" || item.chargeNet === null
                || item.assessed === null || !item.reviewReason))
                throw new ConflictException("独立费用须先具备原裁定、费用及明确合同依据");
            }
            const referenceKey = claimFundReferenceKey(input.reference);
            const line = sources.allocations?.find(row => claimFundReferenceKey(row.reference) === referenceKey);
            if (!line || !same(line.reference, input.reference) || line.currency !== input.currency || input.currency !== book.view.currency)
              throw new ConflictException("当前范围未找到可核的原交易版本或币种");
            const evidence = insuranceClaimFundEvidence(scope, line, loaded.ledger, sources.customerFunds);
            const candidate: InsuranceClaimFundLinks = { ...links, revision: ledger.revision + 1,
              links: [...links.links.filter(row => claimFundReferenceKey(row.input.reference) !== referenceKey),
                { revision: ledger.revision + 1, recordedAt: new Date().toISOString(), input }] };
            if (candidate.links.length > 400) throw new ConflictException("原分款交易已达完整核对范围，请先核对原账");
            const projected = projectInsuranceClaimFunds(loaded.detail, loaded.ledger, items,
              { customerFunds: sources.customerFunds, partner: sources.partner, currency: book.view.currency }, candidate);
            const checked = projected.allocations.find(row => claimFundReferenceKey(row.reference) === referenceKey);
            // 分步减占期间退款组仍可能超占。原款锁下复核前后差额，仅允许确实减少缺口的原修订。
            if (!checked || !checked.verified || checked.unassignedAmount || checked.gaps.some(gap =>
              !ledger.correctionRequired || gap !== "original_fund_allocation_overdrawn"))
              throw new ConflictException("该笔分款与原款、逐项余额或当前损失依据不一致，请先核对原分款");
            const stored = await appendClaimFundLink(tx, scope, actor.userId, ledger, detail.caseRevision,
              loaded.ledger.revision, input, evidence);
            current();
            await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_claim_fund_link`);
            return stored;
          } catch (error) {
            if (!(error instanceof ConflictException) && !(error instanceof BadRequestException)) throw error;
            current();
            await tx.$executeRaw(sql`ROLLBACK TO SAVEPOINT rental_claim_fund_link`);
            await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_claim_fund_link`);
            return rejectedClaimFundLink(scope, actor.userId, input, error.message);
          }
        }
      }, tx);
      current();
      return result.receipt;
    }).catch(error => {
      // 事务已回滚的争用只返回可核原号的冲突；连接失联继续保留未知，不派第二次写入。
      if (isPrismaKnownRequestError(error) && (error.code === "P2034" || error.code === "P2002"
        || error.code === "P2010" && ["40001", "40P01", "23505"].includes(String(error.meta?.code))))
        throw new ConflictException("原分款或同源份额发生并发变化，请只核对本次原操作号");
      throw error;
    });
  }

  async original(p: Params, operationId: string): Promise<InsuranceClaimOriginal> {
    if (!claimOperationId.safeParse(operationId).success) throw new BadRequestException("请核对原报案操作号");
    return this.within<InsuranceClaimOriginal>(p, "original", undefined, async (tx, scope, actor) => {
      const key = claimKey(actor.userId, operationId);
      const saved = await this.services.foundation.receipts.find(scope.tenantId, claimAction, key, tx);
      if (saved?.status !== "succeeded" || saved.orderId !== scope.orderId) return { status: "unknown", retryable: false };
      const { ledger } = await readClaimLedger(tx, scope);
      const original = ledger.originals.get(key);
      if (!original) return { status: "unknown", retryable: false };
      if (!same(saved.response, original)) throw claimMismatch();
      return original.receipt;
    });
  }

  submit(p: Params, input: unknown, header: string | undefined) {
    const command = claimSubmission.safeParse(input).data;
    if (!command || command.operationId !== header) throw new BadRequestException("请核对原报案号、材料授权及确认内容");
    return this.commit(p, command);
  }

  verifyPayment(p: Params, input: unknown, header: string | undefined) {
    const command = claimPaymentCheck.safeParse(input).data;
    if (!command || command.operationId !== header) throw new BadRequestException("请核对原赔款交易及核验操作号");
    return this.commit(p, command);
  }

  private async permit(tx: Tx, scope: ClaimIdentity, actor: ClaimScope, request: InsuranceClaimRequest, purpose: "send" | "query") {
    if (!this.provider?.claims || !await this.configured(tx, scope, request.binding)
      || !await this.provider.claims.permits(tx, insuranceScope(scope), actor.userId, structuredClone(request), purpose)) throw denied();
  }

  private async commit(p: Params, command: ClaimSubmission | ClaimPaymentCheck): Promise<InsuranceClaimOriginal> {
    const required = "action" in command ? CLAIM_SUBMIT : CLAIM_VERIFY;
    const outcome = await this.within(p, "write", required, async (tx, scope, actor, book) => {
      const key = claimKey(actor.userId, command.operationId);
      let intent: Intent | undefined;
      const { result, replayed } = await this.services.foundation.idempotent.executeInTransaction<ClaimStored>({
        tenantId: actor.tenantId, orderId: scope.orderId, action: claimAction, key, fallbackKey: key,
        request: commandInput(scope, actor.userId, command), replay: async value => {
          const original = (await readClaimLedger(tx, scope)).ledger.originals.get(key);
          if (!original || !same(value, original)) throw claimMismatch();
          return original;
        }, run: async () => {
          const { ledger, detail, coverage, originVersion } = await this.load(tx, scope, book);
          if (ledger.revision !== command.expectedRevision || command.sourceVersion !== detail.sourceVersion)
            throw new ConflictException("案件、原保单、核损或材料已变化，请核对当前修订");
          if (!("action" in command)) {
            const payment = detail.payments.find(item => item.requestId === command.requestId && item.transactionId === command.transactionId);
            if (!detail.canVerify || !payment || payment.verifiedAt || payment.conflict || !ledger.limitKey
              || payment.transactionVersion !== command.transactionVersion) throw claimMismatch();
            if (payment.originalTransactionId && !ledger.verified.has(payment.originalTransactionId))
              throw new ConflictException("请先核验原到账交易，再单独核对该笔追回");
            // 交易只按受信原件核实。既不冲销客户应收，也不产生新收款或押金退款。
            const result = await appendClaim(tx, scope, ledger, actor.userId, detail.caseRevision, payment.requestId,
              ledger.limitKey, { kind: "verify_payment", command });
            if (!result) throw claimMismatch();
            return result;
          }
          const { binding, policy, losses, incidentAt, limitKey } = coverage;
          if (!binding || !policy || !incidentAt || !limitKey || !detail.allowed.includes(command.action)
            || command.recipient !== detail.recipient?.id || !claimMaterialSelection(detail.materials)(command.materials))
            throw new ConflictException("请核对报案状态、实际事故时段、原保险人和每份授权材料");
          if (command.requirementId !== (command.action === "supplement" ? detail.decision?.requirementId : null)) throw claimMismatch();
          const request: InsuranceClaimRequest = { orderId: scope.orderId, caseId: scope.caseId, insuranceId: scope.insuranceId,
            policyVersion: policy.policyVersion, policyNo: policy.policyNo, limitId: policy.limitId, currency: policy.currency,
            incidentAt, losses, requestId: randomUUID(), requestHash: "", binding, externalClaimId: detail.decision?.externalClaimId ?? null,
            action: command.action, requirementId: command.requirementId, materials: command.materials, recipient: command.recipient,
            permissionReference: command.permissionReference, operationId: command.operationId };
          request.requestHash = claimRequestDigest(request);
          claimRequest.parse(request);
          await this.permit(tx, scope, actor, request, "send");
          const stored = await appendClaim(tx, scope, ledger, actor.userId, detail.caseRevision, request.requestId, limitKey,
            { kind: "submit", request, command, policy });
          if (!stored) throw claimMismatch();
          intent = { request, originVersion, userId: actor.userId };
          return stored;
        }
      }, tx);
      return { receipt: result.receipt, intent: replayed ? undefined : intent };
    });
    // 派发权只存在于首次提交成功的调用栈；并发回放及原号查询只返回首次本地收据。
    if (outcome.intent) await this.dispatch(p, outcome.intent);
    return outcome.receipt;
  }

  private async revalidateSubmission(p: Params, intent: Intent) {
    const { request } = intent;
    await this.within(p, "write", CLAIM_SUBMIT, async (tx, scope, actor, book) => {
      const { ledger, originVersion, detail } = await this.load(tx, scope, book);
      if (actor.userId !== intent.userId || originVersion !== intent.originVersion || ledger.pending?.status !== "dispatching"
        || !same(ledger.latest?.request, request) || request.recipient !== detail.recipient?.id
        || !claimMaterialSelection(detail.materials)(request.materials)) throw claimMismatch();
      await this.permit(tx, scope, actor, request, "send");
    });
  }

  private async *attachments(p: Params, intent: Intent, assertPending: () => void, handed: Set<string>) {
    // 只持有正在发送的一件原图。每次读回后重核原订单、文件和对外许可，禁止延迟读取已撤权材料。
    for (const item of intent.request.materials) {
      assertPending();
      const file = await this.services.claimMaterials.read(p.orderId, p.caseId, item.materialId);
      assertPending();
      if (createHash("sha256").update(file.bytes).digest("hex") !== item.contentHash) throw claimMismatch();
      assertPending();
      await this.revalidateSubmission(p, intent);
      assertPending();
      handed.add(item.materialId);
      yield { materialId: item.materialId, mediaType: file.mediaType, bytes: file.bytes };
    }
  }

  private async dispatch(p: Params, intent: Intent) {
    const { request } = intent;
    // 每件沿原图读取时限另给时间，不能因材料较多重置外部提交次数。
    let result: InsuranceClaimResult;
    try {
      result = await waitForInsuranceProvider(async (signal, assertPending) => {
        const handed = new Set<string>();
        const reply = await this.provider!.claims!.submit(structuredClone(request),
          this.attachments(p, intent, assertPending, handed), signal);
        // 本地登记和外部收件不能混用。即使适配提前结束并给出答复，也不据此确认缺件申请。
        // 后续原号查询及验签回执独立核实真实结果，已经入账的迟到回执不会被未知状态冲掉。
        if (handed.size !== request.materials.length) return { status: "unknown" as const };
        return reply;
      }, 8000 + 10000 * request.materials.length, () => this.revalidateSubmission(p, intent));
    }
    catch { result = { status: "unknown" }; }
    await this.accept(p, request, result);
  }

  async query(p: Params, requestId: string) {
    if (!uuid.safeParse(requestId).success) throw absent();
    let source: QuerySource | undefined, dispatched = false;
    let result: InsuranceClaimResult;
    try {
      result = await waitForInsuranceProvider(signal => {
        if (!source) throw claimMismatch();
        dispatched = true;
        return this.provider!.claims!.query(structuredClone(source.request), signal);
      }, 8000, async () => {
        // 原申请和当前查询许可在同一原单锁内核对，等待锁和复权也计入本次出站预算。
        // 案件核定或重开不意味着旧申请再无赔款、追回，不能改查最新申请或跳过原号。
        source = await this.within(p, "write", undefined, async (tx, scope, actor) => {
          if (!has(CLAIM_SUBMIT) && !has(CLAIM_VERIFY)) throw denied();
          const { ledger } = await readClaimLedger(tx, scope);
          const request = ledger.applications.get(requestId)?.request;
          if (!request) throw absent();
          await this.permit(tx, scope, actor, request, "query");
          return { request, scope, userId: actor.userId };
        });
      });
    } catch (error) {
      // 未出站的拒绝不能冒作供方未知并追加观察；已出站失败仍只核原申请。
      if (!dispatched) throw error;
      result = { status: "unknown" };
    }
    if (!source) throw claimMismatch();
    await this.accept(p, source.request, result, source);
    return this.detail(p);
  }

  private accept(p: Params, request: InsuranceClaimRequest, result: InsuranceClaimResult,
    query?: Pick<QuerySource, "scope" | "userId">) {
    return this.within(p, "write", undefined, async (tx, scope, actor) => {
      if (!has(CLAIM_SUBMIT) && !has(CLAIM_VERIFY)) throw denied();
      if (query && (query.userId !== actor.userId || !same(query.scope, scope))) throw denied();
      const { ledger } = await readClaimLedger(tx, scope);
      const original = ledger.applications.get(request.requestId);
      if (!original || !ledger.limitKey || !same(original.request, request)) throw claimMismatch();
      // 查询答复只可沿原查询主体及其当前许可落账；提交答复仍沿原派发语义核配置。
      if (query) await this.permit(tx, scope, actor, request, "query");
      else if (!await this.configured(tx, scope, request.binding)) throw new ServiceUnavailableException("原保险商户或配置已变化");
      if (result.status === "unknown") {
        if (ledger.pending?.requestId === request.requestId && ledger.pending.status === "dispatching")
          await appendClaim(tx, scope, ledger, actor.userId, original.caseRevision, request.requestId, ledger.limitKey, { kind: "unknown" });
        return;
      }
      await recordClaimObservation(tx, scope, actor.userId, ledger, request.requestId, result.observation);
    });
  }
}
