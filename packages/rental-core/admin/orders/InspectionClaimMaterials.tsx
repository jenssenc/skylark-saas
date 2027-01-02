/** 原案件材料的受权查看、补件和本人披露。父级供给原订单、案件、会话范围及修订。 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Image, Space } from "antd";
import type { Dayjs } from "dayjs";
import { UnsavedChangesGuard } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, App, Button, Checkbox, DataTableStatus, DataTableText, DatePicker, Drawer, FileUpload,
  Form, Input, ListSection, RecordDetailStack, RecordDisclosure, RecordFacts, SaveButton, Select, Table,
  useCompactList, type FileUploadItem } from "@rental-os/platform-admin/ui";
import { assetProfileId, type InspectionClaimMaterial, type InspectionClaimMaterialCommand,
  type InspectionClaimMaterialsView } from "@rental-os/rental-core";
import { claimMaterialActions, claimMaterialProviders, useClaimMaterialText } from "./inspection-claim-material-messages";
import { materialSourceKey, useInspectionClaimMaterialUpload } from "./useInspectionClaimMaterialUpload";
import { useInspectionClaimMaterials, type ClaimMaterialsProps, type ClaimMaterialsWork } from "./useInspectionClaimMaterials";
import { useOrderEditor } from "./useOrderEditor";

type Edit = { action: InspectionClaimMaterialCommand["action"]; view: InspectionClaimMaterialsView; item?: InspectionClaimMaterial };
type Fields = { source?: string; fileAssetId?: string; providedBy?: InspectionClaimMaterial["providedBy"];
  occurred?: boolean; at?: Dayjs; retentionBasis?: string; reason: string; confirmed: boolean };

export function InspectionClaimMaterials(props: ClaimMaterialsProps) {
  const t = useClaimMaterialText();
  if (!assetProfileId.safeParse(props.orderId).success || !assetProfileId.safeParse(props.caseId).success
    || !props.scope || !Number.isSafeInteger(props.revision) || props.revision < 1)
    return <Alert type="warning" title={t("材料范围已变化，请重新读取。")} />;
  return <Materials key={JSON.stringify([props.orderId, props.caseId, props.scope, props.revision])} {...props} />;
}

function Materials(props: ClaimMaterialsProps) {
  const work = useInspectionClaimMaterials(props), { t, view } = work, { locale } = useLocale();
  const { compact, toggle } = useCompactList();
  const [edit, setEdit] = useState<Edit>();
  const [preview, setPreview] = useState<{ view: InspectionClaimMaterialsView; item: InspectionClaimMaterial; bytes: ArrayBuffer }>();
  const [reading, setReading] = useState(false), opening = useRef<object | undefined>(undefined);
  useEffect(() => { if (edit && view !== edit.view) setEdit(undefined); }, [edit, view]);
  useLayoutEffect(() => {
    opening.current = undefined;
    setReading(false);
    setPreview(current => current?.view === view && work.visible ? current : undefined);
    return () => { opening.current = undefined; };
  }, [view, work.visible]);
  const at = (value: string | null) => {
    if (!value || !Number.isFinite(Date.parse(value))) return t("待核实");
    return new Intl.DateTimeFormat(locale, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit",
      minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "shortOffset" }).format(new Date(value));
  };
  if (!work.visible) return <Alert type="warning" title={t("当前账号缺少案件原材料读取权限。")} />;
  const openEdit = (action: Edit["action"], item?: InspectionClaimMaterial) => {
    work.check();
    if (!view || work.snapshot.current !== view || work.busy || reading || work.pending || work.blocked
      || !work.canWrite(action, view) || item && !view.materials.includes(item)) return;
    setPreview(undefined); setEdit({ action, view, item });
  };
  const openMaterial = async (item: InspectionClaimMaterial) => {
    const current = work.ticket(), original = view;
    if (opening.current || !original || !original.materials.includes(item) || !item.available || !item.mediaType || !item.contentHash) return;
    const request = {};
    opening.current = request; setReading(true); setPreview(undefined);
    const check = () => {
      current();
      if (opening.current !== request || work.snapshot.current !== original) throw new DOMException("Aborted", "AbortError");
    };
    try {
      const bytes = await work.api.content(props.orderId, props.caseId, item.materialId); check();
      if (!(bytes instanceof ArrayBuffer) || bytes.byteLength !== item.sizeBytes || bytes.byteLength > 20 * 1024 * 1024)
        throw new Error(t("原件读取失败，请重新核对材料和权限。"));
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), n => n.toString(16).padStart(2, "0")).join("");
      check();
      if (hash !== item.contentHash) throw new Error(t("材料范围已变化，请重新读取。"));
      setPreview({ view: original, item, bytes });
    } catch (error) {
      check();
      if (error instanceof DOMException && error.name === "AbortError") throw error;
      work.invalidate();
      throw new Error(t("原件读取失败，请重新核对材料和权限。"));
    } finally {
      if (opening.current === request) { opening.current = undefined; setReading(false); }
    }
  };
  const materialFacts = (item: InspectionClaimMaterial) => <RecordFacts items={[
    { key: "id", label: t("材料编号"), value: item.materialId, wide: true },
    { key: "source", label: t("原检查与异常序号"), value: item.source.inspectionId + " / " + item.source.exceptionIndex, wide: true },
    { key: "kind", label: t("材料来源"), value: t(item.kind === "original" ? "原检查材料" : "补充材料") },
    { key: "by", label: t("材料提供方"), value: t(item.providedBy ? claimMaterialProviders[item.providedBy] : "待核实") },
    { key: "at", label: t("材料发生时间"), value: at(item.occurredAt) },
    { key: "uploaded", label: t("上传完成时间"), value: at(item.uploadedAt) },
    { key: "format", label: t("原文件格式与大小"), value: item.mediaType && item.sizeBytes != null
      ? item.mediaType + " · " + item.sizeBytes.toLocaleString(locale) + " B" : t("待核实") },
    { key: "hash", label: t("文件摘要"), value: item.contentHash ?? t("待核实"), wide: true },
    { key: "retention", label: t("保留依据"), value: item.retentionBasis ?? t("待核实"), wide: true },
    { key: "visibility", label: t("披露范围"), value: t(item.visibility === "order_customer" ? "已向订单本人披露" : "仅内部可见") }
  ]} />;
  const actions = (item: InspectionClaimMaterial) => <Space wrap>
    {item.available && <ActionButton variant="secondary" label={t("查看受控原件")} pending={reading} disabled={work.busy || !!edit
      || !work.context.readClaimMaterial} onAction={() => openMaterial(item)} />}
    {(item.available || item.visibility === "order_customer") && work.canWrite(item.visibility === "internal" ? "disclose" : "withdraw") && <Button
      disabled={work.busy || reading || !!work.pending || work.blocked || !!edit}
      onClick={() => openEdit(item.visibility === "internal" ? "disclose" : "withdraw", item)}>
      {t(claimMaterialActions[item.visibility === "internal" ? "disclose" : "withdraw"])}</Button>}
  </Space>;
  return <ListSection title={t("案件材料")} extra={<Space wrap>{view && toggle}
    <ActionButton variant="secondary" label={t(view ? "刷新案件材料" : "读取案件材料")}
      disabled={work.busy || reading || !!edit} pending={work.busy} onAction={work.refresh} />
    {view && work.canWrite("attach") && <Button disabled={work.busy || reading || !!edit || !!work.pending || work.blocked}
      onClick={() => openEdit("attach")}>{t("关联补充材料")}</Button>}
  </Space>}>
    <RecordDetailStack>
      {work.problem && <Alert type="warning" title={work.problem} />}
      {view?.attachmentStorageUnavailable && <Alert type="warning" title={t("当前存储无法核验补件原图，请先核对默认文件存储。已披露的材料仍可按权限撤回。")} />}
      {work.blocked && <Alert type="warning" title={t("材料原操作保存不可用，当前仅可查阅。")} />}
      {work.pending && <Alert type="warning" title={t(work.receipt?.operationId === work.pending.operationId
        ? "材料原结果已核实，请继续核对本机提交定位" : "尚未核清的材料操作")}
        description={t(claimMaterialActions[work.pending.action]) + " · " + work.pending.operationId}
        action={<ActionButton label={t("核对材料原操作")} disabled={work.busy || work.blocked || reading || !!edit}
          onAction={() => work.run()} />} />}
      {work.receipt && <Alert type={work.receipt.status === "committed" ? "success" : "warning"}
        title={t(work.receipt.status === "committed" ? "材料原操作已核实" : "材料原操作已拒绝")}
        description={<RecordFacts items={[
          { key: "operation", label: t("原操作号"), value: work.receipt.operationId, wide: true },
          { key: "action", label: t("动作"), value: t(claimMaterialActions[work.receipt.action]) },
          ...(work.receipt.status === "committed" ? [
            { key: "revision", label: t("案件修订"), value: work.receipt.revision },
            { key: "material", label: t("材料编号"), value: work.receipt.materialId, wide: true },
            { key: "at", label: t("登记时间"), value: at(work.receipt.recordedAt) }
          ] : [{ key: "reason", label: t("办理依据"), value: t(work.receipt.message), wide: true }]),
          ...(work.receipt.referenceCleanupPending ? [{ key: "reference", label: t("本机提交定位"),
            value: t("材料原结果已核实，本机定位清理待核。请保留原操作号并继续读取原结果。"), wide: true }] : [])
        ]} />} />}
      {view && <>
        {view.revision !== props.revision && <Alert type="info" title={t("本案已到修订 {revision}，当前材料沿该修订办理。", { revision: view.revision })} />}
        {!work.context.readClaimMaterial && <Alert type="warning" title={t("本宿主尚未提供案件原图读取。")} />}
        {!view.materials.length && <p>{t("当前范围暂无已关联材料。")}</p>}
        {!!view.materials.length && <Table rowKey="materialId" dataSource={view.materials} pagination={false} scroll={{ x: "max-content" }}
          compactRow={compact ? item => <RecordDetailStack>{materialFacts(item)}
            {!item.available && <Alert type="warning" title={t("原件缺失或冻结依据待核，暂不可查看或披露。")}
              description={item.visibility === "order_customer" ? t("本件仍有本人披露记录，可沿原记录停止披露。") : undefined} />}
            {actions(item)}<MaterialHistory item={item} at={at} />
          </RecordDetailStack> : undefined}
          columns={[
            { title: t("材料来源"), render: (_, item) => <DataTableText primary={t(item.kind === "original" ? "原检查材料" : "补充材料")}
              secondary={item.source.inspectionId + " / " + item.source.exceptionIndex} /> },
            { title: t("披露范围"), render: (_, item) => <DataTableStatus tone={item.available ? "neutral" : "warning"} variant="soft">
              {t(item.visibility === "order_customer" ? "已向订单本人披露" : "仅内部可见")}</DataTableStatus> },
            { title: t("上传完成时间"), render: (_, item) => at(item.uploadedAt) },
            { title: t("详情"), render: (_, item) => <RecordDisclosure title={t("详情")}>{materialFacts(item)}
              {!item.available && <Alert type="warning" title={t("原件缺失或冻结依据待核，暂不可查看或披露。")}
                description={item.visibility === "order_customer" ? t("本件仍有本人披露记录，可沿原记录停止披露。") : undefined} />}
              <MaterialHistory item={item} at={at} /></RecordDisclosure> },
            { title: t("操作"), render: (_, item) => actions(item) }
          ]} />}
      </>}
    </RecordDetailStack>
    {preview && preview.view === view && <Drawer open destroyOnHidden title={t("查看受控原件")} size={720}
      onClose={() => setPreview(undefined)}>
      <RecordDetailStack>{materialFacts(preview.item)}<MaterialImage key={preview.item.materialId} {...preview} />
        <Button onClick={() => setPreview(undefined)}>{t("关闭材料原件")}</Button></RecordDetailStack>
    </Drawer>}
    {edit && edit.view === view && <MaterialEditor work={work} edit={edit}
      close={() => setEdit(current => current === edit ? undefined : current)} />}
  </ListSection>;
}

function MaterialImage({ bytes, item }: { bytes: ArrayBuffer; item: InspectionClaimMaterial }) {
  const [image, setImage] = useState<{ bytes: ArrayBuffer; url: string }>();
  const t = useClaimMaterialText();
  useEffect(() => {
    const url = URL.createObjectURL(new Blob([bytes], { type: item.mediaType! }));
    setImage({ bytes, url });
    return () => URL.revokeObjectURL(url);
  }, [bytes, item.mediaType]);
  return image?.bytes === bytes ? <Image src={image.url} alt={t("原检查材料")} width="100%" preview={false} /> : null;
}

function MaterialHistory({ item, at }: { item: InspectionClaimMaterial; at(value: string | null): string }) {
  const t = useClaimMaterialText();
  if (!item.history.length) return null;
  return <RecordDisclosure title={t("材料办理历史")}>{item.history.map(step => <RecordFacts key={step.revision} items={[
    { key: "action", label: t("动作"), value: t(claimMaterialActions[step.action]) },
    { key: "revision", label: t("案件修订"), value: step.revision },
    { key: "at", label: t("登记时间"), value: at(step.recordedAt) },
    { key: "reason", label: t("办理依据"), value: step.reason, wide: true }
  ]} />)}</RecordDisclosure>;
}

function MaterialEditor({ work, edit, close }: { work: ClaimMaterialsWork; edit: Edit; close(): void }) {
  const { t } = work, { message, modal } = App.useApp(), { action, view, item } = edit;
  const [form] = Form.useForm<Fields>(), [files, setFiles] = useState<FileUploadItem[]>([]);
  const sourceKey = Form.useWatch("source", form), occurred = Form.useWatch("occurred", form);
  const source = view.sources.find(row => materialSourceKey(row.source) === sourceKey);
  const upload = useInspectionClaimMaterialUpload(work, view);
  useEffect(() => {
    if (action === "attach" && upload.pending) form.setFieldsValue({ source: materialSourceKey(upload.pending.source.source),
      confirmed: false, ...(upload.pending.phase === "completed" ? { fileAssetId: upload.pending.fileAssetId! } : {}) });
  }, [action, upload.pending?.operationId, upload.pending?.phase, upload.pending?.fileAssetId]);
  const disabled = work.busy || upload.busy || !!work.pending || work.blocked || !work.canWrite(action, view)
    || action === "attach" && (upload.blocked || !!upload.pending && upload.pending.phase !== "completed");
  const editor = useOrderEditor({ form, disabled, identity: JSON.stringify([view.orderId, view.caseId, view.sourceVersion, action, item?.materialId]),
    onError: error => message.error(error instanceof Error ? error.message : t("请核对原检查、材料及办理依据。")),
    onSave: async values => {
      if (!values.confirmed || !values.reason?.trim()) throw new Error(t("请核对原检查、材料及办理依据。"));
      const common = { operationId: crypto.randomUUID(), expectedRevision: view.revision, sourceVersion: view.sourceVersion,
        confirmed: true as const, reason: values.reason.trim() };
      let command: InspectionClaimMaterialCommand;
      if (action === "attach") {
        const chosen = view.sources.find(row => materialSourceKey(row.source) === values.source), fileAssetId = values.fileAssetId?.trim();
        if (!chosen || !fileAssetId || !values.providedBy || !values.retentionBasis?.trim() || !upload.canAttach(fileAssetId, chosen)
          || values.occurred && !values.at?.isValid()) throw new Error(t("请核对原检查、材料及办理依据。"));
        command = { ...common, action, source: chosen.source, fileAssetId, providedBy: values.providedBy,
          occurredAt: values.occurred ? values.at!.toISOString() : null, retentionBasis: values.retentionBasis.trim() };
      } else {
        if (!item) throw new Error(t("请核对原检查、材料及办理依据。"));
        if (action === "disclose") {
          if (!item.available || !item.contentHash) throw new Error(t("请核对原检查、材料及办理依据。"));
          command = { ...common, action, materialId: item.materialId, recipient: "order_customer", contentHash: item.contentHash };
        } else command = { ...common, action, materialId: item.materialId };
      }
      const result = await work.run(command, view);
      if (result.status === "rejected") throw new Error(t(result.message));
      close();
      return result;
    }
  });
  const boundForm = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  const dismiss = () => {
    if (upload.busy) return;
    editor.dismiss(() => {
      if (!editor.dirty) return close();
      modal.confirm({ title: t("放弃本次编辑？"), okText: t("放弃"), cancelText: t("继续编辑"), onOk: () => editor.dismiss(close) });
    });
  };
  const required = [{ required: true, whitespace: true, max: 1000 }];
  return <Drawer open destroyOnHidden title={t(claimMaterialActions[action])} size={620} onClose={dismiss}
    footer={<SaveButton label={t(claimMaterialActions[action])} form={boundForm} onSave={editor.submit}
      pending={editor.busy || work.busy} disabled={disabled} onActionError={editor.onActionError} />}>
    <UnsavedChangesGuard dirty={editor.dirty} busy={editor.busy || upload.busy || work.busy} />
    <RecordDetailStack>
      <RecordFacts items={[
        { key: "order", label: t("原订单"), value: view.orderId, wide: true },
        { key: "case", label: t("案件修订"), value: view.caseId + " · " + view.revision, wide: true },
        ...(item ? [{ key: "material", label: t("材料编号"), value: item.materialId, wide: true },
          { key: "hash", label: t("文件摘要"), value: item.contentHash ?? t("待核实"), wide: true }] : [])
      ]} />
      <Alert type={action === "withdraw" ? "warning" : "info"} title={t(action === "attach" ? "补件上传完成后仍须确认关联本案。"
        : action === "disclose" ? "材料披露后，订单本人可在本人订单查看该份原图。"
          : "停止披露后，本人入口不再提供该材料；已查看的内容仍须按原保留依据处理。")} />
      <Form form={form} layout="vertical" {...editor.formProps} disabled={editor.busy || work.busy || upload.busy || !!work.pending}
        initialValues={{ occurred: false }} onValuesChange={(changed, all) => {
          editor.formProps.onValuesChange?.(changed, all);
          if (!Object.hasOwn(changed, "confirmed")) form.setFieldValue("confirmed", false);
        }}>
        {action === "attach" && <>
          <Form.Item name="source" label={t("原检查与异常序号")} rules={[{ required: true }]}>
            <Select placeholder={t("选择本案原检查异常")} disabled={upload.busy || !!upload.pending} options={view.sources.map(row => ({
              value: materialSourceKey(row.source), label: row.source.inspectionId + " / " + row.source.exceptionIndex + " · "
                + t(row.stage === "pickup" ? "领取检查" : "归还检查") + " · " + row.locationId
            }))} />
          </Form.Item>
          {source && <RecordFacts items={[{ key: "stage", label: t("原检查阶段与地点"), value:
            t(source.stage === "pickup" ? "领取检查" : "归还检查") + " · " + source.locationId, wide: true }]} />}
          <FileUpload label={t(upload.pending ? "继续上传原文件" : "选择补件图片")} description={t("JPEG 或 PNG，最大 20 MiB。")}
            accept="image/jpeg,image/png" multiple={false} maxSize={20 * 1024 * 1024} value={files} onChange={setFiles}
            disabled={!source || upload.busy || upload.blocked || work.busy || !!work.pending
              || !!upload.pending && !["create_attempted", "registered"].includes(upload.pending.phase)}
            onUpload={async (file, options) => { if (source) await upload.start(source, file, options.signal); }} />
          {upload.notice && <Alert type="info" title={upload.notice} />}
          {upload.pending && <Alert type="warning" title={t(upload.pending.phase === "completed" ? "原上传已完成，待关联本案。" : "原上传待核")}
            description={upload.pending.operationId + (upload.pending.sessionId ? " · " + upload.pending.sessionId : "")}
            action={upload.pending.phase !== "completed" && <ActionButton label={t("核对并完成原上传")} disabled={upload.busy || work.busy || !!work.pending}
              onAction={upload.recover} />} />}
          <Form.Item name="fileAssetId" label={t("原上传文件编号")} rules={[{ required: true, whitespace: true, max: 191 }]}>
            <Input maxLength={191} disabled={upload.busy || !!upload.pending} />
          </Form.Item>
          <Form.Item name="providedBy" label={t("材料提供方")} rules={[{ required: true }]}><Select options={Object.entries(claimMaterialProviders)
            .map(([value, label]) => ({ value, label: t(label) }))} /></Form.Item>
          <Form.Item name="occurred" valuePropName="checked"><Checkbox>{t("发生时点已核实")}</Checkbox></Form.Item>
          {occurred ? <Form.Item name="at" label={t("发生时间（设备时区）")} rules={[{ required: true }]}><DatePicker showTime needConfirm showNow={false}
            format="YYYY-MM-DD HH:mm:ss" /></Form.Item> : <p>{t("发生时点未知时保留待核。")}</p>}
          <Form.Item name="retentionBasis" label={t("保留依据")} rules={required}><Input.TextArea maxLength={1000} autoSize={{ minRows: 2, maxRows: 6 }} /></Form.Item>
        </>}
        <Form.Item name="reason" label={t("办理依据")} rules={required}><Input.TextArea maxLength={1000} autoSize={{ minRows: 2, maxRows: 6 }} /></Form.Item>
        <Form.Item name="confirmed" valuePropName="checked" rules={[{ validator: async (_, value) => {
          if (value !== true) throw new Error(t("请核对原检查、材料及办理依据。"));
        } }]}><Checkbox>{t("已核对材料、披露范围和办理依据")}</Checkbox></Form.Item>
      </Form>
    </RecordDetailStack>
  </Drawer>;
}
