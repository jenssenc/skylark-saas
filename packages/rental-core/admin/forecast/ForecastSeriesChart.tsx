/** 同一评估序列的展示几何。只绘制正式读数，缺失处断开，原表格保留精确值和全部回测。 */
import { useEffect, useRef, useState } from "react";
import { useLocale } from "@rental-os/platform-admin/locale";
import { useAppearance } from "@rental-os/platform-admin/theme";
import { Segmented } from "@rental-os/platform-admin/ui";
import type { ForecastSeries } from "@rental-os/rental-core";
import { useForecastText } from "./messages";
import styles from "./ForecastSeriesChart.module.css";

function day(value: string) {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u.test(value)) return NaN;
  const stamp = Date.parse(value + "T00:00:00.000Z");
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === value ? stamp : NaN;
}
const validDates = (rows: { date: string }[]) => rows.every(row => Number.isFinite(day(row.date)))
  && new Set(rows.map(row => row.date)).size === rows.length;

export function ForecastSeriesChart({ value }: { value: ForecastSeries }) {
  const { t } = useForecastText(), { locale } = useLocale(), { mode } = useAppearance();
  const [view, setView] = useState<"observed" | "forecast">("forecast");
  const canvas = useRef<HTMLCanvasElement>(null), figure = useRef<HTMLElement>(null);
  const actual = useRef<HTMLSpanElement>(null), predicted = useRef<HTMLSpanElement>(null), baseline = useRef<HTMLSpanElement>(null);
  const rows = view === "observed" ? value.observed : value.forecast;
  const datesValid = validDates(rows);
  const hasValues = datesValid && rows.some(row => typeof row.value === "number" && Number.isFinite(row.value));
  useEffect(() => {
    const element = canvas.current, container = figure.current;
    if (!element || !container || !hasValues) return;
    const draw = () => {
      const width = element.getBoundingClientRect().width, height = element.getBoundingClientRect().height;
      const context = element.getContext("2d");
      if (!context || width <= 0 || height <= 0) return;
      const ratio = window.devicePixelRatio || 1;
      element.width = Math.round(width * ratio); element.height = Math.round(height * ratio);
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      const textStyle = getComputedStyle(container), lineStyle = getComputedStyle(element);
      context.font = textStyle.fontWeight + " " + textStyle.fontSize + " " + textStyle.fontFamily;
      const series = view === "observed"
        ? [{ rows: value.observed, color: actual.current ? getComputedStyle(actual.current).color : textStyle.color, dash: [] as number[] }]
        : [{ rows: value.forecast, color: predicted.current ? getComputedStyle(predicted.current).color : textStyle.color, dash: [] as number[] },
          { rows: value.forecast.map(row => ({ date: row.date, value: row.baseline })),
            color: baseline.current ? getComputedStyle(baseline.current).color : textStyle.color, dash: [5, 4] }];
      const intervals = view === "forecast" ? value.forecast.filter(row => row.interval === "empirical_absolute_residual"
        && row.lower !== null && row.upper !== null && Number.isFinite(row.lower) && Number.isFinite(row.upper) && row.lower <= row.upper) : [];
      const samples = series.flatMap(line => line.rows.map(row => row.value)).filter((n): n is number => typeof n === "number" && Number.isFinite(n));
      const levels = [...samples, ...intervals.flatMap(row => [row.lower!, row.upper!])];
      const minimum = Math.min(0, ...levels), upper = Math.max(0, ...levels);
      const maximum = upper === minimum ? minimum + 1 : upper;
      const format = new Intl.NumberFormat(locale, { maximumSignificantDigits: 4 });
      const left = Math.max(48, ...[minimum, maximum].map(n => context.measureText(format.format(n)).width + 12));
      const right = width - 12, top = 14, bottom = height - 32;
      const stamps = rows.map(row => day(row.date)).sort((a, b) => a - b);
      const start = stamps[0], end = stamps[stamps.length - 1];
      const x = (date: string) => start === end ? (left + right) / 2 : left + (day(date) - start) / (end - start) * (right - left);
      const y = (n: number) => bottom - (n - minimum) / (maximum - minimum) * (bottom - top);
      context.lineWidth = 1; context.textBaseline = "middle";
      for (let tick = 0; tick <= 4; tick++) {
        const n = minimum + (maximum - minimum) * tick / 4, position = y(n);
        context.strokeStyle = lineStyle.borderTopColor; context.beginPath(); context.moveTo(left, position); context.lineTo(right, position); context.stroke();
        context.fillStyle = textStyle.color; context.textAlign = "right"; context.fillText(format.format(n), left - 8, position);
      }
      context.fillStyle = textStyle.color; context.textBaseline = "top";
      const ticks = width < 500 ? 2 : 4;
      for (let tick = 0; tick <= ticks; tick++) {
        const index = Math.round((stamps.length - 1) * tick / ticks);
        if (tick > 0 && index === Math.round((stamps.length - 1) * (tick - 1) / ticks)) continue;
        const stamp = stamps[index], date = new Date(stamp).toISOString().slice(0, 10);
        context.textAlign = tick === 0 ? "left" : tick === ticks ? "right" : "center";
        context.fillText(date, x(date), bottom + 12);
      }
      context.strokeStyle = series[0].color; context.lineWidth = 5; context.globalAlpha = 0.18;
      for (const row of intervals) { context.beginPath(); context.moveTo(x(row.date), y(row.lower!)); context.lineTo(x(row.date), y(row.upper!)); context.stroke(); }
      context.globalAlpha = 1; context.lineWidth = 2;
      for (const line of series) {
        context.strokeStyle = line.color; context.fillStyle = line.color; context.setLineDash(line.dash); context.beginPath();
        let previous: number | undefined;
        const ordered = [...line.rows].sort((a, b) => day(a.date) - day(b.date));
        for (const row of ordered) {
          if (row.value === null || !Number.isFinite(row.value)) { previous = undefined; continue; }
          const stamp = day(row.date);
          if (previous === undefined || stamp - previous !== 86400000) context.moveTo(x(row.date), y(row.value));
          else context.lineTo(x(row.date), y(row.value));
          previous = stamp;
        }
        context.stroke(); context.setLineDash([]);
        for (const row of ordered) {
          if (row.value === null || !Number.isFinite(row.value)) continue;
          context.beginPath(); context.arc(x(row.date), y(row.value), 2.5, 0, Math.PI * 2); context.fill();
        }
      }
    };
    draw();
    const observer = new ResizeObserver(draw); observer.observe(element);
    return () => observer.disconnect();
  }, [value, view, locale, mode, hasValues]);
  return <figure ref={figure} className={styles.figure}>
    <figcaption>{t("同源趋势对照")} · {value.metric.currency ? value.metric.currency + " · " : ""}{value.metric.unit}</figcaption>
    <Segmented value={view} onChange={key => setView(key as typeof view)} options={[
      { value: "observed", label: t("原历史观察") }, { value: "forecast", label: t("预测与朴素基线") }]} />
    <div className={styles.legend}>
      {view === "observed" ? <span ref={actual} className={styles.actual}>{t("实际观察")}</span>
        : <><span ref={predicted} className={styles.predicted}>{t("预测值")}</span>
          <span ref={baseline} className={styles.baseline}>{t("朴素基线（虚线）")}</span>
          <span>{t("竖线表示原样本经验区间")}</span></>}
    </div>
    {hasValues ? <canvas ref={canvas} className={styles.canvas} aria-hidden="true" />
      : <p>{t(datesValid ? "当前没有可绘制的已核读数。" : "原序列日期待核，请重新读取原评估。")}</p>}
    <p className={styles.note}>{t("图中保留缺失断点，精确读数与回测见下方同源表格。")}</p>
  </figure>;
}
