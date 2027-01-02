/** 原检查及补件只引用已冻结的原订单文件。本人披露逐件确认，材料操作不裁费、不发送。 */
import { z } from "zod";
import { assetProfileId } from "./asset-operating-profile";
import { claimOperationId, claimOrigin, type ClaimOrigin } from "./inspection-claims";

export const CLAIM_DISCLOSE = "rental-core:claim:disclose";
export const CLAIM_MATERIAL_ACTIONS = ["attach", "disclose", "withdraw"] as const;
export const CLAIM_MATERIAL_PROVIDERS = ["customer", "employee", "third_party"] as const;
export const CLAIM_MATERIAL_MEDIA = ["image/jpeg", "image/png"] as const;
export const claimMaterialHash = z.string().regex(/^[a-f0-9]{64}$/u);
const reason = z.string().trim().min(1).max(1000);
const common = z.object({ operationId: claimOperationId, sourceVersion: claimMaterialHash,
  expectedRevision: z.number().int().min(1).max(2147483646), reason, confirmed: z.literal(true) });
export const inspectionClaimMaterialCommand = z.discriminatedUnion("action", [
  common.extend({ action: z.literal("attach"), source: claimOrigin, fileAssetId: assetProfileId,
    providedBy: z.enum(CLAIM_MATERIAL_PROVIDERS), occurredAt: z.string().datetime({ offset: true }).nullable(),
    retentionBasis: reason }).strict(),
  common.extend({ action: z.literal("disclose"), materialId: claimMaterialHash, recipient: z.literal("order_customer"),
    contentHash: claimMaterialHash }).strict(),
  common.extend({ action: z.literal("withdraw"), materialId: claimMaterialHash }).strict()
]);
export type InspectionClaimMaterialCommand = z.infer<typeof inspectionClaimMaterialCommand>;
export type ClaimMaterialAction = InspectionClaimMaterialCommand["action"];
export type ClaimMaterialMedia = typeof CLAIM_MATERIAL_MEDIA[number];

export interface InspectionClaimMaterial {
  materialId: string; source: ClaimOrigin; kind: "original" | "supplement";
  providedBy: typeof CLAIM_MATERIAL_PROVIDERS[number] | null;
  occurredAt: string | null; uploadedAt: string | null; retentionBasis: string | null;
  /** 原件缺失、格式不支持或冻结依据不符时仅保留缺口，不能签发读取地址。 */
  available: boolean; mediaType: ClaimMaterialMedia | null; sizeBytes: number | null; contentHash: string | null;
  /** 当前原披露决定。文件可读性另看 available，失效后仍可按原决定停止披露。 */
  visibility: "internal" | "order_customer";
  history: { action: ClaimMaterialAction; revision: number; recordedAt: string; reason: string }[];
}

export interface InspectionClaimMaterialsView {
  orderId: string; caseId: string; revision: number; sourceVersion: string;
  canAttach: boolean; canDisclose: boolean;
  /** 仅表示当前可办理的案件缺少可读的默认补件存储。旧件的披露和撤回独立核验。 */
  attachmentStorageUnavailable?: boolean;
  /** 补件沿员工原阶段上传和原号观察，批次只用于绑定本案原异常。 */
  sources: { source: ClaimOrigin; stage: "pickup" | "return"; locationId: string; uploadBatchId: string }[];
  materials: InspectionClaimMaterial[];
}

export type InspectionClaimMaterialReceipt = { status: "unknown" } | {
  orderId: string; caseId: string; operationId: string; action: ClaimMaterialAction;
} & ({ status: "committed"; revision: number; recordedAt: string; materialId: string }
  | { status: "rejected"; expectedRevision: number; message: string });

/** 只给当前本人一个已披露项目的引用，不包含内部编号、上传者、说明、文件名和存储位置。 */
export interface ClientInspectionClaimMaterials {
  orderId: string;
  materials: { materialId: string; source: ClaimOrigin; disclosedAt: string; uploadedAt: string;
    mediaType: ClaimMaterialMedia; sizeBytes: number }[];
}
