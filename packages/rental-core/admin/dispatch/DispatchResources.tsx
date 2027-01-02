import { useState } from "react";
import { InputNumber, Space } from "antd";
import { QueryState } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, Button, Checkbox, DataTableText, Form, FormSection, Input, ListSection, RecordDetailStack, RecordFacts,
  Select, Switch, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { type DispatchResource, type DispatchResourceVersion } from "@rental-os/rental-core";
import { DispatchEditor, type DispatchEditorProps, type DispatchFields } from "./DispatchEditor";
import { DispatchLoad, DispatchTimeField, dispatchTime } from "./DispatchFacts";
import { type DispatchWork, useDispatchRead } from "./useDispatch";
import { resourceLabels } from "./messages";

type Kind = DispatchResource["kind"];
export function DispatchResources({ work, kind, locationId, zone, edit, choose, reference, schedule }: {
  work: DispatchWork; kind: Kind; locationId: string; zone: string;
  reference?: { id: string; revision: number }; schedule?(id: string): void;
  edit?(version?: DispatchResourceVersion): void; choose?(version: DispatchResourceVersion): void;
}) {
  const { t, locale } = useLocale(), { compact, toggle } = useCompactList();
  const [after, setAfter] = useState<string[]>([]);
  // 仅显式回读历史或路线原件才传修订。目录中的版本只是本次查询时看到的版本。
  const [selection, setSelected] = useState<{ id: string; revision?: number; listed: number }>();
  const selected = reference ?? selection;
  const query = { locationId, kind, after: after.at(-1) };
  const list = useDispatchRead(work, ["resources", query], work.resources && !selected, () => work.api.resources(query));
  const detail = useDispatchRead(work, ["resource", kind, locationId, selected], work.resources && !!selected, async () => {
    const row = await work.api.resource({ kind, id: selected!.id, revision: selected!.revision });
    if (row.resource.kind !== kind || row.resource.locationId !== locationId || row.resource.id !== selected!.id
      || !Number.isSafeInteger(row.revision) || row.revision <= 0 || selected!.revision !== undefined && row.revision !== selected!.revision)
      throw new Error(t("调度范围已变化，请重新读取"));
    return row;
  });
  const at = (value: string) => dispatchTime(value, zone, locale);
  const open = ({ id, revision }: { id: string; revision: number }) => <Button onClick={() => setSelected({ id, listed: revision })}>{t("查看详情")}</Button>;
  const version = detail.value, resource = version?.resource;
  const next = list.value?.nextAfter;
  const current = selected?.revision === undefined;
  if (selected) return <RecordDetailStack>
    {selection && <Space wrap>
      <Button onClick={() => setSelected(undefined)}>{t("返回清单")}</Button>
      <Button disabled={!version || version.revision <= 1} onClick={() => version && setSelected({ ...selection, revision: version.revision - 1 })}>{t("上一修订")}</Button>
      <Button disabled={current} onClick={() => setSelected({ id: selection.id, listed: selection.listed })}>{t("最新修订")}</Button>
    </Space>}
    <QueryState {...detail}>{version && resource && <>
      {!current && <Alert type="info" title={t(reference ? "按本次排程核对核定原件" : "历史修订仅供核对")} />}
      {current && selection && version.revision !== selection.listed && <Alert type="info" title={t("清单载入后核定已更新，以下为最新修订。")}/>}
      <RecordFacts items={[
        { key: "id", label: t(resourceLabels[kind]), value: resource.name + " · " + resource.id, wide: true },
        { key: "revision", label: t("修订"), value: version.revision }, { key: "active", label: t("状态"), value: t(resource.enabled ? "启用" : "停用") },
        { key: "source", label: t("核定依据"), value: resource.authorityRef }, { key: "site", label: t("地点编号"), value: resource.locationId },
        { key: "categories", label: t("货类"), value: resource.categories.join(" · "), wide: true },
        { key: "areas", label: t("服务区域"), value: resource.areas.map(row => [row.province, row.city, row.district, row.locationId].filter(Boolean).join(" / ")).join(" · "), wide: true },
        { key: "times", label: t("核定班次"), value: resource.shifts.map((row, index) => <div key={index}>{at(row.startAt)} — {at(row.endAt)}</div>), wide: true },
        ...(resource.kind === "driver" ? resource.qualifications.map((row, index) => ({ key: "q" + index, label: t("人员资质"),
          value: [row.code, row.reference, at(row.validFrom) + " — " + at(row.validUntil)].join(" · "), wide: true })) : [
          { key: "limit", label: t("载荷上限"), value: <DispatchLoad value={resource.limits} />, wide: true },
          { key: "handling", label: t("装卸能力"), value: resource.handling.join(" · ") || "—" },
          { key: "position", label: t("位置依据"), value: [resource.position.locationId, at(resource.position.observedAt), resource.position.evidenceRef].join(" · "), wide: true }
        ]),
        { key: "record", label: t("登记时间"), value: at(version.recordedAt) + " · " + version.recordedBy, wide: true },
        { key: "reason", label: t("办理原因"), value: version.reason }, { key: "operation", label: t("原操作号"), value: version.operationId }
      ]} />
      {current && <Space wrap>
        {schedule && work.routes && <Button onClick={() => { work.check(); schedule(resource.id); }}>{t("查看占用日程")}</Button>}
        {edit && <Button onClick={() => edit(version)}>{t("修订核定资料")}</Button>}
        {choose && <Button type="primary" disabled={!resource.enabled} onClick={() => choose(version)}>{t("选用本修订")}</Button>}
      </Space>}
    </>}</QueryState>
  </RecordDetailStack>;
  return <ListSection title={t(resourceLabels[kind])} extra={<>{toggle}{edit && <Button type="primary" onClick={() => edit()}>{t("新增核定")}</Button>}</>}>
    <QueryState {...list}>{list.value && <>
      <Table dataSource={list.value.rows} rowKey="id" pagination={false} scroll={{ x: "max-content" }}
        compactRow={compact ? row => <RecordFacts items={[
          { key: "resource", label: t(resourceLabels[kind]), value: row.name + " · " + row.id, wide: true },
          { key: "revision", label: t("修订"), value: row.revision }, { key: "active", label: t("状态"), value: t(row.enabled ? "启用" : "停用") },
          { key: "at", label: t("登记时间"), value: at(row.recordedAt) }, { key: "open", label: t("操作"), value: open(row) }
        ]} /> : undefined} columns={[
          { title: t(resourceLabels[kind]), render: (_, row) => <DataTableText primary={row.name} secondary={row.id} /> },
          { title: t("状态"), render: (_, row) => t(row.enabled ? "启用" : "停用") }, { title: t("修订"), dataIndex: "revision" },
          { title: t("登记时间"), render: (_, row) => at(row.recordedAt) }, { title: t("操作"), render: (_, row) => open(row) }
        ]} />
      <Button disabled={!after.length} onClick={() => setAfter(after.slice(0, -1))}>{t("上一页")}</Button>
      <Button disabled={!next} onClick={() => next && setAfter([...after, next])}>{t("下一页")}</Button>
    </>}</QueryState>
  </ListSection>;
}

const text = [{ required: true, whitespace: true }];
export function LoadFields({ name }: { name: string | Array<string | number> }) {
  const { t } = useLocale();
  const prefix = Array.isArray(name) ? name : [name];
  return <>{Object.entries({ pieces: "件数", grams: "重量（克）", cubicCentimeters: "体积（立方厘米）" }).map(([key, label]) =>
    <Form.Item key={key} name={[...prefix, key]} label={t(label)} rules={[{ required: true }]}>
      <InputNumber min={1} max={2147483647} precision={0} />
    </Form.Item>)}</>;
}

export function ResourceEditor(props: DispatchEditorProps & { kind: Kind; version?: DispatchResourceVersion }) {
  const { kind, locationId, version, zone } = props;
  const { t } = useLocale();
  const [form] = Form.useForm<DispatchFields>();
  const original = version?.resource;
  const initial = original ?? { enabled: true, areas: [{}], shifts: [{}], ...(kind === "driver" ? { qualifications: [{}] } : { handling: [] }) };
  const groups = kind === "driver" ? ["areas", "shifts", "qualifications"] : ["areas", "shifts"];
  const payload = () => {
    const { confirmed, reason, ...fields } = form.getFieldsValue(true);
    const position = fields.position as object | undefined;
    return { resource: { ...fields, kind, locationId, ...(kind === "capacity" ? { position: { ...position, locationId } } : {}) } };
  };
  return <DispatchEditor {...props} title={kind === "driver" ? "核定人员" : "核定运力"} form={form} identity={JSON.stringify([kind, locationId, version?.revision, original?.id])}
    initial={initial} action="resource" revision={version?.revision ?? 0} payload={payload}>
    <Alert type="info" title={t("履约地点") + " · " + locationId} description={t(kind === "driver" ? "人员编号须为已获权的当前空间成员编号。" : "请填写核定运力编号及实际位置依据。")} />
    <FormSection title={t(resourceLabels[kind])}>
      <Form.Item name="id" label={t(kind === "driver" ? "成员编号" : "运力编号")} rules={text}><Input maxLength={191} disabled={!!version} /></Form.Item>
      <Form.Item name="name" label={t("名称")} rules={text}><Input maxLength={120} /></Form.Item>
      <Form.Item name="enabled" label={t("启用")} valuePropName="checked"><Switch /></Form.Item>
      <Form.Item name="authorityRef" label={t("核定依据")} rules={text}><Input maxLength={191} /></Form.Item>
      <Form.Item name="categories" label={t("核定货类代码")} rules={[{ required: true }]}><Select mode="tags" /></Form.Item>
    </FormSection>
    {groups.map(group => <Form.List name={group} key={group}>{(fields, actions) => {
      const title = t(group === "areas" ? "服务区域" : group === "shifts" ? "核定班次" : "人员资质");
      return <>{fields.map(({ name, key }) => <FormSection key={key} title={title + " · " + (name + 1)}>
        {group === "areas" ? <>
          <Form.Item name={[name, "province"]} label={t("省份")} rules={text}><Input maxLength={80} /></Form.Item>
          <Form.Item name={[name, "city"]} label={t("城市")} rules={text}><Input maxLength={80} /></Form.Item>
          <Form.Item name={[name, "district"]} label={t("区县")} getValueFromEvent={e => e.target.value || undefined}><Input maxLength={80} /></Form.Item>
          <Form.Item name={[name, "locationId"]} getValueProps={value => ({ checked: value === locationId })}
            getValueFromEvent={e => e.target.checked ? locationId : undefined}><Checkbox>{t("此区域对应本履约据点")}</Checkbox></Form.Item>
        </> : group === "shifts" ? <>
          <DispatchTimeField name={[name, "startAt"]} label="班次开始" zone={zone} original={original?.shifts[name]?.startAt} />
          <DispatchTimeField name={[name, "endAt"]} label="班次结束" zone={zone} original={original?.shifts[name]?.endAt} />
        </> : <>
          <Form.Item name={[name, "code"]} label={t("资质代码")} rules={text}><Input maxLength={120} /></Form.Item>
          <Form.Item name={[name, "reference"]} label={t("资质凭证")} rules={text}><Input maxLength={191} /></Form.Item>
          <DispatchTimeField name={[name, "validFrom"]} label="有效期开始" zone={zone} original={original?.kind === "driver" ? original.qualifications[name]?.validFrom : undefined} />
          <DispatchTimeField name={[name, "validUntil"]} label="有效期结束" zone={zone} original={original?.kind === "driver" ? original.qualifications[name]?.validUntil : undefined} />
        </>}
        {fields.length > 1 && <Button onClick={() => actions.remove(name)}>{t("移除")}</Button>}
      </FormSection>)}<Button onClick={() => actions.add({})}>{t("添加") + " · " + title}</Button></>;
    }}</Form.List>)}
    {kind === "capacity" && <FormSection title={t("载荷上限")}>
      <LoadFields name="limits" />
      <Form.Item name="handling" label={t("装卸能力代码")}><Select mode="tags" /></Form.Item>
      <DispatchTimeField name={["position", "observedAt"]} label="位置采样时间" zone={zone} original={original?.kind === "capacity" ? original.position.observedAt : undefined} />
      <Form.Item name={["position", "evidenceRef"]} label={t("位置依据")} rules={text}><Input maxLength={191} /></Form.Item>
    </FormSection>}
  </DispatchEditor>;
}
