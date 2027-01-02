/** 采购实物与实付退回按原接收关联分别追加。持原租户、空间、凭证和实物锁，绝不推进库存或付款。 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RequestIdentity } from "@rental-os/platform-server/request-identity";
import { isDeepStrictEqual } from "node:util";
import type { RentalCoreFactContacts, RentalCoreFactStorage, RentalCoreFactTransaction } from "./core-fact-storage";
import { PurchaseReturnCommandSchema, PurchaseReturnQuerySchema, type PurchaseReturnAction,
  type PurchaseReturnClaim, type PurchaseReturnCommand } from "./asset-purchase-returns";
import { RENTAL_INDUSTRY_FEATURES, requireRentalIndustryEntitlement } from "./industry-entitlements";
import { purchaseReturnAuthority, type OriginalReturn } from "./purchase-return-policy";
import { lockRentalBusinessTenant } from "./postgres-business-fence";
import { periodAuthority } from "./postgres-asset-accounting";
import type { AssetPeriodTarget } from "./asset-accounting-period";
import type { RentalAssetAcquisitionRepository } from "./postgres-asset-acquisitions";
import type { RentalAssetExitRepository } from "./postgres-asset-exit";
import { purchaseSource } from "./postgres-purchase-return-source";
import { appendPurchaseReturn, verifyRejectedReturn } from "./postgres-purchase-return-storage";
import { exitClaimIds, purchaseHandovers } from "./postgres-purchase-handover";
import { matchesReturn, purchaseRefunds, refundTarget, type PurchasePaymentReads } from "./postgres-purchase-refunds";

interface Reads<T extends RentalCoreFactTransaction> extends PurchasePaymentReads<T> {
  exits: RentalAssetExitRepository<T>;
  acquisitions: RentalAssetAcquisitionRepository<T>;
}
const denied = () => new ForbiddenException("采购退回身份、经营范围或原件访问权限已变化");

export class RentalPurchaseReturnRepository<T extends RentalCoreFactTransaction> {
  constructor(private readonly store: RentalCoreFactStorage<T>, private readonly contacts: RentalCoreFactContacts<T>,
    private readonly reads: Reads<T>) {}

  private async context(tx: T, tenantId: string, action?: PurchaseReturnAction, receiptOnly = false) {
    const identity = structuredClone(this.contacts.getRequestIdentity()) as Partial<RequestIdentity> | undefined;
    const workspaceId = this.contacts.getRequestWorkspaceId() ?? "";
    const locations = structuredClone(this.contacts.getRequestLocationIds()), dataScope = this.contacts.getRequestDataScope();
    const access = purchaseReturnAuthority(identity, tenantId, workspaceId, action);
    const current = async () => {
      if (await this.contacts.resolveWorkspaceId(tx, tenantId) !== workspaceId || this.contacts.getRequestWorkspaceId() !== workspaceId
        || this.contacts.getRequestUserId() !== access.actor || !isDeepStrictEqual(identity, this.contacts.getRequestIdentity())
        || !isDeepStrictEqual(locations, this.contacts.getRequestLocationIds()) || dataScope !== this.contacts.getRequestDataScope()) throw denied();
    };
    const write = !!action && !receiptOnly;
    if (write) await lockRentalBusinessTenant(tx, tenantId);
    await current();
    if (!receiptOnly) await requireRentalIndustryEntitlement(this.contacts.industryEntitlement, tx, { tenantId, workspaceId },
      RENTAL_INDUSTRY_FEATURES.assetLifecycle);
    if (write) {
      const spaces = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM business_workspaces
        WHERE "tenantId"=${tenantId} AND id=${workspaceId} FOR UPDATE`);
      if (spaces.length !== 1) throw denied();
    }
    const financial = (kind: AssetPeriodTarget["kind"]) => {
      periodAuthority(identity, tenantId, workspaceId, { kind }, action === "refund" ? "refund" : undefined);
    };
    const source = async (claimId: string) => {
      const value = await purchaseSource(tx, this.reads.acquisitions, tenantId, claimId, write);
      if (value.record.workspaceId !== workspaceId) throw denied();
      if (action === "refund") financial(value.claim.source.assetId ? "asset" : "lot");
      return value;
    };
    return { ...access, workspaceId, locations, current, source, financial };
  }

  read(tenantId: string, value: unknown) {
    const parsed = PurchaseReturnQuerySchema.safeParse(value);
    if (!parsed.success) throw new BadRequestException("请指定唯一的接收关联、退出单或采购退款原件");
    const query = parsed.data;
    return this.store.$transaction(async tx => {
      const scope = await this.context(tx, tenantId);
      let ids: string[];
      if ("claimId" in query) ids = [query.claimId];
      else if ("exitId" in query) {
        const { record } = await this.reads.exits.purchaseExit(tx, tenantId, query.exitId, false, false);
        ids = record.disposition && ["retire", "return_to_owner"].includes(record.fields.type) ? await exitClaimIds(tx, record) : [];
      } else {
        const target = await refundTarget(tx, tenantId, scope.workspaceId, query.refundId);
        if (!target) throw new NotFoundException("采购退款不在当前范围");
        scope.financial(target.kind);
        ids = [target.claimId];
      }
      const claims: PurchaseReturnClaim[] = [];
      for (const id of ids) {
        const source = await scope.source(id);
        const { record, claim, line, receivedQuantity } = source;
        const physical = await purchaseHandovers(tx, source, this.reads.exits, scope.locations, scope.handover);
        const { handovers } = physical;
        if ("exitId" in query && !handovers.entries.some(row => row.handover.exitId === query.exitId)
          && !handovers.options.some(row => row.exitId === query.exitId)) continue;
        let refunds: PurchaseReturnClaim["refunds"] = null;
        try {
          scope.financial(claim.source.assetId ? "asset" : "lot");
          refunds = await purchaseRefunds(tx, source, this.reads, handovers, scope.refund, false);
        } catch (error) {
          // 仅凭采购及库存权限可以核实返还，不能从条数、金额或操作号旁读资金。
          if (!(error instanceof ForbiddenException) || "refundId" in query) throw error;
        }
        if ("refundId" in query && !refunds?.entries.some(row => row.refund.refundId === query.refundId)
          && !refunds?.options.some(row => row.refundId === query.refundId)) throw new NotFoundException("采购退款不在当前范围");
        await source.current();
        claims.push({ acquisitionId: record.id, acquisitionRevision: record.revision, claimId: claim.id, lineId: line.id,
          receiptId: claim.source.id, receiptType: claim.source.type, itemGroupId: line.itemGroupId, locationId: line.locationId,
          supplierName: record.fields.supplierName, unit: line.unit, lineQuantity: line.quantity, receivedQuantity,
          claimQuantity: claim.quantity, ...physical, refunds });
      }
      await scope.current();
      return { claims };
    }, { isolationLevel: "RepeatableRead" }).catch(error => {
      // 对退款号反查使用同一不可见结果，避免凭有无权限区分别人的原件与不存在的编号。
      if ("refundId" in query && (error instanceof ForbiddenException || error instanceof NotFoundException))
        throw new NotFoundException("采购退款不在当前范围");
      throw error;
    });
  }

  async command(tx: T, tenantId: string, claimId: string, value: PurchaseReturnCommand) {
    const parsed = PurchaseReturnCommandSchema.safeParse(value);
    if (!parsed.success || !isDeepStrictEqual(value, parsed.data)) throw new BadRequestException("采购退回原件引用或修订无效");
    const input = parsed.data;
    const scope = await this.context(tx, tenantId, input.action);
    const source = await scope.source(claimId);
    if (input.acquisitionId !== source.record.id || input.acquisitionRevision !== source.record.revision || input.lineId !== source.line.id)
      throw new ConflictException("取得凭证或原行修订已变化，请重新核对");
    const { handovers } = await purchaseHandovers(tx, source, this.reads.exits, scope.locations, scope.handover, input);
    let result: { id: string; revision: number };
    if (input.action === "handover") {
      const option = handovers.options.find(row => row.exitId === input.exitId && row.exitRevision === input.exitRevision && row.rootId === input.rootId);
      if (!option || input.expectedRevision !== handovers.revision || input.quantity > option.availableQuantity)
        throw new ConflictException("原交接、采购退回修订或可关联数量已变化，请核对实际处置及剩余份额");
      const { availableQuantity: _available, ...fact } = option;
      result = await appendPurchaseReturn(tx, source, scope.actor, input, fact, handovers.entries.at(-1)?.recordedAt);
    } else {
      const refunds = await purchaseRefunds(tx, source, this.reads, handovers, scope.refund, false);
      const fact = refunds?.options.find(row => row.refundId === input.refundId && row.refundRevision === input.refundRevision
        && row.originalId === input.originalId);
      if (!refunds || !fact || input.expectedRevision !== refunds.revision || !matchesReturn(handovers, fact, input.returnId))
        throw new ConflictException("退款已关联或与原付款、接收份额、返还原件不一致，请核对原账");
      result = await appendPurchaseReturn(tx, source, scope.actor, input, fact, refunds.entries.at(-1)?.recordedAt);
    }
    await source.current();
    await scope.current();
    return result;
  }

  verifyReceipt(tenantId: string, original: OriginalReturn) {
    const { input, receipt } = original;
    return this.store.$transaction(async tx => {
      const scope = await this.context(tx, tenantId, receipt.action, true);
      if (original.tenantId !== tenantId || original.workspaceId !== scope.workspaceId || original.actorId !== scope.actor) return false;
      let verified: boolean;
      if (receipt.status === "rejected") {
        // 接收被撤销或修订落后本身即可导致拒绝。核当前及原版本的可见范围，不再要求它仍可办理。
        const document = await this.reads.acquisitions.receiptCostDocument(tx, tenantId, receipt.claimId, false);
        if (document.record.id === input.acquisitionId && input.acquisitionRevision <= document.record.revision)
          await document.assertRevisionVisible(input.acquisitionRevision);
        if (input.action === "refund") {
          scope.financial(document.claim.source.assetId ? "asset" : "lot");
          const target = await refundTarget(tx, tenantId, scope.workspaceId, input.refundId);
          if (target?.claimId === receipt.claimId) {
            await this.reads.costs.assertRefundReceiptScope(tx, tenantId, receipt.claimId);
            if (target.kind === "asset") await this.reads.profiles.accountingSource(tx, tenantId, target.id, false);
            else await this.reads.lots.rentSource(tx, tenantId, target.id, false, false);
          }
        } else {
          const exits = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM rental_asset_exits
            WHERE "tenantId"=${tenantId} AND "workspaceId"=${scope.workspaceId} AND id=${input.exitId}`);
          if (exits.length) await this.reads.exits.purchaseExit(tx, tenantId, input.exitId, false, true);
        }
        verified = input.expectedRevision === receipt.expectedRevision && await verifyRejectedReturn(tx, original);
        await document.assertCurrent();
      } else {
        const source = await scope.source(receipt.claimId);
        const { handovers } = await purchaseHandovers(tx, source, this.reads.exits, scope.locations, false, undefined, true);
        const history = input.action === "handover" ? handovers : await purchaseRefunds(tx, source, this.reads, handovers, false, true);
        const row = history?.entries[receipt.revision - 1];
        verified = !!row && input.expectedRevision + 1 === receipt.revision && row.id === receipt.id
          && row.operationId === receipt.operationId && row.recordedBy === scope.actor
          && row.lineId === input.lineId && row.acquisitionId === input.acquisitionId && row.acquisitionRevision === input.acquisitionRevision;
        await source.current();
      }
      await scope.current();
      return verified;
    }, { isolationLevel: "RepeatableRead" });
  }
}
