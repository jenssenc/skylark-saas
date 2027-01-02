/** 原异常与原通知的不可变来源。发送与回执核对共用关联，回执查询沿原渠道，不重新取得发送权。 */
import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { requestFingerprint } from "./postgres-idempotency";
import { dispatchNotificationSource, dispatchNotificationSend, DISPATCH_INCIDENT_NOTIFICATION_EVENT, DISPATCH_INCIDENT_NOTIFICATION_KEY,
  type DispatchNotificationReference } from "./transport-dispatch-notifications";

export type DispatchNotificationLogRow = Prisma.RentalNotificationLogGetPayload<object>;
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
export const dispatchNotificationBinding = dispatchNotificationSource.extend({ version: z.literal(1),
  tenantId: z.string().min(1), workspaceId: z.string().min(1), planRevision: z.number().int().positive(),
  orderId: z.string().min(1), notificationId: z.string().min(1), operationId: z.string().min(1),
  recipientScope: z.literal("order_contact"), recordedAt: z.string().datetime({ offset: true }), actorId: z.string().min(1),
  audience: z.enum(["operator", "staff"]), sourceHash: hash, routeDigest: hash, incidentDigest: hash, planDigest: hash,
  templateHash: hash, notificationHash: hash,
  channel: z.object({ id: z.string().min(1), provider: z.enum(["aliyun_sms", "tencent_sms"]),
    updatedAt: z.string().datetime({ offset: true }) }).strict() }).strict();
export type DispatchNotificationBinding = z.infer<typeof dispatchNotificationBinding>;
export const DISPATCH_NOTIFICATION_ACTION = "rental.transport.incident.notification";
export const dispatchNotificationOperationKey = (scope: { workspaceId: string; audience: "operator" | "staff" }, userId: string, operationId: string) =>
  requestFingerprint([scope.workspaceId, scope.audience, userId, operationId]);
type Row = { tenantId: string; workspaceId: string; routeId: string; routeRevision: number; planRevision: number;
  incidentRevision: number; stop: number; orderId: string; notificationId: string; body: unknown; digest: string };

export function dispatchNotificationHash(row: Pick<DispatchNotificationLogRow, "id" | "templateId" | "templateVersion" | "eventCode" | "channel" | "variables" | "renderedTitle" | "renderedBody" | "recipientFingerprint" | "recipientEncrypted">) {
  return requestFingerprint([row.id, row.templateId, row.templateVersion, row.eventCode, row.channel,
    row.variables, row.renderedTitle, row.renderedBody, row.recipientFingerprint, row.recipientEncrypted]);
}
/** 同一次实际受理的回执身份。查询状态和修订变化不改写身份，再次认领或派发则须重新核对。 */
export function dispatchNotificationReceiptHash(row: DispatchNotificationLogRow) {
  if (row.businessObjectType !== "order" || !row.businessObjectId || row.eventCode !== DISPATCH_INCIDENT_NOTIFICATION_EVENT
    || !row.idempotencyKey?.startsWith(DISPATCH_INCIDENT_NOTIFICATION_KEY) || row.channel !== "sms"
    || !row.recipientEncrypted || !row.recipientFingerprint || !row.sentAt || !Number.isFinite(row.sentAt.getTime())
    || !row.providerMessageId?.trim() || row.provider !== "aliyun_sms" && row.provider !== "tencent_sms"
    || !Number.isSafeInteger(row.attempts) || row.attempts < 1
    || row.lastAttemptAt && !Number.isFinite(row.lastAttemptAt.getTime())) return;
  return requestFingerprint([row.tenantId, row.workspaceId, row.businessObjectId, row.idempotencyKey,
    dispatchNotificationHash(row), row.provider, row.providerMessageId, row.sentAt.toISOString(),
    row.attempts, row.lastAttemptAt?.toISOString() ?? null]);
}
export function dispatchNotificationTemplateHash(row: Pick<Prisma.RentalNotificationTemplateGetPayload<object>, "id" | "version" | "eventCode" | "channel" | "title" | "body" | "variableSchema" | "providerTemplateCode" | "status">) {
  return requestFingerprint([row.id, row.version, row.eventCode, row.channel, row.title, row.body,
    row.variableSchema, row.providerTemplateCode, row.status]);
}
export function dispatchNotificationStableKey(source: { routeId: string; planRevision: number; incidentRevision: number; stop: number }) {
  return DISPATCH_INCIDENT_NOTIFICATION_KEY + requestFingerprint([source.routeId, source.planRevision, source.incidentRevision, source.stop]);
}
function decode(row: Row): DispatchNotificationBinding {
  const body = dispatchNotificationBinding.safeParse(row.body).data;
  if (!body || row.digest !== requestFingerprint(body) || body.tenantId !== row.tenantId || body.workspaceId !== row.workspaceId
    || body.routeId !== row.routeId || body.revision !== row.routeRevision || body.planRevision !== row.planRevision
    || body.incidentRevision !== row.incidentRevision || body.stop !== row.stop || body.orderId !== row.orderId
    || body.notificationId !== row.notificationId || body.incidentRevision < body.planRevision || body.revision < body.incidentRevision)
    throw new ServiceUnavailableException("原异常通知的关联依据待核，请沿原操作号查询");
  return body;
}
export async function findDispatchNotification(tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  scope: { tenantId: string; workspaceId: string }, query: { notificationId: string } | { routeId: string; planRevision: number; incidentRevision: number; stop: number }) {
  const condition = "notificationId" in query ? sql`"notificationId"=${query.notificationId}`
    : sql`"routeId"=${query.routeId} AND "planRevision"=${query.planRevision} AND "incidentRevision"=${query.incidentRevision} AND stop=${query.stop}`;
  const [ready] = await tx.$queryRaw<Array<{ present: boolean }>>(sql`SELECT to_regclass('rental_dispatch_notification_sources') IS NOT NULL AS present`);
  if (!ready?.present) throw new ServiceUnavailableException("运输异常通知的原来源关联尚未部署，保留原异常待办");
  const rows = await tx.$queryRaw<Row[]>(sql`SELECT * FROM rental_dispatch_notification_sources
    WHERE "tenantId"=${scope.tenantId} AND "workspaceId"=${scope.workspaceId} AND ${condition}`);
  if (rows.length > 1) throw new ServiceUnavailableException("原异常通知关系不唯一");
  return rows[0] ? decode(rows[0]) : undefined;
}
export function dispatchNotificationReference(body: DispatchNotificationBinding): DispatchNotificationReference {
  return { routeId: body.routeId, revision: body.revision, planRevision: body.planRevision, incidentRevision: body.incidentRevision,
    incidentOperationId: body.incidentOperationId, stop: body.stop, orderId: body.orderId, notificationId: body.notificationId,
    operationId: body.operationId, recipientScope: body.recipientScope, recordedAt: body.recordedAt };
}
export function assertDispatchNotificationLog(body: DispatchNotificationBinding, log: DispatchNotificationLogRow) {
  if (log.tenantId !== body.tenantId || log.workspaceId !== body.workspaceId || log.id !== body.notificationId
    || log.idempotencyKey !== dispatchNotificationStableKey(body) || log.eventCode !== DISPATCH_INCIDENT_NOTIFICATION_EVENT
    || log.businessObjectType !== "order" || log.businessObjectId !== body.orderId || log.channel !== "sms"
    || log.createdAt.toISOString() !== body.recordedAt || !log.recipientFingerprint || !log.recipientEncrypted
    || body.notificationHash !== dispatchNotificationHash(log)) throw new ServiceUnavailableException("原异常通知与原投递账不一致，禁止另号发送");
}

const confirmedOperation = z.object({ actorId: z.string(), audience: z.string(), request: dispatchNotificationSend,
  receipt: z.object({ status: z.literal("queued"), operationId: z.string(), observation: z.object({ reference: z.unknown() }) }) });
export async function assertDispatchNotificationOperation(tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  body: DispatchNotificationBinding, log: DispatchNotificationLogRow) {
  const [row] = await tx.$queryRaw<Array<{ requestHash: string; response: unknown }>>(sql`
    SELECT "requestHash",response FROM rental_order_idempotency_records
    WHERE "tenantId"=${body.tenantId} AND "workspaceId"=${body.workspaceId}
      AND action=${DISPATCH_NOTIFICATION_ACTION} AND "idempotencyKey"=${dispatchNotificationOperationKey(body, body.actorId, body.operationId)}
      AND status='succeeded' AND "orderId" IS NULL`);
  const stored = confirmedOperation.safeParse(row?.response).data, request = stored?.request;
  if (!row || !stored || !request || stored.actorId !== body.actorId || stored.audience !== body.audience
    || row.requestHash !== requestFingerprint(request) || request.operationId !== body.operationId
    || request.routeId !== body.routeId || request.revision !== body.revision || request.incidentRevision !== body.incidentRevision
    || request.incidentOperationId !== body.incidentOperationId || request.stop !== body.stop
    || request.templateId !== log.templateId || request.templateVersion !== log.templateVersion
    || requestFingerprint(request.variables) !== requestFingerprint(log.variables) || stored.receipt.operationId !== body.operationId
    || requestFingerprint(stored.receipt.observation.reference) !== requestFingerprint(dispatchNotificationReference(body)))
    throw new ServiceUnavailableException("原异常通知缺少同一次明确确认的原操作收据，只能沿原号核对");
}

/** 调用方先核原通知的当前对象读权；已派发后的模板、联系人或路线改版不抹掉旧回执。 */
export async function assertDispatchNotificationReceiptSource(tx: {
  $queryRaw: Prisma.TransactionClient["$queryRaw"];
  rentalNotificationLog: Pick<Prisma.TransactionClient["rentalNotificationLog"], "findFirst">;
}, observed: { tenantId: string; workspaceId: string; id: string; revision: number }) {
  const log = await tx.rentalNotificationLog.findFirst({ where: { tenantId: observed.tenantId,
    workspaceId: observed.workspaceId, id: observed.id, revision: observed.revision } });
  if (!log) throw new ConflictException("原通知已变化，请刷新原记录后核对");
  const body = await findDispatchNotification(tx, observed, { notificationId: observed.id });
  if (!body) throw new ServiceUnavailableException("本次异常的原通知关联待核，不能采用同单其他通知回执");
  assertDispatchNotificationLog(body, log);
  await assertDispatchNotificationOperation(tx, body, log);
  if (!dispatchNotificationReceiptHash(log) || log.provider !== body.channel.provider)
    throw new ServiceUnavailableException("本次异常缺少同一原渠道的实际受理依据，只能沿原通知号核对");
  const [source] = await tx.$queryRaw<Array<{ route: string; incident: string; plan: string }>>(sql`
    SELECT r.digest AS route,i.digest AS incident,p.digest AS plan FROM rental_dispatch_routes r
    JOIN rental_dispatch_routes i ON i."tenantId"=r."tenantId" AND i."workspaceId"=r."workspaceId" AND i."routeId"=r."routeId" AND i.revision=${body.incidentRevision}
    JOIN rental_dispatch_routes p ON p."tenantId"=r."tenantId" AND p."workspaceId"=r."workspaceId" AND p."routeId"=r."routeId" AND p.revision=${body.planRevision}
    JOIN rental_dispatch_stops s ON s."tenantId"=r."tenantId" AND s."workspaceId"=r."workspaceId" AND s."routeId"=r."routeId"
      AND s."planRevision"=${body.planRevision} AND s.stop=${body.stop} AND s."orderId"=${body.orderId}
    WHERE r."tenantId"=${body.tenantId} AND r."workspaceId"=${body.workspaceId} AND r."routeId"=${body.routeId} AND r.revision=${body.revision}`);
  if (!source || source.route !== body.routeDigest || source.incident !== body.incidentDigest || source.plan !== body.planDigest)
    throw new ServiceUnavailableException("本次异常的原运输依据不完整，通知回执待核");
  return body.channel;
}

/** 原配置写口对密钥和设置修订严格递增。查询前后均核同一原修订，变更中的结果保留待核。 */
export async function assertDispatchNotificationReceiptChannel(tx: {
  tenantIntegrationConfig?: Pick<Prisma.TransactionClient["tenantIntegrationConfig"], "findFirst">;
}, tenantId: string, channel: DispatchNotificationBinding["channel"]) {
  const original = await tx.tenantIntegrationConfig?.findFirst({ where: { tenantId, id: channel.id,
    capability: "sms", provider: channel.provider, enabled: true, updatedAt: new Date(channel.updatedAt) },
    select: { id: true } });
  if (!original) throw new ServiceUnavailableException("原短信渠道配置已变化或无法核对，保留原通知号及待核回执");
}

/** 终态落账前锁住原日志，查询之间的 pending/unknown 不丢弃同一次已受理的确定结果。 */
export async function lockDispatchNotificationReceipt(tx: {
  $queryRaw: Prisma.TransactionClient["$queryRaw"];
  rentalNotificationLog: Pick<Prisma.TransactionClient["rentalNotificationLog"], "findFirst">;
}, observed: { tenantId: string; workspaceId: string; id: string; revision: number; dispatchIncidentReceiptHash: string }) {
  const [log] = await tx.$queryRaw<DispatchNotificationLogRow[]>(sql`SELECT * FROM rental_notification_logs
    WHERE "tenantId"=${observed.tenantId} AND "workspaceId"=${observed.workspaceId} AND id=${observed.id}
      AND revision>=${observed.revision} FOR UPDATE`);
  if (!log || dispatchNotificationReceiptHash(log) !== observed.dispatchIncidentReceiptHash) return;
  await assertDispatchNotificationReceiptSource(tx, { tenantId: observed.tenantId, workspaceId: observed.workspaceId,
    id: observed.id, revision: log.revision });
  return log;
}
