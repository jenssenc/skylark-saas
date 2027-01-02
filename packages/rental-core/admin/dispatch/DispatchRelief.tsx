/** 救援沿原路线安排，原司机责任在实际接管后才改变。试排、安排和实物接管分别留原号。 */
import { useRef, useState } from "react";
import { InputNumber } from "antd";
import { formSnapshotFingerprint } from "@rental-os/platform-admin/forms";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, Button, Checkbox, Drawer, Form, FormSection, Input, ListSection,
  RecordDetailStack, RecordFacts, Select, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { dispatchReliefPlan, dispatchReliefPreview, type DispatchReliefPlan, type DispatchReliefPreview,
  type DispatchResourceVersion, type DispatchRouteDetail } from "@rental-os/rental-core";
import { DispatchEditor, type DispatchEditorProps, type DispatchFields } from "./DispatchEditor";
import { DispatchLoad, DispatchOrder, DispatchTimeField, dispatchManifestPortions, dispatchTime } from "./DispatchFacts";
import { DispatchResources } from "./DispatchResources";
import { resourceLabels } from "./messages";

export function DispatchReliefDetails({ route, plan, preview }: {
  route: DispatchRouteDetail; plan: DispatchReliefPlan; preview: DispatchReliefPreview;
}) {
  const { t, locale } = useLocale(), { compact, toggle } = useCompactList();
  const items = dispatchManifestPortions(route.plan, route.preview, preview.goods);
  const goods = preview.goods.map((row, index) => ({ ...row, original: items?.[index] }));
  const at = (value: string) => dispatchTime(value, preview.timeZone, locale);
  const destination = (from: number) => {
    const index = from === 0 ? 0 : plan.stops.findIndex(row => row.stop === from) + 1;
    const stop = plan.stops[index];
    return stop ? t("第 {n} 站", { n: stop.stop }) : t("回仓");
  };
  return <RecordDetailStack>
    <RecordFacts items={[
      { key: "fromDriver", label: t("接管前人员"), value: preview.fromDriverId },
      { key: "fromCapacity", label: t("接管前运力"), value: preview.fromCapacityId },
      { key: "driver", label: t("接管人员"), value: plan.driverId + " · " + t("修订") + " " + plan.driverRevision },
      { key: "capacity", label: t("接管运力"), value: plan.capacityId + " · " + t("修订") + " " + plan.capacityRevision },
      { key: "mode", label: t("接管后安排"), value: t(plan.mode === "return" ? "回原仓核验" : "沿原剩余站点继续") },
      { key: "position", label: t("原故障位置依据"), value: plan.positionReference, wide: true },
      { key: "starts", label: t("计划接管"), value: at(plan.startsAt) },
      { key: "ends", label: t("接管后预计卸货结束"), value: at(preview.endsAt) },
      { key: "peak", label: t("各项峰值载荷"), value: <DispatchLoad value={preview.peak} />, wide: true },
      { key: "incident", label: t("原故障修订"), value: preview.incidentRevision },
      { key: "revision", label: t("原路线修订"), value: preview.sourceRevision },
      { key: "basis", label: t("人工行驶缓冲依据"), value: plan.manualTravelBasis, wide: true },
      { key: "minutes", label: t("接管装卸 / 返程 / 卸货（分钟）"), value: [plan.handlingMinutes, plan.returnMinutes, plan.unloadingMinutes].join(" / ") }
    ]} />
    <ListSection title={t("接管物品与数量")} extra={toggle}>
      {!items && <Alert type="warning" title={t("接管物品与原冻结清单无法核对，请重新读取任务。")} />}
      <Table dataSource={goods} rowKey={(row, index) => JSON.stringify([row.allocationId, index])} pagination={false} scroll={{ x: "max-content" }}
        compactRow={compact ? row => <RecordFacts items={[
          { key: "id", label: t("原分配编号"), value: row.allocationId, wide: true },
          { key: "order", label: t("原订单"), value: row.original ? <DispatchOrder id={row.original.orderId} /> : t("待核实"), wide: true },
          { key: "line", label: t("原订单行"), value: row.original?.orderLineId ?? t("待核实"), wide: true },
          { key: "model", label: t("型号编号"), value: row.original?.itemGroupId ?? t("待核实") },
          { key: "asset", label: t("单件资产"), value: row.original ? row.original.assetId ?? "—" : t("待核实") },
          { key: "quantity", label: t("数量"), value: row.quantity },
          { key: "planned", label: t("本趟原计划数量"), value: row.original?.plannedQuantity ?? t("待核实") }
        ]} /> : undefined} columns={[
          { title: t("原分配编号"), dataIndex: "allocationId" },
          { title: t("原订单"), render: (_, row) => row.original ? <DispatchOrder id={row.original.orderId} /> : t("待核实") },
          { title: t("原订单行"), render: (_, row) => row.original?.orderLineId ?? t("待核实") },
          { title: t("型号编号"), render: (_, row) => row.original?.itemGroupId ?? t("待核实") },
          { title: t("单件资产"), render: (_, row) => row.original ? row.original.assetId ?? "—" : t("待核实") },
          { title: t("数量"), dataIndex: "quantity" },
          { title: t("本趟原计划数量"), render: (_, row) => row.original?.plannedQuantity ?? t("待核实") }
        ]} />
      {!preview.goods.length && <p>{t("原救援安排清单无随车物品")}</p>}
    </ListSection>
    <ListSection title={t("接管后站序")}>
      <Table dataSource={plan.stops} rowKey="stop" pagination={false} scroll={{ x: "max-content" }}
        compactRow={compact ? row => <RecordFacts items={[
          { key: "stop", label: t("站序"), value: row.stop },
          { key: "order", label: t("原订单"), value: route.plan.stops[row.stop - 1]
            ? <DispatchOrder id={route.plan.stops[row.stop - 1].source.orderId} /> : t("待核实") },
          { key: "at", label: t("到站安排"), value: at(row.arrivalAt) },
          { key: "duration", label: t("行驶 / 装卸（分钟）"), value: row.travelMinutes + " / " + row.handlingMinutes }
        ]} /> : undefined} columns={[
          { title: t("站序"), dataIndex: "stop" },
          { title: t("原订单"), render: (_, row) => route.plan.stops[row.stop - 1]
            ? <DispatchOrder id={route.plan.stops[row.stop - 1].source.orderId} /> : t("待核实") },
          { title: t("到站安排"), render: (_, row) => at(row.arrivalAt) },
          { title: t("行驶 / 装卸（分钟）"), render: (_, row) => row.travelMinutes + " / " + row.handlingMinutes }
        ]} />
    </ListSection>
    <ListSection title={t("救援分段占用")}>
      <Table dataSource={preview.legs} rowKey="fromStop" pagination={false} scroll={{ x: "max-content" }}
        compactRow={compact ? row => <RecordFacts items={[
          { key: "to", label: t("前往"), value: destination(row.fromStop) },
          { key: "departure", label: t("计划出发"), value: at(row.departAt) },
          { key: "arrival", label: t("最早到达"), value: at(row.earliestArrivalAt) },
          { key: "load", label: t("途中载荷"), value: <DispatchLoad value={row.load} />, wide: true }
        ]} /> : undefined} columns={[
          { title: t("前往"), render: (_, row) => destination(row.fromStop) },
          { title: t("计划出发"), render: (_, row) => at(row.departAt) },
          { title: t("最早到达"), render: (_, row) => at(row.earliestArrivalAt) },
          { title: t("途中载荷"), render: (_, row) => <DispatchLoad value={row.load} /> }
        ]} />
    </ListSection>
  </RecordDetailStack>;
}

export function DispatchReliefPlanner({ route, ...props }: DispatchEditorProps & { route: DispatchRouteDetail }) {
  const { t } = useLocale(), { work, locationId } = props;
  const zone = route.preview.timeZone;
  const [form] = Form.useForm<DispatchFields>();
  const [picker, setPicker] = useState<"driver" | "capacity">();
  const [reading, setReading] = useState(false);
  const [verified, setVerified] = useState<{ plan: DispatchReliefPlan; preview: DispatchReliefPreview }>();
  const generation = useRef(0);
  const mustReturn = route.execution?.plan.mode === "return" || !!route.returnLoad;
  const remaining = route.plan.stops.slice(route.stop - 1).map((row, index) => ({
    stop: route.stop + index, arrivalAt: row.arrivalAt, travelMinutes: row.travelMinutes, handlingMinutes: row.handlingMinutes
  }));
  const invalidate = (keepManualCheck = false) => {
    generation.current++;
    setVerified(undefined);
    form.setFieldValue("confirmed", false);
    if (!keepManualCheck) form.setFieldValue("manualTravelConfirmed", false);
  };
  const readPlan = () => {
    const { reason, occurredAt, confirmed, ...fields } = form.getFieldsValue(true);
    const result = dispatchReliefPlan.safeParse(fields);
    if (!result.success || route.incident?.positionReference && result.data.positionReference !== route.incident.positionReference
      || mustReturn && result.data.mode !== "return") throw new Error(t("请核对救援人员、运力、位置与剩余站点"));
    return result.data;
  };
  const preview = async () => {
    work.check();
    invalidate(true);
    const version = generation.current;
    setReading(true);
    try {
      const plan = readPlan();
      const answer = await work.protect(() => work.api.reliefPreview({ routeId: route.routeId, expectedRevision: route.revision, plan }));
      const parsed = dispatchReliefPreview.safeParse(answer);
      if (!parsed.success || version !== generation.current || formSnapshotFingerprint(readPlan()) !== formSnapshotFingerprint(plan)
        || parsed.data.sourceRevision !== route.revision || parsed.data.timeZone !== zone || parsed.data.startsAt !== plan.startsAt
        || !dispatchManifestPortions(route.plan, route.preview, parsed.data.goods))
        throw new Error(t("救援依据已变化，请重新试排"));
      setVerified({ plan, preview: parsed.data });
    } finally { setReading(false); }
  };
  const payload = () => {
    if (!verified || formSnapshotFingerprint(readPlan()) !== formSnapshotFingerprint(verified.plan))
      throw new Error(t("救援依据已变化，请重新试排"));
    return { routeId: route.routeId, occurredAt: form.getFieldValue("occurredAt"), plan: verified.plan, planHash: verified.preview.planHash };
  };
  const choose = (value: DispatchResourceVersion) => {
    work.check();
    if (value.resource.kind !== picker || !value.resource.enabled || value.resource.locationId !== locationId) return;
    invalidate();
    form.setFieldsValue({ [picker + "Id"]: value.resource.id, [picker + "Revision"]: value.revision });
    setPicker(undefined);
  };
  return <DispatchEditor {...props} zone={zone} title="安排故障接力" action="relief_assign" form={form}
    identity={route.routeId + "/" + route.revision} revision={route.revision} reading={reading} canSave={!!verified}
    initial={{ positionReference: route.incident?.positionReference, ...(mustReturn ? { mode: "return", stops: [] } : { stops: remaining }) }}
    payload={payload} onRejected={invalidate} onChange={fields => {
      const changed = Object.keys(fields).filter(key => key !== "reason" && key !== "confirmed" && key !== "occurredAt");
      if (changed.length) invalidate(changed.length === 1 && changed[0] === "manualTravelConfirmed");
      if ("mode" in fields) form.setFieldValue("stops", fields.mode === "return" ? [] : remaining);
    }}>
    <Alert type="info" title={t("救援安排须由接收人核对实物后确认接管，当前保管责任继续沿原件。")}/>
    {!route.incident?.positionReference && <Alert type="warning" title={t("本修订未带原故障位置，请查阅原安排或故障修订并填写原依据。")}/>}
    <Form.Item name="positionReference" label={t("原故障位置依据")} rules={[{ required: true, whitespace: true }]}>
      <Input disabled={!!route.incident?.positionReference} maxLength={191} />
    </Form.Item>
    {(["driver", "capacity"] as const).map(kind => <FormSection key={kind} title={t(resourceLabels[kind])}>
      {work.resources && <Button onClick={() => setPicker(kind)}>{t("选择")}</Button>}
      <Form.Item name={kind + "Id"} label={t(kind === "driver" ? "成员编号" : "运力编号")}
        rules={[{ required: true, whitespace: true }]}><Input maxLength={191} /></Form.Item>
      <Form.Item name={kind + "Revision"} label={t("核定修订")} rules={[{ required: true }]}><InputNumber min={1} precision={0} /></Form.Item>
    </FormSection>)}
    {picker && <Drawer open title={t(resourceLabels[picker])} size={580} onClose={() => setPicker(undefined)}>
      <DispatchResources work={work} kind={picker} locationId={locationId} zone={zone} choose={choose} />
    </Drawer>}
    <DispatchTimeField name="startsAt" label="计划接管" zone={zone} />
    <Form.Item name="mode" label={t("接管后安排")} rules={[{ required: true }]}><Select disabled={mustReturn} options={[
      { value: "continue", label: t("沿原剩余站点继续") }, { value: "return", label: t("回原仓核验") }
    ]} /></Form.Item>
    <Form.List name="stops">{rows => <>{rows.map(row => <FormSection key={row.key}
      title={t("第 {n} 站", { n: form.getFieldValue(["stops", row.name, "stop"]) })}>
      <Form.Item name={[row.name, "stop"]} hidden><InputNumber /></Form.Item>
      <DispatchTimeField name={[row.name, "arrivalAt"]} label="到站安排" zone={zone} />
      {(["travelMinutes", "handlingMinutes"] as const).map(key => <Form.Item key={key} name={[row.name, key]}
        label={t(key === "travelMinutes" ? "本站行驶（分钟）" : "现场装卸（分钟）")} rules={[{ required: true }]}>
        <InputNumber min={1} max={2147483647} precision={0} />
      </Form.Item>)}
    </FormSection>)}</>}</Form.List>
    {(["handlingMinutes", "returnMinutes", "unloadingMinutes"] as const).map((key, index) => <Form.Item key={key} name={key}
      label={t(["接管装卸（分钟）", "返程行驶（分钟）", "回仓卸货（分钟）"][index])} rules={[{ required: true }]}>
      <InputNumber min={1} max={2147483647} precision={0} />
    </Form.Item>)}
    <Form.Item name="manualTravelBasis" label={t("人工行驶缓冲依据")} rules={[{ required: true, whitespace: true }]}><Input.TextArea maxLength={500} /></Form.Item>
    <Form.Item name="manualTravelConfirmed" valuePropName="checked"><Checkbox>{t("已人工核对救援行驶缓冲与原预约窗")}</Checkbox></Form.Item>
    <ActionButton label={t("试排救援安排")} disabled={reading || work.busy || !!work.pending || work.blocked} onAction={preview} />
    {verified && <DispatchReliefDetails route={route} plan={verified.plan} preview={verified.preview} />}
    <DispatchTimeField name="occurredAt" label="发生时间" zone={zone} />
  </DispatchEditor>;
}

export function DispatchReliefCancellation({ route, ...props }: DispatchEditorProps & { route: DispatchRouteDetail }) {
  const { t } = useLocale(), [form] = Form.useForm<DispatchFields>();
  return <DispatchEditor {...props} title="取消接力安排" form={form} identity={route.routeId + "/" + route.revision}
    revision={route.revision} action="relief_cancel" payload={() => ({ routeId: route.routeId,
      occurredAt: form.getFieldValue("occurredAt"), offerOperationId: route.relief?.operationId })}>
    <Alert type="warning" title={t("取消本次待接管安排后，实物与保管责任继续沿原路线核对。")}/>
    <RecordFacts items={[
      { key: "id", label: t("路线编号"), value: route.routeId },
      { key: "revision", label: t("原路线修订"), value: route.revision },
      { key: "operation", label: t("原救援安排号"), value: route.relief?.operationId ?? t("待核实"), wide: true }
    ]}/>
    <DispatchTimeField name="occurredAt" label="发生时间" zone={route.preview.timeZone} />
  </DispatchEditor>;
}
