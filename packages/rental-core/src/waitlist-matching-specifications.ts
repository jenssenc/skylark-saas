/** 整单匹配采用的型号与规格内容摘要。调用者提供已获权观察，沿原库存事务复核同一目录。
 * 原件、选件及必需成员按身份和内容绑定，公开说明只投影客户可见字段。 */
import { BadRequestException, ServiceUnavailableException } from "@nestjs/common";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { validateRentalCategoryAttributes } from "./category-attributes";
import { clientCategoryFields, clientItemAttributes } from "./category-client-projection";
import { RentalInventoryMode, type RentalItemGroup } from "./contracts";
import type { RentalBusinessContext } from "./configuration-basis";
import type { WaitlistCandidate, WaitlistDemand } from "./waitlist";
import { waitlistKitChanges } from "./waitlist-matching-compatibility";

export const WAITLIST_SPECIFICATION_ID_VERSION = "spec1";
export interface WaitlistSpecificationBasis { hash: string; basis: string[] }
type Allocation = NonNullable<WaitlistCandidate["allocations"]>[number];
type PricingBasis = { id: string; hash: string };
const compareId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/** 只复用本次目录观察的投影，权限、库存和报价继续逐份核验。 */
export function createWaitlistSpecificationReader(context: RentalBusinessContext,
  groups: ReadonlyMap<string, RentalItemGroup> = new Map(context.groups.map(row => [row.id, row]))) {
  const fields = context.category.businessModel.assetFields.filter(field => field.scope === "item_group"
    && field.code !== "__itemGroupMedia").sort((a, b) => compareId({ id: a.code }, { id: b.code }));
  const publicFields = clientCategoryFields(context.category).filter(field => field.code !== "__itemGroupMedia");
  const definitionHash = requestFingerprint({ categoryVersionId: context.categoryVersionId,
    categoryAdoptionRevision: context.categoryAdoptionRevision, fields });
  const cache = new Map<string, { id: string; hash: string; basis: string }>();
  const pricingByModel = new Map<string, PricingBasis[]>();
  for (const row of context.pricingGroups ?? []) {
    if (row.tenantId !== context.profile.tenantId || row.categoryCode !== context.category.code || row.status !== "enabled") continue;
    const basis = { id: row.id, hash: requestFingerprint({ id: row.id, defaultPricingUnit: row.defaultPricingUnit ?? null,
      memberItemGroupIds: [...row.memberItemGroupIds].sort() }) };
    for (const id of new Set(row.memberItemGroupIds)) {
      const applicable = pricingByModel.get(id) ?? [];
      applicable.push(basis);
      pricingByModel.set(id, applicable);
    }
  }
  const missing = () => new ServiceUnavailableException("整单型号、规格或必要组成依据不全，请重新核对");
  function group(id: string) {
    const row = groups.get(id);
    if (!row || row.tenantId !== context.profile.tenantId || row.categoryCode !== context.category.code
      || !row.attributes || typeof row.attributes !== "object" || Array.isArray(row.attributes)
      || !Array.isArray(row.bundleComponents) || typeof row.unit !== "string" || !row.unit.trim()
      || !Object.values(RentalInventoryMode).includes(row.inventoryMode)
      || !["enabled", "disabled"].includes(row.status)) throw missing();
    return row;
  }
  function facts(id: string) {
    const cached = cache.get(id);
    if (cached) return cached;
    const row = group(id);
    const values = fields.map(field => ({ code: field.code,
      value: Object.hasOwn(row.attributes, field.code) ? row.attributes[field.code] ?? null : null }));
    const attributes = Object.fromEntries(values.map(({ code, value }) => [code, value]));
    // 与原建档一致，套装父项不强制继承单品必填字段，实际必需成员仍逐件核实。
    try { validateRentalCategoryAttributes(fields, "item_group", attributes, {}, row.inventoryMode !== RentalInventoryMode.Bundle); }
    catch (error) { if (error instanceof BadRequestException) throw missing(); throw error; }
    const components = row.bundleComponents.map(part => ({ itemGroupId: part.itemGroupId, quantity: part.quantity,
      optional: Boolean(part.optional), substitutionGroup: part.substitutionGroup ?? null }))
      .sort((a, b) => compareId({ id: a.itemGroupId }, { id: b.itemGroupId }));
    if (new Set(components.map(part => part.itemGroupId)).size !== components.length
      || components.some(part => !Number.isSafeInteger(part.quantity) || part.quantity <= 0)
      || row.inventoryMode !== RentalInventoryMode.Bundle && components.length) throw missing();
    const projected = clientItemAttributes(context.category, attributes);
    const descriptions = publicFields.map(field => field.label + " " + (projected.attributes[field.code] === ""
      ? "待核" : projected.attributes[field.code] ?? "待核")
      + (field.unit && Object.hasOwn(projected.attributes, field.code) ? " " + field.unit : ""));
    const required = components.filter(part => !part.optional);
    const composition = required.map(part => part.itemGroupId + " ×" + part.quantity).join("、");
    const result = { id, hash: requestFingerprint({ id, tenantId: row.tenantId, categoryCode: row.categoryCode,
      inventoryMode: row.inventoryMode, unit: row.unit, status: row.status, attributes: values, components }),
      basis: (row.status === "enabled" ? row.name : "原型号或成员") + "（" + row.id + "）"
        + (descriptions.length ? "，" + descriptions.join("、") : "，当前品类未发布客户可见规格")
        + (composition ? "，每套必需件 " + composition : "") };
    cache.set(id, result);
    return result;
  }
  return (demand: WaitlistDemand, allocations: readonly Allocation[], deadline = Number.POSITIVE_INFINITY):
    WaitlistSpecificationBasis | "incomplete" => {
    if (Date.now() >= deadline) return "incomplete";
    if (!context.categoryVersionId || !Number.isSafeInteger(context.categoryAdoptionRevision)
      || context.categoryAdoptionRevision! < 0 || !allocations.length
      || new Set(fields.map(field => field.code)).size !== fields.length) throw missing();
    const originals = new Map(demand.lines.map(line => [line.lineId, line]));
    if (!originals.size || originals.size !== demand.lines.length
      || demand.lines.some(line => !Number.isSafeInteger(line.quantity) || line.quantity <= 0)) throw missing();
    const remaining = new Map(demand.lines.map(line => [line.lineId, line.quantity]));
    const sourceIds = new Set<string>();
    const selectedIds = new Set<string>();
    const used = new Set<string>();
    const relations = [];
    const basis = ["整单型号与规格依据 v1"];
    for (const allocation of allocations) {
      if (Date.now() >= deadline) return "incomplete";
      const original = originals.get(allocation.lineId);
      if (!original || !Number.isSafeInteger(allocation.quantity) || allocation.quantity <= 0
        || allocation.quantity > remaining.get(original.lineId)!
        || allocation.itemGroupId !== original.itemGroupId && !original.alternativeItemGroupIds?.includes(allocation.itemGroupId)
        || (original.pricingGroupId || original.usageQuantity !== undefined) && allocation.quantity !== original.quantity) throw missing();
      const key = JSON.stringify([allocation.lineId, allocation.itemGroupId]);
      if (used.has(key)) throw missing();
      used.add(key);
      remaining.set(original.lineId, remaining.get(original.lineId)! - allocation.quantity);
      const before = group(original.itemGroupId), after = group(allocation.itemGroupId);
      sourceIds.add(before.id);
      selectedIds.add(after.id);
      const changes = before.id !== after.id && after.inventoryMode === RentalInventoryMode.Bundle
        ? waitlistKitChanges(before, after) : [];
      if (!changes) throw missing();
      relations.push({ lineId: original.lineId, parentLineId: original.parentLineId ?? null,
        originalItemGroupId: before.id, originalQuantity: original.quantity,
        itemGroupId: after.id, quantity: allocation.quantity,
        changes: changes.map(({ from, to }) => ({ from: from.itemGroupId, fromQuantity: from.quantity,
          to: to.itemGroupId, toQuantity: to.quantity, substitutionGroup: from.substitutionGroup ?? null })) });
      basis.push("需求行 " + original.lineId + " 原型号 " + before.id + " ×" + original.quantity
        + "，本方案采用 " + after.id + " ×" + allocation.quantity);
      for (const { from, to } of changes) basis.push("需求行 " + original.lineId + " 每套 " + from.itemGroupId + " ×"
        + from.quantity + " → " + to.itemGroupId + " ×" + to.quantity + "，已核对原登记替代关系");
    }
    if ([...remaining.values()].some(quantity => quantity !== 0)) throw missing();
    const ids = new Set([...sourceIds, ...selectedIds]);
    for (const id of [...ids]) {
      const row = group(id);
      const required = row.bundleComponents.filter(part => !part.optional);
      if (row.inventoryMode === RentalInventoryMode.Bundle && !required.length) throw missing();
      for (const part of required) {
        const member = group(part.itemGroupId);
        if (member.inventoryMode === RentalInventoryMode.Bundle) throw missing();
        ids.add(member.id);
      }
    }
    const objects = [];
    for (const id of [...ids].sort()) {
      if (Date.now() >= deadline) return "incomplete";
      const row = facts(id);
      objects.push({ id, hash: row.hash });
      const role = sourceIds.has(id) && selectedIds.has(id) ? "原型号及选中型号" : sourceIds.has(id) ? "原型号"
        : selectedIds.has(id) ? "选中型号" : "必需成员";
      basis.push(role + " " + row.basis);
    }
    const pricingGroups = new Map<string, PricingBasis>();
    for (const id of new Set([...sourceIds, ...selectedIds])) {
      if (Date.now() >= deadline) return "incomplete";
      for (const row of pricingByModel.get(id) ?? []) pricingGroups.set(row.id, row);
    }
    if (Date.now() >= deadline) return "incomplete";
    const hash = requestFingerprint({ version: WAITLIST_SPECIFICATION_ID_VERSION, definitionHash,
      objects, pricingGroups: [...pricingGroups.values()].sort(compareId),
      relations: relations.sort((a, b) => compareId({ id: a.lineId }, { id: b.lineId })
        || compareId({ id: a.itemGroupId }, { id: b.itemGroupId })) });
    return Date.now() >= deadline ? "incomplete" : { hash, basis };
  };
}
