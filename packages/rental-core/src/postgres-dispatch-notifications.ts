/** 原异常通知的不可变关联和受权回读。原通知账拥有正文、密文、尝试次数及投递回执。 */
import { BadRequestException, ConflictException, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { getRentalHumanRequestIdentity } from "./server-fact-context";
import { requestFingerprint } from "./postgres-idempotency";
import { canManageWorkspaceWideNotifications } from "./workbench";
import { readDispatchIncidentSource } from "./postgres-dispatch-incident-source";
import { DISPATCH_MANAGE } from "./transport-dispatch";
import { dispatchNotificationDelivery, dispatchNotificationSend, DISPATCH_INCIDENT_NOTIFICATION_EVENT,
  type DispatchNotificationLog, type DispatchNotificationObservation, type DispatchNotificationSend,
  type DispatchNotificationSource, type DispatchNotificationTemplate } from "./transport-dispatch-notifications";
import { assertDispatchNotificationLog, assertDispatchNotificationOperation, dispatchNotificationBinding, dispatchNotificationHash,
  dispatchNotificationReceiptHash, dispatchNotificationReference, dispatchNotificationStableKey, dispatchNotificationTemplateHash, findDispatchNotification,
  type DispatchNotificationBinding, type DispatchNotificationLogRow } from "./postgres-dispatch-notification-source";
export { assertDispatchNotificationLog, dispatchNotificationTemplateHash, findDispatchNotification } from "./postgres-dispatch-notification-source";
export type { DispatchNotificationBinding, DispatchNotificationLogRow } from "./postgres-dispatch-notification-source";
import type { DispatchActor, DispatchServices, DispatchTx } from "./transport-dispatch-access";

export function dispatchNotificationAuthority(actor: DispatchActor, sending = false) {
  if (!actor.allowed("system:integration:manage")) throw new ForbiddenException("查看或办理原通知需要外部接入管理权限");
  if (sending && (!actor.allowed(DISPATCH_MANAGE)
    || !canManageWorkspaceWideNotifications(getRentalHumanRequestIdentity()?.dataScope, actor.locations)))
    throw new ForbiddenException("异常通知须有原调度管理权及完整空间通知办理范围");
}
export async function observeDispatchNotification(tx: DispatchTx, actor: DispatchActor, body: DispatchNotificationBinding): Promise<DispatchNotificationObservation> {
  dispatchNotificationAuthority(actor);
  const source = await readDispatchIncidentSource(tx, actor, body);
  if (source.incident.operationId !== body.incidentOperationId || source.route.planRevision !== body.planRevision
    || source.selected.source.orderId !== body.orderId
    || body.sourceHash !== requestFingerprint([source.incident.command, source.selected.source, source.items]))
    throw new ConflictException("原异常通知的站点或份额依据已变化，请核对原件");
  const log = await tx.rentalNotificationLog.findFirst({ where: { tenantId: actor.tenantId, workspaceId: actor.workspaceId, id: body.notificationId } });
  if (!log) throw new ServiceUnavailableException("原异常通知记录不可用，结果待核");
  assertDispatchNotificationLog(body, log);
  await assertDispatchNotificationOperation(tx, body, log);
  return notificationObservation(body, log);
}

function notificationObservation(body: DispatchNotificationBinding, log: DispatchNotificationLogRow): DispatchNotificationObservation {
  if (!["queued", "sent", "delivery_pending", "delivered", "delivery_failed", "failed", "delivery_uncertain"].includes(log.status))
    throw new ServiceUnavailableException("本次异常的原通知状态待核");
  const original: DispatchNotificationLog = { id: log.id, eventCode: log.eventCode, channel: "sms",
    status: log.status as DispatchNotificationLog["status"], createdAt: log.createdAt.toISOString() };
  let delivery = dispatchNotificationDelivery(log.status);
  // 状态码不能补出原受理依据。与回执查询共用同一次发送凭据，缺项时仍保留原日志供核对。
  if ((delivery === "accepted" || delivery === "delivered" || log.status === "delivery_failed")
    && (!dispatchNotificationReceiptHash(log) || log.provider !== body.channel.provider)) delivery = "unverified";
  return { reference: dispatchNotificationReference(body), incidentDelivery: delivery, original, reasons: delivery === "unknown"
    ? ["本次异常通知尚未取得确定投递结果，只查原通知号，禁止换号重发"]
    : delivery === "failed" ? ["本次异常的原通知未送达或发送前复核未通过，请沿原通知号核对原因"]
      : delivery === "unverified" ? ["原通知缺少同一原渠道、受理号或受理时点的完整依据，本次异常投递状态待核，只查原通知号"] : [] };
}

function notificationTemplate(row: Prisma.RentalNotificationTemplateGetPayload<object>) {
  const schema = z.record(z.object({ label: z.string(), required: z.boolean() }).passthrough()).safeParse(row.variableSchema).data;
  if (!schema || !dispatchNotificationSend.shape.templateId.safeParse(row.id).success
    || dispatchNotificationSend.shape.templateVersion.safeParse(row.version).data !== row.version || !row.name.trim()
    || row.status !== "enabled" || row.eventCode !== DISPATCH_INCIDENT_NOTIFICATION_EVENT || row.channel !== "sms"
    || !row.providerTemplateCode || !/^[A-Za-z0-9_.-]{1,191}$/u.test(row.providerTemplateCode.trim())
    || !Number.isFinite(row.updatedAt.getTime())
    || Object.values(schema).filter(field => field.required).length > 30
    || [...row.title.matchAll(/\{\{(\w+)\}\}/gu), ...row.body.matchAll(/\{\{(\w+)\}\}/gu)]
      .some(match => !Object.hasOwn(schema, match[1]))) return;
  const preview: DispatchNotificationTemplate = { templateId: row.id, templateVersion: row.version,
    name: row.name, title: row.title, body: row.body,
    variables: Object.entries(schema).map(([name, field]) => ({ name, label: field.label, required: field.required })) };
  return { template: { ...row, channel: "sms" as const, status: "enabled" as const,
    providerTemplateCode: row.providerTemplateCode }, schema, preview };
}

/** 与正式入队共用当前原件、联系依据、启用政策及已实测渠道。查询仅观察，入队时另持原单与模板锁。 */
export async function prepareDispatchNotification(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  input: DispatchNotificationSource, selection?: Pick<DispatchNotificationSend, "templateId" | "templateVersion">) {
  dispatchNotificationAuthority(actor, true);
  const primary = services.primary;
  if (!primary) throw new ServiceUnavailableException("原通知办理参加者尚未装配");
  if (typeof primary.business.assertDispatchIncidentNotificationReady !== "function")
    throw new ServiceUnavailableException("原通知发送准备与实际运行出口的核对接点尚未装配");
  if (!services.foundation.businessFacts.supportsDispatchIncidentNotifications())
    throw new ServiceUnavailableException("运输异常通知尚未装配原发送前复核，保留原异常待办");
  const current = await readDispatchIncidentSource(tx, actor, { ...input, revision: undefined });
  if (current.route.revision !== input.revision || current.incident.operationId !== input.incidentOperationId)
    throw new ConflictException("路线或原异常已变化，请重新核对并确认");
  const { route, incident, selected } = current;
  if (await findDispatchNotification(tx, actor, { routeId: route.routeId, planRevision: route.planRevision,
    incidentRevision: incident.revision, stop: input.stop })) throw new ConflictException("本次异常该站已有原通知，请查询原号，禁止另号发送");
  const stableKey = dispatchNotificationStableKey({ ...input, planRevision: route.planRevision });
  if (await tx.rentalNotificationLog.findFirst({ where: { tenantId: actor.tenantId, workspaceId: actor.workspaceId,
    idempotencyKey: stableKey }, select: { id: true } }))
    throw new ConflictException("本次异常已有原通知记录但关联待核，请查询原号，不能另号发送");
  if (selection) await tx.$queryRaw(sql`SELECT id FROM rental_orders WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId}
    AND id=${selected.source.orderId} FOR SHARE`);
  const order = await tx.rentalOrder.findFirst({ where: { tenantId: actor.tenantId, workspaceId: actor.workspaceId,
    id: selected.source.orderId, AND: [actor.orderWhere] }, select: { contactPhone: true } });
  if (!order?.contactPhone) throw new ConflictException("原订单缺少可核通知联系方式，保留原异常待办");
  const context = await primary.core.readBusinessContext(actor.tenantId, tx);
  if (!context.settings.notifications.enabledEvents.includes(DISPATCH_INCIDENT_NOTIFICATION_EVENT)
    || !context.settings.notifications.editableChannels.includes("sms")) throw new ConflictException("本空间尚未启用运输异常短信通知");
  primary.business.assertDispatchIncidentNotificationReady(actor.tenantId, context, order.contactPhone);
  const channels = await tx.tenantIntegrationConfig.findMany({ where: { tenantId: actor.tenantId,
    capability: "sms", enabled: true, isDefault: true }, take: 2,
    select: { id: true, provider: true, updatedAt: true, lastTestStatus: true, lastTestMode: true } });
  const channel = channels[0];
  if (channels.length !== 1 || !channel || channel.lastTestStatus !== "passed" || channel.lastTestMode !== "live"
    || !Number.isFinite(channel.updatedAt.getTime()) || channel.provider !== "aliyun_sms" && channel.provider !== "tencent_sms")
    throw new ConflictException("运输异常通知缺少可核的正式短信配置，保留原异常待办");
  if (selection) await tx.$queryRaw(sql`SELECT id FROM rental_notification_templates WHERE "tenantId"=${actor.tenantId}
    AND "workspaceId"=${actor.workspaceId} AND id=${selection.templateId} FOR SHARE`);
  const rows = await tx.rentalNotificationTemplate.findMany({ where: { tenantId: actor.tenantId, workspaceId: actor.workspaceId,
    eventCode: DISPATCH_INCIDENT_NOTIFICATION_EVENT, channel: "sms", status: "enabled",
    ...(selection && { id: selection.templateId, version: selection.templateVersion }) }, orderBy: [{ name: "asc" }, { id: "asc" }] });
  const templates = rows.flatMap(row => {
    const value = notificationTemplate(row);
    return value ? [value] : [];
  });
  if (!templates.length) throw new ConflictException(rows.length
    ? "原运输异常短信模板缺少完整正文变量、版本或正式渠道模板依据，须先核对原模板"
    : "本空间没有已启用且版本可核的运输异常短信模板");
  return { current, primary, recipient: order.contactPhone, context, channel, templates };
}

/** 明确确认后在原业务事务入队，当前方法不调用供应商。缺真实出口时整笔回滚。 */
export async function queueDispatchNotification(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  input: DispatchNotificationSend): Promise<DispatchNotificationObservation> {
  const { current, primary, recipient, context, channel, templates } = await prepareDispatchNotification(tx, actor, services, input, input);
  const { route, incident, selected, items } = current;
  const { template, schema } = templates[0];
  if (Object.keys(input.variables).some(code => !Object.hasOwn(schema, code))
    || Object.entries(schema).some(([code, field]) => field.required && !input.variables[code]))
    throw new BadRequestException("请按原运输异常模板填写已登记的必需变量");
  const log = await primary.business.sendNotification(actor.tenantId, context,
    { templateId: input.templateId, recipient, variables: input.variables }, tx,
    { businessObjectType: "order", businessObjectId: selected.source.orderId,
      idempotencyKey: dispatchNotificationStableKey({ ...input, planRevision: route.planRevision }),
      dispatchIncidentTemplate: { ...template, channel: "sms", status: "enabled", providerTemplateCode: template.providerTemplateCode,
        variableSchema: schema, updatedAt: template.updatedAt.toISOString() } });
  if (!log || log.status !== "queued") throw new ServiceUnavailableException("当前无可核真实通知出口，本次没有登记发送成功");
  const saved = await tx.rentalNotificationLog.findFirst({ where: { tenantId: actor.tenantId, workspaceId: actor.workspaceId, id: log.id } });
  const render = (text: string) => text.replace(/\{\{(\w+)\}\}/gu, (_all, key: string) => input.variables[key] ?? "");
  if (!saved || saved.templateVersion !== template.version || saved.templateId !== template.id || saved.attempts !== 0
    || saved.status !== "queued" || requestFingerprint(saved.variables) !== requestFingerprint(input.variables)
    || saved.renderedTitle !== render(template.title) || saved.renderedBody !== render(template.body))
    throw new ConflictException("原通知模板或入队依据已变化，请核对原号");
  const [digests] = await tx.$queryRaw<Array<{ route: string; incident: string; plan: string }>>(sql`
    SELECT r.digest AS route,i.digest AS incident,p.digest AS plan FROM rental_dispatch_routes r
    JOIN rental_dispatch_routes i ON i."tenantId"=r."tenantId" AND i."workspaceId"=r."workspaceId" AND i."routeId"=r."routeId" AND i.revision=${incident.revision}
    JOIN rental_dispatch_routes p ON p."tenantId"=r."tenantId" AND p."workspaceId"=r."workspaceId" AND p."routeId"=r."routeId" AND p.revision=r."planRevision"
    WHERE r."tenantId"=${actor.tenantId} AND r."workspaceId"=${actor.workspaceId} AND r."routeId"=${route.routeId} AND r.revision=${route.revision}`);
  if (!digests) throw new ConflictException("原异常或派单依据不可用");
  const body = dispatchNotificationBinding.parse({ version: 1, tenantId: actor.tenantId, workspaceId: actor.workspaceId,
    routeId: route.routeId, revision: route.revision, planRevision: route.planRevision, incidentRevision: incident.revision,
    incidentOperationId: incident.operationId, stop: input.stop, orderId: selected.source.orderId, notificationId: saved.id,
    operationId: input.operationId, recipientScope: "order_contact", recordedAt: saved.createdAt.toISOString(), actorId: actor.userId,
    audience: actor.audience, sourceHash: requestFingerprint([incident.command, selected.source, items]),
    routeDigest: digests.route, incidentDigest: digests.incident, planDigest: digests.plan,
    templateHash: dispatchNotificationTemplateHash(template), notificationHash: dispatchNotificationHash(saved),
    channel: { id: channel.id, provider: channel.provider, updatedAt: channel.updatedAt.toISOString() } });
  assertDispatchNotificationLog(body, saved);
  await tx.$executeRaw(sql`INSERT INTO rental_dispatch_notification_sources
    ("tenantId","workspaceId","routeId","routeRevision","planRevision","incidentRevision",stop,"orderId","notificationId",body,digest)
    VALUES (${actor.tenantId},${actor.workspaceId},${route.routeId},${route.revision},${route.planRevision},${incident.revision},${input.stop},
      ${body.orderId},${saved.id},${JSON.stringify(body)}::jsonb,${requestFingerprint(body)})`);
  // 原成功收据由调用方随后在同一事务写入。首次观察采用本次已核原件，持久回读另核明确确认收据。
  return notificationObservation(body, saved);
}
