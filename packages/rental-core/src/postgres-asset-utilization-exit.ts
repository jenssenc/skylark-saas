/** 单件与批次共用的实物退出来源。只核审批及交接原件，后续收款修订不改变经营终点。 */
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { ExitRow } from "./postgres-asset-exit-storage";

export type UtilizationExitAccess = Pick<ExitRow, "locationId" | "targetLocationId" | "createdBy">;

// 保留失配的交接行，供调用方报告冲突。原件时间列存 UTC，JSON 的时点由审批和交接入口规范为 ISO。
export const utilizationExitSource = sql`FROM rental_asset_exit_dispositions d
  LEFT JOIN rental_asset_exits x ON x."tenantId"=d."tenantId" AND x."workspaceId"=d."workspaceId" AND x.id=d."exitId"
    AND x.kind=CASE WHEN d."assetId" IS NOT NULL THEN 'asset' ELSE 'lot' END
    AND x."targetId"=coalesce(d."assetId",d."lotId") AND x.status='disposed' AND x.quantity=d.quantity
    AND x.revision>=d.revision AND d.revision=d."approvalRevision"+1
    AND EXISTS (
      SELECT 1 FROM rental_asset_exit_events approval JOIN rental_asset_exit_events handover
        ON handover."tenantId"=approval."tenantId" AND handover."workspaceId"=approval."workspaceId"
        AND handover."exitId"=approval."exitId" AND handover.revision=d.revision AND handover.action='dispose'
      WHERE approval."tenantId"=d."tenantId" AND approval."workspaceId"=d."workspaceId" AND approval."exitId"=d."exitId"
        AND approval.revision=d."approvalRevision" AND approval.action='approve' AND approval."recordedBy"<>x."createdBy"
        AND approval."recordedAt"<=d."handedOverAt" AND handover."recordedAt"=d."recordedAt" AND handover."recordedBy"=d."recordedBy"
        AND approval.body #> '{after,approval}'=x.body->'approval' AND handover.body #> '{after,approval}'=x.body->'approval'
        AND handover.body #> '{after,disposition}'=x.body->'disposition'
        AND x.body->'approval' @> jsonb_build_object('revision',approval.revision,'approvedBy',approval."recordedBy",
          'approvedAt',to_char(approval."recordedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
        AND CASE WHEN pg_input_is_valid(x.body #>> '{approval,validUntil}','timestamp with time zone')
          THEN (x.body #>> '{approval,validUntil}')::timestamptz > (d."recordedAt" AT TIME ZONE 'UTC') ELSE false END
        AND x.body->'disposition' @> jsonb_build_object('revision',d.revision,'quantity',d.quantity,'recordedBy',d."recordedBy",
          'sourceType',CASE WHEN d."assetId" IS NOT NULL THEN 'asset_history' ELSE 'stock_ledger' END,
          'recordedAt',to_char(d."recordedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'sourceId',coalesce(d."assetHistoryId",d."stockLedgerEntryId"),'evidenceReference',d."evidenceReference",
          'handedOverAt',to_char(d."handedOverAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
    )`;
