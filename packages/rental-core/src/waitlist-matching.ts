/** 候补只枚举本人明确接受的完整方案。原报价、资格、实际容量由同仓运行服务核验。 */
import { BadRequestException, ConflictException, ForbiddenException, HttpException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { getRequestLocationIds } from "@rental-os/platform-server/request-identity";
import { getRentalHumanRequestIdentity } from "./server-fact-context";
import { CapabilityBlockedException } from "./capability-runtime";
import type { ClientCreateQuoteRequest } from "./client-contracts";
import type { RentalHttpApplications } from "./http-applications";
import { RentalCategoryCode, type RentalAvailabilityRequest, type RentalAvailabilityResult, type RentalItemGroup,
  type RentalQuoteSnapshotV1 } from "./contracts";
import type { RentalAvailabilitySnapshot } from "./postgres-core-facts";
import { WaitlistCleaningUnverified, waitlistMatchingCatalog, type WaitlistHold } from "./postgres-waitlist-matching";
import { demandSchema, parseWait, waitLocations } from "./waitlist-validation";
import { compatibleWaitlistPlan, fitsWaitlistLine, rejectWaitlistCapability, waitlistPricing } from "./waitlist-matching-compatibility";
import { waitlistTimes as times } from "./waitlist-matching-time";
import { waitlistQuoteServicePreview } from "./waitlist-matching-services";
import { waitlistQualificationDifferences, waitlistQuoteQualificationRule } from "./waitlist-matching-qualification";
import { createWaitlistSpecificationReader, WAITLIST_SPECIFICATION_ID_VERSION,
  type WaitlistSpecificationBasis } from "./waitlist-matching-specifications";
import type { RentalBusinessContext } from "./configuration-basis";
import { bufferedRentalPeriod } from "./occupancy";
import { readWaitPricePreview } from "./waitlist-price-preview";
import { readWaitServicePreview } from "./waitlist-service-preview";
import type { WaitlistCandidate, WaitlistDemand, WaitlistInventoryLine, WaitlistLine, WaitlistMatch, WaitlistShortage } from "./waitlist";

export interface WaitlistMatchInput {
  tenantId: string;
  workspaceId: string;
  customerId: string;
  demand: WaitlistDemand;
  intentId?: string;
  revision?: number;
  expiresAt?: string;
}
export interface WaitlistPlan {
  kind: WaitlistCandidate["kind"];
  request: ClientCreateQuoteRequest;
  /** 一份原需求可部分换型，几份原需求也可共用一个报价行。附件仍按原行核对。 */
  selections: Selection[];
  sourceLines: string[][];
  differences: string[];
}

const recoveryText = {
  awaitingReturn: "实物归还或仓库验收尚待确认，恢复时间待核实",
  turnaround: "部分库存仍在周转，恢复时间待核实",
  partialCleaning: "清洁库存仅部分恢复，剩余恢复时间待核实",
  restricted: "部分库存尚未解除限制，恢复时间待核实",
  reserved: "部分库存仍被预占，恢复时间待核实"
} as const;
type RecoveryEvidence = Set<keyof typeof recoveryText | "missingAssignment">;

/** 每个库存池只报一次缺口，索引回指所有共用该池的实际报价行。 */
export interface WaitlistDeficit {
  itemGroupId: string; missingQuantity: number; indexes: number[];
  recovery?: RecoveryEvidence;
}

/** 只解释本池已经参与原可用量核算的限制。预约截止、计划归还和周转结束均不产生未来恢复凭据。 */
export function waitlistRecoveryEvidence(pool: RentalAvailabilitySnapshot, hold: WaitlistHold | undefined,
  group: Pick<RentalItemGroup, "id" | "inventoryMode">, request: RentalAvailabilityRequest): RecoveryEvidence {
  const evidence: RecoveryEvidence = new Set();
  const { locationId } = request;
  const from = Date.parse(request.startAt), to = Date.parse(request.endAt);
  const consumable = group.inventoryMode === "consumable";
  const controlled = new Set<string>();
  for (const row of pool.reservations) {
    if (row.itemGroupId !== group.id || row.locationId !== locationId || row.quantity <= 0) continue;
    // 同批其他档期也在快照中。耗材沿原库存规则合计全部未释放份额，不等待归还。
    if (!consumable && (Date.parse(row.startAt) >= to || Date.parse(row.endAt) <= from)) continue;
    if (row.source === "asset_control") {
      evidence.add("restricted");
      for (const id of row.assetIds ?? []) controlled.add(id);
    } else if (!consumable && row.awaitingReturn) evidence.add("awaitingReturn");
    else evidence.add("reserved");
  }
  if (hold?.locationId === locationId) {
    if (hold.turnaround) evidence.add("turnaround");
    if (hold.partialCleaning) evidence.add("partialCleaning");
    if (!hold.turnaround && !hold.partialCleaning) evidence.add("restricted");
  }
  if (group.inventoryMode === "serialized") for (const asset of pool.assets) {
    if (asset.itemGroupId !== group.id || asset.locationId !== locationId) continue;
    // 同一件有独立的阻租依据时，缺原分配不会再使该档期待核。永久停用也不能解释为待恢复。
    if (asset.id && controlled.has(asset.id)) continue;
    if (asset.waitlistHold) evidence.add(asset.waitlistHold);
    else if (asset.status === "maintenance") evidence.add("restricted");
  }
  return evidence;
}

function recoveryReasons(evidence?: RecoveryEvidence) {
  const reasons = Object.entries(recoveryText).filter(([key]) => evidence?.has(key as keyof typeof recoveryText))
    .map(([, text]) => text);
  return reasons.length ? reasons : ["当前可用库存不足，补足时间待核实"];
}

/** 同一位客户、同一取货店的相邻方案在同一次只读事务内核对，限制持锁及等待时间。 */
export const WAITLIST_SUPPLY_BATCH_SIZE = 4;

const iso = (time: number) => new Date(time).toISOString();
const maxPlans = 32;
const maxCandidates = 8;
const maxQuoteGroups = 100;
const preference = { original: 0, reschedule: 1, location: 2, substitute: 3 } as const;

type Selection = { original: WaitlistLine; itemGroupId: string; quantity: number };
type DefaultUnit = ReturnType<typeof waitlistPricing>["defaultUnit"];

function selectionShape(rows: readonly Selection[]) {
  const sources = new Set<string>(), changed = new Set<string>();
  const keptModels = new Set<string>(), changedModels = new Set<string>();
  let partial = false, changedQuantity = 0;
  for (const { original, itemGroupId, quantity } of rows) {
    if (sources.has(original.lineId)) partial = true;
    sources.add(original.lineId);
    if (itemGroupId !== original.itemGroupId) {
      changed.add(original.lineId);
      changedModels.add(original.itemGroupId);
      changedQuantity += quantity;
    } else keptModels.add(original.itemGroupId);
  }
  // 同型号可能来自一条数量行或多条独立原行，混配展示须同时覆盖两种原清单。
  const keepsOriginalPart = [...keptModels].some(id => changedModels.has(id));
  return { partial, keepsOriginalPart, changedLines: changed.size, changedQuantity };
}

/** 搜索覆盖与展示共用变更维度，改期换店和多行部分换型分别轮到。 */
function planComparison(demand: WaitlistDemand, plan: WaitlistPlan) {
  const shape = selectionShape(plan.selections);
  const shift = Math.abs(Date.parse(plan.request.startAt) - Date.parse(demand.startAt));
  const moved = placeKey(plan.request) !== placeKey(demand);
  const window = JSON.stringify([placeKey(plan.request), plan.request.startAt]);
  const family = JSON.stringify([plan.kind, shift > 0, moved, shape.partial, shape.changedLines > 1]);
  return { ...shape, shift, moved, window, family };
}
function* selections(line: WaitlistLine, models: string[], quantity = line.quantity): Generator<Selection[]> {
  // 优先保留首选型号，再轮询整行替代。原型号被排除后，仍须优先尝试备选之间的部分拆配。
  const split = quantity > 1 && line.usageQuantity === undefined && !line.pricingGroupId;
  for (const itemGroupId of models) {
    if (split && itemGroupId !== models[0])
      yield [{ original: line, itemGroupId: models[0], quantity: quantity - 1 }, { original: line, itemGroupId, quantity: 1 }];
    yield [{ original: line, itemGroupId, quantity }];
  }
  if (!split || models.length < 2) return;
  for (let replaced = 1; replaced < quantity; replaced++) {
    for (let i = 0; i < models.length - 1; i++) {
      if (replaced === 1 && i === 0) continue;
      for (const rest of selections(line, models.slice(i + 1), replaced)) {
        yield [{ original: line, itemGroupId: models[i], quantity: quantity - replaced }, ...rest];
      }
    }
  }
}

/** 同一价组只准一行。先交集每份原需求许可且满足硬条件的型号，保留各自附件和数量。 */
function* pricedSelections(lines: WaitlistLine[], models: string[]): Generator<Selection[]> {
  for (const itemGroupId of models) yield lines.map(original => ({ original, itemGroupId, quantity: original.quantity }));
}

function selectionStreams(lines: WaitlistLine[], fits: ((line: WaitlistLine, id: string) => boolean) | undefined,
  explain?: (reason: string) => void, defaultUnit?: DefaultUnit) {
  const prices = new Map<string, { lines: WaitlistLine[]; models: string[] }>();
  const families: Array<{ lines: WaitlistLine[]; models: string[] }> = [];
  for (const line of lines) {
    const models = [...new Set([line.itemGroupId, ...line.alternativeItemGroupIds ?? []])].filter(id => !fits || fits(line, id));
    if (!models.length) return;
    if (line.quantity > 1 && models.length > 1) {
      if (line.pricingGroupId) explain?.("同一定价分组只能按一个型号报价，已保留整行选型");
      else if (line.usageQuantity !== undefined) explain?.("同一份用量不能拆分计价，已保留整行选型");
      else explain?.("按型号拆配须逐型号使用独立价目，所属定价分组的价格仅用于显式选择该组的报价行");
    }
    const price = line.pricingGroupId && prices.get(line.pricingGroupId);
    if (!price) {
      const family = { lines: [line], models };
      families.push(family);
      if (line.pricingGroupId) prices.set(line.pricingGroupId, family);
      continue;
    }
    const first = price.lines[0];
    const common = price.models.filter(id => models.includes(id));
    const unit = defaultUnit?.(line.pricingGroupId);
    if (!common.length || (first.pricingUnit ?? unit) !== (line.pricingUnit ?? unit)
      || first.usageQuantity !== undefined || line.usageQuantity !== undefined) {
      explain?.("同一定价分组的需求行缺少可合并报价的共同型号或计价条件");
      return;
    }
    if (first.itemGroupId !== line.itemGroupId) explain?.("同一定价分组只能按一个型号报价，已保留各行共同接受的型号");
    price.lines.push(line);
    price.models = common;
  }
  return families.map(({ lines, models }) => lines.length === 1 ? selections(lines[0], models) : pricedSelections(lines, models));
}

/** 原报价对每个型号或定价组只接受一行。仅合计同一实际型号、同一计价依据的件数。 */
function quoteLines(selected: Selection[], defaultUnit?: DefaultUnit) {
  const lines: ClientCreateQuoteRequest["lines"] = [];
  const sourceLines: string[][] = [];
  const indexes = new Map<string, number>();
  for (const { itemGroupId, quantity, original } of selected) {
    const { lineId, pricingGroupId, pricingUnit, usageQuantity } = original;
    const key = pricingGroupId ? "price:" + pricingGroupId : "model:" + itemGroupId;
    const index = indexes.get(key);
    if (index !== undefined) {
      const line = lines[index];
      const unit = defaultUnit?.(pricingGroupId);
      if (line.itemGroupId !== itemGroupId || line.pricingGroupId !== pricingGroupId
        || (line.pricingUnit ?? unit) !== (pricingUnit ?? unit)
        || line.usageQuantity !== undefined || usageQuantity !== undefined) return;
      // 一行显式选择默认单位，另一行省略时可合报。保留显式要求，试算仍要逐行对回。
      if (pricingUnit) line.pricingUnit = pricingUnit;
      line.quantity += quantity;
      sourceLines[index].push(lineId);
    } else {
      indexes.set(key, lines.length);
      lines.push({ itemGroupId, quantity, ...(pricingGroupId ? { pricingGroupId } : {}),
        ...(pricingUnit ? { pricingUnit } : {}), ...(usageQuantity !== undefined ? { usageQuantity } : {}) });
      sourceLines.push([lineId]);
    }
  }
  if (lines.length <= maxQuoteGroups) return { lines, sourceLines };
}

/** 首选和首轮联动各保留一个入口，再按较少变更展开，完整选择向量去重。 */
function* combinations<T>(streams: Generator<T>[], onLimit?: () => void): Generator<T[]> {
  // 预算限制的是整单方案数。只在队列扩展到某一行时取下一种搭配，避免每行都预生成整份预算。
  const choices: { stream: Generator<T>; options: T[] }[] = [];
  for (const stream of streams) {
    const first = stream.next();
    if (first.done) return;
    choices.push({ stream, options: [first.value] });
  }
  const root = streams.map(() => 0);
  const seen = new Set<string>([JSON.stringify(root)]);
  yield choices.map(choice => choice.options[0]);
  // 多行都有备选时，先为整套改配与部分换型的首轮联动保留一份方案。
  // 每行只预读一个后继，后续仍按原队列有界展开并交原报价裁定。
  const coordinated = choices.map(({ stream, options }) => {
    const next = stream.next();
    if (next.done) return 0;
    options.push(next.value);
    return 1;
  });
  const together = JSON.stringify(coordinated);
  if (!seen.has(together)) {
    seen.add(together);
    yield coordinated.map((choice, i) => choices[i].options[choice]);
  }
  const queue = [{ indexes: root, first: 0 }];
  let limited = false;
  for (const { indexes, first } of queue) {
    const key = JSON.stringify(indexes);
    if (!seen.has(key)) {
      seen.add(key);
      yield indexes.map((choice, i) => choices[i].options[choice]);
    }
    for (let i = first; i < streams.length && !limited; i++) {
      const { stream, options } = choices[i];
      if (indexes[i] + 1 === options.length) {
        const option = stream.next();
        if (option.done) continue;
        options.push(option.value);
      }
      const next = indexes.slice();
      next[i]++;
      // 看见尚未展开的实际后继才报告截断，恰好枚举完的边界仍算已查完。
      if (queue.length > maxPlans) {
        if (!seen.has(JSON.stringify(next))) {
          limited = true;
          onLimit?.();
        }
      } else queue.push({ indexes: next, first: i });
    }
  }
}

type Place = Pick<WaitlistDemand, "fulfillmentMode" | "fulfillmentLocationId" | "returnLocationId">;
function placeKey(place: Place) {
  return JSON.stringify([place.fulfillmentMode, place.fulfillmentLocationId, place.returnLocationId ?? place.fulfillmentLocationId]);
}

function planDifferences(demand: WaitlistDemand, request: ClientCreateQuoteRequest, selections: Selection[], legacyDetails = false) {
  const { startAt, endAt, fulfillmentMode, fulfillmentLocationId, returnLocationId } = request;
  const differences: string[] = [];
  if (Date.parse(startAt) !== Date.parse(demand.startAt))
    differences.push(`取还时间由 ${demand.startAt} 至 ${demand.endAt} 改为 ${startAt} 至 ${endAt}（UTC）`);
  if (placeKey(request) !== placeKey(demand))
    differences.push(legacyDetails
      ? `履约 ${fulfillmentMode}，领取 ${fulfillmentLocationId}，归还 ${returnLocationId ?? fulfillmentLocationId}`
      : `履约由 ${demand.fulfillmentMode}（领取 ${demand.fulfillmentLocationId}，归还 ${demand.returnLocationId ?? demand.fulfillmentLocationId}）`
        + `改为 ${fulfillmentMode}（领取 ${fulfillmentLocationId}，归还 ${returnLocationId ?? fulfillmentLocationId}）`);
  for (const { original, quantity, itemGroupId } of selections) {
    if (itemGroupId !== original.itemGroupId)
      differences.push(`行 ${original.lineId} 的 ${quantity} 件由 ${original.itemGroupId} 改为 ${itemGroupId}`);
    else if (quantity < original.quantity) differences.push(`行 ${original.lineId} 保留原型号 ${itemGroupId} ×${quantity}`);
  }
  return differences;
}

/** 枚举与已选复核共用原取还、地址、服务和计价行，避免复核时补出另一份请求。 */
function planRequest(demand: WaitlistDemand, place: Place, start: number, end: number,
  lines: ClientCreateQuoteRequest["lines"]): ClientCreateQuoteRequest {
  const { fulfillmentLocationId, fulfillmentMode, returnLocationId } = place;
  return { startAt: iso(start), endAt: iso(end), fulfillmentLocationId, fulfillmentMode,
    ...(returnLocationId ? { returnLocationId } : {}),
    ...(demand.deliveryAddressId && ["delivery", "onsite_delivery"].includes(fulfillmentMode)
      ? { deliveryAddressId: demand.deliveryAddressId } : {}),
    ...(demand.services ? { services: structuredClone(demand.services) } : {}), lines };
}

/** 已选窗口仍须落在原许可、期限和连续租长内，复核时直接使用保存的实际取还时刻。 */
function selectedWaitlistWindow(demand: WaitlistDemand, selected: WaitlistCandidate, observed: number,
  accepts?: (place: Place) => boolean, explain?: (reason: string) => void) {
  const rejected = (reason: string) => { explain?.(reason); return undefined; };
  const { request } = selected;
  if (!request || !Array.isArray(request.lines) || !request.lines.length || request.lines.length > maxQuoteGroups
    || typeof selected.candidateId !== "string" || !isWaitlistCandidateId(selected.candidateId))
    return rejected("已选方案的完整取还请求或候选版本资料无法核回，请保留原选择核对");
  const start = Date.parse(request.startAt), end = Date.parse(request.endAt);
  const originalObservation = Date.parse(selected.observedAt), expires = Date.parse(selected.expiresAt);
  if (![start, end, originalObservation, expires].every(Number.isFinite) || originalObservation > observed)
    return rejected("已选方案的原观察、取还时刻或有效期资料无法核回，请保留原选择核对");
  if (expires <= observed) return rejected("已选方案已超过原有效期，请保留原选择并重新确认");
  if (start <= observed) return rejected("已选方案的领取时刻已过，请核对原选择的实际取还时段");
  if (start < Date.parse(demand.earliestStartAt ?? demand.startAt) || start > Date.parse(demand.latestStartAt ?? demand.startAt))
    return rejected("已选方案的领取时刻超出原许可的弹性窗口，请核对原选择");
  if (end - start !== Date.parse(demand.endAt) - Date.parse(demand.startAt))
    return rejected("已选方案未保留原需求的连续租期，请核对原选择");
  if (expires > start) return rejected("已选方案的原有效期晚于领取时刻，依据尚待核实，请保留原选择");
  const place = [demand, ...demand.alternativeLocations ?? []].find(row => placeKey(row) === placeKey(request));
  if (!place) return rejected("已选方案的领取、归还地点或履约方式超出原许可范围，请核对原选择");
  if (accepts && !accepts(place)) return rejected("已选方案的取还地点或履约方式当前不可承接，请核对原选择");
  return { place, start, end };
}

/** 仅从服务端保存的逐原行分配重建一份方案。所有需量、许可和报价行须完整对回原需求。 */
function selectedWaitlistPlan(demand: WaitlistDemand, selected: WaitlistCandidate, observed: number,
  fits: (line: WaitlistLine, id: string) => boolean, accepts: (place: Place) => boolean, defaultUnit: DefaultUnit,
  markUnverified: () => void, explain?: (reason: string) => void): WaitlistPlan | undefined {
  // 结构依据无法重建时保留待核，交易侧据此保留原操作及选择。
  const unverified = (reason = "已选方案的逐原行分配资料无法完整核回，请保留原选择核对") => {
    markUnverified();
    explain?.(reason);
    return undefined;
  };
  const { request, allocations } = selected;
  if (!request || !Array.isArray(request.lines) || !request.lines.length || request.lines.length > maxQuoteGroups
    || !Number.isFinite(Date.parse(request.startAt)) || !Number.isFinite(Date.parse(request.endAt))
    || Date.parse(selected.observedAt) > observed || !Array.isArray(allocations) || !allocations.length
    || allocations.length > demand.lines.reduce((sum, line) => sum + new Set([line.itemGroupId, ...line.alternativeItemGroupIds ?? []]).size, 0)) return unverified();
  const window = selectedWaitlistWindow(demand, selected, observed, accepts, explain);
  if (!window) return;
  const { start, end, place } = window;
  const originals = new Map(demand.lines.map(line => [line.lineId, line]));
  const remaining = new Map(demand.lines.map(line => [line.lineId, line.quantity]));
  const seen = new Map<string, Set<string>>();
  const selections: Selection[] = [];
  for (const allocation of allocations) {
    if (!allocation || !Number.isSafeInteger(allocation.quantity) || allocation.quantity <= 0) return unverified();
    const original = originals.get(allocation.lineId);
    if (!original || allocation.quantity > remaining.get(original.lineId)!
      || allocation.itemGroupId !== original.itemGroupId && !original.alternativeItemGroupIds?.includes(allocation.itemGroupId)
      || (original.pricingGroupId || original.usageQuantity !== undefined) && allocation.quantity !== original.quantity) return unverified();
    if (!fits(original, allocation.itemGroupId)) return;
    const models = seen.get(original.lineId) ?? new Set<string>();
    if (models.has(allocation.itemGroupId)) return unverified();
    models.add(allocation.itemGroupId);
    seen.set(original.lineId, models);
    remaining.set(original.lineId, remaining.get(original.lineId)! - allocation.quantity);
    selections.push({ original, itemGroupId: allocation.itemGroupId, quantity: allocation.quantity });
  }
  if ([...remaining.values()].some(quantity => quantity !== 0))
    return unverified("已选方案的逐原行分配数量与原需求不一致，请保留原选择核对");
  const priced = quoteLines(selections, defaultUnit);
  if (!priced) return unverified("已选方案的价组、计价单位或用量无法按原清单合并报价，请保留原选择核对");
  const rebuilt = planRequest(demand, place, start, end, priced.lines);
  if (requestFingerprint(rebuilt) !== requestFingerprint(request))
    return unverified("已选方案的完整计价行、服务时地或地址与原需求无法核回，请保留原选择核对");
  const kind = selections.some(row => row.itemGroupId !== row.original.itemGroupId) ? "substitute"
    : placeKey(place) !== placeKey(demand) ? "location" : start !== Date.parse(demand.startAt) ? "reschedule" : "original";
  if (kind !== selected.kind) return unverified("已选方案的改期、换店或换型类型无法核回，请保留原选择核对");
  return { kind, request: rebuilt, selections, sourceLines: priced.sourceLines, differences: planDifferences(demand, rebuilt, selections) };
}

function searchWindows(demand: WaitlistDemand, starts: number[], accepts?: (place: Place) => boolean) {
  const original = !accepts || accepts(demand);
  const seen = new Set([placeKey(demand)]);
  const alternatives = (demand.alternativeLocations ?? []).filter(place => {
    const key = placeKey(place);
    if (seen.has(key)) return false;
    seen.add(key);
    return !accepts || accepts(place);
  });
  // 日期与获准地点交错展开，让后续端点及其他门店都尽早进入核价。
  const places = [...(original ? [{ place: demand as Place, moved: false }] : []),
    ...alternatives.map(place => ({ place, moved: true }))];
  return [...windowChoices(starts, places)].map(([start, place]) => ({ ...place, start }));
}

function* interleave<T>(streams: Iterable<T>[]): Generator<T> {
  const iterators = streams.map(stream => stream[Symbol.iterator]());
  let active = true;
  while (active) {
    active = false;
    for (const iterator of iterators) {
      const next = iterator.next();
      if (next.done) continue;
      active = true;
      yield next.value;
    }
  }
}

/** 同一变更类别内继续轮到各个地点和档期。 */
function* interleaveBy<T>(rows: readonly T[], key: (row: T) => string, compare?: (a: T, b: T) => number): Generator<T> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const groupKey = key(row), group = groups.get(groupKey) ?? [];
    group.push(row);
    groups.set(groupKey, group);
  }
  if (compare) for (const group of groups.values()) group.sort(compare);
  yield* interleave([...groups.values()]);
}

/** 日期和型号交错展开，各自靠前的选项优先。防止一个地点或一个备选用完全部名额。 */
function* windowChoices<T, V>(times: T[], options: V[]) {
  for (let rank = 0; rank < times.length + options.length - 1; rank++) {
    const first = Math.max(0, rank - times.length + 1);
    for (let index = first; index <= Math.min(rank, options.length - 1); index++)
      yield [times[rank - index], options[index]] as const;
  }
}

/** 原样先查，其后各类方案交错进入原报价。连续窗口只抽查有限时点，必须保留未查全标志。 */
export function waitlistPlans(demand: WaitlistDemand, observed: number, fits?: (line: WaitlistLine, id: string) => boolean,
  accepts?: (place: Place) => boolean, explain?: (reason: string) => void, defaultUnit?: DefaultUnit, selectedChoice?: WaitlistCandidate) {
  const chosen = selectedChoice && selectedWaitlistWindow(demand, selectedChoice, observed, accepts, explain);
  if (selectedChoice && !chosen) return { plans: [], incomplete: true };
  const period = times(demand, observed, chosen?.start);
  const windows = searchWindows(demand, period.options, accepts)
    .filter(row => !chosen || placeKey(row.place) === placeKey(chosen.place));
  const plans: WaitlistPlan[] = [];
  if (!windows.length) return { plans, incomplete: false };
  if (period.flexible) explain?.(`弹性窗口按需求时区抽取 ${period.options.length} 个候选取货时点，整单复核仍受本次查询上限限制`);
  if (period.clockGap) explain?.("抽样日期遇到不存在的当地取货时刻，已跳过该时刻，其他时点仍待核对");
  if (period.clockOverlap) explain?.("夏令时回拨的同一当地取货时刻对应多个实际时点，候选按实际时刻区分");
  if (demand.services?.some(service => service.scheduledStartAt || service.scheduledEndAt || service.serviceLocationId))
    explain?.("清单指定的服务日期、地点和数量沿原值复核，改期换店仍须原服务与运力可承接");
  const streams = selectionStreams(demand.lines, fits, explain, defaultUnit);
  if (!streams) return { plans, incomplete: false };
  const order = new Map(demand.lines.map((line, index) => [line.lineId, index]));
  let incomplete = period.flexible;
  const limitAllocations = () => {
    incomplete = true;
    explain?.(`原需求行的型号与数量配比超过本次 ${maxPlans} 份枚举上限，部分配比尚未核实`);
  };
  const variants: Array<{ selected: Selection[]; priced: NonNullable<ReturnType<typeof quoteLines>>; substitute: boolean }> = [];
  let visited = 0;
  for (const choices of combinations(streams, limitAllocations)) {
    if (++visited > maxPlans) { limitAllocations(); break; }
    const selected = choices.flat().sort((a, b) => order.get(a.original.lineId)! - order.get(b.original.lineId)!);
    const priced = quoteLines(selected, defaultUnit);
    if (!priced) {
      explain?.("原报价无法合并部分计价行，尚未查全");
      incomplete = true;
      continue;
    }
    const substitute = selected.some(row => row.itemGroupId !== row.original.itemGroupId);
    variants.push({ selected, priced, substitute });
  }
  const original = variants[0] && !variants[0].substitute ? variants.shift() : undefined;
  const selectedRequest = selectedChoice && requestFingerprint(selectedChoice.request);
  function* plansFor(times: typeof windows, options: typeof variants): Generator<WaitlistPlan> {
    for (const [{ place, start, moved }, { selected, priced, substitute }] of windowChoices(times, options)) {
      const request = planRequest(demand, place, start, start + period.duration, priced.lines);
      const kind = substitute ? "substitute" : moved ? "location" : start !== period.start ? "reschedule" : "original";
      if (selectedChoice && (kind !== selectedChoice.kind || requestFingerprint(request) !== selectedRequest)) continue;
      yield { kind,
        request, selections: selected, sourceLines: priced.sourceLines, differences: planDifferences(demand, request, selected) };
    }
  }
  const windowGroups = [
    windows.filter(window => !window.moved && window.start === period.start),
    windows.filter(window => !window.moved && window.start !== period.start),
    windows.filter(window => window.moved && window.start === period.start),
    windows.filter(window => window.moved && window.start !== period.start)
  ].filter(rows => rows.length);
  const variantGroups = new Map<string, typeof variants>();
  for (const variant of variants) {
    const shape = selectionShape(variant.selected), key = JSON.stringify([shape.partial, shape.changedLines > 1]);
    const rows = variantGroups.get(key) ?? [];
    rows.push(variant);
    variantGroups.set(key, rows);
  }
  // 对日期、地点、整行换型和部分拆配作交错覆盖，组合变更也获得原报价名额。
  const options = [...(original ? [[original]] : []), ...variantGroups.values()];
  const rounds = options.flatMap(rows => windowGroups.map(windows => ({
    original: rows[0] === original && !windows[0].moved && windows[0].start === period.start,
    shifted: windows[0].start !== period.start,
    locationOnly: windows[0].moved && windows[0].start === period.start,
    plans: plansFor(windows, rows)
  })));
  // 弹性组尽早轮到第二个端点，再给其他门店续位。各类型首轮仍各取一份，原样居首。
  if (period.flexible && period.options.length > 1) rounds.sort((a, b) => Number(b.original) - Number(a.original)
    || Number(b.shifted) - Number(a.shifted) || Number(b.locationOnly) - Number(a.locationOnly));
  for (const plan of interleave(rounds.map(round => round.plans))) {
    if (plans.length === maxPlans) {
      explain?.(`取还时地与选行组合超过本次 ${maxPlans} 份整单上限，部分组合尚未核实`);
      return { plans, incomplete: true };
    }
    plans.push(plan);
  }
  return { plans, incomplete };
}

/** 实物缺口指导补缺数量，证照受限或分配待核的行只指导型号与份额枚举。
 * 每份仍按客户许可走原报价、整单库存和适配。扩展或截断有界计划时保留未查全。 */
function prioritizeShortfall(plans: WaitlistPlan[], current: WaitlistPlan, remainingFrom: number, deficits: WaitlistDeficit[],
  guide: { demand: WaitlistDemand; groups: ReadonlyMap<string, RentalItemGroup>; alternatives: ReadonlyMap<string, string[]>;
    guided: Set<WaitlistPlan>; defaultUnit: DefaultUnit; deadline: number; enumerationComplete: boolean;
    componentQuantities: Map<string, ReadonlyMap<string, number>> }, companionLines?: (lineId: string) => string[],
  restrictedLineIndexes: readonly number[] = [], explain?: (reason: string) => void) {
  const { demand, groups, alternatives, guided, defaultUnit, deadline, componentQuantities, enumerationComplete } = guide;
  const originalStart = Date.parse(demand.startAt);
  const first = remainingFrom;
  if (first >= maxPlans || (!deficits.length && !restrictedLineIndexes.length) || !alternatives.size || Date.now() >= deadline) return;
  const restrictedModels = new Map<string, Set<string>>();
  for (const index of restrictedLineIndexes) for (const lineId of current.sourceLines[index]) {
    const models = restrictedModels.get(lineId) ?? new Set<string>();
    models.add(current.request.lines[index].itemGroupId!);
    restrictedModels.set(lineId, models);
  }
  const isRestricted = (row: Selection) => restrictedModels.get(row.original.lineId)?.has(row.itemGroupId) ?? false;
  const allocationKey = (row: Selection) => JSON.stringify([row.original.lineId, row.itemGroupId]);
  // 这里记录原选行需量供顺序比较，实际受限容量继续由每份原供给裁定。
  const restrictedQuantities = new Map(current.selections.filter(isRestricted).map(row => [allocationKey(row), row.quantity]));
  const reducesRestriction = (rows: readonly Selection[]) => {
    if (!restrictedQuantities.size) return false;
    const quantities = new Map<string, number>();
    for (const row of rows) if (isRestricted(row)) {
      const key = allocationKey(row);
      quantities.set(key, (quantities.get(key) ?? 0) + row.quantity);
    }
    return [...restrictedQuantities].some(([key, quantity]) => (quantities.get(key) ?? 0) < quantity);
  };
  const missing = new Map(deficits.map(row => [row.itemGroupId, row.missingQuantity]));
  // 同次目录观察只展开一次各型号的完整需量。后续换店、改期或换型可能遇到不同缺件池。
  function usage(id: string) {
    const cached = componentQuantities.get(id);
    if (cached) return cached;
    const units = new Map<string, number>();
    const group = groups.get(id)!;
    if (group.inventoryMode === "bundle") {
      for (const part of group.bundleComponents) {
        if (!part.optional) units.set(part.itemGroupId, part.quantity);
      }
    } else units.set(id, 1);
    componentQuantities.set(id, units);
    return units;
  }
  // 已拆配的一行仍可调整各型号份额。完整配比在下方去重，不能仅因某型号已在本行就排除。
  const prices = new Map<string, WaitlistLine[]>();
  for (const { original } of current.selections) {
    if (original.pricingGroupId) {
      const lines = prices.get(original.pricingGroupId) ?? [];
      lines.push(original);
      prices.set(original.pricingGroupId, lines);
    }
  }
  const links = new Map(demand.lines.map(line => [line.lineId, new Set<string>()]));
  for (const line of demand.lines) if (line.parentLineId) {
    links.get(line.lineId)!.add(line.parentLineId);
    links.get(line.parentLineId)!.add(line.lineId);
  }
  for (const lines of prices.values()) for (const line of lines) {
    links.get(lines[0].lineId)!.add(line.lineId);
    links.get(line.lineId)!.add(lines[0].lineId);
  }
  const related = new Set([...restrictedModels.keys(), ...deficits.flatMap(pool => pool.indexes.flatMap(index => current.sourceLines[index]))]);
  for (const id of related) {
    if (Date.now() >= deadline) break;
    for (const other of links.get(id) ?? []) related.add(other);
    for (const other of companionLines?.(id) ?? []) related.add(other);
  }
  function* swaps(row: Selection): Generator<
    { id: string; saved: Map<string, number> } | { parts: Selection[] } | undefined
  > {
    const { original, itemGroupId, quantity } = row;
    const priced = original.pricingGroupId ? prices.get(original.pricingGroupId) : undefined;
    if (priced && original !== priced[0]) { yield undefined; return; }
    const before = usage(itemGroupId);
    const companions: string[] = [];
    for (const id of alternatives.get(original.lineId) ?? []) {
      if (id === itemGroupId) continue;
      if (priced?.some(row => !alternatives.get(row.lineId)?.includes(id))) continue;
      const after = usage(id);
      const saved = new Map<string, number>();
      for (const pool of missing.keys()) {
        const delta = (before.get(pool) ?? 0) - (after.get(pool) ?? 0);
        if (delta) saved.set(pool, delta);
      }
      if (isRestricted(row)) companions.push(id);
      else if ([...saved.values()].some(delta => delta > 0)) yield { id, saved };
      else if (!saved.size && related.has(original.lineId)) companions.push(id);
    }
    // 共享同一组件时也尝试保留这一行，由其他受权行补缺。
    yield undefined;
    // 受限行及其父附件、价组链只展开客户明确许可的备选，再核整单库存与适配。
    if (companions.length) for (const parts of selections(original, [itemGroupId, ...companions], quantity)) {
      if (parts.some(part => part.itemGroupId !== itemGroupId)) yield { parts };
    }
  }
  const place = placeKey(current.request);
  const sameWindow = (plan: WaitlistPlan) => plan.request.startAt === current.request.startAt && placeKey(plan.request) === place;
  const key = (rows: Selection[]) => JSON.stringify(rows.map(row => [row.original.lineId, row.itemGroupId, row.quantity]).sort());
  const plannedKeys = new Set(plans.filter(sameWindow).map(plan => key(plan.selections)));
  const seen = new Set(plans.filter((plan, i) => (i < first || guided.has(plan)) && sameWindow(plan)).map(plan => key(plan.selections)));
  const priority: WaitlistPlan[] = [];
  let incomplete = false;
  const unfinished = (reason: string) => { incomplete = true; explain?.(reason); };
  const limit = Math.ceil((maxPlans - first) / 2);
  const priceQuantities = new Map([...prices].map(([id, lines]) => [id, lines.reduce((sum, line) => sum + line.quantity, 0)]));
  const sources = current.selections.slice().sort((a, b) => Number(isRestricted(b)) - Number(isRestricted(a)));
  for (const next of combinations(sources.map(swaps), () => {
    if (!enumerationComplete) unfinished(`补缺配比枚举超过本次 ${maxPlans} 份组合上限，部分补缺组合尚未展开`);
  })) {
    if (Date.now() >= deadline) {
      if (!enumerationComplete) unfinished("补缺配比搜索达到本次查货时限，部分配比尚未核实");
      break;
    }
    const choices = new Map(sources.map((row, index) => [row, next[index]]));
    const remaining = new Map(missing);
    const moved = new Map<number, number>();
    // 证照行按原许可枚举完整份额。共享件只按这些实际选行的用量变化抵扣原实物缺口。
    for (const [row, swap] of choices) {
      if (!swap || !("parts" in swap)) continue;
      const price = row.original.pricingGroupId;
      const quantity = price ? priceQuantities.get(price)! : row.quantity;
      const parts = price ? [{ ...swap.parts[0], quantity }] : swap.parts;
      for (const pool of missing.keys()) {
        const after = parts.reduce((sum, part) => sum + (usage(part.itemGroupId).get(pool) ?? 0) * part.quantity, 0);
        remaining.set(pool, remaining.get(pool)! - (usage(row.itemGroupId).get(pool) ?? 0) * quantity + after);
      }
    }
    // 后一行换入本来已短缺的池时，前面的行还须继续让量。只增加受权替代份额，并受行数和本轮时限约束。
    for (let pass = 0; pass < current.selections.length && Date.now() < deadline
      && [...remaining.values()].some(amount => amount > 0); pass++) {
      let progressed = false;
      for (const [index, row] of current.selections.entries()) {
        const swap = choices.get(row);
        if (!swap || "parts" in swap) continue;
        const { original, quantity } = row;
        const prior = moved.get(index) ?? 0;
        const left = quantity - prior;
        let needed = 0;
        for (const [pool, delta] of swap.saved) if (delta > 0)
          needed = Math.max(needed, Math.ceil(remaining.get(pool)! / delta));
        if (left <= 0 || needed <= 0) continue;
        const added = original.pricingGroupId || original.usageQuantity !== undefined ? left : Math.min(left, needed);
        moved.set(index, prior + added);
        const changed = original.pricingGroupId ? priceQuantities.get(original.pricingGroupId)! : added;
        for (const [pool, delta] of swap.saved) remaining.set(pool, remaining.get(pool)! - changed * delta);
        progressed = true;
      }
      if (!progressed) break;
    }
    if (Date.now() >= deadline) {
      if (!enumerationComplete) unfinished("补缺配比搜索达到本次查货时限，部分配比尚未核实");
      break;
    }
    if ([...remaining.values()].some(amount => amount > 0)) continue;
    const portions = new Map<string, Map<string, Selection>>();
    function select(row: Selection) {
      const models = portions.get(row.original.lineId) ?? new Map<string, Selection>();
      const prior = models.get(row.itemGroupId);
      if (prior) prior.quantity += row.quantity;
      else models.set(row.itemGroupId, { ...row });
      portions.set(row.original.lineId, models);
    }
    const groupChoice = new Map<string, string>();
    for (const [index, row] of current.selections.entries()) {
      const { original, quantity } = row;
      const price = original.pricingGroupId;
      if (price && groupChoice.has(price)) {
        select({ ...row, itemGroupId: groupChoice.get(price)! });
        continue;
      }
      const swap = choices.get(row);
      if (swap && "parts" in swap) {
        for (const part of swap.parts) select(part);
        if (price) groupChoice.set(price, swap.parts[0].itemGroupId);
        continue;
      }
      const quantityMoved = moved.get(index) ?? 0;
      if (!swap || !quantityMoved) {
        select(row);
        continue;
      }
      if (quantityMoved < quantity) select({ ...row, quantity: quantity - quantityMoved });
      select({ original, itemGroupId: swap.id, quantity: quantityMoved });
      if (price) groupChoice.set(price, swap.id);
    }
    const selected = [...portions.values()].flatMap(models => [...models.values()]);
    if (restrictedQuantities.size && !reducesRestriction(selected)) continue;
    const signature = key(selected);
    if (seen.has(signature)) continue;
    const priced = quoteLines(selected, defaultUnit);
    if (!priced) continue;
    if (priority.length === limit) {
      // 已排队的等价方案仍在 rest 中；只有新配比被挡在名额之外才形成新增缺口。
      if (!plannedKeys.has(signature)) {
        unfinished(`补缺新配比超过本轮 ${limit} 份优先核对名额，部分新配比尚未进入整单核对`);
        break;
      }
      continue;
    }
    seen.add(signature);
    const request = { ...current.request, lines: priced.lines };
    const kind = selected.some(row => row.itemGroupId !== row.original.itemGroupId) ? "substitute"
      : placeKey(request) !== placeKey(demand) ? "location" : Date.parse(request.startAt) !== originalStart ? "reschedule" : "original";
    priority.push({ kind, selections: selected, sourceLines: priced.sourceLines,
      request, differences: planDifferences(demand, request, selected) });
  }
  if (!priority.length && !restrictedQuantities.size) return incomplete;
  for (const plan of priority) guided.add(plan);
  const rest = plans.slice(first).filter(plan => guided.has(plan) || !sameWindow(plan) || !seen.has(key(plan.selections)));
  // 原档期先试一份面向原缺口或受限份额的方案，其后继续轮询改期、换店和替代。
  const nearest = current.kind === "original" ? priority.splice(0, 1) : [];
  const ranks = new Map(priority.concat(rest).map(plan => [plan, Number(reducesRestriction(plan.selections))]));
  const families = new Map<string, WaitlistPlan[]>();
  for (const plan of priority.concat(rest)) {
    const { family } = planComparison(demand, plan);
    const rows = families.get(family) ?? [];
    rows.push(plan);
    families.set(family, rows);
  }
  // 原档期补缺已先取一份，同类改期组继续尽早轮到两端，避免再次截断时只剩本档期份额。
  const pending = interleave([...families.values()].sort((a, b) => preference[a[0].kind] - preference[b[0].kind]
    || Number(Date.parse(b[0].request.startAt) !== originalStart) - Number(Date.parse(a[0].request.startAt) !== originalStart))
    .map(rows => interleaveBy(rows, plan => JSON.stringify([placeKey(plan.request), plan.request.startAt]),
      (a, b) => ranks.get(b)! - ranks.get(a)!)));
  const remaining = nearest.concat([...pending]);
  if (remaining.length > maxPlans - first)
    unfinished(`补缺重排后的方案超过本次 ${maxPlans} 份整单上限，部分时地或配比组合尚未核实`);
  plans.splice(first, plans.length - first, ...remaining.slice(0, maxPlans - first));
  return incomplete;
}

/** 原报价冻结套装的全部成员，含备选件。读口的上限按去重后的型号数计，超限时不能推断库存不足。 */
function quoteGroupIds(plan: WaitlistPlan, groups: ReadonlyMap<string, RentalItemGroup>) {
  const ids = new Set<string>();
  for (const { itemGroupId } of plan.selections) {
    if (ids.has(itemGroupId)) continue;
    ids.add(itemGroupId);
    const group = groups.get(itemGroupId);
    if (!group) throw new ServiceUnavailableException("候补方案缺少原目录型号");
    for (const part of group.bundleComponents) ids.add(part.itemGroupId);
    if (ids.size > maxQuoteGroups) return;
  }
  return ids;
}

/** 目录复核和旧规格连续性使用同一组原件，包含实际报价及原套装的替代来源。 */
function matchingCatalogIds(plan: WaitlistPlan, groups: ReadonlyMap<string, RentalItemGroup>) {
  const ids = new Set(quoteGroupIds(plan, groups));
  for (const { original } of plan.selections) {
    ids.add(original.itemGroupId);
    for (const part of groups.get(original.itemGroupId)!.bundleComponents) ids.add(part.itemGroupId);
  }
  return ids;
}

/** 原定价组可以补充默认计价单位与成员快照，不能改换候选已经点明的型号或履约条件。 */
function matchesPlan(request: RentalQuoteSnapshotV1["request"], plan: ClientCreateQuoteRequest) {
  return request.startAt === plan.startAt && request.endAt === plan.endAt && placeKey(request) === placeKey(plan)
    && request.deliveryAddressId === plan.deliveryAddressId && !request.deliveryAddressDraft
    && requestFingerprint(request.services ?? []) === requestFingerprint(plan.services ?? [])
    && request.lines.length === plan.lines.length && request.lines.every((line, index) => {
      const selected = plan.lines[index];
      return line.reservationPrecision === "exact_model" && line.itemGroupId === selected.itemGroupId
        && line.pricingGroupId === selected.pricingGroupId && line.quantity === selected.quantity
        && line.usageQuantity === selected.usageQuantity && (!selected.pricingUnit || line.pricingUnit === selected.pricingUnit);
    });
}

type MatchCore = Pick<RentalHttpApplications["core"], "readBusinessContext" | "resolvePricingGroupQuotePreview"
  | "readWaitlistSupply" | "readWaitlistSupplyBatch">;
type MatchBusiness = Pick<RentalHttpApplications["business"], "previewWaitlistQuote">;
type PreparedPlan = Awaited<ReturnType<MatchBusiness["previewWaitlistQuote"]>> & {
  plan: WaitlistPlan;
  servicePreview: NonNullable<WaitlistCandidate["servicePreview"]>;
  evidence: Exclude<ReturnType<typeof compatibleWaitlistPlan>, "incomplete" | null>;
  specificationBasis?: WaitlistSpecificationBasis;
};

/** 原报价可能合并同型号的多条需求。先核对整行数量，再将同一次库存裁定还原至原清单顺序。 */
function originalInventoryLines(input: WaitlistMatchInput, plan: WaitlistPlan, quote: RentalQuoteSnapshotV1,
  inventory: RentalAvailabilityResult, deficits: WaitlistDeficit[]): WaitlistInventoryLine[] {
  const lines = input.demand.lines.map<WaitlistInventoryLine>(({ lineId, itemGroupId, quantity }) =>
    ({ lineId, itemGroupId, quantity, unit: null, status: "unknown" }));
  const remaining = new Map(lines.map(line => [line.lineId, line]));
  // 原查货事务已逐份比对冻结库存快照。单位只取该份报价的原型号，套装不能借用短缺组件的单位。
  const basis = quote.inventoryBasis;
  if (!basis || basis.tenantId !== input.tenantId || basis.workspaceId !== input.workspaceId) return lines;
  const groups = new Map(basis.groups.map(group => [group.id, group]));
  const affected = new Set(deficits.flatMap(pool => pool.indexes));
  for (const [index, stock] of inventory.lines.entries()) {
    const sources = plan.sourceLines[index].map(id => {
      const line = remaining.get(id);
      if (!line || line.itemGroupId !== stock.itemGroupId) throw new ServiceUnavailableException("候补原清单与查货型号不一致");
      remaining.delete(id);
      return line;
    });
    if (sources.reduce((sum, line) => sum + line.quantity, 0) !== stock.requestedQuantity)
      throw new ServiceUnavailableException("候补原清单与查货数量不一致");
    const group = groups.get(stock.itemGroupId);
    if (group?.tenantId !== input.tenantId || !group.unit?.trim()) continue;
    for (const line of sources) {
      line.unit = group.unit;
      // 单行数量可能足够，但必需组件与散租行争用同一库存池。保留整单核算回写的逐行结果。
      if (stock.available) line.status = "satisfied";
      else if (affected.has(index)) line.status = "blocked";
    }
  }
  if (remaining.size) throw new ServiceUnavailableException("候补原清单缺少查货行");
  return lines;
}

/** 缺件必须指向实际不足的报价行或其必需件。每个池只准出现一次，避免重复计量或覆盖缺口。 */
function assessDeficits(plan: WaitlistPlan, inventory: RentalAvailabilityResult, deficits: WaitlistDeficit[],
  groups: ReadonlyMap<string, RentalItemGroup>) {
  const missing: WaitlistShortage[] = [], verified: WaitlistDeficit[] = [];
  const assignmentGaps = new Set<number>();
  if (!deficits.length) return { missing, verified, assignmentGaps };
  // 只核缺口的原行归属，不从缺量倒推任何一行有货。套装和散租共同依赖一池时，少一行也不能发布。
  const affected = new Map<string, Set<number>>();
  for (const deficit of deficits) {
    if (!deficit?.itemGroupId || affected.has(deficit.itemGroupId))
      throw new ServiceUnavailableException("候补缺件库存池缺失或重复");
    affected.set(deficit.itemGroupId, new Set());
  }
  for (const [index, line] of inventory.lines.entries()) {
    const group = groups.get(line.itemGroupId);
    if (!group) throw new ServiceUnavailableException("候补查货的原型号待核实");
    if (group.inventoryMode === "bundle") {
      for (const part of group.bundleComponents) if (!part.optional) affected.get(part.itemGroupId)?.add(index);
    } else affected.get(group.id)?.add(index);
  }
  for (const deficit of deficits) {
    const { itemGroupId, missingQuantity, indexes, recovery } = deficit;
    const expected = affected.get(itemGroupId)!;
    if (!Number.isSafeInteger(missingQuantity) || missingQuantity <= 0 || !Array.isArray(indexes) || !indexes.length
      || indexes.length !== expected.size || new Set(indexes).size !== indexes.length
      || indexes.some(index => !expected.has(index) || !plan.sourceLines[index]?.length || inventory.lines[index]?.available !== false))
      throw new ServiceUnavailableException("候补缺件来源不完整");
    // 安全剔除后仍不足时，缺分配的池不能给出确切短缺数。同一行的其他必需池继续逐池核实。
    if (recovery?.has("missingAssignment")) {
      for (const index of indexes) assignmentGaps.add(index);
      continue;
    }
    verified.push(deficit);
    const ids = [...new Set(indexes.flatMap(index => plan.sourceLines[index]))];
    missing.push({ lineId: ids[0], lineIds: ids, itemGroupId, missingQuantity,
      ...(plan.kind === "original" && { recoveryReasons: recoveryReasons(recovery) }),
      reason: ids.length === 1 ? "必要库存不足" : "多行共用库存不足，涉及需求行 " + ids.join("、") });
  }
  return { missing, verified, assignmentGaps };
}

/** 与正式重新报价比较稳定交易条件。报价号和本次观察时间不参与，地址只进入摘要。 */
export function waitlistQuoteTerms(quote: RentalQuoteSnapshotV1) {
  const { currency, payableAmount, depositAmount, receivableAmount, preAuthAmount, taxRate, taxAmount, ruleVersion,
    priceVersionId, categoryVersionId, capabilitySnapshot, capabilityRequirementsSnapshot, inventoryBasis,
    serviceSnapshots, request, deliveryAddressSnapshot, membershipSnapshot, pricingContext } = quote;
  const qualification = waitlistQuoteQualificationRule(quote);
  const qualifications = qualification.required ? membershipSnapshot?.qualifications
    .filter(row => qualification.documentTypes.includes(row.qualificationType))
    .map(({ id, qualificationType, status, expiresAt, updatedAt }) => ({ id, qualificationType, status, expiresAt, updatedAt }))
    .sort((a, b) => a.id < b.id ? -1 : a.id === b.id ? 0 : 1) : undefined;
  return requestFingerprint({ currency, payableAmount, depositAmount, receivableAmount, preAuthAmount, taxRate, taxAmount,
    ruleVersion, priceVersionId, categoryVersionId, capabilitySnapshot, capabilityRequirementsSnapshot, inventoryBasis,
    qualifications, membershipPlan: membershipSnapshot?.personalPlan?.planVersionId,
    policy: pricingContext?.marketing?.policyRevision, offer: pricingContext?.marketing?.selected,
    decisions: quote.capabilityDecisions?.map(({ id, at, ...terms }) => terms),
    rule: quote.ruleSnapshot, calendar: quote.calendarVersion, pricing: quote.pricingPlanVersion, amounts: quote.rentalLineAmounts,
    rental: quote.rentalAmount, fulfillment: quote.fulfillmentAmount, discounts: quote.appliedDiscountPlanIds,
    serviceSnapshots, request, deliveryAddressSnapshot });
}

function unavailable(error: unknown) {
  // 只折叠确切的依赖不可用，身份、委托或地点失权必须终止整次观察。
  if (error instanceof HttpException) return error.getStatus() === 408 || error.getStatus() >= 500;
  return error instanceof Error && "code" in error && ["P1001", "P1002", "P1008", "P1017", "P2024", "P2028", "P2034"].includes(String(error.code));
}

/** 只识别原试算明确拒绝的价格条件。公开原因由匹配器生成，库存结论仍取后续原查货。 */
function quotePricingFailure(message: string, request: ClientCreateQuoteRequest, context: RentalBusinessContext,
  groups: ReadonlyMap<string, RentalItemGroup>, defaultUnit: DefaultUnit): string | undefined {
  if (message === "当前经营空间没有覆盖所选商品、且在该租期开始时点生效的已启用定价计划")
    return "部分方案缺少在所选租期生效、覆盖整单计价对象的价格计划，库存尚待核实";
  if (message === "该租期开始时（" + iso(Date.parse(request.startAt)) + "）无有效价格版本，请先发布覆盖该时间的价格版本后再报价")
    return "部分方案的租期缺少已发布价格版本，库存尚待核实";
  if (message.startsWith("当前规则要求押金/预授权，但费率未配置完整：")
    || message === "当前规则要求预授权，但所选商品未配置预授权额度")
    return "部分方案缺少原规则要求的押金或预授权费率，库存尚待核实";
  for (const line of request.lines) {
    const target = line.pricingGroupId ? context.pricingGroups?.find(row => row.id === line.pricingGroupId)
      : line.itemGroupId ? groups.get(line.itemGroupId) : undefined;
    if (!target) continue;
    const unit = line.pricingUnit ?? defaultUnit(line.pricingGroupId);
    if (message === target.name + " 未配置计价单位 " + unit + " 的价格"
      || message === target.name + " 尚未配置基础价格")
      return line.pricingGroupId ? "部分方案的定价分组缺少所选计价单位的价格，库存尚待核实"
        : "部分方案缺少所选型号及计价单位的独立价格，按型号拆配的库存尚待核实";
    if (message === target.name + " 未配置24小时日价，无法按当前逾时规则报价")
      return "部分方案缺少当前逾时规则要求的24小时日价，库存尚待核实";
  }
}

type CandidatePlan = Pick<WaitlistCandidate, "kind" | "request" | "allocations">;

/** 只投影本份报价的原金额，各项独立保留零值，不计算差额或预算换算。 */
function quotePricePreview(quote: RentalQuoteSnapshotV1): NonNullable<WaitlistCandidate["pricePreview"]> {
  const { currency, payableAmount, depositAmount, preAuthAmount } = quote;
  if (!currency) throw new ServiceUnavailableException("候补试算缺少原币种，金额暂不可核实");
  const pricePreview = { currency, payableAmount, depositAmount, preAuthAmount };
  readWaitPricePreview({ pricePreview });
  return pricePreview;
}

const specificationCandidateId = new RegExp("^" + WAITLIST_SPECIFICATION_ID_VERSION + "\\.([a-f0-9]{64})\\.([a-f0-9]{64})$", "u");
function candidateSpecificationHash(id: string) { return specificationCandidateId.exec(id)?.[1]; }
function isWaitlistCandidateId(id: string) { return /^[a-f0-9]{64}$/u.test(id) || specificationCandidateId.test(id); }

function candidateAllocations(allocations: WaitlistCandidate["allocations"]) {
  return allocations?.map(({ lineId, itemGroupId, quantity }) => ({ lineId, itemGroupId, quantity }))
    .sort((a, b) => a.lineId < b.lineId ? -1 : a.lineId > b.lineId ? 1
      : a.itemGroupId < b.itemGroupId ? -1 : a.itemGroupId > b.itemGroupId ? 1 : a.quantity - b.quantity);
}

function candidateIdForTerms(input: WaitlistMatchInput, candidate: CandidatePlan, terms: string, specificationHash?: string) {
  const { kind, request, allocations } = candidate;
  const parts = candidateAllocations(allocations);
  const digest = requestFingerprint({ input, kind, request, terms,
    ...(parts !== undefined && { allocations: parts }),
    ...(specificationHash !== undefined && { specificationVersion: WAITLIST_SPECIFICATION_ID_VERSION, specificationHash }) });
  return specificationHash === undefined ? digest : WAITLIST_SPECIFICATION_ID_VERSION + "." + specificationHash + "." + digest;
}

/** 候选身份同时绑定实际报价和逐原行拆配。仅规范数组顺序，保留每条来源、型号和份额。 */
export function waitlistCandidateId(input: WaitlistMatchInput, candidate: CandidatePlan, quote: RentalQuoteSnapshotV1, specificationHash?: string) {
  if (specificationHash !== undefined && (!/^[a-f0-9]{64}$/u.test(specificationHash) || !candidate.allocations?.length))
    throw new ServiceUnavailableException("新版候选缺少整单规格或逐行分配依据");
  return candidateIdForTerms(input, candidate, waitlistQuoteTerms(quote), specificationHash);
}

/** 核回报价与逐行份额的原候选身份。新候选在交易前同时调用 assertWaitlistCandidateSpecifications，
 * 已提交报价与原选择回读继续使用保存的原件。 */
export function waitlistCandidateMatchesQuote(input: WaitlistMatchInput, candidate: Pick<WaitlistCandidate, "candidateId" | "pricePreview" | "servicePreview"> & CandidatePlan,
  quote: RentalQuoteSnapshotV1) {
  const preview = readWaitPricePreview(candidate);
  if (preview !== undefined && (!quote.currency
    || requestFingerprint(preview) !== requestFingerprint(quotePricePreview(quote)))) return false;
  const servicePreview = readWaitServicePreview(candidate);
  if (servicePreview !== undefined
    && requestFingerprint(servicePreview) !== requestFingerprint(waitlistQuoteServicePreview(quote, input.workspaceId))) return false;
  const terms = waitlistQuoteTerms(quote);
  const specifications = candidateSpecificationHash(candidate.candidateId);
  if (specifications !== undefined) return Boolean(candidate.allocations?.length)
    && candidate.candidateId === candidateIdForTerms(input, candidate, terms, specifications);
  return candidate.candidateId === candidateIdForTerms(input, candidate, terms)
    || candidate.allocations !== undefined && candidate.candidateId === candidateIdForTerms(input,
      { kind: candidate.kind, request: candidate.request }, terms);
}

/** 新候选提交前的规格围栏。配置须由调用方在原业务事务中读取，原权限与库存仍由原操作裁定。 */
export function assertWaitlistCandidateSpecifications(input: WaitlistMatchInput, candidate: WaitlistCandidate,
  context: RentalBusinessContext, deadline = Number.POSITIVE_INFINITY) {
  const expected = candidateSpecificationHash(candidate.candidateId);
  if (expected === undefined) {
    if (/^[a-f0-9]{64}$/u.test(candidate.candidateId)) return;
    throw new ServiceUnavailableException("原选择版本暂不可核实");
  }
  if (context.profile.tenantId !== input.tenantId || !candidate.allocations?.length)
    throw new ServiceUnavailableException("原选择缺少同范围的规格依据");
  const current = createWaitlistSpecificationReader(context)(input.demand, candidate.allocations, deadline);
  if (current === "incomplete") throw new ServiceUnavailableException("原选择的整单规格尚未核完");
  if (current.hash !== expected) throw new ConflictException("原选择的型号、必需成员或规格已变化，请重新确认");
}

/** 已知生成版本的完整依据。最早原件只有报价和兼容依据，后续版本增加逐行来源及公开规格说明。 */
function candidateBasis(plan: WaitlistPlan, quote: RentalQuoteSnapshotV1, compatibility: string[], sourceLines = true) {
  return ["库存与周转已按整单复核，未锁货", "报价规则 " + quote.ruleVersion, "价格版本 " + (quote.priceVersion ?? quote.priceVersionId),
    ...(sourceLines ? plan.request.lines.map((line, index) => "需求行 " + plan.sourceLines[index].join("、")
      + " 对应 " + line.itemGroupId + " ×" + line.quantity) : []),
    ...compatibility];
}

/** 原报价及同次供给裁定决定服务和租用人资格说明。历史说明按已知完整版本核回。 */
function candidateDifferences(input: WaitlistMatchInput, plan: WaitlistPlan, quote: RentalQuoteSnapshotV1,
  version: "current" | "services" | "legacy" = "current") {
  const { qualification, fulfillment } = quote.ruleSnapshot;
  const legacyDetails = version === "legacy";
  const differences = [...(legacyDetails ? planDifferences(input.demand, plan.request, plan.selections, true) : plan.differences),
    "试算应付 " + quote.payableAmount + " " + quote.currency,
    "押金 " + quote.depositAmount + "，预授权 " + quote.preAuthAmount,
    `领取前准备 ${fulfillment.pickupBufferMinutes ?? 0} 分钟，归还后周转 ${fulfillment.returnBufferMinutes ?? 0} 分钟`,
    ...(version === "current" ? waitlistQualificationDifferences(quote)
      : [qualification.required ? "已核验所需资格，最低有效天数 " + qualification.minimumValidityDays : "当前规则无需额外资格"])];
  for (const [index, service] of quote.serviceSnapshots.entries()) {
    if (legacyDetails) {
      differences.push(service.serviceName + "，" + service.serviceLocationId
        + "，" + service.scheduledStartAt + " 至 " + service.scheduledEndAt);
      continue;
    }
    const selected = input.demand.services?.[index];
    if (!selected || selected.serviceId !== service.serviceId)
      throw new ServiceUnavailableException("候补服务缺少原选择依据");
    differences.push(`服务 ${service.serviceName}（${service.serviceId}）×${service.quantity}，`
      + `原${selected.scheduledStartAt ? "指定" : "按租期"}时段 ${selected.scheduledStartAt ?? input.demand.startAt} 至 ${selected.scheduledEndAt ?? input.demand.endAt}（UTC），`
      + `原${selected.serviceLocationId ? "指定地点" : "随领取地点"} ${selected.serviceLocationId ?? input.demand.fulfillmentLocationId}，`
      + `本次时段 ${service.scheduledStartAt} 至 ${service.scheduledEndAt}（UTC），本次地点 ${service.serviceLocationId}`);
  }
  const budget = input.demand.budget;
  if (budget && budget.currency !== quote.currency) differences.push("预算币种不同，未换算");
  else if (budget && quote.payableAmount > budget.amount) differences.push("试算超过偏好预算");
  return differences;
}

function candidateOf(input: WaitlistMatchInput, plan: WaitlistPlan, quote: RentalQuoteSnapshotV1,
  observedAt: string, compatibility: string[], servicePreview: NonNullable<WaitlistCandidate["servicePreview"]>,
  legacy = false, specificationHash?: string): WaitlistCandidate {
  const { kind, request } = plan;
  const expires = Math.min(Date.parse(quote.expiresAt), Date.parse(request.startAt), input.expiresAt ? Date.parse(input.expiresAt) : Infinity);
  if (!(expires > Date.now())) throw new ServiceUnavailableException("候补试算依据已失效");
  const allocations = plan.selections.map(({ original, itemGroupId, quantity }) => ({ lineId: original.lineId, itemGroupId, quantity }));
  const candidateId = waitlistCandidateId(input, { kind, request, ...(!legacy && { allocations }) }, quote, specificationHash);
  const differences = candidateDifferences(input, plan, quote);
  return { candidateId, kind, request, observedAt, expiresAt: iso(expires), differences,
    allocations, servicePreview, basis: candidateBasis(plan, quote, compatibility), pricePreview: quotePricePreview(quote) };
}

/** 在候补已核本人、受托或通知范围后调用。带分配的原选择直接复核，旧选择固定原窗口枚举原行。
 * 一次观察不保存报价，正式选择仍走原报价和建单。 */
export function createWaitlistMatcher(core: MatchCore, business: MatchBusiness) {
  return async (value: WaitlistMatchInput, selected?: WaitlistCandidate): Promise<WaitlistMatch> => {
    const input = { ...value, demand: parseWait(demandSchema, value.demand) };
    const choice = selected === undefined ? undefined : structuredClone(selected);
    const { tenantId, workspaceId, customerId, demand } = input;
    const identity = getRentalHumanRequestIdentity();
    if (!identity?.userId || identity.isSaasAdmin || identity.tenantId !== tenantId || identity.workspaceId !== workspaceId
      || !customerId || !["client", "operator", "staff"].includes(identity.audience ?? "")
      || identity.audience === "client" && identity.userId !== customerId) throw new ForbiddenException("候补观察需要当前受权身份");
    const binding = requestFingerprint(identity), observed = Date.now(), observedAt = iso(observed);
    const assertCurrent = () => {
      const current = getRentalHumanRequestIdentity();
      if (!current || requestFingerprint(current) !== binding) throw new ForbiddenException("候补查货期间身份或范围变化");
    };
    const permitted = getRequestLocationIds();
    if (permitted && waitLocations(demand).some(id => !permitted.includes(id))) throw new ForbiddenException("候补地点不在当前授权范围");
    if (selected !== undefined && (!choice || !Array.isArray(choice.basis) || !choice.basis.every(row => typeof row === "string")
      || !Array.isArray(choice.differences) || !choice.differences.every(row => typeof row === "string")
      || !Number.isFinite(Date.parse(choice.observedAt)) || !Number.isFinite(Date.parse(choice.expiresAt))))
      return { observedAt, status: "unavailable", complete: false, candidates: [], shortages: [],
        reasons: ["原选择的完整差异、依据或时间资料缺失，请保留原选择核对"] };
    const legacySelection = choice !== undefined && choice.allocations === undefined;
    if (choice && !isWaitlistCandidateId(choice.candidateId))
      return { observedAt, status: "unavailable", complete: false, candidates: [], shortages: [], reasons: ["原选择版本暂不可核实，请保留原选择核对"] };
    const selectedSpecifications = choice && candidateSpecificationHash(choice.candidateId);
    if (legacySelection && selectedSpecifications !== undefined)
      return { observedAt, status: "unavailable", complete: false, candidates: [], shortages: [],
        reasons: ["原选择的逐行分配依据缺失，请保留原选择核对"] };
    const captureSpecifications = !choice || selectedSpecifications !== undefined;
    const target = choice?.allocations !== undefined ? choice : undefined;
    if (Date.parse(demand.latestStartAt ?? demand.startAt) <= observed || input.expiresAt && !(Date.parse(input.expiresAt) > observed))
      return { observedAt, status: "unsupported", complete: !choice, candidates: [], shortages: [], reasons: ["已超过可办理时段"] };
    const context = await core.readBusinessContext(tenantId).catch(error => {
      if (!unavailable(error)) throw error;
      return undefined;
    });
    assertCurrent();
    if (!context?.categoryVersionId || context.categoryAdoptionRevision === undefined || context.profile.tenantId !== tenantId
      || context.settings.tenantId !== tenantId)
      return { observedAt, status: "unavailable", complete: false, candidates: [], shortages: [], reasons: ["当前品类依据暂不可核实"] };
    const camping = context.category.code === RentalCategoryCode.Camping;
    const groups = new Map(context.groups.map(group => [group.id, group]));
    const readSpecifications = captureSpecifications ? createWaitlistSpecificationReader(context, groups) : undefined;
    const verifyCatalog = waitlistMatchingCatalog(tenantId, workspaceId, groups);
    const places = new Map(context.locations.filter(row => row.tenantId === tenantId && row.status === "enabled").map(row => [row.id, row]));
    const operators = new Map(context.operators.filter(row => row.tenantId === tenantId && row.status === "enabled").map(row => [row.id, row]));
    const candidates: WaitlistCandidate[] = [], shortages: WaitlistShortage[] = [];
    let originalInventory: WaitlistInventoryLine[] | undefined;
    const withinBudget = new Set<string>();
    const comparisons = new Map<string, ReturnType<typeof planComparison>>();
    const reasons = new Set<string>();
    let complete = true;
    const compatibilityFailures = new Set<"incompatible" | "unverified">();
    const reportCompatibility = (kind: "incompatible" | "unverified", reason: string) => {
      compatibilityFailures.add(kind);
      // 目录预筛也会发现缺证。任一受权路径待核，就不能用另一方案的缺件证明整单供给消失。
      if (kind === "unverified") complete = false;
      reasons.add(reason);
    };
    const alternatives = new Map<string, string[]>();
    const guided = new Set<WaitlistPlan>();
    const pricing = waitlistPricing(context);
    const limit = observed + 8000;
    const fits = (line: WaitlistLine, id: string) => {
      if (line.pricingGroupId && !pricing.includes(line.pricingGroupId, id)) {
        reasons.add("部分型号无法按所选定价分组报价");
        return false;
      }
      if (!fitsWaitlistLine(context, groups, line, id, undefined, pricing, { report: reportCompatibility })) {
        reasons.add("部分型号不满足原目录、计价分组、套装或必要规格条件");
        return false;
      }
      if (line.alternativeItemGroupIds?.length) {
        const ids = alternatives.get(line.lineId) ?? [];
        ids.push(id);
        alternatives.set(line.lineId, ids);
      }
      return true;
    };
    const accepts = ({ fulfillmentLocationId, returnLocationId, fulfillmentMode }: Place) => {
      // 目录已能排除的取还组合不占试算名额。留下的组合仍由原履约准入和报价事务裁定。
      const pickup = places.get(fulfillmentLocationId), dropoff = places.get(returnLocationId ?? fulfillmentLocationId);
      const operator = pickup?.operatorId && operators.get(pickup.operatorId);
      const delivery = fulfillmentMode === "delivery" || fulfillmentMode === "onsite_delivery";
      if (delivery && (context.category.businessModel.deliveryDestination === "customer_address") !== Boolean(demand.deliveryAddressId)) {
        reasons.add("配送地址与当前品类的履约要求不符");
        return false;
      }
      if (context.settings.fulfillment.enabledModes.includes(fulfillmentMode) && operator
        && (fulfillmentMode !== "partner_pickup_return" || operator.type === "partner")
        && pickup.capabilities.includes(delivery ? "delivery" : "pickup") && dropoff?.capabilities.includes("return")
        && dropoff.operatorId && operators.has(dropoff.operatorId)) return true;
      reasons.add("部分取还地点或履约方式当前不可用");
      return false;
    };
    const chosen = target && selectedWaitlistPlan(demand, target, observed, fits, accepts, pricing.defaultUnit,
      () => { compatibilityFailures.add("unverified"); }, reason => reasons.add(reason));
    if (target && !chosen) return { observedAt, status: compatibilityFailures.has("unverified") ? "unavailable" : "restricted",
      complete: false, candidates: [], shortages: [],
      reasons: [...reasons, "已选方案的原行分配、取还条件或有效期无法完整核对"] };
    const { plans, incomplete } = chosen ? { plans: [chosen], incomplete: false }
      : waitlistPlans(demand, observed, fits, accepts, reason => reasons.add(reason), pricing.defaultUnit, legacySelection ? choice : undefined);
    complete = complete && !incomplete;
    // 已穷尽的原方案仍会完整走库存；补缺优先次序本身的截断只影响新增的未覆盖配比。
    const guide = { demand, groups, alternatives, guided, defaultUnit: pricing.defaultUnit, deadline: limit,
      enumerationComplete: !incomplete, componentQuantities: new Map<string, ReadonlyMap<string, number>>() };
    let failed = false, restricted = false, shortage = false;
    const handleFailure = (error: unknown, stage: "preview" | "supply", plan?: WaitlistPlan): void => {
      if (error instanceof CapabilityBlockedException && error.outcome.point === "quote_validation") {
        rejectWaitlistCapability(error.outcome.blockReasons, reportCompatibility);
      } else if (stage === "supply" && error instanceof ConflictException && error.message.startsWith("订单提交资格校验未通过：")) {
        // 原会员动作已明确拒绝。只说明租用人受限，不向外转发证件信息。
        restricted = true;
        reasons.add("部分方案未通过本次租用人提交资格核验");
      } else if (stage === "supply" && (error instanceof ConflictException || error instanceof BadRequestException
        || error instanceof NotFoundException)) {
        // 试算后，同一事务还要核目录、能力、库存及服务原账。没有取得该方案的裁定，
        // 其他方案的缺件也不能证明整单供给消失。批读失败拆回单读后才在此定性。
        failed = true;
        complete = false;
        reasons.add("查货期间报价、履约或库存依据未能核实，请重新核对");
      } else if (error instanceof BadRequestException || error instanceof NotFoundException) {
        reasons.add("部分型号、地点、服务或租期不满足原报价条件");
      } else if (error instanceof ConflictException) {
        restricted = true;
        const pricingReason = plan ? quotePricingFailure(error.message, plan.request, context, groups, pricing.defaultUnit) : undefined;
        reasons.add(pricingReason ?? "资格、品类规则或原报价依据受限，请重新核对");
      } else if (unavailable(error)) {
        failed = true;
        complete = false;
        if (error instanceof WaitlistCleaningUnverified) {
          const scope = choice ? "已选方案" : plan?.kind === "original" ? "原样方案" : "部分备选方案";
          reasons.add(scope + "的清洁验收或实际恢复依据待核实");
        } else reasons.add("部分原库存、资格或报价资料暂不可核实");
      } else throw error;
    };
    const prepare = async (plan: WaitlistPlan): Promise<PreparedPlan | undefined> => {
      assertCurrent();
      try {
        const request = await core.resolvePricingGroupQuotePreview(tenantId, { ...plan.request, customerType: "personal",
          customerId, bookingIdentity: { bookingIdentity: "personal" } }, context);
        if (request.customerId !== customerId || !matchesPlan(request, plan.request))
          throw new ServiceUnavailableException("原定价分组与候选方案不一致");
        const { quote, verify } = await business.previewWaitlistQuote(tenantId, context, request);
        if (quote.tenantId !== tenantId || quote.categoryVersionId !== context.categoryVersionId
          || requestFingerprint(quote.request) !== requestFingerprint(request) || !quote.priceVersionId || !quote.ruleVersion
          || !quote.currency || !(Date.parse(quote.expiresAt) > Date.now())
          || ![quote.payableAmount, quote.depositAmount, quote.preAuthAmount, quote.receivableAmount].every(Number.isFinite))
          throw new ServiceUnavailableException("试算与原清单或当前空间依据不一致");
        waitlistQuoteQualificationRule(quote);
        const servicePreview = waitlistQuoteServicePreview(quote, workspaceId);
        if (servicePreview.some(row => !places.has(row.serviceLocationId)))
          throw new ServiceUnavailableException("试算服务地点不在当前可用范围");
        const evidence = compatibleWaitlistPlan(context, groups, plan, quote, limit, pricing, reportCompatibility);
        if (evidence === "incomplete") {
          complete = false;
          reasons.add("器材组合超出本次核对范围，请收窄清单后再查");
          return;
        }
        if (!evidence) {
          reasons.add("部分方案未通过原规格、附件适配或品类能力复核");
          return;
        }
        let specificationBasis: WaitlistSpecificationBasis | undefined;
        if (readSpecifications) {
          const captured = readSpecifications(demand, plan.selections.map(({ original, itemGroupId, quantity }) =>
            ({ lineId: original.lineId, itemGroupId, quantity })), limit);
          if (captured === "incomplete") {
            complete = false;
            reasons.add("整单规格依据超出本次核对时限，尚未查全");
            return;
          }
          if (selectedSpecifications !== undefined && captured.hash !== selectedSpecifications) {
            restricted = true;
            reasons.add("原选择的型号、用量、必需成员、规格或适用规则已变化，请重新确认");
            return;
          }
          specificationBasis = captured;
        }
        const ids = matchingCatalogIds(plan, groups);
        return { plan, quote, evidence, servicePreview, specificationBasis, verify: async tx => {
          assertCurrent();
          await verify(tx);
          await verifyCatalog(tx, [...ids]);
          assertCurrent();
        } };
      } catch (error) { handleFailure(error, "preview", plan); }
    };
    function accept({ plan, evidence, quote, servicePreview, specificationBasis }: PreparedPlan, supply: Awaited<ReturnType<MatchCore["readWaitlistSupply"]>>, remainingFrom: number) {
      if (!supply || !Array.isArray(supply.deficits)) throw new ServiceUnavailableException("候补查货缺少原库存裁定");
      const { fulfillmentLocationId } = plan.request;
      const { inventory, physicalInventory = inventory, deficits, services, pendingReturn, documentRestricted, equipment,
        documentRestrictedLineIndexes = [] } = supply;
      const period = bufferedRentalPeriod(plan.request.startAt, plan.request.endAt, quote.ruleSnapshot);
      const invalidInventory = (result: RentalAvailabilityResult) => !result || !Array.isArray(result.lines) || result.locationId !== fulfillmentLocationId
        || result.startAt !== period.startAt || result.endAt !== period.endAt || result.lines.length !== plan.request.lines.length
        || plan.request.lines.some((line, index) => {
          const row = result.lines[index];
          return !row || row.itemGroupId !== line.itemGroupId
            || row.requestedQuantity !== line.quantity || typeof row.available !== "boolean"
            || !Number.isSafeInteger(row.availableQuantity) || row.availableQuantity < 0
            || row.available && row.availableQuantity < row.requestedQuantity;
        })
        || result.available !== result.lines.every(row => row.available) || result.available && deficits.length > 0;
      if (invalidInventory(inventory) || physicalInventory !== inventory && (invalidInventory(physicalInventory)
        || inventory.lines.some((row, i) => row.available && !physicalInventory.lines[i].available
          || row.availableQuantity > physicalInventory.lines[i].availableQuantity))
        || !Array.isArray(documentRestrictedLineIndexes)
        || new Set(documentRestrictedLineIndexes).size !== documentRestrictedLineIndexes.length
        || documentRestrictedLineIndexes.some(index => !Number.isSafeInteger(index) || index < 0
          || index >= plan.request.lines.length || inventory.lines[index].available)
        || documentRestrictedLineIndexes.length > 0 && !documentRestricted
        || documentRestricted && inventory.available
        || quote.serviceSnapshots.length && typeof services?.available !== "boolean"
        || !(Date.parse(quote.expiresAt) > Date.now()) || Date.parse(plan.request.startAt) <= Date.now())
        throw new ServiceUnavailableException("候补整单库存或服务观察已失效");
      // 同一次观察可同时证明报价变化与数量缺口，库存分支返回前先核原选择。
      const selectedQuoteMatches = !choice || waitlistCandidateMatchesQuote(input, choice, quote);
      if (!selectedQuoteMatches) {
        restricted = true;
        reasons.add("已选方案的原报价或规则依据已变化，请核对原选择");
      }
      const { missing, verified, assignmentGaps } = assessDeficits(plan, physicalInventory, deficits, groups);
      if (!choice && plan.kind === "original") originalInventory = originalInventoryLines(input, plan, quote, physicalInventory, verified);
      if (assignmentGaps.size) {
        failed = true;
        complete = false;
        const scope = choice ? "已选方案" : plan.kind === "original" ? "原样方案" : "部分备选方案";
        reasons.add(scope + "的部分实物占用依据待核实，暂不能确认可交付数量");
      }
      if (quote.serviceSnapshots.length && !services?.available) {
        restricted = true;
        reasons.add("所需服务或运力当前无法承接整单");
      }
      if (documentRestricted) {
        restricted = true;
        const ids = [...new Set(documentRestrictedLineIndexes.flatMap(index => plan.sourceLines[index]))];
        const scope = choice ? "已选方案" : plan.kind === "original" ? "原样" : "部分方案";
        reasons.add((ids.length ? scope + "需求行 " + ids.join("、") : scope)
          + "缺少实物证照有效期覆盖整段租期的可交付资产");
      }
      if (!inventory.available) {
        if (pendingReturn && (plan.kind !== "original" || !verified.some(row => row.recovery?.has("awaitingReturn"))))
          reasons.add("部分方案仍需等待实物归还或承运验收，暂不能确认有货");
        if (!deficits.length && (!documentRestricted || !physicalInventory.available)) {
          complete = false;
          reasons.add("无法证明所选套装完整可用");
          return;
        }
        if (missing.length && (!quote.serviceSnapshots.length || services?.available)) shortage = true;
        if (choice && missing.length) reasons.add("已选方案在所选时段的可交付数量不足，请核对原选择");
        // 同一需求的其他日期、地点或替代方案不得扩大全部缺件数。
        if (!choice && plan.kind === "original") {
          shortages.push(...missing);
          for (const pool of missing) for (const reason of pool.recoveryReasons ?? []) reasons.add(reason);
        }
        if (!choice && (incomplete || documentRestrictedLineIndexes.length || assignmentGaps.size) && (!quote.serviceSnapshots.length || services?.available)) {
          const guidedLines = [...new Set([...documentRestrictedLineIndexes, ...assignmentGaps])];
          const truncated = prioritizeShortfall(plans, plan, remainingFrom, verified, guide, evidence.companionLines,
            guidedLines, reason => reasons.add(reason));
          complete = complete && !truncated;
        }
        return;
      }
      if (!selectedQuoteMatches) return;
      if (evidence.review && equipment !== "verified") {
        if (equipment === "incompatible") reportCompatibility("incompatible", "实际可排器材无法满足所选附件关系或整套兼容要求");
        else if (equipment === "unverified") reportCompatibility("unverified", "实际可排器材缺少明确的配对目标或适配依据，尚不能确认兼容");
        else { complete = false; reasons.add("实际器材组合尚未核完"); }
        return;
      }
      if (!quote.serviceSnapshots.length || services?.available) {
        if (equipment === "verified") evidence.basis.push("已核实整套器材存在连续可排且兼容的实物组合");
        const specifications = evidence.specifications ?? [];
        const candidate = candidateOf(input, plan, quote, observedAt,
          legacySelection ? evidence.basis : [...evidence.basis, ...specifications, ...(specificationBasis?.basis ?? [])],
          servicePreview, legacySelection, specificationBasis?.hash);
        if (choice) {
          const details = (row: WaitlistCandidate) => ({ kind: row.kind, request: row.request, differences: row.differences,
            ...(choice.allocations !== undefined && { allocations: candidateAllocations(row.allocations) }),
            ...(choice.servicePreview !== undefined && { servicePreview: row.servicePreview }),
            ...(choice.pricePreview !== undefined && { pricePreview: row.pricePreview }) });
          // 仅接受按当前完整原报价重建出的已知旧版说明，保留原件，逐行份额及业务条件仍作完整比较。
          const expectedDifferences = requestFingerprint(choice.differences);
          if ([candidate.differences, candidateDifferences(input, plan, quote, "services"),
            candidateDifferences(input, plan, quote, "legacy")]
            .some(differences => requestFingerprint(differences) === expectedDifferences))
            candidate.differences = [...choice.differences];
          if (requestFingerprint(details(candidate)) !== requestFingerprint(details(choice))) {
            reportCompatibility("unverified", "已选方案的完整请求、逐行分配或原差异尚不能核回，请保留原选择");
            return;
          }
          // 分别重建完整旧版和当前版数组，再与保存的整份依据比较。逐行份额与说明版本独立识别。
          const versions = selectedSpecifications !== undefined ? [candidate.basis] : [
            candidate.basis,
            candidateBasis(plan, quote, evidence.basis),
            ...(legacySelection ? [candidateBasis(plan, quote, evidence.basis, false)] : [])
          ];
          const expectedBasis = requestFingerprint(choice.basis);
          const matched = versions.find(basis => requestFingerprint(basis) === expectedBasis);
          if (!matched) {
            reportCompatibility("unverified", "已选方案的完整原依据无法按已知版本核回，请保留原选择");
            return;
          }
          // 公开说明只记录变更件的规格，完整成员的历史仍须由原目录修订时间证明连续性。
          // 同一次库存事务已按这些原件复核当前规格、目录及真实容量。
          if (camping && selectedSpecifications === undefined
            && [...matchingCatalogIds(plan, groups)].some(id => !(Date.parse(groups.get(id)?.updatedAt ?? "") <= Date.parse(choice.observedAt)))) {
            reportCompatibility("unverified", "原选择的完整历史规格尚不能核回，相关目录已更新或修订时间不全，请保留原选择核对");
            return;
          }
          candidate.basis = matched;
          candidate.candidateId = choice.candidateId;
          // 历史结构化字段按原件缺省值保留，本次观察与原选择各有自己的来源。
          if (choice.pricePreview === undefined) delete candidate.pricePreview;
          if (choice.servicePreview === undefined) delete candidate.servicePreview;
          candidate.expiresAt = iso(Math.min(Date.parse(candidate.expiresAt), Date.parse(choice.expiresAt)));
        }
        if (!comparisons.has(candidate.candidateId)) {
          candidates.push(candidate);
          comparisons.set(candidate.candidateId, planComparison(demand, plan));
        }
        if (demand.budget && demand.budget.currency === quote.currency && quote.payableAmount <= demand.budget.amount)
          withinBudget.add(candidate.candidateId);
      }
    }
    // 不在库存事务内试算报价。一次只预备相邻的同店方案，逐份保留报价和附件关系，缺口只调整未查询的队列。
    let position = 0;
    let stoppedForTime = false;
    const stopForTime = (stage: string) => {
      stoppedForTime = true;
      complete = false;
      reasons.add(choice ? `已选方案的${stage}达到本次复核时限，请保留原选择核对`
        : `本次${stage}达到查货时限，部分整单方案尚未核实`);
    };
    while (position < plans.length) {
      assertCurrent();
      if (Date.now() >= limit) { stopForTime("整单方案核对"); break; }
      // 展示名额用于最终投影。同类后续方案仍可能更符合预算或更少换件，继续在原方案数和时限内复核。
      const batch: PreparedPlan[] = [];
      const first = plans[position];
      // 原样先完成一次供给观察，后续慢试算不能耗尽它已经备好的查货预算。
      const maxBatch = first.kind === "original" ? 1 : WAITLIST_SUPPLY_BATCH_SIZE;
      const pools = new Set<string>();
      while (position < plans.length && batch.length < maxBatch && Date.now() < limit) {
        const plan = plans[position];
        if (plan.request.fulfillmentLocationId !== first.request.fulfillmentLocationId) break;
        const ids = quoteGroupIds(plan, groups);
        if (!ids) {
          complete = false;
          reasons.add("部分方案含套装成员的型号数超过原报价读取上限，请收窄清单");
          position++;
          continue;
        }
        for (const id of ids) pools.add(id);
        if (pools.size > maxQuoteGroups) break;
        position++;
        const prepared = await prepare(plan);
        if (prepared) batch.push(prepared);
      }
      if (!batch.length) {
        if (position < plans.length && Date.now() >= limit) { stopForTime("报价准备"); break; }
        continue;
      }
      if (Date.now() >= limit) { stopForTime("报价准备后的库存核对"); break; }
      assertCurrent();
      let supplies: Awaited<ReturnType<MatchCore["readWaitlistSupplyBatch"]>> | undefined;
      if (batch.length > 1) {
        try {
          const results = await core.readWaitlistSupplyBatch(tenantId, batch.map(({ quote, verify, evidence }) =>
            ({ quote, verify, reviewEquipment: evidence.review })));
          if (!Array.isArray(results) || results.length !== batch.length || batch.some((_, i) => !results[i]))
            throw new ServiceUnavailableException("候补批量观察缺少对应的整单结果");
          supplies = results;
        } catch (error) {
          // 组合查货是只读操作。单份不适用或合读超限时拆回原读口，失权和连接错误不能当作缺货。
          if (!(error instanceof ConflictException || error instanceof BadRequestException
            || error instanceof NotFoundException || error instanceof ServiceUnavailableException)) {
            handleFailure(error, "supply");
            continue;
          }
        }
      }
      for (const [index, item] of batch.entries()) {
        assertCurrent();
        if (!supplies && Date.now() >= limit) { stopForTime("库存核对"); break; }
        try {
          const supply = supplies ? supplies[index] : await core.readWaitlistSupply(tenantId, item.quote, item.verify, item.evidence.review);
          accept(item, supply, position);
        } catch (error) { handleFailure(error, "supply", item.plan); }
      }
    }
    assertCurrent();
    // 已在途的最后一批可以带回完整原结果。只有仍有未办核对才算因时限中止。
    if (!choice && !stoppedForTime && Date.now() >= limit)
      reasons.add("本次最后一批核对返回时已达到查货时限，结果按实际完成的核对保留");
    const ordered = candidates.filter(row => Date.parse(row.expiresAt) > Date.now());
    if (choice) {
      reasons.add("本次仅复核已选完整方案");
      const timedOut = Date.now() >= limit;
      const expired = !(Date.parse(choice.expiresAt) > Date.now());
      if (timedOut) reasons.add("已选方案本次复核超时，请按原选择重新核对");
      if (expired) reasons.add("已选方案已失效，请核对原选择");
      const verified = !timedOut && !expired ? ordered : [];
      if (!verified.length) reasons.add("本次未能确认已选完整方案，其他方案和整单供给仍待核对");
      return { observedAt, status: verified.length ? "available" : failed || compatibilityFailures.has("unverified") ? "unavailable"
        : timedOut || !complete ? "incomplete" : "restricted", complete: false,
        candidates: legacySelection ? verified.map(({ allocations, ...candidate }) => candidate) : verified, shortages: [], reasons: [...reasons] };
    }
    // 同类先看预算，再按改期幅度和换店、换型影响比较，完全相同时保留原搜索顺序。
    ordered.sort((a, b) => {
      const left = comparisons.get(a.candidateId)!, right = comparisons.get(b.candidateId)!;
      return preference[a.kind] - preference[b.kind]
        || Number(withinBudget.has(b.candidateId)) - Number(withinBudget.has(a.candidateId))
        || left.shift - right.shift || Number(left.moved) - Number(right.moved)
        || left.changedLines - right.changedLines || left.changedQuantity - right.changedQuantity;
    });
    if (ordered.length < candidates.length) { complete = false; reasons.add("部分方案已过期，请重新查货"); }
    const searchIncomplete = !complete;
    // 首轮类别也可能超过展示名额。先保留按原比较顺序最优的本档期混配，再轮转其余类别。
    // 最终仍按 ordered 投影，原样、预算与变更影响继续使用同一比较规则。
    const originalPartial = ordered.find(candidate => {
      const comparison = comparisons.get(candidate.candidateId)!;
      return comparison.keepsOriginalPart && comparison.shift === 0 && !comparison.moved;
    });
    const shown = new Set<WaitlistCandidate>(originalPartial ? [originalPartial] : []);
    const families = new Map<string, WaitlistCandidate[]>();
    for (const candidate of ordered) {
      const { family } = comparisons.get(candidate.candidateId)!;
      const rows = families.get(family) ?? [];
      rows.push(candidate);
      families.set(family, rows);
    }
    for (const candidate of interleave([...families.values()]
      .map(rows => interleaveBy(rows, candidate => comparisons.get(candidate.candidateId)!.window)))) {
      if (shown.size === maxCandidates) break;
      shown.add(candidate);
    }
    const valid = ordered.filter(candidate => shown.has(candidate));
    if (valid.length > 1) reasons.add("原样优先，同类依次比较同币种偏好预算、改期幅度、换店以及调整的原行和件数");
    if (new Set(valid.map(candidate => comparisons.get(candidate.candidateId)!.family)).size > 1)
      reasons.add("本次展示包含不同变更组合的已核实方案");
    if (valid.length < ordered.length) {
      complete = false;
      reasons.add(`已核实且仍有效的可用方案超过本次 ${maxCandidates} 条展示上限，部分候选未展示`);
      if (originalPartial) reasons.add("本次展示保留已核实的原档期部分换型方案");
    }
    if (searchIncomplete) reasons.add("仅核对了部分方案，尚未查全");
    const status = valid.length ? "available" : failed || compatibilityFailures.has("unverified") ? "unavailable" : !complete ? "incomplete"
      : shortage ? "shortage"
      : restricted || compatibilityFailures.has("incompatible") ? "restricted" : "unsupported";
    return { observedAt, status, complete, candidates: valid, shortages, reasons: [...reasons],
      ...(originalInventory && { originalInventory }) };
  };
}
