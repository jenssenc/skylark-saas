import type { AssetPeriodView, AssetReport, AssetTimeReport, WaitlistInsight, WaitlistModelKey } from "@rental-os/rental-core";
import type { periodDownload } from "./asset-period-selection";

type TradeGroup = WaitlistInsight["groups"][number];
// 钻取文件只携带实际选中的原件及筛选依据，不沿用全量报表的小计或经营对象。
type DetailExport = Pick<WaitlistInsight, "period" | "timeZone" | "previewToken"> & (
  | { selection: { kind: "waiting" | "all"; model: WaitlistModelKey }; demands: WaitlistInsight["demands"] }
  | { selection: { kind: "quotes"; pool?: WaitlistModelKey | "union"; intentId?: string;
      substitution?: { original: WaitlistModelKey; selected: WaitlistModelKey };
      group?: Pick<TradeGroup, "source" | "currency" | "taxRate"> & { basis: "cash" | "retained"; orders: number; amount: number | null } };
      trades: WaitlistInsight["trades"] });

/** 仅在重新授权并核对预览后调用，保留服务端完整口径与原币精度。 */
export function downloadAccounting(data: AssetPeriodView | AssetReport | AssetTimeReport | WaitlistInsight | DetailExport | NonNullable<ReturnType<typeof periodDownload>>) {
  const name = "selection" in data ? ["rental-operating", data.selection.kind, data.period.from.slice(0,10), data.period.asOf.slice(0,10)]
    : "trades" in data ? ["rental-operating", data.period.from.slice(0,10), data.period.asOf.slice(0,10)] : "target" in data
    ? ["asset-accounting", data.target.kind, data.target.id, data.month, ...("basis" in data ? [data.basis] : [])]
    : "basis" in data.filter
      ? ["asset-report", data.filter.kind, data.filter.basis, data.filter.fromMonth, data.filter.throughMonth]
      : ["asset-time-report", data.filter.kind, data.filter.fromMonth, data.filter.throughMonth];
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name.join("-") + ".json";
    anchor.click();
  } finally {
    URL.revokeObjectURL(url);
  }
}
