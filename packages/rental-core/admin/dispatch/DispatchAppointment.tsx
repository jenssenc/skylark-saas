/** 从原运输来源更正送货约定或在租余件的回收时刻。改约不产生交接、续租或费用。 */
import { useEffect, useMemo, useState } from "react";
import { UnsavedChangesGuard } from "@rental-os/platform-admin/core";
import { ActionButton, Alert, App, Button, Checkbox, Drawer, Form, Input, ListSection,
  RecordDetailStack, RecordFacts, SaveButton, Table, useCompactList } from "@rental-os/platform-admin/ui";
import type { DispatchAppointmentPreparation, DispatchAppointmentPreview, DispatchOrigin, RentalDeliveryAddressSnapshot, RentalOrder } from "@rental-os/rental-core";
import { isValidTimeZone } from "@rental-os/rental-core/business-day";
import { OrderMoney } from "../orders/OrderDetailSummary";
import { knownMoney } from "../orders/orderDetailPresentation";
import { useOrderEditor } from "../orders/useOrderEditor";
import { DispatchGoods, DispatchOrder, DispatchTimeField, dispatchTime } from "./DispatchFacts";
import { useDispatchAppointment, type DispatchAppointmentWork } from "./useDispatchAppointment";
import { useDispatchAppointmentText } from "./appointment-messages";
import type { DispatchWork } from "./useDispatch";

type Edit = { kind: "prepare"; order: RentalOrder; collection?: DispatchOrigin } | { kind: "apply"; order: RentalOrder; preview: DispatchAppointmentPreview };
type Fields = { collectionAt?: string; changeAddress?: boolean; address?: DispatchAppointmentPreparation["deliveryAddressDraft"];
  services?: Array<{ change?: boolean; scheduledStartAt: string; scheduledEndAt: string; serviceLocationId: string }>;
  customerConfirmed?: boolean; confirmationReference?: string; reason?: string };

function addressText(value?: Omit<RentalDeliveryAddressSnapshot, "phone">) {
  return value ? [value.recipient, value.phoneMasked, value.countryCode, value.province, value.city, value.district,
    value.detail, value.postalCode].filter(Boolean).join(" · ") : undefined;
}

function AppointmentMoney({ value, currency }: { value?: number | null; currency?: string }) {
  const { t } = useDispatchAppointmentText();
  return currency && knownMoney(value) ? <OrderMoney value={value} currency={currency} /> : <>{t("待核实")}</>;
}

function CollectionReviews({ order }: { order: RentalOrder }) {
  const { t } = useDispatchAppointmentText();
  const rows = order.feeReviews?.filter(row => row.type === "overdue" && row.status === "pending");
  if (!rows?.length) return null;
  return <Alert type="warning" title={t("前批逾期费仍待审核，改约不会确认、免除或收取这笔费用。")}
    description={rows.map(row => <RecordFacts key={row.id} items={[
      { key: "review", label: t("原费用审核号"), value: row.id, wide: true },
      { key: "batch", label: t("原归还来源"), value: row.sourceId ?? t("待核实") },
      { key: "suggestion", label: t("逾期建议金额"), value: <AppointmentMoney value={row.suggestedAmount} currency={order.currency} /> }
    ]} />)} />;
}

export function DispatchAppointment({ work, orderId, zone, origin, refreshSource }: {
  work: DispatchWork; orderId: string; zone?: string; origin: DispatchOrigin; refreshSource(): void;
}) {
  const state = useDispatchAppointment(work, orderId);
  const { t, locale } = useDispatchAppointmentText();
  const [open, setOpen] = useState(false), [edit, setEdit] = useState<Edit>();
  const { order, preview, receipt, saved } = state;
  useEffect(() => {
    if (edit && (edit.order !== order || edit.kind === "apply" && edit.preview !== preview)) setEdit(undefined);
  }, [order, preview, edit]);
  const source = origin.source.kind === "local" && origin.source.orderId === orderId ? origin.source : undefined;
  // 新派车可能发生在准备和确认之间。占用期间保留原号查询与结束准备，禁止另作更正。
  const canChange = state.canManage && !!source && origin.scheduling?.occupancy === "clear"
    && !origin.scheduling.currentRoute && Number.isFinite(Date.parse(origin.scheduling.observedAt))
    && origin.scheduling.appointmentChange?.status === "review_required";
  const collecting = source?.direction === "collection";
  const delivery = !!order && ["delivery", "onsite_delivery"].includes(order.fulfillmentMode);
  const ordinary = delivery && source?.direction === "outbound" && ["reserved", "ready_for_pickup"].includes(order.status) && !order.actualRentalStartAt;
  const collection = delivery && collecting && order.status === "renting" && origin.status === "renting"
    && source.occurrenceId === null && origin.occurrences.length === 0 && !origin.gaps.length && origin.items.length > 0
    && !!origin.windowStart && origin.windowStart === origin.windowEnd && origin.local?.appointmentAt === origin.windowStart;
  const eligible = ordinary || collection;
  const matchingSource = preview?.collectionAt !== undefined ? collection : ordinary;
  const beforeMatches = !!preview && order?.updatedAt === preview.expectedUpdatedAt;
  const zoneReady = !!zone && isValidTimeZone(zone);
  const verifiedPending = !!saved.pending && receipt?.status !== "prepared" && receipt?.operationId === saved.pending.operationId;
  const locked = state.busy || canChange && !!edit;
  const dismiss = () => {
    if (locked) return;
    state.check();
    setOpen(false);
    if (receipt?.status === "committed") refreshSource();
  };
  if (!canChange && !saved.pending && !receipt) return null;
  const at = (value?: string) => dispatchTime(value, zone, locale);
  return <>
    <Button onClick={() => { state.check(); setOpen(true); }}>{t(!canChange ? "核对配送原操作"
      : collecting ? "更正回收预约" : "更正地址与服务预约")}</Button>
    {open && <Drawer open destroyOnHidden size={880} title={t(collecting ? "更正回收预约" : "普通配送更正")} onClose={dismiss}>
      <RecordDetailStack>
        <Alert type="info" title={t(collecting ? "只调整剩余物品的回收时刻。租期、费用和实收数量不变，仍须排车和办理交回。"
          : "本入口保留原商品、租期及逐项费用。原库存与服务容量在确认时重新核对。")} />
        <DispatchOrder id={orderId} />
        {state.problem && <Alert type="warning" title={state.problem} />}
        {!state.canPersist && <Alert type="warning" title={t("无法可靠保存原操作号，当前仅可查阅。")} />}
        {!zoneReady && <Alert type="warning" title={t("营业时区待核，暂不可准备配送更正。")} />}
        {saved.pending && <Alert type={preview || verifiedPending ? "info" : "warning"}
          title={t(verifiedPending ? "原结果已核实，本机原号暂未清理，请继续核对原号。"
            : preview ? "原预约已准备，仍须明确客户确认。" : "配送更正结果未知，仅读取原操作号。")}
          description={(saved.pending.phase === "prepare" ? t("原准备号") : t("原确认号")) + " · " + saved.pending.operationId}
          action={<ActionButton label={t("核对配送原操作")} disabled={locked || !state.canPersist} onAction={state.recover} />} />}
        {receipt?.status === "committed" && <Alert type="success" title={t("原配送更正已生效")}
          description={[receipt.operationId, receipt.changeId, at(receipt.updatedAt)].join(" · ")}
          action={<Button disabled={locked} onClick={dismiss}>{t("重新核对运输来源")}</Button>} />}
        {receipt?.status === "rejected" && <Alert type="warning" title={t("原配送更正已拒绝")}
          description={receipt.operationId + " · " + t(receipt.message)} />}
        <ActionButton variant="secondary" label={t("读取原配送订单")} pending={state.busy} disabled={locked} onAction={state.load} />
        {order && <RecordFacts items={[
          { key: "id", label: t("原订单"), value: order.orderNo + " · " + order.id, wide: true },
          { key: "version", label: t("原单版本时点"), value: at(order.updatedAt) },
          { key: "rental", label: t("原租期"), value: at(order.startAt) + " — " + at(order.effectiveEndAt ?? order.endAt), wide: true },
          { key: "address", label: t("更正前地址"), value: addressText(order.deliveryAddressSnapshot) ?? t("地址依据待核"), wide: true },
          { key: "payable", label: t("原应付金额"), value: <AppointmentMoney value={order.finalPayableAmount} currency={order.currency} /> },
          { key: "deposit", label: t("押金"), value: <AppointmentMoney value={order.depositAmount} currency={order.currency} /> },
          { key: "preauth", label: t("预授权"), value: <AppointmentMoney value={order.preAuthAmount} currency={order.currency} /> }
        ]} />}
        {collection && <>
          <RecordFacts items={[{ key: "before", label: t("当前回收时刻"), value: at(origin.windowStart ?? undefined) }]} />
          {!preview && <CollectionReviews order={order} />}
          <DispatchGoods items={origin.items} />
        </>}
        {order && !eligible && <Alert type="warning" title={t(collecting ? "仅可为无单列配送服务、仍有待回收物品的在租订单改约。请核对原分配和运输进度。"
          : "仅原未领取配送单可准备，其他办理条件由原服务端核定。")} />}
        {eligible && canChange && !saved.pending && <Button type="primary" disabled={locked || !state.canPersist || !zoneReady}
          onClick={() => { state.check(); if (order) setEdit({ kind: "prepare", order, collection: collection ? origin : undefined }); }}>
          {t(collection ? "准备回收改约" : "准备配送更正")}</Button>}
        {preview && <>
          <AppointmentPreview value={preview} original={beforeMatches ? order : undefined} zone={zone} />
          {state.expired && <Alert type="warning" title={t("准备已过期，请结束本次已核准备后重新读取。")} />}
          {order && !beforeMatches && <Alert type="warning" title={t("当前原单与准备版本不一致，请结束已核准备后重新读取。")} />}
          {beforeMatches && !matchingSource && <Alert type="warning" title={t("请从本次准备对应的送货或回收来源核对原操作。")} />}
          <ActionButton variant="secondary" label={t("结束本次已核准备")} disabled={locked || !state.canPersist}
            onAction={() => state.discard(preview)} />
          {canChange && <Button type="primary" disabled={locked || !state.canPersist || state.expired || !beforeMatches || !matchingSource || !zoneReady}
            onClick={() => { state.check(); if (order && beforeMatches && matchingSource) setEdit({ kind: "apply", order, preview }); }}>
            {t(preview.collectionAt ? "确认回收改约" : "确认原配送准备")}</Button>}
        </>}
      </RecordDetailStack>
    </Drawer>}
    {canChange && edit && zone && zoneReady && <AppointmentEditor key={JSON.stringify([edit.kind, edit.order.updatedAt, edit.kind === "apply" ? edit.preview.operationId : null])}
      work={state} source={edit} zone={zone} close={() => setEdit(undefined)} />}
  </>;
}

function AppointmentPreview({ value, original, zone }: { value: DispatchAppointmentPreview; original?: RentalOrder; zone?: string }) {
  const { t, locale } = useDispatchAppointmentText(), { compact, toggle } = useCompactList();
  const at = (time: string) => dispatchTime(time, zone, locale);
  const before = (row: DispatchAppointmentPreview["services"][number]) => {
    const matches = original?.serviceSnapshots?.filter(item => item.occurrenceId === row.occurrenceId);
    return matches?.length === 1 && matches[0].serviceId === row.serviceId && matches[0].quantity === row.quantity ? matches[0] : undefined;
  };
  const previous = (row: DispatchAppointmentPreview["services"][number]) => {
    const item = before(row);
    return item ? at(item.scheduledStartAt) + " — " + at(item.scheduledEndAt) + " · " + item.serviceLocationId : t("待核实");
  };
  const selected = (row: DispatchAppointmentPreview["services"][number]) => at(row.scheduledStartAt) + " — " + at(row.scheduledEndAt) + " · " + row.serviceLocationId;
  return <ListSection title={t("原预约已准备，仍须明确客户确认。")} extra={toggle}>
    <RecordDetailStack>
      <RecordFacts items={[
        { key: "order", label: t("原订单"), value: original ? original.orderNo + " · " + value.orderId : value.orderId, wide: true },
        { key: "rental", label: t("原租期"), value: original
          ? at(original.startAt) + " — " + at(original.effectiveEndAt ?? original.endAt) : t("待核实"), wide: true },
        { key: "id", label: t("原准备号"), value: value.operationId, wide: true },
        { key: "version", label: t("原单版本时点"), value: at(value.expectedUpdatedAt) },
        { key: "expires", label: t("准备有效期"), value: at(value.expiresAt) },
        { key: "hash", label: t("准备摘要"), value: value.previewHash, wide: true },
        { key: "beforeAddress", label: t("更正前地址"), value: addressText(original?.deliveryAddressSnapshot) ?? t("地址依据待核"), wide: true },
        value.collectionAt ? { key: "collection", label: t("新回收时刻"), value: at(value.collectionAt), wide: true }
          : { key: "address", label: t("更正后地址"), value: addressText(value.deliveryAddressSnapshot) ?? t("地址依据待核"), wide: true },
        { key: "payable", label: t("原应付金额"), value: <AppointmentMoney value={value.payableAmount} currency={value.currency} /> },
        { key: "deposit", label: t("押金"), value: <AppointmentMoney value={value.depositAmount} currency={value.currency} /> },
        { key: "preauth", label: t("预授权"), value: <AppointmentMoney value={value.preAuthAmount} currency={value.currency} /> },
        { key: "difference", label: t("本次费用差额"), value: <AppointmentMoney value={value.differenceAmount} currency={value.currency} /> }
      ]} />
      {value.collectionAt && original && <CollectionReviews order={original} />}
      {value.services.length > 0 && <Table dataSource={value.services} rowKey="occurrenceId" pagination={false} scroll={{ x: "max-content" }}
        compactRow={compact ? row => <RecordFacts items={[
          { key: "name", label: t("原服务约定"), value: row.name + " · " + row.serviceId, wide: true },
          { key: "id", label: t("原服务发生项"), value: row.occurrenceId, wide: true },
          { key: "quantity", label: t("原服务份数"), value: row.quantity },
          { key: "changed", label: t("本次是否更正"), value: t(row.changed ? "本次更正" : "沿原约定") },
          { key: "before", label: t("更正前"), value: previous(row), wide: true },
          { key: "after", label: t("更正后"), value: selected(row), wide: true }
        ]} /> : undefined} columns={[
          { title: t("原服务约定"), render: (_, row) => <RecordFacts items={[
            { key: "service", label: t("服务"), value: row.name + " · " + row.serviceId },
            { key: "occurrence", label: t("原服务发生项"), value: row.occurrenceId },
            { key: "quantity", label: t("原服务份数"), value: row.quantity }
          ]} /> },
          { title: t("本次是否更正"), render: (_, row) => t(row.changed ? "本次更正" : "沿原约定") },
          { title: t("更正前"), render: (_, row) => previous(row) },
          { title: t("更正后"), render: (_, row) => selected(row) }
        ]} />}
      <Alert type="info" title={t(value.collectionAt ? "只调整剩余物品的回收时刻。租期、费用和实收数量不变，仍须排车和办理交回。"
        : "原商品、原租期和金额请沿原订单核对。准备不锁货。")} />
    </RecordDetailStack>
  </ListSection>;
}

function AppointmentEditor({ work, source, zone, close }: {
  work: DispatchAppointmentWork; source: Edit; zone: string; close(): void;
}) {
  const { t } = work, { locale } = useDispatchAppointmentText(), { message, modal } = App.useApp();
  const [form] = Form.useForm<Fields>();
  const changeAddress = Form.useWatch("changeAddress", form), services = Form.useWatch("services", form);
  const originals = source.order.serviceSnapshots ?? [];
  const invalidServices = new Set(originals.map(row => row.occurrenceId)).size !== originals.length || originals.some(row => !row.occurrenceId);
  const disabled = work.busy || !work.canManage || !work.canPersist
    || source.kind === "prepare" && !!work.saved.pending || source.kind === "apply" && work.expired;
  const editor = useOrderEditor({ form, identity: JSON.stringify([source.kind, source.order.id, source.order.updatedAt,
    source.kind === "apply" ? source.preview.operationId : null]), disabled,
    onError: error => message.error(error instanceof Error ? t(error.message) : t("请核对原单、预约和客户确认依据。")),
    onSave: async values => {
      work.check();
      let result;
      if (source.kind === "apply") {
        if (values.customerConfirmed !== true) throw new Error(t("请记录客户明确确认。"));
        result = await work.confirm(source.preview, values.confirmationReference?.trim() ?? "", values.reason?.trim() ?? "");
      } else if (source.collection) {
        const { collectionAt } = values;
        if (!collectionAt || !(Date.parse(collectionAt) > Date.now()) || Date.parse(collectionAt) === Date.parse(source.collection.windowStart ?? ""))
          throw new Error(t("请选择晚于当前时间且不同于原预约的回收时刻。"));
        result = await work.prepare(source.order, { collectionAt });
      } else {
        if (invalidServices) throw new Error(t("服务发生项依据待核，请沿原订单核对。"));
        const address = values.address;
        const deliveryAddressDraft = values.changeAddress && address ? {
          recipient: address.recipient?.trim(), phone: address.phone?.trim(), province: address.province?.trim(),
          city: address.city?.trim(), detail: address.detail?.trim(),
          ...(address.countryCode?.trim() ? { countryCode: address.countryCode.trim() } : {}),
          ...(address.district?.trim() ? { district: address.district.trim() } : {}),
          ...(address.postalCode?.trim() ? { postalCode: address.postalCode.trim() } : {})
        } : undefined;
        result = await work.prepare(source.order, {
          ...(deliveryAddressDraft ? { deliveryAddressDraft } : {}),
          services: (values.services ?? []).flatMap((row, index) => row.change && originals[index]?.serviceType === "delivery" ? [{
            occurrenceId: originals[index].occurrenceId!, scheduledStartAt: row.scheduledStartAt,
            scheduledEndAt: row.scheduledEndAt, serviceLocationId: row.serviceLocationId?.trim()
          }] : [])
        });
      }
      if (result.status === "rejected") throw new Error(t(result.message));
      close();
    }
  });
  const saveForm = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  const dismiss = () => editor.dismiss(() => {
    if (!editor.dirty) return close();
    modal.confirm({ title: t("放弃本次编辑？"), okText: t("放弃"), cancelText: t("继续编辑"), onOk: () => editor.dismiss(close) });
  });
  const label = t(source.kind === "prepare" ? (source.collection ? "准备回收改约" : "准备配送更正")
    : (source.preview.collectionAt ? "确认回收改约" : "确认原配送准备"));
  return <Drawer open destroyOnHidden title={label} size={760} onClose={dismiss}
    footer={<SaveButton label={label} form={saveForm} pending={editor.busy} disabled={disabled}
      onSave={editor.submit} onActionError={editor.onActionError} />}>
    <UnsavedChangesGuard dirty={editor.dirty} busy={editor.busy} />
    <Form form={form} layout="vertical" {...editor.formProps} preserve={false} disabled={disabled || editor.busy}
      initialValues={{ services: originals.map(row => ({ change: false, scheduledStartAt: row.scheduledStartAt,
        scheduledEndAt: row.scheduledEndAt, serviceLocationId: row.serviceLocationId })) }}>
      {source.kind === "prepare" && source.collection ? <>
        <RecordFacts items={[
          { key: "before", label: t("当前回收时刻"), value: dispatchTime(source.collection.windowStart, zone, locale) },
          { key: "end", label: t("原租期截止"), value: dispatchTime(source.order.effectiveEndAt ?? source.order.endAt, zone, locale) }
        ]} />
        <DispatchTimeField name="collectionAt" label={t("新回收时刻")} zone={zone} />
        <CollectionReviews order={source.order} />
        <DispatchGoods items={source.collection.items} />
      </> : source.kind === "prepare" ? <>
        <Alert type="info" title={t("本单新地址仅用于本次更正，原地址簿另行维护。")} />
        <Form.Item name="changeAddress" valuePropName="checked"><Checkbox>{t("登记本单新地址")}</Checkbox></Form.Item>
        {changeAddress && ([
          ["recipient", "收货人", 120, true], ["phone", "联系电话", 40, true], ["countryCode", "国家或地区代码", 8, false],
          ["province", "省份", 100, true], ["city", "城市", 100, true], ["district", "区县", 100, false],
          ["detail", "详细地址", 500, true], ["postalCode", "邮政编码", 20, false]
        ] as const).map(([field, title, maxLength, required]) => <Form.Item key={field} name={["address", field]}
          label={t(title)} rules={[{ required, whitespace: required }]}><Input maxLength={maxLength} /></Form.Item>)}
        {invalidServices && <Alert type="warning" title={t("服务发生项依据待核，请沿原订单核对。")} />}
        {originals.map((row, index) => <ListSection key={JSON.stringify([index, row.occurrenceId ?? null])} title={row.serviceName}>
          <RecordFacts items={[
            { key: "occurrence", label: t("原服务发生项"), value: row.occurrenceId ?? t("待核实"), wide: true },
            { key: "quantity", label: t("原服务份数"), value: row.quantity },
            { key: "location", label: t("原预约地点"), value: row.serviceLocationId },
            { key: "time", label: t("原预约时段"), value: dispatchTime(row.scheduledStartAt, zone, locale) + " — " + dispatchTime(row.scheduledEndAt, zone, locale), wide: true }
          ]} />
          {row.serviceType === "delivery" && <>
            <Form.Item name={["services", index, "change"]} valuePropName="checked"><Checkbox disabled={invalidServices}>{t("更正此项配送预约")}</Checkbox></Form.Item>
            {services?.[index]?.change && <>
              <DispatchTimeField name={["services", index, "scheduledStartAt"]} label={t("更正后开始")} zone={zone} original={row.scheduledStartAt} />
              <DispatchTimeField name={["services", index, "scheduledEndAt"]} label={t("更正后结束")} zone={zone} original={row.scheduledEndAt} />
              <Form.Item name={["services", index, "serviceLocationId"]} label={t("预约地点编号")} rules={[{ required: true, whitespace: true }]}><Input maxLength={191} /></Form.Item>
            </>}
          </>}
        </ListSection>)}
      </> : <>
        <AppointmentPreview value={source.preview} original={source.order} zone={zone} />
        {work.expired && <Alert type="warning" title={t("准备已过期，请结束本次已核准备后重新读取。")} />}
        <Form.Item name="confirmationReference" label={t("客户确认依据")} rules={[{ required: true, whitespace: true }]}><Input maxLength={191} /></Form.Item>
        <Form.Item name="reason" label={t("更正原因")} rules={[{ required: true, whitespace: true }]}><Input.TextArea maxLength={500} autoSize={{ minRows: 2, maxRows: 5 }} /></Form.Item>
        <Form.Item name="customerConfirmed" valuePropName="checked" rules={[{ validator: async (_, value) => {
          if (value !== true) throw new Error(t("请记录客户明确确认。"));
        } }]}><Checkbox>{t(source.preview.collectionAt ? "已向客户核对待回收物品、新回收时刻和不变的租期及费用，并记录明确确认"
          : "已向客户核对新地址、服务时地及原费用，并记录明确确认")}</Checkbox></Form.Item>
      </>}
    </Form>
  </Drawer>;
}
