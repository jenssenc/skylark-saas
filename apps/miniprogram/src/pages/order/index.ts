import { themeBehavior } from "../../core/theme-behavior";
import { captureWaitlist, waitlist } from "../../api/waitlist";
import { cancelledSearchDemand, orderSourceFacts } from "../waitlist/order-source";
import type { EnterpriseExchangeApprovalView, ClientCatalogResponse, ClientFeeItemsResponse, ClientFulfillmentView, ClientOrderView, RentalFundingBalance, RentalOrderExtension } from "@rental-os/shared";
import { cancelOrder, fetchFeeItems, fetchFulfillment, fetchFunding, fetchOrder, listExtensions, previewCancellation, readCancellationReceipt, readFeeResponseReceipt, respondToFee, readBookingHostCapabilities } from "../../api/orders";
import { captureCancellation } from "./cancellation";
import { captureFeeResponse, pendingFeeResponses } from "./fee-response";
import { fetchEnterpriseOrderExchangeApprovals } from "../../api/enterprise";
import { enterpriseExchangeConfirmation } from "../../core/enterprise-exchange-confirmation";
import { isDeliveryMode } from "../../core/cart";
import { loadCatalog } from "../../core/catalogStore";
import { clockCalibrated, serverNow } from "../../core/clock";
import { describeError } from "../../core/errors";
import { ensureServiceForOrder, resolveOrderService, verifyOrderService } from "../../core/flow";
import { ApiError, isApiError } from "../../core/http";
import { allocationLabel, chargeLabel, extensionLabel, fulfillmentLabel } from "../../core/labels";
import { cachedMerchant } from "../../core/merchant";
import { formatMoney } from "../../core/money";
import { blockedState, errorState, handleCommonViewAction, loadingState, readyState, type ViewState } from "../../core/page";
import { presentOrder, type OrderPresentation } from "../../core/status";
import { contextVersion, currentSession, currentService, currentServiceCode, isSignedIn, principalVersion, sessionEvents } from "../../core/session";
import { formatBusinessDateTime, zoneLabel } from "../../core/time";
import { ROUTES, buildUrl, callPhone, navigate, requireSignIn, toast } from "../../core/ui";
import { zoneOf, ensureCurrentZone } from "../../core/zones";
import { customerOrderFacts } from "../../components/ai-native/customer-order-facts";
import { clientTaskApi } from '../../api/ai-tasks';
import { PUBLIC_CONFIG } from '../../config/public';
import { createClientTaskSession, clientTaskStorageKey, type ClientTaskView } from '../../components/ai-native/client-task-session';
import type { NativeAiHost, NativeAiSnapshot } from '../../components/ai-native/ai-task-workbench/index';
import type { AiReadContext } from '../../components/ai-native/types';
import { writeRequiredStorage } from '../../core/storage';
import { captureClientEntryActionContext, createClientEntryActionApi, type ClientOriginalPaymentRecord } from '../../api/ai-entry-actions';

/**
 * P08 订单详情 + P09 取消面板 + 取还指引（需求 §9.3、§10.1、§10.3）。
 * 页面由订单、资金、履约、续租四类事实组合出主/副状态与允许的入口；
 * 取消先取服务端预览，确认时保留原键。结果未知只读原取消收据，退款另核原资金记录。
 */
interface OrderData {
  view: ViewState;
  sourceAvailable: boolean;
  sourceBusy: boolean;
  sourceText: string;
  sourceIntent: string;
  sourceRepeat: boolean;
  serviceName: string;
  order?: ClientOrderView | null;
  funding?: RentalFundingBalance | null;
  fulfillment?: ClientFulfillmentView | null;
  extensions: Array<{ id: string; label: string; period: string; amount: number; status: string; tone: string }>;
  presentation?: OrderPresentation | null;
  currency: string;
  timeZone: string;
  zoneNote: string;
  startText: string;
  endText: string;
  effectiveEndText: string;
  extended: boolean;
  fulfillmentMode: string;
  localDelivery: boolean;
  shipped: boolean;
  pickupActionLabel: string;
  returnActionLabel: string;
  /** 配送订单收货地址快照（脱敏，取自 ClientOrderView.deliveryAddress，非旁表）；自取订单为空。 */
  hasDeliveryAddress: boolean;
  deliveryRecipientLine: string;
  deliveryAddressText: string;
  lines: Array<{ key: string; name: string; option: string; quantity: number; amount: number; allocation: string }>;
  charges: Array<{ key: string; label: string; amount: number }>;
  balance: number | null;
  balanceText: string;
  refundText: string;
  depositText: string;
  preAuthText: string;
  overdue: boolean;
  showCancel: boolean;
  cancelPreview: { charge: number; calculatedAt: string } | null;
  cancelReason: string;
  cancelReasons: string[];
  cancelLoading: boolean;
  cancelSubmitting: boolean;
  cancelReading: boolean;
  cancelError: string;
  showGuide: boolean;
  servicePhone: string;
  pendingCancelKey: boolean;
  cancelOperationKey: string;
  cancelReferenceError: string;
  /** Own expense-request history only; never inspection consent or Core execution. */
  exchangeLoading: boolean;
  exchangeLoadError: string;
  exchangeRequests: Array<{ id: string; items: string; stateLabel: string; tone: string; amount: string; deposit: string; preAuth: string; expires: string; reason: string; confirmedAt: string; canConfirm: boolean }>;
  exchangeBlocked: boolean;
  exchangePending: boolean;
  exchangeConfirming: boolean;
  showExchangeConsent: boolean;
  exchangeConsentReason: string;
  exchangeConsentTarget: OrderData["exchangeRequests"][number] | null;
  /* MP-11 费用确认与异议 */
  feeAvailable: boolean;
  feeLoading: boolean;
  feeLoadError: string;
  feePending: number;
  feeReferences: ReturnType<typeof pendingFeeResponses>;
  feeReferenceError: string;
  feeReceiptText: string;
  feeReceiptRejected: boolean;
  feeResolvedNote: string;
  feeItems: Array<{
    key: string;
    inspectionId: string;
    exceptionIndex: number;
    sourceLabel: string;
    stage: string;
    description: string;
    amount: number;
    currency: string;
    statusLabel: string;
    statusTone: string;
    responseVersion: string;
    resolved: boolean;
    resolvedHeading: boolean;
    actionable: boolean;
    pendingReference: boolean;
    note: string;
    reviewedAt: string;
    historyKnown: boolean;
    adjustmentsKnown: boolean;
    history: Array<{ key: string; decision: string; reason: string; at: string; originalAt: string }>;
    adjustments: Array<{ key: string; before: string; after: string; reason: string; at: string; originalAt: string }>;
  }>;
  feeHistoryKey: string;
  showFee: boolean;
  feeMode: "confirm" | "dispute";
  feeTargetLabel: string;
  feeTargetAmount: number | null;
  feeTargetCurrency: string;
  feeTargetVersion: string;
  feeReason: string;
  feeReasons: string[];
  feeSubmitting: boolean;
  feeError: string;
  feePendingKey: boolean;
  feeOperationKey: string;
  /** Actual customer task display is attached only from current original receipts. */
  aiNativeEntryVisible: boolean;
  aiClientTaskPhase: string;
  aiClientTaskWorking: boolean;
  aiNativeTasks: unknown[];
  aiNativePreviewTask: Record<string, unknown> | null;
  aiNativeSteps: unknown[];
  aiNativeFields: unknown[];
  aiNativeProposal: Record<string, unknown> | null;
  aiNativeSources: unknown[];
  aiNativeMemories: unknown[];
  aiNativeOrderProjection: Record<string, unknown> | null;
  aiOrderFactsExpanded: boolean;
  aiEntryActionsAvailable: boolean;
  aiEntryActionsContext: string;
  aiOriginalPaymentTarget: string;
  aiOriginalPaymentLoading: boolean;
  aiOriginalPaymentMessage: string;
  aiOriginalPayment: (ClientOriginalPaymentRecord & { statusLabel: string; instrumentLabel: string; amountText: string; readAt: string }) | null;
}

const CANCEL_REASONS = ["行程变更", "选错了设备或时间", "找到其他方案", "其他原因"];
const DISPUTE_REASONS = ["设备原有问题，非我造成", "金额与现场沟通不一致", "未收到相应设备/服务", "其他原因"];

function initialOrderData(view: ViewState): OrderData {
  return {
    view,
    order: null, funding: null, fulfillment: null, presentation: null,
    serviceName: "",
    sourceAvailable: false, sourceBusy: false, sourceText: "", sourceIntent: "", sourceRepeat: false,
    extensions: [],
    currency: "",
    timeZone: "Asia/Shanghai",
    zoneNote: "",
    startText: "",
    endText: "",
    effectiveEndText: "",
    extended: false,
    fulfillmentMode: "",
    localDelivery: false,
    shipped: false,
    pickupActionLabel: "领取",
    returnActionLabel: "归还",
    hasDeliveryAddress: false,
    deliveryRecipientLine: "",
    deliveryAddressText: "",
    lines: [],
    charges: [],
    balance: null,
    balanceText: "",
    refundText: "",
    depositText: "",
    preAuthText: "",
    overdue: false,
    showCancel: false,
    cancelPreview: null,
    cancelReason: "",
    cancelReasons: CANCEL_REASONS,
    cancelLoading: false,
    cancelSubmitting: false,
    cancelReading: false,
    cancelError: "",
    showGuide: false,
    servicePhone: "",
    pendingCancelKey: false,
    cancelOperationKey: "",
    cancelReferenceError: "",
    exchangeLoading: false,
    exchangeLoadError: "",
    exchangeRequests: [],
    exchangeBlocked: true,
    exchangePending: false,
    exchangeConfirming: false,
    showExchangeConsent: false,
    exchangeConsentReason: "",
    exchangeConsentTarget: null,
    feeAvailable: false,
    feeLoading: false,
    feeLoadError: "",
    feePending: 0,
    feeReferences: [],
    feeReferenceError: "",
    feeReceiptText: "",
    feeReceiptRejected: false,
    feeResolvedNote: "",
    feeItems: [],
    feeHistoryKey: "",
    showFee: false,
    feeMode: "confirm",
    feeTargetLabel: "",
    feeTargetAmount: null,
    feeTargetCurrency: "",
    feeTargetVersion: "",
    feeReason: "",
    feeReasons: DISPUTE_REASONS,
    feeSubmitting: false,
    feeError: "",
    feePendingKey: false,
    feeOperationKey: "",
    aiNativeEntryVisible: false,
    aiClientTaskPhase: '', aiClientTaskWorking: false,
    aiNativeTasks: [],
    aiNativePreviewTask: null,
    aiNativeSteps: [],
    aiNativeFields: [],
    aiNativeProposal: null,
    aiNativeSources: [],
    aiNativeMemories: [],
    aiNativeOrderProjection: null,
    aiOrderFactsExpanded: false,
    aiEntryActionsAvailable: false, aiEntryActionsContext: '', aiOriginalPaymentTarget: '',
    aiOriginalPaymentLoading: false, aiOriginalPaymentMessage: '', aiOriginalPayment: null
  };
}

Page({
  behaviors: [themeBehavior],
  data: initialOrderData(loadingState()),

  orderId: "" as string,
  serviceCode: "" as string,
  loadVersion: 0,
  cancelPreviewVersion: 0,
  exchangeLoadVersion: 0,
  exchangeApprovalRows: [] as EnterpriseExchangeApprovalView[],
  feeInspectionId: "" as string,
  feeExceptionIndex: 0 as number,
  aiOrderFactsActive: false,
  aiFactsUnsubscribe: undefined as (() => void) | undefined,
  clientTask: undefined as ReturnType<typeof createClientTaskSession> | undefined,
  clientTaskHostKey: '',
  clientTaskEpoch: 0,
  clientTaskReading: false,
  originalPaymentEpoch: 0,
  withdrawEntryActions() {
    this.originalPaymentEpoch++;
    this.selectComponent?.('#ai-entry-actions')?.withdraw?.();
    this.setData({ aiEntryActionsAvailable: false, aiEntryActionsContext: '', aiOriginalPaymentLoading: false,
      aiOriginalPaymentMessage: '', aiOriginalPayment: null });
  },
  async onReadOriginalPayment(): Promise<void> {
    const target = this.data.aiOriginalPaymentTarget, orderId = this.orderId;
    if (!target || this.data.aiOriginalPaymentLoading || !this.aiOrderFactsActive || !this.data.aiEntryActionsAvailable
      || this.data.view.status !== 'ready' || this.data.order?.id !== orderId) return;
    let context: ReturnType<typeof captureClientEntryActionContext>;
    try { context = captureClientEntryActionContext(); } catch { this.withdrawEntryActions(); return; }
    const epoch = ++this.originalPaymentEpoch, load = this.loadVersion;
    const current = () => epoch === this.originalPaymentEpoch && load === this.loadVersion && this.aiOrderFactsActive
      && this.data.aiEntryActionsAvailable && this.data.view.status === 'ready' && this.data.order?.id === orderId
      && this.orderId === orderId && this.data.aiOriginalPaymentTarget === target && context.current();
    this.setData({ aiOriginalPaymentLoading: true, aiOriginalPaymentMessage: '', aiOriginalPayment: null });
    try {
      const value = await createClientEntryActionApi({ orderId, current }).readOriginalPayment(target);
      if (!current()) return;
      const statuses = { pending: '待处理', paid: '原记录已支付', failed: '支付失败', funding_failed: '入账失败', closed: '已关闭' };
      const instruments = { rental: '租金 / 费用', deposit: '押金', preauthorization: '预授权' };
      this.setData({ aiOriginalPayment: { ...value, statusLabel: statuses[value.status], instrumentLabel: instruments[value.instrument],
        amountText: formatMoney(value.amount, value.currency), readAt: clockCalibrated() ? new Date(serverNow()).toISOString() : '' } });
    } catch {
      if (current()) this.setData({ aiOriginalPaymentMessage: '原支付记录当前不可读取，请在原订单核对；未查询渠道或办理支付。', aiOriginalPayment: null });
    } finally {
      if (epoch === this.originalPaymentEpoch) {
        if (!current()) this.withdrawEntryActions(); else this.setData({ aiOriginalPaymentLoading: false });
      }
    }
  },
  disposeClientTask() {
    this.clientTaskEpoch++; this.clientTask?.dispose(); this.clientTask = undefined; this.clientTaskHostKey = ''; this.clientTaskReading = false;
    this.selectComponent?.('#ai-native-workbench')?.hostLogout?.();
    this.setData({ aiNativeEntryVisible: false, aiNativeTasks: [], aiClientTaskPhase: '', aiClientTaskWorking: false });
  },
  projectClientTask(view: ClientTaskView): NativeAiSnapshot {
    const labels: Record<ClientTaskView['status'], string> = { closed: '', working: '正在处理本次请求…', ready: '任务已准备', waiting_input: '请补充说明',
      input_saved: '补充说明已保存，请明确继续取得回答', running: '正在取得回答', complete: '回答已取得', unknown: '原结果待核对，不重复调用模型', unavailable: '解释暂不可用，可继续使用原订单页面' };
    const question = view.question, field = question?.contract.fields.length === 1 ? question.contract.fields[0] : null;
    return { modelText: view.modelText, modelStatus: labels[view.status], continueAvailable: view.canContinue,
      openOrderAvailable: view.canOpenOrder === true,
      observationGeneration: view.observationGeneration,
      ...(view.observation ? { cursorState: { taskId: view.observation.taskId, version: view.observation.contractVersion,
        cursor: view.observation.cursor, events: [], sync: 'synced' as const, reason: 'none' as const },
        observeEvents: !['succeeded','partially_succeeded','failed','cancelled'].includes(view.observation.status) } : {}),
      inputRevision: question ? `${question.requestId}:${question.revision}` : '',
      fields: field?.fieldId === 'clarification_text' && field.kind === 'text'
        ? [{ key: field.fieldId, label: field.label, required: field.required, readonly: !view.canSubmit, maxLength: field.maxLength }] : [] };
  },
  applyClientTask(view: ClientTaskView, current: () => boolean) {
    if (!current()) return;
    const projection = this.projectClientTask(view);
    this.setData({ aiClientTaskPhase: projection.modelStatus ?? '', aiClientTaskWorking: view.status === 'working' });
    const controller = this.clientTask, original = controller?.cancellationHost();
    if (!original || !view.scope || !controller || (view.task && view.task.taskId !== original.origin.taskId)) {
      this.setData({ aiNativeEntryVisible: false, aiNativeTasks: [] }); return;
    }
    const taskId = original.origin.taskId;
    const context: AiReadContext = { audience: 'customer', tenantId: view.scope.tenantId, workspaceId: view.scope.workspaceId, taskId };
    const key = JSON.stringify(context);
    const requireContext = (requested: AiReadContext) => {
      if (!current() || this.clientTask !== controller || requested.taskId !== taskId || requested.tenantId !== context.tenantId
        || requested.workspaceId !== context.workspaceId || requested.audience !== context.audience) throw Error('client_task_context_changed');
    };
    this.setData({ aiNativeEntryVisible: true, aiNativeTasks: [{ id: taskId, title: '解释这笔订单', status: view.task?.status ?? 'unknown',
      statusLabel: projection.modelStatus, updatedLabel: '', availabilityLabel: '模型生成说明，非业务结果', partial: false }] }, () => {
      if (!current() || this.clientTask !== controller) return;
      const widget = this.selectComponent?.('#ai-native-workbench');
      if (!widget) { this.clientTaskHostKey = ''; return; }
      if (key !== this.clientTaskHostKey) {
      const host: NativeAiHost = { context, clientModel: true,
        clientCancellation: () => current() && this.clientTask === controller ? controller.cancellationHost() : null,
        readAfterObservation: async requested => { requireContext(requested); await controller.refreshAfterObservation(taskId); requireContext(requested); },
        readPage: async (requested,signal,after) => {
          requireContext(requested);
          if (signal.aborted || typeof after !== 'string') throw Error('client_task_events_unavailable');
          const page = await controller.readEventPage(after); requireContext(requested);
          if (signal.aborted || 'status' in page) throw Error('client_task_events_resync');
          return { cursor: page.nextCursor, version: page.contractVersion, hasMore: page.hasMore,
            events: page.events.map(event => ({ cursor: event.cursor, taskId: event.taskId, version: event.contractVersion, type: event.type })) };
        },
        clock: { schedule: (action,delay) => setTimeout(action,delay), clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>) },
        knownEventTypes: ['task.transition','step.registered','step.changed','task.output_ready','task.input_refreshed','access.revoked'],
        readDetail: async requested => { requireContext(requested); await controller.refresh(); requireContext(requested); return this.projectClientTask(controller.snapshot()); },
        submitInput: async (requested,value) => {
          requireContext(requested); const input = value as { taskId?: unknown; inputRevision?: unknown; draft?: Record<string, unknown> } | null;
          const question = controller.snapshot().question;
          if (!question || !input || input.taskId !== taskId || input.inputRevision !== `${question.requestId}:${question.revision}`
            || !input.draft || Object.keys(input.draft).length !== 1 || typeof input.draft.clarification_text !== 'string') throw Error('client_task_input_changed');
          await controller.submitClarification(input.draft.clarification_text); requireContext(requested);
        },
        continueInput: async requested => { requireContext(requested); await controller.continueAnswer(); requireContext(requested); },
        openOrder: async requested => {
          requireContext(requested);
          const opened = await controller.openOrder(id => {
            requireContext(requested);
            if (id !== this.orderId) throw Error('client_order_navigation_changed');
            navigate(buildUrl(ROUTES.order, { id, service: this.serviceCode }));
          });
          if (!opened) throw Error('client_order_navigation_unavailable');
        },
        reconcile: async requested => { requireContext(requested); await controller.refresh(); requireContext(requested); },
      };
        widget?.attachHost?.(host); widget?.hostShow?.(true); this.clientTaskHostKey = key;
      }
      widget?.receiveClientSnapshot?.(projection,taskId);
    });
  },
  async ensureClientTask() {
    if (!this.currentOrder()) return null;
    if (this.clientTask) return this.clientTask;
    const session = currentSession(), version = contextVersion(), epoch = this.clientTaskEpoch, orderId = this.orderId;
    if (!session?.accessToken || session.customer.customerType !== 'personal') return null;
    const current = () => this.currentOrder(version) && this.clientTaskEpoch === epoch && currentSession() === session && this.orderId === orderId;
    const context = { tenantCode: PUBLIC_CONFIG.tenantCode, serviceCode: currentServiceCode(), customerId: session.customer.customerId,
      orderId, surface: 'client_miniprogram' as const, current }, key = clientTaskStorageKey(context);
    const read = () => { const value: unknown = wx.getStorageSync(key); return value === '' || value === null || value === undefined ? undefined : value; };
    const owner = createClientTaskSession({ context, api: clientTaskApi, readHost: readBookingHostCapabilities, now: serverNow,
      newKey: () => `client-task-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
      storage: { read, write: value => writeRequiredStorage(key,value) }, changed: view => this.applyClientTask(view,current) });
    this.clientTask = owner; await owner.open(); return current() ? owner : null;
  },
  async onExplainOrder() {
    if (this.clientTaskReading) return;
    const epoch = this.clientTaskEpoch; this.clientTaskReading = true;
    try { await (await this.ensureClientTask())?.explain(); }
    catch { if (epoch === this.clientTaskEpoch) this.setData({ aiClientTaskPhase: '原解释请求待核对，不重复调用模型' }); }
    finally { if (epoch === this.clientTaskEpoch) this.clientTaskReading = false; }
  },
  async onReadClientTask() {
    if (this.clientTaskReading) return;
    const epoch = this.clientTaskEpoch; this.clientTaskReading = true;
    try { await (await this.ensureClientTask())?.refresh(); }
    catch { if (epoch === this.clientTaskEpoch) this.setData({ aiClientTaskPhase: '原解释结果暂不可用' }); }
    finally { if (epoch === this.clientTaskEpoch) this.clientTaskReading = false; }
  },

  // 重新进入前撤下上次的原单、地址、费用与关联入口。原操作号仍由各自的持久化入口核对。
  withdrawOrder(view: ViewState) {
    this.loadVersion++;
    this.withdrawEntryActions();
    this.disposeClientTask();
    this.cancelPreviewVersion++;
    this.exchangeLoadVersion++;
    this.exchangeApprovalRows = [];
    this.feeInspectionId = "";
    this.feeExceptionIndex = 0;
    const { aiOriginalPaymentTarget, servicePhone } = this.data;
    this.setData({ ...initialOrderData(view), aiOriginalPaymentTarget, servicePhone });
  },

  onLoad(options: Record<string, string | undefined>) {
    this.aiFactsUnsubscribe?.();
    this.aiFactsUnsubscribe = sessionEvents.on(event => {
      // 同一会员、同一服务的续期可能由本次来源查询触发。保留查询入口和在途请求，重新核对结果。
      if (event.type === "refreshed") {
        this.withdrawEntryActions();
        this.disposeClientTask();
        this.setData({ sourceText: "", sourceIntent: "" });
        return;
      }
      this.withdrawOrder(event.type === "signed-out" ? blockedState("请登录后核对原订单", "", "去登录", "login")
        : blockedState("本人或服务已变化", "请重新核对订单所属服务。", "回订单列表", "none"));
    });
    this.aiOrderFactsActive = true;
    this.setData({ aiNativeOrderProjection: null, aiOrderFactsExpanded: false });
    this.orderId = options.id ?? "";
    this.serviceCode = options.service ?? "";
    const payment = options.paymentIntentId ?? '';
    this.setData({ aiOriginalPaymentTarget: /^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/u.test(payment) ? payment : '' });
    this.setData({ servicePhone: cachedMerchant()?.servicePhone ?? "" });
    if (!requireSignIn(buildUrl(ROUTES.order, { id: this.orderId, service: this.serviceCode }))) return;
  },

  onShow() {
    this.aiOrderFactsActive = true;
    this.setData({ aiNativeOrderProjection: null, aiOrderFactsExpanded: false });
    void this.load();
  },

  // Default-off lifecycle hooks are intentionally cleanup-only. They do not attach a host,
  // read AI data, or start polling until a server capability is wired in a later release.
  onHide() {
    this.aiOrderFactsActive = false;
    this.withdrawOrder(loadingState());
    this.selectComponent?.("#ai-native-workbench")?.hostHide?.();
  },

  onUnload() {
    this.withdrawEntryActions();
    this.disposeClientTask();
    this.aiFactsUnsubscribe?.(); this.aiFactsUnsubscribe = undefined;
    this.aiOrderFactsActive = false; this.loadVersion++; this.exchangeLoadVersion++; this.exchangeApprovalRows = [];
    this.selectComponent?.("#ai-native-workbench")?.hostLogout?.();
  },

  onToggleOrderFacts() {
    if (this.aiOrderFactsActive && this.data.view.status === "ready" && this.data.aiNativeOrderProjection) {
      this.setData({ aiOrderFactsExpanded: !this.data.aiOrderFactsExpanded });
    }
  },

  onPullDownRefresh() {
    if (this.data.cancelSubmitting || this.data.feeSubmitting || this.data.exchangeConfirming) {
      wx.stopPullDownRefresh();
      return;
    }
    this.load().finally(() => wx.stopPullDownRefresh());
  },

  async load(): Promise<void> {
    this.setData({ sourceAvailable: false, sourceBusy: false, sourceText: "", sourceIntent: "", sourceRepeat: false });
    this.withdrawEntryActions();
    const principal = principalVersion(), session = currentSession();
    if (!session) return this.withdrawOrder(blockedState("请登录后核对原订单", "", "去登录", "login"));
    if (!this.orderId) return this.withdrawOrder(blockedState("缺少原订单编号", "请从本人订单重新进入。", "回订单列表", "none"));
    const token = ++this.loadVersion; this.exchangeLoadVersion++; this.exchangeApprovalRows = [];
    // 刷新会重读费用版本。尚未提交的弹窗须重新选择，原操作与已核收据继续沿原号核对。
    const keepFeeResult = this.data.feePendingKey || !!this.data.feeReceiptText;
    if (!keepFeeResult) {
      this.feeInspectionId = "";
      this.feeExceptionIndex = 0;
    }
    this.setData({ feeLoading: true, ...(!keepFeeResult ? {
      showFee: false, feeTargetLabel: "", feeTargetAmount: null, feeTargetCurrency: "", feeTargetVersion: "", feeReason: "", feeError: ""
    } : {}) });
    this.setData({ exchangeRequests: [], exchangeLoadError: "", exchangeLoading: false, exchangeBlocked: true, exchangePending: false, showExchangeConsent: false, exchangeConsentReason: "", exchangeConsentTarget: null, exchangeConfirming: false });
    try {
      // 深链接/历史进入：订单属于其他服务时先经服务端切换（保护未提交清单）。
      if (this.serviceCode && currentServiceCode() !== this.serviceCode) {
        const target = await resolveOrderService(this.serviceCode);
        if (token !== this.loadVersion || !this.aiOrderFactsActive || principalVersion() !== principal) return;
        if (!target) {
          return this.withdrawOrder(blockedState("订单所属服务当前不可访问", "请核对当前会员与服务。", "刷新服务列表", "retry"));
        }
        const ok = await ensureServiceForOrder(target.code, target.name);
        if (!this.aiOrderFactsActive || principalVersion() !== principal) return;
        if (!ok) {
          if (token !== this.loadVersion) return;
          return this.withdrawOrder(blockedState("已保留当前租赁", "查看该订单需要切换到它所属的服务。", "回订单列表", "none"));
        }
        const next = currentSession();
        if (next?.serviceCode !== target.code || next.tenantCode !== session.tenantCode || next.customer.customerId !== session.customer.customerId
          || next.customer.customerType !== session.customer.customerType) {
          return this.withdrawOrder(blockedState("服务或本人身份已变化", "请重新选择订单。", "回订单列表", "none"));
        }
        // The switch invalidated the old load; bind a fresh read to the new session.
        return this.load();
      }
      const service = this.serviceCode || currentServiceCode();
      const bound = await verifyOrderService(service);
      if (token !== this.loadVersion || !this.aiOrderFactsActive || principalVersion() !== principal) return;
      if (!bound) return this.withdrawOrder(blockedState("暂时无法核实订单所属服务", "请重新登录并从本人订单进入。", "回订单列表", "none"));
      const [order, funding, fulfillment, extensions, fees, catalog] = await Promise.all([
        fetchOrder(this.orderId),
        fetchFunding(this.orderId).catch(() => undefined),
        fetchFulfillment(this.orderId).catch(() => undefined),
        listExtensions(this.orderId).catch(() => [] as RentalOrderExtension[]),
        // 旧宿主缺少费用读口时保留未开通提示，临时不可用只说明本次未能读取。
        fetchFeeItems(this.orderId).then(r => {
          if (r?.apiVersion !== "v1" || r.orderId !== this.orderId || !Array.isArray(r.items)
            || r.resolvedItems !== undefined && !Array.isArray(r.resolvedItems))
            throw new ApiError("INVALID_RESPONSE", "费用明细与原订单不一致");
          const allItems = [...r.items, ...(r.resolvedItems ?? [])];
          if (new Set(allItems.map(item => JSON.stringify([item.inspectionId, item.exceptionIndex]))).size !== allItems.length
            || r.resolvedItems?.some(item => item.responseStatus !== "not_required" || item.amount !== 0))
            throw new ApiError("INVALID_RESPONSE", "费用明细与调零历史依据不一致，请重新核对。");
          return { available: true, items: r.items, resolvedItems: r.resolvedItems, pendingCount: r.pendingCount, loadError: "" };
        }).catch(error => {
          if (isApiError(error) && [401, 403].includes(error.status)) throw error;
          return isApiError(error) && [404, 501].includes(error.status)
            ? { available: false, loadError: "" } : { available: true, loadError: describeError(error).message };
        }),
        service ? loadCatalog(service, false).catch(() => undefined) : Promise.resolve(undefined),
        ensureCurrentZone()
      ]);
      const latest = currentSession();
      if (token !== this.loadVersion || principalVersion() !== principal || latest?.serviceCode !== service
        || latest.tenantCode !== session.tenantCode || latest.customer.customerId !== session.customer.customerId
        || latest.customer.customerType !== session.customer.customerType) return;
      if (!this.aiOrderFactsActive || order?.id !== this.orderId || funding && funding.orderId !== order.id
        || fulfillment && fulfillment.orderId !== order.id || extensions.some(row => row.orderId !== order.id)) {
        return this.withdrawOrder(blockedState("原订单资料不一致", "请从本人订单重新核对。", "回订单列表", "none"));
      }
      this.serviceCode = service;
      const serviceCatalog = catalog?.tenantCode === latest.tenantCode && catalog.workspace.workspaceCode === service ? catalog : undefined;
      this.render(order, funding, fulfillment, extensions, fees, serviceCatalog);
      this.refreshFeeReferences();
      this.refreshCancellationReference();
      this.setData({ sourceAvailable: latest.customer.customerType === "personal", serviceName: currentService()?.name || service });
      void this.loadExchangeProgress();
    } catch (error) {
      if (token !== this.loadVersion || isApiError(error, "STALE_CONTEXT")) return;
      if (isApiError(error) && [401, 403, 404].includes(error.status)) {
        return this.withdrawOrder(blockedState("订单暂不可访问", "该订单不属于你，或所属服务当前不可访问。", "回订单列表", "none"));
      }
      // 只有留在原页、原身份下的普通下拉刷新失败时才保留已有内容。
      if (this.data.order) {
        this.setData({ feeLoadError: "本次未能重新核实费用，请刷新原订单后再办理。" });
        toast("刷新失败，已保留已加载的订单信息");
      }
      else this.setData({ view: errorState(error) });
    } finally {
      if (token === this.loadVersion) this.setData({ feeLoading: false });
    }
  },

  /** This reader cannot clear unknown command references or grant new spending. */
  async onBookingSource() {
    const version = this.loadVersion, id = this.orderId;
    if (!this.currentOrder() || !this.data.sourceAvailable || this.data.sourceBusy) return;
    let session: ReturnType<typeof captureWaitlist>;
    try { session = captureWaitlist(); } catch { return toast("请以原账户重新进入订单"); }
    const current = () => session.current() && session.serviceCode === this.serviceCode && version === this.loadVersion
      && this.data.view.status === "ready" && this.data.sourceAvailable && this.data.order?.id === id;
    if (!current()) return;
    this.setData({ sourceBusy: true, sourceText: "", sourceIntent: "", sourceRepeat: false });
    try {
      const source = await waitlist.orderSource(id);
      if (!current()) return;
      const kind = { original: "原清单方案", location: "其他履约地点", reschedule: "改期方案", substitute: "替代型号" }[source.kind];
      if (source.orderId !== id || !kind || !Number.isFinite(Date.parse(source.observedAt))
        || !(source.source === "instant" || source.source === "intent" && source.revision > 0 && /^[a-zA-Z0-9_.:-]{1,191}$/.test(source.intentId)))
        throw new Error("来源待核");
      this.setData({ sourceText: [source.source === "instant" ? "当次找货" : "候补修订 " + source.revision, kind, source.observedAt].join(" · ")
          + "\n" + orderSourceFacts(source, this.data.order!, value => formatBusinessDateTime(value, this.data.timeZone)),
        sourceIntent: source.source === "intent" ? source.intentId : "", sourceRepeat: !!cancelledSearchDemand(source, this.data.order!) });
    } catch { if (current()) this.setData({ sourceText: "暂未查到可核对的找货来源" }); }
    finally { if (current()) this.setData({ sourceBusy: false }); }
  },

  onOpenIntent() {
    if (this.currentOrder() && this.data.sourceIntent && this.data.sourceAvailable && currentSession()?.customer.customerType === "personal")
      navigate(buildUrl(ROUTES.waitlist, { intent: this.data.sourceIntent, service: this.serviceCode, fromOrder: this.orderId }));
  },

  onRepeatSearch() {
    if (this.currentOrder() && this.data.sourceAvailable && this.data.sourceRepeat && !this.data.sourceBusy
      && this.data.order?.status === "cancelled" && currentSession()?.customer.customerType === "personal")
      navigate(buildUrl(ROUTES.waitlist, { view: "again", service: this.serviceCode, fromOrder: this.orderId }));
  },

  async loadExchangeProgress(): Promise<void> {
    const orderId = this.orderId, customerId = currentSession()?.customer.customerId;
    const service = currentServiceCode(), version = contextVersion(), request = ++this.exchangeLoadVersion;
    const current = () => this.aiOrderFactsActive && request === this.exchangeLoadVersion && this.orderId === orderId
      && this.data.view.status === "ready" && this.data.order?.id === orderId && isSignedIn()
      && contextVersion() === version && currentServiceCode() === service && currentSession()?.customer.customerId === customerId;
    if (!customerId || !service || currentSession()?.customer.customerType !== "personal" || !current()) return;
    this.exchangeApprovalRows = [];
    this.setData({ exchangeLoading: true, exchangeRequests: [], exchangeLoadError: "", exchangeBlocked: true, showExchangeConsent: false, exchangeConsentTarget: null, exchangeConsentReason: "" });
    try {
      const operation = this.exchangeConsentOperation();
      this.setData({ exchangePending: Boolean(operation.pending()) });
      const rows = await fetchEnterpriseOrderExchangeApprovals(orderId);
      if (!current()) return;
      if (!Array.isArray(rows) || rows.length > 200 || rows.some(row => row.orderId !== orderId || row.applicantCustomerId !== customerId || !row.workspaceId)) throw new Error("原换货申请与本人订单不匹配");
      const labels: Record<EnterpriseExchangeApprovalView["state"], string> = { pending: "待企业批准", approved: "已批准，待本人确认费用", rejected: "已拒绝", withdrawn: "已撤回", expired: "已失效，不能用原批准执行", consumed: "原批准已消费" };
      const time = (value: string) => Number.isFinite(Date.parse(value)) ? formatBusinessDateTime(value, this.data.timeZone) : "原时间缺失";
      const money = (value: number, currency: string) => Number.isFinite(value) && currency ? formatMoney(value, currency) : "原金额缺失";
      this.exchangeApprovalRows = rows;
      this.setData({ exchangeBlocked: Boolean(operation.pending()), exchangeRequests: rows.map(row => ({ id: row.id, items: `${row.preview.originalItemGroupName} → ${row.preview.replacementItemGroupName}`,
        stateLabel: row.state === "approved" && row.execution === "original_merchant_execution_not_connected" ? "本次费用变更暂不可执行"
          : row.state === "approved" && row.employeeConfirmation ? "本人已确认费用，换货未执行" : labels[row.state],
        tone: ["pending", "approved"].includes(row.state) ? "warning" : "neutral", amount: money(row.preview.additionalAmount, row.preview.currency),
        deposit: money(row.preview.depositDelta, row.preview.currency), preAuth: money(row.preview.preAuthDelta, row.preview.currency),
        expires: time(row.expiresAt), reason: row.reason, confirmedAt: row.employeeConfirmation ? time(row.employeeConfirmation.confirmedAt) : "",
        canConfirm: row.state === "approved" && !row.employeeConfirmation })) });
    } catch (error) { if (current()) this.setData({ exchangeLoadError: describeError(error).message, exchangeRequests: [] }); }
    finally { if (current()) this.setData({ exchangeLoading: false }); }
  },

  exchangeConsentOperation() {
    const epoch = this.loadVersion, orderId = this.orderId;
    return enterpriseExchangeConfirmation(orderId, () => {
      if (!this.aiOrderFactsActive || this.loadVersion !== epoch || this.orderId !== orderId || this.data.view.status !== "ready" || this.data.order?.id !== orderId) throw new Error("原订单页面已变化，确认已隔离");
    });
  },

  onOpenExchangeConsent(event: WechatMiniprogram.TouchEvent) {
    if (!this.aiOrderFactsActive || this.data.view.status !== "ready" || this.data.exchangeBlocked || this.data.exchangeLoading || this.data.exchangeConfirming) return;
    const id = String(event.currentTarget.dataset.id ?? ""), row = this.exchangeApprovalRows.find(row => row.id === id), target = this.data.exchangeRequests.find(row => row.id === id);
    if (!row || !target?.canConfirm) return;
    this.setData({ showExchangeConsent: true, exchangeConsentTarget: target, exchangeConsentReason: "" });
  },
  onExchangeConsentReason(event: WechatMiniprogram.Input) {
    if (!this.data.exchangeConfirming) this.setData({ exchangeConsentReason: String(event.detail.value ?? "").slice(0, 500) });
  },
  onCloseExchangeConsent() {
    if (!this.data.exchangeConfirming) this.setData({ showExchangeConsent: false, exchangeConsentTarget: null, exchangeConsentReason: "" });
  },
  async onConfirmExchangeExpense() {
    const target = this.data.exchangeConsentTarget, reason = this.data.exchangeConsentReason.trim();
    const row = this.exchangeApprovalRows.find(row => row.id === target?.id);
    if (!this.data.showExchangeConsent || !row || !reason || this.data.exchangeBlocked || this.data.exchangeLoading || this.data.exchangeConfirming) return;
    const operation = this.exchangeConsentOperation();
    this.setData({ exchangeConfirming: true, exchangeLoadError: "" });
    try {
      operation.current();
      const answer = await wx.showModal({ title: "确认本次已批准费用", content: `${target!.items}\n新增支出 ${target!.amount}\n押金差额 ${target!.deposit}；预授权差额 ${target!.preAuth}\n仅确认本次费用，不代替商户检查、收付款或换货执行。`, confirmText: "确认费用" });
      operation.current(); if (!answer.confirm) return;
      await operation.confirm(row, reason); operation.current();
      this.setData({ showExchangeConsent: false, exchangeConsentTarget: null, exchangeConsentReason: "" });
      await this.loadExchangeProgress();
    } catch (error) {
      try { operation.current(); this.setData({ exchangeLoadError: describeError(error).message }); } catch { /* Keep the durable original for the old identity. */ }
    } finally {
      try { operation.current(); const pending = Boolean(operation.pending()); this.setData({ exchangeConfirming: false, exchangePending: pending, exchangeBlocked: pending || Boolean(this.data.exchangeLoadError) }); } catch { /* Lifecycle cleanup owns the visible state. */ }
    }
  },
  async onRecoverExchangeExpense() {
    if (!this.aiOrderFactsActive || this.data.exchangeConfirming) return;
    const operation = this.exchangeConsentOperation();
    this.setData({ exchangeConfirming: true, exchangeLoadError: "" });
    try { await operation.recover(); operation.current(); await this.loadExchangeProgress(); }
    catch (error) { try { operation.current(); this.setData({ exchangeLoadError: describeError(error).message }); } catch { /* Do not publish a late old-owner result. */ } }
    finally { try { operation.current(); const pending = Boolean(operation.pending()); this.setData({ exchangeConfirming: false, exchangePending: pending, exchangeBlocked: pending || Boolean(this.data.exchangeLoadError) }); } catch { /* Lifecycle cleanup owns the visible state. */ } }
  },
  onReadExchangeProgress() { if (!this.data.exchangeConfirming) void this.loadExchangeProgress(); },
  onExchangeRequest() {
    if (!this.aiOrderFactsActive || this.data.view.status !== "ready" || this.data.order?.id !== this.orderId || this.data.exchangeConfirming) return;
    if (!requireSignIn(buildUrl(ROUTES.order, { id: this.orderId, service: this.serviceCode }))) return;
    navigate(buildUrl(ROUTES.exchange, { id: this.orderId, service: currentServiceCode() }));
  },

  render(
    order: ClientOrderView,
    funding: RentalFundingBalance | undefined,
    fulfillment: ClientFulfillmentView | undefined,
    extensions: RentalOrderExtension[],
    fees: Partial<Pick<ClientFeeItemsResponse, "items" | "resolvedItems" | "pendingCount">> & { available: boolean; loadError: string },
    catalog?: ClientCatalogResponse
  ) {
    const knownZone = zoneOf(currentServiceCode());
    const timeZone = knownZone ?? "Asia/Shanghai";
    const currency = order.currency ?? "";
    const pendingExtension = extensions.some((row) => row.status === "pending_payment");
    const presentation = presentOrder({
      status: order.status,
      startAt: order.startAt,
      endAt: order.endAt,
      effectiveEndAt: order.effectiveEndAt,
      currency,
      funding: funding ? { rental: funding.rental, deposit: funding.deposit, preauthorization: funding.preauthorization } : undefined,
      pendingExtension,
      now: serverNow()
    });
    const allocationByLine = new Map<string, string[]>();
    const orderLineIds = new Set(order.lines.map(line => line.id));
    const allocations = order.allocations;
    const verifiedAllocations = Array.isArray(allocations)
      && new Set(allocations.map(row => row.id)).size === allocations.length
      && allocations.every(row => row.id && orderLineIds.has(row.orderLineId) && Number.isSafeInteger(row.quantity) && row.quantity > 0);
    for (const allocation of verifiedAllocations ? allocations : []) {
      const list = allocationByLine.get(allocation.orderLineId) ?? [];
      list.push(["数量 " + allocation.quantity, allocationLabel(allocation.status), allocation.assetNo].filter(Boolean).join(" · "));
      allocationByLine.set(allocation.orderLineId, list);
    }
    const lines = order.lines.map((line) => ({
      key: line.id,
      name: line.itemGroupName,
      option: line.pricingGroupName ?? "",
      quantity: line.quantity,
      amount: line.amount,
      allocation: allocationByLine.get(line.id)?.join("、") ?? (verifiedAllocations ? "尚无履约分配" : "履约明细待核实")
    }));
    const charges = order.chargeLines
      .filter((row) => row.type !== "rental" && row.type !== "deposit" && row.type !== "preauthorization")
      .map((row, index) => ({ key: `${row.type}-${index}`, label: row.name || chargeLabel(row.type), amount: row.amount }));
    const balance = presentation.balance ?? null;
    const effectiveEnd = order.effectiveEndAt ?? order.endAt;
    // 收货地址一律来自订单快照 ClientOrderView.deliveryAddress（不依赖已弃用的旁表）；仅配送订单有值。
    const address = order.deliveryAddress;
    const deliveryAddressText = address ? [address.province, address.city, address.district, address.detail].filter(Boolean).join(" ") : "";
    const localDelivery = isDeliveryMode(order.fulfillmentMode);
    const shipped = order.fulfillmentMode === "carrier_shipping";
    const modeLabel = fulfillmentLabel(order.fulfillmentMode);
    const feeItems = [...(fees.items ?? []), ...(fees.resolvedItems ?? [])].map((item, index) => {
      const resolved = item.responseStatus === "not_required";
      const responseVersion = typeof item.responseVersion === "string" && item.responseVersion.trim() ? item.responseVersion : "";
      const noteParts: string[] = [];
      if (item.responseStatus === "pending" && !responseVersion)
        noteParts.push("当前费用缺少可核对版本，请刷新原订单或联系商户核实。");
      let pendingReference = false;
      try { pendingReference = !!captureFeeResponse(order.id, item.inspectionId, item.exceptionIndex).pending(); }
      catch { pendingReference = true; }
      if (item.responseReason) noteParts.push(`你的说明：${item.responseReason}`);
      if (item.evidenceCount) noteParts.push(`商户上传凭证 ${item.evidenceCount} 项`);
      return {
        key: `${item.inspectionId}-${item.exceptionIndex}`,
        inspectionId: item.inspectionId,
        exceptionIndex: item.exceptionIndex,
        sourceLabel: "原检查编号 " + (item.inspectionId || "待核实") + " · 异常项 "
          + (Number.isInteger(item.exceptionIndex) && item.exceptionIndex >= 0 ? item.exceptionIndex + 1 : "待核实"),
        stage: item.stage === "pickup" ? `${catalog?.terminology?.pickupLabel ?? "领取"}检查` : `${catalog?.terminology?.returnLabel ?? "归还"}检查`,
        description: item.description || chargeLabel(item.code),
        amount: item.amount,
        currency: item.currency,
        statusLabel: resolved ? "已调零 · 无需再次回应" : item.responseStatus === "confirmed" ? "已确认"
          : item.responseStatus === "disputed" ? "已提异议" : item.responseStatus === "pending" ? "待确认" : "回应状态待核实",
        statusTone: resolved ? "neutral" : item.responseStatus === "confirmed" ? "success" : item.responseStatus === "disputed" ? "warning" : "danger",
        responseVersion,
        resolved,
        resolvedHeading: resolved && index === (fees.items?.length ?? 0),
        actionable: item.responseStatus === "pending" && !!responseVersion,
        pendingReference,
        note: noteParts.join("\n"),
        reviewedAt: formatBusinessDateTime(item.reviewedAt, timeZone),
        historyKnown: Array.isArray(item.history),
        adjustmentsKnown: Array.isArray(item.adjustments),
        history: (Array.isArray(item.history) ? item.history : []).map((row, index) => ({
          key: "response:" + index,
          decision: row.decision === "confirmed" ? "确认费用" : row.decision === "disputed" ? "提出异议" : "回应状态待核实",
          reason: row.reason || "原记录未提供说明",
          at: formatBusinessDateTime(row.respondedAt, timeZone),
          originalAt: row.respondedAt || "时间待提供"
        })),
        adjustments: (Array.isArray(item.adjustments) ? item.adjustments : []).map((row, index) => ({
          key: "adjustment:" + index,
          before: formatMoney(row.fromAmount, item.currency || undefined),
          after: formatMoney(row.toAmount, item.currency || undefined),
          reason: row.reason || "原记录未提供说明",
          at: formatBusinessDateTime(row.adjustedAt, timeZone),
          originalAt: row.adjustedAt || "时间待提供"
        }))
      };
    });
    const feeTarget = this.data.showFee ? feeItems.find(row => row.inspectionId === this.feeInspectionId
      && row.exceptionIndex === this.feeExceptionIndex) : undefined;
    this.setData({
      view: readyState(),
      ...(this.data.showFee ? { feeTargetLabel: feeTarget?.description ?? "原检查 " + this.feeInspectionId + " · 异常项 " + (this.feeExceptionIndex + 1),
        feeTargetAmount: feeTarget?.amount ?? null, feeTargetCurrency: feeTarget?.currency ?? "", feeTargetVersion: "" } : {}),
      aiEntryActionsAvailable: this.aiOrderFactsActive && order.id === this.orderId && currentSession()?.customer.customerType === 'personal',
      aiEntryActionsContext: JSON.stringify([contextVersion(), currentServiceCode(), currentSession()?.customer.customerId,
        order.id, order.updatedAt, this.loadVersion]),
      aiNativeOrderProjection: this.aiOrderFactsActive ? customerOrderFacts(order, this.orderId) : null,
      order,
      // 微信 setData 忽略 undefined，缺失的投影须显式撤下旧值。
      funding: funding ?? null,
      fulfillment: fulfillment ?? null,
      presentation,
      currency,
      timeZone,
      zoneNote: knownZone ? zoneLabel(timeZone) : "营业时区暂未获取，以下时间按 Asia/Shanghai 显示",
      startText: formatBusinessDateTime(order.startAt, timeZone),
      endText: formatBusinessDateTime(order.endAt, timeZone),
      effectiveEndText: formatBusinessDateTime(effectiveEnd, timeZone),
      extended: Boolean(order.effectiveEndAt && order.effectiveEndAt !== order.endAt),
      fulfillmentMode: modeLabel && modeLabel !== order.fulfillmentMode ? modeLabel : "待核实",
      localDelivery, shipped,
      pickupActionLabel: shipped ? "签收" : localDelivery ? "交付" : catalog?.terminology?.pickupLabel ?? "领取",
      returnActionLabel: shipped ? "交寄" : catalog?.terminology?.returnLabel ?? "归还",
      hasDeliveryAddress: Boolean(address),
      deliveryRecipientLine: address ? `${address.recipient} · ${address.phoneMasked}` : "",
      deliveryAddressText,
      lines,
      charges,
      balance,
      balanceText: balance === null ? "资金状态待核" : balance > 0 ? "待补款 " + formatMoney(balance, currency || undefined)
        : balance < 0 ? "多收待核 " + formatMoney(-balance, currency || undefined)
          : pendingExtension ? "租金无待付，续租尚未生效，请勿重复付款" : "租金无待付",
      refundText: funding && funding.rental.refunded > 0 ? `已退款 ${formatMoney(funding.rental.refunded, currency || undefined)}` : "",
      depositText: funding ? [
        `应收 ${formatMoney(funding.deposit.requiredAmount, currency || undefined)}`,
        `已收 ${formatMoney(funding.deposit.collected, currency || undefined)}`,
        `净抵扣 ${formatMoney(funding.deposit.captured, currency || undefined)}`,
        `累计实退 ${formatMoney(funding.deposit.refunded, currency || undefined)}`,
        `其中抵扣实退 ${formatMoney(funding.deposit.captureRefunded, currency || undefined, { missing: "待核实" })}`
      ].join(" · ") : "",
      preAuthText: funding ? `应冻 ${formatMoney(funding.preauthorization.requiredAmount, currency || undefined)} · 已冻 ${formatMoney(funding.preauthorization.frozen, currency || undefined)} · 已扣 ${formatMoney(funding.preauthorization.captured, currency || undefined)} · 已释放 ${formatMoney(funding.preauthorization.released, currency || undefined)}` : "",
      overdue: order.status === "renting" && Date.parse(effectiveEnd) < serverNow(),
      extensions: extensions.map((row) => ({
        id: row.id,
        label: extensionLabel(row.status),
        period: `延长至 ${formatBusinessDateTime(row.newEndAt, timeZone)}`,
        amount: row.payableAmount,
        status: row.status,
        tone: row.status === "effective" ? "success" : row.status === "pending_payment" ? "warning" : "neutral"
      })),
      pendingCancelKey: false,
      feeAvailable: fees.available,
      feeLoadError: fees.loadError,
      feeItems,
      feeHistoryKey: "",
      feePending: fees.pendingCount ?? (fees.items ?? []).filter(row => row.responseStatus === "pending").length,
      feeResolvedNote: fees.resolvedItems === undefined ? "原接口未提供调零费用历史，待核实。"
        : fees.resolvedItems.length ? "" : "原记录未列调零费用历史。"
    });
  },

  // 同一会员也可能在原操作回包前离开再进入。同时核对页面和会话代次。
  currentOrder(version = contextVersion(), load?: number) {
    return this.aiOrderFactsActive && (load === undefined || this.loadVersion === load) && this.data.view.status === "ready" && this.data.order?.id === this.orderId
      && isSignedIn() && version === contextVersion() && currentServiceCode() === this.serviceCode;
  },

  onAction(event: WechatMiniprogram.TouchEvent) {
    const code = String(event.currentTarget.dataset.code ?? "");
    if (!this.currentOrder()) return;
    switch (code) {
      case "pay":
        navigate(buildUrl(ROUTES.pay, { id: this.orderId, service: this.serviceCode }));
        return;
      case "cancel":
        void this.openCancel();
        return;
      case "extend":
        navigate(buildUrl(ROUTES.extend, { id: this.orderId, service: this.serviceCode }));
        return;
      case "guide":
        this.setData({ showGuide: true });
        return;
      case "contact":
      default:
        callPhone(this.data.servicePhone);
    }
  },

  /* ---------- 取消 ---------- */
  refreshCancellationReference() {
    if (!this.currentOrder()) return;
    try {
      const operationKey = captureCancellation(this.orderId).pending() ?? "";
      this.setData({ pendingCancelKey: !!operationKey, cancelOperationKey: operationKey, cancelReferenceError: "" });
    } catch (error) {
      this.setData({ pendingCancelKey: true, cancelReferenceError: describeError(error).message });
    }
  },
  async openCancel() {
    const version = contextVersion();
    if (!this.currentOrder(version)) return;
    const request = ++this.cancelPreviewVersion;
    this.refreshCancellationReference();
    this.setData({ showCancel: true, cancelLoading: false, cancelError: "", cancelPreview: null, cancelReason: "" });
    if (this.data.pendingCancelKey) return;
    this.setData({ cancelLoading: true });
    const current = () => this.currentOrder(version) && this.data.showCancel && this.cancelPreviewVersion === request;
    try {
      const preview = await previewCancellation(this.orderId);
      if (!current()) return;
      if (preview?.orderId !== this.orderId || preview.currency !== this.data.order?.currency || !Number.isFinite(preview.cancellationCharge))
        throw new Error("取消费用与原订单不一致，请重新核对");
      this.setData({ cancelLoading: false, cancelPreview: { charge: preview.cancellationCharge, calculatedAt: preview.calculatedAt } });
    } catch (error) {
      if (current()) this.setData({ cancelLoading: false, cancelError: describeError(error).message });
    }
  },

  onCloseCancel() {
    if (this.data.cancelSubmitting) return;
    this.setData({ showCancel: false });
  },

  onPickReason(event: WechatMiniprogram.TouchEvent) {
    if (this.data.pendingCancelKey || this.data.cancelSubmitting) return;
    this.setData({ cancelReason: String(event.currentTarget.dataset.reason ?? "") });
  },

  onReasonInput(event: WechatMiniprogram.Input) {
    if (this.data.pendingCancelKey || this.data.cancelSubmitting) return;
    this.setData({ cancelReason: String(event.detail.value ?? "").slice(0, 200) });
  },

  async onConfirmCancel() {
    const version = contextVersion(), load = this.loadVersion;
    if (!this.currentOrder(version) || !this.data.showCancel || this.data.cancelLoading || this.data.cancelSubmitting || !this.data.cancelPreview) return;
    this.refreshCancellationReference();
    if (this.data.pendingCancelKey) return this.onReadCancellation();
    const reason = this.data.cancelReason.trim();
    if (!reason) {
      this.setData({ cancelError: "请选择或填写取消原因" });
      return;
    }
    const owner = captureCancellation(this.orderId);
    let key: string | undefined;
    this.setData({ cancelSubmitting: true, cancelReading: false, cancelError: "", cancelReason: reason });
    try {
      key = owner.begin();
      this.setData({ cancelOperationKey: key, pendingCancelKey: true });
      const result = await cancelOrder(this.orderId, reason, key);
      if (!this.currentOrder(version, load) || !owner.current()) return;
      if (owner.pending() !== key || result?.order?.id !== this.orderId || result.order.status !== "cancelled")
        throw new ApiError("INVALID_RESPONSE", "取消结果与原订单不一致");
      owner.clear(key);
      toast(result.replayed ? "订单此前已取消" : "订单已取消，退款以资金状态为准", { duration: 3000 });
      this.withdrawOrder(loadingState());
      await this.load();
    } catch (error) {
      if (!this.currentOrder(version, load) || !owner.current()) return;
      if (isApiError(error) && [401, 403].includes(error.status))
        return this.withdrawOrder(blockedState("订单操作权限已变化", "请重新核对原订单。", "重新核对", "retry"));
      this.refreshCancellationReference();
      this.setData({ cancelError: describeError(error).message + (key ? "。取消结果待核，请查询原取消收据。" : "") });
    } finally {
      if (this.currentOrder(version, load)) this.setData({ cancelSubmitting: false });
    }
  },

  async onReadCancellation() {
    const version = contextVersion(), load = this.loadVersion;
    if (!this.currentOrder(version) || this.data.cancelLoading || this.data.cancelSubmitting) return;
    const owner = captureCancellation(this.orderId);
    this.setData({ cancelSubmitting: true, cancelReading: true, cancelError: "", cancelReferenceError: "" });
    try {
      const key = owner.pending();
      if (!key) throw new Error("原取消引用暂不可核，请重新读取订单");
      this.setData({ cancelOperationKey: key, pendingCancelKey: true });
      const receipt = await readCancellationReceipt(this.orderId, key);
      if (!this.currentOrder(version, load) || !owner.current()) return;
      if (owner.pending() !== key || receipt.orderId !== this.orderId || receipt.operationKey !== key
        || !["committed", "unknown"].includes(receipt.status)) throw new Error("原取消收据与本次操作不一致");
      if (receipt.status === "unknown") throw new Error("尚未查到原取消的已提交收据，结果仍待核，请保留原号继续核对");
      owner.clear(key);
      toast("已核实原取消收据，退款以资金记录为准", { duration: 3000 });
      this.withdrawOrder(loadingState());
      await this.load();
    } catch (error) {
      if (!this.currentOrder(version, load) || !owner.current()) return;
      if (isApiError(error) && [401, 403, 404].includes(error.status))
        return this.withdrawOrder(blockedState("原取消当前不可读取", "请以原账号和所属服务重新核对，原操作引用继续保留。", "重新核对", "retry"));
      this.refreshCancellationReference();
      this.setData({ cancelError: describeError(error).message, cancelReferenceError: describeError(error).message });
    } finally {
      if (this.currentOrder(version, load)) this.setData({ cancelSubmitting: false, cancelReading: false });
    }
  },

  /* ---------- 取还指引 ---------- */
  onCloseGuide() {
    this.setData({ showGuide: false });
  },

  onCall() {
    callPhone(this.data.servicePhone);
  },

  /* ---------- MP-11 费用确认与异议 ---------- */
  onToggleFeeHistory(event: WechatMiniprogram.TouchEvent) {
    if (!this.currentOrder() || !this.data.feeAvailable) return;
    const key = event.currentTarget.dataset.key;
    if (!this.data.feeItems.some(row => row.key === key)) return;
    this.setData({ feeHistoryKey: this.data.feeHistoryKey === key ? "" : key });
  },

  refreshFeeReferences() {
    if (!this.currentOrder()) return;
    try {
      const feeReferences = pendingFeeResponses(this.orderId);
      this.setData({ feeReferences, feeReferenceError: "", feeItems: this.data.feeItems.map(row => ({ ...row,
        pendingReference: feeReferences.some(ref => ref.inspectionId === row.inspectionId && ref.exceptionIndex === row.exceptionIndex) })) });
    } catch (error) { this.setData({ feeReferences: [], feeReferenceError: describeError(error).message }); }
  },

  onFeeOriginal(event: WechatMiniprogram.TouchEvent) {
    if (!this.currentOrder() || this.data.feeLoading || this.data.feeSubmitting) return;
    const ref = this.data.feeReferences.find(row => row.key === event.currentTarget.dataset.key);
    if (!ref) return;
    const item = this.data.feeItems.find(row => row.inspectionId === ref.inspectionId && row.exceptionIndex === ref.exceptionIndex);
    this.feeInspectionId = ref.inspectionId;
    this.feeExceptionIndex = ref.exceptionIndex;
    this.setData({ showFee: true, feeTargetLabel: item?.description ?? "原检查 " + ref.inspectionId + " · 异常项 " + (ref.exceptionIndex + 1),
      feeTargetAmount: item?.amount ?? null, feeTargetCurrency: item?.currency ?? "", feeReason: "", feeError: "",
      feeTargetVersion: "", feeReceiptText: "", feeReceiptRejected: false, feePendingKey: true, feeOperationKey: ref.operationKey });
  },

  async onReadFeeReceipt() {
    const version = contextVersion(), load = this.loadVersion;
    if (!this.currentOrder(version) || this.data.feeLoading || !this.data.showFee || this.data.feeSubmitting
      || !this.data.feePendingKey || !this.data.feeOperationKey) return;
    const inspectionId = this.feeInspectionId, exceptionIndex = this.feeExceptionIndex, key = this.data.feeOperationKey;
    let owner: ReturnType<typeof captureFeeResponse> | undefined;
    let verified = false;
    this.setData({ feeSubmitting: true, feeError: "" });
    try {
      owner = captureFeeResponse(this.orderId, inspectionId, exceptionIndex);
      if (owner.pending() !== key) throw new Error("原费用回应引用已变化，请重新进入原订单核对。");
      const receipt = await readFeeResponseReceipt(this.orderId, inspectionId, exceptionIndex, key);
      if (!this.currentOrder(version, load) || !owner.current()) return;
      if (owner.pending() !== key || receipt?.apiVersion !== "v1" || receipt.orderId !== this.orderId
        || receipt.inspectionId !== inspectionId || receipt.exceptionIndex !== exceptionIndex || receipt.operationKey !== key
        || !["committed", "unknown", "rejected"].includes(receipt.status)) throw new Error("原费用回应收据与本次定位不一致，请保留原号核对。");
      if (receipt.status === "unknown") throw new Error("尚未查到原费用回应的已提交收据，请保留原号继续查询，不能重新提交。");
      if (receipt.status === "rejected" && receipt.code !== "fee_version_changed")
        throw new Error("原费用回应拒绝依据不完整，请保留原号继续核对。");
      if (receipt.status === "committed" && (!["confirmed", "disputed"].includes(receipt.decision)
        || !receipt.respondedAt || !Number.isFinite(Date.parse(receipt.respondedAt))))
        throw new Error("原费用回应收据依据不完整，请保留原号继续核对。");
      verified = true;
      this.setData({ feeReceiptRejected: receipt.status === "rejected", feeReceiptText: [
        receipt.status === "rejected" ? "本次原费用回应已拒绝" : "原费用回应已核实", "原订单 " + receipt.orderId,
        "原检查 " + receipt.inspectionId + " · 异常项 " + (receipt.exceptionIndex + 1), "原操作号 " + receipt.operationKey,
        ...(receipt.status === "rejected" ? ["费用及回应依据已变化，请重读当前费用后重新选择。"] : [
          "当时回应 " + (receipt.decision === "confirmed" ? "确认费用" : "对费用提出异议"),
          "回应时刻 " + formatBusinessDateTime(receipt.respondedAt, this.data.timeZone), this.data.zoneNote])].join("\n") });
      owner.clear(key);
      this.setData({ feePendingKey: false, feeSubmitting: false });
      this.refreshFeeReferences();
      await this.load();
    } catch (error) {
      if (!this.currentOrder(version, load) || owner && !owner.current()) return;
      if (isApiError(error) && [401, 403, 404].includes(error.status))
        return this.withdrawOrder(blockedState("原费用回应当前不可读取", "请以原账号和所属服务重新核对，原操作引用继续保留。", "重新核对", "retry"));
      this.setData({ feePendingKey: true, feeError: verified
        ? "原回应结果已核实，本机原引用尚未清理，请继续沿原号核对。" : describeError(error).message });
    } finally { if (this.currentOrder(version, load)) this.setData({ feeSubmitting: false }); }
  },

  onFeeAction(event: WechatMiniprogram.TouchEvent) {
    if (!this.currentOrder() || this.data.feeLoading || this.data.feeSubmitting) return;
    const inspectionId = String(event.currentTarget.dataset.inspection ?? "");
    const exceptionIndex = Number(event.currentTarget.dataset.index ?? 0);
    const mode = String(event.currentTarget.dataset.mode ?? "confirm") === "dispute" ? "dispute" : "confirm";
    const item = this.data.feeItems.find((row) => row.inspectionId === inspectionId && row.exceptionIndex === exceptionIndex);
    if (!item) return;
    this.feeInspectionId = inspectionId;
    this.feeExceptionIndex = exceptionIndex;
    let pending: string | undefined;
    try { pending = captureFeeResponse(this.orderId, inspectionId, exceptionIndex).pending(); }
    catch (error) {
      this.setData({ showFee: true, feeTargetLabel: item.description, feeTargetAmount: item.amount, feeTargetCurrency: item.currency,
        feeTargetVersion: "", feeReason: "", feeReceiptText: "", feeReceiptRejected: false,
        feeError: describeError(error).message, feePendingKey: true, feeOperationKey: "" });
      return;
    }
    if ((!item.actionable || this.data.feeLoadError) && !pending) return;
    this.setData({ showFee: true, feeMode: mode, feeTargetLabel: item.description, feeTargetAmount: item.amount, feeTargetCurrency: item.currency,
      feeTargetVersion: pending ? "" : item.responseVersion, feeReason: "", feeError: "", feeReceiptText: "", feeReceiptRejected: false,
      feePendingKey: !!pending, feeOperationKey: pending ?? "" });
  },

  onCloseFee() {
    if (this.data.feeSubmitting) return;
    this.setData({ showFee: false });
  },

  onPickFeeReason(event: WechatMiniprogram.TouchEvent) {
    if (this.data.feePendingKey || this.data.feeSubmitting) return;
    this.setData({ feeReason: String(event.currentTarget.dataset.reason ?? "") });
  },

  onFeeReasonInput(event: WechatMiniprogram.Input) {
    if (this.data.feePendingKey || this.data.feeSubmitting) return;
    this.setData({ feeReason: String(event.detail.value ?? "").slice(0, 200) });
  },

  async onSubmitFee() {
    const version = contextVersion(), load = this.loadVersion;
    if (!this.currentOrder(version) || this.data.feeLoading || this.data.feeLoadError || !this.data.showFee
      || this.data.feeSubmitting || this.data.feePendingKey || this.data.feeReceiptText) return;
    const inspectionId = this.feeInspectionId, exceptionIndex = this.feeExceptionIndex;
    const item = this.data.feeItems.find(row => row.inspectionId === inspectionId && row.exceptionIndex === exceptionIndex);
    const expectedVersion = this.data.feeTargetVersion;
    if (!item?.actionable || !expectedVersion || item.responseVersion !== expectedVersion
      || item.amount !== this.data.feeTargetAmount || item.currency !== this.data.feeTargetCurrency) {
      this.setData({ feeTargetVersion: "", feeError: "费用及回应依据已变化，请刷新原订单后重新选择。" });
      return;
    }
    const decision: "confirmed" | "disputed" = this.data.feeMode === "dispute" ? "disputed" : "confirmed";
    const reason = decision === "disputed" ? this.data.feeReason.trim() : this.data.feeReason.trim() || "确认无异议";
    if (decision === "disputed" && !reason) {
      this.setData({ feeError: "请选择或填写异议原因" });
      return;
    }
    let owner: ReturnType<typeof captureFeeResponse> | undefined;
    let key = "";
    this.setData({ feeSubmitting: true, feeError: "" });
    try {
      owner = captureFeeResponse(this.orderId, inspectionId, exceptionIndex);
      const pending = owner.pending();
      if (pending) {
        this.setData({ feePendingKey: true, feeOperationKey: pending, feeError: "原费用回应结果待核，请保留原操作号，不能再次提交。" });
        return;
      }
      key = owner.begin();
      this.setData({ feePendingKey: true, feeOperationKey: key, feeItems: this.data.feeItems.map(row =>
        row.inspectionId === inspectionId && row.exceptionIndex === exceptionIndex ? { ...row, pendingReference: true } : row) });
      this.refreshFeeReferences();
      const result = await respondToFee(this.orderId, inspectionId, exceptionIndex, { decision, reason, expectedVersion }, key);
      if (!this.currentOrder(version, load) || !owner.current()) return;
      if (owner.pending() !== key || result?.apiVersion !== "v1" || result.item?.inspectionId !== inspectionId || result.item.exceptionIndex !== exceptionIndex
        || result.item.responseStatus !== decision || result.item.responseReason !== reason
        || !result.item.respondedAt || !Number.isFinite(Date.parse(result.item.respondedAt)))
        throw new ApiError("INVALID_RESPONSE", "费用结果与原检查项不一致");
      // 当前费用项可能随后被复核，清理引用统一沿四个原定位字段核实收据。
      this.setData({ feeSubmitting: false });
      await this.onReadFeeReceipt();
      if (this.currentOrder(version, load) && !this.data.feeReceiptText)
        this.setData({ feeError: "本次回应已返回，原收据尚未核实。" + this.data.feeError });
    } catch (error) {
      if (!this.currentOrder(version, load) || owner && !owner.current()) return;
      if (isApiError(error) && [401, 403, 404].includes(error.status))
        return this.withdrawOrder(blockedState("订单操作权限已变化", "请重新核对原订单。", "重新核对", "retry"));
      this.setData({ feePendingKey: true, feeOperationKey: key, feeError: key
        ? "费用回应结果待核。请保留原操作号查询原收据，不能再次提交或换号。"
        : describeError(error).message });
    } finally {
      if (this.currentOrder(version, load)) this.setData({ feeSubmitting: false });
    }
  },

  onViewAction() {
    if (handleCommonViewAction(this.data.view, { redirect: buildUrl(ROUTES.order, { id: this.orderId, service: this.serviceCode }), servicePhone: this.data.servicePhone })) return;
    if (this.data.view.actionText === "回订单列表") navigate(ROUTES.orders);
    else void this.load();
  }
});
