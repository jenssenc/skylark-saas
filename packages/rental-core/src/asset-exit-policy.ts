/** 退出状态和已核原款的约束。现金独立于订单，调整只减少指定收款的剩余额。 */
import { BadRequestException, ConflictException, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import type { RequestIdentity } from "@rental-os/platform-server/request-identity";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { ASSET_EXIT_ACTIONS, ASSET_EXIT_CASH, ASSET_EXIT_COMMAND_SCHEMAS, ASSET_EXIT_CONFLICTS, ASSET_EXIT_FUND_STATUSES, ASSET_EXIT_KINDS,
  ASSET_EXIT_READ_CODES, ASSET_EXIT_STATUSES, ASSET_EXIT_WRITE_CODES, AssetExitFieldsSchema,
  type AssetExitAction, type AssetExitCashEntry, type AssetExitCashFact, type AssetExitCommand, type AssetExitConflict, type AssetExitFunds, type AssetExitRecord,
  type AssetExitSource, type AssetExitStatus } from "./asset-exit";
import { ASSET_PROFILE_OPERATION_PATTERN, ASSET_PROFILE_OWNERS, ASSET_PROFILE_SOURCES, assetProfileId } from "./asset-operating-profile";
import { RENTAL_CURRENCY_CODES, type RentalCurrency } from "./contracts";
import { RENT_CASH_FINANCE_READ } from "./confirmed-rent-cash";
import { isValidTimeZone } from "./business-day";
import { roundMoney, sumMoney } from "./money";
import { requestFingerprint } from "./postgres-idempotency";

export const exitNamespace = "asset_exit.command";
export const exitOperationKey = (workspaceId: string, actorId: string, operationId: string) =>
  requestFingerprint([workspaceId, actorId, operationId]);

export class ExitBlocked extends ConflictException {
  constructor(message: string, readonly conflictCodes: AssetExitConflict["code"][]) {
    super(message);
  }
}

export const exitInvalid = () => new ServiceUnavailableException("资产退出修订、实物或原款依据不完整，请核对原记录");
export const cashAction = (action: AssetExitAction): action is AssetExitCashEntry["action"] =>
  action === "receive" || action === "reverse" || action === "refund";

export function exitAuthority(identity: Partial<RequestIdentity> | undefined, tenantId: string, workspaceId: string, action?: AssetExitAction) {
  const has = (codes: readonly string[]) => !!identity?.permissions?.some(code => code === "*" || codes.includes(code));
  if (!workspaceId || !identity?.userId || identity.isSaasAdmin || identity.tenantId !== tenantId || identity.workspaceId !== workspaceId
    || !["operator", "staff"].includes(identity.audience ?? "") || !Array.isArray(identity.permissions)
    || !has(action ? [ASSET_EXIT_WRITE_CODES[action]] : ASSET_EXIT_READ_CODES)) throw new ForbiddenException("当前身份缺少资产退出办理权限");
  const seeCash = has([ASSET_EXIT_READ_CODES[0], ASSET_EXIT_CASH]) && has(RENT_CASH_FINANCE_READ);
  if (action && cashAction(action) && !seeCash) throw new ForbiddenException("处置收款核验另需当前财务读取或对账权限");
  if (action === "dispose" && !has(["rental-core:asset:manage"])) throw new ForbiddenException("实际交接另需原资产库存管理权限");
  return { actor: identity.userId, has, seeCash, seePrice: seeCash || has([ASSET_EXIT_WRITE_CODES.propose, ASSET_EXIT_WRITE_CODES.approve]) };
}

export function parseExitCommand<A extends AssetExitAction>(action: A, value: unknown): AssetExitCommand<A> {
  if (!ASSET_EXIT_ACTIONS.includes(action)) throw new BadRequestException("退出动作无效");
  const result = ASSET_EXIT_COMMAND_SCHEMAS[action].safeParse(value);
  if (!result.success) throw new BadRequestException({ message: "资产退出字段无效",
    issues: result.error.issues.map(issue => ({ field: issue.path.join("."), message: issue.message })) });
  return result.data as AssetExitCommand<A>;
}

const instant = z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)));
const timeZone = z.string().min(1).max(100).refine(isValidTimeZone);
const revision = z.number().int().positive().max(2_000_000_000);
const amount = z.number().finite().nonnegative().refine(value => roundMoney(value) === value && Number.isSafeInteger(Math.round(value * 100)));
const currency = z.string().refine((value): value is RentalCurrency => RENTAL_CURRENCY_CODES.includes(value as RentalCurrency));
const evidence = z.string().min(1).max(1000);
const operation = z.string().regex(new RegExp(ASSET_PROFILE_OPERATION_PATTERN));
const status = z.enum(ASSET_EXIT_STATUSES);
const reason = z.string().min(1).max(500);
const quantity = z.number().int().positive().max(10_000_000);
export const ExitEventSchema = z.object({ action: z.enum(ASSET_EXIT_ACTIONS), operationId: operation, revision, status, timeZone,
  recordedAt: instant, recordedBy: assetProfileId, reason, conflicts: z.array(z.object({ code: z.enum(ASSET_EXIT_CONFLICTS),
    resource: z.enum(["order", "work_order", "control", "transfer", "composition", "disposition"]).nullable(), sourceId: assetProfileId.nullable() }).strict()) }).strict();
const cashEntry = ASSET_EXIT_COMMAND_SCHEMAS.receive.omit({ expectedRevision: true, reason: true, confirmed: true }).extend({
  id: z.string().uuid(), action: z.enum(["receive", "reverse", "refund"]), originalReceiptId: z.string().uuid().nullable(),
  verification: z.literal("manual_evidence"), recordedAt: instant, recordedBy: assetProfileId, revision
});
export const ExitRecordSchema = z.object({ id: z.string().uuid(), tenantId: assetProfileId, workspaceId: assetProfileId, revision, status,
  source: z.object({ target: z.object({ kind: z.enum(ASSET_EXIT_KINDS), id: assetProfileId, locationId: assetProfileId, revision }).strict(),
    label: z.string().min(1), itemGroupId: assetProfileId, unit: z.string().min(1), quantity, exitedQuantity: z.number().int().nonnegative(),
    remainingQuantity: z.number().int().nonnegative(), requiresOwnerAuthorization: z.boolean(), ownerKind: z.enum(ASSET_PROFILE_OWNERS),
    sourceReference: evidence.nullable(), acquisitionSources: z.array(z.enum(ASSET_PROFILE_SOURCES)).min(1).max(ASSET_PROFILE_SOURCES.length),
    ownerName: z.string().nullable(), currency: currency.nullable(), effectiveFrom: instant, timeZone }).strict(),
  fields: AssetExitFieldsSchema, reason, createdAt: instant, createdBy: assetProfileId, updatedAt: instant, recordedBy: assetProfileId,
  approval: z.object({ revision, approvedAt: instant, approvedBy: assetProfileId, validUntil: instant, evidenceReference: evidence }).strict().nullable(),
  disposition: z.object({ revision, handedOverAt: instant, quantity, evidenceReference: evidence,
    sourceType: z.enum(["asset_history", "stock_ledger"]), sourceId: assetProfileId, recordedAt: instant, recordedBy: assetProfileId }).strict().nullable(),
  funds: z.object({ status: z.enum(ASSET_EXIT_FUND_STATUSES), received: amount, reversed: amount, refunded: amount,
    netReceived: amount, outstanding: amount, currency }).strict().nullable() }).strict();

export function nextExitStatus(before: AssetExitStatus | undefined, action: AssetExitAction, blocked: boolean): AssetExitStatus {
  if (!before && action === "propose") return "proposed";
  if (before === "disposed" && cashAction(action)) return "disposed";
  if (before === "approved" && action === "dispose") return "disposed";
  if (before === "checked" && action === "approve") return "approved";
  if (before === "proposed" || before === "checked" || before === "blocked") {
    if (action === "check") return blocked ? "blocked" : "checked";
    if (action === "reject") return "rejected";
    if (action === "cancel") return "cancelled";
  }
  if (before === "approved" && action === "cancel") return "cancelled";
  throw new ConflictException("当前退出阶段无法办理该动作，请重读原退出单及审批修订");
}

/** 交接前核当前依据，已批准的原件按当时的权属快照复核。 */
export function exitOwnershipValid(source: Omit<AssetExitSource, "timeZone">, fields: AssetExitRecord["fields"]) {
  if (source.ownerKind === "unknown" || source.acquisitionSources.includes("unknown") || !source.sourceReference
    || (source.ownerKind === "external") !== !!source.ownerName || fields.sale && fields.sale.currency !== source.currency) return false;
  if (fields.type === "return_to_owner") return source.ownerKind === "external" && fields.recipient === source.ownerName;
  const requiresConsent = source.requiresOwnerAuthorization || source.ownerKind === "external"
    || source.acquisitionSources.some(kind => kind === "leased" || kind === "entrusted");
  return !requiresConsent || !!fields.ownerAuthorization;
}

export function exitFunds(sale: NonNullable<AssetExitRecord["fields"]["sale"]>, received: number, reversed: number, refunded: number): AssetExitFunds {
  const netReceived = sumMoney([received, -reversed, -refunded]);
  const outstanding = sumMoney([sale.amount, -netReceived]);
  if (netReceived < 0 || outstanding < 0) throw new ConflictException("处置实收净额须在零与原应收金额之间");
  return { status: outstanding === 0 ? "paid" : netReceived === 0 ? "unpaid" : "partial",
    received, reversed, refunded, netReceived, outstanding, currency: sale.currency };
}

/** 登记修订与实际发生时间分别校验。补录不得导致历史超收，也不能掩盖旧修订实收与原件不符。 */
export function exitFundHistory(record: AssetExitRecord, rows: AssetExitCashEntry[]) {
  const { disposition, fields: { sale } } = record;
  const balances = new Map<number, AssetExitFunds>();
  const receipts = new Map<string, { entry: AssetExitCashEntry; remaining: number }>();
  const cashFacts: AssetExitCashFact[] = [];
  if (!sale || !disposition || record.status !== "disposed") {
    if (rows.length) throw new ConflictException("仅已完成交接的出售单可核验处置回款");
    return { balances, receipts, cashFacts };
  }
  balances.set(disposition.revision, exitFunds(sale, 0, 0, 0));
  const totals = { receive: 0, reverse: 0, refund: 0 };
  const references = new Set<string>();
  const reversals = new Map<string, AssetExitCashEntry>();
  const movements = new Map<number, number>();
  const ids = new Set<string>();
  for (const row of rows) {
    if (!cashEntry.safeParse(row).success || row.revision !== disposition.revision + balances.size || row.currency !== sale.currency
      || ids.has(row.id) || row.receiptReference !== row.receiptReference.trim() || references.has(row.receiptReference))
      throw new ConflictException("处置回款币种、金额或凭证与原款不符");
    ids.add(row.id);
    references.add(row.receiptReference);
    const at = Date.parse(row.occurredAt);
    if (!Number.isFinite(at) || at < Date.parse(disposition.handedOverAt) || at > Date.parse(row.recordedAt))
      throw new ConflictException("处置回款须发生在实际交接之后且不晚于登记时刻");
    // 仅同一退出单中已核实且尚未被更正引用的撤回可重登。退款不释放更正引用。
    let basis: AssetExitCashEntry | undefined;
    if (row.correctsReversalId) {
      basis = reversals.get(row.correctsReversalId);
      if (row.action !== "receive" || !basis) throw new ConflictException("更正须对应本单尚未重登的原撤回记录");
      reversals.delete(row.correctsReversalId);
    }
    if (row.action === "receive" && row.originalReceiptId === null) {
      receipts.set(row.id, { entry: row, remaining: row.amount });
    } else {
      const original = row.originalReceiptId && receipts.get(row.originalReceiptId);
      if (!original || at < Date.parse(original.entry.occurredAt) || row.amount > original.remaining || !["reverse", "refund"].includes(row.action))
        throw new ConflictException("撤回或退款须指向本次出售的已核原收款，且不可早于原款或超过未调整余额");
      original.remaining = sumMoney([original.remaining, -row.amount]);
      basis = original.entry;
      if (row.action === "reverse") reversals.set(row.id, basis);
    }
    // 跨期更正不能在原月把误记与补录算两笔到账。真实退款只能从退款发生时释放额度。
    const effectiveAt = row.action === "reverse" ? basis!.occurredAt : row.occurredAt;
    const time = Date.parse(effectiveAt);
    movements.set(time, sumMoney([movements.get(time) ?? 0, row.action === "receive" ? row.amount : -row.amount]));
    cashFacts.push({ ...row, effectiveAt, basisReceipt: basis ? { id: basis.id, revision: basis.revision,
      operationId: basis.operationId, occurredAt: basis.occurredAt } : null });
    totals[row.action] = sumMoney([totals[row.action], row.amount]);
    balances.set(row.revision, exitFunds(sale, totals.receive, totals.reverse, totals.refund));
  }
  let balance = 0;
  for (const [, change] of [...movements].sort(([a], [b]) => a - b)) {
    balance = sumMoney([balance, change]);
    if (balance < 0 || balance > sale.amount) throw new ConflictException("回款发生时点的实收超出原处置应收范围");
  }
  return { balances, receipts, cashFacts };
}

export function makeCashEntry(action: AssetExitCashEntry["action"], input: AssetExitCommand, record: AssetExitRecord): AssetExitCashEntry {
  const command = parseExitCommand(action, input);
  return { id: randomUUID(), action, verification: "manual_evidence", originalReceiptId: "originalReceiptId" in command ? command.originalReceiptId : null,
    ...("correctsReversalId" in command && command.correctsReversalId && { correctsReversalId: command.correctsReversalId }),
    amount: command.amount, currency: command.currency, occurredAt: new Date(command.occurredAt).toISOString(),
    receiptReference: command.receiptReference, evidenceReference: command.evidenceReference, operationId: command.operationId,
    recordedBy: record.recordedBy, recordedAt: record.updatedAt, revision: record.revision };
}
