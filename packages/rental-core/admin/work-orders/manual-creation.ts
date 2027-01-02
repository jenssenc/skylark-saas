/** 独立养护、分批清洁分别保存原键和定位引用。持久保存先于发送；未知结果只能读取原收据。
 * 稳定存储范围由已验证宿主供给，会话代次另作逐次复验，旧页面不能清除新引用。 */
import { clearSettingsReference, readSettingsReference, retainSettingsReference } from "@rental-os/platform-admin/forms";
import type { CreateRentalWorkOrderRequest, RentalCleaningAction, RentalCleaningCommand, RentalCleaningReceipt, RentalWorkOrder } from "@rental-os/rental-core";
import type { RentalWorkOrderApi } from "./client";

interface ManualCreationReference { operationId: string; assetId: string }
type StoragePort = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type LockPort = Pick<LockManager, "request">;

interface RecoveryContext {
  scopeKey?: string; storage?: StoragePort; locks?: LockPort;
  assertCurrent(): void; changed(): void;
}

function workOrderLock(input: RecoveryContext, key: string) {
  return async <T>(consume: () => Promise<T>) => {
    input.assertCurrent();
    if (!key || !input.storage || !input.locks) throw new Error("当前浏览器无法安全保存养护操作，请恢复浏览器存储后重试");
    // Web Locks protects the original locator across tabs as well as form instances.
    return input.locks.request(key, { ifAvailable: true }, async lock => {
      if (!lock) throw new Error("另一页面正在核对或提交养护操作，请稍后再试");
      input.assertCurrent();
      try { return await consume(); }
      catch (error) {
        if (error instanceof Error && error.message === "AI_SETTINGS_REFERENCE_UNAVAILABLE")
          throw new Error("原养护操作引用无法读取，请检查浏览器存储");
        throw error;
      }
      finally { input.changed(); }
    });
  };
}

export type CleaningReference = Pick<RentalCleaningCommand, "operationId" | "expectedRevision"> & {
  workOrderId: string; action: RentalCleaningAction;
};

function validCleaningResult(work: RentalWorkOrder, ref: CleaningReference, result: RentalCleaningReceipt, submittedQuantity?: number) {
  if (!result || result.status === "unknown" || work.id !== ref.workOrderId || result.workOrderId !== ref.workOrderId
    || result.operationId !== ref.operationId || result.action !== ref.action) return false;
  if (result.status === "rejected") return result.expectedRevision === ref.expectedRevision
    && typeof result.message === "string" && Boolean(result.message.trim());
  if (result.status !== "committed" || result.revision !== ref.expectedRevision + 1
    || !work.dispositionId || result.dispositionId !== work.dispositionId || result.bufferUntil !== work.cleaning?.bufferUntil
    || !Number.isFinite(Date.parse(result.recordedAt)) || !Number.isFinite(Date.parse(result.bufferUntil))
    || !Number.isSafeInteger(result.quantity) || result.quantity <= 0
    || submittedQuantity !== undefined && result.quantity !== submittedQuantity) return false;
  const counts = [result.acceptedQuantity, result.restoredQuantity, result.unacceptedQuantity, result.awaitingRestoreQuantity];
  if (counts.some(value => !Number.isSafeInteger(value) || value < 0) || result.acceptedQuantity + result.unacceptedQuantity !== work.quantity
    || result.acceptedQuantity - result.restoredQuantity !== result.awaitingRestoreQuantity) return false;
  return result.action === "restore" ? result.restoredQuantity >= result.quantity && typeof result.stockLedgerEntryId === "string"
    && result.stockLedgerEntryId.length > 0 && Date.parse(result.recordedAt) >= Date.parse(result.bufferUntil)
    : result.awaitingRestoreQuantity >= result.quantity && result.stockLedgerEntryId === null;
}

export function createCleaningRecovery(input: RecoveryContext & { api: Pick<RentalWorkOrderApi, "cleaningCommand" | "cleaningReceipt"> }) {
  const key = input.scopeKey ? `rental:cleaning-batch:v1:${input.scopeKey}` : "";
  const exclusive = workOrderLock(input, key);
  const read = () => readSettingsReference(input.storage, key, (value): CleaningReference | null => {
    const ref = value as CleaningReference | null;
    return ref && typeof ref === "object" && Object.keys(ref).length === 4 && typeof ref.workOrderId === "string"
      && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/u.test(ref.workOrderId) && (ref.action === "accept" || ref.action === "restore")
      && typeof ref.operationId === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(ref.operationId)
      && Number.isSafeInteger(ref.expectedRevision) && ref.expectedRevision >= 0 ? ref : null;
  });
  const complete = (work: RentalWorkOrder, ref: CleaningReference, result: RentalCleaningReceipt, submittedQuantity?: number) => {
    input.assertCurrent();
    if (!validCleaningResult(work, ref, result, submittedQuantity))
      throw new Error("清洁分批结果尚未确认，请核对原操作");
    clearSettingsReference(input.storage, key, ref);
    if (result.status === "rejected") throw new Error(result.message);
    return result;
  };
  return {
    key, read: () => ({ ...read(), unavailable: !input.locks }),
    execute: (work: RentalWorkOrder, action: RentalCleaningAction, data: Omit<RentalCleaningCommand, "operationId">, assertTarget: () => void) => exclusive(async () => {
      const prior = read();
      if (prior.pending || prior.blocked) throw new Error("请先核对清洁分批原操作");
      assertTarget();
      const operationId = crypto.randomUUID();
      const ref = { workOrderId: work.id, action, operationId, expectedRevision: data.expectedRevision };
      retainSettingsReference(input.storage, key, ref);
      input.changed();
      return complete(work, ref, await input.api.cleaningCommand(work.id, action, { ...data, operationId }), data.quantity);
    }),
    recover: (work: RentalWorkOrder, expected: CleaningReference) => exclusive(async () => {
      const { pending } = read();
      // 等锁时另一标签可能已核清旧操作并保留了新引用。只能查询点击时看到的那一笔。
      if (!pending || work.id !== pending.workOrderId || pending.operationId !== expected.operationId
        || pending.action !== expected.action || pending.expectedRevision !== expected.expectedRevision)
        throw new Error("请先核对清洁分批原操作");
      return complete(work, pending, await input.api.cleaningReceipt(pending.workOrderId, pending.action, pending.operationId));
    })
  };
}

export function createManualWorkOrderRecovery(input: RecoveryContext & {
  api: Pick<RentalWorkOrderApi, "createWorkOrder" | "workOrderCreationReceipt">;
}) {
  const key = input.scopeKey ? `rental:manual-work-order:v1:${input.scopeKey}` : "";
  const exclusive = workOrderLock(input, key);
  const read = () => readSettingsReference(input.storage, key, (value): ManualCreationReference | null => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const row = value as Record<string, unknown>;
    return Object.keys(row).length === 2 && typeof row.operationId === "string" && row.operationId.trim() === row.operationId
      && row.operationId.length > 0 && row.operationId.length <= 128
      && typeof row.assetId === "string" && row.assetId.trim() === row.assetId && row.assetId.length > 0 && row.assetId.length <= 191
      ? { operationId: row.operationId, assetId: row.assetId } : null;
  });
  return {
    key,
    read: () => ({ ...read(), unavailable: !input.locks }),
    async create(data: CreateRentalWorkOrderRequest) {
      const frozen = structuredClone(data);
      return exclusive(async () => {
        const previous = read();
        if (previous.blocked || previous.pending) throw new Error("请先核对已有的养护创建结果");
        if (!frozen.assetId || !frozen.operationId || frozen.dispositionId) throw new Error("独立养护缺少资产或原操作号");
        const reference = { operationId: frozen.operationId, assetId: frozen.assetId };
        retainSettingsReference(input.storage, key, reference);
        input.changed();
        const result = await input.api.createWorkOrder(frozen);
        input.assertCurrent();
        if (!result.id || result.assetId !== reference.assetId || result.dispositionId || result.orderId)
          throw new Error("养护创建结果尚未确认，请核对原操作");
        clearSettingsReference(input.storage, key, reference);
        return result;
      });
    },
    recover: () => exclusive(async () => {
      const current = read();
      if (current.blocked || !current.pending) throw new Error("原养护操作引用无法读取，请检查浏览器存储");
      const reference = current.pending;
      const receipt = await input.api.workOrderCreationReceipt(reference.assetId, reference.operationId);
      input.assertCurrent();
      if (receipt.status === "unknown") return receipt;
      if (receipt.status !== "committed" || receipt.operationId !== reference.operationId
        || receipt.assetId !== reference.assetId || !receipt.workOrderId)
        throw new Error("养护创建结果尚未确认，请核对原操作");
      clearSettingsReference(input.storage, key, reference);
      return receipt;
    })
  };
}
