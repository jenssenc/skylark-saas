/** 受控原图使用宿主带当前身份的字节读取。补件先走原员工上传和原键观察，再将其文件号关联案件。 */
import type { ClientInspectionClaimMaterials, InspectionClaimMaterialCommand, InspectionClaimMaterialReceipt,
  InspectionClaimMaterialsView } from "../src/inspection-claim-materials";
import type { RentalStaffClientPorts } from "./staff/ports";
import type { RentalMiniProgramClientPorts } from "./miniprogram/ports";

export type ClaimMaterialReader = (path: string, options: { replayAfterRefresh: false }) => Promise<ArrayBuffer>;
const segment = encodeURIComponent;
const clientBase = (orderId: string) => "/orders/" + segment(orderId) + "/claim-materials";
const staffBase = (orderId: string, caseId: string) => "/rental/v1/inspection-claims/" + segment(orderId)
  + "/cases/" + segment(caseId) + "/materials";
const content = (base: string, materialId: string) => base + "/" + segment(materialId) + "/content";

export function createRentalStaffClaimMaterialsApi({ request, readBytes }: RentalStaffClientPorts & { readBytes: ClaimMaterialReader }) {
  return {
    detail: (orderId: string, caseId: string) => request<InspectionClaimMaterialsView>(staffBase(orderId, caseId), { replayAfterRefresh: false }),
    content: (orderId: string, caseId: string, materialId: string) => readBytes(content(staffBase(orderId, caseId), materialId), { replayAfterRefresh: false }),
    uploadBinding: (orderId: string, entry: InspectionClaimMaterialsView["sources"][number]) => ({
      businessId: orderId, businessType: "rental_order" as const,
      uploadScene: entry.stage === "pickup" ? "pickup-evidence" as const : "return-evidence" as const,
      metadata: { handoverStage: entry.stage, handoverBatchId: entry.uploadBatchId }
    }),
    record: (orderId: string, caseId: string, data: InspectionClaimMaterialCommand) =>
      request<InspectionClaimMaterialReceipt>(staffBase(orderId, caseId) + "/commands", {
        method: "POST", data, idempotencyKey: data.operationId, replayAfterRefresh: false }),
    original: (orderId: string, caseId: string, operationId: string) =>
      request<InspectionClaimMaterialReceipt>(staffBase(orderId, caseId) + "/operations/" + segment(operationId), { replayAfterRefresh: false })
  };
}

function personal(list: (path: string) => Promise<ClientInspectionClaimMaterials>, readBytes: ClaimMaterialReader) {
  return {
    list: (orderId: string) => list(clientBase(orderId)),
    content: (orderId: string, materialId: string) => readBytes(content(clientBase(orderId), materialId), { replayAfterRefresh: false })
  };
}

export function createRentalMiniProgramClaimMaterialsApi({ request, readBytes }: RentalMiniProgramClientPorts & { readBytes: ClaimMaterialReader }) {
  return personal(path => request<ClientInspectionClaimMaterials>(path, { replayAfterRefresh: false }), readBytes);
}

export function createRentalWebsiteClaimMaterialsClient(authedJson: <T>(path: string, init?: RequestInit) => Promise<T>, readBytes: ClaimMaterialReader) {
  return personal(path => authedJson<ClientInspectionClaimMaterials>(path, { cache: "no-store" }), readBytes);
}
