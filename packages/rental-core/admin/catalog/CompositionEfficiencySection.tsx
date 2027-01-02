/**
 * 固定组合历史同时闲置效率、经营瓶颈诊断与缺货候补联查组件（REX-ALC-04 / 06）。
 * 严格按历史经营事实表述：
 * - 全部成员同时可证闲置时长/占比仅反映历史覆盖切片交集，未经原整单库存、兼容、履约与资格裁定，绝不宣称整套可租或可售；
 * - 同一成员存在多个阻断时段时允许用户明确选择具体时段或整个查询区间，进入候补清单与联合分析前明确区分查询语义；
 * - 历史地点严格仅在时段内有真实来源地点且唯一时带入（provenHistoricalLocationId），绝不把当前成员档案地点自动当作历史地点；
 * - 展示受限截取时段与原件时明确披露总数与完整核对入口。
 */
import { useState } from "react";
import { corePageKey, resolveCorePageLocation, type CorePageLocation } from "@rental-os/core-contracts";
import { QueryState, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import {
  Alert,
  Button,
  DataTableStatus,
  DataTableText,
  ListSection,
  RecordDetailStack,
  RecordFacts,
  Select,
  Table,
  type DataTableStatusTone,
} from "@rental-os/platform-admin/ui";
import {
  COMPOSITION_OBSERVATION_HINTS,
  type CompositionAccountingView,
  type CompositionBlockerKind,
  type CompositionBottleneckFinding,
  type CompositionBottleneckKind,
  type CompositionTaxBasis,
} from "@rental-os/rental-core";
import { OrderMoney } from "../orders/OrderDetailSummary";
import { rentalOrderLocation } from "../orders/pages";
import { rentalWorkOrderLocation } from "../work-orders/pages";
import { accountingGap } from "./asset-accounting-messages";
import type { CompositionEventsFilterPreset } from "./CompositionEventsSection";
import {
  buildWaitlistInsightUrl,
  buildWaitlistListUrl,
  canOpenWaitlistInsight,
  canOpenWaitlistList,
  canOpenWaitlistStatistics,
} from "./composition-navigation";
import type { CompositionBatchUtilizationResult } from "./CompositionUtilizationSection";
import { assetPeriodLocation, RENTAL_CATALOG_PAGES, rentalAssetLocation } from "./pages";
import { useUtilizationDuration, utilizationIssues } from "./UtilizationPanel";

const FINDING_META: Record<CompositionBottleneckKind, { label: string; tone: DataTableStatusTone }> = {
  utilization_anomaly: { label: "利用率异常超限", tone: "error" },
  kit_completeness_blocker: { label: "影响组合完整性", tone: "error" },
  long_maintenance: { label: "养护/管控偏长", tone: "warning" },
  long_idle: { label: "长期闲置", tone: "info" },
  utilization_imbalance: { label: "成员利用率不均衡", tone: "warning" },
  high_burden_low_contribution: { label: "高负担低贡献", tone: "warning" },
  evidence_incomplete: { label: "证据不完整", tone: "neutral" },
};

const BLOCKER_LABELS: Record<CompositionBlockerKind, string> = {
  rented: "单独出租",
  reserved: "预占",
  buffer: "周转缓冲",
  maintenance: "养护/维修",
  control: "人工管控",
  transit: "调拨在途",
  disabled: "停用",
};

const TAX_LABELS: Record<CompositionTaxBasis, string> = {
  tax_included: "含税",
  tax_excluded: "未税",
  exempt: "免税",
  unspecified: "未指定",
};

function explainGap(code: string, t: (key: string) => string): string {
  if (code === "partial_quantity") return t("仅部分数量入组，整笔金额待归属");
  if (code === "source_changed") return t("成员来源已变化");
  if (code === "crosses_revision") return t("原服务期间跨越成员版本");
  if (code === "outside_interval") return t("所选月份在成员有效期外");
  if (code === "currency_missing") return t("原成员经营币种待核");
  if (code === "membership_unverified") return t("截至该版本尚未登记成员");
  if (code === "service_interval_unverified") return t("原服务期间待核");
  if (code === "source_conflict") return t("成员原件存在重复");
  if (code === "no_entries") return t("本月暂无可归属流水");
  if (code === "over_capacity_anomaly") return t("存在超额出租或重叠占用异常");
  if (code === "lot_overlapping_blockers_uncertain") return t("批次存在重叠限制，无法证明重合份额");
  if (code === "no_registered_duration") return t("在册时长为零，无法计算占比");
  if (Object.hasOwn(utilizationIssues, code)) return t(utilizationIssues[code as keyof typeof utilizationIssues]);
  return t(accountingGap(code));
}

export function CompositionEfficiencySection({
  view,
  utilization,
  compact,
  check,
  onInspectMember,
  onJumpToEvents,
}: {
  view: CompositionAccountingView;
  utilization: CompositionBatchUtilizationResult;
  compact: boolean;
  check(): void;
  onInspectMember(memberKey: string): void;
  onJumpToEvents?(preset: CompositionEventsFilterPreset): void;
}) {
  const { t, locale } = useLocale();
  const host = useCorePageHost();
  const duration = useUtilizationDuration();
  const sep = locale === "en-US" ? ", " : "、";
  const clock = new Intl.DateTimeFormat(locale, { timeZone: view.timeZone, dateStyle: "medium", timeStyle: "medium" });
  const shortClock = new Intl.DateTimeFormat(locale, { timeZone: view.timeZone, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const at = (iso: string) => clock.format(new Date(iso));
  const shortAt = (iso: string) => shortClock.format(new Date(iso));

  // 为含多个阻断时段的诊断条目保留用户明确选中的查询时段（默认选中首条主要阻断时段，亦可切换为整个查询区间）。
  const [selectedWindowByFinding, setSelectedWindowByFinding] = useState<Record<string, string>>({});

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
  const navigateUrl = (url: string | null) => {
    if (!url) return;
    check();
    host.navigate(url);
  };

  const memberDetailLoc = (kind: "asset" | "lot", id: string): CorePageLocation =>
    kind === "asset"
      ? rentalAssetLocation(id)
      : { coreId: "rental", pageId: RENTAL_CATALOG_PAGES.operatingLotDetail.id, params: { lotId: id } };

  const allowWaitlistList = canOpenWaitlistList(host);
  const allowWaitlistStats = canOpenWaitlistStatistics(host);
  const allowWaitlistInsight = canOpenWaitlistInsight(host);

  const eff = utilization.efficiency;
  const effectiveAsOf = utilization.raw?.window.asOf ?? view.observedAt;
  const rangeStart = eff?.startAt ?? view.startAt;
  const rangeEnd = eff?.endAt ?? new Date(Math.min(Date.parse(view.endAt), Date.parse(view.observedAt))).toISOString();

  const openWaitlistForTarget = (
    mode: "list" | "insight",
    target: {
      itemGroupId?: string;
      locationId?: string;
      historicalLocationAmbiguous?: boolean;
      from?: string;
      before?: string;
    },
  ) => {
    const from = target.from ?? rangeStart;
    const before = target.before ?? rangeEnd;
    // locationId 来自效率引擎核定的唯一历史来源地点（provenHistoricalLocationId）；无历史地点依据或跨店时自动省略。
    const safeLocation = target.locationId;
    const ambiguous = target.historicalLocationAmbiguous || !safeLocation;
    const url =
      mode === "list"
        ? buildWaitlistListUrl(host, {
            itemGroupId: target.itemGroupId,
            locationId: safeLocation,
            historicalLocationAmbiguous: ambiguous,
            from,
            before,
          })
        : buildWaitlistInsightUrl(host, {
            itemGroupId: target.itemGroupId,
            locationId: safeLocation,
            historicalLocationAmbiguous: ambiguous,
            registeredFrom: from,
            registeredBefore: before,
            asOf: effectiveAsOf,
            openInsight: allowWaitlistInsight,
          });
    navigateUrl(url);
  };

  const resolveSelectedWindow = (row: CompositionBottleneckFinding) => {
    const choice = selectedWindowByFinding[row.id] ?? (row.relevantWindows.length > 0 ? "0" : "__full__");
    if (choice === "__full__") return { startAt: row.window.startAt, endAt: row.window.endAt, label: t("整个查询区间") };
    const idx = Number(choice);
    const chosen = Number.isInteger(idx) ? row.relevantWindows[idx] : undefined;
    if (!chosen) return { startAt: row.window.startAt, endAt: row.window.endAt, label: t("整个查询区间") };
    return { startAt: chosen.startAt, endAt: chosen.endAt, label: `${shortAt(chosen.startAt)}–${shortAt(chosen.endAt)}` };
  };

  const renderDescription = (row: CompositionBottleneckFinding) => {
    const { metrics } = row;
    const locNotice = row.historicalLocationAmbiguous
      ? t("缺少该时段唯一历史地点依据或存在跨店记录，联查未自动限定今日地点")
      : "";
    const windowCapNotice =
      row.totalRelevantWindowCount > row.relevantWindows.length
        ? t("共 {total} 个相关时段（此处列出主要前 {shown} 个，完整切片请入“成员原账与覆盖钻取”）", {
            total: row.totalRelevantWindowCount,
            shown: row.relevantWindows.length,
          })
        : "";

    switch (row.kind) {
      case "utilization_anomaly": {
        const gaps = row.evidenceGaps.map(g => explainGap(g, t)).join(sep);
        return [
          metrics.rawPercent != null ? t("原始占用比值 {raw}%（超过 100%，未截断）", { raw: metrics.rawPercent }) : t("覆盖存在超容或重叠冲突"),
          gaps,
        ].filter(Boolean).join(" · ");
      }
      case "kit_completeness_blocker": {
        const reasons = row.blockerKinds.map(k => t(BLOCKER_LABELS[k])).join(sep);
        const partners = row.coIdlePartners.length
          ? `${t("伴随闲置成员")}：${row.coIdlePartners.slice(0, 4).map(p => `${p.label}（${duration(p.coIdleMillis)}）`).join(sep)}`
          : "";
        const sole = metrics.soleBlockingMillis && metrics.soleBlockingMillis !== "0"
          ? `${t("唯一阻断成套")} ${duration(metrics.soleBlockingMillis)}`
          : "";
        const coIdle = metrics.blockedWhileOthersIdleMillis
          ? `${t("阻断且他件闲置")} ${duration(metrics.blockedWhileOthersIdleMillis)}`
          : "";
        const share = metrics.sharePercent != null ? `（${metrics.sharePercent}%）` : "";
        return [
          `${coIdle}${share}`,
          sole,
          reasons ? `${t("阻断原因")}：${reasons}` : "",
          partners,
          windowCapNotice,
          locNotice,
        ].filter(Boolean).join(" · ");
      }
      case "long_maintenance": {
        const reasons = row.blockerKinds.map(k => t(BLOCKER_LABELS[k])).join(sep);
        const share = metrics.sharePercent != null ? `（${t("按并集占在册")} ${metrics.sharePercent}%）` : "";
        return [
          `${reasons || t("养护/维修")} ${duration(metrics.durationMillis ?? "0")}${share}`,
          windowCapNotice,
          locNotice,
        ].filter(Boolean).join(" · ");
      }
      case "long_idle":
        return [
          `${t("可证闲置")} ${duration(metrics.durationMillis ?? "0")}${metrics.sharePercent != null ? `（${t("占在册")} ${metrics.sharePercent}%）` : ""}`,
          locNotice,
        ].filter(Boolean).join(" · ");
      case "utilization_imbalance":
        return t("最高 {high} ({highPct}%) 与最低 {low} ({lowPct}%) 相差 {spread} 个百分点", {
          high: metrics.highestLabel ?? "—",
          highPct: metrics.highestPercent ?? 0,
          low: metrics.lowestLabel ?? "—",
          lowPct: metrics.lowestPercent ?? 0,
          spread: metrics.spreadPercent ?? 0,
        });
      case "high_burden_low_contribution": {
        const currency = row.currency;
        const tax = row.taxBasis ? t(TAX_LABELS[row.taxBasis]) : "";
        const fmt = (val: number | null | undefined) => (val == null || !currency ? "—" : `${val} ${currency}`);
        const rentNote = metrics.rentNegativeAdjustment
          ? `${t("归属租金")} ${fmt(metrics.rent)}（${t("含负向核减或调整")}）`
          : metrics.rentMissing
            ? t("本月无已确认租金依据（不据此判为零收入）")
            : `${t("归属租金")} ${fmt(metrics.rent)}`;
        return [
          tax,
          rentNote,
          metrics.maintenanceExpense != null ? `${t("养护费用")} ${fmt(metrics.maintenanceExpense)}` : "",
          metrics.depreciation != null ? `${t("管理折旧")} ${fmt(metrics.depreciation)}` : "",
          metrics.contribution != null ? `${t("经营贡献")} ${fmt(metrics.contribution)}` : "",
          metrics.afterDepreciation != null ? `${t("折旧后贡献")} ${fmt(metrics.afterDepreciation)}` : "",
        ].filter(Boolean).join(" · ");
      }
      case "evidence_incomplete": {
        const parts = [
          metrics.unassignedCount ? t("待归属原笔 {count} 笔", { count: metrics.unassignedCount }) : "",
          metrics.durationMillis && metrics.durationMillis !== "0" ? `${t("待证时间")} ${duration(metrics.durationMillis)}` : "",
          row.evidenceGaps.length ? row.evidenceGaps.map(g => explainGap(g, t)).join(sep) : "",
        ].filter(Boolean);
        return parts.join(" · ") || t("存在未完整核定的来源依据");
      }
    }
  };

  const renderSources = (row: CompositionBottleneckFinding) => {
    if (!row.evidenceSources.length) {
      return row.currency && row.metrics.contribution != null
        ? <OrderMoney value={row.metrics.contribution} currency={row.currency} />
        : "—";
    }
    const truncated = row.totalEvidenceSourceCount > row.evidenceSources.length;
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {row.evidenceSources.slice(0, 6).map(src => {
            const timeHint = `${shortAt(src.startAt)}–${shortAt(src.endAt)}`;
            if (src.kind === "rented" || src.kind === "reserved") {
              const loc = rentalOrderLocation(src.sourceId);
              if (canOpen(loc)) {
                return (
                  <Button key={`${src.kind}:${src.sourceId}:${src.startAt}`} size="small" type="link" onClick={() => navigateTo(loc)}>
                    {`${t(BLOCKER_LABELS[src.kind])} ${src.sourceId}（${timeHint}）`}
                  </Button>
                );
              }
            }
            if (row.memberKind === "asset" && row.memberId && src.kind === "maintenance") {
              const loc = rentalWorkOrderLocation(src.sourceId);
              if (canOpen(loc)) {
                return (
                  <Button key={`${src.kind}:${src.sourceId}:${src.startAt}`} size="small" type="link" onClick={() => navigateTo(loc)}>
                    {`${t("工单")} ${src.sourceId}（${timeHint}）`}
                  </Button>
                );
              }
            }
            if (row.memberKind === "asset" && row.memberId && src.kind === "control") {
              const loc: CorePageLocation = { coreId: "rental", pageId: RENTAL_CATALOG_PAGES.controls.id };
              if (canOpen(loc)) {
                return (
                  <Button
                    key={`${src.kind}:${src.sourceId}:${src.startAt}`}
                    size="small"
                    type="link"
                    onClick={() => navigateTo(loc, { assetId: row.memberId!, controlId: src.sourceId })}
                  >
                    {`${t("管控")} ${src.sourceId}（${timeHint}）`}
                  </Button>
                );
              }
            }
            return (
              <span key={`${src.kind}:${src.sourceId}:${src.startAt}`}>
                {`${t(BLOCKER_LABELS[src.kind])} · ${src.sourceId}（${timeHint}）`}
              </span>
            );
          })}
        </div>
        {(truncated || row.evidenceSources.length > 6) && (
          <DataTableText
            primary={t("共 {total} 条相关原件（展示前 {shown} 条，其余请进入成员覆盖钻取查看）", {
              total: row.totalEvidenceSourceCount,
              shown: Math.min(row.evidenceSources.length, 6),
            })}
          />
        )}
      </div>
    );
  };

  const renderActions = (row: CompositionBottleneckFinding) => {
    const supportsDirectWaitlist =
      row.kind === "kit_completeness_blocker" || row.kind === "long_maintenance" || row.kind === "long_idle";
    const chosenWindow = resolveSelectedWindow(row);
    const hasWindowPicker = supportsDirectWaitlist && (allowWaitlistList || allowWaitlistStats) && row.relevantWindows.length > 0;
    const currentChoice = selectedWindowByFinding[row.id] ?? (row.relevantWindows.length > 0 ? "0" : "__full__");

    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {hasWindowPicker && (
          <Select
            aria-label={t("选择联查时段")}
            value={currentChoice}
            options={[
              { value: "__full__", label: `${t("整个查询区间")}（${shortAt(row.window.startAt)}–${shortAt(row.window.endAt)}）` },
              ...row.relevantWindows.map((w, idx) => ({
                value: String(idx),
                label: `${t("时段")} ${idx + 1}：${shortAt(w.startAt)}–${shortAt(w.endAt)}（${w.blockers.map(k => t(BLOCKER_LABELS[k])).join(sep)}）`,
              })),
            ]}
            onChange={val => setSelectedWindowByFinding(prev => ({ ...prev, [row.id]: val }))}
          />
        )}
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {row.memberKind && row.memberId && (
            <Button size="small" onClick={() => onInspectMember(`${row.memberKind}:${row.memberId}`)}>
              {t("明细")}
            </Button>
          )}
          {onJumpToEvents && (
            <Button
              size="small"
              onClick={() =>
                onJumpToEvents({
                  memberKey: row.memberKind && row.memberId ? `${row.memberKind}:${row.memberId}` : undefined,
                  category: row.kind === "long_maintenance" ? "maintenance_expense" : undefined,
                  evidenceStatus: row.kind === "evidence_incomplete" ? "unassigned" : undefined,
                })
              }
            >
              {t("经营事件")}
            </Button>
          )}
          {row.memberKind && row.memberId && canOpen(memberDetailLoc(row.memberKind, row.memberId)) && (
            <Button size="small" onClick={() => navigateTo(memberDetailLoc(row.memberKind!, row.memberId!))}>
              {t(row.memberKind === "lot" ? "批次" : "单件")}
            </Button>
          )}
          {row.memberKind && row.memberId && canOpen(assetPeriodLocation(row.memberKind, row.memberId)) && (
            <Button
              size="small"
              onClick={() =>
                navigateTo(assetPeriodLocation(row.memberKind!, row.memberId!), {
                  month: view.month,
                  tab: view.basis === "current" ? "preview" : view.basis,
                })
              }
            >
              {t("原期间")}
            </Button>
          )}
          {supportsDirectWaitlist && allowWaitlistList && row.itemGroupId && (
            <Button
              size="small"
              onClick={() =>
                openWaitlistForTarget("list", {
                  itemGroupId: row.itemGroupId,
                  locationId: row.locationId,
                  historicalLocationAmbiguous: row.historicalLocationAmbiguous,
                  from: chosenWindow.startAt,
                  before: chosenWindow.endAt,
                })
              }
            >
              {t("按所选时段查候补")}
            </Button>
          )}
          {supportsDirectWaitlist && allowWaitlistStats && row.itemGroupId && (
            <Button
              size="small"
              onClick={() =>
                openWaitlistForTarget("insight", {
                  itemGroupId: row.itemGroupId,
                  locationId: row.locationId,
                  historicalLocationAmbiguous: row.historicalLocationAmbiguous,
                  from: chosenWindow.startAt,
                  before: chosenWindow.endAt,
                })
              }
            >
              {t(allowWaitlistInsight ? "按所选时段查联合分析" : "按所选时段查候补统计")}
            </Button>
          )}
          {row.kind === "utilization_imbalance" && row.imbalanceTargets && (allowWaitlistList || allowWaitlistStats) &&
            row.imbalanceTargets.map(target => (
              <Button
                key={`${target.role}:${target.kind}:${target.id}`}
                size="small"
                onClick={() =>
                  openWaitlistForTarget(allowWaitlistStats ? "insight" : "list", {
                    itemGroupId: target.itemGroupId,
                    locationId: target.locationId,
                    historicalLocationAmbiguous: target.historicalLocationAmbiguous,
                    from: row.window.startAt,
                    before: row.window.endAt,
                  })
                }
              >
                {t(target.role === "highest" ? "查高频成员 {label}" : "查低频成员 {label}", { label: target.label })}
              </Button>
            ))}
        </div>
      </div>
    );
  };

  const hasObservationHints = utilization.findings.some(f => f.isObservationHint);
  const topWaitlistUrl = allowWaitlistStats
    ? buildWaitlistInsightUrl(host, {
        registeredFrom: rangeStart,
        registeredBefore: rangeEnd,
        asOf: effectiveAsOf,
        openInsight: allowWaitlistInsight,
      })
    : allowWaitlistList
      ? buildWaitlistListUrl(host, { from: rangeStart, before: rangeEnd })
      : null;

  return (
    <RecordDetailStack>
      <ListSection title={t("历史同时闲置与组合完整性")}>
        <RecordDetailStack>
          <Alert
            type="info"
            showIcon
            title={t("同时可证闲置仅反映历史覆盖事实，不代表整套可租承诺")}
            description={t("系统对同事务批量读取的成员原子时间切片求交集，统计全部成员同时处于可证闲置的历史时长，绝不平均成员利用率；未经原整单库存、兼容、履约与资格裁定时，不表示已有可售整套库存。")}
          />
          {utilization.status === "forbidden" ? (
            <Alert
              type="info"
              showIcon
              title={t("利用率读取受限")}
              description={t("核对成员历史覆盖与组合完整性需要当前资产、订单及资产收益读取权限。")}
            />
          ) : utilization.status === "not_started" ? (
            <Alert type="info" showIcon title={t("成员区间尚未开始")} description={t("所选月份尚未进入可观察时段。")} />
          ) : (
            <QueryState
              loading={utilization.status === "loading"}
              error={utilization.status === "error" ? utilization.error : undefined}
              onRetry={utilization.retry}
            >
              {eff ? (
                <RecordDetailStack>
                  <RecordFacts
                    items={[
                      {
                        key: "idleRate",
                        label: t("全部成员同时可证闲置占比"),
                        value:
                          eff.totalMillis === "0"
                            ? t("不适用（总观察时长为零）")
                            : eff.simultaneousIdlePercent != null
                              ? `${eff.simultaneousIdlePercent}%（${duration(eff.simultaneousIdleMillis)} / ${duration(eff.totalMillis)}）`
                              : t("待证（存在覆盖缺口或部分批次）"),
                      },
                      { key: "idleMs", label: t("互斥① 全部成员同时可证闲置时长"), value: duration(eff.timelinePartition.simultaneousIdleMillis) },
                      { key: "coRentedMs", label: t("互斥② 全部必要成员足量同期在租（非同单证明）"), value: duration(eff.timelinePartition.allMembersFullQtyCoRentedMillis) },
                      { key: "splitRentedMs", label: t("互斥③ 部分成员或部分数量在租时长"), value: duration(eff.timelinePartition.partialMembersOrQtyRentedMillis) },
                      { key: "resOnlyMs", label: t("互斥④ 仅预约占用尚无在租时长"), value: duration(eff.timelinePartition.reservedNotDeliveredMillis) },
                      { key: "restrictedOnlyMs", label: t("互斥⑤ 仅非出租受限（维修/管控/低余量）时长"), value: duration(eff.timelinePartition.restrictedOnlyBlockedMillis) },
                      { key: "unprovenMs", label: t("互斥⑥ 历史依据不足未覆盖时长"), value: duration(eff.timelinePartition.unprovenMillis) },
                      {
                        key: "partitionCheck",
                        label: t("互斥构成核对总观察时长"),
                        value: `${duration(eff.timelinePartition.totalMillis)}（${t(eff.timelinePartition.reconcilesToTotal ? "六项互斥精确勾稽" : "存在核对偏差")}）`,
                      },
                      {
                        key: "overlapNote",
                        label: t("其中出租与非出租受限重叠时长（不重复计入总时长）"),
                        value: `${duration(eff.timelinePartition.overlappingRestrictionAndRentalMillis)}（${t("影响整套供给受限合计")} ${duration(eff.restrictedUnavailableMillis)}）`,
                      },
                      {
                        key: "blockerUnion",
                        label: t("单一成员独立阻断 / 多成员同时受阻并集时长"),
                        value: `${duration(eff.soleMemberBlockedMillis)} / ${duration(eff.multiMemberOverlapBlockedMillis)}`,
                      },
                      {
                        key: "coRentedNote",
                        label: t("同期在租口径边界"),
                        value: t(eff.coRentedScopeNote),
                        wide: true,
                      },
                      {
                        key: "spread",
                        label: t("成员利用率极差"),
                        value:
                          eff.imbalance.spreadPercent != null ? (
                            <span style={{ display: "inline-flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                              <span>{`${eff.imbalance.spreadPercent} pt`}</span>
                              <DataTableStatus tone={eff.imbalance.notableSpread ? "warning" : "success"}>
                                {t(eff.imbalance.notableSpread ? "差异显著（参考提示）" : "差异平稳")}
                              </DataTableStatus>
                            </span>
                          ) : (
                            t("完整成员不足两件，不比较极差")
                          ),
                      },
                      {
                        key: "asOf",
                        label: t("批量核定观察时点"),
                        value: utilization.raw ? `${at(utilization.raw.window.asOf)} · ${utilization.raw.timeZone}` : "—",
                      },
                    ]}
                  />
                  {!eff.provableComplete && eff.unprovenReasons.length > 0 && (
                    <Alert
                      type="warning"
                      showIcon
                      title={t("全部成员同时可证闲置占比暂不可完整证明")}
                      description={eff.unprovenReasons.map(code => explainGap(code, t)).join(sep)}
                    />
                  )}
                </RecordDetailStack>
              ) : (
                <Alert type="info" showIcon title={t("本月不在成员有效期内")} description={t("当前所选成员版本与该营业月无交集区间。")} />
              )}
            </QueryState>
          )}
        </RecordDetailStack>
      </ListSection>

      <ListSection
        title={t("经营瓶颈与异常诊断 ({count})", { count: utilization.findings.length })}
        extra={
          topWaitlistUrl ? (
            <Button size="small" onClick={() => navigateUrl(topWaitlistUrl)}>
              {t(allowWaitlistInsight ? "同期联合经营分析" : "查看缺货候补")}
            </Button>
          ) : undefined
        }
      >
        <RecordDetailStack>
          {(allowWaitlistList || allowWaitlistStats) && (
            <Alert
              type="info"
              showIcon
              title={t("候补联查与五类时间口径说明")}
              description={t("“按所选时段查候补”按客户实际取还租期筛选候补清单，“按所选时段查联合分析”按缺货需求登记区间与报表观察截止（{asOf}）核对替代机会、报价、原订单与实收实退；请严格区分需求登记时间、客户实际租期、库存观察时间、资金发生时间与报表观察截止，成员阻断与同期缺货需求仅作相关事实并列核对，不推断损失单量或假设性利润。", {
                asOf: at(effectiveAsOf),
              })}
            />
          )}
          {hasObservationHints && (
            <Alert
              type="info"
              showIcon
              title={t("观察参考说明")}
              description={t("标示“观察提示”的条目采用通用参考口径（阻断/养护并集≥{block}% 或 24 小时、闲置≥{idle}%、极差≥{spread} 个百分点），仅作经营排障参考，不代表租户正式考核标准。", {
                block: COMPOSITION_OBSERVATION_HINTS.blockerCoIdleSharePercent,
                idle: COMPOSITION_OBSERVATION_HINTS.idleHighSharePercent,
                spread: COMPOSITION_OBSERVATION_HINTS.imbalanceSpreadPercent,
              })}
            />
          )}
          {!utilization.findings.length ? (
            <Alert type="info" showIcon title={t("本版本本月未发现可证经营瓶颈或待核异常")} />
          ) : (
            <Table<CompositionBottleneckFinding>
              rowKey="id"
              dataSource={utilization.findings}
              pagination={false}
              scroll={{ x: "max-content" }}
              compactRow={
                compact
                  ? row => (
                      <RecordFacts
                        items={[
                          {
                            key: "kind",
                            label: t("诊断类型"),
                            value: (
                              <span style={{ display: "inline-flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                                <DataTableStatus tone={FINDING_META[row.kind].tone}>{t(FINDING_META[row.kind].label)}</DataTableStatus>
                                {row.isObservationHint && <DataTableStatus tone="neutral">{t("观察提示")}</DataTableStatus>}
                              </span>
                            ),
                          },
                          { key: "member", label: t("涉及成员"), value: row.memberLabel ?? t("整套组合") },
                          { key: "detail", label: t("可核证据说明"), value: renderDescription(row), wide: true },
                          { key: "sources", label: t("匹配原件"), value: renderSources(row), wide: true },
                          { key: "actions", label: t("钻取与联查"), value: renderActions(row), wide: true },
                        ]}
                      />
                    )
                  : undefined
              }
              columns={[
                {
                  title: t("诊断类型"),
                  render: (_, row) => (
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <DataTableStatus tone={FINDING_META[row.kind].tone}>{t(FINDING_META[row.kind].label)}</DataTableStatus>
                      {row.isObservationHint && <DataTableStatus tone="neutral">{t("观察提示")}</DataTableStatus>}
                    </div>
                  ),
                },
                {
                  title: t("涉及成员"),
                  render: (_, row) => (
                    <DataTableText
                      primary={row.memberLabel ?? t("整套组合")}
                      secondary={row.memberKind && row.memberId ? `${t(row.memberKind === "lot" ? "经营批次" : "单件资产")} · ${row.memberId}` : undefined}
                    />
                  ),
                },
                { title: t("可核证据说明"), render: (_, row) => renderDescription(row) },
                { title: t("匹配原件"), render: (_, row) => renderSources(row) },
                { title: t("钻取与联查"), render: (_, row) => renderActions(row) },
              ]}
            />
          )}
        </RecordDetailStack>
      </ListSection>
    </RecordDetailStack>
  );
}
