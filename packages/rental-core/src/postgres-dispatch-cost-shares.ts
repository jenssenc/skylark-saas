/** 同次原运输观察内核资产份额。数量型只接受原租金确认的逐分配批次映射，不能以同池余额猜批次。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { splitCostCents } from "./operating-lot-costs";
import { decodePossessionJson } from "./postgres-asset-possession";
import { requestFingerprint } from "./postgres-idempotency";
import { sumMoney } from "./money";
import { dispatchCostLotAllocations, dispatchCostReturnAllocations } from "./postgres-dispatch-cost-allocations";
import type { DispatchReturnAllocation } from "./postgres-dispatch-handover";
import type { DispatchActor, DispatchServices, DispatchTx } from "./transport-dispatch-access";
import type { DispatchCostBasis, DispatchCostFields, DispatchCostRecord } from "./transport-dispatch-costs";

const group = z.object({ id: z.string(), tenantId: z.string(), unit: z.string().min(1).max(191), inventoryMode: z.literal("serialized") });
type Target = Omit<DispatchCostRecord["shares"][number], "amount" | "capital" | "expense">;
type LotLine = Awaited<ReturnType<typeof dispatchCostLotAllocations>>[number];
type LotTarget = { lotId: string; revision: number; quantity: number };

/** 送出的一份原领取可在多次实收中归到不同批次。回收只沿本趟仓收指定的那一份。 */
function carriedLots(line: LotLine, item: DispatchCostBasis["goods"][number], returned?: DispatchReturnAllocation) {
  if (!item.allocationId) return;
  const unit = line.units.get(item.itemGroupId);
  const original = line.byId.get(returned?.allocationId ?? item.allocationId);
  if (!unit || !original || original.allocation.itemGroupId !== item.itemGroupId) return;
  const pickup = original.allocation.metadata.pickupReceipt;
  if (pickup.sourceAllocationId !== item.allocationId || returned && (returned.dispositionId !== original.dispositionId
    || returned.quantity !== original.allocation.quantity || returned.pickupQuantity !== pickup.quantity)) return;
  const parts = returned ? [original] : line.byPickup.get(item.allocationId);
  if (!parts) return;
  const byLot = new Map<string, LotTarget>();
  for (const { allocation } of parts) {
    for (const { lotId, revision, slice } of line.portions.get(allocation.id)!) {
      const quantity = (byLot.get(lotId)?.quantity ?? 0) + slice.quantity;
      byLot.set(lotId, { lotId, revision, quantity });
    }
  }
  const targets = [...byLot.values()].sort((a,b) => a.lotId < b.lotId ? -1 : a.lotId > b.lotId ? 1 : 0);
  const splits = parts.filter(part => part !== original).map(part => part.allocation)
    .sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const hash = requestFingerprint({ orderId: line.orderId, orderLineId: line.orderLineId, targets,
    ...(returned && { returned }), ...(splits.length && { splits }) });
  return { targets, hash, unit, picked: returned?.quantity ?? pickup.quantity, pickupLocationId: line.pickupLocationId };
}

export async function dispatchCostShares(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  source: DispatchCostBasis, fields: DispatchCostFields): Promise<Pick<DispatchCostRecord, "shares" | "unassigned">> {
  const amounts = { capital: 0, expense: 0 };
  for (const row of fields.classification.allocations) amounts[row.classification] = Math.round(row.amount * 100);
  const pending = (reasons: string[]): Pick<DispatchCostRecord, "shares" | "unassigned"> => ({ shares: [], unassigned: {
    amount: sumMoney([amounts.capital / 100, amounts.expense / 100]), capital: amounts.capital / 100,
    expense: amounts.expense / 100, reasons: [...new Set(reasons)] } });
  if (fields.allocationMethod === "unassigned") return pending(["allocation_not_confirmed"]);
  // 只证部分包裹内容时无法确定整份费用的数量分母，保留已证物品但不把未知份额摊给它们。
  if (source.task.kind === "carrier" && source.parcelContents?.complete === false) return pending(source.gaps);
  const from = Date.parse(fields.classification.serviceFrom), until = Date.parse(fields.classification.serviceTo);
  const carried = source.goods.filter(row => from === until
    ? Date.parse(row.loadedAt) <= from && from <= Date.parse(row.unloadedAt)
    : Date.parse(row.loadedAt) < until && Date.parse(row.unloadedAt) > from);
  const byAllocation = new Map<string, DispatchCostBasis["goods"][number]>();
  // 同一原分配的已失与余量按凭证窗口合回真实数量；窗口开始前已失份额不再参加后续运输。
  for (const item of carried) {
    const key = item.allocationId ? JSON.stringify([item.orderId, item.allocationId]) : item.key;
    const previous = byAllocation.get(key);
    if (previous && (previous.itemGroupId !== item.itemGroupId || previous.assetId !== item.assetId
      || previous.locationId !== item.locationId || !Number.isSafeInteger(previous.quantity + item.quantity)))
      throw new ConflictException("同一原运输分配的数量、型号或地点不一致");
    byAllocation.set(key, previous ? { ...previous, quantity: previous.quantity + item.quantity,
      loadedAt: Date.parse(previous.loadedAt) < Date.parse(item.loadedAt) ? previous.loadedAt : item.loadedAt,
      unloadedAt: Date.parse(previous.unloadedAt) > Date.parse(item.unloadedAt) ? previous.unloadedAt : item.unloadedAt }
      : { ...item, key });
  }
  const goods = [...byAllocation.values()];
  if (!goods.length) return pending(source.gaps.length ? source.gaps : ["transport_goods_missing"]);
  const sources = services.foundation.coreFacts.preventiveSources(tx, actor.tenantId, actor.workspaceId);
  const returned = await dispatchCostReturnAllocations(tx, actor, source);
  const orderAssets = goods.filter(row => row.orderId && row.assetId);
  const units = new Map<string, { unit: string; hash: string }>();
  if (orderAssets.length) {
    // 套装原报价行与组成型号不同，单件仍逐实际分配核对原报价冻结单位。
    const rows = await tx.$queryRaw<{ key: string; groups: unknown }[]>(sql`
      SELECT w.key,jsonb_agg(jsonb_build_object('id',g.body->'id','tenantId',g.body->'tenantId',
        'unit',g.body->'unit','inventoryMode',g.body->'inventoryMode')) AS groups
      FROM jsonb_to_recordset(${JSON.stringify(orderAssets)}::jsonb)
        w(key text,"orderId" text,"orderLineId" text,"itemGroupId" text,"allocationId" text,"assetId" text)
      JOIN rental_orders o ON o.id=w."orderId" AND o."tenantId"=${actor.tenantId} AND o."workspaceId"=${actor.workspaceId}
      JOIN rental_order_lines l ON l.id=w."orderLineId" AND l."orderId"=o.id
      JOIN rental_allocations a ON a.id=w."allocationId" AND a."orderId"=o.id AND a."orderLineId"=l.id AND a."itemGroupId"=w."itemGroupId"
        AND a."assetId"=w."assetId" AND a.quantity=1
      JOIN rental_quotes q ON q.id=o."quoteId" AND q."tenantId"=o."tenantId" AND q."workspaceId"=o."workspaceId"
        AND q."inventoryBasis"->>'version'='rental-quote-inventory-1'
        AND q."inventoryBasis"->>'tenantId'=o."tenantId" AND q."inventoryBasis"->>'workspaceId'=o."workspaceId"
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(q."inventoryBasis"->'groups')='array'
        THEN q."inventoryBasis"->'groups' ELSE '[]'::jsonb END) g(body)
      WHERE g.body->>'id'=w."itemGroupId" GROUP BY w.key`);
    for (const row of rows) {
      const values = z.array(group).length(1).safeParse(decodePossessionJson(row.groups)).data;
      if (values?.[0].tenantId === actor.tenantId)
        units.set(row.key, { unit: values[0].unit, hash: requestFingerprint(values[0]) });
    }
  }
  const mappings = new Map<string, ReturnType<typeof carriedLots> | null>();
  const goodsByLine = new Map<string, typeof goods>();
  for (const item of goods) {
    if (item.assetId || !item.orderId || !item.orderLineId) continue;
    const key = JSON.stringify([item.orderId, item.orderLineId]), rows = goodsByLine.get(key) ?? [];
    rows.push(item);
    goodsByLine.set(key, rows);
  }
  const requested = [...goodsByLine.values()].map(([item]) => ({ orderId: item.orderId, orderLineId: item.orderLineId }));
  for (let offset = 0; offset < requested.length; offset += 100) {
    const lines = await dispatchCostLotAllocations(tx, actor, fields.currency, requested.slice(offset, offset + 100));
    for (const line of lines) {
      for (const item of goodsByLine.get(JSON.stringify([line.orderId, line.orderLineId])) ?? []) {
        const value = carriedLots(line, item, returned.get(item.key));
        const old = mappings.get(item.key);
        // 矛盾或缺证的原件不能由同单另一费用行覆盖。
        mappings.set(item.key, value && (old === undefined || old?.hash === value.hash) ? value : null);
      }
    }
  }
  const targets = new Map<string, Target>(), reasons = new Set(source.gaps);
  const assets = goods.filter(row => row.assetId);
  const assetRows = assets.length ? await tx.rentalAsset.findMany({ where: { tenantId: actor.tenantId, workspaceId: actor.workspaceId,
    id: { in: assets.map(row => row.assetId!) }, AND: [await sources.assetWhere()] },
    select: { id: true, itemGroupId: true } }) : [];
  const visible = new Map(assetRows.map(row => [row.id, row]));
  const lotCache = new Map<string, Awaited<ReturnType<typeof sources.lot>>>();
  const lotIds = [...new Set([...mappings.values()].flatMap(row => row?.targets.map(target => target.lotId) ?? []))];
  for (let index = 0; index < lotIds.length; index += 100) {
    for (const lot of await sources.lots(lotIds.slice(index, index + 100))) lotCache.set(lot.id, lot);
  }
  let unresolved = 0;
  function add(value: Target) {
    const key = JSON.stringify([value.kind, value.id]), before = targets.get(key);
    if (before && (before.itemGroupId !== value.itemGroupId || before.unit !== value.unit || before.locationId !== value.locationId))
      throw new ConflictException("同一资产的运输份额存在型号、单位或地点冲突");
    targets.set(key, before ? { ...before, quantity: before.quantity + value.quantity,
      evidenceHash: requestFingerprint([before.evidenceHash, value.evidenceHash]) } : value);
  }
  for (const item of goods) {
    actor.site(item.locationId);
    let measure = units.get(item.key);
    if (!measure && source.task.kind === "transfer") {
      const original = await tx.rentalItemGroup.findFirst({ where: { id: item.itemGroupId, tenantId: actor.tenantId,
        workspaceId: actor.workspaceId, updatedAt: { lte: new Date(source.startedAt) } }, select: { unit: true, inventoryMode: true } });
      if (original?.unit && original.inventoryMode === "SERIALIZED")
        measure = { unit: original.unit, hash: requestFingerprint(original) };
    }
    if (item.assetId) {
      if (!actor.allowed("rental-core:asset:view") && !actor.allowed("rental-core:asset:manage")) throw new ForbiddenException("缺少运输资产查看权");
      if (visible.get(item.assetId)?.itemGroupId !== item.itemGroupId) throw new NotFoundException("运输资产不在当前范围或原型号已变化");
      if (item.quantity !== 1 || !measure) { unresolved += item.quantity; reasons.add("asset_unit_unverified"); continue; }
      add({ kind: "asset", id: item.assetId, itemGroupId: item.itemGroupId, locationId: item.locationId,
        unit: measure.unit, quantity: 1, evidenceHash: requestFingerprint([item, measure.hash]) });
      continue;
    }
    const mapping = mappings.get(item.key);
    // 整份原分配只属一个批次时，其明确分批也属该批；涉及多个批次的部分量不能猜是哪一份。
    if (!mapping || item.quantity > mapping.picked || item.quantity < mapping.picked && mapping.targets.length !== 1) {
      unresolved += item.quantity; reasons.add("lot_untraced"); continue;
    }
    const mapped = item.quantity === mapping.picked ? mapping.targets : [{ ...mapping.targets[0], quantity: item.quantity }];
    const unitHash = requestFingerprint({ id: item.itemGroupId, tenantId: actor.tenantId, unit: mapping.unit, inventoryMode: "quantity" });
    const portions: Target[] = [];
    const carriedFrom = Math.max(from, Date.parse(item.loadedAt));
    const carriedUntil = Math.min(until, Date.parse(item.unloadedAt));
    for (const part of mapped) {
      const lot = lotCache.get(part.lotId);
      if (!lot || lot.itemGroupId !== item.itemGroupId || lot.unit !== mapping.unit || lot.currency !== fields.currency
        || lot.locationId !== mapping.pickupLocationId
        || lot.revision < part.revision || Date.parse(lot.effectiveFrom) > carriedFrom
        || lot.effectiveTo && Date.parse(lot.effectiveTo) < carriedUntil
        || part.quantity > lot.quantity) break;
      actor.site(lot.locationId);
      portions.push({ kind: "lot", id: lot.id, itemGroupId: lot.itemGroupId, locationId: item.locationId,
        quantity: part.quantity, unit: lot.unit, evidenceHash: requestFingerprint([item, mapping.hash, part, unitHash]) });
    }
    if (portions.length !== mapped.length) { unresolved += item.quantity; reasons.add("lot_mapping_changed"); continue; }
    portions.forEach(add);
  }
  const sorted = [...targets].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, target]) => target);
  const total = sorted.reduce((sum,row) => sum + row.quantity, unresolved);
  if (!Number.isSafeInteger(total) || total <= 0) throw new ConflictException("运输原数量无法完整核对");
  let offset = 0;
  const shares = sorted.map(target => {
    const cents = splitCostCents(amounts, offset, target.quantity, total);
    offset += target.quantity;
    return { ...target, amount: sumMoney([cents.capital / 100, cents.expense / 100]), capital: cents.capital / 100, expense: cents.expense / 100 };
  });
  const cents = unresolved ? splitCostCents(amounts, offset, unresolved, total) : { capital: 0, expense: 0 };
  return { shares, unassigned: { amount: sumMoney([cents.capital / 100, cents.expense / 100]),
    capital: cents.capital / 100, expense: cents.expense / 100, reasons: [...reasons] } };
}
