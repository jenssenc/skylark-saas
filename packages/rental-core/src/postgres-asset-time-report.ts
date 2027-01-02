/** 按营业月查询已获权的历史时间。每次都复读原凭据，翻页和导出沿首次观察边界核对整个结果。 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql, join } from "@prisma/client/runtime/library";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import type { RentalCoreFactContacts, RentalCoreFactTransaction } from "./core-fact-storage";
import { ASSET_ACCOUNTING_EXPORT } from "./asset-accounting-period";
import { addAccountingMonths, periodInstant } from "./asset-depreciation";
import { assetTimeFilter, type AssetTimeFilter, type AssetTimeReport, type AssetTimeReportRow } from "./asset-time-report";
import { ASSET_TIME_KINDS, type AssetUtilization, type AssetUtilizationQuery, type AssetUtilizationTarget } from "./asset-utilization";
import { utilizationContext } from "./postgres-asset-utilization";
import { requestFingerprint } from "./postgres-idempotency";
import { postgresUtc } from "./postgres-utc";

const version = { observedAt: z.string().datetime({ precision: 3 }), previewToken: z.string().regex(/^[0-9a-f]{64}$/u) };
const pageNumber = z.coerce.number().int().positive();
const list = assetTimeFilter.extend({ page: pageNumber.max(100000).optional(), pageSize: pageNumber.max(100).optional(),
  detailRow: pageNumber.max(100).optional(), observedAt: version.observedAt.optional(), previewToken: version.previewToken.optional() });
const download = assetTimeFilter.extend(version);
const badQuery = () => new BadRequestException("请核对历史利用率的型号、地点、月份和原查询版本");
export function parseTimeReport(value: unknown, exporting: boolean) {
  const input = (exporting ? download : list).safeParse(value);
  if (!input.success) throw badQuery();
  const { page = 1, pageSize = 20, detailRow, observedAt, previewToken, ...filter } = input.data as z.infer<typeof list>;
  const now = new Date().toISOString();
  if (!!observedAt !== !!previewToken || (observedAt && observedAt > now) || filter.kind === "stock" && !filter.locationId
    || page > 1 && !previewToken || detailRow && (!previewToken || detailRow > pageSize || !("page" in input.data && "pageSize" in input.data))
    || filter.fromMonth > filter.throughMonth) throw badQuery();
  return { page, pageSize, detailRow, observedAt: observedAt ?? now, previewToken, filter, exporting };
}

type Input = ReturnType<typeof parseTimeReport>;
type Window = { month: string; startAt: string; endAt: string };
function periods({ filter: { fromMonth, throughMonth }, observedAt }: Input, zone: string) {
  const windows: Window[] = [];
  let month = fromMonth, startAt = periodInstant(month, zone);
  while (month <= throughMonth) {
    if (windows.length === 60 || startAt >= observedAt) throw new BadRequestException("请选择截至当前营业月的一至六十个月");
    const next = addAccountingMonths(month, 1), until = periodInstant(next, zone);
    windows.push({ month, startAt, endAt: until < observedAt ? until : observedAt });
    month = next;
    startAt = until;
  }
  return windows;
}

type Scope = Awaited<ReturnType<typeof utilizationContext>>;
type Subject = { target: AssetUtilizationTarget; label: string };
export async function timeSubjects(tx: RentalCoreFactTransaction, context: Scope,
  filter: Pick<AssetTimeFilter, "kind" | "itemGroupId" | "locationId">, startAt: string, endAt: string): Promise<Subject[]> {
  const { scope: { tenantId, workspaceId, locations }, dataScope, identity } = context;
  const { itemGroupId, locationId, kind } = filter;
  const own = dataScope === "own", actor = identity.userId;
  const group = await tx.rentalItemGroup.findFirst({ where: { tenantId, workspaceId, id: itemGroupId,
    inventoryMode: kind === "asset" ? "SERIALIZED" : "QUANTITY" }, select: { id: true } });
  if (!group || locationId && !await tx.rentalFulfillmentLocation.findFirst({ where: { tenantId, workspaceId, id: locationId }, select: { id: true } }))
    throw new NotFoundException("当前范围内没有此库存类型的型号或地点");
  if (kind === "stock") return [{ target: { kind, itemGroupId, locationId: locationId! }, label: itemGroupId }];
  const visible = sql`a."tenantId"=${tenantId} AND a."workspaceId"=${workspaceId} AND a."itemGroupId"=${itemGroupId}
    ${locations ? sql`AND a."locationId" IN (${join(locations)})` : sql``}`;
  // 拆并前的原批次也须计时。原批次的结束和新份额的生效共用一个半开区间边界。
  // 单件仅按当前可见性选取，历史地点必须由交接履历裁剪，不能在这里用今天的门店过滤。
  const query = kind === "lot" ? sql`SELECT a.id,a.body->>'label' AS label FROM rental_operating_lots a WHERE ${visible}
    AND a."effectiveFrom"<${postgresUtc(new Date(endAt))} AND (a."effectiveTo" IS NULL OR a."effectiveTo">${postgresUtc(new Date(startAt))})
    ${locationId ? sql`AND a."locationId"=${locationId}` : sql``} ${own ? sql`AND a."createdBy"=${actor}` : sql``}`
    : sql`SELECT a.id,a."assetNo" AS label FROM rental_assets a WHERE ${visible} AND a."createdAt"<${postgresUtc(new Date(endAt))}
      ${own ? sql`AND EXISTS (SELECT 1 FROM rental_work_orders w WHERE w."tenantId"=a."tenantId" AND w."workspaceId"=a."workspaceId"
        AND w."assetId"=a.id AND (w."createdBy"=${actor} OR w."assigneeId"=${actor}))` : sql``}`;
  const rows = await tx.$queryRaw<{ id: string; label: string }[]>(sql`${query} ORDER BY a.id LIMIT 1001`);
  if (rows.length > 1000) throw new ConflictException("一次最多核对一千个历史对象，请缩小范围");
  return rows.map(({ id, label }): Subject => ({ target: kind === "lot" ? { kind, lotId: id }
    : { kind, assetId: id, ...(locationId ? { locationId } : {}) }, label }));
}

export function summarizeTime(rows: Pick<AssetTimeReportRow, "quantityMillis" | "unit" | "status" | "overlap" | "issues" | "target">[],
  month: string | null, startAt: string, endAt: string): AssetTimeReport["groups"][number] {
  const sum = (key: keyof AssetUtilization["quantityMillis"]) => rows.reduce((n, row) => n + BigInt(row.quantityMillis[key]!), 0n);
  const totals = Object.fromEntries(ASSET_TIME_KINDS.map(key => [key, sum(key).toString()])) as AssetUtilization["quantityMillis"];
  totals.idle = rows.some(row => row.quantityMillis.idle === null) ? null : sum("idle").toString();
  const registered = BigInt(totals.registered), rented = BigInt(totals.rented);
  const incomplete = rows.filter(row => row.status !== "complete" && row.status !== "not_applicable").length;
  const status = rows.some(row => row.status === "conflict") ? "conflict"
    : incomplete ? rows.every(row => row.status === "missing" || row.status === "not_applicable") ? "missing" : "partial"
    : registered === 0n ? "not_applicable" : "complete";
  return { unit: rows[0].unit, startAt, endAt, month, status, incomplete, quantityMillis: totals,
    targets: new Set(rows.map(row => JSON.stringify(row.target))).size, overlap: rows.some(row => row.overlap),
    issues: [...new Set(rows.flatMap(row => row.issues))].sort(),
    utilizationPercent: status === "complete" ? Number((rented * 10000n + registered / 2n) / registered) / 100 : null };
}

function groupRows(rows: AssetTimeReportRow[], windows: Window[], startAt: string, endAt: string) {
  const units = new Map<string, AssetTimeReportRow[]>();
  for (const row of rows) {
    const group = units.get(row.unit) ?? [];
    group.push(row);
    units.set(row.unit, group);
  }
  return [...units.values()].flatMap(group => [summarizeTime(group, null, startAt, endAt), ...windows.flatMap(window => {
    const matching = group.filter(row => row.month === window.month);
    return matching.length ? [summarizeTime(matching, window.month, window.startAt, window.endAt)] : [];
  })]);
}

export async function readAssetTimeReport<Tx extends RentalCoreFactTransaction>(tx: Tx, contacts: RentalCoreFactContacts<Tx>,
  tenantId: string, input: Input, getZone: (current: Tx) => Promise<string>,
  orderWhere: () => Prisma.RentalOrderWhereInput,
  read: (queries: readonly AssetUtilizationQuery[]) => Promise<AssetUtilization[]>): Promise<AssetTimeReport> {
  const { filter, observedAt, page, pageSize, exporting } = input;
  const context = await utilizationContext(tx, contacts, tenantId, [filter], { orderWhere });
  const { identity, locations, workspaceId, dataScope } = context;
  const canExport = !!context.allowed(ASSET_ACCOUNTING_EXPORT);
  if (exporting && !canExport) throw new ForbiddenException("缺少经营时间导出权限");
  const timeZone = await getZone(tx), windows = periods(input, timeZone);
  const startAt = windows[0].startAt, endAt = windows[windows.length - 1].endAt;
  const targets = await timeSubjects(tx, context, filter, startAt, endAt);
  if (targets.length * windows.length > 12_000) throw new ConflictException("一次最多核对一万二千个对象月，请缩小范围");
  const offset = (page - 1) * pageSize;
  const selected = input.detailRow ? offset + input.detailRow - 1 : -1;
  if (selected >= targets.length * windows.length) throw badQuery();
  const sources: string[] = [], rows: AssetTimeReportRow[] = [];
  let original: AssetUtilization | undefined;
  // 同一批内一次读取各对象的连续月份。跨批只保存汇总、原件摘要和所选行，避免将全年逐笔区间都留到导出。
  const batchSize = Math.min(100, Math.floor(1200 / windows.length));
  for (let first = 0; first < targets.length; first += batchSize) {
    const batch = targets.slice(first, first + batchSize);
    const queries = batch.flatMap(({ target }) => windows.map(window => ({ ...target, startAt: window.startAt, endAt: window.endAt })));
    const results = await read(queries);
    if (results.length !== queries.length) throw new ServiceUnavailableException("原经营时间明细不完整");
    for (const [index, result] of results.entries()) {
      const { target, label } = batch[Math.floor(index / windows.length)], window = windows[index % windows.length];
      if (!result || result.window.startAt !== window.startAt || result.window.endAt !== window.endAt || result.window.asOf !== observedAt
        || requestFingerprint(result.target) !== requestFingerprint(target)) throw new ServiceUnavailableException("经营时间原件与查询范围不符");
      if (rows.length === selected) original = result;
      // 只绑定有业务含义的来源，不依赖数据库在同一时点返回多条记录的顺序。
      sources.push(requestFingerprint([result.sources.map(requestFingerprint).sort(), result.gaps.map(requestFingerprint).sort()]));
      rows.push({ ...window, target, label, unit: result.unit, status: result.status, quantityMillis: result.quantityMillis,
        utilizationPercent: result.utilizationPercent, rawPercent: result.rawPercent, coveredMillis: result.coveredMillis,
        overlap: result.slices.some(slice => slice.overlap), issues: [...new Set(result.gaps.map(gap => gap.reason))].sort() });
    }
  }
  const groups = groupRows(rows, windows, startAt, endAt);
  const previewToken = requestFingerprint({ tenantId, workspaceId, actor: identity.userId, audience: identity.audience,
    dataScope, locations, filter, observedAt, timeZone, rows, sources, groups });
  await context.current();
  if (input.previewToken && previewToken !== input.previewToken) throw new ConflictException("历史利用率的范围或来源已变化，请重新查询");
  // 先完整核对原版，再从同一批已核的原件取明细，禁止另一次查单件时换成今天的观察时点。
  if (input.detailRow && !original) throw badQuery();
  return { filter, observedAt, timeZone, startAt, endAt, previewToken, canExport, page, pageSize: exporting ? rows.length : pageSize,
    total: rows.length, groups, rows: exporting ? rows : rows.slice(offset, offset + pageSize), detail: original ? { ...original, timeZone } : null };
}
