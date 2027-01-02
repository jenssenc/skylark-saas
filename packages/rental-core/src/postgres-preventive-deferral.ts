/** 商业延期沿原管控创建工单。提交核当前证照，回读只认当时获准的项目与管控创建原件。 */
import { BadRequestException, ConflictException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalAssetControl } from "./asset-controls";
import { assetValidityError } from "./asset-validity";
import { isValidTimeZone } from "./business-day";
import { matchesRentalCategoryCode } from "./category-identity";
import { controlFields, decodeAssetControl, type AssetControlRow } from "./postgres-asset-control-read";
import { lostPlan } from "./postgres-preventive-plans";
import type { PreventiveTask } from "./postgres-preventive-work";
import { commercialDeferralLimit } from "./preventive-deferral";
import type { PreventiveDeferral } from "./preventive-execution";
import type { PreventiveActor } from "./preventive-maintenance-access";

type Tx = Prisma.TransactionClient;

export async function checkCommercialDeferral(tx: Tx, actor: PreventiveActor, tasks: PreventiveTask[], startAt: string) {
  const limit = commercialDeferralLimit(tasks.map(task => task.project));
  if (!limit) throw new ConflictException("所选项目缺少已核定的商业延期政策，请立即办理");
  if (!Number.isFinite(Date.parse(startAt)) || Date.parse(startAt) > Date.parse(limit))
    throw new BadRequestException("新安排须在所有项目核定的最晚开始时间以内");

  const { locationId, targetId, observation, version } = tasks[0];
  const { categoryCode } = version.basis;
  if (categoryCode === "vehicle" || categoryCode === "construction") {
    // 已按原工单和单件范围核权。仅查该件的原证照字段，按当前营业时区沿用出租准入的截止日口径。
    const [asset] = await tx.$queryRaw<{ categoryCode: string; zone: string | null; attributes: Record<string, unknown> }[]>(sql`
      SELECT s."categoryCode",s.settings#>>'{calendar,timeZone}' AS zone,
        jsonb_build_object('inspectionExpiry',a.attributes->'inspectionExpiry','insuranceExpiry',a.attributes->'insuranceExpiry') AS attributes
      FROM rental_assets a JOIN rental_tenant_business_settings s USING ("tenantId","workspaceId")
      WHERE a."tenantId"=${actor.tenantId} AND a."workspaceId"=${actor.workspaceId} AND a.id=${targetId}
        AND a."locationId"=${locationId} AND a."itemGroupId"=${observation.target.itemGroupId} AND jsonb_typeof(a.attributes)='object'`);
    if (!asset?.zone || !isValidTimeZone(asset.zone) || !matchesRentalCategoryCode(asset.categoryCode, categoryCode))
      throw new ConflictException("当前实物、证照或营业时区依据待核，无法延期");
    if (assetValidityError(categoryCode, asset.attributes, startAt, asset.zone))
      throw new ConflictException("原检验或证照有效期无法覆盖新安排，请先核对");
  }
  return limit;
}

export function frozenDeferral(control: RentalAssetControl, latestStartAt: string, plannedEndAt: string | null): PreventiveDeferral {
  const { startAt, policy, reason } = control;
  if (control.emergency || control.conflictsPending || !policy.blocksRental || !policy.requiresWorkOrder
    || !policy.releaseRequiresAcceptance || !reason?.trim() || !(Date.parse(startAt) > Date.parse(control.createdAt))
    || !(Date.parse(startAt) <= Date.parse(latestStartAt)) || plannedEndAt !== null && !(Date.parse(plannedEndAt) > Date.parse(startAt)))
    throw new ConflictException("商业延期的原安排或验收解除条件不符");
  return { reason, startAt, plannedEndAt, latestStartAt, typeCode: policy.code,
    typeRevision: policy.revision, releaseRequiresAcceptance: policy.releaseRequiresAcceptance };
}

/** 原工单已逐项核权。管控可以另行延长预计结束，不能用延长后的时间改写首次延期安排。 */
export async function readPreventiveControl(tx: Tx, actor: PreventiveActor, tasks: PreventiveTask[], pendingReview: boolean) {
  const { controlId, workOrderId, targetId, project } = tasks[0];
  const [row] = await tx.$queryRaw<(AssetControlRow & { initialEnd: string | null; arranged: boolean })[]>(sql`
    SELECT ${controlFields},origin.body#>>'{after,plannedEndAt}' AS "initialEnd",
      (SELECT count(DISTINCT a."cycleId") FROM rental_preventive_actions a
        WHERE a."tenantId"=c."tenantId" AND a."workspaceId"=c."workspaceId" AND a."workOrderId"=c."workOrderId"
          AND a.action='arrange' AND a."controlId"=c.id AND a."operationId"=origin.body->>'operationId'
          AND a."recordedBy"=origin.body->>'actorUserId' AND a.body->>'reason'=c.body->>'reason')=${tasks.length} AS arranged
    FROM rental_asset_controls c LEFT JOIN rental_asset_control_events origin ON origin."tenantId"=c."tenantId"
      AND origin."workspaceId"=c."workspaceId" AND origin."objectId"=c.id AND origin.revision=1
    WHERE c."tenantId"=${actor.tenantId} AND c."workspaceId"=${actor.workspaceId}
      AND c.id=${controlId} AND c."workOrderId"=${workOrderId} AND c."assetId"=${targetId}`);
  if (!row || pendingReview && (row.status !== "active" || !row.linked)) throw lostPlan();
  const control = decodeAssetControl(row);
  if (!control.policy.releaseRequiresAcceptance || control.policy.workOrderType !== project.workType) throw lostPlan();
  // 早期未来管控没有商业政策快照，保留原工单，不为历史补作延期批准。
  if (control.startAt === control.createdAt || !tasks.some(task => task.project.commercialDeferral)) return;
  const limit = commercialDeferralLimit(tasks.map(task => task.project));
  if (!row.linked || !row.arranged || !limit) throw lostPlan();
  return frozenDeferral(control, limit, row.initialEnd);
}
