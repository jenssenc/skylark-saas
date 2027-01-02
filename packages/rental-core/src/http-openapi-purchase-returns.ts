/** 采购退回以接收关联为办理粒度，反查仍须具备源凭证、退出和对应财务对象权限。 */
import { ACQUISITION_READ_CODES } from "./asset-acquisitions";
import { ASSET_PERIOD_WRITES } from "./asset-accounting-period";
import { ASSET_PROFILE_ID_PATTERN, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import { PURCHASE_RETURN_ACTIONS, type PurchaseHandover, type PurchaseRefund, type PurchaseReturnClaim,
  type PurchaseReturnEntry } from "./asset-purchase-returns";
import { RENTAL_CURRENCY_CODES } from "./contracts";
import { objectOf, queryParam, type ContractOperation, type SchemaObject } from "./http-openapi-contract";

const obj = (fields: Record<string, SchemaObject>) => objectOf(fields, Object.keys(fields), false);
const nullable = (schema: SchemaObject): SchemaObject => ({ ...schema, nullable: true });
const arr = (items: SchemaObject): SchemaObject => ({ type: "array", items });
const text = (maxLength: number): SchemaObject => ({ type: "string", minLength: 1, maxLength, pattern: "\\S" });
const en = (...values: string[]): SchemaObject => ({ type: "string", enum: values });
const id = { type: "string", pattern: ASSET_PROFILE_ID_PATTERN }, uuid = { type: "string", format: "uuid" };
const operationId = { type: "string", pattern: ASSET_PROFILE_OPERATION_PATTERN }, at = { type: "string", format: "date-time" };
const revision = { type: "integer", minimum: 1, maximum: 2_000_000_000 }, expectedRevision = { ...revision, minimum: 0 };
const quantity = { type: "integer", minimum: 1, maximum: 10_000_000 }, balance = { ...quantity, minimum: 0 };
const currency = en(...RENTAL_CURRENCY_CODES), money = { type: "number", multipleOf: 0.01, minimum: 0 };
const amount = { ...money, minimum: 0.01, maximum: 1_000_000_000 }, canLink = { type: "boolean" };
const action = en(...PURCHASE_RETURN_ACTIONS), kind = en("asset", "lot");
const handover = { exitId: uuid, exitRevision: revision, approvalRevision: revision, kind, targetId: id, locationId: id,
  targetLocationId: nullable(id), rootId: nullable(uuid), physicalId: id, handedOverAt: at, disposedQuantity: quantity,
  type: en("retire", "return_to_owner"), recipient: text(200) } satisfies Record<keyof PurchaseHandover, SchemaObject>;
const refund = obj({ refundId: uuid, refundRevision: revision, originalId: uuid, originalRevision: revision,
  kind, targetId: id, originalTargetId: id, costRevision: revision, classification: en("capital", "expense"), currency,
  originalAmount: amount, originalReference: text(200), paidAt: at, amount, reference: text(200), occurredAt: at, recordedAt: at
} satisfies Record<keyof PurchaseRefund, SchemaObject>);
const source = { acquisitionId: uuid, acquisitionRevision: revision, lineId: uuid };
const evidence = { operationId, reason: text(500), evidenceReference: text(1000) };
const entry = { ...source, ...evidence, id: uuid, revision, claimId: uuid, receiptId: id, recordedAt: at, recordedBy: id
} satisfies Record<keyof PurchaseReturnEntry, SchemaObject>;
const claim = obj({ ...source, claimId: uuid, receiptId: id, receiptType: en("stock_receive", "asset_onboarding"),
  itemGroupId: id, locationId: id, unit: text(191), supplierName: text(200), lineQuantity: quantity, receivedQuantity: quantity,
  claimQuantity: quantity, returnedQuantity: balance, remainingQuantity: balance,
  handovers: obj({ revision: expectedRevision, canLink, options: arr(obj({ ...handover, availableQuantity: quantity })),
    entries: arr(obj({ ...entry, handover: obj(handover), quantity })) }),
  refunds: nullable(obj({ revision: expectedRevision, canLink, currency, linkedAmount: money, options: arr(refund),
    entries: arr(obj({ ...entry, refund, returnId: nullable(uuid) })) }))
} satisfies Record<keyof PurchaseReturnClaim, SchemaObject>);
const command = { ...source, ...evidence, expectedRevision, confirmed: { type: "boolean", enum: [true] } };
const key = { action, claimId: uuid, operationId };
export const PURCHASE_RETURN_SCHEMAS: Record<string, SchemaObject> = {
  PurchaseReturnView: obj({ claims: arr(claim), timeZone: text(100) }),
  PurchaseReturnCommand: { description: "expectedRevision 取对应动作的履历版本。单件 rootId 为空。仅关联原退款时 returnId 为空。",
    oneOf: [obj({ ...command, action: en("handover"), exitId: uuid, exitRevision: revision, rootId: nullable(uuid), quantity }),
      obj({ ...command, action: en("refund"), originalId: uuid, refundId: uuid, refundRevision: revision, returnId: nullable(uuid) })] },
  PurchaseReturnReceipt: { oneOf: [obj({ status: en("unknown") }), obj({ ...key, status: en("committed"), id: uuid, revision }),
    obj({ ...key, status: en("rejected"), expectedRevision, message: text(500) })] }
};

const base = "/api/rental/v1/asset-purchase-returns";
const read = { method: "get" as const, tag: "RentalCore", permissions: [...ACQUISITION_READ_CODES] };
const claimParam = { in: "path" as const, name: "claimId", required: true, schema: uuid };
export const PURCHASE_RETURN_OPERATIONS: ContractOperation[] = [
  { ...read, path: base, operationId: "assetPurchaseReturns", summary: "指定原接收关联、退出单或退款原件之一，按各自权限核对采购退回",
    responseSchema: "PurchaseReturnView", parameters: [queryParam("claimId", uuid), queryParam("exitId", uuid), queryParam("refundId", uuid)] },
  { method: "post", tag: "RentalCore", path: base + "/{claimId}/commands", operationId: "commandPurchaseReturn",
    summary: "按原取得确认或支出核验权限追加实物及退款原件关联", permissions: [ACQUISITION_READ_CODES[2], ASSET_PERIOD_WRITES.refund],
    requestSchema: "PurchaseReturnCommand", responseSchema: "PurchaseReturnReceipt", parameters: [claimParam] },
  { ...read, path: base + "/{claimId}/operations/{operationId}", operationId: "purchaseReturnReceipt", summary: "按原操作号核对本人采购退回收据",
    responseSchema: "PurchaseReturnReceipt", parameters: [claimParam, { in: "path", name: "operationId", required: true, schema: operationId },
      { in: "query", name: "action", required: true, schema: action }] }
];
