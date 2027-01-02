/** 受托代办只在原地点内办理。行号与父子关系贯穿修订，沿用原服务、用量与计价条件。 */
import { InputNumber } from "antd";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, Button, DatePicker, Form, Input, ListSection, RecordFacts, Select } from "@rental-os/platform-admin/ui";
import { RENTAL_CURRENCY_CODES, RENTAL_FULFILLMENT_MODES, RENTAL_PRICING_UNIT_LABELS, type RentalFulfillmentMode,
  type RentalPricingUnit, type WaitlistFields, type WaitlistLine,
  type WaitlistDemand, type RentalFulfillmentLocation, type RentalPricingGroup, type RentalValueAddedService } from "@rental-os/rental-core";
import { businessDateBinding, businessInstantValid } from "../business-date";
import { detailFulfillmentLabels } from "./orderDetailPresentation";

export type PickOption = { label: string; value: string };
type Clock = "startAt" | "endAt" | "earliestStartAt" | "latestStartAt" | "expiresAt";
const clocks: Record<Clock, string> = { startAt: "开始时间", endAt: "结束时间", earliestStartAt: "最早开始", latestStartAt: "最晚开始", expiresAt: "候补截止" };
type InputLine = WaitlistLine & { specifications?: string };
export type DelegatedFields = Pick<WaitlistDemand, "fulfillmentLocationId" | "fulfillmentMode" | "budget" | "deliveryAddressId" | "services">
  & Partial<Record<Clock, string>> & { lines: InputLine[]; delegationId: string; customerId: string; reason?: string; confirmed: boolean };
export const newLine = (parentLineId?: string): InputLine => ({ lineId: crypto.randomUUID(), parentLineId, itemGroupId: "", quantity: 1 });
export const inputLine = (row: WaitlistLine): InputLine => ({ ...row, specifications: Object.entries(row.requirements ?? {})
  .map(([name, value]) => name + "=" + value).join("\n") });

function demandLine(line: InputLine, invalid: string): WaitlistLine {
  const { specifications, ...original } = line;
  if (original.usageQuantity == null) delete original.usageQuantity;
  // 原规格可能包含等号和换行，未经编辑时逐字保留。
  if (specifications === inputLine(original).specifications) return original;
  const values = new Map<string, string>();
  for (const row of (specifications ?? "").split("\n")) {
    if (!row.trim()) continue;
    const split = row.indexOf("="), name = row.slice(0, split).trim(), value = row.slice(split + 1).trim();
    if (split <= 0 || !name || !value || name.length > 64 || value.length > 128 || values.has(name) || values.size >= 32
      || ["__proto__", "constructor", "prototype"].includes(name)) throw new Error(invalid);
    values.set(name, value);
  }
  return { ...original, requirements: values.size ? Object.fromEntries(values) : undefined };
}

export function delegatedDemand(values: DelegatedFields, zone: string, previous: WaitlistDemand | undefined, t: ReturnType<typeof useLocale>["t"]): WaitlistFields {
  const { startAt, endAt, earliestStartAt, latestStartAt, expiresAt, fulfillmentLocationId, fulfillmentMode, lines, budget } = values;
  if (!zone || !startAt || !endAt || !fulfillmentLocationId || !fulfillmentMode || !lines?.length || !lines.every(line => line.itemGroupId && line.quantity > 0)
    || ![startAt, endAt, earliestStartAt, latestStartAt, expiresAt].every(businessInstantValid)
    || Date.parse(startAt) >= Date.parse(endAt) || Date.parse(earliestStartAt ?? startAt) > Date.parse(startAt)
    || Date.parse(latestStartAt ?? startAt) < Date.parse(startAt) || Date.parse(latestStartAt ?? startAt) - Date.parse(earliestStartAt ?? startAt) > 90 * 86400000)
    throw new Error(t("请核对必需品、租期和弹性范围"));
  if (budget?.amount != null && !budget.currency) throw new Error(t("请选择预算币种"));
  if (lines.some(line => line.pricingUnit === "usage" && line.usageQuantity == null
    || line.usageQuantity != null && !(line.usageQuantity > 0 && line.usageQuantity <= 10000000)))
    throw new Error(t("请核对计价单位，按使用量计价时须填写正数用量"));
  const delivery = [fulfillmentMode, ...(previous?.alternativeLocations ?? []).map(place => place.fulfillmentMode)]
    .some(mode => mode === "delivery" || mode === "onsite_delivery");
  const serviceIds = values.services?.map(row => row.serviceId).filter(Boolean) ?? [];
  if (new Set(serviceIds).size !== serviceIds.length) throw new Error(t("同一增值服务在一次报价中只能出现一行，请核对时段与地点，移除重复行并用数量表达多份。"));
  const services = values.services?.map(service => {
    const { scheduledStartAt: start, scheduledEndAt: end, serviceLocationId } = service;
    if (serviceLocationId && serviceLocationId !== fulfillmentLocationId) throw new Error(t("跨地点需求请由客户本人办理"));
    if ((start || end) && (!start || !end || !businessInstantValid(start) || !businessInstantValid(end) || Date.parse(start) >= Date.parse(end)))
      throw new Error(t("请按先后顺序填写服务起止时间，或同时清空。"));
    return service;
  });
  const demand: WaitlistDemand = { ...previous, fulfillmentLocationId, fulfillmentMode, services: services?.length ? services : undefined,
    deliveryAddressId: delivery ? values.deliveryAddressId : undefined, timeZone: zone,
    startAt, endAt, earliestStartAt, latestStartAt, budget: budget?.amount == null ? undefined : budget,
    lines: lines.map(line => demandLine(line, t("请按每行一个名称=要求填写规格，名称不可重复"))) };
  return { demand, expiresAt };
}

export function WaitlistDemandFields({ items, places, addresses, initial, zone, groups, services, modes, units }: {
  items: PickOption[]; places: RentalFulfillmentLocation[]; addresses: PickOption[]; initial?: WaitlistFields; zone: string;
  groups: RentalPricingGroup[]; services: RentalValueAddedService[];
  modes?: RentalFulfillmentMode[]; units?: RentalPricingUnit[];
}) {
  const { t } = useLocale();
  const form = Form.useFormInstance<DelegatedFields>();
  const lines: InputLine[] = Form.useWatch("lines", { form, preserve: true }) ?? [];
  const mode = Form.useWatch("fulfillmentMode", form);
  const location = Form.useWatch("fulfillmentLocationId", form);
  const original = initial?.demand;
  const selectedServices: DelegatedFields["services"] = Form.useWatch("services", { form, preserve: true });
  const serviceIds = selectedServices?.map(row => row?.serviceId).filter(Boolean) ?? [];
  const duplicateServices = new Set(serviceIds).size !== serviceIds.length;
  const required = [{ required: true }];
  const labels = (id: string) => items.find(option => option.value === id)?.label ?? id;
  return <>
    <Form.Item name="fulfillmentLocationId" label={t("委托地点")} rules={required}>
      <Select disabled={!!original} showSearch={{ optionFilterProp: "label" }} options={places.map(place => ({ label: place.name, value: place.id }))} />
    </Form.Item>
    <Form.Item name="fulfillmentMode" label={t("履约方式")} rules={required}>
      <Select options={(modes ?? RENTAL_FULFILLMENT_MODES).map(value => ({ value, label: t(detailFulfillmentLabels[value]) }))} />
    </Form.Item>
    {(mode === "delivery" || mode === "onsite_delivery" || original?.alternativeLocations?.some(place =>
      place.fulfillmentMode === "delivery" || place.fulfillmentMode === "onsite_delivery")) && <Form.Item name="deliveryAddressId" label={t("收货地址")}>
      <Select allowClear options={addresses} placeholder={t("请选择本人已保存的地址")} />
    </Form.Item>}
    {zone && <p>{t("营业时区")} · {zone}</p>}
    {(Object.keys(clocks) as Clock[]).map(key => <Form.Item key={key} name={key} label={t(clocks[key])}
      rules={key === "startAt" || key === "endAt" ? required : []}
      {...businessDateBinding(zone, key === "expiresAt" ? initial?.expiresAt : original?.[key])}>
      <DatePicker disabled={!zone} showTime needConfirm format="YYYY-MM-DD HH:mm:ss" showNow={false} />
    </Form.Item>)}
    <Form.List name="lines">{(fields, { add, remove }) => <>
      {fields.map(({ name, key }) => {
        const line = lines[name];
        const parents = line?.parentLineId ? lines.filter(row => row.lineId === line.parentLineId) : [];
        const parent = parents.length === 1 ? parents[0] : undefined;
        const hasChildren = !!line && lines.some(row => row.parentLineId === line.lineId);
        const fixedGroup = groups.find(group => group.id === line?.pricingGroupId);
        const pricing = groups.filter(group => group.memberItemGroupIds.includes(line?.itemGroupId) || group === fixedGroup);
        const products = fixedGroup ? items.filter(item => fixedGroup.memberItemGroupIds.includes(item.value)) : items;
        return <ListSection key={key} title={t(line?.parentLineId ? "必带附件" : "必需品") + " · " + t("第 {count} 行", { count: name + 1 })}>
          {line?.lineId && <RecordFacts items={[
            { key: "line", label: t("需求行"), value: line.lineId, wide: true },
            ...(line.parentLineId ? [{ key: "parent", label: t("附件所属行"), value: parent
              ? t("第 {count} 行", { count: lines.indexOf(parent) + 1 }) + " · " + labels(parent.itemGroupId) + " · " + line.parentLineId
              : t("行归属待核实") + " · " + line.parentLineId, wide: true }] : [])
          ]} />}
          <Form.Item name={[name, "itemGroupId"]} label={t("商品")} rules={required}>
            <Select showSearch={{ optionFilterProp: "label" }} options={products} placeholder={t("请选择准确型号")}
              disabled={line?.pricingGroupId ? !fixedGroup : !!line?.itemGroupId && (!!line.pricingUnit || line.usageQuantity != null)} />
          </Form.Item>
          <Form.Item name={[name, "quantity"]} label={t("总数量")} rules={required}><InputNumber min={1} max={100000} precision={0} /></Form.Item>
          {(pricing.length > 0 || line?.pricingGroupId) && <Form.Item name={[name, "pricingGroupId"]} label={t("租赁选项")}>
            <Select allowClear={!!line?.itemGroupId} disabled={!pricing.length} options={pricing.map(group => ({ label: group.name, value: group.id }))} />
          </Form.Item>}
          {units?.length ? <Form.Item name={[name, "pricingUnit"]} label={t("计价单位")}>
            <Select allowClear placeholder={t("自动")} options={units.map(value => ({ value, label: t(RENTAL_PRICING_UNIT_LABELS[value]) }))}
              onChange={value => { if (value !== "usage") form.setFieldValue(["lines", name, "usageQuantity"], undefined); }} />
          </Form.Item> : line?.pricingUnit && <p>{t("计价单位")} · {t(RENTAL_PRICING_UNIT_LABELS[line.pricingUnit])}</p>}
          {(line?.pricingUnit === "usage" || line?.usageQuantity != null) &&
            <Form.Item name={[name, "usageQuantity"]} label={t("使用量")} rules={line?.pricingUnit === "usage" ? required : []}>
              <InputNumber min={0} max={10000000} />
            </Form.Item>}
          <Form.Item name={[name, "alternativeItemGroupIds"]} label={t("可接受替代")}>
            <Select mode="multiple" maxCount={12} allowClear options={items.filter(option => option.value !== line?.itemGroupId)} />
          </Form.Item>
          <Form.Item name={[name, "specifications"]} label={t("必要规格")}>
            <Input.TextArea autoSize={{ minRows: 2, maxRows: 6 }} placeholder={t("每行一个名称=要求")} />
          </Form.Item>
          <Button disabled={!line?.itemGroupId || fields.length >= 100} onClick={() => add(newLine(line.lineId))}>{t("添加必带附件")}</Button>
          <Button disabled={fields.length <= 1 || hasChildren} onClick={() => remove(name)}>{t("移除")}</Button>
        </ListSection>;
      })}
      <Button disabled={fields.length >= 100} onClick={() => add(newLine())}>{t("添加必需品")}</Button>
    </>}</Form.List>
    {duplicateServices && <Alert type="warning" title={t("同一增值服务在一次报价中只能出现一行，请核对时段与地点，移除重复行并用数量表达多份。")} />}
    <Form.List name="services">{(fields, { add, remove }) => <>
      {fields.map(({ name, key }) => <ListSection key={key} title={t("增值服务") + " " + (name + 1)}>
        <Form.Item name={[name, "serviceId"]} label={t("增值服务")} rules={required}>
          <Select disabled={!services.length} options={services.map(row => ({ label: row.name + " · " + row.id, value: row.id }))} />
        </Form.Item>
        <Form.Item name={[name, "quantity"]} label={t("数量")} rules={required}><InputNumber min={1} max={100000} precision={0} /></Form.Item>
        <Form.Item name={[name, "serviceLocationId"]} label={t("服务地点")}>
          <Select allowClear options={places.filter(row => row.id === location).map(row => ({ label: row.name, value: row.id }))} />
        </Form.Item>
        <Form.Item name={[name, "scheduledStartAt"]} label={t("服务开始")} {...businessDateBinding(zone, original?.services?.[name]?.scheduledStartAt)}>
          <DatePicker showTime needConfirm format="YYYY-MM-DD HH:mm:ss" showNow={false} />
        </Form.Item>
        <Form.Item name={[name, "scheduledEndAt"]} label={t("服务结束")} {...businessDateBinding(zone, original?.services?.[name]?.scheduledEndAt)}>
          <DatePicker showTime needConfirm format="YYYY-MM-DD HH:mm:ss" showNow={false} />
        </Form.Item>
        <Button onClick={() => remove(name)}>{t("移除")}</Button>
      </ListSection>)}
      {services.length > 0 && <Button disabled={!location || fields.length >= 50} onClick={() => add({ quantity: 1 })}>{t("添加增值服务")}</Button>}
    </>}</Form.List>
    {original?.alternativeLocations?.map(place => <p key={JSON.stringify(place)}>{t("原备选方式")} · {t(detailFulfillmentLabels[place.fulfillmentMode])}</p>)}
    <Form.Item name={["budget", "amount"]} label={t("偏好预算")}><InputNumber min={0} max={9999999999.99} precision={2} /></Form.Item>
    <Form.Item name={["budget", "currency"]} label={t("预算币种")}><Select allowClear options={RENTAL_CURRENCY_CODES.map(value => ({ label: value, value }))} /></Form.Item>
    <Alert type="info" title={t("修改需求可能重新排队，短信提醒由客户本人确认")} />
  </>;
}
