/** 协议条款使用登记时的授权原件。没有时区时保留原始时标，编辑须明确地点。 */
import { InputNumber } from "antd";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, DatePicker, Form, FormSection, Input, RecordFacts, Select } from "@rental-os/platform-admin/ui";
import { PARTNER_EXIT_TYPES, RENTAL_CURRENCY_CODES, RENTAL_FULFILLMENT_MODES, type PartnerAgreement,
  type PartnerTerms, type RentalFulfillmentLocation, type RentalFulfillmentOperator, type RentalItemGroup } from "@rental-os/rental-core";
import { isValidTimeZone } from "@rental-os/rental-core/business-day";
import { businessDateBinding, businessInstantValid } from "../business-date";
import { exitTypes } from "../catalog/AssetExitEditor";
import { detailFulfillmentLabels, knownMoney } from "../orders/orderDetailPresentation";
import { OrderMoney } from "../orders/OrderDetailSummary";
import { deductions } from "./partner-messages";

export interface PartnerDirectory {
  sites: RentalFulfillmentLocation[];
  operators: RentalFulfillmentOperator[];
  models?: RentalItemGroup[];
}
export function partnerTime(value: string, zone: string | undefined, locale: string) {
  if (!zone || !isValidTimeZone(zone) || !Number.isFinite(Date.parse(value))) return value;
  return new Intl.DateTimeFormat(locale, { timeZone: zone, dateStyle: "medium", timeStyle: "medium" }).format(new Date(value)) + " · " + zone;
}
export function PartnerAmount({ value, currency }: { value: number | null | undefined; currency: string }) {
  const { t } = useLocale();
  return knownMoney(value) && currency ? <OrderMoney value={value} currency={currency} /> : <>{t("待核实")}</>;
}
export function PartnerTermsFacts({ terms }: { terms: PartnerAgreement["terms"] }) {
  const { t } = useLocale();
  const fee = terms.fee;
  return <RecordFacts items={[
    { key: "party", label: t("合作主体"), value: terms.operatorId }, { key: "owner", label: t("所有权人"), value: terms.ownerName },
    { key: "model", label: t("型号"), value: terms.itemGroupId }, { key: "quantity", label: t("计划数量"), value: terms.plannedQuantity },
    { key: "arrival", label: t("预计到货时间"), value: terms.expectedAt }, { key: "site", label: t("接收地点"), value: terms.locationId },
    { key: "return", label: t("允许退回地点"), value: terms.returnLocationIds.join(" · "), wide: true },
    { key: "qualification", label: t("有效资质依据"), value: terms.qualification }, { key: "expires", label: t("资质截止"), value: terms.qualifiedUntil },
    { key: "term", label: t("协议期间"), value: terms.startAt + " — " + terms.endAt, wide: true },
    { key: "source", label: t("取得来源"), value: t(terms.source === "entrusted" ? "托管" : "租入") },
    { key: "rental", label: t("出租授权"), value: t(terms.rentalAuthorized ? "已授权出租" : "未授权出租") },
    { key: "exit", label: t("允许的实物处置"), value: terms.exitTypes.map(item => t(exitTypes[item])).join(" · ") || t("未授权处置") },
    { key: "modes", label: t("履约方式"), value: terms.modes.map(item => t(detailFulfillmentLabels[item] ?? "待核实")).join(" · ") },
    { key: "outbound", label: t("出送分钟"), value: terms.outboundMinutes }, { key: "recovery", label: t("回收分钟"), value: terms.recoveryMinutes },
    { key: "turnaround", label: t("周转分钟"), value: terms.turnaroundMinutes },
    { key: "liability", label: t("责任约定"), value: terms.liability }, { key: "maintenance", label: t("保养约定"), value: terms.maintenance },
    { key: "insurance", label: t("保险约定"), value: terms.insurance }, { key: "recall", label: t("召回约定"), value: terms.recallTerms },
    { key: "terms", label: t("结算条款"), value: !fee ? t("当前未获结算资料") : fee.mode === "share"
      ? [t("托管分成"), t("分成比例（基点）"), fee.rateBps, terms.currency].join(" · ")
      : <>{t("按开始营业日计每件日费")} <PartnerAmount value={fee.dailyUnitFee} currency={terms.currency} /> · {t("早退减免")} {t(fee.earlyReturnRelief ? "是" : "否")}</>, wide: true },
    ...(fee ? [{ key: "deduction", label: t("分成或费用扣项"), value: t(deductions[fee.deduction]) },
      { key: "split", label: t("允许先确认无争议行"), value: t(terms.splitDisputed ? "是" : "否") }] : [])
  ]} />;
}
export function PartnerInstant({ name, label, zone, original }: { name: string | string[]; label: string; zone?: string; original?: string }) {
  const { t } = useLocale();
  const validZone = zone && isValidTimeZone(zone) ? zone : undefined;
  return <Form.Item name={name} label={t(label) + (validZone ? " · " + validZone : "")}
    rules={[{ required: true }, { validator: async (_, value?: string) => {
      if (!validZone) throw new Error(t("请选择有有效时区的接收地点"));
      if (!businessInstantValid(value)) throw new Error(t("请核对营业时区和时间"));
    } }]} {...businessDateBinding(validZone, original)}>
    <DatePicker disabled={!validZone} showTime needConfirm showNow={false} format="YYYY-MM-DD HH:mm:ss" />
  </Form.Item>;
}
export function choice(item: { name: string; code: string; id: string }) {
  return { value: item.id, label: [item.name, item.code, item.id].join(" · ") };
}
export function PartnerDraft({ directory, original }: { directory: PartnerDirectory; original?: PartnerAgreement["terms"] }) {
  const { t } = useLocale();
  const site = Form.useWatch("locationId"), source: PartnerTerms["source"] | undefined = Form.useWatch("source");
  const zone = directory.sites.find(row => row.id === site)?.timezone;
  const locations = directory.sites.filter(item => item.status === "enabled").map(choice);
  const partners = directory.operators.filter(item => item.status === "enabled" && item.type === "partner").map(choice);
  const models = directory.models?.filter(item => item.status === "enabled" && ["serialized", "quantity"].includes(item.inventoryMode)).map(choice);
  const required = [{ required: true }], text = [{ required: true, whitespace: true }];
  const yesNo = [{ value: "yes", label: t("是") }, { value: "no", label: t("否") }];
  return <>
    <FormSection title={t("合作主体")}>
      {!partners.length && <Alert type="warning" title={t("当前无可用合作主体，请在履约地点中核对经营主体。")} />}
      <Form.Item name="operatorId" label={t("合作主体")} rules={required}><Select options={partners} showSearch optionFilterProp="label" /></Form.Item>
      <Form.Item name="agreementNo" label={t("合作协议号")} rules={text}><Input maxLength={100} /></Form.Item>
      <Form.Item name="ownerName" label={t("所有权人")} rules={text}><Input maxLength={200} /></Form.Item>
      <Form.Item name="qualification" label={t("有效资质依据")} rules={text}><Input.TextArea maxLength={1000} /></Form.Item>
    </FormSection>
    <FormSection title={t("预计供给")}>
      <Alert type="info" title={t("合作实物以已核原接收为准。预计数量不计为现货。")} />
      <Form.Item name="itemGroupId" label={t("型号")} rules={required}>{models ? <Select options={models} showSearch optionFilterProp="label" /> : <Input maxLength={191} />}</Form.Item>
      <Form.Item name="plannedQuantity" label={t("计划数量")} rules={required}><InputNumber precision={0} min={1} max={10000000} /></Form.Item>
      <Form.Item name="locationId" label={t("接收地点")} rules={required}><Select options={locations} showSearch optionFilterProp="label" /></Form.Item>
      <Form.Item name="returnLocationIds" label={t("允许退回地点")} rules={required}><Select mode="multiple" maxCount={100} options={locations} optionFilterProp="label" /></Form.Item>
      {site && (!zone || !isValidTimeZone(zone)) && <Alert type="warning" title={t("请选择有有效时区的接收地点")} />}
      <PartnerInstant name="qualifiedUntil" label="资质截止" zone={zone} original={original?.qualifiedUntil} />
      <PartnerInstant name="expectedAt" label="预计到货时间" zone={zone} original={original?.expectedAt} />
      <PartnerInstant name="startAt" label="开始时间" zone={zone} original={original?.startAt} />
      <PartnerInstant name="endAt" label="结束时间" zone={zone} original={original?.endAt} />
    </FormSection>
    <FormSection title={t("出租授权")}>
      <Form.Item name="rentalAuthorized" label={t("已授权出租")} rules={required}><Select options={yesNo} /></Form.Item>
      <Form.Item name="exitTypes" label={t("允许的实物处置")}><Select mode="multiple" options={PARTNER_EXIT_TYPES.map(value => ({ value, label: t(exitTypes[value]) }))} /></Form.Item>
      <Form.Item name="modes" label={t("履约方式")} rules={required}><Select mode="multiple" options={RENTAL_FULFILLMENT_MODES.map(value => ({ value, label: t(detailFulfillmentLabels[value]) }))} /></Form.Item>
      {([['outboundMinutes', '出送分钟'], ['recoveryMinutes', '回收分钟'], ['turnaroundMinutes', '周转分钟']] as const).map(([field, label]) =>
        <Form.Item key={field} name={field} label={t(label)} rules={required}><InputNumber min={0} max={525600} precision={0} /></Form.Item>)}
      {([['liability', '责任约定'], ['maintenance', '保养约定'], ['insurance', '保险约定'], ['recallTerms', '召回约定']] as const).map(([field, label]) =>
        <Form.Item key={field} name={field} label={t(label)} rules={text}><Input.TextArea maxLength={1000} /></Form.Item>)}
    </FormSection>
    <FormSection title={t("结算条款")}>
      <Form.Item name="currency" label={t("币种")} rules={required}><Select options={RENTAL_CURRENCY_CODES.map(value => ({ value, label: value }))} /></Form.Item>
      <Form.Item name="source" label={t("取得来源")} rules={required}><Select options={[
        { value: "entrusted", label: t("托管分成") }, { value: "leased", label: t("固定租入费") }
      ]} /></Form.Item>
      {source === "entrusted" && <Form.Item name="rateBps" label={t("分成比例（基点）")} rules={required}><InputNumber min={0} max={10000} precision={0} /></Form.Item>}
      {source === "leased" && <>
        <Form.Item name="dailyUnitFee" label={t("按开始营业日计每件日费")} rules={required}><InputNumber min={0} max={1000000000} precision={2} /></Form.Item>
        <Form.Item name="earlyReturnRelief" label={t("早退减免")} rules={required}><Select options={yesNo} /></Form.Item>
      </>}
      <Form.Item name="deduction" label={t("分成或费用扣项")} rules={required}><Select options={Object.entries(deductions)
        .filter(([key]) => key !== "basis" || source === "entrusted").map(([value, label]) => ({ value, label: t(label) }))} /></Form.Item>
      <Form.Item name="splitDisputed" label={t("允许先确认无争议行")} rules={required}><Select options={yesNo} /></Form.Item>
    </FormSection>
  </>;
}
