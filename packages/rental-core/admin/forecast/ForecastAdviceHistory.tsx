/** 历史逐次读取原建议和原收据，当前办理与原业务结果继续从各自正式入口核对。 */
import { useState } from "react";
import { ActionButton, Alert, Button, ListSection, RecordDetailStack, RecordFacts, Table, useCompactList } from "@rental-os/platform-admin/ui";
import type { ForecastAdvice } from "@rental-os/rental-core";
import type { RentalOrderPageContext } from "../orders/page-context";
import { adviceActions, adviceStates, useAdviceText } from "./advice-messages";
import { ForecastAdviceDetails } from "./ForecastAdviceDetails";
import type { ForecastAdviceWork } from "./useForecastAdvice";

export function ForecastAdviceHistory({ context, scope, work, openRun }: {
  context: RentalOrderPageContext; scope: string; work: ForecastAdviceWork; openRun(id: string): Promise<void>;
}) {
  const { t } = useAdviceText(), { compact, toggle } = useCompactList();
  const [selected, setSelected] = useState<ForecastAdvice>();
  const page = work.history, original = page?.rows.find(row => row.advice === selected);
  const show = (value: ForecastAdvice) => { work.assertHistory(value); setSelected(value); };
  return <ListSection title={t("采用历史与原修订")} extra={<div>{toggle}
    <ActionButton label={t("读取原修订历史")} disabled={work.busy || !work.view} onAction={() => work.readHistory()} />
  </div>}><RecordDetailStack>
    {page && <>
      {!page.rows.length && <p>{t("当前范围未核到原修订记录。")}</p>}
      <Table rowKey={row => String(row.receipt.revision)} dataSource={page.rows} pagination={false} scroll={{ x: "max-content" }}
        compactRow={compact ? row => <RecordFacts items={[
          { key: "revision", label: t("原建议修订"), value: row.receipt.revision },
          { key: "action", label: t("原动作"), value: t(adviceActions[row.receipt.action]) },
          { key: "state", label: t("当次建议状态"), value: t(adviceStates[row.advice.state]) },
          { key: "at", label: t("原动作时点（UTC）"), value: row.receipt.occurredAt, wide: true },
          { key: "operation", label: t("原操作号"), value: row.receipt.operationId, wide: true },
          { key: "open", label: t("详情"), value: <Button disabled={work.busy} onClick={() => show(row.advice)}>{t("查看本次原修订")}</Button> }
        ]} /> : undefined} columns={[
          { title: t("原建议修订"), render: (_, row) => row.receipt.revision },
          { title: t("原动作"), render: (_, row) => t(adviceActions[row.receipt.action]) },
          { title: t("当次建议状态"), render: (_, row) => t(adviceStates[row.advice.state]) },
          { title: t("原动作时点（UTC）"), render: (_, row) => row.receipt.occurredAt },
          { title: t("原操作号"), render: (_, row) => row.receipt.operationId },
          { title: t("详情"), render: (_, row) => <Button disabled={work.busy} onClick={() => show(row.advice)}>{t("查看本次原修订")}</Button> }
        ]} />
      {page.nextBeforeRevision !== null && <ActionButton label={t("读取更早修订")} disabled={work.busy} onAction={() => work.readHistory(true)} />}
    </>}
    {original && <ListSection title={t("本次原建议与收据")} extra={<Button onClick={() => setSelected(undefined)}>{t("收起原修订")}</Button>}>
      <RecordDetailStack>
        <Alert type="info" title={t("历史按当次原文和收据查阅。当前办理、原业务及资金结果请分别重新读取。")}/>
        <RecordFacts items={[
          { key: "operation", label: t("原操作号"), value: original.receipt.operationId, wide: true },
          { key: "revision", label: t("原建议修订"), value: original.receipt.revision },
          { key: "at", label: t("原动作时点（UTC）"), value: original.receipt.occurredAt },
          { key: "hash", label: t("当次原建议摘要"), value: original.receipt.adviceHash, wide: true }
        ]}/>
        <ForecastAdviceDetails value={original.advice} context={context} scope={scope} busy={work.busy} canWrite={false} historical
          expired={original.advice.state === "expired"} assertCurrent={() => work.assertHistory(original.advice)}
          openRun={async id => { work.assertHistory(original.advice); await openRun(id); }}/>
      </RecordDetailStack>
    </ListSection>}
  </RecordDetailStack></ListSection>;
}
