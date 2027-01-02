/** 原凭证行跨工单/运输的唯一消费键。沿原业务事务申领，更正和撤销不释放历史凭证。 */
import { ConflictException } from "@nestjs/common";
import { createHash } from "node:crypto";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import { workCostSourceKey, type ActualCostSourceLine } from "./actual-cost-source";

export async function claimActualCostSources(tx: RentalCoreFactTransaction, scope: { tenantId: string; workspaceId: string },
  ownerKind: "work_order" | "transport", ownerId: string, lines: ActualCostSourceLine[]) {
  const hashes = lines.map(line => createHash("sha256").update(workCostSourceKey(line)).digest("hex")).sort();
  // 发行前的工单确认仍以原表为权威。先核旧来源，不能因新表为空把既有凭证再归给运输。
  const legacy = await tx.$queryRaw<{ sourceHash: string; workOrderId: string }[]>(sql`
    SELECT "sourceHash","workOrderId" FROM rental_work_order_cost_sources
    WHERE "tenantId"=${scope.tenantId} AND "workspaceId"=${scope.workspaceId}
      AND "sourceHash" IN (SELECT jsonb_array_elements_text(${JSON.stringify(hashes)}::jsonb)) ORDER BY "sourceHash" FOR UPDATE`);
  if (legacy.some(row => ownerKind !== "work_order" || row.workOrderId !== ownerId))
    throw new ConflictException("该原费用凭证行已有工单确认记录");
  // 两域按同一稳定顺序一次申领整份凭证，逐行冲突必须使本次业务整体回滚。
  await tx.$executeRaw(sql`INSERT INTO rental_actual_cost_sources ("tenantId","workspaceId","sourceHash","ownerKind","ownerId")
    SELECT ${scope.tenantId},${scope.workspaceId},h.value,${ownerKind},${ownerId}
    FROM jsonb_array_elements_text(${JSON.stringify(hashes)}::jsonb) h(value) ORDER BY h.value ON CONFLICT DO NOTHING`);
  const rows = await tx.$queryRaw<{ sourceHash: string; ownerKind: string; ownerId: string }[]>(sql`
    SELECT "sourceHash","ownerKind","ownerId" FROM rental_actual_cost_sources
    WHERE "tenantId"=${scope.tenantId} AND "workspaceId"=${scope.workspaceId}
      AND "sourceHash" IN (SELECT jsonb_array_elements_text(${JSON.stringify(hashes)}::jsonb)) ORDER BY "sourceHash" FOR UPDATE`);
  if (rows.length !== hashes.length || rows.some((row,index) => row.sourceHash !== hashes[index]
    || row.ownerKind !== ownerKind || row.ownerId !== ownerId))
    throw new ConflictException("该原费用凭证行已由其他工单或运输成本确认");
}
