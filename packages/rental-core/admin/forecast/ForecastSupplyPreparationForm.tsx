/** 原合作草稿按准备中冻结的条款复核保存；签约、真实接收和验收分别回原业务。 */
import { useEffect, useMemo, useRef, useState } from "react";
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { UnsavedChangesGuard, useCorePageHost } from "@rental-os/platform-admin/core";
import { formSnapshotFingerprint } from "@rental-os/platform-admin/forms";
import { ActionButton, Alert, App, Button, Checkbox, Form, Input, SaveButton } from "@rental-os/platform-admin/ui";
import { PARTNER_MANAGE, PARTNER_VIEW, createRentalPartnerClient, partnerCommand, type PartnerOperation,
  type ForecastAdvice, type ForecastAdvicePreparation, type ForecastSupplyPreparation } from "@rental-os/rental-core";
import { createRentalForecastClient } from "@rental-os/rental-core/clients/forecast";
import { useRentalCatalogPageContext } from "../catalog/page-context";
import { useAssetOperation } from "../catalog/useAssetOperation";
import { rentalOrderSessionIdentity, type RentalOrderPageContext } from "../orders/page-context";
import { useOrderEditor } from "../orders/useOrderEditor";
import { PARTNER_PAGES } from "../partners/PartnerPage";
import { PartnerTermsFacts } from "../partners/PartnerTerms";
import { parsePartnerReference, type PartnerReference } from "../partners/usePartnerOperation";
import { useAdviceText } from "./advice-messages";
import { validAdvice } from "./useForecastAdvice";

export function ForecastSupplyPreparationForm({ value, preparation, target, context, scope, assertAdvice }: {
  value: ForecastAdvice; preparation: ForecastAdvicePreparation; target: ForecastSupplyPreparation;
  context: RentalOrderPageContext; scope: string; assertAdvice(): void;
}) {
  const { t } = useAdviceText(), host = useCorePageHost(), catalog = useRentalCatalogPageContext(), { message } = App.useApp();
  const [form] = Form.useForm<{ reason: string; evidenceReference: string; confirmed: boolean }>();
  const [receipt, setReceipt] = useState<Exclude<PartnerOperation, { status: "unknown" }>>(), [denied, setDenied] = useState(false);
  const generation = useRef(0);
  const mayRead = () => {
    const session = context.getSession();
    return !denied && document.visibilityState !== "hidden" && session.sessionVerified && session.authenticated && !session.user?.isSaasAdmin
      && rentalOrderSessionIdentity(session, context.runtime.currentSessionEpoch()) === scope
      && [PARTNER_VIEW, "rental-os:station:view"].every(code => session.hasPermission(code));
  };
  const canOpenOriginal = () => mayRead() && host.pages.has(corePageKey("rental", PARTNER_PAGES.detail.id))
    && host.canAccess("rental", PARTNER_PAGES.detail.permissions);
  const canWrite = () => mayRead() && context.getSession().hasPermission(PARTNER_MANAGE)
    && ["rental-core:catalog:view", "rental-core:catalog:manage"].some(code => context.getSession().hasPermission(code));
  const api = createRentalPartnerClient({ contextVersion: () => context.runtime.currentSessionEpoch(),
    staleContext: () => new DOMException("Aborted", "AbortError"),
    request: (path, input) => context.requestOriginal(path, { method: input.method === "POST" ? "post" : "get",
      data: input.data, params: input.query, retryAuthentication: false,
      headers: input.idempotencyKey ? { "Idempotency-Key": input.idempotencyKey } : undefined }) });
  const matches = (ref: PartnerReference, answer: Exclude<PartnerOperation, { status: "unknown" }>) => answer.id === ref.id
    && answer.operationId === ref.operationId && answer.action === ref.action && (answer.status === "committed"
      ? answer.revision === ref.expectedRevision + 1 : answer.expectedRevision === ref.expectedRevision);
  const remember = (ref: PartnerReference, answer: PartnerOperation) => {
    if (answer.status !== "unknown" && matches(ref, answer)) setReceipt(answer);
    return answer;
  };
  const work = useAssetOperation<PartnerReference, PartnerOperation>(catalog, { name: "partner", current: mayRead, parse: parsePartnerReference, matches,
    onDenied() { setDenied(true); setReceipt(undefined); }, original: async ref => {
      const version = generation.current, answer = await api.original(ref.id, ref.operationId); work.check(); assertAdvice();
      if (version !== generation.current) throw new DOMException("Aborted", "AbortError");
      return remember(ref, answer);
    } });
  const expired = Date.parse(value.expiresAt) <= Date.now() || Date.parse(preparation.expiresAt) <= Date.now();
  const checkWrite = () => {
    work.check(); assertAdvice();
    if (!canWrite() || Date.parse(value.expiresAt) <= Date.now() || Date.parse(preparation.expiresAt) <= Date.now())
      throw new Error(t("建议操作权限或原版本已变化。"));
  };
  const editor = useOrderEditor({ form, identity: preparation.preparationId, disabled: expired || !canWrite() || work.blocked || !!work.pending || !!receipt,
    onError: error => message.error(error instanceof Error ? error.message : t("请核对办理内容")), onSave: async values => {
      checkWrite(); const version = generation.current;
      const client = createRentalForecastClient({ request: (path, input) => context.requestOriginal(path, {
        method: input.method === "GET" ? "get" : "post", data: input.data, retryAuthentication: false
      }) });
      const fresh = await client.advice.detail(value.adviceId); checkWrite();
      if (version !== generation.current || !validAdvice(fresh, value.locationId) || fresh.adviceId !== value.adviceId
        || fresh.revision !== value.revision || fresh.adviceHash !== value.adviceHash
        || formSnapshotFingerprint(fresh.preparation) !== formSnapshotFingerprint(preparation)) throw new Error(t("建议操作权限或原版本已变化。"));
      const input = partnerCommand.parse({ ...target.prefill, operationId: target.operationId, reason: values.reason,
        evidenceReference: values.evidenceReference, confirmed: values.confirmed });
      const ref: PartnerReference = { id: target.objectId, action: "draft", operationId: target.operationId, expectedRevision: target.prefill.expectedRevision };
      const answer = await work.run({ ref, assertWrite: checkWrite, send: async () => {
        const next = await api.command(ref.id, input); work.check(); assertAdvice();
        if (version !== generation.current) throw new DOMException("Aborted", "AbortError");
        return remember(ref, next);
      } });
      if (answer.status === "rejected") throw new Error(t("原合作草稿保存已拒绝"));
      editor.markClean();
    } });
  const saveForm = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  useEffect(() => {
    const clear = () => { generation.current++; setReceipt(undefined); form.resetFields(); };
    const hidden = () => { if (document.visibilityState === "hidden") clear(); };
    document.addEventListener("visibilitychange", hidden); window.addEventListener("pagehide", clear);
    return () => { generation.current++; document.removeEventListener("visibilitychange", hidden); window.removeEventListener("pagehide", clear); };
  }, []);
  if (!mayRead()) return <Alert type="warning" title={t("合作原件读取受限，请核对当前权限。")} />;
  return <>
    <Alert type="info" title={t("仅复核原合作草稿；签署、实际接收和验收沿原协议分别办理。")} />
    <PartnerTermsFacts terms={target.prefill.terms} />
    {work.pending && <Alert type="warning" title={t("原合作草稿结果待核，请沿准备原号读取。")}
      description={work.pending.id + " · " + work.pending.operationId} action={work.pending.operationId === target.operationId
        ? <ActionButton label={t("核对原操作")} disabled={work.busy} onAction={async () => { await work.run(); }} /> : undefined} />}
    {receipt && <Alert type={receipt.status === "committed" ? "success" : "warning"} title={t(receipt.status === "committed" ? "原合作草稿已保存" : "原合作草稿保存已拒绝")}
      description={receipt.id + " · " + receipt.operationId} />}
    {canOpenOriginal() && <Button onClick={() => {
      work.check(); assertAdvice();
      if (!canOpenOriginal()) return;
      host.navigate(resolveCorePageLocation(host.pages, {
        coreId: "rental", pageId: PARTNER_PAGES.detail.id, params: { agreementId: target.objectId }
      }));
    }}>{t("打开原合作协议")}</Button>}
    <UnsavedChangesGuard dirty={editor.dirty} busy={editor.busy} />
    <Form form={form} layout="vertical" {...editor.formProps} disabled={editor.busy || expired || work.busy || !!work.pending || !!receipt}
      onValuesChange={(changed, values) => {
        editor.formProps.onValuesChange?.(changed, values);
        if (!("confirmed" in changed)) form.setFieldValue("confirmed", false);
      }}>
      <Form.Item name="reason" label={t("办理原因")} rules={[{ required: true, whitespace: true }]}><Input.TextArea maxLength={500} /></Form.Item>
      <Form.Item name="evidenceReference" label={t("原依据")} rules={[{ required: true, whitespace: true }]}><Input.TextArea maxLength={1000} /></Form.Item>
      <Form.Item name="confirmed" valuePropName="checked" rules={[{ validator: async (_, confirmed) => { if (confirmed !== true) throw new Error(t("请确认本次办理")); } }]}>
        <Checkbox>{t("已核对原合作条款、原修订及本次准备")}</Checkbox>
      </Form.Item>
      <SaveButton label={t("复核保存原合作草稿")} form={saveForm} onSave={editor.submit} pending={editor.busy} onActionError={editor.onActionError}
        disabled={expired || work.blocked || !!work.pending || !!receipt || !canWrite()} />
    </Form>
  </>;
}
