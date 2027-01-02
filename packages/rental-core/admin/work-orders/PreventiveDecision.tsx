/** 逐次确认实际办理动作。启用核对原草稿的预览版本，安排和验收使用原周期修订。 */
import { useMemo, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { UnsavedChangesGuard } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, App, Checkbox, DatePicker, Form, Input, ListSection, RecordDetailStack, RecordFacts, SaveButton, Select } from "@rental-os/platform-admin/ui";
import type { PreventiveDue, PreventiveExecution, PreventiveResult, PreventiveView } from "@rental-os/rental-core";
import { canArrangePreventive as canArrange, preventiveArrangementTarget } from "@rental-os/rental-core/clients/staff";
import { businessDateBinding, businessInstantValid } from "../business-date";
import { rentalRecordRead } from "../orders/page-context";
import { useOrderEditor } from "../orders/useOrderEditor";
import { PreventiveObservations, PreventiveVersionFacts, usePreventiveTime } from "./PreventiveFacts";
import { pmActions } from "./preventive-messages";
import type { PreventiveOperation, PreventiveResultRecord } from "./usePreventiveOperation";
import { WORK_ORDER_TYPE_LABELS } from "./work-order-labels";

export type DecisionFields = {
  reason: string; confirmed: boolean; additional?: string[]; assigneeId?: string; controlMode?: "none" | "ordinary" | "emergency";
  typeCode?: string; startAt?: string; plannedEndAt?: string; emergencyConfirmed?: boolean; confirmAutomaticWorkOrders?: boolean;
  confirmCommercialDeferral?: boolean;
  results?: Array<{ decision: PreventiveResult["decision"]; occurredAt: string; description: string;
    quantity?: number; inspectionId?: string; inspectionRevision?: number; attachments?: string[] }>;
};
type Command = Parameters<PreventiveOperation["run"]>[0];
export type DecisionProps = { operation: PreventiveOperation; onComplete(result: PreventiveResultRecord): Promise<void> };
export function PreventiveDecision({ identity, action, children, disabled, activeRevision, command, operation, onComplete, initialValues }: DecisionProps & {
  identity: string; action: Exclude<keyof typeof pmActions, "draft">; children?: ReactNode; disabled?: boolean; activeRevision?: number;
  command(values: DecisionFields): NonNullable<Command>; initialValues?: Partial<DecisionFields>;
}) {
  const { t } = useLocale(), { message } = App.useApp();
  const [form] = Form.useForm<DecisionFields>();
  const locked = !!disabled || operation.disabled || !operation.allowed(action);
  const editor = useOrderEditor({ form, identity, disabled: locked,
    onError: error => message.error(error instanceof Error ? error.message : t("请核对办理内容")),
    onSave: async values => {
      if (!editor.isCurrent() || values.confirmed !== true || locked) throw new Error(t("请确认本次办理"));
      const input = command(values);
      if (input.action !== action) throw new Error(t("养护范围已变化，请重新读取。"));
      const result = await operation.run(input, activeRevision);
      editor.markClean();
      await onComplete(result);
    } });
  const saveForm = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  return <ListSection title={t(pmActions[action])}>
    <UnsavedChangesGuard dirty={editor.dirty} busy={editor.busy} />
    <Form form={form} layout="vertical" initialValues={initialValues} disabled={locked} {...editor.formProps} onValuesChange={(changed, values) => {
      editor.formProps.onValuesChange?.(changed, values);
      if (!Object.hasOwn(changed, "confirmed")) form.setFieldValue("confirmed", false);
      if (Object.hasOwn(changed, "controlMode")) {
        for (const field of ["typeCode", "startAt", "plannedEndAt", "emergencyConfirmed"] as const) form.setFieldValue(field, undefined);
      }
    }}>
      {children}
      <Form.Item name="reason" label={t(action === "arrange" ? "办理原因（延期时说明调整理由）" : "办理原因")} rules={[{ required: true, whitespace: true }]}><Input.TextArea maxLength={500} /></Form.Item>
      <Form.Item name="confirmed" valuePropName="checked" rules={[{ validator: async (_, value) => { if (value !== true) throw new Error(t("请确认本次办理")); } }]}>
        <Checkbox>{t("已核对养护对象、原件修订和本次办理内容")}</Checkbox>
      </Form.Item>
      <SaveButton label={t(pmActions[action])} pending={editor.busy} form={saveForm} onSave={editor.submit} onActionError={editor.onActionError} disabled={locked} />
    </Form>
  </ListSection>;
}

export function PreventivePublish({ operation, view, action, onComplete }: DecisionProps & {
  view: PreventiveView; action: "activate" | "disable" | "scan";
}) {
  const { t } = useLocale();
  const { latest, active } = view, { planId, revision } = latest;
  const version = action === "activate" ? latest : active;
  const eligible = operation.allowed(action) && !!version && (action === "activate" ? latest.action === "draft"
    : action === "scan" || !version.plan.projects.some(row => row.mandatory));
  const query = useQuery({ ...rentalRecordRead, refetchOnWindowFocus: false, refetchOnReconnect: false, meta: { liveRefresh: false },
    queryKey: ["rental-core", "preventive-activation", operation.context.catalog.scopeKey, planId, revision],
    enabled: eligible && action === "activate", queryFn: () => operation.protect(async () => {
      const result = await operation.api.preview({ planId, expectedRevision: revision, plan: latest.plan });
      if (result.planId !== planId || result.revision !== revision || !/^[a-f0-9]{64}$/u.test(result.previewHash)
        || result.rows.some(row => row.target.locationId !== latest.plan.locationId)) throw new Error(t("养护条件或基线已变化，请重新试算。"));
      return result;
    }) });
  const preview = action === "activate" && query.isSuccess && query.fetchStatus === "idle" && !query.isPlaceholderData ? query.data : undefined;
  if (!eligible || !version) return <Alert type="warning" title={t("当前修订不可办理，请重新读取原计划。")} />;
  const automatic = version.plan.projects.filter(project => project.automaticWorkOrder);
  const confirmAutomatic = action === "activate" && automatic.length > 0;
  const confirmDeferral = action === "activate" && version.plan.projects.some(project => project.commercialDeferral);
  const canSchedule = () => operation.allowed("arrange") && operation.context.orders.getSession().user?.dataScope !== "own";
  const missingAccess = confirmAutomatic && !canSchedule();
  return <RecordDetailStack>
    <PreventiveVersionFacts version={version} />
    {action === "activate" && !preview && <Alert type={query.isError ? "error" : "info"} title={t(query.isError ? "养护原件读取失败" : "正在读取原件")} />}
    {preview && <PreventiveObservations preview={preview} projects={latest.plan.projects} title={t("启用前复核")} />}
    {preview && !preview.targetCount && <Alert type="warning" title={t("当前范围没有可启用的养护对象")} />}
    {action === "disable" && <Alert type="warning" title={t("停用后保留原工单、到期依据与独立限制。")} />}
    {action === "scan" && <Alert type="info" title={t(automatic.length
      ? "本次仅补充到期待办。已启用自动安排的项目由到期作业核对后建单。"
      : "仅为生效版已到期或逾期的项目生成待办。安排工单须另行确认。")} />}
    {confirmAutomatic && <Alert type="warning" title={t("自动创建普通工单")}
      description={automatic.map(project => project.name + " · " + project.id).join("、")} />}
    {missingAccess && <Alert type="warning" title={t("启用自动建单须同时具备计划发布、安排和原工单处理权限及相应地点范围")} />}
    <PreventiveDecision operation={operation} onComplete={onComplete} action={action} activeRevision={active?.revision}
      identity={JSON.stringify([planId, revision, action, preview?.previewHash])} disabled={missingAccess || action === "activate" && !preview?.targetCount}
      command={({ reason, confirmAutomaticWorkOrders, confirmCommercialDeferral }) => {
        const base = { planId, expectedRevision: revision, operationId: crypto.randomUUID(), confirmed: true as const, reason: reason.trim() };
        if (action !== "activate") return { ...base, action };
        if (!preview?.targetCount) throw new Error(t("养护条件或基线已变化，请重新试算。"));
        if (confirmAutomatic && (!canSchedule() || confirmAutomaticWorkOrders !== true))
          throw new Error(t("请按草稿明确核对本计划的自动建单项目"));
        if (confirmDeferral && confirmCommercialDeferral !== true) throw new Error(t("请核对各项目的延期依据和最晚开始时间"));
        return { ...base, action, previewHash: preview.previewHash, ...(confirmAutomatic && { confirmAutomaticWorkOrders: true as const }),
          ...(confirmDeferral && { confirmCommercialDeferral: true as const }) };
      }}>
      {confirmDeferral && <Form.Item name="confirmCommercialDeferral" valuePropName="checked" rules={[{
        validator: async (_, value) => { if (value !== true) throw new Error(t("请核对各项目的延期依据和最晚开始时间")); }
      }]}><Checkbox>{t("已核对各项目的延期依据和最晚开始时间，同意按本版办理")}</Checkbox></Form.Item>}
      {confirmAutomatic && <Form.Item name="confirmAutomaticWorkOrders" valuePropName="checked" rules={[{
        validator: async (_, value) => { if (value !== true) throw new Error(t("请按草稿明确核对本计划的自动建单项目")); }
      }]}><Checkbox>{t("我已核对适用资产，同意上述项目到期时自动创建普通工单")}</Checkbox></Form.Item>}
    </PreventiveDecision>
  </RecordDetailStack>;
}

export { canArrange };
function ArrangementFields({ choices, zone, limitFor, ordinary, emergency }: {
  choices: Array<{ code: string; name: string; revision: number }>; zone: string;
  limitFor(ids: string[]): string | null; ordinary: boolean; emergency: boolean;
}) {
  const { t } = useLocale(), form = Form.useFormInstance<DecisionFields>();
  const mode = Form.useWatch("controlMode", form);
  const additional = Form.useWatch("additional", form);
  const limit = limitFor(additional ?? []);
  const start = Form.useWatch("startAt", form);
  const at = usePreventiveTime(zone);
  const dateRule = { validator: async (_: unknown, value?: string) => {
    if (!businessInstantValid(value)) throw new Error(t("请核对营业时区与安排时间"));
  } };
  if (!choices.length || !ordinary && !emergency) return null;
  return <>
    <Form.Item label={t("养护安排方式")} name="controlMode" rules={[{ required: true }]}><Select options={[
      { value: "none", label: t("立即安排原工单") },
      ...(ordinary ? [{ value: "ordinary", label: t("绑定阻租管控及工单") }] : []),
      ...(emergency ? [{ value: "emergency", label: t("紧急停租并安排工单") }] : [])
    ]} /></Form.Item>
    {(mode === "ordinary" || mode === "emergency") && <>
      <Form.Item name="typeCode" label={t("管控类型与修订")} rules={[{ required: true }]}><Select options={choices.map(row => ({
        value: row.code, label: [row.name, row.code, row.revision].join(" · ") }))} /></Form.Item>
      {mode === "ordinary" && <>
        <p>{limit ? t("最晚开始时间") + " · " + at(limit) + " · " + zone : t("所选项目须立即办理，不能延期")}</p>
        {(limit || start) && <Form.Item name="startAt" label={t("开始时间（留空立即开始）") + " · " + zone}
          rules={[dateRule, { validator: async (_, value?: string) => {
            if (value && (!limit || Date.parse(value) > Date.parse(limit))) throw new Error(t("请核对各项目的延期依据和最晚开始时间"));
          } }]} {...businessDateBinding(zone)}><DatePicker showTime needConfirm showNow={false} format="YYYY-MM-DD HH:mm:ss" /></Form.Item>}
      </>}
      <Form.Item name="plannedEndAt" label={t("预计结束时间") + " · " + zone} rules={[dateRule]} {...businessDateBinding(zone)}>
        <DatePicker showTime needConfirm showNow={false} format="YYYY-MM-DD HH:mm:ss" /></Form.Item>
      {mode === "emergency" && <Form.Item name="emergencyConfirmed" valuePropName="checked"
        rules={[{ validator: async (_, value) => { if (value !== true) throw new Error(t("请确认紧急停租")); } }]}>
        <Checkbox>{t("已核实须立即停租，冲突订单留待另行处理")}</Checkbox>
      </Form.Item>}
    </>}
  </>;
}

export function PreventiveArrange({ operation, view, due, onComplete, startAt }: DecisionProps & { view: PreventiveView; due: PreventiveDue; startAt?: string }) {
  const { t } = useLocale();
  const { orders, catalog, work } = operation.context;
  const { latest, active, preview } = view;
  const ordinary = orders.session.hasPermission("rental-core:asset:control:manage");
  const emergency = !!orders.session.user?.permissions?.includes("rental-core:asset:control:emergency");
  const query = useQuery({ ...rentalRecordRead, meta: { liveRefresh: false }, refetchOnWindowFocus: false, refetchOnReconnect: false,
    queryKey: ["rental-core", "preventive-arrange", catalog.scopeKey, latest.planId, due.cycleId, due.pendingRevision, due.executionRevision],
    enabled: operation.allowed("arrange") && canArrange(due),
    queryFn: () => operation.protect(async () => {
      const version = due.pendingRevision === active?.revision ? active : (await operation.api.detail(latest.planId, due.pendingRevision!)).latest;
      if (version.action !== "activate" || version.planId !== latest.planId || version.revision !== due.pendingRevision
        || due.target.locationId !== version.plan.locationId) throw new Error(t("养护原件读取失败"));
      const project = version.plan.projects.find(row => row.id === due.projectId);
      const target = preventiveArrangementTarget(due, version.plan);
      if (!project || !target) throw new Error(t("养护原件读取失败"));
      const [staff, policies] = await Promise.all([work.api.workOrderAssignees(due.target.locationId),
        target.kind === "asset" && (ordinary || emergency) ? catalog.api.assetControlTypes() : []]);
      return { version, project, staff, target, policies: policies.filter(item => item.enabled && item.blocksRental && item.requiresWorkOrder
        && item.releaseRequiresAcceptance && item.workOrderType === project.workType) };
    }) });
  const data = query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle" ? query.data : undefined;
  if (!active || !preview || !canArrange(due) || !operation.allowed("arrange")) return <Alert type="warning" title={t("当前修订不可办理，请重新读取原计划。")} />;
  if (!data) return <Alert type={query.isError ? "error" : "info"} title={t(query.isError ? "养护原件读取失败" : "正在读取原件")} />;
  const { version, project, staff, policies, target } = data;
  // 日程只能预填普通管控的将来时点。依据失效时不允许静默改成当场建单。
  if (startAt !== undefined && (!ordinary || !policies.length || project.mandatory || target.kind !== "asset"
    || !businessInstantValid(startAt) || Date.parse(startAt) <= Date.now() || new Date(startAt).toISOString() !== startAt))
    return <Alert type="warning" title={t("拟定时间或管控条件已变化，请回日程重新核对")} />;
  const progress = due.lotProgress;
  const assignee = version.plan.assigneeId;
  const additional = target.kind === "lot" ? [] : preview.rows.filter(row => row.target.kind === "asset" && row.cycleId !== due.cycleId && row.target.id === due.target.id && canArrange(row)
    && row.pendingRevision === version.revision && version.plan.projects.some(item => item.id === row.projectId && item.workType === project.workType));
  const title = (row: PreventiveDue) => version.plan.projects.find(item => item.id === row.projectId)?.name ?? row.projectId;
  const blocked = !!assignee && !staff.some(row => row.id === assignee);
  const limitFor = (ids: string[]) => {
    const rows = [due, ...additional.filter(row => ids.includes(row.cycleId))];
    if (rows.length !== ids.length + 1) return null;
    const projects = rows.map(row => version.plan.projects.find(item => item.id === row.projectId)!);
    // 新版不能替旧待办补签。收紧或删除的原政策也不能继续预填。
    if (!projects.every(item => {
      const current = active?.plan.projects.find(p => p.id === item.id);
      return current && !current.mandatory && current.workType === item.workType
        && current.commercialDeferral?.basis === item.commercialDeferral?.basis
        && current.commercialDeferral?.latestStartAt === item.commercialDeferral?.latestStartAt;
    })) return null;
    const limit = operation.api.deferralLimit(projects);
    return limit && Date.parse(limit) > Date.now() ? limit : null;
  };
  const limit = limitFor([]);
  if (startAt && (!limit || Date.parse(startAt) > Date.parse(limit)))
    return <Alert type="warning" title={t("拟定时间或管控条件已变化，请回日程重新核对")} />;
  return <RecordDetailStack>
    <RecordFacts items={[
      { key: "target", label: "养护对象", value: due.target.label + " · " + due.target.id, wide: true },
      ...(progress ? [{ key: "left", label: "本次安排数量", value: progress.remainingQuantity + " " + progress.unit },
        { key: "done", label: "本期累计通过", value: progress.acceptedQuantity + " " + progress.unit }] : []),
      { key: "project", label: "养护项目", value: project.name }, { key: "type", label: "工单类型", value: t(WORK_ORDER_TYPE_LABELS[project.workType]) },
      { key: "version", label: "待办原计划修订", value: version.revision }, { key: "location", label: "地点编号", value: due.target.locationId }
    ]} />
    {blocked && <Alert type="warning" title={t("原计划负责人已不在可派范围")} />}
    <PreventiveDecision identity={due.cycleId + ":" + due.executionRevision} action="arrange" operation={operation} onComplete={onComplete} disabled={blocked}
      initialValues={{ assigneeId: assignee ?? undefined, controlMode: startAt ? "ordinary" : "none", startAt }} command={fields => {
        const chosen = fields.additional ?? [];
        const selected = [due, ...additional.filter(item => chosen.includes(item.cycleId))];
        if (selected.length !== 1 + chosen.length || assignee && fields.assigneeId !== assignee
          || fields.assigneeId && !staff.some(item => item.id === fields.assigneeId)) throw new Error(t("养护范围已变化，请重新读取。"));
        const cycles = selected.map(item => ({ cycleId: item.cycleId, planId: version.planId, planRevision: version.revision, expectedRevision: item.executionRevision }));
        if (target.kind === "lot") return { action: "arrange", lot: target, cycles, control: null, assigneeId: fields.assigneeId ?? null,
          operationId: crypto.randomUUID(), reason: fields.reason.trim(), confirmed: true };
        let control: Extract<PreventiveExecution, { action: "arrange" }>["control"] = null;
        if (fields.controlMode && fields.controlMode !== "none") {
          const policy = policies.find(item => item.code === fields.typeCode);
          const urgent = fields.controlMode === "emergency";
          if (!policy || (urgent ? !emergency || !fields.emergencyConfirmed : !ordinary)) throw new Error(t("请核对管控类型、授权与确认"));
          const start = fields.startAt;
          const latest = limitFor(chosen);
          if (start && (urgent || !latest || !(Date.parse(start) > Date.now()) || Date.parse(start) > Date.parse(latest)))
            throw new Error(t("请核对养护开始时间"));
          if (fields.plannedEndAt && !(Date.parse(fields.plannedEndAt) > (start ? Date.parse(start) : Date.now())))
            throw new Error(t("计划结束须晚于开始时间"));
          control = { typeCode: policy.code, revision: policy.revision, emergency: urgent, startAt: start ?? null, plannedEndAt: fields.plannedEndAt ?? null };
        }
        return { action: "arrange", assetId: due.target.id, cycles, control, assigneeId: fields.assigneeId ?? null,
          operationId: crypto.randomUUID(), reason: fields.reason.trim(), confirmed: true };
      }}>
      {additional.length > 0 && <Form.Item name="additional" label={t("合并同件同类到期项目")}><Select mode="multiple" maxCount={31}
        options={additional.map(item => ({ value: item.cycleId, label: title(item) + " · " + item.projectId }))} /></Form.Item>}
      <Form.Item name="assigneeId" label={t("负责人")}><Select allowClear disabled={!!assignee || operation.disabled} placeholder={t("未指派")}
        options={staff.map(item => ({ value: item.id, label: item.displayName + " · " + item.account }))} /></Form.Item>
      {target.kind === "lot" ? <Alert type="info" title={t(due.workStatus === "cancelled"
        ? "沿用原周期仍在隔离的余量，重排不重复扣减库存。" : "仅隔离本期到期数量。验收通过多少，解除多少养护隔离。")} /> : <>
        {project.commercialDeferral && <RecordFacts items={[{ key: "basis", label: "延期依据", value: project.commercialDeferral.basis, wide: true }]} />}
        <ArrangementFields choices={policies} zone={version.basis.timeZone} limitFor={limitFor} ordinary={ordinary} emergency={emergency} />
        <Alert type="info" title={t("提醒、工单与阻租分别核对。预计结束时间不自动解除限制。")} />
      </>}
    </PreventiveDecision>
  </RecordDetailStack>;
}
