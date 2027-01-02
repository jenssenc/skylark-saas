/** 候补只给原意向及可核缺件，不把搜索、提醒、报价、转单当成新的多份需求。 */
import { ConflictException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { postgresUtc } from "./postgres-utc";
import { requestFingerprint } from "./postgres-idempotency";
import { waitOriginalObservationSource } from "./postgres-waitlist-observations";
import { demandSchema, waitDemandKey } from "./waitlist-validation";
import { forecastId } from "./forecast-validation";
import { verifiedWaitTradeKeysAt, waitConversionSource, waitOrderTimeline, waitQuoteHasOtherOrder, waitSelectionBound } from "./postgres-waitlist-order";
import { requestRentalOrderVisibilityWhere } from "./postgres-core-facts";
import { getRequestDataScope, getRequestLocationIds, getRequestUserId } from "@rental-os/platform-server/request-identity";
import { FORECAST_SOURCE_LIMITS, type ForecastWaitlistSource, type ForecastSourceQuery } from "./forecast";
import type { ForecastActor } from "./forecast-access";
import type { RentalApplication } from "./application";
import type { Prisma } from "@prisma/client";

const snapshot = z.object({ intentId: forecastId, revision: z.number().int().positive(),
  status: z.enum(["active", "paused", "cancelled", "converted", "expired"]), expiresAt: z.string().datetime(),
  fields: z.object({ demand: demandSchema }) });
const observation = z.object({ observedAt: z.string().datetime(), status: z.string(),
  shortages: z.array(z.object({ itemGroupId: forecastId, missingQuantity: z.number().int().positive().safe().optional() })).max(100) });
interface Row { id: string; customerId: string; createdAt: Date; revision: number | null; occurredAt: Date | null;
  snapshot: unknown; result: unknown }
type ConversionAt = { conversion: NonNullable<ForecastWaitlistSource["conversion"]>; laterState?: true };
/** 当前列表的绑定不能还原过去。先有界定位截至当时的绑定，再批核原修订、原报价和建单键。
 * 原订单先成立、候补后来补关联时，仍排除重复需求，但不倒填关联完成时刻。 */
async function conversionsAt(tx: Prisma.TransactionClient, actor: ForecastActor, rows: readonly Row[], cutoff: Date) {
  const result = new Map<string, ConversionAt>();
  if (!rows.length) return result;
  const at = postgresUtc(cutoff), { tenantId, workspaceId } = actor;
  const historical = sql`SELECT r.*,page."customerId" FROM jsonb_to_recordset(CAST(${JSON.stringify(rows.map(row => ({
    id: row.id, customerId: row.customerId, revision: row.revision } )))} AS JSONB)) page(id text,"customerId" text,revision integer)
    JOIN rental_waitlist_revisions r ON r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId}
      AND r."intentId"=page.id AND r.revision=page.revision AND r."occurredAt"<=${at}`;
  type Bound = { intentId: string; customerId: string; declaredOrderId: string | null; status: string;
    quoteId: string | null; boundCustomerId: string | null };
  const bound = await tx.$queryRaw<Bound[]>(sql`SELECT target."intentId",target."customerId",
      target.snapshot->>'orderId' AS "declaredOrderId",target.snapshot->>'status' AS status,b.*
    FROM (${historical}) target LEFT JOIN LATERAL (
      SELECT linked."quoteId",linked."customerId" AS "boundCustomerId" FROM rental_waitlist_selections linked
      LEFT JOIN rental_quotes q ON q."tenantId"=linked."tenantId" AND q."workspaceId"=linked."workspaceId" AND q.id=linked."quoteId"
      WHERE linked."tenantId"=target."tenantId" AND linked."workspaceId"=target."workspaceId" AND linked."intentId"=target."intentId"
        AND linked."createdAt"<=${at} AND ${waitSelectionBound}
        -- 只有消费和原单均明确在截止之后，才能排除后来绑定；缺任一时点不能推断当时未成交。
        AND (q."consumedAt">${at} AND (linked."convertedAt" IS NULL OR linked."convertedAt">${at})
          AND (linked."orderId" IS NULL OR linked."orderId"=q."consumedOrderId")
          AND EXISTS (SELECT 1 FROM rental_orders later WHERE later."tenantId"=linked."tenantId"
            AND later."workspaceId"=linked."workspaceId" AND later.id=q."consumedOrderId"
            AND later."quoteId"=linked."quoteId" AND later."createdAt">${at})
          AND NOT EXISTS (SELECT 1 FROM rental_orders earlier WHERE earlier."tenantId"=linked."tenantId"
            AND earlier."workspaceId"=linked."workspaceId" AND earlier."quoteId"=linked."quoteId" AND earlier."createdAt"<=${at})) IS NOT TRUE
      ORDER BY linked."quoteId" LIMIT 2
    ) b ON TRUE`);
  const grouped = new Map<string, Bound[]>();
  for (const row of bound) {
    const entries = grouped.get(row.intentId) ?? [];
    entries.push(row); grouped.set(row.intentId, entries);
    result.set(row.intentId, { conversion: { state: row.quoteId !== null || row.declaredOrderId !== null || row.status === "converted"
      ? "unknown" : "not_observed" } });
  }
  // 每意向最多探两份；编号只用于界定查询，不在冲突绑定中裁定赢家。
  const selected = [...grouped.values()].flatMap(entries => entries.length === 1 && entries[0].quoteId
    && entries[0].customerId === entries[0].boundCustomerId ? [entries[0].quoteId] : []);
  if (!selected.length) return result;
  type OriginalOrder = { intentId: string; customerId: string; quoteId: string; quoteOperationId: string;
    orderId: string; orderOperationId: string; createdAt: Date; updatedAt: Date; cancelledAt: Date | null; linked: boolean };
  const orders = await tx.$queryRaw<OriginalOrder[]>(sql`SELECT s."intentId",s."customerId",s."quoteId",s."quoteOperationId",
      o.id AS "orderId",s."orderOperationId",o."createdAt",o."updatedAt",o."cancelledAt",
      s."orderId"=o.id AND s."convertedAt"<=${at} AND target.revision=s.revision+1
        AND target."occurredAt"=s."convertedAt" AS linked
    ${waitConversionSource}
    JOIN (${historical}) target ON target."intentId"=s."intentId" AND target."customerId"=s."customerId"
    WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId}
      AND s."quoteId" IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(selected)} AS JSONB)))
      AND v.id IS NOT NULL AND q.id IS NOT NULL AND r."orderId"=o.id AND s."orderOperationId" IS NOT NULL
      AND o."createdAt"<=${at} AND r."updatedAt" BETWEEN o."createdAt" AND ${at}
      AND NOT ${waitQuoteHasOtherOrder(at)} AND ${waitOrderTimeline}
      AND ((target.revision=s.revision AND target.snapshot=source_revision.snapshot
          AND target.snapshot->>'status'='active' AND target.snapshot->>'orderId' IS NULL)
        OR (target.revision=s.revision+1 AND target.action='order' AND target.source IN ('personal','system')
          AND target."delegationId" IS NULL AND target."actorId"=s."customerId" AND target."operationId"=s."orderOperationId"
          AND target."occurredAt">=o."createdAt" AND (s."convertedAt" IS NULL OR s."convertedAt"=target."occurredAt")
          -- 查货摘要可变；需求、排队期、截止及原修订其余内容必须来自同一份原件。
          AND target.snapshot-'lastObservation'=(source_revision.snapshot-'lastObservation')||jsonb_build_object(
            'revision',s.revision+1,'status','converted','orderId',o.id,
            'updatedAt',to_char(target."occurredAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))))`);
  if (!orders.length) return result;
  const visible = new Set((await tx.rentalOrder.findMany({ where: { tenantId, workspaceId, id: { in: [...new Set(orders.map(row => row.orderId))] },
    ...requestRentalOrderVisibilityWhere({ getRequestDataScope, getRequestLocationIds, getRequestUserId }) }, select: { id: true } })).map(row => row.id));
  const references = orders.filter(row => visible.has(row.orderId));
  const keys = await verifiedWaitTradeKeysAt(tx, actor, references, cutoff);
  const counts = new Map<string, number>(), orderCounts = new Map<string, number>();
  for (const row of orders) {
    counts.set(row.intentId, (counts.get(row.intentId) ?? 0) + 1);
    orderCounts.set(row.orderId, (orderCounts.get(row.orderId) ?? 0) + 1);
  }
  for (const row of references) if (counts.get(row.intentId) === 1 && orderCounts.get(row.orderId) === 1 && keys.has(row.quoteId))
    result.set(row.intentId, { conversion: { state: "observed", orderId: row.orderId, createdAt: row.createdAt.toISOString(),
      cancelledAt: row.updatedAt <= cutoff ? row.cancelledAt?.toISOString() ?? null : null, associationPending: row.linked !== true },
      ...(row.updatedAt > cutoff ? { laterState: true as const } : {}) });
  return result;
}
export async function forecastWaitlistSources(tx: Prisma.TransactionClient, actor: ForecastActor, query: ForecastSourceQuery,
  cutoff: Date, customers: RentalApplication["customers"]["customerOperations"]): Promise<ForecastWaitlistSource[]> {
  const { tenantId, workspaceId, locations } = actor;
  const scope = customers.waitlistCustomerScope(tenantId, workspaceId);
  const target = { id: sql` i.id`, customerId: sql` i."customerId"`, revision: sql` r.revision`, snapshot: sql` r.snapshot` };
  const rows = await tx.$queryRaw<Row[]>(sql`SELECT i.id,i."customerId",i."createdAt",r.revision,r."occurredAt",r.snapshot,o.result
    FROM rental_waitlist_intents i
    LEFT JOIN LATERAL (SELECT revision,snapshot,"occurredAt" FROM rental_waitlist_revisions r
      WHERE r."tenantId"=i."tenantId" AND r."workspaceId"=i."workspaceId" AND r."intentId"=i.id
        AND r."occurredAt"<=${postgresUtc(cutoff)} ORDER BY revision DESC LIMIT 1) r ON TRUE
    LEFT JOIN LATERAL (${waitOriginalObservationSource(actor, target, postgresUtc(cutoff))}) o ON TRUE
    WHERE i."tenantId"=${tenantId} AND i."workspaceId"=${workspaceId}
      AND i."createdAt">=${postgresUtc(new Date(query.from))} AND i."createdAt"<${postgresUtc(new Date(query.before))}
      AND i."createdAt"<=${postgresUtc(cutoff)}
      ${scope ? sql`AND i."customerId" IN (${scope})` : sql``}
      ${locations ? sql`AND i.places <@ CAST(${JSON.stringify(locations)} AS JSONB)
        AND (r.snapshot IS NULL OR r.snapshot->'places' <@ CAST(${JSON.stringify(locations)} AS JSONB))` : sql``}
      AND (r.snapshot IS NULL OR r.snapshot#>>'{fields,demand,fulfillmentLocationId}'=${query.locationId})
    ORDER BY i."createdAt",i.id LIMIT ${FORECAST_SOURCE_LIMITS.intents + 1}`);
  if (rows.length > FORECAST_SOURCE_LIMITS.intents) throw new ConflictException("预测来源超过一千份原意向，请缩短登记期间");
  const orderSources = await conversionsAt(tx, actor, rows, cutoff);
  const result: ForecastWaitlistSource[] = [];
  for (const row of rows) {
    const original = snapshot.safeParse(row.snapshot).data;
    if (!original || original.intentId !== row.id || original.revision !== row.revision || !row.occurredAt)
      throw new ConflictException("候补历史修订缺失，无法确定预测来源范围");
    const demand = original.fields.demand;
    if (!demand.lines.some(line => query.itemGroupIds.includes(line.itemGroupId))) continue;
    const evidence = observation.safeParse(row.result).data;
    const originalMissing = evidence?.shortages.filter(s => query.itemGroupIds.includes(s.itemGroupId))
      .map(s => ({ itemGroupId: s.itemGroupId, missingQuantity: s.missingQuantity ?? null })) ?? [];
    const gaps = evidence ? originalMissing.some(s => s.missingQuantity === null) ? ["shortage_quantity_missing"] : []
      : ["original_stock_observation_missing"];
    const proved = orderSources.get(row.id), conversion = proved?.conversion ?? { state: "unknown" as const };
    if (proved?.laterState) gaps.push("later_conversion_state");
    if (conversion.state === "unknown" || original.status === "converted" && conversion.state !== "observed") gaps.push("conversion_unverified");
    result.push({ intentId: row.id, revision: original.revision, createdAt: row.createdAt.toISOString(),
      revisionAt: row.occurredAt.toISOString(), demandIdentity: requestFingerprint([tenantId, workspaceId, row.customerId, waitDemandKey(demand)]),
      status: ["active", "paused"].includes(original.status) && original.expiresAt <= cutoff.toISOString() ? "expired" : original.status,
      locationId: demand.fulfillmentLocationId, startAt: demand.startAt, endAt: demand.endAt,
      observedAt: evidence?.observedAt ?? null, originalMissing, conversion, gaps });
  }
  return result;
}
