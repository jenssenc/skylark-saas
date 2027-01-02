/** 原承运包裹确认与回读合同。只增加原里程碑清单，不提供签收、库存或供应商模拟入口。 */
import { arrayOf, objectOf, type SchemaObject } from "./http-openapi-contract";
import { ASSET_PROFILE_ID_PATTERN } from "./asset-operating-profile";
import { RENTAL_CARRIER_PARCEL_LIMIT, RENTAL_CARRIER_PARCEL_VERSION } from "./carrier-parcel-contents";

const id: SchemaObject = { type: "string", pattern: ASSET_PROFILE_ID_PATTERN };
const time: SchemaObject = { type: "string", format: "date-time" };
const version: SchemaObject = { type: "string", enum: [RENTAL_CARRIER_PARCEL_VERSION] };
const quantity: SchemaObject = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const items = (properties: Record<string, SchemaObject>): SchemaObject => ({
  ...arrayOf(objectOf(properties, Object.keys(properties), false)), minItems: 1, maxItems: RENTAL_CARRIER_PARCEL_LIMIT
});
export const CARRIER_PARCEL_SCHEMAS: Record<string, SchemaObject> = {
  RentalCarrierParcelRequest: { ...objectOf({ version, orderUpdatedAt: time, confirmed: { type: "boolean", enum: [true] },
    items: items({ allocationId: id, quantity }) }, ["version", "orderUpdatedAt", "confirmed", "items"], false),
    description: "明确确认本次整单包裹，按原分配逐项核实际数量。发生时点前原单和分配须已存在且未再变更；旧记录缺清单保持待核。" },
  RentalCarrierParcelSnapshot: objectOf({ version, direction: { type: "string", enum: ["outbound", "collection"] },
    locationId: id, orderUpdatedAt: time, recordedAt: time,
    items: items({ allocationId: id, orderLineId: id, itemGroupId: id, assetId: { ...id, nullable: true }, quantity }),
    hash: { type: "string", pattern: "^[a-f0-9]{64}$" } },
    ["version", "direction", "locationId", "orderUpdatedAt", "recordedAt", "items", "hash"], false)
};
