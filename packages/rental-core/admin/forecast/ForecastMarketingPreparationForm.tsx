/** 采用只复核保存原营销草稿。规则原样带回，发布与旧单计价沿原营销业务。 */
import { useEffect, useMemo, useRef, useState } from "react";
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { UnsavedChangesGuard, useCorePageHost } from "@rental-os/platform-admin/core";
import { formSnapshotFingerprint } from "@rental-os/platform-admin/forms";
import { ActionButton, Alert, App, Button, Checkbox, Form, Input, RecordDisclosure, RecordFacts, SaveButton, Table, useCompactList } from "@rental-os/platform-admin/ui";
import type { ForecastAdvice, ForecastAdvicePreparation, ForecastMarketingPreparation } from "@rental-os/rental-core";
import { createRentalForecastClient } from "@rental-os/rental-core/clients/forecast";
import { createRentalMarketingPlanApi } from "../commercial/client";
import { useMarketingOperation } from "../commercial/marketing-operation";
import { marketingActionLabels } from "../commercial/MarketingPlanEditor";
import { RENTAL_COMMERCIAL_PAGES } from "../commercial/pages";
import { rentalOrderSessionIdentity, type RentalOrderPageContext } from "../orders/page-context";
import { useOrderEditor } from "../orders/useOrderEditor";
import { useAdviceText } from "./advice-messages";
import { validAdvice } from "./useForecastAdvice";

export const forecastMarketingReadPermissions = ["rental-os:marketing:view", "rental-os:marketing:edit",
  "rental-os:marketing:publish", "rental-os:marketing:manage", "rental-os:price:manage"] as const;

export function ForecastMarketingPreparationForm({ value, preparation, target, context, scope, assertAdvice }: {
  value: ForecastAdvice; preparation: ForecastAdvicePreparation; target: ForecastMarketingPreparation;
  context: RentalOrderPageContext; scope: string; assertAdvice(): void;
}) {
  const { t } = useAdviceText(), host = useCorePageHost(), { message } = App.useApp();
  const [form] = Form.useForm<{ changeReason: string; confirmed: boolean }>(), [saved, setSaved] = useState<{ id: string; revision?: number }>();
  const generation = useRef(0), session = context.session;
  const api = createRentalMarketingPlanApi(context.requestOriginal);
  const check = () => {
    assertAdvice();
    const current = context.getSession();
    if (document.visibilityState === "hidden" || rentalOrderSessionIdentity(current, context.runtime.currentSessionEpoch()) !== scope
      || !forecastMarketingReadPermissions.some(code => current.hasPermission(code))) throw new DOMException("Aborted", "AbortError");
  };
  const operation = useMarketingOperation({ api, scopeKey: scope,
    currentScopeKey: () => rentalOrderSessionIdentity(context.getSession(), context.runtime.currentSessionEpoch()),
    operationScope: session.tenant?.tenantId && session.currentWorkspaceId && session.user?.id
      ? { tenantId: session.tenant.tenantId, workspaceId: session.currentWorkspaceId, actorUserId: session.user.id } : undefined
  }, check);
  const canWrite = () => ["rental-os:marketing:edit", "rental-os:marketing:manage", "rental-os:price:manage"].some(code => context.getSession().hasPermission(code));
  const expired = Date.parse(preparation.expiresAt) <= Date.now() || Date.parse(value.expiresAt) <= Date.now();
  const checkWrite = () => {
    check();
    if (!canWrite() || Date.parse(preparation.expiresAt) <= Date.now() || Date.parse(value.expiresAt) <= Date.now())
      throw new Error(t("建议操作权限或原版本已变化。"));
  };
  const editor = useOrderEditor({ form, identity: preparation.preparationId, disabled: operation.blocked || !!saved || expired || !canWrite(),
    onError: error => message.error(error instanceof Error ? error.message : t("请核对办理内容")), onSave: async fields => {
      checkWrite(); const version = generation.current;
      if (fields.confirmed !== true) throw new Error(t("请确认本次办理"));
      const forecast = createRentalForecastClient({ request: (path, input) => context.requestOriginal(path, {
        method: input.method === "GET" ? "get" : "post", data: input.data, retryAuthentication: false
      }) });
      const fresh = await forecast.advice.detail(value.adviceId); checkWrite();
      if (version !== generation.current || !validAdvice(fresh, value.locationId) || fresh.adviceId !== value.adviceId
        || fresh.revision !== value.revision || fresh.adviceHash !== value.adviceHash
        || formSnapshotFingerprint(fresh.preparation) !== formSnapshotFingerprint(preparation)) throw new Error(t("建议操作权限或原版本已变化。"));
      await operation.run("save_draft", target.objectId, target.prefill.expectedRevision, checkWrite, async operationId => {
        const result = await api.saveMarketingPlanDraft({ ...target.prefill, id: target.objectId, operationId, changeReason: fields.changeReason.trim() });
        check();
        if (version !== generation.current || result.id !== target.objectId || result.revision !== target.prefill.expectedRevision + 1
          || result.tenantId !== session.tenant?.tenantId || result.workspaceId !== session.currentWorkspaceId)
          throw new Error(t("建议原版本或范围不一致，请重新读取。"));
        setSaved({ id: result.id, revision: result.revision }); return result;
      }, target.operationId);
      editor.markClean();
    } });
  const saveForm = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  useEffect(() => {
    const clear = () => { generation.current++; setSaved(undefined); form.resetFields(); };
    const hidden = () => { if (document.visibilityState === "hidden") clear(); };
    document.addEventListener("visibilitychange", hidden); window.addEventListener("pagehide", clear);
    return () => { generation.current++; document.removeEventListener("visibilitychange", hidden); window.removeEventListener("pagehide", clear); };
  }, []);
  const canOpenOriginal = () => forecastMarketingReadPermissions.some(code => context.getSession().hasPermission(code))
    && host.pages.has(corePageKey("rental", RENTAL_COMMERCIAL_PAGES.marketingPlanDetail.id))
    && host.canAccess("rental", RENTAL_COMMERCIAL_PAGES.marketingPlanDetail.permissions);
  const openOriginal = () => {
    check();
    if (!canOpenOriginal()) return;
    host.navigate(resolveCorePageLocation(host.pages, { coreId: "rental", pageId: RENTAL_COMMERCIAL_PAGES.marketingPlanDetail.id,
      params: { planId: target.objectId } }));
  };
  return <>
    <Alert type="info" title={t("复核原营销草稿。发布、资格和正式报价继续沿原营销流程。")} />
    <ForecastMarketingPreparationFacts target={target} />
    {canOpenOriginal() && <Button onClick={openOriginal}>{t("打开原营销方案")}</Button>}
    {operation.pending && <Alert type="warning" title={t("原营销草稿结果待核，仅读取原号。")}
      description={operation.pending.operationId} action={<ActionButton label={t("核对原操作")} disabled={operation.busy} onAction={async () => {
        const id = await operation.reconcile(); check(); if (id === target.objectId) setSaved({ id });
      }} />} />}
    {saved && <Alert type="success" title={t("原营销草稿已保存，发布结果单独核对。")} description={saved.id + (saved.revision ? " · " + saved.revision : "")} />}
    <UnsavedChangesGuard dirty={editor.dirty} busy={editor.busy} />
    <Form form={form} {...editor.formProps} layout="vertical" disabled={editor.busy || operation.blocked || !!saved || expired || !canWrite()}
      onValuesChange={(changed, values) => {
        editor.formProps.onValuesChange?.(changed, values); if (!("confirmed" in changed)) form.setFieldValue("confirmed", false);
      }}>
      <Form.Item name="changeReason" label={t("办理原因")} rules={[{ required: true, whitespace: true }]}><Input.TextArea maxLength={500} /></Form.Item>
      <Form.Item name="confirmed" valuePropName="checked" rules={[{ validator: async (_, confirmed) => { if (confirmed !== true) throw new Error(t("请确认本次办理")); } }]}>
        <Checkbox>{t("已核对原营销草稿、规则条件和本次准备")}</Checkbox>
      </Form.Item>
      <SaveButton label={t("复核保存原营销草稿")} form={saveForm} pending={editor.busy} onSave={editor.submit} onActionError={editor.onActionError}
        disabled={operation.blocked || !!saved || expired || !canWrite()} />
    </Form>
  </>;
}

export function ForecastMarketingPreparationFacts({ target }: { target: ForecastMarketingPreparation }) {
  const { t } = useAdviceText(), { compact, toggle } = useCompactList();
  return <>
    <RecordFacts items={[
      { key: "id", label: t("原营销方案编号"), value: target.objectId }, { key: "revision", label: t("原修订"), value: target.prefill.expectedRevision },
      { key: "name", label: t("方案名称"), value: target.prefill.name }, { key: "code", label: t("方案编码"), value: target.prefill.code }
    ]} />
    {toggle}<Table dataSource={target.prefill.rules} rowKey="id" pagination={false} scroll={{ x: "max-content" }}
      compactRow={compact ? row => <RecordFacts items={[
        { key: "rule", label: t("原营销规则"), value: row.name + " · " + row.id, wide: true },
        { key: "type", label: t("优惠方式"), value: t(marketingActionLabels[row.action.type]) },
        { key: "value", label: t("原规则值"), value: row.action.value }
      ]} /> : undefined} columns={[
        { title: t("原营销规则"), render: (_, row) => row.name + " · " + row.id },
        { title: t("优惠方式"), render: (_, row) => t(marketingActionLabels[row.action.type]) }, { title: t("原规则值"), render: (_, row) => row.action.value }
      ]} />
    <RecordDisclosure title={t("原草稿完整条件")}><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{JSON.stringify(target.prefill, null, 2)}</pre></RecordDisclosure>
  </>;
}
