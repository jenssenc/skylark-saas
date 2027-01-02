/** 运输成本原件与追加审批修订。凭证唯一性和份额在同一事务核对，撤销不释放原库存或历史来源键。 */
import { ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { empty, sqltag as sql } from "@prisma/client/runtime/library";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { requestFingerprint } from "./postgres-idempotency";
import { readDispatchCostBasis, readDispatchRouteCostBases } from "./postgres-dispatch-cost-basis";
import { dispatchCostShares } from "./postgres-dispatch-cost-shares";
import { claimActualCostSources } from "./postgres-actual-cost-source";
import { ACQUISITION_COST_VIEW } from "./acquisition-cost-basis";
import { COST_CONFIRM } from "./receipt-costs";
import { dispatchCostRecord, dispatchCostPermission, DISPATCH_COST_ACTIONS, nextDispatchCostStatus,
  type DispatchCostBasis,
  type DispatchCostCommand, type DispatchCostRecord, type DispatchCostEvent, type DispatchCostList,
  type DispatchCostPage, type DispatchCostView } from "./transport-dispatch-costs";
import type { DispatchActor, DispatchServices, DispatchTx } from "./transport-dispatch-access";

export const dispatchCostInvalid = () => new ServiceUnavailableException("运输成本原件或修订依据不完整");
export function dispatchCostAuthority(actor: DispatchActor, command?: DispatchCostCommand) {
  if (!actor.allowed(ACQUISITION_COST_VIEW) || command && (!actor.allowed(dispatchCostPermission(command.action))
    || dispatchCostPermission(command.action) === COST_CONFIRM && actor.audience !== "operator"))
    throw new ForbiddenException("缺少当前运输成本查看或审批权限");
  actor.current();
}
const eventSchema = z.object({ action: z.enum(DISPATCH_COST_ACTIONS), operationId: z.string().min(1).max(128),
  reason: z.string().min(1).max(500), before: dispatchCostRecord.nullable(), after: dispatchCostRecord }).strict();
export type DispatchCostRow = { tenantId: string; workspaceId: string; id: string; revision: number;
  status: string; locationId: string; body: unknown; digest: string };
export function decodeDispatchCost(row: DispatchCostRow): DispatchCostRecord {
  let body: unknown;
  try { body = typeof row.body === "string" ? JSON.parse(row.body) : row.body; } catch { throw dispatchCostInvalid(); }
  const value = dispatchCostRecord.safeParse(body).data;
  if (!value || value.tenantId !== row.tenantId || value.workspaceId !== row.workspaceId || value.id !== row.id
    || value.revision !== row.revision || value.status !== row.status || value.source.locationId !== row.locationId
    || requestFingerprint([row.tenantId, row.workspaceId, value]) !== row.digest) throw dispatchCostInvalid();
  return value;
}
export function decodeDispatchCostEvent(scope: { tenantId: string; workspaceId: string },
  row: { id: string; revision: number; body: unknown; digest: string; recordedAt: Date }): DispatchCostEvent {
  let body: unknown;
  try { body = typeof row.body === "string" ? JSON.parse(row.body) : row.body; } catch { throw dispatchCostInvalid(); }
  const value = eventSchema.safeParse(body).data;
  if (!value || value.after.tenantId !== scope.tenantId || value.after.workspaceId !== scope.workspaceId
    || value.after.id !== row.id || value.after.revision !== row.revision || Date.parse(value.after.recordedAt) !== row.recordedAt.getTime()
    || nextDispatchCostStatus(value.action, value.before?.status) !== value.after.status
    || (row.revision === 1 ? value.before !== null : !value.before || value.before.revision !== row.revision - 1
      || value.before.id !== row.id || value.before.tenantId !== scope.tenantId || value.before.workspaceId !== scope.workspaceId
      || value.before.createdBy !== value.after.createdBy || Date.parse(value.before.recordedAt) > Date.parse(value.after.recordedAt)
      || !isDeepStrictEqual(value.before.source, value.after.source))
    || requestFingerprint([scope.tenantId, scope.workspaceId, value]) !== row.digest) throw dispatchCostInvalid();
  return value;
}
export function dispatchCostRecordAccess(actor: DispatchActor, record: DispatchCostRecord) {
  dispatchCostAuthority(actor);
  if (record.tenantId !== actor.tenantId || record.workspaceId !== actor.workspaceId
    || actor.own && record.createdBy !== actor.userId) throw new NotFoundException("当前范围未找到运输成本");
  record.source.locationIds.forEach(actor.site);
  record.shares.forEach(row => actor.site(row.locationId));
}
export async function readDispatchCost(tx: DispatchTx, actor: DispatchActor, id: string, lock = false) {
  const [row] = await tx.$queryRaw<DispatchCostRow[]>(sql`SELECT * FROM rental_dispatch_costs
    WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND id=${id} ${lock ? sql`FOR UPDATE` : empty}`);
  if (!row) return null;
  const result = decodeDispatchCost(row);
  dispatchCostRecordAccess(actor, result);
  return result;
}
function observation() {
  return { sources: new Map<string, DispatchCostBasis>(), assets: new Set<string>(), lots: new Set<string>() };
}
export function verifyDispatchCostAccess(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  record: DispatchCostRecord, observed = observation()) {
  return verifyDispatchCosts(tx, actor, services, [record], observed);
}

/** 一页或一条修订链共用本次事务内的原件。先逐笔核成本与地点权限，再按原路线、资产和批次取证。 */
async function verifyDispatchCosts(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  records: DispatchCostRecord[], observed = observation()) {
  if (!records.length) return;
  const routes = new Map<string, Extract<DispatchCostBasis["task"], { kind: "route" }>>();
  const costs = records.map(record => {
    dispatchCostRecordAccess(actor, record);
    const { task, hash } = record.source, key = requestFingerprint([task, hash]);
    if (task.kind === "route" && !observed.sources.has(key)) routes.set(key, task);
    return { key, record };
  });
  if (routes.size) {
    const keys = [...routes.keys()];
    const bases = await readDispatchRouteCostBases(tx, actor, [...routes.values()]);
    for (const [index, basis] of bases.entries()) observed.sources.set(keys[index], basis);
  }
  const assets = new Set<string>(), lots = new Set<string>();
  for (const { key, record } of costs) {
    let source = observed.sources.get(key);
    if (!source) {
      source = await readDispatchCostBasis(tx, actor, services, record.source.task, record.source.hash);
      observed.sources.set(key, source);
    }
    if (!isDeepStrictEqual(source, record.source)) throw new ConflictException("运输成本引用的原执行依据已变化，请核对原件");
    for (const share of record.shares) {
      if (share.kind === "asset" && !observed.assets.has(share.id)) assets.add(share.id);
      if (share.kind === "lot" && !observed.lots.has(share.id)) lots.add(share.id);
    }
  }
  const subjects = services.foundation.coreFacts.preventiveSources(tx, actor.tenantId, actor.workspaceId);
  if (assets.size) {
    if (!actor.allowed("rental-core:asset:view") && !actor.allowed("rental-core:asset:manage")) throw new ForbiddenException("缺少原运输资产访问权");
    const assetIds = [...assets], visible = await subjects.assetWhere();
    for (let index = 0; index < assetIds.length; index += 500) {
      const ids = assetIds.slice(index, index + 500);
      const count = await tx.rentalAsset.count({ where: { tenantId: actor.tenantId, workspaceId: actor.workspaceId,
        id: { in: ids }, AND: [visible] } });
      if (count !== ids.length) throw new NotFoundException("原运输资产已超出当前范围");
    }
  }
  const lotIds = [...lots];
  for (let index = 0; index < lotIds.length; index += 100) {
    const ids = lotIds.slice(index, index + 100), found = await subjects.lots(ids);
    if (found.length !== ids.length) throw new NotFoundException("原运输经营批次范围不完整");
  }
  actor.current();
  assets.forEach(id => observed.assets.add(id));
  lots.forEach(id => observed.lots.add(id));
}
export async function dispatchCostView(tx: DispatchTx, actor: DispatchActor, services: DispatchServices, id: string): Promise<DispatchCostView> {
  const record = await readDispatchCost(tx, actor, id);
  if (!record) throw new NotFoundException("当前范围未找到运输成本");
  const rows = await tx.$queryRaw<Array<{ id: string; revision: number; recordedAt: Date; body: unknown; digest: string }>>(sql`
    SELECT id,revision,"recordedAt",body,digest FROM rental_dispatch_cost_events
    WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND id=${id} ORDER BY revision DESC LIMIT 51`);
  const history = rows.slice(0, 50).map(row => decodeDispatchCostEvent(actor, row));
  if (!history.length || !isDeepStrictEqual(history[0].after, record)) throw dispatchCostInvalid();
  const versions = [record];
  for (const [index, event] of history.entries()) {
    if (history[index + 1] && !isDeepStrictEqual(event.before, history[index + 1].after)) throw dispatchCostInvalid();
    if (event.before) versions.push(event.before);
  }
  await verifyDispatchCosts(tx, actor, services, versions);
  return { record, history, historyTruncated: rows.length > 50 };
}
export async function dispatchCostPage(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  input: DispatchCostList): Promise<DispatchCostPage> {
  dispatchCostAuthority(actor); actor.site(input.locationId);
  const rows = await tx.$queryRaw<DispatchCostRow[]>(sql`SELECT * FROM rental_dispatch_costs
    WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND "locationId"=${input.locationId}
      ${input.after ? sql`AND id>${input.after}` : empty}
      ${actor.own ? sql`AND body->>'createdBy'=${actor.userId}` : empty}
      ${input.task ? input.task.kind === "carrier"
        ? sql`AND body#>'{source,task}' @> ${JSON.stringify({ kind: "carrier", orderId: input.task.orderId, eventId: input.task.eventId })}::jsonb`
        : sql`AND body#>'{source,task}'=${JSON.stringify(input.task)}::jsonb` : empty}
    ORDER BY id LIMIT 51`);
  const records = rows.slice(0, 50).map(decodeDispatchCost);
  await verifyDispatchCosts(tx, actor, services, records);
  return { rows: records, nextAfter: rows.length > 50 ? records.at(-1)!.id : null };
}
export async function commandDispatchCost(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  input: DispatchCostCommand, recordedAt: string): Promise<DispatchCostRecord> {
  dispatchCostAuthority(actor, input);
  const [workspace] = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM business_workspaces
    WHERE "tenantId"=${actor.tenantId} AND id=${actor.workspaceId} FOR UPDATE`);
  if (!workspace) throw new ForbiddenException("运输成本经营空间已变化");
  const before = await readDispatchCost(tx, actor, input.id, true);
  if ((before?.revision ?? 0) !== input.expectedRevision) throw new ConflictException("运输成本修订已变化");
  const status = nextDispatchCostStatus(input.action, before?.status);
  if (!status) throw new ConflictException("当前运输成本状态不支持该动作");
  const source = await readDispatchCostBasis(tx, actor, services, input.task, before?.source.hash);
  if (source.hash !== input.basisHash || before && !isDeepStrictEqual(before.source, source))
    throw new ConflictException("原运输任务、实际装载或交接依据已变化");
  const fields = "fields" in input ? input.fields : before?.fields;
  if (!fields) throw dispatchCostInvalid();
  if (Date.parse(fields.classification.serviceFrom) < Date.parse(source.startedAt)
    || Date.parse(fields.classification.serviceTo) > Date.parse(source.throughAt)
    || Date.parse(source.throughAt) > Date.parse(recordedAt)) throw new ConflictException("成本期间须处于原运输已经实际执行的区间");
  if (before && Date.parse(recordedAt) < Date.parse(before.recordedAt)) throw new ConflictException("登记时刻早于原成本修订");
  if (before?.status === "confirmed" && fields.currency !== before.fields.currency) throw new ConflictException("已确认成本更正须保留原币种");
  // 审批退回保留提交时的份额，重新保存时再采用后续到达的原归还依据。
  const attribution = input.action === "reverse" || input.action === "return_draft"
    ? { shares: before!.shares, unassigned: before!.unassigned }
    : await dispatchCostShares(tx, actor, services, source, fields);
  if (before && (input.action === "submit" || input.action === "confirm")
    && !isDeepStrictEqual(attribution, { shares: before.shares, unassigned: before.unassigned }))
    throw new ConflictException("原资产分配依据已变化，请先回草稿重新核对");
  const after = dispatchCostRecord.parse({ id: input.id, tenantId: actor.tenantId, workspaceId: actor.workspaceId,
    revision: input.expectedRevision + 1, status, source, fields, ...attribution, createdBy: before?.createdBy ?? actor.userId,
    recordedBy: actor.userId, recordedAt });
  const digest = requestFingerprint([actor.tenantId, actor.workspaceId, after]);
  if (before) {
    const count = await tx.$executeRaw(sql`UPDATE rental_dispatch_costs SET revision=${after.revision},status=${status},
      body=${JSON.stringify(after)}::jsonb,digest=${digest} WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId}
      AND id=${input.id} AND revision=${input.expectedRevision}`);
    if (count !== 1) throw new ConflictException("运输成本修订已变化");
  } else await tx.$executeRaw(sql`INSERT INTO rental_dispatch_costs ("tenantId","workspaceId",id,revision,status,"locationId",body,digest)
    VALUES (${actor.tenantId},${actor.workspaceId},${input.id},${after.revision},${status},${source.locationId},${JSON.stringify(after)}::jsonb,${digest})`);
  if (status === "confirmed") await claimActualCostSources(tx, actor, "transport", input.id, fields.lines);
  const event: DispatchCostEvent = { before, after, action: input.action, operationId: input.operationId, reason: input.reason };
  await tx.$executeRaw(sql`INSERT INTO rental_dispatch_cost_events ("tenantId","workspaceId",id,revision,"recordedAt",body,digest)
    VALUES (${actor.tenantId},${actor.workspaceId},${input.id},${after.revision},${new Date(recordedAt)},${JSON.stringify(event)}::jsonb,
      ${requestFingerprint([actor.tenantId, actor.workspaceId, event])})`);
  const targets = new Map(after.shares.map(row => [JSON.stringify([row.kind, row.id]), { kind: row.kind, id: row.id }]));
  for (const item of source.goods) if (item.assetId) targets.set(JSON.stringify(["asset", item.assetId]), { kind: "asset", id: item.assetId });
  if (targets.size) await tx.$executeRaw(sql`INSERT INTO rental_dispatch_cost_targets ("tenantId","workspaceId","costId",kind,"targetId")
    SELECT ${actor.tenantId},${actor.workspaceId},${input.id},w.kind,w.id
    FROM jsonb_to_recordset(${JSON.stringify([...targets.values()])}::jsonb) w(kind text,id text) ON CONFLICT DO NOTHING`);
  await verifyDispatchCostAccess(tx, actor, services, after);
  return after;
}
