/** 合作协议写入沿租户、空间、原件的锁序。召回只缩短新业务窗口，退回只关联已完成的实物交接。 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import type { RentalCoreFactContacts, RentalCoreFactStorage, RentalCoreFactTransaction } from "./core-fact-storage";
import type { RentalAssetAccountingRepository } from "./postgres-asset-accounting";
import { lockRentalBusinessTenant } from "./postgres-business-fence";
import { requestFingerprint } from "./postgres-idempotency";
import { requireRentalIndustryEntitlement, RENTAL_INDUSTRY_FEATURES } from "./industry-entitlements";
import { PARTNER_ACCOUNT, PARTNER_PAY, PARTNER_SETTLE, PARTNER_EXPORT, PARTNER_WRITE_CODES, partnerListQuery, partnerAssetQuery, partnerMonth,
  type PartnerAgreement, type PartnerCommand, type PartnerList, type PartnerOperation } from "./partner-assets";
import { decodePartner, partnerActor, partnerConflict, partnerHistory, partnerNamespace, partnerOperationKey, partnerSummary, persistPartner, readPartner,
  type AgreementRow, type PartnerActor, type PartnerRecord } from "./postgres-partner-storage";
import { partnerEvidence, partnerIdentity, partnerReceipt, partnerReceive, partnerReturn, releasedQuantity, verifyPartnerReplacements,
  type PartnerSources } from "./postgres-partner-receiving";
import { partnerBases, partnerPreview, partnerSettle } from "./postgres-partner-settlement";
import { partnerPaymentPosition } from "./partner-payments";
import { partnerStatement, statementQuery } from "./postgres-partner-statement";
import { partnerDirectoryScope, partnerPositions } from "./postgres-partner-positions";
import { ownershipChanges, verifyNewPartnerOwnership, visiblePartnerOwnership, visiblePartnerReentries } from "./postgres-partner-ownership";
import { canReenter, prepareAssetReentry, type AssetReentry } from "./postgres-asset-reentry";
import { readInsuranceClaimPartnerSources } from "./postgres-insurance-claim-partner";
import { partnerClaimBooks } from "./postgres-insurance-claim-partner-references";
import { partnerClaimResolutions } from "./partner-claim-reference";

const uuid = z.string().uuid();
const unavailable = () => new NotFoundException("合作协议不在当前范围");

export class RentalPartnerRepository<Tx extends RentalCoreFactTransaction> {
  constructor(private readonly store: RentalCoreFactStorage<Tx>, private readonly contacts: RentalCoreFactContacts<Tx>,
    private readonly reads: PartnerSources<Tx>, private readonly accounting: () => RentalAssetAccountingRepository<Tx>,
    private readonly reenter: (tx: Tx, ref: AssetReentry) => Promise<void>) {}

  private async check(tx: Tx, actor: PartnerActor, receiptOnly = false) {
    actor.current();
    if (await this.contacts.resolveWorkspaceId(tx, actor.tenantId) !== actor.workspaceId
      || this.contacts.getRequestUserId() !== actor.userId || !actor.has("rental-os:station:view")) throw unavailable();
    if (!receiptOnly) await requireRentalIndustryEntitlement(this.contacts.industryEntitlement, tx, actor, RENTAL_INDUSTRY_FEATURES.partnerAssets);
    actor.current();
  }
  private observe<T>(tenantId: string, work: (tx: Tx, actor: PartnerActor) => Promise<T>) {
    const actor = partnerActor(tenantId);
    return this.store.$transaction(async tx => {
      await this.check(tx, actor);
      const result = await work(tx, actor);
      actor.current();
      return result;
    }, { isolationLevel: "RepeatableRead" });
  }
  list(tenantId: string, query: unknown): Promise<PartnerList> {
    const parsed = partnerListQuery.safeParse(query);
    if (!parsed.success) throw new BadRequestException("协议查询条件无效");
    const { after, locationId, status, expiresBy } = parsed.data;
    return this.observe(tenantId, async (tx, actor) => {
      if (locationId && actor.locations && !actor.locations.includes(locationId)) throw unavailable();
      const rows = await tx.$queryRaw<AgreementRow[]>(sql`SELECT a.* FROM rental_partner_agreements a
        WHERE ${partnerDirectoryScope(actor, parsed.data)}
          ${after ? sql`AND a.id>${after}` : sql``} ${locationId ? sql`AND a."locationId"=${locationId}` : sql``}
          ${status ? sql`AND a.status=${status}` : sql``} ${expiresBy ? sql`AND a."endsAt"<=${new Date(expiresBy)}` : sql``}
        ORDER BY a.id LIMIT 51`);
      return { rows: rows.slice(0, 50).map(row => {
        const record = decodePartner(actor, row);
        actor.visible(record.terms, record.createdBy);
        return partnerSummary(record);
      }), nextAfter: rows.length > 50 ? rows[49].id : null };
    });
  }
  assets(tenantId: string, query: unknown) {
    const parsed = partnerAssetQuery.safeParse(query);
    if (!parsed.success) throw new BadRequestException("合作实物筛选条件无效");
    return this.observe(tenantId, (tx, actor) => partnerPositions(tx, this.reads, actor, parsed.data));
  }
  /** 理赔消费原交易内的合作勾稽。原案件、订单、协议、实物及资金读权逐次复核。 */
  async insuranceClaimSources(tx: Tx, tenantId: string, orderId: string, caseId: string) {
    const actor = partnerActor(tenantId);
    await this.check(tx, actor);
    return readInsuranceClaimPartnerSources(tx, actor, orderId, caseId, { reads: this.reads, accounting: this.accounting() });
  }
  detail(tenantId: string, id: string): Promise<PartnerAgreement> {
    if (!uuid.safeParse(id).success) throw new BadRequestException("合作协议引用无效");
    return this.observe(tenantId, async (tx, actor) => {
      const record = await readPartner(tx, actor, id, false);
      if (!record) throw unavailable();
      const { timeline, versions, terminatedAt } = await partnerHistory(tx, actor, record);
      const { conflicts, handovers } = await partnerEvidence(tx, this.reads, actor, record);
      const successors = await visiblePartnerOwnership(tx, this.reads, actor, record, timeline);
      const reentries = await visiblePartnerReentries(tx, actor, record, timeline);
      let receipts = record.receipts;
      try {
        await verifyPartnerReplacements(tx, this.reads, actor, record, receipts);
      } catch (error) {
        if (!(error instanceof ForbiddenException || error instanceof NotFoundException)) throw error;
        receipts = receipts.map(row => row.replacesAgreement ? { ...row, replacesAgreement: null, replacesReceiptId: null } : row);
      }
      if (actor.seeSettlement && record.settlements.length) await partnerBases(tx, this.accounting(), actor, record, new Date());
      const history = timeline.flatMap(event => {
        if (event.input.action === "reenter" && !reentries.has(event.input.returnExitId)) return [];
        if (successors === null && ownershipChanges(event.input).length) return [];
        if (receipts !== record.receipts && event.input.action === "receive" && event.input.replacesAgreement) return [];
        if (event.input.action === "draft" && !actor.covers([event.input.terms.locationId, ...event.input.terms.returnLocationIds])) return [];
        const code = PARTNER_WRITE_CODES[event.action];
        if (code === PARTNER_ACCOUNT && !actor.seeAccount || code === PARTNER_SETTLE && !actor.seeSettlement
          || code === PARTNER_PAY && (!actor.seeSettlement || !actor.seeAccount)) return [];
        const { input } = event;
        return [{ revision: event.revision, recordedAt: event.recordedAt, recordedBy: event.recordedBy, action: event.action,
          reason: event.reason, evidenceReference: event.evidenceReference,
          ...(input.action === "receive" && { receiptId: event.eventId }),
          ...(input.action === "reenter" && { exitId: input.returnExitId, exitRevision: input.exitRevision,
            reenteredAssetId: reentries.get(input.returnExitId), reenteredAssetNo: input.assetNo }),
          ...("receiptId" in input && { receiptId: input.receiptId }),
          ...(input.action === "recall" && { notifiedAt: input.notifiedAt }),
          ...("effectiveAt" in input && { effectiveAt: input.effectiveAt }),
          ...(input.action === "return" && { exitId: input.exitId, exitRevision: input.exitRevision }),
          ...(input.action === "reconcile" && { settlementId: event.eventId }),
          ...("settlementId" in input && { settlementId: input.settlementId }),
          ...("lineId" in input && { lineId: input.lineId }),
          ...(code === PARTNER_PAY && { paymentId: event.eventId }) }];
      });
      const settlements = actor.seeSettlement ? record.settlements.map(({ receiptVersions: _internal, ...row }) => ({ ...row,
        paymentStatus: partnerPaymentPosition(row).paymentStatus,
        accountRevision: actor.seeAccount ? row.accountRevision : null,
        payments: actor.seeAccount ? row.payments : [] })) : null;
      return { ...partnerSummary(record), terms: { ...record.terms, fee: actor.seeTerms ? record.terms.fee : null },
        activatedAt: record.activatedAt, terminatedAt, versions, handovers, ownershipChanges: successors,
        termsRevision: record.termsRevision, history, conflicts, receipts, settlements,
        accounts: actor.seeAccount ? record.accounts : null };
    });
  }
  preview(tenantId: string, id: string, month: string) {
    if (!uuid.safeParse(id).success || !partnerMonth.safeParse(month).success) throw new BadRequestException("协议或结算月份无效");
    return this.observe(tenantId, async (tx, actor) => {
      if (!actor.seeSettlement) throw new ForbiddenException("缺少合作对账授权");
      const record = await readPartner(tx, actor, id, false);
      if (!record) throw unavailable();
      const history = await partnerHistory(tx, actor, record);
      const { conflicts, handovers } = await partnerEvidence(tx, this.reads, actor, record);
      if (conflicts.some(row => row.code === "source_changed")) throw partnerConflict();
      return partnerPreview(tx, this.accounting(), actor, record, month, new Date(), handovers, history);
    });
  }
  statement(tenantId: string, id: string, query: unknown, exporting: boolean) {
    const input = statementQuery.safeParse(query);
    if (!uuid.safeParse(id).success || !input.success || exporting !== !!input.data.previewToken)
      throw new BadRequestException("合作方、协议、对账月或导出版本无效");
    const { operatorId, month, previewToken } = input.data;
    return this.observe(tenantId, async (tx, actor) => {
      if (!actor.seeSettlement || exporting && !actor.has(PARTNER_EXPORT)) throw new ForbiddenException("缺少合作对账或导出权限");
      const record = await readPartner(tx, actor, id, false);
      if (!record || record.operatorId !== operatorId) throw unavailable();
      const [operator] = await tx.$queryRaw<{ name: string }[]>(sql`SELECT name FROM rental_fulfillment_operators
        WHERE "tenantId"=${tenantId} AND "workspaceId"=${actor.workspaceId} AND id=${record.operatorId}
          AND type='partner' AND status='enabled'`);
      if (operator?.name !== record.partnerName) throw unavailable();
      await partnerHistory(tx, actor, record);
      const { conflicts } = await partnerEvidence(tx, this.reads, actor, record);
      await partnerBases(tx, this.accounting(), actor, record, new Date());
      return partnerStatement(actor, record, month, conflicts, previewToken);
    });
  }
  async verify(tenantId: string, receipt: Exclude<PartnerOperation, { status: "unknown" }> & {
    rejectionFingerprint?: string; draftLocationIds?: string[]; ownershipReview?: true;
  }) {
    const actor = partnerActor(tenantId, receipt.action);
    if (receipt.action === "reenter" && !canReenter(actor)) throw unavailable();
    // 原号核对只返回原动作结果。权益关闭后仍须核当前动作权限、本人、原件及原地点。
    return this.store.$transaction(async tx => {
      await this.check(tx, actor, true);
      const firstDraft = receipt.status === "rejected" && receipt.expectedRevision === 0;
      if (firstDraft && (receipt.action !== "draft" || !receipt.draftLocationIds?.length)) return false;
      if (receipt.draftLocationIds && !actor.covers(receipt.draftLocationIds)) throw unavailable();
      if (receipt.ownershipReview && !actor.canManage) throw unavailable();
      const record = await readPartner(tx, actor, receipt.id, false);
      if (!record && !firstDraft) return false;
      const history = record && await partnerHistory(tx, actor, record);
      const revision = receipt.status === "committed" ? receipt.revision : receipt.expectedRevision;
      const event = history?.timeline[revision - 1];
      if (receipt.status === "committed" && (event?.eventId !== receipt.eventId || event.operationId !== receipt.operationId
        || event.action !== receipt.action || event.recordedAt !== receipt.recordedAt || event.recordedBy !== actor.userId)) return false;
      if (record && event?.input.action === "draft") actor.visible(event.input.terms, record.createdBy);
      if (record && history && receipt.action !== "draft" && receipt.action !== "activate") {
        // 接收号与结算单号均为原创建事件号。按修订而非毫秒截取，避免后收实物或后开的账单挡住原号回读。
        // 拒绝回执中的预期修订来自请求，不能据它缩小核权范围。
        const original = receipt.status === "committed" && revision < record.revision
          ? new Set(history.timeline.slice(0, revision).map(row => row.eventId))
          : undefined;
        const receipts = original ? record.receipts.filter(row => original.has(row.id)) : record.receipts;
        await partnerEvidence(tx, this.reads, actor, record, receipts);
        if (receipt.status === "committed" && event?.input.action === "reenter"
          && !(await visiblePartnerReentries(tx, actor, record, [event])).has(event.input.returnExitId)) throw unavailable();
        if (receipt.status === "committed" && event?.input.action === "receive" && event.input.replacesAgreement)
          await verifyPartnerReplacements(tx, this.reads, actor, record, [event.input]);
        if ([PARTNER_PAY, PARTNER_SETTLE].includes(PARTNER_WRITE_CODES[receipt.action])) {
          const settlements = original ? record.settlements.filter(row => original.has(row.id)) : record.settlements;
          await partnerBases(tx, this.accounting(), actor, { ...record, receipts, settlements }, new Date());
        }
      }
      if (record && receipt.status === "committed" && event && ownershipChanges(event.input).length
        && !await visiblePartnerOwnership(tx, this.reads, actor, record, [event])) throw unavailable();
      if (receipt.status === "committed" && event?.input.action === "resolve" && history) {
        const lineId = event.input.lineId;
        const resolutions = partnerClaimResolutions(history.timeline.slice(0, revision));
        const selected = resolutions.filter(row => row.lineId === lineId);
        const references = [...(selected.at(-2)?.references ?? []), ...(selected.at(-1)?.references ?? [])];
        if (references.length) await partnerClaimBooks(tx, actor, references);
      }
      actor.current();
      if (receipt.status === "rejected") {
        const { rejectionFingerprint, ...rejected } = receipt;
        const key = partnerOperationKey(actor, receipt.operationId);
        const rows = await tx.$queryRaw<Array<{ requestHash: string }>>(sql`SELECT i."requestHash" FROM rental_order_idempotency_records i
          WHERE i."tenantId"=${tenantId} AND i."workspaceId"=${actor.workspaceId} AND i.action=${partnerNamespace}
            AND i."idempotencyKey"=${key} AND i.status='succeeded' AND i."orderId" IS NULL AND i.response=CAST(${JSON.stringify(receipt)} AS JSONB)
            AND NOT EXISTS (SELECT 1 FROM rental_partner_events e WHERE e."tenantId"=i."tenantId"
              AND e."workspaceId"=i."workspaceId" AND e."operationKey"=i."idempotencyKey")`);
        actor.current();
        return rows.length === 1 && rejectionFingerprint === requestFingerprint({ key, rejected, requestHash: rows[0].requestHash });
      }
      return true;
    }, { isolationLevel: "RepeatableRead" });
  }

  async command(tx: Tx, tenantId: string, id: string, input: PartnerCommand) {
    const actor = partnerActor(tenantId, input.action);
    await lockRentalBusinessTenant(tx, tenantId);
    await this.check(tx, actor);
    const { workspaceId } = actor;
    const [space] = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM business_workspaces
      WHERE "tenantId"=${tenantId} AND id=${workspaceId} AND status='active' FOR UPDATE`);
    if (!space || !uuid.safeParse(id).success) throw unavailable();
    const prior = await readPartner(tx, actor, id, true);
    if (!prior && (input.action !== "draft" || input.expectedRevision !== 0)) throw unavailable();
    if ((prior?.revision ?? 0) !== input.expectedRevision) throw partnerConflict();
    const evidence = prior ? await partnerEvidence(tx, this.reads, actor, prior)
      : { conflicts: [], handovers: [], units: new Map<string, string>() };
    const { conflicts, handovers } = evidence;
    const history = prior && await partnerHistory(tx, actor, prior);
    const now = new Date(), eventId = randomUUID();
    let record: PartnerRecord;
    if (input.action === "draft") {
      const { terms } = input;
      if (prior && prior.status !== "draft" || Date.parse(terms.endAt) <= now.getTime()) throw partnerConflict();
      const partnerName = await partnerIdentity(tx, actor, terms);
      record = { id, createdBy: prior?.createdBy ?? actor.userId, revision: input.expectedRevision + 1, status: "draft",
        agreementNo: terms.agreementNo, operatorId: terms.operatorId, partnerName, ownerName: terms.ownerName,
        locationId: terms.locationId, itemGroupId: terms.itemGroupId, startAt: terms.startAt, endAt: terms.endAt,
        plannedQuantity: terms.plannedQuantity, receivedQuantity: 0, returnedQuantity: 0, recalledAt: null, activatedAt: null,
        terms, termsRevision: input.expectedRevision + 1, receipts: [], accounts: [], settlements: [] };
    } else {
      if (!prior || !history) throw unavailable();
      record = prior;
      record.revision++;
      if (input.action === "activate") {
        if (record.status !== "draft" || Date.parse(record.endAt) <= now.getTime()
          || await partnerIdentity(tx, actor, record.terms) !== record.partnerName) throw partnerConflict();
        record.status = "active";
        record.activatedAt = now.toISOString();
        record.termsRevision = record.revision;
      } else if (input.action === "extend") {
        if (record.status !== "active" || record.recalledAt || conflicts.some(row => row.code === "source_changed")
          || Date.parse(input.endAt) <= Math.max(Date.parse(record.endAt), now.getTime())
          || Date.parse(input.qualifiedUntil) < Date.parse(input.endAt)
          || await partnerIdentity(tx, actor, record.terms) !== record.partnerName) throw partnerConflict();
        record.endAt = input.endAt;
        record.terms = { ...record.terms, endAt: input.endAt, qualification: input.qualification, qualifiedUntil: input.qualifiedUntil };
        record.termsRevision = record.revision;
      } else if (input.action === "receive" || input.action === "inspect") {
        await partnerReceive(tx, this.reads, actor, record, input, eventId, now, evidence);
      } else if (input.action === "return") {
        partnerReturn(record, input, handovers);
      } else if (input.action === "reenter") {
        if (conflicts.some(row => row.receiptId === input.receiptId && row.code === "source_changed")) throw partnerConflict();
        await this.reenter(tx, await prepareAssetReentry(tx, actor, record, input, handovers));
      } else if (input.action === "recall") {
        const subject = input.receiptId ? partnerReceipt(record, input.receiptId) : record;
        if (record.status !== "active" || Date.parse(input.notifiedAt) > now.getTime()
          || Date.parse(input.effectiveAt) < Date.parse(input.notifiedAt) || Date.parse(input.effectiveAt) >= Date.parse(record.endAt)
          || subject.recalledAt && Date.parse(input.effectiveAt) >= Date.parse(subject.recalledAt)) throw partnerConflict();
        subject.recalledAt = new Date(input.effectiveAt).toISOString();
      } else if (input.action === "terminate") {
        const moved = new Set(input.ownershipChanges?.map(change => change.exitId));
        // 多件协议允许在另一件签退时核定先前的接续，终止时只需补齐尚未核定的交接。
        for (const event of history.timeline) {
          for (const change of ownershipChanges(event.input)) moved.add(change.exitId);
        }
        if (history.timeline.some(event => event.input.action === "reenter" && !moved.has(event.input.returnExitId)))
          throw new ConflictException("请同时核定已再次入库实物的权属接续");
        if (record.status === "terminated" || Date.parse(input.effectiveAt) > now.getTime()
          || record.activatedAt && Date.parse(input.effectiveAt) < Date.parse(record.activatedAt)
          || releasedQuantity(handovers) !== record.receivedQuantity
          || handovers.some(item => Date.parse(item.handedOverAt) > Date.parse(input.effectiveAt)))
          throw new ConflictException("须先完成并核对全部实物交回");
        record.status = "terminated";
      } else if (input.action === "account") {
        const previous = record.accounts.at(-1);
        if (!record.activatedAt || Date.parse(input.verifiedAt) > now.getTime()
          || previous && Date.parse(input.verifiedAt) <= Date.parse(previous.verifiedAt)) throw partnerConflict();
        record.accounts.push({ revision: record.revision, beneficiary: input.beneficiary, accountReference: input.accountReference,
          accountLastFour: input.accountLastFour, verifiedAt: input.verifiedAt, evidenceReference: input.evidenceReference });
      } else {
        if (conflicts.some(row => row.code === "source_changed")) throw partnerConflict();
        await partnerSettle(tx, this.accounting(), actor, record, input, eventId, now, handovers, history);
      }
    }
    await verifyNewPartnerOwnership(tx, this.reads, actor, record, input, evidence, now);
    actor.current();
    return persistPartner(tx, actor, record, input, eventId, now);
  }
}
