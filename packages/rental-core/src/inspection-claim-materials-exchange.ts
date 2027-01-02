/** 案件原检查引用的专用换货照片。沿已执行换货、原准备及冻结上传核对原领取、归还照片。 */
import { ConflictException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { readExchangeInspectionMedia, type ExchangeInspectionMediaRow } from "./exchange-inspection-media.read";
import { readPreparedExchangeInspection, type ExchangeInspectionPreparationRow } from "./exchange-inspection-preparation.read";
import type { ExecuteApprovedRentalExchangeRequest, RentalApprovedExchangeReceipt } from "./exchange-inspection-preparation";
import type { InspectionClaimMaterialsView } from "./inspection-claim-materials";
import type { ClaimMaterialScope } from "./postgres-inspection-claim-materials";
import { requestFingerprint as hash } from "./postgres-idempotency";

type Reference = { materialId: string; fileAssetId: string; source: InspectionClaimMaterialsView["sources"][number] };
type Row = ExchangeInspectionMediaRow & { materialId: string; preparation: ExchangeInspectionPreparationRow;
  execution: RentalApprovedExchangeReceipt; executionHash: string; executionRequest: ExecuteApprovedRentalExchangeRequest;
  executionRequestHash: string; executionKey: string; changeId: string; changeKey: string; evidenceHash: string;
  inspectionTemplateId: string; inspectionTemplateVersion: string };
export type ClaimExchangeEvidence = { sourceId: string; version: string; contentHash: string; uploadedAt: string };

/** 调用方已持案件、原检查、订单及地点读权。只返回可核原图的摘要，其余引用由材料页保留不可读状态。 */
export async function claimExchangeEvidence(tx: Prisma.TransactionClient, scope: ClaimMaterialScope, refs: Reference[]) {
  const result = new Map<string, ClaimExchangeEvidence>();
  if (!refs.length) return result;
  const inputs = refs.map(({ materialId, fileAssetId, source }) => ({ materialId, fileAssetId, ...source.source, stage: source.stage }));
  const rows = await tx.$queryRaw<Row[]>(sql`
    SELECT m.*,r."materialId",to_jsonb(p) AS preparation,e.payload AS execution,e."payloadHash" AS "executionHash",
      e.request AS "executionRequest",e."requestHash" AS "executionRequestHash",e."operationKey" AS "executionKey",
      c.id AS "changeId",c."idempotencyKey" AS "changeKey",u."evidenceHash",
      i."templateId" AS "inspectionTemplateId",i."templateVersion" AS "inspectionTemplateVersion"
    FROM jsonb_to_recordset(${JSON.stringify(inputs)}::jsonb)
      r("materialId" text,"fileAssetId" text,"inspectionId" text,"exceptionIndex" integer,stage text)
    JOIN rental_inspection_records i ON i."tenantId"=${scope.tenantId} AND i."workspaceId"=${scope.workspaceId}
      AND i."orderId"=${scope.orderId} AND i.id=r."inspectionId" AND i.stage=r.stage
    JOIN rental_order_changes c ON c."tenantId"=i."tenantId" AND c."workspaceId"=i."workspaceId"
      AND c."orderId"=i."orderId" AND c.id=i.results#>>'{__r1InspectionMeta,exchangeId}'
      AND c.type='post_pickup_exchange' AND c.status='applied'
    JOIN rental_approved_exchange_executions e ON e."tenantId"=c."tenantId" AND e."workspaceId"=c."workspaceId"
      AND e."orderId"=c."orderId" AND e."changeId"=c.id
      AND e.payload->>'approvalId'=e."approvalId" AND e.payload->>'consentId'=e."consentId"
    JOIN rental_order_idempotency_records receipt ON receipt."tenantId"=e."tenantId" AND receipt."workspaceId"=e."workspaceId"
      AND receipt."orderId"=e."orderId" AND receipt.action='order.change.post-pickup-exchange' AND receipt.status='succeeded'
      AND receipt."idempotencyKey"=c."idempotencyKey" AND receipt."requestHash"=e."requestHash" AND receipt.response=e.payload
    JOIN rental_exchange_inspection_preparations p ON p."tenantId"=e."tenantId" AND p."workspaceId"=e."workspaceId"
      AND p."orderId"=e."orderId" AND p.id=e."preparationId" AND p."actorUserId"=e."actorUserId"
    JOIN rental_exchange_inspection_media_uses u ON u."tenantId"=p."tenantId" AND u."workspaceId"=p."workspaceId"
      AND u."preparationId"=p.id
    JOIN rental_exchange_inspection_media m ON m."tenantId"=p."tenantId" AND m."workspaceId"=p."workspaceId"
      AND m."orderId"=p."orderId" AND m.id=u."sourceId" AND m."actorUserId"=p."actorUserId"
      AND m.binding#>>'{source,fileAssetId}'=r."fileAssetId"
    ORDER BY r."materialId",m.id`);
  const byId = new Map(refs.map(ref => [ref.materialId, ref]));
  const seen = new Set<string>();
  const media = new Map<string, Awaited<ReturnType<typeof readExchangeInspectionMedia>>>();
  for (const row of rows) {
    const ref = byId.get(row.materialId);
    if (!ref) continue;
    if (seen.has(row.materialId)) { result.delete(row.materialId); continue; }
    seen.add(row.materialId);
    try {
      const preparation = readPreparedExchangeInspection(row.preparation, scope);
      const execution = row.execution, request = row.executionRequest;
      if (!execution || !request || hash(execution) !== row.executionHash || execution.state !== "applied" || execution.retryable !== false
        || execution.orderId !== scope.orderId || execution.workspaceId !== scope.workspaceId || execution.changeId !== row.changeId
        || execution.actorUserId !== row.actorUserId || execution.operationKey !== row.executionKey
        || execution.preparationId !== preparation.id || execution.preparationHash !== row.preparation.payloadHash
        || request.operationKey !== row.executionKey || request.preparationId !== preparation.id
        || request.preparationHash !== row.preparation.payloadHash || request.expectedOrderUpdatedAt !== preparation.expectedOrderUpdatedAt
        || execution.approvalId !== request.approvalId || execution.consentId !== request.consentId
        || execution.consentOperationKey !== request.consentOperationKey
        || hash({ orderId: scope.orderId, actorUserId: row.actorUserId, input: request }) !== row.executionRequestHash
        || execution.requestHash !== row.executionRequestHash || execution.coreIdempotencyKey !== row.changeKey) continue;
      const side = ref.source.stage === "pickup" ? "replacement_pickup" : "original_return";
      const accepted = (Array.isArray(preparation.acceptedMedia) ? preparation.acceptedMedia : [])
        .filter(item => item?.sourceId === row.id && item.fileAssetId === ref.fileAssetId);
      const photo = accepted[0];
      const template = preparation.templates.find(item => item?.side === side && item.template?.id === photo?.templateId
        && item.template.version === photo?.templateVersion)?.template;
      const inspection = preparation.inspections.find(item => item?.side === side && item.templateId === photo?.templateId
        && item.templateVersion === photo?.templateVersion);
      if (accepted.length !== 1 || !photo || photo.side !== side || !template || photo.templateId !== template.id
        || photo.templateVersion !== template.version || row.inspectionTemplateId !== (template.sourceTemplateId ?? template.id)
        || row.inspectionTemplateVersion !== template.version || hash(photo) !== row.evidenceHash
        || !template.fields?.some(field => field.code === photo.fieldCode && field.type === "photo")
        || inspection?.results?.[photo.fieldCode] !== ref.fileAssetId) continue;
      let source = media.get(row.id);
      if (!source) { source = await readExchangeInspectionMedia(row, scope.orderId, tx); media.set(row.id, source); }
      if (source.state !== "completed" || !source.completion || source.id !== photo.sourceId || source.fileAssetId !== ref.fileAssetId
        || source.operationKey !== photo.operationKey || source.side !== photo.side || source.fieldCode !== photo.fieldCode
        || source.templateId !== photo.templateId || source.templateVersion !== photo.templateVersion
        || source.expectedOrderUpdatedAt !== preparation.expectedOrderUpdatedAt || hash(source.exchange) !== hash(preparation.exchange)
        || source.completion.contentHash !== photo.contentHash || hash(source.completion) !== photo.completionHash) continue;
      result.set(row.materialId, { sourceId: source.id, contentHash: photo.contentHash, uploadedAt: source.completion.completedAt,
        version: hash([row.executionHash, row.preparation.payloadHash, row.evidenceHash, row.bindingHash, row.completionHash]) });
    } catch (error) {
      if (!(error instanceof ConflictException)) throw error;
    }
  }
  return result;
}
