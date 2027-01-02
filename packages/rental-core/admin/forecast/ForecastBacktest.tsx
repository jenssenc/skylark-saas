/** 原回测与缺口并列。仅展示固定运行保存的统计，不用本次选模回填历史。 */
import { useLocale } from "@rental-os/platform-admin/locale";
import { DataTableText, RecordDisclosure, RecordFacts, Table } from "@rental-os/platform-admin/ui";
import type { ForecastBacktestGap, ForecastBacktestPoint, ForecastOriginEstimate, ForecastSeries } from "@rental-os/rental-core";
import { useForecastText } from "./messages";

type Row = ForecastBacktestPoint | ForecastBacktestGap;
const estimate = (row: Row) => "reason" in row ? row.estimate : row.assessment;

export function ForecastBacktest({ series, compact }: { series: ForecastSeries; compact: boolean }) {
  const { t, gap } = useForecastText(), { locale } = useLocale();
  const number = (n: number | null | undefined) => n != null && Number.isFinite(n)
    ? n.toLocaleString(locale, { maximumSignificantDigits: 12 }) : t("待核实");
  const rows: Row[] = [...series.backtest, ...(series.backtestGaps ?? [])].sort((a, b) =>
    a.origin.localeCompare(b.origin) || a.horizonDay - b.horizonDay);
  const method = (p: ForecastOriginEstimate) => t(p.method === "trailing_7_day_mean" ? "近七日均值"
    : p.method === "same_weekday_4_week_mean" ? "前四周同星期均值" : "待核实");
  const status = (row: Row) => "reason" in row ? gap(row.reason) : !row.assessment ? t("旧版统计未记录逐日选模")
    : t(row.assessment.includedInQuality ? "已计入验证段" : "未计入验证段");
  const details = (row: Row) => {
    const p = estimate(row), assessed = "assessment" in row ? row.assessment : undefined;
    return <RecordFacts items={[
      { key: "status", label: t("统计口径"), value: status(row) },
      ...(row.baseline != null || row.candidate != null ? [
        { key: "baseline", label: t("朴素基线"), value: number(row.baseline) },
        { key: "candidate", label: t("候选基线"), value: number(row.candidate) }
      ] : []),
      ...(p ? [
        { key: "method", label: t("当时采用的方法"), value: method(p) },
        { key: "selection", label: t("选模样本数"), value: p.selectionSamples },
        { key: "validation", label: t("当时的验证样本数"), value: p.validationSamples },
        { key: "samples", label: t("区间样本数"), value: p.intervalSamples },
        { key: "interval", label: t("经验区间"), value: p.lower == null || p.upper == null ? t("无可核区间") : number(p.lower) + " → " + number(p.upper) }
      ] : []),
      ...(assessed ? [
        { key: "known", label: t("实际值可知时间"), value: assessed.actualKnownAt },
        { key: "bias", label: t("方向偏差"), value: number(assessed.bias) },
        { key: "hit", label: t("区间核对"), value: t(assessed.covered == null ? "无可核区间" : assessed.covered ? "区间内" : "区间外") }
      ] : [])
    ]} />;
  };
  return <RecordDisclosure title={t("原回测逐日记录")}>
    <Table<Row> rowKey={row => JSON.stringify([row.origin, row.date, row.horizonDay])} dataSource={rows}
      pagination={{ pageSize: 20 }} scroll={{ x: "max-content" }}
      compactRow={compact ? row => <><RecordFacts items={[
        { key: "origin", label: t("回测起点"), value: row.origin }, { key: "date", label: t("日期"), value: row.date },
        { key: "horizon", label: t("窗口日序"), value: row.horizonDay },
        { key: "value", label: t("当时预测"), value: number(estimate(row)?.value) },
        { key: "actual", label: t("实际观察"), value: "actual" in row ? number(row.actual) : "—" },
        { key: "error", label: t("绝对误差"), value: "actual" in row ? number(row.assessment?.absoluteError) : "—" }
      ]} />{details(row)}</> : undefined}
      columns={[{ title: t("回测起点"), dataIndex: "origin" }, { title: t("日期"), dataIndex: "date" },
        { title: t("窗口日序"), dataIndex: "horizonDay" },
        { title: t("当时预测"), render: (_, row) => number(estimate(row)?.value) },
        { title: t("实际观察"), render: (_, row) => "actual" in row ? number(row.actual) : "—" },
        { title: t("绝对误差"), render: (_, row) => "actual" in row ? number(row.assessment?.absoluteError) : "—" },
        { title: t("统计口径"), render: (_, row) => <DataTableText primary={status(row)} /> },
        { title: t("详情"), render: (_, row) => <RecordDisclosure title={t("回测依据")}>{details(row)}</RecordDisclosure> }]} />
  </RecordDisclosure>;
}
