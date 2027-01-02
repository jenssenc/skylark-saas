/** 退出使用现有库存及本人原操作。写权限按动作逐个裁定，资产、两端地点和资金另受原对象授权。 */
import { ASSET_EXIT_ACTIONS, ASSET_EXIT_CONFLICTS, ASSET_EXIT_FUND_STATUSES, ASSET_EXIT_KINDS, ASSET_EXIT_READ_CODES, ASSET_EXIT_STATUSES,
  ASSET_EXIT_TYPES, ASSET_EXIT_WRITE_CODES, type AssetExitCashFact, type AssetExitFields, type AssetExitRecord,
  type AssetExitOrigin, type AssetExitPurchaseShare, type AssetExitReturnLink, type AssetExitSource, type AssetExitTransfer } from "./asset-exit";
import { ASSET_PROFILE_ID_PATTERN, ASSET_PROFILE_OPERATION_PATTERN, ASSET_PROFILE_OWNERS, ASSET_PROFILE_SOURCES } from "./asset-operating-profile";
import { RENTAL_CURRENCY_CODES } from "./contracts";
import { objectOf, queryParam, ref, type ContractOperation, type SchemaObject } from "./http-openapi-contract";

const obj = (fields: Record<string, SchemaObject>) => objectOf(fields, Object.keys(fields), false);
const nullable = (schema: SchemaObject): SchemaObject => ({ ...schema, nullable: true });
const arr = (items: SchemaObject): SchemaObject => ({ type: "array", items });
const text = (maxLength: number): SchemaObject => ({ type: "string", minLength: 1, maxLength, pattern: "\\S" });
const enumeration = (values: readonly string[]): SchemaObject => ({ type: "string", enum: [...values] });
const id = { type: "string", pattern: ASSET_PROFILE_ID_PATTERN }, uuid = { type: "string", format: "uuid" };
const operationId = { type: "string", pattern: ASSET_PROFILE_OPERATION_PATTERN }, at = { type: "string", format: "date-time" };
const revision = { type: "integer", minimum: 1, maximum: 2_000_000_000 }, qty = { type: "integer", minimum: 1, maximum: 10_000_000 };
const balance = { ...qty, minimum: 0 };
const money = { type: "number", multipleOf: 0.01, minimum: 0 }, amount = { ...money, minimum: 0.01, maximum: 1_000_000_000 };
const type = enumeration(ASSET_EXIT_TYPES), kind = enumeration(ASSET_EXIT_KINDS), action = enumeration(ASSET_EXIT_ACTIONS);
const status = enumeration(ASSET_EXIT_STATUSES), currency = enumeration(RENTAL_CURRENCY_CODES);
const target = obj({ id, kind, revision, locationId: id });
const sale = obj({ amount, currency, taxBasis: enumeration(["tax_included", "tax_excluded", "exempt"]), receivableReference: text(200) });
const fields = obj({ target, type, quantity: qty, recipient: nullable(text(200)), targetLocationId: nullable(id), evidenceReference: text(1000),
  ownerAuthorization: nullable(text(1000)), sale: nullable(sale) } satisfies Record<keyof AssetExitFields, SchemaObject>);
const source = obj({ target, label: text(200), itemGroupId: id, unit: text(191), quantity: qty, exitedQuantity: balance,
  remainingQuantity: balance, requiresOwnerAuthorization: { type: "boolean" }, ownerKind: enumeration(ASSET_PROFILE_OWNERS),
  sourceReference: nullable(text(1000)), acquisitionSources: { ...arr(enumeration(ASSET_PROFILE_SOURCES)), minItems: 1, maxItems: ASSET_PROFILE_SOURCES.length },
  ownerName: nullable(text(200)), currency: { ...currency, enum: [...RENTAL_CURRENCY_CODES, null], nullable: true },
  effectiveFrom: at, timeZone: text(100) } satisfies Record<keyof AssetExitSource, SchemaObject>);
const audit = { recordedAt: at, recordedBy: id, revision };
const funds = obj({ status: enumeration(ASSET_EXIT_FUND_STATUSES), received: money, refunded: money, reversed: money,
  netReceived: money, outstanding: money, currency });
const record = obj({ id: uuid, tenantId: id, workspaceId: id, revision, status, source: ref("AssetExitSource"), fields, reason: text(500),
  createdAt: at, createdBy: id, updatedAt: at, recordedBy: id, approval: nullable(obj({ revision, approvedAt: at, approvedBy: id,
    validUntil: at, evidenceReference: text(1000) })), disposition: nullable(obj({ ...audit, handedOverAt: at, quantity: qty,
    evidenceReference: text(1000), sourceType: enumeration(["asset_history", "stock_ledger"]), sourceId: id })), funds: nullable(funds)
} satisfies Record<keyof AssetExitRecord, SchemaObject>);
const conflicts = arr(obj({ code: enumeration(ASSET_EXIT_CONFLICTS), resource: { type: "string", nullable: true,
  enum: ["order", "work_order", "control", "transfer", "composition", "disposition", null] }, sourceId: nullable(id) }));
const command = { operationId, expectedRevision: revision, reason: text(500), confirmed: { type: "boolean", enum: [true] } };
const evidence = { evidenceReference: text(1000) };
const payment = { ...evidence, amount, currency, occurredAt: at, receiptReference: text(200) };
const cashFields = { ...payment, ...audit, id: uuid, action: enumeration(["receive", "reverse", "refund"]), originalReceiptId: nullable(uuid),
  effectiveAt: { ...at, description: "撤回更正归原到账时刻，收款与实退按自身发生时刻。登记期沿 recordedAt。" },
  basisReceipt: nullable(obj({ id: uuid, revision, operationId, occurredAt: at })),
  verification: enumeration(["manual_evidence"]), operationId } satisfies Record<keyof Omit<AssetExitCashFact, "correctsReversalId">, SchemaObject>;
const cash = objectOf({ ...cashFields, adjustableAmount: money, correctsReversalId: uuid, balanceAfter: funds },
  [...Object.keys(cashFields), "balanceAfter"], false);
const returnLink = obj({ id: uuid, revision, acquisitionRevision: revision, operationId, recordedAt: at,
  locationId: id, targetLocationId: nullable(id), recipient: text(200),
  exitId: uuid, exitRevision: revision, targetId: id, rootId: nullable(uuid), physicalId: id, handedOverAt: at, quantity: qty
} satisfies Record<keyof AssetExitReturnLink, SchemaObject>);
const share = obj({ returnedQuantity: balance, remainingQuantity: balance, linkedQuantity: balance, availableQuantity: nullable(balance), entries: arr(returnLink),
  options: nullable(arr(obj({ rootId: nullable(uuid), availableQuantity: qty })))
} satisfies Record<keyof AssetExitPurchaseShare, SchemaObject>);
const transfer = obj({ id, revision, fromLocationId: id, toLocationId: id, status: enumeration(["received", "returned"]),
  dispatchedAt: at, endedAt: at } satisfies Record<keyof AssetExitTransfer, SchemaObject>);
const origin = obj({ acquisitionId: uuid, acquisitionRevision: revision, lineId: uuid, claimId: uuid, receiptId: id, locationId: id,
  receiptRecordedAt: at, receiptOperationId: nullable(id), transfers: nullable(arr(transfer)),
  documentRevision: revision, sourceReference: text(200), supplierName: text(200), unit: nullable(text(191)),
  lineQuantity: qty, receivedQuantity: qty, claimQuantity: qty, purchase: nullable(share),
  receiptType: enumeration(["asset_onboarding", "stock_receive"]), linkedAt: at, quantityInTarget: qty, disposedQuantity: nullable(balance)
} satisfies Record<keyof AssetExitOrigin, SchemaObject>);
const observation = { observedAt: at, historical: { type: "boolean" } };
const lookup = [queryParam("asOf", at), queryParam("claimId", uuid)];
const key = { id: uuid, action, operationId };

export const RENTAL_EXIT_SCHEMAS: Record<string, SchemaObject> = {
  AssetExitSource: source, AssetExitRecord: record,
  AssetExitList: obj({ ...observation, rows: { ...arr(ref("AssetExitRecord")), maxItems: 50 }, after: nullable(uuid), nextAfter: nullable(uuid), timeZone: text(100) }),
  AssetExitView: obj({ ...observation, origins: nullable(arr(origin)), record: ref("AssetExitRecord"), conflicts, timeZone: text(100), cash: nullable(arr(cash)),
    purchaseHandover: nullable(obj({ linkedQuantity: balance, unlinkedQuantity: balance, availableQuantity: nullable(balance) })),
    quantities: obj({ remainingAfterHandover: nullable(balance), exitedQuantity: balance, remainingQuantity: balance }),
    history: arr(obj({ ...audit, timeZone: text(100), operationId, action, status, reason: text(500), conflicts })) }),
  AssetExitCommand: { description: "propose 使用新 UUID 和修订 0。check、cancel、reject 仅填通用字段。approve 指定审批时限，dispose 引用审批修订，receive 核原收款或沿 correctsReversalId 更正重登，reverse/refund 指向已核原笔。",
    oneOf: [obj({ ...command, expectedRevision: { type: "integer", enum: [0] }, fields }), obj(command),
      obj({ ...command, ...evidence, validUntil: at }), obj({ ...command, ...evidence, handedOverAt: at, quantity: qty, approvalRevision: revision }),
      obj({ ...command, ...payment }), obj({ ...command, ...payment, correctsReversalId: uuid }),
      obj({ ...command, ...payment, originalReceiptId: uuid })] },
  AssetExitReceipt: { oneOf: [obj({ status: enumeration(["unknown"]) }), obj({ ...key, status: enumeration(["committed"]), revision, exitStatus: status }),
    objectOf({ ...key, status: enumeration(["rejected"]), expectedRevision: { ...revision, minimum: 0 }, message: { type: "string" },
      conflictCodes: { ...arr(enumeration(ASSET_EXIT_CONFLICTS)), minItems: 1, maxItems: ASSET_EXIT_CONFLICTS.length } },
      [...Object.keys(key), "status", "expectedRevision", "message"], false)] }
};

const base = "/api/rental/v1/asset-exits";
const pathParameter = (name: string, schema: SchemaObject) => ({ name, in: "path" as const, required: true, schema });
const read = { method: "get" as const, tag: "RentalCore", permissions: [...ASSET_EXIT_READ_CODES] };
export const RENTAL_EXIT_OPERATIONS: ContractOperation[] = [
  { ...read, path: "/api/rental/v1/asset-exit-sources/{kind}/{id}", operationId: "readAssetExitSource", summary: "按原单件档案或经营批次读取权属、修订和未退出数量",
    responseSchema: "AssetExitSource", parameters: [pathParameter("kind", kind), pathParameter("id", id)] },
  { ...read, path: base, operationId: "readAssetExits", summary: "分页读取两端地点可见的退出申请，价格和原款单独核权", responseSchema: "AssetExitList",
    parameters: [...lookup, queryParam("after", uuid), queryParam("kind", kind), queryParam("targetId", id), queryParam("locationId", id),
      queryParam("type", type), queryParam("status", status), queryParam("fundStatus", enumeration(ASSET_EXIT_FUND_STATUSES))] },
  { ...read, path: base + "/{id}", operationId: "readAssetExit", summary: "查看授权冲突、审批、交接原件及已核处置款",
    responseSchema: "AssetExitView", parameters: [pathParameter("id", uuid), ...lookup] },
  { method: "post", tag: "RentalCore", path: base + "/{id}/commands/{action}", operationId: "commandAssetExit", summary: "按动作核退出权限，实际交接需原库存管理权限，收款另核财务权限",
    permissions: [...new Set(Object.values(ASSET_EXIT_WRITE_CODES))], requestSchema: "AssetExitCommand", responseSchema: "AssetExitReceipt",
    parameters: [pathParameter("id", uuid), pathParameter("action", action)] },
  { ...read, path: base + "/{id}/operations/{operationId}", operationId: "readAssetExitReceipt", summary: "仅按本人原键核对结果，未知时禁止重办",
    responseSchema: "AssetExitReceipt", parameters: [pathParameter("id", uuid), pathParameter("operationId", operationId),
      { name: "action", in: "query", required: true, schema: action }] }
];
