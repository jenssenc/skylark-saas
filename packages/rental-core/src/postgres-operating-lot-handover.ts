/** 在原批次事务内核对原件。拆并前和经营读写共用同一交接规则，始终从原支出事件计算。 */
import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { isDeepStrictEqual } from "node:util";
import type { RentalCoreFactTransaction as Tx } from "./core-fact-storage";
import { assetPeriodCommand } from "./asset-accounting-period";
import { assetMonth, costKey, type Payment } from "./asset-accounting-ledger";
import { paymentOf, type PeriodEvent } from "./asset-accounting-statement";
import { isValidTimeZone } from "./business-day";
import { LOT_RENT_METHOD } from "./order-rent-confirmation";
import { requestFingerprint } from "./postgres-idempotency";
import { ReceiptCostRecord } from "./receipt-costs";
import { lotPortionTotals, type OperatingLot, type OperatingLotEvent } from "./operating-lots";
import type { OperatingLotCosts } from "./operating-lot-costs";
import { combineLotPayments, paymentsByCost, transferLotPaymentGroup, type LotPaymentShare } from "./operating-lot-handover";

const invalid = () => new ServiceUnavailableException("批次原经营事件或拆并依据不完整");
const pending = () => new ConflictException("原批次存在无法逐笔交接的经营事实，请先核对原批次及其凭证");
type Scope = Pick<OperatingLot, "tenantId" | "workspaceId">;
type Node = { lot: OperatingLot; history: OperatingLotEvent[] };
type EventRow = { id: string; targetId: string; revision: number; action: string; paymentLine: string | null;
  originalCost: unknown; currentCost: unknown; closedMonth: string | null; adjustmentMonth: string | null;
  recordedBy: string; recordedAt: Date; operationId: string; month: string; body: { fingerprint: string; event: PeriodEvent } };

/** 仓库办理只在锁内判断能否交接，不投影供应方、付款资料或金额。经营读取另走原成本对象授权。 */
export async function lotCostForRestructure(tx: Tx, scope: Scope, claimId: string) {
  const [row] = await tx.$queryRaw<{ body: unknown; revision: number; acquisitionId: string }[]>(sql`
    SELECT c.body, c.revision, c."acquisitionId" FROM rental_receipt_costs c
    JOIN rental_receipt_cost_events e ON e."tenantId"=c."tenantId" AND e."workspaceId"=c."workspaceId"
      AND e.id=c.id AND e.revision=c.revision AND e.body->'after'=c.body
    WHERE c."tenantId"=${scope.tenantId} AND c."workspaceId"=${scope.workspaceId} AND c.id=${claimId}
      AND c.status='confirmed' AND e.body->>'action' IN ('confirm','correct')`);
  if (!row) return null;
  const record = ReceiptCostRecord.safeParse(row.body);
  if (!record.success || record.data.tenantId !== scope.tenantId || record.data.workspaceId !== scope.workspaceId
    || record.data.id !== claimId || record.data.status !== "confirmed" || record.data.revision !== row.revision
    || record.data.source.acquisitionId !== row.acquisitionId) throw invalid();
  return record.data;
}

/** 支出当时确实引用了这一版确认成本。后续仅更正说明或服务期时原分类仍可追溯，分类金额变动须待核。 */
function paymentSourceMatches(row: EventRow, scope: Scope) {
  const { event } = row.body;
  const { input } = event;
  if (input.action !== "spend") return true;
  const original = ReceiptCostRecord.safeParse(row.originalCost);
  const current = ReceiptCostRecord.safeParse(row.currentCost);
  if (!original.success || !current.success || input.source.kind !== "receipt") return false;
  const before = original.data, after = current.data;
  if (before.id !== input.source.id || before.revision !== input.source.revision || before.tenantId !== scope.tenantId
    || before.workspaceId !== scope.workspaceId || before.status !== "confirmed" || before.recordedAt > event.recordedAt
    || !Array.isArray(event.sourceRevisions) || !event.sourceRevisions.includes(requestFingerprint(before))
    || after.id !== before.id || after.tenantId !== before.tenantId || after.workspaceId !== before.workspaceId
    || after.status !== "confirmed" || after.revision < before.revision || !isDeepStrictEqual(before.source, after.source)) return false;
  if (before.revision === after.revision) return isDeepStrictEqual(before, after);
  return before.fields.allocations.length === after.fields.allocations.length && before.fields.allocations.every(item =>
    after.fields.allocations.some(other => other.classification === item.classification && other.amount === item.amount));
}

/** UNION 按批次去重。拆后再并时同一祖先只能读到一组原事件。 */
export async function lotPeriodHistory(tx: Tx, scope: Scope, ids: string[]) {
  const { tenantId, workspaceId } = scope;
  const ancestors = sql`WITH RECURSIVE ancestors(id) AS (
      SELECT id::text FROM rental_operating_lots WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id IN (${join(ids)})
      UNION
      SELECT p.id FROM ancestors a JOIN rental_operating_lots l ON l.id=a.id AND l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId}
        CROSS JOIN LATERAL jsonb_array_elements_text(l.body->'parentIds') p(id)
    )`;
  const rows = await tx.$queryRaw<EventRow[]>(sql`${ancestors} SELECT e.*, r.body->'after' AS "originalCost", c.body AS "currentCost"
      FROM rental_asset_accounting_events e JOIN ancestors a ON e."targetId"=a.id
      LEFT JOIN rental_receipt_cost_events r ON e.action='spend' AND r."tenantId"=e."tenantId" AND r."workspaceId"=e."workspaceId"
        AND r.id=e.body#>>'{event,input,source,id}' AND r.revision::text=e.body#>>'{event,input,source,revision}'
        AND r.body->>'action' IN ('confirm','correct')
      LEFT JOIN rental_receipt_costs c ON c."tenantId"=r."tenantId" AND c."workspaceId"=r."workspaceId" AND c.id=r.id
        AND c.status='confirmed' AND c.body->'revision'=to_jsonb(c.revision)
      WHERE e."tenantId"=${tenantId} AND e."workspaceId"=${workspaceId} AND e.kind='lot'
      ORDER BY e."targetId",e.revision`);
  // 实付沿祖先交接时也须有原办理收据，正文指纹本身不能证明该操作已提交。
  const keys = rows.map(row => requestFingerprint([workspaceId, row.recordedBy, row.operationId]));
  const receipts = rows.length ? await tx.$queryRaw<{ key: string; requestHash: string; response: unknown }[]>(sql`
    SELECT "idempotencyKey" AS key, "requestHash", response FROM rental_order_idempotency_records
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "orderId" IS NULL AND action='asset_period.command'
      AND status='succeeded' AND "idempotencyKey" IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(keys)} AS JSONB)))`) : [];
  if (receipts.length !== rows.length) throw invalid();
  const byKey = new Map(receipts.map(row => [row.key, row]));
  const history = new Map<string, PeriodEvent[]>();
  const unverified = new Set<string>();
  for (const [index, row] of rows.entries()) {
    const target = { kind: "lot", id: row.targetId };
    const events = history.get(row.targetId) ?? [];
    const event = row.body?.event;
    const original = byKey.get(keys[index]);
    const receipt = { target, action: row.action, operationId: row.operationId, status: "committed", revision: row.revision, eventId: row.id };
    if (!event || !assetPeriodCommand.safeParse(event.input).success || row.id !== event.id || row.revision !== events.length + 1
      || event.revision !== row.revision || row.body.fingerprint !== requestFingerprint({ tenantId, workspaceId, target, event })
      || row.action !== event.input.action || row.operationId !== event.input.operationId || row.month !== event.input.month
      || row.recordedBy !== event.recordedBy || row.recordedAt.toISOString() !== event.recordedAt
      || row.closedMonth !== (row.action === "close" ? row.month : null)
      || row.adjustmentMonth !== (event.input.action === "adjust" ? event.input.adjustmentMonth : null)
      || row.paymentLine !== ("reference" in event.input ? event.input.reference : null)
      || !original || original.requestHash !== requestFingerprint({ tenantId, workspaceId, actorId: row.recordedBy, target, input: event.input })
      || !isDeepStrictEqual(original.response, { tenantId, workspaceId, actorId: row.recordedBy, receipt })) throw invalid();
    if (!paymentSourceMatches(row, scope)) unverified.add(event.id);
    events.push(event);
    history.set(row.targetId, events);
  }
  // 原租金仍归原批次。拆并根份额不足以证明出租时是哪几件，后继只能标待核，不能套用今天的成员。
  const rented = await tx.$queryRaw<Array<{ id: string }>>(sql`${ancestors} SELECT a.id FROM ancestors a WHERE EXISTS (
    SELECT 1 FROM rental_confirmed_rent r WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId}
      AND r.body->>'method'=${LOT_RENT_METHOD} AND r.body->'assets' @> jsonb_build_array(jsonb_build_object('lotId',a.id)))`);
  return { history, unverified, rented: new Set(rented.map(row => row.id)) };
}

function assertTransition(parents: Node[], children: Node[]) {
  const { operationId, recordedBy, recordedAt } = children[0].history[0];
  const childIds = children.map(row => row.lot.id);
  const parentIds = parents.map(row => row.lot.id);
  const parentLots = parents.map(row => row.lot), childLots = children.map(row => row.lot);
  if (!isDeepStrictEqual(lotPortionTotals(parentLots), lotPortionTotals(childLots))) throw invalid();
  for (const { lot, history } of parents) {
    const event = history[1];
    if (!event || event.operationId !== operationId || event.recordedBy !== recordedBy || event.recordedAt !== recordedAt
      || lot.effectiveTo !== recordedAt || !isDeepStrictEqual(lot.childIds, childIds)) throw invalid();
  }
  for (const { lot, history } of children) {
    const event = history[0];
    if (event.operationId !== operationId || event.recordedBy !== recordedBy || event.recordedAt !== recordedAt
      || lot.effectiveFrom !== recordedAt || !isDeepStrictEqual(lot.parentIds, parentIds)) throw invalid();
  }
}

interface HandoverInput {
  target: OperatingLot;
  /** 尚未写入的本次子批次，顺序就是冻结的余分顺序。 */
  proposed?: OperatingLot[];
  zone?: string;
  lock: boolean;
  read(id: string): Promise<Node>;
  costs(lot: OperatingLot): Promise<OperatingLotCosts>;
  periods?: Awaited<ReturnType<typeof lotPeriodHistory>>;
}

export async function lotHandover(tx: Tx, input: HandoverInput) {
  const { target, proposed, lock } = input;
  const gaps = new Set<string>(), inheritedPayments: Payment[] = [], revisions: string[] = [];
  const result = { gaps, inheritedPayments, revisions };
  if (!target.parentIds.length) return result;
  const { history: events, unverified, rented } = input.periods ?? await lotPeriodHistory(tx, target, proposed ? target.parentIds : [target.id]);
  if (!rented.size && ![...events].some(([id, rows]) => id !== target.id && rows.some(row => row.input.action !== "policy"))) return result;
  let zone = input.zone;
  if (proposed) {
    const settings = await tx.$queryRaw<{ zone: string }[]>(sql`SELECT settings #>> '{calendar,timeZone}' AS zone
      FROM rental_tenant_business_settings WHERE "tenantId"=${target.tenantId} AND "workspaceId"=${target.workspaceId} FOR SHARE`);
    if (settings.length !== 1) throw pending();
    zone = settings[0].zone;
  }
  if (!zone || !isValidTimeZone(zone)) throw pending();
  const nodes = new Map<string, Node>();
  const read = async (ids: string[]) => {
    const rows: Node[] = [];
    for (const id of ids) {
      if (!nodes.has(id)) nodes.set(id, await input.read(id));
      rows.push(nodes.get(id)!);
    }
    return rows;
  };
  const payments = new Map<string, LotPaymentShare[]>();
  const visiting = new Set<string>();
  const unresolved = (code: "lot_payment_unassigned" | "lot_history_pending") => {
    if (lock) throw pending();
    gaps.add(code);
  };
  // 父批次自身的实付和它从更早修订取得的份额共同参加此次交接。只缓存已核定的结果。
  async function inherit(child: OperatingLot): Promise<LotPaymentShare[]> {
    if (!child.parentIds.length) return [];
    if (payments.has(child.id)) return payments.get(child.id)!;
    if (visiting.has(child.id)) throw invalid();
    visiting.add(child.id);
    const parents = await read(child.parentIds);
    let children: OperatingLot[];
    if (proposed && child.id === target.id) children = proposed;
    else {
      const siblings = await read(parents[0].lot.childIds);
      if (!siblings.some(row => row.lot.id === child.id)) throw invalid();
      assertTransition(parents, siblings);
      revisions.push(requestFingerprint(parents.map(row => row.history[1])));
      children = siblings.map(row => row.lot);
    }
    const distribution = new Map(children.map(row => [row.id, [] as LotPaymentShare[]]));
    for (const { lot } of parents) {
      if (!proposed && rented.has(lot.id)) {
        gaps.add("lot_history_pending");
        revisions.push(requestFingerprint({ lotId: lot.id, source: "unassigned_historical_rent" }));
      }
      const inherited = await inherit(lot);
      const own: LotPaymentShare[] = [];
      for (const event of events.get(lot.id) ?? []) {
        revisions.push(requestFingerprint({ lotId: lot.id, event }));
        const payment = paymentOf(event);
        if (!payment) {
          if (event.input.action !== "policy") unresolved("lot_history_pending");
          continue;
        }
        if (unverified.has(event.id) || event.currency !== lot.currency || event.zone !== zone
          || event.recordedAt < lot.recordedAt || event.recordedAt > child.effectiveFrom
          || Date.parse(payment.occurredAt) > Date.parse(event.recordedAt) || assetMonth(payment.occurredAt, event.zone) !== event.input.month) {
          unresolved("lot_payment_unassigned");
          continue;
        }
        own.push({ payment: { ...payment, originLotId: lot.id, originAmount: payment.amount }, amount: payment.amount });
      }
      if (!inherited.length && !own.length) continue;
      const basis = await input.costs(lot);
      revisions.push(requestFingerprint(basis));
      for (const shares of paymentsByCost([...inherited, ...own]).values()) {
        const projected = transferLotPaymentGroup(shares, basis.rows, children);
        if (!projected) { unresolved("lot_payment_unassigned"); continue; }
        for (const [id, value] of projected) distribution.get(id)!.push(...value);
      }
    }
    for (const [id, amounts] of distribution) payments.set(id, combineLotPayments(amounts));
    visiting.delete(child.id);
    return payments.get(child.id)!;
  }
  const transferred = await inherit(target);
  if (proposed || !transferred.length) return result;
  const basis = await input.costs(target);
  const local = (events.get(target.id) ?? []).flatMap(event => {
    const payment = paymentOf(event);
    return payment ? [{ payment, amount: payment.amount }] : [];
  });
  // 旧实现容许原批次和后继重复登记。超额时保留本批次原件，冲突的继承部分回到原批次待核。
  for (const [key, shares] of paymentsByCost(transferred)) {
    const combined = [...shares, ...local.filter(item => costKey(item.payment.source) === key)];
    if (combined.some(item => unverified.has(item.payment.id)) || !transferLotPaymentGroup(combined, basis.rows, [target])) {
      unresolved("lot_payment_unassigned");
      continue;
    }
    // 只投影已获权并逐笔守恒的原件。后继批次的退回仍绑定它所承接的那一份。
    for (const { payment, amount } of shares) inheritedPayments.push({ ...payment, amount });
  }
  return result;
}
