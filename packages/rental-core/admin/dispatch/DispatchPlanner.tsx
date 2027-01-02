/** 试排绑定原分配、服务发生项、人车修订及站序。服务端核算分段载荷和占用，任何编辑均须重新试排。 */
import { useRef, useState } from "react";
import { InputNumber } from "antd";
import { formSnapshotFingerprint } from "@rental-os/platform-admin/forms";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, Button, Checkbox, Drawer, Form, FormSection, Input, RecordDetailStack, Select } from "@rental-os/platform-admin/ui";
import { dispatchPlan, type DispatchPlan, type DispatchPreview, type DispatchResourceVersion, type DispatchRouteDetail } from "@rental-os/rental-core";
import { DispatchEditor, type DispatchEditorProps, type DispatchFields } from "./DispatchEditor";
import { DispatchGoods, DispatchJourney, DispatchTimeField, dispatchTime, matchesManifest } from "./DispatchFacts";
import { DispatchResources, LoadFields } from "./DispatchResources";
import { DispatchSources, type LocalSource } from "./DispatchSources";
import { directionLabels, resourceLabels } from "./messages";

type Stop = DispatchPlan["stops"][number];
const required = [{ required: true }];
const text = [{ required: true, whitespace: true }];
function stopOf(origin: LocalSource) {
  return { source: origin.source, sourceHash: origin.sourceHash, requiredHandling: [],
    arrivalAt: origin.source.occurrenceId ? origin.windowStart : origin.windowEnd,
    goods: origin.items.map(({ allocationId, quantity }) => ({ allocationId, quantity })) };
}
function Minutes({ name, label }: { name: string | Array<string | number>; label: string }) {
  const { t } = useLocale();
  return <Form.Item name={name} label={t(label)} rules={required}><InputNumber min={1} precision={0} max={2147483647} /></Form.Item>;
}

export function DispatchPlanner(props: DispatchEditorProps & ({ initial: LocalSource; route?: undefined } | { route: DispatchRouteDetail; initial?: undefined })) {
  const { t, locale } = useLocale();
  const { zone, work, locationId, route } = props;
  const [form] = Form.useForm<DispatchFields>();
  const [routeId] = useState(() => route?.routeId ?? crypto.randomUUID());
  const expectedRevision = route?.revision ?? 0;
  const [origins, setOrigins] = useState<LocalSource[]>(props.initial ? [props.initial] : []);
  const [picker, setPicker] = useState<"driver" | "capacity" | "stop">();
  const [reading, setReading] = useState(false);
  const [verified, setVerified] = useState<{ plan: DispatchPlan; preview: DispatchPreview }>();
  const changed = useRef(0);
  const priorManifest = route && matchesManifest(route.plan, route.preview) ? route.preview.manifest : undefined;
  const initial = route ? { ...route.plan, manualTravelConfirmed: false } : { stops: [stopOf(props.initial)] };
  const invalidate = (keepManualCheck = false) => {
    changed.current++;
    setVerified(undefined);
    form.setFieldValue("confirmed", false);
    if (!keepManualCheck) form.setFieldValue("manualTravelConfirmed", false);
  };
  const readPlan = () => {
    const { reason, confirmed, ...values } = form.getFieldsValue(true);
    const stops = (values.stops as Stop[]).map(stop => ({ ...stop,
      goods: stop.goods.filter(row => row.quantity !== 0) }));
    const value = dispatchPlan.safeParse({ ...values, routeId, locationId, stops });
    if (!value.success) throw new Error(t("请核对人员运力、站点、行驶缓冲和各站实物数量"));
    return value.data;
  };
  const preview = async () => {
    work.check();
    const version = ++changed.current;
    setReading(true);
    setVerified(undefined);
    form.setFieldValue("confirmed", false);
    try {
      await form.validateFields(["driverId", "driverRevision", "capacityId", "capacityRevision", "loadingMinutes", "startsAt", "returnMinutes",
        "unloadingMinutes", "stops", "manualTravelBasis", "manualTravelConfirmed"], { recursive: true });
      const plan = readPlan();
      const result = await work.protect(() => work.api.preview({ plan, expectedRevision }));
      if (changed.current !== version || formSnapshotFingerprint(readPlan()) !== formSnapshotFingerprint(plan)
        || result.startsAt !== plan.startsAt || result.timeZone !== zone || !/^[a-f0-9]{64}$/u.test(result.planHash)
        || result.legs.length !== plan.stops.length + 1 || !matchesManifest(plan, result))
        throw new Error(t("排程依据已变化，请重新试排"));
      setVerified({ plan, preview: result });
    } finally { setReading(false); }
  };
  const payload = () => {
    if (!verified || formSnapshotFingerprint(readPlan()) !== formSnapshotFingerprint(verified.plan)) throw new Error(t("排程依据已变化，请重新试排"));
    return { plan: verified.plan, planHash: verified.preview.planHash };
  };
  const choose = (version: DispatchResourceVersion) => {
    work.check();
    const { resource } = version;
    if (resource.kind !== picker || !resource.enabled || resource.locationId !== locationId) return;
    invalidate();
    form.setFieldValue(resource.kind + "Id", resource.id);
    form.setFieldValue(resource.kind + "Revision", version.revision);
    setPicker(undefined);
  };
  return <DispatchEditor {...props} initial={initial} title={route ? "确认改派" : "确认派单"} action="assign" form={form}
    identity={JSON.stringify([routeId, expectedRevision])} revision={expectedRevision} payload={payload} canSave={!!verified} reading={reading}
    onRejected={invalidate} onChange={keys => {
      const planKeys = Object.keys(keys).filter(key => key !== "reason" && key !== "confirmed");
      if (planKeys.length) invalidate(planKeys.length === 1 && planKeys[0] === "manualTravelConfirmed");
    }}>
    <FormSection title={t("路线与班次")} description={[locationId, routeId, t("修订") + " " + expectedRevision].join(" · ")}>
      {(["driver", "capacity"] as const).map(kind => <RecordDetailStack key={kind}>
        {work.resources && <Button onClick={() => setPicker(kind)}>{t("选择") + " · " + t(resourceLabels[kind])}</Button>}
        <Form.Item name={kind + "Id"} label={t(kind === "driver" ? "成员编号" : "运力编号")} rules={text}><Input maxLength={191} /></Form.Item>
        <Form.Item name={kind + "Revision"} label={t("核定修订")} rules={required}><InputNumber min={1} precision={0} /></Form.Item>
      </RecordDetailStack>)}
      <DispatchTimeField name="startsAt" label="计划装车" zone={zone} original={route?.plan.startsAt} />
      <Minutes name="loadingMinutes" label="装车（分钟）" />
      <Minutes name="returnMinutes" label="返程行驶（分钟）" />
      <Minutes name="unloadingMinutes" label="回仓卸货（分钟）" />
    </FormSection>
    {(picker === "driver" || picker === "capacity") && <Drawer open size={580} title={t(resourceLabels[picker])} onClose={() => setPicker(undefined)}>
      <DispatchResources work={work} kind={picker} locationId={locationId} zone={zone} choose={choose} />
    </Drawer>}
    <Form.List name="stops">{(fields, actions) => {
      const stops = form.getFieldValue("stops") as Stop[];
      return <>{fields.map(({ key, name: index }) => {
        const stop = stops[index];
        const { source } = stop;
        const original = origins.find(item => item.sourceHash === stop.sourceHash);
        const position = route?.plan.stops.findIndex(item => item.sourceHash === stop.sourceHash) ?? -1;
        const prior = priorManifest?.[position];
        const from = original?.windowStart ?? prior?.windowStart, until = original?.windowEnd ?? prior?.windowEnd;
        const items = original?.items ?? prior?.items;
        const at = (value?: string | null) => dispatchTime(value, zone, locale);
        return <FormSection key={key} title={t("第 {n} 站", { n: index + 1 }) + " · " + t(directionLabels[source.direction])}
          description={[source.orderId, source.occurrenceId ?? t("原单约定"), at(from) + " — " + at(until)].join(" · ")}>
          <div><Button disabled={!index} onClick={() => actions.move(index, index - 1)}>{t("上移")}</Button>
            <Button disabled={index === fields.length - 1} onClick={() => actions.move(index, index + 1)}>{t("下移")}</Button>
            <Button onClick={() => actions.remove(index)}>{t("移除")}</Button></div>
          {items ? <DispatchGoods items={items} /> : <Alert type="warning" title={t("本版缺少可核对的装载清单，请核对原派单。")}/>}
          {source.direction === "collection" && <>
            <p>{t("按原分配填写本批回收量，0 表示本趟不回收该行。")}</p>
            {stop.goods.map((item, part) => {
              const row = items?.find(value => value.allocationId === item.allocationId);
              return <Form.Item key={item.allocationId} name={[index, "goods", part, "quantity"]} label={item.allocationId} rules={required}>
                <InputNumber precision={0} min={0} max={row && "sourceQuantity" in row ? Number(row.sourceQuantity) : row?.quantity} />
              </Form.Item>;
            })}
          </>}
          <DispatchTimeField name={[index, "arrivalAt"]} zone={zone} label="到站安排" original={route?.plan.stops[position]?.arrivalAt ?? original?.windowStart ?? undefined}
            fixed={source.occurrenceId === null} />
          <Minutes name={[index, "travelMinutes"]} label="本站行驶（分钟）" />
          <Minutes name={[index, "handlingMinutes"]} label="现场装卸（分钟）" />
          <LoadFields name={[index, "load"]} />
          <Form.Item name={[index, "loadReference"]} label={t("载荷依据")} rules={text}><Input maxLength={191} /></Form.Item>
          <Form.Item name={[index, "siteConditions"]} label={t("现场条件")} rules={text}><Input maxLength={500} /></Form.Item>
          <Form.Item name={[index, "requiredQualifications"]} label={t("所需资质代码")} rules={required}><Select mode="tags" /></Form.Item>
          <Form.Item name={[index, "requiredHandling"]} label={t("装卸要求代码")}><Select mode="tags" /></Form.Item>
        </FormSection>;
      })}
      <Button disabled={fields.length >= 100 || reading || work.busy} onClick={() => setPicker("stop")}>{t("添加站点")}</Button>
      {picker === "stop" && <Drawer open size={740} title={t("添加站点")} onClose={() => setPicker(undefined)}>
        <DispatchSources work={work} locationId={locationId} zone={zone} localOnly editing={route}
          exclude={stops.map(item => item.source.orderId)} choose={origin => {
          if (stops.some(item => item.source.orderId === origin.source.orderId)) return;
          setOrigins(previous => [...previous, origin]);
          actions.add(stopOf(origin));
          setPicker(undefined);
        }} />
      </Drawer>}</>;
    }}</Form.List>
    <Form.Item name="manualTravelBasis" label={t("人工行驶缓冲依据")} rules={text}><Input maxLength={500} /></Form.Item>
    <Form.Item name="manualTravelConfirmed" valuePropName="checked" rules={[{ validator: async (_, value) => {
      if (value !== true) throw new Error(t("请核实行驶及装卸缓冲"));
    } }]}><Checkbox>{t("已按站序核实行驶及装卸缓冲")}</Checkbox></Form.Item>
    <ActionButton label={t("试排并核对冲突")} disabled={!!work.pending || work.busy} pending={reading} onAction={preview} />
    {verified && <DispatchJourney plan={verified.plan} preview={verified.preview} />}
  </DispatchEditor>;
}
