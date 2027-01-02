/** 只从已核原账投影申请和回执。外部事件顺序、案件决定和本地登记修订各自有独立依据。 */
import type { ClaimSubmission, InsuranceClaimDetail } from "./insurance-claim";
import type { ClaimLedger } from "./postgres-insurance-claims";

type Materials = InsuranceClaimDetail["materials"];
type History = InsuranceClaimDetail["history"];

/** 每一件都须在当前可见原件中唯一命中。缺一件时不返回一个看似完整的部分清单。 */
export function claimMaterialSelection(visible: Materials) {
  const byId = new Map<string, Materials[number] | null>();
  for (const material of visible) byId.set(material.materialId, byId.has(material.materialId) ? null : material);
  return (selected: ClaimSubmission["materials"]): Materials | undefined => {
    if (!selected.length || selected.length > 50) return;
    const result: Materials = [], seen = new Set<string>();
    for (const { materialId, contentHash } of selected) {
      const item = byId.get(materialId);
      if (!item || seen.has(materialId) || item.contentHash !== contentHash) return;
      result.push(item);
      seen.add(materialId);
    }
    return result;
  };
}

export function claimHistory(ledger: ClaimLedger, visible: Materials, canVerify: boolean): History {
  const select = claimMaterialSelection(visible);
  const lastSequence = new Map<string, number>();
  const byRevision = new Map<number, NonNullable<History[number]["observation"]>>();
  for (const { evidence } of ledger.observations.values()) {
    lastSequence.set(evidence.requestId, Math.max(lastSequence.get(evidence.requestId) ?? 0, evidence.sequence));
  }
  for (const { receipt, evidence } of ledger.observations.values()) {
    const { requestId, sequence, occurredAt, observedAt } = evidence;
    // 旧申请可以新增交易而不改变当前决定。recorded 不能代替两种判断中的任何一种。
    byRevision.set(receipt.revision, { sequence, occurredAt, observedAt, receiptStatus: receipt.status,
      latestForRequest: sequence === lastSequence.get(requestId),
      currentDecision: ledger.decision?.requestId === requestId && ledger.decision.sequence === sequence });
  }
  return ledger.history.filter(row => canVerify || row.action !== "verify_payment").map(row => {
    if (row.action === "observation") return { ...row, observation: byRevision.get(row.revision) };
    const original = ledger.applications.get(row.requestId);
    if (!original || original.revision !== row.revision || !visible.length) return row;
    const { request, policy, caseRevision } = original;
    const recipient = policy.product.insurer;
    if (row.action !== request.action || recipient.id !== request.recipient) return row;
    const materials = select(request.materials);
    if (!materials || materials.some(item => !request.losses.some(loss => loss.source.inspectionId === item.source.inspectionId
      && loss.source.exceptionIndex === item.source.exceptionIndex))) return row;
    // 不向查阅者提供经办人的授权原文、文件地址或再次派发所需的配置。
    return { ...row, submission: { caseRevision, policyVersion: request.policyVersion, recipient, materials } };
  });
}
