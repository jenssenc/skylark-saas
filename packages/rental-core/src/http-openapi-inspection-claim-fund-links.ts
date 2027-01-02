/** 普通争议分款沿原案件及核款权限，复用原款字段与逐损失投影。 */
import { arrayOf, objectOf, type ContractOperation, type SchemaObject } from "./http-openapi-contract";
import { RENTAL_INSURANCE_CLAIM_SCHEMAS } from "./http-openapi-insurance-claim";
import { CLAIM_VIEW } from "./inspection-claims";
import { CLAIM_VERIFY } from "./insurance-claim";
import type { InspectionClaimFundAllocationView } from "./inspection-claim-fund-links";
import { ASSET_PROFILE_ID_PATTERN } from "./asset-operating-profile";
import { RENTAL_CURRENCY_CODES } from "./contracts";

const object = (fields: Record<string, SchemaObject>) => objectOf(fields, Object.keys(fields), false);
const value = (...choices: string[]): SchemaObject => ({ type: "string", enum: choices });
const id = { type: "string", pattern: ASSET_PROFILE_ID_PATTERN }, digest = { type: "string", pattern: "^[a-f0-9]{64}$" };
const count = { type: "integer", minimum: 0, maximum: 2147483647 }, positive = { ...count, minimum: 1 };
const time = { type: "string", format: "date-time" };
const original = RENTAL_INSURANCE_CLAIM_SCHEMAS.InsuranceClaimFundLink;
const fields = original.properties!;
const link = objectOf({ ...fields, reference: fields.reference.oneOf![1] }, [...original.required!], false);
const links = objectOf({ orderId: id, caseId: id, revision: count, sourceVersion: digest,
  correctionRequired: { type: "boolean", enum: [true] },
  links: { ...arrayOf(object({ revision: positive, recordedAt: time, input: link })), maxItems: 400 }
}, ["orderId", "caseId", "revision", "sourceVersion", "links"], false);
export const inspectionClaimFundAllocationSchema = object({ orderId: id, caseId: id, caseRevision: positive,
  currency: value(...RENTAL_CURRENCY_CODES), sourceVersion: digest, links,
  allocations: arrayOf(RENTAL_INSURANCE_CLAIM_SCHEMAS.InsuranceClaimFundLine),
  losses: arrayOf(RENTAL_INSURANCE_CLAIM_SCHEMAS.InsuranceClaimLossFunds), gaps: arrayOf({ type: "string" })
} satisfies Record<keyof InspectionClaimFundAllocationView, SchemaObject>);
const target = { orderId: id, caseId: id, operationId: fields.operationId };
export const INSPECTION_CLAIM_FUND_SCHEMAS: Record<string, SchemaObject> = {
  InspectionClaimFundLink: link,
  InspectionClaimFundLinks: links,
  InspectionClaimFundAllocationView: inspectionClaimFundAllocationSchema,
  InspectionClaimFundOriginal: { oneOf: [
    object({ status: value("unknown"), retryable: { type: "boolean", enum: [false] } }),
    object({ ...target, status: value("committed"), revision: positive, recordedAt: time }),
    object({ ...target, status: value("rejected"), expectedRevision: fields.expectedRevision, message: fields.reason })
  ] }
};
const path = "/api/rental/v1/inspection-claims/{orderId}/cases/{caseId}/fund-links";
const common = { tag: "RentalCore", permissions: [CLAIM_VIEW, CLAIM_VERIFY, "rental-os:order:view"], permissionMode: "all" as const };
export const INSPECTION_CLAIM_FUND_OPERATIONS: ContractOperation[] = [
  { ...common, method: "get", path, operationId: "getInspectionClaimFundLinks", responseSchema: "InspectionClaimFundAllocationView",
    summary: "核对普通案件逐损失分款与整单原收退，另核当前财务及合作读权" },
  { ...common, method: "post", path, operationId: "linkInspectionClaimFunds", requestSchema: "InspectionClaimFundLink",
    responseSchema: "InspectionClaimFundOriginal", successStatus: 200,
    parameters: [{ name: "Idempotency-Key", in: "header", required: true, schema: fields.operationId }],
    summary: "同事务核原款、损失版本及跨案份额，追加原关联；结案保持原责任和费用" },
  { ...common, method: "get", path: path + "/operations/{operationId}", operationId: "getInspectionClaimFundLinkReceipt",
    responseSchema: "InspectionClaimFundOriginal", summary: "按本人原号恢复成功或拒绝收据，未知继续核原号" }
];
