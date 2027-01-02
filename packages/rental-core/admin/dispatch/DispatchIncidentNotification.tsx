/** 原异常站点内办理短信。收件人仅由服务端解析，输入与预览只保留在当前视图。 */
import { useState } from "react";
import { ActionButton, Alert, Checkbox, Form, Input, ListFilterBar, ListFilterItem, RecordDetailStack,
  RecordFacts, Select } from "@rental-os/platform-admin/ui";
import { dispatchOperation, type DispatchNotificationTemplate } from "@rental-os/rental-core";
import { useDispatchFollowUpText } from "./follow-up-messages";
import type { useDispatchNotification } from "./useDispatchNotification";

type Notice = ReturnType<typeof useDispatchNotification>;

function TemplateConfirmation({ state, template }: { state: Notice; template: DispatchNotificationTemplate }) {
  const { t } = useDispatchFollowUpText();
  const [answers, setAnswers] = useState<Record<string, string>>({}), [confirmed, setConfirmed] = useState(false);
  const variables: Record<string, string> = {};
  const fieldValue = (key: string) => Object.prototype.hasOwnProperty.call(answers, key) ? answers[key] : "";
  for (const field of template.variables) {
    const value = fieldValue(field.name).trim();
    if (value) variables[field.name] = value;
  }
  const missing = template.variables.some(field => field.required && !fieldValue(field.name).trim());
  const tooMany = Object.keys(variables).length > 30;
  const render = (text: string) => text.replace(/\{\{(\w+)\}\}/gu, (_, key: string) =>
    Object.prototype.hasOwnProperty.call(variables, key) ? variables[key] : "");
  const disabled = state.busy || missing || tooMany || !render(template.body).trim();
  return <RecordDetailStack>
    <RecordFacts items={[
      { key: "recipient", label: t("通知接收范围"), value: t("原订单联系人") },
      { key: "version", label: t("短信模板版本"), value: template.templateVersion },
      { key: "body", label: t("模板原文"), value: template.body, wide: true }
    ]} />
    {template.variables.map(field => <Form.Item key={field.name} label={field.label || field.name} required={field.required}>
      <Input aria-label={field.label || field.name} value={fieldValue(field.name)} maxLength={1000} autoComplete="off"
        disabled={state.busy} onChange={event => {
          setConfirmed(false);
          setAnswers({ ...answers, [field.name]: event.target.value });
        }} />
    </Form.Item>)}
    {tooMany && <Alert type="warning" title={t("同一条通知最多填写 30 个变量。")} />}
    <RecordFacts items={[
      { key: "title", label: t("通知标题"), value: render(template.title) || "—", wide: true },
      { key: "content", label: t("短信内容预览"), value: render(template.body) || "—", wide: true }
    ]} />
    <Checkbox checked={confirmed} disabled={disabled} onChange={event => setConfirmed(event.target.checked)}>
      {t("已核对本站异常与短信内容，确认向原订单联系人发送一次。")}
    </Checkbox>
    <ActionButton label={t("确认发送短信")} disabled={disabled || !confirmed} pending={state.busy}
      successLabel={t("已登记待发送")} onAction={() => state.send(template, variables)} />
  </RecordDetailStack>;
}

export function DispatchIncidentNotification({ state, originalId }: { state: Notice; originalId?: string }) {
  const { t } = useDispatchFollowUpText();
  const [lookup, setLookup] = useState<string>(), [selection, setSelection] = useState<string>();
  const { receipt, pending, busy, options, persist } = state;
  if (!state.canRead) return null;
  const id = pending?.operationId ?? lookup ?? receipt?.operationId ?? originalId ?? "";
  const template = options.find(item => item.templateId === selection);
  return <RecordDetailStack>
    {state.problem && <Alert type="warning" title={state.problem} />}
    {receipt?.status === "rejected" && <Alert type="warning" title={t("该操作号的通知未入队。")}
      description={receipt.operationId + " · " + t(receipt.message)} />}
    {pending && !state.problem && !busy && <Alert type="warning" title={t("通知结果未核清，只能按原操作号查询，请勿重发。")} />}
    <ListFilterBar>
      <ListFilterItem label={t("本人通知操作号")} width="search">
        <Input aria-label={t("本人通知操作号")} value={id} autoComplete="off" maxLength={128} allowClear
          disabled={busy || !!pending} onChange={event => { setLookup(event.target.value.trim()); setSelection(undefined); }} />
      </ListFilterItem>
      <ActionButton variant="secondary" label={t("按操作号核对通知")} pending={busy} disabled={!dispatchOperation.safeParse(id).success}
        onAction={() => state.recover(id)} />
    </ListFilterBar>
    {!id && !!options.length && (!persist ? <Alert type="warning" title={t("无法可靠保存原操作号，当前仅可查阅。")} /> : <>
      <Form.Item label={t("运输异常短信模板")} required>
        <Select aria-label={t("运输异常短信模板")} placeholder={t("选择已启用的模板")} value={selection}
          options={options.map(item => ({ value: item.templateId, label: item.name + " · " + item.templateVersion }))}
          disabled={busy} onChange={setSelection} />
      </Form.Item>
      {template && <TemplateConfirmation key={template.templateId} state={state} template={template} />}
    </>)}
  </RecordDetailStack>;
}
