/** 经办只准备改期，本人确认另行办理；丢失响应永远只查已保存的原号。 */
import type { RentalCycleReschedulePrepareInput } from "@rental-os/rental-core/clients/staff";
import { cycleRescheduleProposalId, matchesCycleRefusal } from "@rental-os/rental-core/clients/staff";
import { canPrepareCycleReschedule, canReadCycles, cycles } from "../../api/cycles";
import { currentSession } from "../../core/session";
import { readRequiredStorage, removeStorage, STORAGE_KEYS, writeRequiredStorage } from "../../core/storage";
import { assetPageScopeKey } from "../asset-ledger/exit-operation";

const id = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,191}$/.test(value);
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
type Reference = { operationId: string; agreementId: string; revision: number; planHash: string; orderId: string; quoteId: string; sourceHash: string };
export function captureRescheduleOwner() {
  const session = currentSession(), scope = assetPageScopeKey();
  if (!session?.user.id || !session.currentWorkspaceId || !scope || !canReadCycles()) throw new Error("请先核对当前本人、空间和读取权限");
  const key = STORAGE_KEYS.actionKeys + ":cycle-reschedule:" + JSON.stringify([session.tenant.tenantId, session.currentWorkspaceId, session.user.id]);
  const current = () => scope === assetPageScopeKey() && canReadCycles();
  const check = () => { if (!current()) throw new Error("本人、空间、地点或权限已变化，请重新读取"); };
  const pending = () => {
    check(); const ref = readRequiredStorage(key) as Reference | undefined;
    if (ref === undefined) return;
    if (!ref || Object.keys(ref).length !== 7 || typeof ref.operationId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(ref.operationId)
      || !id(ref.agreementId) || !id(ref.orderId) || !id(ref.quoteId) || !hash(ref.planHash) || !hash(ref.sourceHash)
      || !Number.isSafeInteger(ref.revision) || ref.revision < 1) throw new Error("原操作引用损坏，请保留本机记录核对，不可重新准备");
    return ref;
  };
  let running = false;
  const run = async (visible: () => boolean, submission?: { orderId: string; input: RentalCycleReschedulePrepareInput }) => {
    check();
    if (!visible() || running || submission && !canPrepareCycleReschedule()) throw new Error("当前无法办理，请核对页面或权限");
    running = true;
    try {
      const saved = pending(), input = submission?.input;
      let ref = saved;
      if (input && submission) {
        if (saved) throw new Error("先查询已保存的原操作，不可重新准备");
        ref = { operationId: input.operationId, agreementId: input.agreementId, revision: input.revision, planHash: input.planHash,
          orderId: submission.orderId, quoteId: input.quoteId, sourceHash: input.sourceHash };
        writeRequiredStorage(key, ref); pending();
      }
      if (!ref) throw new Error("没有已保存的原操作");
      const result = input ? await cycles.reschedulePrepare(input) : await cycles.original(ref.operationId);
      check();
      if (!visible() || JSON.stringify(pending()) !== JSON.stringify(ref)) throw new Error("准备结果待核，仅可查询原操作");
      if (matchesCycleRefusal(result, { ...ref, action: "reschedule_prepare" })) {
        removeStorage(key);
        if (pending()) throw new Error("原收据已返回，请核对本机引用保留状态");
        throw new Error("原操作已拒绝，未生成改期提案。请重新核对协议和报价。");
      }
      if (result.state !== "committed" || result.quoteId !== ref.quoteId || result.sourceHash !== ref.sourceHash
        || result.action !== "reschedule_prepare" || result.operationId !== ref.operationId || result.agreementId !== ref.agreementId
        || result.orderId !== ref.orderId || result.planHash !== ref.planHash || result.revision !== ref.revision + 1
        || !cycleRescheduleProposalId(result.proposalId)) throw new Error("准备结果待核，仅可查询原操作");
      removeStorage(key);
      if (pending()) throw new Error("原收据已返回，请核对本机引用保留状态");
      return result;
    } finally { running = false; }
  };
  return { current, pending, run };
}
