/** 数量清洁原工单的分次验收、恢复与本人原操作查询。 */
import { objectOf, type ContractOperation, type SchemaObject } from "./http-openapi-contract";

const positive = { type: "integer", minimum: 1, maximum: 2147483647 };
const count = { ...positive, minimum: 0 };
const expectedRevision = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const instant = { type: "string", format: "date-time" };
const id = { type: "string", minLength: 1, maxLength: 191 };
const operationId = { type: "string", format: "uuid" };
const action = { type: "string", enum: ["accept", "restore"] };
const key = { workOrderId: id, operationId, action };
const progress = { revision: expectedRevision, acceptedQuantity: count, unacceptedQuantity: count,
  awaitingRestoreQuantity: count, restoredQuantity: count, bufferUntil: instant };
const exact = (fields: Record<string, SchemaObject>) => objectOf(fields, Object.keys(fields), false);

export const CLEANING_SCHEMAS: Record<string, SchemaObject> = {
  RentalCleaningProgress: exact(progress),
  RentalCleaningCommand: objectOf({ operationId, expectedRevision, quantity: positive, expectedSubmittedAt: instant,
    reason: { type: "string", minLength: 1, maxLength: 500, pattern: "\\S" } },
  ["operationId", "expectedRevision", "quantity", "reason"], false),
  RentalCleaningReceipt: { oneOf: [
    exact({ status: { type: "string", enum: ["unknown"] } }),
    exact({ ...key, status: { type: "string", enum: ["rejected"] }, expectedRevision, message: { type: "string" } }),
    exact({ ...key, status: { type: "string", enum: ["committed"] }, ...progress, quantity: positive, dispositionId: id,
      recordedAt: instant, stockLedgerEntryId: { ...operationId, nullable: true } })
  ] },
  RentalWorkOrderHistoryEntry: objectOf({ id, action: { type: "string" }, operator: { type: "string" }, detail: { type: "string" },
    createdAt: instant, cleaning: exact({ revision: expectedRevision, quantity: positive, acceptedQuantity: count, restoredQuantity: count }) },
  ["id", "action", "operator", "detail", "createdAt"], false)
};

const base = "/api/rental/v1/work-orders/{id}/cleaning";
const reviewPermissions = ["rental-core:maintenance:view", "rental-core:maintenance:review"];
export const CLEANING_OPERATIONS: ContractOperation[] = [
  { method: "post", path: `${base}/accept`, tag: "RentalCore", operationId: "acceptRentalCleaningBatch",
    summary: "Accept part of a returned cleaning quantity under work order view and review authority",
    permissions: reviewPermissions, permissionMode: "all", requestSchema: "RentalCleaningCommand", responseSchema: "RentalCleaningReceipt" },
  { method: "post", path: `${base}/restore`, tag: "RentalCore", operationId: "restoreRentalCleaningBatch",
    summary: "Release accepted quantity after the return buffer with both review and asset management authority",
    permissions: [...reviewPermissions, "rental-core:asset:manage"], permissionMode: "all",
    requestSchema: "RentalCleaningCommand", responseSchema: "RentalCleaningReceipt" },
  { method: "get", path: `${base}/operations/{operationId}`, tag: "RentalCore", operationId: "readRentalCleaningReceipt",
    summary: "Check the current operator's original cleaning decision under the original action permissions",
    permissions: reviewPermissions, permissionMode: "all",
    parameters: [{ in: "query", name: "action", required: true, schema: action,
      description: "restore also requires rental-core:asset:manage" }], responseSchema: "RentalCleaningReceipt" }
];
