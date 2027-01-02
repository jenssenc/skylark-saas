/** 合作经营只读、原操作和单一命令入口。各动作的附加权限和原件范围由业务事务再次裁定。 */
import { arrayOf, objectOf, queryParam, type ContractOperation, type SchemaObject } from "./http-openapi-contract";
import { ASSET_PROFILE_ID_PATTERN, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import { RENTAL_CURRENCY_CODES, RENTAL_FULFILLMENT_MODES } from "./contracts";
import { PARTNER_ACTIONS, PARTNER_DEDUCTIONS, PARTNER_EXIT_TYPES, PARTNER_STATUSES, PARTNER_PAYMENT_STATES, PARTNER_VIEW, PARTNER_SETTLE,
  PARTNER_PAY, PARTNER_EXPORT, PARTNER_WRITE_CODES, type PartnerAction, type PartnerAgreement, type PartnerPreview, type PartnerStatement,
  PARTNER_ASSET_STATES, type PartnerAssetPosition, type PartnerReceipt, type PartnerSettlement, type PartnerSettlementLine, type PartnerSettlementSource,
  type PartnerTerms } from "./partner-assets";

const obj = (fields: Record<string, SchemaObject>) => objectOf(fields, Object.keys(fields), false);
const nullable = (schema: SchemaObject) => ({ ...schema, nullable: true });
const values = (...items: string[]): SchemaObject => ({ type: "string", enum: items });
const text = (maxLength: number) => ({ type: "string", minLength: 1, maxLength, pattern: "\\S" });
const id = { type: "string", pattern: ASSET_PROFILE_ID_PATTERN }, uuid = { type: "string", format: "uuid" };
const operationId = { type: "string", pattern: ASSET_PROFILE_OPERATION_PATTERN }, at = { type: "string", format: "date-time" };
const revision = { type: "integer", minimum: 1, maximum: 2000000000 }, count = { type: "integer", minimum: 0 };
const quantity = { ...count, minimum: 1, maximum: 10000000 }, minutes = { ...count, maximum: 525600 };
const amount = { type: "number", multipleOf: 0.01 }, money = { ...amount, minimum: 0, maximum: 1000000000 };
const currency = values(...RENTAL_CURRENCY_CODES), bool = { type: "boolean" }, yes = { ...bool, enum: [true] };
const month = { type: "string", pattern: "^[1-9][0-9]{3}-(0[1-9]|1[0-2])$" }, previewToken = { type: "string", pattern: "^[a-f0-9]{64}$" };
const evidenceReference = text(1000), reason = text(500), action = values(...PARTNER_ACTIONS), status = values(...PARTNER_STATUSES);
const target = obj({ kind: values("asset", "lot"), id, revision });
const common = { agreementNo: text(100), operatorId: id, ownerName: text(200), locationId: id, itemGroupId: id,
  plannedQuantity: quantity, startAt: at, endAt: at };
const summary = { ...common, id: uuid, revision, status, partnerName: text(200), receivedQuantity: count, returnedQuantity: count,
  recalledAt: nullable(at) };
const fee = { oneOf: [obj({ mode: values("share"), rateBps: { ...count, maximum: 10000 }, deduction: values(...PARTNER_DEDUCTIONS) }),
  obj({ mode: values("fixed"), dailyUnitFee: money, dayBasis: values("started_business_day"), earlyReturnRelief: bool,
    deduction: values("none", "payable") })] };
const terms = { ...common, fee, qualification: evidenceReference, qualifiedUntil: at, source: values("entrusted", "leased"),
  returnLocationIds: { ...arrayOf(id), minItems: 1, maxItems: 100, uniqueItems: true }, expectedAt: at, rentalAuthorized: bool,
  exitTypes: { ...arrayOf(values(...PARTNER_EXIT_TYPES)), maxItems: 4, uniqueItems: true }, purpose: values("rental"),
  modes: { ...arrayOf(values(...RENTAL_FULFILLMENT_MODES)), minItems: 1, uniqueItems: true }, outboundMinutes: minutes,
  recoveryMinutes: minutes, turnaroundMinutes: minutes, liability: evidenceReference, maintenance: evidenceReference,
  insurance: evidenceReference, recallTerms: evidenceReference, currency, splitDisputed: bool } satisfies Record<keyof PartnerTerms, SchemaObject>;
const receive = { target, receivedAt: at, quantity, replacesReceiptId: nullable(uuid) };
const replacesAgreement = obj({ id: uuid, revision });
const handover = { exitId: uuid, exitRevision: revision, quantity, condition: text(500),
  attachmentReferences: { ...arrayOf(text(200)), maxItems: 30, uniqueItems: true } };
const ownershipChange = { exitId: uuid, exitRevision: revision, quantity, target, effectiveAt: at,
  counterpartyConfirmation: evidenceReference, evidenceReference, basis: { oneOf: [
    obj({ type: values("purchase"), claims: { ...arrayOf(obj({ claimId: uuid, revision })), minItems: 1, maxItems: 30 } }),
    obj({ type: values("transfer"), agreementId: uuid, agreementRevision: revision, receiptId: uuid })
  ] } };
const ownershipChanges = { ...arrayOf(obj(ownershipChange)), minItems: 1, maxItems: 100 };
const visibleTerms = obj({ ...terms, fee: nullable(fee) });
const account = { beneficiary: text(200), accountReference: id, accountLastFour: { type: "string", pattern: "^[0-9]{4}$" }, verifiedAt: at };
const allocations = { ...arrayOf(obj({ lineId: uuid, amount: { ...money, minimum: 0.01 } })), minItems: 1, maxItems: 1000 };
const payment = { reference: text(200), amount: { ...money, minimum: 0.01 }, occurredAt: at, currency, allocations };
const payee = { channel: text(100), beneficiary: text(200), accountRevision: revision };
const bill = { settlementId: uuid }, dispute = { ...bill, lineId: uuid };
const claimReference = obj({ orderId: id, caseId: id,
  source: obj({ inspectionId: id, exceptionIndex: { ...count, maximum: 2147483647 } }),
  caseRevision: revision, inspectionRevision: revision, termsRevision: revision, sourceVersion: previewToken,
  allocationId: id, quantity, incidentAt: at,
  deduction: obj({ sourceId: id, key: text(2000), revision: text(191) }),
  amount: money, counterpartyConfirmation: evidenceReference });
const claimReferences = { ...arrayOf(claimReference), maxItems: 50,
  description: "省略时沿用该行原损失关联，空数组明确清除，替换或清除仍核原案件与订单读权" };
const variants = {
  draft: { terms: obj(terms), expectedRevision: { ...revision, minimum: 0 } },
  activate: { counterpartyConfirmation: evidenceReference, rateConfirmed: yes },
  extend: { endAt: at, qualifiedUntil: at, qualification: evidenceReference, counterpartyConfirmation: evidenceReference },
  receive: { ...receive, replacesAgreement, claimIds: { ...arrayOf(uuid), minItems: 1, maxItems: 30, uniqueItems: true }, condition: values("accepted", "damaged") },
  inspect: { receiptId: uuid, inspectedAt: at }, recall: { receiptId: nullable(uuid), effectiveAt: at, notifiedAt: at },
  return: { receiptId: uuid, ...handover, ownershipChanges }, terminate: { effectiveAt: at, ownershipChanges },
  reenter: { receiptId: uuid, returnExitId: uuid, exitRevision: revision, assetNo: text(191), serialNo: text(191) },
  account, reconcile: { month, previewToken },
  submit: bill, dispute, resolve: { ...dispute, claimReferences }, confirm: bill, pay: { ...bill, ...payment, ...payee },
  reverse_payment: { ...bill, ...payment, paymentId: uuid }
} satisfies Record<PartnerAction, Record<string, SchemaObject>>;
const receiptFields = { ...receive, replacesAgreement: nullable(replacesAgreement), id: uuid, recordedAt: at, acceptedAt: nullable(at), recalledAt: nullable(at),
  receiptReferences: arrayOf(obj({ acquisitionId: uuid, revision, lineId: uuid, claimId: uuid, receiptId: id, quantity })),
  returns: arrayOf(obj({ ...handover, locationId: id, handedOverAt: at, evidenceReference })) } satisfies Record<keyof PartnerReceipt, SchemaObject>;
const receipt = objectOf(receiptFields, Object.keys(receiptFields).filter(key => key !== "replacesAgreement"), false);
const sourceFields = { kind: values("received", "refunded", "voided", "fixed", "work_order"), sourceId: id, key: { type: "string" },
  revision: { type: "string" }, amount, occurredAt: at, recordedAt: at, workIncludedTax: { ...amount, minimum: 0 },
  rent: objectOf({ orderLineId: id, quoteLine: { ...count, minimum: 1 }, feeAmount: amount, attributedAmount: amount,
    confirmedAt: at, cashEventId: id,
    reversal: obj({ id, originalKey: { type: "string" }, originalOccurredAt: at, originalRecordedAt: at }),
    tax: obj({ basis: values("quote", "adjusted", "reduction"), quoteId: id, rate: { type: "number", minimum: 0, maximum: 1 },
      includedTax: { ...amount, minimum: 0 } }),
    withdrawal: obj({ id, allocationId: id, originalAmount: { ...amount, minimum: 0.01 }, originalRecordedAt: at }),
    reduction: obj({ key: { type: "string" }, revision: { type: "string" },
      amount: { ...amount, maximum: -0.01 }, recordedAt: at }) },
    ["orderLineId", "quoteLine", "feeAmount", "attributedAmount", "confirmedAt", "cashEventId"], false),
  fixed: objectOf({ quantity, days: count, dailyUnitFee: money, exitId: nullable(uuid), exitRevision: nullable(revision),
    terminationRevision: revision }, ["quantity", "days", "dailyUnitFee", "exitId", "exitRevision"], false)
} satisfies Record<keyof PartnerSettlementSource, SchemaObject>;
const source = objectOf(sourceFields, ["kind", "sourceId", "key", "revision", "amount", "occurredAt", "recordedAt"], false);
const line = { receiptId: uuid, target, quantity, base: nullable(amount), deductions: nullable(amount), payable: nullable(amount),
  previouslyConfirmed: amount, difference: nullable(amount), gaps: arrayOf({ type: "string" }), sources: arrayOf(source),
  share: obj({ rateBps: { ...count, maximum: 10000 }, basisBefore: amount, basisAfter: amount, deductionChange: amount })
} satisfies Record<keyof PartnerSettlementLine, SchemaObject>;
const settlementLine = (extra: Record<string, SchemaObject>) => objectOf({ ...line, ...extra },
  [...Object.keys(line).filter(key => key !== "share"), ...Object.keys(extra)], false);
const preview = { month, currency, zone: text(100), termsRevision: revision, lines: arrayOf(settlementLine({})),
  difference: nullable(amount), previewToken, deferredLines: arrayOf(obj({ ...dispute, receiptId: uuid }))
} satisfies Record<Exclude<keyof PartnerPreview, "hasChanges">, SchemaObject>;
const settlementFields = { ...preview, id: uuid, status: values("reconciling", "submitted", "confirmed", "superseded"),
  confirmedAt: nullable(at), accountRevision: nullable(revision), paid: nullable(amount), outstanding: nullable(amount),
  paymentStatus: nullable(values(...PARTNER_PAYMENT_STATES)),
  lines: arrayOf(settlementLine({ id: uuid, confirmed: bool, disputed: bool })), payments: arrayOf(obj({ ...payment, ...payee, id: uuid,
    action: values("pay", "reverse_payment"), paymentId: nullable(uuid), recordedAt: at, evidenceReference }))
} satisfies Record<keyof PartnerSettlement, SchemaObject>;
const settlement = objectOf(settlementFields, Object.keys(settlementFields).filter(key => key !== "deferredLines"), false);
const key = { id: uuid, operationId, action };
const conflicts = arrayOf(objectOf({ receiptId: uuid, poolOnly: yes,
  code: values("reservation", "work_order", "control", "in_transit", "in_use", "disposition", "source_changed") }, ["receiptId", "code"], false));
const assetState = values(...PARTNER_ASSET_STATES);
export const PARTNER_SCHEMAS: Record<string, SchemaObject> = {
  PartnerCommand: { oneOf: PARTNER_ACTIONS.map(name => {
    const fields = { action: values(name), operationId, expectedRevision: revision, reason, confirmed: yes, evidenceReference, ...variants[name] };
    return objectOf(fields, Object.keys(fields).filter(key => key !== "allocations" && key !== "ownershipChanges"
      && key !== "replacesAgreement" && key !== "claimReferences"), false);
  }) },
  PartnerClaimReference: claimReference,
  PartnerOperation: { oneOf: [obj({ status: values("unknown") }),
    obj({ ...key, status: values("committed"), revision, eventId: uuid, recordedAt: at }),
    obj({ ...key, status: values("rejected"), expectedRevision: count, message: { type: "string" } })] },
  PartnerList: obj({ rows: arrayOf(obj(summary)), nextAfter: nullable(uuid) }),
  PartnerAssetList: obj({ nextAfter: nullable(uuid), observedAt: at, rows: arrayOf(obj({
    agreementId: uuid, agreementNo: common.agreementNo, revision, ownerName: common.ownerName, operatorId: id,
    partnerName: summary.partnerName, receiptId: uuid, target, itemGroupId: id, locationId: nullable(id), status: assetState,
    receivedAt: at, quantity, remainingQuantity: count, pendingReturnQuantity: count, recalledAt: nullable(at),
    expiresAt: at, rentalAuthorized: bool, authorizedFrom: nullable(at), conflicts
  } satisfies Record<keyof PartnerAssetPosition, SchemaObject>)) }),
  PartnerPreview: objectOf({ ...preview, hasChanges: bool },
    [...Object.keys(preview).filter(key => key !== "deferredLines"), "hasChanges"], false),
  PartnerStatement: obj({ agreementId: uuid, agreementNo: common.agreementNo, operatorId: id, partnerName: summary.partnerName,
    revision, month, currency, zone: preview.zone, mode: values("share", "fixed"), previewToken, canExport: bool,
    settlements: arrayOf(obj({ id: uuid, termsRevision: revision, confirmedAt: at, difference: amount, paid: nullable(amount),
      outstanding: amount, paymentStatus: values(...PARTNER_PAYMENT_STATES),
      lines: arrayOf(obj({ id: uuid, receiptId: uuid, kind: values("asset", "lot"), target, quantity, receivedAt: at,
        base: amount, deductions: nullable(amount), payable: amount, previouslyConfirmed: amount, difference: amount, disputed: bool,
        paid: nullable(amount), outstanding: amount, paymentStatus: values(...PARTNER_PAYMENT_STATES)
      } satisfies Record<keyof PartnerStatement["settlements"][number]["lines"][number], SchemaObject>)) }))
  } satisfies Record<keyof PartnerStatement, SchemaObject>),
  PartnerAgreement: obj({ ...summary, terms: visibleTerms, termsRevision: revision, receipts: arrayOf(receipt),
    activatedAt: nullable(at), terminatedAt: nullable(at), versions: arrayOf(obj({ revision, recordedAt: at,
      action: values("activate", "extend"), counterpartyConfirmation: evidenceReference, evidenceReference, terms: visibleTerms })),
    handovers: arrayOf(obj({ receiptId: uuid, exitId: uuid, exitRevision: revision, type: values(...PARTNER_EXIT_TYPES),
      quantity, remainingQuantity: count, handedOverAt: at, recordedAt: at, sourceLocationId: id, locationId: id, awaitingAcknowledgement: bool })),
    ownershipChanges: nullable(arrayOf(obj({ ...ownershipChange, revision, recordedAt: at }))),
    settlements: nullable(arrayOf(settlement)), accounts: nullable(arrayOf(obj({ ...account, revision, evidenceReference }))),
    history: arrayOf(objectOf({ revision, action, recordedAt: at, recordedBy: id, reason, evidenceReference,
      receiptId: nullable(uuid), notifiedAt: at, effectiveAt: at, exitId: uuid, exitRevision: revision,
      reenteredAssetId: id, reenteredAssetNo: text(191),
      ...dispute, paymentId: uuid } satisfies Record<keyof PartnerAgreement["history"][number], SchemaObject>,
      ["revision", "action", "recordedAt", "recordedBy", "reason", "evidenceReference"], false)),
    conflicts
  } satisfies Record<keyof PartnerAgreement, SchemaObject>)
};
const base = "/api/rental/v1/partner-agreements";
const path = { in: "path" as const, name: "id", required: true, schema: uuid };
const read = { method: "get" as const, tag: "RentalCore", permissions: [PARTNER_VIEW] };
const directoryParams = [queryParam("operatorId", id), queryParam("ownerName", common.ownerName), queryParam("locationId", id),
  queryParam("itemGroupId", id), queryParam("expiresBy", at), queryParam("after", uuid)];
const statementParams = [path, { ...queryParam("operatorId", id), required: true }, { ...queryParam("month", month), required: true }];
export const PARTNER_OPERATIONS: ContractOperation[] = [
  { ...read, path: "/api/rental/v1/partner-assets", operationId: "partnerAssets", summary: "按所有权人、实际保管店、授权截止和状态核对合作实物",
    parameters: [...directoryParams, queryParam("agreementId", uuid), queryParam("status", assetState)], responseSchema: "PartnerAssetList" },
  { ...read, path: base, operationId: "partnerAgreements", summary: "按主体、地点、型号和到期日查询合作协议", responseSchema: "PartnerList",
    parameters: [...directoryParams, queryParam("status", status)] },
  { ...read, path: base + "/{id}", operationId: "partnerAgreement", summary: "按当前范围核对协议、实物、冲突及受权结算",
    parameters: [path], responseSchema: "PartnerAgreement" },
  { ...read, path: base + "/{id}/preview", operationId: "partnerPreview", summary: "按原归属预览合作应付与待核行",
    permissions: [PARTNER_SETTLE, PARTNER_PAY], parameters: [path, { ...queryParam("month", month), required: true }], responseSchema: "PartnerPreview" },
  { ...read, path: base + "/{id}/statement", operationId: "partnerStatement", summary: "预览指定合作方及协议当月已确认对账资料",
    permissions: [PARTNER_SETTLE, PARTNER_PAY], parameters: statementParams, responseSchema: "PartnerStatement" },
  { ...read, path: base + "/{id}/statement/export", operationId: "exportPartnerStatement", summary: "复核原件后导出同版合作对账资料",
    permissions: [PARTNER_EXPORT], parameters: [...statementParams, { ...queryParam("previewToken", previewToken), required: true }],
    responseSchema: "PartnerStatement" },
  { method: "post", tag: "RentalCore", path: base + "/{id}/commands", operationId: "commandPartner", summary: "沿原修订办理合作供给、对账及人工付款核验",
    permissions: [...new Set(Object.values(PARTNER_WRITE_CODES))], parameters: [path], requestSchema: "PartnerCommand", responseSchema: "PartnerOperation" },
  { ...read, path: base + "/{id}/operations/{operationId}", operationId: "partnerOperation", summary: "按本人原号核对合作办理结果",
    parameters: [path, { ...path, name: "operationId", schema: operationId }], responseSchema: "PartnerOperation" }
];
