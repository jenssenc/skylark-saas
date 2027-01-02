/** 真实保险 HTTP 合同。报价、保险人承保回应和实际资金分别由原领域持有。 */
import { objectOf, arrayOf, type ContractOperation, type SchemaObject } from "./http-openapi-contract";
import { ASSET_PROFILE_ID_PATTERN, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import { RENTAL_CURRENCY_CODES } from "./contracts";
import { INSURANCE_ACTIONS, INSURANCE_STATES, INSURANCE_REQUEST_STATES, INSURANCE_VIEW, insuranceParty,
  INSURANCE_SOURCE_DIFFERENCES, INSURANCE_SOURCE_REVIEW_GAPS, insuranceProduct, insuranceOffer, insuranceAvailability } from "./rental-insurance";

const object = (fields: Record<string, SchemaObject>, optional: string[] = []) => objectOf(fields, Object.keys(fields).filter(key => !optional.includes(key)), false);
const values = (...items: string[]): SchemaObject => ({ type: "string", enum: items });
const ref = (name: string): SchemaObject => ({ $ref: "#/components/schemas/" + name });
const nullable = (schema: SchemaObject): SchemaObject => schema.$ref ? { allOf: [schema], nullable: true }
  : { ...schema, nullable: true, ...(schema.enum ? { enum: [...schema.enum, null] } : {}) };
const text: SchemaObject = { type: "string", minLength: 1 }, flag: SchemaObject = { type: "boolean" };
const id: SchemaObject = { ...text, pattern: ASSET_PROFILE_ID_PATTERN }, uuid: SchemaObject = { ...text, format: "uuid" };
const time: SchemaObject = { ...text, format: "date-time" }, digest: SchemaObject = { ...text, pattern: "^[a-f0-9]{64}$" };
const positive: SchemaObject = { type: "integer", minimum: 1, maximum: 2147483647 };
const money: SchemaObject = { type: "number", minimum: 0, maximum: 9999999999.99, multipleOf: 0.01 };
const reason: SchemaObject = { ...text, maxLength: 1000, pattern: "\\S" };
const operationId: SchemaObject = { ...text, pattern: ASSET_PROFILE_OPERATION_PATTERN };
const common = { operationId, expectedRevision: { ...positive, minimum: 0, maximum: 2147483646 }, sourceVersion: digest,
  confirmed: { ...flag, enum: [true] }, reason };
const subject = { kind: values("allocation", "order_line"), allocationId: nullable(id), orderLineId: id, itemGroupId: id,
  assetId: nullable(id), quantity: positive };
const coveredSubject = object({ ...subject, coverageFrom: time, coverageTo: time });
const parties = { policyholder: ref("InsuranceParty"), insured: ref("InsuranceParty"), beneficiary: ref("InsuranceParty") };
const covered = { product: ref("InsuranceProduct"), subjects: arrayOf(coveredSubject), ...parties, region: text,
  currency: values(...RENTAL_CURRENCY_CODES), premium: money, sumInsured: { ...money, exclusiveMinimum: true }, deductible: money,
  coverageFrom: time, coverageTo: time, evidenceReference: reason };
const binding = object({ provider: { ...text, pattern: "^[a-z][a-z0-9_-]{0,79}$" }, integrationId: id,
  configurationVersion: text, merchantReference: text });
const reference = { orderId: id, insuranceId: uuid, operationId, action: values("prepare", "submit") };
export const RENTAL_INSURANCE_SCHEMAS: Record<string, SchemaObject> = {
  InsuranceParty: object({ kind: values(...insuranceParty.shape.kind.options), id, version: digest, label: { ...text, maxLength: 200 } }),
  InsuranceProduct: object({ productId: text, productVersion: text, name: text, insurer: object({ id: text, name: text }),
    termsVersion: text, terms: { ...text, maxLength: 50000 }, termsHash: digest, regions: arrayOf(text),
    categoryCodes: arrayOf(text), itemGroupIds: arrayOf(id), subjectKinds: arrayOf(values(...insuranceProduct.shape.subjectKinds.element.options)),
    validFrom: time, validTo: time, changeSupported: flag, cancellationSupported: flag }),
  InsuranceCoordination: object({ priority: { ...positive, maximum: 100 }, basis: reason, precedingInsuranceIds: { ...arrayOf(uuid), maxItems: 100 } }),
  InsurancePlan: object({ action: values(...INSURANCE_ACTIONS), productId: text, productVersion: text,
    subjects: { ...arrayOf(object({ kind: values("allocation", "order_line"), id, quantity: positive })), minItems: 1, maxItems: 100,
      description: "退保引用原保单全部冻结标的和份额，批改核当前标的及原承保份额" },
    effectiveAt: time, coverageFrom: time, coverageTo: time,
    policyholder: values(...insuranceParty.shape.kind.options), insured: values(...insuranceParty.shape.kind.options),
    beneficiary: values(...insuranceParty.shape.kind.options), consentReference: reason, coordination: ref("InsuranceCoordination") }),
  InsuranceOffer: object({ ...covered, offerId: text, quoteReference: text, expiresAt: time, sourceVersion: digest,
    premiumDelta: { type: "number", multipleOf: 0.01 }, expectedRefund: money,
    eligibility: { ...arrayOf(object({ rule: values(...insuranceOffer.shape.eligibility.element.shape.rule.options),
      passed: flag, evidenceReference: reason, reason })), minItems: 5, maxItems: 20 } }),
  InsurancePolicy: object({ ...covered, externalApplicationId: text, policyNo: text, policyVersion: text, sequence: positive,
    limitId: text, effectiveAt: time, issuedAt: time, cancelledAt: nullable(time) }),
  InsuranceObservation: object({ requestId: uuid, requestHash: digest, binding, observedAt: time, occurredAt: time,
    eventId: text, sequence: positive, externalApplicationId: text, outcome: values("pending", "accepted", "rejected"),
    reason: { ...text, maxLength: 2000 }, policy: nullable(ref("InsurancePolicy")), evidenceReference: reason }),
  InsuranceRequest: object({ id: uuid, action: values(...INSURANCE_ACTIONS), operationId, status: values(...INSURANCE_REQUEST_STATES),
    createdAt: time, binding, requestHash: digest, offer: ref("InsuranceOffer"), offerVersion: digest,
    observation: nullable(ref("InsuranceObservation")) }),
  InsuranceSourceReview: object({ status: { ...values("compared", "unavailable"),
      description: "缺标的状态、有效份额或一一对应原件时 unavailable；compared 仅证明对照完整，不证明保障同步或可再次投保" },
    basis: values("policy", "request", "draft"),
    requestId: nullable(uuid), originalSourceVersion: digest, currentSourceVersion: nullable(digest),
    rentalPeriod: object({ original: object({ startAt: time, endAt: time }), current: nullable(object({ startAt: time, endAt: time })) }),
    differences: { ...arrayOf(values(...INSURANCE_SOURCE_DIFFERENCES)), uniqueItems: true, maxItems: INSURANCE_SOURCE_DIFFERENCES.length },
    subjectChanges: { ...arrayOf(object({ original: nullable(object(subject)), current: nullable(object(subject)),
      originalState: nullable(object({ status: text, activeQuantity: nullable({ ...positive, minimum: 0 }) })),
      currentState: nullable(object({ status: text, activeQuantity: nullable({ ...positive, minimum: 0 }) })) })), maxItems: 4000 },
    gaps: { ...arrayOf(values(...INSURANCE_SOURCE_REVIEW_GAPS)), uniqueItems: true, maxItems: INSURANCE_SOURCE_REVIEW_GAPS.length } }),
  RentalInsuranceView: object({ orderId: id, insuranceId: uuid, revision: positive, sourceVersion: nullable(digest), state: values(...INSURANCE_STATES),
    policy: nullable(ref("InsurancePolicy")), draft: nullable(object({ plan: ref("InsurancePlan"), offer: ref("InsuranceOffer"), version: digest })),
    requests: arrayOf(ref("InsuranceRequest")), sourceChanged: { ...flag, description: "当前订单与原保障来源有差异或对照缺证；准备批改草稿后仍按原保单判断，不能推定保障已同步" },
    draftSourceChanged: { ...flag, description: "有草稿时独立核该草稿的来源版本及新投保/批改原件完整性；退保仍核原保单，提交沿原事务重核" },
    sourceReview: { ...ref("InsuranceSourceReview"), description: "只读原订单差异及缺证；不证明已批改、自动延保、补收或退费。原保障期间仍沿原保单" } },
    ["draftSourceChanged", "sourceReview"]),
  RentalInsuranceList: object({ orderId: id, records: arrayOf(ref("RentalInsuranceView")), nextAfter: nullable(uuid) }),
  InsuranceCatalog: object({ availability: { oneOf: [object({ status: values("available"), binding }),
    object({ status: values("unavailable"), code: values(...insuranceAvailability.options[1].shape.code.options), reason })] },
    sourceVersion: digest, products: { ...arrayOf(ref("InsuranceProduct")), maxItems: 200 } }),
  InsurancePrepare: object({ ...common, plan: ref("InsurancePlan") }),
  InsuranceSubmit: object({ ...common, offerVersion: digest }),
  InsuranceOperationReceipt: { oneOf: [object({ status: values("unknown") }),
    object({ ...reference, status: values("committed"), revision: positive, recordedAt: time, requestId: nullable(uuid) }),
    object({ ...reference, status: values("rejected"), expectedRevision: { ...positive, minimum: 0 }, message: text })] }
};
const path = "/api/rental/v1/orders/{orderId}/insurance";
const read = { tag: "RentalCore", permissions: [INSURANCE_VIEW, "rental-os:order:view"], permissionMode: "all" as const };
const key = { name: "Idempotency-Key", in: "header" as const, required: true, schema: operationId };
export const RENTAL_INSURANCE_OPERATIONS: ContractOperation[] = [
  { ...read, method: "get", path: path + "/catalog", operationId: "getRentalInsuranceCatalog",
    summary: "从当前真实参加者查询适用产品及条款，缺配置明确不可用", responseSchema: "InsuranceCatalog" },
  { ...read, method: "get", path, operationId: "listRentalOrderInsurance", summary: "分页核对原订单的真实保险申请",
    parameters: [{ name: "after", in: "query", required: false, schema: uuid }], responseSchema: "RentalInsuranceList" },
  { ...read, method: "get", path: path + "/{insuranceId}", operationId: "getRentalInsurance", summary: "核对真实保单、冻结报价和每次原申请", responseSchema: "RentalInsuranceView" },
  { ...read, method: "get", path: path + "/{insuranceId}/operations/{operationId}", operationId: "getRentalInsuranceOperation",
    summary: "在当前原单读权内查询本人原操作，未知保持原号", responseSchema: "InsuranceOperationReceipt" },
  { ...read, method: "post", path: path + "/{insuranceId}/prepare", operationId: "prepareRentalInsurance", successStatus: 200,
    summary: "另核投保或变更权，冻结保险人产品、资格和原报价", parameters: [key], requestSchema: "InsurancePrepare", responseSchema: "InsuranceOperationReceipt" },
  { ...read, method: "post", path: path + "/{insuranceId}/submit", operationId: "submitRentalInsurance", successStatus: 200,
    summary: "复核当前动作权后提交唯一原申请，失应答沿原号查询", parameters: [key], requestSchema: "InsuranceSubmit", responseSchema: "InsuranceOperationReceipt" },
  { ...read, method: "post", path: path + "/{insuranceId}/requests/{requestId}/query", operationId: "queryRentalInsuranceRequest", successStatus: 200,
    summary: "仅查询冻结的原外部申请并追加受信回应", responseSchema: "RentalInsuranceView" },
  { ...read, method: "post", path: path + "/{insuranceId}/quotes/{operationId}/query", operationId: "queryRentalInsuranceQuote", successStatus: 200,
    summary: "只查本人原询价，重核后冻结原报价或回读原拒绝", responseSchema: "InsuranceOperationReceipt" }
];
