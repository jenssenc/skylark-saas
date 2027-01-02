/** 在原文件事务中核案件补件的稳定批号及实际地点，原会话和文件仍由现有上传服务持有。 */
import { isDeepStrictEqual } from "node:util";
import { ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { TenantIntegrationService } from "@rental-os/platform-server/tenant-integration";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { getRequestIdentity } from "@rental-os/platform-server/request-identity";
import { CLAIM_MANAGE, CLAIM_VIEW } from "./inspection-claims";
import { inspectionClaimUploadBatchId, isInspectionClaimUpload } from "./inspection-claim-materials-binding";
import { RENTAL_INDUSTRY_FEATURES, requireRentalIndustryEntitlement, type RentalIndustryEntitlement } from "./industry-entitlements";
import { inspectionClaimBook } from "./postgres-inspection-claims";
import { lockRentalBusinessTenant } from "./postgres-business-fence";

export type ClaimUploadBinding = { businessType: string; businessId?: string | null; uploadScene: string; metadata?: unknown };
export type ClaimUploadMode = "write" | "read";
export type ClaimStorageReader = Pick<TenantIntegrationService, "runtimeConfig">;

/** 新上传走默认存储。旧件仍核原存储，即使默认值已变化也不得换位置重读。 */
export async function inspectionStorage(integrations: ClaimStorageReader | undefined, tenantId: string, requireDefault = false) {
  if (!integrations) return;
  try {
    const config = await integrations.runtimeConfig("file", tenantId, "s3_compatible", { requireDefault });
    const endpoint = config?.settings.endpoint;
    if (config?.provider !== "s3_compatible" || typeof endpoint !== "string") return;
    // 连接探针通过不代表原图读取可用。沿原检查对象读口约束，不向调用方返回地址和凭据。
    const url = new URL(endpoint);
    if (url.protocol !== "https:" || url.pathname !== "/" || url.username || url.password || url.hash || url.search) return;
    return config;
  } catch (error) {
    if (error instanceof ServiceUnavailableException || error instanceof TypeError) return;
    throw error;
  }
}

export async function resolveClaimMaterialUpload(tx: Prisma.TransactionClient, tenantId: string, binding: ClaimUploadBinding,
  mode: ClaimUploadMode, entitlement: RentalIndustryEntitlement<Prisma.TransactionClient> | undefined, storage?: ClaimStorageReader) {
  if (!isInspectionClaimUpload(binding)) return;
  const actor = structuredClone(getRequestIdentity());
  const has = (code: string) => actor?.permissions?.some(value => value === "*" || value === code);
  const stage = binding.uploadScene === "pickup-evidence" ? "pickup" : "return";
  if (!actor?.userId || !actor.workspaceId || actor.tenantId !== tenantId || actor.isSaasAdmin
    || !["operator", "staff"].includes(actor.audience ?? "") || actor.audience === "staff" && actor.staffApi !== true || !binding.businessId
    || !has(CLAIM_VIEW) || !has("rental-os:order:view") || mode === "write" && !has(CLAIM_MANAGE)
    || !has(actor.audience === "staff" ? "rental-os:order:" + stage : "system:integration:manage"))
    throw new ForbiddenException("缺少原案件、订单或补件阶段权限");
  const scope = { tenantId, workspaceId: actor.workspaceId, orderId: binding.businessId };
  if (mode === "write") {
    await lockRentalBusinessTenant(tx, tenantId);
    await requireRentalIndustryEntitlement(entitlement, tx, scope, RENTAL_INDUSTRY_FEATURES.claims);
    // 与关案和原检查更新共用订单锁，首建及派发均在取得锁后重读案件。
    const rows = await tx.$queryRaw<unknown[]>(sql`SELECT id FROM rental_orders
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${scope.workspaceId} AND id=${scope.orderId} FOR UPDATE`);
    if (rows.length !== 1) throw new NotFoundException("原案件订单不可核对");
  }
  const book = await inspectionClaimBook(tx, { ...scope, userId: actor.userId, manage: !!has(CLAIM_MANAGE) }, scope.orderId);
  const metadata = binding.metadata as { handoverStage?: unknown; handoverBatchId?: unknown };
  const matches: { locationId: string; open: boolean; stageAllowed: boolean }[] = [];
  for (const [caseId, group] of book.groups) {
    for (const item of group.items) {
      if (item.stage !== stage || inspectionClaimUploadBatchId(scope, caseId, { inspectionId: item.inspectionId,
        exceptionIndex: item.exceptionIndex }, stage, item.locationId) !== metadata.handoverBatchId) continue;
      matches.push({ locationId: item.locationId, open: group.target.actions.includes("supplement"),
        stageAllowed: group.items.every(entry => has(actor.audience === "staff" ? "rental-os:order:" + entry.stage : "system:integration:manage")) });
    }
  }
  if (matches.length !== 1 || metadata.handoverStage !== stage) throw new NotFoundException("原补件批号不属于当前可读案件来源");
  if (!matches[0].stageAllowed) throw new ForbiddenException("缺少原案件材料阶段权限");
  if (mode === "write" && !matches[0].open) throw new ForbiddenException("原案件当前不能补件，请核对原上传结果");
  if (mode === "write" && !await inspectionStorage(storage, tenantId, true))
    throw new ServiceUnavailableException("当前默认存储不支持受控读取检查原图，暂不能上传补件");
  if (!isDeepStrictEqual(actor, getRequestIdentity())) throw new ForbiddenException("核对补件期间身份或范围已变化");
  return { handoverStage: stage, handoverBatchId: metadata.handoverBatchId as string,
    handoverLocationId: matches[0].locationId, handoverLocationName: null } as const;
}
