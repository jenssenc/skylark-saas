/** 候补补扫、实际转化和周期账期共用的原变更凭证。调用方按租户、空间、原单、动作及幂等键
 * 关联已成功的原收据和已生效的变更 c；这里只核原件，不用今天的订单快照解释当时的释放或核减。 */
import { sqltag as sql } from "@prisma/client/runtime/library";

type Sql = ReturnType<typeof sql>;
export function orderChangeReceipt(response: Sql, customerId: Sql | string, quoteId: Sql | string) {
  return sql`(c.request->'customerConfirmed'='true'::jsonb AND c.request->>'type'=c.type
    AND c.status='applied' AND c."appliedAt">=c."requestedAt"
    AND ${response}#>>'{order,id}'=c."orderId" AND ${response}#>>'{order,tenantId}'=c."tenantId"
    AND ${response}#>>'{order,customerId}'=${customerId} AND ${response}#>>'{order,quoteId}'=${quoteId}
    AND ${response}#>>'{change,id}'=c.id AND ${response}#>>'{change,type}'=c.type AND ${response}#>>'{change,status}'=c.status
    AND ${response}#>>'{change,orderId}'=c."orderId" AND ${response}#>>'{change,tenantId}'=c."tenantId"
    AND ${response}#>>'{change,workspaceId}'=c."workspaceId" AND ${response}#>>'{change,idempotencyKey}'=c."idempotencyKey"
    AND ${response}#>'{change,sequence}'=to_jsonb(c.sequence) AND ${response}#>'{change,request}'=c.request
    AND ${response}#>'{change,beforeSnapshot}'=c."beforeSnapshot" AND ${response}#>'{change,afterSnapshot}'=c."afterSnapshot"
    AND ${response}#>'{change,diff}'=c.diff AND ${response}#>>'{change,appliedAt}'=to_char(c."appliedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    AND ${response}#>'{change,additionalAmount}'=to_jsonb(c."additionalAmount") AND ${response}#>'{change,refundAmount}'=to_jsonb(c."refundAmount")
    AND ${response}#>'{change,depositDelta}'=to_jsonb(c."depositDelta") AND ${response}#>'{change,preAuthDelta}'=to_jsonb(c."preAuthDelta"))`;
}
