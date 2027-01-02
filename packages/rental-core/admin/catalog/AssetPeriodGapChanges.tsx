/** 同一受权期间内比较最后确认的快照与本次可见缺口，办理许可仍取原 allowedActions。 */
import type { ReactNode } from "react";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, RecordDetailStack, RecordFacts } from "@rental-os/platform-admin/ui";
import type { AssetPeriodView } from "@rental-os/rental-core";
import { accountingGap } from "./asset-accounting-messages";

export function AssetPeriodGapChanges({ view, reviewGap }: { view: AssetPeriodView; reviewGap?(code: string): ReactNode }) {
  const { t, locale } = useLocale();
  const previous = view.adjusted ?? view.closed;
  if (!previous) return null;
  const added = view.current.gaps.filter(code => !previous.gaps.includes(code));
  const removed = previous.gaps.filter(code => !view.current.gaps.includes(code));
  const changed = added.length > 0 || removed.length > 0;
  const clock = new Intl.DateTimeFormat(locale, { timeZone: view.timeZone, dateStyle: "medium", timeStyle: "medium" });
  const at = (value: string) => Number.isFinite(Date.parse(value)) ? clock.format(new Date(value)) : t("待核实");
  const gaps = (codes: string[]) => codes.length > 0
    ? <ul>{codes.map(code => <li key={code}>{t(accountingGap(code))} {reviewGap?.(code)}</li>)}</ul>
    : t("未列示待核缺口");
  return <RecordDetailStack>
    <RecordFacts items={[
      { key: "basis", label: t("比较基准"), value: t(view.adjusted ? "上次含调整版" : "关期原版") + " · " + t("版本") + " " + previous.version },
      { key: "previousAt", label: t("比较版本截至时点"), value: at(previous.observedAt) },
      { key: "currentAt", label: t("当前核对截至时点"), value: at(view.current.observedAt) },
      { key: "zone", label: t("时区"), value: view.timeZone },
      { key: "previous", label: t("比较版本缺口"), value: gaps(previous.gaps), wide: true },
      { key: "current", label: t("当前可见缺口"), value: gaps(view.current.gaps), wide: true },
      ...(added.length ? [{ key: "added", label: t("本次新增缺口"), value: gaps(added), wide: true }] : []),
      ...(removed.length ? [{ key: "removed", label: t("本次不再列示的缺口"), value: gaps(removed), wide: true }] : [])
    ]} />
    {changed && view.pendingAdjustment.length === 0 && <Alert type="info" title={t("本次无金额调整分录，仅核对缺口变化。")} />}
    {!changed && <p className="muted">{t("与比较版本的可见缺口一致。")}</p>}
    <p className="muted">{t("缺口清单沿本次受权投影核对。调整追加到开放月份，关期原版继续保留。")}</p>
  </RecordDetailStack>;
}
