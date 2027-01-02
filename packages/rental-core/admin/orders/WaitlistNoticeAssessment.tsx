/** 只读当前受权修订的通知依据。原机会运输、当前条件和最早再核时点分别展示。 */
import type { WaitlistIntent, WaitlistNoticeReason } from "@rental-os/rental-core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, DataTableText, RecordDetailStack, RecordFacts } from "@rental-os/platform-admin/ui";
import { WaitlistNotices } from "./WaitlistOperations";
import { waitlistNoticeStages, waitlistReason } from "./waitlist-messages";

const states = { recorded: "已有通知依据", recheck_required: "通知条件需要再核", unknown: "通知依据待核" };
const sources = { observation: "原匹配观察", revision: "当前修订记录", opportunity: "原通知机会" };
const reasons: Partial<Record<WaitlistNoticeReason, string>> = {
  not_consented: "本修订缺少明确短信同意", frequency_limited: "原依据为提醒限频"
};

export function WaitlistNoticeAssessment({ row, at, detailed = false, compact = false }: {
  row: WaitlistIntent; at(value: string): string; detailed?: boolean; compact?: boolean;
}) {
  const { t } = useLocale();
  const value = row.noticeAssessment;
  const consent = row.fields.consent?.sms === true ? "已明确同意" : "未明确同意";
  const missing = t("本次未提供通知评估。历史运输与当前发送资格须分别核对。");
  if (!value) return detailed ? <Alert type="info" title={t("未提供通知评估")} description={missing} />
    : <DataTableText primary={t("未提供通知评估")} secondary={missing} />;
  if (value.revision !== row.revision || !Number.isSafeInteger(value.revision) || !Number.isFinite(Date.parse(value.asOf))) {
    const changed = t("通知依据与当前修订不符，请刷新原候补核对。");
    return detailed ? <Alert type="warning" title={t("通知依据待核")} description={changed} />
      : <DataTableText primary={t("通知依据待核")} secondary={changed} />;
  }
  const state = Object.hasOwn(states, value.state) ? states[value.state] : states.unknown;
  const source = value.source && Object.hasOwn(sources, value.source) ? sources[value.source] : "原依据来源待核";
  const reason = value.reason ? reasons[value.reason] ?? waitlistReason(value.reason)
    : "未列示具体通知原因";
  const time = (input?: string) => input && Number.isFinite(Date.parse(input)) ? at(input) : t("待核实");
  const showObserved = value.source === "observation" || value.source === "opportunity" || value.observedAt !== undefined;
  const showRecorded = value.source === "revision" || value.recordedAt !== undefined;
  const opportunity = value.opportunity?.revision === value.revision ? value.opportunity : undefined;
  const stage = opportunity && Object.hasOwn(waitlistNoticeStages, opportunity.status) ? waitlistNoticeStages[opportunity.status] : "结果待核";
  if (!detailed) return <DataTableText primary={t(state)} secondary={<>
    {t("原依据原因")} · {t(reason)}<br />
    {t("原依据来源")} · {t(source)}
    {showObserved && <> · {t("原观察时点")} {time(value.observedAt)}</>}
    {showRecorded && <> · {t("原修订落账时间")} {time(value.recordedAt)}</>}
    <br />{t("评估截至时点")} · {time(value.asOf)}
    <br />{t("当前修订短信同意")} · {t(consent)}
    {value.recheckNotBefore && <><br />{t("最早可再核时点")} · {time(value.recheckNotBefore)}<br />{t("到点仍须重新核对通知条件")}</>}
    {opportunity && <><br />{t("原通知机会")} · {opportunity.opportunityId} · {t(stage)}</>}
  </>} />;
  return <RecordDetailStack>
    <RecordFacts items={[
      { key: "state", label: t("通知依据"), value: t(state) },
      { key: "reason", label: t("原依据原因"), value: t(reason), wide: true },
      { key: "revision", label: t("依据修订"), value: value.revision },
      { key: "asOf", label: t("评估截至时点"), value: time(value.asOf) },
      { key: "source", label: t("原依据来源"), value: t(source) },
      { key: "zone", label: t("时区"), value: row.fields.demand.timeZone },
      ...(showObserved ? [{ key: "observed", label: t("原观察时点"), value: time(value.observedAt) }] : []),
      ...(showRecorded ? [{ key: "recorded", label: t("原修订落账时间"), value: time(value.recordedAt) }] : []),
      { key: "consent", label: t("当前修订短信同意"), value: t(consent) },
      ...(value.recheckNotBefore ? [{ key: "recheck", label: t("最早可再核时点"), value: time(value.recheckNotBefore), wide: true }] : [])
    ]} />
    <p className="muted">{t("已有依据只表示原记录可核。发送、受理、送达和打开分别以原任务为准。")}</p>
    {value.recheckNotBefore && <p className="muted">{t("到点后仍须重新核对政策、短信同意和完整方案。本人查货沿原入口独立办理。")}</p>}
    {opportunity ? <>
      <strong>{t("本修订原机会的运输状态")}</strong>
      <WaitlistNotices rows={[opportunity]} compact={compact} at={input => time(input)} />
    </> : <p className="muted">{t("本次评估未提供可核原机会，历史记录见通知履历。")}</p>}
  </RecordDetailStack>;
}
