/** 原租金冻结行与现金归属原件的内部读层。调用方核订单和财务权限，只对外投影本职字段。 */
import { ConflictException, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import { confirmedRentCash, type OrderFundingCashSource, type RentCashOrder } from "./confirmed-rent-cash";
import { confirmedRentSchema, type ConfirmedRent } from "./order-rent-confirmation";
import { RentConfirmationSourceInvalid } from "./asset-accounting-rent-source";
import { decodePossessionJson } from "./postgres-asset-possession";
import { reflectCorporateCashReversals } from "./rent-cash-corporate-reversals";
import { reconcileRentCash, RENT_CASH_ENTRY_LIMIT, rentCashAllocationStatus, rentCashEntrySchema, rentCashTargetKey,
  type RentCashBasis, type RentCashEntry } from "./rent-cash-reconciliation";
import { sumMoney } from "./money";

type Tx = Pick<RentalCoreFactTransaction, "$queryRaw">;

export async function readConfirmedRent(tx: Tx, tenantId: string, workspaceId: string, orderId: string, only?: number) {
  const rows = await tx.$queryRaw<{ quoteLine: number | bigint; body: unknown }[]>(sql`
    SELECT "quoteLine",CASE WHEN OCTET_LENGTH(CAST(body AS TEXT))<=262144 THEN body ELSE NULL END AS body
    FROM rental_confirmed_rent WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "orderId"=${orderId}
    ${only === undefined ? sql`` : sql`AND "quoteLine"=${only}`} ORDER BY "quoteLine" LIMIT 201`);
  if (rows.length > 200) throw new ServiceUnavailableException("原确认分摊行数不能核对");
  return rows.map(row => {
    const parsed = confirmedRentSchema.safeParse(decodePossessionJson(row.body));
    if (!parsed.success || parsed.data.orderId !== orderId || parsed.data.quoteLine !== Number(row.quoteLine))
      throw new RentConfirmationSourceInvalid(Number(row.quoteLine));
    return parsed.data;
  });
}

export async function readRentCashEntries(tx: Tx, tenantId: string, workspaceId: string, orderId: string, entryId?: string) {
  const rows = await tx.$queryRaw<{ sequence: number | bigint; entryId: string; quoteLine: number | bigint; body: unknown }[]>(sql`
    SELECT sequence,"entryId","quoteLine",CASE WHEN OCTET_LENGTH(CAST(body AS TEXT))<=4096 THEN body ELSE NULL END AS body
    FROM rental_rent_cash_reconciliation WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "orderId"=${orderId}
    ${entryId === undefined ? sql`` : sql`AND "entryId"=${entryId}`}
    ORDER BY sequence LIMIT ${RENT_CASH_ENTRY_LIMIT + 1}`);
  if (rows.length > RENT_CASH_ENTRY_LIMIT) throw new ServiceUnavailableException("原现金归属履历超过核对范围");
  return rows.map(row => {
    const parsed = rentCashEntrySchema.safeParse(decodePossessionJson(row.body));
    if (!parsed.success || parsed.data.id !== row.entryId || parsed.data.sequence !== Number(row.sequence)
      || parsed.data.quoteLine !== Number(row.quoteLine)) throw new ServiceUnavailableException("原现金归属履历无法核对");
    return parsed.data;
  });
}

/** 与原租金入口共用同一投影，核款岗只消费每笔流水占用，不取得资产明细。 */
export function originalRentCashSnapshot(order: RentCashOrder, funding: OrderFundingCashSource,
  frozen: ConfirmedRent[], bases: RentCashBasis[], entries: RentCashEntry[], complete = true) {
  const automatic = complete && !entries.length && bases.length === 1 && !bases[0].target;
  const cash = confirmedRentCash(order, frozen, funding, automatic);
  const direct = cash.totals && sumMoney(cash.sources.filter(row => row.action !== "refund").map(row => row.amount)) === cash.totals.collected
    && sumMoney(cash.sources.filter(row => row.action === "refund").map(row => row.amount)) === cash.totals.refunded
    && cash.totals.refunded <= cash.totals.collected && sumMoney([cash.totals.collected, -cash.totals.refunded, -(cash.totals.voided ?? 0)]) === cash.totals.net;
  if (entries.length && entries.some(row => !bases.some(line => rentCashTargetKey(line) === rentCashTargetKey(row))))
    throw new ForbiddenException("原现金归属包含当前不可读取的资产");
  if (!direct || !frozen.length) {
    if (entries.length) throw new ConflictException("原资金依据暂无法核对，请刷新后核对原履历");
    return cash;
  }
  if (!entries.length && (cash.status === "attributed" && bases.every(row => !row.target) || !complete)) return cash;
  const originalReconciliation = reconcileRentCash(bases, cash.sources, entries);
  if (!originalReconciliation) throw new ConflictException("原现金归属金额与履历无法核对");
  const reconciliation = reflectCorporateCashReversals(bases, originalReconciliation);
  // 外层 status 沿用单行自动归属契约。人工拆分后的状态从同一次核权、冲销和逐笔归属结果读取。
  const allocationStatus = rentCashAllocationStatus(reconciliation, complete);
  return { orderId: cash.orderId, orderUpdatedAt: cash.orderUpdatedAt, observedAt: cash.observedAt, currency: cash.currency,
    sources: cash.sources, totals: cash.totals, status: "pending" as const, reason: "mixed_or_unlinked" as const,
    reconciliation: { ...reconciliation, allocationStatus, canAllocate: (allocationStatus === "unassigned" || allocationStatus === "partial")
      && entries.filter(row => row.kind === "allocate").length < RENT_CASH_ENTRY_LIMIT / 2, canReverse: complete } };
}
