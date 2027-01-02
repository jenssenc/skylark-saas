/** 已获权案件对接原保单。报案和逐笔核款使用独立原号，查询只读取同一申请。 */
import type { ClaimChargeReduction, ClaimReductionOriginal, ClaimFundLink, ClaimPaymentCheck, ClaimSubmission, InsuranceClaimDetail,
  InsuranceClaimFundLinks, InsuranceClaimFundOriginal, InsuranceClaimOriginal } from "../src/insurance-claim";
import type { RentalStaffClientPorts } from "./staff/ports";
export type { ClaimChargeReduction, ClaimReductionOriginal, ClaimReductionReview,
  ClaimFundReference, ClaimFundLink, InsuranceClaimFundLinks, InsuranceClaimFundAllocation,
  InsuranceClaimFundReceipt, InsuranceClaimFundOriginal,
  InsuranceClaimFundLine, InsuranceClaimLossFunds, InsuranceClaimCustomerFunds, InsuranceClaimFundSources, InsuranceClaimPartnerLine,
  InsuranceClaimPartnerReference, InsuranceClaimPartnerSources } from "../src/insurance-claim";

export function createRentalStaffInsuranceClaimsApi({ request }: RentalStaffClientPorts) {
  const segment = encodeURIComponent;
  const root = (orderId: string, caseId: string, insuranceId: string) =>
    "/rental/v1/orders/" + segment(orderId) + "/insurance/" + segment(insuranceId) + "/claims/" + segment(caseId);
  function commit(url: string, data: ClaimSubmission | ClaimPaymentCheck) {
    return request<InsuranceClaimOriginal>(url, { method: "POST", data, replayAfterRefresh: false, idempotencyKey: data.operationId });
  }
  return {
    detail: (orderId: string, caseId: string, insuranceId: string) =>
      request<InsuranceClaimDetail>(root(orderId, caseId, insuranceId), { replayAfterRefresh: false }),
    /** 同一详情的独立获权勾稽。旧服务或缺少财务核款权时返回 null。 */
    fundSources: (orderId: string, caseId: string, insuranceId: string) =>
      request<InsuranceClaimDetail>(root(orderId, caseId, insuranceId), { replayAfterRefresh: false })
        .then(view => view.reconciliation?.sources ?? null),
    /** 原损失逐项读取，未授权或旧服务保留 null，原收款不能由客户端补成分款。 */
    lossFunds: (orderId: string, caseId: string, insuranceId: string) =>
      request<InsuranceClaimDetail>(root(orderId, caseId, insuranceId), { replayAfterRefresh: false })
        .then(view => view.reconciliation?.sources?.losses ?? null),
    fundLinks: (orderId: string, caseId: string, insuranceId: string) =>
      request<InsuranceClaimFundLinks>(root(orderId, caseId, insuranceId) + "/fund-links", { replayAfterRefresh: false }),
    /** 只登记原款关联，未知结果只核 fundLinkOriginal，同一原号携带原确认内容。 */
    linkFunds: (orderId: string, caseId: string, insuranceId: string, data: ClaimFundLink) =>
      request<InsuranceClaimFundOriginal>(root(orderId, caseId, insuranceId) + "/fund-links",
        { method: "POST", data, replayAfterRefresh: false, idempotencyKey: data.operationId }),
    fundLinkOriginal: (orderId: string, caseId: string, insuranceId: string, operationId: string) =>
      request<InsuranceClaimFundOriginal>(root(orderId, caseId, insuranceId) + "/fund-links/operations/" + segment(operationId),
        { replayAfterRefresh: false }),
    /** 实赔后按合同调整应付。结果不明只查原号，退款仍由原资金入口办理。 */
    reduceCharge: (orderId: string, caseId: string, insuranceId: string, data: ClaimChargeReduction) =>
      request<ClaimReductionOriginal>(root(orderId, caseId, insuranceId) + "/charge-reductions",
        { method: "POST", data, replayAfterRefresh: false, idempotencyKey: data.operationId }),
    reductionOriginal: (orderId: string, caseId: string, insuranceId: string, operationId: string) =>
      request<ClaimReductionOriginal>(root(orderId, caseId, insuranceId) + "/charge-reductions/operations/" + segment(operationId),
        { replayAfterRefresh: false }),
    submit: (orderId: string, caseId: string, insuranceId: string, data: ClaimSubmission) =>
      commit(root(orderId, caseId, insuranceId) + "/submit", data),
    verifyPayment: (orderId: string, caseId: string, insuranceId: string, data: ClaimPaymentCheck) =>
      commit(root(orderId, caseId, insuranceId) + "/verify-payment", data),
    original: (orderId: string, caseId: string, insuranceId: string, operationId: string) =>
      request<InsuranceClaimOriginal>(root(orderId, caseId, insuranceId) + "/operations/" + segment(operationId), { replayAfterRefresh: false }),
    query: (orderId: string, caseId: string, insuranceId: string, requestId: string) =>
      request<InsuranceClaimDetail>(root(orderId, caseId, insuranceId) + "/requests/" + segment(requestId) + "/query",
        { method: "POST", replayAfterRefresh: false })
  };
}
