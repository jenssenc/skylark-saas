/** 同事务按经营对象批读实际运输成本。只归集原确认份额，未归属、撤权和晚到更正分别保留依据。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { isDeepStrictEqual } from "node:util";
import type { RentalCoreFactContacts, RentalCoreFactTransaction } from "./core-fact-storage";
import type { AccountingScope, AccountingSources, AccountingSourceLocation, accountingSources } from "./postgres-asset-accounting-sources";
import type { AssetPeriodCost, AssetPeriodEntry } from "./asset-accounting-period";
import type { DispatchCostBasis, DispatchCostRecord } from "./transport-dispatch-costs";
import { dispatchActor, type DispatchActor } from "./transport-dispatch-access";
import { ACQUISITION_COST_VIEW } from "./acquisition-cost-basis";
import { costEntries } from "./asset-accounting-ledger";
import { decodeDispatchCost, decodeDispatchCostEvent, dispatchCostRecordAccess, dispatchCostInvalid, type DispatchCostRow } from "./postgres-dispatch-costs";
import { readDispatchCarrierCostBasis, readDispatchRouteCostBasis, dispatchCostOriginBasis } from "./postgres-dispatch-cost-basis";
import { requestFingerprint } from "./postgres-idempotency";
import { assertAssetTransferAuthority } from "./postgres-asset-transfers";
import { decodeAssetTransfer, transferEvidence, verifyTransferReceipts, type AssetTransferRow } from "./postgres-asset-transfer-read";
import { getRentalHumanRequestIdentity } from "./server-fact-context";

type Facts = Awaited<ReturnType<typeof accountingSources>>;
type EventRow = { id: string; revision: number; recordedAt: Date; body: unknown; digest: string };
type SourceRow = DispatchCostRow & { event: EventRow | null; successor: EventRow | null };
const unassignedCost = (body: ReturnType<typeof sql>) => sql`${body}->>'status' IS DISTINCT FROM 'reversed' AND CASE
  WHEN jsonb_typeof(${body}#>'{unassigned,reasons}')='array'
  THEN jsonb_array_length(${body}#>'{unassigned,reasons}')>0 ELSE true END`;
async function* costRows(tx: RentalCoreFactTransaction, scope: Pick<AccountingScope, "tenantId" | "workspaceId">,
  ids: readonly string[], observedAt: string) {
  for (let index = 0; index < ids.length; index += 100) {
    const requested = ids.slice(index, index + 100);
    const rows = await tx.$queryRaw<SourceRow[]>(sql`SELECT c.*,to_jsonb(e) AS event,to_jsonb(n) AS successor FROM rental_dispatch_costs c
      LEFT JOIN LATERAL (SELECT id,revision,"recordedAt",body,digest FROM rental_dispatch_cost_events
        WHERE "tenantId"=c."tenantId" AND "workspaceId"=c."workspaceId" AND id=c.id AND "recordedAt"<=${new Date(observedAt)}
        ORDER BY revision DESC LIMIT 1) e ON true
      LEFT JOIN rental_dispatch_cost_events n ON n."tenantId"=c."tenantId" AND n."workspaceId"=c."workspaceId" AND n.id=c.id AND n.revision=e.revision+1
      WHERE c."tenantId"=${scope.tenantId} AND c."workspaceId"=${scope.workspaceId}
        AND c.id IN (SELECT jsonb_array_elements_text(${JSON.stringify(requested)}::jsonb)) ORDER BY c.id`);
    if (rows.length !== requested.length) throw dispatchCostInvalid();
    yield* rows;
  }
}
export interface DispatchAccountingCost {
  costs: AssetPeriodCost[]; entries: AssetPeriodEntry[];
  gaps: Array<{ code: string; id: string; revision: string; from: string | null; until: string | null; recordedAt: string | null }>;
  versions: string[]; changedAt: string | null; locations: AccountingSourceLocation[]; visibleSourceIds: string[];
}

async function originalBasis(tx: RentalCoreFactTransaction, actor: DispatchActor, record: DispatchCostRecord): Promise<DispatchCostBasis> {
  const task = record.source.task;
  if (task.kind === "route") return readDispatchRouteCostBasis(tx, actor, task);
  if (task.kind === "carrier") return readDispatchCarrierCostBasis(tx, actor, task, record.source.hash);
  assertAssetTransferAuthority(getRentalHumanRequestIdentity(), actor.tenantId, actor.workspaceId, "read");
  const [row] = await tx.$queryRaw<AssetTransferRow[]>(sql`SELECT t.*,${transferEvidence} AS linked FROM rental_asset_transfers t
    WHERE t."tenantId"=${actor.tenantId} AND t."workspaceId"=${actor.workspaceId} AND t."assetId"=${task.assetId} AND t.id=${task.transferId}`);
  if (!row) throw new NotFoundException("原调拨不在当前经营空间");
  const transfer = decodeAssetTransfer(row);
  if (!row.linked) throw new ConflictException("原调拨交接依据不完整");
  actor.site(transfer.fromLocationId); actor.site(transfer.toLocationId);
  const receipts = await verifyTransferReceipts(tx, actor.tenantId, actor.workspaceId, [transfer]);
  const events = receipts.sort((a,b) => a.revision - b.revision).map(event => ({ id: event.id,
    type: event.revision === 1 ? "dispatch" : transfer.status === "received" ? "receive" : "return_to_source",
    occurredAt: event.revision === 1 ? transfer.dispatchedAt : transfer.endedAt!, verified: true }));
  return dispatchCostOriginBasis(task, { source: { kind: "transfer", assetId: task.assetId, transferId: task.transferId },
    sourceHash: requestFingerprint([transfer, events]), status: transfer.status, locationIds: [transfer.fromLocationId, transfer.toLocationId],
    windowStart: transfer.dispatchedAt, windowEnd: transfer.plannedArrivalAt ?? null, items: [], occurrences: [], events, gaps: [],
    transfer: { assetId: transfer.assetId, itemGroupId: transfer.itemGroupId, fromLocationId: transfer.fromLocationId,
      toLocationId: transfer.toLocationId, revision: transfer.revision } });
}

export async function readDispatchCostsByTarget<Tx extends RentalCoreFactTransaction>(tx: Tx, contacts: RentalCoreFactContacts<Tx>,
  scope: Omit<AccountingScope, "target">, dependencies: AccountingSources<Tx>, kind: "asset" | "lot",
  targets: ReadonlyMap<string, Pick<Facts, "currency" | "itemGroupId" | "unit" | "locationId">>, observedAt: string,
  cutoffAt?: string) {
  const { tenantId, workspaceId } = scope;
  const result = new Map<string, DispatchAccountingCost>([...targets.keys()].map(id => [id,
    { costs: [], entries: [], gaps: [], versions: [], changedAt: null, locations: [], visibleSourceIds: [] }]));
  if (!targets.size) return result;
  if (!Number.isFinite(Date.parse(observedAt)) || Date.parse(observedAt) > Date.now()) throw new ConflictException("运输成本核算时点须已发生");
  if (cutoffAt !== undefined && (!Number.isFinite(Date.parse(cutoffAt)) || Date.parse(cutoffAt) > Date.parse(observedAt)))
    throw new ConflictException("运输成本登记截止须为本次观察之前的有效时点");
  const requested = sql`SELECT w.id,w.id AS target FROM jsonb_array_elements_text(${JSON.stringify([...targets.keys()])}::jsonb) w(id)`;
  const ancestry = kind === "lot" ? sql`WITH RECURSIVE subjects(id,target) AS (
    ${requested} UNION SELECT p.id,s.target FROM subjects s
      JOIN rental_operating_lots l ON l.id=s.id AND l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId}
      CROSS JOIN LATERAL jsonb_array_elements_text(l.body->'parentIds') p(id))`
    : sql`WITH subjects(id,target) AS (${requested})`;
  // 旧截止时尚待归集的凭证后来即使改为其他批次或撤销，也须参与 changedAfter 的原件变化核对。
  const priorUnassigned = cutoffAt === undefined ? sql`` : sql`OR EXISTS (
    SELECT 1 FROM (SELECT body->'after' AS body FROM rental_dispatch_cost_events
      WHERE "tenantId"=c."tenantId" AND "workspaceId"=c."workspaceId" AND id=c.id
        AND "recordedAt"<=${new Date(cutoffAt)} ORDER BY revision DESC LIMIT 1) p
    WHERE ${unassignedCost(sql`p.body`)})`;
  const pools = kind === "lot" ? sql`UNION ALL
    SELECT NULL::text AS "targetId",NULL::text AS "sourceId",c.id AS "costId",w.targets AS "poolTargets"
    FROM (SELECT "itemGroupId","locationId",array_agg(id ORDER BY id) AS targets
      FROM jsonb_to_recordset(${JSON.stringify([...targets].map(([id, target]) => ({ id,
        itemGroupId: target.itemGroupId, locationId: target.locationId })))}::jsonb) p(id text,"itemGroupId" text,"locationId" text)
      GROUP BY "itemGroupId","locationId") w
    JOIN rental_dispatch_costs c ON c."tenantId"=${tenantId} AND c."workspaceId"=${workspaceId} AND c."locationId"=w."locationId"
      AND c.body#>'{source,goods}' @> jsonb_build_array(jsonb_build_object(
        'itemGroupId',w."itemGroupId",'locationId',w."locationId",'assetId',NULL))
    LEFT JOIN LATERAL (SELECT body->'after' AS body FROM rental_dispatch_cost_events
      WHERE "tenantId"=c."tenantId" AND "workspaceId"=c."workspaceId" AND id=c.id
        AND "recordedAt"<=${new Date(observedAt)} ORDER BY revision DESC LIMIT 1) e ON true
    WHERE (e.body IS NOT NULL OR CASE WHEN pg_input_is_valid(c.body->>'recordedAt','timestamp with time zone')
      THEN (c.body->>'recordedAt')::timestamptz<=${new Date(observedAt)} ELSE true END)
      AND ((${unassignedCost(sql`e.body`)}) ${priorUnassigned})` : sql``;
  const links = await tx.$queryRaw<Array<{ targetId: string | null; sourceId: string | null; costId: string; poolTargets: string[] | null }>>(sql`
    ${ancestry} SELECT s.target AS "targetId",t."targetId" AS "sourceId",t."costId",NULL::text[] AS "poolTargets" FROM subjects s
    JOIN rental_dispatch_cost_targets t ON t."targetId"=s.id
    WHERE t."tenantId"=${tenantId} AND t."workspaceId"=${workspaceId} AND t.kind=${kind}
    ${pools} ORDER BY "targetId","costId","sourceId"`);
  const byCost = new Map<string, Set<string>>(), referencedTargets = new Set<string>();
  const linkedOrigins = new Map<string, Set<string>>();
  // 同池批次共用一份查找结果。只在内存分派待核标记，原费用和运输证据各读一次。
  for (const link of links) for (const id of link.poolTargets ?? [link.targetId]) {
    if (!id || !targets.has(id)) throw dispatchCostInvalid();
    referencedTargets.add(id);
    const affected = byCost.get(link.costId);
    if (affected) affected.add(id);
    else byCost.set(link.costId, new Set([id]));
    const key = JSON.stringify([link.costId, id]), origins = linkedOrigins.get(key);
    if (!origins) linkedOrigins.set(key, new Set(link.sourceId === null ? [] : [link.sourceId]));
    else if (link.sourceId !== null) origins.add(link.sourceId);
  }
  if (!byCost.size) return result;
  const identity = structuredClone(contacts.getRequestIdentity()), locations = structuredClone(contacts.getRequestLocationIds());
  const current = async () => {
    if (!isDeepStrictEqual(identity, contacts.getRequestIdentity()) || !isDeepStrictEqual(locations, contacts.getRequestLocationIds())
      || contacts.getRequestWorkspaceId() !== workspaceId || contacts.getRequestUserId() !== scope.actor
      || await contacts.resolveWorkspaceId(tx, tenantId) !== workspaceId) throw new ForbiddenException("运输成本核算范围已变化");
  };
  await current();
  let actor: DispatchActor;
  try { actor = dispatchActor(ACQUISITION_COST_VIEW); }
  catch (error) {
    if (!(error instanceof ForbiddenException)) throw error;
    for (const id of referencedTargets) result.get(id)!.gaps.push({ code: "transport_cost_restricted", id,
      revision: "restricted", from: null, until: null, recordedAt: null });
    await current();
    return result;
  }
  const sourceCache = new Map<string, DispatchCostBasis>();
  const visibleAssets = new Set<string>(), visibleLots = new Set<string>();
  const unavailableTargets = new Map<string, Set<string>>();
  async function verifyAssets(record: DispatchCostRecord) {
    const assetIds = [...new Set(record.shares.filter(row => row.kind === "asset" && !visibleAssets.has(row.id)).map(row => row.id))];
    for (let index = 0; index < assetIds.length; index += 100) {
      const ids = assetIds.slice(index, index + 100);
      const found = await dependencies.profiles.accountingSources(tx, tenantId, ids);
      if (found.size !== ids.length) throw new NotFoundException("运输受益资产范围不完整");
      ids.forEach(id => visibleAssets.add(id));
    }
    const lotIds = [...new Set(record.shares.filter(row => row.kind === "lot" && !visibleLots.has(row.id)).map(row => row.id))];
    for (let index = 0; index < lotIds.length; index += 100) {
      const ids = lotIds.slice(index, index + 100), found = await dependencies.lots.timeSources(tx, tenantId, ids);
      if (found.length !== ids.length) throw new NotFoundException("运输受益批次范围不完整");
      ids.forEach(id => visibleLots.add(id));
    }
  }
  async function sourceIssue(record: DispatchCostRecord) {
    try {
      dispatchCostRecordAccess(actor, record);
      await verifyAssets(record);
      const sourceKey = requestFingerprint([record.source.task, record.source.hash]);
      let basis = sourceCache.get(sourceKey);
      if (!basis) { basis = await originalBasis(tx, actor, record); sourceCache.set(sourceKey, basis); }
      if (!isDeepStrictEqual(basis, record.source)) throw new ConflictException("运输实际执行依据已变化");
      return null;
    } catch (error) {
      if (error instanceof ForbiddenException || error instanceof NotFoundException) return "transport_cost_restricted";
      if (error instanceof ConflictException) return "transport_source_unverified";
      throw error;
    }
  }
  function unavailableTarget(id: string, code: string) {
    const target = result.get(id)!, codes = unavailableTargets.get(id) ?? new Set<string>();
    if (!codes.has(code)) {
      target.gaps.push({ code, id, revision: code === "transport_cost_restricted" ? "restricted" : "unverified",
        from: null, until: null, recordedAt: null });
      target.versions.push(requestFingerprint([id, code]));
    }
    codes.add(code);
    unavailableTargets.set(id, codes);
    // 一个来源仍未核实时，登记截止比较须保留未知，其他可见费用的时点不能替代这份证据。
    target.changedAt = null;
  }
  for await (const row of costRows(tx, scope, [...byCost.keys()], observedAt)) {
    const latest = decodeDispatchCost(row), ids = byCost.get(row.id)!;
    const latestIssue = await sourceIssue(latest);
    if (latestIssue) {
      for (const id of ids) unavailableTarget(id, latestIssue);
      continue;
    }
    const version = requestFingerprint(latest);
    for (const id of ids) {
      const target = result.get(id)!;
      target.versions.push(version);
      if (!unavailableTargets.has(id) && (!target.changedAt || Date.parse(target.changedAt) < Date.parse(latest.recordedAt)))
        target.changedAt = latest.recordedAt;
    }
    if (!row.event) {
      if (Date.parse(latest.recordedAt) <= Date.parse(observedAt)) throw dispatchCostInvalid();
      continue;
    }
    const eventRow = { ...row.event, recordedAt: new Date(row.event.recordedAt) };
    const event = decodeDispatchCostEvent(scope, eventRow), record = event.after;
    if (record.revision === latest.revision ? !isDeepStrictEqual(record, latest) : !row.successor) throw dispatchCostInvalid();
    if (row.successor) {
      const next = decodeDispatchCostEvent(scope, { ...row.successor, recordedAt: new Date(row.successor.recordedAt) });
      if (!isDeepStrictEqual(next.before, record) || Date.parse(next.after.recordedAt) <= Date.parse(observedAt)) throw dispatchCostInvalid();
    }
    const issue = record.revision === latest.revision ? null : await sourceIssue(record);
    const shares = new Map(record.shares.map(share => [JSON.stringify([share.kind, share.id]), share]));
    for (const id of ids) {
      const target = result.get(id)!, subject = targets.get(id)!;
      if (issue) {
        // 原件或读权未通过时，只能确认目标存在待核成本，影响期间也随该原件一并保持未知。
        unavailableTarget(id, issue);
        continue;
      }
      const origins = linkedOrigins.get(JSON.stringify([record.id, id]))!;
      const ancestral = kind === "lot" && origins.size > 0 && (!origins.has(id) || origins.size > 1);
      const gap = (code: string) => target.gaps.push({ code, id: record.id, revision: String(record.revision),
        from: ancestral ? null : record.fields.classification.serviceFrom,
        until: ancestral ? null : record.fields.classification.serviceTo, recordedAt: record.recordedAt });
      if (origins.has(id)) target.visibleSourceIds.push(record.id);
      const share = shares.get(JSON.stringify([kind, id]));
      if (!origins.size && !share) {
        // 同型号同地点只证明可能受这笔未归集费用影响。没有原批次映射时保留缺口，绝不生成金额份额。
        if (record.status !== "reversed" && record.unassigned.reasons.length) gap("transport_allocation_pending");
        continue;
      }
      // 运输只证明当时的原批次份额。拆并不能证明该份额后来进入哪一子批，不能按整池比例填零或摊给每个后继。
      if (record.status !== "reversed" && [...origins].some(origin => origin !== id
        && shares.get(JSON.stringify(["lot", origin]))?.amount))
        target.gaps.push({ code: "transport_lot_allocation_pending", id: record.id, revision: String(record.revision),
          from: null, until: null, recordedAt: record.recordedAt });
      if (!origins.has(id) && !share) continue;
      if (record.status !== "confirmed" && record.status !== "reversed") { gap("transport_cost_pending"); continue; }
      if (!share) {
        if (record.unassigned.reasons.length || record.fields.allocationMethod === "unassigned") gap("transport_allocation_pending");
        continue;
      }
      if (share.itemGroupId !== subject.itemGroupId || share.unit !== subject.unit || record.fields.currency !== subject.currency) {
        gap("transport_cost_basis_conflict"); continue;
      }
      const taxBasis = record.fields.lines.every(line => line.includedTax !== null) ? "tax_included" as const : "unspecified" as const;
      target.locations.push({ source: "transport", sourceId: record.id, revision: String(record.revision),
        locationId: share.locationId, targetLocationId: null });
      for (const classification of ["capital", "expense"] as const) {
        if (!record.fields.classification.allocations.some(row => row.classification === classification)) continue;
        const amount = record.status === "reversed" ? 0 : share[classification];
        const cost: AssetPeriodCost = { kind: "transport", id: record.id, revision: record.revision, classification,
          amount, serviceFrom: record.fields.classification.serviceFrom, serviceTo: record.fields.classification.serviceTo,
          recordedAt: record.recordedAt, taxBasis, paid: null, outstanding: amount, status: record.status };
        target.costs.push(cost);
        if (record.status === "confirmed") target.entries.push(...costEntries(cost, scope.zone));
      }
      if (record.status === "confirmed" && record.unassigned.reasons.length) gap("transport_allocation_partial");
    }
  }
  actor.current();
  await current();
  return result;
}
