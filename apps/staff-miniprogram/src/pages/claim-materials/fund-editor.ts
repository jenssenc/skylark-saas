/** 员工分款表单只引用本案可核原款与损失，不计算应收、余额或分配建议。 */
import type { InspectionClaimFundLink, InspectionClaimFundsView } from "@rental-os/rental-core/clients/staff";
import { formatMoney } from "../../core/money";

type Line = NonNullable<InspectionClaimFundsView["allocation"]>["allocations"][number];
type Part = InspectionClaimFundLink["allocations"][number];
export const claimFundInstruments = { rental: "租金与费用", deposit: "押金", preauthorization: "预授权", insurance: "保险赔款" };
const directions: Record<Line["direction"], string> = { payment: "付款", recovery: "追回", receipt: "收款", refund: "退款", capture: "抵扣" };
const sourceKey = (source: Part["source"]) => JSON.stringify([source.inspectionId, source.exceptionIndex]);
const purposes = ["same_loss", "independent_cost"] as const;

export function claimFundDirectionText(line: Pick<Line, "instrument" | "direction">) {
  return line.instrument === "deposit" && line.direction === "refund" ? "退还已抵扣押金" : directions[line.direction] ?? "待核实";
}

function returnSource(view: InspectionClaimFundsView, line: Line) {
  const reference = line.original;
  if (line.direction !== "refund" || reference?.kind !== "customer_funding_event"
    || line.gaps.includes("original_fund_allocation_unverified")) return null;
  const matches = view.allocation?.allocations.filter(row => row.reference.kind === reference.kind
    && row.reference.eventId === reference.eventId && row.reference.version === reference.version) ?? [];
  if (matches.length !== 1) return null;
  const original = matches[0];
  // 原投影已核交易时序，端侧不以毫秒截断的时间另作裁定。
  return original.verified && !original.gaps.length && original.unassignedAmount === 0 && original.unrelatedAmount !== null
    && original.currency === line.currency && original.instrument === line.instrument
    && (line.instrument === "rental" && original.direction === "receipt"
      || line.instrument === "deposit" && original.direction === "capture") ? original : null;
}

function allowsReturnPart(original: Line | null, source: Part["source"], revision: number, purpose: Part["purpose"]) {
  return !!original?.allocations.some(row => sourceKey(row.source) === sourceKey(source)
    && row.inspectionRevision === revision && row.purpose === purpose && row.amount > 0);
}

export function canEditClaimFund(view: InspectionClaimFundsView, line: Line) {
  const allocation = view.allocation, reference = line.reference;
  return !!allocation && allocation.allocations.includes(line) && reference.kind === "customer_funding_event"
    && line.verified && allocation.losses.length > 0 && allocation.losses.every(loss => loss.currency === line.currency)
    && !allocation.gaps.includes("fund_links_unverified")
    && (line.direction !== "refund" && line.direction !== "recovery" || !!returnSource(view, line))
    && (!allocation.links.correctionRequired
      || allocation.links.links.some(row => row.input.reference.eventId === reference.eventId));
}

export function createClaimFundEditor(view: InspectionClaimFundsView, eventId: string) {
  const allocation = view.allocation;
  const line = allocation?.allocations.find(row => row.reference.kind === "customer_funding_event" && row.reference.eventId === eventId);
  if (!allocation || !line || !canEditClaimFund(view, line)) throw new Error("本原款或分款依据待核，请重新读取后办理。");
  const record = allocation.links.links.find(row => row.input.reference.eventId === eventId);
  const previous = record?.input;
  const changed = !!previous && (previous.reference.version !== line.reference.version || previous.allocations.some(part =>
    !allocation.losses.some(loss => sourceKey(loss.source) === sourceKey(part.source) && loss.inspectionRevision === part.inspectionRevision)));
  const prior = changed ? undefined : previous;
  const returning = line.direction === "refund", original = returnSource(view, line);
  return { eventId, currency: line.currency, sourceVersion: allocation.sourceVersion, revision: allocation.links.revision,
    amount: formatMoney(line.amount, line.currency), changed,
    facts: ["原资金事件 " + eventId, "原资金版本 " + line.reference.version,
      "账户 " + (claimFundInstruments[line.instrument] ?? "待核实") + " · 类型 " + claimFundDirectionText(line),
      "原发生时刻 " + line.occurredAt, "对应原款 " + (line.original?.kind === "customer_funding_event" ? line.original.eventId : "未提供"),
      ...(line.original ? ["对应原款版本 " + line.original.version] : []),
      "原款金额 " + formatMoney(line.amount, line.currency), "分款账当前修订 " + allocation.links.revision].join("\n"),
    returnFacts: original ? ["本次实退只关联对应原款已核的同项损失与用途。历次实退分别保留，累计限额由原账核验。",
      "对应原款已明确不归本案 " + formatMoney(original.unrelatedAmount, line.currency),
      ...original.allocations.map(part => "原检查 " + part.source.inspectionId + " · 异常项 " + (part.source.exceptionIndex + 1)
        + " · 修订 " + part.inspectionRevision + " · " + (part.purpose === "same_loss" ? "本项损失赔偿 "
          : part.purpose === "independent_cost" ? "独立费用 " : "用途待核 ") + formatMoney(part.amount, line.currency)
        + "\n原分款修订 " + (part.linkRevision ?? "待核实") + " · 合同依据 " + (part.contractReference ?? "待核实"))].join("\n") : "",
    previous: record ? ["该笔上次登记修订 " + record.revision, "原登记时刻 " + record.recordedAt,
      "原操作号 " + record.input.operationId, "原合同依据 " + record.input.contractReference,
      "已明确不归本案 " + formatMoney(record.input.unrelatedAmount, line.currency),
      ...record.input.allocations.map(part => "原检查 " + part.source.inspectionId + " · 异常项 " + (part.source.exceptionIndex + 1)
        + " · 修订 " + part.inspectionRevision + " · " + (part.purpose === "same_loss" ? "本项损失赔偿 " : "独立费用 ")
        + formatMoney(part.amount, line.currency))].join("\n") : "",
    unrelatedAmount: prior ? String(prior.unrelatedAmount) : "", contractReference: prior?.contractReference ?? "", reason: "",
    parts: allocation.losses.map(loss => ({ id: sourceKey(loss.source), source: loss.source, inspectionRevision: loss.inspectionRevision,
      sameLossAllowed: !returning || allowsReturnPart(original, loss.source, loss.inspectionRevision, "same_loss"),
      independentCostAllowed: !returning || allowsReturnPart(original, loss.source, loss.inspectionRevision, "independent_cost"),
      label: "原检查 " + loss.source.inspectionId + " · 异常项 " + (loss.source.exceptionIndex + 1) + " · 修订 " + loss.inspectionRevision,
      facts: "原核损 " + formatMoney(loss.assessed, line.currency, { missing: "待核实" })
        + " · 原客户应收 " + formatMoney(loss.customerCharge, line.currency, { missing: "待核实" }),
      same_loss: prior?.allocations.find(part => sourceKey(part.source) === sourceKey(loss.source) && part.purpose === "same_loss")?.amount.toString() ?? "",
      independent_cost: prior?.allocations.find(part => sourceKey(part.source) === sourceKey(loss.source) && part.purpose === "independent_cost")?.amount.toString() ?? "" })) };
}
export type ClaimFundEditor = ReturnType<typeof createClaimFundEditor>;

function readAmount(value: string) {
  if (!/^\d{1,10}(?:\.\d{1,2})?$/u.test(value.trim()) || Number(value) > 9999999999.99)
    throw new Error("请输入原币种下至多两位小数的非负金额。");
  return Number(value);
}

export function claimFundInput(view: InspectionClaimFundsView, editor: ClaimFundEditor, operationId: string): InspectionClaimFundLink {
  const allocation = view.allocation;
  const line = allocation?.allocations.find(row => row.reference.kind === "customer_funding_event" && row.reference.eventId === editor.eventId);
  if (!allocation || !line || line.reference.kind !== "customer_funding_event" || !canEditClaimFund(view, line)
    || editor.sourceVersion !== allocation.sourceVersion || editor.revision !== allocation.links.revision)
    throw new Error("原资金或分款修订已变化，请重新读取。");
  const contractReference = editor.contractReference.trim(), reason = editor.reason.trim();
  if (!contractReference || contractReference.length > 1000 || !reason || reason.length > 1000)
    throw new Error("请填写本次原合同依据和办理原因。");
  const portions: Part[] = [];
  const returning = line.direction === "refund" || line.direction === "recovery", original = returnSource(view, line);
  for (const part of editor.parts) {
    const loss = allocation.losses.find(row => sourceKey(row.source) === part.id && row.inspectionRevision === part.inspectionRevision);
    if (!loss || sourceKey(part.source) !== part.id) throw new Error("原损失修订已变化，请重新读取。");
    for (const purpose of purposes) {
      if (!part[purpose].trim()) continue;
      const amount = readAmount(part[purpose]);
      if (amount > 0) {
        if (returning && !allowsReturnPart(original, loss.source, loss.inspectionRevision, purpose))
          throw new Error("本次实退只能关联对应原款已核的同项损失与用途，请重新读取原款。");
        portions.push({ source: loss.source, inspectionRevision: loss.inspectionRevision, amount, purpose });
      }
    }
  }
  return { operationId, expectedRevision: allocation.links.revision, sourceVersion: allocation.sourceVersion,
    reference: line.reference, currency: line.currency, unrelatedAmount: readAmount(editor.unrelatedAmount),
    allocations: portions, contractReference, reason, confirmed: true };
}
