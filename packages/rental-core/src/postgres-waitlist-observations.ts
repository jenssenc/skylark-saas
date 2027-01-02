/** 整单匹配、原样库存与派发复核分读。只沿原修订和排队期取证，未知不清零缺件，替代可办不证明原件恢复。 */
import { sqltag as sql } from "@prisma/client/runtime/library";
import { postgresUtc } from "./postgres-utc";
import type { WaitScope, WaitTx } from "./waitlist-authority";
import type { WaitRow } from "./postgres-waitlist";
import type { WaitlistIntent } from "./waitlist";

type Sql = ReturnType<typeof sql>;
const array = (value: Sql) => sql`CASE WHEN jsonb_typeof(${value})='array' THEN ${value} ELSE '[]'::jsonb END`;

/** 新观察明示用途。旧观察只有正向缺件或原样库存/整单成功证据才可采用，空数组本身不能证明恢复。 */
export function waitOriginalStockEvidence(result: Sql, observedAt: Sql, demand: Sql) {
  const shortages = array(sql`${result}->'shortages'`), requested = array(sql`${demand}->'lines'`);
  const inventory = array(sql`${result}->'originalInventory'`);
  return sql`(jsonb_typeof(${result})='object'
    AND (${result}->>'observationScope'='demand' OR NOT (${result} ? 'observationScope'))
    AND ${result}->>'observedAt'=to_char(${observedAt},'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    AND ${result}->>'status' IN ('available','shortage','unsupported','restricted','unavailable','incomplete')
    AND jsonb_typeof(${result}->'complete')='boolean' AND jsonb_typeof(${result}->'reasons')='array'
    AND jsonb_typeof(${result}->'shortages')='array' AND jsonb_typeof(${demand}->'lines')='array' AND jsonb_array_length(${requested})>0
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${shortages}) part WHERE (
      jsonb_typeof(part->'itemGroupId')='string' AND length(part->>'itemGroupId') BETWEEN 1 AND 191
      AND jsonb_typeof(part->'reason')='string' AND length(part->>'reason')>0
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(${requested}) line WHERE line->>'lineId'=part->>'lineId')
      AND (NOT (part ? 'lineIds') OR (jsonb_typeof(part->'lineIds')='array' AND jsonb_array_length(${array(sql`part->'lineIds'`)})>0
        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${array(sql`part->'lineIds'`)}) AS affected(line_id)
          WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${requested}) line WHERE line->'lineId'=affected.line_id))))
      AND CASE WHEN NOT (part ? 'missingQuantity') THEN TRUE WHEN jsonb_typeof(part->'missingQuantity')='number'
        THEN (part->>'missingQuantity')::numeric BETWEEN 1 AND 9007199254740991
          AND trunc((part->>'missingQuantity')::numeric)=(part->>'missingQuantity')::numeric ELSE FALSE END) IS NOT TRUE)
    AND (SELECT count(*)=count(DISTINCT part->>'itemGroupId') FROM jsonb_array_elements(${shortages}) part)
    AND (jsonb_array_length(${shortages})>0
      OR (jsonb_array_length(${inventory})=jsonb_array_length(${requested})
        AND (SELECT count(*)=count(DISTINCT part->>'lineId') FROM jsonb_array_elements(${inventory}) part)
        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${inventory}) part WHERE (
          part->>'status'='satisfied' AND jsonb_typeof(part->'unit')='string' AND length(part->>'unit')>0
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(${requested}) line WHERE line->'lineId'=part->'lineId'
            AND line->'itemGroupId'=part->'itemGroupId' AND line->'quantity'=part->'quantity')) IS NOT TRUE))
      OR (${result}->'complete'='true'::jsonb AND ${result}->>'status'='available'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(${array(sql`${result}->'candidates'`)}) candidate
          WHERE candidate->>'kind'='original' AND candidate->>'observedAt'=${result}->>'observedAt'))))`;
}

type Target = { id: Sql; customerId: Sql; revision: Sql; snapshot: Sql };
function waitObservationIdentity(scope: WaitScope, target: Target, at: Sql) {
  return sql`o."tenantId"=${scope.tenantId} AND o."workspaceId"=${scope.workspaceId} AND o."intentId"=${target.id}
    AND o."customerId"=${target.customerId} AND o.revision<=${target.revision} AND o."observedAt"<=${at}`;
}
/** 沿用旧观察必须同清单、同截止、同排队期。重新查货后只核未入队机会身份时，
 * 允许本人收紧截止；原观察仍只属于旧修订，不能用于证明新清单可售。 */
export function waitObservationRevision(target: Target, purpose: "observation" | "pending_notice" = "observation") {
  const deadline = (snapshot: Sql) => purpose === "pending_notice"
    ? sql`(${snapshot}->>'expiresAt'>=${target.snapshot}->>'expiresAt') IS TRUE`
    : sql`${snapshot}->>'expiresAt'=${target.snapshot}->>'expiresAt'`;
  return sql`o.source IN ('personal','delegated','preview') AND v."occurredAt"<=o."observedAt" AND v.snapshot->>'status'='active'
      AND v.snapshot->>'queuedAt'=${target.snapshot}->>'queuedAt' AND ${deadline(sql`v.snapshot`)}
      AND v.snapshot#>'{fields,demand}'=${target.snapshot}#>'{fields,demand}'
      AND v.snapshot->>'expiresAt'>to_char(o."observedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      AND (SELECT count(*)=${target.revision}-o.revision AND COALESCE(bool_and(boundary.action<>'resume'
          AND boundary.snapshot->>'queuedAt' IS NOT DISTINCT FROM ${target.snapshot}->>'queuedAt'
          AND (${deadline(sql`boundary.snapshot`)}) IS TRUE
          ${purpose === "pending_notice" ? sql`AND boundary.action='revise' AND (boundary.snapshot->>'status'='active') IS TRUE` : sql``}
          AND boundary.snapshot#>'{fields,demand}' IS NOT DISTINCT FROM ${target.snapshot}#>'{fields,demand}'),TRUE)
        FROM rental_waitlist_revisions boundary WHERE boundary."tenantId"=o."tenantId"
        AND boundary."workspaceId"=o."workspaceId" AND boundary."intentId"=o."intentId"
        AND boundary.revision>o.revision AND boundary.revision<=${target.revision})
      AND v.snapshot->'places'=o.places AND v.snapshot->'items'=o.items
      AND v.snapshot#>>'{fields,demand,fulfillmentLocationId}'=o."locationId"`;
}
export function waitOriginalObservationSource(scope: WaitScope, target: Target, at: Sql) {
  return sql`SELECT CASE WHEN count(*) OVER (PARTITION BY o."observedAt")=1 THEN jsonb_build_object(
      'observedAt',o.result->'observedAt','status',o.result->'status','shortages',o.result->'shortages','reasons',o.result->'reasons') END AS result
    FROM rental_waitlist_observations o JOIN rental_waitlist_revisions v ON v."tenantId"=o."tenantId"
      AND v."workspaceId"=o."workspaceId" AND v."intentId"=o."intentId" AND v.revision=o.revision
    WHERE ${waitObservationIdentity(scope, target, at)} AND ${waitObservationRevision(target)}
      AND ${waitOriginalStockEvidence(sql`o.result`, sql`o."observedAt"`, sql`v.snapshot#>'{fields,demand}'`)}
    ORDER BY o."observedAt" DESC,o.id LIMIT 1`;
}

/** 失败尝试也属于整单观察。旧单方案成功与未查全结构相同时不猜用途，不跳过它回退到更早的成功状态。 */
export function waitMatchObservationSource(scope: WaitScope, target: Target, at: Sql) {
  const demand = sql`v.snapshot#>'{fields,demand}'`;
  const inventory = array(sql`o.result->'originalInventory'`), requested = array(sql`${demand}->'lines'`);
  const legacyInventory = sql`jsonb_array_length(${inventory})=jsonb_array_length(${requested}) AND jsonb_array_length(${requested})>0
    AND (SELECT count(*)=count(DISTINCT part->>'lineId') FROM jsonb_array_elements(${inventory}) part)
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${inventory}) part WHERE (
      part->>'status' IN ('satisfied','blocked','unknown') AND EXISTS (SELECT 1 FROM jsonb_array_elements(${requested}) line
        WHERE line->'lineId'=part->'lineId' AND line->'itemGroupId'=part->'itemGroupId' AND line->'quantity'=part->'quantity')) IS NOT TRUE)`;
  const verified = sql`${waitObservationRevision(target)} AND jsonb_typeof(o.result)='object'
    AND o.result->>'observedAt'=to_char(o."observedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    AND o.result->>'status' IN ('available','shortage','unsupported','restricted','unavailable','incomplete')
    AND jsonb_typeof(o.result->'complete')='boolean' AND jsonb_typeof(o.result->'reasons')='array'
    -- 显式限定数组元素，避免被外层修订表的 reason 文本列遮蔽。
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${array(sql`o.result->'reasons'`)}) AS reasons(item)
      WHERE jsonb_typeof(reasons.item)<>'string')
    AND (o.result->>'observationScope'='demand' OR (NOT (o.result ? 'observationScope')
      AND (o.result->'complete'='true'::jsonb OR (${legacyInventory})
        OR ${waitOriginalStockEvidence(sql`o.result`, sql`o."observedAt"`, demand)})))`;
  // 只需读最近两份潜在整单原件，就能发现最新同毫秒冲突。UUID 只用于稳定取行，不裁定哪份结果获胜。
  return sql`SELECT CASE WHEN e.verified IS TRUE AND count(*) OVER (PARTITION BY e."observedAt")=1 THEN jsonb_build_object(
      'revision',e.revision,'observedAt',e.result->'observedAt','status',e.result->'status','complete',e.result->'complete','reasons',e.result->'reasons') END AS result,
    CASE WHEN e.verified IS TRUE AND count(*) OVER (PARTITION BY e."observedAt")=1 THEN 'observed' ELSE 'unknown' END AS state,
    e.id AS "observationId",e.source,e.result->>'noticeAfter' AS "noticeAfter"
    FROM (SELECT o.id,o.revision,o."observedAt",o.result,o.source,${verified} AS verified
      FROM rental_waitlist_observations o LEFT JOIN rental_waitlist_revisions v ON v."tenantId"=o."tenantId"
        AND v."workspaceId"=o."workspaceId" AND v."intentId"=o."intentId" AND v.revision=o.revision
      WHERE ${waitObservationIdentity(scope, target, at)}
      -- 已证实属于旧排队期的记录可排除；缺失修订或清单字段不等于旧期，必须保留为未知候选。
      AND NOT EXISTS (SELECT 1 FROM rental_waitlist_revisions boundary WHERE boundary."tenantId"=o."tenantId"
        AND boundary."workspaceId"=o."workspaceId" AND boundary."intentId"=o."intentId"
        AND boundary.revision BETWEEN o.revision AND ${target.revision} AND (
          boundary.action='resume' AND boundary.revision>o.revision
          OR boundary.snapshot->>'queuedAt'<>${target.snapshot}->>'queuedAt'
          OR boundary.snapshot->>'expiresAt'<>${target.snapshot}->>'expiresAt'
          OR jsonb_typeof(boundary.snapshot#>'{fields,demand}')='object'
            AND boundary.snapshot#>'{fields,demand}'<>${target.snapshot}#>'{fields,demand}'))
      AND o.result->>'observationScope' IS DISTINCT FROM 'candidate' ORDER BY o."observedAt" DESC,o.id LIMIT 2) e
    ORDER BY e."observedAt" DESC,e.id LIMIT 1`;
}

type ObservationView = Pick<WaitlistIntent,"lastObservation" | "lastMatch" | "lastMatchState"> & {
  /** 仅读口内部定位原预览，不对外传观察 ID 或内部节流原件。 */
  matchEvidence?: { observationId: string; source: string; noticeAfter: string | null };
};
/** 仅对已经过当前读权核定的页成批取两类原件。没有原样库存也保留真实整单失败，不信旧摘要里的空缺量。 */
export async function readWaitObservationViews(tx: WaitTx, scope: WaitScope, rows: readonly WaitRow[], at: Date) {
  const result = new Map<string, ObservationView>();
  if (!rows.length) return result;
  const targets = rows.map(row => ({ id: row.id, customerId: row.customerId, revision: row.revision,
    snapshot: { queuedAt: row.queuedAt.toISOString(), expiresAt: row.expiresAt.toISOString(), fields: row.fields } }));
  const target = { id: sql`t.id`, customerId: sql`t."customerId"`, revision: sql`t.revision`, snapshot: sql`t.snapshot` };
  const observations = await tx.$queryRaw<Array<{ id: string; original: WaitlistIntent["lastObservation"] | null;
    matched: WaitlistIntent["lastMatch"] | null; state: WaitlistIntent["lastMatchState"];
    observationId: string | null; source: string | null; noticeAfter: string | null }>>(sql`
    SELECT t.id,original.result AS original,matched.result AS matched,COALESCE(matched.state,'not_observed') AS state,
      matched."observationId",matched.source,matched."noticeAfter"
    FROM jsonb_to_recordset(CAST(${JSON.stringify(targets)} AS JSONB))
      t(id text,"customerId" text,revision integer,snapshot jsonb)
    LEFT JOIN LATERAL (${waitOriginalObservationSource(scope, target, postgresUtc(at))}) original ON TRUE
    LEFT JOIN LATERAL (${waitMatchObservationSource(scope, target, postgresUtc(at))}) matched ON TRUE`);
  for (const row of observations) result.set(row.id, { lastObservation: row.original ?? undefined,
    lastMatch: row.matched ?? undefined, lastMatchState: row.state,
    matchEvidence: row.state === "observed" && row.observationId && row.source
      ? { observationId: row.observationId, source: row.source, noticeAfter: row.noticeAfter } : undefined });
  return result;
}
