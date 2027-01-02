/** 案件跟进只追加，不改原检查、费用、保障或资金。每项按原异常序号唯一绑定。 */
import { ConflictException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { assetProfileId } from "./asset-operating-profile";
import { inspectionClaimCommand, type ClaimGap, type ClaimOrigin, type InspectionClaimCase,
  type InspectionClaimCommand, type InspectionClaimEvent, type InspectionClaimItem, type InspectionClaimsView } from "./inspection-claims";
import { requestFingerprint } from "./postgres-idempotency";
import { readInspectionClaimSources } from "./postgres-inspection-claim-sources";

export type ClaimScope = { tenantId: string; workspaceId: string; userId: string; manage: boolean };
type Tx = Prisma.TransactionClient;
type Row = { caseId: string; revision: number; action: string; inspectionId: string | null; exceptionIndex: number | null;
  recordedAt: Date; recordedBy: string; operationId: string; requestHash: string; body: unknown };
const broken = () => new ConflictException("案件修订与检查依据不一致，请核对原记录");
const originKey = (source: ClaimOrigin) => JSON.stringify([source.inspectionId, source.exceptionIndex]);
export const claimRequest = (orderId: string, caseId: string, command: InspectionClaimCommand) => ({ orderId, caseId, command });

function recorded(row: Row, orderId: string) {
  const command = inspectionClaimCommand.safeParse(row.body).data;
  const source = command && "source" in command ? command.source : null;
  if (!command || command.action !== row.action || row.operationId !== command.operationId
    || !assetProfileId.safeParse(row.recordedBy).success || !assetProfileId.safeParse(row.caseId).success
    || row.revision !== command.expectedRevision + 1 || (source?.inspectionId ?? null) !== row.inspectionId
    || (source?.exceptionIndex ?? null) !== row.exceptionIndex || !Number.isFinite(row.recordedAt?.getTime())
    || requestFingerprint(claimRequest(orderId, row.caseId, command)) !== row.requestHash) throw broken();
  return command;
}

function event(command: InspectionClaimCommand, row: Row): InspectionClaimEvent {
  return { revision: row.revision, action: command.action, recordedAt: row.recordedAt.toISOString(),
    recordedBy: row.recordedBy, reason: command.reason, source: "source" in command ? command.source : null,
    timing: "timing" in command ? command.timing : null, resolution: "resolution" in command ? command.resolution : null,
    outstanding: "outstanding" in command ? command.outstanding : null };
}

// 同一事件的时点须落在全部关联实物的持有区间内。后补时点仍受原交付和各次发现时间限制。
function conflictingTime(moments: Set<number>, items: InspectionClaimItem[]) {
  if (moments.size > 1) return true;
  const earliest = Math.max(-Infinity, ...items.flatMap(item => item.incidentNotBefore ? [Date.parse(item.incidentNotBefore)] : []));
  const latest = Math.min(...items.map(item => Date.parse(item.discoveredAt)));
  return !(earliest <= latest) || [...moments].some(at => !(earliest <= at && at <= latest));
}

// 补录事故时间不改变原裁定或免赔。发现时间取各检查中最早一笔。
function assess(target: InspectionClaimCase, items: InspectionClaimItem[], manage: boolean, unbound: boolean) {
  const gaps = new Set<ClaimGap>();
  const at = target.timing && Date.parse(target.timing.occurredAt);
  const moments = new Set<number>();
  if (at !== null) moments.add(at);
  for (const item of items) {
    for (const gap of item.gaps) if (gap !== "incident_unverified" || at === null) gaps.add(gap);
    if (item.incidentAt && !item.gaps.includes("incident_unverified")) moments.add(Date.parse(item.incidentAt));
    if (Date.parse(item.discoveredAt) < Date.parse(target.discoveredAt)) target.discoveredAt = item.discoveredAt;
  }
  if (conflictingTime(moments, items)) gaps.add("incident_conflict");
  target.gaps = [...gaps];
  if (!manage) return;
  if (target.state === "closed") { target.actions = ["reopen"]; return; }
  target.actions = ["supplement", "verify_time"];
  if (unbound) target.actions.push("link");
  if (!gaps.size && items.every(item => item.review !== "pending" && item.chargeNet !== null
    && (item.response === "confirmed" || item.response === "not_required"))) target.actions.push("close");
}

export async function inspectionClaimBook(tx: Tx, scope: ClaimScope, orderId: string) {
  const { tenantId, workspaceId, manage } = scope;
  const raw = await readInspectionClaimSources(tx, scope, orderId);
  const rows = await tx.$queryRaw<Row[]>(sql`
    SELECT "caseId",revision,action,"inspectionId","exceptionIndex","recordedAt","recordedBy","operationId","requestHash",body
    FROM rental_inspection_claim_events WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "orderId"=${orderId}
    ORDER BY "caseId",revision`);
  const bySource = new Map(raw.items.map(item => [originKey(item), item]));
  const groups = new Map<string, { target: InspectionClaimCase; items: InspectionClaimItem[] }>();
  for (const row of rows) {
    const command = recorded(row, orderId), change = event(command, row);
    if (command.action === "register") {
      if (groups.has(row.caseId)) throw broken();
      groups.set(row.caseId, { items: [], target: { id: row.caseId, incident: command.incident, revision: 0,
        state: "open", discoveredAt: change.recordedAt, history: [], timing: null, gaps: [], actions: [] } });
    }
    const group = groups.get(row.caseId);
    if (!group || group.target.revision !== command.expectedRevision
      || (group.target.state === "closed") !== (command.action === "reopen")) throw broken();
    const { target, items } = group;
    if (change.source) {
      const item = bySource.get(originKey(change.source));
      if (!item || item.caseId || Date.parse(item.discoveredAt) > row.recordedAt.getTime()) throw broken();
      item.caseId = row.caseId;
      items.push(item);
    }
    target.history.push(change);
    target.revision = row.revision;
    if (change.timing) target.timing = change.timing;
    target.state = change.action === "close" ? "closed" : "open";
  }
  const unbound = raw.items.some(item => !item.caseId);
  for (const { target, items } of groups.values()) assess(target, items, manage, unbound);
  const view: InspectionClaimsView = { ...raw, orderId, canRegister: manage && unbound,
    cases: [...groups.values()].map(group => group.target).sort((a,b) => b.discoveredAt.localeCompare(a.discoveredAt)) };
  return { view, rows, groups, bySource };
}

export function claimDenial(book: Awaited<ReturnType<typeof inspectionClaimBook>>, caseId: string, command: InspectionClaimCommand) {
  const group = book.groups.get(caseId);
  if (command.sourceVersion !== book.view.sourceVersion) return "原检查或费用已变更，请核对后重新确认";
  if ((group?.target.revision ?? 0) !== command.expectedRevision) return "案件已变更，请先读取当前修订";
  if (command.action === "register" ? !book.view.canRegister : !group?.target.actions.includes(command.action))
    return "请先核对案件状态、事故时点、原责任、客户回应与费用明细";
  const item = "source" in command ? book.bySource.get(originKey(command.source)) : undefined;
  if ("source" in command && (!item || item.caseId)) return "未找到可关联的原检查异常，已归案的异常请查原案件";
  if (command.action === "supplement" || command.action === "reopen" || command.action === "close") return;
  const timing = "timing" in command ? command.timing : group?.target.timing;
  const linked = [...(group?.items ?? []), ...(item ? [item] : [])];
  const moments = new Set(linked.flatMap(value => value.incidentAt && !value.gaps.includes("incident_unverified")
    ? [Date.parse(value.incidentAt)] : []));
  if (timing) moments.add(Date.parse(timing.occurredAt));
  if (conflictingTime(moments, linked))
    return "发生时点与原检查或其他受损项目不符，请核清同一事件的依据";
}

export async function appendClaimEvent(tx: Tx, scope: ClaimScope, orderId: string, caseId: string, command: InspectionClaimCommand) {
  const { tenantId, workspaceId, userId } = scope, source = "source" in command ? command.source : null;
  const requestHash = requestFingerprint(claimRequest(orderId, caseId, command));
  const [row] = await tx.$queryRaw<{ recordedAt: Date }[]>(sql`
    INSERT INTO rental_inspection_claim_events ("tenantId","workspaceId","orderId","caseId",revision,action,"inspectionId",
      "exceptionIndex","recordedAt","recordedBy","operationId","requestHash",body)
    VALUES (${tenantId},${workspaceId},${orderId},${caseId},${command.expectedRevision+1},${command.action},
      ${source?.inspectionId ?? null},${source?.exceptionIndex ?? null},clock_timestamp() AT TIME ZONE 'UTC',${userId},
      ${command.operationId},${requestHash},${JSON.stringify(command)}::jsonb) RETURNING "recordedAt"`);
  return row.recordedAt.toISOString();
}
