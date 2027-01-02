/** 原订单的普通争议。登记不改原责任、费用和客户回应。丢失结果只按本人原号查回。 */
import type { InspectionClaimFundsView, InspectionClaimInput, InspectionClaimReceipt, InspectionClaimsView } from "../../src/inspection-claims";
import type { RentalStaffClientPorts } from "./ports";
import type { InspectionClaimFundAllocationView, InspectionClaimFundLink, InspectionClaimFundOriginal } from "../../src/inspection-claim-fund-links";

function base(orderId: string) {
  return "/rental/v1/inspection-claims/" + encodeURIComponent(orderId);
}

export function createRentalStaffClaimsApi({ request }: RentalStaffClientPorts) {
  return {
    detail: (orderId: string) => request<InspectionClaimsView>(base(orderId), { replayAfterRefresh: false }),
    funds: (orderId: string, caseId: string) => request<InspectionClaimFundsView>(
      base(orderId) + "/cases/" + encodeURIComponent(caseId) + "/funds", { replayAfterRefresh: false }),
    fundLinks: (orderId: string, caseId: string) => request<InspectionClaimFundAllocationView>(
      base(orderId) + "/cases/" + encodeURIComponent(caseId) + "/fund-links", { replayAfterRefresh: false }),
    /** 分款追加原关联版本。结果未知时使用 fundLinkOriginal 核同一原号。 */
    linkFunds: (orderId: string, caseId: string, data: InspectionClaimFundLink) => request<InspectionClaimFundOriginal>(
      base(orderId) + "/cases/" + encodeURIComponent(caseId) + "/fund-links",
      { method: "POST", data, idempotencyKey: data.operationId, replayAfterRefresh: false }),
    fundLinkOriginal: (orderId: string, caseId: string, operationId: string) => request<InspectionClaimFundOriginal>(
      base(orderId) + "/cases/" + encodeURIComponent(caseId) + "/fund-links/operations/" + encodeURIComponent(operationId),
      { replayAfterRefresh: false }),
    record: (orderId: string, data: InspectionClaimInput) => request<InspectionClaimReceipt>(base(orderId) + "/commands", {
      method: "POST", data, idempotencyKey: data.command.operationId, replayAfterRefresh: false
    }),
    original: (orderId: string, operationId: string) => request<InspectionClaimReceipt>(
      base(orderId) + "/operations/" + encodeURIComponent(operationId), { replayAfterRefresh: false })
  };
}
