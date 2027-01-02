/** 核对同一原工单的逐项处理结果。只提交尚未通过的项目，验收凭证限本次原提交。 */
import { InputNumber } from "antd";
import { useQuery } from "@tanstack/react-query";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, Button, DatePicker, Form, FormSection, Input, RecordDetailStack, RecordDisclosure, RecordFacts, Select } from "@rental-os/platform-admin/ui";
import type { PreventiveResult, PreventiveWorkView } from "@rental-os/rental-core";
import { matchesPreventiveWork, preventiveProjectComplete } from "@rental-os/rental-core/clients/staff";
import { businessDateBinding, businessInstantValid } from "../business-date";
import { businessDateKey } from "@rental-os/rental-core/business-day";
import { AssetPeriodLink } from "../catalog/AssetPeriodLink";
import { rentalRecordRead } from "../orders/page-context";
import { PreventiveProjectFacts, usePreventiveTime } from "./PreventiveFacts";
import { PreventiveDecision, type DecisionFields, type DecisionProps } from "./PreventiveDecision";
import { pmDecisions } from "./preventive-messages";
import { WORK_ORDER_STATUS_LABELS } from "./work-order-labels";

type Project = PreventiveWorkView["projects"][number];
function ResultFields({ index, item, zone, needMeter, attachments, mayReadInspection, lot }: {
  lot?: PreventiveWorkView["lotProgress"];
  index: number; item: Project; zone: string; needMeter: boolean; attachments: string[]; mayReadInspection: boolean;
}) {
  const { t } = useLocale(), form = Form.useFormInstance<DecisionFields>();
  const passed = Form.useWatch(["results", index, "decision"], form) === "passed";
  const required = [{ required: true }];
  return <FormSection title={item.project.name} description={item.project.acceptance}>
    <Form.Item name={["results", index, "decision"]} label={t("验收结论")} rules={required}>
      <Select options={Object.entries(pmDecisions).map(([value, label]) => ({ value, label: t(label), disabled: value === "passed" && needMeter && !mayReadInspection }))} />
    </Form.Item>
    {lot && passed && <Form.Item name={["results", index, "quantity"]} preserve={false}
      label={t("本次通过数量") + " · " + lot.unit} rules={[{ required: true, type: "integer", min: 1, max: lot.remainingQuantity }]}>
      <InputNumber min={1} max={lot.remainingQuantity} changeOnBlur={false} />
    </Form.Item>}
    <Form.Item name={["results", index, "occurredAt"]} label={t("项目实际时点") + " · " + zone} rules={required} {...businessDateBinding(zone)}>
      <DatePicker showTime needConfirm showNow={false} format="YYYY-MM-DD HH:mm:ss" />
    </Form.Item>
    <Form.Item name={["results", index, "description"]} label={t("项目处理说明")} rules={[{ required: true, whitespace: true }]}><Input.TextArea maxLength={1000} /></Form.Item>
    {needMeter && !mayReadInspection && <Alert type="warning" title={t("核对养护原检查须有对应订单读取权")} />}
    {needMeter && passed && mayReadInspection && <>
      <Form.Item name={["results", index, "inspectionId"]} label={t("原检查编号")} rules={required} preserve={false}><Input maxLength={191} /></Form.Item>
      <Form.Item name={["results", index, "inspectionRevision"]} label={t("原检查修订")} rules={required} preserve={false}><InputNumber min={1} precision={0} changeOnBlur={false} /></Form.Item>
    </>}
    {item.project.evidence.map((label, i) => <Form.Item key={label} name={["results", index, "attachments", i]} label={label} rules={passed ? required : []}>
      <Select allowClear placeholder={t("从本次工单提交的附件中选择")} options={attachments.map(value => ({ value, label: value }))} />
    </Form.Item>)}
  </FormSection>;
}

export function PreventiveReview({ operation, workOrderId, openWork, openPlan, openAsset, openControl, onComplete }: DecisionProps & {
  openControl?(assetId: string, controlId: string): void;
  workOrderId: string; openWork(): void; openPlan(id: string, revision: number): void; openAsset?(id: string): void;
}) {
  const { t } = useLocale(), { work, catalog, orders } = operation.context;
  const query = useQuery({ ...rentalRecordRead, meta: { liveRefresh: false }, refetchOnWindowFocus: false, refetchOnReconnect: false,
    queryKey: ["rental-core", "preventive-work", catalog.scopeKey, workOrderId],
    queryFn: () => operation.protect(async () => {
      const result = await operation.api.work(workOrderId);
      if (result.workOrderId !== workOrderId || !result.projects.length || result.projects.length > 32
        || new Set(result.projects.map(item => item.cycleId)).size !== result.projects.length) throw new Error(t("养护原件读取失败"));
      const plans = new Map(result.projects.map(item => [item.planId + ":" + item.planRevision, item]));
      const [originals, versions] = await Promise.all([work.api.workOrders(), Promise.all([...plans.values()].map(async item => {
        const { latest } = await operation.api.detail(item.planId, item.planRevision);
        if (latest.action !== "activate" || latest.planId !== item.planId || latest.revision !== item.planRevision) throw new Error(t("养护原件读取失败"));
        return latest;
      }))]);
      const original = originals.find(item => item.id === workOrderId);
      if (!original || original.status !== result.status || original.assetControl?.id !== (result.controlId ?? undefined)
        || versions.some(row => !matchesPreventiveWork(result, row.plan, original))) throw new Error(t("当前工单与养护依据不符，请重新读取。"));
      const projects = result.projects.map(item => {
        const version = versions.find(row => row.planId === item.planId && row.revision === item.planRevision);
        const conditions = version?.basis.projects.find(row => row.id === item.project.id)?.conditions;
        if (!version || !conditions?.length || item.result && item.result.cycleId !== item.cycleId) throw new Error(t("养护原件读取失败"));
        return { item, conditions, needMeter: conditions.some(row => row.kind === "meter"), zone: version.basis.timeZone };
      });
      return { original, result, projects };
    }) });
  const data = query.isSuccess && query.fetchStatus === "idle" && !query.isPlaceholderData ? query.data : undefined;
  const at = usePreventiveTime(data?.projects[0]?.zone ?? "UTC");
  if (!data) return <Alert type={query.isError ? "warning" : "info"} title={t(query.isError ? "无法核对本工单的养护项目，请核对原工单及范围。" : "正在读取原件")}
    action={query.isError ? <ActionButton label={t("重新读取")} variant="secondary" onAction={() => query.refetch({ throwOnError: true })} /> : undefined} />;
  const { original, result, projects } = data;
  const lot = result.lotProgress;
  const pending = projects.filter(({ item }) => !preventiveProjectComplete(result, item));
  const mayReadInspection = orders.session.hasPermission("rental-os:order:view");
  const self = original.assigneeId === catalog.actorId;
  const reviewable = operation.allowed("review") && result.status === "pending_review" && pending.length > 0;
  const submissionHash = result.submissionHash;
  return <RecordDetailStack>
    <RecordFacts items={[
      { key: "number", label: "工单编号", value: <><Button type="link" onClick={openWork}>{original.workNo}</Button>
        {original.status === "completed" && original.reviewedAt && (lot || original.assetId) &&
          <AssetPeriodLink payments assetId={lot ? "lot:" + lot.lotId : original.assetId!}
            month={businessDateKey(original.startedAt ?? original.reviewedAt, projects[0].zone).slice(0, 7)} check={() => operation.check()} />}</> },
      { key: "status", label: "工单进度", value: t(WORK_ORDER_STATUS_LABELS[original.status].label) },
      ...(lot ? [{ key: "lot", label: "经营批次编号", value: lot.lotId, wide: true },
        { key: "assigned", label: "工单数量", value: original.quantity + " " + lot.unit },
        { key: "accepted", label: "本期累计通过", value: lot.acceptedQuantity + " " + lot.unit },
        { key: "remaining", label: "本期剩余", value: lot.remainingQuantity + " " + lot.unit }]
        : [{ key: "asset", label: "资产编号", value: original.assetId && openAsset
          ? <Button type="link" onClick={() => openAsset(original.assetId!)}>{original.assetId}</Button> : original.assetId }]),
      { key: "place", label: "地点编号", value: original.locationId },
      { key: "operator", label: "负责人", value: original.assigneeName ?? original.assigneeId ?? t("未指派") },
      { key: "zone", label: "营业时区", value: projects[0].zone },
      ...(original.startedAt ? [{ key: "start", label: "开始时间", value: at(original.startedAt) }] : []),
      ...(original.submittedAt ? [{ key: "submit", label: "提交时间", value: at(original.submittedAt) }] : []),
      ...(original.result ? [{ key: "result", label: "处理结果", value: original.result, wide: true }] : []),
      ...(result.controlId ? [{ key: "control", label: "管控编号", value: openControl && original.assetId
        ? <Button type="link" onClick={() => openControl(original.assetId!, result.controlId!)}>{result.controlId}</Button> : result.controlId, wide: true }] : []),
      ...(result.deferral ? [
        { key: "why", label: "延期原因", value: result.deferral.reason, wide: true },
        { key: "limit", label: "最晚开始时间", value: at(result.deferral.latestStartAt) },
        { key: "planned", label: "管控开始时间", value: at(result.deferral.startAt) },
        { key: "end", label: "原预计结束时间", value: result.deferral.plannedEndAt ? at(result.deferral.plannedEndAt) : t("未设置") },
        { key: "release", label: "管控类型与修订", value: [result.deferral.typeCode, result.deferral.typeRevision, t("验收后另行解除")].join(" · ") }
      ] : [])
    ]} />
    {projects.map(({ item, conditions, zone }) => <RecordDisclosure key={item.cycleId} title={item.project.name + " · " + t(item.result?.decision === "passed"
      && lot?.remainingQuantity ? "部分通过" : item.result ? pmDecisions[item.result.decision] : "待核实")}>
      <RecordFacts items={[
        { key: "cycle", label: "养护周期编号", value: item.cycleId, wide: true },
        { key: "plan", label: "待办原计划修订", value: <Button type="link" onClick={() => openPlan(item.planId, item.planRevision)}>{item.planId} · {item.planRevision}</Button>, wide: true },
        { key: "revision", label: "执行修订", value: item.revision }, { key: "by", label: "登记人", value: item.recordedBy },
        { key: "when", label: "登记时间", value: at(item.recordedAt) },
        ...(item.result ? [{ key: "occurred", label: "项目实际时点", value: at(item.result.occurredAt) },
          ...(lot && item.result.quantity ? [{ key: "last", label: "上次通过数量", value: item.result.quantity + " " + lot.unit }] : []),
          { key: "description", label: "项目处理说明", value: item.result.description, wide: true },
          ...(item.result.inspection ? [{ key: "inspection", label: "原检查及修订", value: item.result.inspection.id + " · " + item.result.inspection.revision }] : []),
          ...item.result.evidence.map((file, i) => ({ key: "attachment" + i, label: file.requirement, value: file.attachment }))] : [])
      ]} />
      <PreventiveProjectFacts project={item.project} conditions={conditions} zone={zone} />
    </RecordDisclosure>)}
    {reviewable && (self || !submissionHash) && <Alert type="warning" title={t(self ? "处理人不能自行验收养护项目" : "当前工单缺少可验收的提交依据")} />}
    {reviewable && !self && submissionHash && <PreventiveDecision operation={operation} onComplete={onComplete} identity={submissionHash} action="review"
      command={({ results, reason }) => {
        const items = pending.map(({ item, needMeter }, index): PreventiveResult => {
          const row = results?.[index];
          if (!row || !businessInstantValid(row.occurredAt) || !original.startedAt || !original.submittedAt
            || !(Date.parse(row.occurredAt) >= Date.parse(original.startedAt) && (!item.result || Date.parse(row.occurredAt) >= Date.parse(item.recordedAt))
              && Date.parse(row.occurredAt) <= Date.parse(original.submittedAt)))
            throw new Error(t("项目实际时点须在本次处理开始或返工后、工单提交前"));
          const evidence = item.project.evidence.flatMap((requirement, i) => {
            const attachment = row.attachments?.[i];
            if (attachment && !original.attachments.includes(attachment)) throw new Error(t("项目凭证须来自本次工单提交的附件"));
            return attachment ? [{ requirement, attachment }] : [];
          });
          const quantity = lot && row.decision === "passed" ? row.quantity : undefined;
          if (lot && row.decision === "passed" && (!quantity || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > lot.remainingQuantity))
            throw new Error(t("请按本期剩余数量填写通过数量"));
          return { cycleId: item.cycleId, expectedRevision: item.revision, evidence, decision: row.decision, ...(quantity && { quantity }),
            description: row.description.trim(), occurredAt: row.occurredAt, inspection: needMeter && row.decision === "passed"
              ? { id: row.inspectionId!.trim(), revision: row.inspectionRevision! } : null };
        });
        return { action: "review", operationId: crypto.randomUUID(), submissionHash, workOrderId, results: items, reason: reason.trim(), confirmed: true };
      }}>
      <Alert type="info" title={t(lot ? "按实际合格数量验收，余量继续隔离并留在原工单。" : "仅合格项目推进基线。返工、管控解除与可租状态分别核对。")}/>
      {pending.map(({ item, zone, needMeter }, index) => <ResultFields key={item.cycleId} item={item} zone={zone} needMeter={needMeter} lot={lot}
        index={index} attachments={original.attachments} mayReadInspection={mayReadInspection} />)}
    </PreventiveDecision>}
  </RecordDetailStack>;
}
