/** 原案件的受控材料。补件与披露共用案件修订及原号收据，客户经原本人会话及逐件授权读取。 */
import { isDeepStrictEqual } from "node:util";
import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { isPrismaKnownRequestError } from "@rental-os/platform-server/prisma-runtime";
import { getRequestIdentity } from "@rental-os/platform-server/request-identity";
import type { RentalApplication } from "./application";
import type { ClientRequestContext } from "./client-context";
import { clientOwnsRentalOrder } from "./client-order-ownership";
import { assetProfileId } from "./asset-operating-profile";
import { RENTAL_INDUSTRY_FEATURES, type RentalIndustryEntitlement } from "./industry-entitlements";
import { assertRentalBusinessOrderAccessAfterLock, hasRentalBusinessTenantFence, lockRentalBusinessTenant } from "./postgres-business-fence";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { CLAIM_MANAGE, CLAIM_VIEW, claimOperationId } from "./inspection-claims";
import { inspectionClaimBook, type ClaimScope } from "./postgres-inspection-claims";
import { inspectionStorage } from "./inspection-claim-materials-upload";
import { CLAIM_DISCLOSE, claimMaterialHash, inspectionClaimMaterialCommand, type ClientInspectionClaimMaterials,
  type InspectionClaimMaterialReceipt, type InspectionClaimMaterialsView } from "./inspection-claim-materials";
import { loadMaterialFiles, materialSource, readMaterialBytes, unavailable, uploadedMaterial,
  type MaterialEntry } from "./inspection-claim-materials-files";
import { customerMaterialEvents, inconsistent, materialAction, materialHistory, materialId, materialKey, materialReceipt,
  materialRejection, originKey, readMaterialRecord, recordMaterial, type ClaimMaterialScope, type MaterialRecord,
  type MaterialUpdate } from "./postgres-inspection-claim-materials";

type Tx = Prisma.TransactionClient;
type Services = Pick<RentalApplication, "database" | "foundation" | "integrations" | "client"> & {
  entitlement: RentalIndustryEntitlement<Tx>;
};
type Context = { tx: Tx; actor: ClaimScope; view: InspectionClaimMaterialsView; recipient: string | null;
  scope: ClaimMaterialScope; files: Map<string, MaterialEntry>; sourceVersion: string; editable: boolean; canShare: boolean };
const forbidden = () => new ForbiddenException("缺少当前案件、原订单或材料权限");

function identify(orderId: string): ClaimMaterialScope {
  const identity = getRequestIdentity();
  if (!assetProfileId.safeParse(orderId).success) throw new BadRequestException("请核对原订单号");
  if (!hasRentalBusinessTenantFence() || !identity?.tenantId || !identity.workspaceId || !identity.userId || identity.isSaasAdmin)
    throw forbidden();
  return { tenantId: identity.tenantId, workspaceId: identity.workspaceId, orderId };
}

async function orderOwner(tx: Tx, scope: ClaimMaterialScope, client?: ClientRequestContext) {
  const { tenantId, workspaceId, orderId } = scope;
  const order = await tx.rentalOrder.findFirst({ where: { tenantId, workspaceId, id: orderId },
    select: { tenantId: true, customerId: true, customerType: true, membershipSnapshot: true } });
  if (!order || client && !clientOwnsRentalOrder(client, order)) throw unavailable();
  const snapshot = order.membershipSnapshot;
  const personal = snapshot && typeof snapshot === "object" && !Array.isArray(snapshot) ? snapshot.personalCustomerId : null;
  const customer = personal ?? (order.customerType === "personal" ? order.customerId : null);
  if (client && customer !== client.customerId) throw unavailable();
  const recipient = assetProfileId.safeParse(customer).success ? hash([tenantId, workspaceId, orderId, customer]) : null;
  return { recipient };
}

function verifyReceipt(context: Context, operationId: string, value: unknown, fingerprint: string) {
  const { actor, scope, files, view } = context;
  const record = readMaterialRecord(value, fingerprint, scope, materialKey(actor.userId, operationId));
  const { request, outcome } = record;
  if (request.userId !== actor.userId || request.caseId !== view.caseId || request.command.operationId !== operationId) throw unavailable();
  if (request.command.action !== "attach" && !context.canShare) throw forbidden();
  if (outcome.status === "committed") {
    const item = files.get(outcome.binding.materialId);
    // 最小原收据沿原案件与封存绑定核对，文件失效不抹去已提交结果，也不重新签发内容权限。
    if (!item?.latest || hash(item.latest.binding) !== hash(outcome.binding)
      || !item.item.history.some(row => row.revision === outcome.revision && row.action === request.command.action
      && row.recordedAt === outcome.recordedAt)) throw unavailable();
  }
  return record;
}

export class InspectionClaimMaterialsApplication {
  constructor(private readonly services: Services) {}

  private async internal<T>(orderId: string, caseId: string, mode: "view" | "write" | "original",
    work: (context: Context) => Promise<T>, existing?: Tx) {
    const scope = identify(orderId), { tenantId, workspaceId } = scope;
    const identity = structuredClone(getRequestIdentity());
    const has = (code: string) => !!identity?.permissions?.some(item => item === "*" || item === code);
    if (!assetProfileId.safeParse(caseId).success || !identity?.userId || !["operator", "staff"].includes(identity.audience ?? "")
      || !has(CLAIM_VIEW) || !has("rental-os:order:view") || mode === "write" && !has(CLAIM_MANAGE)) throw forbidden();
    const actor = { tenantId, workspaceId, userId: identity.userId, manage: has(CLAIM_MANAGE) };
    const within = async (tx: Tx) => {
      await lockRentalBusinessTenant(tx, tenantId);
      if (mode !== "original") await this.services.entitlement(tx, scope, RENTAL_INDUSTRY_FEATURES.claims);
      const workspace = await tx.businessWorkspace.findFirst({ where: { id: workspaceId, tenantId, status: "ACTIVE" }, select: { id: true } });
      if (!workspace) throw forbidden();
      if (mode === "write") {
        const locked = await tx.$queryRaw<unknown[]>(sql`SELECT id FROM rental_orders WHERE "tenantId"=${tenantId}
          AND "workspaceId"=${workspaceId} AND id=${orderId} FOR UPDATE`);
        if (locked.length !== 1) throw unavailable();
        await assertRentalBusinessOrderAccessAfterLock(tx, tenantId, workspaceId, orderId);
      }
      const book = await inspectionClaimBook(tx, actor, orderId);
      const group = book.groups.get(caseId);
      if (!group) throw unavailable();
      const sources = group.items.map(item => materialSource(scope, caseId, item));
      for (const stage of new Set(sources.map(source => source.stage))) {
        const permission = identity.audience === "staff" ? "rental-os:order:" + stage : "system:integration:manage";
        if (!has(permission)) throw forbidden();
      }
      await this.services.foundation.coreFacts.assertFileOrderReadAccess(tenantId, orderId, undefined, tx);
      // 案件原件已核实际发生地点和当前地点权限，跨店换货继续沿原检查的地点绑定。
      const { recipient } = await orderOwner(tx, scope);
      const updates = await materialHistory(tx, scope, book.rows);
      const editable = actor.manage && group.target.actions.includes("supplement");
      const storage = editable && mode !== "original"
        ? await inspectionStorage(this.services.integrations.integrations, tenantId, true) : undefined;
      const files = await loadMaterialFiles(tx, this.services.integrations.integrations, scope, caseId, sources, updates, recipient,
        this.services.integrations.fileAccess, storage);
      const canShare = has(CLAIM_DISCLOSE);
      const materials = [...files.values()].map(entry => entry.item);
      const view: InspectionClaimMaterialsView = { orderId, caseId, revision: group.target.revision,
        sourceVersion: hash([book.view.sourceVersion, caseId, group.target.revision, recipient, sources,
          [...files].map(([id, entry]) => [id, entry.file?.proof.fileVersion, entry.latest?.revision])]),
        canAttach: editable && !!storage, attachmentStorageUnavailable: editable && !storage,
        canDisclose: editable && canShare && group.target.state === "open"
          && materials.some(item => item.visibility === "order_customer" || !!recipient && item.available),
        sources, materials };
      const result = await work({ tx, scope, actor, view, recipient, files, editable, canShare, sourceVersion: book.view.sourceVersion });
      await lockRentalBusinessTenant(tx, tenantId);
      if (!isDeepStrictEqual(identity, getRequestIdentity())) throw forbidden();
      return result;
    };
    if (existing) return within(existing);
    const run = () => this.services.database.$transaction(within, {
      isolationLevel: mode === "write" ? "Serializable" : "RepeatableRead", timeout: 15000 });
    for (let attempt = 0; ; attempt++) {
      try { return await run(); }
      catch (error) {
        if (mode !== "write" || !isPrismaKnownRequestError(error) || !(error.code === "P2034" || error.code === "P2002"
          || error.code === "P2010" && ["40001", "40P01", "23505"].includes(String(error.meta?.code)))) throw error;
        if (attempt >= 2) throw new ConflictException("材料或案件已变动，请核对本人原操作号");
      }
    }
  }

  detail(orderId: string, caseId: string) {
    return this.internal(orderId, caseId, "view", async ({ view }) => view);
  }

  /** 报案提交前在同一原订单事务重核材料版本和当前读权。此检查不授予对保险人的披露许可。 */
  forInsurance(tx: Tx, orderId: string, caseId: string) {
    return this.internal(orderId, caseId, "view", async ({ view }) => view, tx);
  }

  read(orderId: string, caseId: string, id: string) {
    if (!claimMaterialHash.safeParse(id).success) throw unavailable();
    return readMaterialBytes(this.services.integrations.files, identify(orderId), () =>
      this.internal(orderId, caseId, "view", async ({ files }) => files.get(id)));
  }

  original(orderId: string, caseId: string, operationId: string): Promise<InspectionClaimMaterialReceipt> {
    if (!claimOperationId.safeParse(operationId).success) throw new BadRequestException("请核对材料原操作号");
    return this.internal<InspectionClaimMaterialReceipt>(orderId, caseId, "original", async context => {
      const { actor, tx } = context;
      const hit = await this.services.foundation.receipts.find(actor.tenantId, materialAction, materialKey(actor.userId, operationId), tx);
      if (hit?.status !== "succeeded" || hit.orderId !== orderId) return { status: "unknown" };
      return materialReceipt(verifyReceipt(context, operationId, hit.response, hit.requestHash));
    });
  }

  record(orderId: string, caseId: string, input: unknown, header: string | undefined) {
    const command = inspectionClaimMaterialCommand.safeParse(input).data;
    if (!command || header !== command.operationId) throw new BadRequestException("请核对原操作号、案件修订与确认材料");
    return this.internal(orderId, caseId, "write", async context => {
      const { tx, scope, actor, view, sourceVersion, recipient, files } = context;
      if (command.action !== "attach" && !context.canShare) throw forbidden();
      const request = { ...scope, caseId, userId: actor.userId, command };
      const key = materialKey(actor.userId, command.operationId);
      const { result } = await this.services.foundation.idempotent.executeInTransaction<MaterialRecord>({
        tenantId: scope.tenantId, orderId, action: materialAction, key, fallbackKey: key, request,
        replay: async value => verifyReceipt(context, command.operationId, value, hash(request)),
        run: async () => {
          const reject = (message: string) => materialRejection(request, message);
          if (command.expectedRevision !== view.revision || command.sourceVersion !== view.sourceVersion)
            return reject("案件、原件或本人归属已变化，请重新核对");
          // 失去存储后仍能撤回原决定，补件与新披露分别核上传条件和该件原图。
          if (!context.editable) return reject("案件已结，请先重开再补件或变更披露");
          if (command.action === "attach") {
            if (!view.canAttach) return reject("当前默认存储不支持受控读取检查原图，暂不能上传补件");
            const source = view.sources.find(entry => originKey(entry.source) === originKey(command.source));
            if (!source) return reject("未找到本案原检查异常");
            const file = await uploadedMaterial(tx, this.services.integrations.integrations, this.services.integrations.fileAccess, scope, caseId, source,
              command.fileAssetId, actor.userId);
            if (files.has(materialId(caseId, command.source, command.fileAssetId))) return reject("本案已关联该份材料");
            if (command.occurredAt && !(Date.parse(command.occurredAt) <= Date.parse(file.uploadedAt)))
              return reject("材料发生时间晚于原文件上传完成时间");
            return recordMaterial(tx, actor, request, sourceVersion, file.proof, null);
          }
          const entry = files.get(command.materialId);
          if (!entry) throw unavailable();
          if (command.action === "disclose") {
            if (!entry.file) throw unavailable();
            if (!recipient || command.contentHash !== entry.file.proof.contentHash || entry.latest?.recipient)
              return reject("请核对原文件摘要、订单本人和现有披露状态");
            return recordMaterial(tx, actor, request, sourceVersion, entry.file.proof, recipient);
          }
          if (!entry.latest?.recipient) return reject("该件没有待停止的披露");
          return recordMaterial(tx, actor, request, sourceVersion, entry.latest.binding, null);
        }
      }, tx);
      return materialReceipt(result);
    });
  }

  private async personal(context: ClientRequestContext, orderId: string) {
    const scope = identify(orderId), { tenantId, workspaceId } = scope;
    const identity = getRequestIdentity();
    if (identity?.audience !== "client" || !context || context.customerType !== "personal" || context.customerId !== identity.userId
      || context.tenantId !== tenantId || context.workspaceId !== workspaceId) throw forbidden();
    return this.services.database.$transaction(async (tx: Tx) => {
      const lease = await this.services.client.auth.lockCurrentSession(tx, context);
      await lockRentalBusinessTenant(tx, tenantId);
      await this.services.entitlement(tx, scope, RENTAL_INDUSTRY_FEATURES.claims);
      const owner = await orderOwner(tx, scope, context);
      if (!owner.recipient) throw unavailable();
      const events = await customerMaterialEvents(tx, scope);
      const updates = await materialHistory(tx, scope, events);
      const visible = new Map<string, Map<string, MaterialUpdate["binding"]>>();
      for (const history of updates.values()) {
        const active = history.at(-1);
        if (!active || active.recipient !== owner.recipient) continue;
        const { binding, caseId } = active;
        const sources = visible.get(caseId) ?? new Map<string, MaterialUpdate["binding"]>();
        sources.set(originKey(binding.source), binding);
        visible.set(caseId, sources);
      }
      const found = new Map<string, MaterialEntry>();
      for (const [caseId, origins] of visible) {
        const sources = [...origins.values()].map(entry => materialSource(scope, caseId, { ...entry.source, stage: entry.stage,
          locationId: entry.locationId }));
        const files = await loadMaterialFiles(tx, this.services.integrations.integrations, scope, caseId, sources, updates, owner.recipient);
        for (const [id, entry] of files) if (entry.file && entry.latest?.recipient === owner.recipient) found.set(id, entry);
      }
      await lockRentalBusinessTenant(tx, tenantId);
      if ((await lease.revalidate()).customerId !== context.customerId) throw forbidden();
      return found;
    }, { isolationLevel: "ReadCommitted", timeout: 15000 });
  }

  async customerDetail(context: ClientRequestContext, orderId: string): Promise<ClientInspectionClaimMaterials> {
    const files = await this.personal(context, orderId);
    const materials: ClientInspectionClaimMaterials["materials"] = [];
    for (const { file, latest } of files.values()) {
      if (!file || !latest) throw inconsistent();
      materials.push({ materialId: file.proof.materialId, source: file.proof.source, disclosedAt: latest.recordedAt,
        uploadedAt: file.uploadedAt, mediaType: file.mediaType, sizeBytes: file.sizeBytes });
    }
    return { orderId, materials };
  }

  customerRead(context: ClientRequestContext, orderId: string, id: string) {
    if (!claimMaterialHash.safeParse(id).success) throw unavailable();
    return readMaterialBytes(this.services.integrations.files, identify(orderId), async () => (await this.personal(context, orderId)).get(id));
  }
}
