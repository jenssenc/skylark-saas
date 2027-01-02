/** 真实保险办理沿原主体、订单锁、权益和原号。外部派发意图先提交，失应答后仅查询同一申请。 */
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import type { RentalApplication } from "./application";
import { assetProfileId } from "./asset-operating-profile";
import { getRentalHumanRequestIdentity } from "./server-fact-context";
import { assertRentalBusinessOrderAccessAfterLock, hasRentalBusinessTenantFence, lockRentalBusinessTenant } from "./postgres-business-fence";
import { RENTAL_INDUSTRY_FEATURES, type RentalIndustryEntitlement } from "./industry-entitlements";
import { INSURANCE_APPLY, INSURANCE_CHANGE, INSURANCE_VIEW, insuranceAvailability, insuranceOffer, insuranceOperationId,
  insurancePrepare, insuranceProduct, insuranceSubmit, type InsuranceAvailability, type InsuranceCatalog,
  type InsuranceOperationReceipt, type InsurancePlan, type InsurancePolicy, type InsurancePrepare, type InsuranceOffer, type InsuranceRelated,
  type RentalInsuranceView, type RentalInsuranceList } from "./rental-insurance";
import type { InsuranceCallbackRequest, InsuranceDispatch, InsuranceOrderSource, InsuranceProviderResult, InsuranceQuoteResult, InsuranceScope, RentalInsuranceProvider } from "./rental-insurance-ports";
import { receiveRentalInsuranceCallback } from "./rental-insurance-callback";
import { waitForInsuranceProvider } from "./rental-insurance-provider-wait";
import { assertInsuranceOffer, assertInsurancePlan, insuranceCompareTime, insuranceSameRelated, insuranceSubjects } from "./rental-insurance-policy";
import { insuranceScope, readInsuranceOrderSource } from "./postgres-rental-insurance-source";
import { insuranceSourceReview, insuranceSourceSubjectsAvailable } from "./rental-insurance-source-review";
import { appendInsuranceEvent, insuranceAction, insuranceInconsistent, insuranceKey,
  insurancePreparedDraft, insuranceQuoteBasis, insuranceQuoteReservation, readRentalInsurance, recordInsuranceObservation, type InsuranceRecord } from "./postgres-rental-insurance";
import { requestFingerprint as hash } from "./postgres-idempotency";

type Tx = Prisma.TransactionClient;
type Services = Pick<RentalApplication, "database" | "foundation"> & { entitlement: RentalIndustryEntitlement<Tx> };
type Actor = InsuranceScope & { userId: string };
type Stored = { receipt: Exclude<InsuranceOperationReceipt, { status: "unknown" }>; fingerprint: string; eventFingerprint: string | null };
const absent = () => new NotFoundException("原保险申请不在当前订单可读范围");
const uuid = z.string().uuid();
const pending = (record: InsuranceRecord | null) => record?.requests.find(request => request.status !== "observed" || request.observation?.outcome === "pending");
const permission = (plan: InsurancePlan) => plan.action === "apply" ? INSURANCE_APPLY : INSURANCE_CHANGE;
const quoteAction = "rental.insurance.quote";
type QuoteInput = Pick<InsuranceDispatch, "binding" | "source" | "related" | "priorPolicy">;
type QuoteStage = { receipt: InsuranceOperationReceipt } | { basis: QuoteInput; command: InsurancePrepare; requestHash: string };
// 只选原边界，不重建时刻或改变保险人原文；时钟仍沿各原办理入口。
const earlierTime = (left: string, right: string) => insuranceCompareTime(left, right) <= 0 ? left : right;
const laterTime = (left: string, right: string) => insuranceCompareTime(left, right) >= 0 ? left : right;
const sameQuoteInput = (left: QuoteInput, right: QuoteInput) => {
  const { related, ...original } = left, { related: currentRelated, ...current } = right;
  return isDeepStrictEqual(original, current) && insuranceSameRelated(related, currentRelated);
};

export class RentalInsuranceApplication {
  constructor(private readonly services: Services, private readonly provider?: RentalInsuranceProvider) {}

  callback(input: InsuranceCallbackRequest) {
    return receiveRentalInsuranceCallback(this.services.entitlement, this.provider, input);
  }

  private async run<T>(orderId: string, mode: "read" | "write" | "original" | "query", required: string | undefined,
    consume: (tx: Tx, actor: Actor) => Promise<T>): Promise<T> {
    if (!assetProfileId.safeParse(orderId).success) throw new BadRequestException("请核对原保险订单");
    const identity = structuredClone(getRentalHumanRequestIdentity());
    const has = (code: string) => identity?.permissions?.some(value => value === code || value === "*");
    if (!hasRentalBusinessTenantFence() || !identity?.userId || !identity.tenantId || !identity.workspaceId || identity.isSaasAdmin
      || !["operator", "staff"].includes(identity.audience ?? "")
      || !has(INSURANCE_VIEW) || !has("rental-os:order:view") || required && !has(required))
      throw new ForbiddenException("缺少当前保险、原单或办理权限");
    const actor = { tenantId: identity.tenantId, workspaceId: identity.workspaceId, orderId, userId: identity.userId };
    // 原申请查询只在锁内读取，不追加业务事件；等到原订单锁后须能看到刚提交的回调。
    return this.services.database.$transaction(async (tx: Tx) => {
      await lockRentalBusinessTenant(tx, actor.tenantId);
      if (mode !== "original") await this.services.entitlement(tx, actor, RENTAL_INDUSTRY_FEATURES.claims);
      const workspace = await tx.businessWorkspace.findFirst({ where: { tenantId: actor.tenantId, id: actor.workspaceId, status: "ACTIVE" }, select: { id: true } });
      if (!workspace) throw absent();
      if (mode === "write" || mode === "query") {
        const locked = await tx.$queryRaw<unknown[]>(sql`SELECT id FROM rental_orders WHERE "tenantId"=${actor.tenantId}
          AND "workspaceId"=${actor.workspaceId} AND id=${orderId} FOR UPDATE`);
        if (locked.length !== 1) throw absent();
        await assertRentalBusinessOrderAccessAfterLock(tx, actor.tenantId, actor.workspaceId, orderId);
      }
      await this.services.foundation.coreFacts.assertFileOrderReadAccess(actor.tenantId, orderId, undefined, tx);
      const result = await consume(tx, actor);
      await lockRentalBusinessTenant(tx, actor.tenantId);
      if (!isDeepStrictEqual(identity, getRentalHumanRequestIdentity())) throw new ForbiddenException("保险办理期间当前授权已变化");
      return result;
    }, { isolationLevel: mode === "query" ? "ReadCommitted" : mode === "write" ? "Serializable" : "RepeatableRead", timeout: 15000 });
  }

  private async available(tx: Tx, scope: InsuranceScope, original?: InsuranceDispatch["binding"]): Promise<InsuranceAvailability> {
    if (!this.provider) return { status: "unavailable", code: "adapter_missing", reason: "宿主尚未装配真实保险参加者" };
    const result = insuranceAvailability.safeParse(
      await this.provider.availability(tx, insuranceScope(scope), original && structuredClone(original))).data;
    if (!result) throw insuranceInconsistent();
    if (result.status === "available") {
      const { binding } = result;
      if (original && hash(binding) !== hash(original)) throw new ConflictException("原保险商户或配置身份已变化，请核对原申请");
      return { status: "available", binding };
    }
    return result;
  }

  async catalog(orderId: string): Promise<InsuranceCatalog> {
    const { source, availability, userId } = await this.run(orderId, "read", undefined, async (tx, actor) => ({
      source: await readInsuranceOrderSource(tx, actor), availability: await this.available(tx, actor), userId: actor.userId
    }));
    if (availability.status !== "available") return { availability, sourceVersion: source.sourceVersion, products: [] };
    const response = await waitForInsuranceProvider(signal =>
      this.provider!.catalog(structuredClone(availability.binding), structuredClone(source), signal));
    const products = z.array(insuranceProduct).max(200).safeParse(response).data;
    if (!products || new Set(products.map(p => JSON.stringify([p.productId, p.productVersion]))).size !== products.length)
      throw insuranceInconsistent();
    return this.run(orderId, "read", undefined, async (tx, actor) => {
      const current = await this.available(tx, actor, availability.binding);
      if (current.status !== "available" || actor.userId !== userId
        || (await readInsuranceOrderSource(tx, actor)).sourceVersion !== source.sourceVersion) throw insuranceInconsistent();
      return { availability: current, sourceVersion: source.sourceVersion, products };
    });
  }

  detail(orderId: string, insuranceId: string): Promise<RentalInsuranceView> {
    if (!uuid.safeParse(insuranceId).success) throw absent();
    return this.run(orderId, "read", undefined, async (tx, actor) => {
      const record = await readRentalInsurance(tx, actor, insuranceId);
      if (!record) throw absent();
      return this.view(record, await this.currentSource(tx, actor));
    });
  }

  list(orderId: string, after?: string): Promise<RentalInsuranceList> {
    if (after !== undefined && !uuid.safeParse(after).success) throw new BadRequestException("请核对保单分页原位置");
    return this.run(orderId, "read", undefined, async (tx, actor) => {
      const rows = await tx.$queryRaw<Array<{ id: string }>>(sql`SELECT id FROM rental_insurance_records WHERE
        "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND "orderId"=${orderId}
        ${after ? sql`AND id>${after}::uuid` : sql``} ORDER BY id LIMIT 51`);
      const source = await this.currentSource(tx, actor), records: RentalInsuranceView[] = [];
      for (const row of rows.slice(0, 50)) {
        const record = await readRentalInsurance(tx, actor, row.id);
        if (!record) throw insuranceInconsistent();
        records.push(this.view(record, source));
      }
      return { orderId, records, nextAfter: rows.length > 50 ? rows[49].id : null };
    });
  }

  private async currentSource(tx: Tx, actor: Actor) {
    try { return await readInsuranceOrderSource(tx, actor); }
    catch (error) {
      if (!(error instanceof ConflictException) && !(error instanceof z.ZodError)) throw error;
      return null;
    }
  }

  private view(record: InsuranceRecord, source: InsuranceOrderSource | null): RentalInsuranceView {
    const sourceReview = insuranceSourceReview(record, source);
    const sourceVersion = source?.sourceVersion ?? null;
    return { orderId: record.orderId, insuranceId: record.id, revision: record.revision, sourceVersion,
      state: record.state === "insured" && record.policy
        && insuranceCompareTime(record.policy.coverageTo, new Date().toISOString()) <= 0 ? "expired" : record.state,
      policy: record.policy, draft: record.draft && { plan: record.draft.plan, offer: record.draft.offer, version: record.draft.version },
      requests: record.requests.map(({ dispatch: _dispatch, ...request }) => request),
      sourceChanged: sourceReview?.status !== "compared" || sourceReview.originalSourceVersion !== sourceVersion,
      ...(record.draft && { draftSourceChanged: sourceVersion === null || record.draft.source.sourceVersion !== sourceVersion
        || record.draft.plan.action !== "cancel" && (!source || !insuranceSourceSubjectsAvailable(source)
          || !insuranceSourceSubjectsAvailable(record.draft.source)) }),
      sourceReview };
  }

  private relatedPolicyPeriods(record: InsuranceRecord, plan: InsurancePlan): NonNullable<InsuranceRelated["policyPeriods"]> {
    const periods: NonNullable<InsuranceRelated["policyPeriods"]> = [];
    const planFrom = laterTime(plan.coverageFrom, plan.effectiveAt), planTo = plan.coverageTo;
    let supersededAt: string | undefined;
    for (let index = record.requests.length - 1; index >= 0; index--) {
      const request = record.requests[index];
      const policy = request.observation?.outcome === "accepted" ? request.observation.policy : null;
      if (!policy) continue;
      if (policy.cancelledAt) {
        // 退保原件只以实际终止时点截断此前各版，不能把退保时的标的倒填为更早保障。
        supersededAt = supersededAt === undefined ? policy.cancelledAt : earlierTime(supersededAt, policy.cancelledAt);
        continue;
      }
      const effectiveAt = policy.effectiveAt;
      const startsAt = laterTime(effectiveAt, policy.coverageFrom);
      const endsAt = supersededAt === undefined ? policy.coverageTo : earlierTime(supersededAt, policy.coverageTo);
      // 后一原版即使提前生效，也不能让被替代的未来旧版再次恢复保障。
      supersededAt = supersededAt === undefined ? effectiveAt : earlierTime(supersededAt, effectiveAt);
      if (insuranceCompareTime(startsAt, endsAt) >= 0 || insuranceCompareTime(planFrom, endsAt) >= 0
        || insuranceCompareTime(startsAt, planTo) >= 0) continue;
      periods.push({ coverageFrom: startsAt, coverageTo: endsAt,
        policy, coordination: request.dispatch.plan.coordination });
    }
    return periods.reverse();
  }

  private async related(tx: Tx, actor: Actor, insuranceId: string, plan: InsurancePlan, source: InsuranceOrderSource,
    prior: InsurancePolicy | null): Promise<InsuranceRelated[]> {
    const ids = plan.coordination.precedingInsuranceIds;
    if (new Set(ids).size !== ids.length || ids.includes(insuranceId)) throw new ConflictException("请核对多保障适用次序的原申请");
    const rows = await tx.$queryRaw<Array<{ id: string }>>(sql`SELECT id FROM rental_insurance_records
      WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND "orderId"=${actor.orderId}
      AND id<>${insuranceId}::uuid ORDER BY id LIMIT 101`);
    if (rows.length > 100 || ids.some(id => !rows.some(row => row.id === id)))
      throw new ConflictException("关联保障不属于同一获权原单或超过核验范围");
    const selected = insuranceSubjects(source, plan, prior), related: InsuranceRelated[] = [];
    for (const row of rows) {
      const record = await readRentalInsurance(tx, actor, row.id);
      if (!record) throw insuranceInconsistent();
      const request = pending(record);
      const policyPeriods = this.relatedPolicyPeriods(record, plan);
      const coverages = policyPeriods.map(period => ({ from: period.coverageFrom, to: period.coverageTo,
        subjects: period.policy.subjects, coordination: period.coordination }));
      // 待核申请另占预期范围，不能替代仍然有效的已承保区间。
      if (request) coverages.push({ from: laterTime(request.offer.coverageFrom, request.dispatch.plan.effectiveAt),
        to: request.offer.coverageTo, subjects: request.offer.subjects, coordination: request.dispatch.plan.coordination });
      const planFrom = laterTime(plan.coverageFrom, plan.effectiveAt), planTo = plan.coverageTo;
      const overlapping = coverages.filter(coverage => coverage.subjects.some(existing =>
        insuranceCompareTime(laterTime(laterTime(planFrom, coverage.from), existing.coverageFrom),
          earlierTime(earlierTime(planTo, coverage.to), existing.coverageTo)) < 0
        && selected.some(subject => {
          // 同一实物再次配入会产生新分配，原保单仍按冻结的实物和保障时段核重叠。
          const sameAsset = existing.assetId !== null && existing.assetId === subject.assetId;
          return sameAsset || existing.orderLineId === subject.orderLineId
            && (existing.kind === "order_line" || subject.kind === "order_line" || existing.allocationId === subject.allocationId);
        })));
      if (!overlapping.length && !ids.includes(row.id)) continue;
      const accepted = record.requests.filter(entry => entry.observation?.outcome === "accepted").at(-1);
      const policyBasis = accepted?.dispatch.plan.coordination, pendingBasis = request?.dispatch.plan.coordination;
      const basis = policyBasis ?? pendingBasis;
      const samePriority = overlapping.length ? overlapping.some(coverage => coverage.coordination.priority === plan.coordination.priority)
        : basis?.priority === plan.coordination.priority;
      if (!basis || !ids.includes(row.id) || samePriority)
        throw new ConflictException("同一标的已有保障申请，请明确原保障、适用次序与分担依据");
      related.push({ insuranceId: row.id, revision: record.revision, state: record.state,
        policy: record.policy, pendingOffer: request?.offer ?? null, coordination: basis,
        ...(pendingBasis && { pendingCoordination: pendingBasis }), policyPeriods });
    }
    return related;
  }

  private recover(record: InsuranceRecord | null, actor: Actor, insuranceId: string, operationId: string,
    value: unknown, requestHash: string): Stored {
    const stored = value as Stored;
    const receipt = stored?.receipt;
    if (!receipt || hash([receipt, stored.eventFingerprint]) !== stored.fingerprint || receipt.orderId !== actor.orderId || receipt.insuranceId !== insuranceId
      || receipt.operationId !== operationId || !["prepare", "submit"].includes(receipt.action)) throw insuranceInconsistent();
    if (receipt.status === "committed") {
      const event = record?.events.find(row => row.recordedBy === actor.userId && row.operationId === operationId);
      if (!event || event.revision !== receipt.revision || event.kind !== receipt.action || event.requestHash !== requestHash
        || event.fingerprint !== stored.eventFingerprint || event.recordedAt.toISOString() !== receipt.recordedAt) throw insuranceInconsistent();
    } else if (receipt.status === "rejected") {
      if (stored.eventFingerprint !== null || !insurancePrepare.shape.expectedRevision.safeParse(receipt.expectedRevision).success
        || typeof receipt.message !== "string" || !receipt.message.trim()) throw insuranceInconsistent();
    } else throw insuranceInconsistent();
    return stored;
  }

  original(orderId: string, insuranceId: string, operationId: string): Promise<InsuranceOperationReceipt> {
    if (!uuid.safeParse(insuranceId).success || !insuranceOperationId.safeParse(operationId).success) throw absent();
    return this.run(orderId, "original", undefined, async (tx, actor) => {
      const record = await readRentalInsurance(tx, actor, insuranceId);
      const hit = await this.services.foundation.receipts.find(actor.tenantId, insuranceAction, insuranceKey(actor.userId, operationId), tx);
      if (hit?.status !== "succeeded" || hit.orderId !== orderId) return { status: "unknown" };
      return this.recover(record, actor, insuranceId, operationId, hit.response, hit.requestHash).receipt;
    });
  }

  private async quoteInput(tx: Tx, actor: Actor, insuranceId: string, record: InsuranceRecord | null,
    command: InsurancePrepare): Promise<QuoteInput | string> {
    if (command.expectedRevision !== (record?.revision ?? 0) || pending(record)) return "原申请修订已变化或仍待保险人核验，请查原号";
    const source = await readInsuranceOrderSource(tx, actor);
    if (source.sourceVersion !== command.sourceVersion) return "原订单、标的或事故资料已变化，请重新核对";
    if (command.plan.action !== "cancel" && !insuranceSourceSubjectsAvailable(source))
      return "当前投保标的、状态或有效份额缺少可核依据，请核对原单";
    if (command.plan.action === "apply" && record?.requests.length) return "本申请已有投保原号，后续沿原保单办理";
    if (command.plan.action !== "apply" && (!record?.policy || record.state !== "insured")) return "原保单尚无可办理批改或退保的承保证据";
    const available = await this.available(tx, actor, record?.requests[0]?.binding);
    // 明确不可用时尚未登记新询价，或仅取得原报价，准备拒绝沿原命令收据保存。
    if (available.status !== "available") return available.reason;
    const related = await this.related(tx, actor, insuranceId, command.plan, source, record?.policy ?? null);
    // 原配置和关联保障读取可能等待；登记询价前按此时的已知原件核计划，不外发明知无效的订单资料。
    assertInsurancePlan(source, command.plan, record?.policy ?? null, new Date());
    const basis = { binding: available.binding, source, related, priorPolicy: record?.policy ?? null };
    // 外询前按原合同核可冻结性，不能先持久化一个之后无法沿原号读取的关联期间。
    if (!insuranceQuoteBasis.safeParse(basis).success) return "关联保障时段或冻结依据无法按原合同核对，请保留原申请";
    return basis;
  }

  /** 原订单锁串行化询价登记；失联的同一申请不能借新操作号或另一经办人再次询价。 */
  private async assertNoPendingQuote(tx: Tx, actor: Actor, insuranceId: string, record: InsuranceRecord | null) {
    const rows = await tx.$queryRaw<Array<{ key: string; requestHash: string; status: string;
      recordedBy: string | null; operationId: string | null; completionHash: string | null;
      completionStatus: string | null; completion: unknown }>>(sql`
      SELECT q."idempotencyKey" AS key,q."requestHash",q.status,q.response->>'recordedBy' AS "recordedBy",
        q.response#>>'{command,operationId}' AS "operationId",c."requestHash" AS "completionHash",
        c.status AS "completionStatus",c.response AS completion
      FROM rental_order_idempotency_records q
      LEFT JOIN rental_order_idempotency_records c ON c."tenantId"=q."tenantId" AND c."workspaceId"=q."workspaceId"
        AND c."orderId"=q."orderId" AND c.action=${insuranceAction} AND c."idempotencyKey"=q."idempotencyKey"
      WHERE q."tenantId"=${actor.tenantId} AND q."workspaceId"=${actor.workspaceId} AND q."orderId"=${actor.orderId}
        AND q.action=${quoteAction} AND (q.response->>'insuranceId'=${insuranceId}
          OR q.response->>'insuranceId' IS NULL AND (c.response#>>'{receipt,insuranceId}' IS NULL
            OR c.response#>>'{receipt,insuranceId}'=${insuranceId}))
      ORDER BY q."idempotencyKey" LIMIT 2001`);
    if (rows.length > 2000) throw new ConflictException("原保险询价超过核验范围，请保留原号核对");
    for (const row of rows) {
      if (row.status !== "succeeded" || row.completionStatus !== "succeeded" || row.completionHash !== row.requestHash)
        throw new ConflictException("本申请仍有原询价待核，请查询原询价号，不得换号重新询价");
      // 旧询价只存摘要时，仅可从本申请已核事件补回经办和原号，不能拿当前订单重造询价。
      const original = record?.events.find(event => event.kind === "prepare" && event.operationId
        && insuranceKey(event.recordedBy, event.operationId) === row.key);
      const userId = row.recordedBy ?? original?.recordedBy, operationId = row.operationId ?? original?.operationId;
      if (!userId || !operationId || insuranceKey(userId, operationId) !== row.key)
        throw new ConflictException("原询价身份或结果缺少可核依据，请保留原号");
      const receipt = this.recover(record, { ...actor, userId }, insuranceId, operationId, row.completion, row.requestHash).receipt;
      if (receipt.action !== "prepare") throw insuranceInconsistent();
    }
  }

  private prepareStage(orderId: string, insuranceId: string, command: InsurancePrepare,
    answer?: { offer: InsuranceOffer; requestHash: string }): Promise<QuoteStage> {
    return this.run<QuoteStage>(orderId, "write", permission(command.plan), async (tx, actor) => {
      const record = await readRentalInsurance(tx, actor, insuranceId);
      const request = { tenantId: actor.tenantId, workspaceId: actor.workspaceId, orderId, insuranceId,
        action: "prepare", command, userId: actor.userId };
      const key = insuranceKey(actor.userId, command.operationId), requestHash = hash(request);
      if (answer && answer.requestHash !== requestHash) throw insuranceInconsistent();
      const original = await this.services.foundation.receipts.find(actor.tenantId, insuranceAction, key, tx);
      if (original) {
        if (original.orderId !== orderId || original.requestHash !== requestHash || original.status !== "succeeded") throw insuranceInconsistent();
        return { receipt: this.recover(record, actor, insuranceId, command.operationId, original.response, requestHash).receipt };
      }
      // 先在原幂等仓登记本次询价。只有首次事务提交者可离开订单锁去取报价，同键并发、失联均只核原结果。
      const issued = await this.services.foundation.receipts.find(actor.tenantId, quoteAction, key, tx);
      if (issued && (issued.orderId !== orderId || issued.requestHash !== requestHash || issued.status !== "succeeded")) throw insuranceInconsistent();
      if (issued && !answer) return { receipt: { status: "unknown" } };
      if (!issued && answer) throw insuranceInconsistent();
      let basis: QuoteInput | string;
      try {
        if (!issued) await this.assertNoPendingQuote(tx, actor, insuranceId, record);
        basis = await this.quoteInput(tx, actor, insuranceId, record, command);
      }
      catch (error) {
        if (!(error instanceof ConflictException)) throw error;
        basis = error.message;
      }
      if (!answer && typeof basis !== "string") {
        const { replayed } = await this.services.foundation.idempotent.executeInTransaction({ tenantId: actor.tenantId, orderId,
          action: quoteAction, key, fallbackKey: key, request,
          run: async () => ({ basisHash: hash(basis), basis, command, insuranceId, recordedBy: actor.userId }), replay: async () => undefined }, tx);
        return replayed ? { receipt: { status: "unknown" } } : { basis, command, requestHash };
      }
      const { result } = await this.services.foundation.idempotent.executeInTransaction<Stored>({ tenantId: actor.tenantId, orderId,
        action: insuranceAction, key, fallbackKey: key, request,
        replay: async value => this.recover(record, actor, insuranceId, command.operationId, value, hash(request)),
        run: async () => {
          const reference = { orderId, insuranceId, operationId: command.operationId, action: "prepare" as const };
          const reject = (message: string): Stored => {
            const receipt = { ...reference, status: "rejected" as const, expectedRevision: command.expectedRevision, message };
            return { receipt, eventFingerprint: null, fingerprint: hash([receipt, null]) };
          };
          if (typeof basis === "string") return reject(basis);
          const reservation = insuranceQuoteReservation.safeParse(issued?.response).data;
          if (!answer || !issued) return reject("询价期间原保单、保险配置或关联保障已变化，原报价不可采用");
          let quoted = basis;
          if (reservation) {
            const { basis: frozen, basisHash, ...identity } = reservation;
            if (!isDeepStrictEqual(issued.response, reservation) || basisHash !== hash(frozen)
              || !isDeepStrictEqual(identity, { command, insuranceId, recordedBy: actor.userId }) || !sameQuoteInput(frozen, basis))
              return reject("询价期间原保单、保险配置或关联保障已变化，原报价不可采用");
            // 当前期间只参与重核，实际继续保险人已询的原正文，不能重算旧摘要。
            quoted = frozen;
          } else if (!isDeepStrictEqual(issued.response, { basisHash: hash(basis) }))
            return reject("询价期间原保单、保险配置或关联保障已变化，原报价不可采用");
          const { source, binding, related, priorPolicy } = quoted, { offer } = answer;
          try { assertInsuranceOffer(offer, source, command.plan, priorPolicy, new Date()); }
          catch (error) {
            if (!(error instanceof ConflictException)) throw error;
            return reject(error.message);
          }
          const draft = { binding, plan: command.plan, offer, source, related,
            version: hash([binding, command.plan, offer, source, related]) };
          const { eventFingerprint, ...appended } = await appendInsuranceEvent(tx, actor, insuranceId, actor.userId, record,
            { kind: "prepare", draft, command }, hash(request));
          const receipt = { ...reference, status: "committed" as const, ...appended, requestId: null };
          return { receipt, eventFingerprint, fingerprint: hash([receipt, eventFingerprint]) };
        }
      }, tx);
      return { receipt: result.receipt };
    });
  }

  async prepare(orderId: string, insuranceId: string, input: unknown, header: string | undefined): Promise<InsuranceOperationReceipt> {
    const command = insurancePrepare.safeParse(input).data;
    if (!uuid.safeParse(insuranceId).success || !command || header !== command.operationId) throw new BadRequestException("请核对保险准备原号、修订及确认");
    const prepared = await this.prepareStage(orderId, insuranceId, command);
    if ("receipt" in prepared) return prepared.receipt;
    const { binding, source, related, priorPolicy } = structuredClone(prepared.basis);
    let offer: InsuranceOffer;
    try {
      offer = insuranceOffer.parse(await waitForInsuranceProvider(signal =>
        this.provider!.quote(binding, source, structuredClone(command.plan), priorPolicy, signal, related,
          { insuranceId, operationId: command.operationId, requestHash: prepared.requestHash })));
    } catch { return { status: "unknown" }; }
    const frozen = await this.prepareStage(orderId, insuranceId, command, { offer, requestHash: prepared.requestHash });
    if (!("receipt" in frozen)) throw insuranceInconsistent();
    return frozen.receipt;
  }

  async queryQuote(orderId: string, insuranceId: string, operationId: string): Promise<InsuranceOperationReceipt> {
    if (!uuid.safeParse(insuranceId).success || !insuranceOperationId.safeParse(operationId).success) throw absent();
    const original = await this.run<QuoteStage>(orderId, "read", undefined, async (tx, actor) => {
      const record = await readRentalInsurance(tx, actor, insuranceId), key = insuranceKey(actor.userId, operationId);
      const committed = await this.services.foundation.receipts.find(actor.tenantId, insuranceAction, key, tx);
      if (committed) {
        if (committed.status !== "succeeded" || committed.orderId !== orderId) throw insuranceInconsistent();
        const receipt = this.recover(record, actor, insuranceId, operationId, committed.response, committed.requestHash).receipt;
        if (receipt.action !== "prepare") throw insuranceInconsistent();
        return { receipt };
      }
      const issued = await this.services.foundation.receipts.find(actor.tenantId, quoteAction, key, tx);
      if (!issued) return { receipt: { status: "unknown" } };
      const reservation = insuranceQuoteReservation.safeParse(issued.response).data;
      // 旧询价仅存摘要，不能在缺少当时快照时拿当前订单重造原申请。
      if (!reservation) {
        if (issued.orderId !== orderId || issued.status !== "succeeded"
          || !z.object({ basisHash: insurancePrepare.shape.sourceVersion }).strict().safeParse(issued.response).success)
          throw insuranceInconsistent();
        return { receipt: { status: "unknown" } };
      }
      const { basis, command } = reservation;
      const expected = { ...insuranceScope(actor), insuranceId, action: "prepare", command, userId: actor.userId };
      if (issued.orderId !== orderId || issued.status !== "succeeded" || reservation.insuranceId !== insuranceId
        || reservation.recordedBy !== actor.userId || command.operationId !== operationId
        || issued.requestHash !== hash(expected) || reservation.basisHash !== hash(basis)
        || hash(insuranceScope(basis.source)) !== hash(insuranceScope(actor))
        || command.sourceVersion !== basis.source.sourceVersion) throw insuranceInconsistent();
      // 此恢复可能追加原准备，先核与 prepareStage 相同的办理权，再查询保险人。
      // 已有原收据在前分支只读返回；落库前仍须重验，不能由只读角色代为完成准备。
      const identity = getRentalHumanRequestIdentity();
      if (!identity?.permissions?.some(code => code === "*" || code === permission(command.plan)))
        throw new ForbiddenException("缺少本次保险办理权");
      const available = await this.available(tx, actor, basis.binding);
      if (available.status !== "available") throw new ServiceUnavailableException(available.reason);
      return { basis, command, requestHash: issued.requestHash };
    });
    if ("receipt" in original) return original.receipt;
    if (!this.provider?.queryQuote) throw new ServiceUnavailableException("原保险询价查询尚未装配，请保留原号");
    const queryQuote = this.provider.queryQuote.bind(this.provider);
    const { basis, command, requestHash } = original;
    let result: InsuranceQuoteResult;
    try {
      result = await waitForInsuranceProvider(signal => queryQuote({ ...insuranceScope(basis.source), insuranceId, operationId, requestHash,
        ...structuredClone(basis), plan: structuredClone(command.plan) }, signal));
    } catch { return { status: "unknown" }; }
    if (result?.status !== "observed") return { status: "unknown" };
    const offer = insuranceOffer.safeParse(result.offer).data;
    if (!offer || result.insuranceId !== insuranceId || result.operationId !== operationId || result.requestHash !== requestHash
      || hash(result.binding) !== hash(basis.binding)) throw insuranceInconsistent();
    const frozen = await this.prepareStage(orderId, insuranceId, command, { offer, requestHash });
    if (!("receipt" in frozen)) throw insuranceInconsistent();
    return frozen.receipt;
  }

  async submit(orderId: string, insuranceId: string, input: unknown, header: string | undefined): Promise<InsuranceOperationReceipt> {
    const command = insuranceSubmit.safeParse(input).data;
    if (!uuid.safeParse(insuranceId).success || !command || header !== command.operationId) throw new BadRequestException("请核对原投保申请和确认报价");
    let dispatch: InsuranceDispatch | undefined;
    const receipt = await this.run(orderId, "write", undefined, async (tx, actor) => {
      const record = await readRentalInsurance(tx, actor, insuranceId);
      if (!record) throw absent();
      const request = { tenantId: actor.tenantId, workspaceId: actor.workspaceId, orderId, insuranceId,
        action: "submit", command, userId: actor.userId }, key = insuranceKey(actor.userId, command.operationId);
      if (await this.services.foundation.receipts.find(actor.tenantId, quoteAction, key, tx))
        throw new ConflictException("此原号已用于询价，不能用作投保提交");
      const { result, replayed } = await this.services.foundation.idempotent.executeInTransaction<Stored>({ tenantId: actor.tenantId,
        orderId, action: insuranceAction, key, fallbackKey: key, request,
        replay: async value => this.recover(record, actor, insuranceId, command.operationId, value, hash(request)),
        run: async () => {
          const draft = insurancePreparedDraft(record, command.offerVersion);
          if (!draft) throw new ConflictException("原冻结报价不存在，请核对原申请");
          const identity = getRentalHumanRequestIdentity();
          if (!identity?.permissions?.some(code => code === "*" || code === permission(draft.plan))) throw new ForbiddenException("缺少本次保险办理权");
          const reject = (message: string): Stored => {
            const receipt = { orderId, insuranceId, operationId: command.operationId, action: "submit" as const,
              status: "rejected" as const, expectedRevision: command.expectedRevision, message };
            return { receipt, eventFingerprint: null, fingerprint: hash([receipt, null]) };
          };
          // 仅派发意图落库前的明确拒绝进入原收据。后续写入或外部结果失败仍沿原号核对。
          try {
            if (record.revision !== command.expectedRevision || pending(record) || record.draft?.version !== command.offerVersion)
              return reject("原申请或冻结报价已变化，请查询原操作");
            const source = await readInsuranceOrderSource(tx, actor);
            if (source.sourceVersion !== command.sourceVersion || draft.source.sourceVersion !== source.sourceVersion)
              return reject("确认后原订单或标的已变化，请重新准备");
            if (draft.plan.action !== "cancel" && (!insuranceSourceSubjectsAvailable(source) || !insuranceSourceSubjectsAvailable(draft.source)))
              return reject("原冻结报价或当前投保标的、状态及有效份额缺少可核依据");
            if (!insuranceSameRelated(await this.related(tx, actor, insuranceId, draft.plan, source, record.policy), draft.related))
              return reject("确认后原关联保障已变化，请重新准备");
            const available = await this.available(tx, actor, draft.binding);
            if (available.status !== "available") return reject(available.reason);
            // 配置锁也可能等待；使用全部原件已重核后的时刻裁定冻结报价和拟生效期限。
            assertInsuranceOffer(draft.offer, source, draft.plan, record.policy, new Date());
          } catch (error) {
            if (!(error instanceof ConflictException)) throw error;
            return reject(error.message);
          }
          const requestId = randomUUID();
          const { eventFingerprint, ...appended } = await appendInsuranceEvent(tx, actor, insuranceId, actor.userId, record,
            { kind: "submit", requestId, command }, hash(request));
          const result: Stored["receipt"] = { orderId, insuranceId, operationId: command.operationId, action: "submit",
            status: "committed", ...appended, requestId };
          dispatch = { tenantId: actor.tenantId, workspaceId: actor.workspaceId, orderId, insuranceId, requestId,
            operationId: command.operationId, binding: draft.binding, action: draft.plan.action, plan: draft.plan,
            offer: draft.offer, source: draft.source, priorPolicy: record.policy, related: draft.related, requestHash: "" };
          dispatch.requestHash = hash({ ...dispatch, requestHash: undefined });
          return { receipt: result, eventFingerprint, fingerprint: hash([result, eventFingerprint]) };
        }
      }, tx);
      if (replayed) dispatch = undefined;
      return result.receipt;
    });
    if (dispatch) {
      // 此确认只存在于首次已提交意图的调用栈。同键回放永远不会重新派发。
      await this.dispatch(orderId, insuranceId, dispatch);
    }
    return receipt;
  }

  private async dispatch(orderId: string, insuranceId: string, request: InsuranceDispatch) {
    await this.run(orderId, "write", permission(request.plan), async (tx, actor) => {
      const record = await readRentalInsurance(tx, actor, insuranceId), original = record?.requests.find(entry => entry.id === request.requestId);
      if (!original || original.status !== "dispatching" || hash(original.dispatch) !== hash(request)) throw insuranceInconsistent();
      const source = await readInsuranceOrderSource(tx, actor), available = await this.available(tx, actor, request.binding);
      if (source.sourceVersion !== request.source.sourceVersion || available.status !== "available")
        throw new ConflictException("派发前原投保对象或配置已变化，请核对原申请");
      if (request.plan.action !== "cancel" && (!insuranceSourceSubjectsAvailable(source) || !insuranceSourceSubjectsAvailable(request.source)))
        throw new ConflictException("原申请已登记，但投保标的、状态或有效份额仍待核，请保留原号");
      if (!insuranceSameRelated(await this.related(tx, actor, insuranceId, request.plan, source, request.priorPolicy), request.related))
        throw new ConflictException("派发前原关联保障已变化，请核对原申请");
      // 提交意图与本次派发之间会释放订单锁。再次等待后不能把过期报价或已过的拟生效时点外发。
      // 意图已有原收据，拒绝派发也不撤销它，更不能据此另起申请或补买过去的保障。
      try { assertInsuranceOffer(request.offer, source, request.plan, request.priorPolicy, new Date()); }
      catch (error) {
        if (!(error instanceof ConflictException)) throw error;
        throw new ConflictException("原申请已登记，但派发前冻结报价或保障依据已失效，请保留原号核对");
      }
    });
    // 原申请意图已经落账。网络调用不占订单锁，超时、断线或登记失败都只能查这个申请。
    let result: InsuranceProviderResult;
    try { result = await waitForInsuranceProvider(signal => this.provider!.submit(structuredClone(request), signal)); }
    catch { result = { status: "unknown" }; }
    await this.observe(orderId, insuranceId, request.requestId, result);
  }

  reconcile(orderId: string, insuranceId: string, requestId: string) {
    if (!uuid.safeParse(insuranceId).success || !uuid.safeParse(requestId).success) throw absent();
    return this.run(orderId, "read", undefined, async (tx, actor) => {
      const record = await readRentalInsurance(tx, actor, insuranceId), request = record?.requests.find(entry => entry.id === requestId);
      if (!request) throw absent();
      return structuredClone(request);
    }).then(async request => {
      if (request.status === "observed" && request.observation?.outcome !== "pending") return this.detail(orderId, insuranceId);
      const dispatch = await this.run(orderId, "query", undefined, async (tx, actor) => {
        const record = await readRentalInsurance(tx, actor, insuranceId), current = record?.requests.find(entry => entry.id === requestId);
        if (!current) throw absent();
        if (hash(current.dispatch) !== hash(request.dispatch)) throw insuranceInconsistent();
        // 回调与此复核共用原订单锁。已确认终态只读原结果，不再依赖当前渠道可用性。
        if (current.status === "observed" && current.observation?.outcome !== "pending") return null;
        const available = await this.available(tx, actor, current.binding);
        if (available.status !== "available") throw new ServiceUnavailableException(available.reason);
        return structuredClone(current.dispatch);
      });
      if (!dispatch) return this.detail(orderId, insuranceId);
      // 外部读取不持订单锁；此后到达的回调仍由原事件号、序号和终态校验防止旧观察倒写。
      let result: InsuranceProviderResult;
      try { result = await waitForInsuranceProvider(signal => this.provider!.query(dispatch, signal)); }
      catch { result = { status: "unknown" }; }
      await this.observe(orderId, insuranceId, requestId, result);
      return this.detail(orderId, insuranceId);
    });
  }

  private observe(orderId: string, insuranceId: string, requestId: string, result: InsuranceProviderResult) {
    return this.run(orderId, "write", undefined, async (tx, actor) => {
      const record = await readRentalInsurance(tx, actor, insuranceId), request = record?.requests.find(entry => entry.id === requestId);
      if (!record || !request) throw absent();
      if (result.status === "unknown") {
        if (request.status === "dispatching") await appendInsuranceEvent(tx, actor, insuranceId, actor.userId, record, { kind: "unknown", requestId });
        return;
      }
      const available = await this.available(tx, actor, request.binding);
      if (available.status !== "available") throw new ServiceUnavailableException(available.reason);
      await recordInsuranceObservation(tx, actor, actor.userId, record, requestId, result.observation);
    });
  }
}
