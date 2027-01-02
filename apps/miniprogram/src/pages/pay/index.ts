import type { ClientOrderView, ClientPaymentIntentResponse, ClientFundingBalance } from "@rental-os/shared";
import { fetchFunding, fetchOrder } from "../../api/orders";
import { closePaymentIntent, fetchPaymentCapabilities } from "../../api/payments";
import { formatRemaining, remainingMs } from "../../core/clock";
import { describeError } from "../../core/errors";
import { verifyOrderService } from "../../core/flow";
import { isApiError } from "../../core/http";
import { paymentMethodLabel } from "../../core/labels";
import { cachedMerchant } from "../../core/merchant";
import { formatMoney } from "../../core/money";
import { blockedState, errorState, handleCommonViewAction, loadingState, readyState, type ViewState } from "../../core/page";
import { contextVersion, currentService, currentServiceCode, sessionEvents } from "../../core/session";
import { forgetIntent, jsapiEnabled, launchPayment, obtainIntent, offlineMethods, rememberedIntent, rentalDue, verifyPayment, verifyWithRetries } from "../../core/payment";
import { themeBehavior } from "../../core/theme-behavior";
import { ROUTES, buildUrl, callPhone, confirmDialog, navigate, redirect, requireSignIn } from "../../core/ui";
import { bindWechatIdentity, isWechatIdentityRequired } from "../../core/wechat";

/**
 * P06 收银台与付款结果（需求 §8.2）。
 * - 直接读取原单待付，服务端已考虑待生效续租，不由页面提交金额。
 * - 微信支付只用服务端返回的 JSAPI 参数；成功回调后必须核对支付单与资金事件。
 * - 用户取消不取消订单；结果未知时有限重试后交给“稍后查看/联系商户”。
 * - 无线上路径时展示线下付款说明；服务端明确“小程序支付未开通”时不再显示支付按钮。
 */
type Phase = "idle" | "creating" | "paying" | "verifying" | "confirmed" | "unknown" | "failed" | "offline" | "unavailable" | "capabilities-unknown";

interface PayData {
  view: ViewState;
  order?: ClientOrderView | null;
  funding?: ClientFundingBalance | null;
  serviceName: string;
  currency: string;
  dueAmount: number | null;
  dueText: string;
  collected: number;
  depositRequired: number;
  depositCollected: number;
  preAuthRequired: number;
  purpose: string;
  phase: Phase;
  phaseText: string;
  jsapi: boolean;
  offline: string[];
  offlineText: string;
  intent?: ClientPaymentIntentResponse | null;
  intentExpiresText: string;
  servicePhone: string;
  attempts: number;
  fromCheckout: boolean;
  error: string;
}

Page({
  behaviors: [themeBehavior],
  data: {
    view: loadingState(),
    serviceName: "",
    currency: "",
    dueAmount: null,
    dueText: "",
    collected: 0,
    depositRequired: 0,
    depositCollected: 0,
    preAuthRequired: 0,
    purpose: "租赁款",
    phase: "idle",
    phaseText: "",
    jsapi: false,
    offline: [],
    offlineText: "",
    intentExpiresText: "",
    servicePhone: "",
    attempts: 0,
    fromCheckout: false,
    error: "",
  } as PayData,

  orderId: "" as string,
  serviceCode: "",
  ownerVersion: -1,
  unsubscribe: undefined as (() => void) | undefined,
  ticker: undefined as number | undefined,
  busy: false,

  onLoad(options: Record<string, string | undefined>) {
    this.orderId = options.id ?? "";
    this.serviceCode = options.service || currentServiceCode();
    this.setData({ fromCheckout: options.from === "checkout", servicePhone: cachedMerchant()?.servicePhone ?? "" });
    if (!requireSignIn(this.returnPath())) return;
    this.ownerVersion = contextVersion();
    this.unsubscribe = sessionEvents.on(event => {
      if (event.type !== "refreshed" || !this.current()) this.withdraw();
    });
  },

  returnPath() {
    return buildUrl(ROUTES.pay, { id: this.orderId, service: this.serviceCode, from: this.data.fromCheckout ? "checkout" : undefined });
  },

  current() {
    return this.ownerVersion === contextVersion() && !!this.serviceCode && this.serviceCode === currentServiceCode();
  },

  // 收银台不自行切换服务。先回原订单核对归属，保留原支付单供本人继续查结果。
  withdraw() {
    this.ownerVersion = -1;
    this.setData({ order: null, funding: null, intent: null, jsapi: false, serviceName: "", dueAmount: null, dueText: "",
      collected: 0, depositRequired: 0, depositCollected: 0, preAuthRequired: 0, phaseText: "", error: "",
      view: blockedState("请重新核对订单", "本人或所属服务已变化，请从原订单查看付款情况。", "回原订单", "none") });
  },

  onShow() {
    void this.load();
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = setInterval(() => this.tick(), 1000) as unknown as number;
  },

  onHide() {
    if (this.ticker) clearInterval(this.ticker);
  },

  onUnload() {
    this.ownerVersion = -1;
    this.unsubscribe?.();
    if (this.ticker) clearInterval(this.ticker);
  },

  tick() {
    const intent = this.data.intent;
    if (!intent || intent.status !== "pending") return;
    const remaining = remainingMs(intent.expiresAt);
    this.setData({ intentExpiresText: remaining !== undefined && remaining <= 0 ? "支付时间已过，请先核对原支付单" : `支付单有效期剩余 ${formatRemaining(remaining)}` });
  },

  applyFunding(funding: ClientFundingBalance, currency: string) {
    const due = rentalDue(funding);
    this.setData({
      funding,
      dueAmount: due ?? null,
      dueText: formatMoney(due, currency || undefined),
      collected: funding.rental.collected,
      depositRequired: funding.deposit.requiredAmount,
      depositCollected: funding.deposit.collected,
      preAuthRequired: funding.preauthorization.requiredAmount,
      purpose: funding.rental.pendingExtensionAmount > 0 ? "整单当前待付（含续租）" : funding.rental.collected > 0 ? "整单当前待付" : "租赁款"
    });
    return due;
  },

  async load() {
    if (!this.orderId) {
      this.setData({ view: blockedState("缺少订单", "", "回订单列表", "none") });
      return;
    }
    if (!this.current()) return this.withdraw();
    try {
      const bound = await verifyOrderService(this.serviceCode);
      if (!this.current() || !bound) return this.withdraw();
      const [order, funding, capabilities] = await Promise.all([
        fetchOrder(this.orderId),
        fetchFunding(this.orderId),
        fetchPaymentCapabilities().then((value) => ({ value }), (error: unknown) => ({ error }))
      ]);
      if (!this.current()) return;
      if (order.id !== this.orderId || funding.orderId !== this.orderId) return this.withdraw();
      const currency = order.currency ?? "";
      const serviceName = currentService()?.name || this.serviceCode;
      this.setData({ order, currency, serviceName, view: readyState() });
      const due = this.applyFunding(funding, currency);
      if (due === undefined) {
        this.setData({ jsapi: false, offline: [], offlineText: "", phase: "capabilities-unknown", phaseText: "原单待付金额暂不可核对，请刷新，勿重复付款" });
        return;
      }
      const remembered = rememberedIntent(this.orderId);
      if (remembered && !this.busy) {
        this.setData({ phase: "verifying", phaseText: "正在核对上次的付款结果…" });
        const result = await verifyPayment(this.orderId, remembered);
        if (!this.current()) return;
        if (result.confirmed) {
          forgetIntent(this.orderId, remembered);
          this.setData({ phase: "confirmed", phaseText: "原支付单已到账，请按最新整单余额核对", intent: result.intent });
          await this.refreshFunding();
          return;
        }
        if (["unknown", "paid", "funding_failed"].includes(result.status) || result.intent?.paidAt) {
          this.setData({ phase: "unknown", phaseText: "原支付单入账结果尚未核清，请刷新原单或联系商户，勿重复付款", intent: result.intent });
          return;
        }
        this.setData({ phase: "idle", phaseText: "", intent: result.intent });
      }
      if (due === 0) {
        this.setData({ jsapi: false, offline: [], offlineText: "", phase: "confirmed", phaseText: funding.rental.pendingExtensionAmount > 0
          ? "整单租金无待付，请勿重复付款。续租尚未生效，请返回原申请核对押金、预授权和生效结果。" : "该订单当前没有待付租金及费用" });
        return;
      }
      if ("error" in capabilities) {
        this.setData({ jsapi: false, offline: [], offlineText: "", phase: "capabilities-unknown", phaseText: "付款方式暂时无法核实，请稍后重试" });
        return;
      }
      const offline = offlineMethods(capabilities.value).map(paymentMethodLabel);
      this.setData({ jsapi: jsapiEnabled(capabilities.value), offline, offlineText: offline.join("、") });
      if (!this.data.jsapi) this.setData({ phase: offline.length ? "offline" : "unavailable", phaseText: offline.length ? "" : "商户尚未开通可用的付款方式，请联系商户" });
    } catch (error) {
      if (!this.current() || isApiError(error, "STALE_CONTEXT")) return;
      if (isApiError(error) && [401, 403, 404].includes(error.status)) return this.withdraw();
      this.setData({ view: errorState(error) });
    }
  },

  async refreshFunding() {
    try {
      const funding = await fetchFunding(this.orderId);
      if (!this.current() || funding.orderId !== this.orderId) return;
      this.applyFunding(funding, this.data.currency);
    } catch {
      // 保留已加载数据。
    }
  },

  async onPay() {
    if (!this.current() || this.data.view.status !== "ready" || this.data.order?.id !== this.orderId || this.busy || !this.data.jsapi
      || this.data.dueAmount === null || this.data.dueAmount <= 0 || !["idle", "failed"].includes(this.data.phase)) return;
    this.busy = true;
    this.setData({ phase: "creating", phaseText: "正在创建支付单…", error: "" });
    let intent: ClientPaymentIntentResponse;
    try {
      intent = await obtainIntent(this.orderId);
      if (!this.current()) return;
    } catch (error) {
      if (!this.current()) return;
      this.busy = false;
      if (isWechatIdentityRequired(error)) {
        // 缺可信微信身份：引导先绑定（也可提前在“我的”里绑定），绑定成功后重新发起付款。
        const ok = await confirmDialog({ title: "绑定微信支付", content: "小程序内微信支付需要先绑定你的微信身份。绑定后即可继续付款。", confirmText: "绑定并继续" });
        if (!this.current()) return;
        if (!ok) {
          this.setData({ phase: "idle", phaseText: "", error: "未绑定微信，暂不能在小程序内微信支付；可改用线下付款或联系商户。" });
          return;
        }
        try {
          await bindWechatIdentity();
        } catch (bindError) {
          if (!this.current()) return;
          this.setData({ phase: "idle", phaseText: "", error: describeError(bindError).message });
          return;
        }
        this.setData({ phase: "idle", phaseText: "" });
        void this.onPay();
        return;
      }
      if (isApiError(error, "UNAVAILABLE")) {
        // 服务端明确：小程序内微信支付尚未开通。不再显示支付按钮，改为线下/联系商户出口。
        this.setData({ jsapi: false, phase: this.data.offline.length ? "offline" : "unavailable", phaseText: this.data.offline.length ? "" : describeError(error).message, error: this.data.offline.length ? describeError(error).message : "" });
        return;
      }
      this.setData({ phase: "idle", phaseText: "", error: describeError(error).message });
      return;
    }
    if (intent.status === "paid" || intent.status === "funding_failed" || intent.paidAt) {
      this.setData({ intent, phase: "verifying", phaseText: "支付单显示已付款，正在核对到账…" });
      await this.verify(intent.intentId, false);
      return;
    }
    if (intent.status === "failed" || intent.status === "closed") {
      forgetIntent(this.orderId, intent.intentId);
      this.busy = false;
      this.setData({ intent: null, phase: "capabilities-unknown", phaseText: "原支付单已终止，请刷新整单待付后再决定是否付款。" });
      return;
    }
    if (!intent.jsapi) {
      this.busy = false;
      this.setData({ intent, phase: "idle", phaseText: "", error: "商户支付配置未返回小程序支付参数，暂不能在小程序内付款；可关闭该支付单后联系商户" });
      return;
    }
    // 续租生效、线下收款或调账可能已改变整单应付。金额变化需本人重新确认。
    const currentFunding = await fetchFunding(this.orderId).catch(() => undefined);
    if (!this.current()) return;
    const due = currentFunding?.orderId === this.orderId ? rentalDue(currentFunding) : undefined;
    if (intent.instrument !== "rental" || intent.status !== "pending" || !this.data.currency || intent.currency !== this.data.currency
      || due === undefined || due <= 0 || intent.amount !== due || this.data.dueAmount !== due) {
      this.busy = false;
      this.setData({ intent, phase: "capabilities-unknown", phaseText: "订单待付或支付单已变化，请刷新核对后再付款。" });
      return;
    }
    this.setData({ intent, phase: "paying", phaseText: "请在微信收银台完成付款" });
    this.tick();
    const outcome = await launchPayment(intent);
    if (!this.current()) return;
    if (outcome === "cancelled") {
      this.busy = false;
      this.setData({ phase: "idle", phaseText: "", error: "你取消了付款。订单仍然保留，可在有效期内继续付款。" });
      return;
    }
    this.setData({ phase: "verifying", phaseText: outcome === "failed" ? "付款未完成，正在核对结果…" : "付款已提交，正在核对到账…" });
    await this.verify(intent.intentId, true);
  },

  async verify(intentId: string, withRetries: boolean) {
    const result = withRetries
      ? await verifyWithRetries(this.orderId, intentId, (attempt) => {
        if (this.current()) this.setData({ attempts: attempt, phaseText: `正在核对到账（第 ${attempt} 次）…` });
      })
      : await verifyPayment(this.orderId, intentId);
    if (!this.current()) return;
    this.busy = false;
    if (result.confirmed) {
      forgetIntent(this.orderId, intentId);
      this.setData({ phase: "confirmed", phaseText: "付款已到账", intent: result.intent });
      await this.refreshFunding();
      return;
    }
    if (result.status === "failed" && !result.intent?.paidAt) {
      this.setData({ phase: "failed", phaseText: "原支付单创建失败，请先核对订单待付金额", intent: result.intent });
      forgetIntent(this.orderId, intentId);
      return;
    }
    if (result.status === "closed" && !result.intent?.paidAt) {
      this.setData({ phase: "idle", phaseText: "", intent: undefined, error: "上一笔支付单已关闭，可重新发起付款" });
      forgetIntent(this.orderId, intentId);
      return;
    }
    if (result.status === "paid" || result.status === "funding_failed" || result.intent?.paidAt) {
      this.setData({ phase: "unknown", phaseText: "支付单已付款，但资金入账尚未确认；请稍后刷新，不要重复付款", intent: result.intent });
      return;
    }
    this.setData({ phase: "unknown", phaseText: "付款结果待核对：请稍后点击“刷新结果”，或联系商户；请勿重复付款", intent: result.intent });
  },

  /** 结果未知、收银台无回调或付款方式未核实时的手动刷新入口。 */
  async onRefresh() {
    if (!this.current()) return;
    if (this.data.phase === "capabilities-unknown") {
      this.busy = false;
      await this.load();
      return;
    }
    // 收银台没有回调（极少见）时页面停在 paying：允许用户手动触发核对，而不是被 busy 卡死。
    if (this.busy && this.data.phase !== "paying") return;
    const intentId = this.data.intent?.intentId ?? rememberedIntent(this.orderId);
    if (!intentId) {
      this.busy = false;
      await this.load();
      return;
    }
    this.busy = true;
    this.setData({ phase: "verifying", phaseText: "正在核对到账…" });
    await this.verify(intentId, false);
  },

  async onCloseIntent() {
    const intent = this.data.intent;
    if (!this.current() || !intent || this.busy || intent.status !== "pending" || intent.paidAt || this.data.phase !== "idle") return;
    this.busy = true;
    try {
      const closed = await closePaymentIntent(this.orderId, intent.intentId);
      if (!this.current()) return;
      if (closed.intentId !== intent.intentId || closed.status !== "closed" || closed.paidAt) {
        this.setData({ phase: "unknown", phaseText: "原支付单尚未确认关闭，请刷新原单结果，勿重复付款。" });
        return;
      }
      forgetIntent(this.orderId, intent.intentId);
      this.setData({ intent: null, phase: "idle", phaseText: "", error: "" });
    } catch (error) {
      if (!this.current()) return;
      this.setData({ phase: "unknown", phaseText: "原支付单关闭结果待核对，请勿重复付款。", error: describeError(error).message });
    } finally {
      this.busy = false;
    }
  },

  onOrder() {
    redirect(buildUrl(ROUTES.order, { id: this.orderId, service: this.serviceCode }));
  },

  onOrders() {
    navigate(ROUTES.orders);
  },

  onContact() {
    callPhone(this.data.servicePhone);
  },

  onViewAction() {
    if (handleCommonViewAction(this.data.view, { redirect: this.returnPath(), servicePhone: this.data.servicePhone })) return;
    if (this.data.view.actionText === "回原订单") return this.onOrder();
    if (this.data.view.actionText === "回订单列表") navigate(ROUTES.orders);
    else void this.load();
  }
});
