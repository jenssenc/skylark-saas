/**
 * 员工资产业务与实例内缓存。宿主会话版本限定缓存归属，刷新事件清除旧缓存，
 * 请求代次保护较新读取与保存后的失效点，范围授权继续由真实员工运输和服务端裁定。
 */
import type {
  RentalAsset,
  RentalAssetStatusHistory,
  RentalStockBalance,
  RentalStockLedgerEntry,
  SaveRentalAssetRequest,
} from "../../src/contracts";
import type { AssetExitAction, AssetExitCommand, AssetExitKind, AssetExitList, AssetExitListQuery, AssetExitReadQuery,
  AssetExitReceipt, AssetExitSource, AssetExitView } from "../../src/asset-exit";
import { exitPurchaseRefunds } from "../../src/asset-exit-purchase";
import type { PurchaseReturnView } from "../../src/asset-purchase-returns";
import type { RentalStaffAssetsPorts, RentalStaffRequestOptions } from "./ports";

const ASSET_TTL_MS = 30_000;

export function createRentalStaffAssetsApi({ request, contextVersion, staleContext }: RentalStaffAssetsPorts) {
  let assetCache: { rows: RentalAsset[]; at: number; contextVersion: number } | undefined;
  let requestGeneration = 0;

  function assertContext(version: number): void {
    if (contextVersion() !== version) throw staleContext();
  }

  async function listAssets(force = false): Promise<RentalAsset[]> {
    const version = contextVersion();
    if (!force && assetCache && assetCache.contextVersion === version && Date.now() - assetCache.at < ASSET_TTL_MS) {
      // 缓存读取也有 await 边界，当前调用返回前切换会话时必须放弃旧范围结果。
      const rows = await Promise.resolve(assetCache.rows);
      assertContext(version);
      return rows;
    }
    const generation = ++requestGeneration;
    const rows = await request<RentalAsset[]>("/rental/v1/assets");
    assertContext(version);
    // 旧请求只能结束自身读取，不能覆盖较新请求或保存后清空的缓存。
    if (generation === requestGeneration) assetCache = { rows, at: Date.now(), contextVersion: version };
    return rows;
  }

  function invalidateAssets(): void {
    requestGeneration += 1;
    assetCache = undefined;
  }

  async function getAsset(assetId: string): Promise<RentalAsset | undefined> {
    const version = contextVersion();
    let rows = await listAssets();
    assertContext(version);
    const asset = rows.find((row) => row.id === assetId);
    if (asset) return asset;
    rows = await listAssets(true);
    assertContext(version);
    return rows.find((row) => row.id === assetId);
  }

  function assetStatusHistory(assetId: string): Promise<RentalAssetStatusHistory[]> {
    return request<RentalAssetStatusHistory[]>(`/rental/v1/assets/${encodeURIComponent(assetId)}/status-history`);
  }

  /** 新建或更新资产（快速登记）。 */
  async function saveAsset(input: SaveRentalAssetRequest): Promise<RentalAsset> {
    const version = contextVersion();
    const result = input.id
      ? await request<RentalAsset>(`/rental/v1/assets/${encodeURIComponent(input.id)}`, { method: "PUT", data: input })
      : await request<RentalAsset>("/rental/v1/assets", { method: "POST", data: input });
    assertContext(version);
    invalidateAssets();
    return result;
  }

  function listStockBalances(): Promise<RentalStockBalance[]> {
    return request<RentalStockBalance[]>("/rental/v1/stock-balances");
  }

  function listStockLedger(filters: { itemGroupId?: string; locationId?: string; batchNo?: string; sourceDocumentNo?: string; limit?: number } = {}): Promise<RentalStockLedgerEntry[]> {
    return request<RentalStockLedgerEntry[]>("/rental/v1/stock-ledger", { query: { itemGroupId: filters.itemGroupId, locationId: filters.locationId,
      batchNo: filters.batchNo, sourceDocumentNo: filters.sourceDocumentNo, limit: filters.limit } });
  }

  function listAcquisitions(offset = 0) {
    return request<import("../../src/asset-acquisitions").AcquisitionList>("/rental/v1/asset-acquisitions", { query: { offset } });
  }

  const exitPath = (id: string) => "/rental/v1/asset-exits/" + encodeURIComponent(id);
  async function exitRequest<T>(path: string, options: RentalStaffRequestOptions, matches?: (result: T) => boolean): Promise<T> {
    const version = contextVersion();
    const result = await request<T>(path, { ...options, scope: "workspace", replayAfterRefresh: false });
    assertContext(version);
    if (!result || matches && !matches(result)) throw staleContext();
    return result;
  }
  // 同一会话也可能在实时与历史之间切换。缺少截至时点的响应不能冒充当前可办理版本。
  function observedAt(result: AssetExitList | AssetExitView, asOf?: string) {
    const time = Date.parse(result.observedAt);
    return Number.isFinite(time) && result.historical === !!asOf && (!asOf || time === Date.parse(asOf));
  }
  function verifyReceipt(receipt: AssetExitReceipt, id: string, action: AssetExitAction, operationId: string): AssetExitReceipt {
    if (receipt?.status === "unknown") return receipt;
    if (!receipt || receipt.id !== id || receipt.operationId !== operationId || receipt.action !== action
      || (receipt.status !== "committed" && receipt.status !== "rejected")) throw staleContext();
    if (action === "dispose" && receipt.status === "committed") invalidateAssets();
    return receipt;
  }
  function assetExit(id: string, filters: AssetExitReadQuery = {}) {
    const query = { ...filters };
    return exitRequest<AssetExitView>(exitPath(id), { query }, view => observedAt(view, query.asOf) && view.record?.id === id
      && Date.parse(view.record.updatedAt) <= Date.parse(view.observedAt)
      && (!query.claimId || view.origins?.length === 1 && view.origins[0].claimId === query.claimId)
      && !view.origins?.some(row => Date.parse(row.linkedAt) > Date.parse(view.observedAt)
        || row.purchase && (view.historical !== (row.purchase.options === null)
          || row.purchase.entries.some(entry => Date.parse(entry.recordedAt) > Date.parse(view.observedAt))))
      && !view.cash?.some(row => Date.parse(row.recordedAt) > Date.parse(view.observedAt)));
  }
  return {
    listAssets, invalidateAssets, getAsset, assetStatusHistory, saveAsset, listStockBalances, listStockLedger, listAcquisitions,
    assetExitSource: (kind: AssetExitKind, id: string) => exitRequest<AssetExitSource>(
      "/rental/v1/asset-exit-sources/" + encodeURIComponent(kind) + "/" + encodeURIComponent(id), {},
      source => source.target?.kind === kind && source.target.id === id),
    assetExits(filters: AssetExitListQuery = {}) {
      const query = { ...filters };
      return exitRequest<AssetExitList>("/rental/v1/asset-exits", { query }, page => observedAt(page, query.asOf)
        && page.after === (query.after ?? null) && Array.isArray(page.rows) && page.rows.every(row => {
          const { target } = row.fields;
          return Date.parse(row.updatedAt) <= Date.parse(page.observedAt) && (!query.kind || target.kind === query.kind)
            && (!query.targetId || target.id === query.targetId) && (!query.locationId || target.locationId === query.locationId)
            && (!query.type || row.fields.type === query.type) && (!query.status || row.status === query.status)
            && (!query.fundStatus || row.funds?.status === query.fundStatus);
        }));
    },
    assetExit,
    // 员工门面只开放采购读口。沿同一会话重新核对两端原件，不能用旧退出详情拼入新退款。
    async assetExitPurchaseRefunds(id: string, claimId: string, asOf?: string) {
      const version = contextVersion();
      const view = await assetExit(id, { claimId, ...(asOf !== undefined && { asOf }) });
      assertContext(version);
      if (!view.origins?.[0]?.purchase) return null;
      const result = await exitRequest<PurchaseReturnView>("/rental/v1/asset-purchase-returns", { query: { claimId } });
      assertContext(version);
      const rows = exitPurchaseRefunds(view, claimId, result);
      if (rows === undefined) throw staleContext();
      return rows;
    },
    async commandAssetExit<A extends AssetExitAction>(id: string, action: A, data: AssetExitCommand<A>) {
      const { operationId, expectedRevision } = data;
      // 断线时实际交接可能已经提交，旧资产缓存也不能继续参与选择。核对只读原键。
      if (action === "dispose") invalidateAssets();
      const result = await exitRequest<AssetExitReceipt>(exitPath(id) + "/commands/" + encodeURIComponent(action), {
        method: "POST", idempotencyKey: operationId, data
      });
      if (result?.status === "committed" && result.revision !== expectedRevision + 1
        || result?.status === "rejected" && result.expectedRevision !== expectedRevision) throw staleContext();
      return verifyReceipt(result, id, action, operationId);
    },
    async assetExitReceipt(id: string, action: AssetExitAction, operationId: string) {
      const result = await exitRequest<AssetExitReceipt>(exitPath(id) + "/operations/" + encodeURIComponent(operationId), { query: { action } });
      return verifyReceipt(result, id, action, operationId);
    }
  };
}
