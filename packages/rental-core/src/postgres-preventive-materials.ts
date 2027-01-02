/** 按工单追加材料引用。原凭证行跨工单核总量，同一修订的撤销、并发和恢复沿原事务与收据处理。 */
import { ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { requestFingerprint } from "./postgres-idempotency";
import { PREVENTIVE_ARRANGE } from "./preventive-maintenance";
import type { PreventiveActor, PreventiveServices } from "./preventive-maintenance-access";
import { preventiveMaterialCommand, preventiveMaterialRecord, type PreventiveMaterialCommand, type PreventiveMaterialEntry,
  type PreventiveMaterialReceipt, type PreventiveMaterialRow, type PreventiveMaterialsQuery, type PreventiveMaterialsView,
  type PreventiveTaskProjection, type PreventiveTaskQuery } from "./preventive-materials";
import { materialCost, materialSources, materialWork } from "./postgres-preventive-material-sources";

type Tx = Prisma.TransactionClient;
type Context = Awaited<ReturnType<typeof materialWork>>;
const action = "rental.preventive.material";
const invalid = () => new ServiceUnavailableException("养护材料原件、修订或办理收据不一致");
function keyOf(audience: PreventiveActor["audience"], actor: string, operationId: string) {
  if (audience !== "operator" && audience !== "staff") throw new ForbiddenException("材料办理须有当前营运或员工身份");
  return requestFingerprint([audience, actor, operationId]);
}
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const event = z.object({ input: preventiveMaterialCommand, workHash: hash, audience: z.enum(["operator", "staff"]),
  recordedAt: z.string().datetime(), recordedBy: z.string().min(1), partHash: hash.nullable(),
  files: z.array(z.object({ id: z.string(), checksum: hash, uploadedBy: z.string().min(1), uploadScene: z.literal("work-order-evidence") }).strict())
}).strict();
const original = z.object({ workHash: hash, receipt: preventiveMaterialRecord }).strict();
type Original = z.infer<typeof original>;

function sourceKey(entry: PreventiveMaterialEntry) {
  // 同一采购行更正修订不增加可用份额。人工委托只按受权服务商与原委托号识别。
  switch (entry.kind) {
    case "purchase": return requestFingerprint([entry.kind, entry.acquisitionId, entry.lineId]);
    case "consume": return requestFingerprint([entry.kind, entry.ledgerEntryId]);
    case "outsource": return requestFingerprint([entry.kind, entry.providerId, entry.authorizationReference]);
    case "evidence": return requestFingerprint([entry.kind, entry.purpose, [...entry.fileIds].sort()]);
    case "void": return null;
  }
}

function inWork(context: Context, entry: PreventiveMaterialEntry) {
  if (entry.kind === "void") return true;
  return entry.cycleId === null ? context.cycles.size === 0 : context.cycles.has(entry.cycleId);
}

type Stored = { revision: number; cycleId: string | null; kind: string; quantity: number | null; sourceKey: string | null;
  voidRevision: number | null; operationKey: string; recordedAt: Date; recordedBy: string; body: unknown; digest: string;
  voidedByRevision: number | null; response: unknown; requestHash: string };

/** 原键、投影和委托只读同一份已提交原件。后续撤销不会覆盖原操作结果。 */
async function readEntries(tx: Tx, actor: PreventiveActor, context: Context, selection: { revision: number } | { before?: number }) {
  const { work, workHash } = context;
  const rows = await tx.$queryRaw<Stored[]>(sql`SELECT m.*,v.revision AS "voidedByRevision",r.response,r."requestHash"
    FROM rental_preventive_materials m LEFT JOIN rental_preventive_materials v ON v."tenantId"=m."tenantId"
      AND v."workspaceId"=m."workspaceId" AND v."workOrderId"=m."workOrderId" AND v."voidRevision"=m.revision
    LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=m."tenantId" AND r."workspaceId"=m."workspaceId"
      AND r.action=${action} AND r."idempotencyKey"=m."operationKey" AND r.status='succeeded' AND r."orderId" IS NULL
    WHERE m."tenantId"=${actor.tenantId} AND m."workspaceId"=${actor.workspaceId} AND m."workOrderId"=${work.id}
      AND m."locationId"=${work.locationId}
      ${"revision" in selection ? sql`AND m.revision=${selection.revision}` : selection.before ? sql`AND m.revision<${selection.before}` : sql``}
    ORDER BY m.revision DESC LIMIT 51`);
  return rows.map(row => {
    const body = event.safeParse(row.body).data, saved = original.safeParse(row.response).data;
    if (!body || !saved || saved.workHash !== workHash || body.workHash !== workHash || saved.receipt.status !== "committed"
      || requestFingerprint(body) !== row.digest || row.requestHash !== requestFingerprint(body.input)) throw invalid();
    const { input, recordedBy, recordedAt, audience, files } = body, { entry, operationId } = input;
    if (input.workOrderId !== work.id || saved.receipt.workOrderId !== work.id || saved.receipt.operationId !== operationId
      || saved.receipt.revision !== row.revision || row.revision !== input.expectedRevision + 1 || row.kind !== entry.kind
      || row.recordedAt.toISOString() !== recordedAt || row.recordedBy !== recordedBy || row.operationKey !== keyOf(audience, recordedBy, operationId)
      || row.sourceKey !== sourceKey(entry) || row.quantity !== ("quantity" in entry ? entry.quantity : null)
      || row.cycleId !== (entry.kind === "void" ? null : entry.cycleId) || !inWork(context, entry)
      || row.voidRevision !== (entry.kind === "void" ? entry.targetRevision : null)
      || !!body.partHash !== (row.quantity !== null) || !isDeepStrictEqual(files.map(file => file.id), entry.kind === "void" ? [] : entry.fileIds))
      throw invalid();
    return { ...body, revision: row.revision, voidedByRevision: row.voidedByRevision };
  });
}

async function currentRevision(tx: Tx, actor: PreventiveActor, workOrderId: string) {
  const [latest] = await tx.$queryRaw<{ revision: number }[]>(sql`SELECT revision FROM rental_preventive_materials
    WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND "workOrderId"=${workOrderId}
    ORDER BY revision DESC LIMIT 1`);
  return latest?.revision ?? 0;
}

export async function readMaterials(tx: Tx, actor: PreventiveActor, services: PreventiveServices,
  { workOrderId, beforeRevision }: PreventiveMaterialsQuery): Promise<PreventiveMaterialsView> {
  const context = await materialWork(tx, actor, services, workOrderId, "read");
  const revision = await currentRevision(tx, actor, workOrderId);
  const entries = await readEntries(tx, actor, context, { before: beforeRevision });
  const page = entries.slice(0, 50);
  const sources = await materialSources(tx, actor, services, context, page.map(row => row.input.entry), false);
  const rows: PreventiveMaterialRow[] = [];
  for (const row of page) {
    const { entry, reason } = row.input;
    let state: PreventiveMaterialRow["state"] = "verified";
    try {
      if (entry.kind === "consume" || entry.kind === "purchase") {
        const part = await sources.part(entry);
        if (part.hash !== row.partHash || part.quantity < entry.quantity) state = "source_changed";
      }
      if (state === "verified" && !isDeepStrictEqual(row.files, await sources.evidence(entry))) state = "evidence_missing";
    } catch (error) {
      if (error instanceof ForbiddenException || error instanceof NotFoundException) state = "scope_limited";
      else if (error instanceof ConflictException) state = "source_changed";
      else throw error;
    }
    rows.push({ revision: row.revision, recordedBy: row.recordedBy, recordedAt: row.recordedAt,
      voidedByRevision: row.voidedByRevision, state, entry: state === "verified" ? entry : null, reason: state === "verified" ? reason : null });
  }
  return { workOrderId, workOrderUpdatedAt: context.work.updatedAt.toISOString(), revision, rows,
    nextBeforeRevision: entries.length > page.length ? page.at(-1)!.revision : null, cost: await materialCost(actor, context) };
}

export async function readProviderTask(tx: Tx, actor: PreventiveActor, services: PreventiveServices,
  { workOrderId, providerId, revision }: PreventiveTaskQuery): Promise<PreventiveTaskProjection> {
  const context = await materialWork(tx, actor, services, workOrderId, "read");
  const [row] = await readEntries(tx, actor, context, { revision });
  const entry = row?.input.entry;
  if (!row || row.voidedByRevision || entry?.kind !== "outsource" || entry.providerId !== providerId
    || ["cancelled", "rejected"].includes(context.work.status)) throw new NotFoundException("未找到该服务商受托的原任务");
  if (entry.fileIds.length) {
    const sources = await materialSources(tx, actor, services, context, [entry], false);
    if (!isDeepStrictEqual(row.files, await sources.evidence(entry))) throw new ConflictException("委托原凭证已变化，请先核对");
  }
  return { providerId, providerName: entry.providerName, task: entry.task, revision, recordedAt: row.recordedAt };
}

async function checkReference(tx: Tx, actor: PreventiveActor, context: Context, entry: PreventiveMaterialEntry,
  available: number | undefined) {
  if (entry.kind === "void") {
    const [prior] = await readEntries(tx, actor, context, { revision: entry.targetRevision });
    if (!prior || prior.input.entry.kind === "void" || prior.voidedByRevision) throw new ConflictException("请核对尚有效的材料原修订");
    return prior.input.entry;
  }
  // 同一原件可拆给不同工单或项目，但同一项目不能通过换键再次申领。撤销只解除引用，不恢复库存。
  const [used] = await tx.$queryRaw<{ quantity: bigint; duplicate: boolean }[]>(sql`SELECT coalesce(sum(m.quantity),0) AS quantity,
      coalesce(bool_or(m."workOrderId"=${context.work.id} AND m."cycleId" IS NOT DISTINCT FROM ${entry.cycleId}::text),false) AS duplicate
    FROM rental_preventive_materials m WHERE m."tenantId"=${actor.tenantId} AND m."workspaceId"=${actor.workspaceId}
      AND m."sourceKey"=${sourceKey(entry)} AND NOT EXISTS (SELECT 1 FROM rental_preventive_materials v
        WHERE v."tenantId"=m."tenantId" AND v."workspaceId"=m."workspaceId" AND v."workOrderId"=m."workOrderId" AND v."voidRevision"=m.revision)`);
  if (used.duplicate) throw new ConflictException("该工单项目已关联相同来源，请核对原修订");
  if ("quantity" in entry && (available === undefined || used.quantity + BigInt(entry.quantity) > BigInt(available)))
    throw new ConflictException("养护引用量超过原领用或采购行的可核数量");
  return entry;
}

async function append(tx: Tx, actor: PreventiveActor, services: PreventiveServices, context: Context, input: PreventiveMaterialCommand,
  key: string, recordedAt: string) {
  const { tenantId, workspaceId, actorId } = actor, { work, workHash } = context;
  const { entry, workOrderId, expectedRevision } = input;
  if (Date.parse(input.workOrderUpdatedAt) !== work.updatedAt.getTime() || expectedRevision !== await currentRevision(tx, actor, workOrderId))
    throw new ConflictException("原工单或材料修订已变化，请重新核对");
  if (!inWork(context, entry)) throw new ConflictException("材料须对应本工单实际安排的养护周期");
  if (entry.kind !== "void" && ["cancelled", "rejected"].includes(work.status)) throw new ConflictException("已取消或驳回的工单不能追加材料");
  const sources = await materialSources(tx, actor, services, context, [entry], true);
  const part = entry.kind === "consume" || entry.kind === "purchase" ? await sources.part(entry) : undefined;
  const reference = await checkReference(tx, actor, context, entry, part?.quantity);
  if (reference.kind === "outsource" && !actor.allowed(PREVENTIVE_ARRANGE)) throw new ForbiddenException("人工委托与撤销须有养护安排权限");
  if (entry.kind === "void" && reference.kind === "purchase") await context.sources.purchase(reference.acquisitionId, reference.revision, "void");
  const files = await sources.evidence(entry);
  const body = event.parse({ input, audience: actor.audience, recordedAt, recordedBy: actorId, workHash, partHash: part?.hash ?? null, files });
  const revision = expectedRevision + 1;
  const count = await tx.$executeRaw(sql`INSERT INTO rental_preventive_materials
    ("tenantId","workspaceId","workOrderId",revision,"locationId","cycleId",kind,"sourceKey",quantity,"voidRevision",
      "operationKey","recordedAt","recordedBy",body,digest) VALUES
    (${tenantId},${workspaceId},${workOrderId},${revision},${work.locationId},${entry.kind === "void" ? null : entry.cycleId},
      ${entry.kind},${sourceKey(entry)},${"quantity" in entry ? entry.quantity : null},${entry.kind === "void" ? entry.targetRevision : null},
      ${key},${new Date(recordedAt)},${actorId},${JSON.stringify(body)}::jsonb,${requestFingerprint(body)})`);
  if (count !== 1) throw invalid();
  return revision;
}

async function recover(tx: Tx, actor: PreventiveActor, services: PreventiveServices, operationId: string, value: unknown, requestHash: string) {
  const saved = original.safeParse(value).data;
  if (!saved || saved.receipt.operationId !== operationId) return;
  const context = await materialWork(tx, actor, services, saved.receipt.workOrderId, "original");
  if (saved.workHash !== context.workHash) return;
  if (saved.receipt.status === "committed") {
    const [row] = await readEntries(tx, actor, context, { revision: saved.receipt.revision });
    if (!row || row.input.operationId !== operationId || row.recordedBy !== actor.actorId || row.audience !== actor.audience
      || requestFingerprint(row.input) !== requestHash) return;
  }
  return saved;
}

export async function materialOriginal(tx: Tx, actor: PreventiveActor, services: PreventiveServices,
  operationId: string): Promise<PreventiveMaterialReceipt> {
  const row = await services.foundation.receipts.find(actor.tenantId, action, keyOf(actor.audience, actor.actorId, operationId), tx);
  if (row?.status !== "succeeded" || row.orderId !== null) return { status: "unknown" };
  return (await recover(tx, actor, services, operationId, row.response, row.requestHash))?.receipt ?? { status: "unknown" };
}

export async function recordMaterial(tx: Tx, actor: PreventiveActor, services: PreventiveServices, input: PreventiveMaterialCommand,
  clock: () => Promise<string>): Promise<PreventiveMaterialReceipt> {
  const { operationId, workOrderId, expectedRevision } = input;
  const key = keyOf(actor.audience, actor.actorId, operationId);
  const { result } = await services.foundation.idempotent.executeInTransaction<Original>({ tenantId: actor.tenantId, action,
    request: input, key, fallbackKey: key, replay: response => recover(tx, actor, services, operationId, response, requestFingerprint(input)),
    run: async () => {
      const context = await materialWork(tx, actor, services, workOrderId, "write");
      const { workHash } = context;
      try {
        const revision = await append(tx, actor, services, context, input, key, await clock());
        return { workHash, receipt: { status: "committed", operationId, workOrderId, revision } };
      } catch (error) {
        // 业务拒绝只发生在唯一追加之前。数据库异常与撤权交由外层原事务回滚。
        if (!(error instanceof ConflictException)) throw error;
        return { workHash, receipt: { status: "rejected", operationId, workOrderId, expectedRevision, message: error.message } };
      }
    }
  }, tx);
  return result.receipt;
}
