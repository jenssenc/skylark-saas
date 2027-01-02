/** 养护版本和待办只追加。所有写入都在原业务锁和原幂等事务内，草稿不移动已生效版本。 */
import { ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import { assetProfileId } from "./asset-operating-profile";
import { matchesRentalCategoryCode } from "./category-identity";
import { exitHandoverTotals } from "./postgres-asset-exit-facts";
import { isValidTimeZone } from "./business-day";
import { requestFingerprint } from "./postgres-idempotency";
import { lotProgress, lotTrails, type LotBaseline } from "./postgres-preventive-lot";
import { preventiveCondition, preventiveOperation, preventivePlan, type PreventiveBaseline, type PreventiveDue, type PreventiveList,
  type PreventiveAssetQuery, type PreventiveListInput, type PreventiveSource, type PreventiveVersion } from "./preventive-maintenance";
import { assertPreventiveInspectionAccess, preventiveAccess, type PreventiveActor, type PreventiveServices } from "./preventive-maintenance-access";

type Tx = Prisma.TransactionClient;
const versionBody = z.object({ planId: z.string().uuid(), revision: z.number().int().positive(),
  action: z.enum(["draft", "activate", "disable"]), operationId: preventiveOperation, recordedBy: assetProfileId,
  recordedAt: z.string().datetime(), reason: z.string().min(1).max(500), plan: preventivePlan,
  basis: z.object({ categoryCode: assetProfileId, categoryVersionId: assetProfileId,
    adoptionRevision: z.number().int().nonnegative(), timeZone: z.string().refine(isValidTimeZone),
    projects: z.array(z.object({ id: assetProfileId, templateCode: assetProfileId, templateHash: z.string().regex(/^[a-f0-9]{64}$/u),
      conditions: z.array(preventiveCondition).min(1).max(16) }).strict()).min(1).max(32) }).strict()
}).strict();

type Stored = Pick<PreventiveVersion, "planId" | "revision" | "action" | "operationId" | "recordedBy"> & {
  createdBy: string; locationId: string; recordedAt: Date; body: unknown; digest: string;
};
export const lostPlan = () => new ConflictException("养护计划修订、原项目或到期依据已变化，请重新核对");
export const automaticOperation = (cycleId: string) => "pm_auto_" + cycleId;
const broken = () => new ServiceUnavailableException("养护计划原件或修订依据不完整");
const fingerprint = (actor: PreventiveActor, creator: string, version: PreventiveVersion) =>
  requestFingerprint([actor.tenantId, actor.workspaceId, creator, version]);

function decode(row: Stored, actor: PreventiveActor): PreventiveVersion {
  const version = versionBody.safeParse(row.body).data;
  if (!version || version.planId !== row.planId || version.revision !== row.revision || version.action !== row.action
    || version.operationId !== row.operationId || version.recordedBy !== row.recordedBy || version.recordedAt !== row.recordedAt.toISOString()
    || version.plan.locationId !== row.locationId || fingerprint(actor, row.createdBy, version) !== row.digest
    || version.basis.projects.length !== version.plan.projects.length
    || version.basis.projects.some((project, index) => project.id !== version.plan.projects[index].id)) throw broken();
  return version;
}

export async function planVersions(tx: Tx, actor: PreventiveActor, planId: string, revision?: number) {
  const rows = await tx.$queryRaw<Stored[]>(sql`
    WITH versions AS NOT MATERIALIZED (
      SELECT * FROM rental_preventive_versions WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId}
        AND "planId"=${planId} ${revision === undefined ? sql`` : sql`AND revision<=${revision}`}
    )
    SELECT * FROM versions WHERE revision IN (
      (SELECT max(revision) FROM versions), (SELECT max(revision) FROM versions WHERE action<>'draft')
    ) ORDER BY revision DESC`);
  const row = rows[0];
  if (!row) return;
  if (actor.own && row.createdBy !== actor.actorId) throw new NotFoundException("未找到当前范围内的养护计划");
  actor.site(row.locationId);
  if (revision !== undefined && row.revision !== revision || rows.some(item => item.createdBy !== row.createdBy
    || item.locationId !== row.locationId)) throw broken();
  const latest = decode(row, actor);
  const effective = rows[1] ? decode(rows[1], actor) : latest;
  return { latest, active: effective.action === "activate" ? effective : null, creator: row.createdBy };
}

/** 只在最后一次启停已确定后分页。草稿不遮蔽已生效版，停用不能回退旧版。 */
export async function schedulePlans(tx: Tx, actor: PreventiveActor, locationId: string, offset: number) {
  actor.site(locationId);
  const { tenantId, workspaceId } = actor;
  const rows = await tx.$queryRaw<Stored[]>(sql`WITH effective AS (
      SELECT DISTINCT ON ("planId") "planId",revision,action,"createdBy" FROM rental_preventive_versions
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "locationId"=${locationId} AND action<>'draft'
      ORDER BY "planId",revision DESC
    ), page AS (
      SELECT "planId",revision FROM effective WHERE action='activate' ${actor.own ? sql`AND "createdBy"=${actor.actorId}` : sql``}
      ORDER BY "planId" LIMIT 11 OFFSET ${offset}
    ) SELECT v.* FROM page p JOIN rental_preventive_versions v ON v."tenantId"=${tenantId} AND v."workspaceId"=${workspaceId}
      AND v."planId"=p."planId" AND v.revision=p.revision ORDER BY v."planId"`);
  return rows.map(row => decode(row, actor));
}

/** 先确定计划的最后一次启停，再筛选单件、型号和品类。草稿不遮蔽已生效版，停用不能回退旧版。 */
export async function assetPlans(tx: Tx, services: PreventiveServices, actor: PreventiveActor,
  { assetId, locationId, after }: PreventiveAssetQuery) {
  const { tenantId, workspaceId } = actor;
  const sources = await preventiveAccess(services, tx, actor, { locationId, target: { kind: "asset", assetId } });
  const asset = await tx.rentalAsset.findFirst({ where: { tenantId, workspaceId, id: assetId, locationId,
    AND: [await sources.assetWhere(assetId)] }, select: { itemGroupId: true, itemGroup: { select: {
      tenantId: true, workspaceId: true, inventoryMode: true, categoryCode: true } } } });
  if (!asset || asset.itemGroup.tenantId !== tenantId || asset.itemGroup.workspaceId !== workspaceId
    || asset.itemGroup.inventoryMode !== "SERIALIZED") throw new NotFoundException("养护资产不在当前地点或授权范围");
  if ((await exitHandoverTotals(tx, tenantId, workspaceId, "asset", [assetId])).has(assetId))
    return { versions: [], nextAfter: null };
  const records = await tx.$queryRaw<Stored[]>(sql`WITH effective AS (
      SELECT DISTINCT ON ("planId") * FROM rental_preventive_versions
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "locationId"=${locationId} AND action<>'draft'
        ${after ? sql`AND "planId">${after}` : sql``}
      ORDER BY "planId",revision DESC
    ) SELECT * FROM effective WHERE action='activate'
      ${actor.own ? sql`AND "createdBy"=${actor.actorId}` : sql``}
      AND (body#>>'{plan,target,kind}'='asset' AND body#>>'{plan,target,assetId}'=${assetId}
        ${actor.own ? sql`` : sql`OR body#>>'{plan,target,kind}'='model' AND body#>>'{plan,target,itemGroupId}'=${asset.itemGroupId}
          OR body#>>'{plan,target,kind}'='category'`})
    ORDER BY "planId" LIMIT 11`);
  const versions = records.slice(0, 10).map(row => {
    const version = decode(row, actor), { target } = version.plan;
    if (!matchesRentalCategoryCode(asset.itemGroup.categoryCode, version.basis.categoryCode)
      || target.kind === "category" && !matchesRentalCategoryCode(target.categoryCode, version.basis.categoryCode)) throw broken();
    return version;
  });
  return { versions, nextAfter: records.length > 10 ? records[9].planId : null };
}

type PriorCycle = {
  version: PreventiveVersion;
  cycleId: string; timeZone: string; source?: PreventiveSource;
  project: PreventiveVersion["basis"]["projects"][number];
};

/** 只读仍在办理的旧周期。一个版本即使覆盖千件也只取一次正文，当前实物和检查另按本次范围核对。 */
export async function priorPending(tx: Tx, actor: PreventiveActor, active: Pick<PreventiveVersion, "planId" | "revision" | "plan">,
  assetIds?: string[]) {
  const targets = new Map<string, Map<string, PriorCycle>>();
  if (active.revision <= 2 || assetIds?.length === 0) return targets;
  const { tenantId, workspaceId } = actor;
  const rows = await tx.$queryRaw<(Stored & { pending: [string, string, string][] })[]>(sql`
    SELECT v.*, p.pending FROM rental_preventive_versions v JOIN (
      SELECT c."planRevision", jsonb_agg(jsonb_build_array(c."targetId",c."projectId",c."cycleId")
        ORDER BY c."targetId",c."projectId") AS pending
      FROM rental_preventive_cycles c
      WHERE c."tenantId"=${tenantId} AND c."workspaceId"=${workspaceId} AND c."planId"=${active.planId}
        ${assetIds ? sql`AND c.kind='asset' AND c."targetId" IN (${join(assetIds)})` : sql``}
        AND c."planRevision"<${active.revision} AND NOT EXISTS (
          SELECT 1 FROM rental_preventive_actions a WHERE a."tenantId"=c."tenantId" AND a."workspaceId"=c."workspaceId"
            AND a."completedCycleId"=c."cycleId")
      GROUP BY c."planRevision"
    ) p ON p."planRevision"=v.revision
    WHERE v."tenantId"=${tenantId} AND v."workspaceId"=${workspaceId} AND v."planId"=${active.planId} ORDER BY v.revision`);
  for (const row of rows) {
    const version = decode(row, actor);
    if (version.action !== "activate" || actor.own && row.createdBy !== actor.actorId
      || version.plan.locationId !== active.plan.locationId || !isDeepStrictEqual(version.plan.target, active.plan.target)) throw broken();
    const sources = new Map(version.plan.baselines.map(item => [JSON.stringify([item.targetId, item.projectId]), item.source]));
    const rules = new Map(version.basis.projects.map(project => [project.id, project]));
    for (const [targetId, projectId, cycleId] of row.pending) {
      const byProject = targets.get(targetId) ?? new Map<string, PriorCycle>();
      const project = rules.get(projectId);
      if (!project || byProject.has(projectId)) throw broken();
      const source = sources.get(JSON.stringify([targetId, projectId]));
      byProject.set(projectId, { cycleId, source, project, timeZone: version.basis.timeZone, version });
      targets.set(targetId, byProject);
    }
  }
  return targets;
}

export async function listPlans(tx: Tx, services: PreventiveServices, actor: PreventiveActor,
  { locationId, after }: PreventiveListInput): Promise<PreventiveList> {
  actor.site(locationId);
  const rows = await tx.$queryRaw<(Stored & { activeRevision: number | null })[]>(sql`
    WITH latest AS (
      SELECT DISTINCT ON ("planId") * FROM rental_preventive_versions WHERE "tenantId"=${actor.tenantId}
        AND "workspaceId"=${actor.workspaceId} AND "locationId"=${locationId}
        ${after ? sql`AND "planId">${after}` : sql``} ${actor.own ? sql`AND "createdBy"=${actor.actorId}` : sql``}
        ORDER BY "planId",revision DESC LIMIT 51
    ) SELECT l.*, (SELECT CASE WHEN v.action='activate' THEN v.revision END FROM rental_preventive_versions v
        WHERE v."tenantId"=l."tenantId" AND v."workspaceId"=l."workspaceId" AND v."planId"=l."planId"
          AND v.action<>'draft' ORDER BY v.revision DESC LIMIT 1) AS "activeRevision" FROM latest l ORDER BY l."planId"`);
  const result: PreventiveList = { rows: [], nextAfter: rows.length > 50 ? rows[49].planId : null };
  for (const row of rows.slice(0, 50)) {
    const { planId, revision, action, plan, recordedAt } = decode(row, actor);
    try { await preventiveAccess(services, tx, actor, plan); }
    catch (error) {
      if (error instanceof NotFoundException || error instanceof ForbiddenException) continue;
      throw error;
    }
    result.rows.push({ planId, revision, action, locationId, name: plan.name, recordedAt, activeRevision: row.activeRevision });
  }
  return result;
}

export async function authorizedPlan(tx: Tx, services: PreventiveServices, actor: PreventiveActor, plan: PreventiveVersion["plan"]) {
  const sources = await preventiveAccess(services, tx, actor, plan);
  await assertPreventiveInspectionAccess(tx, actor, plan.baselines.flatMap(row => row.source.type === "inspection" ? [row.source.id] : []), sources);
  return sources;
}

export async function appendPlan(tx: Tx, actor: PreventiveActor, creator: string, version: PreventiveVersion) {
  if (!versionBody.safeParse(version).success) throw broken();
  const { tenantId, workspaceId } = actor, { planId, plan, revision, operationId, action, recordedBy, recordedAt } = version;
  const digest = fingerprint(actor, creator, version);
  await tx.$executeRaw(sql`INSERT INTO rental_preventive_versions
    ("tenantId","workspaceId","planId","locationId",revision,action,"operationId","createdBy","recordedBy","recordedAt",body,digest)
    VALUES (${tenantId},${workspaceId},${planId},${plan.locationId},${revision},${action},${operationId},${creator},
      ${recordedBy},${new Date(recordedAt)},${JSON.stringify(version)}::jsonb,${digest})`);
}

type LotOrigin = { kind: string; snapshot: PreventiveDue | null; signature: string };
function originalLot(row: LotOrigin & { cycleId: string; targetId: string }) {
  const due = row.snapshot;
  if (!due || due.cycleId !== row.cycleId || due.target.kind !== "lot" || due.target.id !== row.targetId
    || requestFingerprint(due) !== row.signature || !due.baseline) throw broken();
  return due;
}

function retainedPortions(due: PreventiveDue) {
  return (due.portions ?? []).filter(item => item.phase !== "due" && item.phase !== "overdue");
}

type Completion = LotOrigin & { generation: number; targetId: string; projectId: string; workOrderId: string; cycleId: string;
  revision: number; recordedAt: Date; body: { cycleId: string; workOrderId: string; revision: number;
    result: { cycleId: string; decision: string }; baseline: PreventiveBaseline }; digest: string };

/** 同次观察只读每件每个项目最后一次通过。原工单后续返工其他项目，不能把已通过项再推进。 */
export async function acceptedBaselines(tx: Tx, actor: PreventiveActor, planId: string, targetIds: string[], projectIds: string[],
  workWhere: Prisma.RentalWorkOrderWhereInput) {
  const result = new Map<string, { generation: number; baseline: PreventiveBaseline | null; workOrderId: string | null;
    portions?: LotBaseline[] }>();
  if (!targetIds.length) return result;
  const rows = await tx.$queryRaw<Completion[]>(sql`
    SELECT DISTINCT ON (c."targetId",c."projectId") c."targetId",c."projectId",c.generation,c."cycleId",
      c.kind,CASE WHEN c.kind='lot' THEN c.observation END AS snapshot,c.digest AS signature,
      a."workOrderId",a.revision,a."recordedAt",a.body,a.digest
    FROM rental_preventive_cycles c JOIN rental_preventive_actions a ON a."tenantId"=c."tenantId"
      AND a."workspaceId"=c."workspaceId" AND a."completedCycleId"=c."cycleId" AND a.action='passed'
    WHERE c."tenantId"=${actor.tenantId} AND c."workspaceId"=${actor.workspaceId} AND c."planId"=${planId}
      AND c."targetId" IN (${join(targetIds)})
      AND c."projectId" IN (SELECT jsonb_array_elements_text(${JSON.stringify(projectIds)}::jsonb))
    ORDER BY c."targetId",c."projectId",c.generation DESC`);
  // 先到期的份额可能已走过多轮，后到期的仍指向更早的验收。原号要跨周期按当下的工单范围复核。
  const originalLots = new Map<string, PreventiveDue>(), ids = new Set<string>();
  for (const row of rows) {
    if (row.kind !== "lot") continue;
    const due = originalLot(row);
    originalLots.set(row.cycleId, due);
    ids.add(row.cycleId);
    for (const part of retainedPortions(due)) ids.add(part.baseline.source.id);
  }
  const trails = await lotTrails(tx, actor, [...ids]);
  const visible = await visibleWork(tx, actor, workWhere, [...rows.map(row => row.workOrderId),
    ...[...trails.values()].flatMap(trail => [...trail.moves.values()].map(move => move.event.workOrderId))]);
  for (const row of rows) {
    const baseline = row.body?.baseline;
    if (!baseline || requestFingerprint(row.body) !== row.digest || row.body.cycleId !== row.cycleId || row.body.workOrderId !== row.workOrderId
      || row.body.revision !== row.revision || row.body.result?.decision !== "passed" || row.body.result.cycleId !== row.cycleId
      || baseline.source?.type !== "acceptance" || baseline.source.id !== row.cycleId
      || baseline.source.revision !== row.revision || baseline.at !== row.recordedAt.toISOString() || !Array.isArray(baseline.readings)) throw broken();
    const work = visible.get(row.workOrderId);
    if (row.kind === "lot") {
      const due = originalLots.get(row.cycleId)!, trail = trails.get(row.cycleId);
      if (!trail || trail.progress.remainingQuantity || !isDeepStrictEqual(trail.moves.get(row.revision)?.event, row.body)) throw broken();
      // 本次只为到期的份额建单。其余按上次实际通过日期继续，不能将末次通过日覆盖到整批。
      const kept = retainedPortions(due);
      const portions: LotBaseline[] = [];
      let allowed = [...trail.moves.values()].every(move => visible.get(move.event.workOrderId)?.assetId === null);
      const seen = new Set<string>();
      for (const part of kept) {
        const { source } = part.baseline, previous = trails.get(source.id);
        const move = previous?.moves.get(source.revision);
        if (source.type !== "acceptance" || !previous || previous.progress.remainingQuantity || !move || seen.has(move.ledgerId)
          || move.progress.lotId !== row.targetId || move.progress.unit !== due.target.unit || move.event.result?.quantity !== part.quantity
          || !isDeepStrictEqual(move.event.baseline, part.baseline)) throw broken();
        seen.add(move.ledgerId);
        portions.push({ quantity: part.quantity, baseline: part.baseline, workOrderId: move.event.workOrderId });
        if (visible.get(move.event.workOrderId)?.assetId !== null) allowed = false;
      }
      // 先前未到期的份额仍沿原验收，取消重排不把第一批的原工单改成最后一批。
      for (const part of trail.portions) portions.push(part);
      if (portions.reduce((sum, part) => sum + part.quantity, 0) !== due.target.quantity || !portions[0]?.workOrderId) throw broken();
      result.set(JSON.stringify([row.targetId, row.projectId]), { generation: row.generation,
        baseline: allowed ? portions[0].baseline : null, workOrderId: allowed ? portions[0].workOrderId : null,
        ...(allowed && { portions }) });
      continue;
    }
    result.set(JSON.stringify([row.targetId, row.projectId]), { generation: row.generation,
      baseline: work?.assetId === row.targetId ? baseline : null,
      workOrderId: work?.assetId === row.targetId ? row.workOrderId : null });
  }
  return result;
}

async function visibleWork(tx: Tx, actor: PreventiveActor, where: Prisma.RentalWorkOrderWhereInput, ids: string[]) {
  const distinct = [...new Set(ids)];
  const result = new Map<string, { status: string; assetId: string | null; assigneeId: string | null }>();
  for (let i = 0; i < distinct.length; i += 1000) {
    const rows = await tx.rentalWorkOrder.findMany({ where: { tenantId: actor.tenantId, workspaceId: actor.workspaceId,
      AND: [where], id: { in: distinct.slice(i, i + 1000) } }, select: { id: true, status: true, assetId: true, assigneeId: true } });
    for (const row of rows) result.set(row.id, row);
  }
  return result;
}

export async function markPending(tx: Tx, actor: PreventiveActor, planId: string, due: PreventiveDue[], workWhere: Prisma.RentalWorkOrderWhereInput) {
  const partials = new Map<string, LotBaseline[]>();
  const assignees = new Map<string, string | null>();
  if (!due.length) return { partials, assignees };
  const lookup = new Map(due.map(item => [item.cycleId, item]));
  const stored = await tx.$queryRaw<(LotOrigin & { cycleId: string; planRevision: number; projectId: string; targetId: string;
    generation: number; automatic: string | null; workOrderId: string | null; controlId: string | null; revision: number | null })[]>(sql`
    SELECT c."cycleId",c."planRevision",c."projectId",c.kind,c."targetId",c.generation,
      CASE WHEN c.kind='lot' THEN c.observation END AS snapshot,c.digest AS signature,
      c.observation->>'automaticOperationId' AS automatic,a."workOrderId",a."controlId",a.revision
    FROM rental_preventive_cycles c LEFT JOIN LATERAL (
      SELECT "workOrderId","controlId",revision FROM rental_preventive_actions WHERE "tenantId"=c."tenantId"
        AND "workspaceId"=c."workspaceId" AND "cycleId"=c."cycleId" ORDER BY revision DESC LIMIT 1
    ) a ON true WHERE c."tenantId"=${actor.tenantId} AND c."workspaceId"=${actor.workspaceId} AND c."planId"=${planId}
      AND c."cycleId" IN (SELECT jsonb_array_elements_text(${JSON.stringify([...lookup.keys()])}::jsonb))`);
  const trails = await lotTrails(tx, actor, stored.filter(row => row.kind === "lot" && row.workOrderId).map(row => row.cycleId));
  const visible = await visibleWork(tx, actor, workWhere, [...stored.flatMap(row => row.workOrderId ? [row.workOrderId] : []),
    ...[...trails.values()].flatMap(trail => [...trail.moves.values()].map(move => move.event.workOrderId))]);
  for (const row of stored) {
    const item = lookup.get(row.cycleId);
    if (!item || item.projectId !== row.projectId || item.target.id !== row.targetId || item.target.kind !== row.kind
      || item.generation !== row.generation) throw broken();
    item.pendingRevision = row.planRevision;
    if (row.kind === "lot") {
      const original = originalLot(row);
      item.lotProgress = lotProgress(original);
      if (original.target.quantity !== item.target.quantity || original.target.unit !== item.target.unit) throw broken();
    }
    if (row.automatic !== null) {
      if (row.automatic !== automaticOperation(row.cycleId) || row.kind !== "asset") throw broken();
      item.automaticOperationId = row.automatic;
    }
    if (row.workOrderId) {
      const work = visible.get(row.workOrderId);
      item.executionRevision = row.revision!;
      const trail = trails.get(row.cycleId);
      if (row.kind === "lot" && (!trail || !trail.progress.remainingQuantity)) throw broken();
      const allowed = trail ? [...trail.moves.values()].every(move => visible.get(move.event.workOrderId)?.assetId === null)
        : work?.assetId === row.targetId;
      if (work && allowed) {
        if (trail) {
          item.lotProgress = trail.progress;
          for (const revision of trail.moves.keys()) item.executionRevision = Math.max(item.executionRevision, revision);
          if (trail.portions.length) {
            const original = originalLot(row);
            const kept = retainedPortions(original);
            const previous = original.portions?.filter(item => item.phase === "due" || item.phase === "overdue");
            const portions: LotBaseline[] = [...kept.map(({ quantity, baseline }) => ({ quantity, baseline })), ...trail.portions];
            if (!previous || previous.length === 1) portions.push({ quantity: trail.progress.remainingQuantity,
              baseline: previous?.[0].baseline ?? original.baseline! });
            else item.gaps.push("partial_quantity");
            partials.set(row.cycleId, portions);
          }
        }
        item.workOrderId = row.workOrderId;
        item.workStatus = work.status;
        item.controlId = row.controlId;
        assignees.set(row.workOrderId, work.assigneeId);
      } else {
        delete item.lotProgress;
        if (!item.gaps.includes("scope_limited")) item.gaps.push("scope_limited");
      }
    }
  }
  return { partials, assignees };
}

export async function openDue(tx: Tx, actor: PreventiveActor, active: PreventiveVersion, at: string, due: PreventiveDue[]) {
  const { tenantId, workspaceId, actorId } = actor;
  const pending = due.filter(item => item.pendingRevision === null && (item.phase === "due" || item.phase === "overdue"));
  const automatic = new Set(active.plan.projects.filter(project => project.automaticWorkOrder).map(project => project.id));
  let opened = 0;
  for (let start = 0; start < pending.length; start += 100) {
    const rows = pending.slice(start, start + 100).map(row => {
      const item = automatic.has(row.projectId) ? { ...row, automaticOperationId: automaticOperation(row.cycleId) } : row;
      return { item, digest: requestFingerprint(item) };
    });
    opened += await tx.$executeRaw(sql`INSERT INTO rental_preventive_cycles
      ("tenantId","workspaceId","cycleId","planId","planRevision","projectId",generation,kind,"targetId","locationId","recordedAt","recordedBy",observation,digest)
      SELECT ${tenantId},${workspaceId},item->>'cycleId',${active.planId},${active.revision},item->>'projectId',(item->>'generation')::integer,item#>>'{target,kind}',
        item#>>'{target,id}',${active.plan.locationId},${new Date(at)},${actorId},item,digest
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS source(item jsonb,digest text)
      ON CONFLICT ("tenantId","workspaceId","cycleId") DO NOTHING`);
  }
  return opened;
}
