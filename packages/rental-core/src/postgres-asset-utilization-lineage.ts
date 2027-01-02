/** 原批次读口先核本人、地点、份额及邻接数量。此处只在同一事务内补核拆并前后像、根来源和上游操作，不返回旁支。 */
import { ServiceUnavailableException } from "@nestjs/common";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { isDeepStrictEqual } from "node:util";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import { lotPortionTotals, OperatingLotEventSchema, OperatingLotRootSchema, type OperatingLot, type OperatingLotEvent } from "./operating-lots";
import type { UtilizationSourceScope } from "./postgres-asset-utilization-possession";
import { accountingFactRevision, accountingFactRows, type AccountingFactObserver } from "./asset-accounting-fact-version";

type Node = { lot: OperatingLot; created: OperatingLotEvent; closed?: OperatingLotEvent };
type Evidence = { id: string; original: unknown; closure: unknown; root: unknown; linked: boolean;
  parents?: unknown; children?: unknown; basisVersion?: string };

function decode(row: Evidence): Node | undefined {
  const created = OperatingLotEventSchema.safeParse(row.original).data;
  const closed = row.closure === null ? undefined : OperatingLotEventSchema.safeParse(row.closure).data;
  if (!row.linked || !created || created.before || created.after.id !== row.id || created.after.revision !== 1
    || created.recordedAt !== created.after.recordedAt || created.recordedBy !== created.after.recordedBy
    || created.recordedAt !== created.after.updatedAt || created.action !== (created.after.parentIds.length ? "restructure" : "register")
    || Date.parse(created.after.effectiveFrom) > Date.parse(created.recordedAt)) return;
  if (row.closure !== null && (!closed || closed.action !== "restructure" || closed.after.revision !== 2
    || !isDeepStrictEqual(closed.before, created.after) || Date.parse(closed.recordedAt) < Date.parse(created.recordedAt)
    || !isDeepStrictEqual(closed.after, { ...created.after, revision: 2, effectiveTo: closed.recordedAt,
      updatedAt: closed.recordedAt, childIds: closed.after.childIds }))) return;
  const lot = closed?.after ?? created.after;
  if (!lot.parentIds.length) {
    const root = OperatingLotRootSchema.safeParse(row.root).data;
    if (!root || root.id !== lot.id || root.tenantId !== lot.tenantId || root.workspaceId !== lot.workspaceId
      || root.quantity !== lot.quantity || root.recordedAt !== lot.recordedAt || root.recordedBy !== lot.recordedBy
      || root.source.itemGroupId !== lot.itemGroupId || root.source.locationId !== lot.locationId
      || root.source.currency !== lot.currency || root.source.unit !== lot.unit
      || Date.parse(root.source.receiptRecordedAt) > Date.parse(lot.effectiveFrom)) return;
  }
  return { created, closed, lot };
}

function sameOperation(event: OperatingLotEvent | undefined, basis: OperatingLotEvent) {
  return event?.action === "restructure" && event.operationId === basis.operationId && event.recordedBy === basis.recordedBy
    && event.recordedAt === basis.recordedAt && event.reason === basis.reason;
}

/** 一次按登记根逐份比较，禁止不同接收的同名电池相互冲抵。 */
function validTransition(node: Node, nodes: Map<string, Node>) {
  const { lot, created } = node;
  if (!lot.parentIds.length) return lot.portions.length === 1 && lot.portions[0].rootId === lot.id;
  const siblings = nodes.get(lot.parentIds[0])?.lot.childIds;
  if (!siblings?.includes(lot.id) || lot.parentIds.length === 1 && siblings.length === 1) return false;
  const parents: OperatingLot[] = [], children: OperatingLot[] = [];
  for (const id of lot.parentIds) {
    const parent = nodes.get(id);
    if (!parent || !sameOperation(parent.closed, created) || !isDeepStrictEqual(parent.lot.childIds, siblings)) return false;
    parents.push(parent.lot);
  }
  for (const id of siblings) {
    const child = nodes.get(id);
    if (!child || !sameOperation(child.created, created) || child.lot.effectiveFrom !== created.recordedAt
      || !isDeepStrictEqual(child.lot.parentIds, lot.parentIds)) return false;
    children.push(child.lot);
  }
  if ([...parents, ...children].some(row => row.itemGroupId !== lot.itemGroupId || row.locationId !== lot.locationId
    || row.unit !== lot.unit || row.currency !== lot.currency || !isDeepStrictEqual(row.owner, lot.owner))) return false;
  try { return isDeepStrictEqual(lotPortionTotals(parents), lotPortionTotals(children)); }
  catch { return false; }
}

export async function verifiedLotHistory(tx: RentalCoreFactTransaction, { tenantId, workspaceId }: Pick<UtilizationSourceScope, "tenantId" | "workspaceId">,
  lots: OperatingLot[], observe?: AccountingFactObserver) {
  const ids = [...new Set(lots.flatMap(lot => [lot.id, ...lot.childIds]))];
  const limit = 10000;
  if (!ids.length) return new Set<string>();
  if (ids.length > limit) throw new ServiceUnavailableException("经营批次谱系超过核对上限");
  // UNION 按稳定编号去重。两支拆开后再合并，原接收及每次交接只读一份。成环的链无法自证。
  const rows = await tx.$queryRaw<Evidence[]>(sql`
    WITH RECURSIVE ancestors(id) AS (
      SELECT id::text FROM rental_operating_lots WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
        AND id IN (${join(ids)})
      UNION
      SELECT parent.id FROM ancestors a JOIN rental_operating_lots l ON l.id=a.id
        AND l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId}
      CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(l.body->'parentIds')='array'
        THEN l.body->'parentIds' END) AS parent(id)
    ), related AS (
      SELECT id FROM ancestors UNION
      SELECT child.id FROM ancestors a JOIN rental_operating_lots l ON l.id=a.id
        AND l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId}
      CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(l.body->'childIds')='array'
        THEN l.body->'childIds' END) AS child(id)
    ), roots AS (
      SELECT r.* FROM related t JOIN rental_operating_lot_roots r ON r.id=t.id
      WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId}
    ), portions AS (
      -- 旧登记没有起始份额，按原规则占用余量。显式份额即便总量未超，也不能重叠。
      SELECT id,"claimId",quantity,CASE WHEN body->'claimOffset' IS NULL THEN NULL
        WHEN jsonb_typeof(body->'claimOffset')='number' AND body->>'claimOffset' ~ '^[0-9]{1,7}$'
          THEN (body->>'claimOffset')::bigint ELSE -1 END AS lo
        ${observe ? sql`,encode(sha256(convert_to(body::text,'UTF8')),'hex') AS "rootVersion"` : sql``}
      FROM rental_operating_lot_roots
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "claimId" IN (SELECT "claimId" FROM roots)
    ), registered AS (
      SELECT "claimId",sum(quantity) AS quantity,max(lo+quantity) AS upper_bound,
        bool_and(lo IS NULL OR lo>=coalesce(previous_end,0)) AS disjoint
        ${observe ? sql`,jsonb_agg(jsonb_build_object('id',id,'quantity',quantity,'offset',lo,'revision',"rootVersion") ORDER BY id) AS basis` : sql``}
      FROM (SELECT *,lag(lo+quantity) OVER (PARTITION BY "claimId" ORDER BY lo,id) AS previous_end FROM portions) p
      GROUP BY "claimId"
    ), claimed AS (
      SELECT "sourceId",sum(quantity) AS quantity
        ${observe ? sql`,jsonb_agg(to_jsonb(rental_asset_acquisition_claims) ORDER BY id) AS basis` : sql``}
      FROM rental_asset_acquisition_claims
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "sourceType"='stock_receive' AND status='active'
        AND "sourceId" IN (SELECT body#>>'{source,receiptId}' FROM roots)
      GROUP BY "sourceId"
    )
    SELECT l.id,e.body AS original,c.body AS closure,r.body AS root,
      ${observe ? sql`l.body->'parentIds' AS parents,l.body->'childIds' AS children,
        encode(sha256(convert_to(jsonb_build_object('lot',to_jsonb(l),'claim',to_jsonb(claim),
          'receipt',to_jsonb(receipt),'document',to_jsonb(doc),'registered',to_jsonb(registered),
          'claimed',to_jsonb(claimed))::text,'UTF8')),'hex') AS "basisVersion",` : sql``}
      (l.body=(coalesce(c.body,e.body)->'after') AND l.revision=coalesce(c.revision,e.revision)
        AND l.body @> jsonb_build_object('tenantId',l."tenantId",'workspaceId',l."workspaceId",'id',l.id,
          'itemGroupId',l."itemGroupId",'locationId',l."locationId",'recordedBy',l."createdBy",'quantity',l.quantity,
          'effectiveFrom',to_char(l."effectiveFrom",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'effectiveTo',to_char(l."effectiveTo",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
        AND (l.revision=1 OR NOT EXISTS (SELECT 1 FROM rental_asset_exit_dispositions d
          WHERE d."tenantId"=l."tenantId" AND d."workspaceId"=l."workspaceId" AND d."lotId"=l.id))
        AND (SELECT count(*)=CASE WHEN jsonb_typeof(l.body->'portions')='array' THEN jsonb_array_length(l.body->'portions') END
          AND bool_and(l.body->'portions' @>
          jsonb_build_array(jsonb_build_object('rootId',p."rootId",'quantity',p.quantity)))
          FROM rental_operating_lot_portions p WHERE p."tenantId"=l."tenantId" AND p."workspaceId"=l."workspaceId" AND p."lotId"=l.id)
        AND (l.body->'parentIds'<>'[]'::jsonb OR receipt.id IS NOT NULL)) AS linked
    FROM related t JOIN rental_operating_lots l ON l.id=t.id AND l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId}
    LEFT JOIN roots r ON r.id=l.id AND r.quantity=l.quantity AND r.body#>>'{source,acquisitionId}'=r."acquisitionId"
      AND r.body#>>'{source,claimId}'=r."claimId"
    LEFT JOIN registered ON registered."claimId"=r."claimId"
    -- 原接收可以分给不同取得行。核当时登记的关联和整次实收数量，不以批号或今日余额代替。
    LEFT JOIN rental_asset_acquisition_claims claim ON claim."tenantId"=r."tenantId" AND claim."workspaceId"=r."workspaceId"
      AND claim.id=r."claimId" AND claim."acquisitionId"=r."acquisitionId" AND claim."sourceType"='stock_receive' AND claim.status='active'
      AND claim."lineId"=r.body#>>'{source,lineId}' AND claim."sourceId"=r.body#>>'{source,receiptId}'
      AND to_jsonb(claim.quantity)=r.body#>'{source,claimQuantity}' AND registered.quantity<=claim.quantity
      AND registered.disjoint AND coalesce(registered.upper_bound,0)<=claim.quantity
    LEFT JOIN claimed ON claimed."sourceId"=claim."sourceId"
    LEFT JOIN rental_asset_acquisition_events doc ON doc."tenantId"=claim."tenantId" AND doc."workspaceId"=claim."workspaceId"
      AND doc."acquisitionId"=claim."acquisitionId" AND to_jsonb(doc.revision)=r.body#>'{source,acquisitionRevision}'
      AND doc.body->'after' @> jsonb_build_object('id',claim."acquisitionId",'tenantId',claim."tenantId",
        'workspaceId',claim."workspaceId",'revision',doc.revision,'status','confirmed',
        'fields',jsonb_build_object('currency',l.body->'currency','source',r.body#>'{source,source}'))
      AND doc.body#>'{after,fields,lines}' @> jsonb_build_array(jsonb_build_object('id',claim."lineId",
        'itemGroupId',l."itemGroupId",'locationId',l."locationId",'unit',l.body->'unit'))
      AND doc.body#>'{after,links}' @> jsonb_build_array(jsonb_build_object(
        'id',claim.id,'lineId',claim."lineId",'quantity',claim.quantity,'status','active',
        'source',jsonb_build_object('id',claim."sourceId",'type','stock_receive','scopeBasis','original_receipt',
          'itemGroupId',l."itemGroupId",'locationId',l."locationId",'quantity',r.body#>'{source,receivedQuantity}',
          'operationId',r.body#>'{source,receiptOperationId}','recordedAt',r.body#>'{source,receiptRecordedAt}')))
    LEFT JOIN rental_stock_ledger_entries receipt ON receipt."tenantId"=doc."tenantId" AND receipt."workspaceId"=doc."workspaceId"
      AND receipt.id=claim."sourceId" AND receipt."operationId"=r.body#>>'{source,receiptOperationId}'
      AND receipt."itemGroupId"=l."itemGroupId" AND receipt."locationId"=l."locationId"
      AND receipt."operationType"='receive' AND receipt."entryKind"='single' AND receipt."maintenanceDelta"=0
      AND receipt."idempotencyKey"<>'' AND receipt."requestFingerprint" ~ '^[a-f0-9]{64}$'
      AND claimed.quantity<=receipt."quantityDelta" AND to_jsonb(receipt."quantityDelta")=r.body#>'{source,receivedQuantity}'
      AND receipt."maintenanceQuantity">=0 AND receipt."reservedQuantity">=0
      AND receipt."onHandAfter">=receipt."maintenanceQuantity"::bigint+receipt."reservedQuantity"
      AND receipt."sourceOrderId" IS NULL AND receipt."sourceInspectionId" IS NULL AND receipt."sourceDispositionId" IS NULL
      AND receipt."onHandBefore">=0 AND receipt."onHandBefore"::bigint+receipt."quantityDelta"=receipt."onHandAfter"
      AND to_char(receipt."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')=r.body#>>'{source,receiptRecordedAt}'
    LEFT JOIN rental_operating_lot_events e ON e."tenantId"=l."tenantId" AND e."workspaceId"=l."workspaceId"
      AND e."lotId"=l.id AND e.revision=1
    LEFT JOIN rental_operating_lot_events c ON c."tenantId"=l."tenantId" AND c."workspaceId"=l."workspaceId"
      AND c."lotId"=l.id AND c.revision=2 LIMIT ${limit + 1}`);
  if (rows.length > limit) throw new ServiceUnavailableException("经营批次谱系超过核对上限");
  const nodes = new Map<string, Node>();
  for (const row of rows) {
    const node = decode(row);
    if (node) nodes.set(row.id, node);
  }
  const pending = new Map<string, number>(), next = new Map<string, string[]>();
  const verified = new Set<string>(), balanced = new Set<string>();
  for (const [id, node] of nodes) {
    // 一次拆并已核对全部兄弟的前后像与每个根的总量，后续只需等待父批次通过来源核对。
    if (!balanced.has(id)) {
      if (!validTransition(node, nodes)) continue;
      if (node.lot.parentIds.length) {
        for (const child of nodes.get(node.lot.parentIds[0])!.lot.childIds) balanced.add(child);
      }
    }
    if (!node.lot.parentIds.length) verified.add(id);
    else {
      pending.set(id, node.lot.parentIds.length);
      for (const parent of node.lot.parentIds) {
        const children = next.get(parent) ?? [];
        children.push(id);
        next.set(parent, children);
      }
    }
  }
  // 先根后子，父来源全部通过后才让后继参加计算。缺失、断链或成环均保留为历史缺口。
  for (const id of verified) for (const child of next.get(id) ?? []) {
    const missing = pending.get(child)! - 1;
    pending.set(child, missing);
    if (!missing) verified.add(child);
  }
  const result = new Set(lots.filter(lot => verified.has(lot.id) && isDeepStrictEqual(nodes.get(lot.id)?.lot, lot)
    && (!lot.childIds.length || lot.childIds.every(id => verified.has(id)))).map(lot => lot.id));
  if (observe) {
    const evidence = new Map(rows.map(row => [row.id, row]));
    const versions = new Map(accountingFactRows(rows, row => row.id).map(row => [row.id, row.revisions]));
    const links = (id: string, key: "parents" | "children") => {
      const value = evidence.get(id)?.[key];
      return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
    };
    for (const lot of lots) {
      const ancestors = new Set<string>(), pending = [lot.id, ...lot.childIds];
      while (pending.length) {
        const id = pending.pop()!;
        if (ancestors.has(id)) continue;
        ancestors.add(id);
        if (ancestors.size > limit) throw new ServiceUnavailableException("经营批次谱系超过核对上限");
        pending.push(...links(id, "parents"));
      }
      const related = new Set([...ancestors].flatMap(id => [id, ...links(id, "children")]));
      if (related.size > limit) throw new ServiceUnavailableException("经营批次谱系超过核对上限");
      observe(lot.id, "lot_history", accountingFactRevision({ verified: result.has(lot.id),
        sources: [...related].sort().map(id => ({ id, revisions: versions.get(id) ?? null })) }));
    }
  }
  return result;
}
