/** 用风险发生时已签发并生效的原版保单逐件核标的。后续退保、换货或补登不得追溯产生保障。 */
import type { InspectionClaimCase, InspectionClaimItem } from "./inspection-claims";
import type { InsuranceRecord } from "./postgres-rental-insurance";
import type { InsuranceOrderSource } from "./rental-insurance-ports";
import type { CoveredLoss } from "./insurance-claim";
import type { InsurancePolicy, InsuranceSubject } from "./rental-insurance";
import type { InsuranceAllocationOrigin } from "./rental-insurance-subject-origins";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { insuranceCompareTime, insuranceSameTime } from "./rental-insurance-policy";

type OriginalAllocation = Extract<InsuranceAllocationOrigin, { status: "available" }>;
function grouped<T>(rows: readonly T[], key: (row: T) => string) {
  const result = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row), entries = result.get(id);
    if (entries) entries.push(row); else result.set(id, [row]);
  }
  return result;
}
function sourceSnapshot(source: InsuranceOrderSource) {
  const available = (source.allocationOrigins ?? []).filter((row): row is OriginalAllocation => row.status === "available");
  const states = grouped(source.subjectStates, row => row.kind + ":" + row.id);
  const held = source.subjects.filter(row => {
    const entries = states.get("allocation:" + row.allocationId);
    return row.kind === "allocation" && entries?.length === 1 && ["picked_up", "locked"].includes(entries[0].status);
  });
  return { source, states, subjects: grouped(source.subjects, row => row.kind + ":" + (row.allocationId ?? row.orderLineId)),
    origins: grouped(source.allocationOrigins ?? [], row => row.allocationId),
    portions: grouped(available, row => row.pickup.sourceAllocationId), held: grouped(held, row => row.orderLineId),
    fingerprints: new Map(available.map(row => [row.allocationId, hash(row)])),
    pickupHashes: new Map(available.map(row => [row.allocationId, hash(row.pickup)])),
    descendants: new Map<string, Set<string> | null>() };
}
type SourceSnapshot = ReturnType<typeof sourceSnapshot>;
function allocationOrigin(snapshot: SourceSnapshot, allocationId: string | null) {
  const matches = allocationId ? snapshot.origins.get(allocationId) : undefined;
  return matches?.length === 1 && matches[0].status === "available" ? matches[0] : undefined;
}
const sameObject = (left: Pick<OriginalAllocation, "orderLineId" | "itemGroupId" | "assetId">,
  right: Pick<OriginalAllocation, "orderLineId" | "itemGroupId" | "assetId">) =>
  left.orderLineId === right.orderLineId && left.itemGroupId === right.itemGroupId && left.assetId === right.assetId;

/** 承保份额核申请时冻结的原分配。根行后续拆出的归还份额仍属于该根行，已在冻结时拆出的份额另核。 */
function containsOriginalAllocation(subject: InsuranceSubject, portion: OriginalAllocation,
  current: SourceSnapshot, frozen: SourceSnapshot) {
  const sourceId = portion.pickup.sourceAllocationId;
  if (subject.allocationId !== portion.allocationId && subject.allocationId !== sourceId) return false;
  const origins = subject.allocationId ? frozen.origins.get(subject.allocationId) : undefined;
  if (origins && (origins.length !== 1 || origins[0].status === "source_conflict")) return false;
  const original = origins?.[0];
  if (original?.status !== "available") {
    // 投保先于领取或旧快照未带来源时，只能以完整的原领取量核同一根行。
    return subject.allocationId === sourceId && subject.quantity === portion.pickup.quantity;
  }
  if (!sameObject(original, subject) || original.quantity !== subject.quantity
    || frozen.pickupHashes.get(original.allocationId) !== current.pickupHashes.get(portion.allocationId)) return false;
  if (original.allocationId !== sourceId || original.returned)
    return frozen.fingerprints.get(original.allocationId) === current.fingerprints.get(portion.allocationId);
  if (frozen.descendants.has(sourceId)) return frozen.descendants.get(sourceId)?.has(portion.allocationId) ?? false;
  const before = frozen.portions.get(sourceId) ?? [], after = current.portions.get(sourceId) ?? [];
  // 既有归还子行须原样保留。只把冻结时的剩余根行映射到此后的根行及新拆出子行。
  if (before.some(row => row.allocationId !== sourceId && (current.origins.get(row.allocationId)?.length !== 1
    || frozen.fingerprints.get(row.allocationId) !== current.fingerprints.get(row.allocationId)))) {
    frozen.descendants.set(sourceId, null);
    return false;
  }
  const ids = new Set(before.map(row => row.allocationId));
  const descendants = after.filter(row => row.allocationId === sourceId || !ids.has(row.allocationId));
  const verified = descendants.every(row => current.origins.get(row.allocationId)?.length === 1)
    && descendants.reduce((sum, row) => sum + row.quantity, 0) === original.quantity
    ? new Set(descendants.map(row => row.allocationId)) : null;
  frozen.descendants.set(sourceId, verified);
  return verified?.has(portion.allocationId) ?? false;
}

function coversOriginalShare(subject: InsurancePolicy["subjects"][number], portion: OriginalAllocation,
  current: SourceSnapshot, frozen: SourceSnapshot) {
  const originals = frozen.subjects.get(subject.kind + ":" + (subject.allocationId ?? subject.orderLineId));
  if (originals?.length !== 1 || !sameObject(originals[0], subject)) return false;
  // 数量型部分承保没有逐件份额标识时，不能推定某次拆出的受损件恰在承保部分。
  if (subject.kind === "allocation") return subject.quantity === originals[0].quantity
    && containsOriginalAllocation(originals[0], portion, current, frozen);
  const states = frozen.states.get("order_line:" + subject.orderLineId);
  if (states?.length !== 1 || subject.quantity !== (states[0].activeQuantity ?? originals[0].quantity)) return false;
  if (!["renting", "return_inspection"].includes(frozen.source.status.toLowerCase())) {
    // 按行的起租前承保可核随后首次领取，不能自动扩到换入的新实物。
    return portion.pickup.basis !== "exchange";
  }
  const held = frozen.held.get(subject.orderLineId) ?? [];
  // 在租行份额核当次冻结的在手分配，已归还的旧子行或后来换入的另一根行不在其中。
  return held.length > 0 && held.every(row => row.itemGroupId === subject.itemGroupId)
    && held.reduce((sum, row) => sum + row.quantity, 0) === subject.quantity
    && held.filter(row => sameObject(row, portion) && containsOriginalAllocation(row, portion, current, frozen)).length === 1;
}

export function claimCoverage(record: InsuranceRecord, order: InsuranceOrderSource,
  target: InspectionClaimCase, items: InspectionClaimItem[]) {
  const gaps = new Set<string>();
  if (target.state !== "open") gaps.add("案件已结，须先沿原案重开");
  // 原案件未另行补录时，仅接受全部受损行已经核准且相同的事故时刻。发现和登记永远不能代替事故。
  const verified = items.filter(item => item.incidentAt && !item.gaps.includes("incident_unverified"));
  const originalAt = verified.length && verified.length === items.length
    && verified.every(item => insuranceSameTime(item.incidentAt!, verified[0].incidentAt!)) ? verified[0].incidentAt : null;
  const incidentAt = target.timing?.occurredAt ?? originalAt;
  const at = incidentAt ?? "";
  if (!Number.isFinite(Date.parse(at)) || target.gaps.includes("incident_conflict")) gaps.add("实际事故时点未核清");
  if (target.gaps.some(gap => ["allocation_unknown", "baseline_missing", "waiver_unverified"].includes(gap)))
    gaps.add("原分配、交付基线或免赔依据未核清");
  let policy: InsurancePolicy | undefined;
  let accepted: InsuranceRecord["requests"][number] | undefined;
  for (const request of record.requests) {
    if (request.status !== "observed" || request.observation?.outcome === "pending") {
      if (insuranceCompareTime(request.dispatch.plan.effectiveAt, at) <= 0) gaps.add("有影响事故时段的保险申请待核");
      continue;
    }
    const candidate = request.observation?.policy;
    if (request.observation?.outcome !== "accepted" || !candidate) continue;
    // 退保回执可以晚于事故登记，保障仍沿原承保版和实际终止时刻核对。
    if (candidate.cancelledAt) {
      if (insuranceCompareTime(candidate.cancelledAt, at) <= 0) { policy = undefined; accepted = undefined; }
      continue;
    }
    if (insuranceCompareTime(candidate.effectiveAt, at) > 0) continue;
    if (insuranceCompareTime(candidate.issuedAt, at) > 0 || insuranceCompareTime(request.createdAt, at) > 0) {
      gaps.add("事故发生后的承保或批改不能追溯使用");
      continue;
    }
    policy = candidate;
    accepted = request;
  }
  if (!policy || !accepted || !(insuranceCompareTime(policy.coverageFrom, at) <= 0
    && insuranceCompareTime(at, policy.coverageTo) < 0)) gaps.add("事故时段无可核承保原件");
  if (policy && policy.currency !== order.currency) gaps.add("保单与订单币种不同，须核对原合同");
  // 每次核验只为当前原件和当次投保快照建索引，缓存不跨订单、修订或事务复用。
  const current = sourceSnapshot(order), frozen = accepted && sourceSnapshot(accepted.dispatch.source);
  const losses: CoveredLoss[] = [];
  const coveredShares = new Map<InsurancePolicy["subjects"][number], Map<string, number>>();
  for (const item of items) {
    const allocations = current.subjects.get("allocation:" + item.allocationId) ?? [];
    const origin = allocationOrigin(current, item.allocationId), allocation = allocations[0];
    if (!origin) { gaps.add("受损份额的原领取或拆行来源未核清"); continue; }
    const states = current.states.get("allocation:" + item.allocationId);
    if (states?.length !== 1 || !["picked_up", "returned"].includes(states[0].status)
      || states[0].status === "returned" && !origin.returned) {
      gaps.add("受损份额的实际持有或归还原时点待核"); continue;
    }
    const quantity = item.stage === "pickup" && origin.allocationId === origin.pickup.sourceAllocationId
      ? origin.pickup.quantity : origin.quantity;
    if (allocations.length !== 1 || !sameObject(allocation, origin) || allocation.quantity !== origin.quantity
      || !item.allocationId || !item.itemGroupId || !item.quantity || !Number.isSafeInteger(item.quantity)
      || item.quantity < 1 || item.quantity > quantity || origin.assetId !== item.assetId || item.itemGroupId !== origin.itemGroupId
      || !item.incidentNotBefore || !(insuranceCompareTime(item.incidentNotBefore, at) <= 0
        && insuranceCompareTime(at, item.discoveredAt) <= 0)
      || insuranceCompareTime(origin.pickup.pickedUpAt, at) > 0
      || origin.returned && insuranceCompareTime(origin.returned.returnedAt, at) < 0) {
      gaps.add("受损对象与实际持有时段待核");
      continue;
    }
    const matching = policy?.subjects.filter(subject => subject.orderLineId === origin.orderLineId
      && subject.itemGroupId === item.itemGroupId && subject.quantity >= item.quantity!
      && (subject.kind !== "allocation" || subject.assetId === item.assetId)
      && frozen && coversOriginalShare(subject, origin, current, frozen)
      && insuranceCompareTime(subject.coverageFrom, at) <= 0 && insuranceCompareTime(at, subject.coverageTo) < 0);
    if (matching?.length !== 1) gaps.add("受损对象缺少唯一的承保标的");
    else {
      const subject = matching[0], shares = coveredShares.get(subject) ?? new Map<string, number>();
      // 领取检查仍指向原整份；后续归还检查指向拆出的份额。按现有互斥份额求并集，
      // 避免根行与子行重算，也不把同一件的多条损伤当成多件。各异常及金额保持逐项原件。
      const portions = item.stage === "pickup" && origin.allocationId === origin.pickup.sourceAllocationId
        ? current.portions.get(origin.pickup.sourceAllocationId) ?? [] : [origin];
      for (const portion of portions) shares.set(portion.allocationId, portion.quantity);
      coveredShares.set(subject, shares);
    }
    const reduction = item.interests.find(interest => interest.kind === "liability_reduction");
    losses.push({ source: { inspectionId: item.inspectionId, exceptionIndex: item.exceptionIndex },
      allocationId: item.allocationId, itemGroupId: item.itemGroupId, assetId: item.assetId, quantity: item.quantity,
      assessed: item.assessed, customerCharge: item.chargeNet, waiverReduction: reduction?.amount ?? null });
  }
  for (const [subject, shares] of coveredShares) {
    const quantity = [...shares.values()].reduce((sum, value) => sum + value, 0);
    // 每个领取根的拆行守恒不等于多个根可重复使用同一承保量，尤其是起租前按行投保的旧原件。
    if (!shares.size || !Number.isSafeInteger(quantity) || quantity > subject.quantity)
      gaps.add("同一承保标的的不同受损份额超出原承保数量或来源待核");
  }
  if (!losses.length || losses.length > 100) gaps.add("受损项目缺失或超过单次报案范围");
  const binding = accepted?.binding;
  // 与保单批改前后和各次案件修订共享额度，不能因适配配置换版而重新给额度。
  const limitKey = policy && binding && hash([binding.provider, binding.merchantReference, policy.product.insurer.id, policy.limitId]);
  return { gaps: [...gaps], policy, binding, incidentAt, losses, limitKey, coordination: accepted?.dispatch.plan.coordination };
}
