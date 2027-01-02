/** 逐行拆配和选前试算沿原投影；同型号数量、取还及硬条件分列，正式报价在原确认入口核对。 */
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, RecordDetailStack, RecordDisclosure, RecordFacts, Table, useCompactList } from "@rental-os/platform-admin/ui";
import type { WaitlistCandidate, WaitlistDemand } from "@rental-os/rental-core";
import { detailFulfillmentLabels } from "./orderDetailPresentation";
import { OrderMoney } from "./OrderDetailSummary";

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

export function WaitlistComparison({ demand, candidate, product: productName, place, at }: {
  demand: WaitlistDemand; candidate: WaitlistCandidate; product(id: string): string; place(id: string): string; at(value: string): string;
}) {
  const { t } = useLocale(), { compact } = useCompactList();
  const products = new Map(Array.from(new Set([
    ...demand.lines.flatMap(row => [row.itemGroupId, ...(row.alternativeItemGroupIds ?? [])]),
    ...candidate.request.lines.flatMap(row => row.itemGroupId ? [row.itemGroupId] : [])
  ]), id => [id, productName(id)]));
  const product = (id: string) => {
    const name = products.get(id) ?? productName(id);
    return [...products].some(([other, label]) => other !== id && label === name) ? name + " · " + id : name;
  };
  const parentLine = (id: string) => {
    const rows = demand.lines.filter(row => row.lineId === id);
    return rows.length === 1 ? t("第 {count} 行", { count: demand.lines.indexOf(rows[0]) + 1 }) + " · " + product(rows[0].itemGroupId) + " · " + id
      : t("行归属待核实") + " · " + id;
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
    ? <><OrderMoney value={value} currency={currency} /> {currency}</> : t("待核实");
  const before = new Map<string, number>(), after = new Map<string, number>();
  for (const row of demand.lines) before.set(row.itemGroupId, (before.get(row.itemGroupId) ?? 0) + row.quantity);
  for (const row of candidate.request.lines) {
    if (row.itemGroupId) after.set(row.itemGroupId, (after.get(row.itemGroupId) ?? 0) + row.quantity);
  }
  const complete = candidate.request.lines.every(row => !!row.itemGroupId && Number.isSafeInteger(row.quantity) && row.quantity > 0);
  const quantities = Array.from(new Set([...before.keys(), ...after.keys()]), id => ({ id, name: product(id),
    before: before.get(id) ?? 0, after: complete ? after.get(id) ?? 0 : t("待核实") }));
  const allocationState = candidateAllocationState(demand, candidate), allocationsComplete = allocationState === "verified";
  const originalModels = new Map(demand.lines.map(row => [row.lineId, row.itemGroupId]));
  const portions = new Map<string, string[]>();
  if (allocationsComplete) for (const row of candidate.allocations ?? []) {
    const label = t(originalModels.get(row.lineId) === row.itemGroupId ? "保留原型号" : "替换为");
    portions.set(row.lineId, [...(portions.get(row.lineId) ?? []), label + " · " + product(row.itemGroupId) + " × " + row.quantity]);
  }
  const allocations = demand.lines.map((row, index) => ({ id: row.lineId + ":" + index, lineId: row.lineId,
    line: index + 1 + " · " + product(row.itemGroupId), before: row.quantity,
    parent: row.parentLineId ? parentLine(row.parentLineId) : undefined, parentAfter: row.parentLineId && (allocationsComplete ? portions.get(row.parentLineId)?.join(" / ") : t("行归属待核实")),
    after: allocationsComplete ? portions.get(row.lineId)?.join(" / ") : t("行归属待核实") }));
  const { request } = candidate;
  const serviceState = candidateServiceState(demand, candidate);
  const serviceTime = (row: NonNullable<WaitlistDemand["services"]>[number] | undefined) => !row ? t("待核实")
    : row.scheduledStartAt && row.scheduledEndAt ? t("明确指定时段") + " · " + at(row.scheduledStartAt) + " — " + at(row.scheduledEndAt)
      : !row.scheduledStartAt && !row.scheduledEndAt ? t("随租期") : t("待核实");
  const servicePlace = (row: NonNullable<WaitlistDemand["services"]>[number] | undefined) => !row ? t("待核实")
    : row.serviceLocationId ? t("明确指定地点") + " · " + place(row.serviceLocationId) : t("随领取地点");
  const serviceTerms = (demand.services ?? []).flatMap((row, index) => {
    const selected = serviceState === "conflict" || serviceState === "duplicate" ? undefined : request.services?.[index];
    const actual = serviceState === "verified" ? candidate.servicePreview?.[index] : undefined;
    const location = actual && locations(row.serviceLocationId ?? demand.fulfillmentLocationId, actual.serviceLocationId);
    const key = "service:" + index, title = t("附加服务") + " " + (index + 1) + " · " + row.serviceId;
    return [
      { key: key + ":quantity", label: title + " · " + t("数量"), before: String(row.quantity), after: actual ? String(actual.quantity)
        : selected ? String(selected.quantity) + " · " + t("原条件，实际待核") : t("待核实"), changed: false },
      { key: key + ":time", label: title + " · " + t("服务时段"), before: serviceTime(row),
        after: actual ? at(actual.scheduledStartAt) + " — " + at(actual.scheduledEndAt) : t("实际服务时段待核实") + " · " + serviceTime(selected),
        changed: !!actual && (Date.parse(actual.scheduledStartAt) !== Date.parse(row.scheduledStartAt ?? demand.startAt)
          || Date.parse(actual.scheduledEndAt) !== Date.parse(row.scheduledEndAt ?? demand.endAt)) },
      { key: key + ":place", label: title + " · " + t("服务地点"), before: location
        ? t(row.serviceLocationId ? "明确指定地点" : "随领取地点") + " · " + location.before : servicePlace(row),
        after: location ? location.after : t("实际服务地点待核实") + " · " + servicePlace(selected),
        changed: location?.changed ?? false }
    ];
  });
  const terms = [
    { key: "start", label: "起租时间", before: at(demand.startAt), after: at(request.startAt), changed: Date.parse(demand.startAt) !== Date.parse(request.startAt) },
    { key: "end", label: "归还时间", before: at(demand.endAt), after: at(request.endAt), changed: Date.parse(demand.endAt) !== Date.parse(request.endAt) },
    { key: "mode", label: "履约方式", before: t(detailFulfillmentLabels[demand.fulfillmentMode]), after: t(detailFulfillmentLabels[request.fulfillmentMode]),
      changed: demand.fulfillmentMode !== request.fulfillmentMode },
    { key: "pickup", label: "履约地点", ...locations(demand.fulfillmentLocationId, request.fulfillmentLocationId) },
    { key: "return", label: "归还地点", ...locations(demand.returnLocationId ?? demand.fulfillmentLocationId, request.returnLocationId ?? request.fulfillmentLocationId) },
    ...serviceTerms,
    ...(demand.deliveryAddressId || request.deliveryAddressId ? [{ key: "address", label: "送达地址编号",
      before: demand.deliveryAddressId || t("未指定"), after: request.deliveryAddressId || t("未指定") }] : [])
  ].map(row => ({ ...row, changed: "changed" in row ? row.changed : row.before !== row.after }));
  return <RecordDetailStack>
    <strong>{t("选前试算")}</strong>
    {preview ? <RecordFacts items={[
      { key: "payable", label: t("选前试算应付"), value: previewMoney(preview.payableAmount) },
      { key: "deposit", label: t("选前试算押金"), value: previewMoney(preview.depositAmount) },
      { key: "preAuth", label: t("选前试算预授权"), value: previewMoney(preview.preAuthAmount) }
    ]} /> : <p className="muted">{t("未提供结构化选前试算金额，费用沿原说明及正式重报价核对。")}</p>}
    <RecordFacts items={[
      { key: "expiry", label: t("候选有效期至"), value: at(candidate.expiresAt) + " · " + demand.timeZone, wide: true }
    ]} />
    <p className="muted">{t("选择方案后须核对正式重报价及其有效期。查货不锁库存。")}</p>
    <Table rowKey="id" dataSource={allocations} pagination={false} scroll={{ x: "max-content" }}
      compactRow={compact ? row => <RecordFacts items={[
        { key: "line", label: t("原需求行"), value: row.line, wide: true },
        { key: "id", label: t("原行编号"), value: row.lineId, wide: true },
        ...(row.parent ? [{ key: "parent", label: t("附件所属行"), value: row.parent, wide: true },
          { key: "parentAfter", label: t("父行已选型号及数量"), value: row.parentAfter, wide: true }] : []),
        { key: "before", label: t("原数量"), value: row.before },
        { key: "after", label: t("已选型号及数量"), value: row.after, wide: true }
      ]} /> : undefined} columns={[
        { title: t("原需求行"), render: (_, row) => <div>{row.line}<div className="muted">{row.lineId}</div>
          {row.parent && <div className="muted">{t("附件所属行")} · {row.parent}</div>}</div> },
        { title: t("原数量"), dataIndex: "before" }, { title: t("已选型号及数量"), render: (_, row) => <div>{row.after}
          {row.parent && <div className="muted">{t("父行已选型号及数量")} · {row.parentAfter}</div>}</div> }
      ]} />
    {allocationsComplete ? <p className="muted">{t("原数量与已选型号数量分别核对，跨型号数量不合计。")}</p>
      : <Alert type="warning" title={t(allocationState === "conflict" ? "逐行拆配份额与原清单或报价清单不一致，请重新查货。"
        : "逐行拆配份额未提供或尚不完整，行归属待核实。请核对完整报价清单。")} />}
    <Table rowKey="id" dataSource={quantities} pagination={false} scroll={{ x: "max-content" }}
      compactRow={compact ? row => <RecordFacts items={[
        { key: "product", label: t("商品"), value: row.name, wide: true },
        { key: "before", label: t("原需求数量"), value: row.before }, { key: "after", label: t("本方案数量"), value: row.after }
      ]} /> : undefined} columns={[
        { title: t("商品"), dataIndex: "name" }, { title: t("原需求数量"), dataIndex: "before" }, { title: t("本方案数量"), dataIndex: "after" }
      ]} />
    <p className="muted">{t("营业时区")} · {demand.timeZone}</p>
    {serviceState === "duplicate" ? <Alert type="warning" title={t("同一增值服务在一次报价中只能出现一行，请核对时段与地点，移除重复行并用数量表达多份。")} />
      : serviceState === "conflict" ? <Alert type="warning" title={t("附加服务安排与原需求或报价清单不一致，请重新查货。")} />
      : serviceState === "missing" && !!demand.services?.length && <p className="muted">{t("本版本未提供候选实际服务安排，请核对原条件及正式报价。")}</p>}
    <Table rowKey="key" dataSource={terms} pagination={false} scroll={{ x: "max-content" }}
      compactRow={compact ? row => <RecordFacts items={[
        { key: "term", label: t("取还与服务安排"), value: t(row.label), wide: true },
        { key: "before", label: t("原需求"), value: row.before }, { key: "after", label: t("本方案"), value: row.after }
      ]} /> : undefined} columns={[
        { title: t("取还与服务安排"), render: (_, row) => t(row.label) }, { title: t("原需求"), dataIndex: "before" },
        { title: t("本方案"), render: (_, row) => <>{row.after}{row.changed && <span className="muted"> · {t("有变化")}</span>}</> }
      ]} />
    <RecordDisclosure title={t("原清单、硬条件与允许替代")}>
      <RecordFacts items={[
        { key: "window", label: t("可接受起租范围"), value: at(demand.earliestStartAt ?? demand.startAt) + " — " + at(demand.latestStartAt ?? demand.startAt), wide: true },
        { key: "locations", label: t("允许的其他地点"), value: demand.alternativeLocations?.length ? demand.alternativeLocations.map(row =>
          t(detailFulfillmentLabels[row.fulfillmentMode]) + " · " + place(row.fulfillmentLocationId) + " → " + place(row.returnLocationId ?? row.fulfillmentLocationId)).join(" / ") : t("只接受原取还安排"), wide: true },
        ...(demand.budget ? [{ key: "budget", label: t("偏好预算"), value: <OrderMoney value={demand.budget.amount} currency={demand.budget.currency} /> }] : [])
      ]} />
      {demand.lines.map((row, index) => <RecordFacts key={row.lineId + ":" + index} items={[
        { key: "line", label: t("需求行"), value: index + 1 + " · " + product(row.itemGroupId) + " × " + row.quantity, wide: true },
        ...(row.parentLineId ? [{ key: "parent", label: t("附件所属行"), value: parentLine(row.parentLineId), wide: true }] : []),
        ...(row.pricingGroupId ? [{ key: "option", label: t("租赁选项"), value: row.pricingGroupId }] : []),
        ...(row.pricingUnit ? [{ key: "unit", label: t("计价单位"), value: row.pricingUnit }] : []),
        ...(row.usageQuantity != null ? [{ key: "usage", label: t("使用量"), value: row.usageQuantity }] : []),
        { key: "specs", label: t("必需规格"), value: Object.entries(row.requirements ?? {}).map(([key, value]) => key + " = " + value).join(" · ") || t("未另指定规格"), wide: true },
        { key: "alternatives", label: t("允许替代"), value: row.alternativeItemGroupIds?.length ? row.alternativeItemGroupIds.map(product).join(" / ") : t("只接受原型号"), wide: true }
      ]} />)}
    </RecordDisclosure>
  </RecordDetailStack>;
}
