/** 新投保的在手份额沿原预占及分配核量。历史标的、保单和库存写入仍由各自原件持有。 */
import { z } from "zod";
import { assetProfileId } from "./asset-operating-profile";
import type { RentalQuoteInventoryBasis } from "./contracts";
import { inventoryPoolDemand } from "./inventory-capacity";

interface Line { id: string; itemGroupId: string; inventoryMode: string; quantity: number; cancelledQuantity: number }
interface Hold { id: string; orderLineId: string; itemGroupId: string; locationId: string;
  quantity: number; releasedQuantity: number; status: string }
interface Allocation { orderLineId: string; itemGroupId: string; quantity: number; status: string; metadata: unknown }
const metadata = z.object({ reservationId: assetProfileId.optional(), locationId: assetProfileId.optional(), exchangeId: assetProfileId.optional() });
const key = (line: string, item: string) => JSON.stringify([line, item]);

export function insuranceLineQuantities(status: string, lines: readonly Line[], allocations: readonly Allocation[],
  holds: readonly Hold[], groups?: RentalQuoteInventoryBasis["groups"]): Map<string, number | undefined> {
  const byId = new Map(holds.map(hold => [hold.id, hold]));
  const unique = new Map<string, Hold | null>(), byLine = new Map<string, Hold[]>();
  for (const hold of holds) {
    const pair = key(hold.orderLineId, hold.itemGroupId);
    unique.set(pair, unique.has(pair) ? null : hold);
    const rows = byLine.get(hold.orderLineId) ?? [];
    rows.push(hold); byLine.set(hold.orderLineId, rows);
  }
  const inUse = new Map<string, number>(), invalid = new Set<string>();
  for (const allocation of allocations) {
    const proof = metadata.safeParse(allocation.metadata ?? {}).data;
    const picked = allocation.status === "picked_up" || allocation.status === "locked" && proof?.exchangeId;
    if (!picked) {
      if (!["returned", "released", "consumed"].includes(allocation.status)) invalid.add(allocation.orderLineId);
      continue;
    }
    const hold = proof && (proof.reservationId === undefined
      ? unique.get(key(allocation.orderLineId, allocation.itemGroupId)) : byId.get(proof.reservationId));
    if (!hold || hold.orderLineId !== allocation.orderLineId || hold.itemGroupId !== allocation.itemGroupId
      || proof?.locationId !== undefined && proof.locationId !== hold.locationId
      || !Number.isSafeInteger(allocation.quantity) || allocation.quantity <= 0) {
      invalid.add(allocation.orderLineId);
      continue;
    }
    inUse.set(hold.id, (inUse.get(hold.id) ?? 0) + allocation.quantity);
  }
  const phase = status.toLowerCase();
  return new Map(lines.map(line => {
    const requested = line.quantity - line.cancelledQuantity;
    if (["settling", "completed", "cancelled", "no_show", "closed"].includes(phase)) return [line.id, 0];
    if (!["renting", "return_inspection"].includes(phase)) return [line.id, requested];
    const rows = byLine.get(line.id);
    if (invalid.has(line.id) || !rows?.length) return [line.id, undefined];
    const pools = new Map<string, number>();
    for (const hold of rows) {
      const state = hold.status.toLowerCase();
      if (!Number.isSafeInteger(hold.quantity) || hold.quantity <= 0 || !Number.isSafeInteger(hold.releasedQuantity)
        || hold.releasedQuantity < 0 || hold.releasedQuantity > hold.quantity
        || !["fulfilled", "released", "cancelled", "expired"].includes(state)) return [line.id, undefined];
      const remaining = state === "fulfilled" ? hold.quantity - hold.releasedQuantity : 0;
      if (!Number.isSafeInteger(remaining) || remaining !== (inUse.get(hold.id) ?? 0)) return [line.id, undefined];
      pools.set(hold.itemGroupId, (pools.get(hold.itemGroupId) ?? 0) + remaining);
    }
    let quantity: number;
    if (line.inventoryMode.toLowerCase() === "bundle") {
      if (!groups?.some(group => group.id === line.itemGroupId && group.inventoryMode === "bundle")) return [line.id, undefined];
      const demand = inventoryPoolDemand(groups, [{ itemGroupId: line.itemGroupId, quantity: 1 }]);
      if (!demand.size || [...demand].some(([item, part]) => !pools.has(item) || part.group.inventoryMode === "consumable")) return [line.id, undefined];
      quantity = Math.min(...[...demand].map(([item, part]) => Math.floor((pools.get(item) ?? 0) / part.quantity)));
    } else {
      if (line.inventoryMode.toLowerCase() === "consumable") return [line.id, undefined];
      quantity = [...pools.values()].reduce((sum, value) => sum + value, 0);
    }
    return [line.id, Number.isSafeInteger(quantity) && quantity >= 0 && quantity <= requested ? quantity : undefined];
  }));
}
