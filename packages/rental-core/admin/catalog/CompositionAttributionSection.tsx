/**
 * 固定组合逐笔经营与资金归属核对组件（REX-ALC-01 / 03 / 06）。
 * 从任意原订单、工单、收付款、折旧或处置记录逐笔核对原金额如何划分为组合已归属、可证明待归属与其他/独立经营，
 * 绝不补差造平，不与组合汇总重复相加，筛选条件持久化在 URL 中以便跨页返回恢复。
 */
import { useMemo } from "react";
import { useSearchParams } from "react-router-dom";
import { corePageKey, resolveCorePageLocation, type CorePageLocation } from "@rental-os/core-contracts";
import { useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import {
  Alert,
  Button,
  DataTableStatus,
  DataTableText,
  ListFilterBar,
  ListFilterItem,
  ListSection,
  RecordDetailStack,
  RecordFacts,
  Select,
  Table,
  type DataTableStatusTone,
} from "@rental-os/platform-admin/ui";
import {
  ASSET_PERIOD_METRICS,
  COMPOSITION_ATTRIBUTION_VERDICTS,
  COMPOSITION_CASH_TIMING_RELATIONS,
  type AssetPeriodMetric,
  type CompositionAccountingView,
  type CompositionAttributionRow,
  type CompositionAttributionVerdict,
  type CompositionCashTimingRelation,
  type CompositionTaxBasis,
} from "@rental-os/rental-core";
import { OrderMoney } from "../orders/OrderDetailSummary";
import { rentalOrderLocation } from "../orders/pages";
import { rentalWorkOrderLocation } from "../work-orders/pages";
import { accountingGap, accountingMetrics } from "./asset-accounting-messages";
import type { CompositionEventsFilterPreset } from "./CompositionEventsSection";
import { assetPeriodLocation, RENTAL_CATALOG_PAGES, rentalAssetLocation } from "./pages";

const VERDICT_META: Record<CompositionAttributionVerdict, { label: string; tone: DataTableStatusTone }> = {
  attributed: { label: "已归属组合", tone: "success" },
  unassigned: { label: "待归属核对", tone: "warning" },
  outside: { label: "其他期间或独立经营", tone: "neutral" },
};

const TIMING_LABELS: Record<CompositionCashTimingRelation, string> = {
  during_membership: "入组期间实收付",
  pre_membership_prepayment: "入组前预收/预付（服务在入组期）",
  between_memberships: "两次入组间隙实收付",
  post_exit_collection: "离组或关闭后收退/补付",
};

const SOURCE_LABELS: Record<CompositionAttributionRow["sourceType"], string> = {
  order: "原订单",
  receipt: "采购/接收单",
  work_order: "维修养护工单",
  transport: "运输成本",
  depreciation: "折旧政策",
  disposal: "资产退出与处置",
  partner: "合作结算",
};

const TAX_LABELS: Record<CompositionTaxBasis, string> = {
  tax_included: "含税",
  tax_excluded: "未税",
  exempt: "免税",
  unspecified: "未指定",
};

const REASON_LABELS: Record<string, string> = {
  outside_interval: "所选月份在成员有效期外",
  outside_pre_composition: "发生于固定组合成立前的独立经营",
  outside_between_stints: "发生于成员离组后至再次入组前的独立经营",
  outside_post_exit_or_close: "发生于成员离组或固定组合关闭后的独立经营",
  partial_quantity: "仅部分数量入组，整笔金额待归属",
  source_changed: "成员来源已变化",
  source_conflict: "成员原件存在重复",
  currency_missing: "原成员经营币种待核",
  membership_unverified: "截至该版本尚未登记成员",
  service_interval_unverified: "原服务期间待核",
  crosses_revision: "原服务期间跨越成员版本",
  partial_order_line_overlap: "原订单费用行仅部分月份/份额落入组合，关联资金未整体纳入",
  partial_cost_voucher_overlap: "同一成本凭证跨组合边界，关联经营实付待核",
  cash_reversal_unlinked: "核销冲回缺少原收款组合归属依据",
  capital_unattributed_pre_composition: "资本化投入早于固定组合成立，缺少正式组合投入归属依据",
  capital_partial_quantity_unattributed: "发生于部分数量入组期间的资本化投入，不拆算归属组合",
  disposal_partial_quantity_unattributed: "发生于部分数量入组期间的处置回款，不拆算归属组合",
  outside_membership_interval: "发生于组合成立前、离组后或组合关闭后的独立经营",
  disposal_receivable_not_cash: "处置应收不计入已回收现金",
};

function explainReason(reason: string | null, t: (key: string) => string): string {
  if (!reason) return "—";
  if (Object.hasOwn(REASON_LABELS, reason)) return t(REASON_LABELS[reason]);
  return t(accountingGap(reason));
}

function moneyCell(amount: number | null, currency: string | null) {
  if (amount == null || !currency) return "—";
  return <OrderMoney value={amount} currency={currency} />;
}

export function CompositionAttributionSection({
  view,
  compact,
  check,
  onInspectMember,
  onJumpToEvents,
}: {
  view: CompositionAccountingView;
  compact: boolean;
  check(): void;
  onInspectMember(memberKey: string): void;
  onJumpToEvents(preset: CompositionEventsFilterPreset): void;
}) {
  const { t, locale } = useLocale();
  const host = useCorePageHost();
  const [params, setParams] = useSearchParams();
  const clock = new Intl.DateTimeFormat(locale, { timeZone: view.timeZone, dateStyle: "medium", timeStyle: "short" });
  const at = (iso: string | null) => (iso && Number.isFinite(Date.parse(iso)) ? clock.format(new Date(iso)) : "—");

  const memberFilter = params.get("attrMember") || undefined;
  const verdictRaw = params.get("attrVerdict");
  const verdictFilter = COMPOSITION_ATTRIBUTION_VERDICTS.find(v => v === verdictRaw);
  const metricRaw = params.get("attrMetric");
  const metricFilter = ASSET_PERIOD_METRICS.find(m => m === metricRaw);
  const monthFilter = params.get("attrMonth") || undefined;
  const timingRaw = params.get("attrTiming");
  const timingFilter = COMPOSITION_CASH_TIMING_RELATIONS.find(r => r === timingRaw);
  const currentPage = Math.max(1, Number(params.get("attrPage") ?? "1") || 1);

  const setFilter = (key: string, value: string | undefined) => {
    check();
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    next.delete("attrPage");
    setParams(next, { replace: true });
  };

  const setPage = (page: number) => {
    check();
    const next = new URLSearchParams(params);
    if (page > 1) next.set("attrPage", String(page));
    else next.delete("attrPage");
    setParams(next, { replace: true });
  };

  const resetFilters = () => {
    check();
    const next = new URLSearchParams(params);
    for (const k of ["attrMember", "attrVerdict", "attrMetric", "attrMonth", "attrTiming", "attrPage"]) next.delete(k);
    setParams(next, { replace: true });
  };

  const memberOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of view.members) map.set(`${m.source.kind}:${m.source.id}`, m.source.label);
    for (const row of view.attributions) {
      const k = `${row.memberKind}:${row.memberId}`;
      if (!map.has(k)) map.set(k, row.memberLabel);
    }
    return [...map.entries()].map(([value, label]) => ({ value, label }));
  }, [view.attributions, view.members]);

  const monthOptions = useMemo(
    () => [...new Set(view.attributions.map(r => r.month))].sort((a, b) => b.localeCompare(a)).map(m => ({ value: m, label: m })),
    [view.attributions],
  );

  const filtered = useMemo(
    () =>
      view.attributions.filter(row => {
        if (memberFilter && `${row.memberKind}:${row.memberId}` !== memberFilter) return false;
        if (verdictFilter && row.verdict !== verdictFilter) return false;
        if (metricFilter && row.metric !== metricFilter) return false;
        if (monthFilter && row.month !== monthFilter && row.recordedMonth !== monthFilter) return false;
        if (timingFilter && row.cashTimingRelation !== timingFilter) return false;
        return true;
      }),
    [view.attributions, memberFilter, verdictFilter, metricFilter, monthFilter, timingFilter],
  );

  const verdictCounts = useMemo(() => {
    let attributed = 0, unassigned = 0, outside = 0;
    for (const row of filtered) {
      if (row.verdict === "attributed") attributed += 1;
      else if (row.verdict === "unassigned") unassigned += 1;
      else outside += 1;
    }
    return { attributed, unassigned, outside };
  }, [filtered]);

  const canOpen = (location: CorePageLocation) => {
    const page = host.pages.get(corePageKey(location.coreId, location.pageId));
    return Boolean(page && host.canAccess(location.coreId, page.definition.permissions));
  };
  const navigateTo = (location: CorePageLocation, search?: Record<string, string>) => {
    check();
    if (!canOpen(location)) return;
    const base = resolveCorePageLocation(host.pages, location);
    const qs = search && Object.keys(search).length ? "?" + new URLSearchParams(search) : "";
    host.navigate(base + qs);
  };

  const renderActions = (row: CompositionAttributionRow) => {
    const buttons: Array<{ key: string; label: string; onClick: () => void }> = [];
    if (row.orderId) {
      const loc = rentalOrderLocation(row.orderId);
      if (canOpen(loc)) buttons.push({ key: "order", label: t("查看原订单"), onClick: () => navigateTo(loc) });
    } else if (row.sourceType === "work_order") {
      const loc = rentalWorkOrderLocation(row.sourceId);
      if (canOpen(loc)) buttons.push({ key: "wo", label: t("查看工单"), onClick: () => navigateTo(loc) });
    } else if (row.sourceType === "partner") {
      const loc: CorePageLocation = { coreId: "rental", pageId: "partner-agreement", params: { agreementId: row.sourceId } };
      if (canOpen(loc)) buttons.push({ key: "partner", label: t("查看合作协议"), onClick: () => navigateTo(loc,
        row.metric === "expensePaid" ? { tab: "payments" } : { tab: "bills", month: row.month }) });
    } else if (row.sourceType === "disposal") {
      const loc: CorePageLocation = { coreId: "rental", pageId: RENTAL_CATALOG_PAGES.exitDetail.id, params: { exitId: row.sourceId } };
      if (canOpen(loc)) buttons.push({ key: "exit", label: t("查看处置单"), onClick: () => navigateTo(loc) });
    }
    const targetLoc: CorePageLocation =
      row.memberKind === "asset"
        ? rentalAssetLocation(row.memberId)
        : { coreId: "rental", pageId: RENTAL_CATALOG_PAGES.operatingLotDetail.id, params: { lotId: row.memberId } };
    if (canOpen(targetLoc)) {
      buttons.push({ key: "member", label: t(row.memberKind === "lot" ? "批次" : "单件"), onClick: () => navigateTo(targetLoc) });
    }
    const periodLoc = assetPeriodLocation(row.memberKind, row.memberId);
    if (canOpen(periodLoc)) {
      buttons.push({
        key: "period",
        label: t("原期间"),
        onClick: () => navigateTo(periodLoc, { month: row.month, tab: view.basis === "current" ? "preview" : view.basis }),
      });
    }
    buttons.push({
      key: "drill",
      label: t("当期明细"),
      onClick: () => onInspectMember(`${row.memberKind}:${row.memberId}`),
    });
    buttons.push({
      key: "events",
      label: t("经营事件"),
      onClick: () => onJumpToEvents({ memberKey: `${row.memberKind}:${row.memberId}`, month: row.month }),
    });
    return (
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        {buttons.map(btn => (
          <Button key={btn.key} size="small" onClick={btn.onClick}>
            {btn.label}
          </Button>
        ))}
      </div>
    );
  };

  const hasFilter = Boolean(memberFilter || verdictFilter || metricFilter || monthFilter || timingFilter);

  return (
    <RecordDetailStack>
      <Alert
        type="info"
        showIcon
        title={t("固定组合逐笔归属核对（仅追溯与核对，不补差造平）")}
        description={t("每笔记录沿原已确认份额列示原金额、组合已归属金额、可证明待归属金额及属于其他期间或独立经营的金额。跨月部分重叠订单行、跨组合边界成本单与未关联冲回均保留待归属，绝不按天数或件数重分。")}
      />

      <RecordFacts
        items={[
          { key: "total", label: t("筛选后核对笔数"), value: `${filtered.length} / ${view.attributions.length}` },
          { key: "attr", label: t("已归属组合"), value: verdictCounts.attributed },
          { key: "unassigned", label: t("待归属核对"), value: verdictCounts.unassigned },
          { key: "outside", label: t("其他期间或独立经营"), value: verdictCounts.outside },
        ]}
      />

      <ListFilterBar>
        <ListFilterItem label={t("成员")}>
          <Select
            allowClear
            placeholder={t("全部成员")}
            aria-label={t("成员")}
            value={memberFilter}
            options={memberOptions}
            onChange={v => setFilter("attrMember", v)}
          />
        </ListFilterItem>
        <ListFilterItem label={t("归属判定")}>
          <Select
            allowClear
            placeholder={t("全部判定")}
            aria-label={t("归属判定")}
            value={verdictFilter}
            options={COMPOSITION_ATTRIBUTION_VERDICTS.map(v => ({ value: v, label: t(VERDICT_META[v].label) }))}
            onChange={v => setFilter("attrVerdict", v)}
          />
        </ListFilterItem>
        <ListFilterItem label={t("核算项")}>
          <Select
            allowClear
            placeholder={t("全部核算项")}
            aria-label={t("核算项")}
            value={metricFilter}
            options={ASSET_PERIOD_METRICS.map(m => ({ value: m, label: t(accountingMetrics[m as AssetPeriodMetric]) }))}
            onChange={v => setFilter("attrMetric", v)}
          />
        </ListFilterItem>
        <ListFilterItem label={t("月份")}>
          <Select
            allowClear
            placeholder={t("全部月份")}
            aria-label={t("月份")}
            value={monthFilter}
            options={monthOptions}
            onChange={v => setFilter("attrMonth", v)}
          />
        </ListFilterItem>
        <ListFilterItem label={t("资金发生时序")}>
          <Select
            allowClear
            placeholder={t("全部时序")}
            aria-label={t("资金发生时序")}
            value={timingFilter}
            options={COMPOSITION_CASH_TIMING_RELATIONS.map(r => ({ value: r, label: t(TIMING_LABELS[r]) }))}
            onChange={v => setFilter("attrTiming", v)}
          />
        </ListFilterItem>
        {hasFilter && (
          <ListFilterItem kind="action">
            <Button onClick={resetFilters}>{t("清除筛选")}</Button>
          </ListFilterItem>
        )}
      </ListFilterBar>

      <ListSection title={t("逐笔归属核对明细 ({shown} / {total})", { shown: filtered.length, total: view.attributions.length })}>
        {!filtered.length ? (
          <Alert type="info" showIcon title={t("当前筛选条件下暂无逐笔核对记录")} />
        ) : (
          <Table<CompositionAttributionRow>
            rowKey="id"
            dataSource={filtered}
            pagination={{
              current: currentPage,
              defaultPageSize: 20,
              pageSizeOptions: [20, 50, 100],
              showSizeChanger: true,
              onChange: setPage,
            }}
            scroll={{ x: "max-content" }}
            compactRow={
              compact
                ? row => (
                    <RecordFacts
                      items={[
                        {
                          key: "verdict",
                          label: t("归属判定与核算项"),
                          value: (
                            <span style={{ display: "inline-flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                              <DataTableStatus tone={VERDICT_META[row.verdict].tone}>{t(VERDICT_META[row.verdict].label)}</DataTableStatus>
                              <DataTableStatus tone="neutral">{t(accountingMetrics[row.metric])}</DataTableStatus>
                              {row.orderHasOtherTargets && <DataTableStatus tone="info">{t("同单含非组合成员")}</DataTableStatus>}
                            </span>
                          ),
                          wide: true,
                        },
                        {
                          key: "member",
                          label: t("成员与真实发生版本"),
                          value: [
                            row.memberLabel,
                            row.compositionRevision ? `${t("发生版本")} r${row.compositionRevision}` : null,
                            row.coveredRevisions.length > 1 ? `${t("跨连续改名版")} r${row.coveredRevisions.join("→r")}` : null,
                            row.memberPeriodVersion != null ? `${t("期间版")} v${row.memberPeriodVersion}` : null,
                          ].filter(Boolean).join(" · "),
                          wide: true,
                        },
                        {
                          key: "source",
                          label: t("原始凭证"),
                          value: [
                            `${t(SOURCE_LABELS[row.sourceType])} · ${row.sourceId} · r${row.sourceRevision}`,
                            row.orderLineKey ? `${t("费用行")} ${row.orderLineKey}` : null,
                            row.cashEventId ? `${t("资金事件")} ${row.cashEventId}` : null,
                            row.allocationId ? `${t("核销")} ${row.allocationId}` : null,
                            row.reversalId ? `${t("冲回")} ${row.reversalId}` : null,
                          ].filter(Boolean).join(" · "),
                          wide: true,
                        },
                        { key: "orig", label: t("原确认份额"), value: moneyCell(row.originalAmount, row.currency) },
                        { key: "attr", label: t("组合已归属"), value: moneyCell(row.attributedAmount, row.currency) },
                        { key: "un", label: t("可证明待归属"), value: moneyCell(row.unassignedAmount, row.currency) },
                        { key: "out", label: t("其他/独立经营"), value: moneyCell(row.outsideAmount, row.currency) },
                        { key: "tax", label: t("税口径"), value: t(TAX_LABELS[row.taxBasis]) },
                        {
                          key: "service",
                          label: t("原服务区间"),
                          value: row.serviceStartAt && row.serviceEndAt ? `${at(row.serviceStartAt)} — ${at(row.serviceEndAt)}` : "—",
                        },
                        { key: "occ", label: t("发生 / 登记"), value: `${row.month} (${at(row.occurredAt)}) / ${row.recordedMonth} (${at(row.recordedAt)})`, wide: true },
                        ...(row.cashTimingRelation ? [{ key: "timing", label: t("资金时序"), value: t(TIMING_LABELS[row.cashTimingRelation]) }] : []),
                        { key: "reason", label: t("归属说明"), value: explainReason(row.reason, t), wide: true },
                        { key: "actions", label: t("原件追溯"), value: renderActions(row), wide: true },
                      ]}
                    />
                  )
                : undefined
            }
            columns={[
              {
                title: t("归属判定与时序"),
                render: (_, row) => (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <DataTableStatus tone={VERDICT_META[row.verdict].tone}>{t(VERDICT_META[row.verdict].label)}</DataTableStatus>
                    {row.cashTimingRelation && <DataTableStatus tone="info">{t(TIMING_LABELS[row.cashTimingRelation])}</DataTableStatus>}
                    {row.orderHasOtherTargets && <DataTableStatus tone="neutral">{t("同单含非组合成员")}</DataTableStatus>}
                  </div>
                ),
              },
              {
                title: t("核算项与凭证"),
                render: (_, row) => (
                  <DataTableText
                    primary={`${t(accountingMetrics[row.metric])} · ${t(TAX_LABELS[row.taxBasis])}`}
                    secondary={[
                      `${t(SOURCE_LABELS[row.sourceType])} ${row.sourceId} (r${row.sourceRevision})`,
                      row.orderLineKey ? `${t("行")} ${row.orderLineKey}` : null,
                      row.cashEventId ? `${t("资金")} ${row.cashEventId}` : null,
                      row.reversalId ? `${t("冲回")} ${row.reversalId}` : null,
                    ].filter(Boolean).join(" · ")}
                  />
                ),
              },
              {
                title: t("成员与真实发生版本"),
                render: (_, row) => (
                  <DataTableText
                    primary={row.memberLabel}
                    secondary={[
                      t(row.memberKind === "lot" ? "经营批次" : "单件资产"),
                      row.compositionRevision ? `${t("发生")} r${row.compositionRevision}` : null,
                      row.coveredRevisions.length > 1 ? `(${t("连续")} r${row.coveredRevisions.join("→r")})` : null,
                      row.memberPeriodVersion != null ? `${t("期间")} v${row.memberPeriodVersion}` : null,
                    ].filter(Boolean).join(" · ")}
                  />
                ),
              },
              {
                title: t("原份额 / 归属 / 待核 / 独立"),
                render: (_, row) => (
                  <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                    <span>{t("原份额")}：{moneyCell(row.originalAmount, row.currency)}</span>
                    {row.attributedAmount != null && <span>{t("已归属")}：{moneyCell(row.attributedAmount, row.currency)}</span>}
                    {row.unassignedAmount != null && <span>{t("待归属")}：{moneyCell(row.unassignedAmount, row.currency)}</span>}
                    {row.outsideAmount != null && <span>{t("独立/其他")}：{moneyCell(row.outsideAmount, row.currency)}</span>}
                  </div>
                ),
              },
              {
                title: t("服务期与发生/登记时间"),
                render: (_, row) => (
                  <DataTableText
                    primary={`${row.month} · ${at(row.occurredAt)}`}
                    secondary={[
                      `${t("登记")} ${row.recordedMonth} · ${at(row.recordedAt)}`,
                      row.serviceStartAt && row.serviceEndAt ? `${t("服务")} ${at(row.serviceStartAt)}–${at(row.serviceEndAt)}` : null,
                    ].filter(Boolean).join(" · ")}
                  />
                ),
              },
              {
                title: t("归属依据与原因"),
                render: (_, row) => explainReason(row.reason, t),
              },
              {
                title: t("追溯"),
                render: (_, row) => renderActions(row),
              },
            ]}
          />
        )}
      </ListSection>
    </RecordDetailStack>
  );
}
