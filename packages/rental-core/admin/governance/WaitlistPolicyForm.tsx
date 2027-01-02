/** 只调整当前经营空间的批次与频率。通知事件、渠道和客户同意继续由原入口分别裁定。 */
import { useMemo, useState } from "react";
import { Col, InputNumber, Row } from "antd";
import { useQueryClient } from "@tanstack/react-query";
import { UnsavedChangesGuard, useServerFormSync } from "@rental-os/platform-admin/forms";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, Form, FormSection, SaveButton } from "@rental-os/platform-admin/ui";
import { WorkspacePageActions } from "@rental-os/platform-admin/shell";
import type { RentalWaitlistPolicy } from "@rental-os/rental-core";
import { useOrderEditor } from "../orders/useOrderEditor";
import type { RentalOrderSession } from "../orders/page-context";
import { useRentalGovernanceContext } from "./page-context";
import type { GovernanceTabContext } from "./shared";

export function canSetWaitlistPolicy(auth: RentalOrderSession) {
  return auth.authenticated && auth.sessionVerified && !!auth.currentWorkspaceId && !!auth.user && !auth.user.isSaasAdmin
    && auth.user.locationScope?.mode === "all" && (auth.user.dataScope === "all" || auth.user.dataScope === "store")
    && auth.hasPermission("system:integration:manage") && auth.hasPermission("rental-core:waitlist:notify")
    && (auth.hasPermission("rental-os:rules:manage") || auth.hasPermission("rental-os:price:manage"));
}

const fields: Array<{ key: keyof RentalWaitlistPolicy; label: string; min: number; max: number }> = [
  { key: "limit", label: "批次上限", min: 1, max: 8 },
  { key: "displayMinutes", label: "展示分钟数", min: 1, max: 15 },
  { key: "intervalMinutes", label: "扫描间隔分钟数", min: 5, max: 1440 },
  { key: "intervalHours", label: "同一需求提醒间隔（小时）", min: 24, max: 8760 },
  { key: "retentionDays", label: "新需求保留天数", min: 1, max: 3650 }
];

export function WaitlistPolicyForm({ settings, saveTab, saving }: Pick<GovernanceTabContext, "settings" | "saveTab" | "saving">) {
  const { t } = useLocale(), { scopeKey, currentScopeKey, getSession, api } = useRentalGovernanceContext();
  const [form] = Form.useForm<RentalWaitlistPolicy>(), cache = useQueryClient();
  const [review, setReview] = useState(false), [error, setError] = useState("");
  const queryKey = ["rental-core", "business-settings", scopeKey];
  const apply = () => {
    form.resetFields();
    if (settings.waitlist) form.setFieldsValue(settings.waitlist);
  };
  const isCurrent = useServerFormSync(form, settings, apply, scopeKey);
  const assertAccess = () => {
    if (scopeKey !== currentScopeKey() || !canSetWaitlistPolicy(getSession())) throw new DOMException(t("候补范围已变化"), "AbortError");
  };
  const editor = useOrderEditor({ form, identity: scopeKey, disabled: saving || review,
    onError: failure => setError(failure instanceof Error ? failure.message : t("请重新核对候补设置")),
    onSave: async values => {
      assertAccess();
      setError("");
      const latest = await api.businessSettings();
      assertAccess();
      if (!isCurrent() || latest.updatedAt !== settings.updatedAt || latest.configVersion !== settings.configVersion
        || latest.categoryCode !== settings.categoryCode || latest.tenantId !== settings.tenantId) {
        setReview(true);
        throw new Error(t("服务端配置已变更，未保存的内容已保留。请重新打开本页核对后再保存。"));
      }
      const { retentionDays, ...policy } = values;
      try {
        await saveTab({ waitlist: retentionDays == null ? policy : { ...policy, retentionDays } });
        assertAccess();
        await cache.invalidateQueries({ queryKey: ["rental-core", "waitlist"], refetchType: "none" });
      } catch (failure) {
        setReview(true);
        throw failure;
      }
    }
  });
  const saveForm = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  const blocked = saving || editor.busy;
  return <Form form={form} layout="vertical" {...editor.formProps} disabled={blocked || review}>
    <UnsavedChangesGuard dirty={editor.dirty} busy={blocked} />
    <WorkspacePageActions><SaveButton label={t("保存候补设置")} form={saveForm} disabled={review || !editor.dirty}
      pending={blocked} onSave={editor.submit} /></WorkspacePageActions>
    {review && <Alert type="warning" title={t("请重新核对候补设置")} description={error}
      action={<ActionButton label={t("放弃草稿并重读设置")} disabled={blocked} onAction={async () => {
        assertAccess();
        const result = await api.businessSettings();
        assertAccess();
        form.resetFields();
        cache.setQueryData(queryKey, result);
        if (result.waitlist) form.setFieldsValue(result.waitlist);
        editor.markClean();
        setReview(false); setError("");
      }} />} />}
    {!review && error && <Alert type="error" title={error} />}
    <FormSection title={t("候补提醒规则")}>
      {(!settings.notifications.enabledEvents.includes("waitlist.available") || !settings.notifications.editableChannels.includes("sms")) &&
        <Alert type="warning" title={t("请在通知设置变更中启用到货通知和短信渠道，再配置短信模板。客户仍可登记和查货。")}/>}
      <p>{t("保留天数仅用于新登记，留空沿用原截止规则。客户另设更长提醒间隔时取较长者。")}</p>
      {!settings.waitlist && <p>{t("当前沿用空间默认规则，生效值可在到货通知预览中核对。")}</p>}
      <Row gutter={16}>{fields.map(({ key, label, min, max }) => <Col key={key} xs={24} sm={12}>
        <Form.Item name={key} label={t(label)} rules={[{ required: key !== "retentionDays", type: "integer", min, max }]}>
          <InputNumber min={min} max={max} precision={0} placeholder={min + " – " + max} />
        </Form.Item>
      </Col>)}</Row>
    </FormSection>
  </Form>;
}
