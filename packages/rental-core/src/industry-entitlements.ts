/** Rental 行业扩展消费原订阅权益；不创建目录条目、修改套餐或代替业务角色授权。 */
import { ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { SubscriptionService } from "@rental-os/platform-server/subscription";
import type { SubscriptionTransaction } from "@rental-os/platform-server/subscription-store";
import { matchesRentalCategoryCode } from "./category-identity";
import type { RentalCoreFactTransaction } from "./core-fact-storage";

export const RENTAL_INDUSTRY_FEATURES = Object.freeze({
  assetLifecycle: "rental.industry.asset-lifecycle",
  preventiveMaintenance: "rental.industry.preventive-maintenance",
  recurringRental: "rental.industry.recurring-rental",
  partnerAssets: "rental.industry.partner-assets",
  waitlist: "rental.industry.waitlist",
  dispatch: "rental.industry.dispatch",
  claims: "rental.industry.claims",
  forecast: "rental.industry.forecast"
} as const);
type IndustryFeature = typeof RENTAL_INDUSTRY_FEATURES[keyof typeof RENTAL_INDUSTRY_FEATURES];
type IndustryScope = { tenantId: string; workspaceId: string };
type CommercialSnapshot = Pick<SubscriptionService, "readCategoryCommercialContext">;
export type RentalIndustryEntitlement<Tx> = (tx: Tx, scope: IndustryScope, feature: IndustryFeature) => Promise<void>;

export function requireRentalIndustryEntitlement<Tx>(authority: RentalIndustryEntitlement<Tx> | undefined,
  tx: Tx, scope: IndustryScope, feature: IndustryFeature) {
  if (!authority) throw new ServiceUnavailableException("行业扩展权益暂时无法核验");
  return authority(tx, scope, feature);
}

export function createRentalIndustryEntitlement<Tx extends RentalCoreFactTransaction & SubscriptionTransaction>(
  subscription: CommercialSnapshot): RentalIndustryEntitlement<Tx> {
  return async (tx, { tenantId, workspaceId }, feature) => {
    const notEnabled = () => new ForbiddenException({ code: "RENTAL_INDUSTRY_NOT_ENABLED", message: "当前经营范围尚未开通此项行业扩展，请查看版本与订阅" });
    // 原订阅授权/撤销持 Tenant X；原功能目录更新持目录行 X。取得同序共享锁后，
    // 用正式投影读实际权益；只读业务快照也在这两把锁取得后才建立。
    const tenants = await tx.$queryRaw<Array<{ id: string; status: string }>>(sql`
      SELECT id,status FROM "Tenant" WHERE id=${tenantId} FOR SHARE`);
    if (tenants.length !== 1 || tenants[0].id !== tenantId || tenants[0].status?.toLowerCase() !== "active") throw notEnabled();
    // 不限品类只免去品类比对。包括后台扫描在内，普通业务仍须落在本租户的有效空间。
    // 沿现有顺序只锁功能目录，避免与后续需独占空间行的期间写入相互升级锁。
    const catalog = await tx.$queryRaw<Array<{ code: string; categoryCode: string }>>(sql`
      SELECT f.code, w."categoryCode" FROM subscription_feature_catalog f
      JOIN business_workspaces w ON w."tenantId"=${tenantId} AND w.id=${workspaceId} AND w.status='active'
      WHERE f.code=${feature} FOR SHARE OF f`);
    if (catalog.length !== 1 || catalog[0].code !== feature || !catalog[0].categoryCode) throw notEnabled();
    const snapshot = await subscription.readCategoryCommercialContext(tenantId, tx, new Date(), [feature]);
    const entries = snapshot.entitlements.filter(entry => entry.code === feature), entry = entries[0];
    if (!snapshot.newBusinessAllowed || entries.length !== 1 || entry.available !== true || !Array.isArray(entry.categories)) throw notEnabled();
    if (entry.categories.length && !entry.categories.some(code => matchesRentalCategoryCode(catalog[0].categoryCode, code)))
      throw notEnabled();
  };
}
