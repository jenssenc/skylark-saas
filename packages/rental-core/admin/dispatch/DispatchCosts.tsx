/** 从原路线或原承运/调拨事件核对费用，也可按当前获权地点查原成本及原号。 */
import { useEffect, useState } from "react";
import { Space } from "antd";
import { ActionButton, Alert, Button, ListSection, RecordDetailStack, RecordDisclosure, RecordFacts, Select, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { ACQUISITION_COST_VIEW, DISPATCH_COST_ACTIONS, DISPATCH_CARRIER_CONTENTS_VERSION, dispatchCostOriginal, dispatchCostTask, type DispatchCostRecord, type DispatchCostTask, type DispatchOrigin } from "@rental-os/rental-core";
import { useRentalOrderContext } from "../orders/page-context";
import { DispatchCostEditor } from "./DispatchCostEditor";
import { DispatchCostBasisFacts, DispatchCostRecordFacts } from "./DispatchCostFacts";
import { dispatchCostActions, dispatchCostSourceKinds, dispatchCostStates, useDispatchCostText } from "./cost-messages";
import { useDispatchCosts, type DispatchCostEditorSource } from "./useDispatchCosts";
import type { DispatchWork } from "./useDispatch";
import { dispatchTime } from "./DispatchFacts";

type Props = { work: DispatchWork; locationId: string; zone: string; task?: DispatchCostTask; costId?: string; costRevision?: string };
export function DispatchEventCosts({ work, origin, locationId, zone }: {
  work: DispatchWork; origin: DispatchOrigin; locationId: string; zone: string;
}) {
  const { session } = useRentalOrderContext();
  if (!work.current() || !session.hasPermission(ACQUISITION_COST_VIEW) || origin.source.kind === "local") return null;
  return <EventCosts key={JSON.stringify([work.scope, locationId, origin.sourceHash])} work={work} origin={origin} locationId={locationId} zone={zone} />;
}
function EventCosts({ work, origin, locationId, zone }: {
  work: DispatchWork; origin: DispatchOrigin; locationId: string; zone: string;
}) {
  const { t, locale } = useDispatchCostText();
  const [eventId, setEvent] = useState<string>();
  const events = origin.events.filter(row => row.verified && (origin.source.kind !== "carrier"
    || ["outbound_dispatched", "customer_signed", "customer_handoff", "warehouse_received"].includes(row.type)));
  const selected = events.find(row => row.id === eventId);
  const task: DispatchCostTask | undefined = selected && origin.source.kind === "carrier"
    ? { kind: "carrier", orderId: origin.source.orderId, eventId: selected.id, contentsVersion: DISPATCH_CARRIER_CONTENTS_VERSION }
    : selected && origin.source.kind === "transfer" ? { kind: "transfer", assetId: origin.source.assetId,
      transferId: origin.source.transferId, eventId: selected.id } : undefined;
  return <RecordDisclosure title={t("运输成本")}>
    <Select aria-label={t("原执行事件编号")} value={eventId} placeholder={t("请先选择原运输执行记录。")}
      options={events.map(row => ({ value: row.id, label: row.id + " · " + dispatchTime(row.occurredAt, zone, locale) }))}
      onChange={value => { work.check(); setEvent(value); }} />
    {task && <DispatchCosts work={work} locationId={locationId} zone={zone} task={task} />}
  </RecordDisclosure>;
}
export function DispatchCosts(props: Props) {
  const { session } = useRentalOrderContext();
  if (!props.work.current() || !session.hasPermission(ACQUISITION_COST_VIEW)) return null;
  if (props.task && !dispatchCostTask.safeParse(props.task).success) return null;
  return <Costs key={JSON.stringify([props.work.scope, props.locationId, props.task ?? null, props.costId ?? null, props.costRevision ?? null])} {...props} />;
}
function Costs({ work: dispatch, locationId, zone, task, costId, costRevision }: Props) {
  const validId = costId && dispatchCostOriginal.shape.id.safeParse(costId).success ? costId : undefined;
  const validRevision = costRevision !== undefined && /^[1-9][0-9]*$/u.test(costRevision) && Number.isSafeInteger(Number(costRevision))
    ? Number(costRevision) : undefined;
  const invalidRevision = costRevision !== undefined && validRevision === undefined;
  const work = useDispatchCosts(dispatch, locationId, task, validId);
  const { t, view, referencedRecord, basis, page, receipt, saved } = work;
  const { compact, toggle } = useCompactList();
  const [editing, setEditing] = useState<DispatchCostEditorSource>();
  const edit = editing && (editing.original ? editing.original === view : editing.basis === basis) ? editing : undefined;
  useEffect(() => { if (editing && !edit) setEditing(undefined); }, [editing, edit]);
  const blocked = work.busy || dispatch.busy || !!edit;
  const open = (source: DispatchCostEditorSource) => {
    work.assertSource(source);
    if (blocked || !work.canWrite) return;
    setEditing(source);
  };
  const readAction = (row: DispatchCostRecord) => <ActionButton variant="secondary" label={t("查看原运输成本")}
    disabled={blocked} onAction={() => work.read(row.id)} />;
  return <ListSection title={t("运输成本")} extra={<Space wrap>
    {toggle}<ActionButton variant="secondary" label={t("读取运输成本目录")} disabled={blocked} onAction={() => work.list()} />
    {page?.nextAfter && <ActionButton variant="secondary" label={t("读取下一页成本")} disabled={blocked} onAction={() => work.list(true)} />}
    {task && <ActionButton intent="review" label={t("核对本次运输依据")} disabled={blocked} onAction={work.readBasis} />}
  </Space>}>
    <RecordDetailStack>
      <Alert type="info" title={t("运输成本只归集已发生费用，实付、客户收费及实物交接分别沿原件核对。")} />
      {work.problem && <Alert type="warning" title={work.problem} />}
      {costId && !validId && <Alert type="warning" title={t("请核对原运输成本编号。")} />}
      {invalidRevision && <Alert type="warning" title={t("请核对原运输成本引用修订。")} />}
      {validId && <RecordFacts items={[
        { key: "id", label: t("原成本编号"), value: validId, wide: true },
        ...(costRevision !== undefined ? [{ key: "revision", label: t("原引用修订"), value: validRevision ?? t("待核实") }] : []),
        { key: "read", label: t("原件"), value: <ActionButton variant="secondary" label={t("查看原运输成本")}
          disabled={blocked || invalidRevision} onAction={() => work.read(validId, validRevision)} /> }
      ]} />}
      {saved.blocked && <Alert type="warning" title={t("无法可靠保存运输成本原号，当前仅可查阅。")} />}
      {saved.pending && <Alert type="warning" title={t("运输成本结果未知，仅读取原操作号。")}
        description={[t(dispatchCostActions[saved.pending.action]), saved.pending.id, saved.pending.operationId,
          t("本项原号所属地点") + " " + saved.pending.locationId].join(" · ")}
        action={saved.pending.locationId === locationId ? <ActionButton intent="review" label={t("核对运输成本原操作")}
          disabled={blocked || saved.blocked} onAction={() => work.run()} /> : undefined} />}
      {receipt && <Alert type={receipt.status === "committed" ? "success" : "warning"}
        title={t(receipt.status === "committed" ? "原运输成本已登记" : "原运输成本已拒绝")}
        description={[receipt.id, receipt.operationId, t(dispatchCostActions[receipt.action]),
          receipt.status === "rejected" ? t(receipt.message) : t("修订") + " " + receipt.revision].join(" · ")}
        action={receipt.status === "committed" ? <ActionButton variant="secondary" label={t("查看原运输成本")}
          disabled={blocked} onAction={() => work.read(receipt.id)} /> : undefined} />}
      {receipt?.referenceCleanupPending && <Alert type="warning" title={t("本机运输成本原号清理待核")} />}
      {!page && !view && !basis && <span>{t("请先读取运输成本目录或核对本次运输依据。")}</span>}
      {page && <>
        {!page.rows.length && <span>{t("当前地点本页没有运输成本记录。")}</span>}
        <Table dataSource={page.rows} rowKey="id" pagination={false} scroll={{ x: "max-content" }}
          compactRow={compact ? row => <RecordFacts items={[
            { key: "id", label: t("原成本编号"), value: row.id, wide: true },
            { key: "revision", label: t("修订"), value: row.revision },
            { key: "status", label: t("状态"), value: t(dispatchCostStates[row.status]) },
            { key: "sourceKind", label: t("原费用凭证类型"), value: t(dispatchCostSourceKinds[row.fields.sourceKind] ?? "待核实") },
            { key: "currency", label: t("币种"), value: row.fields.currency },
            { key: "open", label: t("操作"), value: readAction(row), wide: true }
          ]} /> : undefined} columns={[
            { title: t("原成本编号"), dataIndex: "id" }, { title: t("修订"), dataIndex: "revision" },
            { title: t("状态"), render: (_, row) => t(dispatchCostStates[row.status]) },
            { title: t("原费用凭证类型"), render: (_, row) => t(dispatchCostSourceKinds[row.fields.sourceKind] ?? "待核实") },
            { title: t("币种"), render: (_, row) => row.fields.currency },
            { title: t("操作"), render: (_, row) => readAction(row) }
          ]} />
      </>}
      {basis && <>
        <DispatchCostBasisFacts value={basis} zone={zone} check={() => work.assertBasis(basis)} />
        {work.allowed("save") && <Button disabled={blocked || !work.canWrite}
          onClick={() => open({ basis, id: crypto.randomUUID(), action: "save" })}>{t(dispatchCostActions.save)}</Button>}
      </>}
      {view && <>
        {referencedRecord && <Alert type="info" title={t("当前显示原引用历史修订，办理前须重新读取当前修订。")}
          action={<ActionButton variant="secondary" label={t("核对当前运输成本修订")} disabled={blocked}
            onAction={() => work.read(view.record.id)} />} />}
        <DispatchCostRecordFacts value={referencedRecord ?? view.record} zone={zone} check={() => work.assertView(view)} />
        <Space wrap>{DISPATCH_COST_ACTIONS.filter(action => work.allowed(action, view.record)).map(action => <Button key={action}
          disabled={blocked || !work.canWrite} onClick={() => open({ basis: view.record.source, original: view, id: view.record.id, action })}>
          {t(dispatchCostActions[action])}</Button>)}</Space>
        <RecordDisclosure title={t("原成本修订历史")}>{view.history.map(row => <RecordDisclosure key={row.after.revision}
          title={t(dispatchCostActions[row.action]) + " · " + t("修订") + " " + row.after.revision}>
          <RecordFacts items={[
            { key: "operation", label: t("原操作号"), value: row.operationId, wide: true },
            { key: "reason", label: t("办理依据"), value: row.reason, wide: true }
          ]} />
          <RecordDisclosure title={t("修订后")}><DispatchCostRecordFacts value={row.after} zone={zone} check={() => work.assertView(view)} /></RecordDisclosure>
          {row.before && <RecordDisclosure title={t("修订前")}><DispatchCostRecordFacts value={row.before} zone={zone} check={() => work.assertView(view)} /></RecordDisclosure>}
        </RecordDisclosure>)}</RecordDisclosure>
        {view.historyTruncated && <Alert type="info" title={t("仅显示最近50次修订，更早原记录仍保留。")} />}
      </>}
      {edit && <DispatchCostEditor work={work} source={edit} zone={zone} close={() => setEditing(current => current === edit ? undefined : current)} />}
    </RecordDetailStack>
  </ListSection>;
}
