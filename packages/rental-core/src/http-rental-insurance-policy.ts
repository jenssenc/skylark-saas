/** 路由先核保险读权，应用再按被冻结动作核投保或批改退保权。 */
import { INSURANCE_VIEW } from "./rental-insurance";
import { CLAIM_SUBMIT, CLAIM_VERIFY } from "./insurance-claim";

export function rentalInsurancePermission(method: string, path: string) {
  const base = /^\/rental\/v1\/orders\/[^/]+\/insurance/u;
  if (!base.test(path)) return;
  const suffix = path.replace(base, ""), verb = method.toUpperCase();
  const claim = /^\/[^/]+\/claims\/[^/]+(\/.*)?$/u.exec(suffix);
  if (claim) {
    const action = claim[1] ?? "";
    if (verb === "GET" && /^\/charge-reductions\/operations\/[^/]+$/u.test(action)
      || verb === "POST" && action === "/charge-reductions") return "rental-os:order:fee-review";
    if (verb === "GET" && /^\/fund-links(?:\/operations\/[^/]+)?$/u.test(action)) return CLAIM_VERIFY;
    if (verb === "GET" && /^(?:\/operations\/[^/]+)?$/u.test(action)) return INSURANCE_VIEW;
    if (verb !== "POST") return;
    if (action === "/submit") return CLAIM_SUBMIT;
    if (action === "/verify-payment") return CLAIM_VERIFY;
    if (action === "/fund-links") return CLAIM_VERIFY;
    if (/^\/requests\/[^/]+\/query$/u.test(action)) return INSURANCE_VIEW;
    return;
  }
  if (verb === "GET" && /^(?:\/catalog|\/[^/]+(?:\/operations\/[^/]+)?)?$/u.test(suffix)) return INSURANCE_VIEW;
  if (verb === "POST" && /^\/[^/]+\/(?:prepare|submit|(?:requests|quotes)\/[^/]+\/query)$/u.test(suffix)) return INSURANCE_VIEW;
}
