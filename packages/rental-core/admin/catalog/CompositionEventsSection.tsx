/**
 * 固定组合经营事件履历与原件追溯组件（REX-ALC-01 / 03 / 04 / 06）。
 * 完全复用当次受权查询返回的同源事件投影，不发起重复加载，不另建独立事件账：
 * - 原始历史业务事件与当前分析观察严格分离，绝不伪造缺失的登记时间或精确时刻；
 * - 组合重组事件展开真实换入、换出与数量调整成员；
 * - 所有筛选条件（范围、类别、成员、月份、按发生/登记月、证据状态）同步至 URL 参数，跨页返回自动恢复且与服务端筛选导出一致；
 * - 默认分页 20 条（可选 20 / 50 / 100），遵循常规列表分页约束。
 */
import { useEffect, useMemo } from "react";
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
  COMPOSITION_EVENT_CATEGORIES,
  COMPOSITION_EVENT_EVIDENCE_STATUSES,
  COMPOSITION_EVENT_MONTH_FIELDS,
  COMPOSITION_EVENT_SCOPES,
  type CompositionAccountingView,
  type CompositionEventCategory,
  type CompositionEventEvidenceStatus,
  type CompositionEventMonthField,
  type CompositionEventScope,
  type CompositionOperatingEvent,
  type CompositionTaxBasis,
} from "@rental-os/rental-core";
import { OrderMoney } from "../orders/OrderDetailSummary";
import { rentalOrderLocation } from "../orders/pages";
import { rentalWorkOrderLocation } from "../work-orders/pages";
import { accountingGap, accountingMetrics } from "./asset-accounting-messages";
import { assetPeriodLocation, RENTAL_CATALOG_PAGES, rentalAssetLocation } from "./pages";

export interface CompositionEventsFilterPreset {
  memberKey?: string;
  category?: CompositionEventCategory;
  scope?: CompositionEventScope;
  evidenceStatus?: CompositionEventEvidenceStatus;
  month?: string;
  monthField?: CompositionEventMonthField;
}

const CATEGORY_META: Record<CompositionEventCategory, { label: string; tone: DataTableStatusTone }> = {
  composition_registered: { label: "组合首次登记", tone: "success" },
  composition_revised: { label: "成员换件/重组", tone: "info" },
  composition_closed: { label: "组合关闭", tone: "neutral" },
  member_lifecycle: { label: "成员取得/启用", tone: "neutral" },
  rent_recognized: { label: "归属租金/核减", tone: "success" },
  cash_movement: { label: "收款/退款/冲回", tone: "info" },
  maintenance_expense: { label: "维修养护费用", tone: "warning" },
  other_expense: { label: "其他经营费用", tone: "neutral" },
  depreciation_impairment: { label: "折旧/减值", tone: "neutral" },
  disposal: { label: "处置与处置回款", tone: "warning" },
  period_close_adjustment: { label: "关期与历史调整", tone: "warning" },
  payback_milestone: { label: "现金覆盖里程碑", tone: "success" },
};

const SCOPE_LABELS: Record<CompositionEventScope, string> = {
  composition_structure: "组合结构",
  composition_period: "组合有效期",
  member_lifecycle: "成员生命周期",
};

const EVIDENCE_META: Record<CompositionEventEvidenceStatus, { label: string; tone: DataTableStatusTone }> = {
  verified: { label: "已核", tone: "success" },
  unassigned: { label: "待归属", tone: "warning" },
  incomplete: { label: "待核缺口", tone: "error" },
};

const MONTH_FIELD_LABELS: Record<CompositionEventMonthField, string> = {
  occurred: "按经营发生月筛选",
  recorded: "按登记月份筛选",
};

const SOURCE_LABELS: Record<CompositionOperatingEvent["sourceType"], string> = {
  composition: "固定组合履历",
  order: "原订单",
  receipt: "采购/接收单",
  work_order: "维修养护工单",
  transport: "运输成本",
  depreciation: "折旧政策",
  disposal: "资产退出与处置",
  partner: "合作结算",
  period_event: "经营期间记录",
  profile: "资产经营档案",
};

const TAX_LABELS: Record<CompositionTaxBasis, string> = {
  tax_included: "含税",
  tax_excluded: "未税",
  exempt: "免税",
  unspecified: "未指定",
};

const DETAIL_LABELS: Record<string, string> = {
  register: "首次登记组合及成员区间",
  revise: "成员换入/换出或数量重组",
  metadata_revised: "仅修订组合名称或说明（成员未变）",
  close: "结束固定组合",
  activated: "成员正式启用",
  capital_confirmed: "确认资本化投入",
  rent_reduction: "正式租金核减",
  period_closed: "原成员期间关期",
  period_adjusted: "原成员期间关期调整",
  disposal_receivable_confirmed: "确认实物处置应收（不计已收现金）",
  disposal_received: "收到实际处置回款",
  disposal_refunded: "发生处置退款",
  covered: "首次达成现金覆盖（当日历史快照）",
  uncovered_again: "首次覆盖后因后续退款或支出再次出现缺口",
};

function describeDetail(event: CompositionOperatingEvent, t: (key: string) => string, sep: string): string {
  const base = Object.hasOwn(DETAIL_LABELS, event.detailCode)
    ? t(DETAIL_LABELS[event.detailCode])
    : Object.hasOwn(accountingMetrics, event.detailCode)
      ? t(accountingMetrics[event.detailCode as keyof typeof accountingMetrics])
      : event.detailCode.startsWith("exit_")
        ? `${t("实物退出交接")}（${event.detailCode.slice(5)}）`
        : event.detailCode;
  if (event.memberChanges && event.memberChanges.length > 0) {
    const swaps = event.memberChanges.filter(c => c.change !== "retained");
    if (swaps.length > 0) {
      const swapDesc = swaps
        .map(c =>
          `${t(c.change === "added" ? "换入" : c.change === "removed" ? "换出" : "数量调整")} ${c.label}（${c.previousQuantity ?? "—"}→${c.currentQuantity ?? "—"} ${c.unit}）`,
        )
        .join(sep);
      return `${base}：${swapDesc}`;
    }
  }
  return base;
}

export function CompositionEventsSection({
  view,
  compact,
  check,
  preset,
  onClearPreset,
  onInspectMember,
  onJumpToAttributions,
}: {
  view: CompositionAccountingView;
  compact: boolean;
  check(): void;
  preset?: CompositionEventsFilterPreset;
  onClearPreset?(): void;
  onInspectMember(memberKey: string): void;
  onJumpToAttributions?(memberKey?: string): void;
}) {
  const { t, locale } = useLocale();
  const host = useCorePageHost();
  const [params, setParams] = useSearchParams();
  const sep = locale === "en-US" ? ", " : "、";
  const clock = new Intl.DateTimeFormat(locale, { timeZone: view.timeZone, dateStyle: "medium", timeStyle: "short" });
  const at = (iso: string | null) => (iso && Number.isFinite(Date.parse(iso)) ? clock.format(new Date(iso)) : null);

  const scopeFilter = COMPOSITION_EVENT_SCOPES.find(s => s === params.get("evScope"));
  const categoryFilter = COMPOSITION_EVENT_CATEGORIES.find(c => c === params.get("evCat"));
  const memberFilter = params.get("evMember") || undefined;
  const monthFilter = params.get("evMonth") || undefined;
  const monthField: CompositionEventMonthField =
    COMPOSITION_EVENT_MONTH_FIELDS.find(f => f === params.get("evMonthBy")) ?? "occurred";
  const statusFilter = COMPOSITION_EVENT_EVIDENCE_STATUSES.find(s => s === params.get("evStatus"));
  const currentPage = Math.max(1, Number(params.get("evPage") ?? "1") || 1);

  useEffect(() => {
    if (!preset) return;
    const next = new URLSearchParams(params);
    const apply = (key: string, val?: string) => {
      if (val) next.set(key, val);
      else next.delete(key);
    };
    apply("evScope", preset.scope);
    apply("evCat", preset.category);
    apply("evMember", preset.memberKey);
    apply("evMonth", preset.month);
    apply("evMonthBy", preset.monthField);
    apply("evStatus", preset.evidenceStatus);
    next.delete("evPage");
    setParams(next, { replace: true });
    onClearPreset?.();
  }, [preset]); // eslint-disable-line react-hooks/exhaustive-deps

  const setFilter = (key: string, value: string | undefined) => {
    check();
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    next.delete("evPage");
    setParams(next, { replace: true });
  };

  const setPage = (page: number) => {
    check();
    const next = new URLSearchParams(params);
    if (page > 1) next.set("evPage", String(page));
    else next.delete("evPage");
    setParams(next, { replace: true });
  };

  const resetFilters = () => {
    check();
    const next = new URLSearchParams(params);
    for (const k of ["evScope", "evCat", "evMember", "evMonth", "evMonthBy", "evStatus", "evPage"]) next.delete(k);
    setParams(next, { replace: true });
    onClearPreset?.();
  };

  const months = useMemo(() => {
    const list = new Set<string>();
    for (const e of view.events) {
      if (monthField === "recorded") {
        if (e.recordedMonth) list.add(e.recordedMonth);
      } else {
        list.add(e.month);
      }
    }
    return [...list].sort((a, b) => b.localeCompare(a));
  }, [view.events, monthField]);

  const memberOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of view.members) {
      map.set(`${m.source.kind}:${m.source.id}`, m.source.label);
    }
    for (const ev of view.events) {
      if (ev.memberKind && ev.memberId) {
        const k = `${ev.memberKind}:${ev.memberId}`;
        if (!map.has(k)) map.set(k, ev.memberLabel ?? ev.memberId);
      }
    }
    return [...map.entries()].map(([value, label]) => ({ value, label }));
  }, [view.events, view.members]);

  const filtered = useMemo(
    () =>
      view.events.filter(ev => {
        if (scopeFilter && ev.scope !== scopeFilter) return false;
        if (categoryFilter && ev.category !== categoryFilter) return false;
        if (memberFilter) {
          const evKey = ev.memberKind && ev.memberId ? `${ev.memberKind}:${ev.memberId}` : "";
          if (evKey !== memberFilter) return false;
        }
        if (monthFilter) {
          const targetMonth = monthField === "recorded" ? ev.recordedMonth : ev.month;
          if (targetMonth !== monthFilter) return false;
        }
        if (statusFilter && ev.evidenceStatus !== statusFilter) return false;
        return true;
      }),
    [view.events, scopeFilter, categoryFilter, memberFilter, monthFilter, monthField, statusFilter],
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

  const renderOccurred = (ev: CompositionOperatingEvent) => {
    const exact = at(ev.occurredAt);
    return exact ? `${ev.month} · ${exact}` : `${ev.occurredDate}（${t("仅日期依据")}）`;
  };

  const renderRecorded = (ev: CompositionOperatingEvent) => {
    const exact = at(ev.recordedAt);
    return exact && ev.recordedMonth ? `${ev.recordedMonth} · ${exact}` : t("原件未单独记录登记时间");
  };

  const renderOriginAction = (ev: CompositionOperatingEvent) => {
    const buttons: Array<{ key: string; label: string; onClick: () => void }> = [];
    if (ev.sourceType === "order") {
      const loc = rentalOrderLocation(ev.sourceId);
      if (canOpen(loc)) {
        buttons.push({ key: "order", label: t("查看原订单"), onClick: () => navigateTo(loc) });
      }
    } else if (ev.sourceType === "work_order") {
      const loc = rentalWorkOrderLocation(ev.sourceId);
      if (canOpen(loc)) {
        buttons.push({ key: "wo", label: t("查看工单"), onClick: () => navigateTo(loc) });
      }
    } else if (ev.sourceType === "partner") {
      const loc: CorePageLocation = { coreId: "rental", pageId: "partner-agreement", params: { agreementId: ev.sourceId } };
      if (canOpen(loc)) buttons.push({ key: "partner", label: t("查看合作协议"), onClick: () => navigateTo(loc,
        ev.detailCode === "expensePaid" ? { tab: "payments" } : { tab: "bills", month: ev.month }) });
    } else if (ev.sourceType === "disposal") {
      const loc: CorePageLocation = {
        coreId: "rental",
        pageId: RENTAL_CATALOG_PAGES.exitDetail.id,
        params: { exitId: ev.sourceId },
      };
      if (canOpen(loc)) {
        buttons.push({ key: "exit", label: t("查看处置单"), onClick: () => navigateTo(loc) });
      }
    }
    if (ev.memberKind && ev.memberId) {
      if (onJumpToAttributions) {
        buttons.push({
          key: "attr",
          label: t("逐笔核对"),
          onClick: () => onJumpToAttributions(`${ev.memberKind}:${ev.memberId}`),
        });
      }
      const targetLoc: CorePageLocation =
        ev.memberKind === "asset"
          ? rentalAssetLocation(ev.memberId)
          : { coreId: "rental", pageId: RENTAL_CATALOG_PAGES.operatingLotDetail.id, params: { lotId: ev.memberId } };
      if (canOpen(targetLoc)) {
        buttons.push({
          key: "member",
          label: t(ev.memberKind === "lot" ? "批次" : "单件"),
          onClick: () => navigateTo(targetLoc),
        });
      }
      const periodLoc = assetPeriodLocation(ev.memberKind, ev.memberId);
      if (canOpen(periodLoc)) {
        buttons.push({
          key: "period",
          label: t("原期间"),
          onClick: () =>
            navigateTo(periodLoc, {
              month: ev.month,
              tab: ev.category === "period_close_adjustment" ? "close" : view.basis === "current" ? "preview" : view.basis,
            }),
        });
      }
      if (ev.scope === "composition_period") {
        buttons.push({
          key: "drill",
          label: t("明细"),
          onClick: () => onInspectMember(`${ev.memberKind}:${ev.memberId}`),
        });
      }
    }
    if (!buttons.length) return "—";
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

  const hasFilter = Boolean(scopeFilter || categoryFilter || memberFilter || monthFilter || statusFilter || params.has("evMonthBy"));

  return (
    <RecordDetailStack>
      <Alert
        type="info"
        showIcon
        title={t("固定组合经营事件履历（仅追溯历史事实，不与组合汇总重复相加）")}
        description={t(view.eventsRangeNote)}
      />

      <ListFilterBar>
        <ListFilterItem label={t("事件范围")}>
          <Select
            allowClear
            placeholder={t("全部范围")}
            aria-label={t("事件范围")}
            value={scopeFilter}
            options={COMPOSITION_EVENT_SCOPES.map(value => ({ value, label: t(SCOPE_LABELS[value]) }))}
            onChange={v => setFilter("evScope", v)}
          />
        </ListFilterItem>
        <ListFilterItem label={t("事件类别")}>
          <Select
            allowClear
            placeholder={t("全部类别")}
            aria-label={t("事件类别")}
            value={categoryFilter}
            options={COMPOSITION_EVENT_CATEGORIES.map(value => ({ value, label: t(CATEGORY_META[value].label) }))}
            onChange={v => setFilter("evCat", v)}
          />
        </ListFilterItem>
        <ListFilterItem label={t("成员")}>
          <Select
            allowClear
            placeholder={t("全部成员")}
            aria-label={t("成员")}
            value={memberFilter}
            options={memberOptions}
            onChange={v => setFilter("evMember", v)}
          />
        </ListFilterItem>
        <ListFilterItem label={t("月份口径")}>
          <Select
            aria-label={t("月份口径")}
            value={monthField}
            options={COMPOSITION_EVENT_MONTH_FIELDS.map(value => ({ value, label: t(MONTH_FIELD_LABELS[value]) }))}
            onChange={v => setFilter("evMonthBy", v)}
          />
        </ListFilterItem>
        <ListFilterItem label={t("月份")}>
          <Select
            allowClear
            placeholder={t("全部月份")}
            aria-label={t("月份")}
            value={monthFilter}
            options={months.map(m => ({ value: m, label: m }))}
            onChange={v => setFilter("evMonth", v)}
          />
        </ListFilterItem>
        <ListFilterItem label={t("证据状态")}>
          <Select
            allowClear
            placeholder={t("全部状态")}
            aria-label={t("证据状态")}
            value={statusFilter}
            options={COMPOSITION_EVENT_EVIDENCE_STATUSES.map(value => ({ value, label: t(EVIDENCE_META[value].label) }))}
            onChange={v => setFilter("evStatus", v)}
          />
        </ListFilterItem>
        {hasFilter && (
          <ListFilterItem kind="action">
            <Button onClick={resetFilters}>{t("清除筛选")}</Button>
          </ListFilterItem>
        )}
      </ListFilterBar>

      <ListSection title={t("经营事件清单 ({shown} / {total})", { shown: filtered.length, total: view.events.length })}>
        {!filtered.length ? (
          <Alert type="info" showIcon title={t("当前筛选条件下暂无经营事件")} />
        ) : (
          <Table<CompositionOperatingEvent>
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
                ? ev => (
                    <RecordFacts
                      items={[
                        {
                          key: "cat",
                          label: t("类别与范围"),
                          value: (
                            <span style={{ display: "inline-flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                              <DataTableStatus tone={CATEGORY_META[ev.category].tone}>{t(CATEGORY_META[ev.category].label)}</DataTableStatus>
                              <DataTableStatus tone="neutral">{t(SCOPE_LABELS[ev.scope])}</DataTableStatus>
                              <DataTableStatus tone={EVIDENCE_META[ev.evidenceStatus].tone}>{t(EVIDENCE_META[ev.evidenceStatus].label)}</DataTableStatus>
                            </span>
                          ),
                          wide: true,
                        },
                        { key: "detail", label: t("事实说明"), value: describeDetail(ev, t, sep), wide: true },
                        { key: "occ", label: t("实际发生时间"), value: renderOccurred(ev) },
                        { key: "rec", label: t("登记时间"), value: renderRecorded(ev) },
                        {
                          key: "member",
                          label: t("所属成员 / 版本"),
                          value: [
                            ev.memberLabel ?? t("整套组合"),
                            ev.revision ? `${t("修订")} ${ev.revision}` : null,
                          ].filter(Boolean).join(" · "),
                        },
                        {
                          key: "amount",
                          label: t("金额"),
                          value: ev.amount != null && ev.currency
                            ? (
                              <span>
                                <OrderMoney value={ev.amount} currency={ev.currency} />
                                {ev.taxBasis ? `（${t(TAX_LABELS[ev.taxBasis])}）` : ""}
                              </span>
                            )
                            : "—",
                        },
                        {
                          key: "src",
                          label: t("原始凭证"),
                          value: `${t(SOURCE_LABELS[ev.sourceType])} · ${ev.sourceId}${ev.sourceRevision ? ` · r${ev.sourceRevision}` : ""}`,
                          wide: true,
                        },
                        ...(ev.evidenceGaps.length
                          ? [{ key: "gaps", label: t("待核说明"), value: ev.evidenceGaps.map(c => t(accountingGap(c))).join(sep), wide: true }]
                          : []),
                        { key: "action", label: t("原件追溯"), value: renderOriginAction(ev), wide: true },
                      ]}
                    />
                  )
                : undefined
            }
            columns={[
              {
                title: t("发生 / 登记时间"),
                render: (_, ev) => (
                  <DataTableText
                    primary={renderOccurred(ev)}
                    secondary={`${t("登记")}：${renderRecorded(ev)}`}
                  />
                ),
              },
              {
                title: t("类别与范围"),
                render: (_, ev) => (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <DataTableStatus tone={CATEGORY_META[ev.category].tone}>{t(CATEGORY_META[ev.category].label)}</DataTableStatus>
                    <DataTableStatus tone="neutral">{t(SCOPE_LABELS[ev.scope])}</DataTableStatus>
                  </div>
                ),
              },
              {
                title: t("成员 / 组合版本"),
                render: (_, ev) => (
                  <DataTableText
                    primary={ev.memberLabel ?? t("整套组合")}
                    secondary={[
                      ev.memberKind ? t(ev.memberKind === "lot" ? "经营批次" : "单件资产") : null,
                      ev.revision ? `${t("修订")} ${ev.revision}` : null,
                    ].filter(Boolean).join(" · ") || undefined}
                  />
                ),
              },
              {
                title: t("事实与凭证"),
                render: (_, ev) => (
                  <DataTableText
                    primary={describeDetail(ev, t, sep)}
                    secondary={`${t(SOURCE_LABELS[ev.sourceType])} · ${ev.sourceId}${ev.sourceRevision ? ` · r${ev.sourceRevision}` : ""}`}
                  />
                ),
              },
              {
                title: t("金额与税口径"),
                render: (_, ev) =>
                  ev.amount != null && ev.currency ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                      <OrderMoney value={ev.amount} currency={ev.currency} />
                      {ev.taxBasis && <span>{t(TAX_LABELS[ev.taxBasis])}</span>}
                    </div>
                  ) : (
                    "—"
                  ),
              },
              {
                title: t("证据完整性"),
                render: (_, ev) => (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <DataTableStatus tone={EVIDENCE_META[ev.evidenceStatus].tone}>{t(EVIDENCE_META[ev.evidenceStatus].label)}</DataTableStatus>
                    {ev.evidenceGaps.length > 0 && (
                      <DataTableText primary={ev.evidenceGaps.slice(0, 2).map(c => t(accountingGap(c))).join(sep)} />
                    )}
                  </div>
                ),
              },
              {
                title: t("追溯"),
                render: (_, ev) => renderOriginAction(ev),
              },
            ]}
          />
        )}
      </ListSection>
    </RecordDetailStack>
  );
}
