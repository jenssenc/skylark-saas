/** 客户确认沿原报价建单。无响应或冲突时只以 original 查询已保存的操作号，绝不刷新后自动重投。
 * rejected 是原号已核定的拒绝，核动作、协议和提交版本后才能结束本次待核；unknown 不能按拒绝处理。 */
import type { RentalCycleAgreement, RentalCycleAllocateInput, RentalCycleConfirmInput, RentalCycleDraftInput, RentalCycleIssueInput,
  RentalCycleListQuery, RentalCycleOriginal, RentalCyclePage, RentalCyclePlan, RentalCycleReceipt,
  RentalCycleTerms, RentalCycleWithdrawInput, RentalCycleRenewalQuery, RentalCycleRenewalInput, RentalCycleRenewalPreview } from "../src/recurring-rental";
import type { RentalMiniProgramClientPorts } from "./miniprogram/ports";
import type { RentalStaffClientPorts } from "./staff/ports";
import type { RentalEnterpriseCycleBillPage, RentalEnterpriseCycleBillQuery } from "../src/recurring-rental";
import type { RentalCycleRescheduleQuery, RentalCycleReschedulePreview, RentalCycleReschedulePrepareInput, RentalCycleRescheduleInput } from "../src/recurring-rental";
import type { RentalCycleBillPage, RentalCycleBillQuery, RentalStaffCycleBillQuery, RentalCycleContactInput, RentalCycleCorrectInput } from "../src/recurring-rental";
import type { RentalCycleTerminationNoticeInput, RentalCycleTerminationWithdrawInput,
  RentalCycleTerminationRecordInput, RentalCycleTerminationQuery, RentalCycleTerminationReview } from "../src/recurring-rental";

type Call = <T>(path: string, body?: object, operationId?: string) => Promise<T>;
/** 只接受绑定原操作和原协议的明确裁定。旧版未知结果不能解除本地待核。 */
export function matchesCycleRefusal(result: RentalCycleOriginal, reference: {
  operationId: string; agreementId: string; revision: number; planHash: string;
} & ({ action: "confirm" } | { action: "contact"; billId: string }
  | {action:"reschedule_prepare"; orderId:string; quoteId:string; sourceHash:string}
  | {action:"reschedule"; orderId:string; proposalId:string; sourceHash:string}
  | {action:"termination_notice";orderId:string}
  | {action:"termination_withdraw";orderId:string;noticeRevision:number}
  | {action:"termination_record";orderId:string;noticeRevision:number;sourceHash:string})) {
  if (result.state !== "rejected" || result.retryable !== false || result.operationId !== reference.operationId
    || result.agreementId !== reference.agreementId || result.planHash !== reference.planHash || result.revision !== reference.revision
    || !Number.isSafeInteger(result.observedRevision) || result.observedRevision < reference.revision
    || !Number.isFinite(Date.parse(result.occurredAt))) return false;
  if (reference.action === "confirm") return result.action === "confirm"
    && (result.reason === "supply_not_approved" || result.reason === "qualification_not_approved")
    && result.observedRevision === reference.revision;
  if (reference.action==="termination_notice" || reference.action==="termination_withdraw" || reference.action==="termination_record") {
    if (result.action!==reference.action || result.orderId!==reference.orderId
      || !(result.reason==="revision_changed" ? result.observedRevision>reference.revision
        : result.reason==="recheck_failed" && result.observedRevision===reference.revision)) return false;
    if (reference.action==="termination_notice") return true;
    if (result.action==="termination_notice" || result.noticeRevision!==reference.noticeRevision
      || !Number.isSafeInteger(reference.noticeRevision) || reference.noticeRevision<3) return false;
    return reference.action==="termination_withdraw" || result.action==="termination_record"
      && result.sourceHash===reference.sourceHash && /^[a-f0-9]{64}$/.test(reference.sourceHash);
  }
  if (reference.action === "reschedule_prepare" || reference.action === "reschedule") {
    if (result.action !== reference.action || result.orderId !== reference.orderId || result.sourceHash !== reference.sourceHash
      || !/^[a-f0-9]{64}$/.test(reference.sourceHash) || !(result.reason === "revision_changed" ? result.observedRevision > reference.revision
        : result.reason === "recheck_failed" && result.observedRevision === reference.revision)) return false;
    return reference.action === "reschedule_prepare" ? result.action === "reschedule_prepare" && result.quoteId === reference.quoteId
      : result.action === "reschedule" && result.proposalId === reference.proposalId;
  }
  return result.action === "contact" && result.billId === reference.billId
    && (result.reason === "revision_changed" ? result.observedRevision > reference.revision
      : result.observedRevision === reference.revision && (result.reason === "bill_settled" || result.reason === "already_contacted"));
}
function common(call: Call) {
  return {
    list: (query: RentalCycleListQuery = {}) => call<RentalCyclePage>("/list", query),
    detail: (agreementId: string) => call<RentalCycleAgreement>("/agreements/" + encodeURIComponent(agreementId)),
    original: (operationId: string) => call<RentalCycleOriginal>("/operations/" + encodeURIComponent(operationId))
  };
}
/** 企业门户与客户 SDK 复用同一个账单查询；只允许企业授权入口返回原付款单投影。 */
function enterpriseBills(call: Call, input: RentalEnterpriseCycleBillQuery) {
  return call<RentalEnterpriseCycleBillPage>("/enterprise/bills", input);
}
export function readEnterpriseCycleBills(post: <T>(path: string, body: unknown) => Promise<T>, input: RentalEnterpriseCycleBillQuery) {
  return enterpriseBills((path, body) => post("/cycles" + path, body), input);
}
function personal(call: Call) {
  return { ...common(call), bills: (input: RentalCycleBillQuery={})=>call<RentalCycleBillPage>("/bills",input),
    enterpriseBills: (input:RentalEnterpriseCycleBillQuery)=>enterpriseBills(call,input),
    confirm: (input: RentalCycleConfirmInput) => call<RentalCycleReceipt>("/confirm", input, input.operationId),
    renewal: (query: RentalCycleRenewalQuery) => call<RentalCycleRenewalPreview>("/renewal", query),
    reschedule:(input:RentalCycleRescheduleInput)=>call<RentalCycleReceipt>("/reschedule",input,input.operationId),
    terminationNotice:(input:RentalCycleTerminationNoticeInput)=>call<RentalCycleReceipt>("/termination-notice",input,input.operationId),
    terminationWithdraw:(input:RentalCycleTerminationWithdrawInput)=>call<RentalCycleReceipt>("/termination-withdraw",input,input.operationId),
    renew: (input: RentalCycleRenewalInput) => call<RentalCycleReceipt>("/renew", input, input.operationId) };
}
export function createRentalMiniProgramCycleApi({ request }: RentalMiniProgramClientPorts) {
  return personal((path, data, idempotencyKey) => request("/cycles" + path,
    { method: data ? "POST" : "GET", data, idempotencyKey, replayAfterRefresh: false }));
}
export function createRentalWebsiteCycleClient(authedJson: <T>(path: string, init?: RequestInit) => Promise<T>) {
  return personal((path, body, key) => authedJson("/cycles" + path, { method: body ? "POST" : "GET", cache: "no-store",
    body: body && JSON.stringify(body), headers: key ? { "Idempotency-Key": key } : undefined }));
}
export function createRentalStaffCycleApi({ request }: RentalStaffClientPorts) {
  const call: Call = (path, data, idempotencyKey) => request("/rental/v1/cycles" + path,
    { method: data ? "POST" : "GET", data, idempotencyKey, replayAfterRefresh: false });
  return {
    ...common(call),
    bills: (input: RentalStaffCycleBillQuery={})=>call<RentalCycleBillPage>("/bills",input),
    preview: (terms: RentalCycleTerms) => call<RentalCyclePlan>("/preview", terms),
    reschedulePreview:(input:RentalCycleRescheduleQuery)=>call<RentalCycleReschedulePreview>("/reschedule-preview",input),
    reschedulePrepare:(input:RentalCycleReschedulePrepareInput)=>call<RentalCycleReceipt>("/reschedule-prepare",input,input.operationId),
    terminationReview:(input:RentalCycleTerminationQuery)=>call<RentalCycleTerminationReview>("/termination-review",input),
    terminationRecord:(input:RentalCycleTerminationRecordInput)=>call<RentalCycleReceipt>("/termination-record",input,input.operationId),
    draft: (input: RentalCycleDraftInput) => call<RentalCycleReceipt>("/draft", input, input.operationId),
    withdraw: (input: RentalCycleWithdrawInput) => call<RentalCycleReceipt>("/withdraw", input, input.operationId),
    issue: (input: RentalCycleIssueInput) => call<RentalCycleReceipt>("/issue", input, input.operationId),
    correct: (input:RentalCycleCorrectInput) => call<RentalCycleReceipt>("/correct",input,input.operationId),
    contact: (input: RentalCycleContactInput) => call<RentalCycleReceipt>("/contact", input, input.operationId),
    allocate: (input: RentalCycleAllocateInput) => call<RentalCycleReceipt>("/allocate", input, input.operationId)
  };
}
