/**
 * 固定组合跨期经营趋势、严谨增量比较、同版完整/筛选导出与联合分析联查组件（REX-ALC-01 / 03 / 04 / 06）。
 * - 同一只读事务按需批读与多截止核对最多 24 个连续营业月，严格拆分金额待调、仅缺口待调与金额及缺口双重待调计数；
 * - 增量对比复用官方原货币精度工具 compareCompositionMoney，任一侧金额缺失绝不虚构增减；
 * - 异常筛选持久化在 URL（tAnomaly），支持跨页返回恢复，并提供“导出全期趋势”与“导出当前筛选”双按钮；
 * - 渲染期不以 useLayoutEffect ref 拦截导出按钮显隐，确保首次加载成功后即可正常呈现，异步导出前再校验 ref 防止过期响应。
 */
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import dayjs from "dayjs";
import { QueryState, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import {
  ActionButton,
  Alert,
  Button,
  DataTableStatus,
  DataTableText,
  DatePicker,
  ListFilterBar,
  ListFilterItem,
  ListSection,
  RecordDetailStack,
  RecordDisclosure,
  RecordFacts,
  Select,
  Table,
  type DataTableStatusTone,
} from "@rental-os/platform-admin/ui";
import {
  ASSET_REPORT_BASES,
  buildCompositionSwapComparison,
  compareCompositionMoney,
  COMPOSITION_TREND_ANOMALIES,
  COMPOSITION_TREND_MAX_MONTHS,
  periodMonth,
  type CompositionAccountingGap,
  type CompositionAccountingGroup,
  type CompositionAccountingTrendView,
  type CompositionExportScope,
  type CompositionRevisionOperatingSummary,
  type CompositionSwapMetricDelta,
  type CompositionTaxBasis,
  type CompositionTrendActivityStatus,
  type CompositionTrendAnomaly,
  type CompositionTrendClosedStatus,
  type CompositionTrendMonth,
  type CompositionTrendVersionFulfillmentContribution,
  type CompositionTrendVersionSlice,
  type CompositionUnassignedGroup,
  type FixedCompositionView,
} from "@rental-os/rental-core";
import { OrderMoney } from "../orders/OrderDetailSummary";
import { accountingGap, accountingMetrics, reportBases } from "./asset-accounting-messages";
import {
  buildWaitlistInsightUrl,
  canOpenWaitlistInsight,
  canOpenWaitlistStatistics,
  downloadCompositionExport,
} from "./composition-navigation";
import type { RentalCatalogPageContext } from "./page-context";
import { RENTAL_CATALOG_PAGES } from "./pages";
import { useUtilizationDuration } from "./UtilizationPanel";

const CLOSED_META: Record<CompositionTrendClosedStatus, { label: string; tone: DataTableStatusTone }> = {
  all_closed: { label: "全部已关期", tone: "success" },
  adjusted: { label: "含关期调整", tone: "info" },
  partial_closed: { label: "部分已关期", tone: "warning" },
  open: { label: "未关期", tone: "neutral" },
};

const ACTIVITY_META: Record<CompositionTrendActivityStatus, { label: string; tone: DataTableStatusTone }> = {
  active: { label: "有经营流水", tone: "success" },
  no_activity: { label: "无经营活动", tone: "neutral" },
  not_started: { label: "尚未启用", tone: "neutral" },
  closed_composition: { label: "组合已结束", tone: "neutral" },
  missing_history: { label: "缺少历史资料", tone: "warning" },
};

const ANOMALY_META: Record<CompositionTrendAnomaly, { label: string; tone: DataTableStatusTone }> = {
  version_switched: { label: "月中换件", tone: "info" },
  recorded_prior_version: { label: "旧版本补录", tone: "warning" },
  negative_contribution: { label: "负经营贡献", tone: "error" },
  negative_after_depreciation: { label: "负折旧后贡献", tone: "warning" },
  negative_net_cash: { label: "负经营净现金", tone: "warning" },
  maintenance_expense_present: { label: "含养护费用", tone: "info" },
  unassigned_entries: { label: "含待归属", tone: "warning" },
  open_period: { label: "未关期", tone: "neutral" },
  adjustment_pending: { label: "尚有待调差额", tone: "warning" },
  gap_adjustment_pending: { label: "仅缺口变化待调", tone: "warning" },
  data_gaps: { label: "存在来源缺口", tone: "warning" },
};

const TAX_LABELS: Record<CompositionTaxBasis, string> = {
  tax_included: "含税",
  tax_excluded: "未税",
  exempt: "免税",
  unspecified: "未指定",
};

const UNASSIGNED_REASON_LABELS: Partial<Record<CompositionAccountingGap, string>> = {
  outside_interval: "所选月份在成员有效期外",
  partial_quantity: "仅部分数量入组，整笔金额待归属",
  source_changed: "成员来源已变化",
  source_conflict: "成员原件存在重复",
  currency_missing: "原成员经营币种待核",
  membership_unverified: "截至该版本尚未登记成员",
  service_interval_unverified: "原服务期间待核",
  crosses_revision: "原服务期间跨越成员版本",
  no_entries: "本月暂无可归属流水",
};

function explainGap(code: string, t: (key: string) => string): string {
  if (Object.hasOwn(UNASSIGNED_REASON_LABELS, code)) {
    return t(UNASSIGNED_REASON_LABELS[code as CompositionAccountingGap]!);
  }
  return t(accountingGap(code));
}

function defaultFromMonth(throughMonth: string): string {
  const parsed = dayjs(`${throughMonth}-01`);
  return parsed.isValid() ? parsed.subtract(5, "month").format("YYYY-MM") : throughMonth;
}

function monthCount(fromMonth: string, throughMonth: string): number {
  const fy = Number(fromMonth.slice(0, 4)), fm = Number(fromMonth.slice(5));
  const ty = Number(throughMonth.slice(0, 4)), tm = Number(throughMonth.slice(5));
  return (ty - fy) * 12 + (tm - fm) + 1;
}

function moneyValue(amount: number | null | undefined, currency: string) {
  return amount == null ? "—" : <OrderMoney value={amount} currency={currency} />;
}

type SliceOption = {
  key: string;
  month: string;
  monthRow: CompositionTrendMonth;
  slice: CompositionTrendVersionSlice;
};

function compareSliceScopes(base: SliceOption, target: SliceOption) {
  const before = new Map(base.slice.memberKeys.map(m => [`${m.kind}:${m.id}`, m]));
  const after = new Map(target.slice.memberKeys.map(m => [`${m.kind}:${m.id}`, m]));
  const added: string[] = [];
  const removed: string[] = [];
  const quantityChanged: string[] = [];
  const unitOrLocationChanged: string[] = [];

  for (const [key, item] of after) {
    const prev = before.get(key);
    if (!prev) {
      added.push(`${item.label}（${item.quantity} ${item.unit}）`);
    } else {
      if (prev.quantity !== item.quantity) {
        quantityChanged.push(`${item.label}（${prev.quantity}→${item.quantity} ${item.unit}）`);
      }
      if (prev.unit !== item.unit || prev.locationId !== item.locationId) {
        unitOrLocationChanged.push(item.label);
      }
    }
  }
  for (const [key, item] of before) {
    if (!after.has(key)) removed.push(`${item.label}（${item.quantity} ${item.unit}）`);
  }

  const periodNotes: string[] = [];
  if (base.monthRow.isPartialMonth || target.monthRow.isPartialMonth) periodNotes.push("partial_month");
  if (base.monthRow.isCurrentUnfinishedMonth || target.monthRow.isCurrentUnfinishedMonth) periodNotes.push("unfinished_month");
  if (base.slice.retrospectiveRecorded || target.slice.retrospectiveRecorded) periodNotes.push("retrospective_recorded");

  const sameStructure =
    added.length === 0
    && removed.length === 0
    && quantityChanged.length === 0
    && unitOrLocationChanged.length === 0;
  const sameScope = sameStructure && periodNotes.length === 0;

  return { sameStructure, sameScope, added, removed, quantityChanged, unitOrLocationChanged, periodNotes };
}

export function CompositionTrendSection({
  context,
  data,
  defaultMonth,
  defaultBasis,
  compact,
  check,
  onDrilldown,
}: {
  context: RentalCatalogPageContext;
  data: FixedCompositionView;
  defaultMonth: string;
  defaultBasis: typeof ASSET_REPORT_BASES[number];
  compact: boolean;
  check(): void;
  onDrilldown(month: string, revision: number, basis: typeof ASSET_REPORT_BASES[number]): void;
}) {
  const { t, locale } = useLocale();
  const host = useCorePageHost();
  const duration = useUtilizationDuration();
  const [params, setParams] = useSearchParams();
  const { record, timeZone } = data;
  const sep = locale === "en-US" ? ", " : "、";

  const fromMonth = params.get("trendFrom") ?? defaultFromMonth(defaultMonth);
  const throughMonth = params.get("trendThrough") ?? defaultMonth;
  const basis = ASSET_REPORT_BASES.find(v => v === params.get("trendBasis")) ?? defaultBasis;
  const requested = params.get("trend") === "1";
  const anomalyFilter = COMPOSITION_TREND_ANOMALIES.find(a => a === params.get("tAnomaly"));

  const [baseSliceKey, setBaseSliceKey] = useState<string>("");
  const [targetSliceKey, setTargetSliceKey] = useState<string>("");
  const [swapBaseRev, setSwapBaseRev] = useState<number | null>(null);
  const [swapTargetRev, setSwapTargetRev] = useState<number | null>(null);
  const [expiredToken, setExpiredToken] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string>("");

  const updateTrendParams = (patch: Record<string, string>, load = false) => {
    check();
    setExportError("");
    const next = new URLSearchParams(params);
    next.set("trend", load ? "1" : "0");
    for (const [k, v] of Object.entries(patch)) next.set(k, v);
    setParams(next, { replace: true });
  };

  const setAnomalyFilter = (value: CompositionTrendAnomaly | undefined) => {
    check();
    const next = new URLSearchParams(params);
    if (value) next.set("tAnomaly", value);
    else next.delete("tAnomaly");
    setParams(next, { replace: true });
  };

  const canRead = () =>
    context.scopeKey === context.currentScopeKey()
    && host.canAccess("rental", RENTAL_CATALOG_PAGES.accounting.permissions)
    && host.canAccess("rental", RENTAL_CATALOG_PAGES.fixedCompositionDetail.permissions);

  const valid =
    periodMonth.safeParse(fromMonth).success
    && periodMonth.safeParse(throughMonth).success
    && throughMonth >= fromMonth
    && monthCount(fromMonth, throughMonth) <= COMPOSITION_TREND_MAX_MONTHS;

  const query = useQuery({
    queryKey: ["rental-core", "composition-accounting-trend", context.scopeKey, record.id, record.revision, fromMonth, throughMonth, basis],
    enabled: requested && valid && canRead(),
    retry: false,
    gcTime: 0,
    refetchOnMount: "always",
    meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      check();
      if (!canRead() || !valid) throw new Error(t("经营读取受限"));
      const view = await context.api.compositionAccountingTrend(record.id, { fromMonth, throughMonth, basis }, { signal });
      check();
      if (
        signal.aborted
        || !canRead()
        || view.id !== record.id
        || view.headRevision !== record.revision
        || view.fromMonth !== fromMonth
        || view.throughMonth !== throughMonth
        || view.basis !== basis
        || view.timeZone !== timeZone
        || !view.previewToken
      ) {
        throw new Error(t("固定组合跨期趋势范围已变化，请重新读取"));
      }
      setExpiredToken(null);
      setExportError("");
      return view;
    },
  });

  const rawView =
    requested && valid && canRead() && query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle"
      ? query.data
      : undefined;
  const view: CompositionAccountingTrendView | undefined =
    rawView && rawView.previewToken !== expiredToken ? rawView : undefined;

  const activeRef = useRef<CompositionAccountingTrendView | undefined>(undefined);
  const exportSeqRef = useRef(0);
  const currentExportContextKey = JSON.stringify([
    context.scopeKey,
    record.id,
    record.revision,
    view?.fromMonth ?? null,
    view?.throughMonth ?? null,
    view?.basis ?? null,
    view?.previewToken ?? null,
    anomalyFilter ?? null,
  ]);
  const exportContextKeyRef = useRef(currentExportContextKey);
  useLayoutEffect(() => {
    activeRef.current = view;
    exportContextKeyRef.current = currentExportContextKey;
    return () => {
      activeRef.current = undefined;
      exportContextKeyRef.current = "";
    };
  }, [view, currentExportContextKey]);

  // 渲染期可见性检查不依赖 ref，避免首次加载成功后导出按钮延迟出现；异步点击内再复核 activeRef 与上下文键。
  const canRenderExport = Boolean(
    view
    && canRead()
    && view.canExport
    && host.canAccess("rental", [{ resource: "asset.profit", action: "export" }]),
  );

  const exportTrend = async (exportScope: CompositionExportScope) => {
    check();
    setExportError("");
    if (!view || !canRenderExport || activeRef.current !== view) throw new Error(t("经营导出受限"));
    const mySeq = ++exportSeqRef.current;
    const capturedContextKey = exportContextKeyRef.current;
    const effectiveScope: CompositionExportScope = exportScope === "filtered" && anomalyFilter ? "filtered" : "full";
    try {
      const exported = await context.api.exportCompositionAccountingTrend(record.id, {
        fromMonth: view.fromMonth,
        throughMonth: view.throughMonth,
        basis: view.basis,
        previewToken: view.previewToken,
        previewObservedAt: view.observedAt,
        exportScope: effectiveScope,
        ...(effectiveScope === "filtered" && anomalyFilter ? { anomaly: anomalyFilter } : {}),
      });
      if (exportSeqRef.current !== mySeq || exportContextKeyRef.current !== capturedContextKey) {
        return;
      }
      check();
      if (
        !canRead()
        || !host.canAccess("rental", [{ resource: "asset.profit", action: "export" }])
        || activeRef.current !== view
        || exported.exportKind !== "composition_accounting_trend"
        || exported.exportScope !== effectiveScope
        || !exported.view.canExport
        || exported.view.previewToken !== view.previewToken
        || exported.previewObservedAt !== view.observedAt
        || exported.view.fromMonth !== view.fromMonth
        || exported.view.throughMonth !== view.throughMonth
        || exported.view.basis !== view.basis
      ) {
        throw new Error(t("固定组合跨期趋势预览或原来源已变化，请重新核对后再导出"));
      }
      downloadCompositionExport(exported);
    } catch (failure) {
      if (exportSeqRef.current !== mySeq || exportContextKeyRef.current !== capturedContextKey) {
        return;
      }
      if (activeRef.current === view) setExpiredToken(view.previewToken);
      const msg = failure instanceof Error ? failure.message : t("固定组合跨期趋势预览或原来源已变化，请重新核对后再导出");
      setExportError(msg);
      throw failure;
    }
  };

  const allowWaitlistStats = canOpenWaitlistStatistics(host);
  const allowWaitlistInsight = canOpenWaitlistInsight(host);

  const sliceOptions = useMemo<SliceOption[]>(() => {
    if (!view) return [];
    const list: SliceOption[] = [];
    for (const m of view.months) {
      for (const s of m.versions) {
        list.push({ key: `${m.month}:r${s.revision}`, month: m.month, monthRow: m, slice: s });
      }
    }
    return list;
  }, [view]);

  const effectiveTargetKey =
    sliceOptions.some(o => o.key === targetSliceKey)
      ? targetSliceKey
      : sliceOptions.at(-1)?.key ?? "";
  const effectiveBaseKey =
    sliceOptions.some(o => o.key === baseSliceKey && o.key !== effectiveTargetKey)
      ? baseSliceKey
      : sliceOptions.length >= 2
        ? sliceOptions[sliceOptions.length - 2].key
        : "";

  const baseOption = sliceOptions.find(o => o.key === effectiveBaseKey) ?? null;
  const targetOption = sliceOptions.find(o => o.key === effectiveTargetKey) ?? null;

  const comparison = useMemo(() => {
    if (!baseOption || !targetOption || baseOption.key === targetOption.key) return null;
    const scope = compareSliceScopes(baseOption, targetOption);
    const groupKeys = new Map<string, { currency: string; taxBasis: CompositionTaxBasis; base?: CompositionAccountingGroup; target?: CompositionAccountingGroup }>();
    for (const g of baseOption.slice.groups) {
      const k = `${g.currency}/${g.taxBasis}`;
      groupKeys.set(k, { currency: g.currency, taxBasis: g.taxBasis, base: g });
    }
    for (const g of targetOption.slice.groups) {
      const k = `${g.currency}/${g.taxBasis}`;
      const existing = groupKeys.get(k);
      if (existing) existing.target = g;
      else groupKeys.set(k, { currency: g.currency, taxBasis: g.taxBasis, target: g });
    }
    return {
      scope,
      groups: [...groupKeys.values()].sort((a, b) => a.currency.localeCompare(b.currency) || a.taxBasis.localeCompare(b.taxBasis)),
    };
  }, [baseOption, targetOption]);

  const displayedMonths = useMemo(() => {
    if (!view) return [];
    if (!anomalyFilter) return view.months;
    return view.months.filter(m => m.anomalies.includes(anomalyFilter));
  }, [view, anomalyFilter]);

  const revisionOptions: CompositionRevisionOperatingSummary[] = view?.revisionSummaries ?? [];
  const effectiveSwapTargetRev =
    swapTargetRev !== null && revisionOptions.some(r => r.revision === swapTargetRev)
      ? swapTargetRev
      : revisionOptions.at(-1)?.revision ?? null;
  const effectiveSwapBaseRev =
    swapBaseRev !== null && swapBaseRev !== effectiveSwapTargetRev && revisionOptions.some(r => r.revision === swapBaseRev)
      ? swapBaseRev
      : revisionOptions.length >= 2
        ? revisionOptions[revisionOptions.length - 2].revision
        : null;
  const swapComparison = useMemo(() => {
    if (effectiveSwapBaseRev === null || effectiveSwapTargetRev === null || effectiveSwapBaseRev === effectiveSwapTargetRev) {
      return null;
    }
    const baseRev = revisionOptions.find(r => r.revision === effectiveSwapBaseRev);
    const targetRev = revisionOptions.find(r => r.revision === effectiveSwapTargetRev);
    if (!baseRev || !targetRev) return null;
    return buildCompositionSwapComparison(baseRev, targetRev);
  }, [revisionOptions, effectiveSwapBaseRev, effectiveSwapTargetRev]);

  const SWAP_WARNING_LABELS: Record<string, string> = {
    unequal_operating_duration: "两版有效经营天数不等，折算口径须以完整可信覆盖为前提",
    short_observation_window: "至少一版有效观察期不足 7 天，波动代表性有限",
    effective_duration_below_one_day: "至少一版有效经营不足 1 天，不进行每 30 天折算",
    partial_trusted_coverage_days: "存在缺口、待归属或币种不明月份导致可信覆盖天数小于有效经营天数，禁止按全期天数折算增益",
    missing_history_or_gaps: "至少一版存在历史缺口或未闭环来源",
    unassigned_entries_present: "至少一版存在待归属原笔，未计入已归属合计",
    handover_coverage_limited: "至少一版原始出租交接凭据受限或未完整覆盖",
    currency_scope_differs: "两版涉及的币种范围不一致",
    tax_basis_scope_differs: "两版涉及的税口径范围不一致",
  };

  const renderSwapDelta = (metric: CompositionSwapMetricDelta, currency: string, showNormalized: boolean) => {
    const rawValuesLine = `${t("基准版")} ${metric.baseAmount != null ? `${metric.baseAmount} ${currency}` : "—"} → ${t("对比版")} ${metric.targetAmount != null ? `${metric.targetAmount} ${currency}` : "—"}`;
    if (metric.raw.status === "missing_both") return "—";
    if (metric.raw.status !== "comparable") {
      return (
        <DataTableText
          primary={t(metric.raw.status === "missing_base" ? "基准版无该项可核金额（不计算差额）" : "对比版无该项可核金额（不计算差额）")}
          secondary={rawValuesLine}
        />
      );
    }
    const denomText = `${t("分母")} ${metric.denominatorDays.base} ${t("天")} / ${metric.denominatorDays.target} ${t("天")}`;
    const normText =
      showNormalized && metric.normalizationStatus === "comparable" && metric.per30DayDelta !== null && metric.per30DayBase !== null && metric.per30DayTarget !== null
        ? `${rawValuesLine} · ${t("折算每 30 天")}（${denomText}）：${metric.per30DayBase} → ${metric.per30DayTarget}（${metric.per30DayDelta > 0 ? "+" : ""}${metric.per30DayDelta} ${currency}）`
        : showNormalized && metric.normalizationStatus === "blocked_incomplete_coverage"
          ? `${rawValuesLine} · ${t("可信覆盖不完整，不折算每 30 天增益")}`
          : showNormalized && metric.normalizationStatus === "blocked_short_window"
            ? `${rawValuesLine} · ${t("观察期不足 1 天，不折算每 30 天增益")}`
            : rawValuesLine;
    return (
      <DataTableText
        primary={
          <span style={{ display: "inline-flex", gap: 4, alignItems: "center", flexWrap: "wrap" }}>
            <span>{metric.raw.delta > 0 ? "+" : ""}</span>
            <OrderMoney value={metric.raw.delta} currency={currency} />
            {metric.raw.ratio !== null && (
              <span>{`（${metric.raw.ratio > 0 ? "+" : ""}${(metric.raw.ratio * 100).toFixed(2)}%）`}</span>
            )}
          </span>
        }
        secondary={normText}
      />
    );
  };

  const clock = new Intl.DateTimeFormat(locale, { timeZone, dateStyle: "medium", timeStyle: "short" });
  const at = (iso: string) => clock.format(new Date(iso));

  const renderComparisonDelta = (
    base: number | null | undefined,
    target: number | null | undefined,
    currency: string,
    baseMonth: CompositionTrendMonth,
    targetMonth: CompositionTrendMonth,
  ) => {
    const result = compareCompositionMoney(base, target);
    if (result.status === "missing_both") return "—";
    if (result.status === "missing_base") {
      const hint = baseMonth.activityStatus === "missing_history" ? t("基准期缺少历史资料，无法计算差额") : t("基准期无该项可核金额，无法计算差额");
      return (
        <DataTableText
          primary={hint}
          secondary={target != null ? `${t("对比期")}：${target} ${currency}` : undefined}
        />
      );
    }
    if (result.status === "missing_target") {
      const hint = targetMonth.activityStatus === "missing_history" ? t("对比期缺少历史资料，无法计算差额") : t("对比期无该项可核金额，无法计算差额");
      return (
        <DataTableText
          primary={hint}
          secondary={base != null ? `${t("基准期")}：${base} ${currency}` : undefined}
        />
      );
    }
    if (result.status !== "comparable") return "—";
    const ratioLabel =
      result.ratio !== null
        ? `（${result.ratio > 0 ? "+" : ""}${(result.ratio * 100).toFixed(2)}%）`
        : base === 0
          ? `（${t("基期为零，不计增幅")}）`
          : "";
    return (
      <span style={{ display: "inline-flex", gap: 4, alignItems: "center", flexWrap: "wrap" }}>
        <span>{result.delta > 0 ? "+" : ""}</span>
        <OrderMoney value={result.delta} currency={currency} />
        {ratioLabel && <span>{ratioLabel}</span>}
      </span>
    );
  };

  const renderGroupMetric = (groups: CompositionAccountingGroup[], pick: (g: CompositionAccountingGroup) => number | null) => {
    if (!groups.length) return "—";
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
        {groups.map(group => (
          <span key={group.currency + "/" + group.taxBasis}>
            {groups.length > 1 ? `${group.currency}·${t(TAX_LABELS[group.taxBasis])}：` : ""}
            {moneyValue(pick(group), group.currency)}
          </span>
        ))}
      </div>
    );
  };

  const renderUnassignedTable = (items: CompositionUnassignedGroup[]) => (
    <Table<CompositionUnassignedGroup>
      rowKey={row => `${row.reason}:${row.metric}:${row.currency ?? ""}:${row.taxBasis}`}
      dataSource={items}
      pagination={false}
      scroll={{ x: "max-content" }}
      compactRow={
        compact
          ? row => (
              <RecordFacts
                items={[
                  { key: "reason", label: t("待归属原因"), value: explainGap(row.reason, t), wide: true },
                  { key: "metric", label: t("核算项"), value: t(accountingMetrics[row.metric]) },
                  { key: "count", label: t("去重笔数"), value: row.count },
                  {
                    key: "amount",
                    label: t("有据金额"),
                    value: row.amount != null && row.currency ? <OrderMoney value={row.amount} currency={row.currency} /> : t("待核实"),
                  },
                  { key: "tax", label: t("税口径"), value: t(TAX_LABELS[row.taxBasis]) },
                ]}
              />
            )
          : undefined
      }
      columns={[
        { title: t("待归属原因"), render: (_, row) => explainGap(row.reason, t) },
        { title: t("核算项"), render: (_, row) => t(accountingMetrics[row.metric]) },
        { title: t("去重笔数"), dataIndex: "count" },
        {
          title: t("有据金额（不计已归属总额）"),
          render: (_, row) =>
            row.amount != null && row.currency ? <OrderMoney value={row.amount} currency={row.currency} /> : t("待核实"),
        },
        { title: t("税口径"), render: (_, row) => t(TAX_LABELS[row.taxBasis]) },
      ]}
    />
  );

  const renderVersionSummary = (row: CompositionTrendMonth) => {
    if (!row.versions.length) {
      return <DataTableText primary={t(ACTIVITY_META[row.activityStatus].label)} />;
    }
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        {row.versions.map(v => {
          const swaps = v.changes.filter(c => c.change !== "retained");
          const swapText = swaps.length
            ? swaps
                .slice(0, 3)
                .map(c => `${t(c.change === "added" ? "换入" : c.change === "removed" ? "换出" : "数量调整")} ${c.label}`)
                .join(sep)
            : undefined;
          return (
            <div key={v.revision} style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
              <DataTableText
                primary={`${t("修订")} ${v.revision}（${v.memberCount} ${t("件/批")}）· ${at(v.effectiveFrom)}`}
                secondary={swapText}
              />
              {v.retrospectiveRecorded && <DataTableStatus tone="warning">{t("旧版补登")}</DataTableStatus>}
            </div>
          );
        })}
      </div>
    );
  };

  const renderAdjustmentCounts = (row: CompositionTrendMonth) => {
    const parts: string[] = [];
    if (row.amountOnlyAdjustmentCount > 0) parts.push(t("金额待调 {count}", { count: row.amountOnlyAdjustmentCount }));
    if (row.gapOnlyAdjustmentCount > 0) parts.push(t("仅缺口待调 {count}", { count: row.gapOnlyAdjustmentCount }));
    if (row.amountAndGapAdjustmentCount > 0) parts.push(t("金额及缺口待调 {count}", { count: row.amountAndGapAdjustmentCount }));
    return parts.join(sep);
  };

  const renderDrillButtons = (row: CompositionTrendMonth) => {
    const insightUrl =
      allowWaitlistStats && view && row.anomalies.length > 0
        ? buildWaitlistInsightUrl(host, {
            registeredFrom: row.startAt,
            registeredBefore: new Date(Math.min(Date.parse(row.endAt), Date.parse(view.observedAt))).toISOString(),
            asOf: view.observedAt,
            openInsight: allowWaitlistInsight,
          })
        : null;
    if (!row.versions.length && !insightUrl) return "—";
    return (
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        {row.versions.map(v => (
          <Button
            key={v.revision}
            size="small"
            onClick={() => {
              check();
              onDrilldown(row.month, v.revision, basis);
            }}
          >
            {v.retrospectiveRecorded
              ? `${t("查旧版")} r${v.revision}`
              : row.versions.length > 1
                ? `${t("核对")} r${v.revision}`
                : t("核对本月")}
          </Button>
        ))}
        {insightUrl && (
          <Button
            size="small"
            onClick={() => {
              check();
              host.navigate(insightUrl);
            }}
          >
            {t(allowWaitlistInsight ? "联合经营分析" : "候补转化统计")}
          </Button>
        )}
      </div>
    );
  };

  if (!canRead()) return null;

  return (
    <RecordDetailStack>
      <ListFilterBar>
        <ListFilterItem label={t("起始月份")} width="date">
          <DatePicker
            picker="month"
            allowClear={false}
            value={periodMonth.safeParse(fromMonth).success ? dayjs(fromMonth) : null}
            onChange={date => {
              if (date) updateTrendParams({ trendFrom: date.format("YYYY-MM"), trendThrough: throughMonth, trendBasis: basis });
            }}
          />
        </ListFilterItem>
        <ListFilterItem label={t("截止月份")} width="date">
          <DatePicker
            picker="month"
            allowClear={false}
            value={periodMonth.safeParse(throughMonth).success ? dayjs(throughMonth) : null}
            onChange={date => {
              if (date) updateTrendParams({ trendFrom: fromMonth, trendThrough: date.format("YYYY-MM"), trendBasis: basis });
            }}
          />
        </ListFilterItem>
        <ListFilterItem label={t("核对口径")}>
          <Select
            aria-label={t("核对口径")}
            value={basis}
            options={ASSET_REPORT_BASES.map(value => ({ value, label: t(reportBases[value]) }))}
            onChange={nextBasis => updateTrendParams({ trendFrom: fromMonth, trendThrough: throughMonth, trendBasis: nextBasis })}
          />
        </ListFilterItem>
        <ListFilterItem label={t("按异常筛选月份")}>
          <Select
            allowClear
            placeholder={t("全部月份")}
            aria-label={t("按异常筛选月份")}
            value={anomalyFilter}
            options={COMPOSITION_TREND_ANOMALIES.map(code => ({ value: code, label: t(ANOMALY_META[code].label) }))}
            onChange={setAnomalyFilter}
          />
        </ListFilterItem>
        <ListFilterItem kind="action">
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <ActionButton
              label={t(requested ? "刷新趋势" : "查询趋势")}
              disabled={!valid}
              pending={query.isFetching}
              onAction={async () => {
                check();
                setExpiredToken(null);
                setExportError("");
                if (requested) await query.refetch({ throwOnError: true });
                else updateTrendParams({ trendFrom: fromMonth, trendThrough: throughMonth, trendBasis: basis }, true);
              }}
            />
            {canRenderExport && (
              <ActionButton
                variant="secondary"
                label={t("导出全期趋势")}
                onAction={() => exportTrend("full")}
              />
            )}
            {canRenderExport && anomalyFilter && (
              <ActionButton
                variant="secondary"
                label={t("导出当前筛选")}
                onAction={() => exportTrend("filtered")}
              />
            )}
          </div>
        </ListFilterItem>
      </ListFilterBar>

      {!valid && <Alert type="warning" showIcon title={t("跨期起止月份须按顺序选择，且最多查询 24 个连续营业月")} />}
      {exportError && <Alert type="warning" showIcon title={exportError} />}
      {expiredToken && !view && requested && (
        <Alert type="warning" showIcon title={t("当前跨期预览已过期或来源已变化，请重新点击“刷新趋势”后再导出")} />
      )}

      {!requested && valid && (
        <Alert
          type="info"
          showIcon
          title={t("按原经营期间核对连续多月趋势")}
          description={t("系统在同一只读事务内按月与历史成员版本分别归集，保留版本换件、旧成员补登、服务期分类待调、关期原版与后续调整，跨版本或缺失来源不猜分。")}
        />
      )}

      {requested && valid && (
        <QueryState loading={query.isFetching} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
          {view && (
            <RecordDetailStack>
              <RecordFacts
                items={[
                  { key: "range", label: t("跨期范围"), value: `${view.fromMonth} — ${view.throughMonth}（${view.months.length} ${t("个月")}）` },
                  { key: "basis", label: t("核对口径"), value: t(reportBases[view.basis]) },
                  { key: "observed", label: t("截至时点"), value: `${at(view.observedAt)} · ${view.timeZone}` },
                  { key: "anomalous", label: t("含异常/待核月份"), value: view.months.filter(m => m.anomalies.length > 0).length },
                  {
                    key: "adjBreakdown",
                    label: t("服务期待调月份（仅金额 / 仅缺口 / 双重变化）"),
                    value: `${view.months.filter(m => m.amountOnlyAdjustmentCount > 0).length} / ${view.months.filter(m => m.gapOnlyAdjustmentCount > 0).length} / ${view.months.filter(m => m.amountAndGapAdjustmentCount > 0).length}`,
                  },
                  ...(view.closedAt ? [{ key: "closedAt", label: t("组合结束时间"), value: at(view.closedAt) }] : []),
                ]}
              />

              {!!view.totals.length && (
                <ListSection title={t("跨期累计总额（按原币种与税口径分列）")}>
                  <RecordDetailStack>
                    {view.totals.map(group => (
                      <ListSection key={group.currency + "/" + group.taxBasis} title={`${group.currency} · ${t(TAX_LABELS[group.taxBasis])}`}>
                        <RecordFacts
                          items={[
                            { key: "rent", label: t("归属租金"), value: moneyValue(group.amounts.rent, group.currency) },
                            { key: "rentRed", label: t("其中正式租金核减"), value: moneyValue(group.expenseBreakdown.rentReduction, group.currency) },
                            { key: "maint", label: t("养护费用"), value: moneyValue(group.expenseBreakdown.maintenanceExpense, group.currency) },
                            { key: "other", label: t("其他经营费用"), value: moneyValue(group.expenseBreakdown.otherExpense, group.currency) },
                            { key: "expense", label: t("日常费用合计"), value: moneyValue(group.amounts.expense, group.currency) },
                            { key: "contrib", label: t("经营贡献"), value: moneyValue(group.amounts.contribution, group.currency) },
                            { key: "dep", label: t("管理折旧"), value: moneyValue(group.amounts.depreciation, group.currency) },
                            { key: "afterDep", label: t("折旧后贡献"), value: moneyValue(group.amounts.afterDepreciation, group.currency) },
                            { key: "netCash", label: t("经营净现金贡献"), value: moneyValue(group.amounts.netCash, group.currency) },
                            { key: "cap", label: t("期间资本化投入"), value: moneyValue(group.amounts.capital, group.currency) },
                            { key: "capPaid", label: t("期间资本实付"), value: moneyValue(group.amounts.capitalPaid, group.currency) },
                          ]}
                        />
                      </ListSection>
                    ))}
                  </RecordDetailStack>
                </ListSection>
              )}

              {!!view.unassignedSummary.length && (
                <RecordDisclosure title={t("跨期去重待归属原笔分组核对 ({count} 组)", { count: view.unassignedSummary.length })}>
                  {renderUnassignedTable(view.unassignedSummary)}
                </RecordDisclosure>
              )}

              <ListSection title={t("跨期去重履约与共同持有趋势汇总")}>
                <RecordDetailStack>
                  {view.fulfillmentSummary.handoverStatus !== "loaded" ? (
                    <Alert
                      type="warning"
                      showIcon
                      title={t("跨期实物交接凭据受限，已保留受权经营金额")}
                      description={t(
                        view.fulfillmentSummary.handoverStatus === "forbidden"
                          ? "当前身份缺少原订单或资产交接读取权限，履约趋势已降级展示。"
                          : view.fulfillmentSummary.handoverStatus === "read_limit"
                            ? "所选跨期范围关联交接记录超出单次批量读取上限，请缩短月份跨度后复核。"
                            : "所选跨期范围尚未进入可观察时段，暂无已发生的实物交接记录。",
                      )}
                    />
                  ) : (
                    <>
                      <Alert
                        type="info"
                        showIcon
                        title={t("跨期去重履约统计口径")}
                        description={t(view.fulfillmentSummary.dedupeNote)}
                      />
                      <RecordFacts
                        items={[
                          { key: "pOrders", label: t("全期去重出租原单数"), value: view.fulfillmentSummary.periodDistinctRentalOrderCount },
                          {
                            key: "pPickups",
                            label: t("全期新领单 / 去重领批号 / 分配来源"),
                            value: `${view.fulfillmentSummary.periodNewPickupOrderCount} / ${view.fulfillmentSummary.periodUniquePickupBatchCount} / ${view.fulfillmentSummary.periodUniquePickupAllocationCount}`,
                          },
                          {
                            key: "pOpenEnd",
                            label: t("期初延续 / 期末仍在租（单数 · 件数）"),
                            value: `${view.fulfillmentSummary.openingCarryoverOrderCount}（${view.fulfillmentSummary.openingCarryoverQuantity ?? "—"}） / ${view.fulfillmentSummary.endingOpenOrderCount}（${view.fulfillmentSummary.endingOpenQuantity ?? "—"}）`,
                          },
                          {
                            key: "pRetEx",
                            label: t("完整归还 / 部分归还 / 换货单数"),
                            value: `${view.fulfillmentSummary.periodFullReturnOrderCount} / ${view.fulfillmentSummary.periodPartialReturnOrderCount} / ${view.fulfillmentSummary.periodExchangedOrderCount}`,
                          },
                          {
                            key: "pCoHeld",
                            label: t("全期足量共持单 / 首次形成共持单 / 累计共持时长"),
                            value: `${view.fulfillmentSummary.periodCoHeldOrderCount} / ${view.fulfillmentSummary.periodFirstCoHeldOrderCount} / ${duration(view.fulfillmentSummary.periodCoHeldDurationMillis)}`,
                            wide: true,
                          },
                          {
                            key: "pAnyHeld",
                            label: t("全期订单持有并集（去空档） / 成员件时"),
                            value: `${duration(view.fulfillmentSummary.periodAnyMemberHeldDurationMillis)} / ${duration(view.fulfillmentSummary.periodMemberQuantityHeldDurationMillis)}`,
                            wide: true,
                          },
                          {
                            key: "pSplit",
                            label: t("同批共持 / 多次共持 / 累计未共持"),
                            value: `${view.fulfillmentSummary.periodSameBatchCoHeldCount} / ${view.fulfillmentSummary.periodMultiPickupCoHeldCount} / ${view.fulfillmentSummary.periodCumulativeNeverCoHeldCount}`,
                          },
                          {
                            key: "pSolo",
                            label: t("独租 / 部分成员 / 数量不足 / 待核 / 仅资金单"),
                            value: `${view.fulfillmentSummary.periodSoloRentalCount} / ${view.fulfillmentSummary.periodPartialMembersCount} / ${view.fulfillmentSummary.periodInsufficientQtyCount} / ${view.fulfillmentSummary.periodIncompleteEvidenceCount} / ${view.fulfillmentSummary.periodCashOnlyHistoricalOrderCount}`,
                            wide: true,
                          },
                        ]}
                      />
                      {view.fulfillmentSummary.versionContributions.length > 1 && (
                        <RecordDisclosure
                          title={t("按组合版本拆分的履约贡献（跨版订单已在上方全期去重，{count} 版）", {
                            count: view.fulfillmentSummary.versionContributions.length,
                          })}
                        >
                          <Table<CompositionTrendVersionFulfillmentContribution>
                            rowKey="revision"
                            dataSource={view.fulfillmentSummary.versionContributions}
                            pagination={false}
                            scroll={{ x: "max-content" }}
                            columns={[
                              { title: t("版本"), render: (_, r) => `${t("修订")} ${r.revision} · ${r.label}` },
                              { title: t("版内去重原单"), dataIndex: "distinctRentalOrderCount" },
                              { title: t("版内足量共持单 / 时长"), render: (_, r) => `${r.coHeldOrderCount} / ${duration(r.coHeldDurationMillis)}` },
                              { title: t("独租 / 部分 / 待核"), render: (_, r) => `${r.soloRentalOrderCount} / ${r.partialMembersOrderCount} / ${r.incompleteEvidenceOrderCount}` },
                            ]}
                          />
                        </RecordDisclosure>
                      )}
                    </>
                  )}
                </RecordDetailStack>
              </ListSection>

              {revisionOptions.length >= 2 && (
                <ListSection title={t("换件前后版本经营效果对比")}>
                  <RecordDetailStack>
                    <ListFilterBar>
                      <ListFilterItem label={t("基准组合版本")}>
                        <Select
                          aria-label={t("基准组合版本")}
                          value={effectiveSwapBaseRev ?? undefined}
                          options={revisionOptions.map(r => ({
                            value: r.revision,
                            label: `${t("修订")} ${r.revision}（${r.effectiveOperatingDays} ${t("天")} · ${r.memberCount} ${t("件/批")}）`,
                          }))}
                          onChange={val => setSwapBaseRev(val)}
                        />
                      </ListFilterItem>
                      <ListFilterItem label={t("对比组合版本")}>
                        <Select
                          aria-label={t("对比组合版本")}
                          value={effectiveSwapTargetRev ?? undefined}
                          options={revisionOptions.map(r => ({
                            value: r.revision,
                            label: `${t("修订")} ${r.revision}（${r.effectiveOperatingDays} ${t("天")} · ${r.memberCount} ${t("件/批")}）`,
                          }))}
                          onChange={val => setSwapTargetRev(val)}
                        />
                      </ListFilterItem>
                    </ListFilterBar>
                    {swapComparison && (
                      <RecordDetailStack>
                        <Alert
                          type={swapComparison.comparabilityWarnings.length ? "warning" : "info"}
                          showIcon
                          title={t("换件前后可比性与非因果声明")}
                          description={[
                            t(swapComparison.nonCausalityNote),
                            ...swapComparison.comparabilityWarnings.map(w => t(SWAP_WARNING_LABELS[w] ?? w)),
                          ].join(" · ")}
                        />
                        <RecordFacts
                          items={[
                            {
                              key: "days",
                              label: t("有效经营天数 / 可信覆盖天数（基准 → 对比）"),
                              value: `${swapComparison.baseDays}（${t("可信")} ${swapComparison.baseTrustedDays}）→ ${swapComparison.targetDays}（${t("可信")} ${swapComparison.targetTrustedDays}）`,
                              wide: true,
                            },
                            {
                              key: "changes",
                              label: t("两版成员结构变化"),
                              value:
                                swapComparison.memberChanges
                                  .filter(c => c.change !== "retained")
                                  .map(c => `${t(c.change === "added" ? "换入" : c.change === "removed" ? "换出" : "数量调整")} ${c.label}`)
                                  .join(sep) || t("成员结构未变化（仅元数据修订）"),
                              wide: true,
                            },
                            {
                              key: "fulOrders",
                              label: t("去重出租单 / 足量共持单（基准 → 对比）"),
                              value: swapComparison.fulfillmentDelta.comparable
                                ? `${swapComparison.fulfillmentDelta.baseDistinctOrders}/${swapComparison.fulfillmentDelta.baseCoHeldOrders} → ${swapComparison.fulfillmentDelta.targetDistinctOrders}/${swapComparison.fulfillmentDelta.targetCoHeldOrders}`
                                : t("交接覆盖受限，履约暂不可比"),
                            },
                            {
                              key: "fulCoHeld",
                              label: t("足量共持时长及每 30 天折算小时（基准 → 对比）"),
                              value: swapComparison.fulfillmentDelta.comparable
                                ? `${duration(swapComparison.fulfillmentDelta.baseCoHeldMillis)}${swapComparison.fulfillmentDelta.normalizationAllowed ? `（${swapComparison.fulfillmentDelta.baseCoHeldHoursPer30Days ?? "—"} h/30d）` : ""} → ${duration(swapComparison.fulfillmentDelta.targetCoHeldMillis)}${swapComparison.fulfillmentDelta.normalizationAllowed ? `（${swapComparison.fulfillmentDelta.targetCoHeldHoursPer30Days ?? "—"} h/30d）` : `（${t("交接覆盖未满，不折算")}）`}`
                                : "—",
                              wide: true,
                            },
                            {
                              key: "fulAnyHeld",
                              label: t("订单持有并集 / 成员件时（基准 → 对比）"),
                              value: swapComparison.fulfillmentDelta.comparable
                                ? `${duration(swapComparison.fulfillmentDelta.baseAnyMemberHeldMillis)}（${t("件时")} ${duration(swapComparison.fulfillmentDelta.baseMemberQuantityHeldMillis)}）→ ${duration(swapComparison.fulfillmentDelta.targetAnyMemberHeldMillis)}（${t("件时")} ${duration(swapComparison.fulfillmentDelta.targetMemberQuantityHeldMillis)}）`
                                : "—",
                              wide: true,
                            },
                            {
                              key: "fulSplit",
                              label: t("独租 / 部分同单 / 累计未共持（基准 → 对比）"),
                              value: swapComparison.fulfillmentDelta.comparable
                                ? `${swapComparison.fulfillmentDelta.baseSoloOrders}/${swapComparison.fulfillmentDelta.basePartialOrders}/${swapComparison.fulfillmentDelta.baseNeverCoHeldOrders} → ${swapComparison.fulfillmentDelta.targetSoloOrders}/${swapComparison.fulfillmentDelta.targetPartialOrders}/${swapComparison.fulfillmentDelta.targetNeverCoHeldOrders}`
                                : "—",
                            },
                          ]}
                        />
                        {swapComparison.currencies.map(cur => (
                          <ListSection
                            key={`${cur.currency}/${cur.taxBasis}`}
                            title={`${cur.currency} · ${t(TAX_LABELS[cur.taxBasis])}（r${swapComparison.baseRevision} → r${swapComparison.targetRevision}）`}
                          >
                            <RecordFacts
                              items={[
                                { key: "rent", label: t("归属租金变化"), value: renderSwapDelta(cur.rent, cur.currency, !swapComparison.equalDuration) },
                                { key: "maint", label: t("养护费用变化"), value: renderSwapDelta(cur.maintenanceExpense, cur.currency, !swapComparison.equalDuration) },
                                { key: "otherExp", label: t("其他经营费用变化"), value: renderSwapDelta(cur.otherExpense, cur.currency, !swapComparison.equalDuration) },
                                { key: "contrib", label: t("经营贡献变化"), value: renderSwapDelta(cur.contribution, cur.currency, !swapComparison.equalDuration) },
                                { key: "afterDep", label: t("折旧后贡献变化"), value: renderSwapDelta(cur.afterDepreciation, cur.currency, !swapComparison.equalDuration) },
                                { key: "received", label: t("实收变化"), value: renderSwapDelta(cur.received, cur.currency, !swapComparison.equalDuration) },
                                { key: "refunded", label: t("实退变化"), value: renderSwapDelta(cur.refunded, cur.currency, !swapComparison.equalDuration) },
                                { key: "netCash", label: t("经营净现金变化"), value: renderSwapDelta(cur.netCash, cur.currency, !swapComparison.equalDuration) },
                                { key: "cap", label: t("已核资本投入变化"), value: renderSwapDelta(cur.capitalConfirmed, cur.currency, false) },
                                { key: "capPaid", label: t("资本实付变化"), value: renderSwapDelta(cur.capitalPaid, cur.currency, false) },
                                { key: "disp", label: t("实际处置回款变化"), value: renderSwapDelta(cur.disposalNetReceived, cur.currency, false) },
                              ]}
                            />
                          </ListSection>
                        ))}
                      </RecordDetailStack>
                    )}
                  </RecordDetailStack>
                </ListSection>
              )}

              {sliceOptions.length >= 2 && (
                <ListSection title={t("相邻月份与版本变化比较")}>
                  <RecordDetailStack>
                    <ListFilterBar>
                      <ListFilterItem label={t("基准月份 / 版本")}>
                        <Select
                          aria-label={t("基准月份 / 版本")}
                          value={effectiveBaseKey}
                          options={sliceOptions.map(opt => ({
                            value: opt.key,
                            label: `${opt.month} · ${t("修订")} ${opt.slice.revision}${opt.slice.retrospectiveRecorded ? `（${t("旧版补登")}）` : ""}`,
                          }))}
                          onChange={setBaseSliceKey}
                        />
                      </ListFilterItem>
                      <ListFilterItem label={t("对比月份 / 版本")}>
                        <Select
                          aria-label={t("对比月份 / 版本")}
                          value={effectiveTargetKey}
                          options={sliceOptions.map(opt => ({
                            value: opt.key,
                            label: `${opt.month} · ${t("修订")} ${opt.slice.revision}${opt.slice.retrospectiveRecorded ? `（${t("旧版补登")}）` : ""}`,
                          }))}
                          onChange={setTargetSliceKey}
                        />
                      </ListFilterItem>
                      {baseOption && targetOption && (
                        <ListFilterItem kind="action">
                          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                            <Button size="small" onClick={() => onDrilldown(baseOption.month, baseOption.slice.revision, basis)}>
                              {t("钻取基准期")}
                            </Button>
                            <Button size="small" onClick={() => onDrilldown(targetOption.month, targetOption.slice.revision, basis)}>
                              {t("钻取对比期")}
                            </Button>
                          </div>
                        </ListFilterItem>
                      )}
                    </ListFilterBar>

                    {comparison && baseOption && targetOption && (
                      <RecordDetailStack>
                        {comparison.scope.sameScope ? (
                          <Alert
                            type="success"
                            showIcon
                            title={t("比较范围一致：两期成员、数量、单位、地点及完整自然月覆盖完全一致")}
                          />
                        ) : (
                          <Alert
                            type="warning"
                            showIcon
                            title={t("比较范围存在差异，金额变化不能全部归因于单一成员")}
                            description={
                              [
                                comparison.scope.added.length ? `${t("换入")}：${comparison.scope.added.join(sep)}` : "",
                                comparison.scope.removed.length ? `${t("换出")}：${comparison.scope.removed.join(sep)}` : "",
                                comparison.scope.quantityChanged.length ? `${t("数量调整")}：${comparison.scope.quantityChanged.join(sep)}` : "",
                                comparison.scope.unitOrLocationChanged.length
                                  ? `${t("单位或地点变化")}：${comparison.scope.unitOrLocationChanged.join(sep)}`
                                  : "",
                                comparison.scope.periodNotes.includes("partial_month") ? t("包含仅覆盖部分营业月的月份") : "",
                                comparison.scope.periodNotes.includes("unfinished_month") ? t("包含尚未自然结束的当前营业月") : "",
                                comparison.scope.periodNotes.includes("retrospective_recorded") ? t("包含按登记月追溯的旧版补登") : "",
                              ].filter(Boolean).join(" · ")
                            }
                          />
                        )}

                        {!comparison.groups.length ? (
                          <Alert type="info" showIcon title={t("所选两期均无已归属金额可对比")} />
                        ) : (
                          comparison.groups.map(item => (
                            <ListSection
                              key={`${item.currency}/${item.taxBasis}`}
                              title={`${item.currency} · ${t(TAX_LABELS[item.taxBasis])}（${baseOption.month} r${baseOption.slice.revision} → ${targetOption.month} r${targetOption.slice.revision}）`}
                            >
                              <RecordFacts
                                items={[
                                  {
                                    key: "rentDelta",
                                    label: t("租金变化"),
                                    value: renderComparisonDelta(item.base?.amounts.rent, item.target?.amounts.rent, item.currency, baseOption.monthRow, targetOption.monthRow),
                                  },
                                  {
                                    key: "maintDelta",
                                    label: t("养护费用变化"),
                                    value: renderComparisonDelta(item.base?.expenseBreakdown.maintenanceExpense, item.target?.expenseBreakdown.maintenanceExpense, item.currency, baseOption.monthRow, targetOption.monthRow),
                                  },
                                  {
                                    key: "contribDelta",
                                    label: t("经营贡献变化"),
                                    value: renderComparisonDelta(item.base?.amounts.contribution, item.target?.amounts.contribution, item.currency, baseOption.monthRow, targetOption.monthRow),
                                  },
                                  {
                                    key: "afterDepDelta",
                                    label: t("折旧后贡献变化"),
                                    value: renderComparisonDelta(item.base?.amounts.afterDepreciation, item.target?.amounts.afterDepreciation, item.currency, baseOption.monthRow, targetOption.monthRow),
                                  },
                                  {
                                    key: "netCashDelta",
                                    label: t("经营净现金变化"),
                                    value: renderComparisonDelta(item.base?.amounts.netCash, item.target?.amounts.netCash, item.currency, baseOption.monthRow, targetOption.monthRow),
                                  },
                                  {
                                    key: "capDelta",
                                    label: t("已核资本化投入变化"),
                                    value: renderComparisonDelta(item.base?.amounts.capital, item.target?.amounts.capital, item.currency, baseOption.monthRow, targetOption.monthRow),
                                  },
                                  {
                                    key: "capPaidDelta",
                                    label: t("资本实付变化"),
                                    value: renderComparisonDelta(item.base?.amounts.capitalPaid, item.target?.amounts.capitalPaid, item.currency, baseOption.monthRow, targetOption.monthRow),
                                  },
                                ]}
                              />
                            </ListSection>
                          ))
                        )}
                      </RecordDetailStack>
                    )}
                  </RecordDetailStack>
                </ListSection>
              )}

              <ListSection title={t("逐月经营表现与异常明细 ({shown} / {total})", { shown: displayedMonths.length, total: view.months.length })}>
                <Table<CompositionTrendMonth>
                  rowKey="month"
                  dataSource={displayedMonths}
                  pagination={false}
                  scroll={{ x: "max-content" }}
                  compactRow={
                    compact
                      ? row => {
                          const adjText = renderAdjustmentCounts(row);
                          return (
                            <RecordFacts
                              items={[
                                {
                                  key: "month",
                                  label: t("营业月与状态"),
                                  value: (
                                    <span style={{ display: "inline-flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                                      <strong>{row.month}</strong>
                                      <DataTableStatus tone={ACTIVITY_META[row.activityStatus].tone}>
                                        {t(ACTIVITY_META[row.activityStatus].label)}
                                      </DataTableStatus>
                                      {row.versions.length > 0 && (
                                        <DataTableStatus tone={CLOSED_META[row.closedStatus].tone}>
                                          {t(CLOSED_META[row.closedStatus].label)}
                                        </DataTableStatus>
                                      )}
                                      {row.isPartialMonth && <DataTableStatus tone="neutral">{t("部分月")}</DataTableStatus>}
                                      {row.isCurrentUnfinishedMonth && <DataTableStatus tone="info">{t("进行中")}</DataTableStatus>}
                                      {row.hasLateRecordedFacts && <DataTableStatus tone="warning">{t("期末后补录")}</DataTableStatus>}
                                    </span>
                                  ),
                                  wide: true,
                                },
                                { key: "versions", label: t("成员版本与换件"), value: renderVersionSummary(row), wide: true },
                                { key: "rent", label: t("归属租金"), value: renderGroupMetric(row.groups, g => g.amounts.rent) },
                                { key: "maint", label: t("养护费用"), value: renderGroupMetric(row.groups, g => g.expenseBreakdown.maintenanceExpense) },
                                { key: "expense", label: t("日常费用合计"), value: renderGroupMetric(row.groups, g => g.amounts.expense) },
                                { key: "contrib", label: t("经营贡献"), value: renderGroupMetric(row.groups, g => g.amounts.contribution) },
                                { key: "afterDep", label: t("折旧后贡献"), value: renderGroupMetric(row.groups, g => g.amounts.afterDepreciation) },
                                { key: "netCash", label: t("经营净现金贡献"), value: renderGroupMetric(row.groups, g => g.amounts.netCash) },
                                {
                                  key: "ful",
                                  label: t("当月履约（去重单 / 新领 / 延续 / 期末在租 / 共持时长）"),
                                  value: row.fulfillment.handoverStatus === "loaded"
                                    ? `${row.fulfillment.distinctRentalOrderCount} / ${row.fulfillment.newPickupOrderCount} / ${row.fulfillment.carryoverActiveOrderCount} / ${row.fulfillment.endingOpenQuantity ?? "—"} / ${duration(row.fulfillment.coHeldDurationMillis)}`
                                    : t("交接覆盖受限"),
                                  wide: true,
                                },
                                ...(adjText ? [{ key: "adj", label: t("服务期待调计数"), value: adjText, wide: true }] : []),
                                {
                                  key: "anomalies",
                                  label: t("异常与待核"),
                                  wide: true,
                                  value: (
                                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                                      {row.anomalies.length
                                        ? row.anomalies.map(a => (
                                            <DataTableStatus key={a} tone={ANOMALY_META[a].tone}>
                                              {t(ANOMALY_META[a].label)}
                                            </DataTableStatus>
                                          ))
                                        : "—"}
                                    </div>
                                  ),
                                },
                                { key: "drill", label: t("钻取与联查"), value: renderDrillButtons(row), wide: true },
                              ]}
                            />
                          );
                        }
                      : undefined
                  }
                  columns={[
                    {
                      title: t("营业月与状态"),
                      render: (_, row) => (
                        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                          <strong>{row.month}</strong>
                          <DataTableStatus tone={ACTIVITY_META[row.activityStatus].tone}>
                            {t(ACTIVITY_META[row.activityStatus].label)}
                          </DataTableStatus>
                          {row.versions.length > 0 && (
                            <DataTableStatus tone={CLOSED_META[row.closedStatus].tone}>
                              {t(CLOSED_META[row.closedStatus].label)}
                            </DataTableStatus>
                          )}
                          <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                            {row.isPartialMonth && <DataTableStatus tone="neutral">{t("部分月")}</DataTableStatus>}
                            {row.isCurrentUnfinishedMonth && <DataTableStatus tone="info">{t("进行中")}</DataTableStatus>}
                            {row.hasLateRecordedFacts && <DataTableStatus tone="warning">{t("期末后补录")}</DataTableStatus>}
                          </div>
                        </div>
                      ),
                    },
                    { title: t("成员版本与换件"), render: (_, row) => renderVersionSummary(row) },
                    { title: t("归属租金"), render: (_, row) => renderGroupMetric(row.groups, g => g.amounts.rent) },
                    { title: t("养护费用"), render: (_, row) => renderGroupMetric(row.groups, g => g.expenseBreakdown.maintenanceExpense) },
                    { title: t("日常费用合计"), render: (_, row) => renderGroupMetric(row.groups, g => g.amounts.expense) },
                    { title: t("经营贡献"), render: (_, row) => renderGroupMetric(row.groups, g => g.amounts.contribution) },
                    { title: t("折旧后贡献"), render: (_, row) => renderGroupMetric(row.groups, g => g.amounts.afterDepreciation) },
                    { title: t("经营净现金贡献"), render: (_, row) => renderGroupMetric(row.groups, g => g.amounts.netCash) },
                    {
                      title: t("当月履约与共持"),
                      render: (_, row) =>
                        row.fulfillment.handoverStatus === "loaded" ? (
                          <DataTableText
                            primary={`${t("出租单")} ${row.fulfillment.distinctRentalOrderCount} · ${t("共持")} ${duration(row.fulfillment.coHeldDurationMillis)} · ${t("持有并集")} ${duration(row.fulfillment.anyMemberHeldDurationMillis)}`}
                            secondary={`${t("新领/延续/归还/期末件")} ${row.fulfillment.newPickupOrderCount}/${row.fulfillment.carryoverActiveOrderCount}/${row.fulfillment.fullReturnOrderCount + row.fulfillment.partialReturnOrderCount}/${row.fulfillment.endingOpenQuantity ?? "—"} · ${t("件时")} ${duration(row.fulfillment.memberQuantityHeldDurationMillis)} · ${t("仅资金")} ${row.fulfillment.cashOnlyHistoricalOrderCount}`}
                          />
                        ) : (
                          <DataTableStatus tone="neutral">{t("交接覆盖受限")}</DataTableStatus>
                        ),
                    },
                    {
                      title: t("待核与异常"),
                      render: (_, row) => {
                        const adjText = renderAdjustmentCounts(row);
                        return (
                          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                            <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                              {row.anomalies.map(a => (
                                <DataTableStatus key={a} tone={ANOMALY_META[a].tone}>
                                  {t(ANOMALY_META[a].label)}
                                </DataTableStatus>
                              ))}
                            </div>
                            {(adjText || row.unassignedCount > 0 || row.gaps.length > 0) && (
                              <DataTableText
                                primary={[adjText, row.unassignedCount > 0 ? t("待归属 {count} 笔", { count: row.unassignedCount }) : ""].filter(Boolean).join(" · ")}
                                secondary={row.gaps.slice(0, 2).map(code => explainGap(code, t)).join(sep) || undefined}
                              />
                            )}
                          </div>
                        );
                      },
                    },
                    { title: t("钻取与联查"), render: (_, row) => renderDrillButtons(row) },
                  ]}
                />
              </ListSection>
            </RecordDetailStack>
          )}
        </QueryState>
      )}
    </RecordDetailStack>
  );
}
