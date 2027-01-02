import { useState } from "react";
import { Space } from "antd";
import { QueryState } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, Button, Checkbox, DataTableText, Drawer, Form, Input, ListFilterBar, ListFilterItem, ListSection,
  RecordDetailStack, RecordFacts, Select, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { DISPATCH_STATES, dispatchList, dispatchRouteResources, type DispatchRouteDetail } from "@rental-os/rental-core";
import { useRentalOrderContext } from "../orders/page-context";
import { DispatchEditor, type DispatchEditorProps, type DispatchFields } from "./DispatchEditor";
import { DispatchJourney, DispatchOrder, DispatchTimeField, dispatchManifestPortions, dispatchTime } from "./DispatchFacts";
import { DispatchResources } from "./DispatchResources";
import { DispatchRoutingRecord } from "./DispatchExternalRecords";
import { DispatchCosts } from "./DispatchCosts";
import { DispatchReliefDetails } from "./DispatchRelief";
import { DispatchFollowUp } from "./DispatchFollowUp";
import { useDispatchFollowUpText } from "./follow-up-messages";
import { actionLabels, incidentLabels, resourceLabels, stateLabels } from "./messages";
import { type DispatchWork, useDispatchRead } from "./useDispatch";

type RouteProps = { work: DispatchWork; locationId: string; zone: string; open(id: string, revision?: number): void };
export type RouteEdit = { action: "assign" | "cancel" | "receive_return" | "relief_assign" | "relief_cancel"; route: DispatchRouteDetail };
export function DispatchRoutes({ work, locationId, zone, open, params, change }: RouteProps & {
  params: URLSearchParams; change(values: Record<string, string | undefined>): void;
}) {
  const { t, locale } = useLocale(), { compact, toggle } = useCompactList();
  const orderId = params.get("orderId") ?? "", driverId = params.get("driverId") ?? "", capacityId = params.get("capacityId") ?? "";
  const [filters, setFilters] = useState({ orderId, driverId, capacityId });
  const state = params.get("state") ?? undefined;
  const input = dispatchList.safeParse({ locationId, orderId: orderId || undefined, driverId: driverId || undefined,
    capacityId: capacityId || undefined, state: state === "active" ? undefined : state, activeOnly: state === "active", after: params.get("after") ?? undefined });
  const query = useDispatchRead(work, ["routes", input.data], input.success, () => work.api.routes(input.data!));
  const at = (value: string) => dispatchTime(value, zone, locale);
  const read = () => change({ ...filters, after: undefined });
  const data = query.value;
  const labels = { orderId: "订单编号", driverId: "成员编号", capacityId: "运力编号" };
  return <RecordDetailStack>
    <ListFilterBar>
      <ListFilterItem label={t("路线状态")}><Select aria-label={t("路线状态")} value={state} allowClear placeholder={t("全部状态")}
        options={[{ value: "active", label: t("有效占用") }, ...DISPATCH_STATES.map(value => ({ value, label: t(stateLabels[value]) }))]}
        onChange={state => change({ state, after: undefined })} /></ListFilterItem>
      {(Object.keys(labels) as Array<keyof typeof labels>).map(key => <ListFilterItem label={t(labels[key])} key={key} width="search">
        <Input aria-label={t(labels[key])} value={filters[key]} allowClear maxLength={191} onPressEnter={read}
          onChange={e => setFilters({ ...filters, [key]: e.target.value.trim() })} />
      </ListFilterItem>)}
      <Button onClick={read}>{t("查询")}</Button><Button onClick={() => {
        setFilters({ orderId: "", capacityId: "", driverId: "" });
        change({ orderId: undefined, driverId: undefined, capacityId: undefined, state: undefined, after: undefined });
      }}>{t("清除筛选")}</Button>
    </ListFilterBar>
    {!input.success ? <Alert type="warning" title={t("请核对路线筛选条件")} /> : <ListSection title={t("任务与日程")} extra={toggle}>
      <QueryState {...query}>{data && <>
        <Table dataSource={data.rows} rowKey="routeId" pagination={false} scroll={{ x: "max-content" }}
          compactRow={compact ? row => <RecordFacts items={[
            { key: "route", label: t("路线编号"), value: row.routeId, wide: true },
            { key: "status", label: t("路线状态"), value: t(stateLabels[row.state]) },
            { key: "version", label: t("修订"), value: row.revision },
            { key: "window", label: t("预计装车至卸货结束"), value: at(row.plannedStartAt) + " — " + at(row.plannedEndAt), wide: true },
            { key: "driver", label: t("配送人员"), value: row.driverId }, { key: "capacity", label: t("核定运力"), value: row.capacityId },
            ...(row.offeredDriverId ? [{ key: "offer", label: t("待接管人员"), value: row.offeredDriverId }] : []),
            ...(row.responsibilityStartAt ? [{ key: "start", label: t("当前责任开始"), value: at(row.responsibilityStartAt) }] : []),
            { key: "detail", label: t("操作"), value: <Button onClick={() => open(row.routeId)}>{t("查看详情")}</Button> }
          ]} /> : undefined} columns={[
            { title: t("路线编号"), render: (_, row) => <DataTableText primary={row.routeId} secondary={t("修订") + " " + row.revision} /> },
            { title: t("路线状态"), render: (_, row) => t(stateLabels[row.state]) },
            { title: t("预计装车至卸货结束"), render: (_, row) => <DataTableText primary={at(row.plannedStartAt)} secondary={at(row.plannedEndAt)} /> },
            { title: t("配送人员"), render: (_, row) => <DataTableText primary={row.driverId + " · " + t("修订") + " " + row.driverRevision}
              secondary={row.offeredDriverId ? t("待接管人员") + " " + row.offeredDriverId : row.responsibilityStartAt ? t("当前责任开始") + " " + at(row.responsibilityStartAt) : undefined} /> },
            { title: t("核定运力"), render: (_, row) => row.capacityId + " · " + t("修订") + " " + row.capacityRevision },
            { title: t("操作"), render: (_, row) => <Button onClick={() => open(row.routeId)}>{t("查看详情")}</Button> }
          ]} />
        <Button disabled={!input.data.after} onClick={() => change({ after: undefined })}>{t("首页")}</Button>
        <Button disabled={!data.nextAfter} onClick={() => change({ after: data.nextAfter ?? undefined })}>{t("下一页")}</Button>
      </>}</QueryState>
    </ListSection>}
  </RecordDetailStack>;
}

function RouteIncident({ title, incident, route, open, work }: {
  title: string; incident: NonNullable<DispatchRouteDetail["incident"]>; route: DispatchRouteDetail;
  open(id: string, revision?: number): void; work: DispatchWork;
}) {
  const { t } = useLocale();
  const { t: followUpText } = useDispatchFollowUpText();
  const [followUp, setFollowUp] = useState(false);
  // 原异常沿同一排程修订回读，物品归属只核对该修订的冻结清单。
  const affected = dispatchManifestPortions(route.plan, route.preview, incident.affected);
  const revision = incident.revision;
  const canOpen = revision !== undefined && Number.isSafeInteger(revision) && revision > 0 && revision <= route.revision;
  return <ListSection title={t(title)}><RecordFacts items={[
    { key: "kind", label: t("异常类型"), value: t(incidentLabels[incident.kind]) },
    { key: "revision", label: t("异常原件修订"), value: canOpen
      ? <Button type="link" onClick={() => open(route.routeId, revision)}>{revision}</Button> : t("待核实") },
    { key: "reference", label: t("异常凭证"), value: incident.reference },
    { key: "custody", label: t("实物保管情况"), value: incident.custody },
    { key: "attempt", label: t("联系尝试"), value: incident.contactAttempt ?? "—" },
    { key: "position", label: t("位置依据"), value: incident.positionReference ?? "—" },
    ...(incident.stockSourceDocumentNo ? [{ key: "stock", label: t("库存来源单号"), value: incident.stockSourceDocumentNo }] : []),
    ...(incident.affected ?? []).flatMap((row, index) => {
      const original = affected?.[index];
      const key = row.allocationId + "/" + index;
      return [
        { key, label: t("异常分配与数量"), value: row.allocationId + " × " + row.quantity },
        { key: key + "/order", label: t("对应原订单"), value: original
          ? <DispatchOrder id={original.orderId} /> : t("原订单归属待核") }
      ];
    })
  ]} />{!!incident.affected?.length && <p>{t("按本次冻结清单定位原订单，检查、案件与费用仍沿原单办理。")}</p>}
    {canOpen && <Button onClick={() => { work.check(); setFollowUp(true); }}>{followUpText("核对原异常后续")}</Button>}
    {followUp && <DispatchFollowUp key={JSON.stringify([work.scope, route.routeId, route.revision, revision])}
      work={work} route={route} incident={incident} close={() => setFollowUp(false)} />}
  </ListSection>;
}

export function DispatchRouteDetails({ work, locationId, id, revision, open, edit }: RouteProps & {
  id: string; revision?: number; edit?(input: RouteEdit): void;
}) {
  const { session } = useRentalOrderContext();
  const { t, locale } = useLocale();
  const [resource, selectResource] = useState<"driver" | "capacity">();
  const query = useDispatchRead(work, ["route", id, locationId, revision], work.routes, async () => {
    const value = await work.api.route({ routeId: id, revision });
    if (value.routeId !== id || value.plan.routeId !== id || value.plan.locationId !== locationId
      || revision !== undefined && value.revision !== revision) throw new Error(t("调度范围已变化，请重新读取"));
    return value;
  });
  const route = query.value;
  if (!route) return <QueryState {...query}>{null}</QueryState>;
  const { plan, preview, incident, returnIncident, returnLoad } = route;
  const sameIncident = incident?.revision !== undefined && Number.isSafeInteger(incident.revision) && incident.revision > 0
    && incident.revision === returnIncident?.revision;
  const resources = dispatchRouteResources(route);
  const returningGoods = returnLoad?.goods ?? (route.execution?.plan.mode === "return" ? route.execution.preview.goods : undefined);
  const returningItems = dispatchManifestPortions(plan, preview, returningGoods);
  const at = (date: string) => dispatchTime(date, preview.timeZone, locale);
  const mutable = !revision && edit && work.manage && !!route.reason;
  const assignable = mutable && ["assigned", "accepted", "declined"].includes(route.state);
  const receive = mutable && route.state === "returning" && returningGoods
    && session.user?.id !== resources.driverId && work.allowed("receive_return") && returningItems !== null;
  const rescue = mutable && route.state === "incident" && !route.relief && work.allowed("relief_assign")
    && (incident && ["driver", "vehicle"].includes(incident.kind) && !!incident.positionReference
      || route.action === "relief_cancel" || route.action === "relief_decline");
  return <RecordDetailStack>
    <ListSection title={t("路线详情")} extra={<Space wrap>
      {work.resources && <><Button onClick={() => selectResource("driver")}>{t("人员核定原件")}</Button>
        <Button onClick={() => selectResource("capacity")}>{t("运力核定原件")}</Button></>}
      {route.revision > 1 && <Button onClick={() => open(id, route.revision - 1)}>{t("上一修订")}</Button>}
      {revision && <Button onClick={() => open(id)}>{t("最新修订")}</Button>}
      {assignable && <><Button onClick={() => edit({ action: "assign", route })}>{t("重新排程")}</Button>
        <Button onClick={() => edit({ action: "cancel", route })}>{t("取消派单")}</Button></>}
      {receive && <Button type="primary" onClick={() => edit({ action: "receive_return", route })}>{t("独立清点接收")}</Button>}
      {rescue && <Button type="primary" onClick={() => edit({ action: "relief_assign", route })}>{t("安排故障接力")}</Button>}
      {mutable && route.relief && work.allowed("relief_cancel") && <Button onClick={() => edit({ action: "relief_cancel", route })}>{t("取消接力安排")}</Button>}
    </Space>}>
      {revision && <Alert type="info" title={t("历史修订仅供核对")} />}
      <RecordFacts items={[
        { key: "route", label: t("路线编号"), value: id, wide: true },
        { key: "revision", label: t("修订 / 排程修订"), value: route.revision + " / " + route.planRevision },
        { key: "state", label: t("路线状态"), value: t(stateLabels[route.state]) },
        { key: "action", label: t("动作"), value: t(actionLabels[route.action]) },
        { key: "driver", label: t("当前保管人"), value: resources.driverId + " · " + t("修订") + " " + resources.driverRevision },
        { key: "capacity", label: t("当前运力"), value: resources.capacityId + " · " + t("修订") + " " + resources.capacityRevision },
        { key: "stop", label: t("当前站序"), value: route.stop <= plan.stops.length ? route.stop + " / " + plan.stops.length : t("已走完站点") },
        { key: "occurred", label: t("发生时间"), value: at(route.occurredAt) },
        { key: "recorded", label: t("登记时间"), value: at(route.recordedAt) },
        ...(route.reason ? [{ key: "reason", label: t("办理原因"), value: route.reason, wide: true }] : []),
        ...route.originReceipts.map((receipt, index) => ({ key: "receipt" + index, label: t("关联原收据"), value: receipt, wide: true }))
      ]} />
    </ListSection>
    {route.relief && <ListSection title={t("原救援安排与待接管清单")}>
      <Alert type="info" title={t("救援安排须由接收人核对实物后确认接管，当前保管责任继续沿原件。")}/>
      <RecordFacts items={[
        { key: "operation", label: t("原救援安排号"), value: route.relief.operationId, wide: true },
        { key: "revision", label: t("原安排修订"), value: route.relief.revision }
      ]}/>
      <DispatchReliefDetails route={route} plan={route.relief.plan} preview={route.relief.preview} />
    </ListSection>}
    {route.execution && <ListSection title={t("已核实的接管记录")}>
      <RecordFacts items={[
        { key: "operation", label: t("原救援安排号"), value: route.execution.offerOperationId, wide: true },
        { key: "revision", label: t("原安排修订"), value: route.execution.offerRevision },
        { key: "accepted", label: t("实际接管"), value: at(route.execution.acceptedAt) },
        { key: "reference", label: t("接管凭证"), value: route.execution.reference, wide: true }
      ]}/>
      <DispatchReliefDetails route={route} plan={route.execution.plan} preview={route.execution.preview} />
    </ListSection>}
    {returningGoods && !returnIncident && <Alert type="warning" title={t("返仓起因原件待核，请核对原异常修订。")} />}
    {returnIncident && <RouteIncident title={sameIncident ? "返仓起因与当前异常" : "返仓起因"}
      incident={returnIncident} route={route} open={open} work={work} />}
    {incident && !sameIncident && <RouteIncident title="当前异常" incident={incident} route={route} open={open} work={work} />}
    {returnLoad && <ListSection title={t("中止返仓清单")}><RecordDetailStack>
      {!returningItems && <Alert type="warning" title={t("返仓物品与原冻结清单无法核对，请重新读取任务。")} />}
      <RecordFacts items={[
        { key: "ref", label: t("凭证编号"), value: returnLoad.reference },
        ...returnLoad.goods.map((item, index) => ({ key: item.allocationId + "/" + index, label: t("原分配与数量"),
          value: item.allocationId + " × " + item.quantity }))
      ]} />
      {returningItems?.map(item => <RecordFacts key={item.allocationId} items={[
        { key: "allocation", label: t("原分配编号"), value: item.allocationId, wide: true },
        { key: "order", label: t("原订单"), value: <DispatchOrder id={item.orderId} />, wide: true },
        { key: "line", label: t("原订单行"), value: item.orderLineId, wide: true },
        { key: "model", label: t("型号编号"), value: item.itemGroupId },
        { key: "asset", label: t("单件资产"), value: item.assetId ?? "—" },
        { key: "planned", label: t("本趟原计划数量"), value: item.plannedQuantity }
      ]} />)}
    </RecordDetailStack></ListSection>}
    {resource && work.resources && <Drawer open title={t(resourceLabels[resource])} size={580} onClose={() => selectResource(undefined)}>
      <DispatchResources work={work} kind={resource} locationId={locationId} zone={preview.timeZone}
        reference={resource === "driver" ? { id: resources.driverId, revision: resources.driverRevision }
          : { id: resources.capacityId, revision: resources.capacityRevision }} />
    </Drawer>}
    <ListSection title={t("原派单计划")}><DispatchJourney plan={plan} preview={preview} /></ListSection>
    <DispatchRoutingRecord key={JSON.stringify([id, route.revision])} work={work} route={route} />
    <DispatchCosts key={JSON.stringify([id, route.revision, "costs"])} work={work} locationId={locationId}
      zone={route.preview.timeZone} task={{ kind: "route", routeId: id, revision: route.revision }} />
  </RecordDetailStack>;
}

function returnStockParts(route: DispatchRouteDetail) {
  const original = route.returnIncident;
  if (!original || !["missing", "lost", "damage"].includes(original.kind)
    || typeof original.revision !== "number" || !Number.isSafeInteger(original.revision)
    || original.revision < 1 || original.revision >= route.revision
    || !original.stockSourceDocumentNo?.trim()) return null;
  const affected = dispatchManifestPortions(route.plan, route.preview, original.affected);
  if (!affected) return null;
  const undelivered = new Set(route.preview.manifest!.flatMap((entry, index) =>
    index + 1 >= route.stop && route.plan.stops[index].source.direction === "outbound"
      ? entry.items.map(item => item.allocationId) : []));
  return { original, action: original.kind === "damage" ? "repair" as const : "loss" as const,
    items: affected.filter(item => item.assetId === null && undelivered.has(item.allocationId)) };
}

export function RouteClosure({ action, route, ...props }: DispatchEditorProps & { route: DispatchRouteDetail; action: "cancel" | "receive_return" }) {
  const { t } = useLocale();
  const { session, getSession } = useRentalOrderContext();
  const [form] = Form.useForm<DispatchFields>();
  const stockMode = Form.useWatch("stockMode", form);
  const goods = route.returnLoad?.goods ?? (route.execution?.plan.mode === "return" ? route.execution.preview.goods : undefined);
  const items = dispatchManifestPortions(route.plan, route.preview, goods);
  const stock = returnStockParts(route);
  const canRecordStock = session.hasPermission("rental-core:asset:manage") && !!stock?.items.length;
  const returns = route.plan.stops.flatMap((row, index) => row.source.direction === "collection" && index + 1 < route.stop
    ? [{ stop: index + 1, id: row.source.orderId }] : []);
  const payload = () => {
    const values = form.getFieldsValue(true);
    const event = { routeId: route.routeId, occurredAt: values.occurredAt };
    if (action === "cancel") return event;
    const checked = values.checked as boolean[] | undefined;
    if (!goods || !items || items.some((_, index) => !checked?.[index])) throw new Error(t("请逐项核对返仓物品"));
    const stockDispositions = values.stockMode === "record" ? stock?.items.map((item, index) => {
      const reference = values["stockReference" + index];
      if (!getSession().hasPermission("rental-core:asset:manage") || values["stockChecked" + index] !== true
        || typeof reference !== "string" || !reference.trim()) throw new Error(t("请逐项核对异常数量与原处置凭据"));
      return { allocationId: item.allocationId, quantity: item.quantity, action: stock.action, reference: reference.trim() };
    }) : undefined;
    if (values.stockMode === "record" && !stockDispositions?.length) throw new Error(t("原异常数量依据待核，请重新读取任务。"));
    return { ...event, goods, reference: values.reference, returns: returns.map(row => ({ stop: row.stop, reference: values["receipt" + row.stop] })),
      ...(stockDispositions && { stockDispositions }) };
  };
  return <DispatchEditor {...props} identity={route.routeId + "/" + route.revision} title={actionLabels[action]} form={form}
    initial={{ stockMode: "existing" }} revision={route.revision} action={action} payload={payload}
    canSave={action === "cancel" || items !== null && (stockMode !== "record" || canRecordStock)}>
    <p>{route.routeId} · {t("修订")} {route.revision} · {t(stateLabels[route.state])}</p>
    <DispatchTimeField name="occurredAt" label="发生时间" zone={route.preview.timeZone} />
    {action === "receive_return" && <>
      <Alert type="warning" title={t("按原清单独立清点。已收回物品仍须原订单验收。")}/>
      {!items && <Alert type="warning" title={t("返仓物品与原冻结清单无法核对，请重新读取任务。")} />}
      {items?.map((item, index) => <RecordDetailStack key={item.allocationId}>
        <RecordFacts items={[
          { key: "order", label: t("原订单"), value: <DispatchOrder id={item.orderId} />, wide: true },
          { key: "line", label: t("原订单行"), value: item.orderLineId, wide: true },
          { key: "allocation", label: t("原分配编号"), value: item.allocationId, wide: true },
          { key: "model", label: t("型号编号"), value: item.itemGroupId },
          { key: "asset", label: t("单件资产"), value: item.assetId ?? "—" },
          { key: "planned", label: t("本趟原计划数量"), value: item.plannedQuantity },
          { key: "return", label: t("本次返仓数量"), value: item.quantity }
        ]} />
        <Form.Item name={["checked", index]} valuePropName="checked">
          <Checkbox>{t("已核对本次返仓物品及数量")}</Checkbox>
        </Form.Item>
      </RecordDetailStack>)}
      {items?.length === 0 && <p>{t("原返仓清单无随车物品，请核对原凭证及各站验收。")}</p>}
      {!!stock?.items.length && <ListSection title={t("未交付数量件的原异常处置")}>
        <RecordFacts items={[
          { key: "revision", label: t("原故障修订"), value: stock.original.revision },
          { key: "source", label: t("库存来源单号"), value: stock.original.stockSourceDocumentNo, wide: true },
          { key: "kind", label: t("异常类型"), value: t(incidentLabels[stock.original.kind]) }
        ]} />
        {canRecordStock ? <Form.Item name="stockMode" label={t("数量件处置方式")}>
          <Select options={[
            { value: "existing", label: t("核对已登记的原库存处置") },
            { value: "record", label: t("本次一并登记实际处置") }
          ]} placeholder={t("核对已登记的原库存处置")} />
        </Form.Item> : <p>{t("登记实际损失或维修隔离须有当前库存管理权，请由获权人员办理。")}</p>}
        {stockMode === "record" && canRecordStock && <RecordDetailStack>
          <Alert type="warning" title={t("按原异常份额登记实际损失或维修隔离，客户原预占保留，后续沿原订单处理。")} />
          {stock.items.map((item, index) => <RecordDetailStack key={item.allocationId}>
            <RecordFacts items={[
              { key: "order", label: t("原订单"), value: <DispatchOrder id={item.orderId} />, wide: true },
              { key: "line", label: t("原订单行"), value: item.orderLineId, wide: true },
              { key: "allocation", label: t("原分配编号"), value: item.allocationId, wide: true },
              { key: "model", label: t("型号编号"), value: item.itemGroupId },
              { key: "quantity", label: t("原异常数量"), value: item.quantity },
              { key: "action", label: t("实际处置"), value: t(stock.action === "repair" ? "登记维修隔离" : "登记实际损失") }
            ]} />
            <Form.Item name={"stockReference" + index} label={t("原处置凭据")} rules={[{ required: true, whitespace: true }]}>
              <Input maxLength={191} />
            </Form.Item>
            <Form.Item name={"stockChecked" + index} valuePropName="checked">
              <Checkbox>{t("已核对该原分配的异常数量及处置凭据")}</Checkbox>
            </Form.Item>
          </RecordDetailStack>)}
        </RecordDetailStack>}
      </ListSection>}
      {returns.map(row => <Form.Item key={row.stop} label={<>{t("原归还操作号")} · <DispatchOrder id={row.id} /></>}
        name={"receipt" + row.stop} rules={[{ required: true, whitespace: true }]}><Input maxLength={191} /></Form.Item>)}
      <Form.Item name="reference" label={t("返仓接收依据")} rules={[{ required: true, whitespace: true }]}><Input maxLength={191} /></Form.Item>
    </>}
  </DispatchEditor>;
}
