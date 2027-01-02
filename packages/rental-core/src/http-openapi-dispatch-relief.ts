/** 故障救援的原安排、实物接管和责任版本合同。继续原站序及退回原仓分别明确声明。 */
import { arrayOf, objectOf, ref, type SchemaObject } from "./http-openapi-contract";
import { ASSET_PROFILE_ID_PATTERN, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";

const text: SchemaObject = { type: "string" };
const id: SchemaObject = { ...text, pattern: ASSET_PROFILE_ID_PATTERN };
const time: SchemaObject = { ...text, format: "date-time" };
const positive: SchemaObject = { type: "integer", minimum: 1, maximum: 2147483647 };
const bounded = (maxLength: number): SchemaObject => ({ ...text, minLength: 1, maxLength });
const values = (...items: string[]): SchemaObject => ({ ...text, enum: items });
const obj = (fields: Record<string, SchemaObject>) => objectOf(fields, Object.keys(fields), false);
const list = (items: SchemaObject, maxItems: number, minItems = 0): SchemaObject => ({ ...arrayOf(items), minItems, maxItems });
const hash: SchemaObject = { ...text, pattern: "^[a-f0-9]{64}$" };
const operation: SchemaObject = { ...text, pattern: ASSET_PROFILE_OPERATION_PATTERN };
const loadValue: SchemaObject = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const load = obj({ pieces: loadValue, grams: loadValue, cubicCentimeters: loadValue });
const goods = list(obj({ allocationId: id, quantity: positive }), 1000);
const route = { routeId: { ...text, format: "uuid" }, expectedRevision: positive };
const event = { ...route, operationId: operation, occurredAt: time, confirmed: { type: "boolean", enum: [true] } as SchemaObject,
  reason: bounded(500) };
const plan = { driverId: id, driverRevision: positive, capacityId: id, capacityRevision: positive, startsAt: time,
  handlingMinutes: positive, positionReference: bounded(191), returnMinutes: positive, unloadingMinutes: positive,
  manualTravelBasis: bounded(500), manualTravelConfirmed: { type: "boolean", enum: [true] } as SchemaObject };
const stops = list(obj({ stop: { ...positive, maximum: 100 }, arrivalAt: time, travelMinutes: positive, handlingMinutes: positive }), 100);

export const DISPATCH_RELIEF_SCHEMAS: Record<string, SchemaObject> = {
  DispatchReliefPlan: { oneOf: [obj({ ...plan, mode: values("continue"), stops }),
    obj({ ...plan, mode: values("return"), stops: { ...stops, maxItems: 0 } })] },
  DispatchReliefAssessment: obj({ ...route, plan: ref("DispatchReliefPlan") }),
  DispatchReliefAssignment: obj({ ...event, action: values("relief_assign"), plan: ref("DispatchReliefPlan"), planHash: hash }),
  DispatchReliefAcceptance: obj({ ...event, action: values("relief_accept"), offerOperationId: operation,
    positionReference: bounded(191), reference: bounded(191), goods }),
  DispatchReliefCancellation: obj({ ...event, action: values("relief_cancel"), offerOperationId: operation }),
  DispatchReliefDecline: obj({ ...event, action: values("relief_decline"), offerOperationId: operation }),
  DispatchReliefPreview: obj({ planHash: hash, basisHash: hash, incidentRevision: positive, sourceRevision: positive,
    fromDriverId: id, fromCapacityId: id, startsAt: time, endsAt: time, timeZone: bounded(80), peak: load, goods,
    legs: list(obj({ fromStop: { type: "integer", minimum: 0, maximum: 100,
      description: "零表示原故障接管点，后续为原路线站号" }, departAt: time, earliestArrivalAt: time, load }), 101, 1) }),
  DispatchReliefExecution: obj({ plan: ref("DispatchReliefPlan"), preview: ref("DispatchReliefPreview"),
    offerOperationId: operation, offerRevision: positive, acceptedAt: time, reference: bounded(191), fromDriverId: id, fromCapacityId: id }),
  DispatchReliefOffer: obj({ revision: positive, operationId: operation, plan: ref("DispatchReliefPlan"), preview: ref("DispatchReliefPreview") })
};
