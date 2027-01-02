/** 保险查询沿原订单会话。原提交结果未知只查同一操作号或同一 Provider 申请，身份刷新后保留原请求。 */
import type { InsuranceCatalog, InsuranceOperationReceipt, InsurancePrepare, InsuranceSubmit,
  RentalInsuranceList, RentalInsuranceView } from "../src/rental-insurance";
import type { RentalStaffClientPorts } from "./staff/ports";

export function createRentalStaffInsuranceApi({ request }: RentalStaffClientPorts) {
  const segment = encodeURIComponent;
  const base = (orderId: string) => "/rental/v1/orders/" + segment(orderId) + "/insurance";
  const detail = (orderId: string, insuranceId: string) => base(orderId) + "/" + segment(insuranceId);
  const write = (orderId: string, insuranceId: string, action: "prepare" | "submit", data: InsurancePrepare | InsuranceSubmit) =>
    request<InsuranceOperationReceipt>(detail(orderId, insuranceId) + "/" + action,
      { method: "POST", data, idempotencyKey: data.operationId, replayAfterRefresh: false });
  return {
    catalog: (orderId: string) => request<InsuranceCatalog>(base(orderId) + "/catalog", { replayAfterRefresh: false }),
    list: (orderId: string, after?: string) => request<RentalInsuranceList>(base(orderId) + (after ? "?after=" + segment(after) : ""), { replayAfterRefresh: false }),
    detail: (orderId: string, insuranceId: string) => request<RentalInsuranceView>(detail(orderId, insuranceId), { replayAfterRefresh: false }),
    prepare: (orderId: string, insuranceId: string, data: InsurancePrepare) => write(orderId, insuranceId, "prepare", data),
    submit: (orderId: string, insuranceId: string, data: InsuranceSubmit) => write(orderId, insuranceId, "submit", data),
    original: (orderId: string, insuranceId: string, operationId: string) => request<InsuranceOperationReceipt>(
      detail(orderId, insuranceId) + "/operations/" + segment(operationId), { replayAfterRefresh: false }),
    queryQuote: (orderId: string, insuranceId: string, operationId: string) => request<InsuranceOperationReceipt>(
      detail(orderId, insuranceId) + "/quotes/" + segment(operationId) + "/query", { method: "POST", replayAfterRefresh: false }),
    query: (orderId: string, insuranceId: string, requestId: string) => request<RentalInsuranceView>(
      detail(orderId, insuranceId) + "/requests/" + segment(requestId) + "/query", { method: "POST", replayAfterRefresh: false })
  };
}
