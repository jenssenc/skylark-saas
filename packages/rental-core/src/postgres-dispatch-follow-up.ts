/** 按原异常修订和站点读取后续入口。运输回执证明交接关系，案件及通知仍各自核权和核原件。 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { isDeepStrictEqual } from "node:util";
import { RENTAL_INDUSTRY_FEATURES } from "./industry-entitlements";
import { CLAIM_MANAGE, CLAIM_VIEW } from "./inspection-claims";
import { inspectionClaimBook } from "./postgres-inspection-claims";
import { backhaulIncident, dispatchClock, dispatchHandovers, dispatchRelatedRevision,
  type StoredRoute } from "./postgres-dispatch-storage";
import { dispatchReturnCargo, dispatchWarehouseChecks, loadDispatchManifest } from "./postgres-dispatch-execution";
import { verifyDispatchHandover, type DispatchReturnAllocation, type HandoverCheck } from "./postgres-dispatch-handover";
import { readDispatchIncidentSource } from "./postgres-dispatch-incident-source";
import { findDispatchNotification, observeDispatchNotification, prepareDispatchNotification } from "./postgres-dispatch-notifications";
import type { DispatchActor, DispatchServices, DispatchTx } from "./transport-dispatch-access";
import type { DispatchFollowUpInspection, DispatchFollowUpQuery, DispatchFollowUpState, DispatchFollowUpView } from "./transport-dispatch-follow-up";

function unavailableSource(error: unknown): DispatchFollowUpState {
  if (error instanceof ForbiddenException || error instanceof NotFoundException) return "restricted";
  if (error instanceof BadRequestException || error instanceof ConflictException || error instanceof ServiceUnavailableException) return "pending";
  throw error;
}

async function readInspections(tx: DispatchTx, actor: DispatchActor, route: StoredRoute, incident: StoredRoute,
  stop: number, items: DispatchFollowUpView["items"]): Promise<DispatchFollowUpView["inspection"]> {
  const source = route.plan.stops[stop - 1].source;
  const canRecord = actor.allowed("rental-os:order:operate")
    || actor.allowed(source.direction === "outbound" ? "rental-os:order:pickup" : "rental-os:order:return");
  try {
    const manifest = loadDispatchManifest(route), handovers = await dispatchHandovers(tx, actor, route);
    const entry = manifest[stop - 1], returned: DispatchReturnAllocation[] = [];
    let stage: "pickup" | "return", check: HandoverCheck, receipts: string[], recorded: string[];
    if (source.direction === "outbound") {
      const handover = handovers.find(row => row.stop === stop);
      if (!handover) return { state: "pending", canRecord, references: [], reasons: ["本趟尚无该站已核原交付检查，请沿原订单办理并核对原号"] };
      const event = await dispatchRelatedRevision(tx, actor, route, handover.expectedRevision + 1);
      const previous = await dispatchRelatedRevision(tx, actor, route, handover.expectedRevision);
      if (event.command.action !== "handover" || !isDeepStrictEqual(event.command, handover)
        || previous.state !== "in_review" || previous.stop !== stop || previous.command.action !== "arrive")
        throw new ConflictException("原交接前序待核");
      stage = "pickup";
      check = { source, items: entry.items, appointmentHash: entry.appointmentHash, reference: handover.reference,
        from: Date.parse(previous.occurredAt), to: Date.parse(handover.occurredAt) };
      receipts = await verifyDispatchHandover(tx, actor, stage, route.plan.locationId, [check]);
      recorded = event.originReceipts;
    } else {
      const command = route.command;
      if (command.action !== "warehouse" && command.action !== "receive_return")
        return { state: "pending", canRecord, references: [], reasons: ["本趟尚未核定该批仓库实收，客户交回或在途不证明原检查完成"] };
      stage = "return";
      const affected = command.action === "receive_return"
        ? dispatchReturnCargo(route, manifest, await backhaulIncident(tx, actor, route)).affected : undefined;
      const selected = dispatchWarehouseChecks(route, manifest, command, handovers, affected).find(row => row.source.orderId === source.orderId);
      if (!selected || !isDeepStrictEqual(selected.source, source)) throw new ConflictException("本批原仓库接收待核");
      check = selected;
      receipts = await verifyDispatchHandover(tx, actor, stage, route.plan.locationId, [check], returned);
      // 多站仓库收据保留整组顺序，本读口只投影指定原站的已核子集。
      const recordedIds = new Set(route.originReceipts);
      if (new Set(receipts).size !== receipts.length || receipts.some(id => !recordedIds.has(id)))
        throw new ConflictException("原回仓收据待核");
      recorded = receipts;
    }
    if (!isDeepStrictEqual(receipts, recorded)) throw new ConflictException("原交接收据待核");
    const originals = await tx.rentalInspectionRecord.findMany({ where: { tenantId: actor.tenantId, workspaceId: actor.workspaceId,
      orderId: source.orderId, id: { in: receipts }, stage }, select: { id: true, revision: true, stage: true, createdAt: true } });
    if (!originals.length) return { state: "pending", canRecord, references: [], reasons: ["原交接已有回执但缺少可核原检查，保留运输异常待办"] };
    if (originals.length !== 1) throw new ConflictException("本批原检查关系不唯一");
    const original = originals[0];
    if (!Number.isSafeInteger(original.revision) || original.revision < 1 || !Number.isFinite(original.createdAt.getTime())
      || original.createdAt.getTime() > Date.parse(route.occurredAt)) throw new ConflictException("原检查版本或时点待核");
    const returnedBySource = new Map(returned.map(row => [row.sourceAllocationId, row]));
    const originalQuantities = new Map(entry.items.map(row => [row.allocationId, row.quantity]));
    if (returnedBySource.size !== returned.length || originalQuantities.size !== entry.items.length)
      throw new ConflictException("原交接分配关系不唯一");
    const portions = items.map(item => {
      const part = stage === "return" ? returnedBySource.get(item.allocationId) : undefined;
      if (stage === "return" && (!part || part.quantity !== item.quantity)
        || stage === "pickup" && originalQuantities.get(item.allocationId) !== item.quantity)
        throw new ConflictException("原异常与检查份额尚未逐项对应");
      return { sourceAllocationId: item.allocationId, allocationId: part?.allocationId ?? item.allocationId,
        itemGroupId: item.itemGroupId, assetId: item.assetId, quantity: item.quantity };
    });
    const after = original.createdAt.getTime() > Date.parse(incident.occurredAt);
    const reference: DispatchFollowUpInspection = { inspectionId: original.id, revision: original.revision, stage,
      locationId: route.plan.locationId, role: after ? "handover" : "baseline", items: portions };
    return { state: after ? "available" : "pending", canRecord, references: [reference], reasons: after ? []
      : ["原检查早于异常或与异常同刻，仅供原基线回读，本次异常仍需核对事后检查"] };
  } catch (error) {
    const state = unavailableSource(error);
    return { state, canRecord: state === "restricted" ? false : canRecord, references: [], reasons: [state === "restricted"
      ? "本批原检查不在当前可核范围，运输异常继续保留" : "本批原交接、实收或异常份额依据待核，请沿原订单和原操作号查询"] };
  }
}

async function readClaims(tx: DispatchTx, actor: DispatchActor, services: DispatchServices, orderId: string,
  inspection: DispatchFollowUpView["inspection"]): Promise<DispatchFollowUpView["claims"]> {
  if (!actor.allowed(CLAIM_VIEW)) return { state: "restricted", sourceVersion: null, references: [], reasons: ["查看原案件另需案件查看权限"] };
  const originals = inspection.references.filter(row => row.role === "handover");
  if (!originals.length) return { state: "pending", sourceVersion: null, references: [], reasons: ["尚无本批可核的事后检查，保留原异常并沿原检查办理"] };
  try {
    await services.entitlement(tx, actor, RENTAL_INDUSTRY_FEATURES.claims);
    const book = await inspectionClaimBook(tx, { ...actor, manage: actor.allowed(CLAIM_MANAGE) }, orderId);
    const references: DispatchFollowUpView["claims"]["references"] = [];
    let incomplete = false;
    for (const item of book.view.items) {
      const original = originals.find(row => row.inspectionId === item.inspectionId);
      if (!original) continue;
      const part = original.items.find(row => row.allocationId === item.allocationId);
      // 同批检查可以包含其他实物，已明确属于其他分配的异常不成为本次运输异常的缺证。
      if (item.allocationId !== null && !part) continue;
      if (!part || item.revision !== original.revision || item.stage !== original.stage || item.locationId !== original.locationId
        || item.itemGroupId !== part.itemGroupId || item.assetId !== part.assetId || item.quantity !== part.quantity) {
        incomplete = true;
        continue;
      }
      const target = item.caseId ? book.groups.get(item.caseId)?.target : undefined;
      if (item.caseId && !target) throw new ConflictException("原案件依据待核");
      references.push({ inspectionId: item.inspectionId, exceptionIndex: item.exceptionIndex, allocationId: part.allocationId,
        quantity: part.quantity, caseId: target?.id ?? null, caseRevision: target?.revision ?? null, caseState: target?.state ?? null,
        canRegister: !item.caseId && actor.allowed(CLAIM_MANAGE) && book.view.canRegister });
    }
    await services.entitlement(tx, actor, RENTAL_INDUSTRY_FEATURES.claims);
    return { state: incomplete ? "pending" : "available", sourceVersion: book.view.sourceVersion, references,
      reasons: incomplete ? ["部分原检查异常缺少对应本批的实物或数量依据，相关案件入口保留待核"]
        : references.length ? ["引用指向本批原检查异常，事故责任、收费和结案仍由原案件裁定"]
          : ["本批原检查没有可引用的异常，不据此销除已登记的运输异常"] };
  } catch (error) {
    const state = unavailableSource(error);
    return { state, sourceVersion: null, references: [], reasons: [state === "restricted"
      ? "当前权益或对象范围不足以读取原案件，运输异常继续保留" : "原检查或案件版本依据待核，请沿原对象查询"] };
  }
}

async function readNotification(tx: DispatchTx, actor: DispatchActor, services: DispatchServices, route: StoredRoute, incident: StoredRoute,
  stop: number, orderId: string, notificationId?: string): Promise<DispatchFollowUpView["notifications"]> {
  const canRead = actor.allowed("system:integration:manage");
  const base = { scope: "order" as const, canRead, canSend: false, incidentDelivery: "unverified" as const, original: null };
  if (!canRead) return { ...base, state: "restricted", reasons: ["原通知查看和人工发送另按外部接入权限及当前对象范围核对"] };
  try {
    const binding = await findDispatchNotification(tx, actor, notificationId ? { notificationId }
      : { routeId: route.routeId, planRevision: route.planRevision, incidentRevision: incident.revision, stop });
    if (binding && binding.routeId === route.routeId && binding.planRevision === route.planRevision
      && binding.incidentRevision === incident.revision && binding.incidentOperationId === incident.operationId
      && binding.stop === stop && binding.orderId === orderId) {
      const observation = await observeDispatchNotification(tx, actor, binding);
      return { ...base, state: "available", canSend: false, ...observation };
    }
    if (binding && !notificationId) throw new ConflictException("本次异常通知关联与原件不符");
  } catch (error) {
    const state = unavailableSource(error);
    return { ...base, state, canSend: false, reasons: [state === "restricted"
      ? "本次异常的原通知不在当前可核范围，原异常待办保留"
      : "本次异常的通知来源、原通知或部署接点待核，只查原号，禁止另号发送"] };
  }
  if (!notificationId) {
    try {
      const preparation = await prepareDispatchNotification(tx, actor, services, { routeId: route.routeId, revision: route.revision,
        incidentRevision: incident.revision, incidentOperationId: incident.operationId, stop });
      return { ...base, state: "pending", canSend: true, templates: preparation.templates.map(row => row.preview),
        reasons: ["本次异常尚无原通知关联，请按原模板填写变量并明确确认，正式办理仍须重新核对原件及配置"] };
    } catch (error) {
      const state = unavailableSource(error);
      return { ...base, state, templates: [], reasons: [error instanceof Error ? error.message : "本次异常通知的发送准备依据待核"] };
    }
  }
  const row = await tx.rentalNotificationLog.findFirst({ where: { tenantId: actor.tenantId, workspaceId: actor.workspaceId,
    id: notificationId, businessObjectType: "order", businessObjectId: orderId, status: { not: "draft" } },
    select: { id: true, eventCode: true, channel: true, status: true, createdAt: true } });
  if (!row) return { ...base, state: "pending", reasons: ["未核到关联本原订单的通知原件，不能认定本次异常已发送或未发送"] };
  const statuses = ["queued", "sent", "delivery_pending", "delivered", "delivery_failed", "failed", "delivery_uncertain", "simulated", "simulation_failed"];
  if (!statuses.includes(row.status) || !["sms", "email", "wechat", "app_push"].includes(row.channel)
    || !Number.isFinite(row.createdAt.getTime()))
    return { ...base, state: "pending", reasons: ["原通知状态依据不完整，请沿原通知号核对"] };
  // 原通知状态只说明该条消息的投递。订单关联与联系记录均不能补出本次异常的发送来源。
  return { ...base, state: "available", original: { ...row, channel: row.channel as NonNullable<DispatchFollowUpView["notifications"]["original"]>["channel"],
    status: row.status as NonNullable<DispatchFollowUpView["notifications"]["original"]>["status"], createdAt: row.createdAt.toISOString() },
    reasons: ["此为原订单通知引用，不能据此证明本次运输异常已通知；送达只核原渠道回执",
      "本次异常通知待核，需原通知链提供异常原操作、派单修订和站点的正式绑定依据"] };
}

export async function readDispatchFollowUp(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  query: DispatchFollowUpQuery): Promise<DispatchFollowUpView> {
  const { route, incident, selected, items } = await readDispatchIncidentSource(tx, actor, query);
  const command = incident.command;
  const inspection = await readInspections(tx, actor, route, incident, query.stop, items);
  const claims = await readClaims(tx, actor, services, selected.source.orderId, inspection);
  const notifications = await readNotification(tx, actor, services, route, incident, query.stop, selected.source.orderId, query.notificationId);
  const { kind, reference, custody, contactAttempt, positionReference, affected } = command;
  return { routeId: route.routeId, revision: route.revision, planRevision: route.planRevision, state: route.state,
    observedAt: await dispatchClock(tx), incident: { revision: incident.revision, operationId: incident.operationId,
      occurredAt: incident.occurredAt, stop: incident.stop, kind, reference, custody, contactAttempt,
      ...(positionReference && { positionReference }), ...(affected && { affected }) },
    stop: query.stop, source: selected.source, locationId: route.plan.locationId, items, inspection, claims, notifications };
}
