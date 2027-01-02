/** 员工入口与后台路由共用封闭清单；原客户资料读权、委托和通知权限在应用内继续逐项相交。 */
import { WAITLIST_ANALYZE, WAITLIST_MANAGE, WAITLIST_NOTIFY, WAITLIST_VIEW } from "./waitlist";
export function waitlistPermission(method: string, path: string, audience: "operator" | "staff" = "operator"): string | undefined {
  if (method.toUpperCase() === "GET" && /^\/rental\/v1\/waitlist\/orders\/[^/]+\/source$/u.test(path)) return WAITLIST_VIEW;
  if (method.toUpperCase() === "GET" && /^\/rental\/v1\/waitlist\/(intents|operations)\/[^/]+$/u.test(path)) return WAITLIST_VIEW;
  if (method.toUpperCase() !== "POST") return;
  if (path === "/rental/v1/waitlist/list") return WAITLIST_VIEW;
  if (path === "/rental/v1/waitlist/statistics" || path === "/rental/v1/waitlist/insight") return WAITLIST_ANALYZE;
  if (audience === "operator" && path === "/rental/v1/waitlist/conversions") return WAITLIST_ANALYZE;
  if (/^\/rental\/v1\/waitlist\/(preview|notify)$/u.test(path)) return WAITLIST_NOTIFY;
  if (/^\/rental\/v1\/waitlist\/(register|revise|control|search)$/u.test(path)) return WAITLIST_MANAGE;
}
