/** 需求硬条件只按客户可见的当前品类字段匹配。替代还要有原组合关系或已发布能力的正向依据。 */
import { clientCategoryFields, clientItemAttributes } from "./category-client-projection";
import { cameraAccessoryEvidence, cameraAccessoryFits, cameraAccessoryNeedsUnit, cameraCompanionEvidence, cameraEquipmentForReview,
  CAMERA_COMPATIBILITY_RULESET_VERSION, evaluateCameraCompatibility } from "./capabilities/camera-compatibility";
import { buildCapabilityEquipment } from "./equipment";
import { RentalCategoryCode, RentalInventoryMode, type RentalBundleComponent, type RentalCapability, type RentalCapabilityConfig,
  type RentalCapabilityEquipmentLine, type RentalItemGroup, type RentalQuoteSnapshotV1 } from "./contracts";
import type { RentalBusinessContext } from "./configuration-basis";
import type { WaitlistPlan } from "./waitlist-matching";
import type { WaitlistLine } from "./waitlist";

/** 同一次目录观察内复用启用的价组成员及默认计价单位。正式试算和事务复核仍走原报价入口。 */
export function waitlistPricing(context: RentalBusinessContext) {
  const byGroup = new Map<string, Set<string>>();
  const byModel = new Map<string, string[]>();
  const defaults = new Map<string, WaitlistLine["pricingUnit"]>();
  for (const group of context.pricingGroups ?? []) {
    if (group.status !== "enabled" || group.tenantId !== context.profile.tenantId) continue;
    const members = new Set(group.memberItemGroupIds);
    byGroup.set(group.id, members);
    defaults.set(group.id, group.defaultPricingUnit);
    for (const id of members) {
      const parents = byModel.get(id) ?? [];
      parents.push(group.id);
      byModel.set(id, parents);
    }
  }
  const includes = (price: string, model: string) => byGroup.get(price)?.has(model) === true;
  return {
    includes,
    defaultUnit: (price?: string) => price ? defaults.get(price) : context.settings.pricing.defaultUnit,
    shared: (expected: string, selected: string, price?: string) => price
      ? includes(price, expected) && includes(price, selected)
      : byModel.get(expected)?.some(id => includes(id, selected)) === true
  };
}

/** 原套装的每个必需位置只能被覆盖一次。与原换件入口一致，备选件按替代组配置的每套用量核对。 */
export function waitlistKitChanges(original: RentalItemGroup, selected: RentalItemGroup) {
  const required = original.bundleComponents.filter(part => !part.optional);
  const replacements = selected.bundleComponents.filter(part => !part.optional);
  if (!required.length || replacements.length !== required.length) return;
  const byId = new Map(original.bundleComponents.map(part => [part.itemGroupId, part]));
  if (byId.size !== original.bundleComponents.length) return;
  const defaults = new Map<string, RentalBundleComponent>();
  for (const part of required) {
    if (!Number.isSafeInteger(part.quantity) || part.quantity <= 0) return;
    if (!part.substitutionGroup) continue;
    if (defaults.has(part.substitutionGroup)) return;
    defaults.set(part.substitutionGroup, part);
  }
  const used = new Set<string>();
  const changes: Array<{ from: RentalBundleComponent; to: RentalBundleComponent }> = [];
  for (const part of replacements) {
    const source = byId.get(part.itemGroupId);
    if (!source || source.quantity !== part.quantity) return;
    const root = source.optional ? source.substitutionGroup && defaults.get(source.substitutionGroup) : source;
    if (!root || used.has(root.itemGroupId)) return;
    used.add(root.itemGroupId);
    if (source.optional) changes.push({ from: root, to: part });
  }
  return changes;
}

type CompatibilityReporter = (kind: "incompatible" | "unverified", reason: string) => void;
// 原摄影规则中的这些拒绝来自未登记的目标或正向关系，不证明器材物理上不适配。
const unverifiedCameraCodes = new Set(["equipment_target_ambiguous", "mount_relation_unknown", "charger_incompatible",
  "storage_incompatible", "port_unavailable", "cage_model_mismatch"]);
function rejectCameraCompatibility(codes: readonly string[], report?: CompatibilityReporter) {
  const incompatible = codes.some(code => !unverifiedCameraCodes.has(code));
  report?.(incompatible ? "incompatible" : "unverified", incompatible
    ? "部分摄影组合已被原器材规则拒绝，无法满足本次适配要求"
    : "部分摄影组合缺少必要规格、目标或正向适配关系，尚不能确认兼容");
  return null;
}

// 原试算的阻断在生成报价前抛出，警告随报价返回。两条路径只消费原判定代码，不透传原件详情。
const missingCapabilityCodes = new Set(["required_capability_unavailable", "capability_implementation_version_missing",
  "capability_not_applicable_to_category", "capability_hook_failed"]);
export function rejectWaitlistCapability(reasons: readonly { capability: RentalCapability; code: string }[],
  report?: CompatibilityReporter) {
  const decisions = reasons.filter(reason => !missingCapabilityCodes.has(reason.code));
  if (!decisions.length) {
    report?.("unverified", "部分方案的原品类能力或执行依据暂不可核实");
    return null;
  }
  if (decisions.some(row => row.capability !== "camera_compatibility")) {
    report?.("incompatible", "部分方案已被原品类能力规则拒绝");
    return null;
  }
  return rejectCameraCompatibility(decisions.map(row => row.code), report);
}

interface LineCompatibilityOptions {
  report?: CompatibilityReporter;
  specifications?: Set<string>;
}
const identityAttributes = new Set(["brand", "model", "manufacturer"]);
type ClientAttributes = ReturnType<typeof clientItemAttributes>;

function specificationDifferences(before: ClientAttributes, after: ClientAttributes) {
  const keys = new Set([...Object.keys(before.attributes), ...Object.keys(after.attributes)]);
  return [...keys].filter(key => before.attributes[key] !== after.attributes[key]).map(key =>
    (before.attributeLabels[key] ?? after.attributeLabels[key]) + " " + (before.attributes[key] ?? "未登记") + " → " + (after.attributes[key] ?? "未登记"));
}

/** 原替代组只登记成员和用量。没有已发布的换算或降级规则时，逐件保留公开规格，不能相加人数。
 * 父套装未填规格时沿实际必需件核实；相同原件保留旧路径，不要求补造历史属性。 */
function campingSpecifications(context: RentalBusinessContext, original: RentalItemGroup, selected: RentalItemGroup,
  requireEvidence: boolean, label: string, options: LineCompatibilityOptions) {
  const before = clientItemAttributes(context.category, original.attributes);
  const after = clientItemAttributes(context.category, selected.attributes);
  const supplied = (value: unknown) => value !== undefined && value !== null && value !== "";
  const fields = clientCategoryFields(context.category).filter(field => !identityAttributes.has(field.code)
    && (field.required || supplied(original.attributes[field.code]) || requireEvidence && supplied(selected.attributes[field.code])));
  if (!fields.length) {
    if (!requireEvidence) return true;
    options.report?.("unverified", "部分露营替代件缺少可公开的规格依据，尚不能确认满足原必要条件");
    return false;
  }
  const unverified: string[] = [], incompatible: string[] = [];
  const specifications: string[] = [];
  for (const field of fields) {
    if (!Object.hasOwn(before.attributes, field.code) || !Object.hasOwn(after.attributes, field.code)) {
      unverified.push("部分露营替代件的" + field.label + "公开依据不全，尚不能确认适配");
    } else if (before.attributes[field.code] !== after.attributes[field.code]) {
      incompatible.push("部分露营替代件的" + field.label + "与原必要规格不一致（"
        + before.attributes[field.code] + " → " + after.attributes[field.code] + "）");
    } else specifications.push(field.label + " " + before.attributes[field.code] + (field.unit ? " " + field.unit : ""));
  }
  // 一项已证实的硬冲突已能排除此替代，不能因另一字段缺省将它降成待核路径。
  if (incompatible.length || unverified.length) {
    const kind = incompatible.length ? "incompatible" : "unverified";
    for (const reason of incompatible.length ? incompatible : unverified) options.report?.(kind, reason);
    return false;
  }
  if (options.specifications) {
    const differences = specificationDifferences(before, after);
    options.specifications.add(label + "，公开规格已核对（" + specifications.join("、") + "）"
      + (differences.length ? "，" + differences.join("，") : ""));
  }
  return true;
}

/** 在展开数量、日期和地点之前排除目录已能确定的不适用型号。附件与主件仍须按实际选行共同核实。 */
export function fitsWaitlistLine(context: RentalBusinessContext, groups: Map<string, RentalItemGroup>,
  original: WaitlistLine, id: string, evidence?: Set<string>, pricing = waitlistPricing(context), options: LineCompatibilityOptions = {}) {
  const selected = groups.get(id), expected = groups.get(original.itemGroupId);
  if (!selected || !expected) {
    options.report?.("unverified", "部分原型号或替代型号的目录资料不全，尚不能核实适配");
    return false;
  }
  if (selected.status !== "enabled" || expected.status !== "enabled"
    || selected.tenantId !== context.profile.tenantId || expected.tenantId !== context.profile.tenantId
    || selected.categoryCode !== context.category.code || selected.categoryCode !== expected.categoryCode || selected.unit !== expected.unit
    || selected.inventoryMode !== expected.inventoryMode) {
    options.report?.("incompatible", "部分型号已停用或不满足原范围、库存模式及计量单位要求");
    return false;
  }
  if (original.pricingGroupId && !pricing.includes(original.pricingGroupId, id)) {
    options.report?.("incompatible", "部分型号不在所选原定价分组的可分配范围内");
    return false;
  }
  if (original.requirements) {
    const { attributes } = clientItemAttributes(context.category, selected.attributes);
    const requirements = Object.entries(original.requirements);
    const missing = requirements.some(([key]) => !Object.hasOwn(attributes, key));
    const changed = requirements.some(([key, value]) => Object.hasOwn(attributes, key) && String(attributes[key]) !== value);
    if (changed) options.report?.("incompatible", "部分型号与客户指定的必要规格不符");
    else if (missing) options.report?.("unverified", "部分型号缺少客户必要规格的公开依据，尚不能确认适配");
    if (missing || changed) return false;
  }
  if (selected.inventoryMode === RentalInventoryMode.Bundle) {
    const required = selected.bundleComponents.filter(part => !part.optional);
    if (required.some(part => {
      const component = groups.get(part.itemGroupId);
      return component && (component.status !== "enabled" || component.tenantId !== selected.tenantId
        || component.categoryCode !== selected.categoryCode || component.inventoryMode === RentalInventoryMode.Bundle);
    })) {
      options.report?.("incompatible", "部分套装必需件已停用或不满足原品类及组成要求");
      return false;
    }
    if (!required.length || required.some(part => !groups.has(part.itemGroupId)
      || !Number.isSafeInteger(part.quantity) || part.quantity <= 0)) {
      options.report?.("unverified", "部分套装的必需件目录或每套用量依据不足，尚不能核实完整组成");
      return false;
    }
  }
  if (selected === expected) return true;
  const camping = context.category.code === RentalCategoryCode.Camping;
  if (camping && !campingSpecifications(context, expected, selected, selected.inventoryMode !== RentalInventoryMode.Bundle,
    "行 " + original.lineId + " " + expected.name + " → " + selected.name, options)) return false;
  if (selected.inventoryMode !== RentalInventoryMode.Bundle) return true;
  const changes = waitlistKitChanges(expected, selected);
  if (!changes) {
    options.report?.("incompatible", "部分替代套装的必需位置、替代组或每套用量与原组成不符");
    return false;
  }
  for (const { from, to } of changes) {
    const before = groups.get(from.itemGroupId), after = groups.get(to.itemGroupId);
    if (!before || !after || before.tenantId !== expected.tenantId || before.categoryCode !== expected.categoryCode
      || before.inventoryMode === RentalInventoryMode.Bundle) {
      options.report?.("unverified", "部分套装缺少原必需件与替代件的同品类目录依据");
      return false;
    }
    const name = before.status === "enabled" ? before.name : "原必需件";
    if (camping && !campingSpecifications(context, before, after, true,
      `行 ${original.lineId} 每套${name} ×${from.quantity}${before.unit} → ${after.name} ×${to.quantity}${after.unit}`, options)) return false;
    evidence?.add(`行 ${original.lineId} 每套${name} ×${from.quantity} → ${after.name} ×${to.quantity}`);
  }
  return true;
}

interface Unit { id: string; itemGroupId: string; attributes: Record<string, unknown> }
type EquipmentResult = "verified" | "incompatible" | "unverified" | "incomplete";
export interface WaitlistEquipmentReview {
  required: ReadonlyMap<string, number>;
  assetFields: readonly string[];
  verify(units: readonly Unit[]): EquipmentResult;
}
type Part = RentalCapabilityEquipmentLine & Pick<WaitlistLine, "lineId" | "parentLineId" | "requirements">
  & { needsCompanion: boolean; bundleId?: string };
const maxEquipmentSlots = 128;
const maxCombinations = 32;

function fitsOverrides(part: Part, unit: Unit) {
  if (part.attributes.role !== "body" || !part.requirements) return true;
  const { mount, powerDrawW } = part.requirements;
  const { assetMountOverride, assetPowerDrawW } = unit.attributes;
  if (mount && assetMountOverride != null && assetMountOverride !== "" && assetMountOverride !== mount) return false;
  return !powerDrawW || assetPowerDrawW == null || String(assetPowerDrawW) === powerDrawW;
}

/** 父、附件行填的是各自总量。按适配边配足较少一侧，余下的每件也必须有适配对象。
 * 例如两套各有自己的镜头可分别配对，不能把唯一适配的那支同时分给两台机身。
 * 数量件沿行容量匹配，避免将成批电池展开成逐件节点。 */
function coversPairs(children: Part[], columns: { parent: Part; links: boolean[] }[]) {
  // 额外镜头要配给套装中的机身，不能要求它也适配套内电池。每种被选套装都须有目标，
  // 命中的型号保留全部实物，避免仅一台改装机兼容时把其余机身从需量中删掉。
  const targets = new Map<string, Set<string>>();
  for (const { parent, links } of columns) {
    if (!parent.bundleId) continue;
    const models = targets.get(parent.bundleId) ?? new Set<string>();
    if (links.includes(true)) models.add(parent.itemGroupId);
    targets.set(parent.bundleId, models);
  }
  if ([...targets.values()].some(models => !models.size)) return false;
  const selected = columns.filter(({ parent }) => !parent.bundleId || targets.get(parent.bundleId)!.has(parent.itemGroupId));
  const parents = selected.map(row => row.parent);
  const allowed = children.map((_, i) => selected.map(row => row.links[i]));
  if (allowed.some(row => !row.includes(true)) || parents.some((_, j) => !allowed.some(row => row[j]))) return false;
  if (children.length === 1 || parents.length === 1 || allowed.every(row => !row.includes(false))) return true;
  const count = (rows: Part[]) => rows.reduce((sum, row) => sum + row.quantity, 0);
  let needed = Math.min(count(children), count(parents));
  const firstParent = children.length + 1, sink = firstParent + parents.length;
  const remaining = Array.from({ length: sink + 1 }, () => new Float64Array(sink + 1));
  for (const [i, child] of children.entries()) {
    remaining[0][i + 1] = child.quantity;
    for (const [j, parent] of parents.entries()) {
      if (allowed[i][j]) remaining[i + 1][firstParent + j] = Math.min(child.quantity, parent.quantity);
    }
  }
  parents.forEach((parent, j) => { remaining[firstParent + j][sink] = parent.quantity; });
  // 反向边允许把已试配的通用附件让给别的主件，避免贪心占掉唯一兼容位置。
  while (needed > 0) {
    const previous = new Int32Array(sink + 1).fill(-1);
    const queue = [0];
    for (const from of queue) {
      if (previous[sink] !== -1) break;
      for (let to = 1; to <= sink; to++) {
        if (remaining[from][to] <= 0 || previous[to] !== -1) continue;
        previous[to] = from;
        queue.push(to);
      }
    }
    if (previous[sink] === -1) return false;
    let amount = needed;
    for (let to = sink; to; to = previous[to]) amount = Math.min(amount, remaining[previous[to]][to]);
    for (let to = sink; to; to = previous[to]) {
      const from = previous[to];
      remaining[from][to] -= amount;
      remaining[to][from] += amount;
    }
    needed -= amount;
  }
  return true;
}

function pairingResult(parts: Part[], config: RentalCapabilityConfig, progress?: {
  expected: readonly Part[]; remaining: ReadonlyMap<string, number>;
}): "verified" | "incompatible" | "unverified" {
  const families = new Map<string, Part[]>();
  const attachments = new Map<string, Part[]>();
  let result: "verified" | "unverified" = "verified";
  for (const part of parts) {
    // 独立替代行不能拿本行的另一件作兼容依据。
    if (!progress && part.needsCompanion) {
      const proofs = parts.filter(other => other.lineId !== part.lineId)
        .map(other => cameraCompanionEvidence(config, part, other, parts));
      if (!proofs.includes(true)) {
        if (!proofs.includes(undefined)) return "incompatible";
        result = "unverified";
      }
    }
    const family = families.get(part.lineId);
    if (family) family.push(part);
    else families.set(part.lineId, [part]);
    if (part.parentLineId) {
      // 同一父行的镜头可分行选型后共同配足机身。电池、镜头及不同附件用途分别核量。
      const key = JSON.stringify([part.parentLineId, part.attributes.role ?? part.lineId, part.attributes.accessoryKind]);
      const children = attachments.get(key) ?? [];
      children.push(part);
      attachments.set(key, children);
    }
  }
  for (const children of attachments.values()) {
    const parentLineId = children[0].parentLineId!;
    const parents = families.get(parentLineId);
    // 主件及其全部附件行的份额齐全后，数量配对才成为可提前裁定的固定前缀。
    // 套装目标成员的选择依赖整单配对，沿完整器材上下文终核。
    if (progress && (progress.remaining.get(parentLineId) || parents?.some(parent => parent.bundleId)
      || progress.expected.some(part => part.parentLineId === parentLineId && progress.remaining.get(part.lineId)))) continue;
    if (!parents) return "incompatible";
    const missing: [number, number][] = [];
    const columns = parents.map((parent, j) => ({ parent, links: children.map((child, i) => {
      const evidence = cameraAccessoryEvidence(config, child, parent, parts);
      if (evidence === undefined) missing.push([j, i]);
      return evidence === true;
    }) }));
    if (coversPairs(children, columns)) continue;
    // 只在缺证时再核一次数量上界，区分确定配不齐和证据不足。该上界永远不能放行。
    for (const [j, i] of missing) columns[j].links[i] = true;
    if (!missing.length || !coversPairs(children, columns)) return "incompatible";
    result = "unverified";
  }
  return result;
}

/** 只在本次已核实的连续可用实物中找一组见证。不同需求行可以互换同型号单件，同一行内只枚举组合。 */
function cameraReview(parts: Part[], quantityLines: RentalCapabilityEquipmentLine[], config: RentalCapabilityConfig, deadline: number,
  fields: RentalBusinessContext["category"]["businessModel"]["assetFields"]): WaitlistEquipmentReview {
  const explicit = new Set<string>();
  const attributes = new Set(["assetMountOverride", "assetPowerDrawW"]);
  for (const relation of Array.isArray(config.relations) ? config.relations : []) {
    for (const ref of [relation.source, relation.target]) {
      if (ref.kind === "asset" && ref.id) explicit.add(ref.id);
      if (ref.kind === "attribute" && ref.field) attributes.add(ref.field);
    }
  }
  const assetFields = fields.filter(field => field.scope === "asset" && attributes.has(field.code)).map(field => field.code);
  const required = new Map<string, number>();
  for (const part of parts) {
    if (part.inventoryMode === RentalInventoryMode.Serialized)
      required.set(part.itemGroupId, (required.get(part.itemGroupId) ?? 0) + part.quantity);
  }
  function verify(units: readonly Unit[]): EquipmentResult {
    if (Date.now() >= deadline) return "incomplete";
    // 只有规则明确点名单件时才按编号区分。等价单件仍逐一取用，不能把三十几台同一改装型号耗成三十几次搜索。
    const pools = new Map<string, Map<string, Unit[]>>();
    const seen = new Set<string>();
    for (const unit of units) {
      if (!unit.id || seen.has(unit.id) || !required.has(unit.itemGroupId)) return "incomplete";
      seen.add(unit.id);
      const pool = pools.get(unit.itemGroupId) ?? new Map<string, Unit[]>();
      const key = explicit.has(unit.id) ? "id:" + unit.id : JSON.stringify(Object.entries(unit.attributes)
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
      const equivalent = pool.get(key) ?? [];
      equivalent.push(unit);
      pool.set(key, equivalent);
      pools.set(unit.itemGroupId, pool);
    }
    const choices: Array<{ part: Part; spare: number; pool: Unit[][] }> = [];
    const selected = parts.filter(part => part.inventoryMode !== RentalInventoryMode.Serialized);
    const firstUnit = selected.length;
    const outstanding = new Map<string, number>();
    for (const part of parts) {
      if (part.inventoryMode !== RentalInventoryMode.Serialized) continue;
      outstanding.set(part.lineId, (outstanding.get(part.lineId) ?? 0) + part.quantity);
      const pool = Array.from(pools.get(part.itemGroupId)?.values() ?? []).filter(rows => fitsOverrides(part, rows[0]));
      const spare = pool.reduce((count, rows) => count + rows.length, 0) - part.quantity;
      if (spare < 0) return "incompatible";
      choices.push({ part, spare, pool });
    }
    const progress = { expected: parts, remaining: outstanding };
    const paired = pairingResult(selected, config, progress);
    if (Date.now() >= deadline) return "incomplete";
    if (paired === "incompatible") return paired;
    // 先给指定改装规格的行选实物，宽松行不能把唯一合适的一件提前耗掉。
    choices.sort((a, b) => a.spare - b.spare);
    const slots = choices.flatMap(({ part, pool }) => Array.from({ length: part.quantity }, (_, index) =>
      ({ part, pool, last: index === part.quantity - 1 })));
    // 多行争用同一批实物可能始终凑不齐一整套。部分组合也计入枚举预算。
    let attempts = 0, probes = 0, unverified = false;
    function search(position: number, first: number): EquipmentResult {
      if (attempts >= maxCombinations || Date.now() >= deadline) return "incomplete";
      if (position === slots.length) {
        attempts++;
        const pairing = pairingResult(selected, config);
        if (pairing === "incompatible") return pairing;
        // 等价实物可以少枚举，配货规则仍逐件检查。合并同型号机身会跳过多机身目标核验。
        const findings = evaluateCameraCompatibility([...selected.slice(firstUnit), ...quantityLines], config);
        if (Date.now() >= deadline) return "incomplete";
        if (!findings.length && pairing === "verified") return "verified";
        if (findings.every(row => unverifiedCameraCodes.has(row.code))) unverified = true;
        return "incompatible";
      }
      const { part, last, pool } = slots[position];
      for (let index = first; index < pool.length; index++) {
        if (++probes > maxCombinations * maxEquipmentSlots || Date.now() >= deadline) return "incomplete";
        const unit = pool[index].at(-1);
        if (!unit) continue;
        const candidate = { ...part, quantity: 1, assetId: unit.id, attributes: { ...part.attributes, ...unit.attributes } };
        // 只有父行已齐且所有目标均已证冲突才提前排除。单个缺证配对不能盖过其余行的确定冲突。
        if (part.parentLineId && !outstanding.get(part.parentLineId) && !selected.some(row =>
          row.lineId === part.parentLineId && cameraAccessoryEvidence(config, candidate, row, selected) !== false)) continue;
        const left = outstanding.get(part.lineId)!;
        outstanding.set(part.lineId, left - 1);
        pool[index].pop();
        selected.push(candidate);
        // 封闭父附件组已不足时，直接回溯到这些份额，保留名额给其他实物配对。
        // 完整向量仍在叶节点计数，并沿原整单规则终核。
        let result: EquipmentResult = "incompatible";
        const prefix = left === 1 && position + 1 < slots.length ? pairingResult(selected, config, progress) : "verified";
        if (prefix !== "incompatible") result = search(position + 1, last ? 0 : index);
        if (Date.now() >= deadline) return "incomplete";
        if (result !== "incompatible") return result;
        selected.pop();
        pool[index].push(unit);
        outstanding.set(part.lineId, left);
      }
      return "incompatible";
    }
    const result = search(0, 0);
    return result === "incompatible" && unverified ? "unverified" : result;
  }
  return { assetFields, required, verify };
}

export function compatibleWaitlistPlan(context: RentalBusinessContext, groups: Map<string, RentalItemGroup>,
  plan: WaitlistPlan, quote: RentalQuoteSnapshotV1, deadline: number,
  pricing = waitlistPricing(context), report?: CompatibilityReporter): { basis: string[]; specifications?: string[]; review?: WaitlistEquipmentReview;
    companionLines?: (lineId: string) => string[] } | "incomplete" | null {
  const fields = context.category.businessModel.assetFields;
  const camera = quote.capabilitySnapshot?.find(row => row.code === "camera_compatibility");
  const rejected = quote.capabilityDecisions?.filter(row => row.decision !== "allow") ?? [];
  if (camera && camera.implementationVersion !== CAMERA_COMPATIBILITY_RULESET_VERSION) {
    report?.("unverified", "本次摄影兼容规则版本暂不可核实");
    return null;
  }
  if (rejected.length) return rejectWaitlistCapability(rejected.flatMap(row =>
    row.riskCodes.map(code => ({ capability: row.capability, code }))), report);
  const equipment = buildCapabilityEquipment(groups, plan.selections, fields);
  const evidence = new Set<string>();
  const specifications = new Set<string>();
  // 报价看到套装父行，指定附件须沿本次实际必需件配对。目录排查与实物复核复用同一份展开。
  const expanded: Part[][] = [];
  const quantityLines = new Map<string, RentalCapabilityEquipmentLine>();
  let slots = 0;
  if (camera) for (const [index, row] of equipment.entries()) {
    if (Date.now() >= deadline) return "incomplete";
    const { lineId, parentLineId, requirements, pricingGroupId } = plan.selections[index].original;
    const bundle = row.inventoryMode === RentalInventoryMode.Bundle;
    const items = !bundle ? [row] : buildCapabilityEquipment(groups,
      groups.get(row.itemGroupId)!.bundleComponents.filter(part => !part.optional)
        .map(part => ({ itemGroupId: part.itemGroupId, quantity: row.quantity * part.quantity })), fields);
    if (!items.length) {
      report?.("unverified", "部分摄影套装缺少实际必需件依据，尚不能核实完整组成");
      return null;
    }
    const parts: Part[] = [];
    for (const item of items) {
      slots += item.inventoryMode === RentalInventoryMode.Serialized ? item.quantity : 1;
      if (slots > maxEquipmentSlots || !Number.isSafeInteger(item.quantity) || item.quantity < 1) return "incomplete";
      if (item.inventoryMode !== RentalInventoryMode.Serialized) {
        // 原订单按报价行及实际组件建预占。合报的原需求行可以合量，套内和散租的同池组件仍是两条分配。
        const key = JSON.stringify([pricingGroupId, row.itemGroupId, item.itemGroupId]);
        const prior = quantityLines.get(key);
        if (prior) prior.quantity += item.quantity;
        else quantityLines.set(key, { ...item });
      }
      parts.push({ ...item, lineId, parentLineId, needsCompanion: false,
        ...(bundle ? { bundleId: row.itemGroupId } : { requirements }) });
    }
    expanded.push(parts);
  }
  const canPair = (child: number, parent: number, equipment?: readonly Part[]) => camera && expanded[child].every(accessory =>
    expanded[parent].some(target => cameraAccessoryFits(camera.config, accessory, target, equipment)
      || cameraAccessoryNeedsUnit(camera.config, accessory, target)));
  const rejectCamera = () => rejectCameraCompatibility(evaluateCameraCompatibility(
    cameraEquipmentForReview(expanded.flat(), camera!.config), camera!.config).map(row => row.code), report);
  const family = new Map<string, number[]>();
  const children = new Map<string, number[]>();
  for (const [i, { original: row }] of plan.selections.entries()) {
    const indexes = family.get(row.lineId) ?? [];
    indexes.push(i);
    family.set(row.lineId, indexes);
    if (row.parentLineId) {
      const accessories = children.get(row.parentLineId) ?? [];
      accessories.push(i);
      children.set(row.parentLineId, accessories);
    }
  }
  for (const [index, { original }] of plan.selections.entries()) {
    const line = equipment[index], selected = groups.get(line.itemGroupId), expected = groups.get(original.itemGroupId);
    if (!selected || !expected || selected.tenantId !== quote.tenantId
      || !fitsWaitlistLine(context, groups, original, selected.id, evidence, pricing, { report, specifications })) return null;
    if (original.requirements && Object.keys(original.requirements).length) evidence.add("已按当前目录核对必要规格");
    const changed = selected.id !== expected.id;
    if (changed && !original.alternativeItemGroupIds?.includes(selected.id)) return null;
    // 整单中其他主件适配，并不能证明指定的父行适配。原样方案也须核实客户声明的附件关系。
    if (original.parentLineId) {
      const parents = family.get(original.parentLineId);
      if (!parents) {
        report?.("unverified", "部分附件缺少对应的原需求主件行，尚不能核实适配");
        return null;
      }
      if (camera) {
        if (changed && selected.inventoryMode !== RentalInventoryMode.Bundle
          && (!line.attributes.role || line.attributes.role !== expected.attributes.role)) {
          const rolesKnown = Boolean(line.attributes.role && expected.attributes.role);
          report?.(rolesKnown ? "incompatible" : "unverified", rolesKnown
            ? "部分摄影替代附件与原附件的器材角色不符" : "部分摄影替代附件缺少器材角色依据，尚不能确认适配");
          return null;
        }
        if (!parents.some(i => canPair(index, i))) return rejectCamera();
        evidence.add("已核对所选主件及附件适配关系");
      } else {
        // 露营附件沿原套装和实际所选套装的必需件关系核实，附加行的数量仍另交整单共池核算。
        const member = (kit: RentalItemGroup | undefined, id: string) => kit?.inventoryMode === RentalInventoryMode.Bundle
          && kit.bundleComponents.some(part => !part.optional && part.itemGroupId === id);
        if (context.category.code !== RentalCategoryCode.Camping || !parents.some(i =>
          member(groups.get(plan.selections[i].original.itemGroupId), expected.id)
          && member(groups.get(equipment[i].itemGroupId), selected.id))) {
          report?.("unverified", "部分附件缺少原套装和所选套装的必需件关系依据，尚不能确认适配");
          return null;
        }
        evidence.add("已核对所选露营套装及必需件关系");
      }
    }
    if (!changed) continue;
    const before = clientItemAttributes(context.category, expected.attributes);
    const after = clientItemAttributes(context.category, selected.attributes);
    const specs = specificationDifferences(before, after);
    evidence.add([expected.name + " → " + selected.name, ...specs].join("，"));
    if (selected.inventoryMode === RentalInventoryMode.Bundle) {
      evidence.add("套装必需件逐项相同或属于原替代组");
      continue;
    }
    if (original.parentLineId) continue;
    // 定价组本身只说明计价关系。替代型号还须符合已发布的可分配范围和同类规格。
    const assignment = pricing.shared(expected.id, selected.id, original.pricingGroupId);
    const dependents = children.get(original.lineId);
    const compatible = camera && line.attributes.role && line.attributes.role === expected.attributes.role
      && (dependents ? dependents.some(i => canPair(i, index))
        : plan.selections.some((other, i) => other.original.lineId !== original.lineId
          && (line.attributes.role === "body" ? canPair(i, index) : canPair(index, i))));
    if (compatible) {
      if (!dependents) for (const part of expanded[index]) part.needsCompanion = true;
      evidence.add("已按原摄影器材规则核对实际组合");
    } else {
      // 当同单含机身时，不能凭同价、同卡口就把缺像场或配对凭据的镜头列为可替代。
      if (!assignment || expected.attributes.role === "lens" && equipment.some(row => row.attributes.role === "body"
        || groups.get(row.itemGroupId)?.bundleComponents.some(part => !part.optional
          && groups.get(part.itemGroupId)?.attributes.role === "body"))) {
        if (camera) return rejectCamera();
        report?.("incompatible", "部分替代型号缺少本次所需的原可分配关系");
        return null;
      }
      const required = Object.keys(before.attributes).filter(key => key !== "brand" && key !== "model" && key !== "manufacturer");
      if (!required.length || !required.every(key => after.attributes[key] === before.attributes[key])) {
        const changed = required.some(key => Object.hasOwn(after.attributes, key) && after.attributes[key] !== before.attributes[key]);
        report?.(changed ? "incompatible" : "unverified", changed
          ? "部分替代型号与原必要公开规格不符" : "部分替代型号缺少必要公开规格依据，尚不能确认适配");
        return null;
      }
      evidence.add("在原可分配型号范围内且公开规格一致");
    }
  }
  if (!camera) return { basis: [...evidence], specifications: [...specifications] };
  const parts = expanded.flat();
  const review = parts.some(row => row.inventoryMode === RentalInventoryMode.Serialized)
    ? cameraReview(parts, [...quantityLines.values()], camera.config, deadline, fields) : undefined;
  // 档案级未命中单件关系不能截断实物核验。纯数量清单也须复核拆配后的实际总量。
  if (!review) {
    const findings = evaluateCameraCompatibility([...quantityLines.values()], camera.config);
    const pairing = pairingResult(parts, camera.config);
    if (pairing === "incompatible") {
      report?.("incompatible", "所选器材无法按需量配齐指定的主件与附件");
      return null;
    }
    if (pairing === "unverified" || findings.length) return rejectCameraCompatibility(findings.map(row => row.code), report);
  }
  // 缺口才展开相邻行。单件级适配尚待核实时保留搜索线索，后续备选仍须重新报价和核实实物。
  const companionLines = (lineId: string) => {
    const related = new Set<string>();
    for (const index of family.get(lineId) ?? []) {
      const own = plan.selections[index].original;
      for (const [other, { original }] of plan.selections.entries()) {
        if (Date.now() >= deadline) return [...related];
        if (original.lineId === lineId) continue;
        if ((!original.parentLineId || original.parentLineId === lineId) && canPair(other, index, parts)
          || (!own.parentLineId || own.parentLineId === original.lineId) && canPair(index, other, parts)) related.add(original.lineId);
      }
    }
    return [...related];
  };
  return { basis: [...evidence], specifications: [...specifications], review, companionLines };
}
