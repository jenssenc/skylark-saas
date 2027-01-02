/**
 * 固定组合经营联查与同版受权导出工具：
 * - 仅沿已正式注册页面与消费者已支持参数跳转至缺货候补清单与联合经营分析，绝不新增未支持参数；
 * - 严格区分候补清单（按取还租期筛选）与联合分析（按登记区间 + 观察截止统计）语义；
 * - 历史地点存在跨店/调拨或不明时自动省略地点筛选，绝不把今日地点冒充历史经营地点；
 * - 导出文件仅在服务端复核导出权限与 previewToken 一致后触发下载。
 */
import { corePageKey, resolveCorePageLocation, type CorePageLocation } from "@rental-os/core-contracts";
import type { useCorePageHost } from "@rental-os/platform-admin/core";
import type {
  CompositionAccountingExport,
  CompositionAccountingTrendExport,
} from "@rental-os/rental-core";
import { RENTAL_ORDER_PAGES } from "../orders/pages";
import { RENTAL_CATALOG_PAGES } from "./pages";

type PageHost = ReturnType<typeof useCorePageHost>;

const WAITLIST_LOCATION: CorePageLocation = {
  coreId: "rental",
  pageId: RENTAL_ORDER_PAGES.waitlist.id,
};

function hasPageAndPermissions(
  host: PageHost,
  location: CorePageLocation,
  extraPermissions: ReadonlyArray<{ resource: string; action: string }> = [],
): boolean {
  const page = host.pages.get(corePageKey(location.coreId, location.pageId));
  if (!page) return false;
  return host.canAccess(location.coreId, [...page.definition.permissions, ...extraPermissions]);
}

/** 候补清单读取权限：需要缺货候补页注册且具备 waitlist:view + member:view。 */
export function canOpenWaitlistList(host: PageHost): boolean {
  return hasPageAndPermissions(host, WAITLIST_LOCATION);
}

/** 候补转化统计权限：额外需要 waitlist:analyze + order:view。 */
export function canOpenWaitlistStatistics(host: PageHost): boolean {
  return hasPageAndPermissions(host, WAITLIST_LOCATION, [
    { resource: "waitlist", action: "analyze" },
    { resource: "order", action: "view" },
  ]);
}

/** 联合经营分析权限：额外需要 asset.profit:view 及经营期间页访问权限。 */
export function canOpenWaitlistInsight(host: PageHost): boolean {
  const periodPage = host.pages.get(corePageKey("rental", RENTAL_CATALOG_PAGES.period.id));
  if (!periodPage) return false;
  return hasPageAndPermissions(host, WAITLIST_LOCATION, [
    { resource: "waitlist", action: "analyze" },
    { resource: "order", action: "view" },
    { resource: "asset.profit", action: "view" },
    ...periodPage.definition.permissions,
  ]);
}

/** 生成受权候补清单链接（按取还租期 from/before 筛选；历史地点不明时省略 locationId）。 */
export function buildWaitlistListUrl(
  host: PageHost,
  options: {
    itemGroupId?: string;
    locationId?: string;
    historicalLocationAmbiguous?: boolean;
    from?: string;
    before?: string;
  },
): string | null {
  if (!canOpenWaitlistList(host)) return null;
  const base = resolveCorePageLocation(host.pages, WAITLIST_LOCATION);
  const search = new URLSearchParams();
  if (options.itemGroupId) search.set("itemGroupId", options.itemGroupId);
  if (options.locationId && !options.historicalLocationAmbiguous) {
    search.set("locationId", options.locationId);
  }
  if (
    options.from
    && options.before
    && Number.isFinite(Date.parse(options.from))
    && Number.isFinite(Date.parse(options.before))
    && Date.parse(options.from) < Date.parse(options.before)
  ) {
    search.set("from", options.from);
    search.set("before", options.before);
  }
  return search.size ? `${base}?${search.toString()}` : base;
}

/** 生成受权候补统计 / 联合经营分析链接（按登记区间 registeredFrom/registeredBefore + asOf 统计）。 */
export function buildWaitlistInsightUrl(
  host: PageHost,
  options: {
    itemGroupId?: string;
    locationId?: string;
    historicalLocationAmbiguous?: boolean;
    registeredFrom: string;
    registeredBefore: string;
    asOf: string;
    openInsight: boolean;
  },
): string | null {
  const canInsight = canOpenWaitlistInsight(host);
  const canStats = canOpenWaitlistStatistics(host);
  if (!canStats) return null;
  const fromMs = Date.parse(options.registeredFrom);
  const beforeMs = Date.parse(options.registeredBefore);
  const nowMs = Date.now();
  const clampedAsOfMs = Math.min(Date.parse(options.asOf), nowMs);
  if (!Number.isFinite(fromMs) || !Number.isFinite(beforeMs) || !Number.isFinite(clampedAsOfMs) || fromMs >= beforeMs) {
    return null;
  }
  // 联合分析要求 registeredFrom <= asOf <= now 且区间不超过 366 天。
  const effectiveAsOfMs = Math.max(fromMs, clampedAsOfMs);
  const base = resolveCorePageLocation(host.pages, WAITLIST_LOCATION);
  const search = new URLSearchParams({
    view: "statistics",
    registeredFrom: new Date(fromMs).toISOString(),
    registeredBefore: new Date(beforeMs).toISOString(),
    asOf: new Date(effectiveAsOfMs).toISOString(),
  });
  if (options.itemGroupId) search.set("statProduct", options.itemGroupId);
  if (options.locationId && !options.historicalLocationAmbiguous) {
    search.set("statLocation", options.locationId);
  }
  if (options.openInsight && canInsight) {
    search.set("insight", "1");
  }
  return `${base}?${search.toString()}`;
}

/** 仅在服务端导出接口复核导出权限与 previewToken 一致后调用，保留原币精度、筛选范围与可汇总/仅追溯分区标记。 */
export function downloadCompositionExport(
  payload: CompositionAccountingExport | CompositionAccountingTrendExport,
) {
  const scopeTag = payload.exportScope === "filtered" ? "filtered" : "full";
  const name =
    payload.exportKind === "composition_accounting"
      ? ["fixed-composition-accounting", payload.view.id, `r${payload.view.revision}`, payload.view.month, payload.view.basis, scopeTag]
      : ["fixed-composition-trend", payload.view.id, payload.view.fromMonth, payload.view.throughMonth, payload.view.basis, scopeTag];
  const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }));
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${name.join("-")}.json`;
    anchor.click();
  } finally {
    URL.revokeObjectURL(url);
  }
}
