/** 原读取依据按业务原键归并。日期保留原时刻，正文数组保留原顺序，行集合按原键排序。 */
import { requestFingerprint } from "./postgres-idempotency";

export type AccountingFactObserver = (targetId: string, source: string, revision: string) => void;

/** 输入沿原 SQL 行和 JSON 正文；Map、Set 由调用方先整理成有原键的行集合。 */
export function accountingFactRevision(value: unknown): string {
  const text = JSON.stringify(value, (_key, item) => {
    if (typeof item === "bigint") return { integer: item.toString() };
    if (typeof item === "number" && !Number.isFinite(item)) return { number: String(item) };
    return item;
  });
  return requestFingerprint(JSON.parse(text ?? "null"));
}

/** 重复原键仍保留每份原行，包含相同正文的重复；原键内按行摘要排序。 */
export function accountingFactRows<T>(rows: readonly T[], key: (row: T) => string) {
  const revisions = new Map<string, string[]>();
  for (const row of rows) {
    const id = key(row), values = revisions.get(id) ?? [];
    values.push(accountingFactRevision(row));
    revisions.set(id, values);
  }
  return [...revisions.keys()].sort().map(id => ({ id, revisions: revisions.get(id)!.sort() }));
}
