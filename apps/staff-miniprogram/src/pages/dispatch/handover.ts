/** 原订单页面只接任务定位。重新读取获派路线后再选本批分配，交接成功只回传已核的原操作号。 */
import type { RentalOrder, StaffFulfillmentReceiptQuery } from "@rental-os/shared";
import type { DispatchRouteDetail } from "@rental-os/rental-core/clients/staff";
import { canExecuteDispatch, canReadTask, canVisitSite, dispatch, ownsTask, routeIdPattern, taskStorage } from "../../api/dispatch";
import { getOrder, readFulfillmentReceipt } from "../../api/orders";
import { can } from "../../core/session";
import { readRequiredStorage, removeStorage, writeRequiredStorage } from "../../core/storage";
import { ROUTES } from "../../core/ui";
import { assetPageScopeKey } from "../asset-ledger/exit-operation";
import { manifestMatches } from "./presentation";

export function dispatchTarget(query: Record<string, string>) {
  if (query.dispatchRoute === undefined && query.dispatchRevision === undefined && query.dispatchStop === undefined) return;
  return { routeId: query.dispatchRoute, revision: Number(query.dispatchRevision), stop: Number(query.dispatchStop), scope: assetPageScopeKey() };
}
type StopTarget = NonNullable<ReturnType<typeof dispatchTarget>>;

export function dispatchOrderSites(order: RentalOrder) {
  if (!canExecuteDispatch() || !["delivery", "onsite_delivery"].includes(order.fulfillmentMode)) return [];
  const outbound = order.fulfillmentLocationId, collection = order.returnLocationId ?? outbound;
  return [...new Set([outbound, collection])].filter(canVisitSite).map(site => ({ site,
    name: outbound === collection ? "本单配送与回收" : site === outbound ? "本单送出任务" : "本单回收任务" }));
}

// 订单详情与原交接都须重新核对获派关系。看订单无需持有本次交接的写权限。
export async function readDispatchStop(target: StopTarget, order: RentalOrder) {
  const current = () => !!target.scope && target.scope === assetPageScopeKey() && canExecuteDispatch();
  if (!current() || !routeIdPattern.test(target.routeId) || !Number.isSafeInteger(target.revision) || target.revision < 1
    || !Number.isSafeInteger(target.stop) || target.stop < 1) throw new Error("请从本人当前获派的配送任务进入");
  const route = await dispatch.route({ routeId: target.routeId });
  const source = route.plan.stops[target.stop - 1]?.source;
  const site = source?.direction === "outbound" ? order.fulfillmentLocationId : order.returnLocationId ?? order.fulfillmentLocationId;
  if (!current() || !site || !canReadTask(route, site, target.routeId) || route.revision !== target.revision
    || source?.orderId !== order.id || !dispatchOrderSites(order).some(row => row.site === site))
    throw new Error("订单与当前获派站点不符，请返回任务清单重新核对");
  return route;
}
export function returnableItem(row: RentalOrder["allocations"][number]) {
  return row.status === "picked_up" || row.status === "locked" && !!row.metadata?.exchangeId;
}

// 确认窗口停留期间可能已发生改派、换件或另一批归还。先复查，再交给原订单动作裁定。
export async function recheckDispatchStop(target: StopTarget, order: RentalOrder,
  stage: "pickup" | "return", current: () => boolean) {
  const latest = await getOrder(order.id);
  if (!current()) return;
  if (latest.id !== order.id || latest.tenantId !== order.tenantId || latest.status !== order.status || latest.updatedAt !== order.updatedAt)
    throw new Error("原订单已变化，请返回配送任务重新核对本站物品");
  await checkDispatchStop(target, latest, stage);
}

export async function checkDispatchStop(target: StopTarget, order: RentalOrder, stage: "pickup" | "return") {
  const route = await readDispatchStop(target, order);
  const position = target.stop - 1;
  const source = route.plan.stops[position]?.source;
  if (!can("rental-os:order:" + stage) || !ownsTask(route, route.plan.locationId, route.routeId) || !manifestMatches(route) || (stage === "pickup"
      ? source.direction !== "outbound" || route.state !== "in_review" || route.action !== "arrive" || route.stop !== target.stop
      : source.direction !== "collection" || route.state !== "returning" || route.stop <= target.stop))
    throw new Error("本站任务已变化，请返回原配送任务重新核对");
  const active = stage === "pickup" ? order.allocations.filter(row => row.status === "locked" || row.status === "allocated")
    : order.allocations.filter(returnableItem);
  const byId = new Map(active.map(row => [row.id, row]));
  const quantities = new Map<string, number>();
  for (const item of route.preview.manifest![position].items) {
    const row = byId.get(item.allocationId);
    if (!row || row.orderId !== order.id || row.orderLineId !== item.orderLineId || (row.assetId ?? null) !== item.assetId || row.quantity !== item.sourceQuantity
      || (row.itemGroupId && row.itemGroupId !== item.itemGroupId) || (stage === "pickup" && item.quantity !== row.quantity))
      throw new Error("本站原分配或数量已变化，请核对原订单");
    quantities.set(item.allocationId, item.quantity);
  }
  if (byId.size !== active.length || stage === "pickup" && active.length !== quantities.size)
    throw new Error("本站交付清单与原配货不一致，请核对原订单");
  return quantities;
}

// 只保留已读到原收据的定位。再次进入仍要本人按同一站、同一修订重读。
export type HandoverReference = { orderId: string; stop: number; query: StaffFulfillmentReceiptQuery };
const referenceKey = (site: string, routeId: string, revision: number) =>
  taskStorage(site) + ":handover:" + JSON.stringify([routeId, revision]);

function matches(route: DispatchRouteDetail, ref: HandoverReference) {
  const source = route.plan.stops[ref.stop - 1]?.source;
  if (!source || source.orderId !== ref.orderId || !ref.query || !Number.isSafeInteger(ref.stop)) return false;
  const { stage, operationKey } = ref.query;
  if (typeof operationKey !== "string" || !operationKey.trim() || operationKey.length > 191 || !can("rental-os:order:" + stage)) return false;
  return source.direction === "outbound" ? stage === "pickup" && route.stop === ref.stop && route.state === "in_review"
    : stage === "return" && route.stop > ref.stop && route.state === "returning";
}

export function handoverReferences(route: DispatchRouteDetail): HandoverReference[] {
  const key = referenceKey(route.plan.locationId, route.routeId, route.revision);
  const rows = readRequiredStorage(key);
  if (rows === undefined) return [];
  if (!Array.isArray(rows) || rows.length > route.plan.stops.length || rows.some(row => !row || !Number.isSafeInteger(row.stop))
    || new Set(rows.map(row => row.stop)).size !== rows.length) throw new Error("本机交接定位异常，请核对原订单收据");
  return rows.filter(row => matches(route, row));
}

export function rememberHandover(route: DispatchRouteDetail, ref: HandoverReference) {
  if (!matches(route, ref)) throw new Error("须按本站原操作核对交接");
  const key = referenceKey(route.plan.locationId, route.routeId, route.revision);
  const rows = handoverReferences(route);
  writeRequiredStorage(key, [...rows.filter(row => row.stop !== ref.stop), ref]);
}

export async function verifyHandover(route: DispatchRouteDetail, stop: number) {
  const ref = handoverReferences(route).find(item => item.stop === stop);
  if (!ref) throw new Error("本次交接定位已变化，请重新读取任务");
  const result = await readFulfillmentReceipt(ref.orderId, ref.query);
  if (result.state !== "committed") throw new Error("本站原交接结果仍待核实，请保留原号，稍后再查");
  return { orderId: ref.orderId, stop, stage: ref.query.stage, operationKey: ref.query.operationKey };
}

export function forgetHandovers(site: string, routeId: string, revision: number) {
  removeStorage(referenceKey(site, routeId, revision));
}

export function returnToTask(channel: WechatMiniprogram.EventChannel | WechatMiniprogram.EmptyEventChannel,
  orderId: string, query: StaffFulfillmentReceiptQuery | null) {
  const pages = getCurrentPages();
  if (!canExecuteDispatch() || !query || pages[pages.length - 2]?.route !== ROUTES.dispatch.slice(1) || !channel.emit) return false;
  channel.emit("verifiedHandover", { orderId, query });
  wx.navigateBack({ delta: 1 });
  return true;
}
