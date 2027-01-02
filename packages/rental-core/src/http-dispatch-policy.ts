/** 运营端、员工端与接口清单共用路径登记。原订单、调拨两端和运力资料另由应用核权。 */
import { DISPATCH_EXECUTE, DISPATCH_MANAGE, DISPATCH_RESOURCE, DISPATCH_VIEW } from "./transport-dispatch";
import { ACQUISITION_COST_VIEW } from "./acquisition-cost-basis";

export function dispatchPermission(method: string, path: string) {
  const verb = method.toUpperCase();
  if ((verb === "GET" || verb === "HEAD") && /^\/rental\/v1\/dispatch\/costs\/[^/]+$/u.test(path)) return ACQUISITION_COST_VIEW;
  if (verb === "POST" && ["/rental/v1/dispatch/costs/basis", "/rental/v1/dispatch/costs/list",
    "/rental/v1/dispatch/costs/original", "/rental/v1/dispatch/costs/commands"].includes(path)) return ACQUISITION_COST_VIEW;
  if ((verb === "GET" || verb === "HEAD") && /^\/rental\/v1\/dispatch\/(?:operations|capabilities)\/[^/]+$/u.test(path)) return DISPATCH_VIEW;
  if (verb !== "POST") return;
  switch (path) {
    case "/rental/v1/dispatch/origin":
    case "/rental/v1/dispatch/appointments/original":
    case "/rental/v1/dispatch/notifications/original":
    case "/rental/v1/dispatch/carrier/query":
    case "/rental/v1/dispatch/carrier/callbacks/original":
    case "/rental/v1/dispatch/routing/query":
    case "/rental/v1/dispatch/routes":
    case "/rental/v1/dispatch/route":
    case "/rental/v1/dispatch/follow-up":
    case "/rental/v1/dispatch/resources":
    case "/rental/v1/dispatch/resource": return DISPATCH_VIEW;
    case "/rental/v1/dispatch/resources/record": return DISPATCH_RESOURCE;
    case "/rental/v1/dispatch/pending":
    case "/rental/v1/dispatch/appointments/prepare":
    case "/rental/v1/dispatch/appointments/confirm":
    case "/rental/v1/dispatch/notifications/send":
    case "/rental/v1/dispatch/relief/preview":
    case "/rental/v1/dispatch/relief/assign":
    case "/rental/v1/dispatch/relief/cancel":
    case "/rental/v1/dispatch/preview":
    case "/rental/v1/dispatch/assign":
    case "/rental/v1/dispatch/receive-return":
    case "/rental/v1/dispatch/cancel": return DISPATCH_MANAGE;
    case "/rental/v1/dispatch/decide":
    case "/rental/v1/dispatch/relief/accept":
    case "/rental/v1/dispatch/relief/decline":
    case "/rental/v1/dispatch/execute": return DISPATCH_EXECUTE;
  }
}
