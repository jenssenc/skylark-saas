/** 手工寄送只登记实际发运与交寄。客户签收及仓库验收沿原检查，不从运单推断库存恢复。 */
import { rentalRecordRead, useRentalOrderContext } from "./page-context";
import { carrierParcelItems, useCarrierParcel } from "./useCarrierParcel";
import { useOrderEditor } from "./useOrderEditor";
import { FileSearchOutlined, UploadOutlined } from "@rental-os/platform-admin/ui";
import type { CreateRentalCarrierShipmentEventRequest, RentalCarrierShipmentEvent, RentalOrder } from "@rental-os/rental-core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Card, Descriptions, Space, Timeline } from "antd";
import { ActionButton, Alert, App, Button, Checkbox, DataTableStatus, DatePicker, Form, Input, RecordDisclosure,
  SaveButton, Upload } from "@rental-os/platform-admin/ui";
import type { UploadFile, UploadProps } from "antd";
import dayjs from "dayjs";
import { useState } from "react";
import { useLocale } from "@rental-os/platform-admin/locale";

type EvidenceFile = UploadFile<{ id: string; mimeType: string }>;
type Fields = { carrierName: string; trackingNumber: string; occurredAt: dayjs.Dayjs; confirmed: boolean };

export function CarrierShipmentPanel({ order }: { order: RentalOrder }) {
  // 同一已挂载页面刷新到新修订时，不沿用旧清单的确认或上传凭证。
  return <Shipment key={JSON.stringify([order.id, order.updatedAt])} order={order} />;
}

function Shipment({ order }: { order: RentalOrder }) {
  const { message } = App.useApp();
  const context = useRentalOrderContext();
  const rentalCoreApi = context.api;
  const op = useCarrierParcel(order), queryScope = op.scopeKey;
  const { t } = useLocale();
  const queryClient = useQueryClient();
  const [form] = Form.useForm<Fields>();
  const [files, setFiles] = useState<EvidenceFile[]>([]);
  const events = useQuery({ ...rentalRecordRead, queryKey: ["rental-core", "carrier-shipment", order.id, queryScope], enabled: op.canRead(),
    queryFn: ({ signal }) => rentalCoreApi.carrierShipmentEvents(order.id, { signal }) });
  const timeline = op.canRead() && events.isSuccess && !events.isPlaceholderData && events.data.every(event =>
    event.orderId === order.id && event.tenantId === order.tenantId && event.workspaceId === context.session.currentWorkspaceId)
    ? events.data : undefined;
  const signed = timeline?.find(row => row.type === "customer_signed");
  const handoff = timeline?.find(row => row.type === "customer_handoff");
  const received = timeline?.find(row => row.type === "warehouse_received");
  const stage = timeline?.[0]?.billingStage;
  const verified = stage && timeline?.every(row => row.billingStage === stage);
  const nextType: CreateRentalCarrierShipmentEventRequest["type"] | undefined = !op.canWrite() || !timeline ? undefined
    : order.status === "ready_for_pickup" && !timeline.length ? "outbound_dispatched"
    : order.status === "renting" && signed && !handoff && verified && stage === "started" ? "customer_handoff" : undefined;
  const parcel = nextType ? carrierParcelItems(order, nextType) : [];
  const valid = !!parcel.length && parcel.every(row => row.orderId === order.id && row.itemGroupId && row.orderLineId
    && Number.isSafeInteger(row.quantity) && row.quantity > 0 && (!row.assetId || row.quantity === 1));
  const disabled = op.busy || op.blocked || !!op.pending || events.fetchStatus !== "idle" || !valid;
  const refresh = async () => {
    await Promise.all([queryClient.invalidateQueries({ queryKey: ["rental-core", "carrier-shipment", order.id] }),
      queryClient.invalidateQueries({ queryKey: ["rental-core", "order", order.id, queryScope], exact: true })]);
  };
  const done = async () => {
    op.check();
    setFiles([]);
    if (nextType && !op.pending) form.resetFields();
    message.success(t("承运里程碑已登记"));
    await refresh();
  };
  const failed = (error: unknown) => {
    if (!(error instanceof DOMException && error.name === "AbortError"))
      message.error(error instanceof Error && error.message || t("承运里程碑登记失败；请核对时间线与证据"));
  };
  const recover = async () => {
    try { await op.run(); await done(); } catch (error) { failed(error); }
  };

  const uploadEvidence: UploadProps["customRequest"] = async (options) => {
    try {
      const check = () => {
        op.check();
        if (!op.canWrite() || !editor.isCurrent(editor.key) || disabled) throw new DOMException(t("经营范围已变化"), "AbortError");
      };
      check();
      const file = options.file as File;
      const session = await op.protect(() => rentalCoreApi.createCarrierEvidenceUploadSession(order.id, {
        fileName: file.name, mimeType: file.type, sizeBytes: file.size, idempotencyKey: crypto.randomUUID()
      }));
      check();
      if (session.mode === "provider") {
        if (!session.uploadUrl) throw new Error(t("文件平台未返回上传地址"));
        // 预签名地址是第三方短时凭证；不用带 Authorization 的共享 axios 实例。
        const response = await fetch(session.uploadUrl, { method: "PUT", headers: session.uploadHeaders, body: file,
          credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" });
        if (!response.ok) throw new Error(t("承运凭证上传失败"));
      }
      check();
      const asset = await op.protect(() => rentalCoreApi.completeCarrierEvidenceUpload(order.id, session.sessionId));
      check();
      options.onSuccess?.({ id: asset.id, mimeType: asset.mimeType });
    } catch (error) {
      options.onError?.(error instanceof Error ? error : new Error(t("承运凭证上传失败")));
    }
  };

  const openEvidence = async (fileId: string) => {
    try {
      const file = await op.protect(() => rentalCoreApi.carrierEvidenceDownloadUrl(order.id, fileId));
      if (file.mode === "simulation") {
        message.info(t("开发模拟文件没有实际影像内容，配置云存储后可预览"));
        return;
      }
      window.open(file.downloadUrl, "_blank", "noopener,noreferrer");
    } catch (error) {
      message.error(error instanceof Error ? error.message : t("承运凭证读取失败"));
    }
  };

  const onSubmit = async (values: Fields) => {
    if (!nextType || disabled || values.confirmed !== true) throw new Error(t("请先逐项核对本次整单包裹"));
    const evidenceFileAssetIds = files.filter((file) => file.status === "done").map((file) => file.response?.id).filter((id): id is string => Boolean(id));
    if (!evidenceFileAssetIds.length || evidenceFileAssetIds.length !== files.length) throw new Error(t("请核对所有承运凭证均已上传"));
    if (!values.occurredAt.isValid() || !Number.isFinite(Date.parse(order.updatedAt)) || values.occurredAt.valueOf() < Date.parse(order.updatedAt))
      throw new Error(t("实际交接早于本单当前修订，无法用当前分配确认历史包裹。"));
    await op.record({ type: nextType, occurredAt: values.occurredAt.toISOString(), carrierName: values.carrierName.trim(),
      trackingNumber: values.trackingNumber.trim(), evidenceFileAssetIds,
      contents: { version: "carrier-parcel-1", orderUpdatedAt: new Date(order.updatedAt).toISOString(), confirmed: true,
        items: parcel.map(row => ({ allocationId: row.id, quantity: row.quantity })) } }, () => {
      if (!editor.isCurrent(editor.key)) throw new DOMException(t("经营范围已变化"), "AbortError");
    });
    await done();
  };
  const editor = useOrderEditor({ form, identity: nextType ? JSON.stringify([order.id, queryScope, order.updatedAt, nextType]) : undefined,
    disabled, onSave: onSubmit, onError: failed });

  const eventLabels: Record<RentalCarrierShipmentEvent["type"], string> = {
    outbound_dispatched: "已交承运商发出",
    customer_signed: "客户签收（开始计租）",
    customer_handoff: "客户交承运商（停止计租）",
    warehouse_received: "仓库已验收，可租数量以库存处置为准"
  };
  const timelineItems = (timeline ?? []).map((event) => ({
    color: event.type === "customer_signed" || event.type === "warehouse_received" ? "green" : "blue",
    children: <Space orientation="vertical" size={4}>
      <b>{t(eventLabels[event.type])}</b>
      <span>{dayjs(event.occurredAt).format("YYYY-MM-DD HH:mm:ss")} · {event.carrierName} · {event.trackingNumber}</span>
      {(event.type === "outbound_dispatched" || event.type === "customer_handoff") && (event.parcelContents
        ? <RecordDisclosure title={t("登记时的包裹清单")} description={t("原履约地点") + " · " + event.parcelContents.locationId}>
            {event.parcelContents.items.map(row => <div key={row.allocationId} style={{ overflowWrap: "anywhere" }}>
              {row.itemGroupId} × {row.quantity} · {row.allocationId}{row.assetId && " · " + row.assetId}
            </div>)}
          </RecordDisclosure>
        : <span className="muted">{t("本次登记没有可核的包裹清单")}</span>)}
      <Space wrap>{event.evidenceFileAssetIds.map((fileId) => <Button key={fileId} type="link" size="small" icon={<FileSearchOutlined />} onClick={() => openEvidence(fileId)}>{t("查看凭证")}</Button>)}</Space>
    </Space>
  }));

  if (!op.canRead()) return null;
  const needsReview = t("待核对");
  const inventory = !timeline ? needsReview : !timeline.length ? t("尚无发运记录") : !verified ? needsReview
    : received ? t("仓库已验收，可租数量以库存处置为准") : handoff || !signed ? t("在途占用") : t("客户持有");
  return <Card title={t("承运寄送履约")} extra={<ActionButton label={t("刷新")} variant="secondary" onAction={refresh}
    pending={events.isFetching} disabled={op.busy || editor.busy} />}>
    <Descriptions size="small" column={{ xs: 1, md: 3 }} items={[
      { key: "start", label: t("计租开始"), children: verified && signed && stage !== "awaiting_signature"
        ? dayjs(signed.occurredAt).format("YYYY-MM-DD HH:mm:ss") : verified && stage === "awaiting_signature" ? t("等待客户签收凭证") : needsReview },
      { key: "stop", label: t("计租停止"), children: verified && handoff && stage === "stopped"
        ? dayjs(handoff.occurredAt).format("YYYY-MM-DD HH:mm:ss") : verified ? t("等待客户交寄凭证") : needsReview },
      { key: "inventory", label: t("库存状态"), children: <DataTableStatus variant="soft" tone="info">{inventory}</DataTableStatus> }
    ]} />
    <Alert type="info" showIcon title={t("承运延误不计客户租金；时间或凭证无法核实则保持库存占用并人工处理。自营配送不属于承运寄送。")} style={{ margin: "12px 0" }} />
    {events.isError && <Alert type="error" showIcon title={t("承运时间线读取失败，请刷新后重试")} />}
    {timeline && (timelineItems.length ? <Timeline items={timelineItems} /> : <div className="muted">{t("暂无承运里程碑")}</div>)}
    {op.pending && !editor.busy && <Alert type="warning" showIcon title={t("承运登记结果待核，请保留原号")}
      description={<Space wrap><span>{op.pending.operationId}</span><ActionButton label={t("核对原操作")} variant="secondary"
        onAction={recover} pending={op.busy} disabled={op.blocked || op.busy} /></Space>} />}
    {op.blocked && (nextType || op.pending) && <Alert type="warning" title={t("无法可靠保存原操作")} />}
    {nextType && !valid && <Alert type="warning" title={t("原分配或数量不完整，请先核对配货。")}/>}
    {nextType && valid && (!op.pending || editor.busy) && <Card size="small" title={t(nextType === "outbound_dispatched" ? "登记发出运单" : "登记客户交寄揽收")}>
      <Form form={form} layout="vertical" disabled={editor.busy || disabled} {...editor.formProps} onValuesChange={(changed, values) => {
        editor.formProps.onValuesChange?.(changed, values);
        if (!("confirmed" in changed)) form.setFieldValue("confirmed", false);
      }}>
        <Form.Item name="carrierName" label={t("承运商")} rules={[{ required: true, whitespace: true }]}><Input maxLength={120} /></Form.Item>
        <Form.Item name="trackingNumber" label={t("运单号")} rules={[{ required: true, whitespace: true }]}><Input maxLength={191} /></Form.Item>
        <Form.Item name="occurredAt" label={t(nextType === "outbound_dispatched" ? "实际发出时间" : "承运商揽收时间")} rules={[{ required: true }]}><DatePicker showTime style={{ width: "100%" }} disabledDate={(date) => date.isAfter(dayjs(), "day")} /></Form.Item>
        <Form.Item label={t("运单或揽收凭证")} required>
          <Upload accept="image/jpeg,image/png,image/webp,application/pdf" multiple maxCount={5} fileList={files} customRequest={uploadEvidence}
            onChange={({ fileList }) => { setFiles(fileList as EvidenceFile[]); form.setFieldValue("confirmed", false); }}>
            <Button icon={<UploadOutlined />}>{t("上传凭证（图片或 PDF）")}</Button>
          </Upload>
        </Form.Item>
        <Form.Item label={t("本次整单包裹")}>
          <div>{nextType === "outbound_dispatched" ? order.fulfillmentLocationName : order.returnLocationName ?? order.fulfillmentLocationName}</div>
          {parcel.map(row => <div key={row.id} style={{ overflowWrap: "anywhere" }}>
            {row.name ?? row.itemGroupId} × {row.quantity} · {row.id}{row.assetId && " · " + (row.assetNo || row.assetId)}
          </div>)}
        </Form.Item>
        <Form.Item name="confirmed" valuePropName="checked" rules={[{ validator: async (_, value) => {
          if (value !== true) throw new Error(t("请先逐项核对本次整单包裹"));
        } }]}>
          <Checkbox disabled={editor.busy || disabled}>{t("已逐项核对包裹内的型号、实物、数量和交接凭证")}</Checkbox>
        </Form.Item>
        <SaveButton key={editor.key} form={form} disabled={disabled} pending={editor.busy || op.busy} label={t("登记里程碑")}
          onSave={editor.submit} onActionError={editor.onActionError} />
      </Form>
    </Card>}
  </Card>;
}
