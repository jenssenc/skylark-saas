/** 原父费用的数量库存依据。仅展开冻结必选组成，实际领取、批次与金额仍由原事务核对。 */
import { ConflictException } from "@nestjs/common";
import { z } from "zod";
import { RentalInventoryMode } from "./contracts";
import { assetProfileId } from "./asset-operating-profile";
import { inventoryBasisGroups } from "./quote-inventory-basis";
import { inventoryPoolDemand } from "./inventory-capacity";
import { requestFingerprint } from "./postgres-idempotency";

const lineSchema = z.object({ itemGroupId: assetProfileId, quantity: z.number().int().positive().safe() });
const orderLineSchema = lineSchema.extend({ inventoryMode: z.enum(["quantity", "bundle"]) });
export interface LotRentInventory {
  quantity: number;
  pools: Array<{ itemGroupId: string; unit: string; quantity: number }>;
  version: string;
}

/** 缺冻结原件或存在未核的序列化、可选替代领取时，由调用方拒绝或保留原缺口。 */
export function quantityRentInventory(tenantId: string, workspaceId: string, quoteLine: number,
  orderLine: unknown, requestLines: unknown, inventoryBasis: unknown): LotRentInventory | null {
  const line = orderLineSchema.safeParse(orderLine).data;
  const lines = z.array(lineSchema).min(1).max(100).safeParse(requestLines).data;
  if (!line || !lines || !Number.isInteger(quoteLine) || quoteLine < 1) return null;
  const original = lines[quoteLine - 1];
  if (!original || original.itemGroupId !== line.itemGroupId || original.quantity !== line.quantity) return null;
  let groups;
  try { groups = inventoryBasisGroups(inventoryBasis, tenantId, workspaceId, lines); }
  catch (error) {
    if (error instanceof ConflictException) return null;
    throw error;
  }
  const root = groups.find(group => group.id === line.itemGroupId);
  if (!root || root.inventoryMode !== line.inventoryMode) return null;
  const demand = inventoryPoolDemand(groups, [original]);
  if (!demand.size || [...demand.values()].some(({ group }) => group.inventoryMode !== RentalInventoryMode.Quantity)) return null;
  const pools = [...demand.values()].map(({ group, quantity }) => ({ itemGroupId: group.id, unit: group.unit, quantity }));
  const quantity = pools.reduce((sum, pool) => sum + pool.quantity, 0);
  if (!Number.isSafeInteger(quantity)) return null;
  return { quantity, pools, version: requestFingerprint({ line, lines, groups, quoteLine }) };
}
