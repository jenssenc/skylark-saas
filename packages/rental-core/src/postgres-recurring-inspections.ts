/** 只在原单已整单交回且另有检查费用时，核实已结清的租金期次是否仍有独立依据。
 * 不读材料、客户说明或经办人，不给未分配款指定用途，也不改变收款、催收或更正许可。 */
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { sumMoney } from "./money";
import { chargeFields, inspectionChargeBasis, inspectionChargeNet } from "./postgres-inspection-claim-sources-review";
import type { CycleScope, CycleTx } from "./postgres-recurring-source";

const source = z.object({
  ruleVersion: z.string().min(1),
  fees: z.array(chargeFields).min(1),
  decisions: z.array(inspectionChargeBasis.extend({ code: z.string().min(1), confirmed: z.literal(true) })).min(1)
});

export async function onlyConfirmedInspectionFees(tx: CycleTx, scope: CycleScope, orderId: string,
  returnedAt: Date, scheduled: number, current: number) {
  // 归还时原应付和全部非损坏行须不变。仅凭差额相等不能排除换货、迟还或其他费用变动。
  const rows = await tx.$queryRaw<unknown[]>(sql`
    SELECT o."ruleVersion", charges.fees, (
      SELECT jsonb_agg(jsonb_build_object(
        'code','damage:'||o.id||':'||i.id||':'||(x.ordinality-1)::text,
        'reviewStatus',x.value->'reviewStatus','liability',x.value->'liability',
        'waiverDecision',x.value->'waiverDecision','approvedChargeAmount',x.value->'approvedChargeAmount',
        'assessedDamageAmount',x.value->'assessedDamageAmount',
        'confirmed',x.value->>'reviewStatus'='approved' AND x.value->>'customerResponseStatus'='confirmed'
          AND x.value#>>'{customerResponseHistory,-1,decision}'='confirmed'
          AND x.value#>>'{customerResponseHistory,-1,respondedAt}'=x.value->>'customerRespondedAt'
          AND nullif(trim(x.value->>'reviewReason'),'') IS NOT NULL AND x.value->>'reviewedAt' IS NOT NULL,
        'adjustmentHistory',CASE WHEN NOT (x.value ? 'adjustmentHistory') THEN '[]'::jsonb
          WHEN jsonb_typeof(x.value->'adjustmentHistory')='array' THEN (
            SELECT coalesce(jsonb_agg(jsonb_build_object('fromAmount',a.value->'fromAmount','toAmount',a.value->'toAmount')
              ORDER BY a.ordinality),'[]'::jsonb) FROM jsonb_array_elements(x.value->'adjustmentHistory') WITH ORDINALITY a) END))
      FROM rental_inspection_records i CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(i.exceptions)='array' THEN i.exceptions END) WITH ORDINALITY x
      WHERE i."tenantId"=o."tenantId" AND i."workspaceId"=o."workspaceId" AND i."orderId"=o.id
        AND x.value->'approvedChargeAmount' <> '0'::jsonb) AS decisions
    FROM rental_orders o JOIN rental_order_idempotency_records r ON r."tenantId"=o."tenantId" AND r."workspaceId"=o."workspaceId"
      AND r."orderId"=o.id AND r.status='succeeded' AND r.action='order.inspection'
    CROSS JOIN LATERAL (SELECT jsonb_agg(l.value ORDER BY l.ordinality) FILTER (WHERE l.value->>'type' IS DISTINCT FROM 'damage') AS prior,
      jsonb_agg(jsonb_build_object('code',l.value->'code','type',l.value->'type','amount',l.value->'amount',
        'sourceVersion',l.value->'sourceVersion') ORDER BY l.ordinality) FILTER (WHERE l.value->>'type'='damage') AS fees
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(o."chargeLines")='array' THEN o."chargeLines" END) WITH ORDINALITY l) charges
    WHERE o."tenantId"=${scope.tenantId} AND o."workspaceId"=${scope.workspaceId} AND o.id=${orderId}
      AND r.response#>>'{order,status}'='settling' AND r.response#>>'{inspection,stage}'='return'
      AND r.response#>>'{order,updatedAt}'=${returnedAt.toISOString()} AND r.response#>'{order,chargeLines}'=charges.prior
      AND r.response#>'{order,finalPayableAmount}'=to_jsonb(${scheduled}::numeric) LIMIT 2`);
  const basis = rows.length === 1 && source.safeParse(rows[0]).data;
  if (!basis) return false;
  const byCode = new Map<string, typeof basis.fees>();
  for (const fee of basis.fees) {
    const code = fee.code.split(":adjustment:")[0];
    const group = byCode.get(code) ?? [];
    group.push(fee);
    byCode.set(code, group);
  }
  const amounts = [scheduled];
  for (const entry of basis.decisions) {
    const lines = byCode.get(entry.code);
    if (!lines) return false;
    const net = inspectionChargeNet(entry, entry.code, lines, basis.ruleVersion);
    if (net === null || net <= 0) return false;
    amounts.push(net);
    byCode.delete(entry.code);
  }
  return byCode.size === 0 && sumMoney(amounts) === current;
}
