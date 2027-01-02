/** 试算只读取当前范围内可核的原件。没有明确选择的首次基线保持缺失，保存草稿不发布。 */
import { useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { InputNumber } from "antd";
import { UnsavedChangesGuard } from "@rental-os/platform-admin/core";
import { formSnapshotFingerprint } from "@rental-os/platform-admin/forms";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, App, Button, Form, FormSection, Input, RecordDetailStack, RecordFacts, SaveButton, Select, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { LOT_READ_CODES, preventivePlan, type PreventivePlan, type PreventivePreview, type PreventiveVersion } from "@rental-os/rental-core";
import { rentalRecordRead } from "../orders/page-context";
import { useOrderEditor } from "../orders/useOrderEditor";
import { newProject, PreventiveProjects } from "./PreventiveDraftFields";
import { PreventiveObservations, usePreventiveTime } from "./PreventiveFacts";
import { pmSources, pmTargets } from "./preventive-messages";
import { planIdValid, type PreventiveOperation, type PreventiveResultRecord } from "./usePreventiveOperation";

type Fields = PreventivePlan & { reason: string };
type Baselines = PreventivePlan["baselines"];
function BaselineChoices({ snapshot, value = [], onChange, disabled }: {
  snapshot: { plan: PreventivePlan; preview: PreventivePreview }; value?: Baselines; onChange?: (next: Baselines) => void; disabled: boolean;
}) {
  const { plan, preview } = snapshot;
  const { t } = useLocale(), at = usePreventiveTime(preview.basis.timeZone), { compact, toggle } = useCompactList();
  const sources = useMemo(() => new Map(preview.sources.map(item => [item.targetId, item])), [preview]);
  const projectNames = new Map(plan.projects.map(item => [item.id, item.name]));
  const key = (targetId: string, projectId: string) => JSON.stringify([targetId, projectId]);
  const chosen = new Map(value.map(row => [key(row.targetId, row.projectId), row.source]));
  type Row = PreventivePreview["rows"][number];
  const used = new Set(preview.rows.map(row => key(row.target.id, row.projectId)));
  const missing = value.filter(row => !used.has(key(row.targetId, row.projectId)));
  const choose = (row: Row) => {
    const targetId = row.target.id, projectId = row.projectId;
    const source = sources.get(targetId);
    const original = chosen.get(key(targetId, projectId));
    if (row.baseline?.source.type === "acceptance") return <span>{t("沿项目最近验收")} · {at(row.baseline.at)}</span>;
    const choices = [source?.registration, source?.latestInspection].flatMap(item => {
      if (!item || item.source.type === "acceptance") return [];
      return [{ source: item.source, value: formSnapshotFingerprint(item.source),
        label: [t(pmSources[item.source.type]), at(item.at), item.source.id, t("修订") + " " + item.source.revision].join(" · ") }];
    });
    const selected = original && formSnapshotFingerprint(original);
    const options = choices.map(({ label, value }) => ({ label, value }));
    if (original && selected && !options.some(option => option.value === selected)) options.push({ value: selected,
      label: [t("原基线待核"), t(pmSources[original.type]), original.id, original.revision].join(" · ") });
    return <Select allowClear aria-label={t("核定初始基线") + " · " + row.target.label + " · " + projectNames.get(projectId)}
      value={selected} disabled={disabled || !options.length} placeholder={t(options.length ? "未核定" : "暂无可选原件")}
      options={options} onChange={id => {
        if (disabled) return;
        const next = value.filter(item => item.targetId !== targetId || item.projectId !== projectId);
        const selectedSource = choices.find(item => item.value === id)?.source;
        if (id && !selectedSource) return;
        if (selectedSource) next.push({ targetId, projectId, source: selectedSource });
        onChange?.(next);
      }} />;
  };
  return <RecordDetailStack>
    {toggle}
    <Table rowKey="cycleId" dataSource={preview.rows} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
      compactRow={compact ? row => <RecordFacts items={[
        { key: "target", label: "养护对象", value: row.target.label + " · " + row.target.id, wide: true },
        { key: "project", label: "养护项目", value: projectNames.get(row.projectId) ?? row.projectId },
        { key: "source", label: "核定初始基线", value: choose(row), wide: true }
      ]} /> : undefined} columns={[
        { title: t("养护对象"), render: (_, row) => row.target.label + " · " + row.target.id },
        { title: t("养护项目"), render: (_, row) => projectNames.get(row.projectId) ?? row.projectId },
        { title: t("核定初始基线"), width: 360, render: (_, row) => choose(row) }
      ]} />
    {missing.map(item => <Alert key={key(item.targetId, item.projectId)} type="warning" title={t("原基线对象已不在本次试算范围")}
      description={[item.targetId, item.projectId, item.source.id, item.source.revision].join(" · ")}
      action={<Button disabled={disabled} onClick={() => onChange?.(value.filter(row => row !== item))}>{t("移除失效基线后需重新试算")}</Button>} />)}
  </RecordDetailStack>;
}

export function PreventiveDraft({ operation, locationId, version, onComplete }: {
  operation: PreventiveOperation; locationId: string; version?: PreventiveVersion; onComplete(result: PreventiveResultRecord): Promise<void>;
}) {
  const { t } = useLocale(), { message } = App.useApp();
  const { catalog, orders, work } = operation.context;
  const [form] = Form.useForm<Fields>();
  const [planId] = useState(() => version?.planId ?? crypto.randomUUID());
  const revision = version?.revision ?? 0;
  const [initial] = useState(() => version?.plan ?? { locationId, target: { kind: "asset" }, projects: [newProject()], baselines: [] });
  const target = Form.useWatch("target", { form, preserve: true }) as PreventivePlan["target"] | undefined;
  const [snapshot, setSnapshot] = useState<{ plan: PreventivePlan; preview: PreventivePreview }>();
  const [verified, setVerified] = useState(false), [reading, setReading] = useState(false);
  const generation = useRef(0);
  const has = (code: string) => orders.session.hasPermission(code);
  const canReadGroups = ["rental-core:catalog:view", "rental-core:catalog:manage", "rental-os:order:view", "rental-os:order:create"].some(has);
  const directory = useQuery({ ...rentalRecordRead, queryKey: ["rental-core", "preventive-draft", catalog.scopeKey, locationId, planId],
    refetchOnWindowFocus: false, refetchOnReconnect: false, meta: { liveRefresh: false },
    queryFn: () => operation.protect(async () => {
      const [options, assets, staff, groups] = await Promise.all([operation.api.options(locationId), catalog.api.assets(),
        work.api.workOrderAssignees(locationId), canReadGroups ? catalog.api.itemGroups() : []]);
      return { options, assets: assets.filter(item => item.locationId === locationId && !item.exit), staff, groups };
    }) });
  const source = directory.isSuccess && directory.fetchStatus === "idle" && !directory.isPlaceholderData ? directory.data : undefined;
  const lotId = target?.kind === "lot" ? target.lotId ?? "" : "";
  const lot = useQuery({ ...rentalRecordRead, queryKey: ["rental-core", "preventive-lot", catalog.scopeKey, locationId, lotId],
    enabled: !version && planIdValid(lotId) && LOT_READ_CODES.some(has), refetchOnWindowFocus: false, meta: { liveRefresh: false },
    queryFn: () => operation.protect(async () => {
      const { record } = await catalog.api.operatingLot(lotId);
      if (record.id !== lotId || record.locationId !== locationId || record.effectiveTo) throw new Error(t("经营批次与当前地点或版本不符"));
      return record;
    }) });
  const record = !version && lot.isSuccess && !lot.isPlaceholderData && lot.fetchStatus === "idle" && lot.data.id === lotId ? lot.data : undefined;
  const disabled = !source || operation.disabled || !operation.allowed("draft") || reading;
  const readPlan = () => {
    const { name, assigneeId, target, projects, baselines } = form.getFieldsValue(true);
    const actual = version?.plan.target ?? (target?.kind === "lot" && record && record.id === target.lotId
      ? { ...target, revision: record.revision, unit: record.unit } : target);
    const result = preventivePlan.safeParse({ name, locationId, target: actual, assigneeId: assigneeId || null, projects, baselines });
    if (!result.success) throw new Error(t(result.error.issues.find(issue => issue.code === "custom")?.message
      ?? "请核对养护对象、项目、基线、原操作号与修订"));
    return result.data;
  };
  const editor = useOrderEditor({ form, identity: JSON.stringify([planId, revision, locationId]), disabled,
    onError: error => message.error(error instanceof Error ? error.message : t("请核对办理内容")),
    onSave: async values => {
      const plan = readPlan();
      if (!verified || !snapshot || formSnapshotFingerprint(snapshot.plan) !== formSnapshotFingerprint(plan))
        throw new Error(t("养护条件或基线已变化，请重新试算。"));
      const result = await operation.run({ action: "draft", planId, expectedRevision: revision, operationId: crypto.randomUUID(),
        plan, reason: values.reason.trim(), confirmed: true });
      editor.markClean();
      await onComplete(result);
    } });
  const saveForm = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  const preview = async () => {
    operation.check();
    if (disabled || !editor.isCurrent()) return;
    const plan = readPlan(), request = ++generation.current;
    setVerified(false); setReading(true);
    try {
      const result = await operation.protect(() => operation.api.preview({ planId, plan, expectedRevision: revision }));
      if (!editor.isCurrent() || generation.current !== request) return;
      if (result.planId !== planId || result.revision !== revision || result.rows.some(row => row.target.locationId !== locationId)
        || formSnapshotFingerprint(plan) !== formSnapshotFingerprint(readPlan())) throw new Error(t("养护条件或基线已变化，请重新试算。"));
      setSnapshot({ plan, preview: result }); setVerified(true);
    } finally { if (editor.isCurrent()) setReading(false); }
  };
  if (directory.isError) return <Alert type="error" title={t("养护原件读取失败")}
    action={<ActionButton label={t("重新读取")} variant="secondary" onAction={() => directory.refetch({ throwOnError: true })} />} />;
  if (!source) return <p role="status">{t("正在读取原件")}</p>;
  const { options, staff, assets, groups } = source;
  const models = new Map(assets.map(item => [item.itemGroupId, [item.itemGroupName, item.itemGroupCode, item.itemGroupId].join(" · ")]));
  const kinds = Object.entries(pmTargets).filter(([kind]) => {
    if (version?.plan.target.kind === kind) return true;
    if (kind === "lot") return LOT_READ_CODES.some(has);
    return kind === "asset" || orders.session.user?.dataScope !== "own";
  });
  return <RecordDetailStack>
    <UnsavedChangesGuard dirty={editor.dirty} busy={editor.busy || reading} />
    <Form form={form} initialValues={initial} layout="vertical" disabled={disabled} {...editor.formProps}
      onValuesChange={(changed, values) => {
        editor.formProps.onValuesChange?.(changed, values);
        if (Object.hasOwn(changed, "reason")) return;
        generation.current++; setVerified(false);
        if (!Object.hasOwn(changed, "baselines")) setSnapshot(undefined);
        if (changed.target && !version) form.setFieldValue("baselines", []);
      }}>
      <FormSection title={t("计划适用范围")} description={[locationId, options.categoryCode, options.timeZone].join(" · ")}>
        <Form.Item label={t("计划名称")} name="name" rules={[{ required: true, whitespace: true }]}><Input maxLength={120} /></Form.Item>
        <Form.Item label={t("养护对象")} name={["target", "kind"]} rules={[{ required: true }]}>
          <Select disabled={!!version || disabled} options={kinds.map(([value, label]) => ({ value, label: t(label) }))}
            onChange={kind => {
              form.setFieldValue("target", kind === "category" ? { kind, categoryCode: options.categoryCode } : { kind });
              // 切换适用范围不能把之前单件的自动安排选项带给其他资产。
              const projects = form.getFieldValue("projects") as PreventivePlan["projects"];
              projects?.forEach((row, index) => {
                if (row.automaticWorkOrder) form.setFieldValue(["projects", index, "automaticWorkOrder"], false);
                if (row.commercialDeferral) form.setFieldValue(["projects", index, "commercialDeferral"], undefined);
              });
            }} />
        </Form.Item>
        {target?.kind === "asset" && <Form.Item label={t("单件资产")} name={["target", "assetId"]} rules={[{ required: true }]}>
          <Select showSearch optionFilterProp="label" disabled={!!version || disabled} options={assets.map(item => ({ value: item.id,
            label: [item.assetNo, item.itemGroupName, item.id].join(" · ") }))} />
        </Form.Item>}
        {target?.kind === "model" && <Form.Item label={t("型号")} name={["target", "itemGroupId"]} rules={[{ required: true }]}>
          <Select showSearch optionFilterProp="label" disabled={!!version || disabled} options={[...models].map(([value, label]) => ({ value, label }))} />
        </Form.Item>}
        {target?.kind === "lot" && <>
          <Form.Item label={t("经营批次编号")} name={["target", "lotId"]} rules={[{ required: true }]}><Input disabled={!!version || disabled} maxLength={36} /></Form.Item>
          {record && <p>{record.label} · {t("修订")} {record.revision} · {record.unit}</p>}
          {lot.isError && <Alert type="warning" title={t("经营批次与当前地点或版本不符")} />}
          <Form.Item label={t("养护数量")} name={["target", "quantity"]} rules={[{ required: true }]}>
            <InputNumber min={1} precision={0} disabled={!!version || disabled} changeOnBlur={false} />
          </Form.Item>
        </>}
        <Form.Item name="assigneeId" label={t("负责人")}><Select allowClear showSearch optionFilterProp="label" placeholder={t("未指派")}
          options={staff.map(item => ({ value: item.id, label: item.displayName + " · " + item.account }))} /></Form.Item>
      </FormSection>
      {!options.templates.length && <Alert type="warning" title={t("当前品类暂无可用检查模板")} />}
      <PreventiveProjects options={options} groups={groups} disabled={disabled} />
      <Form.Item name="reason" label={t("办理原因")} rules={[{ required: true, whitespace: true }]}><Input.TextArea maxLength={500} /></Form.Item>
      <ActionButton label={t("试算适用对象与基线")} variant="secondary" pending={reading} disabled={disabled || !version && target?.kind === "lot" && !record} onAction={preview} />
      {snapshot && <FormSection title={t("核定初始基线")} description={t("逐项选择登记或检查原件。基线变更后须重新试算。") }>
        <Form.Item name="baselines"><BaselineChoices snapshot={snapshot} disabled={disabled} /></Form.Item>
      </FormSection>}
      {snapshot && verified && <PreventiveObservations title={t("草稿试算")} preview={snapshot.preview} projects={snapshot.plan.projects} />}
      <SaveButton form={saveForm} label={t("保存养护草稿")} onSave={editor.submit} onActionError={editor.onActionError}
        pending={editor.busy} disabled={disabled || !verified} />
    </Form>
  </RecordDetailStack>;
}
