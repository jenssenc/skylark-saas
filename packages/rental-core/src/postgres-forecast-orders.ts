/** 原创建号、订单及冻结报价批量取证。当前换货、续租或最新商品资料不反填最初需求。 */
import { ConflictException, ForbiddenException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { getRequestDataScope, getRequestLocationIds, getRequestUserId } from "@rental-os/platform-server/request-identity";
import { requestRentalOrderVisibilityWhere } from "./postgres-core-facts";
import { assertQuoteReadAccess } from "./server-quote-access";
import { RentalInventoryMode, RENTAL_CURRENCY_CODES, RENTAL_FULFILLMENT_MODES, type RentalCurrency, type RentalFulfillmentMode } from "./contracts";
import { forecastId } from "./forecast-validation";
import { FORECAST_SOURCE_LIMITS, type ForecastOrderSource, type ForecastSourceQuery } from "./forecast";
import type { ForecastActor } from "./forecast-access";
import type { Prisma } from "@prisma/client";

const at = z.string().datetime();
const line = z.object({ itemGroupId: forecastId.optional(), pricingGroupId: forecastId.optional(),
  reservationPrecision: z.enum(["group", "exact_model"]).optional(),
  quantity: z.number().int().positive().safe() });
const request = z.object({ customerType: z.enum(["personal", "corporate"]), customerId: forecastId.optional(),
  fulfillmentMode: z.custom<RentalFulfillmentMode>((value): value is RentalFulfillmentMode =>
    typeof value === "string" && RENTAL_FULFILLMENT_MODES.some(mode => mode === value)),
  fulfillmentLocationId: forecastId, returnLocationId: forecastId.optional(),
  startAt: at, endAt: at, lines: z.array(line).min(1).max(100),
  services: z.array(z.object({ serviceId: forecastId, quantity: z.number().positive(),
    serviceLocationId: forecastId.optional(), scheduledStartAt: at.optional(), scheduledEndAt: at.optional() })).optional() });
const source = z.object({ version: z.literal("rental-quote-source-1"), tenantId: forecastId, workspaceId: forecastId,
  actor: z.object({ kind: z.enum(["customer", "user"]), id: forecastId }), audience: z.enum(["client", "operator", "staff"]) });
const basis = z.object({ version: z.literal("rental-quote-inventory-1"), tenantId: forecastId, workspaceId: forecastId,
  groups: z.array(z.object({ id: forecastId, inventoryMode: z.nativeEnum(RentalInventoryMode), unit: z.string().min(1) })) });
const amount = z.coerce.number().finite().nonnegative();
const price = z.object({ currency: z.custom<RentalCurrency>((value): value is RentalCurrency =>
  typeof value === "string" && RENTAL_CURRENCY_CODES.some(code => code === value)), taxRate: z.coerce.number().finite().min(0).max(1).nullable(),
  rentalAmount: amount, payableAmount: amount, depositAmount: amount, preAuthAmount: amount,
  pricingPlanVersion: z.string().min(1), ruleVersion: z.string().min(1), calendarVersion: z.string().nullable(),
  quoteCreatedAt: at, scope: z.literal("order") });
interface Original {
  id: string; request: unknown; sourceSnapshot: unknown; inventoryBasis: unknown; serviceSnapshots: unknown;
  createdAt: Date; consumedAt: Date | null; consumedOrderId: string | null;
  rentalAmount: string; payableAmount: string; depositAmount: string; preAuthAmount: string; currency: string; taxRate: string | null;
  pricingPlanVersion: string; ruleVersion: string; calendarVersion: string | null;
  priceVersionId: string | null; priceVersion: string | null;
  discountAmount: string; couponAmount: string; serviceAmount: string; fulfillmentAmount: string;
  appliedDiscountPlanIds: unknown; couponEvaluation: unknown; legacyDepositUnverified: boolean;
}
interface Receipt { orderId: string; createdAt: Date; updatedAt: Date; requestHash: string; response: unknown; status: string }

export function assertForecastQuoteScope(actor: ForecastActor,
  quote: Pick<Original, "request" | "sourceSnapshot" | "serviceSnapshots">) {
  const original = request.safeParse(quote.request).data;
  const provenance = source.safeParse(quote.sourceSnapshot).data;
  const services = z.array(z.object({ serviceLocationId: forecastId })).safeParse(quote.serviceSnapshots).data;
  if (!original || quote.sourceSnapshot != null && !provenance || !services)
    throw new ForbiddenException("原报价的访问范围缺少可核依据");
  // 公共判定核原请求及来源，快照服务的全部地点在同一裁定中逐项核对。
  assertQuoteReadAccess({ tenantId: actor.tenantId, request: original, sourceSnapshot: provenance, serviceSnapshots: [] });
  if (actor.locations && services.some(s => !actor.locations!.includes(s.serviceLocationId)))
    throw new ForbiddenException("原服务地点不在当前报价范围");
}

export async function forecastOrderSources(tx: Prisma.TransactionClient, actor: ForecastActor, q: ForecastSourceQuery,
  cutoff: Date): Promise<ForecastOrderSource[]> {
  const { tenantId, workspaceId } = actor;
  const orders = await tx.rentalOrder.findMany({ where: { tenantId, workspaceId, fulfillmentLocationId: q.locationId,
    createdAt: { gte: new Date(q.from), lt: new Date(q.before), lte: cutoff },
    ...requestRentalOrderVisibilityWhere({ getRequestDataScope, getRequestLocationIds, getRequestUserId }) },
    select: { id: true, quoteId: true, customerId: true, createdAt: true, updatedAt: true,
      fulfillmentLocationId: true, status: true, cancelledAt: true, completedAt: true, actualRentalStartAt: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: FORECAST_SOURCE_LIMITS.orders + 1 });
  if (orders.length > FORECAST_SOURCE_LIMITS.orders) throw new ConflictException("预测来源超过一千笔原订单，请缩短创建期间");
  if (!orders.length) return [];
  const quotes = await tx.$queryRaw<Original[]>(sql`SELECT id,request,"sourceSnapshot","inventoryBasis","serviceSnapshots",
    "createdAt","consumedAt","consumedOrderId","rentalAmount"::text,"payableAmount"::text,"depositAmount"::text,"preAuthAmount"::text,
    "discountAmount"::text,"couponAmount"::text,"serviceAmount"::text,"fulfillmentAmount"::text,
    "appliedDiscountPlanIds","couponEvaluation","legacyDepositUnverified",
    currency,"taxRate"::text,"pricingPlanVersion","ruleVersion","priceVersionId","priceVersion","calendarVersion" FROM rental_quotes
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
      AND id IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify([...new Set(orders.map(o => o.quoteId))])} AS JSONB)))`);
  const receipts = await tx.$queryRaw<Receipt[]>(sql`SELECT "orderId","createdAt","updatedAt","requestHash",response,status
    FROM rental_order_idempotency_records WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
      AND action='rental.order.create' AND "orderId" IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(orders.map(o => o.id))} AS JSONB)))
      LIMIT ${FORECAST_SOURCE_LIMITS.orders * 2 + 1}`);
  if (receipts.length > FORECAST_SOURCE_LIMITS.orders * 2) throw new ConflictException("原建单收据关联超出核对上限");
  const byQuote = new Map(quotes.map(v => [v.id, v]));
  const byOrder = new Map<string, Receipt[]>();
  for (const receipt of receipts) byOrder.set(receipt.orderId, [...(byOrder.get(receipt.orderId) ?? []), receipt]);
  const result: ForecastOrderSource[] = [];
  for (const order of orders) {
    const quote = byQuote.get(order.quoteId), entries = byOrder.get(order.id) ?? [], gaps: string[] = [];
    const receipt = entries.length === 1 ? entries[0] : undefined;
    const receiptBody = z.object({ orderId: forecastId }).safeParse(receipt?.response).data;
    const recorded = !!receipt && receipt.status === "succeeded" && receiptBody?.orderId === order.id
      && /^[a-f0-9]{64}$/u.test(receipt.requestHash) && receipt.updatedAt >= order.createdAt && receipt.updatedAt <= cutoff;
    const original = quote && request.safeParse(quote.request).data;
    const inventory = quote && basis.safeParse(quote.inventoryBasis).data;
    const row: ForecastOrderSource = { orderId: order.id, quoteId: order.quoteId, createdAt: order.createdAt.toISOString(),
      knownAt: recorded ? new Date(Math.max(order.createdAt.getTime(), receipt!.updatedAt.getTime())).toISOString() : null,
      locationId: order.fulfillmentLocationId, startAt: null, endAt: null, lines: [], price: null,
      lifecycle: order.updatedAt <= cutoff ? { knownAt: order.updatedAt.toISOString(), status: order.status.toLowerCase(),
        cancelledAt: order.cancelledAt?.toISOString() ?? null, completedAt: order.completedAt?.toISOString() ?? null,
        actualStartAt: order.actualRentalStartAt?.toISOString() ?? null } : null, gaps };
    if (!row.lifecycle) gaps.push("later_order_state");
    if (!recorded) gaps.push("original_receipt_unverified");
    if (!quote || !original || original.fulfillmentLocationId !== q.locationId || original.customerId !== (order.customerId ?? undefined)
      || quote.createdAt > order.createdAt || !quote.consumedAt || quote.consumedAt > order.createdAt || quote.consumedOrderId !== order.id
      || !(original.startAt < original.endAt)) {
      gaps.push("original_quote_unverified"); result.push(row); continue;
    }
    // 原订单读权与报价读权分别核。只保留获权来源，不因可看原单而泄露另一地点或代办人的报价。
    try {
      assertForecastQuoteScope(actor, quote);
    } catch (error) {
      if (!(error instanceof ForbiddenException)) throw error;
      gaps.push("quote_scope_limited"); result.push(row); continue;
    }
    if (!original.lines.some(l => l.itemGroupId && q.itemGroupIds.includes(l.itemGroupId))
      && original.lines.every(l => l.itemGroupId)) continue;
    row.startAt = new Date(original.startAt).toISOString(); row.endAt = new Date(original.endAt).toISOString();
    const groups = inventory?.tenantId === tenantId && inventory.workspaceId === workspaceId ? inventory.groups : [];
    if (!groups.length) gaps.push("historical_inventory_basis_missing");
    row.lines = original.lines.map((l, index) => {
      const matches = groups.filter(g => g.id === l.itemGroupId), g = matches.length === 1 ? matches[0] : undefined;
      if (!l.itemGroupId || l.reservationPrecision === undefined && !g) gaps.push("model_or_unit_unverified");
      return { quoteLine: index + 1, itemGroupId: l.itemGroupId ?? null, pricingGroupId: l.pricingGroupId ?? null,
        quantity: l.quantity, inventoryMode: g?.inventoryMode ?? null, unit: g?.unit ?? null };
    });
    if (recorded && !quote.legacyDepositUnverified) row.price = price.safeParse({ ...quote, quoteCreatedAt: quote.createdAt.toISOString(), scope: "order" }).data ?? null;
    if (quote.legacyDepositUnverified) gaps.push("legacy_security_unverified");
    if (row.price) {
      // 版本缺失只限制可比性，已冻结的原报价金额仍应在事实表可见。
      row.price.priceVersionId = forecastId.safeParse(quote.priceVersionId).data ?? null;
      row.price.priceVersion = quote.priceVersion?.trim() ? quote.priceVersion : null;
      if (!row.price.priceVersionId || !row.price.priceVersion) gaps.push("original_price_version_missing");
      const adjustments = z.object({ discountAmount: amount, couponAmount: amount, serviceAmount: amount,
        fulfillmentAmount: amount }).safeParse(quote).data;
      if (adjustments) {
        const plans = z.array(forecastId).safeParse(quote.appliedDiscountPlanIds).data;
        const coupon = z.object({ templateId: forecastId, templateVersion: z.string().min(1) }).safeParse(quote.couponEvaluation).data;
        row.price.adjustments = { ...adjustments, discountPlanIds: plans ?? null,
          couponTemplate: coupon ? { id: coupon.templateId, version: coupon.templateVersion } : null };
        if (!plans || adjustments.couponAmount > 0 && !coupon) gaps.push("original_promotion_basis_missing");
      } else gaps.push("original_adjustments_invalid");
    }
    if (!row.price) gaps.push("original_price_unverified");
    row.gaps = [...new Set(gaps)]; result.push(row);
  }
  return result;
}
