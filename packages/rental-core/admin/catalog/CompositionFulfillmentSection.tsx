/**
 * 固定组合实际履约、半开共同持有区间、去重领取统计与成员独立出租分析组件（REX-ALC-01 / 04 / 06）。
 * - 严格按真实半开区间事件扫描区分同批足量共同持有、多次领取后形成足量共同持有、累计覆盖但从未共同持有与仅资金变化历史单；
 * - 归还后退款、核减、冲回与补登费用单独列示为“仅资金变化历史单”，绝不重复计入出租或领取次数；
 * - 待归属金额按指标、币种、税口径与原因分列展示，绝不把租金与实收混加；缺币种严格显示待核，绝不回退默认币种；
 * - 独租与同单共享租金严格区分已确认总额、已归属组合金额与待归属金额。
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
  COMPOSITION_FULFILLMENT_CLASSIFICATIONS,
  type CompositionAccountingView,
  type CompositionFinancialCoverageStatus,
  type CompositionFulfillmentClassification,
  type CompositionFulfillmentCoverageScope,
  type CompositionFulfillmentMemberSummary,
  type CompositionFulfillmentOrder,
  type CompositionHoldingEvidenceStatus,
  type CompositionMemberHandoverStatus,
  type CompositionOrderAttributionCoverage,
  type CompositionOrderMonthEventType,
  type CompositionSplitKitCategory,
  type CompositionSplitKitContributionGroup,
  type CompositionTaxBasis,
  type CompositionWholeKitProofStatus,
} from "@rental-os/rental-core";
import { OrderMoney } from "../orders/OrderDetailSummary";
import { rentalOrderLocation } from "../orders/pages";
import { accountingGap, accountingMetrics } from "./asset-accounting-messages";
import {
  buildWaitlistInsightUrl,
  buildWaitlistListUrl,
  canOpenWaitlistInsight,
  canOpenWaitlistList,
  canOpenWaitlistStatistics,
} from "./composition-navigation";
import type { CompositionBatchUtilizationResult } from "./CompositionUtilizationSection";
import { assetPeriodLocation, RENTAL_CATALOG_PAGES, rentalAssetLocation } from "./pages";
import { useUtilizationDuration } from "./UtilizationPanel";

const CLASS_META: Record<CompositionFulfillmentClassification, { label: string; tone: DataTableStatusTone }> = {
  explicit_whole_kit_handover: { label: "已证整套实物交付", tone: "success" },
  same_pickup_batch_co_held_sufficient_qty: { label: "同批足量共同持有（待核组合身份）", tone: "info" },
  multi_pickup_co_held_sufficient_qty: { label: "多次领取后形成足量共同持有", tone: "info" },
  cumulative_all_members_never_co_held: { label: "累计覆盖全员但从未同时足量持有", tone: "warning" },
  all_members_same_order_insufficient_qty: { label: "同单含全员但交付数量不足", tone: "warning" },
  all_members_same_order_unverified_as_kit: { label: "同单含全员（缺少交接凭据）", tone: "warning" },
  partial_members_same_order: { label: "同单部分成员履约", tone: "warning" },
  solo_member_rental: { label: "成员独立出租", tone: "neutral" },
  cash_or_adjustment_only_historical: { label: "仅资金/核减变化历史单（不计出租次数）", tone: "neutral" },
  incomplete_evidence: { label: "履约依据不完整", tone: "error" },
};

const MONTH_EVENT_META: Record<CompositionOrderMonthEventType, { label: string; tone: DataTableStatusTone }> = {
  new_pickup: { label: "本月新领", tone: "success" },
  carryover_active: { label: "上期在租延续", tone: "info" },
  returned: { label: "本期归还", tone: "neutral" },
  partial_return: { label: "部分归还", tone: "info" },
  exchanged: { label: "租期换货", tone: "info" },
  first_co_held: { label: "本月首次形成足量共持", tone: "success" },
  cash_or_adjustment_only: { label: "仅资金/核减变化", tone: "neutral" },
  evidence_incomplete: { label: "证据待核", tone: "error" },
};

const PROOF_STATUS_META: Record<CompositionWholeKitProofStatus, { label: string; tone: DataTableStatusTone }> = {
  proven_zero_no_matching_orders: { label: "已核实为 0 次", tone: "success" },
  composition_identity_not_recorded: { label: "履约原件未登记组合身份（次数待核）", tone: "info" },
  handover_evidence_incomplete: { label: "交接凭据存在缺口（次数待核）", tone: "warning" },
  handover_access_restricted: { label: "缺少原订单/资产交接读权", tone: "neutral" },
  handover_read_limit_exceeded: { label: "超出单次批量读取上限", tone: "warning" },
  future_window: { label: "尚未进入可观察时段", tone: "neutral" },
};

const HANDOVER_STATUS_META: Record<CompositionMemberHandoverStatus, { label: string; tone: DataTableStatusTone }> = {
  verified_sufficient: { label: "实领足量", tone: "success" },
  verified_insufficient_qty: { label: "实领不足", tone: "warning" },
  unverified_missing: { label: "缺领取凭据", tone: "neutral" },
  conflict: { label: "交接冲突", tone: "error" },
};

const ATTR_COVERAGE_META: Record<CompositionOrderAttributionCoverage, { label: string; tone: DataTableStatusTone }> = {
  all_lines_attributed: { label: "全部原行已归属", tone: "success" },
  partially_attributed: { label: "部分原行已归属", tone: "warning" },
  unassigned: { label: "待归属核对", tone: "warning" },
  outside: { label: "非本组合归属", tone: "neutral" },
};

const TAX_LABELS: Record<CompositionTaxBasis, string> = {
  tax_included: "含税",
  tax_excluded: "未税",
  exempt: "免税",
  unspecified: "未指定",
};

const COVERAGE_SCOPE_META: Record<CompositionFulfillmentCoverageScope, { label: string; tone: DataTableStatusTone }> = {
  full_order_covered: { label: "全单历史已覆盖", tone: "success" },
  version_window_covered: { label: "当前版本历史已覆盖", tone: "info" },
  month_window_only: { label: "仅当月交接窗口", tone: "warning" },
  handover_unavailable: { label: "交接凭据不可用", tone: "neutral" },
};

const SPLIT_KIT_CATEGORY_META: Record<CompositionSplitKitCategory, { label: string; tone: DataTableStatusTone }> = {
  verified_solo_member_rental: { label: "成员独立出租", tone: "neutral" },
  partial_members_same_order: { label: "部分成员同单出租", tone: "warning" },
  all_members_full_qty_co_held: { label: "全员同单且足量共同持有", tone: "info" },
  all_members_cumulative_never_co_held: { label: "全员累计出现但从未共同持有", tone: "warning" },
  mixed_order_with_non_composition_items: { label: "同单含非本组合设备（跨维度）", tone: "info" },
  incomplete_or_unassigned: { label: "证据不足或待核订单", tone: "error" },
};

const HOLDING_EVIDENCE_META: Record<CompositionHoldingEvidenceStatus, { label: string; tone: DataTableStatusTone }> = {
  verified: { label: "持有时长已核", tone: "success" },
  partial: { label: "持有部分覆盖", tone: "warning" },
  missing: { label: "持有时长缺证", tone: "neutral" },
};

const FINANCIAL_COVERAGE_META: Record<CompositionFinancialCoverageStatus, { label: string; tone: DataTableStatusTone }> = {
  complete: { label: "财务完整", tone: "success" },
  partial: { label: "财务部分覆盖", tone: "warning" },
  missing: { label: "财务缺证", tone: "neutral" },
};

const EVIDENCE_NOTE_LABELS: Record<string, string> = {
  same_pickup_batch_not_kit_identity: "同批足量共同持有且持续时长大于零，但原件未登记固定组合身份",
  multi_pickup_co_held_not_kit_identity: "经多次领取后形成足量共同持有，不自动等同明确组合身份整套交付",
  cumulative_delivery_without_concurrent_co_holding: "累计领取虽覆盖全部成员，但各成员持有区间从未同时足量重合（持续时长为零）",
  delivered_quantity_below_kit_requirement: "同单虽含全部成员，但实际领取数量或剩余在册余量低于组合要求",
  registered_below_kit_requirement: "批次实际退出后剩余在册余量已低于本版组合要求数量，不能认定足量",
  handover_month_window_only_history_limited: "仅读取当月交接窗口，无法据此推断此前月份是否曾形成共同持有",
  partial_lot_share_unassigned: "批次仅部分数量入组，实物交接数量已保留，财务归属份额维持待核不猜分",
  has_late_recorded_handover: "存在跨月迟录的归还或交接记录，实际发生时间与登记时间不同",
  handover_recorded_after_frozen_snapshot: "存在晚于关期/调整冻结快照才登记的交接记录，实物按观察截止核对而金额保持原快照",
  pickup_after_composition_close: "领取发生于固定组合关闭之后，不计入组合出租次数",
  cash_or_adjustment_only_not_rental_count: "本月仅发生收款、退款、冲回或租金核减，不计入本月出租与领取次数",
  same_order_not_kit_proof: "同单含全部成员，但尚缺实物交接凭据",
  has_partial_return_split: "存在部分归还拆分（已按原领取编号去重计次）",
  has_staggered_member_return: "存在成员错峰或提前归还",
  has_physical_exchange: "租期内发生实物换货",
  crosses_composition_revision_between_pickup_and_return: "领取与归还跨越固定组合换版",
  composition_closed_during_order: "固定组合关闭后该订单继续履约、归还或退款",
  order_contains_other_assets: "同单包含非本组合资产",
  has_formal_rent_reduction: "含提前归还等正式租金核减",
  has_exchange_or_extension_adjustment: "含换货或续租经营调整",
  cash_timing_unknown: "原订单回款缺少逐笔时间依据，当月实收保持待核",
  rent_confirmation_missing: "存在已交接但尚未确认租金的分配片段",
  overlapping_rent: "存在出租数量超出当段在册余量的容量冲突",
};

function explainNote(code: string, t: (key: string) => string): string {
  if (Object.hasOwn(EVIDENCE_NOTE_LABELS, code)) return t(EVIDENCE_NOTE_LABELS[code]);
  return t(accountingGap(code));
}

function moneyCell(amount: number | null, currency: string | null, fallback = "—") {
  if (amount == null) return fallback;
  if (!currency) return `${amount}`;
  return <OrderMoney value={amount} currency={currency} />;
}

export function CompositionFulfillmentSection({
  view,
  utilization,
  compact,
  check,
  onInspectMember,
  onJumpToAttributions,
}: {
  view: CompositionAccountingView;
  utilization: CompositionBatchUtilizationResult;
  compact: boolean;
  check(): void;
  onInspectMember(memberKey: string): void;
  onJumpToAttributions(memberKey?: string): void;
}) {
  const { t, locale } = useLocale();
  const host = useCorePageHost();
  const duration = useUtilizationDuration();
  const [params, setParams] = useSearchParams();
  const sep = locale === "en-US" ? ", " : "、";
  const clock = new Intl.DateTimeFormat(locale, { timeZone: view.timeZone, dateStyle: "medium", timeStyle: "short" });
  const at = (iso: string | null) => (iso && Number.isFinite(Date.parse(iso)) ? clock.format(new Date(iso)) : "—");

  const classRaw = params.get("fulClass");
  const classFilter = COMPOSITION_FULFILLMENT_CLASSIFICATIONS.find(c => c === classRaw);
  const currentPage = Math.max(1, Number(params.get("fulPage") ?? "1") || 1);

  const setClassFilter = (value: CompositionFulfillmentClassification | undefined) => {
    check();
    const next = new URLSearchParams(params);
    if (value) next.set("fulClass", value);
    else next.delete("fulClass");
    next.delete("fulPage");
    setParams(next, { replace: true });
  };

  const setPage = (page: number) => {
    check();
    const next = new URLSearchParams(params);
    if (page > 1) next.set("fulPage", String(page));
    else next.delete("fulPage");
    setParams(next, { replace: true });
  };

  const { fulfillment } = view;
  const eff = utilization.efficiency;
  const allowWaitlistList = canOpenWaitlistList(host);
  const allowWaitlistStats = canOpenWaitlistStatistics(host);
  const allowWaitlistInsight = canOpenWaitlistInsight(host);
  const effectiveAsOf = utilization.raw?.window.asOf ?? view.observedAt;
  const rangeStart = eff?.startAt ?? view.startAt;
  const rangeEnd = eff?.endAt ?? new Date(Math.min(Date.parse(view.endAt), Date.parse(view.observedAt))).toISOString();

  const effByMember = useMemo(
    () => new Map((eff?.members ?? []).map(m => [`${m.kind}:${m.id}`, m])),
    [eff],
  );

  const filteredOrders = useMemo(
    () => (classFilter ? fulfillment.orders.filter(o => o.classification === classFilter) : fulfillment.orders),
    [fulfillment.orders, classFilter],
  );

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
  const openMemberWaitlist = (row: CompositionFulfillmentMemberSummary, mode: "list" | "insight") => {
    const mEff = effByMember.get(`${row.kind}:${row.id}`);
    const safeLocation = mEff?.provenHistoricalLocationId ?? undefined;
    const ambiguous = mEff ? mEff.historicalLocationAmbiguous : true;
    const url = mode === "list"
      ? buildWaitlistListUrl(host, {
          itemGroupId: row.itemGroupId,
          locationId: safeLocation,
          historicalLocationAmbiguous: ambiguous,
          from: rangeStart,
          before: rangeEnd,
        })
      : buildWaitlistInsightUrl(host, {
          itemGroupId: row.itemGroupId,
          locationId: safeLocation,
          historicalLocationAmbiguous: ambiguous,
          registeredFrom: rangeStart,
          registeredBefore: rangeEnd,
          asOf: effectiveAsOf,
          openInsight: allowWaitlistInsight,
        });
    if (!url) return;
    check();
    host.navigate(url);
  };

  return (
    <RecordDetailStack>
      <Alert
        type={fulfillment.wholeKitProofStatus === "proven_zero_no_matching_orders" ? "info" : "warning"}
        showIcon
        title={t("整套实物交付、半开共同持有与跨月去重说明")}
        description={`${t(fulfillment.wholeKitProofLimitation)} ${t(fulfillment.crossMonthDedupeNote)}`}
      />

      <ListSection title={t("实际履约、共同持有与去重订单统计")}>
        <RecordFacts
          items={[
            {
              key: "wholeKit",
              label: t("已证整套实物交付次数"),
              value: (
                <span style={{ display: "inline-flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                  <strong>{fulfillment.verifiedWholeKitCount != null ? fulfillment.verifiedWholeKitCount : t("未知 / 待核")}</strong>
                  <DataTableStatus tone={PROOF_STATUS_META[fulfillment.wholeKitProofStatus].tone}>
                    {t(PROOF_STATUS_META[fulfillment.wholeKitProofStatus].label)}
                  </DataTableStatus>
                </span>
              ),
              wide: true,
            },
            {
              key: "coverage",
              label: t("交接覆盖范围与观察截止"),
              value: (
                <span style={{ display: "inline-flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                  <DataTableStatus tone={COVERAGE_SCOPE_META[fulfillment.coverageScope].tone}>
                    {t(COVERAGE_SCOPE_META[fulfillment.coverageScope].label)}
                  </DataTableStatus>
                  <span>{`${t("截至")} ${at(fulfillment.observationCutoffAt)}`}</span>
                </span>
              ),
              wide: true,
            },
            { key: "distinctOrders", label: t("本期含出租活动去重原单数"), value: fulfillment.distinctRentalOrderCount },
            { key: "cashOnly", label: t("仅资金/核减变化历史单数（不计出租）"), value: fulfillment.cashOnlyHistoricalOrderCount },
            {
              key: "newPickup",
              label: t("本月新领单 / 去重领批号 / 分配来源"),
              value: `${fulfillment.newPickupOrderCount} / ${fulfillment.newPickupBatchCount} / ${fulfillment.newPickupAllocationCount}`,
            },
            {
              key: "qtyRollforward",
              label: t("件数勾稽（期初延续 / 本月新领 / 本月新还 / 期末在租）"),
              value: `${fulfillment.openingCarryoverQuantity ?? "—"} / ${fulfillment.newPickedUpQuantityInMonth ?? "—"} / ${fulfillment.newReturnedQuantityInMonth ?? "—"} / ${fulfillment.endingOpenQuantityAsOfCutoff ?? "—"}`,
              wide: true,
            },
            { key: "carryover", label: t("上期在租延续订单数"), value: fulfillment.carryoverActiveOrderCount },
            { key: "returned", label: t("本期归还 / 部分归还 / 换货单数"), value: `${fulfillment.returnedOrderCount} / ${fulfillment.partialReturnOrderCount} / ${fulfillment.exchangedOrderCount}` },
            { key: "firstCoHeld", label: t("本月首次形成足量共同持有单数"), value: fulfillment.firstCoHeldInMonthOrderCount },
            { key: "sameBatch", label: t("同批足量共同持有单数"), value: fulfillment.samePickupBatchCoHeldCount },
            { key: "multiBatch", label: t("多次领取后足量共同持有单数"), value: fulfillment.multiPickupCoHeldCount },
            { key: "neverCoHeld", label: t("累计覆盖全员但从未同时足量持有"), value: fulfillment.cumulativeAllMembersNeverCoHeldCount },
            { key: "insuffQty", label: t("同单全员但实领或余量不足"), value: fulfillment.allMembersInsufficientQtyCount },
            { key: "partialSame", label: t("同单部分成员 / 成员独立出租"), value: `${fulfillment.sameOrderPartialMembersCount} / ${fulfillment.soloMemberRentalCount}` },
            { key: "coHeldDur", label: t("本月足量共同持有总时长（仅计持续 > 0 区间）"), value: duration(fulfillment.coHeldDurationMillisInMonth) },
            { key: "incomplete", label: t("证据不完整单数 / 交接缺口条数"), value: `${fulfillment.incompleteEvidenceOrderCount} / ${fulfillment.handoverGapCount}` },
          ]}
        />
      </ListSection>

      <ListSection title={t("拆套独租与共同出租六类经营贡献")}>
        <RecordDetailStack>
          <Alert
            type="info"
            showIcon
            title={t("拆套与共同出租贡献口径说明")}
            description={t("仅归集本组合相关成员份额，原单全额绝不重复计入各成员；“同单含非本组合设备”为跨维度观察项，与上方主分类存在重叠，汇总时严禁直接跨类相加。")}
          />
          <Table<CompositionSplitKitContributionGroup>
            rowKey="category"
            dataSource={fulfillment.splitKitContribution}
            pagination={false}
            scroll={{ x: "max-content" }}
            compactRow={
              compact
                ? row => (
                    <RecordFacts
                      items={[
                        {
                          key: "cat",
                          label: t("经营分类"),
                          value: (
                            <span style={{ display: "inline-flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                              <DataTableStatus tone={SPLIT_KIT_CATEGORY_META[row.category].tone}>
                                {t(SPLIT_KIT_CATEGORY_META[row.category].label)}
                              </DataTableStatus>
                              {row.isCrossCutDimension && <DataTableStatus tone="info">{t("跨维度观察（不可相加）")}</DataTableStatus>}
                            </span>
                          ),
                          wide: true,
                        },
                        {
                          key: "cnt",
                          label: t("订单数 / 本月共持 / 任一成员持有（去空档） / 成员件时"),
                          value: `${row.orderCount} / ${duration(row.observedCoHeldMillis)} / ${row.observedAnyMemberHeldMillis != null ? duration(row.observedAnyMemberHeldMillis) : t("交接缺证")} / ${row.observedMemberQuantityHeldMillis != null ? duration(row.observedMemberQuantityHeldMillis) : t("交接缺证")}`,
                          wide: true,
                        },
                        {
                          key: "holdEv",
                          label: t("持有证据状态"),
                          value: (
                            <DataTableStatus tone={HOLDING_EVIDENCE_META[row.holdingEvidenceStatus].tone}>
                              {`${t(HOLDING_EVIDENCE_META[row.holdingEvidenceStatus].label)}（${row.verifiedHoldingOrderCount}/${row.partialHoldingOrderCount}/${row.missingHoldingOrderCount}）`}
                            </DataTableStatus>
                          ),
                        },
                        {
                          key: "money",
                          label: t("按币种与税口径金额"),
                          value: row.currencies.length
                            ? row.currencies
                                .map(
                                  c =>
                                    `${c.currency ?? t("币种待核")}·${t(TAX_LABELS[c.taxBasis])}（${t(FINANCIAL_COVERAGE_META[c.financialCoverageStatus].label)}）：${t("确认")} ${c.confirmedRent ?? "—"} / ${t("已归属")} ${c.attributedRent ?? "—"} / ${c.missingCashCount > 0 ? `${t("净实收待核")}（${t("已核子集")} ${c.verifiedPartialNetCash ?? "—"}）` : `${t("净实收")} ${c.netCash ?? "—"}`}`,
                                )
                                .join("；")
                            : "—",
                          wide: true,
                        },
                        { key: "note", label: t("口径说明"), value: t(row.attributionNote), wide: true },
                      ]}
                    />
                  )
                : undefined
            }
            columns={[
              {
                title: t("经营分类"),
                render: (_, row) => (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <DataTableStatus tone={SPLIT_KIT_CATEGORY_META[row.category].tone}>
                      {t(SPLIT_KIT_CATEGORY_META[row.category].label)}
                    </DataTableStatus>
                    {row.isCrossCutDimension && <DataTableStatus tone="info">{t("跨维度观察（不可相加）")}</DataTableStatus>}
                  </div>
                ),
              },
              { title: t("可证订单数"), dataIndex: "orderCount" },
              {
                title: t("本月共持 / 任一成员持有（去空档） / 成员件时"),
                render: (_, row) => (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <DataTableStatus tone={HOLDING_EVIDENCE_META[row.holdingEvidenceStatus].tone}>
                      {t(HOLDING_EVIDENCE_META[row.holdingEvidenceStatus].label)}
                    </DataTableStatus>
                    <span>{`${t("足量共持")}：${duration(row.observedCoHeldMillis)}`}</span>
                    <span>{`${t("订单持有并集")}：${row.observedAnyMemberHeldMillis != null ? duration(row.observedAnyMemberHeldMillis) : t("交接缺证")}`}</span>
                    <span>{`${t("成员件时")}：${row.observedMemberQuantityHeldMillis != null ? duration(row.observedMemberQuantityHeldMillis) : t("交接缺证")}`}</span>
                  </div>
                ),
              },
              {
                title: t("确认租金 / 已归属租金 / 净实收（按原凭证币种与税口径）"),
                render: (_, row) =>
                  row.currencies.length ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      {row.currencies.map(c => (
                        <div key={`${c.currency ?? ""}:${c.taxBasis}`} style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                          <span style={{ display: "inline-flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                            <strong>{`${c.currency ?? t("币种待核")}·${t(TAX_LABELS[c.taxBasis])}`}</strong>
                            <DataTableStatus tone={FINANCIAL_COVERAGE_META[c.financialCoverageStatus].tone}>
                              {t(FINANCIAL_COVERAGE_META[c.financialCoverageStatus].label)}
                            </DataTableStatus>
                          </span>
                          <span>
                            {t("确认")} {moneyCell(c.confirmedRent, c.currency)} · {t("已归属")} {moneyCell(c.attributedRent, c.currency)} ·{" "}
                            {c.missingCashCount > 0 ? (
                              <>
                                {t("净实收待核")}（{t("已核子集")} {moneyCell(c.verifiedPartialNetCash, c.currency)}，{c.cashKnownCount}/{c.memberShareCount}）
                              </>
                            ) : (
                              <>
                                {t("净实收")} {moneyCell(c.netCash, c.currency)}
                              </>
                            )}
                          </span>
                          {c.unassignedByMetric.length > 0 && (
                            <span>
                              {t("待核")}：
                              {c.unassignedByMetric
                                .map(u => `${t(accountingMetrics[u.metric])} ${u.amount ?? "—"} ${u.currency ?? t("币种待核")}`)
                                .join(sep)}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : (
                    "—"
                  ),
              },
              { title: t("口径说明"), render: (_, row) => t(row.attributionNote) },
            ]}
          />
        </RecordDetailStack>
      </ListSection>

      <ListSection title={t("分成员随套履约、独立出租与归属租金对照")}>
        <Table<CompositionFulfillmentMemberSummary>
          rowKey={row => `${row.kind}:${row.id}`}
          dataSource={fulfillment.memberBreakdown}
          pagination={false}
          scroll={{ x: "max-content" }}
          compactRow={
            compact
              ? row => (
                  <RecordFacts
                    items={[
                      {
                        key: "member",
                        label: t("成员"),
                        value: `${t(row.kind === "lot" ? "经营批次" : "单件资产")} · ${row.label}（${t("要求数量")} ${row.requiredQuantity}）`,
                        wide: true,
                      },
                      {
                        key: "coHeld",
                        label: t("同批共持 / 多次共持 / 累计未共持"),
                        value: `${row.samePickupBatchCoHeldCount} / ${row.multiPickupCoHeldCount} / ${row.cumulativeNeverCoHeldCount}`,
                      },
                      { key: "partial", label: t("同单部分成员 / 独立出租（含实领）"), value: `${row.sameOrderPartialMembersCount} / ${row.soloRentalCount}（${row.verifiedPhysicalSoloCount}）` },
                      {
                        key: "soloRent",
                        label: t("当月独租租金（确认 / 已归属 / 待核）"),
                        value: `${row.soloConfirmedRent ?? "—"} / ${row.soloAttributedRent ?? "—"} / ${row.soloUnassignedRent ?? "—"} ${row.currency ?? t("币种待核")}`,
                        wide: true,
                      },
                      {
                        key: "sharedRent",
                        label: t("当月同单多成员租金（确认 / 已归属 / 待核，非整套收入）"),
                        value: `${row.sharedConfirmedRent ?? "—"} / ${row.sharedAttributedRent ?? "—"} / ${row.sharedUnassignedRent ?? "—"} ${row.currency ?? t("币种待核")}`,
                        wide: true,
                      },
                      { key: "winRent", label: t("组合期累计归属租金"), value: moneyCell(row.windowAttributedRent, row.currency) },
                      ...(row.gaps.length
                        ? [{ key: "gaps", label: t("待核缺口"), value: row.gaps.map(g => explainNote(g, t)).join(sep), wide: true }]
                        : []),
                    ]}
                  />
                )
              : undefined
          }
          columns={[
            {
              title: t("成员与要求数量"),
              render: (_, row) => (
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  <DataTableText
                    primary={row.label}
                    secondary={`${t(row.kind === "lot" ? "经营批次" : "单件资产")} · ${t("版本要求")} ${row.requiredQuantity}`}
                  />
                  <DataTableStatus tone={row.handoverCoverage === "complete" ? "success" : row.handoverCoverage === "partial" ? "warning" : "neutral"}>
                    {t(row.handoverCoverage === "complete" ? "交接证据完整" : row.handoverCoverage === "partial" ? "交接部分覆盖" : "交接凭据缺失")}
                  </DataTableStatus>
                </div>
              ),
            },
            {
              title: t("全员同单（同批共持 / 多次共持 / 累计未共持）"),
              render: (_, row) => `${row.samePickupBatchCoHeldCount} / ${row.multiPickupCoHeldCount} / ${row.cumulativeNeverCoHeldCount}`,
            },
            { title: t("同单部分成员"), dataIndex: "sameOrderPartialMembersCount" },
            {
              title: t("独立出租（含实领凭据）"),
              render: (_, row) => `${row.soloRentalCount}（${row.verifiedPhysicalSoloCount}）`,
            },
            {
              title: t("当月独租租金（确认 / 已归属 / 待核）"),
              render: (_, row) => (
                <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  <span>{t("确认")}：{moneyCell(row.soloConfirmedRent, row.currency)}</span>
                  <span>{t("已归属")}：{moneyCell(row.soloAttributedRent, row.currency)}</span>
                  {row.soloUnassignedRent != null && <span>{t("待归属")}：{moneyCell(row.soloUnassignedRent, row.currency)}</span>}
                </div>
              ),
            },
            {
              title: t("当月同单多成员租金（非整套交易收入）"),
              render: (_, row) => (
                <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  <span>{t("确认")}：{moneyCell(row.sharedConfirmedRent, row.currency)}</span>
                  <span>{t("已归属")}：{moneyCell(row.sharedAttributedRent, row.currency)}</span>
                  {row.sharedUnassignedRent != null && <span>{t("待归属")}：{moneyCell(row.sharedUnassignedRent, row.currency)}</span>}
                </div>
              ),
            },
            { title: t("组合期累计归属租金"), render: (_, row) => moneyCell(row.windowAttributedRent, row.currency) },
            {
              title: t("待核说明"),
              render: (_, row) =>
                row.gaps.length ? row.gaps.slice(0, 3).map(g => explainNote(g, t)).join(sep) : <DataTableStatus tone="success">{t("无订单缺口")}</DataTableStatus>,
            },
            {
              title: t("追溯与联查"),
              render: (_, row) => (
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <Button size="small" onClick={() => onJumpToAttributions(`${row.kind}:${row.id}`)}>
                    {t("逐笔核对")}
                  </Button>
                  <Button size="small" onClick={() => onInspectMember(`${row.kind}:${row.id}`)}>
                    {t("当期明细")}
                  </Button>
                  {allowWaitlistList && (
                    <Button size="small" onClick={() => openMemberWaitlist(row, "list")}>
                      {t("同型号候补")}
                    </Button>
                  )}
                  {allowWaitlistStats && (
                    <Button size="small" onClick={() => openMemberWaitlist(row, "insight")}>
                      {t(allowWaitlistInsight ? "联合经营分析" : "候补转化统计")}
                    </Button>
                  )}
                  {canOpen(assetPeriodLocation(row.kind, row.id)) && (
                    <Button
                      size="small"
                      onClick={() =>
                        navigateTo(assetPeriodLocation(row.kind, row.id), {
                          month: view.month,
                          tab: view.basis === "current" ? "preview" : view.basis,
                        })
                      }
                    >
                      {t("原期间")}
                    </Button>
                  )}
                  {canOpen(
                    row.kind === "asset"
                      ? rentalAssetLocation(row.id)
                      : { coreId: "rental", pageId: RENTAL_CATALOG_PAGES.operatingLotDetail.id, params: { lotId: row.id } },
                  ) && (
                    <Button
                      size="small"
                      onClick={() =>
                        navigateTo(
                          row.kind === "asset"
                            ? rentalAssetLocation(row.id)
                            : { coreId: "rental", pageId: RENTAL_CATALOG_PAGES.operatingLotDetail.id, params: { lotId: row.id } },
                        )
                      }
                    >
                      {t(row.kind === "lot" ? "批次" : "单件")}
                    </Button>
                  )}
                </div>
              ),
            },
          ]}
        />
      </ListSection>

      <ListSection title={t("相关原订单履约构成 ({shown} / {total})", { shown: filteredOrders.length, total: fulfillment.orders.length })}>
        <RecordDetailStack>
          <ListFilterBar>
            <ListFilterItem label={t("履约类型")}>
              <Select
                allowClear
                placeholder={t("全部履约类型")}
                aria-label={t("履约类型")}
                value={classFilter}
                options={COMPOSITION_FULFILLMENT_CLASSIFICATIONS.map(c => ({ value: c, label: t(CLASS_META[c].label) }))}
                onChange={setClassFilter}
              />
            </ListFilterItem>
          </ListFilterBar>

          {!filteredOrders.length ? (
            <Alert type="info" showIcon title={t("当前版本与筛选条件下暂无关联出租订单")} />
          ) : (
            <Table<CompositionFulfillmentOrder>
              rowKey="orderId"
              dataSource={filteredOrders}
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
                            key: "order",
                            label: t("原订单与履约判定"),
                            value: (
                              <span style={{ display: "inline-flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                                <strong>{row.orderId}</strong>
                                <DataTableStatus tone={CLASS_META[row.classification].tone}>{t(CLASS_META[row.classification].label)}</DataTableStatus>
                                {row.monthEventTypes.map(ev => (
                                  <DataTableStatus key={ev} tone={MONTH_EVENT_META[ev].tone}>{t(MONTH_EVENT_META[ev].label)}</DataTableStatus>
                                ))}
                              </span>
                            ),
                            wide: true,
                          },
                          {
                            key: "coHold",
                            label: t("足量共同持有（本月 / 全单 / 首次起时）"),
                            value: `${duration(row.coHeldFullQtyMillisInMonth)} / ${duration(row.coHeldFullQtyMillis)} · ${row.firstCoHeldAt ? at(row.firstCoHeldAt) : t("未形成")}`,
                            wide: true,
                          },
                          {
                            key: "origTotal",
                            label: t("原订单确认租金全额 / 币种"),
                            value: row.currency ? moneyCell(row.orderOriginalRent, row.currency) : t("币种待核"),
                          },
                          {
                            key: "members",
                            label: t("各成员原份额、当月分期、净实收与待核分项"),
                            value: (
                              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                                {row.members.map(m => (
                                  <div key={`${m.kind}:${m.id}`} style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                                    <span>
                                      <strong>{m.label}</strong> · {t(HANDOVER_STATUS_META[m.handoverStatus].label)}（{t("累领")} {m.deliveredQuantity ?? "—"}，{t("同刻峰值")} {m.peakConcurrentHeldQuantity ?? "—"}/{m.requiredQuantity}）
                                    </span>
                                    <span>
                                      {t("原份额")} {moneyCell(m.memberOriginalRent, row.currency)} · {t("当月已归属")} {moneyCell(m.currentMonthAttributedRent, row.currency)} · {t("当月净实收")} {moneyCell(m.currentMonthNetCash, row.currency)}
                                    </span>
                                    {m.windowUnassignedByMetric.length > 0 && (
                                      <span>
                                        {t("待归属分项")}：{m.windowUnassignedByMetric.map(u => `${t(accountingMetrics[u.metric])} ${u.amount ?? "—"} ${u.currency ?? t("币种待核")}（${t(TAX_LABELS[u.taxBasis])}）`).join(sep)}
                                      </span>
                                    )}
                                  </div>
                                ))}
                              </div>
                            ),
                            wide: true,
                          },
                          ...(row.evidenceNotes.length
                            ? [{ key: "notes", label: t("证据说明"), value: row.evidenceNotes.map(n => explainNote(n, t)).join(sep), wide: true }]
                            : []),
                          ...(canOpen(rentalOrderLocation(row.orderId))
                            ? [{
                                key: "action",
                                label: t("原单"),
                                value: (
                                  <Button size="small" onClick={() => navigateTo(rentalOrderLocation(row.orderId))}>
                                    {t("查看原订单")}
                                  </Button>
                                ),
                              }]
                            : []),
                        ]}
                      />
                    )
                  : undefined
              }
              columns={[
                {
                  title: t("原订单与本月事件"),
                  render: (_, row) => (
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <strong>{row.orderId}</strong>
                      <DataTableStatus tone={CLASS_META[row.classification].tone}>{t(CLASS_META[row.classification].label)}</DataTableStatus>
                      <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                        {row.monthEventTypes.map(ev => (
                          <DataTableStatus key={ev} tone={MONTH_EVENT_META[ev].tone}>{t(MONTH_EVENT_META[ev].label)}</DataTableStatus>
                        ))}
                        {row.crossesVersionBoundary && <DataTableStatus tone="warning">{t("跨组合换版")}</DataTableStatus>}
                        {row.closedAfterPickup && <DataTableStatus tone="warning">{t("关组后继续履约")}</DataTableStatus>}
                      </div>
                      <DataTableText
                        primary={`${t("原单全额")}：${row.currency && row.orderOriginalRent != null ? `${row.orderOriginalRent} ${row.currency}` : row.currency ? "—" : t("币种待核")}`}
                        secondary={`${t("本月新领批号/分配")} ${row.newPickupBatchCountInMonth}/${row.newPickupAllocationCountInMonth} · ${t("全单批号/分配")} ${row.pickupBatchCount}/${row.uniquePickupAllocationCount} · ${t("期末在租")} ${row.endingOpenQuantityAsOfCutoff ?? "—"}`}
                      />
                      <DataTableStatus tone={COVERAGE_SCOPE_META[row.coverageScope].tone}>
                        {t(COVERAGE_SCOPE_META[row.coverageScope].label)}
                      </DataTableStatus>
                    </div>
                  ),
                },
                {
                  title: t("足量共同持有、订单持有并集与交接时间"),
                  render: (_, row) => (
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <DataTableStatus tone={HOLDING_EVIDENCE_META[row.holdingEvidenceStatus].tone}>
                        {t(HOLDING_EVIDENCE_META[row.holdingEvidenceStatus].label)}
                      </DataTableStatus>
                      <DataTableText
                        primary={`${t("本月共持")} ${duration(row.coHeldFullQtyMillisInMonth)} / ${t("本版共持")} ${duration(row.coHeldFullQtyMillisInVersion)}`}
                        secondary={[
                          `${t("订单持有并集")} ${row.anyMemberHeldMillisInMonth != null ? duration(row.anyMemberHeldMillisInMonth) : t("交接缺证")}`,
                          `${t("成员件时")} ${row.memberQuantityHeldMillisInMonth != null ? duration(row.memberQuantityHeldMillisInMonth) : t("交接缺证")}`,
                          row.orderFirstCoHeldAt ? `${t("全单首次共持")} ${at(row.orderFirstCoHeldAt)}` : null,
                          row.versionFirstCoHeldAt ? `${t("本版首次共持")} ${at(row.versionFirstCoHeldAt)}` : t("未形成同时足量持有"),
                          row.pickupStartAt ? `${t("实领")} ${at(row.pickupStartAt)} — ${row.returnEndAt ? at(row.returnEndAt) : t("截至仍在租")}` : null,
                        ].filter(Boolean).join(" · ")}
                      />
                    </div>
                  ),
                },
                {
                  title: t("成员原份额 / 当月分期 / 净实收 / 分指标待核"),
                  render: (_, row) => (
                    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                      {row.members.map(m => (
                        <div key={`${m.kind}:${m.id}`} style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                          <span>
                            <strong>{m.label}</strong>{" "}
                            <DataTableStatus tone={HANDOVER_STATUS_META[m.handoverStatus].tone}>{t(HANDOVER_STATUS_META[m.handoverStatus].label)}</DataTableStatus>{" "}
                            <DataTableStatus tone={ATTR_COVERAGE_META[m.attributionCoverage].tone}>{t(ATTR_COVERAGE_META[m.attributionCoverage].label)}</DataTableStatus>
                            {m.partialLotFinancialUnassigned && <DataTableStatus tone="warning">{t("部分入组财务待核")}</DataTableStatus>}
                            {m.registeredBelowRequirement && <DataTableStatus tone="error">{t("在册余量不足")}</DataTableStatus>}
                            {m.hasCapacityConflict && <DataTableStatus tone="error">{t("超量冲突")}</DataTableStatus>}
                          </span>
                          <span>
                            {t("期初/新领/新还/期末在租")} {m.openingCarryoverQuantity ?? "—"}/{m.newPickedUpQuantityInMonth ?? "—"}/{m.newReturnedQuantityInMonth ?? "—"}/{m.endingOpenQuantityAsOfCutoff ?? "—"} · {t("本版/本月峰值")} {m.versionPeakConcurrentHeldQuantity ?? "—"}/{m.monthPeakConcurrentHeldQuantity ?? "—"}/{m.requiredQuantity}
                            {m.lotRegisteredQuantityAsOfCutoff != null ? ` · ${t("批次在册")} ${m.lotRegisteredQuantityAsOfCutoff}` : ""}
                            {m.exchangeInInMonthCount + m.exchangeOutInMonthCount > 0 ? ` · ${t("本月换货")} +${m.exchangeInInMonthCount}/-${m.exchangeOutInMonthCount}` : ""}
                          </span>
                          <span>
                            {t("原份额")} {moneyCell(m.memberOriginalRent, row.currency)} · {t("当月确认")} {moneyCell(m.currentMonthRent, row.currency)} · {t("当月已归属")} {moneyCell(m.currentMonthAttributedRent, row.currency)}
                            {m.currentMonthUnassignedRent != null ? ` · ${t("当月待核租金")} ${m.currentMonthUnassignedRent} ${row.currency ?? ""}` : ""}
                          </span>
                          <span>
                            {t("当月实收/实退/净实收")} {moneyCell(m.currentMonthReceived, row.currency)} / {moneyCell(m.currentMonthRefunded, row.currency)} / {moneyCell(m.currentMonthNetCash, row.currency)} · {t("组合期累计租金")} {moneyCell(m.windowAttributedRent, row.currency)}
                          </span>
                          {m.windowUnassignedByMetric.length > 0 && (
                            <span>
                              {t("分指标待归属")}：{m.windowUnassignedByMetric.map(u => `${t(accountingMetrics[u.metric])} ${u.amount ?? "—"} ${u.currency ?? t("币种待核")}（${t(TAX_LABELS[u.taxBasis])}）`).join(sep)}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  ),
                },
                {
                  title: t("证据说明"),
                  render: (_, row) =>
                    row.evidenceNotes.length ? row.evidenceNotes.map(n => explainNote(n, t)).join(sep) : "—",
                },
                {
                  title: t("追溯"),
                  render: (_, row) =>
                    canOpen(rentalOrderLocation(row.orderId)) ? (
                      <Button size="small" onClick={() => navigateTo(rentalOrderLocation(row.orderId))}>
                        {t("查看原订单")}
                      </Button>
                    ) : (
                      "—"
                    ),
                },
              ]}
            />
          )}
        </RecordDetailStack>
      </ListSection>
    </RecordDetailStack>
  );
}
