/** 原订单本人的费用确认和异议。商户调整、原回应和实际收付款分别展示。 */
import { useEffect, useRef, useState } from "react";
import type { ClientFeeResponseReceipt } from "@rental-os/rental-core/clients/website";
import { knownMoney } from "../data/money";
import { websiteBrowser } from "../host";
import { Receipt } from "./SiteIcon";
import { feeId, feeReferences, readFeeReceipt, readOrderFees, sendFeeResponse, validFeeKey,
  type FeeDecision, type FeeReference, type OrderFee } from "./order-fee-response";

type Props = { orderId: string; currency?: string; scope: string; en: boolean; canRespond: boolean; current(): boolean };
type Draft = { item: OrderFee; action: FeeDecision | "lookup"; text: string };
const time = (at: string) => <time dateTime={at}>{at.replace("T", " ").replace("Z", " UTC")}</time>;
const title = (entry: OrderFee, en: boolean) => entry.stage === "pickup" ? (en ? "Pickup" : "领取检查") : (en ? "Return" : "归还检查");
const label = (value: OrderFee["responseStatus"], en: boolean) => ({
  pending: en ? "Awaiting your response" : "待你回应", confirmed: en ? "Confirmed" : "已确认",
  disputed: en ? "Disputed" : "已提出异议", not_required: en ? "Reduced to zero" : "已调零，无需回应"
})[value];

function FeeHistory({ item, en }: { item: OrderFee; en: boolean }) {
  if (!item.history.length && !item.adjustments.length) return null;
  return <details className="fee-history">
    <summary>{en ? "Responses and adjustments" : "回应和复核记录"}</summary>
    {item.history.length > 0 && <><h4>{en ? "Responses" : "历次回应"}</h4><ol>
      {item.history.map((row, i) => <li key={i}>{time(row.respondedAt)} · {label(row.decision, en)}<p>{row.reason}</p></li>)}
    </ol></>}
    {item.adjustments.length > 0 && <><h4>{en ? "Merchant reviews" : "商户复核"}</h4><ol>
      {item.adjustments.map((row, i) => <li key={i}>{time(row.adjustedAt)} · {knownMoney(row.fromAmount, item.currency)} → {knownMoney(row.toAmount, item.currency)}
        <p>{row.reason}</p></li>)}
    </ol></>}
  </details>;
}

export function OrderFees({ orderId, currency, scope, en, canRespond, current }: Props) {
  const key = "rental:order:fees:v1:" + scope;
  const [rows, setRows] = useState<OrderFee[]>();
  const [pending, setPending] = useState<FeeReference[]>();
  const [draft, setDraft] = useState<Draft>();
  const [receipt, setReceipt] = useState<ClientFeeResponseReceipt>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<"list" | "result" | "changed">();
  const running = useRef(false), revision = useRef(0);
  const sync = () => { try { setPending(feeReferences(key)); } catch { setPending(undefined); } };
  useEffect(() => {
    const clear = () => {
      revision.current++; running.current = false;
      setRows(undefined); setDraft(undefined); setReceipt(undefined); setBusy(false); setProblem(undefined);
    };
    const changed = (event: StorageEvent) => {
      if (event.key !== key && event.key !== null) return;
      clear(); sync(); setProblem("changed");
    };
    const visibility = () => { if (document.hidden) clear(); else if (current()) sync(); };
    clear(); sync();
    window.addEventListener("storage", changed);
    window.addEventListener("pagehide", clear);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      revision.current++; window.removeEventListener("storage", changed);
      window.removeEventListener("pagehide", clear);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [key, current]);

  async function run(action?: Draft | FeeReference) {
    if (running.current || !current() || document.hidden) return;
    const version = ++revision.current;
    const active = () => version === revision.current && current();
    running.current = true; setBusy(true); setDraft(undefined); setProblem(undefined); setReceipt(undefined);
    let reading = !action;
    try {
      if (action) {
        let result: ClientFeeResponseReceipt;
        if ("operationKey" in action) result = await readFeeReceipt(orderId, key, action, active);
        else {
          const { item, text, action: choice } = action;
          if (!rows?.includes(item)) throw Error("fee_stale");
          if (choice === "lookup") result = await readFeeReceipt(orderId, key, { inspectionId: item.inspectionId,
            exceptionIndex: item.exceptionIndex, operationKey: text.trim() }, active);
          else {
            if (!canRespond || item.responseStatus === "not_required") throw Error("fee_read_only");
            result = await sendFeeResponse(orderId, key, item, choice,
              text.trim() || (choice === "confirmed" ? (en ? "I confirm this fee." : "我已核对并确认这笔费用。") : ""), active, sync);
          }
        }
        if (!active()) return;
        setReceipt(result);
        if (result.status === "unknown") return;
      }
      reading = true;
      setRows(undefined);
      const list = await readOrderFees(orderId, currency);
      if (active()) setRows(list);
    } catch {
      if (active()) { setRows(undefined); setProblem(reading ? "list" : "result"); }
    } finally {
      if (active()) { running.current = false; setBusy(false); sync(); }
    }
  }

  if (!current()) return null;
  const writable = canRespond && !!currency && !!pending && !!websiteBrowser.locks && typeof globalThis.crypto?.randomUUID === "function";
  const edit = (item: OrderFee, action: Draft["action"]) => {
    if (running.current || !current()) return;
    setDraft({ item, action, text: "" }); setReceipt(undefined); setProblem(undefined);
  };
  const refLabel = (ref: FeeReference) => ref.inspectionId + " · " + (en ? "Item " : "异常项 ") + (ref.exceptionIndex + 1) + " · " + ref.operationKey;
  return <section className="order-section order-fees" aria-busy={busy}>
    <h2><Receipt aria-hidden="true" />{en ? "Inspection fees" : "检查费用与异议"}</h2>
    <button type="button" className="button button-outline" disabled={busy} onClick={() => void run()}>
      {rows ? (en ? "Refresh fees" : "刷新费用") : (en ? "View fees and respond" : "查看费用和回应")}
    </button>
    {busy && <p role="status">{en ? "Checking your order…" : "正在核对原订单…"}</p>}
    {problem && <p className="form-error" role="alert">{problem === "changed"
      ? (en ? "This order was updated in another tab. Refresh the fees." : "其他页面的操作已变化，请重新读取费用。")
      : problem === "list" ? (en ? "Could not verify your latest fees. Refresh to try again." : "暂时无法核对当前费用，请重新读取。")
      : (en ? "Could not verify this response. Check its reference before continuing." : "暂时无法核实回应，请按原操作号查询，勿重复提交。")}</p>}
    {receipt && <div role="status" className="fee-result"><strong>{receipt.status === "committed"
      ? <>{en ? "Original response" : "原回应"} · {label(receipt.decision, en)} · {time(receipt.respondedAt)}</>
      : receipt.status === "rejected" ? (en ? "The fee changed. This response was declined. Review the latest amount." : "费用依据已变化，本次回应已拒绝。请核对最新金额。")
      : (en ? "No verified receipt yet. Keep the reference and check again." : "原回应仍待核。请保留操作号再查询，勿重复提交。")}</strong><small>{refLabel(receipt)}</small></div>}
    {pending?.map(ref => <div key={feeId(ref)} className="fee-result">
      <span>{en ? "Response awaiting verification" : "回应结果待核"}</span><small>{refLabel(ref)}</small>
      <button type="button" className="button button-outline" disabled={busy} onClick={() => void run(ref)}>{en ? "Check original response" : "核对原回应"}</button>
    </div>)}
    {rows?.length === 0 && <p role="status">{en ? "No inspection fees to display." : "当前没有可查看的检查费用。"}</p>}
    {!!rows?.length && <p>{en ? "Confirming a fee does not make a payment." : "确认费用不会扣款。实际收付请看订单账目。"}</p>}
    {rows?.map(item => {
      const { responseStatus: status } = item, amount = knownMoney(item.amount, item.currency);
      const saved = pending?.some(ref => feeId(ref) === feeId(item));
      const open = draft?.item === item ? draft : undefined;
      const ready = writable && !!item.responseVersion && /^[a-f0-9]{64}$/.test(item.responseVersion);
      const needsResponse = status === "pending";
      const lookup = open?.action === "lookup", dispute = open?.action === "disputed";
      return <article className="fee-item" key={feeId(item)}>
        <div className="fee-heading"><h3>{item.description || item.code}</h3><strong>{amount}</strong></div>
        <small>{title(item, en)} · {item.inspectionId} · {en ? "Item " : "异常项 "}{item.exceptionIndex + 1}</small>
        <div>{label(status, en)}{item.reviewedAt && <> · {en ? "Reviewed" : "核定于"} {time(item.reviewedAt)}</>}</div>
        {status === "disputed" && <p>{en ? "Waiting for the merchant to review your dispute." : "正在等待商户复核异议。"}</p>}
        <FeeHistory item={item} en={en} />
        {needsResponse && !saved && !ready && <p>{en ? "View only. Verify access and the latest fee before responding." : "当前只可查看，请核对会员权限、浏览器支持和最新费用版本。"}</p>}
        {!saved && !open && <div className="payment-actions">
          {needsResponse && ready && <button type="button" className="button button-dark" disabled={busy} onClick={() => edit(item, "confirmed")}>{en ? "Confirm fee" : "确认费用"}</button>}
          {needsResponse && ready && <button type="button" className="button button-outline" disabled={busy} onClick={() => edit(item, "disputed")}>{en ? "Dispute" : "提出异议"}</button>}
          <button type="button" className="button button-outline" disabled={busy} onClick={() => edit(item, "lookup")}>{en ? "Find a response" : "查询原回应"}</button>
        </div>}
        {open && <form onSubmit={event => { event.preventDefault(); void run(open); }}>
          {open.action === "confirmed" && <p>{en ? "This keeps the following fee on your order" : "确认后订单将保留这笔费用"} · <strong>{amount}</strong></p>}
          <label className="full-field">{lookup ? (en ? "Original reference" : "原操作号") : dispute ? (en ? "Reason for dispute" : "异议原因") : (en ? "Confirmation note (optional)" : "确认说明（选填）")}
            {lookup ? <input autoFocus required maxLength={191} autoComplete="off" value={open.text} onChange={e => setDraft({ ...open, text: e.target.value })} />
              : <textarea autoFocus rows={3} maxLength={1000} required={dispute} value={open.text} onChange={e => setDraft({ ...open, text: e.target.value })} />}
          </label>
          <div className="payment-actions">
            <button type="submit" className="button button-dark" disabled={busy || (lookup ? !validFeeKey(open.text.trim()) : !ready || dispute && !open.text.trim())}>
              {lookup ? (en ? "Check receipt" : "核对收据") : dispute ? (en ? "Submit dispute" : "提交异议") : (en ? "Confirm " : "确认 ") + amount}
            </button>
            <button type="button" className="button button-outline" disabled={busy} onClick={() => setDraft(undefined)}>{en ? "Cancel" : "取消"}</button>
          </div>
        </form>}
      </article>;
    })}
  </section>;
}
