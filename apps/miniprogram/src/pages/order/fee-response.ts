/** 费用回应只保留本人、服务和原检查下的操作引用。未知仅读原收据，当前费用变化不清除原号。 */
import { contextVersion, currentSession, principalVersion } from "../../core/session";
import { newKey } from "../../core/keys";
import { readRequiredStorage, removeStorage, STORAGE_KEYS, writeRequiredStorage } from "../../core/storage";

const validKey = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,191}$/.test(value);
const prefix = STORAGE_KEYS.actionKeys + ":order-fee-response:";
function scope() {
  const session = currentSession();
  return session?.tenantCode && session.serviceCode && session.customer.customerId
    ? JSON.stringify([session.tenantCode, session.serviceCode, session.customer.customerType, session.customer.customerId]) : "";
}

export function captureFeeResponse(orderId: string, inspectionId: string, exceptionIndex: number) {
  const identity = scope(), version = contextVersion(), principal = principalVersion();
  if (!identity || !validKey(orderId) || !validKey(inspectionId) || !Number.isSafeInteger(exceptionIndex) || exceptionIndex < 0)
    throw new Error("请从原账号和服务重新核对原检查费用。");
  const storageKey = prefix + JSON.stringify([identity, orderId, inspectionId, exceptionIndex]);
  const legacySlot = "order.fee-response:" + orderId + ":" + inspectionId + ":" + exceptionIndex;
  const current = () => identity === scope() && version === contextVersion() && principal === principalVersion();
  const check = () => { if (!current()) throw new Error("本人或所属服务已变化，请重新核对原检查费用。"); };
  const legacy = () => {
    const value = readRequiredStorage(STORAGE_KEYS.actionKeys);
    if (value === undefined) return {};
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("原费用回应引用暂时无法读取，请保留本机记录。");
    return value as Record<string, unknown>;
  };
  const pending = () => {
    check();
    const value = readRequiredStorage(storageKey);
    if (value !== undefined) {
      if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 1
        || !("operationKey" in value) || !validKey(value.operationKey))
        throw new Error("原费用回应引用暂时无法核对，请保留本机记录。");
      return value.operationKey;
    }
    // 旧引用只作待核定位。当前费用状态和旧原因均不能代替该原号的正式结果。
    const previous = legacy()[legacySlot];
    if (previous === undefined) return;
    if (!previous || typeof previous !== "object" || !("key" in previous) || !validKey(previous.key))
      throw new Error("原费用回应引用暂时无法核对，请保留本机记录。");
    writeRequiredStorage(storageKey, { operationKey: previous.key });
    return previous.key;
  };
  const begin = () => {
    check();
    if (pending()) throw new Error("原费用回应结果待核，请保留原操作号，不能再次提交。");
    const operationKey = newKey("order-fee-response");
    writeRequiredStorage(storageKey, { operationKey });
    return operationKey;
  };
  const clear = (operationKey: string) => {
    check();
    if (pending() !== operationKey) throw new Error("原费用回应引用已变化，请重新核对。");
    const keys = legacy(), previous = keys[legacySlot];
    if (previous && typeof previous === "object" && "key" in previous && previous.key === operationKey) {
      delete keys[legacySlot];
      writeRequiredStorage(STORAGE_KEYS.actionKeys, keys);
    }
    removeStorage(storageKey);
    if (readRequiredStorage(storageKey) !== undefined) throw new Error("本次回应已返回，本机原引用尚未清理，请保留原号核对。");
  };
  return { current, pending, begin, clear };
}

/** 仅枚举本订单已有的原号引用，费用复核移除当前行后仍可只读查回。 */
export function pendingFeeResponses(orderId: string) {
  const identity = scope();
  if (!identity || !validKey(orderId)) throw new Error("请从原账号和服务重新核对原检查费用。");
  const targets = new Map<string, { inspectionId: string; exceptionIndex: number }>();
  const add = (inspectionId: unknown, exceptionIndex: unknown) => {
    if (!validKey(inspectionId) || typeof exceptionIndex !== "number" || !Number.isSafeInteger(exceptionIndex) || exceptionIndex < 0)
      throw new Error("原费用回应引用暂时无法核对，请保留本机记录。");
    targets.set(JSON.stringify([inspectionId, exceptionIndex]), { inspectionId, exceptionIndex });
  };
  // 这里只枚举键名，引用内容仍经原受检存储读取，不建立另一份原操作目录。
  for (const key of wx.getStorageInfoSync().keys) {
    if (!key.startsWith(prefix)) continue;
    let parts: unknown;
    try { parts = JSON.parse(key.slice(prefix.length)); } catch { continue; }
    if (Array.isArray(parts) && parts.length === 4 && parts[0] === identity && parts[1] === orderId) add(parts[2], parts[3]);
  }
  const legacy = readRequiredStorage(STORAGE_KEYS.actionKeys);
  if (legacy !== undefined && (!legacy || typeof legacy !== "object" || Array.isArray(legacy)))
    throw new Error("原费用回应引用暂时无法读取，请保留本机记录。");
  const legacyPrefix = "order.fee-response:" + orderId + ":";
  for (const key of Object.keys(legacy ?? {})) {
    if (!key.startsWith(legacyPrefix)) continue;
    const target = key.slice(legacyPrefix.length), split = target.lastIndexOf(":");
    add(target.slice(0, split), /^[0-9]+$/.test(target.slice(split + 1)) ? Number(target.slice(split + 1)) : null);
  }
  return Array.from(targets.values()).flatMap(target => {
    const operationKey = captureFeeResponse(orderId, target.inspectionId, target.exceptionIndex).pending();
    return operationKey ? [{ ...target, operationKey, key: JSON.stringify([target.inspectionId, target.exceptionIndex, operationKey]) }] : [];
  });
}
