/** 员工经营只读接点。服务端逐次核定收益、成本、地点及权益，翻页和原区间复读绑定同一报表版本。 */
import type { AssetPeriodTarget, AssetPeriodView, AssetTimeQuery, AssetTimeReport, AssetUtilizationView, AssetUtilizationTarget } from "@rental-os/rental-core";
import type { RentalStaffAssetsPorts, RentalStaffRequestOptions } from "./ports";

function sameTarget(left: AssetUtilizationTarget, right: AssetUtilizationTarget) {
  if (left.kind !== right.kind) return false;
  if (left.kind === "asset" && right.kind === "asset") return left.assetId === right.assetId && left.locationId === right.locationId;
  if (left.kind === "lot" && right.kind === "lot") return left.lotId === right.lotId;
  return left.kind === "stock" && right.kind === "stock" && left.itemGroupId === right.itemGroupId && left.locationId === right.locationId;
}

export function createRentalStaffAssetAccountingApi({ request, contextVersion, staleContext }: RentalStaffAssetsPorts) {
  async function read<T>(path: string, query: NonNullable<RentalStaffRequestOptions["query"]>, matches: (value: T) => boolean) {
    const version = contextVersion();
    const value = await request<T>(path, { query, scope: "workspace", replayAfterRefresh: false });
    if (contextVersion() !== version || !value || !matches(value)) throw staleContext();
    return value;
  }
  function assetTimeReport(input: AssetTimeQuery) {
    const query = { ...input };
    return read<AssetTimeReport>("/rental/v1/asset-time-report", query, value =>
      !!value.filter && ["kind", "itemGroupId", "locationId", "fromMonth", "throughMonth"].every(key =>
        value.filter[key as keyof typeof value.filter] === query[key as keyof typeof query])
      && value.page === (query.page ?? 1) && value.pageSize === (query.pageSize ?? 20)
      && Number.isFinite(Date.parse(value.observedAt)) && typeof value.previewToken === "string" && !!value.previewToken
      && (!query.observedAt || value.observedAt === query.observedAt) && (!query.previewToken || value.previewToken === query.previewToken)
      && Number.isSafeInteger(value.total) && value.total >= 0 && Array.isArray(value.rows) && Array.isArray(value.groups)
      && value.rows.length === Math.min(value.pageSize, Math.max(0, value.total - (value.page - 1) * value.pageSize))
      && (!query.detailRow || !!value.detail));
  }
  return {
    assetPeriod(target: AssetPeriodTarget, month: string) {
      const { kind, id } = target;
      if (kind !== "asset" && kind !== "lot") throw staleContext();
      return read<AssetPeriodView>("/rental/v1/asset-accounting/" + kind + "/" + encodeURIComponent(id), { month }, value =>
        value.target?.kind === kind && value.target.id === id && value.month === month && Number.isFinite(Date.parse(value.observedAt)));
    },
    assetTimeReport,
    async assetTimeReportDetail(snapshot: AssetTimeReport, detailRow: number): Promise<AssetUtilizationView> {
      const expected = snapshot.rows[detailRow - 1];
      if (!Number.isSafeInteger(detailRow) || !expected) throw staleContext();
      const result = await assetTimeReport({ ...snapshot.filter, observedAt: snapshot.observedAt, previewToken: snapshot.previewToken,
        page: snapshot.page, pageSize: snapshot.pageSize, detailRow });
      const detail = result.detail, row = result.rows[detailRow - 1];
      if (!detail || !row || result.total !== snapshot.total || result.rows.length !== snapshot.rows.length
        || result.timeZone !== snapshot.timeZone || detail.timeZone !== snapshot.timeZone || detail.window.asOf !== snapshot.observedAt
        || result.startAt !== snapshot.startAt || result.endAt !== snapshot.endAt || row.month !== expected.month
        || row.label !== expected.label || row.overlap !== expected.overlap || !Array.isArray(detail.slices) || !detail.slices.length
        || !Array.isArray(detail.sources) || !Array.isArray(detail.gaps)) throw staleContext();
      for (const value of [row, detail]) {
        const range = "window" in value ? value.window : value;
        if (!sameTarget(value.target, expected.target) || range.startAt !== expected.startAt || range.endAt !== expected.endAt
          || value.unit !== expected.unit || value.status !== expected.status || value.coveredMillis !== expected.coveredMillis
          || value.rawPercent !== expected.rawPercent || value.utilizationPercent !== expected.utilizationPercent
          || Object.keys(expected.quantityMillis).some(key => value.quantityMillis[key as keyof typeof value.quantityMillis]
            !== expected.quantityMillis[key as keyof typeof expected.quantityMillis])) throw staleContext();
      }
      const reasons = new Set(detail.gaps.map(gap => gap.reason));
      if (reasons.size !== expected.issues.length || row.issues.length !== expected.issues.length
        || expected.issues.some(reason => !reasons.has(reason) || !row.issues.includes(reason))
        || detail.slices.some(slice => slice.overlap) !== expected.overlap) throw staleContext();
      return detail;
    }
  };
}
