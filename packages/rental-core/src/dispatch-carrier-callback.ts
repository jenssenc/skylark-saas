/** 已验签承运回执只留存同一原单的运输观察。事件各按原号留据，乱序不覆盖前序，交付及实收沿原订单办理。 */
import { BadRequestException, ConflictException, HttpException, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { getRequestIdentity } from "@rental-os/platform-server/request-identity";
import type { z } from "zod";
import { RENTAL_INDUSTRY_FEATURES } from "./industry-entitlements";
import { assertRentalBusinessOperationAccessAfterLock, assertRentalBusinessOrderAccessAfterLock,
  hasRentalBusinessTenantFence, lockRentalBusinessTenant } from "./postgres-business-fence";
import { requestFingerprint } from "./postgres-idempotency";
import { dispatchClock } from "./postgres-dispatch-storage";
import { readDispatchCarrierEvidence, verifyDispatchOriginAccess } from "./postgres-dispatch-source";
import { CARRIER_OBSERVATION_ACTION, carrierObservationKey, dispatchCarrierReceipt, verifiedCarrierReceipt,
  verifiedDispatchCarrierCallback } from "./postgres-dispatch-carrier-receipts";
import { dispatchCarrierBinding, dispatchCarrierMilestones, dispatchExternalAvailability, dispatchProviderRead,
  DispatchProviderTimeout } from "./postgres-dispatch-external";
import type { DispatchActor, DispatchServices, DispatchTx } from "./transport-dispatch-access";
import type { DispatchCarrierAdapter, DispatchCarrierCallbackAuthority, DispatchCarrierCallbackRequest,
  DispatchVerifiedCarrierCallback } from "./transport-dispatch-adapters";
import { dispatchExternalProvider, type DispatchCarrierCallbackReceipt,
  type DispatchCarrierCallbackLookup, type DispatchCarrierCallbackResult } from "./transport-dispatch-external";

export { verifiedDispatchCarrierCallback };
const receiptFields = { orderId: true, idempotencyKey: true, requestHash: true, status: true, response: true } as const;
const unavailable = () => new ServiceUnavailableException("承运回调的原适配、验签或原对象事务参加者尚不可用");

export function dispatchCarrierCallbackRequest(input: DispatchCarrierCallbackRequest): DispatchCarrierCallbackRequest {
  if (!input || !dispatchExternalProvider.safeParse(input.provider).success
    || !verifiedDispatchCarrierCallback.shape.integrationId.safeParse(input.integrationId).success
    || !(input.rawBody instanceof Uint8Array) || !input.rawBody.byteLength || input.rawBody.byteLength > 262144
    || !input.headers || typeof input.headers !== "object" || Array.isArray(input.headers))
    throw new BadRequestException("承运回调缺少有界原始字节、供应方或原集成标识");
  const headers: Record<string, string | readonly string[] | undefined> = Object.create(null);
  const entries = Object.entries(input.headers);
  let size = 0;
  if (entries.length > 64) throw new BadRequestException("承运回调请求头超出可核范围");
  for (const [name, value] of entries) {
    const values = value === undefined ? [] : typeof value === "string" ? [value] : value;
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/u.test(name) || !Array.isArray(values)
      || values.length > 16 || values.some(part => typeof part !== "string" || part.length > 8192))
      throw new BadRequestException("承运回调请求头缺少可核原值");
    size += name.length + values.reduce((sum, part) => sum + part.length, 0);
    if (size > 32768) throw new BadRequestException("承运回调请求头超出可核范围");
    headers[name] = typeof value === "string" || value === undefined ? value : [...value];
  }
  return { provider: input.provider, integrationId: input.integrationId, rawBody: new Uint8Array(input.rawBody), headers };
}

type CallbackAdapter = Pick<DispatchCarrierAdapter, "availability" | "original" | "verifyCallback">;
type CallbackServices = Pick<DispatchServices, "entitlement"> & {
  external?: { carrier?: CallbackAdapter; callbackAuthority?: DispatchCarrierCallbackAuthority };
};

/** 原回调与独立事务参加者复用同一原单映射，不能用签名中的地点替代订单原方向。 */
export async function readDispatchCarrierCallbackOrder(tx: DispatchTx, subject: Readonly<DispatchVerifiedCarrierCallback>) {
  const { tenantId, workspaceId, orderId, locationId, direction } = subject;
  const orders = await tx.$queryRaw<{ id: string; fulfillmentLocationId: string; returnLocationId: string | null;
    actualRentalStartAt: Date | null }[]>(sql`
    SELECT id,"fulfillmentLocationId","returnLocationId","actualRentalStartAt" FROM rental_orders
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${orderId} AND "fulfillmentMode"='carrier_shipping' FOR UPDATE`);
  const order = orders.length === 1 ? orders[0] : undefined;
  if (!order || order.id !== orderId || locationId !== (direction === "outbound" ? order.fulfillmentLocationId
    : order.returnLocationId ?? order.fulfillmentLocationId)) throw new UnauthorizedException("承运回调未命中原经营空间、地点及寄送订单");
  return order;
}

export async function readDispatchCarrierCallbackBinding(tx: DispatchTx, adapter: Pick<CallbackAdapter, "original">,
  subject: Readonly<DispatchVerifiedCarrierCallback>) {
  const { tenantId, workspaceId, locationId, orderId, direction, provider, integrationId } = subject;
  const raw = await adapter.original(tx, { tenantId, workspaceId, locationId }, { orderId, direction });
  const binding = dispatchCarrierBinding.safeParse(raw).data;
  if (!binding || binding.tenantId !== tenantId || binding.workspaceId !== workspaceId || binding.locationId !== locationId
    || binding.orderId !== orderId || binding.direction !== direction || binding.provider !== provider
    || binding.integrationId !== integrationId || binding.id !== subject.bindingId || binding.externalOrderId !== subject.externalOrderId)
    throw new UnauthorizedException("承运回执与原申请、外部单或商户绑定不符");
  return binding;
}

export async function assertDispatchCarrierCallbackConfiguration(tx: DispatchTx, adapter: Pick<CallbackAdapter, "availability">,
  subject: Readonly<DispatchVerifiedCarrierCallback>, binding: z.infer<typeof dispatchCarrierBinding>) {
  const available = dispatchExternalAvailability(await adapter.availability(tx, subject, structuredClone(binding)));
  if (available.status !== "available" || available.provider !== subject.provider) throw unavailable();
}

export async function receiveDispatchCarrierCallback(services: CallbackServices,
  input: DispatchCarrierCallbackRequest): Promise<DispatchCarrierCallbackReceipt> {
  const adapter = services.external?.carrier, authority = services.external?.callbackAuthority;
  if (!adapter || typeof adapter.verifyCallback !== "function" || typeof adapter.original !== "function"
    || typeof adapter.availability !== "function" || typeof authority?.withOriginal !== "function") throw unavailable();
  const request = dispatchCarrierCallbackRequest(input);
  const requestedProvider = request.provider, requestedIntegrationId = request.integrationId;
  let value: unknown;
  try { value = await dispatchProviderRead(signal => adapter.verifyCallback(request, signal)); }
  catch (error) {
    if (error instanceof HttpException && [401, 403].includes(error.getStatus()))
      throw new HttpException("承运回执未通过原签名或账户核验", error.getStatus());
    if (error instanceof DispatchProviderTimeout) throw new ServiceUnavailableException("原承运回调验签超时，请保留原事件号核对");
    throw unavailable();
  }
  const parsed = verifiedDispatchCarrierCallback.safeParse(value).data;
  if (!parsed || parsed.provider !== requestedProvider || parsed.integrationId !== requestedIntegrationId)
    throw new UnauthorizedException("承运回执的签名渠道、原商户或映射不符");
  const subject = Object.freeze({ ...parsed, event: Object.freeze({ ...parsed.event }) });
  let entered = false;
  let consumed: DispatchCarrierCallbackReceipt | undefined;
  const returned = await authority.withOriginal(subject, async (tx, revalidate) => {
    const identity = getRequestIdentity();
    if (entered || !hasRentalBusinessTenantFence() || !tx || "$transaction" in tx || typeof revalidate !== "function"
      || identity?.userId || identity?.tenantId || identity?.workspaceId || identity?.audience || identity?.accessSession || identity?.isSaasAdmin)
      throw new UnauthorizedException("承运回调缺少精确原对象的独立事务范围");
    entered = true;
    await revalidate();
    const { tenantId, workspaceId, orderId, direction, provider, event } = subject;
    await lockRentalBusinessTenant(tx, tenantId);
    const order = await readDispatchCarrierCallbackOrder(tx, subject);
    await assertRentalBusinessOrderAccessAfterLock(tx, tenantId, workspaceId, orderId);
    await assertRentalBusinessOperationAccessAfterLock(tx, tenantId, workspaceId, orderId);
    await services.entitlement(tx, subject, RENTAL_INDUSTRY_FEATURES.dispatch);
    const binding = await readDispatchCarrierCallbackBinding(tx, adapter, subject);
    await assertDispatchCarrierCallbackConfiguration(tx, adapter, subject, binding);
    const receivedAt = await dispatchClock(tx);
    const originalEvents = await tx.rentalCarrierShipmentEvent.findMany({ where: { tenantId, workspaceId, orderId },
      orderBy: [{ occurredAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      select: { id: true, orderId: true, type: true, occurredAt: true, trackingNumber: true, carrierName: true, evidenceFileAssetIds: true } });
    const { confirmed } = await readDispatchCarrierEvidence(tx, subject, orderId, originalEvents, order.actualRentalStartAt, Date.parse(receivedAt));
    // 仅有申请时可查询原单。回调须另核同向实物交接，包括已发生的同包裹签收或仓收。
    const { startType, endType } = dispatchCarrierMilestones(direction);
    const original = confirmed.find(row => row.type === startType);
    if (!original || original.carrierName !== binding.carrierName || original.trackingNumber !== binding.trackingNumber
      || originalEvents.some(row => row.type === endType && !confirmed.some(item => item.id === row.id))) throw unavailable();
    if (Date.parse(event.occurredAt) > Date.parse(receivedAt) || Date.parse(event.occurredAt) < Date.parse(binding.requestedAt))
      throw new ConflictException("承运事件时点不属于该原申请的已发生区间");
    const source = { ...subject, originalOperationId: binding.originalOperationId };
    const key = carrierObservationKey(source), requestHash = requestFingerprint(source);
    const where = { tenantId, workspaceId, action: CARRIER_OBSERVATION_ACTION, idempotencyKey: key };
    const prior = await tx.rentalOrderIdempotencyRecord.findFirst({ where, select: receiptFields });
    // 新事件和重复事件都从实际入账行返回收据。重投不能刷新首次接收时点。
    const saved = prior ?? await tx.rentalOrderIdempotencyRecord.create({ select: receiptFields, data: {
      ...where, orderId, requestHash, response: { source, receipt: { status: "recorded", receiptId: key, provider,
        eventId: event.eventId, orderId, direction, receivedAt, review: "original_order" } }
    } });
    const record = verifiedCarrierReceipt(saved, subject, Date.parse(receivedAt));
    if (!record || saved.idempotencyKey !== key || saved.requestHash !== requestHash)
      throw new ConflictException("同一承运原事件号的内容或收据不符，请核对原件");
    await services.entitlement(tx, subject, RENTAL_INDUSTRY_FEATURES.dispatch);
    await revalidate();
    consumed = structuredClone(record.receipt);
    return record.receipt;
  });
  const returnedReceipt = dispatchCarrierReceipt.safeParse(returned).data;
  if (!entered || !consumed || !returnedReceipt || requestFingerprint(returnedReceipt) !== requestFingerprint(consumed)) throw unavailable();
  return consumed;
}

/** 按原收据或供应方事件号核持久原件，缺响应仍可恢复。歧义保留待核，读取独立于供应方当前可用性。 */
export async function readDispatchCarrierCallback(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  input: DispatchCarrierCallbackLookup): Promise<DispatchCarrierCallbackResult> {
  await verifyDispatchOriginAccess(tx, actor, services, { kind: "carrier", orderId: input.orderId });
  const key = "receiptId" in input ? { idempotencyKey: input.receiptId } : { AND: [
    { response: { path: ["source", "provider"], equals: input.provider } },
    { response: { path: ["source", "direction"], equals: input.direction } },
    { response: { path: ["source", "event", "eventId"], equals: input.eventId } }
  ] };
  const order = { tenantId: actor.tenantId, workspaceId: actor.workspaceId, orderId: input.orderId };
  const rows = await tx.rentalOrderIdempotencyRecord.findMany({ where: { ...order, action: CARRIER_OBSERVATION_ACTION, ...key },
    select: receiptFields, take: 2 });
  if (!rows.length) return { status: "unknown", ...input };
  if (rows.length !== 1) throw new ServiceUnavailableException("该原单的承运事件映射不唯一，请核对原回执号");
  const stored = verifiedCarrierReceipt(rows[0], order, Date.parse(await dispatchClock(tx)));
  if (!stored || ("receiptId" in input ? stored.receipt.receiptId !== input.receiptId : stored.source.provider !== input.provider
    || stored.source.direction !== input.direction || stored.source.event.eventId !== input.eventId))
    throw new ServiceUnavailableException("原承运回执的来源或收据不完整，请核对原事件号");
  // 当前原单两端已核权，历史回执还须覆盖验签入账时该方向的原地点。
  actor.site(stored.source.locationId);
  return { ...stored.receipt, event: stored.source.event };
}
