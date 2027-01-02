/** 经办只登记原交回复核。失联保留同一通知、摘要和原号，通知与撤回由客户本人办理。 */
import type { RentalCycleTerminationRecordInput } from "@rental-os/rental-core/clients/staff";
import { matchesCycleRefusal } from "@rental-os/rental-core/clients/staff";
import { canReviewCycleTermination, cycles } from "../../api/cycles";
import { currentSession } from "../../core/session";
import { readRequiredStorage, removeStorage, STORAGE_KEYS, writeRequiredStorage } from "../../core/storage";
import { assetPageScopeKey } from "../asset-ledger/exit-operation";

const id = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,191}$/.test(value);
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
type Reference = Pick<RentalCycleTerminationRecordInput, "operationId" | "agreementId" | "revision" | "planHash" | "noticeRevision" | "sourceHash">
  & { action: "termination_record"; orderId: string };

export function captureTerminationOwner() {
  const session = currentSession(), scope = assetPageScopeKey();
  if (!session?.user.id || !session.currentWorkspaceId || !scope || !canReviewCycleTermination())
    throw new Error("请先核对当前本人、空间、地点和终止复核权限");
  const key = STORAGE_KEYS.actionKeys + ":cycle-termination:" + JSON.stringify([session.tenant.tenantId, session.currentWorkspaceId, session.user.id]);
  const current = () => scope === assetPageScopeKey() && canReviewCycleTermination();
  const check = () => { if (!current()) throw new Error("本人、空间、地点或权限已变化，请重新读取"); };
  const pending = () => {
    check();
    const ref = readRequiredStorage(key) as Reference | undefined;
    if (ref === undefined) return;
    if (!ref || Object.keys(ref).length !== 8 || ref.action !== "termination_record" || !id(ref.agreementId) || !id(ref.orderId)
      || typeof ref.operationId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(ref.operationId)
      || !Number.isSafeInteger(ref.revision) || ref.revision < 1 || !Number.isSafeInteger(ref.noticeRevision)
      || ref.noticeRevision < 3 || ref.noticeRevision > ref.revision || !hash(ref.planHash) || !hash(ref.sourceHash))
      throw new Error("原终止操作引用无法读取，请保留本机记录核对，不可另号办理");
    return ref;
  };
  let running = false;
  const run = async (visible: () => boolean, submission?: { orderId: string; input: RentalCycleTerminationRecordInput }) => {
    check();
    if (!visible() || running) throw new Error("请核对当前页面和原操作");
    running = true;
    try {
      const saved = pending(), input = submission?.input;
      if (submission && saved) throw new Error("先查询已保存的原终止操作，不可重新登记");
      const ref: Reference | undefined = submission ? { action: "termination_record", orderId: submission.orderId,
        operationId: submission.input.operationId, agreementId: submission.input.agreementId, revision: submission.input.revision,
        planHash: submission.input.planHash, noticeRevision: submission.input.noticeRevision, sourceHash: submission.input.sourceHash } : saved;
      if (!ref) throw new Error("没有已保存的原终止操作");
      if (submission) writeRequiredStorage(key, ref);
      const verify = () => {
        check();
        if (!visible() || JSON.stringify(pending()) !== JSON.stringify(ref)) throw new Error("终止结果待核，只能查询原操作");
      };
      verify();
      const result = input ? await cycles.terminationRecord(input) : await cycles.original(ref.operationId);
      verify();
      if (matchesCycleRefusal(result, ref)) {
        removeStorage(key);
        if (pending()) throw new Error("原收据已返回，请核对本机引用保留状态");
        throw new Error("本次交回复核未登记，请重新读取通知与原交回依据");
      }
      if (result.state !== "committed" || result.action !== ref.action || result.operationId !== ref.operationId
        || result.agreementId !== ref.agreementId || result.revision !== ref.revision + 1 || result.planHash !== ref.planHash
        || result.orderId !== ref.orderId || result.noticeRevision !== ref.noticeRevision || result.sourceHash !== ref.sourceHash
        || !Number.isFinite(Date.parse(result.occurredAt))) throw new Error("终止结果待核，只能查询原操作");
      removeStorage(key);
      if (pending()) throw new Error("原收据已返回，请核对本机引用保留状态");
      return result;
    } finally { running = false; }
  };
  return { current, pending, run };
}
