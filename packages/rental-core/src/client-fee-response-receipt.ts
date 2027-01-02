/** 本人费用的公开投影、单项版本与原回应恢复。旧收据沿追加历史核回，版本拒绝保留原操作凭据。 */
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { z } from "zod";
import { inspectionResponseRounds } from "./inspection-customer-response";
import type { ClientFeeItemView, ClientFeeResponseRequest, ClientResolvedFeeItemView } from "./client-contracts";

const index = z.number().int().nonnegative().safe();
const instant = z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)));
const version = z.string().regex(/^[a-f0-9]{64}$/);
const money = z.number().finite().nonnegative();
const publicAnswer = z.object({ decision: z.enum(["confirmed", "disputed"]), reason: z.string().min(1), respondedAt: instant });
const adjustment = z.object({ fromAmount: money, toAmount: money, reason: z.string().min(1), adjustedAt: instant });
const publicItem = z.object({
  inspectionId: z.string().min(1), exceptionIndex: index, stage: z.enum(["pickup", "return"]),
  code: z.string(), description: z.string(), amount: money.positive(), currency: z.string().min(1),
  reviewedAt: instant.optional(), responseVersion: version.optional(),
  responseStatus: z.enum(["pending", "confirmed", "disputed"]), responseReason: z.string().optional(), respondedAt: instant.optional(),
  adjustments: z.array(adjustment), history: z.array(publicAnswer), evidenceCount: index
}).strict();
const legacy = z.object({ inspectionId: z.string().min(1), exceptionIndex: index }).strict();
const receipt = z.union([legacy, legacy.extend({ customerId: z.string().min(1), historyIndex: index, respondedAt: instant,
  expectedVersion: version.optional(), item: publicItem.optional() })]);
const answer = z.object({ operator: z.string(), decision: z.enum(["confirmed", "disputed"]),
  reason: z.string().min(1), respondedAt: instant });
const exceptionSource = z.object({
  code: z.string(), description: z.string(), reviewStatus: z.enum(["pending", "approved", "rejected"]),
  approvedChargeAmount: money.optional(), reviewedAt: instant.optional(),
  customerResponseStatus: z.enum(["not_required", "pending", "confirmed", "disputed"]).optional(),
  customerResponseReason: z.string().optional(), customerRespondedAt: instant.optional(),
  customerResponseHistory: z.array(answer).optional(), adjustmentHistory: z.array(adjustment.extend({
    paymentReview: z.object({ responseCount: index, receiptKey: version }).strict().nullish()
  })).optional(),
  evidenceAttachments: z.array(z.unknown()).optional()
});
type Target = { orderId: string; inspectionId: string; exceptionIndex: number };
type ItemSource = Pick<ClientFeeItemView, "inspectionId" | "exceptionIndex" | "stage">;
type ExceptionSource = z.infer<typeof exceptionSource>;
const rejected = z.object({
  status: z.literal("rejected"), code: z.literal("fee_version_changed"), customerId: z.string().min(1),
  orderId: z.string().min(1), inspectionId: z.string().min(1), exceptionIndex: index,
  decision: z.enum(["confirmed", "disputed"]), reason: z.string().min(1), expectedVersion: version
}).strict();

export const clientFeeResponseAction = "order.inspection-exception.customer-response";
export const clientFeeVersionChangedMessage = "费用及回应依据已变化，请重新查看当前费用。本次原操作已拒绝";

export function clientFeeResponseRequest(target: Target, input: ClientFeeResponseRequest) {
  return { orderId: target.orderId, inspectionId: target.inspectionId, exceptionIndex: target.exceptionIndex,
    decision: input.decision, reason: input.reason.trim(),
    ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}) };
}

function itemVersion(orderId: string, item: ClientFeeItemView | ClientResolvedFeeItemView) {
  const { responseVersion: ignored, ...fields } = item;
  return requestFingerprint({ orderId, ...fields });
}

function itemFields(source: ItemSource, currency: string, row: ExceptionSource) {
  return { inspectionId: source.inspectionId, exceptionIndex: source.exceptionIndex, stage: source.stage,
    code: row.code, description: row.description, amount: row.approvedChargeAmount!, currency,
    reviewedAt: row.reviewedAt, responseReason: row.customerResponseReason, respondedAt: row.customerRespondedAt,
    adjustments: (row.adjustmentHistory ?? []).map(({ fromAmount, toAmount, reason, adjustedAt }) =>
      ({ fromAmount, toAmount, reason, adjustedAt })), history: (row.customerResponseHistory ?? []).map(value => ({
      decision: value.decision, reason: value.reason, respondedAt: value.respondedAt
    })), evidenceCount: row.evidenceAttachments?.length ?? 0 };
}

export function clientFeeItem(orderId: string, currency: string, source: ItemSource, value: unknown): ClientFeeItemView | undefined {
  const row = exceptionSource.safeParse(value).data;
  if (!row || row.reviewStatus !== "approved" || !(row.approvedChargeAmount! > 0)
    || !row.customerResponseStatus || row.customerResponseStatus === "not_required") return;
  const item: ClientFeeItemView = { ...itemFields(source, currency, row), responseStatus: row.customerResponseStatus };
  return { ...item, responseVersion: itemVersion(orderId, item) };
}

/** 旧收据沿回应当时的费用版本回读，实赔后的核减不能追溯改变已确认或已申诉的金额。 */
function feeHistory(row: ExceptionSource) {
  const history = row.customerResponseHistory ?? [], adjustments = row.adjustmentHistory ?? [];
  if (row.reviewStatus !== "approved" || row.approvedChargeAmount === undefined || !history.length) return;
  const rounds = inspectionResponseRounds(history, adjustments, row.approvedChargeAmount,
    row.reviewedAt ? Date.parse(row.reviewedAt) : -Infinity);
  if (!rounds) return;
  return { history, adjustments, before: rounds.before };
}

export function resolvedClientFeeItem(orderId: string, currency: string, source: ItemSource, value: unknown,
  ownHistoryIndices: ReadonlySet<number>): ClientResolvedFeeItemView | undefined {
  const row = exceptionSource.safeParse(value).data;
  if (!row || row.approvedChargeAmount !== 0 || row.customerResponseStatus !== "not_required") return;
  const chain = feeHistory(row);
  if (!chain || !chain.adjustments.length || !chain.history.some((_, i) => ownHistoryIndices.has(i))) return;
  const item: ClientResolvedFeeItemView = { ...itemFields(source, currency, row), responseStatus: "not_required" };
  return { ...item, responseVersion: itemVersion(orderId, item) };
}

/** 旧收据缺少公开快照时，只从可连续核回的原回应和复核链还原该次结果。 */
export function legacyClientFeeResponseItem(orderId: string, currency: string, source: ItemSource, value: unknown,
  historyIndex: number): ClientFeeItemView | undefined {
  const row = exceptionSource.safeParse(value).data;
  if (!row) return;
  const chain = feeHistory(row), original = chain?.history[historyIndex];
  if (!chain || !original) return;
  const applied = chain.before[historyIndex];
  const amount = chain.adjustments[applied]?.fromAmount ?? row.approvedChargeAmount;
  if (!(amount! > 0)) return;
  return { ...itemFields(source, currency, row), amount: amount!, responseStatus: original.decision,
    responseReason: original.reason, respondedAt: original.respondedAt,
    adjustments: chain.adjustments.slice(0, applied).map(({ fromAmount, toAmount, reason, adjustedAt }) =>
      ({ fromAmount, toAmount, reason, adjustedAt })), history: chain.history.slice(0, historyIndex + 1).map(value => ({
      decision: value.decision, reason: value.reason, respondedAt: value.respondedAt
    })) };
}

export function clientFeeVersionRejection(customerId: string, request: ReturnType<typeof clientFeeResponseRequest> & { expectedVersion: string }) {
  return { status: "rejected" as const, code: "fee_version_changed" as const, customerId, ...request };
}

export function originalClientFeeRejection(target: Target, customerId: string, snapshot: unknown, requestHash: string) {
  const original = rejected.safeParse(snapshot).data;
  if (!original || original.customerId !== customerId || original.orderId !== target.orderId
    || original.inspectionId !== target.inspectionId || original.exceptionIndex !== target.exceptionIndex
    || requestFingerprint(clientFeeResponseRequest(target, original)) !== requestHash) return;
  return { code: original.code, message: clientFeeVersionChangedMessage };
}

export function originalClientFeeResponse(target: Target,
  customerId: string, snapshot: unknown, requestHash: string, history: unknown) {
  const source = receipt.safeParse(snapshot).data;
  if (!source || source.inspectionId !== target.inspectionId || source.exceptionIndex !== target.exceptionIndex
    || !Array.isArray(history)) return;
  const verified = (value: unknown, historyIndex: number) => {
    const row = answer.safeParse(value).data;
    if (!row || row.operator !== "client:" + customerId || row.reason.trim() !== row.reason
      || requestFingerprint(clientFeeResponseRequest(target, { ...row,
        ...("expectedVersion" in source ? { expectedVersion: source.expectedVersion } : {}) })) !== requestHash) return;
    return { decision: row.decision, respondedAt: row.respondedAt, historyIndex };
  };
  if ("historyIndex" in source) {
    if (source.customerId !== customerId) return;
    const original = verified(history[source.historyIndex], source.historyIndex);
    if (original?.respondedAt !== source.respondedAt) return;
    if (!source.item) return original;
    const item = source.item;
    const prefix = history.slice(0, source.historyIndex + 1).map(value => publicAnswer.safeParse(value).data);
    if (item.inspectionId !== target.inspectionId || item.exceptionIndex !== target.exceptionIndex
      || item.responseStatus !== original.decision || item.respondedAt !== original.respondedAt
      || item.responseReason !== answer.parse(history[source.historyIndex]).reason
      || item.responseVersion !== itemVersion(target.orderId, item)
      || requestFingerprint(item.history) !== requestFingerprint(prefix)) return;
    return { ...original, item };
  }
  // 旧版只存检查号和异常序号。复核后可能再次作相同回应，多笔相同请求不能任选一次。
  let original: ReturnType<typeof verified>;
  for (let historyIndex = 0; historyIndex < history.length; historyIndex += 1) {
    const candidate = verified(history[historyIndex], historyIndex);
    if (!candidate) continue;
    if (original) return;
    original = candidate;
  }
  return original;
}
