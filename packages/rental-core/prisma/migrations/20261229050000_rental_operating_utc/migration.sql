-- 旧写入把带时区参数交给无时区列，由连接时区隐式投影。只认原 UTC 或已复现的上海投影。
-- 锁住受影响的正文、历史与派生索引，逐对象核完整修订链。原件、数量、状态和操作收据一律保留。
BEGIN;
LOCK TABLE rental_asset_operating_profiles, rental_asset_operating_profile_events,
  rental_operating_lots, rental_operating_lot_events, rental_operating_lot_roots, rental_operating_lot_portions,
  rental_fixed_compositions, rental_fixed_composition_events, rental_fixed_composition_members
  IN SHARE ROW EXCLUSIVE MODE;

WITH heads (family, tenant, space, object_id, head_revision, head_body, creator, updated) AS (
  SELECT 'asset', p."tenantId", p."workspaceId", p."assetId", p.revision, p.body, NULL, p."updatedAt"
  FROM rental_asset_operating_profiles p
  JOIN rental_assets a ON a."tenantId" = p."tenantId" AND a."workspaceId" = p."workspaceId" AND a.id = p."assetId"
  UNION ALL
  SELECT 'lot', l."tenantId", l."workspaceId", l.id, l.revision, l.body, l."createdBy", NULL
  FROM rental_operating_lots l
  JOIN rental_item_groups g ON g."tenantId" = l."tenantId" AND g."workspaceId" = l."workspaceId" AND g.id = l."itemGroupId"
  JOIN rental_fulfillment_locations f ON f."tenantId" = l."tenantId" AND f."workspaceId" = l."workspaceId" AND f.id = l."locationId"
  WHERE l.body @> jsonb_build_object('itemGroupId', l."itemGroupId", 'locationId', l."locationId", 'quantity', l.quantity)
  UNION ALL
  SELECT 'composition', c."tenantId", c."workspaceId", c.id, c.revision, c.body, c."createdBy", NULL
  FROM rental_fixed_compositions c WHERE c.body->>'status' = c.status
),
events (family, tenant, space, object_id, revision, event, stored) AS (
  SELECT 'asset', "tenantId", "workspaceId", "assetId", revision, body, "createdAt" FROM rental_asset_operating_profile_events
  UNION ALL
  SELECT 'lot', "tenantId", "workspaceId", "lotId", revision, body, NULL FROM rental_operating_lot_events
  UNION ALL
  SELECT 'composition', "tenantId", "workspaceId", "compositionId", revision, body, NULL FROM rental_fixed_composition_events
),
-- 批次拆并的第二版沿用初次登记人和登记时间，本次操作人、操作时间取自事件本身。
images AS (
  SELECT e.*, event->'after' AS image, event->>'action' AS action,
    CASE WHEN family = 'lot' THEN event->>'recordedAt' ELSE event#>>'{after,recordedAt}' END AS recorded_text,
    event#>>'{after,effectiveFrom}' AS start_text
  FROM events e
),
instants AS (
  SELECT i.*,
    CASE WHEN recorded_text ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}Z$'
      AND pg_input_is_valid(recorded_text, 'timestamptz') THEN recorded_text::timestamptz END AS recorded_at,
    CASE WHEN start_text ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]+)?(Z|[+-][0-9]{2}:?[0-9]{2})$'
      AND pg_input_is_valid(start_text, 'timestamptz') THEN start_text::timestamptz END AS starts_at
  FROM images i
),
timeline AS (
  SELECT i.*, lag(image) OVER chain AS previous, lag(recorded_at) OVER chain AS previous_at,
    lead(recorded_at) OVER chain AS next_at,
    count(*) OVER (PARTITION BY family, object_id) AS revision_count
  FROM instants i WINDOW chain AS (PARTITION BY family, tenant, space, object_id ORDER BY revision)
),
-- 主键保证各修订唯一。缺号、多出修订、前后像断开或头部不一致，均排除整个对象。
verified AS (
  SELECT t.family, t.tenant, t.space, t.object_id
  FROM timeline t JOIN heads h USING (family, tenant, space, object_id)
  GROUP BY t.family, t.tenant, t.space, t.object_id
  HAVING count(*) = max(h.head_revision) AND max(t.revision) = max(h.head_revision) AND count(*) = max(t.revision_count)
    AND bool_and((
      t.image @> jsonb_build_object('tenantId', t.tenant, 'workspaceId', t.space, 'revision', t.revision,
        CASE WHEN t.family = 'asset' THEN 'assetId' ELSE 'id' END, t.object_id)
      AND (t.revision <> h.head_revision OR t.image = h.head_body)
      AND t.event->'before' = coalesce(t.previous, 'null'::jsonb)
      AND jsonb_typeof(t.event->'operationId') = 'string' AND t.event->>'operationId' ~ '^[A-Za-z0-9_-]{1,128}$'
      AND jsonb_typeof(t.event->'reason') = 'string' AND length(btrim(t.event->>'reason')) BETWEEN 1 AND 500
      AND jsonb_typeof(t.image->'recordedBy') = 'string' AND t.image->>'recordedBy' ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$'
      AND t.starts_at <= t.recorded_at AND (t.revision = 1 OR t.recorded_at >= t.previous_at)
      AND CASE t.family
        WHEN 'asset' THEN
          t.stored IN (t.recorded_at AT TIME ZONE 'UTC', t.recorded_at AT TIME ZONE 'Asia/Shanghai')
          AND (t.revision <> h.head_revision OR h.updated IN (t.recorded_at AT TIME ZONE 'UTC', t.recorded_at AT TIME ZONE 'Asia/Shanghai'))
        WHEN 'lot' THEN
          t.image->>'recordedBy' = h.creator AND t.image->>'updatedAt' = t.recorded_text
          AND jsonb_typeof(t.event->'recordedBy') = 'string' AND t.event->>'recordedBy' ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$'
          AND jsonb_typeof(t.image->'parentIds') = 'array'
          AND jsonb_typeof(t.image->'childIds') = 'array' AND jsonb_typeof(t.image->'portions') = 'array'
          AND CASE WHEN t.revision = 1 THEN
            t.event->>'recordedBy' = h.creator AND t.image->>'recordedAt' = t.recorded_text
            AND t.image->'effectiveTo' = 'null'::jsonb AND t.image->'childIds' = '[]'::jsonb
            AND CASE WHEN t.image->'parentIds' = '[]'::jsonb THEN t.action = 'register'
              ELSE t.action = 'restructure' AND t.start_text = t.recorded_text END
          ELSE t.action = 'restructure' AND t.image->'childIds' <> '[]'::jsonb
            AND t.image = (t.previous || jsonb_build_object('revision', 2, 'childIds', t.image->'childIds',
              'effectiveTo', t.recorded_text, 'updatedAt', t.recorded_text)) END
        WHEN 'composition' THEN
          t.image->>'createdBy' = h.creator AND t.image->'createdAt' = h.head_body->'createdAt'
          AND CASE WHEN jsonb_typeof(t.image->'members') = 'array' THEN jsonb_array_length(t.image->'members') BETWEEN 1 AND 30 END
          AND CASE WHEN t.action = 'close' THEN
            t.revision = h.head_revision AND t.previous->>'status' = 'active'
            AND t.image = (t.previous || jsonb_build_object('revision', t.revision, 'status', 'closed',
              'effectiveTo', t.recorded_text, 'recordedAt', t.recorded_text, 'recordedBy', t.image->'recordedBy'))
          ELSE t.image->>'status' = 'active' AND t.image->'effectiveTo' = 'null'::jsonb
            AND CASE WHEN t.revision = 1 THEN t.action = 'register' AND t.image->>'recordedBy' = h.creator
              AND t.image->>'createdAt' = t.recorded_text
            ELSE t.action = 'revise' AND t.previous->>'status' = 'active' AND t.start_text = t.recorded_text END
          END
      END
    ) IS TRUE)
),
proven AS MATERIALIZED (
  SELECT t.* FROM timeline t JOIN verified v USING (family, tenant, space, object_id)
),
-- 每份原接收根、批次份额与冻结正文逐笔相符，原量与份额之和相同。
lot_basis AS (
  SELECT l.*, r.starts_at, CASE WHEN l.revision = 2 THEN r.recorded_at END AS ends_at
  FROM rental_operating_lots l JOIN proven r ON r.family = 'lot' AND r.tenant = l."tenantId" AND r.space = l."workspaceId"
    AND r.object_id = l.id AND r.revision = l.revision
  WHERE l."effectiveFrom" IN (r.starts_at AT TIME ZONE 'UTC', r.starts_at AT TIME ZONE 'Asia/Shanghai')
    AND ((l.revision = 1 AND l."effectiveTo" IS NULL) OR (l.revision = 2 AND l."effectiveTo" IN
      (r.recorded_at AT TIME ZONE 'UTC', r.recorded_at AT TIME ZONE 'Asia/Shanghai')))
    AND (SELECT count(*) BETWEEN 1 AND 30 AND count(*) = CASE WHEN jsonb_typeof(l.body->'portions') = 'array'
          THEN jsonb_array_length(l.body->'portions') END
        AND sum(p.quantity) = l.quantity AND bool_and((
          l.body->'portions' @> jsonb_build_array(jsonb_build_object('rootId', p."rootId", 'quantity', p.quantity))
          AND root.quantity >= p.quantity AND root.body @> jsonb_build_object('id', p."rootId", 'tenantId', p."tenantId",
            'workspaceId', p."workspaceId", 'quantity', root.quantity, 'source', jsonb_build_object(
              'acquisitionId', root."acquisitionId", 'claimId', root."claimId", 'itemGroupId', l."itemGroupId",
              'locationId', l."locationId", 'unit', l.body->'unit', 'currency', l.body->'currency'))
          AND (l.body->'parentIds' <> '[]'::jsonb OR (root.id = l.id AND root.quantity = l.quantity
            AND root.body->>'recordedBy' = l."createdBy" AND root.body->'recordedAt' = l.body->'recordedAt'
            AND CASE WHEN root.body#>>'{source,receiptRecordedAt}' ~ '(Z|[+-][0-9]{2}:?[0-9]{2})$'
                AND pg_input_is_valid(root.body#>>'{source,receiptRecordedAt}', 'timestamptz')
              THEN (root.body#>>'{source,receiptRecordedAt}')::timestamptz <= r.starts_at END))
        ) IS TRUE)
      FROM rental_operating_lot_portions p LEFT JOIN rental_operating_lot_roots root ON root."tenantId" = p."tenantId"
        AND root."workspaceId" = p."workspaceId" AND root.id = p."rootId"
      WHERE p."tenantId" = l."tenantId" AND p."workspaceId" = l."workspaceId" AND p."lotId" = l.id)
),
-- 同一拆并动作的父批次第二版与全部子批次第一版，按原操作、经办人、交接时刻互证。
changes AS (
  SELECT e.tenant, e.space, e.object_id, e.revision, e.image, e.recorded_at,
    e.event->>'recordedBy' AS actor, e.event->>'operationId' AS operation_id
  FROM proven e JOIN lot_basis b ON b."tenantId" = e.tenant AND b."workspaceId" = e.space AND b.id = e.object_id
  WHERE e.family = 'lot' AND e.action = 'restructure'
),
transitions AS (
  SELECT tenant, space, actor, operation_id, recorded_at,
    jsonb_agg(object_id) FILTER (WHERE revision = 2) AS parents,
    jsonb_agg(object_id) FILTER (WHERE revision = 1) AS children
  FROM changes GROUP BY tenant, space, actor, operation_id, recorded_at
  HAVING count(*) FILTER (WHERE revision = 1) BETWEEN 1 AND 10 AND count(*) FILTER (WHERE revision = 2) BETWEEN 1 AND 10
    AND count(*) > 2 AND count(DISTINCT jsonb_build_array(image->'itemGroupId', image->'locationId',
      image->'unit', image->'currency', image->'owner')) = 1
),
unbalanced AS (
  SELECT c.tenant, c.space, c.actor, c.operation_id, c.recorded_at
  FROM changes c JOIN rental_operating_lot_portions p ON p."tenantId" = c.tenant AND p."workspaceId" = c.space AND p."lotId" = c.object_id
  GROUP BY c.tenant, c.space, c.actor, c.operation_id, c.recorded_at, p."rootId"
  HAVING sum(CASE WHEN c.revision = 2 THEN p.quantity ELSE -p.quantity END) <> 0
),
matched_changes AS (
  SELECT tenant, space, actor, operation_id, recorded_at FROM changes JOIN transitions
    USING (tenant, space, actor, operation_id, recorded_at)
  LEFT JOIN unbalanced u USING (tenant, space, actor, operation_id, recorded_at)
  WHERE u.operation_id IS NULL
  GROUP BY tenant, space, actor, operation_id, recorded_at
  HAVING bool_and((CASE WHEN revision = 2 THEN image->'childIds' @> children
      AND jsonb_array_length(image->'childIds') = jsonb_array_length(children)
    ELSE image->'parentIds' @> parents AND jsonb_array_length(image->'parentIds') = jsonb_array_length(parents) END) IS TRUE)
),
lots AS (
  SELECT b.* FROM lot_basis b WHERE NOT EXISTS (
    SELECT 1 FROM changes c LEFT JOIN matched_changes m USING (tenant, space, actor, operation_id, recorded_at)
    WHERE c.tenant = b."tenantId" AND c.space = b."workspaceId" AND c.object_id = b.id AND m.operation_id IS NULL)
),
-- 成员只有登记与重组产生的版本。区间终点由下一次重组或关闭的原登记时刻给出。
expected_members AS (
  SELECT e.tenant, e.space, e.object_id, e.revision, e.starts_at, e.next_at, e.recorded_at, member->'source' AS source,
    member->'quantity' AS quantity, count(*) OVER (PARTITION BY e.tenant, e.space, e.object_id) AS expected_count,
    count(*) OVER (PARTITION BY e.tenant, e.space, e.object_id, e.revision, member#>>'{source,kind}', member#>>'{source,id}') AS copies
  FROM proven e CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN e.family = 'composition' THEN e.image->'members' END) AS m(member)
  WHERE e.family = 'composition' AND e.action <> 'close'
),
indexed_members AS (
  SELECT m.*, count(*) OVER (PARTITION BY "tenantId", "workspaceId", "compositionId") AS actual_count
  FROM rental_fixed_composition_members m
),
matching_members AS (
  SELECT e.*, m."memberId", m.kind, m."locationId"
  FROM expected_members e JOIN indexed_members m ON m."tenantId" = e.tenant AND m."workspaceId" = e.space
    AND m."compositionId" = e.object_id AND m.revision = e.revision AND m.kind = e.source->>'kind'
    AND m."memberId" = e.source->>'id' AND m."locationId" = e.source->>'locationId' AND to_jsonb(m.quantity) = e.quantity
  JOIN proven s ON s.tenant = e.tenant AND s.space = e.space AND s.family = m.kind AND s.object_id = m."memberId"
    AND to_jsonb(s.revision) = e.source->'revision' AND s.image->'recordedAt' = e.source->'sourceRecordedAt'
    AND s.image->'effectiveFrom' = e.source->'effectiveFrom'
  WHERE e.copies = 1 AND m.actual_count = e.expected_count AND s.recorded_at <= e.recorded_at AND s.starts_at <= e.starts_at
    AND ((m.kind = 'asset' AND e.source->'quantity' = '1'::jsonb) OR (m.kind = 'lot' AND s.revision = 1
      AND s.image->>'locationId' = m."locationId" AND s.image->'itemGroupId' = e.source->'itemGroupId'
      AND s.image->'unit' = e.source->'unit' AND s.image->'quantity' >= e.source->'quantity'
      AND e.source->'quantity' >= e.quantity AND EXISTS (SELECT 1 FROM lots l
        WHERE l."tenantId" = e.tenant AND l."workspaceId" = e.space AND l.id = m."memberId")))
    AND m."effectiveFrom" IN (e.starts_at AT TIME ZONE 'UTC', e.starts_at AT TIME ZONE 'Asia/Shanghai')
    AND (m."effectiveTo" IS NOT DISTINCT FROM (e.next_at AT TIME ZONE 'UTC')
      OR m."effectiveTo" IS NOT DISTINCT FROM (e.next_at AT TIME ZONE 'Asia/Shanghai'))
),
complete_compositions AS (
  SELECT tenant, space, object_id FROM matching_members GROUP BY tenant, space, object_id
  HAVING count(*) = max(expected_count)
),
repaired_members AS (
  UPDATE rental_fixed_composition_members m
    SET "effectiveFrom" = e.starts_at AT TIME ZONE 'UTC', "effectiveTo" = e.next_at AT TIME ZONE 'UTC'
  FROM matching_members e JOIN complete_compositions c USING (tenant, space, object_id)
  WHERE m."tenantId" = e.tenant AND m."workspaceId" = e.space AND m."compositionId" = e.object_id
    AND m.revision = e.revision AND m.kind = e.kind AND m."memberId" = e."memberId" AND m."locationId" = e."locationId"
    AND (m."effectiveFrom" IS DISTINCT FROM (e.starts_at AT TIME ZONE 'UTC')
      OR m."effectiveTo" IS DISTINCT FROM (e.next_at AT TIME ZONE 'UTC'))
  RETURNING 1
),
repaired_lots AS (
  UPDATE rental_operating_lots l
    SET "effectiveFrom" = b.starts_at AT TIME ZONE 'UTC', "effectiveTo" = b.ends_at AT TIME ZONE 'UTC'
  FROM lots b WHERE l."tenantId" = b."tenantId" AND l."workspaceId" = b."workspaceId" AND l.id = b.id AND l.revision = b.revision
    AND (l."effectiveFrom" IS DISTINCT FROM (b.starts_at AT TIME ZONE 'UTC')
      OR l."effectiveTo" IS DISTINCT FROM (b.ends_at AT TIME ZONE 'UTC'))
  RETURNING 1
),
repaired_events AS (
  UPDATE rental_asset_operating_profile_events e SET "createdAt" = p.recorded_at AT TIME ZONE 'UTC'
  FROM proven p WHERE p.family = 'asset' AND e."tenantId" = p.tenant AND e."workspaceId" = p.space
    AND e."assetId" = p.object_id AND e.revision = p.revision AND e."createdAt" IS DISTINCT FROM (p.recorded_at AT TIME ZONE 'UTC')
  RETURNING 1
)
UPDATE rental_asset_operating_profiles a SET "updatedAt" = p.recorded_at AT TIME ZONE 'UTC'
FROM proven p WHERE p.family = 'asset' AND a."tenantId" = p.tenant AND a."workspaceId" = p.space
  AND a."assetId" = p.object_id AND a.revision = p.revision AND a."updatedAt" IS DISTINCT FROM (p.recorded_at AT TIME ZONE 'UTC');
COMMIT;
