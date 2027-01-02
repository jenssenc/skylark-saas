/** 材料按原修订展示。委托核对只显示获配任务，不能借预览取得附件或金额。 */
import { useState } from "react";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, RecordDisclosure, RecordFacts } from "@rental-os/platform-admin/ui";
import type { PreventiveMaterialRow, PreventiveTaskProjection } from "@rental-os/rental-core";
import { type MaterialContext, materialKinds } from "./PreventiveMaterialEditor";
import { usePreventiveTime } from "./PreventiveFacts";

const states = { source_changed: "原材料凭证已变化", evidence_missing: "缺少有效附件", scope_limited: "原件读取受限", verified: "已核对" };
export function PreventiveMaterialFacts({ row, operation, original, projects, zone }: MaterialContext & { row: PreventiveMaterialRow }) {
  const { t } = useLocale(), at = usePreventiveTime(zone);
  const [task, setTask] = useState<PreventiveTaskProjection>();
  const { entry, revision, voidedByRevision } = row;
  const project = entry && entry.kind !== "void" && projects.find(p => p.cycleId === entry.cycleId);
  const name = t(entry ? materialKinds[entry.kind] : states[row.state]);
  const title = [revision, name, entry && "quantity" in entry && entry.quantity + " " + entry.unit,
    entry?.kind === "outsource" && entry.providerName, voidedByRevision && t("已撤销关联"), at(row.recordedAt)].filter(Boolean).join(" · ");
  return <RecordDisclosure title={title}>
    <RecordFacts items={[
      { key: "by", label: "登记人", value: row.recordedBy }, { key: "time", label: "登记时间", value: at(row.recordedAt) },
      ...(voidedByRevision ? [{ key: "void", label: "撤销修订", value: voidedByRevision }] : []),
      ...(project ? [{ key: "project", label: "养护项目", value: project.project.name },
        { key: "cycle", label: "养护周期编号", value: project.cycleId, wide: true }] : []),
      ...(entry && "quantity" in entry ? [{ key: "item", label: "型号编号", value: entry.itemGroupId },
        { key: "quantity", label: "本次实际用量", value: entry.quantity + " " + entry.unit }] : []),
      ...(entry?.kind === "consume" ? [{ key: "ledger", label: "原领用流水", value: entry.ledgerEntryId, wide: true }] : []),
      ...(entry?.kind === "purchase" ? [{ key: "doc", label: "采购凭证与修订", value: entry.acquisitionId + " · " + entry.revision, wide: true },
        { key: "line", label: "原采购行", value: entry.lineId, wide: true }] : []),
      ...(entry?.kind === "outsource" ? [{ key: "provider", label: "受托服务商名称", value: entry.providerName },
        { key: "code", label: "受托服务商编号", value: entry.providerId },
        { key: "reference", label: "授权委托单号", value: entry.authorizationReference },
        { key: "task", label: "交给服务商的任务说明", value: entry.task, wide: true }] : []),
      ...(entry?.kind === "void" ? [{ key: "prior", label: "撤销的原修订", value: entry.targetRevision }] : []),
      ...(entry?.kind === "evidence" ? [{ key: "purpose", label: "凭证用途", value: entry.purpose }] : []),
      ...(entry && "fileIds" in entry && entry.fileIds.length ? [{ key: "files", label: "原工单附件", value: entry.fileIds.join(" · "), wide: true }] : []),
      ...(row.reason ? [{ key: "reason", label: "办理原因", value: row.reason, wide: true }] : [])
    ]} />
    {entry?.kind === "outsource" && !voidedByRevision && !["rejected", "cancelled"].includes(original.status) && operation.allowed("arrange") && <>
      <ActionButton variant="secondary" label={t("核对委托内容")} onAction={async () => {
        setTask(undefined);
        const data = await operation.protect(() => operation.api.providerTask({ workOrderId: original.id, providerId: entry.providerId, revision }));
        if (data.providerId !== entry.providerId || data.revision !== revision || data.recordedAt !== row.recordedAt
          || data.providerName !== entry.providerName || data.task !== entry.task) throw new Error(t("原材料凭证已变化"));
        setTask(data);
      }} />
      {task && <Alert type="info" title={task.providerName + " · " + task.providerId} description={task.task} />}
    </>}
  </RecordDisclosure>;
}
