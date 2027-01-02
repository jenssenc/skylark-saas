/** 经营时间汇总只计同一型号、同一单位的一种库存粒度。历史地点以交接为界，金额仍由经营期间解释。 */
import { z } from "zod";
import { assetProfileId } from "./asset-operating-profile";
import { periodMonth } from "./asset-accounting-period";
import type { AssetUtilization, AssetUtilizationView, AssetTimeGapReason } from "./asset-utilization";

export const assetTimeFilter = z.object({
  kind: z.enum(["asset", "lot", "stock"]), itemGroupId: assetProfileId, locationId: assetProfileId.optional(),
  fromMonth: periodMonth, throughMonth: periodMonth
}).strict();
export type AssetTimeFilter = z.infer<typeof assetTimeFilter>;
export interface AssetTimeVersion { observedAt: string; previewToken: string }
export type AssetTimeQuery = AssetTimeFilter & Partial<AssetTimeVersion> & { page?: number; pageSize?: number; detailRow?: number };
export interface AssetTimeSummary extends Pick<AssetUtilization, "unit" | "status" | "quantityMillis" | "utilizationPercent"> {
  startAt: string; endAt: string; overlap: boolean; issues: AssetTimeGapReason[];
}
export interface AssetTimeReportRow extends AssetTimeSummary {
  month: string; target: AssetUtilization["target"]; label: string; rawPercent: number | null; coveredMillis: number;
}
export interface AssetTimeReport extends AssetTimeVersion {
  filter: AssetTimeFilter; startAt: string; endAt: string; timeZone: string; canExport: boolean;
  page: number; pageSize: number; total: number; rows: AssetTimeReportRow[];
  /** 同一版本当前页的第 detailRow 行，从 1 开始。普通列表和整份导出不携带原件。 */
  detail: AssetUtilizationView | null;
  /** month 为 null 是整段汇总。比率按数量时长之和计算，不能相加对象或月份的百分比。 */
  groups: Array<AssetTimeSummary & { month: string | null; targets: number; incomplete: number }>;
}
