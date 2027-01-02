/** 逐行拆配和选前试算沿原投影；同型号数量、取还及硬条件分列，正式报价在原确认入口核对。 */
import type { PublicCatalogResponse, WaitlistCandidate, WaitlistDemand } from "@rental-os/rental-core/clients/website";
import { useSite } from "../SiteContext";
import { originalBookingModeLabel } from "../features/ai-native/booking-handoff";
import { wallTime } from "./DemandEditor";
import { knownMoney } from "../data/money";

type Props = { demand: WaitlistDemand; candidate: WaitlistCandidate; catalog?: PublicCatalogResponse; productName?(id: string): string | undefined };

export function candidateAllocationState(demand: WaitlistDemand, candidate: WaitlistCandidate): "missing" | "verified" | "conflict" {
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
export function candidateServiceState(demand: WaitlistDemand, candidate: WaitlistCandidate): "missing" | "verified" | "conflict" | "duplicate" {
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

export function CandidateComparison({ demand, candidate, catalog, productName }: Props) {
  const { language } = useSite(), en = language === "en";
  const pending = en ? "Pending verification" : "待核实";
  const preview = candidate.pricePreview;
  const previewMoney = (value: unknown) => {
    const amount = knownMoney(value, preview?.currency);
    return amount === null ? pending : amount + " " + preview?.currency;
  };
  const nameOf = (id: string) => {
    const original = productName?.(id), item = catalog?.items.find(row => row.id === id);
    return original ?? (item ? item.name + " · " + (item.code?.trim() || id) : (en ? "Product details unverified" : "商品资料待核") + " · " + id);
  };
  const products = new Map(Array.from(new Set([
    ...demand.lines.flatMap(row => [row.itemGroupId, ...(row.alternativeItemGroupIds ?? [])]),
    ...candidate.request.lines.flatMap(row => row.itemGroupId ? [row.itemGroupId] : [])
  ]), id => [id, nameOf(id)]));
  const product = (id: string) => {
    const name = products.get(id) ?? nameOf(id);
    return [...products].some(([other, label]) => other !== id && label === name) ? name + " · " + id : name;
  };
  const parentLine = (id: string) => {
    const rows = demand.lines.filter(row => row.lineId === id);
    return rows.length === 1 ? (en ? "Line " : "第 ") + (demand.lines.indexOf(rows[0]) + 1) + (en ? " · " : " 行 · ") + product(rows[0].itemGroupId) + " · " + id
      : (en ? "Line allocation unverified" : "行归属待核实") + " · " + id;
  };
  const place = (id: string) => catalog?.locations.find(row => row.id === id)?.name ?? id;
  const locations = (originalId: string, selectedId: string) => {
    const before = place(originalId), after = place(selectedId), changed = originalId !== selectedId;
    const sameName = changed && before === after;
    return { before: sameName ? before + " · " + originalId : before,
      after: sameName ? after + " · " + selectedId : after, changed };
  };
  const at = (value: string) => {
    try { return wallTime(value, demand.timeZone).replace("T", " "); }
    catch { return pending; }
  };
  const before = new Map<string, number>(), after = new Map<string, number>();
  for (const line of demand.lines) before.set(line.itemGroupId, (before.get(line.itemGroupId) ?? 0) + line.quantity);
  // 报价行可以合并多条原需求，也可以拆分替代。同型号汇总不能冒充逐行替换映射。
  for (const line of candidate.request.lines) {
    if (line.itemGroupId) after.set(line.itemGroupId, (after.get(line.itemGroupId) ?? 0) + line.quantity);
  }
  const complete = candidate.request.lines.every(line => !!line.itemGroupId && Number.isSafeInteger(line.quantity) && line.quantity > 0);
  const ids = Array.from(new Set([...before.keys(), ...after.keys()]));
  const allocationState = candidateAllocationState(demand, candidate), allocationsComplete = allocationState === "verified";
  const originalModels = new Map(demand.lines.map(row => [row.lineId, row.itemGroupId]));
  const portions = new Map<string, string[]>();
  if (allocationsComplete) for (const row of candidate.allocations ?? []) {
    const label = originalModels.get(row.lineId) === row.itemGroupId ? (en ? "Retained product" : "保留原型号") : (en ? "Replaced with" : "替换为");
    portions.set(row.lineId, [...(portions.get(row.lineId) ?? []), label + " · " + product(row.itemGroupId) + " × " + row.quantity]);
  }
  const allocations = demand.lines.map((row, index) => ({ id: row.lineId + ":" + index, lineId: row.lineId,
    title: (en ? "Line " + (index + 1) : "第 " + (index + 1) + " 行") + " · " + product(row.itemGroupId), before: row.quantity,
    parent: row.parentLineId ? parentLine(row.parentLineId) : undefined, parentAfter: row.parentLineId && (allocationsComplete ? portions.get(row.parentLineId)?.join(" / ") : pending),
    after: allocationsComplete ? portions.get(row.lineId)?.join(" / ") : (en ? "Line allocation unverified" : "行归属待核实") }));
  const { request } = candidate;
  const serviceState = candidateServiceState(demand, candidate);
  const serviceTime = (row: NonNullable<WaitlistDemand["services"]>[number] | undefined) => !row ? pending
    : row.scheduledStartAt && row.scheduledEndAt ? (en ? "Fixed time" : "明确指定时段") + " · " + at(row.scheduledStartAt) + " — " + at(row.scheduledEndAt)
      : !row.scheduledStartAt && !row.scheduledEndAt ? (en ? "Follows rental period" : "随租期") : pending;
  const servicePlace = (row: NonNullable<WaitlistDemand["services"]>[number] | undefined) => !row ? pending
    : row.serviceLocationId ? (en ? "Fixed location" : "明确指定地点") + " · " + place(row.serviceLocationId) : (en ? "Follows collection location" : "随领取地点");
  const serviceTerms = (demand.services ?? []).flatMap((row, index) => {
    const selected = serviceState === "conflict" || serviceState === "duplicate" ? undefined : request.services?.[index];
    const actual = serviceState === "verified" ? candidate.servicePreview?.[index] : undefined;
    const location = actual && locations(row.serviceLocationId ?? demand.fulfillmentLocationId, actual.serviceLocationId);
    const name = catalog?.services.find(item => item.id === row.serviceId)?.name;
    const title = (en ? "Service " : "附加服务 ") + (index + 1) + " · " + row.serviceId + (name ? " · " + name : "");
    return [
      { label: title + " · " + (en ? "Quantity" : "数量"), before: String(row.quantity), after: actual ? String(actual.quantity)
        : selected ? String(selected.quantity) + " · " + (en ? "Requested, actual unverified" : "原条件，实际待核") : pending, changed: false },
      { label: title + " · " + (en ? "Service period" : "服务时段"), before: serviceTime(row),
        after: actual ? at(actual.scheduledStartAt) + " — " + at(actual.scheduledEndAt) : (en ? "Actual service period unverified" : "实际服务时段待核实") + " · " + serviceTime(selected),
        changed: !!actual && (Date.parse(actual.scheduledStartAt) !== Date.parse(row.scheduledStartAt ?? demand.startAt)
          || Date.parse(actual.scheduledEndAt) !== Date.parse(row.scheduledEndAt ?? demand.endAt)) },
      { label: title + " · " + (en ? "Service location" : "服务地点"), before: location
        ? (row.serviceLocationId ? (en ? "Fixed location" : "明确指定地点") : (en ? "Follows collection location" : "随领取地点")) + " · " + location.before : servicePlace(row),
        after: location ? location.after : (en ? "Actual service location unverified" : "实际服务地点待核实") + " · " + servicePlace(selected),
        changed: location?.changed ?? false }
    ];
  });
  const terms = [
    { label: en ? "Rental starts" : "起租时间", before: at(demand.startAt), after: at(request.startAt), changed: Date.parse(demand.startAt) !== Date.parse(request.startAt) },
    { label: en ? "Rental ends" : "归还时间", before: at(demand.endAt), after: at(request.endAt), changed: Date.parse(demand.endAt) !== Date.parse(request.endAt) },
    { label: en ? "Fulfillment" : "履约方式", before: originalBookingModeLabel(demand.fulfillmentMode, en), after: originalBookingModeLabel(request.fulfillmentMode, en),
      changed: demand.fulfillmentMode !== request.fulfillmentMode },
    { label: en ? "Collection location" : "履约地点", ...locations(demand.fulfillmentLocationId, request.fulfillmentLocationId) },
    { label: en ? "Return location" : "归还地点", ...locations(demand.returnLocationId ?? demand.fulfillmentLocationId, request.returnLocationId ?? request.fulfillmentLocationId) },
    ...serviceTerms,
    ...(demand.deliveryAddressId || request.deliveryAddressId ? [{ label: en ? "Delivery address reference" : "送达地址编号",
      before: demand.deliveryAddressId || (en ? "Unspecified" : "未指定"), after: request.deliveryAddressId || (en ? "Unspecified" : "未指定") }] : [])
  ].map(row => ({ ...row, changed: "changed" in row ? row.changed : row.before !== row.after }));
  const difference = (text: string) => {
    const line = demand.lines.findIndex(row => text.startsWith("行 " + row.lineId + " "));
    return line < 0 ? text : (en ? "Line " : "第 ") + (line + 1) + (en ? " " : " 行 ")
      + text.slice(("行 " + demand.lines[line].lineId + " ").length);
  };
  return <>
    <section>
      <h5>{en ? "Estimate before selection" : "选前试算"}</h5>
      {preview ? <div className="wait-grid">
        <p>{en ? "Estimated payable before selection" : "选前试算应付"} · {previewMoney(preview.payableAmount)}</p>
        <p>{en ? "Estimated deposit before selection" : "选前试算押金"} · {previewMoney(preview.depositAmount)}</p>
        <p>{en ? "Estimated preauthorization before selection" : "选前试算预授权"} · {previewMoney(preview.preAuthAmount)}</p>
      </div> : <p>{en ? "Structured pre-selection amounts were not provided. Review the original notes and the formal requote."
        : "未提供结构化选前试算金额，费用沿原说明及正式重报价核对。"}</p>}
      <p>{en ? "Candidate valid until" : "候选有效期至"} · {at(candidate.expiresAt)} · {demand.timeZone}</p>
      <small>{en ? "Review the formal requote and its expiry after choosing an option. Availability checks do not reserve stock."
        : "选择方案后须核对正式重报价及其有效期。查货不锁库存。"}</small>
    </section>
    <div className="wait-comparison" role="region" aria-label={en ? "Allocation by original request line" : "逐行拆配核对"}>
      <table>
        <caption>{en ? "Allocation by original request line" : "逐行拆配核对"}</caption>
        <thead><tr><th scope="col">{en ? "Original request line" : "原需求行"}</th><th scope="col">{en ? "Requested quantity" : "原数量"}</th><th scope="col">{en ? "Selected products and quantities" : "已选型号及数量"}</th></tr></thead>
        <tbody>{allocations.map(row => <tr key={row.id}><th scope="row"><div>{row.title}</div><div><small>{row.lineId}</small></div>
          {row.parent && <div><small>{en ? "Parent line" : "附件所属行"} · {row.parent}</small></div>}</th>
          <td>{row.before}</td><td>{row.after}{row.parent && <div><small>{en ? "Selected parent products and quantities" : "父行已选型号及数量"} · {row.parentAfter}</small></div>}</td></tr>)}</tbody>
      </table>
      <p role={allocationsComplete ? undefined : "status"}>{allocationsComplete
        ? (en ? "Requested and selected quantities are shown separately. Quantities across different products are not added together." : "原数量与已选型号数量分别核对，跨型号数量不合计。")
        : allocationState === "conflict" ? (en ? "Line allocations conflict with the original or quoted items. Check availability again." : "逐行拆配份额与原清单或报价清单不一致，请重新查货。")
          : (en ? "Line allocation shares are unavailable or incomplete. Review the complete quoted items." : "逐行拆配份额未提供或尚不完整，行归属待核实。请核对完整报价清单。")}</p>
    </div>
    <div className="wait-comparison" role="region" aria-label={en ? "Compare quantities by product" : "按型号核对数量"}>
      <table>
        <caption>{en ? "Quantities by product" : "按型号核对数量"}</caption>
        <thead><tr><th scope="col">{en ? "Product" : "商品"}</th><th scope="col">{en ? "Requested" : "原需求"}</th><th scope="col">{en ? "This option" : "本方案"}</th></tr></thead>
        <tbody>{ids.map(id => <tr key={id}>
          <th scope="row">{product(id)}</th><td>{before.get(id) ?? 0}</td><td>{complete ? after.get(id) ?? 0 : pending}</td>
        </tr>)}</tbody>
      </table>
    </div>
    {serviceState === "duplicate" ? <p role="alert">{en
      ? "Each service ID can appear only once in a quote. Review its times and location, remove duplicate rows and use quantity for multiple units."
      : "同一增值服务在一次报价中只能出现一行，请核对时段与地点，移除重复行并用数量表达多份。"}</p> : serviceState === "conflict" ? <p role="alert">{en ? "Service arrangements conflict with the original request or quoted items. Check availability again."
      : "附加服务安排与原需求或报价清单不一致，请重新查货。"}</p> : serviceState === "missing" && !!demand.services?.length && <p>{en
        ? "This version provides no actual service schedule for the option. Review the original conditions and formal quote."
        : "本版本未提供候选实际服务安排，请核对原条件及正式报价。"}</p>}
    <div className="wait-comparison" role="region" aria-label={en ? "Compare collection, return and services" : "取还与服务安排"}>
      <table>
        <caption>{en ? "Collection, return and services" : "取还与服务安排"} · {demand.timeZone}</caption>
        <thead><tr><th scope="col">{en ? "Arrangement" : "项目"}</th><th scope="col">{en ? "Requested" : "原需求"}</th><th scope="col">{en ? "This option" : "本方案"}</th></tr></thead>
        <tbody>{terms.map(row => <tr key={row.label}><th scope="row">{row.label}</th><td>{row.before}</td><td>
          {row.after}{row.changed && <small> · {en ? "Changed" : "有变化"}</small>}
        </td></tr>)}</tbody>
      </table>
    </div>
    <details>
      <summary>{en ? "Required items, conditions and allowed alternatives" : "原清单、硬条件与允许替代"}</summary>
      <p>{en ? "Acceptable start window" : "可接受起租范围"} · {at(demand.earliestStartAt ?? demand.startAt)} — {at(demand.latestStartAt ?? demand.startAt)}</p>
      <p>{en ? "Other accepted locations" : "允许的其他地点"} · {demand.alternativeLocations?.length ? demand.alternativeLocations.map(row =>
        originalBookingModeLabel(row.fulfillmentMode, en) + " · " + place(row.fulfillmentLocationId) + " → " + place(row.returnLocationId ?? row.fulfillmentLocationId)).join(" / ")
        : (en ? "Original collection and return only" : "只接受原取还安排")}</p>
      {demand.budget && <p>{en ? "Preferred budget" : "偏好预算"} · {knownMoney(demand.budget.amount, demand.budget.currency) ?? pending} {demand.budget.currency}</p>}
      {demand.lines.map((line, index) => <div className="wait-condition" key={line.lineId + ":" + index}>
        <strong>{en ? "Line " : "第 "}{index + 1}{en ? "" : " 行"} · {product(line.itemGroupId)} × {line.quantity}</strong>
        {line.parentLineId && <p>{en ? "Required accessory for" : "必带附件所属行"} · {parentLine(line.parentLineId)}</p>}
        {line.pricingGroupId && <p>{en ? "Rental option" : "租赁选项"} · {catalog?.pricingGroups.find(row => row.id === line.pricingGroupId)?.name ?? line.pricingGroupId}</p>}
        {line.pricingUnit && <p>{en ? "Pricing unit" : "计价单位"} · {catalog?.pricingUnits.find(row => row.code === line.pricingUnit)?.label ?? line.pricingUnit}</p>}
        {line.usageQuantity != null && <p>{en ? "Usage quantity" : "使用量"} · {line.usageQuantity}</p>}
        <p>{en ? "Required specifications" : "必需规格"} · {Object.entries(line.requirements ?? {}).map(([key, value]) =>
          (catalog?.items.find(row => row.id === line.itemGroupId)?.attributeLabels?.[key] ?? key) + " = " + value).join(" · ")
          || (en ? "No additional specifications" : "未另指定规格")}</p>
        <p>{en ? "Allowed alternatives" : "允许替代"} · {line.alternativeItemGroupIds?.length ? line.alternativeItemGroupIds.map(product).join(" / ")
          : (en ? "Exact product required" : "只接受原型号")}</p>
      </div>)}
    </details>
    <div>
      <h5>{en ? "Quoted items in this option" : "本方案完整报价清单"}</h5>
      {request.lines.map((line, index) => <p key={index}>{index + 1} · {line.itemGroupId ? product(line.itemGroupId) : pending} × {line.quantity}
        {line.pricingGroupId && " · " + (catalog?.pricingGroups.find(row => row.id === line.pricingGroupId)?.name ?? line.pricingGroupId)}
        {line.pricingUnit && " · " + (catalog?.pricingUnits.find(row => row.code === line.pricingUnit)?.label ?? line.pricingUnit)}
        {line.usageQuantity != null && " · " + (en ? "Usage " : "使用量 ") + line.usageQuantity}</p>)}
      {request.services?.map((row, index) => <p key={row.serviceId + ":" + index}>
        {catalog?.services.find(item => item.id === row.serviceId)?.name ?? row.serviceId} × {row.quantity}
        {row.serviceLocationId && " · " + place(row.serviceLocationId)}
        {row.scheduledStartAt && " · " + at(row.scheduledStartAt)}{row.scheduledEndAt && " — " + at(row.scheduledEndAt)}
      </p>)}
    </div>
    <div><h5>{en ? "Server estimate and differences" : "服务端试算与差异"}</h5>
      {candidate.differences.map((text, index) => <p key={index}>{difference(text)}</p>)}
      <small>{en ? "The payable difference is shown after a fresh comparable quote is issued." : "可比应付差价在选择方案后的正式重报价中核对。"}</small>
    </div>
    <div><h5>{en ? "Availability and compatibility evidence" : "可租与兼容依据"}</h5>
      {candidate.basis.map((text, index) => <p key={index}>{text}</p>)}
    </div>
  </>;
}
