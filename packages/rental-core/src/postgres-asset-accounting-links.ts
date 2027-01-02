/** 经营来源只在同空间内按集合抽取关联。每个目标保留第501项哨兵，超限拒绝整批。 */
import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { AccountingScope } from "./postgres-asset-accounting-sources";
import { LOT_RENT_METHOD } from "./order-rent-confirmation";

type Link = { targetId: string; id: string };
function grouped(ids: readonly string[], rows: Link[], label: string) {
  const result = new Map(ids.map(id => [id, [] as string[]]));
  for (const row of rows) {
    const links = result.get(row.targetId);
    if (!links || !row.id || links.at(-1) === row.id) throw new ServiceUnavailableException("经营来源关联范围或原身份不完整");
    links.push(row.id);
    if (links.length > 500) throw new ConflictException(label + "数量超出本次完整核对上限");
  }
  return result;
}

/** 原件的授权和版本仍经原交易及成本读口裁定。这里只交付去重、稳定排序的关联标识。 */
export async function accountingLinks(tx: RentalCoreFactTransaction, scope: Pick<AccountingScope, "tenantId" | "workspaceId">,
  kind: "asset" | "lot", ids: readonly string[]) {
  const works = kind === "asset" ? await accountingWorkLinks(tx, scope, ids) : grouped(ids, [], "工单");
  return { works, orders: await accountingOrderLinks(tx, scope, kind, ids) };
}

/** 纯工单扣项按同一原件及分摊目标核对，不经过客户订单。 */
export async function accountingWorkLinks(tx: RentalCoreFactTransaction, scope: Pick<AccountingScope, "tenantId" | "workspaceId">,
  ids: readonly string[]) {
  const { tenantId, workspaceId } = scope;
  if (!ids.length) return new Map<string, string[]>();
  const requested = sql`SELECT jsonb_array_elements_text(CAST(${JSON.stringify(ids)} AS JSONB)) AS id`;
  const workRows = await tx.$queryRaw<Link[]>(sql`WITH requested AS (${requested}),
    scoped AS MATERIALIZED (
      SELECT w.id,w."assetId",w."reviewedAt",c.id AS "costId",c.body->'shares' AS shares
      FROM rental_work_orders w LEFT JOIN rental_work_order_costs c
        ON c."tenantId"=w."tenantId" AND c."workspaceId"=w."workspaceId" AND c.id=w.id
      WHERE w."tenantId"=${tenantId} AND w."workspaceId"=${workspaceId}
    ), links AS (
      SELECT r.id AS "targetId",w.id FROM scoped w JOIN requested r ON r.id=w."assetId"
        WHERE w."reviewedAt" IS NOT NULL OR w."costId" IS NOT NULL
      UNION
      SELECT r.id,w.id FROM scoped w CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(w.shares)='array' THEN w.shares ELSE '[]'::jsonb END) share(body)
        JOIN requested r ON share.body->'assetId'=to_jsonb(r.id)
    ), ranked AS (
      SELECT *,row_number() OVER (PARTITION BY "targetId" ORDER BY id) AS position FROM links
    ) SELECT "targetId",id FROM ranked WHERE position<=501 ORDER BY "targetId",id`);
  return grouped(ids, workRows, "工单");
}

/** 纯出租交接只取原订单关联，沿用同一身份与第501项哨兵，不额外查询养护成本。 */
export async function accountingOrderLinks(tx: RentalCoreFactTransaction, scope: Pick<AccountingScope, "tenantId" | "workspaceId">,
  kind: "asset" | "lot", ids: readonly string[]) {
  if (!ids.length) return new Map<string, string[]>();
  const { tenantId, workspaceId } = scope;
  const requested = sql`SELECT jsonb_array_elements_text(CAST(${JSON.stringify(ids)} AS JSONB)) AS id`;
  const serialized = kind === "asset" ? sql`
    SELECT r.id AS "targetId",a."orderId" AS id FROM rental_allocations a JOIN requested r ON r.id=a."assetId"
      JOIN rental_orders o ON o.id=a."orderId" AND o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId}
    UNION
    SELECT r.id,o.id FROM scoped_orders o CROSS JOIN LATERAL jsonb_array_elements(
      jsonb_path_query_array(o.assignment,'$.history[*].before[*].assetId[*]') ||
      jsonb_path_query_array(o.assignment,'$.history[*].after[*].assetId[*]')) member(id)
      JOIN requested r ON member.id=to_jsonb(r.id)
    UNION` : sql``;
  const orders = await tx.$queryRaw<Link[]>(sql`WITH requested AS (${requested}),
    scoped_orders AS MATERIALIZED (
      SELECT id,assignment FROM rental_orders WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
    ), scoped_rent AS MATERIALIZED (
      SELECT "orderId",body FROM rental_confirmed_rent WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
        AND ${kind === "asset" ? sql`body->>'method'<>${LOT_RENT_METHOD}` : sql`body->>'method'=${LOT_RENT_METHOD}`}
    ), links AS (
      ${serialized}
      SELECT r.id AS "targetId",rent."orderId" AS id FROM scoped_rent rent CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(rent.body->'assets')='array' THEN rent.body->'assets' ELSE '[]'::jsonb END) member(body)
        JOIN requested r ON ${kind === "asset" ? sql`member.body->'assetId'` : sql`member.body->'lotId'`}=to_jsonb(r.id)
    ), unique_links AS (
      SELECT DISTINCT "targetId",id FROM links
    ), ranked AS (
      SELECT *,row_number() OVER (PARTITION BY "targetId" ORDER BY id) AS position FROM unique_links
    ) SELECT "targetId",id FROM ranked WHERE position<=501 ORDER BY "targetId",id`);
  return grouped(ids, orders, "订单");
}
