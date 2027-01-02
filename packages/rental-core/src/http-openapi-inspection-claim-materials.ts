/** 原检查文件协议和客户本人最小投影。内容入口实际返回受控字节。 */
import { arrayOf, clientOperation, objectOf, type ContractOperation, type SchemaObject } from "./http-openapi-contract";
import { ASSET_PROFILE_ID_PATTERN, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import { CLAIM_MANAGE, CLAIM_VIEW } from "./inspection-claims";
import { CLAIM_DISCLOSE, CLAIM_MATERIAL_ACTIONS, CLAIM_MATERIAL_MEDIA, CLAIM_MATERIAL_PROVIDERS } from "./inspection-claim-materials";

const object = (fields: Record<string, SchemaObject>) => objectOf(fields, Object.keys(fields), false);
const values = (...list: string[]) => ({ type: "string", enum: list });
const nullable = (schema: SchemaObject) => ({ ...schema, nullable: true, ...(schema.enum ? { enum: [...schema.enum, null] } : {}) });
const text = { type: "string" }, flag = { type: "boolean" }, id = { ...text, pattern: ASSET_PROFILE_ID_PATTERN };
const digest = { ...text, pattern: "^[a-f0-9]{64}$" }, time = { ...text, format: "date-time" };
const revision = { type: "integer", minimum: 1, maximum: 2147483647 };
const reason = { ...text, minLength: 1, maxLength: 1000, pattern: "\\S" };
const operationId = { ...text, pattern: ASSET_PROFILE_OPERATION_PATTERN }, action = values(...CLAIM_MATERIAL_ACTIONS);
const source = object({ inspectionId: id, exceptionIndex: { ...revision, minimum: 0 } });
const providedBy = values(...CLAIM_MATERIAL_PROVIDERS), mediaType = values(...CLAIM_MATERIAL_MEDIA);
const sizeBytes = { type: "integer", minimum: 1, maximum: 20 * 1024 * 1024 };
const common = { operationId, expectedRevision: { ...revision, maximum: 2147483646 }, sourceVersion: digest,
  confirmed: { type: "boolean", enum: [true] }, reason };
const reference = { orderId: id, caseId: id, operationId, action };
export const CLAIM_MATERIAL_SCHEMAS: Record<string, SchemaObject> = {
  InspectionClaimMaterialCommand: { oneOf: [
    object({ ...common, action: values("attach"), source, fileAssetId: id, providedBy, occurredAt: nullable(time), retentionBasis: reason }),
    object({ ...common, action: values("disclose"), materialId: digest, recipient: values("order_customer"), contentHash: digest }),
    object({ ...common, action: values("withdraw"), materialId: digest })
  ] },
  InspectionClaimMaterialReceipt: { oneOf: [object({ status: values("unknown") }),
    object({ ...reference, status: values("committed"), revision, recordedAt: time, materialId: digest }),
    object({ ...reference, status: values("rejected"), expectedRevision: revision, message: text })] },
  InspectionClaimMaterialsView: object({ orderId: id, caseId: id, revision, sourceVersion: digest, canAttach: flag, canDisclose: flag,
    attachmentStorageUnavailable: flag,
    sources: arrayOf(object({ source, stage: values("pickup", "return"), locationId: id, uploadBatchId: id })),
    materials: arrayOf(object({ materialId: digest, source, kind: values("original", "supplement"), providedBy: nullable(providedBy),
      occurredAt: nullable(time), uploadedAt: nullable(time), retentionBasis: nullable(text), available: flag,
      mediaType: nullable(mediaType), sizeBytes: nullable(sizeBytes), contentHash: nullable(digest),
      visibility: values("internal", "order_customer"), history: arrayOf(object({ action, revision, recordedAt: time, reason })) })) }),
  ClientInspectionClaimMaterials: object({ orderId: id, materials: arrayOf(object({ materialId: digest, source,
    disclosedAt: time, uploadedAt: time, mediaType, sizeBytes })) })
};

const path = "/api/rental/v1/inspection-claims/{orderId}/cases/{caseId}/materials";
const personal = "/api/client/v1/orders/{orderId}/claim-materials";
const read = { tag: "RentalCore", permissions: [CLAIM_VIEW, "rental-os:order:view"], permissionMode: "all" as const };
const bytes = { responseSchema: { type: "string", format: "binary" }, rawResponseContentType: CLAIM_MATERIAL_MEDIA };
export const CLAIM_MATERIAL_OPERATIONS: ContractOperation[] = [
  { ...read, method: "get", path, operationId: "getInspectionClaimMaterials", summary: "在原检查阶段和文件权限内核对材料与披露历史",
    responseSchema: "InspectionClaimMaterialsView" },
  { ...read, method: "get", path: path + "/{materialId}/content", operationId: "readInspectionClaimMaterial",
    summary: "复核当前案件和冻结摘要后读取单件原图", ...bytes },
  { ...read, method: "get", path: path + "/operations/{operationId}", operationId: "getInspectionClaimMaterialOperation",
    summary: "原订单和案件内只读本人补件或披露原号", responseSchema: "InspectionClaimMaterialReceipt" },
  { ...read, method: "post", path: path + "/commands", operationId: "recordInspectionClaimMaterial", successStatus: 200,
    summary: "追加本人已上传的检查证据，允许或停止本人查看须另有 " + CLAIM_DISCLOSE,
    permissions: [...read.permissions, CLAIM_MANAGE], parameters: [{ name: "Idempotency-Key", in: "header", required: true, schema: operationId }],
    requestSchema: "InspectionClaimMaterialCommand", responseSchema: "InspectionClaimMaterialReceipt" },
  clientOperation("get", personal, "listClientInspectionClaimMaterials", "本人订单已披露的检查材料", { responseSchema: "ClientInspectionClaimMaterials" }),
  { ...clientOperation("get", personal + "/{materialId}/content", "readClientInspectionClaimMaterial", "本人读取当前仍获准的单件原图"), ...bytes }
];
