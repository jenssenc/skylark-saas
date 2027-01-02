/** 本人周期协议沿正式 SDK。原键仅保存协议版本，断线只查原操作，不重新确认或换键。 */
import { createRentalMiniProgramCycleApi, matchesCycleRefusal, currentCycleReschedule, cycleRescheduleProposalId,
  type RentalCycleAgreement, type RentalCycleRenewalPreview, type RentalCycleTerminationNoticeInput,
  type RentalCycleTerminationWithdrawInput } from "@rental-os/rental-core/clients/miniprogram";
import { serverNow } from "../core/clock";
import { ApiError, request } from "../core/http";
import { contextVersion, currentSession, principalVersion } from "../core/session";
import { newKey } from "../core/keys";
import { readRequiredStorage, removeStorage, STORAGE_KEYS, writeRequiredStorage } from "../core/storage";

export const cycles = createRentalMiniProgramCycleApi({ request });
// 各动作引用保留原类型及版本；未知结果只查原号，不转换办理类型。
type Reference = { operationId: string; agreementId: string; revision: number; planHash: string; orderId?: string;
  proposalId?: string; sourceHash?: string; action?: "termination_notice" | "termination_withdraw"; noticeRevision?: number };
export type PersonalTermination = { action: "termination_notice" } & Pick<RentalCycleTerminationNoticeInput, "requestedReturnAt" | "reason">
  | { action: "termination_withdraw" } & Pick<RentalCycleTerminationWithdrawInput, "noticeRevision" | "reason">;
export const cycleId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,190}$/u.test(value);
function identity() {
  const session = currentSession();
  return session?.tenantCode && session.serviceCode && session.customer.customerType === "personal"
    ? JSON.stringify([session.tenantCode, session.serviceCode, session.customer.customerId]) : "";
}
export function captureCycle() {
  const scope = identity(), version = contextVersion(), principal = principalVersion();
  if (!scope) throw new Error("请以本人身份进入当前服务");
  const key = STORAGE_KEYS.actionKeys + ":cycle:" + scope;
  const current = () => scope === identity() && version === contextVersion() && principal === principalVersion();
  const pending = () => {
    const ref = readRequiredStorage(key) as Reference | undefined;
    if (ref === undefined) return;
    const reschedule = ref && (ref.proposalId !== undefined || ref.sourceHash !== undefined);
    const termination = ref?.action !== undefined;
    if (!ref || (termination ? !cycleId(ref.orderId) || (ref.action === "termination_notice" ? Object.keys(ref).length !== 6
      : ref.action !== "termination_withdraw" || Object.keys(ref).length !== 7 || !Number.isSafeInteger(ref.noticeRevision)
        || ref.noticeRevision! < 3 || ref.noticeRevision! > ref.revision)
      : reschedule ? Object.keys(ref).length !== 7 || !cycleId(ref.orderId) || !cycleRescheduleProposalId(ref.proposalId)
      || typeof ref.sourceHash !== "string" || !/^[a-f0-9]{64}$/.test(ref.sourceHash)
      : ref.orderId === undefined ? Object.keys(ref).length !== 4 : !cycleId(ref.orderId) || Object.keys(ref).length !== 5)
      || typeof ref.operationId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(ref.operationId)
      || !cycleId(ref.agreementId) || !Number.isSafeInteger(ref.revision) || ref.revision < 1 || typeof ref.planHash !== "string"
      || !/^[a-f0-9]{64}$/u.test(ref.planHash)) throw new Error("周期原操作引用无法读取，请保留原记录核对");
    return ref;
  };
  const run = async (visible: () => boolean, input?: { view: RentalCycleAgreement; wholePeriod: boolean; enterpriseAccepted?: boolean; renewal?: RentalCycleRenewalPreview;
    reschedule?: NonNullable<RentalCycleAgreement["rescheduleProposal"]>; termination?: PersonalTermination }, expected?: string) => {
    const check = () => { if (!current() || !visible()) throw new Error("本人、服务或页面已变化"); };
    check();
    const saved = pending();
    if (input ? !!saved : !saved || saved.operationId !== expected) throw new Error("请先核对周期原操作");
    const renewal = input?.renewal, reschedule = input?.reschedule, termination = input?.termination;
    if (input && (termination ? renewal || reschedule || input.view.status !== "active" || !cycleId(input.view.orderId)
      : Boolean(input.view.plan.enterprisePayer) !== Boolean(input.enterpriseAccepted)
      || renewal && (input.view.plan.enterprisePayer || reschedule)
      || reschedule && JSON.stringify(currentCycleReschedule(input.view,serverNow())) !== JSON.stringify(reschedule))) throw new Error("请核对原提案、有效期及企业付款主体");
    const reference: Reference = input ? { operationId: newKey("cycle"), agreementId: input.view.agreementId,
      revision: input.view.revision, planHash: input.view.planHash, ...(renewal && { orderId: renewal.orderId }),
      ...(reschedule && {orderId:reschedule.preview.orderId,proposalId:reschedule.proposalId,sourceHash:reschedule.preview.sourceHash}),
      ...(termination && { orderId: input.view.orderId, action: termination.action,
        ...(termination.action === "termination_withdraw" && { noticeRevision: termination.noticeRevision }) }) } : saved!;
    if (input) writeRequiredStorage(key, reference);
    const verify = () => { check(); if (JSON.stringify(pending()) !== JSON.stringify(reference)) throw new Error("周期原操作已变化"); };
    verify();
    const { orderId, proposalId, sourceHash, action, noticeRevision, ...version } = reference;
    const acceptance = { ...version, acceptTerms: true as const, ...(input?.wholePeriod && { acceptWholePeriod: true as const }) };
    const result = !input ? await cycles.original(reference.operationId)
      : termination?.action === "termination_notice" ? await cycles.terminationNotice({ ...version,
        requestedReturnAt: termination.requestedReturnAt, reason: termination.reason, acceptTerms: true })
      : termination?.action === "termination_withdraw" ? await cycles.terminationWithdraw({ ...version,
        noticeRevision: termination.noticeRevision, reason: termination.reason })
      : reschedule ? await cycles.reschedule({...acceptance,proposalId:reschedule.proposalId,sourceHash:reschedule.preview.sourceHash,
        ...(input.enterpriseAccepted && {acceptEnterprisePayer:true as const})})
        : renewal ? await cycles.renew({ ...acceptance, newEndAt: renewal.newEndAt, previewHash: renewal.previewHash })
        : await cycles.confirm({ ...acceptance, ...(input.enterpriseAccepted && { acceptEnterprisePayer: true as const }) })
          .catch((error: unknown) => {
            // 原操作收据必须仍属于这一身份和这一版协议。409 不能直接清除待核引用。
            if (!(error instanceof ApiError) || error.status !== 409) throw error;
            verify();
            return cycles.original(version.operationId);
          });
    verify();
    if (action && orderId && (action === "termination_notice"
      ? matchesCycleRefusal(result, { ...version, action, orderId })
      : matchesCycleRefusal(result, { ...version, action, orderId, noticeRevision: noticeRevision! }))) {
      removeStorage(key);
      if (pending()) throw new Error("原收据已读取，请继续核对原操作引用");
      throw new Error("本次通知操作未登记，请重新读取原通知及交回依据。");
    }
    if (orderId && proposalId && sourceHash && matchesCycleRefusal(result, { ...version, action: "reschedule", orderId, proposalId, sourceHash })) {
      removeStorage(key);
      if (pending()) throw new Error("原收据已读取，请继续核对原操作引用");
      throw new Error("本次改期未生效。请重新读取协议，核对最新提案和确认截止时间。");
    }
    if (!orderId && result.state === "rejected" && matchesCycleRefusal(result, { ...version, action: "confirm" })) {
      removeStorage(key);
      if (pending()) throw new Error("原收据已读取，请继续核对原操作引用");
      if (result.reason === "qualification_not_approved")
        throw new Error("租用人资格核验未通过，未建立订单。请核对证件类型、审核状态和有效期后再确认。");
      throw new Error("原操作已拒绝，门店未能确认该租期的供给，未建立订单。");
    }
    if (result.state !== "committed" || result.action !== (action ?? (proposalId ? "reschedule" : orderId ? "renew" : "confirm")) || result.operationId !== reference.operationId
      || result.agreementId !== reference.agreementId || result.planHash !== reference.planHash || result.revision !== reference.revision + 1
      || !cycleId(result.orderId) || proposalId && (result.proposalId !== proposalId || !sourceHash || result.sourceHash !== sourceHash || !cycleId(result.changeId))
      || action && (result.orderId !== orderId || result.noticeRevision !== (action === "termination_notice" ? reference.revision + 1 : noticeRevision)
        || !Number.isFinite(Date.parse(result.occurredAt)))
      || orderId && !action && (result.orderId !== orderId || !proposalId && (!cycleId(result.extensionId)
        || result.extensionState !== "pending_payment" && result.extensionState !== "effective"))) throw new Error("周期办理结果待核，请继续查询原操作");
    removeStorage(key);
    if (pending()) throw new Error("原收据已读取，请继续核对原操作引用");
    return result;
  };
  return { current, pending, run };
}
