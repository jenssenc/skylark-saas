/** 本人原取消只保留账号、服务和订单下的操作引用。未知无到期清除，恢复只查原收据。 */
import { contextVersion, currentSession, principalVersion } from "../../core/session";
import { newKey } from "../../core/keys";
import { readRequiredStorage, removeStorage, STORAGE_KEYS, writeRequiredStorage } from "../../core/storage";

const validKey = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,191}$/.test(value);
function scope() {
  const session = currentSession();
  return session?.tenantCode && session.serviceCode && session.customer.customerId
    ? JSON.stringify([session.tenantCode, session.serviceCode, session.customer.customerType, session.customer.customerId]) : "";
}

export function captureCancellation(orderId: string) {
  const identity = scope(), version = contextVersion(), principal = principalVersion();
  if (!identity || !validKey(orderId)) throw new Error("请从原账号和服务重新核对订单");
  const storageKey = STORAGE_KEYS.actionKeys + ":order-cancellation:" + JSON.stringify([identity, orderId]);
  const legacySlot = "order.cancel:" + orderId;
  const current = () => identity === scope() && version === contextVersion() && principal === principalVersion();
  const check = () => { if (!current()) throw new Error("本人或所属服务已变化，请重新核对原订单"); };
  const legacy = () => {
    const value = readRequiredStorage(STORAGE_KEYS.actionKeys);
    if (value === undefined) return {};
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("原取消引用暂时无法读取，请保留本机记录");
    return value as Record<string, unknown>;
  };
  const pending = () => {
    check();
    const value = readRequiredStorage(storageKey);
    if (value !== undefined) {
      if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 1
        || !("operationKey" in value) || !validKey(value.operationKey)) throw new Error("原取消引用暂时无法读取，请保留本机记录");
      return value.operationKey;
    }
    // 先迁移原引用再调用旧键工具，防止它按缓存年龄清掉尚未核实的取消。旧引用只用于读取。
    const previous = legacy()[legacySlot];
    if (previous === undefined) return;
    if (!previous || typeof previous !== "object" || !("key" in previous) || !validKey(previous.key))
      throw new Error("原取消引用暂时无法读取，请保留本机记录");
    writeRequiredStorage(storageKey, { operationKey: previous.key });
    return previous.key;
  };
  const begin = () => {
    check();
    if (pending()) throw new Error("请先核对原取消收据");
    const operationKey = newKey("order-cancel");
    writeRequiredStorage(storageKey, { operationKey });
    return operationKey;
  };
  const clear = (operationKey: string) => {
    check();
    if (pending() !== operationKey) throw new Error("原取消引用已变化，请重新核对");
    const keys = legacy(), previous = keys[legacySlot];
    if (previous && typeof previous === "object" && "key" in previous && previous.key === operationKey) {
      delete keys[legacySlot];
      writeRequiredStorage(STORAGE_KEYS.actionKeys, keys);
    }
    removeStorage(storageKey);
    if (readRequiredStorage(storageKey) !== undefined) throw new Error("原收据已返回，请再次核对本机引用");
  };
  return { current, pending, begin, clear };
}
