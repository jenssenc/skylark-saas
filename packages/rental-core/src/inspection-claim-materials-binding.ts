/** 补件使用原领取/归还上传会话。专用批号沿原附件持久化，禁止从通用台账签发地址或删除。 */
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import type { ClaimOrigin } from "./inspection-claims";

export function inspectionClaimUploadBatchId(scope: { tenantId: string; workspaceId: string; orderId: string },
  caseId: string, source: ClaimOrigin, stage: "pickup" | "return", locationId: string) {
  return "claim_material_" + requestFingerprint([scope.tenantId, scope.workspaceId, scope.orderId, caseId, source, stage, locationId]);
}

export function isInspectionClaimUpload(file: { businessType: string; uploadScene: string; metadata?: unknown } | null) {
  if (file?.businessType !== "rental_order" || !["pickup-evidence", "return-evidence"].includes(file.uploadScene)) return false;
  const meta = file.metadata;
  return !!meta && typeof meta === "object" && "handoverBatchId" in meta && typeof meta.handoverBatchId === "string"
    && /^claim_material_[a-f0-9]{64}$/u.test(meta.handoverBatchId);
}
