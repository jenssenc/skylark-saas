/** 原客户支付单获取、JSAPI 校验、原结果与资金核对。宿主持有微信与持久 I/O，
 * SDK 成功回调只结束客户端流程，unknown 沿原单读取，轮询保持原上限。 */
import type { ClientPaymentCapabilitiesResponse, ClientPaymentIntentResponse, ClientWechatJsapiParameters, ClientFundingBalance } from "@rental-os/shared";
import type { createRentalMiniProgramOrdersApi } from "./orders";
import type { createRentalMiniProgramPaymentsApi } from "./payments";
import { rentalDisplayBalance } from "./status";

export type PaymentOutcome = "finished" | "cancelled" | "failed";

export interface PaymentVerification {
  confirmed: boolean;
  status: ClientPaymentIntentResponse["status"] | "unknown";
  funding?: ClientFundingBalance;
  intent?: ClientPaymentIntentResponse;
}

interface StoredIntents {
  [orderId: string]: { intentId: string; createdAt: number };
}

export const VERIFY_SCHEDULE_MS = [2000, 5000, 10000, 10000] as const;

export interface RentalMiniProgramPaymentFlowPorts {
  orders: Pick<ReturnType<typeof createRentalMiniProgramOrdersApi>, "fetchFunding">;
  payments: Pick<ReturnType<typeof createRentalMiniProgramPaymentsApi>, "closePaymentIntent" | "createMiniProgramPaymentIntent" | "fetchPaymentIntent" | "refreshPaymentIntent">;
  remainingMs(deadlineIso: string | undefined): number | undefined;
  ApiError: new (code: "CONFLICT", message: string, init: { status: number }) => Error;
  isApiError(error: unknown, code: "NOT_FOUND"): boolean;
  actionKey(action: "payment.create", orderId: string, signature: string): string;
  releaseActionKey(action: "payment.create", orderId: string): void;
  paymentIntentsKey: string;
  readStorage<T>(key: string): T | undefined;
  writeStorage(key: string, value: unknown): void;
  requestPayment(options: ClientWechatJsapiParameters & { success(): void; fail(error: unknown): void }): void;
}

export function createRentalMiniProgramPaymentFlow(ports: RentalMiniProgramPaymentFlowPorts) {
  const { remainingMs, ApiError, actionKey, releaseActionKey,
    paymentIntentsKey, readStorage, writeStorage, requestPayment } = ports;
  const { fetchFunding } = ports.orders;
  const { closePaymentIntent, createMiniProgramPaymentIntent, fetchPaymentIntent, refreshPaymentIntent } = ports.payments;
  /**
   * 微信小程序支付（需求 §8）。
   *
   * 三条底线：
   * 1. 只把服务端一次性返回的 JSAPI 五参数交给 wx.requestPayment；Native 的 code_url/checkoutUrl 绝不能用。
   * 2. wx.requestPayment 成功回调只代表客户端流程结束；“已付款”必须以服务端支付单 + 资金事件为准。
   * 3. 用户取消支付弹窗不取消租赁订单；结果未知时短周期有限重试，超过上限交给“稍后查看/联系商户”。
   */

  function jsapiEnabled(capabilities: ClientPaymentCapabilitiesResponse | undefined): boolean {
    if (!capabilities) return false;
    return capabilities.mode === "provider" && capabilities.realPaymentEnabled && capabilities.methods.includes("wechat_pay") && capabilities.instruments.includes("rental");
  }

  function offlineMethods(capabilities: ClientPaymentCapabilitiesResponse | undefined): Array<"offline_cash" | "offline_transfer"> {
    return (capabilities?.methods ?? []).filter((method): method is "offline_cash" | "offline_transfer" => method === "offline_cash" || method === "offline_transfer");
  }

  /** 校验 JSAPI 参数完整、未过期、不是 Native 参数冒充。 */
  function validJsapi(intent: ClientPaymentIntentResponse | undefined): ClientWechatJsapiParameters | undefined {
    if (!intent || intent.status !== "pending" || intent.paidAt || intent.instrument !== "rental"
      || intent.provider !== "wechat_pay" || intent.method !== "wechat_pay") return undefined;
    const params = intent.jsapi;
    if (!params) return undefined;
    const { timeStamp, nonceStr, package: pkg, signType, paySign } = params;
    if (![timeStamp, nonceStr, pkg, paySign].every((value) => typeof value === "string" && value.trim())) return undefined;
    if (signType !== "RSA") return undefined;
    if (!/^prepay_id=[A-Za-z0-9_\-]+$/.test(pkg)) return undefined;
    const remaining = remainingMs(intent.expiresAt);
    if (remaining === undefined || remaining <= 0) return undefined;
    return params;
  }

  function rememberIntent(orderId: string, intentId: string): void {
    const stored = readStorage<StoredIntents>(paymentIntentsKey) ?? {};
    stored[orderId] = { intentId, createdAt: Date.now() };
    writeStorage(paymentIntentsKey, stored);
  }

  function rememberedIntent(orderId: string): string | undefined {
    return readStorage<StoredIntents>(paymentIntentsKey)?.[orderId]?.intentId;
  }

  function forgetIntent(orderId: string, intentId?: string): void {
    const stored = readStorage<StoredIntents>(paymentIntentsKey) ?? {};
    // 旧收款回执不能释放另一笔续租补款的创建键。
    if (intentId && stored[orderId]?.intentId !== intentId) return;
    if (stored[orderId]) {
      delete stored[orderId];
      writeStorage(paymentIntentsKey, stored);
      releaseActionKey("payment.create", orderId);
    }
  }

  /**
   * 取得可用的支付单：复用未支付且参数仍可用的旧单；旧单待支付但参数不可用（一次性参数未回显或已过期）
   * 时先关闭它再新建——服务端同一订单只允许一笔待完成支付，不关闭就新建会被拒绝。
   */
  async function obtainIntent(orderId: string): Promise<ClientPaymentIntentResponse> {
    const remembered = rememberedIntent(orderId);
    if (remembered) {
      // 查无原单或读取失败都不能证明未付款。关单也可能返回刚刚查到的入账结果。
      const existing = await fetchPaymentIntent(orderId, remembered);
      if (existing.intentId !== remembered) throw new ApiError("CONFLICT", "原支付单标识不一致，请核对", { status: 409 });
      if (existing.status === "paid" || existing.status === "funding_failed" || existing.paidAt) return existing;
      if (existing.status === "pending") {
        if (validJsapi(existing)) return existing;
        try {
          const closed = await closePaymentIntent(orderId, existing.intentId);
          if (closed.intentId !== remembered) throw new Error("支付单不一致");
          if (closed.paidAt || closed.status === "paid" || closed.status === "funding_failed") return closed;
          if (closed.status !== "closed") throw new Error("尚未确认关闭");
        } catch {
          // 关闭失败（可能刚被支付）：交给调用方按最新状态处理，不盲目新建。
          throw new ApiError("CONFLICT", "上一笔支付单仍在处理中，请先刷新结果或稍后再试", { status: 409 });
        }
      } else if (existing.status !== "closed" && existing.status !== "failed") {
        throw new ApiError("CONFLICT", "原支付单状态待核对", { status: 409 });
      }
      if (rememberedIntent(orderId) !== remembered) throw new ApiError("CONFLICT", "原支付单已变化，请刷新", { status: 409 });
      forgetIntent(orderId, remembered);
    }
    // 新建结果失联时，下次已无上一笔的标识，仍须原样取得本次创建键。
    const key = actionKey("payment.create", orderId, "");
    const intent = await createMiniProgramPaymentIntent(orderId, key);
    rememberIntent(orderId, intent.intentId);
    return intent;
  }

  /** 调起微信收银台。只用服务端返回的参数；不在本机长期保存签名。 */
  function launchPayment(intent: ClientPaymentIntentResponse): Promise<PaymentOutcome> {
    const params = validJsapi(intent);
    if (!params) return Promise.resolve("failed");
    return new Promise<PaymentOutcome>((resolve) => {
      requestPayment({
        timeStamp: params.timeStamp,
        nonceStr: params.nonceStr,
        package: params.package,
        signType: params.signType,
        paySign: params.paySign,
        success: () => resolve("finished"),
        fail: (error) => {
          const message = String((error && (error as { errMsg?: string }).errMsg) ?? "");
          resolve(/cancel/i.test(message) ? "cancelled" : "failed");
        }
      });
    });
  }

  /** 仅用于支付入口。保留旧调用无订单时禁用按钮的约定，不能据此断言已结清。 */
  function rentalDue(funding: ClientFundingBalance | undefined): number | undefined {
    if (!funding) return 0;
    const balance = rentalDisplayBalance(funding);
    return balance === undefined ? undefined : Math.max(0, balance);
  }

  /**
   * 核对支付结果：先让服务端向提供方查单（refresh），再读资金事实。
   * 只有支付单 paid **且** 资金账目确认收款才算已确认。
   */
  async function verifyPayment(orderId: string, intentId: string): Promise<PaymentVerification> {
    let intent: ClientPaymentIntentResponse | undefined;
    try {
      intent = await refreshPaymentIntent(orderId, intentId);
    } catch {
      try {
        intent = await fetchPaymentIntent(orderId, intentId);
      } catch {
        return { confirmed: false, status: "unknown" };
      }
    }
    if (intent.intentId !== intentId) return { confirmed: false, status: "unknown" };
    let funding: ClientFundingBalance | undefined;
    try {
      funding = await fetchFunding(orderId);
    } catch {
      return { confirmed: false, status: intent.status, intent };
    }
    // 续租前已经收过首期款，累计实收不能单独证明本次补款已记入原订单。
    if (funding.orderId !== undefined && funding.orderId !== orderId) return { confirmed: false, status: "unknown" };
    const matched = funding.events?.filter(row => row.orderId === orderId && row.instrument === "rental"
      && row.provider === intent.provider && row.action === "initiate" && row.amount === intent.amount
      && row.idempotencyKey === "payment:" + intentId);
    // 旧版仅提供整单摘要时，只保留一次付清原价、无续租及退款的兼容读法。
    const legacyFullPayment = funding.balanceBasis === undefined && funding.rental.pendingExtensionAmount === undefined
      && funding.rental.refunded === 0 && funding.rental.balance === 0 && funding.rental.payable === intent.amount
      && funding.rental.collected === intent.amount && !funding.events?.length;
    const confirmed = intent.status === "paid" && intent.amount > 0 && funding.rental.collected >= intent.amount
      && (legacyFullPayment || funding.balanceBasis === "real" && funding.orderId === orderId && matched?.length === 1);
    return { confirmed, status: intent.status, funding, intent };
  }

  /** 有上限的结果轮询：2s、5s、10s、10s；仍未知则交给用户。 */

  async function verifyWithRetries(orderId: string, intentId: string, onAttempt?: (attempt: number, result: PaymentVerification) => void): Promise<PaymentVerification> {
    let last: PaymentVerification = { confirmed: false, status: "unknown" };
    for (let attempt = 0; attempt < VERIFY_SCHEDULE_MS.length; attempt += 1) {
      // 先立即查一次（款可能已秒到账），之后再按退避序列等待重试，不让秒付用户空等首个间隔。
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, VERIFY_SCHEDULE_MS[attempt]));
      last = await verifyPayment(orderId, intentId);
      onAttempt?.(attempt + 1, last);
      if (last.confirmed || last.status === "failed" || last.status === "closed" || last.status === "funding_failed") break;
    }
    return last;
  }
  return { jsapiEnabled, offlineMethods, validJsapi, rememberedIntent, forgetIntent, obtainIntent, launchPayment, rentalDue, verifyPayment, verifyWithRetries, VERIFY_SCHEDULE_MS };
}
