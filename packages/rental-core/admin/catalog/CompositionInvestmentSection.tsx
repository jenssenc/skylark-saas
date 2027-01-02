/**
 * 固定组合三口径投资回报与现金回收分析组件（REX-ALC-01 / 03 / 06）。
 * 严格区分三种经营口径：
 * 1) 组合有效期间累计经营与关联资金（逐段核对历史数量，含入组前预收/离组后收退，绝不含组套前、离组后或组合关闭后独立经营收支）；
 * 2) 成员完整生命周期投入、净值、处置与现金覆盖（明确披露总成员分母、每项指标覆盖度与分税口径拆解）；
 * 3) 整套现金回本日期（仅在无真实成员结构变化、无组套前投入与独立现金、全量同币种、且仅使用可证明归属于该组合的真实资金事件时出具，保留首次回本当日快照）。
 */
import { corePageKey, resolveCorePageLocation, type CorePageLocation } from "@rental-os/core-contracts";
import { useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import {
  Alert,
  Button,
  DataTableStatus,
  DataTableText,
  ListSection,
  RecordDetailStack,
  RecordDisclosure,
  RecordFacts,
  Table,
  type DataTableStatusTone,
} from "@rental-os/platform-admin/ui";
import type {
  AssetPayback,
  CompositionAccountingView,
  CompositionCapitalPaymentStatus,
  CompositionExitedMemberSummary,
  CompositionInvestmentCoverageKey,
  CompositionInvestmentGroup,
  CompositionInvestmentTaxBasisRow,
  CompositionMemberInvestment,
  CompositionTaxBasis,
  CompositionVersionTransitionSummary,
  CompositionWindowCoverageKey,
} from "@rental-os/rental-core";
import { OrderMoney } from "../orders/OrderDetailSummary";
import { accountingGap } from "./asset-accounting-messages";
import type { CompositionEventsFilterPreset } from "./CompositionEventsSection";
import { assetPeriodLocation, RENTAL_CATALOG_PAGES, rentalAssetLocation } from "./pages";

const PAYBACK_STATUS_META: Record<AssetPayback["status"], { label: string; tone: DataTableStatusTone }> = {
  covered: { label: "已现金覆盖", tone: "success" },
  uncovered_again: { label: "覆盖后再次出现缺口", tone: "error" },
  uncovered: { label: "尚未覆盖", tone: "warning" },
  not_applicable: { label: "暂无资本实付", tone: "neutral" },
  incomplete: { label: "依据待核", tone: "neutral" },
};

const CAPITAL_PAYMENT_LABELS: Record<CompositionCapitalPaymentStatus, string> = {
  verified_settled: "已核清",
  verified_unpaid_balance: "已核待付余额",
  no_payment_record: "尚无付款记录（不推定为确定全额未付）",
  payment_evidence_incomplete: "付款依据不足（余额待核）",
  not_applicable: "—",
};

const TAX_LABELS: Record<CompositionTaxBasis, string> = {
  tax_included: "含税",
  tax_excluded: "未税",
  exempt: "免税",
  unspecified: "未指定",
};

const RESTRICTION_LABELS: Record<string, string> = {
  has_member_structure_changes: "组合发生过成员换入、换出或数量变更，不同版本成员归属期不同，不合并计算整套回本日期",
  has_member_revisions: "组合发生过成员换入、换出或数量变更，不合并计算整套回本日期",
  pre_composition_capital_unattributed: "成员资本化投入发生在组合成立之前，缺少正式投入归属依据，不按原价或净值推算组合投资成本",
  pre_composition_operating_cash: "存在组合成立前成员独立经营产生的租金或现金回款，绝不混入新组合的现金回本",
  historical_partial_quantity: "历史上曾有成员以部分数量入组，不能将整批投入或现金合并推算整套回本",
  composition_window_cash_unassigned: "存在跨组合边界或归属未明的资金原笔，整套现金回收暂不可完整证明",
  mixed_tax_basis_present: "包含多种税口径且无正式换算依据，不将不同税口径结果合并为整套回本结论",
  first_covered_before_composition: "合并回本日期早于组合成立日，拒绝生成不成立的整套回本结论",
  currency_missing: "存在尚未明确经营币种的成员",
  multi_currency: "组合成员跨越多种原币种，禁止跨币种合并计算整套回本",
  partial_member_excluded: "含部分数量入组或来源已变化的成员，不能按整批投入估算组合成本",
  incomplete_member_evidence: "部分成员存在成本、实付或现金流水缺口，尚无法证明整套完整覆盖",
};

function explainEvidence(code: string, t: (key: string) => string): string {
  if (code === "currency_missing") return t("原成员经营币种待核");
  if (code === "partial_quantity") return t("仅部分数量入组，成员原账不计入整套投入合计");
  if (code === "historical_partial_quantity") return t("历史上曾有版本仅部分数量入组，早期经营已按当时实际数量隔离");
  if (code === "source_changed") return t("成员来源已变化");
  if (code === "depreciation_permission_missing") return t("缺少折旧查看权限");
  if (code === "source_changed_after_cutoff") return t("所选期末之后原来源有修订，历史结果需复核");
  return t(accountingGap(code));
}

function moneyValue(amount: number | null | undefined, currency: string | null | undefined, fallback = "—") {
  if (amount == null || !currency) return fallback;
  return <OrderMoney value={amount} currency={currency} />;
}

export function CompositionInvestmentSection({
  view,
  compact,
  check,
  onInspectMember,
  onJumpToEvents,
  onJumpToAttributions,
}: {
  view: CompositionAccountingView;
  compact: boolean;
  check(): void;
  onInspectMember(memberKey: string): void;
  onJumpToEvents(preset: CompositionEventsFilterPreset): void;
  onJumpToAttributions?(memberKey?: string): void;
}) {
  const { t, locale } = useLocale();
  const host = useCorePageHost();
  const sep = locale === "en-US" ? ", " : "、";
  const { investment } = view;
  const clock = new Intl.DateTimeFormat(locale, { timeZone: view.timeZone, dateStyle: "medium", timeStyle: "medium" });
  const at = (iso: string | null) => (iso && Number.isFinite(Date.parse(iso)) ? clock.format(new Date(iso)) : "—");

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
  const memberDetailLoc = (kind: "asset" | "lot", id: string): CorePageLocation =>
    kind === "asset"
      ? rentalAssetLocation(id)
      : { coreId: "rental", pageId: RENTAL_CATALOG_PAGES.operatingLotDetail.id, params: { lotId: id } };

  const renderCoverageMoney = (
    group: CompositionInvestmentGroup,
    field: CompositionInvestmentCoverageKey,
    amount: number | null,
    fallback = "—",
  ) => {
    const cov = group.metricCoverage[field];
    const partial = cov && cov.totalCount > 0 && cov.knownCount > 0 && cov.knownCount < cov.totalCount;
    return (
      <span style={{ display: "inline-flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
        {moneyValue(amount, group.currency, fallback)}
        {partial && (
          <DataTableStatus tone="warning">
            {t("已核 {known}/{total} 成员", { known: cov.knownCount, total: cov.totalCount })}
          </DataTableStatus>
        )}
      </span>
    );
  };

  const renderWindowCoverageMoney = (
    group: CompositionInvestmentGroup,
    field: CompositionWindowCoverageKey,
    amount: number | null,
    fallback = "—",
  ) => {
    const cov = group.windowCoverage[field];
    const partial = cov && cov.totalCount > 0 && cov.knownCount > 0 && cov.knownCount < cov.totalCount;
    return (
      <span style={{ display: "inline-flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
        {moneyValue(amount, group.currency, fallback)}
        {partial && (
          <DataTableStatus tone="warning">
            {t("已核 {known}/{total} 成员", { known: cov.knownCount, total: cov.totalCount })}
          </DataTableStatus>
        )}
      </span>
    );
  };

  const renderPaybackBadge = (
    payback: AssetPayback | null,
    currency: string | null,
    atFirst: { date: string; investment: number; netReturned: number } | null,
  ) => {
    if (!payback) return <DataTableStatus tone="neutral">{t("依据待核")}</DataTableStatus>;
    const meta = PAYBACK_STATUS_META[payback.status];
    const details: string[] = [];
    if (atFirst && currency) {
      details.push(`${t("首次覆盖")} ${atFirst.date}（${t("当日投入")} ${atFirst.investment} / ${t("当日净回")} ${atFirst.netReturned} ${currency}）`);
    } else if (payback.firstCoveredAt) {
      details.push(`${t("首次覆盖")} ${payback.firstCoveredAt}`);
    }
    if (payback.remaining != null && currency) {
      details.push(
        payback.remaining > 0
          ? `${t("当前未回收差额")} ${payback.remaining} ${currency}`
          : `${t("当前净超出")} ${Math.abs(payback.remaining)} ${currency}`,
      );
    }
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <DataTableStatus tone={meta.tone}>{t(meta.label)}</DataTableStatus>
        {details.length > 0 && <DataTableText primary={details.join(" · ")} />}
      </div>
    );
  };

  const renderCapitalOutstanding = (row: CompositionMemberInvestment) => {
    if (row.capitalPaymentStatus === "verified_settled" || row.capitalPaymentStatus === "verified_unpaid_balance") {
      return moneyValue(row.capitalOutstanding, row.currency);
    }
    return t(CAPITAL_PAYMENT_LABELS[row.capitalPaymentStatus]);
  };

  const renderGroupCard = (group: CompositionInvestmentGroup) => (
    <ListSection
      key={group.currency}
      title={`${group.currency} · ${t("全量入组成员汇总（纳入 {included} / 本版共 {total} 个成员）", {
        included: group.includedMemberCount,
        total: group.totalVersionMemberCount,
      })}`}
    >
      <RecordDetailStack>
        {group.excludedMemberIds.length > 0 && (
          <Alert
            type="warning"
            showIcon
            title={t("有 {count} 个成员未计入本币种汇总（版本总成员 {total} 个）", {
              count: group.excludedMemberIds.length,
              total: group.totalVersionMemberCount,
            })}
            description={t("部分数量入组、来源已变化或尚未明确币种的成员已从汇总中排除，避免把整批投入误算给组合；请在下方分成员表核对原账。")}
          />
        )}

        {group.hasMixedTaxBasis && (
          <Alert
            type="warning"
            showIcon
            title={t("成员包含多种税口径（{taxes}），跨税口径经营贡献已暂停合并", {
              taxes: group.taxBases.map(b => t(TAX_LABELS[b])).join(sep),
            })}
            description={t("不同税口径缺乏正式换算依据，系统不将混合税口径合并为完整经营贡献或折旧后贡献；请直接核对下方按税口径拆分的明细表。")}
          />
        )}

        {group.taxBasisBreakdown.length > 0 && (
          <ListSection title={t("按原税口径分别核算明细（{currency}）", { currency: group.currency })}>
            <Table<CompositionInvestmentTaxBasisRow>
              rowKey="taxBasis"
              dataSource={group.taxBasisBreakdown}
              pagination={false}
              scroll={{ x: "max-content" }}
              columns={[
                { title: t("税口径"), render: (_, r) => t(TAX_LABELS[r.taxBasis]) },
                { title: t("涉及全量成员数"), dataIndex: "includedMemberCount" },
                {
                  title: t("已确认资本化投入"),
                  render: (_, r) => (
                    <DataTableText
                      primary={r.capitalConfirmed != null ? `${r.capitalConfirmed} ${group.currency}` : "—"}
                      secondary={`${t("覆盖")} ${r.coverage.capitalConfirmed.knownCount}/${r.coverage.capitalConfirmed.totalCount}`}
                    />
                  ),
                },
                {
                  title: t("组合期间租金 / 费用 / 贡献"),
                  render: (_, r) => (
                    <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                      <span>{t("租金")}：{moneyValue(r.compositionWindowRent, group.currency)}（{r.coverage.compositionWindowRent.knownCount}/{r.coverage.compositionWindowRent.totalCount}）</span>
                      <span>{t("费用")}：{moneyValue(r.compositionWindowExpense, group.currency)}（{r.coverage.compositionWindowExpense.knownCount}/{r.coverage.compositionWindowExpense.totalCount}）</span>
                      <span>{t("贡献")}：{moneyValue(r.compositionWindowContribution, group.currency)}</span>
                    </div>
                  ),
                },
                {
                  title: t("全周期租金 / 费用 / 贡献"),
                  render: (_, r) => (
                    <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                      <span>{t("租金")}：{moneyValue(r.lifetimeRent, group.currency)}（{r.coverage.lifetimeRent.knownCount}/{r.coverage.lifetimeRent.totalCount}）</span>
                      <span>{t("费用")}：{moneyValue(r.lifetimeExpense, group.currency)}（{r.coverage.lifetimeExpense.knownCount}/{r.coverage.lifetimeExpense.totalCount}）</span>
                      <span>{t("贡献")}：{moneyValue(r.lifetimeContribution, group.currency)}</span>
                    </div>
                  ),
                },
              ]}
            />
          </ListSection>
        )}

        <ListSection title={t("口径一：组合有效期间累计经营与关联资金（严格隔离组套前、离组后及关闭后独立经营）")}>
          <RecordDetailStack>
            <RecordFacts
              items={[
                { key: "wRent", label: t("组合期间归属租金"), value: renderWindowCoverageMoney(group, "rent", group.compositionWindowTotals.rent) },
                { key: "wRed", label: t("其中正式租金核减"), value: moneyValue(group.compositionWindowTotals.rentReduction, group.currency) },
                { key: "wMaint", label: t("组合期间养护费用"), value: renderWindowCoverageMoney(group, "maintenanceExpense", group.compositionWindowTotals.maintenanceExpense) },
                { key: "wOther", label: t("组合期间其他费用"), value: renderWindowCoverageMoney(group, "otherExpense", group.compositionWindowTotals.otherExpense) },
                {
                  key: "wContrib",
                  label: t("组合期间折旧前贡献"),
                  value: renderWindowCoverageMoney(
                    group,
                    "contribution",
                    group.compositionWindowTotals.contribution,
                    group.hasMixedTaxBasis ? t("混合税口径不合并") : "—",
                  ),
                },
                {
                  key: "wAfterDep",
                  label: t("组合期间折旧后贡献"),
                  value: renderWindowCoverageMoney(
                    group,
                    "afterDepreciation",
                    group.compositionWindowTotals.afterDepreciation,
                    group.hasMixedTaxBasis ? t("混合税口径不合并") : "—",
                  ),
                },
                { key: "wRecv", label: t("组合期间关联实收"), value: moneyValue(group.compositionWindowTotals.received, group.currency) },
                { key: "wRef", label: t("组合期间关联实退/冲回"), value: `${group.compositionWindowTotals.refunded ?? "—"} / ${group.compositionWindowTotals.voided ?? "—"} ${group.currency}` },
                { key: "wNetCash", label: t("组合期间经营净现金"), value: renderWindowCoverageMoney(group, "netOperatingCash", group.compositionWindowTotals.netOperatingCash) },
                { key: "wDispNet", label: t("组合期间处置净回款（不含应收）"), value: moneyValue(group.compositionWindowTotals.disposalNetReceived, group.currency) },
                { key: "wPre", label: t("含入组前预收/预付关联原笔"), value: group.compositionWindowTotals.preMembershipCashIncludedCount },
                { key: "wBetween", label: t("含两次入组间隙关联原笔"), value: group.compositionWindowTotals.betweenMembershipsCashIncludedCount },
                { key: "wPostExit", label: t("含离组/关闭后到账与退款原笔"), value: group.compositionWindowTotals.postExitCashIncludedCount },
                { key: "wUnassigned", label: t("跨组合边界待核原笔"), value: group.compositionWindowTotals.unassignedCount },
                { key: "wOutside", label: t("已隔离的独立经营原笔"), value: group.compositionWindowTotals.outsideIndependentCount },
              ]}
            />
          </RecordDetailStack>
        </ListSection>

        {group.wholeCompositionPayback ? (
          <ListSection title={t("口径三：整套有据现金覆盖进度（仅纳入归属于本组合的真实资金事件）")}>
            <RecordDetailStack>
              <RecordFacts
                items={[
                  {
                    key: "status",
                    label: t("现金覆盖状态"),
                    value: (
                      <DataTableStatus tone={PAYBACK_STATUS_META[group.wholeCompositionPayback.status].tone}>
                        {t(PAYBACK_STATUS_META[group.wholeCompositionPayback.status].label)}
                      </DataTableStatus>
                    ),
                  },
                  {
                    key: "investment",
                    label: t("已核实际资本性支付"),
                    value: moneyValue(group.wholeCompositionPayback.investment, group.currency),
                  },
                  {
                    key: "netReturned",
                    label: t("当前累计净回收现金"),
                    value: moneyValue(group.wholeCompositionPayback.netReturned, group.currency),
                  },
                  {
                    key: "remaining",
                    label: t("当前未回收差额"),
                    value: moneyValue(group.wholeCompositionPayback.remaining, group.currency),
                  },
                  {
                    key: "firstCoveredAt",
                    label: t("首次现金覆盖日期"),
                    value: group.wholePaybackAtFirstCovered
                      ? `${group.wholePaybackAtFirstCovered.date}（${t("当日投入")} ${group.wholePaybackAtFirstCovered.investment} / ${t("当日净回")} ${group.wholePaybackAtFirstCovered.netReturned} ${group.currency}）`
                      : group.wholeCompositionPayback.firstCoveredAt ?? "—",
                  },
                ]}
              />
              {group.wholeCompositionPayback.status === "uncovered_again" && (
                <Alert
                  type="warning"
                  showIcon
                  title={t("首次覆盖后因后续退款或支出再次出现回收缺口")}
                  description={t("系统保留原首次现金覆盖日期与当日快照，并按最新归属于本组合的实付实退重新列示当前未回收差额。")}
                />
              )}
            </RecordDetailStack>
          </ListSection>
        ) : (
          <Alert
            type="info"
            showIcon
            title={t("暂不合并计算整套首次回本日期")}
            description={
              group.wholePaybackRestrictionReasons.length
                ? group.wholePaybackRestrictionReasons.map(code => t(RESTRICTION_LABELS[code] ?? code)).join(sep)
                : t("请按下方分成员表逐件查看原资金流水与回本进度。")
            }
          />
        )}

        <ListSection title={t("口径二：成员完整生命周期投入与账面净值")}>
          <RecordFacts
            items={[
              { key: "capConf", label: t("已确认资本化投入"), value: renderCoverageMoney(group, "capitalConfirmed", group.capitalConfirmed) },
              { key: "capPaid", label: t("实际资本性支付"), value: renderCoverageMoney(group, "capitalPaid", group.capitalPaid) },
              { key: "capOut", label: t("已核资本待付余额"), value: renderCoverageMoney(group, "capitalOutstanding", group.capitalOutstanding, t("详见分成员付款状态")) },
              { key: "bvRem", label: t("在册账面净值"), value: renderCoverageMoney(group, "bookValueRemaining", group.bookValueRemaining, t("待核实")) },
              { key: "bvDisp", label: t("已退出账面净值"), value: renderCoverageMoney(group, "bookValueDisposed", group.bookValueDisposed, t("待核实")) },
            ]}
          />
        </ListSection>

        <ListSection title={t("成员完整生命周期累计经营与现金（含组套前及离组后独立经营）")}>
          <RecordFacts
            items={[
              { key: "rent", label: t("累计归属租金"), value: renderCoverageMoney(group, "lifetimeRent", group.lifetimeRent) },
              { key: "red", label: t("其中正式租金核减"), value: moneyValue(group.lifetimeRentReduction, group.currency) },
              { key: "maint", label: t("累计养护费用"), value: renderCoverageMoney(group, "lifetimeMaintenanceExpense", group.lifetimeMaintenanceExpense) },
              { key: "other", label: t("累计其他经营费用"), value: moneyValue(group.lifetimeOtherExpense, group.currency) },
              {
                key: "contrib",
                label: t("累计折旧前经营贡献"),
                value: renderCoverageMoney(
                  group,
                  "lifetimeContribution",
                  group.lifetimeContribution,
                  group.hasMixedTaxBasis ? t("混合税口径不合并") : "—",
                ),
              },
              { key: "dep", label: t("累计管理折旧"), value: moneyValue(group.lifetimeDepreciation, group.currency) },
              { key: "imp", label: t("累计减值"), value: moneyValue(group.lifetimeImpairment, group.currency) },
              {
                key: "afterDep",
                label: t("累计折旧后经营贡献"),
                value: renderCoverageMoney(
                  group,
                  "lifetimeAfterDepreciation",
                  group.lifetimeAfterDepreciation,
                  group.hasMixedTaxBasis ? t("混合税口径不合并") : "—",
                ),
              },
              { key: "recv", label: t("实际租金收款"), value: moneyValue(group.lifetimeReceived, group.currency) },
              { key: "ref", label: t("实际租金退款"), value: moneyValue(group.lifetimeRefunded, group.currency) },
              { key: "void", label: t("原核销冲回"), value: moneyValue(group.lifetimeVoided, group.currency) },
              { key: "netCash", label: t("累计经营净现金贡献"), value: renderCoverageMoney(group, "lifetimeNetOperatingCash", group.lifetimeNetOperatingCash) },
              { key: "dispSale", label: t("处置应收（不计已收现金）"), value: renderCoverageMoney(group, "disposalSaleAmount", group.disposalSaleAmount) },
              { key: "dispRecv", label: t("实际处置净回款"), value: renderCoverageMoney(group, "disposalNetReceived", group.disposalNetReceived) },
              { key: "dispRef", label: t("处置退款"), value: moneyValue(group.disposalRefunded, group.currency) },
              { key: "dispOut", label: t("处置未收余额"), value: moneyValue(group.disposalOutstanding, group.currency) },
            ]}
          />
        </ListSection>
      </RecordDetailStack>
    </ListSection>
  );

  const renderMemberActions = (row: CompositionMemberInvestment) => (
    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
      {onJumpToAttributions && (
        <Button size="small" onClick={() => onJumpToAttributions(`${row.kind}:${row.id}`)}>
          {t("逐笔核对")}
        </Button>
      )}
      <Button size="small" onClick={() => onInspectMember(`${row.kind}:${row.id}`)}>
        {t("当期明细")}
      </Button>
      <Button size="small" onClick={() => onJumpToEvents({ memberKey: `${row.kind}:${row.id}` })}>
        {t("经营事件")}
      </Button>
      {canOpen(memberDetailLoc(row.kind, row.id)) && (
        <Button size="small" onClick={() => navigateTo(memberDetailLoc(row.kind, row.id))}>
          {t(row.kind === "lot" ? "批次" : "单件")}
        </Button>
      )}
      {canOpen(assetPeriodLocation(row.kind, row.id)) && (
        <Button
          size="small"
          onClick={() =>
            navigateTo(assetPeriodLocation(row.kind, row.id), {
              month: view.month,
              tab: "preview",
            })
          }
        >
          {t("原期间与资金")}
        </Button>
      )}
    </div>
  );

  return (
    <RecordDetailStack>
      <Alert
        type="info"
        showIcon
        title={t("三口径投入与现金覆盖分析（组合成立：{established}，统计截至：{asOf}）", {
          established: at(investment.compositionEstablishedAt),
          asOf: at(investment.asOf),
        })}
        description={t("本页严格区分“组合有效期间经营”、“成员完整生命周期投入”与“整套有据现金回本”。组合成立前、离组后及组合关闭后的独立出租现金均已隔离出原组合回本；确认成本、保证金、处置应收、折旧与账面净值均不直接计作已回收现金。")}
      />

      {investment.independentFromClosedSnapshot && (
        <Alert
          type="warning"
          showIcon
          title={t("快照口径区分提示：本页为当前受权来源截至所选期末的重算视图")}
          description={t("当前外层选择了关期原版或含调整版，但生命周期投入与回本需跨月累计真实资金，因此基于当前受权来源重新计算，不与单月关期冻结快照共享同一快照。")}
        />
      )}

      {investment.hasPostPeriodSourceChanges && (
        <Alert
          type="warning"
          showIcon
          title={t("检测到所选历史期末之后原来源有修订或补录")}
          description={t("以下重算结果已纳入最新受权记录；如需核对历史原版，请切换至各成员原期间的关期原版。")}
        />
      )}

      {investment.hasMemberStructureChanges && (
        <Alert
          type="warning"
          showIcon
          title={t("该组合存在历史成员换件或数量变更")}
          description={t("下方分币种汇总仅统计当前所选修订版本成员的原账；历史上已换出成员的组合期贡献及各版并列观察均在下方单独披露，不合并伪造单一回本日期。")}
        />
      )}

      {!investment.groups.length && (
        <Alert type="warning" showIcon title={t("当前版本成员尚无已明确币种的生命周期投入依据")} />
      )}

      {investment.groups.map(renderGroupCard)}

      <ListSection title={t("分成员生命周期投入、组合期间贡献与回本明细")}>
        <Table<CompositionMemberInvestment>
          rowKey={row => `${row.kind}:${row.id}`}
          dataSource={investment.members}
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
                        value: `${t(row.kind === "lot" ? "经营批次" : "单件资产")} · ${row.label} · ${row.quantity}/${row.sourceQuantity} ${row.unit}`,
                        wide: true,
                      },
                      {
                        key: "scope",
                        label: t("归集范围"),
                        value: (
                          <span style={{ display: "inline-flex", gap: 6, flexWrap: "wrap" }}>
                            <DataTableStatus tone={row.fullMemberIncluded ? "success" : "warning"}>
                              {t(row.fullMemberIncluded ? "全量入组" : "仅展示原账（不计整套合计）")}
                            </DataTableStatus>
                            {row.hadHistoricalPartialQuantity && <DataTableStatus tone="warning">{t("历史曾部分数量入组")}</DataTableStatus>}
                            {row.hasPreCompositionCash && <DataTableStatus tone="info">{t("含组套前独立经营")}</DataTableStatus>}
                            {row.hasPostExitIndependentCash && <DataTableStatus tone="info">{t("含离组/关闭后独立经营")}</DataTableStatus>}
                            {row.changedAfterCutoff && <DataTableStatus tone="warning">{t("期末后有修订")}</DataTableStatus>}
                          </span>
                        ),
                        wide: true,
                      },
                      ...(row.memberExitedAt ? [{ key: "exited", label: t("成员实际退出时间"), value: at(row.memberExitedAt) }] : []),
                      ...(row.lotRestructuredAt ? [{ key: "lotRestruct", label: t("批次拆并终止时间"), value: at(row.lotRestructuredAt) }] : []),
                      { key: "capConf", label: t("已确认资本化投入"), value: moneyValue(row.capitalConfirmed, row.currency) },
                      { key: "capPaid", label: t("实际资本性支付"), value: moneyValue(row.capitalPaid, row.currency) },
                      { key: "capOut", label: t("资本付款状态"), value: renderCapitalOutstanding(row) },
                      { key: "winContrib", label: t("组合期间经营贡献"), value: moneyValue(row.compositionWindow.contribution, row.currency) },
                      { key: "winCash", label: t("组合期间经营净现金"), value: moneyValue(row.compositionWindow.netOperatingCash, row.currency) },
                      { key: "lifeRent", label: t("全周期归属租金"), value: moneyValue(row.lifetimeRent, row.currency) },
                      { key: "lifeCash", label: t("全周期经营净现金"), value: moneyValue(row.lifetimeNetOperatingCash, row.currency) },
                      { key: "bv", label: t("在册净值"), value: moneyValue(row.bookValueRemaining, row.currency, t("待核实")) },
                      { key: "payback", label: t("成员自身现金回本"), value: renderPaybackBadge(row.payback, row.currency, row.paybackAtFirstCovered), wide: true },
                      {
                        key: "missing",
                        label: t("待核依据"),
                        value: row.missingEvidence.length ? row.missingEvidence.map(code => explainEvidence(code, t)).join(sep) : t("完整"),
                        wide: true,
                      },
                      { key: "actions", label: t("追溯"), value: renderMemberActions(row), wide: true },
                    ]}
                  />
                )
              : undefined
          }
          columns={[
            {
              title: t("成员与归集范围"),
              render: (_, row) => (
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  <DataTableText
                    primary={row.label}
                    secondary={`${t(row.kind === "lot" ? "经营批次" : "单件资产")} · ${row.quantity}/${row.sourceQuantity} ${row.unit} · ${row.currency ?? t("币种待核")}`}
                  />
                  <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                    <DataTableStatus tone={row.fullMemberIncluded ? "success" : "warning"}>
                      {t(row.fullMemberIncluded ? "全量入组" : "仅展示原账（不计整套合计）")}
                    </DataTableStatus>
                    {row.hadHistoricalPartialQuantity && <DataTableStatus tone="warning">{t("历史曾部分数量入组")}</DataTableStatus>}
                    {row.hasPreCompositionCash && <DataTableStatus tone="info">{t("含组套前独立经营")}</DataTableStatus>}
                    {row.hasPostExitIndependentCash && <DataTableStatus tone="info">{t("含离组/关闭后独立经营")}</DataTableStatus>}
                    {row.changedAfterCutoff && <DataTableStatus tone="warning">{t("期末后有修订")}</DataTableStatus>}
                  </div>
                  {(row.memberExitedAt || row.lotRestructuredAt) && (
                    <DataTableText
                      primary={row.memberExitedAt ? `${t("成员退出")} ${at(row.memberExitedAt)}` : ""}
                      secondary={row.lotRestructuredAt ? `${t("批次拆并")} ${at(row.lotRestructuredAt)}` : undefined}
                    />
                  )}
                </div>
              ),
            },
            {
              title: t("确认投入 / 实付 / 付款状态"),
              render: (_, row) => (
                <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  <span>{t("确认")}：{moneyValue(row.capitalConfirmed, row.currency)}</span>
                  <span>{t("实付")}：{moneyValue(row.capitalPaid, row.currency)}</span>
                  <span>{t("待付")}：{renderCapitalOutstanding(row)}</span>
                </div>
              ),
            },
            {
              title: t("组合有效期间（贡献 / 净现金）"),
              render: (_, row) => (
                <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  <span>{t("贡献")}：{moneyValue(row.compositionWindow.contribution, row.currency)}</span>
                  <span>{t("净现金")}：{moneyValue(row.compositionWindow.netOperatingCash, row.currency)}</span>
                  {row.compositionWindow.preMembershipCashIncludedCount > 0 && (
                    <span>{t("含入组前预收 {count} 笔", { count: row.compositionWindow.preMembershipCashIncludedCount })}</span>
                  )}
                  {row.compositionWindow.postExitCashIncludedCount > 0 && (
                    <span>{t("含离组后到账 {count} 笔", { count: row.compositionWindow.postExitCashIncludedCount })}</span>
                  )}
                </div>
              ),
            },
            {
              title: t("全周期（租金 / 贡献 / 净现金）"),
              render: (_, row) => (
                <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  <span>{t("租金")}：{moneyValue(row.lifetimeRent, row.currency)}</span>
                  <span>{t("贡献")}：{moneyValue(row.lifetimeContribution, row.currency)}</span>
                  <span>{t("净现金")}：{moneyValue(row.lifetimeNetOperatingCash, row.currency)}</span>
                </div>
              ),
            },
            {
              title: t("在册净值 / 处置回款"),
              render: (_, row) => (
                <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  <span>{t("在册")}：{moneyValue(row.bookValueRemaining, row.currency, t("待核实"))}</span>
                  <span>{t("处置回款")}：{moneyValue(row.disposalNetReceived, row.currency)}</span>
                </div>
              ),
            },
            {
              title: t("成员自身现金回本"),
              render: (_, row) => renderPaybackBadge(row.payback, row.currency, row.paybackAtFirstCovered),
            },
            {
              title: t("待核依据"),
              render: (_, row) =>
                row.missingEvidence.length ? (
                  <DataTableText
                    primary={t("{count} 项待核", { count: row.missingEvidence.length })}
                    secondary={row.missingEvidence.slice(0, 3).map(code => explainEvidence(code, t)).join(sep)}
                  />
                ) : (
                  <DataTableStatus tone="success">{t("依据完整")}</DataTableStatus>
                ),
            },
            {
              title: t("追溯"),
              render: (_, row) => renderMemberActions(row),
            },
          ]}
        />
      </ListSection>

      {investment.exitedMembers.length > 0 && (
        <RecordDisclosure title={t("历史已换出成员的组合期经营追溯 ({count})", { count: investment.exitedMembers.length })}>
          <RecordDetailStack>
            <Alert
              type="info"
              showIcon
              title={t("以下成员曾属于本组合早期版本，现已换出")}
              description={t("仅列示其在组合有效期间内可证明的经营贡献与关联资金，不与当前版本成员投入相加，确保换出成员的历史经营事实不消失。")}
            />
            <Table<CompositionExitedMemberSummary>
              rowKey={row => `${row.kind}:${row.id}`}
              dataSource={investment.exitedMembers}
              pagination={false}
              scroll={{ x: "max-content" }}
              columns={[
                {
                  title: t("原成员与历次版本"),
                  render: (_, row) => (
                    <DataTableText
                      primary={row.label}
                      secondary={`${t(row.kind === "lot" ? "经营批次" : "单件资产")} · r${row.activeRevisions.join(", r")} · ${at(row.firstJoinedAt)} — ${at(row.lastExitedAt)}`}
                    />
                  ),
                },
                { title: t("组合期归属租金"), render: (_, row) => moneyValue(row.compositionWindow.rent, row.currency) },
                { title: t("组合期养护费用"), render: (_, row) => moneyValue(row.compositionWindow.maintenanceExpense, row.currency) },
                { title: t("组合期经营贡献"), render: (_, row) => moneyValue(row.compositionWindow.contribution, row.currency) },
                { title: t("组合期经营净现金"), render: (_, row) => moneyValue(row.compositionWindow.netOperatingCash, row.currency) },
                { title: t("待核原笔"), render: (_, row) => row.compositionWindow.unassignedCount },
              ]}
            />
          </RecordDetailStack>
        </RecordDisclosure>
      )}

      {investment.versionTransitions.length > 1 && (
        <RecordDisclosure title={t("跨版本成员换入换出前后并列观察 ({count} 个版本)", { count: investment.versionTransitions.length })}>
          <RecordDetailStack>
            <Alert
              type="info"
              showIcon
              title={t("仅按原版本有效区间并列展示真实经营事实，不推断换件新增利润")}
              description={t("每次成员换入、换出或数量调整均改变了统计范围，不同版本的绝对金额不可直接相减归因于某一次换件。")}
            />
            <Table<CompositionVersionTransitionSummary>
              rowKey="revision"
              dataSource={investment.versionTransitions}
              pagination={false}
              scroll={{ x: "max-content" }}
              columns={[
                {
                  title: t("版本与有效区间"),
                  render: (_, row) => (
                    <DataTableText
                      primary={`${t("修订")} ${row.revision} · ${row.label}（${row.memberCount} ${t("件/批")}）`}
                      secondary={`${at(row.effectiveFrom)} — ${row.effectiveTo ? at(row.effectiveTo) : t("未结束")}`}
                    />
                  ),
                },
                {
                  title: t("成员变动"),
                  render: (_, row) => {
                    const swaps = row.changes.filter(c => c.change !== "retained");
                    return swaps.length
                      ? swaps.map(c => `${t(c.change === "added" ? "换入" : c.change === "removed" ? "换出" : "数量调整")} ${c.label}`).join(sep)
                      : t("成员结构未变");
                  },
                },
                {
                  title: t("版本内经营结果（分币种/税口径）"),
                  render: (_, row) =>
                    row.currencies.length ? (
                      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                        {row.currencies.map(c => (
                          <span key={`${c.currency}/${c.taxBasis}`}>
                            {c.currency}·{t(TAX_LABELS[c.taxBasis])}：{t("租金")} {moneyValue(c.rent, c.currency)} / {t("养护")} {moneyValue(c.maintenanceExpense, c.currency)} / {t("贡献")} {moneyValue(c.contribution, c.currency)} / {t("净现金")} {moneyValue(c.netOperatingCash, c.currency)}
                          </span>
                        ))}
                      </div>
                    ) : (
                      "—"
                    ),
                },
                { title: t("待归属原笔"), dataIndex: "unassignedCount" },
              ]}
            />
          </RecordDetailStack>
        </RecordDisclosure>
      )}
    </RecordDetailStack>
  );
}
