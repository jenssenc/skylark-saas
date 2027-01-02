import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  RENTAL_FULFILLMENT_MODES,
  type ClientOrderView,
  type MyOrderIndex,
} from "@rental-os/shared";
import { Calendar, Receipt, Store, Payment } from "../components/SiteIcon";
import { MemberLayout } from "../components/MemberLayout";
import { orderLoginPath, orderPath, PersonalWorkspace, usePersonalWorkspaceSwitch } from "../components/PersonalWorkspace";
import { validId } from "../waitlist/entry";
import { OrderProgress } from "../waitlist/OrderProgress";
import { Breadcrumbs, PageHeading } from "../components/PageHeader";
import { LoadingState, PageState } from "../components/PageState";
import { useSite } from "../SiteContext";
import { OrderPayment } from "./OrderPayment";
import { allocationStatusLabel, orderStatusLabel } from "../i18n";
import { originalBookingModeLabel } from "../features/ai-native/booking-handoff";
import { useAuth } from "../AuthContext";
import { AuthError, captureCustomerHostSession, sessionApi, waitlistApi } from "../data/authClient";
import { siteRepository } from "../data/siteRepository";
import { knownMoney } from "../data/money";
import { Img } from "../components/Img";
import { customerOrderFacts } from "../features/ai-native/customer-order-facts";
import { ClientTaskWorkbench } from "../features/ai-native/ClientTaskWorkbench";
import { EnterpriseExtensionApproval } from "../components/EnterpriseExtensionApproval";
import { EnterpriseExchangeProgress } from "../components/EnterpriseExchangeProgress";
import { ClaimMaterials } from "../components/ClaimMaterials";
import { OrderFees } from "../components/OrderFees";
import { OrderDispatchProgress } from "../components/OrderDispatchProgress";
import { EnterpriseExchangeRequest } from "../components/EnterpriseExchangeRequest";
import { ClientRegisteredEntryActions } from "../features/ai-native/ClientRegisteredEntryActions";

const date = (value: unknown) => {
  if (typeof value !== "string") return "—";
  const zone = value.endsWith("Z")
    ? " UTC"
    : (value.match(/[+-]\d{2}:\d{2}$/)?.[0] ?? "");
  return value.slice(0, 16).replace("T", " ") + zone;
};

/** 本人订单来自原会话接口，本地演示记录按租户分隔。 */
export function OrdersPage() {
  const { tenant, tenantCode, href, isRemote, localizeProduct, language, t } =
    useSite();
  const { isAuthenticated, session, currentWorkspace } = useAuth();
  const remote = isRemote && isAuthenticated;
  const en = language === "en";
  const navigate = useNavigate();
  const transfer = usePersonalWorkspaceSwitch();
  const [rows, setRows] = useState<MyOrderIndex[]>([]);
  const [loading, setLoading] = useState(remote);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [search, setSearch] = useState("");
  const [opening, setOpening] = useState<string>();
  const [renew, setRenew] = useState(false);
  // 等宿主完成会话桥接。相同会员退出再登录也要重新读取本人索引。
  const [ready, setReady] = useState(false);
  useEffect(() => { setReady(true); }, []);
  const captured = ready && remote ? captureCustomerHostSession() : null;
  const principal = captured && captured.tenantCode === tenantCode && captured.customerId === session?.customer.customerId
    && captured.workspaceCode === currentWorkspace?.workspaceCode ? captured : null;
  const identity = principal?.identity;
  const [rowsOwner, setRowsOwner] = useState(identity);
  useEffect(() => {
    setPage(1);
    setSearch("");
    setOpening(undefined);
  }, [identity]);
  useEffect(() => {
    let cancelled = false;
    setRows([]);
    setTotal(0);
    setError("");
    setRowsOwner(identity);
    setRenew(false);
    if (!remote) {
      setLoading(false);
      return;
    }
    setLoading(true);
    if (!ready) return;
    if (!principal?.current()) {
      setRenew(true);
      setError(t("loadFailed"));
      setLoading(false);
      return;
    }
    sessionApi
      .myOrders({ page, pageSize: 20 })
      .then((response) => {
        if (cancelled || !principal.current()) return;
        if (
          !Array.isArray(response.items) || response.items.length > 20 ||
          response.page !== page || response.pageSize !== 20 || !Number.isSafeInteger(response.total) || response.total < response.items.length ||
          response.items.some(
            (item: MyOrderIndex) => !item || !validId(item.orderId) || item.tenantCode !== tenantCode || !validId(item.workspaceCode),
          )
        )
          throw new Error(t("loadFailed"));
        setRows(response.items);
        setTotal(response.total);
      })
      .catch((e) => {
        if (!cancelled && principal.current()) {
          setRenew(e instanceof AuthError && e.status === 401);
          setError(e instanceof Error ? e.message : t("loadFailed"));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [ready, remote, identity, page, revision, t]);

  const records = isRemote
    ? (rowsOwner === identity && principal?.current() ? rows : []).map((order) => ({
        id: order.orderId,
        workspaceCode: order.workspaceCode,
        title: order.orderNo || order.orderId,
        product: order.itemSummary?.firstItemName,
        cover: "",
        subtitle: order.workspaceName || order.workspaceCode,
        start: order.startAt,
        end: order.effectiveEndAt ?? order.endAt,
        amount: order.finalPayableAmount,
        currency: order.currency,
        status: order.status
          ? orderStatusLabel(order.status, t)
          : en
            ? "Status unavailable"
            : "状态待核对",
      }))
    : siteRepository.getOrders(tenant).map((order) => {
        const raw = siteRepository.getProduct(tenant, order.productId);
        const current = raw && localizeProduct(raw);
        const snapshot = order.productSnapshot;
        const title = snapshot
          ? en
            ? snapshot.nameEn || snapshot.name
            : snapshot.name
          : current?.name || order.productId;
        return {
          id: order.id,
          workspaceCode: undefined,
          title,
          product: undefined,
          cover:
            snapshot?.cover || current?.cover || "/media/image-unavailable.svg",
          subtitle: order.id,
          start: order.startDate,
          end: order.endDate,
          amount: order.rentalAmount,
          currency: order.currency ?? "CNY",
          status: en ? "Demo saved" : "演示已保存",
        };
      });
  const filtered = records.filter((order) =>
    [order.title, order.subtitle, order.product, order.id, order.workspaceCode].join(" ")
      .toLocaleLowerCase()
      .includes(search.trim().toLocaleLowerCase()),
  );
  const orderLink = (order: (typeof records)[number]) => {
    const to = href(orderPath(order.id, order.workspaceCode));
    const onClick = async (event: MouseEvent<HTMLAnchorElement>) => {
      if (!remote || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (transfer.switching || !rowsOwner || rowsOwner !== identity || !order.workspaceCode) return;
      setOpening(to);
      if (await transfer.enter(order.workspaceCode, rowsOwner)) navigate(to);
    };
    return { to, onClick, "aria-disabled": transfer.switching };
  };

  return (
    <MemberLayout
      active="orders"
      title={t("orders")}
      description={
        isRemote ? t("myRentalsRemoteDesc") : t("myRentalsDescription")
      }
    >
      {isRemote && !isAuthenticated ? (
        <PageState icon={<Receipt />} title={t("loginRequired")}>
          <Link
            className="button button-dark"
            to={href("/login?redirect=/orders")}
          >
            {t("loginCta")}
          </Link>
        </PageState>
      ) : loading ? (
        <LoadingState label={t("loading")} />
      ) : error ? (
        <PageState error title={t("loadFailed")} description={error}>
          <button
            type="button"
            className="button button-outline"
            onClick={() => setRevision(revision + 1)}
          >
            {en ? "Reload orders" : "重新加载订单"}
          </button>
          {renew && <Link className="button button-dark" to={href(orderLoginPath(undefined, undefined, true))}>
            {en ? "Sign in again" : "重新登录"}</Link>}
        </PageState>
      ) : (
        <>
          <div className="member-section-toolbar">
            <label className="member-search">
              <span className="sr-only">
                {remote
                  ? en
                    ? "Search this page of orders"
                    : "搜索本页订单"
                  : en
                    ? "Search your bookings"
                    : "搜索预约记录"}
              </span>
              <input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={
                  remote ? (en ? "Order number, service or product" : "输入订单编号、服务或商品名称")
                    : (en ? "Booking number or product" : "输入预约编号或商品名称")
                }
              />
            </label>
            <span role="status">
              {filtered.length} {en ? "record(s)" : "条记录"}
            </span>
          </div>
          {transfer.switching && <p role="status">{en ? "Switching service…" : "正在切换服务…"}</p>}
          {filtered.length ? (
            <div className="reservation-list" aria-busy={transfer.switching}>
              {filtered.map((order) => (
                <article className="reservation-card" key={JSON.stringify([order.workspaceCode, order.id])}>
                  <div className="reservation-card-top">
                    <span>{order.subtitle}</span>
                    <span className="quiet-tag">{order.status}</span>
                  </div>
                  <div className="reservation-card-main">
                    {order.cover ? (
                      <Img src={order.cover} alt="" width="800" height="800" />
                    ) : (
                      <div className="reservation-symbol">
                        <Receipt aria-hidden="true" />
                      </div>
                    )}
                    <div>
                      <h2>
                        <Link {...orderLink(order)}>
                          {order.title}
                        </Link>
                      </h2>
                      {order.product && <p>{order.product}</p>}
                      <p>
                        <Calendar aria-hidden="true" />
                        {date(order.start)} — {date(order.end)}
                      </p>
                    </div>
                    <div className="reservation-amount">
                      <span>{remote ? t("payable") : t("estimatedRent")}</span>
                      <strong>
                        {knownMoney(order.amount, order.currency) ?? "—"}
                      </strong>
                    </div>
                  </div>
                  <div className="reservation-card-actions">
                    {order.workspaceCode && transfer.error && opening === href(orderPath(order.id, order.workspaceCode)) && <>
                      <p role="alert">{transfer.error}</p>
                      {!transfer.switching && <Link className="button button-outline" to={href(orderLoginPath(order.id, order.workspaceCode, true))}>
                        {en ? "Sign in again and return" : "重新登录并返回原单"}
                      </Link>}
                    </>}
                    <Link
                      className="button button-outline"
                      {...orderLink(order)}
                    >
                      {order.workspaceCode && order.workspaceCode !== currentWorkspace?.workspaceCode && !transfer.serviceName(order.workspaceCode)
                        ? (en ? "Refresh services and view details" : "刷新服务列表并查看详情") : t("details")}
                    </Link>
                  </div>
                </article>
              ))}
            </div>
          ) : (
            <PageState
              icon={<Receipt />}
              title={
                search
                  ? en
                    ? "No matching bookings"
                    : "未找到匹配的记录"
                  : t("noOrders")
              }
              description={
                search
                  ? en
                    ? "Try another product or booking number."
                    : "试试其他商品名称或预约编号。"
                  : t("noOrdersDescription")
              }
            >
              {search ? (
                <button
                  type="button"
                  className="button button-outline"
                  onClick={() => setSearch("")}
                >
                  {en ? "Clear search" : "清空搜索"}
                </button>
              ) : (
                <Link className="button button-dark" to={href("/products")}>
                  {t("browseProducts")}
                </Link>
              )}
            </PageState>
          )}
          {remote && total > 20 && (
            <nav
              className="pagination"
              aria-label={en ? "Orders pages" : "订单分页"}
            >
              <button
                className="button button-outline"
                type="button"
                disabled={transfer.switching || page === 1}
                onClick={() => {
                  setPage(page - 1);
                  setSearch("");
                }}
              >
                {en ? "Previous" : "上一页"}
              </button>
              <span>
                {page} / {Math.ceil(total / 20)}
              </span>
              <button
                className="button button-outline"
                type="button"
                disabled={transfer.switching || page * 20 >= total}
                onClick={() => {
                  setPage(page + 1);
                  setSearch("");
                }}
              >
                {en ? "Next" : "下一页"}
              </button>
            </nav>
          )}
        </>
      )}
    </MemberLayout>
  );
}

function OrderSource({ orderId, workspaceCode, order }: { orderId: string; workspaceCode: string; order: ClientOrderView }) {
  const { href, language } = useSite();
  const en = language === "en";
  const [value, setValue] = useState<Awaited<ReturnType<typeof waitlistApi.orderSource>>>();
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  const version = useRef(0);
  useEffect(() => () => { version.current++; }, []);
  const check = async () => {
    const owner = captureCustomerHostSession();
    if (busy || !owner?.current() || owner.workspaceCode !== workspaceCode) return;
    const request = ++version.current;
    setValue(undefined); setBusy(true); setFailed(false);
    try {
      const source = await waitlistApi.orderSource(orderId);
      if (version.current !== request || !owner.current()) return;
      if (source.orderId !== orderId || !Number.isFinite(Date.parse(source.observedAt)) ||
        !(source.source === "instant" || source.source === "intent" && source.revision > 0 && validId(source.intentId)))
        throw new Error("Order source unavailable");
      setValue(source);
    } catch {
      if (version.current === request && owner.current()) setFailed(true);
    } finally { if (version.current === request) setBusy(false); }
  };
  return <div>
    <button type="button" className="button button-outline" disabled={busy} onClick={check}>{en ? "Check booking source" : "核对找货来源"}</button>
    {failed && <p role="status">{en ? "No source could be verified." : "暂未查到可核对的找货来源。"}</p>}
    {value && <p role="status">{value.source === "intent" ?
      <Link to={href("/account?" + new URLSearchParams({ section: "waitlist", intentId: value.intentId, service: workspaceCode, fromOrder: orderId }))}>
        {en ? "Waitlist revision " : "原候补修订 "}{value.revision}</Link>
      : (en ? "Instant search" : "当次找货")} · {en ? value.kind : ({ original: "原清单方案", reschedule: "改期方案", location: "其他履约地点", substitute: "替代型号" })[value.kind]} · {date(value.observedAt)}</p>}
    {value && <OrderProgress source={value} order={order} at={date} />}
    {order.status === "cancelled" && value?.source === "instant" && value.selection?.source === "instant"
      && value.selection.stage === "consumed" && value.selection.orderId === orderId && !value.selection.associationPending && <Link className="button button-outline"
        to={href("/account?" + new URLSearchParams({ section: "waitlist", view: "again", fromOrder: orderId, service: workspaceCode }))}>
      {en ? "Find the originally requested items again" : "按原始清单重新找货"}
    </Link>}
  </div>;
}

/** 费用与状态读取原订单，支付由原幂等意图入口执行。 */
export function OrderDetailPage() {
  const { isRemote } = useSite();
  const { isAuthenticated } = useAuth();
  const [ready, setReady] = useState(false);
  useEffect(() => { setReady(true); }, []);
  if (!isRemote || !isAuthenticated) return <OrderDetail />;
  if (!ready) return null;
  return <PersonalWorkspace><OrderDetail /></PersonalWorkspace>;
}

function OrderDetail() {
  const { tenant, tenantCode, href, isRemote, localizeProduct, language, t } =
    useSite();
  const { isAuthenticated, session, currentWorkspace } = useAuth();
  const { orderId } = useParams();
  const [params] = useSearchParams();
  const service = params.get("service");
  const remote = isRemote && isAuthenticated;
  const en = language === "en";
  const [revision, setRevision] = useState(0);
  const owner = useMemo(
    () => ({}),
    [
      remote,
      tenantCode,
      orderId,
      service,
      session,
      currentWorkspace?.workspaceCode,
      revision,
    ],
  );
  const currentOwner = useRef(owner);
  currentOwner.current = owner;
  const [record, setRecord] = useState<{
    owner: object;
    order: ClientOrderView;
    current(): boolean;
  } | null>(null);
  const order = record?.owner === owner && record.current() ? record.order : null;
  const [loading, setLoading] = useState(remote);
  const [error, setError] = useState("");
  const [renew, setRenew] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setRecord(null);
    setRenew(false);
    setError("");
    if (!remote || !orderId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    const principal = captureCustomerHostSession();
    const current = () => !cancelled && currentOwner.current === owner && (session?.customer.customerType === "personal"
      ? !!principal?.current() && principal.tenantCode === tenantCode && principal.customerId === session.customer.customerId
        && principal.workspaceCode === currentWorkspace?.workspaceCode && (!service || principal.workspaceCode === service)
      : !service);
    if (!current()) {
      setRenew(true);
      setError(t("loadFailed"));
      setLoading(false);
      return;
    }
    sessionApi.order(orderId)
      .then(value => {
        if (cancelled) return;
        if (
          !current() || value.id !== orderId ||
          !Array.isArray(value.lines) ||
          !Array.isArray(value.chargeLines)
        )
          throw new Error(t("loadFailed"));
        setRecord({ owner, order: value as unknown as ClientOrderView, current });
      })
      .catch((e) => {
        if (!cancelled && currentOwner.current === owner) {
          setRenew(e instanceof AuthError && e.status === 401);
          setError(e instanceof Error ? e.message : t("loadFailed"));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [owner, t]);


  const demo = !isRemote
    ? siteRepository.getOrders(tenant).find((item) => item.id === orderId)
    : undefined;
  const rawProduct = demo && siteRepository.getProduct(tenant, demo.productId);
  const currentProduct = rawProduct && localizeProduct(rawProduct);
  const snapshot = demo?.productSnapshot;
  const productName = snapshot
    ? en
      ? snapshot.nameEn || snapshot.name
      : snapshot.name
    : currentProduct?.name || demo?.productId || "";
  const productSubtitle = snapshot
    ? en
      ? snapshot.subtitleEn || snapshot.subtitle
      : snapshot.subtitle
    : currentProduct?.subtitle || "";
  const productCover =
    snapshot?.cover || currentProduct?.cover || "/media/image-unavailable.svg";
  const currency = remote ? order?.currency : (demo?.currency ?? "CNY");
  const facts = order ? customerOrderFacts(order, orderId ?? "") : null;
  const mode = RENTAL_FULFILLMENT_MODES.find(value => value === order?.fulfillmentMode);
  const localDelivery = mode === "delivery" || mode === "onsite_delivery";
  const shipped = mode === "carrier_shipping";
  const orderLines = new Map(order?.lines.map(line => [line.id, line]) ?? []);
  const allocations = order?.allocations;
  const verifiedAllocations = Array.isArray(allocations)
    && new Set(allocations.map(row => row.id)).size === allocations.length
    && allocations.every(row => row.id && orderLines.has(row.orderLineId) && Number.isSafeInteger(row.quantity) && row.quantity > 0);
  // 同一担保要求可能同时投影为费用行和订单汇总。只合并同类型、同金额的单行，保留多笔或有差异的原始明细。
  const charges = order?.chargeLines.filter(line => {
    if (line.type !== "deposit" && line.type !== "preauthorization") return true;
    const summary = line.type === "deposit" ? order.depositAmount : order.preAuthAmount;
    return !Number.isFinite(summary) || line.amount !== summary || order.chargeLines.filter(item => item.type === line.type).length !== 1;
  }) ?? [];
  const title = isRemote
    ? order?.orderNo || (en ? "Rental details" : "订单详情")
    : demo
      ? t("savedTitle")
      : t("missingOrder");
  const businessIdentity = JSON.stringify([
    tenantCode,
    orderId,
    session?.customer.customerId,
    currentWorkspace?.workspaceCode,
  ]);

  return (
    <div className="shell order-page">
      <Breadcrumbs
        items={[
          { label: t("home"), to: href("/") },
          { label: t("orders"), to: href("/orders") },
          { label: title },
        ]}
      />
      {isRemote && !isAuthenticated ? (
        <PageState heading="h1" icon={<Receipt />} title={t("loginRequired")}>
          <Link
            className="button button-dark"
            to={href(orderLoginPath(orderId ?? "", service ?? undefined))}
          >
            {t("loginCta")}
          </Link>
        </PageState>
      ) : loading || (remote && !order && !error) ? (
        <LoadingState label={t("loading")} />
      ) : error ? (
        <PageState
          heading="h1"
          error
          title={t("loadFailed")}
          description={error}
        >
          <button
            type="button"
            className="button button-outline"
            onClick={() => setRevision(revision + 1)}
          >
            {en ? "Reload order" : "重新加载订单"}
          </button>
          {renew && <Link className="button button-dark" to={href(orderLoginPath(orderId, service ?? currentWorkspace?.workspaceCode, true))}>
            {en ? "Sign in again and return" : "重新登录并返回原单"}</Link>}
          <Link className="button button-outline" to={href("/orders")}>{en ? "Back to my orders" : "返回我的订单"}</Link>
        </PageState>
      ) : remote ? (
        order && (
          <>
            <PageHeading
              title={title}
              description={[currentWorkspace?.workspaceName, orderStatusLabel(order.status, t)].filter(Boolean).join(" · ")}
            />
            {orderId && order.id === orderId && session?.customer.customerType === "personal" && currentWorkspace?.workspaceCode &&
              <OrderSource key={JSON.stringify([tenantCode, currentWorkspace.workspaceCode, session.customer.customerId, orderId, revision])}
                orderId={orderId} workspaceCode={currentWorkspace.workspaceCode} order={order} />}
            {remote &&
              orderId &&
              session?.customer.customerType === "personal" && (
                <ClientTaskWorkbench
                  orderId={orderId}
                  scopeKey={JSON.stringify([
                    tenantCode,
                    session.customer.customerId,
                    currentWorkspace?.workspaceCode,
                    orderId,
                    revision,
                  ])}
                  english={en}
                />
              )}
            {remote &&
              orderId &&
              order?.id === orderId &&
              session?.customer.customerType === "personal" && (
                <ClientRegisteredEntryActions
                  orderId={orderId}
                  scopeKey={JSON.stringify([
                    tenantCode,
                    session.customer.customerId,
                    currentWorkspace?.workspaceCode,
                    orderId,
                    order.updatedAt,
                    revision,
                  ])}
                  english={en}
                />
              )}
            <div className="order-detail-layout">
              <div>
                <section className="order-section">
                  <h2>
                    <Receipt aria-hidden="true" />
                    {t("bookingInfo")}
                  </h2>
                  <div className="order-item-list">
                    {order.lines.map((line) => (
                      <div key={line.id}>
                        <span>
                          {line.itemGroupName || line.itemGroupId} ×{" "}
                          {line.quantity}
                        </span>
                        <strong>
                          {knownMoney(line.amount, currency) ?? "—"}
                        </strong>
                      </div>
                    ))}
                  </div>
                </section>
                <section className="order-section">
                  <h2>
                    <Calendar aria-hidden="true" />
                    {t("rentalDate")}
                  </h2>
                  <dl className="spec-list">
                    <div>
                      <dt>{shipped ? (en ? "Scheduled delivery" : "原约定签收") : t("startDate")}</dt>
                      <dd>{date(order.startAt)}</dd>
                    </div>
                    <div>
                      <dt>{shipped ? (en ? "Original return deadline" : "原约定交寄") : t("endDate")}</dt>
                      <dd>{date(order.endAt)}</dd>
                    </div>
                    {order.effectiveEndAt && order.effectiveEndAt !== order.endAt && <div>
                      <dt>{shipped ? (en ? "Return shipment due" : "约定交寄期限") : (en ? "Current agreed return" : "现约定归还")}</dt>
                      <dd>{date(order.effectiveEndAt)}</dd>
                    </div>}
                  </dl>
                </section>
                <section className="order-section">
                  <h2>
                    <Store aria-hidden="true" />
                    {t("pickupDelivery")}
                  </h2>
                  <dl className="spec-list">
                    <div>
                      <dt>{en ? "Fulfillment" : "履约方式"}</dt>
                      <dd>{mode ? originalBookingModeLabel(mode, en) : en ? "Pending verification" : "待核实"}</dd>
                    </div>
                    <div>
                      <dt>{localDelivery || shipped ? (en ? "Fulfillment location" : "履约地点") : (en ? "Pickup location" : "领取地点")}</dt>
                      <dd>{order.fulfillmentLocationName || "—"}</dd>
                    </div>
                    {order.returnLocationName && (
                      <div>
                        <dt>{en ? "Return location" : "归还地点"}</dt>
                        <dd>{order.returnLocationName}</dd>
                      </div>
                    )}
                    {order.deliveryAddress && (
                      <div>
                        <dt>{en ? "Delivery address" : "配送地址"}</dt>
                        <dd>
                          {[
                            order.deliveryAddress.province,
                            order.deliveryAddress.city,
                            order.deliveryAddress.district,
                            order.deliveryAddress.detail,
                          ]
                            .filter(Boolean)
                            .join(" ")}
                          <br />
                          {order.deliveryAddress.recipient}{" "}
                          {order.deliveryAddress.phoneMasked}
                        </dd>
                      </div>
                    )}
                  </dl>
                  {localDelivery && <p>{en
                    ? "Check handover times with the merchant. Each collection is recorded by quantity and checked again at the warehouse."
                    : "请与商户核对上门时段。交回时逐批核对物品和数量，回仓后由商户验收。"}</p>}
                  {shipped && <p>{en
                    ? "Rental starts at verified delivery and ends at the carrier’s confirmed return pickup. Keep the pickup receipt for the warehouse check."
                    : "租期按核实的签收时间起算，按退回时承运商的揽收凭证止租。请保留凭证，寄回物品仍须仓库验收。"}</p>}
                </section>
                <section className="order-section">
                  <h2><Receipt aria-hidden="true" />{en ? "Fulfillment records" : "原单履约记录"}</h2>
                  {verifiedAllocations && allocations.length > 0 ? <dl className="spec-list">
                    {allocations.map(row => <div key={row.id}>
                      <dt>{orderLines.get(row.orderLineId)!.itemGroupName} × {row.quantity}</dt>
                      <dd>{allocationStatusLabel(row.status, language)}{row.assetNo && " · " + row.assetNo}</dd>
                    </div>)}
                  </dl> : <p>{verifiedAllocations
                    ? (en ? "No fulfillment allocations yet." : "尚无履约分配。")
                    : (en ? "Fulfillment records are pending verification." : "履约明细待核实。")}</p>}
                  {(localDelivery || shipped) && <p>{en
                    ? "Check each batch against the quantities in its original allocations. Actual returns, warehouse receipt, inspection and stock availability follow their own records."
                    : "各批按原分配数量核对。实际交回、仓库实收、检查及库存恢复沿各自原记录确认。"}</p>}
                  {!shipped && <p>{en ? "Actual collection and return times are pending verification." : "实际领取与归还时刻待核实。"}</p>}
                </section>
                {record && session?.customer.customerType === "personal" && <OrderFees key={"fees" + businessIdentity + revision}
                  orderId={order.id} currency={order.currency} scope={businessIdentity} current={record.current} en={en}
                  canRespond={currentWorkspace?.membershipStatus === "active"} />}
                {record && session?.customer.customerType === "personal" && <ClaimMaterials key={businessIdentity} orderId={order.id} current={record.current} en={en} />}
                {record && session?.customer.customerType === "personal" && <OrderDispatchProgress key={"dispatch" + businessIdentity}
                  orderId={order.id} current={record.current} en={en} shipped={shipped} />}
                {facts && (
                  <details className="original-order-facts">
                    <summary>
                      {en ? "Original order facts" : "原订单事实"}
                    </summary>
                    <dl className="spec-list">
                      <div>
                        <dt>{en ? "Receivable" : "应收"}</dt>
                        <dd>{facts.receivable}</dd>
                      </div>
                      <div>
                        <dt>{en ? "Received" : "实收"}</dt>
                        <dd>{facts.paid}</dd>
                      </div>
                      <div>
                        <dt>{en ? "Deposit requirement" : "押金要求"}</dt>
                        <dd>{facts.deposit}</dd>
                      </div>
                      <div>
                        <dt>
                          {en ? "Preauthorization requirement" : "预授权要求"}
                        </dt>
                        <dd>{facts.preAuth}</dd>
                      </div>
                      <div>
                        <dt>{en ? "Refund" : "退款"}</dt>
                        <dd>{facts.refundStatus}</dd>
                      </div>
                      <div>
                        <dt>{en ? "Source" : "来源"}</dt>
                        <dd>
                          {facts.sourceId} / {facts.updatedAt}
                        </dd>
                      </div>
                    </dl>
                    <p>{facts.note}</p>
                  </details>
                )}
              </div>
              <aside className="order-cost">
                <h2>
                  <Payment aria-hidden="true" />
                  {t("payable")}
                </h2>
                <dl>
                  {charges.length ? (
                    charges.map((charge, index) => (
                      <div key={index}>
                        <dt>{charge.name || charge.type}</dt>
                        <dd>{knownMoney(charge.amount, currency) ?? "—"}</dd>
                      </div>
                    ))
                  ) : (
                    <div>
                      <dt>{t("rentAmount")}</dt>
                      <dd>{knownMoney(order.rentalAmount, currency) ?? "—"}</dd>
                    </div>
                  )}
                  <div>
                    <dt>{t("deposit")}</dt>
                    <dd>{knownMoney(order.depositAmount, currency) ?? "—"}</dd>
                  </div>
                  <div>
                    <dt>{t("preAuth")}</dt>
                    <dd>{knownMoney(order.preAuthAmount, currency) ?? "—"}</dd>
                  </div>
                  <div className="order-cost-total">
                    <dt>{t("payable")}</dt>
                    <dd>
                      {knownMoney(order.finalPayableAmount, currency) ?? "—"}
                    </dd>
                  </div>
                </dl>
                {record && <OrderPayment key={businessIdentity + ":" + revision} scope={businessIdentity}
                  order={order} current={record.current} personal={session?.customer.customerType === "personal"}
                  reload={() => setRevision(n => n + 1)} />}
              </aside>
            </div>
            {orderId && session?.customer.customerType === "personal" && (
              <div className="order-assistance">
                <ClientTaskWorkbench
                  orderId={orderId}
                  scopeKey={JSON.stringify([
                    tenantCode,
                    session.customer.customerId,
                    currentWorkspace?.workspaceCode,
                    orderId,
                    revision,
                  ])}
                  english={en}
                />
                <EnterpriseExtensionApproval
                  key={"extension" + businessIdentity}
                  orderId={orderId}
                  identity={businessIdentity}
                  english={en}
                />
                <EnterpriseExchangeRequest
                  key={"request" + businessIdentity}
                  orderId={orderId}
                  allowNewRequest={order.status === "renting"}
                  identity={businessIdentity}
                  english={en}
                />
                <EnterpriseExchangeProgress
                  key={"progress" + businessIdentity}
                  orderId={orderId}
                  identity={businessIdentity}
                  english={en}
                />
              </div>
            )}
            <div className="order-bottom-actions">
              <Link className="button button-outline" to={href("/orders")}>
                {t("returnOrders")}
              </Link>
              <Link className="button button-dark" to={href("/products")}>
                {t("continueExplore")}
              </Link>
            </div>
          </>
        )
      ) : demo ? (
        <>
          <PageHeading
            title={title}
            description={t("orderNumber") + " " + demo.id}
          />
          <p className="preview-notice">{t("savedDescription")}</p>
          <div className="order-detail-layout">
            <div>
              <section className="order-section">
                <h2>
                  <Receipt aria-hidden="true" />
                  {t("bookingInfo")}
                </h2>
                <div className="booking-product">
                  <Img src={productCover} alt="" width="800" height="800" />
                  <div>
                    <strong>{productName}</strong>
                    <p>{productSubtitle}</p>
                  </div>
                </div>
              </section>
              <section className="order-section">
                <h2>
                  <Calendar aria-hidden="true" />
                  {t("rentalDate")}
                </h2>
                <dl className="spec-list">
                  <div>
                    <dt>{t("startDate")}</dt>
                    <dd>{date(demo.startDate)}</dd>
                  </div>
                  <div>
                    <dt>{t("endDate")}</dt>
                    <dd>{date(demo.endDate)}</dd>
                  </div>
                  <div>
                    <dt>{t("rentalQuantity")}</dt>
                    <dd>
                      {demo.quantity} {t("itemUnit")}
                    </dd>
                  </div>
                </dl>
              </section>
              <section className="order-section">
                <h2>
                  <Store aria-hidden="true" />
                  {t("pickupDelivery")}
                </h2>
                <dl className="spec-list">
                  <div>
                    <dt>{t("pickupDelivery")}</dt>
                    <dd>
                      {demo.fulfillment === "pickup"
                        ? t("pickup")
                        : en
                          ? "Delivery"
                          : "配送"}
                    </dd>
                  </div>
                  {demo.pickupStoreId && (
                    <div>
                      <dt>{en ? "Pickup store" : "取货门店"}</dt>
                      <dd>
                        {tenant.stores?.find(
                          (store) => store.id === demo.pickupStoreId,
                        )?.name || demo.pickupStoreId}
                      </dd>
                    </div>
                  )}
                  {demo.returnStoreId && (
                    <div>
                      <dt>{en ? "Return store" : "归还门店"}</dt>
                      <dd>
                        {tenant.stores?.find(
                          (store) => store.id === demo.returnStoreId,
                        )?.name || demo.returnStoreId}
                      </dd>
                    </div>
                  )}
                  {demo.deliveryAddress && (
                    <div>
                      <dt>{en ? "Demo delivery address" : "演示配送地址"}</dt>
                      <dd>{demo.deliveryAddress}</dd>
                    </div>
                  )}
                  <div>
                    <dt>{t("contactPerson")}</dt>
                    <dd>{demo.contactName}</dd>
                  </div>
                  <div>
                    <dt>{t("contactPhone")}</dt>
                    <dd>{demo.contactPhone || "—"}</dd>
                  </div>
                  {demo.note && (
                    <div>
                      <dt>{en ? "Note" : "备注"}</dt>
                      <dd>{demo.note}</dd>
                    </div>
                  )}
                </dl>
              </section>
            </div>
            <aside className="order-cost">
              <h2>
                <Payment aria-hidden="true" />
                {t("costConfirm")}
              </h2>
              <dl>
                <div>
                  <dt>{t("estimatedRent")}</dt>
                  <dd>{knownMoney(demo.rentalAmount, currency) ?? "—"}</dd>
                </div>
                <div>
                  <dt>{t("referenceDeposit")}</dt>
                  <dd>{knownMoney(demo.depositAmount, currency) ?? "—"}</dd>
                </div>
                <div className="order-cost-total">
                  <dt>{t("totalEstimated")}</dt>
                  <dd>
                    {knownMoney(
                      demo.rentalAmount + demo.depositAmount,
                      currency,
                    ) ?? "—"}
                  </dd>
                </div>
              </dl>
              <p>{t("feeNote")}</p>
            </aside>
          </div>
          <div className="order-bottom-actions">
            <Link className="button button-outline" to={href("/orders")}>
              {t("returnOrders")}
            </Link>
            <Link className="button button-dark" to={href("/products")}>
              {t("continueExplore")}
            </Link>
          </div>
        </>
      ) : (
        <PageState heading="h1" icon={<Receipt />} title={t("missingOrder")}>
          <Link className="button button-dark" to={href("/orders")}>
            {t("returnOrders")}
          </Link>
        </PageState>
      )}
    </div>
  );
}
