/** 报案沿原授权材料，核款沿受信交易。人工分款登记原款份额、原检查修订和明确合同引用。 */
import { arrayOf, objectOf, type ContractOperation, type SchemaObject } from "./http-openapi-contract";
import { ASSET_PROFILE_ID_PATTERN, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import { RENTAL_CURRENCY_CODES } from "./contracts";
import { INSURANCE_VIEW } from "./rental-insurance";
import { CLAIM_VIEW } from "./inspection-claims";
import { CLAIM_SUBMIT, CLAIM_VERIFY, INSURANCE_CLAIM_ACTIONS, INSURANCE_CLAIM_STATES } from "./insurance-claim";
import type { InsuranceClaimCustomerFunds, InsuranceClaimFundLine, InsuranceClaimFundSources,
  InsuranceClaimLossFunds, InsuranceClaimPartnerSources } from "./insurance-claim";
import { PARTNER_SCHEMAS } from "./http-openapi-partner";

const object = (fields: Record<string, SchemaObject>, optional: readonly string[] = []) =>
  objectOf(fields, Object.keys(fields).filter(key => !optional.includes(key)), false);
const text: SchemaObject = { type: "string", minLength: 1 };
const reference = { ...text, maxLength: 191 }, reason = { ...text, maxLength: 1000 };
const values = (...choices: string[]): SchemaObject => ({ type: "string", enum: choices });
const nullable = (schema: SchemaObject): SchemaObject => ({ ...schema, nullable: true,
  ...(schema.enum ? { enum: [...schema.enum, null] } : {}) });
const id = { ...text, pattern: ASSET_PROFILE_ID_PATTERN }, uuid = { ...text, format: "uuid" };
const time = { ...text, format: "date-time" }, digest = { ...text, pattern: "^[a-f0-9]{64}$" };
const operationId = { ...text, pattern: ASSET_PROFILE_OPERATION_PATTERN };
const count: SchemaObject = { type: "integer", minimum: 0, maximum: 2147483647 };
const positive = { ...count, minimum: 1 }, flag: SchemaObject = { type: "boolean" };
const money: SchemaObject = { type: "number", minimum: 0, maximum: 9999999999.99, multipleOf: 0.01 };
const amount = nullable({ type: "number", multipleOf: 0.01 });
const currency = values(...RENTAL_CURRENCY_CODES);
const target = { orderId: id, insuranceId: uuid, caseId: id };
const source = object({ inspectionId: id, exceptionIndex: count });
const material = { materialId: digest, contentHash: digest };
const common = { operationId, expectedRevision: { ...count, maximum: 2147483646 }, sourceVersion: digest,
  confirmed: { ...flag, enum: [true] }, reason };
const action = values(...INSURANCE_CLAIM_ACTIONS), state = values(...INSURANCE_CLAIM_STATES);
const history = objectOf({ revision: positive, recordedAt: time, requestId: uuid, reason, state, evidenceReference: reason,
  submission: { ...object({ caseRevision: positive, policyVersion: reference, recipient: object({ id: reference, name: text }),
    materials: { ...arrayOf(object({ ...material, source })), minItems: 1, maxItems: 50 } }),
    description: "原申请确认的接收方和材料清单，仅对当前获准查阅全部原件者提供。缺省不能推定未提交，登记不代表保险人收件。" },
  observation: { ...object({ sequence: positive, occurredAt: time, observedAt: time,
    receiptStatus: values("recorded", "superseded"), latestForRequest: flag, currentDecision: flag }),
    description: "按原保险人事件序号判断该申请最新观察，当前案件决定另核。旧版缺省，不能以本地登记修订推定保险人事件顺序。" },
  action: values(...INSURANCE_CLAIM_ACTIONS, "verify_payment", "observation", "unknown") },
  ["revision", "recordedAt", "action", "requestId"], false);
const check = { requestId: uuid, transactionId: reference, transactionVersion: digest };
const transactionFields = { ...check, direction: values("payment", "recovery"), occurredAt: time,
  amount: { ...money, exclusiveMinimum: true }, currency, originalTransactionId: nullable(reference),
  beneficiary: values("tenant", "order_customer", "repairer"), recipientId: reference,
  evidenceReference: reason, authorityReference: reason, verifiedAt: nullable(time) };
const transaction = objectOf({ ...transactionFields, conflict: { ...flag,
  description: "交易归属或累计追回冲突时保留核款历史，禁止继续核款或分款。旧版可能未返回该字段。" } },
  Object.keys(transactionFields), false);
const partnerAgreement = PARTNER_SCHEMAS.PartnerAgreement.properties!;
const partnerBill = partnerAgreement.settlements.items!.properties!;
const partnerLine = partnerBill.lines.items!.properties!;
const partnerSource = partnerLine.sources.items!.properties!;
const partnerReference = PARTNER_SCHEMAS.PartnerClaimReference.properties!;
const signedMoney: SchemaObject = { type: "number", multipleOf: 0.01 };
const totalMoney: SchemaObject = { ...signedMoney, minimum: 0 };
const gaps = arrayOf(text);
export const customerFunds = object({ orderId: id, caseId: id, currency, sourceVersion: digest, amountScope: values("order"),
  source: values("persisted_original_funding_domain"), consistency: values("repeatable_read_snapshot_not_provider_refresh"),
  coverage: values("complete_within_200_row_caps"),
  losses: arrayOf(object({ source, inspectionRevision: positive, assessed: amount, customerCharge: amount,
    charges: arrayOf(object({ code: text, amount: signedMoney })),
    adjustments: arrayOf(object({ adjustedAt: time, reason, fromAmount: money, toAmount: money })),
    waiverReduction: nullable(money), response: nullable(values("not_required", "pending", "confirmed", "disputed")), gaps })),
  events: arrayOf(object({ id, instrument: values("rental", "deposit", "preauthorization"),
    action: values("initiate", "append", "capture", "refund", "capture_refund", "release", "fail"), amount: money, currency,
    occurredAt: time, recordedAt: time, originalEventId: nullable(id), amountScope: values("order"), gaps,
    accounting: values("original_recorded_funds", "simulation_or_unverified_not_real_funds"),
    receipt: nullable(object({ kind: values("online_payment", "online_refund", "offline_registration", "offline_disposition"),
      id, originalId: nullable(id), revision: nullable(positive), status: text })) })),
  pending: arrayOf(object({ kind: values("payment", "refund", "offline_registration"), id, originalPaymentId: nullable(id),
    amount: money, currency, status: text, recordedAt: time })),
  rental: nullable(object({ collected: money, refunded: money, netReceived: signedMoney })),
  deposit: nullable(objectOf({ collected: money, captured: money, refunded: money, balance: signedMoney, captureRefunded: money },
    ["collected", "captured", "refunded", "balance"], false)),
  preauthorization: nullable(object({ frozen: money, captured: money, released: money, balance: signedMoney })), gaps
} satisfies Record<keyof InsuranceClaimCustomerFunds, SchemaObject>);
export const partnerFunds = object({ orderId: id, caseId: id, currency, sourceVersion: digest,
  losses: arrayOf(object({ source, allocationId: nullable(id), quantity: nullable(positive), assessed: nullable(money),
    liability: nullable(values("customer", "normal_wear", "lessor", "third_party", "undetermined")), gaps,
    references: arrayOf(object({ lineKey: text, revision: positive, operationId, recordedAt: time, termsRevision: positive,
      caseRevision: positive, inspectionRevision: positive, sourceVersion: digest, incidentAt: time, allocationId: id,
      quantity: positive, amount: money, deduction: partnerReference.deduction, state: values("resolved", "disputed", "superseded"), gaps })) })),
  lines: arrayOf(object({ key: text, agreementId: uuid, agreementRevision: positive, receiptId: uuid, settlementId: uuid, lineId: uuid,
    target: partnerLine.target, month: partnerBill.month, currency, termsRevision: positive, status: partnerBill.status,
    disputed: flag, confirmed: flag, confirmedAt: nullable(time), fee: { ...partnerAgreement.terms.properties!.fee, nullable: false },
    base: amount, share: nullable(partnerLine.share), deductions: amount, payable: amount, previouslyConfirmed: signedMoney,
    difference: amount, paid: amount, outstanding: amount,
    sources: arrayOf(objectOf({ kind: partnerSource.kind, sourceId: partnerSource.sourceId, key: partnerSource.key,
      revision: partnerSource.revision, amount: partnerSource.amount, occurredAt: partnerSource.occurredAt,
      recordedAt: partnerSource.recordedAt, workIncludedTax: partnerSource.workIncludedTax },
      ["kind", "sourceId", "key", "revision", "amount", "occurredAt", "recordedAt"], false)),
    payments: nullable(arrayOf(object({ id: uuid, revision: positive, action: values("pay", "reverse_payment"),
      originalPaymentId: nullable(uuid), amount: money, paymentAmount: money, currency, occurredAt: time, recordedAt: time }))),
    amountScope: values("settlement_line"), gaps }))
} satisfies Record<keyof InsuranceClaimPartnerSources, SchemaObject>);
const fundReference: SchemaObject = { oneOf: [
  object({ kind: values("insurance_transaction"), insuranceId: uuid, transactionId: reference, version: digest }),
  object({ kind: values("customer_funding_event"), eventId: id, version: digest })
] };
const fundAllocation = objectOf({ source, inspectionRevision: positive, amount: money,
  basis: values("single_loss_request", "original_transaction", "recorded_reference"),
  purpose: nullable(values("same_loss", "independent_cost")), contractReference: nullable(reason), linkRevision: nullable(positive),
  recordedIn: object({ caseId: id, insuranceId: nullable(uuid) }) },
  ["source", "inspectionRevision", "amount", "basis", "purpose", "contractReference", "linkRevision"], false);
const fundLine = object({ reference: fundReference, amount: money, currency, occurredAt: time,
  instrument: values("insurance", "rental", "deposit", "preauthorization"),
  direction: values("payment", "recovery", "receipt", "refund", "capture"),
  beneficiary: values("tenant", "order_customer", "repairer"), verified: flag, original: nullable(fundReference),
  allocations: arrayOf(fundAllocation), unrelatedAmount: nullable(money), unassignedAmount: money, gaps
} satisfies Record<keyof InsuranceClaimFundLine, SchemaObject>);
const insuranceAmount = nullable(object({ paid: totalMoney, recovered: totalMoney, net: signedMoney }));
const lossFundProperties = { source, inspectionRevision: positive, currency, assessed: amount, customerCharge: amount,
  waiverReduction: amount, insurance: object({ tenant: insuranceAmount, order_customer: insuranceAmount, repairer: insuranceAmount }),
  customer: nullable(object({ received: totalMoney, refunded: totalMoney, captured: totalMoney, net: signedMoney })),
  customerLiability: { ...nullable(object({ initialCharge: totalMoney, currentCharge: totalMoney, reduced: totalMoney, increased: totalMoney,
    reviewedAt: time, adjustments: arrayOf(object({ adjustedAt: time, reason, fromAmount: money, toAmount: money })) })),
    description: "原费用已核的首次客户裁定、当前应付和历次复核变动。与赔款的关系沿原裁定依据核对。缺证为 null，旧版可能省略。" },
  customerSameLoss: { ...nullable(object({ received: totalMoney, captured: totalMoney, refunded: totalMoney, net: signedMoney,
    refundPending: nullable(totalMoney) })),
    description: "同损失且有明确合同分款的客户实收、抵扣、实退和净实付。refundPending 为超过当前原应付的待退余额，费用缺证时为 null。资金或分款缺证时整项为 null，旧版可能省略。" },
  customerOverpayment: { ...nullable(totalMoney), description: "已核同损失客户净实付超过当前原应付的余额。独立费用沿各自合同，缺证为 null，旧版可能省略。" },
  partner: nullable(object({ responsibility: amount, references: arrayOf(object({ lineKey: text, revision: positive, amount: money })) })),
  tenantCompensation: amount, compensationExcess: nullable(totalMoney), gaps
} satisfies Record<keyof InsuranceClaimLossFunds, SchemaObject>;
const lossFunds = objectOf(lossFundProperties, Object.keys(lossFundProperties)
  .filter(key => key !== "customerOverpayment" && key !== "customerLiability" && key !== "customerSameLoss"), false);
const fundLink = object({ ...common, currency, reference: fundReference, contractReference: reason, unrelatedAmount: money,
  allocations: { ...arrayOf(object({ source, inspectionRevision: positive, amount: { ...money, exclusiveMinimum: true },
    purpose: values("same_loss", "independent_cost") })), maxItems: 100, uniqueItems: true } });
const reductionAmount = { ...money, exclusiveMinimum: true };
const reductionTarget = { source, transactionId: reference };
const reductionReference = { ...reductionTarget, transactionVersion: digest, inspectionRevision: positive, currency, contractReference: reason };
const committedReduction = { ...target, ...reductionTarget, status: values("committed"), inspectionRevision: positive,
  sequence: positive, fromAmount: reductionAmount, toAmount: money, amount: reductionAmount, currency, recordedAt: time };
const chargeReductions = object({ sourceVersion: digest, blocked: nullable(reason),
  options: arrayOf(object({ ...reductionReference, currentCharge: reductionAmount, maximum: reductionAmount })),
  history: arrayOf(object({ ...committedReduction, contractReference: reason, reason })) });
const fundSourceProperties = { sourceVersion: digest, customerFunds: nullable(customerFunds), partner: nullable(partnerFunds),
  chargeReductions,
  transactions: arrayOf(object({ requestId: uuid, transactionId: reference, originalTransactionId: nullable(reference),
    beneficiary: values("tenant", "order_customer", "repairer"), verified: flag, amountScope: values("insurance_case"), gaps })), gaps,
  linkRevision: count, linkSourceVersion: digest, correctionRequired: { ...flag, enum: [true] },
  allocations: arrayOf(fundLine), losses: arrayOf(lossFunds), reconciliationAllocations: arrayOf(fundLine),
  reconciliationScope: object({ kind: values("case_customer_and_insurance"), complete: flag, sourceVersion: digest })
} satisfies Record<keyof InsuranceClaimFundSources, SchemaObject>;
const fundSources = objectOf(fundSourceProperties, ["sourceVersion", "customerFunds", "partner", "transactions", "gaps"], false);
export const RENTAL_INSURANCE_CLAIM_SCHEMAS: Record<string, SchemaObject> = {
  InsuranceClaimChargeReduction: object({ ...common, ...reductionReference, caseRevision: positive, amount: reductionAmount }),
  InsuranceClaimReductionOriginal: { oneOf: [
    object({ status: values("unknown"), retryable: { ...flag, enum: [false] } }),
    object({ ...committedReduction, operationId }),
    object({ ...target, ...reductionTarget, operationId, status: values("rejected"), message: reason })
  ] },
  InsuranceClaimFundReference: fundReference,
  InsuranceClaimFundLink: fundLink,
  InsuranceClaimFundLinks: objectOf({ ...target, revision: count, sourceVersion: digest, correctionRequired: { ...flag, enum: [true] },
    links: { ...arrayOf(object({ revision: positive, recordedAt: time, input: fundLink })), maxItems: 400 } },
    [...Object.keys(target), "revision", "sourceVersion", "links"], false),
  InsuranceClaimFundOriginal: { oneOf: [
    object({ status: values("unknown"), retryable: { ...flag, enum: [false] } }),
    object({ ...target, operationId, status: values("committed"), revision: positive, recordedAt: time }),
    object({ ...target, operationId, status: values("rejected"), expectedRevision: common.expectedRevision, message: reason })
  ] },
  InsuranceClaimFundLine: fundLine,
  InsuranceClaimLossFunds: lossFunds,
  InsuranceClaimSubmission: object({ ...common, action, recipient: reference, permissionReference: reason,
    requirementId: nullable(reference), materials: { ...arrayOf(object(material)), minItems: 1, maxItems: 50, uniqueItems: true } }),
  InsuranceClaimVerify: object({ ...common, ...check }),
  InsuranceClaimOriginal: { oneOf: [object({ status: values("unknown"), retryable: { ...flag, enum: [false] } }),
    object({ ...target, operationId, status: values("committed"), revision: positive, recordedAt: time, requestId: uuid,
      action: values(...INSURANCE_CLAIM_ACTIONS, "verify_payment") })] },
  InsuranceClaimDetail: object({ ...target, revision: count, sourceVersion: digest, caseRevision: positive, insuranceRevision: positive,
    incidentAt: nullable(time), losses: arrayOf(object({ source, allocationId: id, itemGroupId: id, assetId: nullable(id),
      quantity: positive, assessed: nullable(money), customerCharge: nullable(money), waiverReduction: nullable(money) })),
    policy: nullable(object({ policyNo: reference, policyVersion: reference, currency, sumInsured: money, deductible: money })),
    recipient: nullable(object({ id: reference, name: text })), materials: arrayOf(object({ ...material, source })),
    allowed: arrayOf(action), gaps: arrayOf(text), canVerify: flag,
    canQuery: { ...flag, description: "仅表示当前可查询最后一轮申请。新客户端按 queryableRequestIds 分别展示各轮入口，实际查询仍逐次核权。" },
    latestRequestId: nullable(uuid),
    queryableRequestIds: { ...arrayOf(uuid), uniqueItems: true,
      description: "按当前原单读权、提交或核款权及每个原申请的绑定与查询许可返回。空数组表示当前无可查询原号；旧回复可缺省，不据此推断旧轮获权。调用时仍重新核权，不派发新报案。" },
    pending: nullable(object({ requestId: uuid, action, status: values("dispatching", "unknown") })),
    decision: nullable(object({ externalClaimId: reference, state, requirementId: nullable(reference), approved: nullable(money),
      reason, observedAt: time, decisions: arrayOf(object({ source, amount: money, decisionReference: reason })) })),
    history: arrayOf(history), remainingLimit: { ...nullable(money), description: "同一保险商户与保障限额跨案累计。事故时段保额、币种或批改关系不明，尚有未决申请或超额时为空。确已用尽为零。" },
    payments: { ...arrayOf(transaction), description: "按同一案件跨申请累计去重的原到账与追回，逐笔保留来源申请与核款时点。" },
    verified: nullable(object({ tenant: amount, order_customer: amount, repairer: amount })),
    reconciliation: nullable(objectOf({ assessed: amount, customerCharge: amount, verifiedTenantPayment: amount,
      reviewRequired: flag, reasons: arrayOf(text), sources: fundSources },
    ["assessed", "customerCharge", "verifiedTenantPayment", "reviewRequired", "reasons"], false)) }, ["queryableRequestIds"])
};

const path = "/api/rental/v1/orders/{orderId}/insurance/{insuranceId}/claims/{caseId}";
const read = { tag: "RentalCore", permissions: [INSURANCE_VIEW, CLAIM_VIEW, "rental-os:order:view"], permissionMode: "all" as const };
const key = { name: "Idempotency-Key", in: "header" as const, required: true, schema: operationId };
export const RENTAL_INSURANCE_CLAIM_OPERATIONS: ContractOperation[] = [
  { ...read, method: "get", path, operationId: "getRentalInsuranceClaim", responseSchema: "InsuranceClaimDetail",
    summary: "按原事件核保障及累计额度，客户原资金和合作结算分别核财务与原业务读权" },
  { ...read, method: "get", path: path + "/operations/{operationId}", operationId: "getRentalInsuranceClaimReceipt",
    responseSchema: "InsuranceClaimOriginal", summary: "仅核本人原报案或核款收据" },
  { ...read, method: "post", path: path + "/submit", operationId: "submitRentalInsuranceClaim", successStatus: 200,
    permissions: [...read.permissions, CLAIM_SUBMIT], parameters: [key], requestSchema: "InsuranceClaimSubmission",
    responseSchema: "InsuranceClaimOriginal", summary: "提交报案、补件或重开原申请，受理不代表已获赔" },
  { ...read, method: "post", path: path + "/verify-payment", operationId: "verifyRentalInsuranceClaimPayment", successStatus: 200,
    permissions: [...read.permissions, CLAIM_VERIFY], parameters: [key], requestSchema: "InsuranceClaimVerify",
    responseSchema: "InsuranceClaimOriginal", summary: "按原受益方核对赔付或追回交易，保留所有原收退款" },
  { ...read, method: "post", path: path + "/requests/{requestId}/query", operationId: "queryRentalInsuranceClaim", successStatus: 200,
    responseSchema: "InsuranceClaimDetail", summary: "另核报案或核款权，仅查询已登记的同一外部申请" },
  { ...read, method: "get", path: path + "/fund-links", operationId: "getRentalInsuranceClaimFundLinks",
    permissions: [...read.permissions, CLAIM_VERIFY], responseSchema: "InsuranceClaimFundLinks",
    summary: "另核原财务范围，读取原交易当前分款修订，不返回其他案件原件" },
  { ...read, method: "post", path: path + "/fund-links", operationId: "linkRentalInsuranceClaimFunds", successStatus: 200,
    permissions: [...read.permissions, CLAIM_VERIFY], parameters: [key], requestSchema: "InsuranceClaimFundLink",
    responseSchema: "InsuranceClaimFundOriginal", summary: "同事务核原款、损失与跨案累计份额，仅登记合同关联和修订" },
  { ...read, method: "get", path: path + "/fund-links/operations/{operationId}", operationId: "getRentalInsuranceClaimFundLinkReceipt",
    permissions: [...read.permissions, CLAIM_VERIFY], responseSchema: "InsuranceClaimFundOriginal",
    summary: "另核原财务范围，只读本人原分款成功或拒绝收据，结果未知不重新执行" },
  { ...read, method: "post", path: path + "/charge-reductions", operationId: "reduceRentalClaimCharge", successStatus: 200,
    permissions: [...read.permissions, CLAIM_VERIFY, "rental-os:order:fee-review"], parameters: [key],
    requestSchema: "InsuranceClaimChargeReduction", responseSchema: "InsuranceClaimReductionOriginal",
    summary: "另核财务范围，按合同分款和净实赔复核原检查应付。支持已关单的核减，不执行退款" },
  { ...read, method: "get", path: path + "/charge-reductions/operations/{operationId}", operationId: "getRentalClaimChargeReductionReceipt",
    permissions: [...read.permissions, CLAIM_VERIFY, "rental-os:order:fee-review"], responseSchema: "InsuranceClaimReductionOriginal",
    summary: "另核财务范围，按原核减号核对本人决定及原检查复核序号，未知不重办" }
];
