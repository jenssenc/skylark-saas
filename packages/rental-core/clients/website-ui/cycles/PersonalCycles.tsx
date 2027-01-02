/** 个人按原空间查周期协议并确认原版本，资金办理仍回原订单。隐藏和失权撤去旧投影。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import type { RentalCycleAgreement, RentalCyclePage, RentalCycleReceipt, RentalCycleRenewalPreview } from "@rental-os/rental-core/clients/website";
import { cycleRenewalEnd as renewableThrough, currentCycleReschedule } from "@rental-os/rental-core/clients/website";
import { useAuth } from "../AuthContext";
import { useSite } from "../SiteContext";
import { orderPath, PersonalWorkspace } from "../components/PersonalWorkspace";
import { AuthError, captureCustomerHostSession, cycleApi } from "../data/authClient";
import { knownMoney } from "../data/money";
import { validId } from "../waitlist/entry";
import { readTime } from "../waitlist/DemandEditor";
import { cycleDate, CycleDetails, RenewalTerms, RescheduleTerms } from "./CycleDetails";
import { cycleLoginPath } from "./entry";
import { useCycleConfirmation, type PersonalTermination } from "./useCycleConfirmation";
import { PersonalCycleTermination } from "./PersonalCycleTermination";
import "../waitlist/waitlist.css";
type Owner = NonNullable<ReturnType<typeof captureCustomerHostSession>>;

async function previewRenewal(view: RentalCycleAgreement, newEndAt: string) {
  const query = { agreementId: view.agreementId, revision: view.revision, planHash: view.planHash, newEndAt };
  const result = await cycleApi.renewal(query);
  if (result.agreementId !== query.agreementId || result.revision !== query.revision || result.planHash !== query.planHash
    || result.orderId !== view.orderId || result.currency !== view.currency || result.originalEndAt !== renewableThrough(view)
    || result.newEndAt !== newEndAt || !(Date.parse(result.newEndAt) > Date.parse(result.originalEndAt))
    || !/^[a-f0-9]{64}$/u.test(result.previewHash) || typeof result.paymentRequired !== "boolean"
    || ![result.rentalAmount, result.payableAmount, result.depositDelta, result.preAuthDelta].every(Number.isFinite)
    || !result.periods?.length || result.periods[0].startAt !== result.originalEndAt
    || result.periods[result.periods.length - 1].endAt !== newEndAt) throw new Error("cycle_scope");
  return result;
}

export function PersonalCycles() {
  const { session } = useAuth(), { tenantCode, href, language } = useSite();
  const [ready, setReady] = useState(false), [params] = useSearchParams(), location = useLocation();
  useEffect(() => { setReady(true); }, []);
  if (!ready) return <p role="status">{language === "en" ? "Checking your service…" : "正在核对所属服务…"}</p>;
  const owner = captureCustomerHostSession();
  if (!owner?.current() || owner.tenantCode !== tenantCode || owner.customerId !== session?.customer.customerId
    || owner.workspaceCode !== session.workspace?.workspaceCode) return <Link className="button button-dark" to={href(cycleLoginPath(params, true))}>
      {language === "en" ? "Sign in again and return" : "重新登录并返回"}</Link>;
  return <PersonalWorkspace><Agreements key={owner.identity + location.key} owner={owner} /></PersonalWorkspace>;
}

function Agreements({ owner }: { owner: Owner }) {
  const { href, language } = useSite(), en = language === "en", navigate = useNavigate();
  const [params] = useSearchParams(), agreementId = params.get("agreementId"), page = Number(params.get("page") ?? 1);
  const [view, setView] = useState<RentalCycleAgreement>(), [list, setList] = useState<RentalCyclePage>();
  const [terminationReceipt, setTerminationReceipt] = useState<RentalCycleReceipt>();
  const confirmedTermination = useRef<RentalCycleReceipt | undefined>(undefined);
  const [loading, setLoading] = useState(false), [error, setError] = useState(""), [revision, update] = useState(0);
  const [accepted, setAccepted] = useState(false), [wholePeriod, setWholePeriod] = useState(false), [expired, setExpired] = useState(false);
  const [proposed, setProposed] = useState(""), [offer, setOffer] = useState<RentalCycleRenewalPreview>();
  const [enterpriseAccepted, acceptEnterprise] = useState(false);
  const resetOffer = () => { setOffer(undefined); setAccepted(false); setWholePeriod(false); acceptEnterprise(false); };
  const lifetime = useRef({ active: false, generation: 0 }), currentView = useRef(view);
  currentView.current = view;
  const command = useCycleConfirmation(owner);
  useLayoutEffect(() => { lifetime.current.active = true; return () => { lifetime.current.active = false; lifetime.current.generation++; }; }, []);
  const current = (generation: number) => lifetime.current.active && generation === lifetime.current.generation && owner.current() && !document.hidden;
  const clear = (keepReceipt = false) => {
    lifetime.current.generation++; currentView.current = undefined;
    setView(undefined); setList(undefined); setProposed(""); resetOffer(); setLoading(false);
    if (!keepReceipt) { confirmedTermination.current = undefined; setTerminationReceipt(undefined); }
  };
  const fail = (failure: unknown) => {
    if (failure instanceof Error && failure.message === "cycle_termination_refused") {
      clear(); update(n => n + 1);
      setError(en ? "The notice action was declined. Review the latest original notice and returns." : "本次通知操作未登记，请核对最新原通知及交回记录。");
      return;
    }
    if (failure instanceof Error && failure.message === "cycle_reschedule_refused") {
      clear();
      setError(en ? "This request did not change the dates. Reload the agreement to check the latest proposal and deadline."
        : "本次改期未生效。请重新读取协议，核对最新提案和确认截止时间。");
      return;
    }
    if (failure instanceof Error && failure.message === "cycle_qualification_refused") {
      resetOffer();
      setError(en ? "No order was created. Check the renter’s qualification type, approval status and expiry date before confirming again."
        : "租用人资格核验未通过，未建立订单。请核对证件类型、审核状态和有效期后再确认。");
      return;
    }
    if (failure instanceof Error && failure.message === "cycle_supply_refused") {
      resetOffer();
      setError(en ? "The store could not confirm supply for the requested period. No order was created."
        : "原操作已拒绝，门店未能确认该租期的供给，未建立订单。");
      return;
    }
    if (failure instanceof AuthError && [401, 403, 404].includes(failure.status)) clear();
    setError(command.pending || failure instanceof Error && failure.message === "cycle_original"
      ? (en ? "Check the saved original operation before continuing." : "请先沿已保存的原操作号核对结果。")
      : failure instanceof AuthError ? failure.message : en ? "Unable to verify this agreement. Read it again." : "暂时无法核对周期协议，请重新读取。");
  };
  useEffect(() => {
    const changed = () => { clear(); if (!document.hidden) update(n => n + 1); };
    document.addEventListener("visibilitychange", changed);
    return () => document.removeEventListener("visibilitychange", changed);
  }, []);
  useEffect(() => {
    const generation = ++lifetime.current.generation;
    if (!current(generation)) return;
    setLoading(true); setError(""); setView(undefined); setList(undefined); resetOffer();
    const read = async () => {
      if (agreementId !== null) {
        if (!validId(agreementId) || params.getAll("agreementId").length !== 1) throw new Error("cycle_scope");
        const result = await cycleApi.detail(agreementId);
        if (!current(generation)) return;
        if (result.agreementId !== agreementId || result.planHash !== result.plan?.planHash || result.quoteId !== result.plan.terms.quoteId
          || result.currency !== result.plan.currency || !["draft", "active", "withdrawn"].includes(result.status)
          || !Number.isFinite(Date.parse(result.observedAt))) throw new Error("cycle_scope");
        const recorded = confirmedTermination.current;
        if (recorded?.agreementId === result.agreementId && (result.revision < recorded.revision
          || result.planHash !== recorded.planHash || result.orderId !== recorded.orderId)) throw new Error("cycle_scope");
        currentView.current = result; setView(result);
      } else {
        if (!Number.isSafeInteger(page) || page < 1 || page > 100000) throw new Error("cycle_scope");
        const result = await cycleApi.list({ page, pageSize: 20 });
        if (!current(generation)) return;
        if (result.page !== page || result.pageSize !== 20 || !Number.isSafeInteger(result.total) || result.total < 0
          || !Array.isArray(result.items) || new Set(result.items.map(row => row.agreementId)).size !== result.items.length) throw new Error("cycle_scope");
        setList(result);
      }
    };
    void read().catch(failure => { if (current(generation)) fail(failure); }).finally(() => { if (current(generation)) setLoading(false); });
    return () => { if (lifetime.current.generation === generation) lifetime.current.generation++; };
  }, [agreementId, page, revision]);
  const reschedule = currentCycleReschedule(view), through = view?.rescheduleProposal ? undefined : renewableThrough(view);
  const deadline = view?.status === "draft" ? Math.min(Date.parse(view.plan.expiresAt), Date.parse(view.plan.startAt))
    : Date.parse(reschedule?.preview.expiresAt ?? through ?? "");
  useEffect(() => {
    let timer: number | undefined;
    const check = () => {
      const remaining = deadline - Date.now();
      setExpired(!(remaining > 0));
      if (remaining > 0) timer = window.setTimeout(check, Math.min(remaining, 2147483647));
      else resetOffer();
    };
    check();
    return () => window.clearTimeout(timer);
  }, [deadline]);
  const path = (id?: string, nextPage = Number.isSafeInteger(page) && page > 0 && page <= 100000 ? page : 1) => {
    const query = new URLSearchParams({ section: "cycles", service: owner.workspaceCode });
    if (id) query.set("agreementId", id);
    if (nextPage > 1) query.set("page", String(nextPage));
    return href("/account?" + query);
  };
  const complete = (result: RentalCycleReceipt | undefined) => {
    if (result && (result.action === "termination_notice" || result.action === "termination_withdraw") && owner.current()) {
      clear(); confirmedTermination.current = result; setTerminationReceipt(result);
      if (result.agreementId === agreementId) update(n => n + 1);
      return;
    }
    if (result?.orderId && owner.current()) navigate(href(orderPath(result.orderId, owner.workspaceCode)));
  };
  const terminate = async (termination: PersonalTermination) => {
    const original = view, generation = lifetime.current.generation;
    const live = () => current(generation) && currentView.current === original;
    if (!original || !live() || command.busy || command.pending || command.blocked || loading) return;
    setError("");
    try {
      const result = await command.run({ view: original, wholePeriod: false, termination, prepare: async () => {
        const latest = await cycleApi.detail(original.agreementId);
        if (!live()) return false;
        if (latest.agreementId !== original.agreementId || latest.revision !== original.revision || latest.planHash !== original.planHash
          || latest.status !== "active" || latest.orderId !== original.orderId || latest.orderStatus !== original.orderStatus
          || JSON.stringify(latest.plan) !== JSON.stringify(original.plan)
          || JSON.stringify(latest.termination) !== JSON.stringify(original.termination)
          || latest.progress?.effectiveEndAt !== original.progress?.effectiveEndAt) {
          clear(); update(n => n + 1);
          setError(en ? "The original notice, terms or order changed. Read and confirm again." : "原通知、条款或订单已变化，请重新读取并明确确认。");
          return false;
        }
        return true;
      } }, live);
      if (live()) complete(result);
    } catch (failure) { if (live()) fail(failure); }
  };
  const confirm = async () => {
    const original = view, generation = lifetime.current.generation;
    if (!original || !accepted || original.plan.enterprisePayer && !enterpriseAccepted || original.status !== "draft" || original.orderId || command.busy || command.pending
      || command.blocked || !current(generation) || original.plan.terms.proration === "whole_period" && !wholePeriod) return;
    setError("");
    try {
      const result = await command.run({ view: original, wholePeriod, enterpriseAccepted, prepare: async () => {
        const latest = await cycleApi.detail(original.agreementId);
        if (!current(generation) || currentView.current !== original) return false;
        if (latest.agreementId !== original.agreementId || latest.revision !== original.revision || latest.planHash !== original.planHash
          || JSON.stringify(latest.plan) !== JSON.stringify(original.plan) || latest.status !== "draft" || latest.orderId
          || !(Math.min(Date.parse(latest.plan.expiresAt), Date.parse(latest.plan.startAt)) > Date.now())) {
          clear(); update(n => n + 1);
          setError(en ? "The original agreement changed. Review it again before confirming." : "原协议、报价或办理截止已变化，请重新读取并确认。");
          return false;
        }
        return true;
      } }, () => current(generation) && currentView.current === original);
      if (current(generation)) complete(result);
    } catch (failure) { if (current(generation)) fail(failure); }
  };
  const disabled = command.busy || !!command.pending || command.blocked || loading;
  const preview = async () => {
    const generation = lifetime.current.generation;
    if (disabled || !view || !through || !current(generation) || !(deadline > Date.now())) return;
    resetOffer(); setError("");
    let newEndAt: string;
    try { newEndAt = readTime(proposed, view.plan.timeZone); } catch {
      setError(en ? "Enter an unambiguous time in the business time zone." : "请按营业时区选择唯一、有效的归还时间。"); return;
    }
    if (!(Date.parse(newEndAt) > deadline)) {
      setError(en ? "Choose a time after the current end." : "续约时间须晚于当前到期时间。"); return;
    }
    setLoading(true);
    try {
      const result = await previewRenewal(view, newEndAt);
      if (current(generation) && currentView.current === view && deadline > Date.now()) setOffer(result);
    } catch (failure) { if (current(generation)) fail(failure); }
    finally { if (current(generation)) setLoading(false); }
  };
  const renew = async () => {
    const generation = lifetime.current.generation;
    const live = () => current(generation) && currentView.current === view;
    if (!live() || disabled || !view || !offer || !accepted || !through || !(deadline > Date.now())
      || view.plan.terms.proration === "whole_period" && !wholePeriod) return;
    setError("");
    try {
      const result = await command.run({ view, wholePeriod, renewal: offer, prepare: async () => {
        const latest = await previewRenewal(view, offer.newEndAt);
        if (!live()) return false;
        if (latest.previewHash !== offer.previewHash || !(deadline > Date.now())) {
          resetOffer(); setError(en ? "The renewal changed. Preview it again." : "续约依据已变化，请重新试算并确认。"); return false;
        }
        return true;
      } }, live);
      if (live()) complete(result);
    } catch (failure) { if (live()) { resetOffer(); fail(failure); } }
  };
  const confirmReschedule = async () => {
    const original = view, proposal = reschedule, generation = lifetime.current.generation;
    const live = () => current(generation) && currentView.current === original;
    if (!original || !proposal || !live() || disabled || !accepted || expired
      || original.plan.enterprisePayer && !enterpriseAccepted || original.plan.terms.proration === "whole_period" && !wholePeriod) return;
    setError("");
    try {
      const result = await command.run({view:original,wholePeriod,enterpriseAccepted,reschedule:proposal,prepare:async () => {
        const latest = await cycleApi.detail(original.agreementId);
        if (!live()) return false;
        if (latest.agreementId !== original.agreementId || latest.revision !== original.revision || latest.planHash !== original.planHash
          || JSON.stringify(latest.plan) !== JSON.stringify(original.plan)
          || JSON.stringify(latest.bills) !== JSON.stringify(original.bills)
          || JSON.stringify(currentCycleReschedule(latest)) !== JSON.stringify(proposal)) {
          clear(); update(n => n + 1);
          setError(en ? "The original proposal or deadline changed. Read and accept it again." : "原提案、租期或截止时间已变化，请重新读取并明确确认。");
          return false;
        }
        return true;
      }},live);
      if (live()) complete(result);
    } catch (failure) { if (live()) fail(failure); }
  };
  return <div className="personal-waitlist">
    <div className="wait-actions">
      {agreementId && <Link className="button button-outline" to={path()}>{en ? "Agreement directory" : "协议目录"}</Link>}
      <button type="button" className="button button-outline" disabled={command.busy || loading} onClick={() => { clear(true); update(n => n + 1); }}>{en ? "Read again" : "重新读取"}</button>
    </div>
    {command.blocked && <p role="alert">{en ? "Reliable operation storage is unavailable. Restore storage before confirming." : "原操作无法可靠保存，请恢复浏览器存储后办理。"}</p>}
    {command.pending && <section className="wait-item"><p role="status">{en ? "Result unverified. Check the original operation." : "办理结果待核，请查询原操作。"}</p>
      <p>{command.pending.operationId} · {command.pending.agreementId}</p>
      <button type="button" className="button button-dark" disabled={command.busy} onClick={() => {
        const generation = lifetime.current.generation; setError("");
        void command.run(undefined, () => current(generation)).then(result => { if (current(generation)) complete(result); }).catch(failure => { if (current(generation)) fail(failure); });
      }}>{en ? "Check original result" : "核对原结果"}</button>
    </section>}
    {terminationReceipt && <section className="wait-item" role="status">
      <h3>{terminationReceipt.action === "termination_notice" ? (en ? "Original notice recorded" : "原通知已登记")
        : (en ? "Original notice withdrawal recorded" : "原通知撤回已登记")}</h3>
      <p>{en ? "Original operation" : "原操作"} · {terminationReceipt.operationId}</p>
      <p>{en ? "Original agreement" : "原协议"} · {terminationReceipt.agreementId} · {en ? "Recorded revision" : "登记修订"} {terminationReceipt.revision}</p>
      <p>{en ? "Notice revision" : "通知修订"} · {terminationReceipt.noticeRevision}</p>
      <p>{en ? "Original order" : "原订单"} · {terminationReceipt.orderId}</p>
      <p>{en ? "Original recorded time" : "原发生时刻"} · {terminationReceipt.occurredAt}</p>
      <p>{en ? "This result was verified using the original operation. Review the latest agreement, returns and funds separately."
        : "本结果已按原操作核实。最新协议、实际交回与收退请继续沿原件分别核对。"}</p>
      {terminationReceipt.agreementId !== agreementId && <Link className="button button-outline" to={path(terminationReceipt.agreementId)}>
        {en ? "Read this original agreement" : "读取本次原协议"}</Link>}
    </section>}
    {error && <p role="alert">{error}</p>}
    {loading && <p role="status">{en ? "Reading original records…" : "正在读取原件…"}</p>}
    {view && <>
      <CycleDetails view={view} />
      {view.status === "active" && <PersonalCycleTermination key={JSON.stringify([view.agreementId, view.revision, view.observedAt])}
        view={view} disabled={disabled} submit={terminate} />}
      {view.rescheduleProposal && !reschedule && <p role="alert">{en ? "This reschedule proposal is expired or unverified. Read the original agreement again; no confirmation is available."
        : "本次改期提案已过期或原件待核，请重新读取原协议，当前不可确认。"}</p>}
      {reschedule && !expired && <section className="wait-item">
        <h3>{en ? "Confirm the original reschedule proposal" : "确认原改期提案"}</h3>
        <p>{reschedule.proposalId} · {en ? "Reason" : "原因"} · {reschedule.reason}</p>
        <RescheduleTerms offer={reschedule.preview} zone={view.plan.timeZone} bills={view.bills} />
        <label className="wait-check"><input type="checkbox" checked={accepted} disabled={disabled} onChange={event => setAccepted(event.target.checked)} />{en
          ? "I reviewed and accept the revised dates, adjustments to issued periods, charges and original agreement terms." : "我已核对并接受本次改期时段、已出账期逐期调整、费用及原协议条款。"}</label>
        {view.plan.terms.proration === "whole_period" && <label className="wait-check"><input type="checkbox" checked={wholePeriod} disabled={disabled}
          onChange={event => setWholePeriod(event.target.checked)} />{en ? "I accept whole-period charges for partial periods." : "我明确接受不足整期也按整期收费。"}</label>}
        {view.plan.enterprisePayer && <label className="wait-check"><input type="checkbox" checked={enterpriseAccepted} disabled={disabled}
          onChange={event => acceptEnterprise(event.target.checked)} />{en ? "I acknowledge the unchanged company and payer for this proposal." : "我明确确认本次仍沿原企业合同及付款主体。"}</label>}
        <button type="button" className="button button-dark" onClick={() => void confirmReschedule()} disabled={disabled || !accepted
          || view.plan.terms.proration === "whole_period" && !wholePeriod || !!view.plan.enterprisePayer && !enterpriseAccepted}>
          {en ? "Confirm reschedule" : "确认本次改期"}</button>
      </section>}
      {view.orderId && validId(view.orderId) && <Link className="button button-dark" to={href(orderPath(view.orderId, owner.workspaceCode))}>{en ? "Original order and payments" : "核对原订单与付款"}</Link>}
      {through && !expired && <section className="wait-item">
        <h3>{en ? "Request a renewal" : "申请续约"}</h3>
        <p>{en ? "Current end" : "当前到期"} · {cycleDate(through, view.plan.timeZone, en)} · {view.plan.timeZone}</p>
        <label>{en ? "Requested return time" : "申请归还时间"}<input type="datetime-local" step="1" disabled={disabled} value={proposed}
          onChange={event => { resetOffer(); setProposed(event.target.value); setError(""); }} /></label>
        <button type="button" className="button button-outline" disabled={disabled || !proposed} onClick={() => void preview()}>{en ? "Preview renewal" : "试算续约"}</button>
        {offer && <>
          <RenewalTerms offer={offer} zone={view.plan.timeZone} />
          <p role="status">{offer.paymentRequired ? (en ? "Payment is required. Check activation on the original order after paying." : "本次需要补款，付款后请回原单核对生效结果。")
            : (en ? "No additional payment requested. Check the original result after confirmation." : "本次试算无需补款，确认后请核对原申请结果。")}</p>
          <label className="wait-check"><input type="checkbox" checked={accepted} disabled={disabled} onChange={event => setAccepted(event.target.checked)} />{en ? "I accept these renewal dates, charges and original agreement terms." : "我接受本次续约时段、费用与原协议条款。"}</label>
          {view.plan.terms.proration === "whole_period" && <label className="wait-check"><input type="checkbox" checked={wholePeriod} disabled={disabled} onChange={event => setWholePeriod(event.target.checked)} />{en ? "I accept whole-period charges for partial periods." : "我明确接受不足整期也按整期收费。"}</label>}
          <button type="button" className="button button-dark" disabled={disabled || !accepted || view.plan.terms.proration === "whole_period" && !wholePeriod}
            onClick={() => void renew()}>{en ? "Confirm renewal request" : "确认续约申请"}</button>
        </>}
      </section>}
      {through && expired && <p role="status">{en ? "The renewal window closed. Check the original order." : "续约办理时点已过，请核对原订单。"}</p>}
      {view.status === "draft" && !view.orderId && <section className="wait-item">
        <p>{en ? "Confirmation rechecks the original quote, eligibility and resources and creates the original rental order." : "确认时重新核对原报价、资格和资源，并沿原流程建立租赁订单。"}</p>
        {expired ? <p role="status">{en ? "The original confirmation deadline passed. Ask the store to review the original quote." : "原办理截止已过，请联系门店重新核对原报价。"}</p> : <>
          <label className="wait-check"><input type="checkbox" checked={accepted} disabled={disabled} onChange={event => setAccepted(event.target.checked)} />{en ? "I accept the original terms, rental period and quoted amounts" : "我已核对并接受原条款、租期与报价金额"}</label>
          {view.plan.terms.proration === "whole_period" && <label className="wait-check"><input type="checkbox" checked={wholePeriod} disabled={disabled} onChange={event => setWholePeriod(event.target.checked)} />{en ? "I accept whole-period charges for partial periods" : "我明确接受不足整期也按整期收费"}</label>}
          {view.plan.enterprisePayer && <label className="wait-check"><input type="checkbox" checked={enterpriseAccepted} disabled={disabled}
            onChange={event => acceptEnterprise(event.target.checked)} />{en ? "I confirm the contracting company and payer" : "我确认本协议由以下企业签约并付款"}
            {" · "}{view.plan.enterprisePayer.name} · {view.plan.enterprisePayer.noticeVersion}</label>}
          <button type="button" className="button button-dark" disabled={disabled || !accepted || !!view.plan.enterprisePayer && !enterpriseAccepted || view.plan.terms.proration === "whole_period" && !wholePeriod}
            onClick={() => void confirm()}>{command.busy ? (en ? "Confirming…" : "正在确认…") : (en ? "Confirm agreement and create order" : "确认协议并建立原订单")}</button>
        </>}
      </section>}
    </>}
    {list && <>
      {!list.items.length && <p>{en ? "No agreements in the current service." : "当前服务暂无可读取的本人周期协议。"}</p>}
      {list.items.map(row => <Link key={row.agreementId} className="wait-item" to={path(row.agreementId)}>
        <strong>{row.agreementId}</strong><p>{row.startAt} — {row.endAt}</p>
        <p>{knownMoney(row.rent, row.currency) ?? (en ? "Amount unverified" : "金额待核实")}</p>
        <span>{en ? "View agreement" : "核对原协议"}</span>
      </Link>)}
      <div className="wait-actions">{page > 1 && <Link className="button button-outline" to={path(undefined, page - 1)}>{en ? "Previous" : "上一页"}</Link>}
        <span>{page} / {Math.max(1, Math.ceil(list.total / list.pageSize))}</span>
        {page * list.pageSize < list.total && <Link className="button button-outline" to={path(undefined, page + 1)}>{en ? "Next" : "下一页"}</Link>}
      </div>
    </>}
  </div>;
}
