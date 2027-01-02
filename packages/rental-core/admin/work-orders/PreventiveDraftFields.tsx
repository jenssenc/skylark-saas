/** 仅编辑当前采用品类的项目和周期。模板、读数字段、耗材单位和车辆默认版本均取受权原件。 */
import { Col, InputNumber, Row } from "antd";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Button, Checkbox, DatePicker, Form, FormSection, Input, Select } from "@rental-os/platform-admin/ui";
import type { PreventiveOptions, PreventiveProject, RentalItemGroup } from "@rental-os/rental-core";
import { businessDateBinding, businessInstantValid } from "../business-date";
import { WORK_ORDER_TYPE_LABELS } from "./work-order-labels";
import { pmConditions, pmSources } from "./preventive-messages";

const required = [{ required: true }];
const initialRule = { kind: "days", advance: 0 };
export function newProject() {
  return { id: crypto.randomUUID(), mandatory: false, schedule: { source: "custom", conditions: [{ ...initialRule }] },
    evidence: [], supplies: [], qualifications: [], fieldCodes: [] };
}

function Project({ index, options, groups, current, lot }: {
  index: number; options: PreventiveOptions; groups: RentalItemGroup[]; current?: PreventiveProject; lot: boolean;
}) {
  const { t } = useLocale(), form = Form.useFormInstance();
  const template = options.templates.find(row => row.id === current?.templateId);
  const meters = template?.fields.filter(field => field.usageMetric && field.type === "number" && field.unit && current?.fieldCodes?.includes(field.code)) ?? [];
  const defaults = options.vehicleDefaults;
  const schedule = current?.schedule;
  const set = (path: Array<string | number>, value: unknown) => form.setFieldValue(["projects", index, ...path], value);
  return <>
    <Row gutter={16}>
      <Col xs={24} md={12}><Form.Item label={t("养护项目名称")} name={[index, "name"]} rules={[{ required: true, whitespace: true }]}><Input maxLength={120} /></Form.Item></Col>
      <Col xs={24} md={12}><Form.Item name={[index, "workType"]} label={t("工单类型")} rules={required}>
        <Select options={Object.entries(WORK_ORDER_TYPE_LABELS).map(([value, label]) => ({ value, label: t(label) }))} />
      </Form.Item></Col>
      <Col xs={24} md={12}><Form.Item label={t("检查模板及版本")} name={[index, "templateId"]} rules={required}>
        <Select showSearch optionFilterProp="label" options={options.templates.map(row => ({ value: row.id, label: [row.name, row.code, row.version].join(" · ") }))}
          onChange={id => {
            set(["templateVersion"], options.templates.find(row => row.id === id)?.version);
            set(["fieldCodes"], []);
            if (schedule?.source === "custom") schedule.conditions.forEach((rule, i) => {
              if (rule.kind === "meter") { set(["schedule", "conditions", i, "fieldCode"], undefined); set(["schedule", "conditions", i, "unit"], undefined); }
            });
          }} />
      </Form.Item></Col>
      <Col xs={24} md={12}><Form.Item label={t("原检查项")} name={[index, "fieldCodes"]} rules={required}>
        <Select mode="multiple" optionFilterProp="label" options={template?.fields.map(row => ({ value: row.code,
          label: [row.label, row.code, row.unit].filter(Boolean).join(" · ") })) ?? []} />
      </Form.Item></Col>
    </Row>
    <Form.Item label={t("周期来源")} name={[index, "schedule", "source"]} rules={required}>
      <Select options={[{ value: "custom", label: t(pmSources.custom) }, ...(defaults ? ["fleetMaintenance", "fleetCleaning"].map(source => ({
        value: source, label: t(source === "fleetMaintenance" ? pmSources.fleetMaintenance : pmSources.fleetCleaning) + " · " + defaults.version,
        disabled: source === "fleetCleaning" && current?.workType !== "cleaning"
      })) : [])]} onChange={source => set(["schedule"], source === "custom" ? { source, conditions: [{ ...initialRule }] } : { source, version: defaults?.version })} />
    </Form.Item>
    {schedule && schedule.source !== "custom" && <>
      <p>{t("采用的车辆参数版本")} · {schedule.version}</p>
      {schedule.version !== defaults?.version && <p role="alert">{t("车辆养护参数版本或当前品类已变化，请重新核对")}</p>}
      {schedule.source === "fleetMaintenance" && <MeterPrecision path={[index, "schedule"]} />}
    </>}
    {schedule?.source === "custom" && <Form.List name={[index, "schedule", "conditions"]}>
      {(fields, { add, remove }) => <>
        {fields.map(({ key, name }) => {
          const kind = schedule.conditions[name]?.kind;
          const path = ["schedule", "conditions", name];
          return <div key={key}>
            <Row gutter={16}>
              <Col xs={24} md={8}><Form.Item name={[name, "kind"]} label={t("触发条件")} rules={required}>
                <Select options={Object.entries(pmConditions).map(([value, label]) => ({ value, label: t(label) }))}
                  onChange={kind => set(path, { kind, advance: 0 })} />
              </Form.Item></Col>
              <Col xs={12} md={8}><Form.Item name={[name, "every"]} label={t("触发间隔")} rules={required}>
                <InputNumber min={kind === "meter" ? 0.000001 : 1} precision={kind === "meter" ? undefined : 0} changeOnBlur={false} />
              </Form.Item></Col>
              <Col xs={12} md={8}><Form.Item name={[name, "advance"]} label={t(kind === "months" || kind === "days" ? "提前天数" : "提前量")} rules={required}>
                <InputNumber min={0} precision={kind === "meter" ? undefined : 0} changeOnBlur={false} />
              </Form.Item></Col>
            </Row>
            {kind === "meter" && <>
              <Form.Item name={[name, "fieldCode"]} label={t("累计读数检查项")} rules={required}>
                <Select options={meters.map(field => ({ value: field.code, label: [field.label, field.code, field.unit].join(" · ") }))}
                  onChange={code => set([...path, "unit"], meters.find(row => row.code === code)?.unit)} />
              </Form.Item>
              <MeterPrecision path={[name]} />
            </>}
            {fields.length > 1 && <Button onClick={() => remove(name)}>{t("移除条件")}</Button>}
          </div>;
        })}
        <Button disabled={fields.length >= 16} onClick={() => add({ ...initialRule })}>{t("添加触发条件")}</Button>
      </>}
    </Form.List>}
    <Form.Item name={[index, "mandatory"]} valuePropName="checked"><Checkbox onChange={event => {
      if (event.target.checked) set(["commercialDeferral"], undefined);
    }}>{t("强制项目")}</Checkbox></Form.Item>
    {!lot && !current?.mandatory && <>
      <Form.Item name={[index, "commercialDeferral"]} getValueProps={value => ({ checked: !!value })}
        getValueFromEvent={event => event.target.checked ? { basis: "" } : undefined}>
        <Checkbox>{t("允许按商业养护政策延期")}</Checkbox>
      </Form.Item>
      {current?.commercialDeferral && <>
        <Form.Item name={[index, "commercialDeferral", "basis"]} label={t("延期依据")} rules={[{ required: true, whitespace: true }]}>
          <Input.TextArea maxLength={500} /></Form.Item>
        <Form.Item name={[index, "commercialDeferral", "latestStartAt"]} label={t("最晚开始时间") + " · " + options.timeZone}
          {...businessDateBinding(options.timeZone)} rules={[{ required: true }, { validator: async (_, value?: string) => {
            if (value && (!businessInstantValid(value) || Date.parse(value) <= Date.now())) throw new Error(t("请核对养护开始时间"));
          } }]}><DatePicker showTime needConfirm showNow={false} format="YYYY-MM-DD HH:mm:ss" /></Form.Item>
        <p className="muted">{t("最晚开始时间随本版固定。补扫和取消重排不延长期限。")}</p>
      </>}
    </>}
    {!lot && <Form.Item name={[index, "automaticWorkOrder"]} valuePropName="checked"
      extra={t("启用计划时须单独确认。自动安排只创建普通工单，紧急管控须另行办理。") }>
      <Checkbox>{t("到期后自动安排本项目工单")}</Checkbox>
    </Form.Item>}
    <Form.Item name={[index, "estimatedMinutes"]} label={t("预计工时（分钟）")} rules={required}><InputNumber min={1} precision={0} changeOnBlur={false} /></Form.Item>
    <Form.Item name={[index, "treatment"]} label={t("处理标准")} rules={[{ required: true, whitespace: true }]}><Input.TextArea maxLength={1000} /></Form.Item>
    <Form.Item name={[index, "acceptance"]} label={t("验收标准")} rules={[{ required: true, whitespace: true }]}><Input.TextArea maxLength={1000} /></Form.Item>
    <Form.Item name={[index, "qualifications"]} label={t("必要资质")}><Select mode="tags" maxCount={32} placeholder={t("逐项输入后按回车确认")} /></Form.Item>
    <Form.Item name={[index, "evidence"]} label={t("必需凭证")}><Select mode="tags" maxCount={32} placeholder={t("逐项输入后按回车确认")} /></Form.Item>
    <Form.List name={[index, "supplies"]}>{(fields, { add, remove }) => <>
      {fields.map(({ key, name }) => <Row gutter={16} key={key} align="middle">
        <Col xs={24} md={12}><Form.Item name={[name, "itemGroupId"]} label={t("耗材型号")} rules={required}>
          <Select showSearch optionFilterProp="label" options={groups.filter(group => group.status === "enabled").map(group => ({ value: group.id,
            label: [group.name, group.code, group.unit].join(" · ") }))} onChange={id => set(["supplies", name, "unit"], groups.find(row => row.id === id)?.unit)} />
        </Form.Item></Col>
        <Col xs={12} md={6}><Form.Item name={[name, "quantity"]} label={t("数量") + " · " + (current?.supplies?.[name]?.unit ?? t("待核实"))} rules={required}>
          <InputNumber min={1} precision={0} changeOnBlur={false} /></Form.Item></Col>
        <Col xs={12} md={6}><Button onClick={() => remove(name)}>{t("移除耗材")}</Button></Col>
      </Row>)}
      <Button disabled={!groups.length || fields.length >= 100} onClick={() => add({})}>{t("添加计划耗材")}</Button>
    </>}</Form.List>
  </>;
}

function MeterPrecision({ path }: { path: Array<string | number> }) {
  const { t } = useLocale();
  return <Row gutter={16}>
    <Col xs={24} sm={12}><Form.Item name={[...path, "precision"]} label={t("读数精度")} rules={required}><InputNumber min={0} max={6} precision={0} changeOnBlur={false} /></Form.Item></Col>
    <Col xs={24} sm={12}><Form.Item name={[...path, "maxAgeDays"]} label={t("读数最长有效天数")} rules={required}><InputNumber min={0} max={36500} precision={0} changeOnBlur={false} /></Form.Item></Col>
  </Row>;
}

export function PreventiveProjects({ options, groups, disabled }: { options: PreventiveOptions; groups: RentalItemGroup[]; disabled: boolean }) {
  const { t } = useLocale(), form = Form.useFormInstance();
  const projects: PreventiveProject[] | undefined = Form.useWatch("projects", { form, preserve: true });
  const lot = Form.useWatch(["target", "kind"], { form, preserve: true }) === "lot";
  return <Form.List name="projects">{(fields, { add, remove }) => <>
    {fields.map(({ key, name }) => <FormSection key={key} title={t("养护项目") + " " + (name + 1)}>
      <Project index={name} options={options} groups={groups} current={projects?.[name]} lot={lot} />
      {fields.length > 1 && <Button disabled={disabled} onClick={() => {
        const project = projects?.[name];
        if (!project) return;
        form.setFieldValue("baselines", (form.getFieldValue("baselines") ?? []).filter((row: { projectId: string }) => row.projectId !== project.id));
        remove(name);
      }}>{t("移除项目及其初始基线")}</Button>}
    </FormSection>)}
    <Button disabled={disabled || fields.length >= 32} onClick={() => add(newProject())}>{t("添加养护项目")}</Button>
  </>}</Form.List>;
}
