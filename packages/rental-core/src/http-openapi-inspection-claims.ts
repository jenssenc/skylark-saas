/** 与案件登记共用字段范围。查看权仍须与原订单、检查地点交集，不授予裁费或材料读取权。 */
import { arrayOf, objectOf, type ContractOperation, type SchemaObject } from "./http-openapi-contract";
import { ASSET_PROFILE_ID_PATTERN, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import { CLAIM_ACTIONS, CLAIM_GAPS, CLAIM_INCIDENTS, CLAIM_MANAGE, CLAIM_VIEW, type InspectionClaimFundsView } from "./inspection-claims";
import { customerFunds, partnerFunds } from "./http-openapi-insurance-claim";
import { RENTAL_CURRENCY_CODES } from "./contracts";
import { INSPECTION_CLAIM_FUND_SCHEMAS, INSPECTION_CLAIM_FUND_OPERATIONS,
  inspectionClaimFundAllocationSchema } from "./http-openapi-inspection-claim-fund-links";

const obj = (fields: Record<string, SchemaObject>) => objectOf(fields, Object.keys(fields), false);
const values = (...list: string[]) => ({ type: "string", enum: list });
const optional = (schema: SchemaObject) => ({ ...schema, nullable: true, ...(schema.enum ? { enum: [...schema.enum, null] } : {}) });
const text = { type: "string" }, id = { ...text, pattern: ASSET_PROFILE_ID_PATTERN }, time = { ...text, format: "date-time" };
const operationId = { ...text, pattern: ASSET_PROFILE_OPERATION_PATTERN }, reason = { ...text, minLength: 1, maxLength: 1000, pattern: "\\S" };
const count = { type: "integer", minimum: 0, maximum: 2147483647 }, revision = { ...count, minimum: 1 };
const money = { type: "number" }, incident = values(...CLAIM_INCIDENTS), gaps = arrayOf(values(...CLAIM_GAPS));
const sourceVersion = { ...text, pattern: "^[a-f0-9]{64}$" }, source = obj({ inspectionId: id, exceptionIndex: count });
const timing = obj({ occurredAt: time, basis: reason }), decision = values("confirmed", "disputed");
const interest = { oneOf: [
  obj({ kind: values("order_receivable"), beneficiary: values("lessor"), amount: money, chargeCode: text }),
  obj({ kind: values("liability_reduction"), beneficiary: values("customer"), amount: money, occurrenceId: text })
] };
const protection = obj({ kind: values("damage_waiver", "reserved", "simulated", "unverified"),
  occurrenceId: optional(text), serviceId: optional(text), serviceVersion: optional(text), termsVersion: optional(text),
  startAt: optional(time), endAt: optional(time), limit: optional(money), deductible: optional(money),
  used: optional(money), remaining: optional(money), sources: arrayOf(source) });
const common = { operationId, reason, sourceVersion, confirmed: { type: "boolean", enum: [true] } };
const follow = { ...common, expectedRevision: { ...revision, maximum: 2147483646 } };
const item = obj({ ...source.properties, revision, code: text, description: text, discoveredAt: time, stage: values("pickup", "return"),
  incidentNotBefore: optional(time), interests: arrayOf(interest),
  baselineInspectionId: optional(id), locationId: id, allocationId: optional(id), quantity: optional(revision), itemGroupId: optional(id),
  assetId: optional(id), caseId: optional(id), gaps, review: values("pending", "approved", "rejected"),
  liability: optional(values("customer", "normal_wear", "lessor", "third_party", "undetermined")),
  reviewedAt: optional(time), reviewReason: optional(text), incidentAt: optional(time), incidentBasis: optional(text),
  proposed: optional(money), assessed: optional(money), approved: optional(money), chargeNet: optional(money),
  charges: arrayOf(obj({ code: text, amount: money })), waiver: optional(obj({ decision: values("covered", "excluded"),
    occurrenceId: optional(id), termsVersion: optional(text), customerCeiling: optional(money) })),
  response: optional(values("not_required", "pending", "confirmed", "disputed")),
  responses: arrayOf(obj({ decision, respondedAt: time, reason: text })),
  adjustments: arrayOf(obj({ adjustedAt: time, reason: text, fromAmount: money, toAmount: money })) });
const event = obj({ revision, action: values(...CLAIM_ACTIONS), recordedAt: time, recordedBy: id, reason, source: optional(source),
  timing: optional(timing), resolution: optional(reason), outstanding: optional(reason) });
const caseRecord = obj({ id, revision, incident, state: values("open", "closed"), discoveredAt: time, timing: optional(timing),
  history: arrayOf(event), gaps, actions: arrayOf(values(...CLAIM_ACTIONS.slice(1))) });
const reference = { orderId: id, caseId: id, operationId, action: values(...CLAIM_ACTIONS) };
export const INSPECTION_CLAIM_SCHEMAS: Record<string, SchemaObject> = {
  ...INSPECTION_CLAIM_FUND_SCHEMAS,
  InspectionClaimFundsView: objectOf({ orderId: id, caseId: id, caseRevision: revision, caseSourceVersion: sourceVersion,
    sourceOrderUpdatedAt: optional(time), sourceVersion, currency: values(...RENTAL_CURRENCY_CODES), gaps: arrayOf(text),
    customerFunds: optional(customerFunds), partner: optional(partnerFunds), allocation: inspectionClaimFundAllocationSchema
  } satisfies Record<keyof InspectionClaimFundsView, SchemaObject>,
  ["orderId", "caseId", "caseRevision", "caseSourceVersion", "sourceOrderUpdatedAt", "sourceVersion", "currency", "gaps", "customerFunds", "partner"], false),
  InspectionClaimsView: obj({ orderId: id, orderNo: text, currency: text, sourceVersion, canRegister: { type: "boolean" },
    items: arrayOf(item), cases: arrayOf(caseRecord), protections: optional(arrayOf(protection)) }),
  InspectionClaimInput: { oneOf: [
    obj({ caseId: { type: "string", nullable: true, enum: [null] }, command: obj({ ...common, action: values("register"),
      expectedRevision: { ...count, maximum: 0 }, source, incident, timing: optional(timing) }) }),
    obj({ caseId: id, command: { oneOf: [obj({ ...follow, action: values("link"), source }),
      obj({ ...follow, action: values("supplement", "reopen") }), obj({ ...follow, action: values("verify_time"), timing }),
      obj({ ...follow, action: values("close"), resolution: reason, outstanding: reason })] } })
  ] },
  InspectionClaimReceipt: { oneOf: [obj({ status: values("unknown") }),
    obj({ ...reference, status: values("committed"), revision, recordedAt: time }),
    obj({ ...reference, status: values("rejected"), expectedRevision: count, message: text })] }
};
const path = "/api/rental/v1/inspection-claims/{orderId}", tag = "RentalCore";
const read = { tag, permissions: [CLAIM_VIEW, "rental-os:order:view"], permissionMode: "all" as const };
export const INSPECTION_CLAIM_OPERATIONS: ContractOperation[] = [
  ...INSPECTION_CLAIM_FUND_OPERATIONS,
  { ...read, method: "get", path, operationId: "getInspectionClaims", summary: "按原订单核对争议和未归案的检查异常", responseSchema: "InspectionClaimsView" },
  { ...read, method: "get", path: path + "/cases/{caseId}/funds", operationId: "getInspectionClaimFunds",
    summary: "只读整单收退与本案费用，另须财务查看或对账权。合作责任按原结算权限读取，无需保单", responseSchema: "InspectionClaimFundsView" },
  { ...read, method: "get", path: path + "/operations/{operationId}", operationId: "getInspectionClaimOperation",
    summary: "只查本人在原订单的案件收据，未知不得重投", responseSchema: "InspectionClaimReceipt" },
  { ...read, method: "post", path: path + "/commands", operationId: "recordInspectionClaim", permissions: [...read.permissions, CLAIM_MANAGE],
    summary: "追加案件修订，收费和回应独立办理", requestSchema: "InspectionClaimInput", responseSchema: "InspectionClaimReceipt",
    parameters: [{ name: "Idempotency-Key", in: "header", required: true, schema: operationId }], successStatus: 200 }
];
