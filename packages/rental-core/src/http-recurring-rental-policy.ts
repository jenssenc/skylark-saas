/** 后台与员工只允许已登记的周期动作；原订单、财务和客户权限仍分别核定。 */
import { CYCLE_BILL, CYCLE_CONTACT, CYCLE_MANAGE, CYCLE_RECONCILE, CYCLE_VIEW } from "./recurring-rental";
export function cyclePermission(method:string,path:string):string | undefined {
  if (method.toUpperCase()==="GET" && /^\/rental\/v1\/cycles\/(agreements|operations)\/[^/]+$/u.test(path)) return CYCLE_VIEW;
  if (method.toUpperCase()!=="POST") return;
  if (path==="/rental/v1/cycles/list") return CYCLE_VIEW;
  if (path==="/rental/v1/cycles/bills") return "rental-os:finance:view";
  if (path==="/rental/v1/cycles/termination-review" || path==="/rental/v1/cycles/termination-record") return CYCLE_MANAGE;
  if (path==="/rental/v1/cycles/reschedule-preview" || path==="/rental/v1/cycles/reschedule-prepare") return CYCLE_MANAGE;
  if (/^\/rental\/v1\/cycles\/(preview|draft|withdraw)$/u.test(path)) return CYCLE_MANAGE;
  if (path==="/rental/v1/cycles/issue") return CYCLE_BILL;
  if (path==="/rental/v1/cycles/allocate" || path==="/rental/v1/cycles/correct") return CYCLE_RECONCILE;
  if (path==="/rental/v1/cycles/contact") return CYCLE_CONTACT;
}
