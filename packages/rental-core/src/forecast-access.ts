/** 预测只消费当前经营身份，不建立客户、跨空间或成本读取授权。 */
import { ForbiddenException } from "@nestjs/common";
import { getRequestIdentity, getRequestLocationIds } from "@rental-os/platform-server/request-identity";
import { hasRentalBusinessTenantFence, lockRentalBusinessTenant } from "./postgres-business-fence";
import { requestFingerprint } from "./postgres-idempotency";
import { FORECAST_VIEW } from "./forecast";
import { RENTAL_INDUSTRY_FEATURES, type RentalIndustryEntitlement } from "./industry-entitlements";
import type { Prisma } from "@prisma/client";
import type { SystemDataScope } from "@rental-os/platform-contracts";
export interface ForecastActor { tenantId: string; workspaceId: string; userId: string; identityHash: string;
  locations: readonly string[] | undefined; own: boolean; dataScope: SystemDataScope; permissions: readonly string[] }
export function forecastAllows(actor: ForecastActor, ...codes: string[]) {
  return codes.every(code => actor.permissions.includes(code) || actor.permissions.includes("*"));
}
export function forecastActor(): ForecastActor {
  const identity = getRequestIdentity(), locations = getRequestLocationIds();
  if (!hasRentalBusinessTenantFence() || !identity?.userId || identity.isSaasAdmin || identity.audience !== "operator"
    || !identity.tenantId || !identity.workspaceId || !identity.dataScope || !identity.locationScope
    || identity.dataScope === "organization" && identity.locationScope.mode !== "selected"
    || identity.locationScope.mode === "selected" && !locations?.length)
    throw new ForbiddenException("预测需要当前经营空间和明确的业务读取范围");
  const actor: ForecastActor = { tenantId: identity.tenantId, workspaceId: identity.workspaceId, userId: identity.userId,
    identityHash: requestFingerprint(identity), locations: locations?.slice(), own: identity.dataScope === "own",
    dataScope: identity.dataScope, permissions: identity.permissions ?? [] };
  if (!forecastAllows(actor, FORECAST_VIEW, "rental-os:report:view", "rental-os:order:view"))
    throw new ForbiddenException("缺少预测、报表或原订单读取权限");
  return actor;
}
export function assertForecastCurrent(actor: ForecastActor, locationId: string) {
  const current = forecastActor();
  if (current.identityHash !== actor.identityHash || current.locations && !current.locations.includes(locationId))
    throw new ForbiddenException("预测读取的身份或地点范围已变化");
}
export async function enterForecast(tx: Prisma.TransactionClient, actor: ForecastActor, locationId: string,
  entitlement: RentalIndustryEntitlement<Prisma.TransactionClient>, original = false) {
  assertForecastCurrent(actor, locationId);
  await lockRentalBusinessTenant(tx, actor.tenantId);
  if (!original) await entitlement(tx, actor, RENTAL_INDUSTRY_FEATURES.forecast);
  assertForecastCurrent(actor, locationId);
}
