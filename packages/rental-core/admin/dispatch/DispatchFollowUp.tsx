/** 按原异常修订和原站点查阅后续依据。原检查、案件及通知继续沿各自受权入口办理。 */
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { QueryState } from "@rental-os/platform-admin/core";
import { ActionButton, Alert, Drawer, Input, ListFilterBar, ListFilterItem, ListSection, RecordDetailStack,
  RecordFacts, Select, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { DISPATCH_FOLLOW_UP_STATES, dispatchFollowUpQuery, type DispatchFollowUpQuery, type DispatchFollowUpView,
  type DispatchRouteDetail } from "@rental-os/rental-core";
import { useRentalOrderContext } from "../orders/page-context";
import { notificationChannelLabels, notificationEventLabels } from "../governance/ruleOptionLabels";
import { DispatchGoods, DispatchOrder, dispatchManifestPortions, dispatchTime, matchesManifest } from "./DispatchFacts";
import { DispatchIncidentNotification } from "./DispatchIncidentNotification";
import { useDispatchNotification } from "./useDispatchNotification";
import { followUpStateLabels, followUpNotificationLabels, followUpIncidentDeliveryLabels, useDispatchFollowUpText } from "./follow-up-messages";
import type { DispatchWork } from "./useDispatch";

type Incident = NonNullable<DispatchRouteDetail["incident"]>;

function sameFollowUp(value: DispatchFollowUpView, route: DispatchRouteDetail, incident: Incident, input: DispatchFollowUpQuery) {
  const source = route.plan.stops[input.stop - 1]?.source;
  const manifest = route.preview.manifest?.[input.stop - 1];
  if (!source || !manifest || !value || value.routeId !== route.routeId || value.revision !== route.revision
    || value.planRevision !== route.planRevision || value.locationId !== route.plan.locationId || value.state !== route.state
    || value.stop !== input.stop || !Number.isFinite(Date.parse(value.observedAt))
    || value.source?.kind !== source.kind || value.source.orderId !== source.orderId
    || value.source.direction !== source.direction || value.source.occurrenceId !== source.occurrenceId
    || value.incident?.revision !== input.incidentRevision || value.incident.kind !== incident.kind
    || value.incident.reference !== incident.reference || !Number.isSafeInteger(value.incident.stop)
    || value.incident.stop < 1 || value.incident.stop > route.plan.stops.length + 1
    || route.action === "incident" && route.revision === incident.revision && value.incident.stop !== route.stop
    || !Number.isFinite(Date.parse(value.incident.occurredAt)) || !value.incident.operationId
    || value.notifications?.scope !== "order"
    || !Array.isArray(value.items) || !value.items.length
    || ![value.inspection, value.claims, value.notifications].every(part => part && DISPATCH_FOLLOW_UP_STATES.includes(part.state)
      && Array.isArray(part.reasons)) || !Array.isArray(value.inspection.references) || !Array.isArray(value.claims.references)
    || value.inspection.state === "restricted" && (value.inspection.references.length > 0 || value.inspection.canRecord)
    || value.claims.state === "restricted" && value.claims.references.length > 0) return false;
  const { notifications } = value, { reference, original } = notifications;
  if (!Object.prototype.hasOwnProperty.call(followUpIncidentDeliveryLabels, notifications.incidentDelivery)
    || !notifications.canRead && (notifications.canSend || notifications.templates?.length)
    || notifications.templates?.length && (!notifications.canSend || notifications.state !== "pending" || original || reference || input.notificationId)
    || original && (!notifications.canRead || notifications.state !== "available"
      || !Number.isFinite(Date.parse(original.createdAt))
      || original.id !== (input.notificationId ?? reference?.notificationId))) return false;
  // 新版可沿异常原件自动核回通知，旧版同单引用仍须显式提供原通知号。
  if (reference) {
    if (!original || reference.routeId !== route.routeId || reference.planRevision !== route.planRevision
      || !Number.isSafeInteger(reference.revision) || reference.revision < value.incident.revision
      || reference.revision > route.revision
      || reference.incidentRevision !== value.incident.revision || reference.incidentOperationId !== value.incident.operationId
      || reference.stop !== input.stop || reference.orderId !== source.orderId || reference.notificationId !== original.id
      || reference.recipientScope !== "order_contact" || typeof reference.operationId !== "string" || !reference.operationId.trim()
      || !Number.isFinite(Date.parse(reference.recordedAt)) || original.eventCode !== "dispatch.incident"
      || original.channel !== "sms") return false;
  } else if (notifications.incidentDelivery !== "unverified") return false;
  const physical = ["missing", "damage", "lost"].includes(incident.kind);
  const affected = physical ? incident.affected?.filter(part => manifest.items.some(item => item.allocationId === part.allocationId)) : undefined;
  if (physical && (!affected || affected.length !== value.items.length)
    || !physical && manifest.items.length !== value.items.length) return false;
  const seen = new Set<string>();
  return value.items.every(item => {
    const original = manifest.items.find(row => row.allocationId === item.allocationId);
    if (!original || seen.has(item.allocationId) || original.orderLineId !== item.orderLineId
      || original.itemGroupId !== item.itemGroupId || original.assetId !== item.assetId
      || original.sourceQuantity !== item.sourceQuantity || !Number.isSafeInteger(item.quantity)
      || item.quantity <= 0 || item.quantity > original.quantity
      || item.quantity !== (physical ? affected?.find(part => part.allocationId === item.allocationId)?.quantity : original.quantity)) return false;
    seen.add(item.allocationId);
    return true;
  });
}

export function DispatchFollowUp({ work, route, incident, close }: {
  work: DispatchWork; route: DispatchRouteDetail; incident: Incident; close(): void;
}) {
  const { t } = useDispatchFollowUpText();
  const { session } = useRentalOrderContext();
  const physical = ["missing", "damage", "lost"].includes(incident.kind);
  // 当前站序只在异常原修订上才是发生站序，后续路线修订仍沿原号读取。
  const originalStop = route.action === "incident" && route.revision === incident.revision ? route.stop : undefined;
  const atOriginalStop = ["refused", "absent", "address", "window"].includes(incident.kind);
  const affected = physical ? dispatchManifestPortions(route.plan, route.preview, incident.affected) : null;
  const stops = route.plan.stops.flatMap((row, index) => {
    const items = route.preview.manifest?.[index]?.items;
    if (physical && !affected?.some(part => items?.some(item => item.allocationId === part.allocationId))) return [];
    if (!physical && originalStop !== undefined && (atOriginalStop ? index + 1 !== originalStop
      : row.source.direction === "outbound" && index + 1 < originalStop)) return [];
    return [{ value: index + 1,
      label: String(index + 1) + " · " + row.source.orderId + " · " + t(row.source.direction === "outbound" ? "配送" : "回收") }];
  });
  const [stop, setStop] = useState<number | undefined>(stops.length === 1 ? stops[0].value : undefined);
  const selectedStop = stops.some(row => row.value === stop) ? stop : undefined;
  const [notificationId, setNotificationId] = useState("");
  const readNotifications = session.hasPermission("system:integration:manage");
  const input = dispatchFollowUpQuery.safeParse({ routeId: route.routeId, revision: route.revision,
    incidentRevision: incident.revision, stop: selectedStop, ...(readNotifications && notificationId ? { notificationId } : {}) });
  const query = useMutation({ gcTime: 0, retry: false, mutationFn: (requested: DispatchFollowUpQuery) => work.protect(async () => {
    if (!matchesManifest(route.plan, route.preview)) throw new Error(t("原冻结清单待核，请重新读取路线。"));
    const value = await work.api.followUp(requested);
    if (!sameFollowUp(value, route, incident, requested)) throw new Error(t("异常后续原件与本修订不符，请重新读取路线。"));
    return value;
  }) });
  const value = work.current() && query.isSuccess && query.data.stop === selectedStop ? query.data : undefined;
  const read = async () => {
    work.check();
    if (!input.success) throw new Error(t("请选择本次核对站点"));
    await query.mutateAsync(input.data);
  };
  return <Drawer open destroyOnHidden title={t("核对原异常后续")} size={820} onClose={close}>
    <RecordDetailStack>
      <Alert type="info" title={t("检查、案件及通知按原对象分别核对，以下为本修订的受权读取结果。")} />
      <RecordFacts items={[
        { key: "route", label: t("路线编号"), value: route.routeId, wide: true },
        { key: "version", label: t("路线修订"), value: route.revision },
        { key: "incident", label: t("异常原件修订"), value: incident.revision }
      ]} />
      <ListFilterBar>
        <ListFilterItem label={t("本次核对站点")} width="selectWide"><Select value={selectedStop} aria-label={t("本次核对站点")}
          placeholder={t("请选择本次核对站点")} disabled={query.isPending || !stops.length}
          options={stops}
          onChange={value => { work.check(); query.reset(); setNotificationId(""); setStop(value); }} /></ListFilterItem>
        {readNotifications && <ListFilterItem label={t("已持有的原通知号")} width="search">
          <Input value={notificationId} aria-label={t("已持有的原通知号")} maxLength={191} allowClear disabled={query.isPending}
            onChange={event => { work.check(); query.reset(); setNotificationId(event.target.value.trim()); }} />
        </ListFilterItem>}
        <ActionButton label={t("读取原异常后续")} pending={query.isPending} disabled={!input.success || !matchesManifest(route.plan, route.preview)} onAction={read} />
      </ListFilterBar>
      {!matchesManifest(route.plan, route.preview) && <Alert type="warning" title={t("原冻结清单待核，请重新读取路线。")} />}
      {matchesManifest(route.plan, route.preview) && !stops.length
        && <Alert type="warning" title={t(physical ? "本修订未核到异常物品对应站点，请沿原异常修订核对。"
          : "本修订未核到该异常可核对的站点，请沿原异常修订核对。")} />}
      {query.variables && <QueryState loading={query.isPending} error={query.error} onRetry={read}>
        {value && <FollowUpFacts key={JSON.stringify([value.routeId, value.revision, value.incident.operationId, value.stop, value.observedAt])}
          work={work} value={value} zone={route.preview.timeZone} />}
      </QueryState>}
    </RecordDetailStack>
  </Drawer>;
}

function FollowUpFacts({ work, value, zone }: { work: DispatchWork; value: DispatchFollowUpView; zone: string }) {
  const { t, locale } = useDispatchFollowUpText(), { compact, toggle } = useCompactList();
  const at = (time: string) => dispatchTime(time, zone, locale);
  const state = (part: DispatchFollowUpView["inspection"] | DispatchFollowUpView["claims"] | DispatchFollowUpView["notifications"]) => <>
    <Alert type={part.state === "available" ? "info" : "warning"} title={t(followUpStateLabels[part.state] ?? "待核实")} />
    {part.reasons.map((reason, index) => <p key={index}>{t(reason)}</p>)}
  </>;
  const notice = useDispatchNotification(work, value);
  const notification: DispatchFollowUpView["notifications"] = notice.receipt?.status === "queued" && notice.canRead
    ? { scope: "order", state: "available", canRead: true, canSend: false, ...notice.receipt.observation }
    : value.notifications;
  const { original, reference } = notification;
  return <RecordDetailStack>
    <RecordFacts items={[
      { key: "observed", label: t("本次查询时点"), value: at(value.observedAt) },
      { key: "order", label: t("对应原订单"), value: <DispatchOrder id={value.source.orderId} />, wide: true },
      { key: "stop", label: t("本次核对站点"), value: value.stop },
      { key: "incidentStop", label: t("原异常发生站序"), value: value.incident.stop },
      { key: "site", label: t("地点"), value: value.locationId },
      { key: "incident", label: t("原异常操作号"), value: value.incident.operationId, wide: true },
      { key: "occurred", label: t("异常发生时间"), value: at(value.incident.occurredAt) }
    ]} />
    <DispatchGoods items={value.items} />
    <ListSection title={t("原检查与事后依据")}>
      {state(value.inspection)}
      {value.inspection.canRecord && <p>{t("可沿原订单核对检查办理条件。")}</p>}
      {value.inspection.references.map(reference => <RecordDetailStack key={reference.inspectionId}>
        <RecordFacts items={[
          { key: "id", label: t("原检查编号"), value: reference.inspectionId, wide: true },
          { key: "revision", label: t("检查修订"), value: reference.revision },
          { key: "stage", label: t("检查阶段"), value: t(reference.stage === "pickup" ? "领取检查" : "归还检查") },
          { key: "role", label: t("检查与异常的关系"), value: t(reference.role === "baseline" ? "异常前或同刻基线" : "异常后原交接检查") },
          { key: "site", label: t("检查地点"), value: reference.locationId }
        ]} />
        {reference.items.map(item => <RecordFacts key={item.sourceAllocationId} items={[
          { key: "source", label: t("异常原分配编号"), value: item.sourceAllocationId, wide: true },
          { key: "actual", label: t("检查实际分配编号"), value: item.allocationId, wide: true },
          { key: "group", label: t("型号编号"), value: item.itemGroupId },
          { key: "asset", label: t("单件资产"), value: item.assetId ?? "—" },
          { key: "quantity", label: t("本批数量"), value: item.quantity }
        ]} />)}
      </RecordDetailStack>)}
    </ListSection>
    <ListSection title={t("本批原案件")} extra={toggle}>
      {state(value.claims)}
      {value.claims.sourceVersion && <RecordFacts items={[
        { key: "version", label: t("原案件来源版本"), value: value.claims.sourceVersion, wide: true }
      ]} />}
      {!!value.claims.references.length && <Table dataSource={value.claims.references}
        rowKey={row => row.inspectionId + "/" + row.exceptionIndex} pagination={{ pageSize: 20 }} scroll={{ x: "max-content" }}
        compactRow={compact ? row => <RecordFacts items={[
          { key: "inspection", label: t("检查与原异常序号"), value: row.inspectionId + " / " + row.exceptionIndex, wide: true },
          { key: "allocation", label: t("检查实际分配编号"), value: row.allocationId, wide: true },
          { key: "quantity", label: t("本批数量"), value: row.quantity },
          { key: "case", label: t("原案件编号"), value: row.caseId ?? t("尚未关联案件") },
          { key: "revision", label: t("案件修订"), value: row.caseRevision ?? "—" },
          { key: "state", label: t("案件状态"), value: row.caseState ? t(row.caseState === "open" ? "处理中" : "已结案") : t("待核实") },
          ...(row.canRegister ? [{ key: "register", label: t("办理入口"), value: t("可沿原订单核对归案条件。") }] : [])
        ]} /> : undefined} columns={[
          { title: t("检查与原异常序号"), render: (_, row) => row.inspectionId + " / " + row.exceptionIndex },
          { title: t("检查实际分配编号"), dataIndex: "allocationId" },
          { title: t("本批数量"), dataIndex: "quantity" },
          { title: t("原案件编号"), render: (_, row) => row.caseId ?? t("尚未关联案件") },
          { title: t("案件修订"), render: (_, row) => row.caseRevision ?? "—" },
          { title: t("案件状态"), render: (_, row) => row.caseState ? t(row.caseState === "open" ? "处理中" : "已结案") : t("待核实") },
          { title: t("办理入口"), render: (_, row) => row.canRegister ? t("可沿原订单核对归案条件。") : "—" }
        ]} />}
    </ListSection>
    <ListSection title={t("原订单通知核对")}>
      {state(notification)}
      <RecordFacts items={[
        { key: "binding", label: t("异常与通知关联"), value: t(reference ? "已核回原异常与站点" : "原异常关联待核") },
        { key: "delivery", label: t("本次异常通知状态"), value: t(followUpIncidentDeliveryLabels[notification.incidentDelivery]) }
      ]} />
      {reference && <RecordFacts items={[
        { key: "operation", label: t("原通知操作号"), value: reference.operationId, wide: true },
        { key: "route", label: t("通知依据路线修订"), value: reference.revision },
        { key: "plan", label: t("通知依据派单修订"), value: reference.planRevision },
        { key: "recipient", label: t("通知接收范围"), value: t("原订单联系人") },
        { key: "recorded", label: t("异常通知关联登记时间"), value: at(reference.recordedAt) }
      ]} />}
      {original && <><RecordFacts items={[
        { key: "id", label: t("原通知编号"), value: original.id, wide: true },
        { key: "event", label: t("原通知事件"), value: t(original.eventCode === "dispatch.incident"
          ? "运输异常通知" : notificationEventLabels[original.eventCode] ?? original.eventCode) },
        { key: "channel", label: t("原通知渠道"), value: t(notificationChannelLabels[original.channel] ?? original.channel) },
        { key: "state", label: t("原通知日志状态"), value: t(followUpNotificationLabels[original.status] ?? "待核实") },
        { key: "created", label: t("原通知登记时间"), value: at(original.createdAt) }
      ]} />
        <p>{t("本次异常的受理与送达须核对原异常关联和渠道凭据。")}</p>
      </>}
      <DispatchIncidentNotification state={notice} originalId={reference?.operationId} />
      {work.orders && <p>{t("检查及案件请回对应原订单继续核对。")}</p>}
    </ListSection>
  </RecordDetailStack>;
}
