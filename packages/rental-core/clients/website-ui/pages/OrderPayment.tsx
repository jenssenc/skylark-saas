/** 原单支付及续租核款。待核引用跨标签保留，只在核清本笔终态后释放。 */
import { useEffect, useRef, useState } from "react";
import { safeDocumentHref, type ClientOrderView } from "@rental-os/shared";
import { sessionApi } from "../data/authClient";
import { knownMoney } from "../data/money";
import { websiteBrowser, websiteStorage } from "../host";
import { useSite } from "../SiteContext";
import { checkPaymentIntent, paymentPosted, paymentReference, readOrderBalance,
  type OrderBalance, type PaymentIntent, type PaymentReference } from "./order-payment";

type Props = { order: ClientOrderView; scope: string; current(): boolean; reload(): void; personal: boolean };

export function OrderPayment({ order, scope, current, reload, personal }: Props) {
  const { language, t } = useSite(), en = language === "en";
  const key = "rental:order:payment:v1:" + scope;
  const [view, setView] = useState<OrderBalance>();
  const [methods, setMethods] = useState<string[]>([]);
  const [pending, setPending] = useState<PaymentReference | null>();
  const [intent, setIntent] = useState<PaymentIntent>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState(false);
  const active = useRef(false), writing = useRef(false);
  const live = () => active.current && current();
  const cash = (amount?: number) => knownMoney(amount, order.currency) ?? (en ? "Unconfirmed" : "待核");
  useEffect(() => {
    active.current = true;
    let stopped = false;
    const withdraw = () => {
      stopped = true; active.current = false;
      setView(undefined); setIntent(undefined); setPending(undefined); setMethods([]); setError(true); setBusy(false);
    };
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key === key) withdraw();
    };
    const hidden = () => { if (document.hidden) withdraw(); };
    window.addEventListener("storage", changed);
    window.addEventListener("pagehide", withdraw);
    document.addEventListener("visibilitychange", hidden);
    hidden();
    void Promise.all([readOrderBalance(order), sessionApi.paymentCapabilities().catch(() => null)])
      .then(([original, caps]) => {
        if (stopped || !live()) return;
        setView(original);
        if (caps?.realPaymentEnabled === true && Array.isArray(caps.methods) && Array.isArray(caps.instruments)
          && caps.instruments.includes("rental")) setMethods(caps.methods.filter(m => m === "alipay" || m === "wechat_pay"));
        setPending(paymentReference(key));
      }).catch(() => { if (!stopped && live()) setError(true); })
      .finally(() => { if (!stopped && live()) setBusy(false); });
    return () => {
      active.current = false; stopped = true;
      window.removeEventListener("storage", changed);
      window.removeEventListener("pagehide", withdraw);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [key, order]);

  async function run(request?: PaymentReference) {
    if (!live() || !view || busy || writing.current || pending === undefined || !websiteBrowser.locks) return;
    const original = request ?? pending;
    if (!original || request && pending) return;
    writing.current = true;
    setBusy(true); setError(false); setIntent(undefined);
    try {
      await websiteBrowser.locks.request(key, { ifAvailable: true }, async lock => {
        const storage = websiteStorage();
        const verify = (ref: PaymentReference | null) => {
          if (!lock || !live() || document.hidden || JSON.stringify(paymentReference(key)) !== JSON.stringify(ref))
            throw new Error("payment_owner");
        };
        verify(pending);
        let balance = await readOrderBalance(order);
        verify(pending);
        if (request) {
          if (request.action === "payment" ? !methods.includes(request.method) || !balance.canPay || balance.funding.rental.due !== view.funding.rental.due
            : !personal || !balance.canActivate || balance.extension?.id !== request.id) throw new Error("payment_basis");
          if (balance.extension?.id !== view.extension?.id) throw new Error("extension_changed");
          storage.setItem(key, JSON.stringify(request));
          verify(request); setPending(request);
        }
        if (original.action === "activate") {
          if (request) {
            const result = await sessionApi.activateExtension(order.id, original.id);
            if (result.order?.id !== order.id || result.extension?.orderId !== order.id || result.extension.id !== original.id
              || result.extension.status !== "effective") throw new Error("extension_unknown");
          } else {
            const found = balance.extensions.find(row => row.id === original.id);
            if (!found || !["effective", "cancelled", "expired"].includes(found.status)) throw new Error("extension_unknown");
          }
        } else {
          const receipt = request ? await sessionApi.createPaymentIntent(order.id, {
            instrument: "rental", method: original.method, expectedAmount: balance.funding.rental.due, expectedCurrency: order.currency
          }, original.key) : await sessionApi.paymentIntentReceipt(order.id, original.key);
          verify(original);
          let payment = checkPaymentIntent(receipt, original.method, order);
          if (!request && payment.status === "pending" && !payment.paidAt) {
            const refreshed = await sessionApi.refreshPaymentIntent(order.id, payment.intentId);
            verify(original);
            payment = checkPaymentIntent(refreshed, original.method, order, payment);
          }
          balance = await readOrderBalance(order);
          verify(original); setView(balance);
          const ended = !payment.paidAt && (payment.status === "failed" || payment.status === "closed");
          if (!ended && !paymentPosted(balance, payment)) { setIntent(payment); return; }
        }
        verify(original);
        storage.removeItem(key);
        if (storage.getItem(key) !== null) throw new Error("payment_reference");
        reload();
      });
    } catch {
      if (live()) {
        setError(true);
        try { setPending(paymentReference(key)); } catch { setPending(undefined); }
      }
    } finally { writing.current = false; if (live()) setBusy(false); }
  }

  const due = view?.funding.rental.due, extension = view?.extension;
  const allowed = !busy && !error && !!websiteBrowser.locks && pending === null;
  const url = intent?.checkoutUrl;
  const canOpen = () => live() && !busy && !!view?.canPay && intent?.status === "pending" && !intent.paidAt
    && methods.includes(intent.method) && intent.amount === due && Date.parse(intent.expiresAt) > Date.now()
    && !!url && !!safeDocumentHref(url) && (/^https:\/\//i.test(url) || /^\/(?!\/)/.test(url));
  return <>
    <h3>{t("payTitle")}</h3>
    {view && <dl>
      <div><dt>{view.credit ? (en ? "On account" : "账期应收") : (en ? "Rent and fees due" : "租金及费用待付")}</dt><dd>{cash(due)}</dd></div>
      {extension && <div><dt>{en ? "Requested renewal charge" : "续租申请金额"}</dt><dd>{cash(extension.payableAmount)}</dd></div>}
      {extension && <div><dt>{en ? "Deposit due" : "押金待补"}</dt><dd>{cash(view.funding.deposit.due)}</dd></div>}
      {extension && <div><dt>{en ? "Preauthorization held / required" : "预授权已冻结 / 要求"}</dt>
        <dd>{cash(view.funding.preauthorization.balance)} / {cash(view.funding.preauthorization.requiredAmount)}</dd></div>}
      <div><dt>{en ? "Deposit received" : "押金实收"}</dt><dd>{cash(view.funding.deposit.collected)}</dd></div>
      <div><dt>{en ? "Net deposit applied" : "押金净抵扣"}</dt><dd>{cash(view.funding.deposit.captured)}</dd></div>
      <div><dt>{en ? "Total deposit refunded" : "押金累计实退"}</dt><dd>{cash(view.funding.deposit.refunded)}</dd></div>
      <div><dt>{en ? "Including refunds of applied deposit" : "其中已抵扣押金实退"}</dt>
        <dd>{cash(view.funding.deposit.captureRefunded)}</dd></div>
      <div><dt>{en ? "Deposit balance held" : "押金余额"}</dt><dd>{cash(view.funding.deposit.balance)}</dd></div>
    </dl>}
    {view && <p>{en
      ? "Total deposit refunds include remaining-balance and applied-deposit refunds. Applied-deposit refunds are included in that total and reduce the net amount applied. A missing breakdown in older records remains unverified."
      : "押金累计实退包含余额退回与抵扣实退，其中抵扣实退已计入累计实退并冲减净抵扣。旧版缺少拆分时保留待核。"}</p>}
    {view && !view.real && <p>{en ? "Simulation only. Online collection is unavailable." : "当前为演练账，不能在线收款。"}</p>}
    {extension && <p>{en ? "Renewal requested through " : "申请续租至 "}{new Date(extension.newEndAt).toISOString().slice(0, 16).replace("T", " ")} UTC
      {en ? ". The original return time applies until activation." : "。生效前仍按原归还时间办理。"}</p>}
    {due === 0 && <p role="status">{en ? "No rent or fees due. Do not pay again." : "租金及费用已无待付，请勿重复付款。"}</p>}
    {extension && !view?.secured && <p>{en ? "Check the deposit and preauthorization with the merchant." : "请向商户核对押金及预授权。"}</p>}
    {busy && <p role="status">{en ? "Checking the original order…" : "正在核对原订单…"}</p>}
    {error && <p className="form-error" role="alert">{en ? "Unconfirmed. Check the original record before continuing." : "结果待核，请核对原记录，勿重复付款或申请。"}</p>}
    {!busy && !websiteBrowser.locks && <p>{en ? "This browser can only view the order." : "当前浏览器仅支持查看，请向商户核对原单。"}</p>}
    {allowed && view?.canPay && (methods.length ? <div className="payment-actions">
      {methods.map(method => (method === "alipay" || method === "wechat_pay") && <button key={method} type="button" className="button button-dark"
        onClick={() => void run({ action: "payment", key: crypto.randomUUID(), method })}>
        {method === "alipay" ? t("payAlipay") : t("payWechat")} · {cash(due)}</button>)}
    </div> : <p>{t("payUnavailable")}</p>)}
    {allowed && personal && extension && view.canActivate && <button type="button" className="button button-dark"
      onClick={() => void run({ action: "activate", id: extension.id })}>{en ? "Verify funds and activate renewal" : "核款并生效续租"}</button>}
    {pending && <>
      <p role="status">{pending.action === "activate" ? (en ? "Check the original renewal." : "请核对原续租申请。")
        : intent?.paidAt || intent?.status === "paid" || intent?.status === "funding_failed"
          ? (en ? "Payment received by the provider. Verify posting before paying again." : "渠道已确认付款，请核对入账，勿重复付款。")
          : (en ? "Check the original payment. Do not start another payment." : "原支付单待核，请勿另开支付单。")}</p>
      {canOpen() && <a className="button button-dark button-block" href={url} target="_blank" rel="noreferrer"
        onClick={event => { try { if (canOpen() && JSON.stringify(paymentReference(key)) === JSON.stringify(pending)) return; } catch { /* 不打开失效链接 */ }
          event.preventDefault(); setIntent(undefined); setError(true); }}>{t("payGo")} · {cash(intent?.amount)}</a>}
      <button type="button" className="button button-outline" disabled={busy || !websiteBrowser.locks} onClick={() => void run()}>
        {pending.action === "payment" ? (en ? "Check original payment" : "核对原支付单") : (en ? "Check original renewal" : "核对续租结果")}</button>
    </>}
    <button type="button" className="text-button" disabled={busy} onClick={reload}>{en ? "Refresh original order" : "刷新原订单状态"}</button>
    {!!due && view?.canPay && <p>{t("paySettleNote")}</p>}
  </>;
}
