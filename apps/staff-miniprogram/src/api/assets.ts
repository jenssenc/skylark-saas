/** 员工资产业务宿主，当前会话版本与事件供给同一实例的缓存失效。 */
import { createRentalStaffAssetsApi, createRentalStaffAssetAccountingApi } from "@rental-os/rental-core/clients/staff";
import { ApiError, request } from "../core/http";
import { contextVersion, sessionEvents } from "../core/session";

export const {
  listAssets,
  invalidateAssets,
  getAsset,
  assetStatusHistory,
  saveAsset,
  listStockBalances,
  listStockLedger,
  listAcquisitions,
  assetExitSource,
  assetExits,
  assetExit,
  assetExitPurchaseRefunds,
  commandAssetExit,
  assetExitReceipt,
} = createRentalStaffAssetsApi({
  request,
  contextVersion,
  staleContext: () => new ApiError("STALE_CONTEXT", "经营空间已切换，该结果已作废"),
});

sessionEvents.on(invalidateAssets);
export const { assetPeriod, assetTimeReport, assetTimeReportDetail } = createRentalStaffAssetAccountingApi({
  request, contextVersion,
  staleContext: () => new ApiError("STALE_CONTEXT", "经营范围或原经营快照已变化，请重新核对"),
});
