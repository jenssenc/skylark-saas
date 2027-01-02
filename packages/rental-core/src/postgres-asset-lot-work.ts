/** 只核对批次工单归属。金额及工单范围仍由原成本读口裁定，其他数量工单继续按库存池列待核。 */
import { ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { PreventiveDue } from "./preventive-maintenance";
import type { PreventiveAction } from "./postgres-preventive-work";
import { lotTrails } from "./postgres-preventive-lot";
import { requestFingerprint } from "./postgres-idempotency";

type Work = { id: string; group: string; location: string; status: string; quantity: number;
  workNo: string; type: string; reviewedBy: string | null; reviewedAt: Date | null; updatedAt: Date };
type Arrangement = { id: string; cycleId: string; planId: string; projectId: string; generation: number;
  lotId: string; location: string; unit: string; group: string; observation: PreventiveDue; digest: string;
  revision: number; event: PreventiveAction; eventDigest: string };
export interface LotWorkOrigin { id: string; lotId: string; sourceHash: string | null; version: string }
const invalid = () => new ServiceUnavailableException("批次养护费用与原安排、验收数量或库存凭证不一致");

export async function lotWorkOrigins(tx: RentalCoreFactTransaction, scope: { tenantId: string; workspaceId: string }, works: Work[]) {
  const result = new Map<string, LotWorkOrigin>();
  if (!works.length) return result;
  const { tenantId, workspaceId } = scope;
  const byId = new Map(works.map(work => [work.id, work]));
  const rows = await tx.$queryRaw<Arrangement[]>(sql`SELECT a."workOrderId" AS id,a."cycleId",a.revision,a.body AS event,
      a.digest AS "eventDigest",c."planId",c."projectId",c.generation,c."targetId" AS "lotId",c."locationId" AS location,
      c.observation,c.digest,b.body->>'unit' AS unit,b."itemGroupId" AS "group"
    FROM rental_preventive_actions a JOIN rental_preventive_cycles c ON c."tenantId"=a."tenantId"
      AND c."workspaceId"=a."workspaceId" AND c."cycleId"=a."cycleId" AND c.kind='lot'
    LEFT JOIN rental_operating_lots b ON b."tenantId"=c."tenantId" AND b."workspaceId"=c."workspaceId"
      AND b.id=c."targetId" AND b."locationId"=c."locationId"
    WHERE a."tenantId"=${tenantId} AND a."workspaceId"=${workspaceId} AND a.action='arrange'
      AND a."workOrderId" IN (SELECT jsonb_array_elements_text(${JSON.stringify([...byId.keys()])}::jsonb))`);
  const trails = await lotTrails(tx, scope, [...new Set(rows.map(row => row.cycleId))]);
  for (const row of rows) {
    const { id, lotId, cycleId, event, observation } = row;
    const work = byId.get(id), trail = trails.get(cycleId);
    if (!work || !trail || result.has(id) || work.group !== row.group || work.location !== row.location
      || !observation?.target || requestFingerprint(observation) !== row.digest || observation.cycleId !== cycleId
      || observation.target.kind !== "lot" || observation.target.id !== lotId || observation.target.locationId !== work.location
      || observation.target.itemGroupId !== work.group || observation.target.unit !== row.unit || trail.progress.lotId !== lotId
      || cycleId !== requestFingerprint([tenantId, workspaceId, row.planId, row.projectId, "lot", lotId, row.generation])
      || !event || requestFingerprint(event) !== row.eventDigest || event.cycleId !== cycleId || event.workOrderId !== id
      || event.revision !== row.revision || event.result !== null || event.controlId !== null) throw invalid();
    // 重排沿用原先隔离的余量。只认本工单实际放回的数量，不能将此前取消工单的验收计入本单。
    let assigned = trail.progress.quantity, released = 0;
    const moves = [];
    for (const move of trail.moves.values()) {
      if (move.event.revision < row.revision) assigned = move.progress.remainingQuantity;
      if (move.event.workOrderId !== id) continue;
      if (move.event.revision < row.revision) throw invalid();
      released += move.event.result?.quantity ?? 0;
      moves.push(move.ledgerId);
    }
    if (assigned !== work.quantity || released > assigned || (work.status === "completed") !== (released === assigned)) throw invalid();
    const sourceHash = work.status === "completed" && work.reviewedAt && work.reviewedBy ? requestFingerprint({ workOrderId: id,
      workNo: work.workNo, type: work.type, quantity: work.quantity, assetId: null, itemGroupId: work.group, locationId: work.location,
      reviewedAt: work.reviewedAt.toISOString(), reviewedBy: work.reviewedBy, updatedAt: work.updatedAt.toISOString() }) : null;
    result.set(id, { id, lotId, sourceHash, version: requestFingerprint([row.digest, row.eventDigest, sourceHash, moves]) });
  }
  return result;
}
