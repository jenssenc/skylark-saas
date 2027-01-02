/** 养护材料沿原工单、使用现场和凭证逐项核权。只读取本次引用的原件，不按品名、价格或同批号推断归属。 */
import { ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { frozenFileContentHash } from "@rental-os/platform-contracts/file-content-binding";
import { ACQUISITION_COST_VIEW } from "./acquisition-cost-basis";
import { requestFingerprint } from "./postgres-idempotency";
import { preventiveLotAccess, type PreventiveActor, type PreventiveServices } from "./preventive-maintenance-access";
import { workCycles } from "./postgres-preventive-work";
import { preventiveStockOperationId, type PreventiveMaterialEntry, type PreventiveMaterialsView } from "./preventive-materials";

type Tx = Prisma.TransactionClient;
type Part = Extract<PreventiveMaterialEntry, { kind: "consume" | "purchase" }>;
type WorkContext = Awaited<ReturnType<typeof materialWork>>;
const unavailable = () => new NotFoundException("原工单或所涉实物不在当前范围");

export async function materialWork(tx: Tx, actor: PreventiveActor, services: PreventiveServices, workOrderId: string,
  mode: "write" | "read" | "original") {
  const { tenantId, workspaceId } = actor;
  const sources = services.foundation.coreFacts.preventiveSources(tx, tenantId, workspaceId);
  if (mode === "write") {
    await tx.$queryRaw(sql`SELECT id FROM business_workspaces WHERE "tenantId"=${tenantId} AND id=${workspaceId} FOR UPDATE`);
    await tx.$queryRaw(sql`SELECT id FROM rental_work_orders WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
      AND id=${workOrderId} FOR UPDATE`);
  }
  const work = await tx.rentalWorkOrder.findFirst({ where: { tenantId, workspaceId, id: workOrderId, AND: [sources.workWhere()] },
    select: { id: true, workNo: true, locationId: true, assetId: true, orderId: true, dispositionId: true, itemGroupId: true, quantity: true,
      status: true, type: true, updatedAt: true, reviewedAt: true, reviewedBy: true, attachments: true } });
  if (!work) throw unavailable();
  actor.site(work.locationId);
  if (work.orderId && !await tx.rentalOrder.findFirst({ where: { tenantId, workspaceId, id: work.orderId,
    AND: [sources.orderWhere()] }, select: { id: true } })) throw unavailable();
  if (work.assetId && !await tx.rentalAsset.findFirst({ where: { tenantId, workspaceId, id: work.assetId,
    AND: [await sources.assetWhere(work.assetId)] }, select: { id: true } })) throw unavailable();

  // 处理人员可以按获配工单登记，不借此读取整份计划、其他项目或检查正文。
  const tasks = await workCycles(tx, actor, work, true);
  if (!work.assetId && !work.dispositionId) {
    if (tasks.length !== 1 || tasks[0].kind !== "lot") throw unavailable();
    const lot = await preventiveLotAccess(services, tx, actor, work.locationId, tasks[0].targetId, mode === "original");
    if (lot.itemGroupId !== work.itemGroupId || lot.unit !== tasks[0].observation.target.unit) throw unavailable();
  }
  const cycles = tasks.map(task => task.cycleId).sort();
  const workHash = requestFingerprint([tenantId, workspaceId, work.id, work.locationId, work.assetId, work.itemGroupId,
    work.quantity, work.type, work.orderId, work.dispositionId, cycles]);
  return { work, workHash, sources, cycles: new Set(cycles) };
}

/** 已确认的金额仅经原工单成本核定，分摊目标按原仓储全量核权。材料本身不新增金额、分类或成本行。 */
export async function materialCost(actor: PreventiveActor, { work, sources }: WorkContext): Promise<PreventiveMaterialsView["cost"]> {
  if (!actor.allowed(ACQUISITION_COST_VIEW)) return { status: "restricted" };
  try {
    const cost = await sources.confirmedCost(work.id);
    if (!cost) return { status: "unconfirmed" };
    const { source } = cost;
    if (work.status !== "completed" || source.workOrderId !== work.id || source.workNo !== work.workNo
      || source.quantity !== work.quantity || source.type !== work.type
      || source.itemGroupId !== work.itemGroupId || source.updatedAt !== work.updatedAt.toISOString()
      || source.reviewedBy !== work.reviewedBy || source.reviewedAt !== work.reviewedAt?.toISOString())
      throw new ServiceUnavailableException("原工单与已确认成本的验收依据不一致");
    return { status: "confirmed", workOrderId: work.id, revision: cost.revision };
  } catch (error) {
    if (error instanceof ForbiddenException || error instanceof NotFoundException) return { status: "restricted" };
    throw error;
  }
}

/** 只认独立消耗作业。客户领取、核销、调拨及维修隔离都不能充当工单领用。 */
export async function materialSources(tx: Tx, actor: PreventiveActor, services: PreventiveServices, context: WorkContext,
  entries: PreventiveMaterialEntry[], writing: boolean) {
  const { tenantId, workspaceId } = actor, { work, sources } = context;
  const ids = [...new Set(entries.flatMap(entry => entry.kind === "consume" ? [entry.ledgerEntryId] : []))];
  const ledgers = ids.length ? await tx.rentalStockLedgerEntry.findMany({ where: { tenantId, workspaceId, id: { in: ids },
    locationId: work.locationId, entryKind: "out", operationType: "consume", sourceOrderId: null, sourceInspectionId: null,
    sourceDispositionId: null, maintenanceDelta: 0, quantityDelta: { lt: 0 }, idempotencyKey: { not: "" },
    itemGroup: { is: { tenantId, workspaceId, inventoryMode: "CONSUMABLE" } } },
    select: { id: true, operationId: true, itemGroupId: true, itemGroup: { select: { unit: true } }, createdAt: true,
      requestFingerprint: true, quantityDelta: true, onHandBefore: true, onHandAfter: true, maintenanceQuantity: true, reservedQuantity: true }
  }) : [];
  const stock = new Map(ledgers.map(row => [row.id, row]));
  const purchases = new Map<string, ReturnType<typeof sources.purchase>>();
  async function part(entry: Part) {
    if (entry.kind === "consume") {
      const row = stock.get(entry.ledgerEntryId);
      if (!row || !preventiveStockOperationId.safeParse(row.operationId).success || !/^[a-f0-9]{64}$/u.test(row.requestFingerprint)
        || row.itemGroupId !== entry.itemGroupId || row.itemGroup.unit !== entry.unit
        || row.onHandAfter !== row.onHandBefore + row.quantityDelta || row.reservedQuantity < 0 || row.maintenanceQuantity < 0
        || row.onHandAfter < row.reservedQuantity + row.maintenanceQuantity)
        throw new ConflictException("请核对同地点的独立耗材领用流水、型号和计量单位，订单领取不能作为工单领用");
      return { quantity: -row.quantityDelta, hash: requestFingerprint({ ...row, createdAt: row.createdAt.toISOString() }) };
    }
    const key = entry.acquisitionId + ":" + entry.revision;
    let document = purchases.get(key);
    if (!document) {
      document = sources.purchase(entry.acquisitionId, entry.revision, writing ? "record" : "read");
      purchases.set(key, document);
    }
    const line = (await document).find(row => row.id === entry.lineId);
    if (!line || line.itemGroupId !== entry.itemGroupId || line.locationId !== work.locationId || line.unit !== entry.unit)
      throw new ConflictException("采购行的实际地点、型号、数量或原单位已变化");
    return { quantity: line.quantity, hash: requestFingerprint([entry.acquisitionId, entry.revision, line]) };
  }

  const fileIds = [...new Set(entries.flatMap(row => row.kind === "void" ? [] : row.fileIds))];
  if (writing && fileIds.length) {
    const submitted = new Set(Array.isArray(work.attachments) ? work.attachments : []);
    if (fileIds.some(id => !submitted.has(id))) throw new ConflictException("材料凭证须来自当前工单已经提交的附件");
  }
  const files = fileIds.length ? await tx.fileAsset.findMany({ where: { tenantId, id: { in: fileIds }, status: "active",
    businessModule: "rental-core", businessType: "rental_work_order", businessId: work.id,
    uploadScene: "work-order-evidence", metadata: { path: ["workspaceId"], equals: workspaceId } },
    select: { id: true, tenantId: true, businessType: true, businessId: true, uploadScene: true, storageProvider: true,
      storageKey: true, metadata: true, uploadedBy: true, checksum: true } }) : [];
  const byId = new Map(files.map(file => [file.id, file]));
  async function evidence(entry: PreventiveMaterialEntry) {
    if (entry.kind === "void") return [];
    const proofs = [];
    for (const id of entry.fileIds) {
      const file = byId.get(id);
      const checksum = file && frozenFileContentHash(file);
      if (!file?.uploadedBy || !checksum) {
        if (!writing) return [];
        throw new ConflictException("材料须来自原工单已完成上传并冻结的凭证");
      }
      await services.fileAccess.assertRead(tenantId, file, false, tx);
      proofs.push({ id, checksum, uploadedBy: file.uploadedBy, uploadScene: file.uploadScene });
    }
    return proofs;
  }
  return { part, evidence };
}
