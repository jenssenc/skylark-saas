/** 数量清洁的原操作约束。只投影已提交收据，未验、已验未恢复和已恢复互不重叠。 */
import { BadRequestException, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import type { RequestIdentity } from "@rental-os/platform-server/request-identity";
import { z } from "zod";
import { assetProfileId } from "./asset-operating-profile";
import type { RentalCleaningAction, RentalCleaningCommand, RentalCleaningProgress, RentalCleaningReceipt } from "./contracts";

export const cleaningNamespace = "work_order.cleaning";
const action = z.enum(["accept", "restore"]);
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const quantity = z.number().int().positive().max(2147483647);
const instant = z.string().datetime();
const operationId = z.string().uuid();
const inputSchema = z.object({ operationId, expectedRevision: revision, quantity,
  expectedSubmittedAt: instant.optional(), reason: z.string().trim().min(1).max(500) }).strict();
const originalKey = z.object({ workOrderId: assetProfileId, action, operationId }).strict();
export const cleaningSourceSchema = z.object({
  tenantId: assetProfileId, workspaceId: assetProfileId, workOrderId: assetProfileId, orderId: assetProfileId,
  dispositionId: assetProfileId, itemGroupId: assetProfileId, locationId: assetProfileId, inspectionId: assetProfileId.nullable(),
  returnBatchKey: z.string().min(1), quantity, receivedAt: instant, bufferUntil: instant
}).strict();
export type CleaningSource = z.infer<typeof cleaningSourceSchema>;
export type CleaningRequest = { source: CleaningSource; actorId: string; action: RentalCleaningAction; input: RentalCleaningCommand };
export type CleaningResult = Extract<RentalCleaningReceipt, { status: "committed" }>;
export const cleaningOriginal = z.object({
  request: z.object({ source: cleaningSourceSchema, actorId: assetProfileId, action, input: inputSchema }).strict(),
  receipt: z.discriminatedUnion("status", [
    originalKey.extend({ status: z.literal("rejected"), expectedRevision: revision, message: z.string().min(1) }),
    originalKey.extend({ status: z.literal("committed"), dispositionId: assetProfileId, quantity, recordedAt: instant,
      revision, acceptedQuantity: quantity, unacceptedQuantity: revision, awaitingRestoreQuantity: revision,
      restoredQuantity: revision, bufferUntil: instant, stockLedgerEntryId: z.string().uuid().nullable() })
  ])
}).strict();
export type CleaningOriginal = z.infer<typeof cleaningOriginal>;

export function parseCleaningCommand(value: unknown): RentalCleaningCommand {
  const parsed = inputSchema.safeParse(value);
  if (!parsed.success) throw new BadRequestException("请提供原操作号、清洁修订、正整数数量及办理依据");
  return parsed.data;
}

export function assertCleaningKey(workOrderId: string, command: RentalCleaningAction, id: string) {
  if (!originalKey.safeParse({ workOrderId, action: command, operationId: id }).success)
    throw new BadRequestException("清洁工单、动作或原操作号无效");
}

export function cleaningActor(identity: Partial<RequestIdentity> | undefined, tenantId: string, workspaceId: string,
  command?: RentalCleaningAction) {
  const has = (code: string) => identity?.permissions?.some(item => item === "*" || item === code);
  if (!identity?.userId || !assetProfileId.safeParse(identity.userId).success || !Array.isArray(identity.permissions)
    || identity.tenantId !== tenantId || !workspaceId || identity.workspaceId !== workspaceId
    || identity.isSaasAdmin || !["operator", "staff"].includes(identity.audience ?? "")
    || !has("rental-core:maintenance:view") || command && !has("rental-core:maintenance:review")
    || command === "restore" && !has("rental-core:asset:manage"))
    throw new ForbiddenException("当前账号没有此清洁工单的办理权限");
  return identity.userId;
}

export function cleaningProgress(source: CleaningSource, currentRevision: number, accepted: number, restored: number): RentalCleaningProgress {
  if (restored < 0 || restored > accepted || accepted > source.quantity)
    throw new ServiceUnavailableException("清洁验收与恢复数量不一致，请核对原工单");
  return { revision: currentRevision, acceptedQuantity: accepted, unacceptedQuantity: source.quantity - accepted,
    awaitingRestoreQuantity: accepted - restored, restoredQuantity: restored, bufferUntil: source.bufferUntil };
}

export function cleaningReleaseKey(dispositionId: string, id: string) {
  return `disposition:${dispositionId}:maintenance-release:${id}`;
}
