/** 原行拆配与选前试算只取原投影；原数量、选中数量和取还分列，正式报价另行核对。 */
import type { WaitlistCandidate, WaitlistDemand } from "@rental-os/rental-core/clients/miniprogram";
import { formatMoney } from "../../core/money";

type Labels = {
  product(id: string): string; place(id: string): string; at(value: string): string; mode(value: WaitlistDemand["fulfillmentMode"]): string;
};
function candidateAllocationState(demand: WaitlistDemand, candidate: WaitlistCandidate): "missing" | "verified" | "conflict" {
  const raw = candidate.allocations;
  const originals = new Map(demand.lines.map(row => [row.lineId, row]));
  if (!demand.lines.length || originals.size !== demand.lines.length
    || !candidate.request.lines.length) return "conflict";
  const remaining = new Map<string, number>(), offered = new Map<string, number>(), allocated = new Map<string, number>();
  for (const line of demand.lines) {
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 1) return "conflict";
    remaining.set(line.lineId, line.quantity);
    const visited = new Set([line.lineId]);
    let parent = line.parentLineId;
    while (parent !== undefined) {
      const original = originals.get(parent);
      if (!original || visited.has(parent)) return "conflict";
      visited.add(parent);
      parent = original.parentLineId;
    }
  }
  for (const line of candidate.request.lines) {
    if (!line.itemGroupId || !Number.isSafeInteger(line.quantity) || line.quantity < 1) return "conflict";
    offered.set(line.itemGroupId, (offered.get(line.itemGroupId) ?? 0) + line.quantity);
  }
  const seen = new Set<string>();
  if (raw === undefined) return "missing";
  if (!Array.isArray(raw) || !raw.length) return "conflict";
  for (const value of raw) {
    const row: unknown = value;
    if (!row || typeof row !== "object" || !("lineId" in row) || typeof row.lineId !== "string"
      || !("itemGroupId" in row) || typeof row.itemGroupId !== "string" || !offered.has(row.itemGroupId)
      || !("quantity" in row) || typeof row.quantity !== "number" || !Number.isSafeInteger(row.quantity) || row.quantity < 1) return "conflict";
    const original = originals.get(row.lineId), key = JSON.stringify([row.lineId, row.itemGroupId]);
    if (!original || seen.has(key) || row.quantity > remaining.get(row.lineId)!
      || row.itemGroupId !== original.itemGroupId && !original.alternativeItemGroupIds?.includes(row.itemGroupId)
      || (original.pricingGroupId || original.usageQuantity !== undefined) && row.quantity !== original.quantity) return "conflict";
    seen.add(key);
    remaining.set(row.lineId, remaining.get(row.lineId)! - row.quantity);
    allocated.set(row.itemGroupId, (allocated.get(row.itemGroupId) ?? 0) + row.quantity);
  }
  if ([...remaining.values()].some(quantity => quantity !== 0) || allocated.size !== offered.size
    || [...offered].some(([id, quantity]) => !Number.isSafeInteger(quantity) || allocated.get(id) !== quantity)) return "conflict";
  return "verified";
}

export function duplicateServiceIds(rows: WaitlistDemand["services"]) {
  const seen = new Set<string>(), duplicates = new Set<string>();
  for (const row of rows ?? []) {
    if (!row?.serviceId) continue;
    if (seen.has(row.serviceId)) duplicates.add(row.serviceId);
    seen.add(row.serviceId);
  }
  return [...duplicates];
}

/** 按原服务编号核对唯一服务行，多份沿该行数量。旧版缺字段时保留原条件和待核提示。 */
function candidateServiceState(demand: WaitlistDemand, candidate: WaitlistCandidate): "missing" | "verified" | "conflict" | "duplicate" {
  const original = demand.services ?? [], selected = candidate.request.services ?? [];
  if (duplicateServiceIds(original).length || duplicateServiceIds(selected).length) return "duplicate";
  if (original.length !== selected.length) return "conflict";
  for (let index = 0; index < original.length; index++) {
    const row = original[index], next = selected[index];
    if (!row || !next || row.serviceId !== next.serviceId || !Number.isSafeInteger(row.quantity) || row.quantity < 1
      || next.quantity !== row.quantity || !!row.scheduledStartAt !== !!row.scheduledEndAt
      || !!next.scheduledStartAt !== !!next.scheduledEndAt) return "conflict";
    const start = Date.parse(row.scheduledStartAt ?? candidate.request.startAt), end = Date.parse(row.scheduledEndAt ?? candidate.request.endAt);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end
      || Date.parse(next.scheduledStartAt ?? candidate.request.startAt) !== start
      || Date.parse(next.scheduledEndAt ?? candidate.request.endAt) !== end
      || (next.serviceLocationId ?? candidate.request.fulfillmentLocationId) !== (row.serviceLocationId ?? candidate.request.fulfillmentLocationId)) return "conflict";
  }
  const preview = candidate.servicePreview;
  if (preview === undefined) return "missing";
  if (!Array.isArray(preview)) return "conflict";
  if (duplicateServiceIds(preview).length) return "duplicate";
  if (preview.length !== original.length) return "conflict";
  for (let index = 0; index < original.length; index++) {
    const row = original[index], actual = preview[index];
    if (!actual || actual.serviceId !== row.serviceId || actual.quantity !== row.quantity
      || typeof actual.scheduledStartAt !== "string" || typeof actual.scheduledEndAt !== "string"
      || Date.parse(actual.scheduledStartAt) !== Date.parse(row.scheduledStartAt ?? candidate.request.startAt)
      || Date.parse(actual.scheduledEndAt) !== Date.parse(row.scheduledEndAt ?? candidate.request.endAt)
      || !actual.serviceLocationId || actual.serviceLocationId !== (row.serviceLocationId ?? candidate.request.fulfillmentLocationId)) return "conflict";
  }
  return "verified";
}

export function candidateServicesMatchQuote(candidate: Pick<WaitlistCandidate, "servicePreview"> | undefined, snapshots: WaitlistCandidate["servicePreview"]) {
  if (Array.isArray(snapshots) && duplicateServiceIds(snapshots).length) return false;
  const preview = candidate?.servicePreview;
  if (preview === undefined) return true;
  return Array.isArray(preview) && Array.isArray(snapshots) && preview.length === snapshots.length
    && !duplicateServiceIds(preview).length
    && preview.every((row, index) => {
      const original = snapshots[index];
      return !!row && !!original && row.serviceId === original.serviceId && row.quantity === original.quantity
        && Date.parse(row.scheduledStartAt) === Date.parse(original.scheduledStartAt)
        && Date.parse(row.scheduledEndAt) === Date.parse(original.scheduledEndAt)
        && row.serviceLocationId === original.serviceLocationId;
    });
}

export function compareCandidate(demand: WaitlistDemand, candidate: WaitlistCandidate, labels: Labels) {
  const { product: productName, place, at, mode } = labels, { request } = candidate;
  const products = new Map(Array.from(new Set([
    ...demand.lines.flatMap(row => [row.itemGroupId, ...(row.alternativeItemGroupIds ?? [])]),
    ...request.lines.flatMap(row => row.itemGroupId ? [row.itemGroupId] : [])
  ]), id => [id, productName(id)]));
  const product = (id: string) => {
    const name = products.get(id) ?? productName(id);
    return [...products].some(([other, label]) => other !== id && label === name) ? name + " · " + id : name;
  };
  const parentLine = (id: string) => {
    const rows = demand.lines.filter(row => row.lineId === id);
    return rows.length === 1 ? "第 " + (demand.lines.indexOf(rows[0]) + 1) + " 行 · " + product(rows[0].itemGroupId) + " · " + id
      : "行归属待核实 · " + id;
  };
  const locations = (originalId: string, selectedId: string) => {
    const before = place(originalId), after = place(selectedId), changed = originalId !== selectedId;
    const sameName = changed && before === after;
    return { before: sameName ? before + " · " + originalId : before,
      after: sameName ? after + " · " + selectedId : after, changed };
  };
  const preview = candidate.pricePreview;
  const currency = typeof preview?.currency === "string" && /^[A-Z]{3}$/.test(preview.currency) ? preview.currency : undefined;
  const previewMoney = (value: unknown) => currency && typeof value === "number" && Number.isFinite(value)
    ? formatMoney(value, currency) + " " + currency : "待核实";
  const prices = preview ? [
    { label: "选前试算应付", value: previewMoney(preview.payableAmount) },
    { label: "选前试算押金", value: previewMoney(preview.depositAmount) },
    { label: "选前试算预授权", value: previewMoney(preview.preAuthAmount) }
  ] : [];
  const before = new Map<string, number>(), after = new Map<string, number>();
  for (const row of demand.lines) before.set(row.itemGroupId, (before.get(row.itemGroupId) ?? 0) + row.quantity);
  for (const row of request.lines) {
    if (row.itemGroupId) after.set(row.itemGroupId, (after.get(row.itemGroupId) ?? 0) + row.quantity);
  }
  const complete = request.lines.every(row => !!row.itemGroupId && Number.isSafeInteger(row.quantity) && row.quantity > 0);
  const quantities = Array.from(new Set([...before.keys(), ...after.keys()]), id => ({ id, name: product(id),
    before: String(before.get(id) ?? 0), after: complete ? String(after.get(id) ?? 0) : "待核实" }));
  const allocationState = candidateAllocationState(demand, candidate), allocationsComplete = allocationState === "verified";
  const originalModels = new Map(demand.lines.map(row => [row.lineId, row.itemGroupId]));
  const portions = new Map<string, string[]>();
  if (allocationsComplete) for (const row of candidate.allocations ?? []) {
    const label = originalModels.get(row.lineId) === row.itemGroupId ? "保留原型号" : "替换为";
    portions.set(row.lineId, [...(portions.get(row.lineId) ?? []), label + " · " + product(row.itemGroupId) + " × " + row.quantity]);
  }
  const allocations = demand.lines.map((row, index) => ({ id: row.lineId + ":" + index, lineId: row.lineId,
    title: "第 " + (index + 1) + " 行 · " + product(row.itemGroupId), before: row.quantity,
    parent: row.parentLineId ? parentLine(row.parentLineId) : "", parentAfter: row.parentLineId ? (allocationsComplete ? portions.get(row.parentLineId)?.join(" / ") ?? "待核实" : "待核实") : "",
    after: allocationsComplete ? portions.get(row.lineId)?.join(" / ") : "行归属待核实" }));
  const allocationNote = allocationsComplete ? "原数量与已选型号数量分别核对，跨型号数量不合计。"
    : allocationState === "conflict" ? "逐行拆配份额与原清单或报价清单不一致，请重新查货。"
      : "逐行拆配份额未提供或尚不完整，行归属待核实。请核对完整报价清单。";
  const serviceTime = (row: NonNullable<WaitlistDemand["services"]>[number] | undefined) => !row ? "待核实"
    : row.scheduledStartAt && row.scheduledEndAt ? "明确指定时段 · " + at(row.scheduledStartAt) + " — " + at(row.scheduledEndAt)
      : !row.scheduledStartAt && !row.scheduledEndAt ? "随租期" : "待核实";
  const servicePlace = (row: NonNullable<WaitlistDemand["services"]>[number] | undefined) => !row ? "待核实"
    : row.serviceLocationId ? "明确指定地点 · " + place(row.serviceLocationId) : "随领取地点";
  const serviceState = candidateServiceState(demand, candidate);
  const serviceNote = serviceState === "duplicate" ? "同一增值服务在一次报价中只能出现一行，请核对时段与地点，移除重复行并用数量表达多份。"
    : serviceState === "conflict" ? "附加服务安排与原需求或报价清单不一致，请重新查货。"
    : serviceState === "missing" && demand.services?.length ? "本版本未提供候选实际服务安排，请核对原条件及正式报价。" : "";
  const serviceTerms = (demand.services ?? []).flatMap((row, index) => {
    const selected = serviceState === "conflict" || serviceState === "duplicate" ? undefined : request.services?.[index];
    const title = "附加服务 " + (index + 1) + " · " + row.serviceId;
    const actual = serviceState === "verified" ? candidate.servicePreview?.[index] : undefined;
    const location = actual && locations(row.serviceLocationId ?? demand.fulfillmentLocationId, actual.serviceLocationId);
    return [
      { label: title + " · 数量", before: String(row.quantity), after: actual ? String(actual.quantity)
        : selected ? String(selected.quantity) + " · 原条件，实际待核" : "待核实", changed: false },
      { label: title + " · 服务时段", before: serviceTime(row), after: actual ? at(actual.scheduledStartAt) + " — " + at(actual.scheduledEndAt)
        : "实际服务时段待核实 · " + serviceTime(selected),
        changed: !!actual && (Date.parse(actual.scheduledStartAt) !== Date.parse(row.scheduledStartAt ?? demand.startAt)
          || Date.parse(actual.scheduledEndAt) !== Date.parse(row.scheduledEndAt ?? demand.endAt)) },
      { label: title + " · 服务地点", before: location
        ? (row.serviceLocationId ? "明确指定地点" : "随领取地点") + " · " + location.before : servicePlace(row),
        after: location ? location.after : "实际服务地点待核实 · " + servicePlace(selected), changed: location?.changed ?? false }
    ];
  });
  const terms = [
    { label: "起租时间", before: at(demand.startAt), after: at(request.startAt), changed: Date.parse(demand.startAt) !== Date.parse(request.startAt) },
    { label: "归还时间", before: at(demand.endAt), after: at(request.endAt), changed: Date.parse(demand.endAt) !== Date.parse(request.endAt) },
    { label: "履约方式", before: mode(demand.fulfillmentMode), after: mode(request.fulfillmentMode), changed: demand.fulfillmentMode !== request.fulfillmentMode },
    { label: "履约地点", ...locations(demand.fulfillmentLocationId, request.fulfillmentLocationId) },
    { label: "归还地点", ...locations(demand.returnLocationId ?? demand.fulfillmentLocationId, request.returnLocationId ?? request.fulfillmentLocationId) },
    ...serviceTerms,
    ...(demand.deliveryAddressId || request.deliveryAddressId ? [{ label: "送达地址编号", before: demand.deliveryAddressId || "未指定", after: request.deliveryAddressId || "未指定" }] : [])
  ].map(row => ({ ...row, changed: "changed" in row ? row.changed : row.before !== row.after }));
  const restrictions = [
    "可接受起租范围 · " + at(demand.earliestStartAt ?? demand.startAt) + " 至 " + at(demand.latestStartAt ?? demand.startAt),
    "允许的其他地点 · " + (demand.alternativeLocations?.length ? demand.alternativeLocations.map(row =>
      mode(row.fulfillmentMode) + " · " + place(row.fulfillmentLocationId) + " → " + place(row.returnLocationId ?? row.fulfillmentLocationId)).join(" / ") : "只接受原取还安排"),
    ...(demand.budget ? ["偏好预算 · " + formatMoney(demand.budget.amount, demand.budget.currency) + " " + demand.budget.currency] : [])
  ];
  const requirements = demand.lines.map((row, index) => {
    return { id: row.lineId + ":" + index, title: "第 " + (index + 1) + " 行 · " + product(row.itemGroupId) + " × " + row.quantity,
      text: [row.parentLineId && "必带附件所属行 · " + parentLine(row.parentLineId),
        row.pricingGroupId && "租赁选项 · " + row.pricingGroupId, row.pricingUnit && "计价单位 · " + row.pricingUnit,
        row.usageQuantity != null && "使用量 · " + row.usageQuantity,
        "必需规格 · " + (Object.entries(row.requirements ?? {}).map(([key, value]) => key + " = " + value).join(" · ") || "未另指定规格"),
        "允许替代 · " + (row.alternativeItemGroupIds?.length ? row.alternativeItemGroupIds.map(product).join("、") : "只接受原型号")
      ].filter(Boolean).join("\n") };
  });
  const differences = candidate.differences.map(text => {
    const index = demand.lines.findIndex(row => text.startsWith("行 " + row.lineId + " "));
    return index < 0 ? text : "第 " + (index + 1) + " 行 " + text.slice(("行 " + demand.lines[index].lineId + " ").length);
  }).join("\n");
  return { prices, allocations, allocationNote, serviceNote,
    canContinue: allocationState !== "conflict" && serviceState !== "conflict" && serviceState !== "duplicate",
    blockingReason: serviceState === "conflict" || serviceState === "duplicate" ? serviceNote : allocationState === "conflict" ? allocationNote : "",
    quantities, terms, requirements, restrictions, differences,
    basis: candidate.basis.join("\n"), zone: demand.timeZone, expires: at(candidate.expiresAt) };
}
