/** 旧版原生写入可能把同次事件与索引都投影到连接时区。只取原文中的明确 UTC，绝不按当前连接反推。 */
import { sqltag as sql } from "@prisma/client/runtime/library";

export function matchesAssetTime(index: Date | null, original: string | undefined, linked: boolean | null) {
  if (index === null || original === undefined) return index === null && original === undefined;
  const time = Date.parse(original);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== original) return false;
  const difference = index.getTime() - time;
  // PostgreSQL 时区偏移按秒计，绝对值小于 16 小时。只有原事件、索引和修订相互印证才接受旧投影。
  return difference === 0 || linked === true && Math.abs(difference) < 16 * 3600_000 && difference % 1000 === 0;
}

/** 期初和相交筛选也用同一原文。无效时点返回 NULL，调用方保留该行并提示缺证。 */
export function originalAssetTime(value: ReturnType<typeof sql>) {
  return sql`CASE WHEN ${value} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$'
    AND pg_input_is_valid(${value}, 'timestamp with time zone') THEN (${value})::timestamptz AT TIME ZONE 'UTC' END`;
}
