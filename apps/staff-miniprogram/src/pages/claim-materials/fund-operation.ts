/** 原款分配只保存本人原号与版本。失联仅读原收据，换人或撤权后停止本页展示。 */
import type { InspectionClaimFundLink, InspectionClaimFundReceipt } from "@rental-os/rental-core/clients/staff";
import { claims } from "../../api/claim-materials";
import { can, currentSession } from "../../core/session";
import { readRequiredStorage, STORAGE_KEYS, writeRequiredStorage } from "../../core/storage";
import { assetPageScopeKey } from "../asset-ledger/exit-operation";
import { canReadClaimMaterials, operationId, originalId } from "./operation";

type Reference = Pick<InspectionClaimFundLink, "operationId" | "expectedRevision" | "sourceVersion">
  & { orderId: string; caseId: string };
export type ClaimFundReceipt = InspectionClaimFundReceipt & { referenceCleanupPending?: true };
const hash = /^[a-f0-9]{64}$/u;
const running = new Set<string>();

export function canAllocateClaimFunds() {
  return canReadClaimMaterials() && can("rental-core:claim:verify-payment")
    && can("rental-os:finance:view", "rental-os:finance:reconcile");
}

export function captureClaimFundOwner(orderId: string, caseId: string) {
  const session = currentSession(), scope = assetPageScopeKey();
  if (!session || !scope || !canAllocateClaimFunds() || !originalId.test(orderId) || !originalId.test(caseId))
    throw new Error("请先核对原订单、案件及财务核款权限。");
  const key = JSON.stringify([session.tenant.tenantId, session.currentWorkspaceId, session.user.id, orderId, caseId]);
  const current = () => scope === assetPageScopeKey() && canAllocateClaimFunds();
  const check = () => { if (!current()) throw new Error("本人、空间、地点或核款权限已变化，请重新读取。"); };
  const records = () => {
    const value = readRequiredStorage(STORAGE_KEYS.claimFundLinks);
    if (value === undefined) return {} as Record<string, Reference>;
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("原分款引用无法读取，请保留本机记录核对。");
    return value as Record<string, Reference>;
  };
  const pending = () => {
    check();
    const ref = records()[key];
    if (ref === undefined) return;
    if (!ref || Object.keys(ref).length !== 5 || ref.orderId !== orderId || ref.caseId !== caseId
      || !operationId.test(ref.operationId) || !Number.isSafeInteger(ref.expectedRevision)
      || ref.expectedRevision < 0 || ref.expectedRevision > 2147483646 || !hash.test(ref.sourceVersion))
      throw new Error("原分款引用无法核对，请保留原号，不可另号办理。");
    return ref;
  };
  const run = async (visible: () => boolean, input?: InspectionClaimFundLink, lookup?: string): Promise<ClaimFundReceipt> => {
    check();
    if (!visible() || running.has(key)) throw new Error("请先核对当前页面和原操作。");
    running.add(key);
    try {
      let ref = pending();
      if (input) {
        if (ref) throw new Error("请先查询已保存的原分款操作。");
        ref = { orderId, caseId, operationId: input.operationId,
          expectedRevision: input.expectedRevision, sourceVersion: input.sourceVersion };
        writeRequiredStorage(STORAGE_KEYS.claimFundLinks, { ...records(), [key]: ref });
      }
      const id = input?.operationId ?? lookup ?? ref?.operationId;
      if (!id || !operationId.test(id) || ref && id !== ref.operationId)
        throw new Error("请核对当前案件已保存的分款原号。");
      const saved = ref;
      const verify = () => {
        check();
        if (!visible() || JSON.stringify(pending()) !== JSON.stringify(saved))
          throw new Error("原分款结果待核，请沿同一原号读取。");
      };
      verify();
      const result = input ? await claims.linkFunds(orderId, caseId, input) : await claims.fundLinkOriginal(orderId, caseId, id);
      verify();
      if (result.status === "unknown") throw new Error("原分款结果仍未知，请保留同一原号继续核对。");
      if (result.orderId !== orderId || result.caseId !== caseId || result.operationId !== id
        || (result.status === "committed" ? !Number.isSafeInteger(result.revision) || result.revision < 1
          || !Number.isFinite(Date.parse(result.recordedAt)) || saved && result.revision !== saved.expectedRevision + 1
          : result.status !== "rejected" || !Number.isSafeInteger(result.expectedRevision) || result.expectedRevision < 0
            || typeof result.message !== "string" || !result.message.trim()
            || saved && result.expectedRevision !== saved.expectedRevision))
        throw new Error("原分款收据与本次原号或版本不一致，请保留原号核对。");
      if (saved) {
        try {
          const remaining = records();
          if (JSON.stringify(remaining[key]) !== JSON.stringify(saved)) throw new Error();
          delete remaining[key];
          writeRequiredStorage(STORAGE_KEYS.claimFundLinks, remaining);
        } catch { return { ...result, referenceCleanupPending: true }; }
      }
      return result;
    } finally { running.delete(key); }
  };
  return { current, pending, run };
}

export function claimFundReceiptText(receipt: ClaimFundReceipt) {
  return [receipt.status === "committed" ? "原款分配已登记" : "原款分配已拒绝",
    "原订单 " + receipt.orderId, "原案件 " + receipt.caseId, "原操作号 " + receipt.operationId,
    receipt.status === "committed" ? "分款修订 " + receipt.revision + "\n原登记时刻 " + receipt.recordedAt
      : "提交分款修订 " + receipt.expectedRevision + "\n" + receipt.message,
    receipt.referenceCleanupPending && "原收据已核实，本机待办清理未完成，请继续沿原号核对。"
  ].filter(Boolean).join("\n");
}
