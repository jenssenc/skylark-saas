/** 赔后合同核减只登记原裁定变化。未知结果仅核原号，本机仅保留恢复所需的原件定位。 */
import type { ClaimChargeReduction, ClaimReductionOriginal } from "@rental-os/rental-core/clients/staff";
import { insuranceClaims } from "../../api/claim-materials";
import { formatMoney } from "../../core/money";
import { can, currentSession } from "../../core/session";
import { readRequiredStorage, STORAGE_KEYS, writeRequiredStorage } from "../../core/storage";
import { assetPageScopeKey } from "../asset-ledger/exit-operation";
import { canReadClaimMaterials, operationId, originalId } from "./operation";

type Reference = Pick<ClaimChargeReduction, "operationId" | "expectedRevision" | "caseRevision" | "sourceVersion"
  | "source" | "transactionId" | "inspectionRevision" | "amount" | "currency">
  & { orderId: string; caseId: string; insuranceId: string };
export type ChargeReductionReceipt = Exclude<ClaimReductionOriginal, { status: "unknown" }>
  & { referenceCleanupPending?: true };
const hash = /^[a-f0-9]{64}$/u;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const running = new Set<string>();
const positiveRevision = (value: number) => Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
const amount = (value: number) => Number.isFinite(value) && value >= 0 && value <= 9999999999.99;
const sourceValid = (value: ClaimChargeReduction["source"]) => !!value && typeof value.inspectionId === "string"
  && originalId.test(value.inspectionId) && Number.isSafeInteger(value.exceptionIndex) && value.exceptionIndex >= 0;

export function canReduceClaimCharge() {
  return canReadClaimMaterials() && can("rental-core:insurance:view") && can("rental-core:claim:verify-payment")
    && can("rental-os:finance:view", "rental-os:finance:reconcile") && can("rental-os:order:fee-review");
}

export function captureChargeReductionOwner(orderId: string, caseId: string) {
  const session = currentSession(), scope = assetPageScopeKey();
  if (!session || !scope || !canReduceClaimCharge() || !originalId.test(orderId) || !originalId.test(caseId))
    throw new Error("请核对原订单、案件、保险、核款、财务及费用裁定权限。");
  // 与原款操作共用原私有引用容器，独立槽位不会覆盖分款原号，退出时沿原机制清理。
  const key = JSON.stringify(["charge-reduction", session.tenant.tenantId, session.currentWorkspaceId, session.user.id, orderId, caseId]);
  const current = () => scope === assetPageScopeKey() && canReduceClaimCharge();
  const check = () => { if (!current()) throw new Error("本人、空间、地点或办理权限已变化，请重新读取。"); };
  const records = () => {
    const stored = readRequiredStorage(STORAGE_KEYS.claimFundLinks);
    if (stored === undefined) return {} as Record<string, Reference>;
    if (!stored || typeof stored !== "object" || Array.isArray(stored))
      throw new Error("原操作引用无法读取，请保留本机记录核对。");
    return stored as Record<string, Reference>;
  };
  const pending = () => {
    check();
    const ref = records()[key];
    if (ref === undefined) return;
    if (!ref || Object.keys(ref).length !== 12 || ref.orderId !== orderId || ref.caseId !== caseId
      || !uuid.test(ref.insuranceId) || !operationId.test(ref.operationId) || !hash.test(ref.sourceVersion)
      || !positiveRevision(ref.expectedRevision + 1) || !positiveRevision(ref.caseRevision)
      || !positiveRevision(ref.inspectionRevision) || !sourceValid(ref.source)
      || typeof ref.transactionId !== "string" || !ref.transactionId.trim() || ref.transactionId.length > 191
      || !amount(ref.amount) || ref.amount <= 0 || typeof ref.currency !== "string" || !/^[A-Z]{3}$/u.test(ref.currency))
      throw new Error("原核减引用无法核对，请保留原号，不可另号办理。");
    return ref;
  };
  const run = async (visible: () => boolean, insuranceId: string, input?: ClaimChargeReduction, lookup?: string): Promise<ChargeReductionReceipt> => {
    check();
    if (!visible() || running.has(key) || !uuid.test(insuranceId)) throw new Error("请先核对当前页面、原保单和原操作。");
    running.add(key);
    try {
      let ref = pending();
      if (input) {
        if (ref) throw new Error("请先查询已保存的原合同核减操作。");
        ref = { orderId, caseId, insuranceId, operationId: input.operationId, expectedRevision: input.expectedRevision,
          caseRevision: input.caseRevision, sourceVersion: input.sourceVersion, source: input.source,
          transactionId: input.transactionId, inspectionRevision: input.inspectionRevision, amount: input.amount, currency: input.currency };
        writeRequiredStorage(STORAGE_KEYS.claimFundLinks, { ...records(), [key]: ref });
      }
      const id = lookup ?? ref?.operationId;
      if (!id || !operationId.test(id) || ref && (ref.operationId !== id || ref.insuranceId !== insuranceId))
        throw new Error("请核对当前案件已保存的合同核减原号和保单。");
      const saved = ref;
      const verify = () => {
        check();
        if (!visible() || JSON.stringify(pending()) !== JSON.stringify(saved))
          throw new Error("原合同核减结果待核，请沿同一原号读取。");
      };
      verify();
      const result = input ? await insuranceClaims.reduceCharge(orderId, caseId, insuranceId, input)
        : await insuranceClaims.reductionOriginal(orderId, caseId, insuranceId, id);
      verify();
      if (result.status === "unknown") throw new Error("原合同核减结果仍未知，请保留同一原号继续核对，不能再次提交。");
      if (result.orderId !== orderId || result.caseId !== caseId || result.insuranceId !== insuranceId || result.operationId !== id
        || !sourceValid(result.source) || typeof result.transactionId !== "string" || !result.transactionId.trim()
        || saved && (result.source.inspectionId !== saved.source.inspectionId || result.source.exceptionIndex !== saved.source.exceptionIndex
          || result.transactionId !== saved.transactionId)
        || (result.status === "committed" ? !positiveRevision(result.inspectionRevision) || !positiveRevision(result.sequence)
          || !Number.isFinite(Date.parse(result.recordedAt)) || !amount(result.fromAmount) || !amount(result.toAmount)
          || !amount(result.amount) || result.amount <= 0 || saved && (result.amount !== saved.amount || result.currency !== saved.currency
            || result.inspectionRevision !== saved.inspectionRevision + 1)
          : result.status !== "rejected" || typeof result.message !== "string" || !result.message.trim()))
        throw new Error("原合同核减收据与本次原号或原件不一致，请保留原号核对。");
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

export function chargeReductionReceiptText(receipt: ChargeReductionReceipt) {
  return [receipt.status === "committed" ? "赔后合同核减已受理，原款仍需沿原单另核。" : "赔后合同核减已拒绝",
    "原订单 " + receipt.orderId, "原案件 " + receipt.caseId, "原保单记录 " + receipt.insuranceId,
    "原操作号 " + receipt.operationId, "原检查 " + receipt.source.inspectionId + " · 异常 " + (receipt.source.exceptionIndex + 1),
    "原赔款交易 " + receipt.transactionId,
    receipt.status === "committed" ? ["核减额 " + formatMoney(receipt.amount, receipt.currency) + " " + receipt.currency,
      "原裁定 " + formatMoney(receipt.fromAmount, receipt.currency) + " → 本次裁定 " + formatMoney(receipt.toAmount, receipt.currency),
      "检查修订 " + receipt.inspectionRevision + " · 调整序号 " + receipt.sequence,
      "原登记时刻 " + receipt.recordedAt].join("\n") : receipt.message,
    receipt.referenceCleanupPending && "原收据已核实，本机待办清理未完成，请继续沿原号核对。"
  ].filter(Boolean).join("\n");
}
