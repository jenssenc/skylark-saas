/** 分析读取不授予建议执行权，未登记路径由原 Guard 拒绝。 */
import { FORECAST_RUN, FORECAST_VIEW, FORECAST_ADVISE, FORECAST_ADOPT } from "./forecast";
export function forecastPermission(method: string, path: string): string | undefined {
  if (method.toUpperCase() === "GET" && /^\/rental\/v1\/forecast\/advice\/(?:operations\/)?[^/]+$/u.test(path)) return FORECAST_VIEW;
  if (method.toUpperCase() === "POST" && /^\/rental\/v1\/forecast\/advice\/(list|history|view)$/u.test(path)) return FORECAST_VIEW;
  if (method.toUpperCase() === "POST" && /^\/rental\/v1\/forecast\/advice\/(generate|ignore)$/u.test(path)) return FORECAST_ADVISE;
  if (method.toUpperCase() === "POST" && /^\/rental\/v1\/forecast\/advice\/(prepare|observe)$/u.test(path)) return FORECAST_ADOPT;
  if (method.toUpperCase() === "POST" && path === "/rental/v1/forecast/sources") return FORECAST_VIEW;
  if (method.toUpperCase() === "POST" && path === "/rental/v1/forecast/list") return FORECAST_VIEW;
  if (method.toUpperCase() === "POST" && path === "/rental/v1/forecast/runs") return FORECAST_RUN;
  if (method.toUpperCase() === "POST" && path === "/rental/v1/forecast/evaluate") return FORECAST_RUN;
  if (method.toUpperCase() === "GET" && /^\/rental\/v1\/forecast\/(runs|operations)\/[^/]+$/u.test(path)) return FORECAST_VIEW;
}
