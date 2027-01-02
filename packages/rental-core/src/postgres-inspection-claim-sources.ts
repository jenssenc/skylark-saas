/** 同一订单的一次只读投影。调用方持原事务并核案件、原订单与检查准入；案件绑定及材料授权仍各走原入口。 */
import { isDeepStrictEqual } from "node:util";
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { empty, join, sqltag as sql } from "@prisma/client/runtime/library";
import { getRequestLocationIds } from "@rental-os/platform-server/request-identity";
import { z } from "zod";
import { assetProfileId as id } from "./asset-operating-profile";
import { RENTAL_CURRENCY_CODES, type RentalCurrency } from "./contracts";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import { CLAIM_VIEW, type ClaimGap, type InspectionClaimItem, type InspectionClaimsView } from "./inspection-claims";
import { requestFingerprint } from "./postgres-idempotency";
import { getRentalHumanRequestIdentity } from "./server-fact-context";
import { claimAllocationRows, inspectedAllocations, inspectedBatch, inspectionSubjects } from "./postgres-inspection-claim-sources-allocations";
import { adjustmentFields, chargeFields, claimException, claimReviews, exceptionFields, responseFields,
  protectionFields } from "./postgres-inspection-claim-sources-review";
import { connectClaimProtections } from "./inspection-claim-protection";

type Tx = Pick<RentalCoreFactTransaction, "$queryRaw">;
type Scope = { tenantId: string; workspaceId: string; userId?: string };
type Sources = Pick<InspectionClaimsView, "orderNo" | "currency" | "sourceVersion" | "items" | "protections">;
const unavailable = () => new NotFoundException("原检查订单或交接地点不在当前范围");
const millis = z.number().int().safe();
const original = z.object({
  id, workspaceId: id, orderNo: z.string().min(1), ruleVersion: z.string().min(1),
  currency: z.custom<RentalCurrency>(value => RENTAL_CURRENCY_CODES.some(code => code === value)),
  pickupSite: id, returnSite: id, actualStart: millis.nullable(),
  inspections: z.array(inspectedBatch.extend({
    revision: z.number().int().positive(), templateId: id, templateCode: z.string(), templateVersion: z.string(),
    exceptions: z.array(claimException).max(50)
  })).max(200),
  allocations: inspectedAllocations, charges: z.array(chargeFields), protections: z.array(protectionFields).nullable()
});

function authority(scope: Scope) {
  const actor = structuredClone(getRentalHumanRequestIdentity());
  const locations = structuredClone(getRequestLocationIds());
  const sites = actor?.locationScope ?? (actor?.staffApi ? actor.staffLocationScope : undefined);
  const has = (code: string) => actor?.permissions?.some(permission => permission === "*" || permission === code);
  if (!actor?.userId || actor.isSaasAdmin || actor.tenantId !== scope.tenantId || !actor.workspaceId
    || actor.workspaceId !== scope.workspaceId || scope.userId !== undefined && actor.userId !== scope.userId
    || !["operator", "staff"].includes(actor.audience ?? "")
    || !actor.dataScope || !sites || actor.dataScope === "organization" && sites.mode !== "selected"
    || sites.mode !== "all" && !locations?.length || !has(CLAIM_VIEW) || !has("rental-os:order:view")) {
    throw new ForbiddenException("缺少当前案件及原订单检查的查看权限");
  }
  const own = actor.dataScope === "own" ? sql`AND (o."createdBy"=${actor.userId} OR EXISTS (
    SELECT 1 FROM rental_work_orders w WHERE w."tenantId"=o."tenantId" AND w."workspaceId"=o."workspaceId"
      AND w."orderId"=o.id AND (w."createdBy"=${actor.userId} OR w."assigneeId"=${actor.userId})))` : empty;
  const allowed = locations && sql`SELECT jsonb_array_elements_text(${JSON.stringify(locations)}::jsonb)`;
  const visible = allowed ? sql`AND (o."fulfillmentLocationId" IN (${allowed}) OR o."returnLocationId" IN (${allowed}))` : empty;
  return {
    where: sql`${visible} ${own}`,
    site(locationId: string) { if (locations && !locations.includes(locationId)) throw unavailable(); },
    current() {
      if (!isDeepStrictEqual(actor, getRentalHumanRequestIdentity()) || !isDeepStrictEqual(locations, getRequestLocationIds()))
        throw new ForbiddenException("读取案件原件期间身份或授权范围已变化");
    }
  };
}

// JSON 只选固定业务字段。操作人、联系人、原文件、签名、材料链接和检查结果正文不随案件带出。
function fields(row: Prisma.Sql, shape: z.ZodRawShape) {
  return sql`jsonb_build_object(${join(Object.keys(shape).map(key => sql`${key}::text, ${row}->${key}::text`))})`;
}
function history(key: string, shape: z.ZodRawShape) {
  return sql`CASE WHEN ex.value->${key}::text IS NULL THEN '[]'::jsonb
    WHEN jsonb_typeof(ex.value->${key}::text)='array' THEN (
      SELECT coalesce(jsonb_agg(${fields(sql`h.value`, shape)} ORDER BY h.ordinality),'[]'::jsonb)
      FROM jsonb_array_elements(ex.value->${key}::text) WITH ORDINALITY AS h) END`;
}

// 原异常序号是案件外键。初检回执有原项时，按相同序号核实后续裁定未调换项目。
const initialFields = exceptionFields.pick({ id: true, code: true, description: true, allocationId: true, suggestedChargeAmount: true });
function initialItems(source: Prisma.Sql) {
  return sql`CASE WHEN jsonb_typeof(${source})='array' THEN (
    SELECT coalesce(jsonb_agg(${fields(sql`part.value`, initialFields.shape)} ORDER BY part.ordinality),'[]'::jsonb)
    FROM jsonb_array_elements(${source}) WITH ORDINALITY AS part) END`;
}

// 整单领取含耗材。整单归还只变更本次仍在租的成员，分次归还、旧件换出保留自己的 returnReceipt。
const receiptMembers = sql`CASE WHEN jsonb_typeof(receipt.response#>'{order,allocations}')='array'
  AND (src.stage='pickup' OR coalesce(src.results#>'{__r1InspectionMeta,returnedItems}','[]'::jsonb)='[]'::jsonb) THEN (
  SELECT coalesce(jsonb_agg(jsonb_build_object('id',a->'id','orderId',a->'orderId','orderLineId',a->'orderLineId','itemGroupId',a->'itemGroupId',
    'assetId',a->'assetId','quantity',a->'quantity','status',a->'status','reservationId',a#>'{metadata,reservationId}',
    'pickup',a#>'{metadata,pickupReceipt}') ORDER BY a->>'id'),'[]'::jsonb)
  FROM jsonb_array_elements(receipt.response#>'{order,allocations}') a
  WHERE (src.stage='pickup' AND a->>'status' IN ('picked_up','consumed'))
    OR (src.stage='return' AND a->>'status'='returned' AND a#>>'{metadata,returnReceipt}' IS NULL)) END`;

const inspections = sql`(
  SELECT coalesce(jsonb_agg(i ORDER BY i."createdAt",i.id),'[]'::jsonb) FROM (
    SELECT src.id,src.stage,src.revision,src."templateId",src."templateCode",src."templateVersion",
      EXTRACT(EPOCH FROM src."createdAt")*1000 AS "createdAt", ${receiptMembers} AS "receiptMembers",
      (receipt.id IS NULL OR (receipt.status='succeeded' AND receipt.response#>>'{order,id}'=o.id
        AND receipt.response#>>'{order,tenantId}'=o."tenantId" AND receipt.response#>>'{inspection,orderId}'=o.id
        AND receipt.response#>>'{inspection,tenantId}'=o."tenantId" AND receipt.response#>>'{inspection,stage}'=src.stage
        AND receipt.response#>>'{inspection,createdAt}'=to_char(src."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        AND receipt.response#>>'{inspection,templateId}'=src."templateId"
        AND receipt.response#>>'{inspection,templateCode}'=src."templateCode"
        AND receipt.response#>>'{inspection,templateVersion}'=src."templateVersion"
        AND ${initialItems(sql`receipt.response#>'{inspection,exceptions}'`)}=${initialItems(sql`src.exceptions`)}
        AND receipt.response#>>'{inspection,baselineInspectionId}' IS NOT DISTINCT FROM src.results#>>'{__r1InspectionMeta,baselineInspectionId}'
        AND receipt.response#>>'{inspection,exchangeId}' IS NOT DISTINCT FROM src.results#>>'{__r1InspectionMeta,exchangeId}'
        AND coalesce(receipt.response#>'{inspection,returnedItems}','[]'::jsonb)
          =coalesce(src.results#>'{__r1InspectionMeta,returnedItems}','[]'::jsonb))) IS TRUE AS "receiptMatches",
      src.results#>'{__r1InspectionMeta,exchangeId}' AS "exchangeId",
      src.results#>'{__r1InspectionMeta,baselineInspectionId}' AS "baselineInspectionId",
      coalesce(src.results#>'{__r1InspectionMeta,pickupItems}','[]'::jsonb) AS "pickupItems",
      coalesce(src.results#>'{__r1InspectionMeta,returnedItems}','[]'::jsonb) AS "returnedItems",
      (SELECT coalesce(jsonb_agg(d."locationId" ORDER BY d.id),'[]'::jsonb) FROM rental_stock_dispositions d
        WHERE d."tenantId"=o."tenantId" AND d."workspaceId"=o."workspaceId" AND d."orderId"=o.id
          AND d."inspectionId"=src.id) AS arrivals,
      CASE WHEN jsonb_typeof(src.exceptions)='array' THEN CASE WHEN jsonb_array_length(src.exceptions)<=50
        AND octet_length(src.exceptions::text)<=1048576 THEN (
        SELECT coalesce(jsonb_agg(${fields(sql`ex.value`, exceptionFields.shape)} || jsonb_build_object(
          'customerResponseHistory',${history("customerResponseHistory", responseFields.shape)},
          'adjustmentHistory',${history("adjustmentHistory", adjustmentFields.shape)}) ORDER BY ex.ordinality),'[]'::jsonb)
        FROM jsonb_array_elements(src.exceptions) WITH ORDINALITY AS ex) END END AS exceptions
    FROM rental_inspection_records src
    LEFT JOIN rental_order_idempotency_records receipt ON receipt."tenantId"=src."tenantId"
      AND receipt."workspaceId"=src."workspaceId" AND receipt."orderId"=src."orderId" AND receipt.action='order.inspection'
      AND receipt.response#>>'{inspection,id}'=src.id
    WHERE src."tenantId"=o."tenantId" AND src."workspaceId"=o."workspaceId" AND src."orderId"=o.id
    ORDER BY src."createdAt",src.id LIMIT 201
  ) i
)`;

/** 一个语句内取同版检查、分配、实收、换货、条款和费用；即使读已提交事务也不混用两次复核的原件。 */
export async function readInspectionClaimSources(tx: Tx, scope: Scope, orderId: string): Promise<Sources> {
  if (!tx || "$transaction" in tx) throw new BadRequestException("检查原件须沿调用方原事务读取");
  const access = authority(scope);
  const { tenantId, workspaceId } = scope;
  const rows = await tx.$queryRaw<unknown[]>(sql`
    SELECT o.id,o."workspaceId",o."orderNo",o.currency,o."ruleVersion",o."fulfillmentLocationId" AS "pickupSite",
      coalesce(o."returnLocationId",o."fulfillmentLocationId") AS "returnSite",
      (EXTRACT(EPOCH FROM o."actualRentalStartAt")*1000)::float8 AS "actualStart",
      ${inspections} AS inspections, ${claimAllocationRows} AS allocations,
      CASE WHEN jsonb_typeof(o."chargeLines")='array' THEN (
        SELECT coalesce(jsonb_agg(${fields(sql`line.value`, chargeFields.shape)} ORDER BY line.ordinality),'[]'::jsonb)
        FROM jsonb_array_elements(o."chargeLines") WITH ORDINALITY AS line
        WHERE line.value->>'code' LIKE 'damage:%') END AS charges,
      CASE WHEN jsonb_typeof(o."serviceSnapshots")='array' THEN (
          SELECT coalesce(jsonb_agg(${fields(sql`s.value`, protectionFields.shape)} ORDER BY s.ordinality),'[]'::jsonb)
          FROM jsonb_array_elements(o."serviceSnapshots") WITH ORDINALITY AS s
          WHERE s.value->>'serviceType' IN ('damage_waiver','insurance')) END AS protections
    FROM rental_orders o WHERE o.id=${orderId} AND o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} ${access.where}`);
  access.current();
  if (!rows.length) throw unavailable();
  const parsed = original.safeParse(rows[0]);
  if (!parsed.success || rows.length !== 1 || parsed.data.id !== orderId || parsed.data.workspaceId !== workspaceId)
    throw new ConflictException("原订单检查、实物或费用依据不完整或超过读取上限");
  const order = parsed.data;
  const resolve = inspectionSubjects(order);
  for (const service of order.protections ?? []) {
    if (service.workspaceId && service.workspaceId !== workspaceId) throw unavailable();
    if (service.serviceLocationId) access.site(service.serviceLocationId);
  }
  const review = claimReviews({ ...order, waivers: (order.protections ?? []).filter(row => row.serviceType === "damage_waiver") });
  const items: InspectionClaimItem[] = [];
  for (const batch of order.inspections) {
    const discoveredAt = new Date(batch.createdAt).toISOString();
    for (const [exceptionIndex, entry] of batch.exceptions.entries()) {
      const gaps = new Set<ClaimGap>();
      const { pickedUpAt, ...subject } = resolve(batch, entry.allocationId, gaps);
      access.site(subject.locationId);
      const earliest = batch.stage === "return" ? pickedUpAt ?? (order.actualStart == null ? null
        : new Date(order.actualStart).toISOString()) : null;
      const assessment = review(entry, batch.id, exceptionIndex, discoveredAt, earliest, subject.itemGroupId, gaps);
      items.push({ inspectionId: batch.id, exceptionIndex, revision: batch.revision, stage: batch.stage, discoveredAt,
        incidentNotBefore: earliest, code: entry.code, description: entry.description,
        ...subject, ...assessment, interests: [], gaps: [...gaps], caseId: null });
    }
  }
  const protections = connectClaimProtections(order.protections, items);
  return { orderNo: order.orderNo, currency: order.currency, sourceVersion: requestFingerprint({ tenantId, order }), items, protections };
}
