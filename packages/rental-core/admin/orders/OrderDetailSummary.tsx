import type { ReactNode, ComponentType } from "react";
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { CoreAgentReference, useCorePageHost } from "@rental-os/platform-admin/core";
import dayjs from "dayjs";
import { DISPATCH_VIEW, formatRentalMoney, type RentalFundingBalance, type RentalOrder } from "@rental-os/rental-core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { FileText } from "lucide-react";
import { Space } from "antd";
import { Button, DataTableStatus } from "@rental-os/platform-admin/ui";
import { plannedReturnAt } from "./orderListPresentation";
import { detailFulfillmentLabels, detailStatusLabels, knownMoney, rentalExcess } from "./orderDetailPresentation";
import styles from "./OrderDetail.module.css";
import { rentalOrderSessionIdentity, useRentalOrderContext, type RentalOrderCustomerPreviewProps } from "./page-context";
import { RENTAL_ORDER_CORE_ID, RENTAL_ORDER_PAGES } from "./pages";

function TransportLinks({ order }: { order: RentalOrder }) {
  const { t } = useLocale(), host = useCorePageHost();
  const { session, getSession, runtime } = useRentalOrderContext();
  const scope = rentalOrderSessionIdentity(session, runtime.currentSessionEpoch());
  const page = { coreId: RENTAL_ORDER_CORE_ID, pageId: RENTAL_ORDER_PAGES.dispatch.id };
  const allowed = () => {
    const current = getSession();
    const locations = current.user?.locationScope;
    return current.sessionVerified && current.authenticated && !current.user?.isSaasAdmin
      && scope === rentalOrderSessionIdentity(current, runtime.currentSessionEpoch())
      && current.hasPermission(DISPATCH_VIEW) && current.hasPermission("rental-os:order:view")
      && (locations?.mode !== "selected" || [order.fulfillmentLocationId, order.returnLocationId ?? order.fulfillmentLocationId]
        .every(id => locations.locationIds.includes(id)))
      && host.pages.has(corePageKey(page.coreId, page.pageId)) && host.canAccess(page.coreId, RENTAL_ORDER_PAGES.dispatch.permissions);
  };
  if (!allowed()) return null;
  const open = (source: "outbound" | "collection" | "carrier") => {
    if (!allowed()) return;
    const locationId = source === "collection" ? order.returnLocationId ?? order.fulfillmentLocationId : order.fulfillmentLocationId;
    host.navigate(resolveCorePageLocation(host.pages, page) + "?" + new URLSearchParams({ tab: "sources", locationId, source, sourceOrderId: order.id }));
  };
  return <Space wrap>{order.fulfillmentMode === "carrier_shipping"
    ? <Button size="small" onClick={() => open("carrier")}>{t("核对承运原件")}</Button>
    : <><Button size="small" onClick={() => open("outbound")}>{t("核对送出任务")}</Button>
      <Button size="small" onClick={() => open("collection")}>{t("核对回收任务")}</Button></>}
  </Space>;
}

export function OrderMoney({ value, currency, prominent = false }: { value?: number; currency?: string; prominent?: boolean }) {
  return <span className={[styles.money, prominent && styles.heroMoney].filter(Boolean).join(" ")}>
    {knownMoney(value) ? formatRentalMoney(value, currency) : "—"}
  </span>;
}

export function OrderDetailSummary({ order, funding, fundingState, deliveryAddress, pickupLabel, CustomerPreview }: {
  order: RentalOrder; funding?: RentalFundingBalance;
  CustomerPreview: ComponentType<RentalOrderCustomerPreviewProps>;
  fundingState: "ready" | "loading" | "error" | "restricted"; deliveryAddress?: ReactNode; pickupLabel?: string;
}) {
  const { t } = useLocale();
  const tone = order.status === "completed" ? "success" : ["pickup_overdue", "no_show"].includes(order.status) ? "warning"
    : ["renting", "ready_for_pickup"].includes(order.status) ? "info" : "neutral";
  const date = (at?: string) => at && dayjs(at).isValid() ? dayjs(at).format("YYYY-MM-DD HH:mm") : "—";
  const end = plannedReturnAt(order);
  const excess = rentalExcess(funding);
  const dueLabel = t(fundingState === "ready" && funding?.rental.creditSettlement === true ? "企业账期待收" : "当前待收");
  const pickup = order.fulfillmentLocationSnapshot, returned = order.returnLocationSnapshot;
  const sameLocation = Boolean(pickup.id && pickup.id === returned.id && pickup.name === returned.name
    && pickup.operator.id === returned.operator.id && pickup.operator.name === returned.operator.name);
  return <section className={styles.overview} data-copilot-detail="" data-copilot-record={order.id} data-copilot-id={order.id} data-copilot-label={order.orderNo} aria-label={t("订单概览")}>
    <div>
      <div className={styles.identityHead}>
        <span className="uxd-symbol" data-tone={tone} style={{ width: 38, height: 38, borderRadius: 10 }} aria-hidden>
          <FileText size={18} />
        </span>
        <div className={styles.identity}>
          <CoreAgentReference kind="record" id={order.id} revision={order.updatedAt} label={order.orderNo} skills={["orders"]}
            facts={[{ label: t("状态"), value: t(detailStatusLabels[order.status]) },
              { label: t("当前应还时间"), value: date(end) }]} />
          <span data-copilot-field="status" data-copilot-label={t("状态")}><DataTableStatus variant="soft" tone={tone}>{t(detailStatusLabels[order.status])}</DataTableStatus></span>
          <span className={styles.customer}><CustomerPreview customerId={order.customerId} name={order.customerName} type={order.customerType} snapshot /></span>
          <span className={styles.secondary}>{t(order.customerType === "corporate" ? "企业客户" : "个人客户")} · {t(detailFulfillmentLabels[order.fulfillmentMode] ?? order.fulfillmentMode)}</span>
        </div>
      </div>
      {order.subjectSnapshot && order.subjectSnapshot.some(subject => subject.name !== order.customerName) && <dl className={styles.balanceFacts} style={{ marginTop: "var(--space-2)" }}>
        {order.subjectSnapshot.map(subject => <div key={subject.role}><dt>{t({ contract: "签约主体", payer: "付款主体", user: "使用主体", agent: "经办人" }[subject.role])}</dt><dd><CustomerPreview customerId={subject.customerId} name={subject.name} type={subject.customerType} phoneMasked={subject.phoneMasked} companyName={subject.corporateName} snapshot /></dd></div>)}
      </dl>}
      <div className={styles.plan}>
        <div className={styles.planItem}><span className={styles.label}>{t("计划{action}", { action: t(pickupLabel ?? "领取") })}</span><strong className={styles.date} data-copilot-field="startAt" data-copilot-label={t("计划{action}", { action: t(pickupLabel ?? "领取") })}>{date(order.startAt)}</strong>
          {!sameLocation && <><span className={styles.location}>{order.fulfillmentLocationSnapshot.name}</span><span className={styles.secondary}>{order.fulfillmentLocationSnapshot.operator.name}</span></>}
          {order.actualRentalStartAt && <span className={styles.secondary}>{t("实际签收")} · {date(order.actualRentalStartAt)}</span>}
        </div>
        <div className={styles.planItem}><span className={styles.label}>{t("当前应还时间")}</span><strong className={styles.date} data-copilot-field="endAt" data-copilot-label={t("当前应还时间")}>{date(end)}</strong>
          {!sameLocation && <><span className={styles.location}>{order.returnLocationSnapshot.name}</span><span className={styles.secondary}>{order.returnLocationSnapshot.operator.name}</span></>}
          {end !== order.endAt && <span className={styles.secondary}>{t("原约定归还")} · {date(order.endAt)}</span>}
        </div>
      </div>
      {sameLocation && <div className={styles.address}><span className={styles.label}>{t("取还地点")} · </span><span>{pickup.name}</span><span className={styles.secondary}> · {pickup.operator.name}</span></div>}
      {deliveryAddress && <div className={styles.address}><span className={styles.label}>{t("收货地址")}</span><div>{deliveryAddress}</div></div>}
      {["delivery", "onsite_delivery", "carrier_shipping"].includes(order.fulfillmentMode) && <TransportLinks order={order} />}
    </div>
    <aside className={styles.balance} aria-label={t("租金与费用摘要")}>
      <div className={styles.balanceTop}><span className={styles.label}>{dueLabel}</span>{fundingState === "ready" && funding?.balanceBasis === "simulated" && <span className={styles.secondary}>{t("模拟资金")}</span>}</div>
      <span data-copilot-field="due" data-copilot-label={dueLabel}><OrderMoney value={fundingState === "ready" ? funding?.rental.due : undefined} currency={order.currency} prominent /></span>
      {fundingState === "ready" && knownMoney(funding?.rental.pendingExtensionAmount) && funding!.rental.pendingExtensionAmount > 0 && <span className={styles.secondary}>{t("续租申请增量")} · <OrderMoney value={funding!.rental.pendingExtensionAmount} currency={order.currency} /> · {t(funding!.rental.due === 0 ? "租金无待收，请勿重复收款" : "已计入当前待收核算")}</span>}
      {fundingState === "ready" ? <dl className={styles.balanceFacts}>
        <div><dt>{t("当前应收")}</dt><dd><OrderMoney value={funding?.rental.payable} currency={order.currency} /></dd></div>
        <div><dt>{t("现金实收")}</dt><dd><OrderMoney value={funding?.rental.collected} currency={order.currency} /></dd></div>
        <div><dt>{t("企业回款已核销")}</dt><dd><OrderMoney value={funding?.rental.corporatePaid} currency={order.currency} /></dd></div>
        {excess !== undefined && excess > 0 && <div><dt>{t("多收待核")}</dt><dd><OrderMoney value={excess} currency={order.currency} /></dd></div>}
      </dl> : <p className={styles.note}>{t(fundingState === "restricted" ? "当前账号无资金查看权限" : fundingState === "error" ? "资金读取失败，请在费用与资金中重试" : "正在读取资金摘要")}</p>}
      {fundingState !== "ready" && <span className={styles.secondary}>{t("订单应付")} · <OrderMoney value={order.finalPayableAmount ?? order.payableAmount} currency={order.currency} /></span>}
    </aside>
  </section>;
}
