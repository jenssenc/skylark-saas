/** 管理端线下处置独立于模拟资金。失去响应后只按原键读取资金流水，余额变化不能作为登记成功的依据。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { InputNumber } from "antd";
import { formatRentalMoney, rentalCurrencySymbol, type RentalFundingBalance, type RentalFundingEvent, type RentalOrder } from "@rental-os/rental-core";
import { roundMoney } from "@rental-os/rental-core/money";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, App, Button, Checkbox, Form, Input, Modal, Select } from "@rental-os/platform-admin/ui";
import { createRentalOrderApi } from "./client";
import { rentalOrderSessionIdentity, rentalOrderSessionScope, useRentalOrderContext } from "./page-context";
import { createRentalReturnReferences, type ReturnOperationReference } from "./return-operation-reference";
import { canReadOfflineProof, dispositionInput, dispositionLimit, dispositionRejection, offlineSources, sameOfflineReceipt, validProofId,
  type Disposition, type OfflineAccount, type OfflineValues } from "./offline-funding";
import { OrderPaymentProof } from "./OrderPaymentProof";
import { useOrderEditor } from "./useOrderEditor";
import styles from "./OrderDetail.module.css";

const methods = { offline_cash: "线下现金", offline_transfer: "线下转账" };
const knownMethod = (row: RentalFundingEvent) => row.paymentMethod === "offline_cash" || row.paymentMethod === "offline_transfer";
type Action = Disposition["action"];
type Props = { order: RentalOrder; account: OfflineAccount; funding: RentalFundingBalance; loading: boolean; refresh(): Promise<void> };

export function OfflineFundingActions({ order, account, funding, loading, refresh }: Props) {
  const context = useRentalOrderContext(), { session, runtime } = context;
  const { t, locale } = useLocale(), { message } = App.useApp();
  const [form] = Form.useForm<OfflineValues>();
  const [action, setAction] = useState<Action>();
  const [verified, setVerified] = useState<{ eventId: string; ref: ReturnOperationReference }>();
  const [notice, setNotice] = useState("");
  const [uploading, setUploading] = useState(false);
  const [, redraw] = useState(0);
  const sourceId = Form.useWatch("sourceEventId", form);
  const scope = rentalOrderSessionScope(session), identity = rentalOrderSessionIdentity(session, runtime.currentSessionEpoch());
  const lockKey = "rental:offline-funding:" + scope + ":" + order.id;
  const active = useRef(false), latest = useRef({ funding, loading });
  latest.current = { funding, loading };
  useLayoutEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => {
    const changed = () => redraw(n => n + 1);
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, []);
  const check = () => {
    const current = context.getSession();
    if (!active.current || !scope || !current.authenticated || !current.sessionVerified || !current.hasPermission("rental-os:order:settle")
      || current.user?.isSaasAdmin || current.tenant?.tenantId !== order.tenantId
      || rentalOrderSessionIdentity(current, runtime.currentSessionEpoch()) !== identity)
      throw new DOMException(t("登录或订单范围已变化"), "AbortError");
  };
  const journal = createRentalReturnReferences(context.references);
  let storage: Storage | undefined, legacyStorage: Storage | undefined, locks: LockManager | undefined;
  try { storage = window.localStorage; legacyStorage = window.sessionStorage; locks = navigator.locks; } catch { /* 无法保留原键时只读。 */ }
  const read = () => {
    // 旧退押办理曾将原键保存在当前标签页。先核完该笔，再开始跨标签页共用的新办理。
    if (account === "deposit") {
      const legacy = journal.readReturnOperation(legacyStorage, scope, order.id, account);
      if (legacy.pending || legacy.blocked) return { ...legacy, storage: legacyStorage };
    }
    return { ...journal.readReturnOperation(storage, scope, order.id, account), storage };
  };
  const { pending, blocked } = read();
  const canReadProof = canReadOfflineProof(session);
  const sources = offlineSources(order, session, funding, account);
  const receipts = sources.filter(knownMethod);
  const captures = account === "deposit" ? offlineSources(order, session, funding, account, "capture_refund").filter(knownMethod) : [];
  const returning = action === "capture_refund";
  const choices = returning ? captures : action === "capture" ? sources : receipts;
  const selected = choices.find(row => row.id === sourceId);
  const limit = dispositionLimit(funding, account, action ?? "refund");
  const max = selected ? Math.min(limit, returning ? selected.captureSource?.remaining ?? 0 : selected.amount) : limit;
  const rental = account === "rental";
  const title = (mode: Action) => t(rental ? "确认线下退租金" : mode === "capture" ? "确认押金抵扣"
    : mode === "capture_refund" ? "登记已退抵扣款" : "确认线下退押");
  const money = (amount: number) => formatRentalMoney(amount, order.currency);
  const showMethod = (row: RentalFundingEvent) => row.paymentMethod && knownMethod(row) ? t(methods[row.paymentMethod]) : t("待核实");
  const close = () => { setAction(undefined); setNotice(""); form.resetFields(); };
  const open = (mode: Action) => {
    check();
    setNotice("");
    setAction(mode);
  };
  const observed = async (ref: ReturnOperationReference, event: RentalFundingEvent | undefined) => {
    if (!event || !(await sameOfflineReceipt(ref, event, session))) throw new Error(t("尚未核实原线下流水，请稍后按原操作号再查"));
    check();
    const state = read();
    if (state.pending?.key !== ref.key) throw new Error(t("原操作已变化，请重新核对"));
    journal.clearReturnOperation(state.storage, ref);
    setVerified({ eventId: event.id, ref });
    if (action) close();
    message.success(t("已核实原操作") + " · " + money(event.amount) + " · " + event.id);
    try { await refresh(); }
    catch { if (active.current) message.warning(t("线下处置已记录，请重新读取资金核对余额")); }
  };
  const recover = async () => {
    check();
    const original = read().pending;
    if (!pending || !original || pending.key !== original.key) throw new Error(t("原操作已变化，请重新核对"));
    const value = await context.api.fundingEvents(order.id);
    check();
    const rows = value.events.filter(row => row.idempotencyKey === original.key);
    await observed(original, value.orderId === order.id && value.balanceBasis === "real" && rows.length === 1 ? rows[0] : undefined);
  };

  const submit = async (values: OfflineValues) => {
    check();
    if (!locks || !storage || !action || uploading || !canReadOfflineProof(context.getSession())
      || !selected || selected.id !== values.sourceEventId || values.confirmed !== true
      || !validProofId.test(values.evidenceFileAssetId.trim()) || !values.reason.trim() || values.reason.trim().length > 500
      || !(values.amount > 0 && values.amount <= max) || roundMoney(values.amount) !== values.amount)
      throw new Error(t("请核对原实收、凭证编号、金额和原因"));
    const proof: Disposition = { action, sourceEventId: selected.id, evidenceFileAssetId: values.evidenceFileAssetId.trim() };
    if (proof.evidenceFileAssetId === verified?.ref.funding?.evidenceFileAssetId)
      throw new Error(t("该凭证已关联处置记录，请核对原操作"));
    const input = dispositionInput(account, action, selected, values);
    await locks.request(lockKey, { ifAvailable: true }, async lock => {
      check();
      if (!lock) throw new Error(t("其他页面正在核对这笔订单的线下资金"));
      const state = read();
      if (state.blocked || state.pending) throw new Error(t("请核对原线下处置流水"));
      const fresh = await context.api.fundingEvents(order.id);
      check();
      const source = offlineSources(order, session, fresh, account, action).find(row => row.id === selected.id);
      if (latest.current.loading || latest.current.funding !== funding || !source || source.amount !== selected.amount
        || source.captureSource?.depositEventId !== selected.captureSource?.depositEventId
        || source.captureSource?.remaining !== selected.captureSource?.remaining
        || source.paymentMethod !== selected.paymentMethod || dispositionLimit(fresh, account, action) !== limit
        || fresh.events.length !== funding.events.length) {
        await refresh();
        throw new Error(t("原实收或余额已变化，请刷新并重新核对"));
      }
      const ref = await journal.retainReturnOperation(storage, scope, order.id, account, { ...input, action }, proof);
      try {
        check();
        if (latest.current.loading || latest.current.funding !== funding) throw new Error(t("原实收或余额已变化，请刷新并重新核对"));
      } catch (error) {
        // 尚未发出资金命令，不能留下一个永远查不到的原操作。
        journal.clearReturnOperation(storage, ref);
        throw error;
      }
      const api = createRentalOrderApi(context.requestOriginal);
      const data = { ...input, idempotencyKey: ref.key };
      let event: RentalFundingEvent;
      try {
        event = action === "capture" ? await api.captureFunding(order.id, data) : await api.refundFunding(order.id, data);
      } catch (error) {
        check();
        const reason = dispositionRejection(error);
        if (reason) {
          journal.clearReturnOperation(storage, ref);
          throw new Error(t(reason));
        }
        throw new Error(t("请核对原线下处置流水"));
      }
      await observed(ref, event);
    });
  };
  const editor = useOrderEditor({ form, identity: action && JSON.stringify([identity, order.id, account, action]),
    disabled: loading || uploading || blocked || !!pending || !canReadProof,
    onSave: async values => {
      setNotice("");
      try { await submit(values); }
      catch (error) {
        check();
        if (read().pending) close();
        else {
          form.setFieldValue("confirmed", false);
          setNotice(error instanceof Error ? error.message : t("请核对原线下处置流水"));
        }
        throw error;
      } finally { if (active.current) redraw(n => n + 1); }
    }
  });
  const ready = !loading && !editor.busy && !uploading;
  const canRefund = dispositionLimit(funding, account, "refund") > 0 && receipts.length > 0;
  const canCapture = !rental && dispositionLimit(funding, account, "capture") > 0 && sources.length > 0;
  const canReturnCapture = captures.length > 0 && dispositionLimit(funding, account, "capture_refund") > 0;
  if (!session.hasPermission("rental-os:order:settle")) return null;
  if (pending && !editor.busy && !uploading) return <Alert type="warning" title={t("请核对原线下处置流水")}
    description={<div className={styles.proofControls}>
      <span>{t("原操作号")} · {pending.key}</span>
      {canReadProof && pending.funding && <><span>{t("原资金流水号")} · {pending.funding.sourceEventId}</span>
        <span>{t("凭证引用")} · {pending.funding.evidenceFileAssetId}</span></>}
      <ActionButton label={t("核对原结果")} disabled={loading} onAction={async () => {
        try {
          if (locks) await locks.request(lockKey, recover);
          else await recover();
        } catch (error) { setNotice(t("尚未核实原线下流水，请稍后按原操作号再查")); throw error; }
      }} />
      {notice && <span role="status">{notice}</span>}
    </div>} />;
  if (!canRefund && !canCapture && !canReturnCapture && !action && !verified) return null;
  if (!canReadProof) return <span className={styles.note}>{t("核实线下处置需要本单凭证读取权限")}</span>;
  if (blocked || !locks) return <Alert type="warning" title={t("当前浏览器无法可靠保留线下处置原操作")} />;
  return <>
    {verified && <Alert type="success" title={t("已核实原操作")}
      description={<div className={styles.proofControls}>
        <span>{t("处置流水号")} · {verified.eventId}</span>
        {verified.ref.funding && <><span>{t("原资金流水号")} · {verified.ref.funding.sourceEventId}</span>
          <span>{t("凭证引用")} · {verified.ref.funding.evidenceFileAssetId}</span></>}
      </div>} />}
    {canRefund && <Button disabled={!ready} onClick={() => open("refund")}>{title("refund")}</Button>}
    {canCapture && <Button disabled={!ready} onClick={() => open("capture")}>{title("capture")}</Button>}
    {canReturnCapture && <Button disabled={!ready} onClick={() => open("capture_refund")}>{title("capture_refund")}</Button>}
    <Modal presentation="side" open={!!action} title={title(action ?? "refund")} destroyOnHidden
      onCancel={() => { if (!uploading) editor.dismiss(close); }} closable={!uploading && !editor.busy} cancelButtonProps={{ disabled: uploading || editor.busy }}
      confirmLoading={editor.busy} okText={t("核实并登记")} onConfirm={editor.confirm} okButtonProps={{ disabled: !ready || !selected || max <= 0 }}>
      <div className={styles.stack}>
        <Alert type="warning" showIcon title={t(returning ? "只登记已退回的抵扣款，不发起转账，押金余额保持不变。"
          : rental ? "只登记已在线下实际退回的租金，本操作不会划款。" : "仅登记已完成的线下退押或核准抵扣，本操作不会划款。")}
          description={order.orderNo + " · " + t(returning ? "本次登记上限" : rental ? "待退款" : "押金余额")
            + " " + money(returning ? max : rental ? limit : funding.deposit.balance)} />
        {notice && <Alert type="error" title={notice} />}
        <Form name={"order-offline-" + account} form={form} layout="vertical" disabled={!ready} clearOnDestroy
          initialValues={{ sourceEventId: choices.length === 1 ? choices[0].id : undefined, confirmed: false }}
          {...editor.formProps} onValuesChange={(changed, values) => {
          if (!("confirmed" in changed)) form.setFieldValue("confirmed", false);
          if ("sourceEventId" in changed) form.setFieldValue("amount", undefined);
          editor.formProps.onValuesChange?.(changed, values);
        }}>
          <Form.Item name="sourceEventId" label={t(returning ? "原抵扣流水号" : rental ? "原线下租金实收" : "原线下押金实收")} rules={[{ required: true }]}>
            <Select showSearch={{ optionFilterProp: "label" }} placeholder={t(returning ? "选择原抵扣流水" : "选择原实收流水")}
              options={choices.map(row => ({ value: row.id,
                label: [new Date(row.at).toLocaleString(locale), showMethod(row), money(row.amount), row.id].join(" · ") }))} />
          </Form.Item>
          {selected && <p className={styles.location}>{t(returning ? "原抵扣流水号" : "原资金流水号")} · {selected.id}<br />
            {returning && selected.captureSource && <>{t("原收押流水号")} · {selected.captureSource.depositEventId}<br />
              {t("本笔未退抵扣款")} · {money(selected.captureSource.remaining)}<br /></>}
            {t(returning ? "原抵扣金额" : "原实收金额")} · {money(selected.amount)}{action !== "capture" && <> · {t("退款方式")} · {showMethod(selected)}</>}</p>}
          <Form.Item name="amount" label={t(action === "capture" ? "抵扣金额" : "退款金额")} extra={t("原笔剩余额度及凭证使用情况以提交时核验为准。")}
            rules={[{ required: true }, { validator: async (_, amount) => {
              if (!(amount > 0 && amount <= max) || roundMoney(amount) !== amount) throw new Error(t("请填写精确到分且不超过原实收和当前余额的金额"));
            } }]}>
            <InputNumber disabled={!ready || !selected} step={0.01} prefix={rentalCurrencySymbol(order.currency)} style={{ width: "100%" }} />
          </Form.Item>
          <Form.Item name="evidenceFileAssetId" label={t("已完成的本单线下凭证引用")} rules={[{ required: true, pattern: validProofId, message: t("请输入本单已完成的原凭证编号") }]}>
            <OrderPaymentProof orderId={order.id} disabled={!ready} onBusy={setUploading} check={check} />
          </Form.Item>
          <Form.Item name="reason" label={t("操作原因")} rules={[{ required: true, whitespace: true, max: 500 }]}>
            <Input.TextArea rows={3} maxLength={500} />
          </Form.Item>
          <Form.Item name="confirmed" valuePropName="checked" rules={[{ validator: async (_, yes) => {
            if (yes !== true) throw new Error(t("请确认实际线下处置"));
          } }]}>
            <Checkbox>{t(returning ? "已核对原抵扣、收押和本单退款凭证，确认抵扣款已按原方式退回。"
              : rental ? "已核对原收款和本单退款凭证，确认租金已按原方式在线下退回。" : "已核实实际退押或批准的应收抵扣，并核对本单凭证")}</Checkbox>
          </Form.Item>
        </Form>
      </div>
    </Modal>
  </>;
}
