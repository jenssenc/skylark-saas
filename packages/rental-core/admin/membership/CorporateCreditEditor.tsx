/** 登记已查实的回款或人工核定一笔债权的到期时点。金额和到期日均由经办人明确填写。 */
import { InputNumber } from "antd";
import { UnsavedChangesGuard } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, App, Checkbox, DatePicker, Drawer, Form, Input, RecordFacts, SaveButton } from "@rental-os/platform-admin/ui";
import { formatRentalMoney, type CustomerCorporateCreditAccountSummary, type CustomerCorporateCreditLedgerEntry } from "@rental-os/rental-core";
import { businessDateBinding, businessInstantValid } from "../business-date";
import { useOrderEditor } from "../orders/useOrderEditor";
import { ledgerIdentifier, validPaymentAmount } from "./corporate-settlement";

export type CreditInput = { amount?: number; dueAt?: string; basisRef?: string; reason: string; confirmed: boolean };

export function CorporateCreditEditor({ company, account, debt, disabled, onSave, close }: {
  company: string;
  account: CustomerCorporateCreditAccountSummary;
  debt?: CustomerCorporateCreditLedgerEntry;
  disabled: boolean;
  onSave(values: CreditInput): Promise<void>;
  close(): void;
}) {
  const { t } = useLocale();
  const { modal } = App.useApp();
  const [form] = Form.useForm<CreditInput>();
  const editor = useOrderEditor({ form, identity: JSON.stringify([account.customerId, debt?.id]), disabled, onSave });
  // 原账跨经营空间。按明确标注的经办人时区录入合同时间，不借当前空间的账期推导。
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const money = (amount: number) => formatRentalMoney(amount, account.currency);
  const title = t(debt ? "核定债权到期日" : "登记企业回款");
  const dismiss = () => editor.dismiss(() => {
    if (!editor.dirty) return close();
    modal.confirm({ title: t("有未保存的改动，确定放弃吗？"), okText: t("放弃并离开"), cancelText: t("继续编辑"),
      onOk: () => { if (editor.isCurrent()) editor.dismiss(close); } });
  });
  return <Drawer presentation="dialog" title={title} size={520} open destroyOnHidden
    closable={!editor.busy} onClose={dismiss}
    footer={<SaveButton label={title} form={{ ...form, validateFields: editor.validate }}
      pending={editor.busy} disabled={disabled} onSave={editor.submit} />}>
    <UnsavedChangesGuard dirty={editor.dirty} busy={editor.busy} />
    <RecordFacts items={[
      { key: "company", label: t("企业会员"), value: company },
      { key: "customer", label: t("企业编号"), value: account.customerId },
      ...(debt ? [
        { key: "order", label: t("原订单"), value: debt.orderId },
        { key: "ledger", label: t("原债权流水号"), value: debt.id },
        { key: "amount", label: t("原债权金额"), value: money(debt.receivableDelta) },
      ] : [{ key: "due", label: t("未回款应收"), value: money(account.receivableAmount) }]),
    ]} />
    <Alert type="info" showIcon title={t(debt ? "请按原合同或账单填写，到期日核定后不可覆盖。"
      : "仅登记已核实到账的款项。系统按原债权逐单核销，登记不会发起付款。")} />
    <Form form={form} layout="vertical" disabled={disabled || editor.busy} {...editor.formProps}
      onValuesChange={(changed, values) => {
        if (!("confirmed" in changed)) form.setFieldValue("confirmed", false);
        editor.formProps.onValuesChange?.(changed, values);
      }}>
      {debt ? <>
        <Form.Item name="dueAt" label={t("到期时间（设备时区）") + " · " + zone} {...businessDateBinding(zone)}
          rules={[{ required: true }, { validator: async (_, value) => {
            if (!zone || !businessInstantValid(value)) throw new Error(t("请核对到期时点和时区"));
          } }]}>
          <DatePicker showTime needConfirm showNow={false} format="YYYY-MM-DD HH:mm:ss" />
        </Form.Item>
        <Form.Item name="basisRef" label={t("原合同或账单引用")} rules={[{ required: true, pattern: ledgerIdentifier,
          message: t("请以字母或数字开头，限字母、数字、点、下划线、冒号或短横线，最长 191 位") }]}>
          <Input maxLength={191} />
        </Form.Item>
      </> : <Form.Item name="amount" label={t("实收回款金额（CNY）")}
        rules={[{ required: true }, { validator: async (_, value) => {
          if (!validPaymentAmount(value, account.receivableAmount)) throw new Error(t("请输入不超过当前应收的正数，最多两位小数"));
        } }]}>
        <InputNumber controls={false} style={{ width: "100%" }} />
      </Form.Item>}
      <Form.Item name="reason" label={t(debt ? "核定原因" : "到账凭证与登记原因")} rules={[{ required: true, whitespace: true, max: 500 }]}>
        <Input.TextArea rows={3} maxLength={500} />
      </Form.Item>
      <Form.Item name="confirmed" valuePropName="checked" rules={[{ validator: async (_, value) => {
        if (value !== true) throw new Error(t("请先核对原始凭证"));
      } }]}>
        <Checkbox>{t(debt ? "已核对原债权、合同依据和到期时点" : "已核实本企业到账金额，并确认该笔款项尚未登记")}</Checkbox>
      </Form.Item>
    </Form>
  </Drawer>;
}
