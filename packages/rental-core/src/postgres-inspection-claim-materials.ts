/** 补件占用原案件修订，文件绑定和披露决定随同一事务的本人原收据保存。
 * 普通案件历史仅展示跟进类别，材料、内部说明和接收人都须在专用读取范围内核对。 */
import { ConflictException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { assetProfileId as id } from "./asset-operating-profile";
import { claimOrigin, inspectionClaimCommand, type ClaimOrigin } from "./inspection-claims";
import { claimMaterialHash, inspectionClaimMaterialCommand, type InspectionClaimMaterialCommand,
  type InspectionClaimMaterialReceipt } from "./inspection-claim-materials";
import { appendClaimEvent, claimRequest, type ClaimScope } from "./postgres-inspection-claims";
import { requestFingerprint as hash } from "./postgres-idempotency";

type Tx = Prisma.TransactionClient;
export type ClaimMaterialScope = { tenantId: string; workspaceId: string; orderId: string };
export const materialAction = "rental.inspection.claim.material";
const followUp = "rental.inspection.claim";
export const materialKey = (userId: string, operationId: string) => hash([userId, operationId]);
export const materialId = (caseId: string, source: ClaimOrigin, fileAssetId: string) => hash([caseId, source, fileAssetId]);
export const originKey = ({ inspectionId, exceptionIndex }: ClaimOrigin) => JSON.stringify([inspectionId, exceptionIndex]);
export const inconsistent = () => new ConflictException("案件材料与原检查、补件或披露收据不一致，请核对原操作");
const labels = { attach: "追加检查材料", disclose: "授权订单本人查看检查材料", withdraw: "停止订单本人查看检查材料" };
const binding = z.object({ materialId: claimMaterialHash, source: claimOrigin, stage: z.enum(["pickup", "return"]),
  locationId: id, fileAssetId: id, fileVersion: claimMaterialHash, contentHash: claimMaterialHash }).strict();
export type MaterialBinding = z.infer<typeof binding>;
const target = z.object({ tenantId: id, workspaceId: id, orderId: id, caseId: id, userId: id,
  command: inspectionClaimMaterialCommand }).strict();
type Request = z.infer<typeof target>;
const outcome = z.discriminatedUnion("status", [
  z.object({ status: z.literal("committed"), revision: z.number().int().positive(), recordedAt: z.string().datetime(),
    binding, recipient: claimMaterialHash.nullable() }).strict(),
  z.object({ status: z.literal("rejected"), message: z.string().min(1) }).strict()
]);
const sealed = z.object({ request: target, outcome, fingerprint: claimMaterialHash }).strict();
export type MaterialRecord = z.infer<typeof sealed>;
type Committed = Extract<MaterialRecord["outcome"], { status: "committed" }>;
export type MaterialUpdate = Committed & { command: InspectionClaimMaterialCommand; caseId: string };

function seal(request: Request, outcome: MaterialRecord["outcome"]): MaterialRecord {
  return { request, outcome, fingerprint: hash([request, outcome]) };
}

export function materialReceipt({ request, outcome }: MaterialRecord): InspectionClaimMaterialReceipt {
  const { orderId, caseId, command: { operationId, action, expectedRevision } } = request;
  const reference = { orderId, caseId, operationId, action };
  if (outcome.status === "rejected") return { ...reference, status: outcome.status, message: outcome.message, expectedRevision };
  return { ...reference, status: outcome.status, revision: outcome.revision, recordedAt: outcome.recordedAt,
    materialId: outcome.binding.materialId };
}

export function readMaterialRecord(value: unknown, requestHash: string, scope: ClaimMaterialScope, key: string) {
  const record = sealed.safeParse(value).data;
  if (!record || hash(record.request) !== requestHash || hash([record.request, record.outcome]) !== record.fingerprint)
    throw inconsistent();
  const { tenantId, workspaceId, orderId, userId, command } = record.request;
  if (tenantId !== scope.tenantId || workspaceId !== scope.workspaceId || orderId !== scope.orderId
    || materialKey(userId, command.operationId) !== key) throw inconsistent();
  return record;
}

export function materialRejection(request: Request, message: string) {
  return seal(request, { status: "rejected", message });
}

export async function recordMaterial(tx: Tx, actor: ClaimScope, request: Request, sourceVersion: string,
  proof: MaterialBinding, recipient: string | null) {
  const { orderId, caseId, command } = request;
  const recordedAt = await appendClaimEvent(tx, actor, orderId, caseId, { action: "supplement", confirmed: true,
    operationId: command.operationId, expectedRevision: command.expectedRevision, sourceVersion, reason: labels[command.action] });
  return seal(request, { status: "committed", revision: command.expectedRevision + 1, recordedAt, binding: proof, recipient });
}

type EventRow = { caseId: string; action: string; revision: number; recordedAt: Date; recordedBy: string;
  operationId: string; requestHash: string; body: unknown; inspectionId: string | null; exceptionIndex: number | null };

/** 本人侧仅沿已核原单取关联身份，不借用营运身份读取案件全量详情。 */
export async function customerMaterialEvents(tx: Tx, { tenantId, workspaceId, orderId }: ClaimMaterialScope) {
  return tx.$queryRaw<EventRow[]>(sql`SELECT "caseId",action,revision,"recordedAt","recordedBy","operationId",
      "requestHash",body,"inspectionId","exceptionIndex" FROM rental_inspection_claim_events
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "orderId"=${orderId}
    ORDER BY "caseId",revision`);
}

// 逐个补件事件对回正式收据。缺失的撤回记录不能被跳过，否则早先的披露会重新生效。
export async function materialHistory(tx: Tx, scope: ClaimMaterialScope, events: EventRow[]) {
  const keys = events.filter(row => row.action === "supplement").map(row => materialKey(row.recordedBy, row.operationId));
  // 拒绝收据不占案件修订。普通跟进和材料有独立动作域，只匹配已经提交的那一笔。
  const receipts = await tx.rentalOrderIdempotencyRecord.findMany({ where: {
    tenantId: scope.tenantId, workspaceId: scope.workspaceId, orderId: scope.orderId, status: "succeeded",
    OR: [
      { action: followUp, idempotencyKey: { in: keys }, response: { path: ["status"], equals: "committed" } },
      { action: materialAction, response: { path: ["outcome", "status"], equals: "committed" } }
    ] }, select: { action: true, idempotencyKey: true, requestHash: true, response: true } });
  const originals = new Map(receipts.map(row => [row.idempotencyKey, row]));
  if (originals.size !== keys.length || originals.size !== receipts.length) throw inconsistent();
  const cases = new Map<string, { revision: number; closed: boolean }>();
  const origins = new Map<string, string>();
  const updates = new Map<string, MaterialUpdate[]>();
  for (const row of events) {
    const command = inspectionClaimCommand.safeParse(row.body).data;
    const before = cases.get(row.caseId);
    if (!command || command.action !== row.action || command.operationId !== row.operationId || !Number.isFinite(row.recordedAt.getTime())
      || command.expectedRevision !== (before?.revision ?? 0) || row.revision !== command.expectedRevision + 1
      || !!before?.closed !== (row.action === "reopen") || hash(claimRequest(scope.orderId, row.caseId, command)) !== row.requestHash)
      throw inconsistent();
    cases.set(row.caseId, { revision: row.revision, closed: row.action === "close" });
    if ("source" in command) {
      const key = originKey(command.source);
      if (row.inspectionId !== command.source.inspectionId || row.exceptionIndex !== command.source.exceptionIndex || origins.has(key))
        throw inconsistent();
      origins.set(key, row.caseId);
    }
    if (command.action !== "supplement") continue;
    const key = materialKey(row.recordedBy, row.operationId);
    const receipt = originals.get(key);
    if (!receipt) throw inconsistent();
    if (receipt.action === followUp) {
      if (receipt.requestHash !== row.requestHash) throw inconsistent();
      continue;
    }
    const { request, outcome } = readMaterialRecord(receipt.response, receipt.requestHash, scope, key);
    const input = request.command;
    if (request.caseId !== row.caseId || request.userId !== row.recordedBy || input.expectedRevision !== command.expectedRevision
      || command.reason !== labels[input.action] || outcome.status !== "committed" || outcome.revision !== row.revision
      || outcome.recordedAt !== row.recordedAt.toISOString() || origins.get(originKey(outcome.binding.source)) !== row.caseId)
      throw inconsistent();
    const { binding: proof, recipient } = outcome;
    const list = updates.get(proof.materialId) ?? [];
    const prior = list.at(-1);
    if (proof.materialId !== materialId(row.caseId, proof.source, proof.fileAssetId)
      || prior && (prior.caseId !== row.caseId || hash(prior.binding) !== hash(proof))
      || (input.action === "disclose") !== !!recipient) throw inconsistent();
    if (input.action === "attach") {
      if (prior || originKey(input.source) !== originKey(proof.source) || input.fileAssetId !== proof.fileAssetId) throw inconsistent();
    } else if (proof.materialId !== input.materialId || (input.action === "withdraw") !== !!prior?.recipient
      || input.action === "disclose" && input.contentHash !== proof.contentHash) throw inconsistent();
    list.push({ ...outcome, command: input, caseId: row.caseId });
    updates.set(proof.materialId, list);
  }
  return updates;
}
