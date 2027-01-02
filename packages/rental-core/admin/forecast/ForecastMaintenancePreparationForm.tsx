/** 建议中的养护安排保留原周期与原号。仅确认冻结安排，后续验收和限制解除回原工单。 */
import { useEffect, useMemo, useRef, useState } from "react";
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { UnsavedChangesGuard, useCorePageHost } from "@rental-os/platform-admin/core";
import { formSnapshotFingerprint } from "@rental-os/platform-admin/forms";
import { ActionButton, Alert, App, Button, Checkbox, Form, Input, RecordFacts, SaveButton } from "@rental-os/platform-admin/ui";
import { PREVENTIVE_ARRANGE, PREVENTIVE_VIEW, preventiveExecution,
  type ForecastAdvice, type ForecastAdvicePreparation, type ForecastMaintenancePreparation } from "@rental-os/rental-core";
import { createRentalForecastClient } from "@rental-os/rental-core/clients/forecast";
import { createRentalStaffPreventiveApi } from "@rental-os/rental-core/clients/staff";
import { useRentalCatalogPageContext } from "../catalog/page-context";
import { useAssetOperation } from "../catalog/useAssetOperation";
import { rentalOrderSessionIdentity, type RentalOrderPageContext } from "../orders/page-context";
import { useOrderEditor } from "../orders/useOrderEditor";
import { RENTAL_WORK_ORDER_PAGES, rentalWorkOrderLocation } from "../work-orders/pages";
import { matchesPreventiveReceipt, parsePreventiveReference,
  type PreventiveReference, type PreventiveOperationReceipt } from "../work-orders/usePreventiveOperation";
import { useAdviceText } from "./advice-messages";
import { validAdvice } from "./useForecastAdvice";

export function ForecastMaintenancePreparationForm({ value, preparation, target, context, scope, assertAdvice }: {
  value: ForecastAdvice; preparation: ForecastAdvicePreparation; target: ForecastMaintenancePreparation;
  context: RentalOrderPageContext; scope: string; assertAdvice(): void;
}) {
  const { t } = useAdviceText(), host = useCorePageHost(), catalog = useRentalCatalogPageContext(), { message } = App.useApp();
  const [form] = Form.useForm<{ reason: string; confirmed: boolean }>(), [denied, setDenied] = useState(false);
  const [receipt, setReceipt] = useState<Exclude<PreventiveOperationReceipt, { status: "unknown" }>>(), [editing, setEditing] = useState(false);
  const generation = useRef(0), fields = target.prefill;
  const canReadWorkOrder = () => host.pages.has(corePageKey("rental", RENTAL_WORK_ORDER_PAGES.workOrderDetail.id))
    && host.canAccess("rental", RENTAL_WORK_ORDER_PAGES.workOrderDetail.permissions);
  const mayRead = () => {
    const session = context.getSession(), has = (code: string) => session.hasPermission(code);
    return !denied && document.visibilityState !== "hidden" && session.sessionVerified && session.authenticated && !session.user?.isSaasAdmin
      && rentalOrderSessionIdentity(session, context.runtime.currentSessionEpoch()) === scope
      && [PREVENTIVE_VIEW, "rental-core:maintenance:view"].every(has)
      && ["rental-core:asset:view", "rental-core:asset:manage"].some(has);
  };
  const api = createRentalStaffPreventiveApi({ request: (path, options) => context.requestOriginal(path, {
    method: options?.method === "POST" ? "post" : "get", data: options?.data, retryAuthentication: false,
    headers: options?.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : undefined
  }) });
  const remember = (ref: PreventiveReference, answer: PreventiveOperationReceipt) => {
    if (answer.status !== "unknown" && answer.operationId === ref.operationId && matchesPreventiveReceipt(ref, answer)) setReceipt(answer);
    return answer;
  };
  const work = useAssetOperation<PreventiveReference, PreventiveOperationReceipt>(catalog, {
    name: "preventive", current: mayRead, parse: parsePreventiveReference,
    matches: matchesPreventiveReceipt, onDenied() { setDenied(true); setEditing(false); setReceipt(undefined); },
    original: async ref => {
      const version = generation.current;
      const result = await ("cycles" in ref ? api.executionOriginal(ref.operationId) : api.original(ref.operationId));
      work.check(); assertAdvice();
      if (version !== generation.current) throw new DOMException("Aborted", "AbortError");
      return remember(ref, result);
    }
  });
  const canWrite = () => mayRead() && [PREVENTIVE_ARRANGE, "rental-core:maintenance:manage", "rental-core:asset:control:manage"]
    .every(code => context.getSession().hasPermission(code));
  const expired = Date.parse(preparation.expiresAt) <= Date.now() || Date.parse(value.expiresAt) <= Date.now();
  const current = () => {
    work.check(); assertAdvice();
    if (!canWrite() || Date.parse(preparation.expiresAt) <= Date.now() || Date.parse(value.expiresAt) <= Date.now())
      throw new Error(t("准备期限已过，请核对原号；不能用此准备另建申请。"));
  };
  const editor = useOrderEditor({ form, identity: preparation.preparationId, disabled: expired || !canWrite() || work.blocked || !!work.pending || !!receipt,
    onError: error => message.error(error instanceof Error ? error.message : t("请核对办理内容")),
    onSave: async values => {
      current(); const version = generation.current;
      const client = createRentalForecastClient({ request: (path, input) => context.requestOriginal(path, {
        method: input.method === "GET" ? "get" : "post", data: input.data, retryAuthentication: false
      }) });
      const fresh = await client.advice.detail(value.adviceId); current();
      if (version !== generation.current || !validAdvice(fresh, value.locationId) || fresh.adviceId !== value.adviceId
        || fresh.revision !== value.revision || fresh.adviceHash !== value.adviceHash
        || formSnapshotFingerprint(fresh.preparation) !== formSnapshotFingerprint(preparation))
        throw new Error(t("建议操作权限或原版本已变化。"));
      const input = preventiveExecution.parse({ ...fields, reason: values.reason, confirmed: values.confirmed, operationId: target.operationId });
      if (input.action !== "arrange") throw new Error(t("建议操作权限或原版本已变化。"));
      const ref: PreventiveReference = { action: "arrange", operationId: target.operationId, workOrderId: null,
        cycles: input.cycles.map(row => ({ cycleId: row.cycleId, expectedRevision: row.expectedRevision })) };
      await work.run({ ref, assertWrite: current, send: async () => {
        const answer = await api.execute(input); work.check(); assertAdvice();
        if (version !== generation.current) throw new DOMException("Aborted", "AbortError");
        return remember(ref, answer);
      } });
      editor.markClean(); setEditing(false);
    }
  });
  const saveForm = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  useEffect(() => {
    const clear = () => { generation.current++; setEditing(false); setReceipt(undefined); form.resetFields(); };
    const hidden = () => { if (document.visibilityState === "hidden") clear(); };
    document.addEventListener("visibilitychange", hidden); window.addEventListener("pagehide", clear);
    return () => { generation.current++; document.removeEventListener("visibilitychange", hidden); window.removeEventListener("pagehide", clear); };
  }, []);
  if (!mayRead()) return <Alert type="warning" title={t("养护原件读取失败")} />;
  return <>
    <Alert type="info" title={t("养护准备保留原项目、延期上限和管控；实际验收与重新可租沿原工单和限制核对。")} />
    <ForecastMaintenancePreparationFacts fields={fields} />
    {work.pending && <Alert type="warning" title={t("原养护安排结果待核，请沿准备原号读取。")}
      description={work.pending.operationId} action={work.pending.operationId === target.operationId
        ? <ActionButton label={t("核对原操作")} disabled={work.busy} onAction={async () => { await work.run(); }} /> : undefined} />}
    {receipt && <Alert type={receipt.status === "committed" ? "success" : "warning"} title={t(receipt.status === "committed" ? "原养护安排已记录" : "原养护安排已拒绝")}
      description={receipt.operationId} action={receipt.status === "committed" && "workOrderId" in receipt && canReadWorkOrder() ? <Button onClick={() => {
        work.check(); assertAdvice();
        if (!canReadWorkOrder()) return;
        host.navigate(resolveCorePageLocation(host.pages, rentalWorkOrderLocation(receipt.workOrderId)));
      }}>{t("打开原工单")}</Button> : undefined} />}
    {expired && <Alert type="warning" title={t("准备期限已过，请核对原号；不能用此准备另建申请。")} />}
    {!editing && !receipt && <ActionButton label={t("打开原养护安排")} disabled={expired || !canWrite() || work.busy || work.blocked || !!work.pending}
      onAction={async () => { current(); form.resetFields(); setEditing(true); }} />}
    {editing && <>
      <UnsavedChangesGuard dirty={editor.dirty} busy={editor.busy} />
      <Form form={form} layout="vertical" {...editor.formProps} disabled={editor.busy || expired || work.busy || !!work.pending || !!receipt}
        onValuesChange={(changed, values) => {
          editor.formProps.onValuesChange?.(changed, values);
          if (!("confirmed" in changed)) form.setFieldValue("confirmed", false);
        }}>
        <Form.Item name="reason" label={t("办理原因（延期时说明调整理由）")} rules={[{ required: true, whitespace: true }]}><Input.TextArea maxLength={500} /></Form.Item>
        <Form.Item name="confirmed" valuePropName="checked" rules={[{ validator: async (_, checked) => { if (checked !== true) throw new Error(t("请确认本次办理")); } }]}>
          <Checkbox>{t("已核对养护对象、原件修订和本次办理内容")}</Checkbox>
        </Form.Item>
        <SaveButton label={t("确认原养护安排")} form={saveForm} pending={editor.busy} onSave={editor.submit}
          onActionError={editor.onActionError} disabled={expired || work.blocked || !!work.pending || !!receipt || !canWrite()} />
      </Form>
    </>}
  </>;
}

export function ForecastMaintenancePreparationFacts({ fields }: { fields: ForecastMaintenancePreparation["prefill"] }) {
  const { t } = useAdviceText();
  return <RecordFacts items={[
    { key: "asset", label: t("原对象编号"), value: fields.assetId },
    { key: "assignee", label: t("原安排人员"), value: fields.assigneeId ?? t("未指定") },
    { key: "cycles", label: t("原养护周期"), value: fields.cycles.map(row => [row.planId, row.planRevision, row.cycleId, row.expectedRevision].join(" · ")).join(" / "), wide: true },
    { key: "type", label: t("原管控类型与修订"), value: fields.control ? fields.control.typeCode + " · " + fields.control.revision : t("未关联管控") },
    { key: "start", label: t("原安排开始（UTC）"), value: fields.control?.startAt ?? t("待核实") },
    { key: "end", label: t("原预计结束（UTC）"), value: fields.control?.plannedEndAt ?? t("待核实") }
  ]} />;
}
