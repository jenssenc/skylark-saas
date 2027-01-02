/** 建议仅冻结原调拨表单。用户确认实际调出后才沿原调拨执行，恢复复用原号与原引用账。 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { UnsavedChangesGuard, useCorePageHost } from "@rental-os/platform-admin/core";
import { formSnapshotFingerprint } from "@rental-os/platform-admin/forms";
import { ActionButton, Alert, App, Button, Checkbox, Drawer, Form, Input, RecordDetailStack, RecordFacts, SaveButton } from "@rental-os/platform-admin/ui";
import { ASSET_TRANSFER_READ_CODES, type ForecastAdvice, type ForecastAdvicePreparation, type ForecastTransferPreparation,
  type RentalAssetTransferOptions, type RentalAssetTransferReceipt } from "@rental-os/rental-core";
import { isValidTimeZone } from "@rental-os/rental-core/business-day";
import { createRentalForecastClient } from "@rental-os/rental-core/clients/forecast";
import { createAssetTransferRecovery } from "../catalog/asset-transfer-operation";
import { useRentalCatalogPageContext } from "../catalog/page-context";
import { RENTAL_CATALOG_PAGES } from "../catalog/pages";
import { rentalOrderSessionIdentity, type RentalOrderPageContext } from "../orders/page-context";
import { useOrderEditor } from "../orders/useOrderEditor";
import { useAdviceText } from "./advice-messages";
import { validAdvice } from "./useForecastAdvice";

type Props = { value: ForecastAdvice; preparation: ForecastAdvicePreparation; target: ForecastTransferPreparation;
  context: RentalOrderPageContext; scope: string; assertAdvice(): void };
type Receipt = Exclude<RentalAssetTransferReceipt, { status: "unknown" }>;

export function ForecastTransferPreparationForm({ value, preparation, target, context, scope, assertAdvice }: Props) {
  const catalog = useRentalCatalogPageContext();
  const host = useCorePageHost();
  const { t } = useAdviceText();
  const [options, setOptions] = useState<RentalAssetTransferOptions>();
  const [receipt, setReceipt] = useState<Receipt>();
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const [, redraw] = useState(0);
  const active = useRef(false);
  const generation = useRef(0);
  const running = useRef<object | undefined>(undefined);
  const source = useRef(options);
  source.current = options;
  const permitted = () => {
    const session = context.getSession();
    const locations = session.user?.locationScope;
    return document.visibilityState !== "hidden" && session.sessionVerified && session.authenticated
      && !session.user?.isSaasAdmin && rentalOrderSessionIdentity(session, context.runtime.currentSessionEpoch()) === scope
      && catalog.currentScopeKey() === catalog.scopeKey && ASSET_TRANSFER_READ_CODES.some(code => session.hasPermission(code))
      && (locations?.mode !== "selected" || [target.prefill.fromLocationId, target.prefill.toLocationId]
        .every(id => locations.locationIds.includes(id)));
  };
  const check = () => { if (!active.current || !permitted()) throw new DOMException("Aborted", "AbortError"); assertAdvice(); };
  const canWrite = () => permitted() && context.getSession().hasPermission("rental-core:asset:transfer:dispatch");
  const live = useRef({ check });
  live.current = { check };
  const recovery = useMemo(() => {
    let storage: Storage | undefined;
    let locks: LockManager | undefined;
    try { storage = window.localStorage; locks = navigator.locks; } catch { /* 原调拨仍可按权核对。 */ }
    return createAssetTransferRecovery({ scopeKey: catalog.operationScopeKey, storage, locks, api: catalog.api,
      assertCurrent: () => live.current.check(), changed: () => { if (active.current) redraw(n => n + 1); } });
  }, [catalog.operationScopeKey, catalog.api]);
  const clear = () => {
    generation.current++; running.current = undefined; source.current = undefined;
    setOptions(undefined); setReceipt(undefined); setProblem(""); setBusy(false);
  };
  useLayoutEffect(() => { active.current = true; return () => { active.current = false; generation.current++; }; }, []);
  useEffect(() => {
    const hidden = () => { if (document.visibilityState === "hidden") clear(); };
    const changed = (event: StorageEvent) => { if (event.key === null || event.key === recovery.key) { clear(); redraw(n => n + 1); } };
    document.addEventListener("visibilitychange", hidden); window.addEventListener("pagehide", clear); window.addEventListener("storage", changed);
    return () => {
      document.removeEventListener("visibilitychange", hidden); window.removeEventListener("pagehide", clear); window.removeEventListener("storage", changed);
    };
  }, [recovery.key]);
  const saved = recovery.read();
  const ownPending = saved.pending?.operationId === target.operationId && saved.pending.targetId === target.prefill.assetId
    && saved.pending.action === "dispatch" && saved.pending.expectedRevision === target.prefill.expectedRevision;
  const matches = (result: Receipt) => result.action === "dispatch" && result.operationId === target.operationId
    && (result.status === "committed" ? !!result.objectId && result.revision === target.prefill.expectedRevision + 1
      : result.targetId === target.prefill.assetId && result.expectedRevision === target.prefill.expectedRevision);
  const perform = async (work: (current: () => void) => Promise<void>) => {
    check();
    if (running.current) throw new Error(t("正在核对原调拨，请稍候。"));
    const version = generation.current;
    const current = () => { check(); if (version !== generation.current) throw new DOMException("Aborted", "AbortError"); };
    const request = {};
    running.current = request; setBusy(true); setProblem("");
    try { await work(current); }
    catch (error) {
      current(); source.current = undefined; setOptions(undefined);
      const failure = error as { response?: { status?: number }; status?: number } | undefined;
      const status = failure?.response?.status ?? failure?.status;
      if (status === 401 || status === 403 || status === 404) setReceipt(undefined);
      setProblem(t("原调拨读取或办理待核，请核对原准备、权限及原操作号。"));
      throw error;
    } finally { if (running.current === request) { running.current = undefined; if (active.current) setBusy(false); } }
  };
  const stillPrepared = async (current: () => void) => {
    current();
    if (!canWrite() || Date.parse(preparation.expiresAt) <= Date.now() || Date.parse(value.expiresAt) <= Date.now())
      throw new Error(t("准备期限已过，请核对原号；不能用此准备另建申请。"));
    const api = createRentalForecastClient({ request: (path, request) => context.requestOriginal(path, {
      method: request.method === "GET" ? "get" : "post", data: request.data, retryAuthentication: false
    }) });
    const fresh = await api.advice.detail(value.adviceId);
    current();
    if (!validAdvice(fresh, value.locationId) || fresh.adviceId !== value.adviceId || fresh.revision !== value.revision
      || fresh.adviceHash !== value.adviceHash || formSnapshotFingerprint(fresh.preparation) !== formSnapshotFingerprint(preparation)
      || Date.parse(fresh.expiresAt) <= Date.now()) throw new Error(t("建议操作权限或原版本已变化。"));
  };
  const sourceFor = async (current: () => void) => {
    const next = await catalog.api.assetTransferOptions();
    current();
    const asset = next.assets?.find(row => row.id === target.prefill.assetId);
    if (!asset || next.assets.filter(row => row.id === target.prefill.assetId).length !== 1
      || !isValidTimeZone(next.timeZone) || asset.locationId !== target.prefill.fromLocationId
      || next.locations.filter(row => row.id === target.prefill.toLocationId).length !== 1)
      throw new Error(t("原准备与当前权属、地点、型号或数量不一致，请重新核对。"));
    return next;
  };
  const recover = () => perform(async current => {
    if (!ownPending) throw new Error(t("请先核对原调拨操作"));
    const result = await recovery.recover();
    current();
    if (result.status === "unknown" || !matches(result)) throw new Error(t("调拨原操作仍待核对，请保留原键"));
    setReceipt(result); source.current = undefined; setOptions(undefined);
  });
  const open = () => perform(async current => {
    await stillPrepared(current);
    const result = await catalog.api.assetTransferReceipt(target.operationId, "dispatch", target.prefill.assetId);
    current();
    if (result.status !== "unknown") {
      if (!matches(result)) throw new Error(t("建议操作权限或原版本已变化。"));
      setReceipt(result); return;
    }
    const next = await sourceFor(current);
    source.current = next; setOptions(next);
  });
  const submit = (original: RentalAssetTransferOptions, fields: { reason: string; confirmed: boolean }) => perform(async current => {
    if (source.current !== original || fields.confirmed !== true || !fields.reason?.trim()) throw new Error(t("请确认车辆实际调出或到达"));
    await stillPrepared(current);
    const fresh = await sourceFor(current);
    const selectedAsset = (input: RentalAssetTransferOptions) => input.assets.find(row => row.id === target.prefill.assetId);
    if (fresh.timeZone !== original.timeZone || formSnapshotFingerprint(selectedAsset(fresh)) !== formSnapshotFingerprint(selectedAsset(original)))
      throw new Error(t("原准备与当前权属、地点、型号或数量不一致，请重新核对。"));
    const result = await recovery.execute("dispatch", target.prefill.assetId, target.prefill.expectedRevision, () => {
      current();
      if (!canWrite() || source.current !== original || Date.parse(preparation.expiresAt) <= Date.now()
        || Date.parse(value.expiresAt) <= Date.now()) throw new Error(t("建议操作权限或原版本已变化。"));
    }, () => catalog.api.dispatchAssetTransfer({ ...target.prefill, operationId: target.operationId, reason: fields.reason.trim(), confirmed: true }), target.operationId);
    current();
    if (result.status === "unknown" || !matches(result)) throw new Error(t("调拨原操作仍待核对，请保留原键"));
    setReceipt(result); source.current = undefined; setOptions(undefined);
  });
  const canOpenOriginal = () => host.pages.has(corePageKey("rental", RENTAL_CATALOG_PAGES.transfers.id))
    && host.canAccess("rental", RENTAL_CATALOG_PAGES.transfers.permissions);
  if (!permitted()) return <Alert type="warning" title={t("建议操作权限或原版本已变化。")}/>;
  const expired = Date.parse(preparation.expiresAt) <= Date.now() || Date.parse(value.expiresAt) <= Date.now();
  return <RecordDetailStack>
    <Alert type="info" title={t("准备保留原实物与两端地点，实际调出须明确确认。目的地库存按原签收恢复。")} />
    {problem && <Alert type="warning" title={problem} />}
    {(saved.blocked || saved.unavailable) && <Alert type="warning" title={t("当前浏览器无法可靠保存调拨原操作")} />}
    {saved.pending && <Alert type="warning" title={t("调拨原操作仍待核对，请保留原键")} description={saved.pending.operationId}
      action={ownPending ? <ActionButton intent="review" label={t("核对原操作")} pending={busy} disabled={saved.blocked || saved.unavailable} onAction={recover} /> : undefined} />}
    {receipt && <Alert type={receipt.status === "committed" ? "success" : "warning"} title={t(receipt.status === "committed" ? "原调拨已登记" : "原调拨已拒绝")}
      description={receipt.operationId + " · " + (receipt.status === "committed" ? receipt.objectId : receipt.message)}
      action={receipt.status === "committed" && canOpenOriginal() ? <Button onClick={() => {
        check();
        const page = RENTAL_CATALOG_PAGES.transfers;
        if (!canOpenOriginal()) return;
        host.navigate(resolveCorePageLocation(host.pages, { coreId: "rental", pageId: page.id }) + "?"
          + new URLSearchParams({ assetId: target.prefill.assetId, transferId: receipt.objectId }));
      }}>{t("读取原调拨单")}</Button> : undefined} />}
    {expired && <Alert type="warning" title={t("准备期限已过，请核对原号；不能用此准备另建申请。")}/>}
    {!expired && !receipt && !value.effect?.originalRevision && canWrite() && <ActionButton label={t("打开原调出确认")}
      pending={busy} disabled={!!saved.pending || saved.blocked || saved.unavailable} onAction={open} />}
    {options && <TransferEditor key={target.operationId} options={options} target={target} busy={busy} disabled={expired || !!saved.pending || saved.blocked || saved.unavailable || !canWrite()}
      submit={fields => submit(options, fields)} close={() => { check(); source.current = undefined; setOptions(undefined); }} />}
  </RecordDetailStack>;
}

function TransferEditor({ options, target, busy, disabled, submit, close }: {
  options: RentalAssetTransferOptions; target: ForecastTransferPreparation; busy: boolean; disabled: boolean;
  submit(fields: { reason: string; confirmed: boolean }): Promise<void>; close(): void;
}) {
  const { t } = useAdviceText();
  const { message, modal } = App.useApp();
  const [form] = Form.useForm<{ reason: string; confirmed: boolean }>();
  const editor = useOrderEditor({ form, identity: target.operationId, disabled: disabled || busy, onSave: submit,
    onError: error => message.error(error instanceof Error ? t(error.message) : t("请核对办理内容")) });
  const saveForm = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  const dismiss = () => editor.dismiss(() => {
    if (!editor.dirty) return close();
    modal.confirm({ title: t("放弃本次编辑？"), okText: t("放弃"), cancelText: t("继续编辑"), onOk: () => editor.dismiss(close) });
  });
  const asset = options.assets.find(row => row.id === target.prefill.assetId);
  const destination = options.locations.find(row => row.id === target.prefill.toLocationId);
  return <Drawer open destroyOnHidden title={t("打开原调出确认")} onClose={dismiss}
    footer={<SaveButton label={t("确认实际调出")} form={saveForm} pending={editor.busy} disabled={disabled || busy}
      onSave={editor.submit} onActionError={editor.onActionError} />}>
    <UnsavedChangesGuard dirty={editor.dirty} busy={editor.busy} />
    <RecordFacts items={[
      { key: "asset", label: t("车辆或资产"), value: [asset?.assetNo, asset?.itemGroupName, target.prefill.assetId].filter(Boolean).join(" · "), wide: true },
      { key: "from", label: t("原调出地点"), value: (asset?.locationName ?? "") + " · " + target.prefill.fromLocationId, wide: true },
      { key: "to", label: t("原调入地点"), value: (destination?.name ?? "") + " · " + target.prefill.toLocationId, wide: true },
      { key: "arrival", label: t("原预计到达（UTC）"), value: target.prefill.plannedArrivalAt ?? t("待核实") },
      { key: "operation", label: t("原操作号"), value: target.operationId, wide: true }
    ]} />
    <Form form={form} layout="vertical" {...editor.formProps} preserve={false} disabled={disabled || busy || editor.busy}
      onValuesChange={(changed, values) => { editor.formProps.onValuesChange?.(changed, values); if (!("confirmed" in changed)) form.setFieldValue("confirmed", false); }}>
      <Form.Item name="reason" label={t("操作原因")} rules={[{ required: true, whitespace: true, max: 500 }]}><Input.TextArea maxLength={500} autoSize={{ minRows: 2, maxRows: 6 }} /></Form.Item>
      <Form.Item name="confirmed" valuePropName="checked" rules={[{ validator: async (_, value) => {
        if (value !== true) throw new Error(t("请确认车辆实际调出或到达"));
      } }]}><Checkbox>{t("确认车辆实际调出，来源地点库存将持续占用直至签收或确认返源。")}</Checkbox></Form.Item>
    </Form>
  </Drawer>;
}
