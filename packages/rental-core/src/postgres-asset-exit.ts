/** 退出单沿当前主体、原资产/批次和两端地点授权。交接时在原库存事务重新核权、核冲突并落唯一实物凭证。 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RequestIdentity } from "@rental-os/platform-server/request-identity";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { ASSET_EXIT_KINDS, AssetExitListQuerySchema, AssetExitReadQuerySchema, type AssetExitAction, type AssetExitCashEntry, type AssetExitConflict,
  type AssetExitFields, type AssetExitKind, type AssetExitList, type AssetExitReceipt, type AssetExitRecord, type AssetExitView } from "./asset-exit";
import { cashAction, exitAuthority, exitFundHistory, exitInvalid, exitNamespace, exitOperationKey, makeCashEntry, nextExitStatus, parseExitCommand } from "./asset-exit-policy";
import { ASSET_PROFILE_READ_CODES, assetProfileId } from "./asset-operating-profile";
import { ASSET_TRANSFER_READ_CODES } from "./asset-transfers";
import { ACQUISITION_READ_CODES } from "./asset-acquisitions";
import type { RentalAssetAcquisitionRepository } from "./postgres-asset-acquisitions";
import { exitClaimFilter, exitOrigins, exitPurchaseHandover, readExitClaim } from "./postgres-asset-exit-origins";
import { purchaseReturnAuthority } from "./purchase-return-policy";
import { postgresUtc } from "./postgres-utc";
import { requestFingerprint } from "./postgres-idempotency";
import { LOT_READ_CODES } from "./operating-lots";
import { RentalInventoryMode } from "./contracts";
import type { RentalCoreFactContacts, RentalCoreFactStorage, RentalCoreFactTransaction } from "./core-fact-storage";
import { RENTAL_INDUSTRY_FEATURES, requireRentalIndustryEntitlement } from "./industry-entitlements";
import { lockRentalBusinessTenant } from "./postgres-business-fence";
import { readRentalFulfillmentAdmission } from "./postgres-fulfillment-admission";
import type { InventoryLockTarget } from "./postgres-core-facts";
import { exitedQuantity, type AssetExitSubject } from "./postgres-asset-exit-facts";
import { type ExitConflictReads, exitConflict, inspectExitConflicts } from "./postgres-asset-exit-conflicts";
import { loadExit, parseExitRow, exitHistories, exitHistory, exitVisibility, persistExit, type ExitRow } from "./postgres-asset-exit-storage";

interface ExitDependencies<Tx extends RentalCoreFactTransaction> extends ExitConflictReads<Tx> {
  acquisitions: RentalAssetAcquisitionRepository<Tx>;
  assetWhere(tx: Tx, tenantId: string, workspaceId: string, id: string): Promise<Prisma.RentalAssetWhereInput>;
  subject(tx: Tx, tenantId: string, kind: AssetExitKind, id: string, lock: boolean): Promise<AssetExitSubject>;
  lockInventory(tenantId: string, locationId: string, targets: InventoryLockTarget[], tx: Tx): Promise<void>;
  dispose(tx: Tx, record: AssetExitRecord, actor: string, handedOverAt: string): Promise<Pick<NonNullable<AssetExitRecord["disposition"]>, "sourceId" | "sourceType">>;
}
export type ExitReference = Pick<AssetExitFields, "target" | "targetLocationId">;
const uuid = z.string().uuid();
const locationsOf = (ref: ExitReference) => [...new Set([ref.target.locationId, ...(ref.targetLocationId ? [ref.targetLocationId] : [])])].sort();

function observation(asOf?: string) {
  const now = Date.now();
  const instant = asOf ? Date.parse(asOf) : now;
  if (instant > now) throw new BadRequestException("退出记录的截至时点不能晚于当前时间");
  return { observedAt: new Date(instant).toISOString(), historical: !!asOf };
}

export class RentalAssetExitRepository<Tx extends RentalCoreFactTransaction> {
  constructor(private readonly store: RentalCoreFactStorage<Tx>, private readonly contacts: RentalCoreFactContacts<Tx>,
    private readonly dependencies: ExitDependencies<Tx>) {}

  private async scope(tx: Tx, tenantId: string, action?: AssetExitAction, receiptOnly = false) {
    const identity = structuredClone(this.contacts.getRequestIdentity()) as Partial<RequestIdentity> | undefined;
    const workspaceId = this.contacts.getRequestWorkspaceId() ?? "", locations = structuredClone(this.contacts.getRequestLocationIds());
    const dataScope = this.contacts.getRequestDataScope();
    const access = exitAuthority(identity, tenantId, workspaceId, action);
    const current = async () => {
      if (await this.contacts.resolveWorkspaceId(tx, tenantId) !== workspaceId || !isDeepStrictEqual(identity, this.contacts.getRequestIdentity())
        || this.contacts.getRequestUserId() !== access.actor || this.contacts.getRequestWorkspaceId() !== workspaceId
        || this.contacts.getRequestDataScope() !== dataScope || !isDeepStrictEqual(locations, this.contacts.getRequestLocationIds()))
        throw new ForbiddenException("资产退出身份或范围已变化");
    };
    const includes = (id: string) => locations === undefined || locations.includes(id);
    const visible = (reference: ExitReference, createdBy?: string) => {
      if (!locationsOf(reference).every(includes) || (createdBy && dataScope === "own" && access.actor !== createdBy))
        throw new ForbiddenException("当前账号缺少退出单或两端地点权限");
    };
    const project = (record: AssetExitRecord): AssetExitRecord => ({ ...record,
      fields: { ...record.fields, sale: access.seePrice ? record.fields.sale : null }, funds: access.seeCash ? record.funds : null });
    await current();
    if (!receiptOnly) await requireRentalIndustryEntitlement(this.contacts.industryEntitlement, tx, { tenantId, workspaceId }, RENTAL_INDUSTRY_FEATURES.assetLifecycle);
    const canReadAsset = access.has(ASSET_PROFILE_READ_CODES) && access.has(["rental-core:asset:view", "rental-core:asset:manage"]);
    const canReadTransfers = identity?.audience === "operator" && !identity.staffApi && access.has(ASSET_TRANSFER_READ_CODES);
    const lookup = async (claimId: string | undefined, observedAt: string) => {
      if (!claimId) return;
      const origin = await readExitClaim(tx, this.dependencies.acquisitions, tenantId, workspaceId, claimId, observedAt);
      if (!origin) throw new NotFoundException("该时点没有可见的原接收关联");
      return origin;
    };
    return { ...access, tenantId, workspaceId, locations, dataScope, includes, current, visible, project, canReadAsset, canReadTransfers, lookup };
  }

  /** 采购关联只核对原退出及交接，沿调用方事务与当前实物权限读取，禁止再次扣减。 */
  async purchaseExit(tx: Tx, tenantId: string, id: string, lock: boolean, receiptOnly: boolean) {
    const scope = await this.scope(tx, tenantId, undefined, receiptOnly);
    const record = await loadExit(tx, tenantId, scope.workspaceId, id, lock);
    if (!record) throw new NotFoundException("退出原件不在当前范围");
    scope.visible(record.fields, record.createdBy);
    const { kind, id: targetId } = record.fields.target;
    const { source } = await this.dependencies.subject(tx, tenantId, kind, targetId, lock);
    if (!scope.includes(source.target.locationId)) throw new ForbiddenException("实物当前地点不在办理范围");
    await exitHistory(tx, record);
    await scope.current();
    return { record, source };
  }

  source(tenantId: string, kind: AssetExitKind, id: string) {
    return this.store.$transaction(async tx => (await this.sourceIn(tx, tenantId, kind, id, false)).source,
      { isolationLevel: "RepeatableRead" });
  }

  /** 采用准备沿原业务事务重新核定档案、地点和交接余量。权属明细只在退出域内读取。 */
  async sourceIn(tx: Tx, tenantId: string, kind: AssetExitKind, id: string, preparing: boolean) {
    if (!ASSET_EXIT_KINDS.includes(kind) || !assetProfileId.safeParse(id).success) throw new BadRequestException("退出对象引用无效");
    const scope = await this.scope(tx, tenantId, preparing ? "propose" : undefined);
    // 已结束的对象仍可从原清单回查，剩余量为零，写入时另核终止原件。
    const { source, ownershipKnown, ended, serviceStart } = await this.dependencies.subject(tx, tenantId, kind, id, preparing);
    if (!scope.includes(source.target.locationId)) throw new ForbiddenException("实物当前地点不在办理范围");
    await scope.current();
    return { source, ownershipKnown, ended, serviceStart };
  }

  list(tenantId: string, value: unknown): Promise<Omit<AssetExitList, "timeZone">> {
    const parsed = AssetExitListQuerySchema.safeParse(value);
    if (!parsed.success) throw new BadRequestException("资产退出筛选无效");
    const query = parsed.data;
    return this.store.$transaction(async tx => {
      const scope = await this.scope(tx, tenantId);
      const { workspaceId, locations, has, canReadAsset } = scope;
      const time = observation(query.asOf);
      if (query.fundStatus && !scope.seeCash) throw new ForbiddenException("筛选处置回款需要财务读取权限");
      const origin = await scope.lookup(query.claimId, time.observedAt);
      const visible = exitVisibility({ ...scope, own: scope.dataScope === "own" }, canReadAsset, has(LOT_READ_CODES));
      // 在时点修订上筛选，避免把今天的收齐或撤回状态用于历史分页。
      const rows = await tx.$queryRaw<Array<ExitRow & { version: number }>>(sql`
        SELECT e.*, snapshot.revision AS version
        FROM rental_asset_exits e
        JOIN LATERAL (SELECT v.revision,v.body FROM rental_asset_exit_events v
          WHERE v."tenantId"=e."tenantId" AND v."workspaceId"=e."workspaceId" AND v."exitId"=e.id
            AND v."recordedAt"<=${postgresUtc(new Date(time.observedAt))}
            ${scope.seeCash ? sql`` : sql`AND v.action NOT IN ('receive','refund','reverse')`}
          ORDER BY v.revision DESC LIMIT 1) snapshot ON TRUE
        WHERE e."tenantId"=${tenantId} AND e."workspaceId"=${workspaceId}
        ${origin ? sql`AND ${exitClaimFilter(origin)}` : sql``}
        AND ${visible}
        ${query.after ? sql`AND e.id>${query.after}` : sql``} ${query.kind ? sql`AND e.kind=${query.kind}` : sql``}
        ${query.targetId ? sql`AND e."targetId"=${query.targetId}` : sql``} ${query.type ? sql`AND e.type=${query.type}` : sql``}
        ${query.locationId ? sql`AND e."locationId"=${query.locationId}` : sql``}
        ${query.status ? sql`AND snapshot.body#>>'{after,status}'=${query.status}` : sql``}
        ${query.fundStatus ? sql`AND snapshot.body#>>'{after,funds,status}'=${query.fundStatus}` : sql``}
        ORDER BY e.id LIMIT 51`);
      const latest = rows.slice(0, 50).map(row => {
        const record = parseExitRow(row, tenantId, workspaceId);
        scope.visible(record.fields, record.createdBy);
        return record;
      });
      const versions = await exitHistories(tx, latest, { asOf: time.observedAt, seeCash: scope.seeCash });
      const records: AssetExitRecord[] = [];
      const subjects = new Map<string, AssetExitSubject>();
      for (const [index, { record }] of versions.entries()) {
        if (record.revision !== rows[index].version || query.fundStatus && record.funds?.status !== query.fundStatus
          || query.status && record.status !== query.status) throw exitInvalid();
        if (origin) {
          const { kind, id } = record.fields.target;
          const subject = subjects.get(id) ?? await this.dependencies.subject(tx, tenantId, kind, id, false);
          subjects.set(id, subject);
          await exitOrigins(tx, this.dependencies.acquisitions, record, subject, time.observedAt, locations, origin);
        }
        records.push(scope.project(record));
      }
      await scope.current();
      return { ...time, rows: records, after: query.after ?? null, nextAfter: rows.length > 50 ? records.at(-1)!.id : null };
    }, { isolationLevel: "RepeatableRead" });
  }

  read(tenantId: string, id: string, value: unknown = {}): Promise<Omit<AssetExitView, "timeZone">> {
    const parsed = AssetExitReadQuerySchema.safeParse(value);
    if (!uuid.safeParse(id).success || !parsed.success) throw new BadRequestException("资产退出单标识或查询条件无效");
    return this.store.$transaction(async tx => {
      const scope = await this.scope(tx, tenantId);
      const time = observation(parsed.data.asOf);
      const latest = await loadExit(tx, tenantId, scope.workspaceId, id);
      if (!latest) throw new NotFoundException("退出单不在当前经营空间");
      scope.visible(latest.fields, latest.createdBy);
      const { target } = latest.fields;
      const subject = await this.dependencies.subject(tx, tenantId, target.kind, target.id, false);
      const { record, history, cashFacts, receipts, balances } = await exitHistory(tx, latest, { asOf: time.observedAt, seeCash: scope.seeCash });
      const origin = await scope.lookup(parsed.data.claimId, time.observedAt);
      const canReadOrigins = scope.has(ACQUISITION_READ_CODES);
      if (canReadOrigins) purchaseReturnAuthority(this.contacts.getRequestIdentity() as Partial<RequestIdentity>, tenantId, scope.workspaceId);
      const origins = canReadOrigins ? await exitOrigins(tx, this.dependencies.acquisitions, record, subject,
        time.observedAt, scope.locations, origin, { exits: this, historical: time.historical, canReadTransfers: scope.canReadTransfers }) : null;
      const purchaseHandover = exitPurchaseHandover(record, origins, time.historical);
      const conflicts = time.historical || ["disposed", "cancelled", "rejected"].includes(record.status) ? []
        : await inspectExitConflicts(tx, this.dependencies, record, subject, scope, new Date().toISOString(), false);
      // 历史冲突引用只在原对象此刻仍可导航时回显，办理时的读权不能延续给下一位查看者。
      const visible = new Set(conflicts.map(row => `${row.resource}:${row.sourceId}`));
      const events = history.map(row => {
        const authorized = new Map<string, AssetExitConflict>();
        for (const item of row.conflicts) {
          const link = `${item.resource}:${item.sourceId}`;
          if (item.sourceId && visible.has(link)) authorized.set(`${item.code}:${link}`, item);
          else authorized.set(item.code, { code: item.code, resource: null, sourceId: null });
        }
        return { ...row, conflicts: [...authorized.values()] };
      });
      const total = time.historical ? await exitedQuantity(tx, tenantId, scope.workspaceId, target.kind, target.id, time.observedAt)
        : subject.source.exitedQuantity;
      const ended = subject.restructuredAt && Date.parse(subject.restructuredAt) <= Date.parse(time.observedAt);
      // 父批次拆并会移交剩余份额，不能把它算成实物退出，也不能继续用当初申请数量办理。
      const remainingQuantity = time.historical ? (ended ? 0 : record.source.quantity - total) : subject.source.remainingQuantity;
      const remainingAfterHandover = record.disposition ? record.source.remainingQuantity - record.disposition.quantity : null;
      if (record.source.quantity !== subject.source.quantity || total < record.source.exitedQuantity || remainingQuantity < 0
        || remainingAfterHandover !== null && remainingQuantity > remainingAfterHandover) throw exitInvalid();
      const payments = scope.seeCash && record.funds ? cashFacts.map(row => ({ ...row, balanceAfter: balances.get(row.revision)!,
        ...(row.action === "receive" && { adjustableAmount: receipts.get(row.id)!.remaining }) })) : null;
      await scope.current();
      return { ...time, record: scope.project(record), origins, purchaseHandover,
        quantities: { remainingAfterHandover, exitedQuantity: total, remainingQuantity },
        history: events, conflicts: time.historical && record.status === "blocked" ? events.at(-1)!.conflicts : conflicts, cash: payments };
    }, { isolationLevel: "RepeatableRead" });
  }

  /** 只读本人原结果，即使权益关闭也必须重新通过对象、两端地点及当前动作权限。 */
  verifyReceipt(tenantId: string, receipt: Exclude<AssetExitReceipt, { status: "unknown" }>, proposal: ExitReference | null) {
    return this.store.$transaction(async tx => {
      const scope = await this.scope(tx, tenantId, receipt.action, true);
      const rejectedProposal = receipt.status === "rejected" && receipt.action === "propose";
      const record = rejectedProposal ? null : await loadExit(tx, tenantId, scope.workspaceId, receipt.id);
      const ref = rejectedProposal ? proposal : record?.fields;
      if (!ref) return false;
      scope.visible(ref, record?.createdBy);
      if (rejectedProposal && ref.target.kind === "asset") {
        // 缺经营档案本身可能是拒绝原因。仍要核当前单件、本人和地点范围，不能要求先补档才能读拒绝收据。
        const where = await this.dependencies.assetWhere(tx, tenantId, scope.workspaceId, ref.target.id);
        if (!scope.canReadAsset || !await tx.rentalAsset.findFirst({ where: { tenantId, workspaceId: scope.workspaceId,
          id: ref.target.id, AND: [where] }, select: { id: true } })) throw new ForbiddenException("退出申请的原资产已不可读取");
      } else await this.dependencies.subject(tx, tenantId, ref.target.kind, ref.target.id, false);
      if (receipt.status === "committed") {
        if (!record) return false;
        if (proposal && (!isDeepStrictEqual(proposal.target, record.fields.target)
          || proposal.targetLocationId !== record.fields.targetLocationId)) return false;
        const event = (await exitHistory(tx, record)).history[receipt.revision - 1];
        if (!event || event.recordedBy !== scope.actor || event.operationId !== receipt.operationId || event.action !== receipt.action
          || event.status !== receipt.exitStatus || event.revision !== receipt.revision) return false;
      } else {
        const { workspaceId, actor: actorId } = scope;
        const key = exitOperationKey(workspaceId, actorId, receipt.operationId);
        const original = { tenantId, workspaceId, actorId, proposal, receipt };
        const rows = await tx.$queryRaw<Array<{ requestHash: string; fingerprint: string | null }>>(sql`
          SELECT "requestHash", response->>'rejectionFingerprint' AS fingerprint FROM rental_order_idempotency_records
          WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND action=${exitNamespace} AND "idempotencyKey"=${key}
            AND status='succeeded' AND "orderId" IS NULL AND (response-'rejectionFingerprint')=CAST(${JSON.stringify(original)} AS JSONB)
            AND NOT EXISTS (SELECT 1 FROM rental_asset_exit_events WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
              AND "recordedBy"=${actorId} AND "operationId"=${receipt.operationId})`);
        // 早期拒绝仅存本人原请求摘要和结果；新收据同时核实两者的绑定。
        if (rows.length !== 1 || !/^[a-f0-9]{64}$/u.test(rows[0].requestHash)
          || rows[0].fingerprint !== null && rows[0].fingerprint !== requestFingerprint({ ...original, requestHash: rows[0].requestHash }))
          throw exitInvalid();
      }
      await scope.current();
      return true;
    }, { isolationLevel: "RepeatableRead" });
  }

  async command(tx: Tx, tenantId: string, id: string, action: AssetExitAction, value: unknown, timeZone: string) {
    if (!uuid.safeParse(id).success) throw new BadRequestException("资产退出单标识无效");
    const input = parseExitCommand(action, value);
    await lockRentalBusinessTenant(tx, tenantId);
    const scope = await this.scope(tx, tenantId, action);
    const { workspaceId, actor } = scope;
    const spaces = await tx.$queryRaw<Array<{ id: string }>>(sql`SELECT id FROM business_workspaces
      WHERE "tenantId"=${tenantId} AND id=${workspaceId} FOR UPDATE`);
    if (spaces.length !== 1) throw new ForbiddenException("原经营空间已变化");
    const before = await loadExit(tx, tenantId, workspaceId, id, true);
    if (before) scope.visible(before.fields, before.createdBy);
    const fields = "fields" in input ? input.fields : before?.fields;
    if (!fields) throw new NotFoundException("退出单不在当前范围");
    scope.visible(fields);
    const { target } = fields;
    const checking = action === "check" || action === "approve" || action === "dispose";
    if (before && checking) {
      const inventoryMode = target.kind === "asset" ? RentalInventoryMode.Serialized : RentalInventoryMode.Quantity;
      await this.dependencies.lockInventory(tenantId, target.locationId, [{ itemGroupId: before.source.itemGroupId, inventoryMode }], tx);
    }
    const subject = await this.dependencies.subject(tx, tenantId, target.kind, target.id, true);
    if ((before?.revision ?? 0) !== input.expectedRevision || (action === "propose") !== !before)
      throw new ConflictException("退出单已存在或修订已变化，请核对原操作");
    if (before && (action === "approve" || action === "reject") && before.createdBy === actor)
      throw new ForbiddenException("处置审批须由申请人以外的授权人员独立复核");
    if (!before && (subject.ended || !isDeepStrictEqual(subject.source.target, target)
      || fields.quantity > subject.source.remainingQuantity)) throw new ConflictException("原权属修订、地点或可退出数量已变化");
    if (!before || checking) await readRentalFulfillmentAdmission(tx, tenantId, workspaceId,
      locationsOf(fields).map(locationId => ({ locationId, capability: "storage" })));
    const previous = before ? await exitHistory(tx, before) : { cash: [] };
    const now = new Date().toISOString();
    if (before && Date.parse(before.updatedAt) > Date.parse(now)) throw exitInvalid();
    let conflicts: AssetExitConflict[] = [];
    if (before && checking) {
      const at = "handedOverAt" in input ? new Date(input.handedOverAt).toISOString() : now;
      conflicts = await inspectExitConflicts(tx, this.dependencies, before, subject, scope, at, action === "dispose");
      if (action !== "check" && conflicts.length) throw exitConflict(conflicts, action === "dispose");
    }
    const status = nextExitStatus(before?.status, action, conflicts.length > 0);
    const revision = input.expectedRevision + 1;
    const record: AssetExitRecord = before ? { ...before, revision, status, updatedAt: now, recordedBy: actor }
      : { tenantId, workspaceId, id, revision, status, fields, source: { ...subject.source, timeZone }, reason: input.reason,
          createdAt: now, createdBy: actor, updatedAt: now, recordedBy: actor, approval: null, disposition: null, funds: null };
    let payment: AssetExitCashEntry | null = null;
    if ("validUntil" in input) {
      if (Date.parse(input.validUntil) <= Date.now()) throw new ConflictException("审批有效期必须晚于当前时间");
      record.approval = { approvedAt: now, approvedBy: actor, revision, validUntil: new Date(input.validUntil).toISOString(),
        evidenceReference: input.evidenceReference };
    } else if ("handedOverAt" in input) {
      const approval = record.approval;
      if (!approval || approval.revision !== input.approvalRevision || input.approvalRevision !== input.expectedRevision
        || fields.quantity !== input.quantity || Date.parse(input.handedOverAt) < Date.parse(approval.approvedAt)
        || Date.parse(input.handedOverAt) > Date.parse(now) || Date.now() >= Date.parse(approval.validUntil))
        throw new ConflictException("实际交接数量、时点或批准修订与有效审批不符");
      await scope.current();
      const handedOverAt = new Date(input.handedOverAt).toISOString();
      const evidence = await this.dependencies.dispose(tx, record, actor, handedOverAt);
      record.disposition = { ...evidence, handedOverAt, quantity: input.quantity,
        revision, recordedAt: now, recordedBy: actor, evidenceReference: input.evidenceReference };
      record.funds = exitFundHistory(record, []).balances.get(revision) ?? null;
    } else if (cashAction(action)) {
      payment = makeCashEntry(action, input, record);
      record.funds = exitFundHistory(record, [...previous.cash, payment]).balances.get(revision) ?? null;
    }
    await scope.current();
    await persistExit(tx, record, { action, operationId: input.operationId, reason: input.reason, revision, status,
      timeZone, recordedAt: now, recordedBy: actor, conflicts }, payment, input);
    await scope.current();
    // 最后的落库和原件核对也可能等锁。过期须在原保存点内一并撤销实物、退出单和事件。
    if ((action === "approve" || action === "dispose") && record.approval && Date.now() >= Date.parse(record.approval.validUntil))
      throw exitConflict([{ code: "expired", resource: null, sourceId: null }], action === "dispose");
    return { revision, status };
  }
}
