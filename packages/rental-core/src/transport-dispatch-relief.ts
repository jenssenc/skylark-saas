/** 故障救援沿原路线交接责任。调度安排与接收人实物确认分别留据，计划和原订单来源保持各自身份。 */
import { z } from "zod";
import { assetProfileId as id, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import type { DispatchPlan, DispatchRoute } from "./transport-dispatch";

const positive = z.number().int().min(1).max(2147483647);
const text = (length: number) => z.string().trim().min(1).max(length);
const time = z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)));
const operation = z.string().regex(new RegExp(ASSET_PROFILE_OPERATION_PATTERN));
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const load = z.object({ pieces: z.number().int().nonnegative().safe(), grams: z.number().int().nonnegative().safe(),
  cubicCentimeters: z.number().int().nonnegative().safe() }).strict();
const goods = z.array(z.object({ allocationId: id, quantity: positive }).strict()).max(1000);

export const dispatchReliefPlan = z.object({ driverId: id, driverRevision: positive, capacityId: id, capacityRevision: positive,
  startsAt: time, handlingMinutes: positive, positionReference: text(191), mode: z.enum(["continue", "return"]),
  stops: z.array(z.object({ stop: positive.max(100), arrivalAt: time, travelMinutes: positive, handlingMinutes: positive }).strict()).max(100),
  returnMinutes: positive, unloadingMinutes: positive, manualTravelBasis: text(500), manualTravelConfirmed: z.literal(true)
}).strict().refine(plan => plan.mode !== "return" || plan.stops.length === 0, "退回原仓须清空后续客户站点安排");
export type DispatchReliefPlan = z.infer<typeof dispatchReliefPlan>;
export const dispatchReliefAssessment = z.object({ routeId: z.string().uuid(), expectedRevision: positive, plan: dispatchReliefPlan }).strict();
export type DispatchReliefAssessment = z.infer<typeof dispatchReliefAssessment>;
const event = { routeId: z.string().uuid(), expectedRevision: positive, operationId: operation, occurredAt: time,
  confirmed: z.literal(true), reason: text(500) };
export const dispatchReliefAssignment = z.object({ ...event, action: z.literal("relief_assign"), plan: dispatchReliefPlan, planHash: hash }).strict();
export type DispatchReliefAssignment = z.infer<typeof dispatchReliefAssignment>;
export const dispatchReliefAcceptance = z.object({ ...event, action: z.literal("relief_accept"), offerOperationId: operation,
  positionReference: text(191), reference: text(191), goods }).strict();
export type DispatchReliefAcceptance = z.infer<typeof dispatchReliefAcceptance>;
export const dispatchReliefCancellation = z.object({ ...event, action: z.literal("relief_cancel"), offerOperationId: operation }).strict();
export type DispatchReliefCancellation = z.infer<typeof dispatchReliefCancellation>;
export const dispatchReliefDecline = dispatchReliefCancellation.extend({ action: z.literal("relief_decline") });
export type DispatchReliefDecline = z.infer<typeof dispatchReliefDecline>;
export type DispatchReliefCommand = DispatchReliefAssignment | DispatchReliefAcceptance | DispatchReliefCancellation | DispatchReliefDecline;

export const dispatchReliefPreview = z.object({ planHash: hash, incidentRevision: positive, sourceRevision: positive,
  fromDriverId: id, fromCapacityId: id, startsAt: time, endsAt: time, timeZone: text(80), peak: load,
  legs: z.array(z.object({ fromStop: z.number().int().min(0).max(100), departAt: time, earliestArrivalAt: time, load }).strict()).min(1).max(101),
  goods, basisHash: hash }).strict();
export type DispatchReliefPreview = z.infer<typeof dispatchReliefPreview>;
export const dispatchReliefExecution = z.object({ plan: dispatchReliefPlan, preview: dispatchReliefPreview,
  offerOperationId: operation, offerRevision: positive, acceptedAt: time, reference: text(191),
  fromDriverId: id, fromCapacityId: id }).strict();
export type DispatchReliefExecution = z.infer<typeof dispatchReliefExecution>;

/** 当前责任按最后一次真实接管裁定，原派单计划仍可单独追溯。 */
export function dispatchRouteResources(route: Pick<DispatchRoute, "plan" | "execution">):
  Pick<DispatchPlan, "driverId" | "driverRevision" | "capacityId" | "capacityRevision"> {
  return route.execution?.plan ?? route.plan;
}

export function dispatchBackhaul(route: Pick<DispatchRoute, "command" | "execution" | "returnIncidentRevision">) {
  return route.returnIncidentRevision !== undefined || route.command.action === "backhaul" || route.execution?.plan.mode === "return";
}
