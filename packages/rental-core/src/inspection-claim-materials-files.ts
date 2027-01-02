/** 将原检查逐项引用和后续原号绑定还原到同一份冻结文件。只在内存中持有实际文件身份。 */
import { ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { frozenFileContentHash } from "@rental-os/platform-contracts/file-content-binding";
import { MAX_FILE_BYTES } from "@rental-os/platform-server/files";
import type { RentalApplication } from "./application";
import { assetProfileId } from "./asset-operating-profile";
import type { ClaimOrigin, InspectionClaimItem } from "./inspection-claims";
import { CLAIM_MATERIAL_MEDIA, type InspectionClaimMaterial, type InspectionClaimMaterialsView } from "./inspection-claim-materials";
import { inspectionClaimUploadBatchId, isInspectionClaimUpload } from "./inspection-claim-materials-binding";
import { inspectionStorage } from "./inspection-claim-materials-upload";
import { claimExchangeEvidence, type ClaimExchangeEvidence } from "./inspection-claim-materials-exchange";
import { RENTAL_EXCHANGE_INSPECTION_MEDIA_SCENE } from "./exchange-inspection-preparation";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { inconsistent, materialId, originKey, type ClaimMaterialScope, type MaterialBinding, type MaterialUpdate } from "./postgres-inspection-claim-materials";

type Tx = Prisma.TransactionClient;
type FileAccess = RentalApplication["integrations"]["fileAccess"];
type Integrations = RentalApplication["integrations"]["integrations"];
type Source = InspectionClaimMaterialsView["sources"][number];
type Reference = { source: Source; fileAssetId: string; supplement: boolean; batchIds: string[]; historicalOnly?: boolean };
type File = Prisma.FileAssetGetPayload<{ select: typeof selection }>;
const selection = { tenantId: true, id: true, businessModule: true, businessType: true, businessId: true, uploadScene: true,
  mimeType: true, sizeBytes: true, status: true, metadata: true, checksum: true, uploadedBy: true,
  storageProvider: true, storageKey: true, uploadSession: { select: { id: true, tenantId: true, fileAssetId: true,
    provider: true, storageKey: true, status: true, completedAt: true } } } as const;
export const unavailable = () => new NotFoundException("原案件或检查材料不在当前可读范围");

export function materialSource(scope: ClaimMaterialScope, caseId: string,
  item: Pick<InspectionClaimItem, "inspectionId" | "exceptionIndex" | "stage" | "locationId">): Source {
  const { inspectionId, exceptionIndex, stage, locationId } = item;
  const source = { inspectionId, exceptionIndex };
  return { source, stage, locationId, uploadBatchId: inspectionClaimUploadBatchId(scope, caseId, source, stage, locationId) };
}

/** 按已归案的检查序号取原图，限定检查表中数组型影像项，不读取签字字段、调查说明或整份检查正文。 */
async function inspectionReferences(tx: Tx, scope: ClaimMaterialScope, caseId: string, sources: Source[]) {
  type Row = { inspectionId: string; exceptionIndex: number; stage: string; refs: unknown; images: unknown; batchIds: string[] };
  const rows = await tx.$queryRaw<Row[]>(sql`
    SELECT e."inspectionId",e."exceptionIndex",i.stage,
      CASE WHEN jsonb_typeof(ex.item->'evidenceAttachments')='array' AND ex.item->'evidenceAttachments'<>'[]'::jsonb
        THEN ex.item->'evidenceAttachments'
        WHEN jsonb_array_length(i.exceptions)=1 AND jsonb_typeof(i.attachments)='array' THEN i.attachments
        ELSE '[]'::jsonb END AS refs,
      CASE WHEN jsonb_array_length(i.exceptions)=1 AND jsonb_typeof(i.results)='object' THEN
        (SELECT coalesce(jsonb_agg(image.value ORDER BY field.key,image.ordinality),'[]'::jsonb) FROM jsonb_each(i.results) field
          CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(field.value)='array' THEN field.value END) WITH ORDINALITY image
          WHERE field.key<>'__r1InspectionMeta' AND jsonb_typeof(image.value)='string')
        ELSE '[]'::jsonb END AS images,
      ARRAY(SELECT r."idempotencyKey" FROM rental_order_idempotency_records r WHERE r."tenantId"=e."tenantId"
        AND r."workspaceId"=e."workspaceId" AND r."orderId"=e."orderId" AND r.action='order.inspection'
        AND r.status='succeeded' AND r.response#>>'{inspection,id}'=i.id
        UNION SELECT d."returnBatchKey" FROM rental_stock_dispositions d WHERE d."tenantId"=e."tenantId"
          AND d."workspaceId"=e."workspaceId" AND d."orderId"=e."orderId" AND d."inspectionId"=i.id
        UNION SELECT c."idempotencyKey" FROM rental_order_changes c WHERE c."tenantId"=e."tenantId"
          AND c."workspaceId"=e."workspaceId" AND c."orderId"=e."orderId"
          AND c.id=i.results#>>'{__r1InspectionMeta,exchangeId}'
          AND c.type='post_pickup_exchange' AND c.status='applied') AS "batchIds"
    FROM rental_inspection_claim_events e JOIN rental_inspection_records i ON i."tenantId"=e."tenantId"
      AND i."workspaceId"=e."workspaceId" AND i."orderId"=e."orderId" AND i.id=e."inspectionId"
    CROSS JOIN LATERAL (SELECT i.exceptions->e."exceptionIndex" AS item) ex
    WHERE e."tenantId"=${scope.tenantId} AND e."workspaceId"=${scope.workspaceId} AND e."orderId"=${scope.orderId}
      AND e."caseId"=${caseId} AND e.action IN ('register','link') AND jsonb_typeof(ex.item)='object'
    ORDER BY e.revision`);
  const byId = new Map(sources.map(source => [originKey(source.source), source]));
  const references = new Map<string, Reference>();
  for (const row of rows) {
    const source = byId.get(originKey(row));
    if (!source) continue;
    if (source.stage !== row.stage || !Array.isArray(row.refs) || !Array.isArray(row.images)) throw inconsistent();
    byId.delete(originKey(row));
    for (const value of [...row.refs, ...row.images]) {
      if (typeof value !== "string" || !value.trim()) continue;
      const fileAssetId = value.trim();
      references.set(materialId(caseId, source.source, fileAssetId), { source, fileAssetId, supplement: false, batchIds: row.batchIds });
    }
  }
  if (byId.size) throw inconsistent();
  return references;
}

function frozen(file: File | undefined, ref: Reference, scope: ClaimMaterialScope, caseId: string, exchange?: ClaimExchangeEvidence) {
  if (!file) return;
  const { tenantId, workspaceId, orderId } = scope, { source, stage, locationId, uploadBatchId } = ref.source;
  const metadata = file.metadata, session = file.uploadSession;
  if (file.tenantId !== tenantId || file.businessModule !== "rental-core" || file.businessType !== "rental_order"
    || file.businessId !== orderId || file.uploadScene !== (exchange ? RENTAL_EXCHANGE_INSPECTION_MEDIA_SCENE : stage + "-evidence") || !file.uploadedBy
    || !metadata || typeof metadata !== "object" || Array.isArray(metadata) || metadata.workspaceId !== workspaceId
    || metadata.uploadedByUserId != null && metadata.uploadedByUserId !== file.uploadedBy
    || metadata.handoverStage != null && metadata.handoverStage !== stage
    || metadata.handoverLocationId != null && metadata.handoverLocationId !== locationId) return;
  if (ref.supplement) {
    if (exchange || metadata.handoverBatchId !== uploadBatchId || metadata.handoverStage !== stage || metadata.handoverLocationId !== locationId) return;
  } else if (isInspectionClaimUpload(file) || metadata.handoverBatchId != null && !ref.batchIds.includes(String(metadata.handoverBatchId))) return;
  const mediaType = CLAIM_MATERIAL_MEDIA.find(type => type === file.mimeType);
  const contentHash = frozenFileContentHash(file);
  if (!mediaType || !contentHash || exchange && exchange.contentHash !== contentHash
    || file.status !== "active" || file.storageProvider !== "s3_compatible" && !exchange
    || !session || session.status !== "completed" || session.fileAssetId !== file.id || session.tenantId !== tenantId
    || session.provider !== file.storageProvider || session.storageKey !== file.storageKey || !session.completedAt
    || file.sizeBytes < 1 || file.sizeBytes > MAX_FILE_BYTES) return;
  const uploadedAt = session.completedAt.toISOString();
  if (exchange && exchange.uploadedAt !== uploadedAt) return;
  const facts = [tenantId, workspaceId, orderId, caseId, source, stage, locationId, ref.supplement, file.id,
    file.storageProvider, file.storageKey, file.uploadedBy, mediaType, file.sizeBytes, contentHash, session.id, uploadedAt,
    metadata.storageLocationHash, metadata.handoverBatchId];
  const version = hash(exchange ? [...facts, exchange.version] : facts);
  const proof: MaterialBinding = { materialId: materialId(caseId, source, file.id), source, stage, locationId,
    fileAssetId: file.id, fileVersion: version, contentHash };
  return { proof, uploadedAt, uploadedBy: file.uploadedBy, mediaType, sizeBytes: file.sizeBytes, exchangeSourceId: exchange?.sourceId };
}
export type ClaimFile = NonNullable<ReturnType<typeof frozen>>;

export async function uploadedMaterial(tx: Tx, integrations: Integrations, access: FileAccess, scope: ClaimMaterialScope, caseId: string,
  source: Source, fileAssetId: string, actor: string) {
  const file = await tx.fileAsset.findFirst({ where: { tenantId: scope.tenantId, id: fileAssetId, uploadedBy: actor }, select: selection });
  const current = frozen(file ?? undefined, { source, fileAssetId, supplement: true, batchIds: [] }, scope, caseId);
  if (!file || !current) throw unavailable();
  await access.assertClaimInspectionRead(scope.tenantId, file, source, tx);
  const storage = await inspectionStorage(integrations, scope.tenantId);
  if (!storage || !frozenFileContentHash(file, storage))
    throw new ServiceUnavailableException("原件读取要求已核验的 HTTPS 存储与同一冻结位置，当前不能追加材料");
  return current;
}

export interface MaterialEntry {
  item: InspectionClaimMaterial; file?: ClaimFile; latest?: MaterialUpdate;
}

/** 客户只传入已向其披露的来源。运营读取每个阶段再经原文件 ACL 复验。 */
export async function loadMaterialFiles(tx: Tx, integrations: Integrations, scope: ClaimMaterialScope, caseId: string, sources: Source[],
  updates: Map<string, MaterialUpdate[]>, recipient: string | null, access?: FileAccess,
  defaultStorage?: Awaited<ReturnType<typeof inspectionStorage>>) {
  const refs = await inspectionReferences(tx, scope, caseId, sources);
  const byOrigin = new Map(sources.map(source => [originKey(source.source), source]));
  for (const [id, history] of updates) {
    const first = history[0];
    if (first.caseId !== caseId) continue;
    const source = byOrigin.get(originKey(first.binding.source));
    if (!source) continue;
    if (first.command.action === "attach") {
      if (refs.has(id)) throw inconsistent();
      refs.set(id, { source, fileAssetId: first.binding.fileAssetId, supplement: true, batchIds: [] });
    } else if (!refs.has(id)) {
      // 原引用移除后仍保留已核披露记录供撤回，不能从这笔历史重新开放原图。
      refs.set(id, { source, fileAssetId: first.binding.fileAssetId, supplement: false, batchIds: [], historicalOnly: true });
    }
  }
  const ids = new Set<string>();
  for (const [id, ref] of refs) {
    if (!access && (!recipient || updates.get(id)?.at(-1)?.recipient !== recipient)) { refs.delete(id); continue; }
    if (assetProfileId.safeParse(ref.fileAssetId).success) ids.add(ref.fileAssetId);
  }
  const files = ids.size ? await tx.fileAsset.findMany({ where: { tenantId: scope.tenantId, businessId: scope.orderId,
    businessType: "rental_order", id: { in: [...ids] } }, select: selection }) : [];
  const actual = new Map(files.map(file => [file.id, file]));
  const storage = defaultStorage ?? (files.some(file => file.storageProvider === "s3_compatible" && file.uploadScene !== "handover-signature")
    ? await inspectionStorage(integrations, scope.tenantId) : undefined);
  const exchanges = await claimExchangeEvidence(tx, scope, [...refs].filter(([, ref]) => !ref.supplement && !ref.historicalOnly
    && actual.get(ref.fileAssetId)?.uploadScene === RENTAL_EXCHANGE_INSPECTION_MEDIA_SCENE)
    .map(([materialId, ref]) => ({ materialId, fileAssetId: ref.fileAssetId, source: ref.source })));
  const entries = new Map<string, MaterialEntry>();
  for (const [materialId, ref] of refs) {
    const history = updates.get(materialId) ?? [], latest = history.at(-1);
    const original = actual.get(ref.fileAssetId);
    // 原员工检查会把现场签字一同放进 attachments。签字不能随异常照片披露。
    if (original?.uploadScene === "handover-signature" && !latest) continue;
    const candidate = ref.historicalOnly ? undefined : frozen(original, ref, scope, caseId, exchanges.get(materialId));
    const file = candidate && (!latest || hash(latest.binding) === hash(candidate.proof))
      && (candidate.exchangeSourceId || storage && original && frozenFileContentHash(original, storage) === candidate.proof.contentHash)
      ? candidate : undefined;
    if (file && access && original) await access.assertClaimInspectionRead(scope.tenantId, original, ref.source, tx);
    const initial = history[0]?.command;
    const attachment = initial?.action === "attach" ? initial : null;
    const item: InspectionClaimMaterial = { materialId, source: ref.source.source, kind: ref.supplement ? "supplement" : "original",
      providedBy: attachment?.providedBy ?? null, retentionBasis: attachment?.retentionBasis ?? null,
      occurredAt: attachment?.occurredAt ?? null, uploadedAt: file?.uploadedAt ?? null, available: !!file,
      mediaType: file?.mediaType ?? null, sizeBytes: file?.sizeBytes ?? null, contentHash: file?.proof.contentHash ?? null,
      visibility: latest?.recipient ? "order_customer" : "internal",
      history: history.map(({ command, revision, recordedAt }) => ({ action: command.action, reason: command.reason, revision, recordedAt })) };
    entries.set(materialId, { item, file, latest });
  }
  return entries;
}

/** 读取端只接受原存储参加者核过的冻结字节。其 owner 是原上传者绑定，访问人另由调用方在读取前后核验。 */
export async function readMaterialBytes(files: RentalApplication["integrations"]["files"], scope: ClaimMaterialScope,
  resolve: () => Promise<MaterialEntry | undefined>) {
  const before = await resolve();
  if (!before?.file) throw unavailable();
  const { file } = before;
  const owner = { workspaceId: scope.workspaceId, actorUserId: file.uploadedBy, businessType: "rental_order", businessId: scope.orderId };
  const result = file.exchangeSourceId
    ? await files.readFrozenExchangeInspectionEvidence(scope.tenantId, file.proof.fileAssetId, { ...owner,
      uploadScene: RENTAL_EXCHANGE_INSPECTION_MEDIA_SCENE, exchangeInspectionSourceId: file.exchangeSourceId }, file.proof.contentHash)
    : await files.readInspectionBytes(scope.tenantId, file.proof.fileAssetId, { ...owner, uploadScene: file.proof.stage + "-evidence" },
      file.sizeBytes, AbortSignal.timeout(10000));
  const mediaType = "mimeType" in result ? result.mimeType : result.mediaType;
  if (mediaType !== file.mediaType || result.sizeBytes !== file.sizeBytes || !Buffer.isBuffer(result.bytes)
    || result.bytes.length !== file.sizeBytes || result.contentHash !== file.proof.contentHash)
    throw new ServiceUnavailableException("原检查材料的内容或摘要不可核对");
  const after = await resolve();
  if (!after?.file || hash(after.file) !== hash(file) || before.latest?.revision !== after.latest?.revision
    || before.latest?.recipient !== after.latest?.recipient) throw new ForbiddenException("原文件或查看授权已变化");
  return { bytes: result.bytes, mediaType: file.mediaType };
}
