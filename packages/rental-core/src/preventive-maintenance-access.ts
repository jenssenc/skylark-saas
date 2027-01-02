/** 养护范围从当前人类请求取得。计划、原工单、执行和验收分别核权，原键回读只返回原收据。 */
import { ForbiddenException, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { getRequestLocationIds } from "@rental-os/platform-server/request-identity";
import { isDeepStrictEqual } from "node:util";
import { hasRentalBusinessTenantFence, lockRentalBusinessTenant } from "./postgres-business-fence";
import { getRentalHumanRequestIdentity } from "./server-fact-context";
import { RENTAL_INDUSTRY_FEATURES, type RentalIndustryEntitlement } from "./industry-entitlements";
import { PREVENTIVE_ARRANGE, PREVENTIVE_PUBLISH, PREVENTIVE_VIEW, type PreventivePlan } from "./preventive-maintenance";
import type { RentalApplication } from "./application";
import { LOT_READ_CODES } from "./operating-lots";

type Tx = Prisma.TransactionClient;
export type PreventiveServices = Pick<RentalApplication, "database" | "foundation" | "primary"> & {
  fileAccess: Pick<RentalApplication["integrations"]["fileAccess"], "assertRead">;
  entitlement: RentalIndustryEntitlement<Tx>;
};

export function preventiveActor(permission = PREVENTIVE_VIEW) {
  const identity = structuredClone(getRentalHumanRequestIdentity()), locations = structuredClone(getRequestLocationIds());
  const allowed = (code: string) => identity?.permissions?.includes(code) || identity?.permissions?.includes("*") || false;
  if (!hasRentalBusinessTenantFence() || !identity?.tenantId || !identity.workspaceId || !identity.userId
    || identity.isSaasAdmin || !["operator", "staff"].includes(identity.audience ?? "") || !identity.dataScope
    || !identity.locationScope || identity.dataScope === "organization" && identity.locationScope.mode !== "selected"
    || identity.locationScope.mode === "selected" && !locations?.length
    || ![PREVENTIVE_VIEW, permission, "rental-core:maintenance:view"].every(allowed)
    || !allowed("rental-core:asset:view") && !allowed("rental-core:asset:manage"))
    throw new ForbiddenException("当前身份缺少养护计划、资产或原工单范围");
  const { tenantId, workspaceId, userId: actorId } = identity;
  const own = identity.dataScope === "own";
  function current() {
    if (!isDeepStrictEqual(identity, getRentalHumanRequestIdentity()) || !isDeepStrictEqual(locations, getRequestLocationIds()))
      throw new ForbiddenException("养护办理期间身份、地点或动作授权已变化");
  }
  function site(locationId: string) {
    if (!locationId || locations && !locations.includes(locationId)) throw new ForbiddenException("养护地点不在当前范围");
  }
  const canAdoptDefaults = identity.audience === "operator" && !!identity.accessSession
    && (!!identity.isPlatformAdmin || allowed("system:params:manage"));
  return { tenantId, workspaceId, actorId, audience: identity.audience, locations, own, allowed, current, site, canAdoptDefaults };
}
type MemberActor = ReturnType<typeof preventiveActor>;
export type PreventiveActor = Omit<MemberActor, "audience"> & { audience: MemberActor["audience"] | "scan_preventive" };

/** 发布和执行分别核原发布人的当前权限。本人范围不能向后台作业转授其个人工单关系。 */
export function canPublishAutomatic(own: boolean, allowed: (code: string) => boolean) {
  return !own && [PREVENTIVE_VIEW, PREVENTIVE_PUBLISH, PREVENTIVE_ARRANGE,
    "rental-core:maintenance:view", "rental-core:maintenance:manage"].every(allowed)
    && (allowed("rental-core:asset:view") || allowed("rental-core:asset:manage"));
}

export async function enterPreventive(services: PreventiveServices, tx: Tx, actor: PreventiveActor, original = false) {
  actor.current();
  await lockRentalBusinessTenant(tx, actor.tenantId);
  if (!original) await services.entitlement(tx, actor, RENTAL_INDUSTRY_FEATURES.preventiveMaintenance);
  const active = await tx.businessWorkspace.findFirst({ where: { tenantId: actor.tenantId, id: actor.workspaceId,
    status: "ACTIVE" }, select: { id: true } });
  if (!active) throw new ForbiddenException("养护经营空间已不可用");
  actor.current();
}

export async function preventiveLotAccess(services: PreventiveServices, tx: Tx, actor: PreventiveActor,
  locationId: string, lotId: string, original: boolean) {
  actor.site(locationId);
  if (!LOT_READ_CODES.some(actor.allowed)) throw new ForbiddenException("缺少原批次读取权限");
  if (!original) await services.entitlement(tx, actor, RENTAL_INDUSTRY_FEATURES.assetLifecycle);
  const lot = await services.foundation.coreFacts.preventiveSources(tx, actor.tenantId, actor.workspaceId).lot(lotId);
  if (lot.locationId !== locationId) throw new NotFoundException("养护批次与地点不符");
  return lot;
}

export async function preventiveAccess(services: PreventiveServices, tx: Tx, actor: PreventiveActor,
  plan: Pick<PreventivePlan, "target" | "locationId">, original = false) {
  const { tenantId, workspaceId } = actor, { target, locationId } = plan;
  actor.site(locationId);
  const source = services.foundation.coreFacts.preventiveSources(tx, tenantId, workspaceId);
  if (target.kind === "lot") {
    const lot = await preventiveLotAccess(services, tx, actor, locationId, target.lotId, original);
    return { ...source, lot: async (id: string) => {
      if (id !== lot.id) throw new NotFoundException("养护批次与原件不符");
      return lot;
    } };
  } else if (target.kind === "asset") {
    const row = await tx.rentalAsset.findFirst({ where: { tenantId, workspaceId, id: target.assetId,
      AND: [await source.assetWhere(target.assetId)] }, select: { id: true } });
    if (!row) throw new NotFoundException("养护资产已不在本人或地点范围");
  } else if (actor.own) throw new ForbiddenException("本人范围只能为本人的明确资产或批次办理养护");
  return source;
}

type InspectionScope = Pick<Awaited<ReturnType<typeof preventiveAccess>>, "orderWhere">;

function inspectionWhere(actor: PreventiveActor, sources: InspectionScope, ids: string[]) {
  if (!actor.allowed("rental-os:order:view")) throw new ForbiddenException("读取养护检查基线须有原订单权限");
  const { tenantId, workspaceId, locations } = actor;
  const scope = locations ? { fulfillmentLocationId: { in: [...locations] },
    OR: [{ returnLocationId: null }, { returnLocationId: { in: [...locations] } }] } : {};
  return { tenantId, workspaceId, id: { in: ids }, order: { tenantId, workspaceId, AND: [sources.orderWhere(), scope] } };
}

/** 日程按本页关联分组核权。一个不可见的原检查只影响依赖它的实物，不能过滤掉同页其他项目。 */
export async function restrictedScheduleTargets(tx: Tx, actor: PreventiveActor, sources: InspectionScope,
  references: { targetId: string; inspectionId: string }[]) {
  const ids = [...new Set(references.map(item => item.inspectionId))];
  const visible = new Set<string>();
  if (actor.allowed("rental-os:order:view")) {
    for (let offset = 0; offset < ids.length; offset += 1000) {
      const rows = await tx.rentalInspectionRecord.findMany({
        where: inspectionWhere(actor, sources, ids.slice(offset, offset + 1000)), select: { id: true }
      });
      for (const row of rows) visible.add(row.id);
    }
  }
  return new Set(references.filter(item => !visible.has(item.inspectionId)).map(item => item.targetId));
}

/** 计划可能跨很多件。即便计划地点仍可见，历史检查也须逐单符合当前原范围。 */
export async function assertPreventiveInspectionAccess(tx: Tx, actor: PreventiveActor, references: string[], sources: InspectionScope) {
  const ids = [...new Set(references)];
  for (let offset = 0; offset < ids.length; offset += 1000) {
    const part = ids.slice(offset, offset + 1000);
    const found = await tx.rentalInspectionRecord.count({ where: inspectionWhere(actor, sources, part) });
    if (found !== part.length) throw new ForbiddenException("养护检查原件不在当前业务范围");
  }
}
