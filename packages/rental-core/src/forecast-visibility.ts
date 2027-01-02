/** 历史输入保持原金额与时点，读取时另核今天的原对象范围；不重算并覆盖旧输入。 */
import { ForbiddenException } from "@nestjs/common";
import { getRequestIdentity, getRequestDataScope, getRequestLocationIds, getRequestUserId } from "@rental-os/platform-server/request-identity";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { requestRentalOrderVisibilityWhere } from "./postgres-core-facts";
import { periodAuthority } from "./postgres-asset-accounting";
import { assertForecastQuoteScope } from "./postgres-forecast-orders";
import { assertForecastCurrent, forecastAllows, type ForecastActor } from "./forecast-access";
import { WAITLIST_ANALYZE, WAITLIST_VIEW } from "./waitlist";
import type { ForecastSourceInput } from "./forecast";
import type { ForecastServices } from "./forecast-application";
import type { Prisma } from "@prisma/client";
export async function assertForecastInputVisible(tx: Prisma.TransactionClient, actor: ForecastActor,
  input: ForecastSourceInput, services: ForecastServices, createdBy: string) {
  const { tenantId, workspaceId } = actor;
  const deny = () => new ForbiddenException("历史运行的部分原件不在当前可见范围");
  assertForecastCurrent(actor, input.locationId);
  if (input.tenantId !== tenantId || input.workspaceId !== workspaceId) throw deny();
  const originalScope = input.visibility;
  // 零观察和聚合也形成于原范围，授权收窄后必须先核该范围，不能只靠空的对象列表放行。
  if (originalScope) {
    const locations = actor.locations;
    if (!["all", "organization", "store", "own"].includes(originalScope.dataScope)
      || originalScope.locationIds !== null && (!Array.isArray(originalScope.locationIds)
        || originalScope.locationIds.some(id => typeof id !== "string"))
      || actor.dataScope !== "all" && actor.dataScope !== originalScope.dataScope
      || actor.own && createdBy !== actor.userId
      || locations && (originalScope.locationIds === null || originalScope.locationIds.some(id => !locations.includes(id)))) throw deny();
  } else if (actor.dataScope !== "all" || actor.locations) throw deny();
  const originalIds = input.orders.map(o => o.orderId);
  if (new Set(originalIds).size !== originalIds.length) throw deny();
  const ids = [...new Set([...originalIds, ...input.waitlist.flatMap(w => w.conversion?.state === "observed" ? [w.conversion.orderId] : [])])];
  if (ids.length) {
    const visible = await tx.rentalOrder.findMany({ where: { tenantId, workspaceId, id: { in: ids },
      ...requestRentalOrderVisibilityWhere({ getRequestDataScope, getRequestLocationIds, getRequestUserId }) }, select: { id: true, quoteId: true } });
    if (visible.length !== ids.length || visible.some(o => {
      const expected = input.orders.find(row => row.orderId === o.id);
      return expected !== undefined && expected.quoteId !== o.quoteId;
    })) throw deny();
    const quoteIds = [...new Set(input.orders.filter(o => o.price !== null || o.lines.length).map(o => o.quoteId))];
    const quotes = quoteIds.length ? await tx.$queryRaw<Array<{ id: string; request: unknown; sourceSnapshot: unknown; serviceSnapshots: unknown }>>(sql`
      SELECT id,request,"sourceSnapshot","serviceSnapshots" FROM rental_quotes WHERE "tenantId"=${tenantId}
        AND "workspaceId"=${workspaceId} AND id IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(quoteIds)} AS JSONB)))`) : [];
    if (quotes.length !== quoteIds.length) throw deny();
    for (const quote of quotes) assertForecastQuoteScope(actor, quote);
  }
  if (input.capacity && !forecastAllows(actor, "rental-core:asset:view")) throw deny();
  const waitCoverage = input.coverage.find(c => c.source === "waitlist");
  if (waitCoverage && ["observed", "partial"].includes(waitCoverage.state)) {
    if (!forecastAllows(actor, WAITLIST_VIEW, WAITLIST_ANALYZE, "rental-os:member:view")) throw deny();
    const customers = services.customers.customerOperations.waitlistCustomerScope(tenantId, workspaceId);
    const wanted = input.waitlist.map(w => ({ id: w.intentId, revision: w.revision }));
    if (new Set(wanted.map(w => w.id)).size !== wanted.length) throw deny();
    const rows = wanted.length ? await tx.$queryRaw<Array<{ id: string }>>(sql`SELECT i.id FROM
      jsonb_to_recordset(CAST(${JSON.stringify(wanted)} AS JSONB)) AS wanted(id text,revision integer)
      JOIN rental_waitlist_intents i ON i.id=wanted.id AND i."tenantId"=${tenantId} AND i."workspaceId"=${workspaceId}
      JOIN rental_waitlist_revisions r ON r."tenantId"=i."tenantId" AND r."workspaceId"=i."workspaceId"
        AND r."intentId"=i.id AND r.revision=wanted.revision
      WHERE TRUE ${customers ? sql`AND i."customerId" IN (${customers})` : sql``}
      ${actor.locations ? sql`AND i.places <@ CAST(${JSON.stringify(actor.locations)} AS JSONB)
        AND r.snapshot->'places' <@ CAST(${JSON.stringify(actor.locations)} AS JSONB)` : sql``}`) : [];
    if (rows.length !== wanted.length) throw deny();
  }
  const costCoverage = input.coverage.find(c => c.source === "costs");
  if (costCoverage && ["observed", "partial"].includes(costCoverage.state)) {
    for (const kind of ["asset", "lot"] as const) periodAuthority(getRequestIdentity(), tenantId, workspaceId, { kind });
    for (const cost of input.costs) {
      const current = await services.primary.core.operatingComparison(tx, tenantId,
        { locationId: input.locationId, itemGroupId: cost.result.itemGroupId },
        { startAt: input.from, endAt: input.before, asOf: input.asOf }, input.timeZone);
      // jsonb 读回的字段顺序未必与内存构造顺序一致。对象按原类型和编号核对。
      const available = new Set(current.result.assets.map(a => a.target.kind + ":" + a.target.id));
      if (cost.result.assets.some(a => !available.has(a.target.kind + ":" + a.target.id))) throw deny();
    }
  }
  assertForecastCurrent(actor, input.locationId);
}
