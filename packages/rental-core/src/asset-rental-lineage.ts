/** 单件资产的原分配和检查来源；检查登记时间不冒充实物交接时间。 */
import { z } from "zod";
import { assetProfileId } from "./asset-operating-profile";
import type { RentalAllocationPickupReceipt } from "./contracts";

export const AssetRentalLineageQuerySchema = z.object({ after: assetProfileId.optional() }).strict();
export type RentalAssetRentalLineageQuery = z.infer<typeof AssetRentalLineageQuerySchema>;
export const ASSET_LINEAGE_PAGE_SIZE = 20;
/** 客户实际持有区间，供后续核对计租范围。开放区间不估算结束时间。 */
export type RentalAssetPossession =
  | { status: "missing" | "conflict"; startAt: null; endAt: null; endSource: null }
  | { status: "open"; startAt: string; endAt: null; endSource: null }
  | { status: "closed"; startAt: string; endAt: string;
      endSource: { kind: "return_receipt" | "carrier_handoff"; id: string } };
export interface RentalAssetRentalLineageAllocation {
  id: string; orderLineId: string; itemGroupId: string | null; assetNo: string | null;
  quantity: 1; status: string; current: boolean; assignedAt: string | null; exchangeId: string | null;
  pickupReceipt: RentalAllocationPickupReceipt | null;
  /** 原归还批号和实际收回时间。承运仓库实收与客户交寄结束持有分别核对。 */
  returnReceipt: { batchId: string; returnedAt: string; sourceAllocationId: string; orderLineId: string; quantity: 1 } | null;
  /** 实际入库处置的登记依据，旧履历可能缺失。换出旧物沿本次实收地点追溯。 */
  returnDisposition?: { id: string; locationId: string; recordedAt: string } | null;
  possession: RentalAssetPossession;
}
export interface RentalAssetRentalLineageOrder {
  orderId: string; orderNo: string;
  /** 订单约定时间与承运签收起租依据均为订单级，不能推给每条分配。 */
  plannedStartAt: string; plannedEndAt: string; carrierRentalStartAt: string | null;
  allocations: RentalAssetRentalLineageAllocation[];
  changes: Array<{ id: string; at: string; action: string;
    before: Array<{ allocationId: string; status: string }>; after: Array<{ allocationId: string; status: string }> }>;
  inspections: Array<{ id: string; revision: number; stage: "pickup" | "return"; recordedAt: string;
    exchangeId: string | null; allocations: Array<{ allocationId: string; quantity: 1 }> }>;
  /** 有原检查但没有这件资产的明确绑定时，不把整单检查自动分配给它。 */
  unboundInspectionCount: number;
}
export interface RentalAssetRentalLineageView {
  assetId: string; after: string | null; nextAfter: string | null; orders: RentalAssetRentalLineageOrder[];
}
