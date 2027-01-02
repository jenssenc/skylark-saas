/** 原通知发送前复核异常来源、确认人的现权限及原订单联系依据。任何外部调用仍属原通知运行层。 */
import { ForbiddenException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { MemberCoreAssignmentSchema } from "@rental-os/core-contracts";
import { canonicalSmsRecipient } from "./business-runtime-ports";
import { resolveUserBusinessLocationScope } from "./business-location-scope";
import { canManageWorkspaceWideNotifications } from "./workbench";
import { lockWaitApprover } from "./waitlist-authority";
import { RENTAL_CORE_ID } from "./core-identity";
import { RENTAL_INDUSTRY_FEATURES } from "./industry-entitlements";
import { DISPATCH_MANAGE, DISPATCH_VIEW } from "./transport-dispatch";
import { DISPATCH_INCIDENT_NOTIFICATION_EVENT } from "./transport-dispatch-notifications";
import type { NotificationDispatchTemplate } from "./business-fact-storage";
import { assertDispatchNotificationLog, assertDispatchNotificationOperation, dispatchNotificationTemplateHash, findDispatchNotification,
  type DispatchNotificationLogRow } from "./postgres-dispatch-notification-source";
import type { DispatchServices, DispatchTx } from "./transport-dispatch-access";

async function verify(tx: DispatchTx, services: DispatchServices, log: DispatchNotificationLogRow, recipient?: string): Promise<string | NotificationDispatchTemplate> {
  const body = await findDispatchNotification(tx, log, { notificationId: log.id });
  if (!body) return "source_unverified";
  assertDispatchNotificationLog(body, log);
  await assertDispatchNotificationOperation(tx, body, log);
  const [assignment] = await tx.$queryRaw<Array<{ state: string; revision: bigint; operationId: string }>>(sql`
    SELECT state,revision,operation_id AS "operationId" FROM platform_member_core_assignments
    WHERE tenant_id=${body.tenantId} AND core_id=${RENTAL_CORE_ID} AND user_id=${body.actorId} FOR SHARE NOWAIT`);
  if (!assignment || MemberCoreAssignmentSchema.safeParse({ ...assignment, revision: Number(assignment.revision),
    tenantId: body.tenantId, coreId: RENTAL_CORE_ID, userId: body.actorId }).data?.state !== "assigned") return "approver_unavailable";
  await lockWaitApprover(tx, body, body.actorId);
  const principal = await services.authSource.resolveTrustedWorkspacePrincipal({ tenantId: body.tenantId,
    workspaceId: body.workspaceId, userId: body.actorId }, tx);
  const user = principal?.user;
  if (!principal?.workspaceValid || principal.workspaceId !== body.workspaceId || !user?.isActive || user.tenantId !== body.tenantId
    || user.id !== body.actorId || user.isSaasAdmin || user.mustChangePassword || !user.locationScope || !user.dataScope
    || ![DISPATCH_VIEW, DISPATCH_MANAGE, "rental-os:order:view", "system:integration:manage"]
      .every(code => user.permissions.includes(code) || user.permissions.includes("*"))) return "approver_unavailable";
  const places = await resolveUserBusinessLocationScope(user, body.workspaceId, user.locationScope, tx);
  if (!canManageWorkspaceWideNotifications(user.dataScope, places.mode === "selected" ? places.locationIds : undefined)) return "approver_unavailable";
  await services.entitlement(tx, { tenantId: body.tenantId, workspaceId: body.workspaceId }, RENTAL_INDUSTRY_FEATURES.dispatch);
  const [source] = await tx.$queryRaw<Array<{ route: string; incident: string; plan: string }>>(sql`
    SELECT r.digest AS route,i.digest AS incident,p.digest AS plan FROM rental_dispatch_routes r
    JOIN rental_dispatch_routes i ON i."tenantId"=r."tenantId" AND i."workspaceId"=r."workspaceId" AND i."routeId"=r."routeId" AND i.revision=${body.incidentRevision}
    JOIN rental_dispatch_routes p ON p."tenantId"=r."tenantId" AND p."workspaceId"=r."workspaceId" AND p."routeId"=r."routeId" AND p.revision=${body.planRevision}
    JOIN rental_dispatch_routes c ON c."tenantId"=r."tenantId" AND c."workspaceId"=r."workspaceId" AND c."routeId"=r."routeId" AND c."isCurrent" AND c."planRevision"=${body.planRevision}
    JOIN rental_dispatch_stops s ON s."tenantId"=r."tenantId" AND s."workspaceId"=r."workspaceId" AND s."routeId"=r."routeId" AND s."planRevision"=${body.planRevision}
      AND s.stop=${body.stop} AND s."orderId"=${body.orderId}
    WHERE r."tenantId"=${body.tenantId} AND r."workspaceId"=${body.workspaceId} AND r."routeId"=${body.routeId} AND r.revision=${body.revision}
    FOR SHARE OF r,i,p,c,s NOWAIT`);
  if (!source || source.route !== body.routeDigest || source.incident !== body.incidentDigest || source.plan !== body.planDigest) return "source_changed";
  await tx.$queryRaw(sql`SELECT id FROM rental_orders WHERE "tenantId"=${body.tenantId} AND "workspaceId"=${body.workspaceId}
    AND id=${body.orderId} FOR SHARE NOWAIT`);
  const order = await tx.rentalOrder.findFirst({ where: { tenantId: body.tenantId, workspaceId: body.workspaceId, id: body.orderId },
    select: { contactPhone: true } });
  if (!order || !recipient || canonicalSmsRecipient(order.contactPhone ?? "") !== canonicalSmsRecipient(recipient)) return "contact_changed";
  await tx.$queryRaw(sql`SELECT id FROM rental_notification_templates WHERE "tenantId"=${body.tenantId}
    AND "workspaceId"=${body.workspaceId} AND id=${log.templateId} FOR SHARE NOWAIT`);
  const template = await tx.rentalNotificationTemplate.findFirst({ where: { tenantId: body.tenantId, workspaceId: body.workspaceId, id: log.templateId } });
  if (!template || dispatchNotificationTemplateHash(template) !== body.templateHash) return "template_changed";
  if (!services.primary) return "configuration_unavailable";
  const context = await services.primary.core.readBusinessContext(body.tenantId, tx);
  if (!context.settings.notifications.enabledEvents.includes(DISPATCH_INCIDENT_NOTIFICATION_EVENT)
    || !context.settings.notifications.editableChannels.includes("sms")) return "policy_changed";
  const channels = await tx.tenantIntegrationConfig.findMany({ where: { tenantId: body.tenantId,
    capability: "sms", enabled: true, isDefault: true }, take: 2,
    select: { id: true, provider: true, updatedAt: true, lastTestStatus: true, lastTestMode: true } });
  const channel = channels[0];
  if (channels.length !== 1 || !channel || channel.id !== body.channel.id || channel.provider !== body.channel.provider
    || channel.updatedAt.toISOString() !== body.channel.updatedAt || channel.lastTestStatus !== "passed" || channel.lastTestMode !== "live"
    || channel.provider !== "aliyun_sms" && channel.provider !== "tencent_sms" || !log.leaseUntil || !template.providerTemplateCode?.trim())
    return "channel_changed";
  if (!template.variableSchema || typeof template.variableSchema !== "object" || Array.isArray(template.variableSchema)) return "template_changed";
  return { providerTemplateCode: template.providerTemplateCode, variableKeys: Object.keys(template.variableSchema),
    channel: { id: channel.id, provider: channel.provider, updatedAt: channel.updatedAt, expiresAt: log.leaseUntil } };
}

export async function verifyDispatchNotificationDelivery(tx: DispatchTx, services: DispatchServices,
  log: DispatchNotificationLogRow, recipient?: string): Promise<string | NotificationDispatchTemplate> {
  try { return await verify(tx, services, log, recipient); }
  catch (error) {
    // 只有原域明确拒绝才停止本条通知，数据库锁竞争及读取失联保留原号待核。
    if (error instanceof ForbiddenException || error instanceof NotFoundException) return "approver_unavailable";
    throw error;
  }
}
