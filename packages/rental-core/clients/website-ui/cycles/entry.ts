/** 登录往返只保留周期协议与服务定位，授权和原条款仍在进入后读取。 */
import { validId } from "../waitlist/entry";
export function cycleReturnParams(params: URLSearchParams) {
  const target = new URLSearchParams({ section: "cycles" });
  for (const key of ["agreementId", "service"]) {
    const value = params.get(key);
    if (params.getAll(key).length === 1 && validId(value)) target.set(key, value);
  }
  return target;
}
export function cycleLoginPath(params: URLSearchParams, renew = false) {
  const query = cycleReturnParams(params);
  query.set("redirect", "/account");
  if (renew) query.set("reauth", "1");
  return "/login?" + query;
}
