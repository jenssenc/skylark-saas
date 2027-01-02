/** 原发运/交寄确认的包裹清单。发生、签收及仓库实收分别留原件，旧记录缺清单时保持待核。 */
import { z } from "zod";
import { assetProfileId } from "./asset-operating-profile";

export const RENTAL_CARRIER_PARCEL_VERSION = "carrier-parcel-1";
export const RENTAL_CARRIER_PARCEL_LIMIT = 10000;
const instant = z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)));
const quantity = z.number().int().positive().safe();
const selection = z.object({ allocationId: assetProfileId, quantity }).strict();
export const rentalCarrierParcelRequest = z.object({ version: z.literal(RENTAL_CARRIER_PARCEL_VERSION),
  orderUpdatedAt: instant, confirmed: z.literal(true),
  items: z.array(selection).min(1).max(RENTAL_CARRIER_PARCEL_LIMIT)
}).strict().refine(value => new Set(value.items.map(row => row.allocationId)).size === value.items.length,
  "包裹原分配不能重复").transform(value => ({ ...value, orderUpdatedAt: new Date(value.orderUpdatedAt).toISOString(),
    items: [...value.items].sort((a,b) => a.allocationId < b.allocationId ? -1 : a.allocationId > b.allocationId ? 1 : 0) }));
export type RentalCarrierParcelRequest = z.input<typeof rentalCarrierParcelRequest>;

export const rentalCarrierParcelSnapshot = z.object({ version: z.literal(RENTAL_CARRIER_PARCEL_VERSION),
  direction: z.enum(["outbound", "collection"]), locationId: assetProfileId, orderUpdatedAt: instant, recordedAt: instant,
  items: z.array(selection.extend({ orderLineId: assetProfileId, itemGroupId: assetProfileId,
    assetId: assetProfileId.nullable() })).min(1).max(RENTAL_CARRIER_PARCEL_LIMIT),
  hash: z.string().regex(/^[a-f0-9]{64}$/u)
}).strict().superRefine((value, ctx) => {
  const assets = value.items.flatMap(row => row.assetId ? [row.assetId] : []);
  if (new Set(value.items.map(row => row.allocationId)).size !== value.items.length
    || new Set(assets).size !== assets.length || value.items.some(row => row.assetId && row.quantity !== 1))
    ctx.addIssue({ code: "custom", message: "包裹分配或实物重复，数量不符" });
});
export type RentalCarrierParcelSnapshot = z.infer<typeof rentalCarrierParcelSnapshot>;
