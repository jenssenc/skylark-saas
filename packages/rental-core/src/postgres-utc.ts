import { sqltag as sql } from "@prisma/client/runtime/library";

/** Prisma 原生 SQL 将 Date 作为 timestamptz 传入。仅用于写入或比较按 UTC 存储的 timestamp 无时区列。 */
export function postgresUtc(value: Date | null) {
  return sql`(CAST(${value} AS TIMESTAMPTZ) AT TIME ZONE 'UTC')`;
}
