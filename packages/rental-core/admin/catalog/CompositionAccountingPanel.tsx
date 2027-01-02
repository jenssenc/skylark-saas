/**
 * 固定组合经营分析面板：
 * - 总览与效率诊断：经营贡献、现金回收、资产价值/折旧、服务期待调核对（区分只读可见与调整权限）、待归属原笔分组核对、同时可证闲置与经营瓶颈/候补联查；
 * - 投资与回本：三口径投入回报、按税口径分列、组合有效期间经营、已换出成员与跨版并列观察、以及严格隔离独立经营的整套有据现金回本；
 * - 履约与独租：区分同单含全员、同单部分成员与成员独立出租，保留整套实物交接凭据边界说明；
 * - 逐笔归属核对：逐笔核对原确认份额与组合已归属、可证明待归属与其他/独立经营金额；
 * - 经营事件履历：真实历史事件追溯（不伪造缺失登记时间或精确时刻，URL 持久筛选）；
 * - 成员横向对比与成员原账钻取：同一受权事务批量读取的成员覆盖与同源财务拆解；
 * - 跨期趋势与对比：连续多月（最多 24 个月）经营表现、严谨增量对比、完整/筛选双模式同版受权导出与异常月份钻取；
 * - 非激活页签按需懒渲染，避免切换前无条件挂载全部大表。
 */
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import dayjs from "dayjs";
import { corePageKey, resolveCorePageLocation, type CorePageLocation } from "@rental-os/core-contracts";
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
  Tabs,
  useCompactList,
  type DataTableStatusTone,
} from "@rental-os/platform-admin/ui";
import {
  ASSET_PERIOD_METRICS,
  ASSET_REPORT_BASES,
  COMPOSITION_ATTRIBUTION_VERDICTS,
  COMPOSITION_CASH_TIMING_RELATIONS,
  COMPOSITION_EVENT_CATEGORIES,
  COMPOSITION_EVENT_EVIDENCE_STATUSES,
  COMPOSITION_EVENT_MONTH_FIELDS,
  COMPOSITION_EVENT_SCOPES,
  COMPOSITION_FULFILLMENT_CLASSIFICATIONS,
  periodMonth,
  type CompositionAccountingEntry,
  type CompositionAccountingExportQuery,
  type CompositionAccountingGap,
  type CompositionAccountingGroup,
  type CompositionAccountingMember,
  type CompositionAccountingView,
  type CompositionAdjustmentChangeType,
  type CompositionExportScope,
  type CompositionExportSection,
  type CompositionMemberChangeKind,
  type CompositionSnapshotMode,
  type CompositionTaxBasis,
  type CompositionUnassignedGroup,
  type CompositionVersionEnding,
  type FixedCompositionView,
} from "@rental-os/rental-core";
import { businessDateKey } from "@rental-os/rental-core/business-day";
import { OrderMoney } from "../orders/OrderDetailSummary";
import { accountingGap, accountingMetrics, reportBases } from "./asset-accounting-messages";
import { periodOrigins, usePeriodSource } from "./AssetPeriodLedger";
import { CompositionAttributionSection } from "./CompositionAttributionSection";
import { CompositionEfficiencySection } from "./CompositionEfficiencySection";
import { CompositionEventsSection, type CompositionEventsFilterPreset } from "./CompositionEventsSection";
import { CompositionFulfillmentSection } from "./CompositionFulfillmentSection";
import { CompositionInvestmentSection } from "./CompositionInvestmentSection";
import { downloadCompositionExport } from "./composition-navigation";
import { CompositionTrendSection } from "./CompositionTrendSection";
import {
  CompositionMemberUtilizationCell,
  CompositionMemberUtilizationDetail,
  useCompositionBatchUtilization,
} from "./CompositionUtilizationSection";
import { assetPeriodLocation, RENTAL_CATALOG_PAGES, rentalAssetLocation } from "./pages";
import type { RentalCatalogPageContext } from "./page-context";
import { canReadUtilization } from "./UtilizationPanel";

const VALID_SECTIONS = new Set(["overview", "roi", "fulfillment", "attributions", "events", "members", "drilldown", "trend"]);

const gaps: Partial<Record<CompositionAccountingGap, string>> = {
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
const gapLabel = (code: string) => (Object.hasOwn(gaps, code) ? gaps[code as CompositionAccountingGap]! : accountingGap(code));

const CHANGE_META: Record<CompositionMemberChangeKind, { label: string; tone: DataTableStatusTone }> = {
  added: { label: "换入", tone: "success" },
  removed: { label: "换出", tone: "error" },
  quantity_changed: { label: "数量调整", tone: "warning" },
  retained: { label: "延续", tone: "neutral" },
};

const ENDING_LABEL: Record<CompositionVersionEnding, string> = {
  active: "当前有效版本",
  revise: "已由后续重组替代",
  close: "固定组合已结束",
};

const SNAPSHOT_MODE_LABEL: Record<CompositionSnapshotMode, string> = {
  recomputed_current: "当前受权来源重算（含已补录原服务期事实）",
  frozen_closed_snapshot: "关期冻结原版（保留关期快照与原缺口）",
  frozen_adjusted_snapshot: "含调整冻结版（沿原关期及正式调整版）",
  recomputed_recorded: "按登记月重算（含补录、核减、退款与冲销）",
};

const ADJUSTMENT_TYPE_META: Record<CompositionAdjustmentChangeType, { label: string; tone: DataTableStatusTone }> = {
  none: { label: "无变化", tone: "neutral" },
  amount_only: { label: "仅金额变化", tone: "warning" },
  gap_only: { label: "仅完整性（缺口）变化", tone: "info" },
  amount_and_gap: { label: "金额与缺口同时变化", tone: "error" },
};

const TAX_BASIS_LABEL: Record<CompositionTaxBasis, string> = {
  tax_included: "含税",
  tax_excluded: "未税",
  exempt: "免税",
  unspecified: "未指定",
};

const keyOf = (row: Pick<CompositionAccountingMember, "source">) => `${row.source.kind}:${row.source.id}`;

function moneyCell(amount: number | null | undefined, currency?: string, fallback = "—") {
  if (amount == null || !currency) return fallback;
  return <OrderMoney value={amount} currency={currency} />;
}

export function CompositionAccountingPanel({ context, data, check, refresh }: {
  context: RentalCatalogPageContext; data: FixedCompositionView; check(): void; refresh(): Promise<void>;
}) {
  const { t, locale } = useLocale();
  const host = useCorePageHost();
  const { compact, toggle } = useCompactList();
  const [params, setParams] = useSearchParams();
  const rawSection = params.get("section") ?? "overview";
  const sectionTab = VALID_SECTIONS.has(rawSection) ? rawSection : "overview";
  const sep = locale === "en-US" ? ", " : "、";

  const [eventsPreset, setEventsPreset] = useState<CompositionEventsFilterPreset | undefined>(undefined);
  const [expiredToken, setExpiredToken] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string>("");

  // 成员待核筛选持久化在 URL 中，跨页返回可恢复且与筛选导出一致。
  const memberGapFilter = params.get("mGap") || undefined;
  const setMemberGapFilter = (value: string | undefined) => {
    check();
    const next = new URLSearchParams(params);
    if (value) next.set("mGap", value);
    else next.delete("mGap");
    setParams(next, { replace: true });
  };

  // 从 URL 读取当前活跃的事件、逐笔归属与履约筛选条件，严格按当前页签隔离提交给服务端导出，绝不跨页签相互污染。
  const activeTabFilters = useMemo(() => {
    const eventScope = COMPOSITION_EVENT_SCOPES.find(s => s === params.get("evScope"));
    const eventCategory = COMPOSITION_EVENT_CATEGORIES.find(c => c === params.get("evCat"));
    const eventMember = params.get("evMember") || undefined;
    const rawEvMonth = params.get("evMonth") || undefined;
    const eventMonth = rawEvMonth && periodMonth.safeParse(rawEvMonth).success ? rawEvMonth : undefined;
    const eventMonthField = COMPOSITION_EVENT_MONTH_FIELDS.find(f => f === params.get("evMonthBy"));
    const eventStatus = COMPOSITION_EVENT_EVIDENCE_STATUSES.find(s => s === params.get("evStatus"));

    const attrMember = params.get("attrMember") || undefined;
    const attrVerdict = COMPOSITION_ATTRIBUTION_VERDICTS.find(v => v === params.get("attrVerdict"));
    const attrMetric = ASSET_PERIOD_METRICS.find(m => m === params.get("attrMetric"));
    const rawAttrMonth = params.get("attrMonth") || undefined;
    const attrMonth = rawAttrMonth && periodMonth.safeParse(rawAttrMonth).success ? rawAttrMonth : undefined;
    const attrTiming = COMPOSITION_CASH_TIMING_RELATIONS.find(r => r === params.get("attrTiming"));

    const fulClass = COMPOSITION_FULFILLMENT_CLASSIFICATIONS.find(c => c === params.get("fulClass"));

    return {
      eventScope,
      eventCategory,
      eventMember,
      eventMonth,
      eventMonthField,
      eventStatus,
      attrMember,
      attrVerdict,
      attrMetric,
      attrMonth,
      attrTiming,
      fulClass,
    };
  }, [params]);

  const hasActiveExportFilters = useMemo(() => {
    if (sectionTab === "members") return Boolean(memberGapFilter);
    if (sectionTab === "events") {
      return Boolean(
        activeTabFilters.eventScope
        || activeTabFilters.eventCategory
        || activeTabFilters.eventMember
        || activeTabFilters.eventMonth
        || activeTabFilters.eventStatus,
      );
    }
    if (sectionTab === "attributions") {
      return Boolean(
        activeTabFilters.attrMember
        || activeTabFilters.attrVerdict
        || activeTabFilters.attrMetric
        || activeTabFilters.attrMonth
        || activeTabFilters.attrTiming,
      );
    }
    if (sectionTab === "fulfillment") return Boolean(activeTabFilters.fulClass);
    return Boolean(
      memberGapFilter
      || activeTabFilters.eventScope
      || activeTabFilters.eventCategory
      || activeTabFilters.eventMember
      || activeTabFilters.eventMonth
      || activeTabFilters.eventStatus
      || activeTabFilters.attrMember
      || activeTabFilters.attrVerdict
      || activeTabFilters.attrMetric
      || activeTabFilters.attrMonth
      || activeTabFilters.attrTiming
      || activeTabFilters.fulClass,
    );
  }, [sectionTab, memberGapFilter, activeTabFilters]);

  const { record, history, timeZone } = data;
  const versionEvents = history
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => event.action !== "close");
  const versions = versionEvents.map(({ event, index }) => {
    const next = history[index + 1];
    return {
      record: event.after,
      action: event.action,
      effectiveTo: next ? next.after.recordedAt : null,
      endedBy: (!next ? "active" : next.action === "close" ? "close" : "revise") as CompositionVersionEnding,
    };
  });
  const selectedVersion = params.has("revision")
    ? versions.find(row => String(row.record.revision) === params.get("revision"))
    : versions.at(-1);
  const version = selectedVersion?.record;
  const month = params.get("month") ?? businessDateKey(new Date().toISOString(), timeZone).slice(0, 7);
  const basis = ASSET_REPORT_BASES.find(value => value === (params.get("basis") ?? "current"));
  const valid = !!selectedVersion && !!version && !!basis && periodMonth.safeParse(month).success;
  const requested = valid && params.get("accounting") === "1";

  const update = (patch: Record<string, string>, read = false, keepMember = false) => {
    check();
    setExportError("");
    const next = new URLSearchParams(params);
    if (!keepMember) next.delete("member");
    next.set("accounting", read ? "1" : "0");
    for (const [key, value] of Object.entries(patch)) next.set(key, value);
    setParams(next, { replace: true });
  };

  const setSectionTab = (nextTab: string) => {
    check();
    const next = new URLSearchParams(params);
    next.set("section", VALID_SECTIONS.has(nextTab) ? nextTab : "overview");
    setParams(next, { replace: true });
  };

  const canRead = () => context.scopeKey === context.currentScopeKey()
    && host.canAccess("rental", RENTAL_CATALOG_PAGES.accounting.permissions)
    && host.canAccess("rental", RENTAL_CATALOG_PAGES.fixedCompositionDetail.permissions);

  const query = useQuery({
    queryKey: ["rental-core", "composition-accounting", context.scopeKey, record.id, record.revision, version?.revision, month, basis],
    enabled: requested && canRead(),
    retry: false,
    gcTime: 0,
    refetchOnMount: "always",
    meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      check();
      if (!valid || !selectedVersion || !version || !basis || !canRead()) throw new Error(t("经营读取受限"));
      const view = await context.api.compositionAccounting(record.id, { revision: version.revision, month, basis }, { signal });
      check();
      if (
        signal.aborted
        || !canRead()
        || view.id !== record.id
        || view.headRevision !== record.revision
        || view.revision !== version.revision
        || view.effectiveFrom !== version.effectiveFrom
        || view.effectiveTo !== selectedVersion.effectiveTo
        || view.recordedAt !== version.recordedAt
        || view.month !== month
        || view.basis !== basis
        || view.timeZone !== timeZone
        || !view.previewToken
        || view.members.length !== version.members.length
        || view.members.some((member, index) => {
          const expected = version.members[index];
          return member.source.id !== expected.source.id
            || member.source.kind !== expected.source.kind
            || member.source.revision !== expected.source.revision
            || member.quantity !== expected.quantity;
        })
      ) {
        throw new Error(t("固定组合成员已变化，请重新核对"));
      }
      setExpiredToken(null);
      setExportError("");
      return view;
    },
  });

  const rawView =
    requested && canRead() && query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle"
      ? query.data
      : undefined;
  const view: CompositionAccountingView | undefined =
    rawView && rawView.previewToken !== expiredToken ? rawView : undefined;

  const member = params.has("member")
    ? view?.members.find(row => keyOf(row) === params.get("member")) ?? view?.members[0]
    : view?.members[0];

  const snapshot = useRef<{ view?: CompositionAccountingView; member?: CompositionAccountingMember }>({});
  const exportSeqRef = useRef(0);
  const currentExportContextKey = JSON.stringify([
    context.scopeKey,
    record.id,
    record.revision,
    view?.revision ?? null,
    view?.month ?? null,
    view?.basis ?? null,
    view?.previewToken ?? null,
    sectionTab,
    memberGapFilter ?? null,
    activeTabFilters,
  ]);
  const exportContextKeyRef = useRef(currentExportContextKey);
  useLayoutEffect(() => {
    snapshot.current = { view, member };
    exportContextKeyRef.current = currentExportContextKey;
    return () => {
      snapshot.current = {};
      exportContextKeyRef.current = "";
    };
  }, [view, member, currentExportContextKey]);

  const checkCurrentView = () => {
    check();
    if (!view || !canRead() || snapshot.current.view !== view) throw new Error(t("固定组合页面已失效"));
  };
  const checkMember = () => {
    checkCurrentView();
    if (!member || snapshot.current.member !== member) throw new Error(t("固定组合页面已失效"));
  };

  // 渲染期可见性检查不依赖 useLayoutEffect ref，避免首次加载成功后导出按钮延迟出现。
  const canRenderExport = Boolean(
    view
    && canRead()
    && view.canExport
    && host.canAccess("rental", [{ resource: "asset.profit", action: "export" }]),
  );

  const exportAccounting = async (exportScope: CompositionExportScope) => {
    checkCurrentView();
    setExportError("");
    if (!view || !canRenderExport) throw new Error(t("经营导出受限"));
    const mySeq = ++exportSeqRef.current;
    const capturedContextKey = exportContextKeyRef.current;
    const effectiveScope: CompositionExportScope = exportScope === "filtered" && hasActiveExportFilters ? "filtered" : "full";
    const exportSection: CompositionExportSection | undefined =
      sectionTab !== "trend" ? (sectionTab as CompositionExportSection) : undefined;
    const includeMemberFilter = effectiveScope === "filtered" && (!exportSection || exportSection === "members" || exportSection === "overview");
    const includeEventFilters = effectiveScope === "filtered" && (!exportSection || exportSection === "events" || exportSection === "overview");
    const includeAttrFilters = effectiveScope === "filtered" && (!exportSection || exportSection === "attributions" || exportSection === "overview");
    const includeFulFilters = effectiveScope === "filtered" && (!exportSection || exportSection === "fulfillment" || exportSection === "overview");

    const exportParams: CompositionAccountingExportQuery = {
      revision: view.revision,
      month: view.month,
      basis: view.basis,
      previewToken: view.previewToken,
      previewObservedAt: view.observedAt,
      exportScope: effectiveScope,
      ...(effectiveScope === "filtered" && exportSection ? { activeSection: exportSection } : {}),
      ...(includeMemberFilter && memberGapFilter ? { memberGap: memberGapFilter } : {}),
      ...(includeEventFilters
        ? {
            ...(activeTabFilters.eventScope ? { eventScope: activeTabFilters.eventScope } : {}),
            ...(activeTabFilters.eventCategory ? { eventCategory: activeTabFilters.eventCategory } : {}),
            ...(activeTabFilters.eventMember ? { eventMember: activeTabFilters.eventMember } : {}),
            ...(activeTabFilters.eventMonth ? { eventMonth: activeTabFilters.eventMonth } : {}),
            ...(activeTabFilters.eventMonth && activeTabFilters.eventMonthField
              ? { eventMonthField: activeTabFilters.eventMonthField }
              : {}),
            ...(activeTabFilters.eventStatus ? { eventStatus: activeTabFilters.eventStatus } : {}),
          }
        : {}),
      ...(includeAttrFilters
        ? {
            ...(activeTabFilters.attrMember ? { attrMember: activeTabFilters.attrMember } : {}),
            ...(activeTabFilters.attrVerdict ? { attrVerdict: activeTabFilters.attrVerdict } : {}),
            ...(activeTabFilters.attrMetric ? { attrMetric: activeTabFilters.attrMetric } : {}),
            ...(activeTabFilters.attrMonth ? { attrMonth: activeTabFilters.attrMonth } : {}),
            ...(activeTabFilters.attrTiming ? { attrTiming: activeTabFilters.attrTiming } : {}),
          }
        : {}),
      ...(includeFulFilters && activeTabFilters.fulClass ? { fulClass: activeTabFilters.fulClass } : {}),
    };
    try {
      const exported = await context.api.exportCompositionAccounting(record.id, exportParams);
      // 阻止并发导出迟到响应，或期间切换页签/筛选/组合/版本/月份/权限后的误下载。
      if (exportSeqRef.current !== mySeq || exportContextKeyRef.current !== capturedContextKey) {
        return;
      }
      checkCurrentView();
      if (
        !canRead()
        || !host.canAccess("rental", [{ resource: "asset.profit", action: "export" }])
        || snapshot.current.view !== view
        || exported.exportKind !== "composition_accounting"
        || exported.exportScope !== effectiveScope
        || !exported.view.canExport
        || exported.view.previewToken !== view.previewToken
        || exported.previewObservedAt !== view.observedAt
        || exported.view.revision !== view.revision
        || exported.view.month !== view.month
        || exported.view.basis !== view.basis
      ) {
        throw new Error(t("固定组合经营预览或原来源已变化，请重新核对后再导出"));
      }
      downloadCompositionExport(exported);
    } catch (failure) {
      if (exportSeqRef.current !== mySeq || exportContextKeyRef.current !== capturedContextKey) {
        return;
      }
      if (snapshot.current.view === view) setExpiredToken(view.previewToken);
      const msg = failure instanceof Error ? failure.message : t("固定组合经营预览或原来源已变化，请重新核对后再导出");
      setExportError(msg);
      throw failure;
    }
  };

  const utilization = useCompositionBatchUtilization(context, view, Boolean(view && canRead()));
  const source = usePeriodSource(context, checkMember, member?.source);
  const clock = new Intl.DateTimeFormat(locale, { timeZone, dateStyle: "medium", timeStyle: "medium" });
  const at = (iso: string) => clock.format(new Date(iso));

  const canOpenLocation = (location: CorePageLocation) => {
    const page = host.pages.get(corePageKey(location.coreId, location.pageId));
    return Boolean(page && host.canAccess(location.coreId, page.definition.permissions));
  };
  const memberDetailLocation = (kind: "asset" | "lot", id: string): CorePageLocation =>
    kind === "asset"
      ? rentalAssetLocation(id)
      : { coreId: "rental", pageId: RENTAL_CATALOG_PAGES.operatingLotDetail.id, params: { lotId: id } };

  const openMemberDetail = (kind: "asset" | "lot", id: string) => {
    checkCurrentView();
    const location = memberDetailLocation(kind, id);
    if (!canOpenLocation(location)) return;
    host.navigate(resolveCorePageLocation(host.pages, location));
  };

  const openMemberPeriod = (target: Pick<CompositionAccountingMember, "source">, targetMonth: string, explicitTab?: string) => {
    checkCurrentView();
    if (!view) return;
    const location = assetPeriodLocation(target.source.kind, target.source.id);
    if (!canOpenLocation(location)) return;
    const search = new URLSearchParams({
      month: targetMonth,
      tab: explicitTab ?? (view.basis === "current" ? "preview" : view.basis),
    });
    host.navigate(`${resolveCorePageLocation(host.pages, location)}?${search}`);
  };

  const inspectMember = (memberKey: string) => {
    if (!view) return;
    update(
      { member: memberKey, revision: String(view.revision), month: view.month, basis: view.basis, section: "drilldown" },
      true,
      true,
    );
  };

  const jumpToEvents = (preset: CompositionEventsFilterPreset) => {
    setEventsPreset(preset);
    setSectionTab("events");
  };

  const jumpToAttributions = (memberKey?: string, verdict?: "attributed" | "unassigned" | "outside") => {
    check();
    const next = new URLSearchParams(params);
    next.set("section", "attributions");
    if (memberKey) next.set("attrMember", memberKey);
    else next.delete("attrMember");
    if (verdict) next.set("attrVerdict", verdict);
    else next.delete("attrVerdict");
    setParams(next, { replace: true });
  };

  const membersWithGapAdjustment = useMemo(
    () => (view?.members ?? []).filter(m => m.gapAdjustment.changeType !== "none"),
    [view],
  );

  const filteredMembers = useMemo(() => {
    const list = view?.members ?? [];
    if (!memberGapFilter) return list;
    if (memberGapFilter === "__unassigned__") return list.filter(m => m.unassigned.length > 0);
    if (memberGapFilter === "__gap_adj__") return list.filter(m => m.gapAdjustment.changeType !== "none");
    return list.filter(m => m.gaps.includes(memberGapFilter));
  }, [view, memberGapFilter]);

  const renderSeparatedDimensions = (group: CompositionAccountingGroup) => (
    <RecordDetailStack>
      <ListSection title={t("经营贡献")}>
        <RecordFacts
          items={[
            { key: "rent", label: t("归属租金"), value: moneyCell(group.amounts.rent, group.currency) },
            { key: "rentRed", label: t("其中正式租金核减"), value: moneyCell(group.expenseBreakdown.rentReduction, group.currency) },
            { key: "maintenanceExpense", label: t("养护费用"), value: moneyCell(group.expenseBreakdown.maintenanceExpense, group.currency) },
            { key: "otherExpense", label: t("其他经营费用"), value: moneyCell(group.expenseBreakdown.otherExpense, group.currency) },
            { key: "expense", label: t("日常费用合计"), value: moneyCell(group.amounts.expense, group.currency) },
            { key: "contribution", label: t("经营贡献"), value: moneyCell(group.amounts.contribution, group.currency) },
          ]}
        />
      </ListSection>
      <ListSection title={t("现金回收")}>
        <RecordFacts
          items={[
            { key: "received", label: t("实收"), value: moneyCell(group.amounts.received, group.currency) },
            { key: "refunded", label: t("客户实退"), value: moneyCell(group.amounts.refunded, group.currency) },
            { key: "voided", label: t("核销冲销"), value: moneyCell(group.amounts.voided, group.currency) },
            { key: "maintenanceExpensePaid", label: t("养护实付"), value: moneyCell(group.expenseBreakdown.maintenanceExpensePaid, group.currency) },
            { key: "otherExpensePaid", label: t("其他经营实付"), value: moneyCell(group.expenseBreakdown.otherExpensePaid, group.currency) },
            { key: "netCash", label: t("经营净现金贡献"), value: moneyCell(group.amounts.netCash, group.currency) },
          ]}
        />
      </ListSection>
      <ListSection title={t("资产价值与折旧")}>
        <RecordFacts
          items={[
            { key: "depreciation", label: t("管理折旧"), value: moneyCell(group.amounts.depreciation, group.currency) },
            { key: "impairment", label: t("减值"), value: moneyCell(group.amounts.impairment, group.currency) },
            { key: "afterDepreciation", label: t("折旧后贡献"), value: moneyCell(group.amounts.afterDepreciation, group.currency) },
            { key: "capital", label: t("资本化成本"), value: moneyCell(group.amounts.capital, group.currency) },
            { key: "capitalPaid", label: t("资本实付"), value: moneyCell(group.amounts.capitalPaid, group.currency) },
            { key: "disposal", label: t("处置实收"), value: moneyCell(group.amounts.disposal, group.currency) },
          ]}
        />
      </ListSection>
    </RecordDetailStack>
  );

  const renderUnassignedSummary = (items: CompositionUnassignedGroup[]) => (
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
                  { key: "reason", label: t("待归属原因"), value: t(gapLabel(row.reason)), wide: true },
                  { key: "metric", label: t("核算项"), value: t(accountingMetrics[row.metric]) },
                  { key: "count", label: t("去重笔数"), value: row.count },
                  {
                    key: "amount",
                    label: t("有据金额"),
                    value: row.amount != null && row.currency ? <OrderMoney value={row.amount} currency={row.currency} /> : t("待核实"),
                  },
                  { key: "tax", label: t("税口径"), value: t(TAX_BASIS_LABEL[row.taxBasis]) },
                ]}
              />
            )
          : undefined
      }
      columns={[
        { title: t("待归属原因"), render: (_, row) => t(gapLabel(row.reason)) },
        { title: t("核算项"), render: (_, row) => t(accountingMetrics[row.metric]) },
        { title: t("去重笔数"), dataIndex: "count" },
        {
          title: t("有据金额（不计已归属总额）"),
          render: (_, row) =>
            row.amount != null && row.currency ? <OrderMoney value={row.amount} currency={row.currency} /> : t("待核实"),
        },
        { title: t("税口径"), render: (_, row) => t(TAX_BASIS_LABEL[row.taxBasis]) },
        {
          title: t("追溯"),
          render: () => (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <Button size="small" onClick={() => jumpToAttributions(undefined, "unassigned")}>
                {t("逐笔核对")}
              </Button>
              <Button size="small" onClick={() => jumpToEvents({ evidenceStatus: "unassigned" })}>
                {t("查待归属事件")}
              </Button>
            </div>
          ),
        },
      ]}
    />
  );

  const renderMemberGroupLines = (row: CompositionAccountingMember, picker: (g: CompositionAccountingGroup) => number | null) => {
    if (!row.currency) return t("币种待核");
    if (!row.groups.length) return "—";
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
        {row.groups.map(group => {
          const val = picker(group);
          return (
            <span key={group.currency + "/" + group.taxBasis}>
              {row.groups.length > 1 ? `${t(TAX_BASIS_LABEL[group.taxBasis])}：` : ""}
              {moneyCell(val, group.currency)}
            </span>
          );
        })}
      </div>
    );
  };

  const renderEntries = (rows: Array<{ entry: CompositionAccountingEntry; reason?: CompositionAccountingGap }>) => (
    <Table
      dataSource={rows.map((row, position) => ({ ...row, position }))}
      rowKey="position"
      pagination={{ defaultPageSize: 20, pageSizeOptions: [20, 50, 100], showSizeChanger: true }}
      scroll={{ x: "max-content" }}
      compactRow={
        compact
          ? row => (
              <RecordFacts
                items={[
                  { key: "metric", label: t("核算项"), value: t(accountingMetrics[row.entry.metric]) },
                  {
                    key: "source",
                    label: t("原始来源"),
                    value: (
                      <>
                        {t(periodOrigins[row.entry.source])} · {source(row.entry.source, row.entry.sourceId, row.entry)}
                      </>
                    ),
                    wide: true,
                  },
                  { key: "record", label: t("原始记录"), value: `${row.entry.key} · ${t("修订")} ${row.entry.revision}`, wide: true },
                  {
                    key: "amount",
                    label: t("金额"),
                    value: member?.currency ? <OrderMoney value={row.entry.amount} currency={member.currency} /> : t("待核实"),
                  },
                  { key: "tax", label: t("税口径"), value: t(TAX_BASIS_LABEL[row.entry.taxBasis]) },
                  { key: "month", label: t("归属月份"), value: `${row.entry.month} · ${at(row.entry.occurredAt)}` },
                  { key: "recorded", label: t("登记月份"), value: `${row.entry.recordedMonth} · ${at(row.entry.recordedAt)}` },
                  ...(row.reason ? [{ key: "reason", label: t("待核原因"), value: t(gapLabel(row.reason)), wide: true }] : []),
                ]}
              />
            )
          : undefined
      }
      columns={[
        { title: t("核算项"), render: (_, row) => t(accountingMetrics[row.entry.metric]) },
        {
          title: t("原始来源"),
          render: (_, { entry }) => (
            <>
              {t(periodOrigins[entry.source])} · {source(entry.source, entry.sourceId, entry)}
            </>
          ),
        },
        { title: t("原始记录"), render: (_, { entry }) => `${entry.key} · ${t("修订")} ${entry.revision}` },
        {
          title: t("金额"),
          render: (_, { entry }) =>
            member?.currency ? <OrderMoney value={entry.amount} currency={member.currency} /> : t("待核实"),
        },
        { title: t("税口径"), render: (_, { entry }) => t(TAX_BASIS_LABEL[entry.taxBasis]) },
        { title: t("归属月份"), render: (_, { entry }) => <DataTableText primary={entry.month} secondary={at(entry.occurredAt)} /> },
        { title: t("登记月份"), render: (_, { entry }) => <DataTableText primary={entry.recordedMonth} secondary={at(entry.recordedAt)} /> },
        { title: t("待核原因"), render: (_, row) => (row.reason ? t(gapLabel(row.reason)) : "—") },
      ]}
    />
  );

  if (!canRead()) return null;

  const canCheckUtil = () => canRead() && canReadUtilization(host);
  const selectedMemberKey = member ? keyOf(member) : undefined;
  const selectedMemberUtil = selectedMemberKey ? utilization.byMember.get(selectedMemberKey) : undefined;

  return (
    <ListSection title={t("组合经营分析")} extra={toggle}>
      <RecordDetailStack>
        <ListFilterBar>
          <ListFilterItem label={t("成员版本")}>
            <Select
              aria-label={t("成员版本")}
              value={version?.revision}
              options={versions.map(row => ({
                value: row.record.revision,
                label: `${t("修订")} ${row.record.revision} · ${at(row.record.effectiveFrom)}（${t(ENDING_LABEL[row.endedBy])}）`,
              }))}
              onChange={rev => update({ revision: String(rev) })}
            />
          </ListFilterItem>
          <ListFilterItem label={t("经营月份")} width="date">
            <DatePicker
              picker="month"
              allowClear={false}
              value={periodMonth.safeParse(month).success ? dayjs(month) : null}
              onChange={date => {
                if (date) update({ month: date.format("YYYY-MM") });
              }}
            />
          </ListFilterItem>
          <ListFilterItem label={t("核对口径")}>
            <Select
              aria-label={t("核对口径")}
              value={basis}
              options={ASSET_REPORT_BASES.map(value => ({ value, label: t(reportBases[value]) }))}
              onChange={nextBasis => update({ basis: nextBasis })}
            />
          </ListFilterItem>
          <ListFilterItem kind="action">
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <ActionButton
                label={t(requested ? "刷新" : "查询")}
                disabled={!valid}
                pending={query.isFetching}
                onAction={async () => {
                  setExpiredToken(null);
                  setExportError("");
                  if (requested) {
                    await query.refetch({ throwOnError: true });
                    if (utilization.allowed && utilization.status !== "not_started") {
                      await utilization.retry();
                    }
                  } else if (valid && version && basis) {
                    update({ revision: String(version.revision), month, basis }, true);
                  }
                }}
              />
              {canRenderExport && (
                <ActionButton
                  variant="secondary"
                  label={t("导出完整范围")}
                  onAction={() => exportAccounting("full")}
                />
              )}
              {canRenderExport && hasActiveExportFilters && (
                <ActionButton
                  variant="secondary"
                  label={t("导出当前筛选")}
                  onAction={() => exportAccounting("filtered")}
                />
              )}
            </div>
          </ListFilterItem>
        </ListFilterBar>

        {!valid && <Alert type="warning" title={t("请指定固定组合成员版本、经营月份和查询口径")} />}
        {exportError && <Alert type="warning" showIcon title={exportError} />}
        {expiredToken && !view && requested && (
          <Alert type="warning" showIcon title={t("当前经营预览已过期或来源已变化，请重新点击“刷新”后再导出")} />
        )}

        <Tabs
          className="uxd-section-tabs"
          activeKey={sectionTab}
          onChange={setSectionTab}
          items={[
            {
              key: "overview",
              label: t("总览与效率诊断"),
              children: sectionTab !== "overview" ? null : !requested ? (
                <Alert
                  type="info"
                  showIcon
                  title={t("请点击“查询”加载所选成员版本与月份的经营分析")}
                  description={t("也可直接切换至“跨期趋势与对比”查看连续多月的组合表现并钻取异常月份。")}
                />
              ) : (
                <QueryState loading={query.isFetching} error={query.error} onRetry={refresh}>
                  {view && (
                    <RecordDetailStack>
                      <RecordFacts
                        items={[
                          { key: "version", label: t("成员版本"), value: `${view.label} · ${t("修订")} ${view.revision} / ${view.headRevision}` },
                          {
                            key: "interval",
                            label: t("含起不含止"),
                            value: `${at(view.effectiveFrom)} — ${view.effectiveTo ? at(view.effectiveTo) : t("未结束")}`,
                          },
                          { key: "ending", label: t("版本状态"), value: t(ENDING_LABEL[view.endedBy]) },
                          { key: "mode", label: t("快照语义"), value: t(SNAPSHOT_MODE_LABEL[view.snapshotMode]) },
                          { key: "registered", label: t("实际登记时间"), value: at(view.recordedAt) },
                          { key: "observed", label: t("截至时点"), value: `${at(view.observedAt)} · ${view.timeZone}` },
                          ...(view.closedAt ? [{ key: "closedAt", label: t("组合结束时间"), value: at(view.closedAt) }] : []),
                        ]}
                      />

                      <ListSection
                        title={t("经营负责人快速总览")}
                        extra={
                          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                            <Button size="small" onClick={() => setSectionTab("roi")}>{t("投入与回本")}</Button>
                            <Button size="small" onClick={() => setSectionTab("fulfillment")}>{t("履约与独租")}</Button>
                            <Button size="small" onClick={() => jumpToAttributions(undefined, "unassigned")}>{t("待核原笔")}</Button>
                          </div>
                        }
                      >
                        <RecordFacts
                          items={[
                            {
                              key: "kpiCap",
                              label: t("已确认资本化投入（全量成员）"),
                              value: view.investment.groups.length
                                ? view.investment.groups.map(g => `${g.capitalConfirmed != null ? g.capitalConfirmed : "—"} ${g.currency}`).join(sep)
                                : t("待核实"),
                            },
                            {
                              key: "kpiPayback",
                              label: t("整套回本差额与状态"),
                              value: view.investment.groups.length
                                ? view.investment.groups.map(g =>
                                    g.wholeCompositionPayback
                                      ? `${g.wholeCompositionPayback.remaining != null ? `${g.wholeCompositionPayback.remaining} ${g.currency}` : t("待核实")}`
                                      : `${g.currency}：${t("分成员核对（不合并整套回本）")}`,
                                  ).join(sep)
                                : t("待核实"),
                            },
                            {
                              key: "kpiDepBv",
                              label: t("累计折旧 / 在册净值"),
                              value: view.investment.groups.length
                                ? view.investment.groups.map(g => `${g.lifetimeDepreciation ?? "—"} / ${g.bookValueRemaining ?? "—"} ${g.currency}`).join(sep)
                                : t("待核实"),
                            },
                            {
                              key: "kpiFul",
                              label: t("本期履约构成（足量共持 / 部分 / 独租 / 仅资金单）"),
                              value: `${view.fulfillment.samePickupBatchCoHeldCount + view.fulfillment.multiPickupCoHeldCount} / ${view.fulfillment.sameOrderPartialMembersCount} / ${view.fulfillment.soloMemberRentalCount} / ${view.fulfillment.cashOnlyHistoricalOrderCount}（${t("整套交付")}：${view.fulfillment.verifiedWholeKitCount ?? t("待核")}）`,
                            },
                            {
                              key: "kpiUnassigned",
                              label: t("待归属原笔 / 服务期待调成员"),
                              value: `${view.unassignedSummary.reduce((s, u) => s + u.count, 0)} ${t("笔")} / ${membersWithGapAdjustment.length} ${t("名成员")}`,
                            },
                          ]}
                        />
                        {view.investment.groups.some(g => g.wholeCompositionPayback?.status === "uncovered_again") && (
                          <Alert
                            type="warning"
                            showIcon
                            title={t("回本提示：组合首次现金覆盖后因后续退款或支出再次出现回收缺口")}
                            action={
                              <Button size="small" onClick={() => setSectionTab("roi")}>
                                {t("核对回本缺口")}
                              </Button>
                            }
                          />
                        )}
                        {view.fulfillment.soloMemberRentalCount > 0
                          && view.fulfillment.samePickupBatchCoHeldCount + view.fulfillment.multiPickupCoHeldCount === 0 && (
                          <Alert
                            type="info"
                            showIcon
                            title={t("拆套经营提示：本期存在 {solo} 单成员独立出租，尚未出现全部成员足量共同持有订单", {
                              solo: view.fulfillment.soloMemberRentalCount,
                            })}
                            action={
                              <Button size="small" onClick={() => setSectionTab("fulfillment")}>
                                {t("查看履约与独租")}
                              </Button>
                            }
                          />
                        )}
                      </ListSection>

                      {view.versionsInMonth.length > 1 && (
                        <Alert
                          type="info"
                          showIcon
                          title={t("本月涉及多个成员版本（共 {count} 个版本）", { count: view.versionsInMonth.length })}
                          description={
                            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                              <span>{t("换件、重组及按登记月追溯的旧版本均按各自独立半开区间核对，跨版本金额不按天数或件数猜分。")}</span>
                              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                                {view.versionsInMonth.map(item => (
                                  <Button
                                    key={item.revision}
                                    size="small"
                                    type={item.revision === view.revision ? "primary" : "default"}
                                    disabled={item.revision === view.revision}
                                    onClick={() => update({ revision: String(item.revision), month: view.month, basis: view.basis }, true)}
                                  >
                                    {`${t("修订")} ${item.revision}（${item.monthOverlap ? `${at(item.monthOverlap.startAt)} — ${at(item.monthOverlap.endAt)}` : t("旧版补登")}）`}
                                  </Button>
                                ))}
                              </div>
                            </div>
                          }
                        />
                      )}

                      {membersWithGapAdjustment.length > 0 && (
                        <ListSection title={t("已关期成员的服务期待调核对 ({count})", { count: membersWithGapAdjustment.length })}>
                          <RecordDetailStack>
                            <Alert
                              type="warning"
                              showIcon
                              title={t("检测到已关期成员相对原期间服务期投影存在金额或仅完整性（缺口）变化")}
                              description={t("固定组合页面不直接办理关期或调整；有调整权限的操作人可沿原成员期间进入关期与调整页办理，完成后返回此处刷新，已关期原版将继续保留。")}
                            />
                            <Table<CompositionAccountingMember>
                              rowKey={keyOf}
                              dataSource={membersWithGapAdjustment}
                              pagination={false}
                              scroll={{ x: "max-content" }}
                              columns={[
                                { title: t("成员"), render: (_, m) => m.source.label },
                                {
                                  title: t("变化类型"),
                                  render: (_, m) => (
                                    <DataTableStatus tone={ADJUSTMENT_TYPE_META[m.gapAdjustment.changeType].tone}>
                                      {t(ADJUSTMENT_TYPE_META[m.gapAdjustment.changeType].label)}
                                    </DataTableStatus>
                                  ),
                                },
                                {
                                  title: t("比较基准"),
                                  render: (_, m) =>
                                    m.gapAdjustment.baselineKind
                                      ? `${t(m.gapAdjustment.baselineKind === "adjusted" ? "上次含调整版" : "关期原版")} · v${m.gapAdjustment.baselineVersion ?? "—"}`
                                      : "—",
                                },
                                {
                                  title: t("服务期新增 / 消除缺口"),
                                  render: (_, m) => (
                                    <DataTableText
                                      primary={
                                        m.gapAdjustment.addedGaps.length
                                          ? `${t("新增")}：${m.gapAdjustment.addedGaps.map(c => t(gapLabel(c))).join(sep)}`
                                          : t("无新增缺口")
                                      }
                                      secondary={
                                        m.gapAdjustment.removedGaps.length
                                          ? `${t("消除")}：${m.gapAdjustment.removedGaps.map(c => t(gapLabel(c))).join(sep)}`
                                          : undefined
                                      }
                                    />
                                  ),
                                },
                                {
                                  title: t("原期间办理"),
                                  render: (_, m) =>
                                    canOpenLocation(assetPeriodLocation(m.source.kind, m.source.id)) ? (
                                      <Button size="small" onClick={() => openMemberPeriod(m, view.month, "close")}>
                                        {t(m.gapAdjustment.canAdjust ? "进入原期间调整" : "查看原期间（仅只读）")}
                                      </Button>
                                    ) : (
                                      "—"
                                    ),
                                },
                              ]}
                            />
                          </RecordDetailStack>
                        </ListSection>
                      )}

                      {!!view.memberChanges.length && (
                        <RecordDisclosure title={t("本版成员换入与换出（相对上一版）")}>
                          <Table
                            rowKey={row => `${row.kind}:${row.id}:${row.change}`}
                            dataSource={view.memberChanges}
                            pagination={false}
                            scroll={{ x: "max-content" }}
                            compactRow={
                              compact
                                ? row => (
                                    <RecordFacts
                                      items={[
                                        {
                                          key: "change",
                                          label: t("变动"),
                                          value: <DataTableStatus tone={CHANGE_META[row.change].tone}>{t(CHANGE_META[row.change].label)}</DataTableStatus>,
                                        },
                                        { key: "member", label: t("原成员"), value: `${t(row.kind === "lot" ? "经营批次" : "单件资产")} · ${row.label} · ${row.id}`, wide: true },
                                        {
                                          key: "qty",
                                          label: t("数量变动"),
                                          value: `${row.previousQuantity ?? "—"} → ${row.currentQuantity ?? "—"} ${row.unit}`,
                                        },
                                      ]}
                                    />
                                  )
                                : undefined
                            }
                            columns={[
                              {
                                title: t("变动"),
                                render: (_, row) => (
                                  <DataTableStatus tone={CHANGE_META[row.change].tone}>{t(CHANGE_META[row.change].label)}</DataTableStatus>
                                ),
                              },
                              {
                                title: t("成员"),
                                render: (_, row) => (
                                  <DataTableText
                                    primary={row.label}
                                    secondary={`${t(row.kind === "lot" ? "经营批次" : "单件资产")} · ${row.id}`}
                                  />
                                ),
                              },
                              {
                                title: t("数量变动"),
                                render: (_, row) => `${row.previousQuantity ?? "—"} → ${row.currentQuantity ?? "—"} ${row.unit}`,
                              },
                              {
                                title: t("原档案"),
                                render: (_, row) =>
                                  canOpenLocation(memberDetailLocation(row.kind, row.id)) ? (
                                    <Button type="link" onClick={() => openMemberDetail(row.kind, row.id)}>
                                      {t(row.kind === "lot" ? "查看批次" : "查看单件")}
                                    </Button>
                                  ) : (
                                    "—"
                                  ),
                              },
                            ]}
                          />
                        </RecordDisclosure>
                      )}

                      {!!view.gaps.length && (
                        <Alert
                          type="warning"
                          showIcon
                          title={t("待核原因")}
                          description={view.gaps.map(code => t(gapLabel(code))).join(sep)}
                        />
                      )}

                      <p className="muted">
                        {t("组合仅按原币种和税口径汇总已归属金额，成员表展示同源构成；组合与成员不重复计收，待归属原笔另供追溯。")}
                      </p>

                      {!view.groups.length && <Alert type="info" showIcon title={t("本月暂无可归属流水")} />}
                      {view.groups.map(group => (
                        <ListSection
                          key={group.currency + "/" + group.taxBasis}
                          title={`${group.currency} · ${t(TAX_BASIS_LABEL[group.taxBasis])}`}
                        >
                          {renderSeparatedDimensions(group)}
                        </ListSection>
                      ))}

                      {!!view.unassignedSummary.length && (
                        <RecordDisclosure title={t("本月待归属原笔分组核对 ({count} 组)", { count: view.unassignedSummary.length })}>
                          {renderUnassignedSummary(view.unassignedSummary)}
                        </RecordDisclosure>
                      )}

                      <CompositionEfficiencySection
                        view={view}
                        utilization={utilization}
                        compact={compact}
                        check={checkCurrentView}
                        onInspectMember={inspectMember}
                        onJumpToEvents={jumpToEvents}
                      />
                    </RecordDetailStack>
                  )}
                </QueryState>
              ),
            },
            {
              key: "roi",
              label: t("投资与回本"),
              children: sectionTab !== "roi" ? null : !requested ? (
                <Alert type="info" showIcon title={t("请先点击“查询”核对所选成员版本与月份")} />
              ) : (
                <QueryState loading={query.isFetching} error={query.error} onRetry={refresh}>
                  {view && (
                    <CompositionInvestmentSection
                      view={view}
                      compact={compact}
                      check={checkCurrentView}
                      onInspectMember={inspectMember}
                      onJumpToEvents={jumpToEvents}
                      onJumpToAttributions={memberKey => jumpToAttributions(memberKey)}
                    />
                  )}
                </QueryState>
              ),
            },
            {
              key: "fulfillment",
              label: t("履约与独租"),
              children: sectionTab !== "fulfillment" ? null : !requested ? (
                <Alert type="info" showIcon title={t("请先点击“查询”核对所选成员版本与月份")} />
              ) : (
                <QueryState loading={query.isFetching} error={query.error} onRetry={refresh}>
                  {view && (
                    <CompositionFulfillmentSection
                      view={view}
                      utilization={utilization}
                      compact={compact}
                      check={checkCurrentView}
                      onInspectMember={inspectMember}
                      onJumpToAttributions={memberKey => jumpToAttributions(memberKey)}
                    />
                  )}
                </QueryState>
              ),
            },
            {
              key: "attributions",
              label: t("逐笔归属核对"),
              children: sectionTab !== "attributions" ? null : !requested ? (
                <Alert type="info" showIcon title={t("请先点击“查询”核对所选成员版本与月份")} />
              ) : (
                <QueryState loading={query.isFetching} error={query.error} onRetry={refresh}>
                  {view && (
                    <CompositionAttributionSection
                      view={view}
                      compact={compact}
                      check={checkCurrentView}
                      onInspectMember={inspectMember}
                      onJumpToEvents={jumpToEvents}
                    />
                  )}
                </QueryState>
              ),
            },
            {
              key: "events",
              label: t("经营事件履历"),
              children: sectionTab !== "events" ? null : !requested ? (
                <Alert type="info" showIcon title={t("请先点击“查询”核对所选成员版本与月份")} />
              ) : (
                <QueryState loading={query.isFetching} error={query.error} onRetry={refresh}>
                  {view && (
                    <CompositionEventsSection
                      view={view}
                      compact={compact}
                      check={checkCurrentView}
                      preset={eventsPreset}
                      onClearPreset={() => setEventsPreset(undefined)}
                      onInspectMember={inspectMember}
                      onJumpToAttributions={memberKey => jumpToAttributions(memberKey)}
                    />
                  )}
                </QueryState>
              ),
            },
            {
              key: "members",
              label: t("成员横向对比"),
              children: sectionTab !== "members" ? null : !requested ? (
                <Alert type="info" showIcon title={t("请先点击“查询”核对所选成员版本与月份")} />
              ) : (
                <QueryState loading={query.isFetching} error={query.error} onRetry={refresh}>
                  {view && (
                    <RecordDetailStack>
                      <Alert
                        type="info"
                        showIcon
                        title={t("同一受权事务批量读取的成员横向对比")}
                        description={t("利用率由组合批量读口统一观察时点与营业时区返回，禁止把成员时长跨件相加；部分数量批次不拆算利用率。")}
                      />
                      <ListFilterBar>
                        <ListFilterItem label={t("按待核状态筛选成员")}>
                          <Select
                            allowClear
                            placeholder={t("全部成员")}
                            aria-label={t("按待核状态筛选成员")}
                            value={memberGapFilter}
                            options={[
                              { value: "__unassigned__", label: t("含待归属原笔") },
                              { value: "__gap_adj__", label: t("含关期金额或仅缺口待调") },
                              ...view.gaps.map(code => ({ value: code, label: t(gapLabel(code)) })),
                            ]}
                            onChange={setMemberGapFilter}
                          />
                        </ListFilterItem>
                      </ListFilterBar>
                      <Table<CompositionAccountingMember>
                        rowKey={keyOf}
                        dataSource={filteredMembers}
                        pagination={false}
                        scroll={{ x: "max-content" }}
                        compactRow={
                          compact
                            ? row => {
                                const utilState = utilization.byMember.get(keyOf(row));
                                return (
                                  <RecordFacts
                                    items={[
                                      {
                                        key: "member",
                                        label: t("经营对象"),
                                        value: `${t(row.source.kind === "lot" ? "经营批次" : "单件资产")} · ${row.source.label} · ${row.source.id}`,
                                        wide: true,
                                      },
                                      { key: "qty", label: t("入组数量 / 原来源数量"), value: `${row.quantity} / ${row.source.quantity} ${row.source.unit}` },
                                      { key: "rent", label: t("归属租金"), value: renderMemberGroupLines(row, g => g.amounts.rent) },
                                      { key: "maint", label: t("养护费用"), value: renderMemberGroupLines(row, g => g.expenseBreakdown.maintenanceExpense) },
                                      { key: "otherExp", label: t("其他经营费用"), value: renderMemberGroupLines(row, g => g.expenseBreakdown.otherExpense) },
                                      { key: "contrib", label: t("经营贡献"), value: renderMemberGroupLines(row, g => g.amounts.contribution) },
                                      { key: "dep", label: t("管理折旧"), value: renderMemberGroupLines(row, g => g.amounts.depreciation) },
                                      { key: "afterDep", label: t("折旧后贡献"), value: renderMemberGroupLines(row, g => g.amounts.afterDepreciation) },
                                      { key: "netCash", label: t("经营净现金贡献"), value: renderMemberGroupLines(row, g => g.amounts.netCash) },
                                      { key: "util", label: t("成员覆盖与闲置/养护"), value: <CompositionMemberUtilizationCell state={utilState} />, wide: true },
                                      {
                                        key: "unassigned",
                                        label: t("待核与待归属"),
                                        value: `${t("待归属 {count} 笔", { count: row.unassigned.length })}${row.gaps.length ? ` · ${row.gaps.map(code => t(gapLabel(code))).join(sep)}` : ""}`,
                                        wide: true,
                                      },
                                      {
                                        key: "actions",
                                        label: t("操作"),
                                        wide: true,
                                        value: (
                                          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                                            <Button size="small" onClick={() => jumpToAttributions(keyOf(row))}>
                                              {t("逐笔核对")}
                                            </Button>
                                            <Button size="small" onClick={() => inspectMember(keyOf(row))}>
                                              {t("查看明细")}
                                            </Button>
                                            <Button size="small" onClick={() => jumpToEvents({ memberKey: keyOf(row) })}>
                                              {t("经营事件")}
                                            </Button>
                                            {canOpenLocation(memberDetailLocation(row.source.kind, row.source.id)) && (
                                              <Button size="small" onClick={() => openMemberDetail(row.source.kind, row.source.id)}>
                                                {t(row.source.kind === "lot" ? "查看批次" : "查看单件")}
                                              </Button>
                                            )}
                                            {canOpenLocation(assetPeriodLocation(row.source.kind, row.source.id)) && (
                                              <Button size="small" onClick={() => openMemberPeriod(row, view.month)}>
                                                {t("原期间")}
                                              </Button>
                                            )}
                                          </div>
                                        ),
                                      },
                                    ]}
                                  />
                                );
                              }
                            : undefined
                        }
                        columns={[
                          {
                            title: t("成员与数量"),
                            render: (_, row) => (
                              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                                <DataTableText
                                  primary={row.source.label}
                                  secondary={`${t(row.source.kind === "lot" ? "经营批次" : "单件资产")} · ${row.quantity}/${row.source.quantity} ${row.source.unit} · ${row.source.id}`}
                                />
                                {row.gapAdjustment.changeType !== "none" && (
                                  <DataTableStatus tone={ADJUSTMENT_TYPE_META[row.gapAdjustment.changeType].tone}>
                                    {t(ADJUSTMENT_TYPE_META[row.gapAdjustment.changeType].label)}
                                  </DataTableStatus>
                                )}
                              </div>
                            ),
                          },
                          { title: t("归属租金"), render: (_, row) => renderMemberGroupLines(row, g => g.amounts.rent) },
                          { title: t("养护费用"), render: (_, row) => renderMemberGroupLines(row, g => g.expenseBreakdown.maintenanceExpense) },
                          { title: t("其他经营费用"), render: (_, row) => renderMemberGroupLines(row, g => g.expenseBreakdown.otherExpense) },
                          { title: t("经营贡献"), render: (_, row) => renderMemberGroupLines(row, g => g.amounts.contribution) },
                          { title: t("管理折旧"), render: (_, row) => renderMemberGroupLines(row, g => g.amounts.depreciation) },
                          { title: t("折旧后贡献"), render: (_, row) => renderMemberGroupLines(row, g => g.amounts.afterDepreciation) },
                          { title: t("经营净现金贡献"), render: (_, row) => renderMemberGroupLines(row, g => g.amounts.netCash) },
                          {
                            title: t("成员覆盖与闲置/养护"),
                            render: (_, row) => <CompositionMemberUtilizationCell state={utilization.byMember.get(keyOf(row))} />,
                          },
                          {
                            title: t("待核"),
                            render: (_, row) => (
                              <DataTableText
                                primary={row.unassigned.length ? t("待归属 {count} 笔", { count: row.unassigned.length }) : t("无待归属")}
                                secondary={row.gaps.map(code => t(gapLabel(code))).slice(0, 3).join(sep) || undefined}
                              />
                            ),
                          },
                          {
                            title: t("追溯"),
                            render: (_, row) => (
                              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                                <Button size="small" onClick={() => jumpToAttributions(keyOf(row))}>
                                  {t("逐笔核对")}
                                </Button>
                                <Button
                                  size="small"
                                  type={selectedMemberKey === keyOf(row) ? "primary" : "default"}
                                  onClick={() => inspectMember(keyOf(row))}
                                >
                                  {t("明细")}
                                </Button>
                                <Button size="small" onClick={() => jumpToEvents({ memberKey: keyOf(row) })}>
                                  {t("经营事件")}
                                </Button>
                                {canOpenLocation(memberDetailLocation(row.source.kind, row.source.id)) && (
                                  <Button size="small" onClick={() => openMemberDetail(row.source.kind, row.source.id)}>
                                    {t(row.source.kind === "lot" ? "批次" : "单件")}
                                  </Button>
                                )}
                                {canOpenLocation(assetPeriodLocation(row.source.kind, row.source.id)) && (
                                  <Button size="small" onClick={() => openMemberPeriod(row, view.month)}>
                                    {t("原期间")}
                                  </Button>
                                )}
                              </div>
                            ),
                          },
                        ]}
                      />
                    </RecordDetailStack>
                  )}
                </QueryState>
              ),
            },
            {
              key: "drilldown",
              label: t("成员原账与覆盖钻取"),
              children: sectionTab !== "drilldown" ? null : !requested ? (
                <Alert type="info" showIcon title={t("请先点击“查询”核对所选成员版本与月份")} />
              ) : (
                <QueryState loading={query.isFetching} error={query.error} onRetry={refresh}>
                  {view && (
                    <ListSection
                      title={t("成员原账与覆盖钻取")}
                      controls={
                        <Select
                          aria-label={t("成员原账")}
                          showSearch={{ optionFilterProp: "label" }}
                          value={selectedMemberKey}
                          options={view.members.map(row => ({
                            value: keyOf(row),
                            label: `${row.source.label} · ${row.source.id}`,
                          }))}
                          onChange={nextMember => update({ member: nextMember, revision: String(view.revision), month: view.month, basis: view.basis }, true, true)}
                        />
                      }
                      extra={
                        member && (
                          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                            <Button onClick={() => jumpToAttributions(keyOf(member))}>{t("逐笔核对")}</Button>
                            <Button onClick={() => jumpToEvents({ memberKey: keyOf(member) })}>{t("经营事件")}</Button>
                            {canOpenLocation(memberDetailLocation(member.source.kind, member.source.id)) && (
                              <Button onClick={() => openMemberDetail(member.source.kind, member.source.id)}>
                                {t(member.source.kind === "lot" ? "查看经营批次" : "查看单件资产")}
                              </Button>
                            )}
                            {canOpenLocation(assetPeriodLocation(member.source.kind, member.source.id)) && (
                              <Button onClick={() => openMemberPeriod(member, view.month)}>{t("经营核对")}</Button>
                            )}
                          </div>
                        )
                      }
                    >
                      {member && (
                        <RecordDetailStack>
                          <RecordFacts
                            items={[
                              {
                                key: "source",
                                label: t("经营对象"),
                                value: [t(member.source.kind === "lot" ? "经营批次" : "单件资产"), member.source.label, member.source.id].join(" · "),
                              },
                              {
                                key: "quantity",
                                label: t("入组数量 / 原来源数量"),
                                value: `${member.quantity} / ${member.source.quantity} ${member.source.unit}`,
                              },
                              {
                                key: "period",
                                label: t("本月成员区间"),
                                value: member.interval ? `${at(member.interval.startAt)} — ${at(member.interval.endAt)}` : "—",
                              },
                              ...(member.memberExitedAt ? [{ key: "exitedAt", label: t("成员实际退出时间"), value: at(member.memberExitedAt) }] : []),
                              ...(member.lotRestructuredAt ? [{ key: "lotRestruct", label: t("批次拆并终止时间"), value: at(member.lotRestructuredAt) }] : []),
                              {
                                key: "version",
                                label: t("关期版本"),
                                value: member.periodVersion ?? (member.gaps.includes("not_closed") ? t("未关期") : "—"),
                              },
                              { key: "cutoff", label: t("截至时点"), value: member.observedAt ? at(member.observedAt) : "—" },
                              {
                                key: "postCutoff",
                                label: t("期末后来源修订"),
                                value: t(member.changedAfterCutoff ? "是（建议复核历史快照）" : "否"),
                              },
                              {
                                key: "gapAdj",
                                label: t("服务期关期调整核对"),
                                value: (
                                  <DataTableStatus tone={ADJUSTMENT_TYPE_META[member.gapAdjustment.changeType].tone}>
                                    {t(ADJUSTMENT_TYPE_META[member.gapAdjustment.changeType].label)}
                                  </DataTableStatus>
                                ),
                              },
                              {
                                key: "gaps",
                                label: t("待核原因"),
                                value: member.gaps.map(code => t(gapLabel(code))).join(sep) || "—",
                              },
                            ]}
                          />

                          {member.gapAdjustment.changeType !== "none" && (
                            <Alert
                              type="info"
                              showIcon
                              title={t("相对上次关期/调整版存在服务期待调变化（{type}）", {
                                type: t(ADJUSTMENT_TYPE_META[member.gapAdjustment.changeType].label),
                              })}
                              description={[
                                member.gapAdjustment.addedGaps.length
                                  ? `${t("本次新增缺口")}：${member.gapAdjustment.addedGaps.map(c => t(gapLabel(c))).join(sep)}`
                                  : "",
                                member.gapAdjustment.removedGaps.length
                                  ? `${t("本次不再列示的缺口")}：${member.gapAdjustment.removedGaps.map(c => t(gapLabel(c))).join(sep)}`
                                  : "",
                                member.gapAdjustment.pendingAmountEntries > 0
                                  ? t("待调金额分录 {count} 笔", { count: member.gapAdjustment.pendingAmountEntries })
                                  : t("无金额差异，仅完整性缺口变化"),
                              ].filter(Boolean).join(" · ")}
                              action={
                                canOpenLocation(assetPeriodLocation(member.source.kind, member.source.id)) ? (
                                  <Button size="small" onClick={() => openMemberPeriod(member, view.month, "close")}>
                                    {t(member.gapAdjustment.canAdjust ? "进入原期间调整" : "查看原期间（仅只读）")}
                                  </Button>
                                ) : undefined
                              }
                            />
                          )}

                          <Tabs
                            className="uxd-section-tabs"
                            defaultActiveKey="entries"
                            items={[
                              {
                                key: "entries",
                                label: t("归属明细 ({count})", { count: member.entries.length }),
                                children: renderEntries(member.entries.map(entry => ({ entry }))),
                              },
                              {
                                key: "unassigned",
                                label: t("待归属原笔 ({count})", { count: member.unassigned.length }),
                                children: member.unassigned.length
                                  ? renderEntries(member.unassigned)
                                  : <Alert type="info" showIcon title={t("本成员本月无待归属原笔")} />,
                              },
                              {
                                key: "utilization",
                                label: t("成员利用率覆盖"),
                                children: <CompositionMemberUtilizationDetail state={selectedMemberUtil} canRead={canCheckUtil} />,
                              },
                            ]}
                          />
                        </RecordDetailStack>
                      )}
                    </ListSection>
                  )}
                </QueryState>
              ),
            },
            {
              key: "trend",
              label: t("跨期趋势与对比"),
              children: sectionTab !== "trend" ? null : (
                <CompositionTrendSection
                  context={context}
                  data={data}
                  defaultMonth={month}
                  defaultBasis={basis ?? "current"}
                  compact={compact}
                  check={check}
                  onDrilldown={(targetMonth, targetRevision, targetBasis) => {
                    update(
                      { revision: String(targetRevision), month: targetMonth, basis: targetBasis, section: "overview" },
                      true,
                    );
                  }}
                />
              ),
            },
          ]}
        />
      </RecordDetailStack>
    </ListSection>
  );
}
