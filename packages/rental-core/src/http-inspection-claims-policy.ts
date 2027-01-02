import { CLAIM_MANAGE, CLAIM_VIEW } from "./inspection-claims";
import { CLAIM_VERIFY } from "./insurance-claim";

export function inspectionClaimsPermission(method: string, path: string) {
  if (method.toUpperCase() === "GET" && /^\/rental\/v1\/inspection-claims\/[^/]+\/cases\/[^/]+\/fund-links(?:\/operations\/[^/]+)?$/u.test(path)) return CLAIM_VERIFY;
  if (method.toUpperCase() === "POST" && /^\/rental\/v1\/inspection-claims\/[^/]+\/cases\/[^/]+\/fund-links$/u.test(path)) return CLAIM_VERIFY;
  if (method.toUpperCase() === "GET" && /^\/rental\/v1\/inspection-claims\/[^/]+\/cases\/[^/]+\/funds$/u.test(path)) return CLAIM_VIEW;
  if (method.toUpperCase() === "GET" && /^\/rental\/v1\/inspection-claims\/[^/]+\/cases\/[^/]+\/materials(?:\/operations\/[^/]+|\/[^/]+\/content)?$/u.test(path)) return CLAIM_VIEW;
  if (method.toUpperCase() === "POST" && /^\/rental\/v1\/inspection-claims\/[^/]+\/cases\/[^/]+\/materials\/commands$/u.test(path)) return CLAIM_MANAGE;
  if (method.toUpperCase() === "GET" && /^\/rental\/v1\/inspection-claims\/[^/]+(?:\/operations\/[^/]+)?$/u.test(path)) return CLAIM_VIEW;
  if (method.toUpperCase() === "POST" && /^\/rental\/v1\/inspection-claims\/[^/]+\/commands$/u.test(path)) return CLAIM_MANAGE;
}
