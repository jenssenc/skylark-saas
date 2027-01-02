/** 候补 HTTP 与持久化共用的输入约束。原行号用于解释，等价判定按带父子关系的需求树。 */
import { BadRequestException } from "@nestjs/common";
import { z } from "zod";
import { requestFingerprint } from "./postgres-idempotency";
import { isValidTimeZone } from "./business-day";
import { RENTAL_CURRENCY_CODES, RENTAL_FULFILLMENT_MODES, RENTAL_PRICING_UNIT_CODES } from "./contracts";
import { WAITLIST_STATUSES, type WaitlistDemand, type WaitlistFields, type WaitlistLine } from "./waitlist";

export const waitId = z.string().trim().min(1).max(191).regex(/^[A-Za-z0-9_.:-]+$/);
export const operation = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const instant = z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)))
  .transform(value => new Date(value).toISOString());
const quantity = z.number().int().positive().max(100000);
const place = z.object({ fulfillmentMode: z.enum(RENTAL_FULFILLMENT_MODES), fulfillmentLocationId: waitId, returnLocationId: waitId.optional() }).strict();
// 先校验原键，再规范化。直接在 record 的键上 trim 会让两条同名硬条件无声覆盖。
const requirements = z.record(z.string().refine(raw => {
  const name = raw.trim();
  return name.length > 0 && name.length <= 64 && !["__proto__", "constructor", "prototype"].includes(name);
}), z.string().trim().min(1).max(128)).refine(value => {
  const names = Object.keys(value);
  return names.length <= 32 && new Set(names.map(name => name.trim())).size === names.length;
}).transform(value => Object.fromEntries(Object.entries(value).map(([name, expected]) => [name.trim(), expected])));
const line = z.object({ lineId: waitId, itemGroupId: waitId, quantity, parentLineId: waitId.optional(), pricingGroupId: waitId.optional(),
  pricingUnit: z.enum(RENTAL_PRICING_UNIT_CODES).optional(), usageQuantity: z.number().finite().positive().max(10000000).optional(),
  alternativeItemGroupIds: z.array(waitId).max(12).optional(), requirements: requirements.optional() }).strict();
const service = z.object({ serviceId: waitId, quantity, scheduledStartAt: instant.optional(), scheduledEndAt: instant.optional(),
  serviceLocationId: waitId.optional() }).strict().refine(v => (!v.scheduledStartAt && !v.scheduledEndAt)
    || !!v.scheduledStartAt && !!v.scheduledEndAt && v.scheduledStartAt < v.scheduledEndAt);
// 此结构同时读取历史原件。新办理的服务唯一性在原号回放之后单独核对，不能在这里封死旧意向善后。
export const demandSchema = place.extend({ lines: z.array(line).min(1).max(100), startAt: instant, endAt: instant,
  earliestStartAt: instant.optional(), latestStartAt: instant.optional(),
  timeZone: z.string().trim().min(1).max(80).refine(isValidTimeZone),
  alternativeLocations: z.array(place).max(8).optional(), deliveryAddressId: waitId.optional(),
  services: z.array(service).max(50).optional(), budget: z.object({ amount: z.number().finite().nonnegative().max(9999999999.99)
    .refine(n => Number(n.toFixed(2)) === n), currency: z.enum(["CNY", "HKD", "MOP", "TWD", "SGD", "USD", "EUR"]).refine(c => RENTAL_CURRENCY_CODES.includes(c)) }).strict().optional()
}).strict().refine(d => {
  const index = new Map(d.lines.map(l => [l.lineId, l]));
  if (index.size !== d.lines.length || d.startAt >= d.endAt || (d.earliestStartAt ?? d.startAt) > d.startAt
    || (d.latestStartAt ?? d.startAt) < d.startAt || Date.parse(d.latestStartAt ?? d.startAt) - Date.parse(d.earliestStartAt ?? d.startAt) > 90 * 86400000) return false;
  return d.lines.every(item => {
    const visited = new Set<string>(); let parent = item.parentLineId;
    while (parent) {
      if (visited.has(parent) || !index.has(parent)) return false;
      visited.add(parent); parent = index.get(parent)?.parentLineId;
    }
    return true;
  });
}, "候补时间、弹性范围或附件归属无效");
const fields = z.object({ demand: demandSchema, expiresAt: instant.optional(),
  consent: z.object({ sms: z.boolean(), intervalHours: z.number().int().min(24).max(8760).optional() }).strict().optional() }).strict();
const command = z.object({ operationId: operation, confirmed: z.literal(true), reason: z.string().trim().min(1).max(240).optional() }).strict();
const target = z.object({ intentId: waitId, expectedRevision: z.number().int().positive().max(2147483646) }).strict();
const search = z.union([target, z.object({ demand: demandSchema }).strict()]);
const register = command.extend({ fields });
const revise = register.extend(target.shape);
const control = command.extend({ ...target.shape, action: z.enum(["pause", "resume", "cancel"]) });
const delegated = { customerId: waitId, delegationId: waitId };
const list = z.object({ status: z.enum(WAITLIST_STATUSES).optional(), locationId: waitId.optional(), itemGroupId: waitId.optional(),
  from: instant.optional(), before: instant.optional(), reason: z.enum(["available", "shortage", "unsupported", "restricted", "unavailable", "incomplete"]).optional(),
  page: z.number().int().min(1).max(100000).optional(), pageSize: z.number().int().min(1).max(100).optional() }).strict();
const period = z.object({ from: instant, before: instant, asOf: instant, locationId: waitId.optional(), itemGroupId: waitId.optional() }).strict();
// 这里仅校验区间形状。统计、明细及联合经营统一在原读事务中按数据库快照上界约束截止。
const withinPeriod = (p: z.output<typeof period>) => p.from < p.before && p.from <= p.asOf
  && Date.parse(p.before) - Date.parse(p.from) <= 366 * 86400000;
const statistics = period.refine(withinPeriod);
const insight = period.extend({
  compare: z.array(z.object({ locationId: waitId, itemGroupId: waitId }).strict()).min(1).max(100).optional(),
  exportVersion: z.string().regex(/^[0-9a-f]{64}$/u).optional()
}).refine(withinPeriod).refine(p => !p.compare || new Set(p.compare.map(key => JSON.stringify(key))).size === p.compare.length);
export const waitInputs = {
  paging: z.object({ page: z.string().regex(/^[1-9][0-9]{0,5}$/).transform(Number).pipe(z.number().max(100000)).optional(),
    pageSize: z.string().regex(/^[1-9][0-9]{0,2}$/).transform(Number).pipe(z.number().max(100)).optional() }).strict(),
  search, register, revise, control,
  staffSearch: z.union([target.extend(delegated), z.object({ ...delegated, demand: demandSchema }).strict()]),
  staffRegister: register.extend(delegated), staffRevise: revise.extend(delegated), staffControl: control.extend(delegated),
  delegate: command.extend({ employeeId: waitId, locationId: waitId, expiresAt: instant }),
  revoke: command.extend({ delegationId: waitId }), open: command.extend({ opportunityId: waitId }),
  quote: z.object({ operationId: operation, confirmed: z.literal(true), source: search, candidateId: waitId, observedAt: instant }).strict(),
  order: z.object({ operationId: operation, confirmed: z.literal(true), quoteId: waitId, quoteOperationId: operation }).strict(),
  list, staffList: list.extend({ customerId: waitId.optional() }),
  preview: z.object({ locationId: waitId }).strict(), notify: command.extend({ locationId: waitId, batchKey: z.string().regex(/^[a-f0-9]{64}$/) }),
  statistics, insight,
  conversions: z.object({ period: statistics, page: list.shape.page, pageSize: list.shape.pageSize,
    source: z.enum(["instant", "intent"]).optional(), stage: z.enum(["quoted", "converted", "cancelled"]).optional(),
    intentId: waitId.optional() }).strict().refine(q => !(q.intentId && q.source === "instant"))
};
export function parseWait<S extends z.ZodTypeAny>(schema: S, value: unknown): z.output<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestException({ message: "候补条件无效", fields: parsed.error.issues.map(issue => issue.path.join(".")) });
  return parsed.data;
}
/** 与原报价相同：同一服务只认一行，时地不同也不能代客户合并或丢弃。字段缺省不补服务。 */
export function waitServiceIdsUnique(services: readonly { serviceId: string }[] | undefined) {
  if (services === undefined) return true;
  if (!Array.isArray(services)) return false;
  const seen = new Set<string>();
  for (const service of services) {
    if (!service || typeof service.serviceId !== "string" || !service.serviceId || seen.has(service.serviceId)) return false;
    seen.add(service.serviceId);
  }
  return true;
}
/** 仅约束新需求/继续办理；历史结构解析、原号核对和停止提醒不得借此重新裁定旧操作。 */
export function assertWaitServiceLines(demand: Pick<WaitlistDemand,"services">) {
  if (!waitServiceIdsUnique(demand.services))
    throw new BadRequestException("同一增值服务在一次报价中只能出现一行，请用数量表达多份");
}
export function waitDeadline({ demand, expiresAt }: WaitlistFields) {
  return new Date(Math.min(Date.parse(demand.latestStartAt ?? demand.startAt), expiresAt ? Date.parse(expiresAt) : Infinity));
}
const distinct = (v: string[]) => [...new Set(v)].sort();
export function waitLocations(d: WaitlistDemand) {
  return distinct([...([d, ...d.alternativeLocations ?? []].flatMap(p => [p.fulfillmentLocationId, p.returnLocationId ?? p.fulfillmentLocationId])),
    ...(d.services ?? []).flatMap(s => s.serviceLocationId ? [s.serviceLocationId] : [])]);
}
export function waitItems(d: WaitlistDemand) {
  return distinct(d.lines.flatMap(l => [l.itemGroupId, ...l.alternativeItemGroupIds ?? []]));
}
export function waitDemandKey(d: WaitlistDemand) {
  const siblings = new Map<string | undefined, WaitlistLine[]>();
  for (const row of d.lines) {
    const group = siblings.get(row.parentLineId) ?? [];
    group.push(row); siblings.set(row.parentLineId, group);
  }
  function normalized(parent?: string): [string, number][] {
    const grouped = new Map<string, number>();
    for (const row of siblings.get(parent) ?? []) {
      const { lineId, parentLineId, quantity, alternativeItemGroupIds, requirements, ...attributes } = row;
      const children = normalized(lineId);
      // 同义附件仅在同一父项内合量。带附件、按用量或分组计价的行须保留每份实际数量。
      const key = requestFingerprint({ attributes, requirements: requirements ?? {},
        alternatives: distinct((alternativeItemGroupIds ?? []).filter(id => id !== row.itemGroupId)),
        fixed: children.length || row.usageQuantity !== undefined || row.pricingGroupId ? [quantity, children] : undefined });
      grouped.set(key, (grouped.get(key) ?? 0) + quantity);
    }
    return [...grouped].sort();
  }
  const destination = (p: Pick<WaitlistDemand, "fulfillmentMode" | "fulfillmentLocationId" | "returnLocationId">) =>
    requestFingerprint([p.fulfillmentMode, p.fulfillmentLocationId, p.returnLocationId ?? p.fulfillmentLocationId]);
  const origin = destination(d);
  return requestFingerprint({ lines: normalized(), origin, deliveryAddressId: d.deliveryAddressId,
    alternatives: distinct((d.alternativeLocations ?? []).map(destination).filter(x => x !== origin)),
    start: d.startAt, end: d.endAt, earliest: d.earliestStartAt ?? d.startAt, latest: d.latestStartAt ?? d.startAt,
    budget: d.budget, services: (d.services ?? []).map(s => requestFingerprint(s)).sort() });
}
