/** 与原 Guard 的封闭方法表对齐。客户端不接受员工、租户、空间或授权状态；操作号同时绑定请求头和正文。 */
import { arrayOf, objectOf, clientOperation, ref, type SchemaObject, type ContractOperation } from "./http-openapi-contract";
import { RENTAL_CURRENCY_CODES, RENTAL_PRICING_UNIT_CODES, RENTAL_FULFILLMENT_MODES, RENTAL_SERVICE_EXECUTION_STATUSES } from "./contracts";
import { WAITLIST_NOTICE_REASONS, WAITLIST_OMISSION_REASONS, WAITLIST_STATUSES } from "./waitlist";
import { waitlistPermission } from "./http-waitlist-policy";
import { ASSET_TIME_SUMMARY_SCHEMA } from "./http-openapi-asset-utilization";
import { ASSET_REPORT_TAX_BASES } from "./asset-accounting-report";
import type { WaitlistCandidate, WaitlistModelImpact, WaitlistNoticeAssessment, WaitlistOperatingView, WaitlistAssetResult, WaitlistSalePlan } from "./waitlist";

const text: SchemaObject = { type: "string" }, id = { ...text, minLength: 1, maxLength: 191, pattern: "^[A-Za-z0-9_.:-]+$" };
const op = { ...text, pattern: "^[A-Za-z0-9_-]{1,128}$" }, at = { ...text, format: "date-time" };
const bool = { type: "boolean" }, number = { type: "number" }, count = { type: "integer", minimum: 0 }, positive = { ...count, minimum: 1 };
const values = (...list: string[]): SchemaObject => ({ ...text, enum: list });
const obj = (fields: Record<string, SchemaObject>, required = Object.keys(fields)) => objectOf(fields, required, false);
const state = values(...WAITLIST_STATUSES), status = values("available","shortage","unsupported","restricted","unavailable","incomplete");
const place = { fulfillmentMode: values(...RENTAL_FULFILLMENT_MODES), fulfillmentLocationId: id, returnLocationId: id };
const line = obj({ lineId: id, itemGroupId: id, quantity: { ...positive, maximum: 100000 }, parentLineId: id, pricingGroupId: id,
  pricingUnit: values(...RENTAL_PRICING_UNIT_CODES), usageQuantity: { ...number, minimum: 0, exclusiveMinimum: true, maximum: 10000000 },
  alternativeItemGroupIds: { ...arrayOf(id), maxItems: 12 },
  requirements: { type: "object", additionalProperties: { ...text, minLength: 1, maxLength: 128 }, maxProperties: 32,
    description: "必要规格名去除首尾空白后为 1 至 64 字符，不得重名。" } }, ["lineId","itemGroupId","quantity"]);
const service = obj({ serviceId: id, quantity: { ...positive, maximum: 100000 }, scheduledStartAt: at, scheduledEndAt: at, serviceLocationId: id }, ["serviceId","quantity"]);
const demand = obj({ ...place, lines: { ...arrayOf(line), minItems: 1, maxItems: 100 }, startAt: at, endAt: at, timeZone: { ...text, minLength: 1, maxLength: 80 }, earliestStartAt: at,
  latestStartAt: at, alternativeLocations: { ...arrayOf(obj(place, ["fulfillmentLocationId","fulfillmentMode"])), maxItems: 8 }, deliveryAddressId: id,
  services: { ...arrayOf(service), maxItems: 50,
    description:"新办理每个 serviceId 仅一行，多份用 quantity。时段或地点不同也不可重复，不自动合并或丢行；既有原号仍按原件核对，保留原需求仅撤回同意不要求重选服务。" },
  budget: obj({ amount: { ...number, minimum: 0, maximum: 9999999999.99, multipleOf: 0.01 }, currency: values(...RENTAL_CURRENCY_CODES) }) },
  ["fulfillmentMode","fulfillmentLocationId","lines","startAt","endAt","timeZone"]);
const fields = obj({ demand, expiresAt: at, consent: obj({ sms: bool, intervalHours: { ...positive, minimum: 24, maximum: 8760 } }, ["sms"]) }, ["demand"]);
const base = { operationId: op, confirmed: { ...bool, enum: [true] } };
const target = { intentId: id, expectedRevision: positive }, employee = { customerId: id, delegationId: id };
const command = (data: Record<string, SchemaObject>) => obj({ ...base, ...data, reason: { ...text, maxLength: 240 } }, [...Object.keys(base), ...Object.keys(data)]);
const search = (extra: Record<string, SchemaObject>) => ({ oneOf: [obj({ ...target,...extra }),obj({ demand,...extra })] });
const filters = { locationId: id, itemGroupId: id, from: at, before: at };
const list = { ...filters, status: state, reason: { ...status,
  description: "按最近可核整单匹配状态在分页和计数前筛选；不取原样缺件状态。未知或缺证不回退到较早结果。" },
  page: { ...positive, maximum: 100000 }, pageSize: { ...positive, maximum: 100 } };
const period = obj({ ...filters, asOf: at }, ["from","before","asOf"]);
const observation = { observedAt: at, status, reasons: arrayOf(text),
  shortages: arrayOf(obj({ lineId: id, lineIds: arrayOf(id), itemGroupId: id, missingQuantity: positive, reason: text,
    recoveryReasons: arrayOf(text) }, ["lineId","itemGroupId","reason"])) };
const intent = { intentId: id, revision: positive, status: state, fields, createdAt: at, updatedAt: at, queuedAt: at, expiresAt: at,
  source: values("personal","delegated"), reserved: { ...bool, enum: [false] } };
const summary = { ...intent, orderId: id, quoteId: id, customerId: id,
  orderState: { ...values("observed","not_observed","unknown"),readOnly:true,
    description:"原单核验状态。observed 才提供当前可读的唯一原单；unknown 含异常绑定、缺原件或订单不可见，不表示无单且不能继续或重做，只核本人原号。not_observed 及旧版缺省均不证明未成交或授予重做资格。" },
  lastObservation: { ...obj(observation), description: "最近可核原样库存及缺件，时间取原观察。未知和定向派发不清零、不续时，不表示最新整单匹配状态。" },
  lastMatch: { ...obj({ revision: positive, observedAt: at, status, complete: bool, reasons: arrayOf(text) }),
    description: "最近一次整单匹配的原结果，失败及未查全也保留。revision 和 observedAt 属于该次原观察，不含定向通知复核。旧版可缺省。" },
  lastMatchState: { ...values("observed","not_observed","unknown"),
    description: "整单观察原件状态。observed 可包含受限或查货失败；not_observed 表示本排队期无可用记录；unknown 表示同毫秒冲突或旧证据用途不明。旧版可缺省。" },
  noticeAssessment: { ...ref("WaitlistNoticeAssessment"), readOnly: true,
    description: "仅后台原候补及客户范围内返回的最近通知依据，个人与员工端缺省。不授发送权，缺省不表示未通知。" },
  associationPending: { ...bool, enum: [true], description: "已核到原订单，候补关联待补齐，原状态和修订尚不能用来重复下单。" } };
const previewAmounts = {
  currency:values(...RENTAL_CURRENCY_CODES),payableAmount:number,depositAmount:number,preAuthAmount:number
} satisfies Record<keyof NonNullable<WaitlistCandidate["pricePreview"]>,SchemaObject>;
const servicePreviewFields = { serviceId:id,quantity:{ ...positive,maximum:100000 },scheduledStartAt:at,scheduledEndAt:at,serviceLocationId:id
} satisfies Record<keyof NonNullable<WaitlistCandidate["servicePreview"]>[number],SchemaObject>;
const quote = obj({ quoteId: id, expiresAt: { ...at, description: "正式报价原有效期。候补办理仍受原方案和原意向修订的较早截止约束。" },
  ...previewAmounts,receivableAmount: number,
  difference: { ...number,readOnly:true,description:"服务端原应付可比差额，零差保留。缺少唯一、有效且同币同税依据时与比较号一并缺省，只列新报价；客户端不补算。" },
  comparedQuoteId: { ...id,readOnly:true,description:"差额采用的原样正式报价号。历史原键只核所存报价号与差额，不按当前价格或新规则重新选价。" }
}, ["quoteId","expiresAt","currency","payableAmount","depositAmount","receivableAmount","preAuthAmount"]);
const candidate = obj({ candidateId: id, kind: values("original","reschedule","location","substitute"),
  observedAt: at, expiresAt: at, request: ref("ClientQuoteRequest"), differences: arrayOf(text), basis: arrayOf(text),
  allocations: { ...arrayOf(obj({ lineId: id, itemGroupId: id, quantity: positive })), readOnly: true,
    description: "仅由服务端生成和保存的原行到选中型号数量。旧候选可缺省；不接受客户端据此改选方案。" },
  servicePreview: { ...arrayOf(obj(servicePreviewFields)),maxItems:50,readOnly:true,
    description:"原试算实际解析的服务安排，逐项按原顺序保留数量、UTC 时段和地点。正式选择须核对同份原报价快照；旧件缺省不从原请求或差异文案补填，客户端不得提交或覆盖。" },
  pricePreview: { ...obj(previewAmounts),readOnly:true,
    description:"该候选原试算的币种、应付、押金及预授权，各自独立；不是正式报价。旧候选可缺省，不从文案、预算或当前价格补齐，客户端不能提交金额。" }
}, ["candidateId","kind","observedAt","expiresAt","request","differences","basis"]);
const selectionExpiry = { ...at, readOnly: true,
  description: "原方案、正式报价和原意向修订的最早办理截止。到点即过期；有效期内成立的历史原订单仍可核对，旧版可缺省。" };
const chosen = { quoteOperationId: op, orderOperationId: op, quotedAt: at, selectionExpiresAt: selectionExpiry, demand, candidate, quote,
  stage: { ...values("unconsumed","expired","consumed","unknown"),
    description:"本原选择的核验状态。同源其他选择已绑定、当前修订不可办理或本次缺证时为 unknown，保留原报价但不显示另一订单或提供继续办理指向；unconsumed 也须在提交时复核。" },
  orderId: id, associationPending: { ...bool, enum: [true] } };
const chosenRequired = ["quoteOperationId","quotedAt","demand","candidate","quote","stage"];
const choice = { oneOf: [obj({ ...chosen, source: values("instant") }, [...chosenRequired,"source"]),
  obj({ ...chosen, source: values("intent"), intentId: id, revision: positive }, [...chosenRequired,"source","intentId","revision"])] };
const reductions = arrayOf(obj({ sequence: positive, appliedAt: at, items: arrayOf(obj({
  lineId: { ...id, description: "原订单行号，不能当作原需求行号。" }, quantity: positive,
  itemGroupId: id, originalQuantity: positive }, ["lineId","quantity"])) }));
const progress = obj({ observedAt: at, orderNo: text, status: text, startAt: at, endAt: at, effectiveEndAt: at,
  orderUpdatedAt: { ...at, description: "本次履约快照对应的原订单更新时间。与本人订单版本不同时请重新读取。" },
  carrierRentalStartAt: at, carrierRentalDueAt: at, cancelledAt: at, completedAt: at, cancellation: values("payment_timeout","cancelled","unknown"),
  pickups: arrayOf(obj({ batchId: id, sourceAllocationId: id, orderLineId: id, itemGroupId: id, quantity: positive, pickedUpAt: at, recordedAt: at,
    pendingReturnQuantity: { ...count, description: "原分配尚待归还的数量。缺省时待核；实收不代表恢复可租。" } },
    ["batchId","sourceAllocationId","orderLineId","quantity","pickedUpAt","recordedAt"])),
  returns: arrayOf(obj({ allocationId: id, batchId: { ...text, minLength: 1, maxLength: 191, description: "原归还批次，可含业务文本。" },
    sourceAllocationId: id, orderLineId: id, itemGroupId: id, quantity: positive, returnedAt: at },
    ["allocationId","batchId","sourceAllocationId","orderLineId","quantity","returnedAt"])),
  warehouseReceipts: arrayOf(obj({ receiptId: id, itemGroupId: id, quantity: positive, receivedAt: at,
    allocation: { ...obj({ orderLineId: id, allocationId: id }), description: "仅同一原预占和分配可核时返回。组成件或换出件按实收商品号，不套用现订单行的型号。" }
  }, ["receiptId", "itemGroupId", "quantity", "receivedAt"])),
  consumptions: arrayOf(obj({allocationId:id,orderLineId:id,itemGroupId:id,quantity:positive})),
  originalServices: ref("RentalOriginalServiceProgress"),
  reductions: { ...reductions, description: "本人原单部分取消。仅按已生效变更和收据列明，缺省时不可推断为未撤行。" },
  evidenceComplete: { ...bool, description: "只表示履约原件完整性，不表示订单已履约。旧原件缺失或超出有界读取时为 false；空数组不证明尚未取还。" } },
  ["observedAt","orderNo","status","startAt","endAt","pickups","returns","warehouseReceipts","evidenceComplete"]);
const notice = { opportunityId: id, revision: positive, observedAt: at, expiresAt: at, reason: values(...WAITLIST_NOTICE_REASONS), acceptedAt: at, deliveredAt: at, openedAt: at,
  status: values("pending","queued","accepted","delivered","failed","unknown","skipped") };
const noticeFields = ["opportunityId","revision","observedAt","expiresAt","status"];
const receipt = obj({ state: values("committed"), operationId: op, action: values("register","revise","pause","resume","cancel","delegate","revoke","open","quote","order","notify"),
  intentId: id, revision: positive, status: state, delegationId: id, quote, orderId: id, duplicate: bool, batchId: id, opportunities: count,
  expiresAt: at, reserved: intent.reserved,
  associationPending: { ...bool, enum: [true], description: "原订单已成功，候补关联待补齐。仅核原单，不可重新下单。" },
  notQueued: { ...arrayOf(obj({ intentId: id, revision: positive, opportunityId: id, reason: values(...WAITLIST_OMISSION_REASONS) })),
    readOnly: true, description: "本次确认时未入队的原预览项。独立于入队人数及其当前投递状态；旧收据缺省，不据此推断全部入队或允许重发。" },
  notices: arrayOf(obj({ ...notice, intentId: id, notificationLogId: id,
    receiptQueryable: { ...bool, description: "有原服务商回执依据，可沿原通知管理查询，不表示送达或允许重发。" } },
    [...noticeFields,"intentId"])) }, ["state","operationId","action"]);
const rejection = (action: "quote" | "order") => ({ state: values("rejected"), operationId: op, action: values(action),
  reason: values(action === "quote" ? "selection_changed" : "order_not_accepted"), retryable: { ...bool, enum: [false] } });
const control = { ...target, action: values("pause","resume","cancel") };
const nullable = (shape: SchemaObject) => ({ ...shape, nullable: true });
const inventoryLine = { lineId: id, itemGroupId: id, quantity: positive, unit: nullable(text), status: values("satisfied","blocked","unknown") };
const grouped = { source: values("instant","intent"), currency: values(...RENTAL_CURRENCY_CODES), taxRate: number, quoted: number, ordered: nullable(number) };
const origin = { orderId: id, kind: values("original","reschedule","location","substitute"), observedAt: at, selection: choice,
  associationPending: { ...chosen.associationPending, description: "原单已成立，候补关联待补齐。只能核原单。" },
  selectionUnavailable: { ...bool, enum: [true], description: "原成交可核，旧选择细节缺证；不能由当前匹配结果补造。" }, progress };
const stage = values("quoted","converted","cancelled");
const model = { itemGroupId: id, locationId: id };
const version = { ...text, pattern: "^[a-f0-9]{64}$" };
const tradeGroup = obj({ ...grouped, quotes: count, orders: count, cancelled: count, cancelledAmount: nullable(number),
  retainedOrders: count, retainedAmount: nullable(number), cashOrders: count, attributedCash: nullable(number) });
const modelImpact = obj({ ...model, intentIds: arrayOf(id), affectedIntentIds: arrayOf(id), waitingIntentIds: arrayOf(id),
  affectedQuoteIds: arrayOf(id), registered: count, converted: count, conversionRate: nullable(number), active: count, paused: count,
  expired: count, cancelled: count, waitingMissingQuantity: nullable(positive), inconclusive: count, recovered: count,
  instantSearches: count, instantShortages: count, affectedOrders: count, cancelledOrders: count, cashOrders: count,
  intentOrders: count, instantOrders: count, original: count, substitute: count, reschedule: count, location: count,
  adopted: { ...obj({ pickup: count, return: count, fulfillment: count, reschedule: count, substitute: count, split: count,
    splitUnknown: count, combined: count } satisfies Record<keyof WaitlistModelImpact["adopted"], SchemaObject>),
    description: "已转单方案的实际变化，可重叠。split 仅指同一原行部分保留并部分换型。" },
  tradeGroups: { ...arrayOf(tradeGroup), description: "该缺件池关联的整单金额，不能跨池相加。" }
} satisfies Record<keyof WaitlistModelImpact,SchemaObject>);
const modelAmounts = { currency: grouped.currency, taxBasis: values(...ASSET_REPORT_TAX_BASES), rent: nullable(number),
  maintenance: nullable(number), expense: nullable(number), contribution: nullable(number), netCash: nullable(number), afterDepreciation: nullable(number) };
const operatingAsset = obj({ ...modelAmounts, target: obj({ kind: values("asset","lot"), id }), label: text, gaps: arrayOf(text),
  ledgerMonth: { ...text, description: "本期最后一个计入经营对比的营业月" },
  restructuredAt: { ...nullable(at), description: "原批次拆并的实际时点。历史发生额计一次，期末回本由后继批次核对。" },
  payback: nullable(obj({ status: values("incomplete","not_applicable","uncovered","covered","uncovered_again"),
    firstCoveredAt: nullable({ ...text, format: "date" }), investment: nullable(number), netReturned: nullable(number), remaining: nullable(number) }))
} satisfies Record<keyof WaitlistAssetResult,SchemaObject>);
const operating = obj({ ...model, startAt: at, endAt: at, time: arrayOf(ASSET_TIME_SUMMARY_SCHEMA), gaps: arrayOf(text),
  financeFromMonth: nullable(text), financeThroughMonth: nullable(text), assets: arrayOf(operatingAsset),
  totals: arrayOf(obj({ ...modelAmounts, targets: count, incomplete: count, restructured: count, covered: count, uncovered: count,
    paybackPending: count, paybackNotApplicable: count }))
} satisfies Record<keyof WaitlistOperatingView,SchemaObject>);
const part = obj({ lineId: id, itemGroupId: id, quantity: positive });
const salePlan = obj({ observedAt: at, sameQueue: bool, originalLocationId: id, locationId: id, returnLocationId: id,
  originalReturnLocationId: id, originalFulfillmentMode: place.fulfillmentMode, fulfillmentMode: place.fulfillmentMode,
  changes: arrayOf(values("reschedule","pickup","return","fulfillment","substitute")), splitLineIds: nullable(arrayOf(id)),
  originalStartAt: at, originalEndAt: at, startAt: at, endAt: at, requested: arrayOf(part),
  selected: arrayOf(obj({ itemGroupId: id, quantity: positive })), allocations: nullable(arrayOf(part)), deposit: number
} satisfies Record<keyof WaitlistSalePlan,SchemaObject>);
export const WAITLIST_SCHEMAS: Record<string, SchemaObject> = {
  RentalOriginalServiceProgress: obj({ evidenceComplete: { ...bool, description: "仅指原报价服务。缺证不得视为未履约，后续追加的同名服务不列入。" },
    items: arrayOf(obj({ occurrenceId: text, serviceId: id, serviceLocationId: id, scheduledStartAt: at, scheduledEndAt: at,
      quotedQuantity: positive, quantity: positive, executionStatus: values(...RENTAL_SERVICE_EXECUTION_STATUSES),
      reductions: arrayOf(obj({ sequence: positive, appliedAt: at, quantity: positive })),
      executedQuantity: count, segments: arrayOf(obj({ quantity: positive, actualEndAt: at })) })) }),
  WaitlistNoticeAssessment: obj({ revision: positive, asOf: at, state: values("recorded","recheck_required","unknown"),
    reason: { ...values(...WAITLIST_NOTICE_REASONS), description: "只解释原记录。frequency_limited 在原下限到期后仍保留原因，state 转 recheck_required，不代表当前仍限频或已可发送。" },
    source: values("observation","revision","opportunity"),
    observedAt: { ...at, description: "原匹配或派发凭证的观察时点，不以查询时间代填。" },
    recordedAt: { ...at, description: "本修订的原落账时点，仅在依据来自修订时提供。" },
    recheckNotBefore: { ...at, description: "原观察或任务记录的通知再核下限。到点仍须重新核完整方案、当前同意及政策，不续期、不自动发信。" },
    opportunity: { ...obj(notice,noticeFields), description: "仅本修订、本轮次可核原机会的运输事实，queued/unknown 沿原任务核对，不能重发。" }
  } satisfies Record<keyof WaitlistNoticeAssessment,SchemaObject>, ["revision","asOf","state"]),
  WaitlistOrderSource: { oneOf: [obj({ ...origin, source: values("instant") }, ["orderId","kind","observedAt","source"]),
    obj({ ...origin, source: values("intent"), intentId: id, revision: positive }, ["orderId","kind","observedAt","source","intentId","revision"])] },
  WaitlistQuoteSelection: choice,
  WaitlistSearch: search({}), WaitlistStaffSearch: search(employee), WaitlistRegister: command({ fields }), WaitlistStaffRegister: command({ fields,...employee }),
  WaitlistRevise: command({ fields,...target }), WaitlistStaffRevise: command({ fields,...target,...employee }), WaitlistControl: command(control),
  WaitlistStaffControl: command({ ...control,...employee }), WaitlistDelegate: command({ employeeId: id, locationId: id, expiresAt: at }),
  WaitlistRevoke: command({ delegationId: id }), WaitlistOpen: command({ opportunityId: id }), WaitlistPreview: obj({ locationId: id }),
  WaitlistNotify: command({ locationId: id, batchKey: { ...text, pattern: "^[a-f0-9]{64}$" } }), WaitlistPeriod: period,
  WaitlistQuoteInput: obj({ ...base, source: search({}), candidateId: id, observedAt: at }), WaitlistOrderInput: obj({ ...base, quoteId: id, quoteOperationId: op }),
  WaitlistList: obj(list, []), WaitlistStaffList: obj({ ...list, customerId: id }, []),
  WaitlistMatch: obj({ ...observation, complete: bool, originalInventory: arrayOf(obj(inventoryLine)),
    candidates: arrayOf(candidate) },
    [...Object.keys(observation),"complete","candidates"]),
  WaitlistReceipt: receipt, WaitlistOriginal: { oneOf: [receipt, obj(rejection("quote")), obj(rejection("order")),
    obj({ state: values("unknown"), operationId: op, retryable: { ...bool, enum: [false] } })] },
  WaitlistPage: obj({ items: arrayOf(obj(summary,Object.keys(intent))), total: count, page: positive, pageSize: positive }),
  WaitlistDetail: obj({ ...summary, page: list.page, pageSize: list.pageSize, moreHistory: bool, moreOpportunities: bool,
    quoteStage: { ...values("not_quoted","unconsumed","expired","consumed"), description: "本修订可唯一确定的最新正式报价或原订单实际消费的报价。同毫秒歧义、无读权、缺原件或未成交服务行重复时报价字段整组缺省，不表示未报价，不提供继续办理指向。" },
    quoteExpiresAt: { ...at, description: "正式报价原截止，与选择的办理截止分开。" }, selectionExpiresAt: selectionExpiry,
    history: arrayOf(obj({ revision: positive, action: text, occurredAt: at, source: values("personal","delegated","system"),
      queuedAt: { ...at, description: "本次修订保存的排队时点；原件缺失时省略。" } }, ["revision","action","occurredAt","source"])),
    opportunities: arrayOf(obj(notice, noticeFields)) },
    [...Object.keys(intent),"page","pageSize","moreHistory","moreOpportunities","history","opportunities"]),
  WaitlistDelegations: arrayOf(obj({ delegationId: id, employeeId: id, locationId: id, expiresAt: at, state: values("active","revoked","expired") })),
  WaitlistBatch: obj({ locationId: id, limit: positive, displayMinutes: positive, intervalMinutes: positive, intervalHours: positive,
    retentionDays: positive, batchKey: text,
    entries: arrayOf(obj({ intentId: id, revision: positive, eligible: bool, reason: text }, ["intentId","revision","eligible"])) },
    ["locationId","limit","displayMinutes","intervalMinutes","intervalHours","batchKey","entries"]),
  WaitlistInsightQuery: obj({ ...filters, asOf: at, compare: { ...arrayOf(obj(model)), minItems: 1, maxItems: 100 },
    exportVersion: version }, ["from","before","asOf"]),
  WaitlistInsight: obj({ period, timeZone: text, models: arrayOf(modelImpact), operating: arrayOf(operating),
    substitutions: { ...arrayOf(obj({ original: obj(model), selected: obj(model), quantity: positive, cancelledQuantity: count,
      reducedQuantity: { ...nullable(count), description: "未整单撤销的换型中已部分取消数量，不能归到原型号时为空。" },
      retainedQuantity: { ...nullable(count), description: "成交时换型数量减整单撤销和部分取消，不能据此认定已交付。" },
      quoteIds: arrayOf(id), tradeGroups: arrayOf(tradeGroup) })),
      description: "按原取货地和型号、选定取货地和替代型号列转单时换型数量及其中整单撤销量。金额按关联整单去重，不能跨组合加总。" },
    unmappedSubstitutionOrders: { ...count, description: "原件缺少逐行分配的换型订单数，不计入换型数量。" },
    businessMonthStart: at, previewToken: version, canExport: bool,
    groups: arrayOf(tradeGroup), affectedGroups: { ...arrayOf(tradeGroup), description: "全部缺件池关联的整单并集，按原报价、原订单去重。" },
    demands: arrayOf(obj({ intentId: id, locationId: id, status: state, revision: positive, requestedAt: at, lastCheckedAt: nullable(at),
      missingAt: nullable(at), recoveredAt: nullable(at), expectedAt: nullable(at), lines: positive,
      inventoryAt: nullable(at), inventoryRevision: nullable(positive), inventoryComplete: nullable(bool),
      requestedLines: arrayOf(obj({ ...inventoryLine, parentLineId: id }, Object.keys(inventoryLine))),
      inventoryPools: arrayOf(obj({ itemGroupId: id, lineIds: arrayOf(id), missingQuantity: nullable(positive),
        recoveryReasons: arrayOf(text) }, ["itemGroupId","lineIds","missingQuantity"])),
      shortages: arrayOf(obj({ lineId: id, itemGroupId: id, missingQuantity: positive, reason: text,
        firstMissingAt: at, lastMissingAt: at, lastMissingQuantity: nullable(positive), recoveredAt: nullable(at) },
      ["lineId","itemGroupId","reason","firstMissingAt","lastMissingAt","lastMissingQuantity","recoveredAt"])) })),
    trades: arrayOf(obj({ ...grouped, intentId: nullable(id), quoteId: id, kind: origin.kind, plan: salePlan, orderId: nullable(id), cancelled: bool,
      reductions: { ...nullable(reductions), description: "截至时点已生效的原订单行变更。未转单或变更证据不完整时为空，不回写原成交额。" },
      gaps: arrayOf(text), assets: arrayOf(obj({ assetId: id, month: text, rent: number })),
      assetCash: nullable(arrayOf(obj({ assetId: id, collected: number, refunded: number, voided: number, net: number }))),
      attributedCash: nullable(number) })) }),
  WaitlistConversionQuery: obj({ period, source: grouped.source, intentId: id, stage, page: list.page, pageSize: list.pageSize }, ["period"]),
  WaitlistConversionPage: obj({ period, page: list.page, pageSize: list.pageSize, total: count, items: arrayOf(obj({
    orderId: id, kind: origin.kind, observedAt: at, source: grouped.source, intentId: id, revision: positive, quoteId: id, quotedAt: at, quoteExpiresAt: at, stage,
    orderCreatedAt: { ...at, description: "原订单成立时点，可早于候补关联。" },
    convertedAt: at, cancelledAt: at, cancellation: values("payment_timeout","cancelled","unknown"),
    reductions
  }, ["source","kind","observedAt","quoteId","quotedAt","quoteExpiresAt","stage","reductions"])) }),
  WaitlistStatistics: obj({ period, registered: count, converted: count, conversionRate: { ...number, nullable: true }, active: count, paused: count, cancelled: count,
    expired: count, cancelledOrders: count, opportunities: count, accepted: count, delivered: count, opened: count, quotes: count, orders: count,
    instantSearches: count, instantQuotes: count, instantOrders: count, instantCancelledOrders: count,
    shortages: arrayOf(obj({ itemGroupId: id, intents: count, missingQuantity: { ...count, nullable: true },
      observedFrom: { ...at, description: "本行合计采用的最早原样库存观察时间，非通知确认时间。" },
      observedThrough: { ...at, description: "本行合计采用的最晚原样库存观察时间，不证明期间持续缺货。" }
    }, ["itemGroupId","intents","missingQuantity"])),
    shortagesUnobservedIntents: { ...count, description: "截止时无可核原样库存观察的有效意向数，缺量未知，不能按零处理。旧版可缺省。" }
  }, ["period","registered","converted","conversionRate","active","paused","cancelled","expired","cancelledOrders",
    "opportunities","accepted","delivered","opened","quotes","orders","instantSearches","instantQuotes","instantOrders","instantCancelledOrders","shortages"])
};

function route(personal: boolean, suffix: string, name: string, summary: string, body?: string, result = "Receipt"): ContractOperation {
  const method = body ? "post" : "get", path = (personal ? "/client" : "/rental") + "/v1/waitlist/" + suffix;
  const operationId = (personal ? "clientWaitlist" : "rentalWaitlist") + name;
  const data = { responseSchema: "Waitlist" + result, ...(body ? { requestSchema: "Waitlist" + body } : {}),
    ...(result === "Detail" || result === "Delegations" ? { parameters: [
      { name: "page", in: "query" as const, schema: { ...list.page, default: 1 } },
      { name: "pageSize", in: "query" as const, schema: { ...list.pageSize, default: 20 } }] } : {}),
    ...(result === "Receipt" ? { parameters: [{ name: "Idempotency-Key", in: "header" as const, required: true, schema: op, description: "与正文 operationId 相同" }] } : {}) };
  if (personal) {
    const operation = clientOperation(method, "/api" + path, operationId, summary, data);
    if (suffix === "quote" || suffix === "order") operation.errorResponses = {
      "422": { description: "原操作已明确拒绝，按同号回读裁定后回原清单选择。", schema: obj({ ...rejection(suffix), message: text }) },
      "409": { description: "交易或原操作依据冲突，只按原号核对；未确认结果不得重投。", schema: "RentalHttpErrorResponse" }
    };
    if (suffix === "quotes/{quoteId}/selection") operation.errorResponses = {
      "409": { description: "原选择已存在但依据不完整，沿同一原报价操作号核对，不能当作未报价或换号重做。",
        schema: obj({ message: text, state: values("unknown"), operationId: op, retryable: { ...bool, enum: [false] } }) }
    };
    return operation;
  }
  const permission = waitlistPermission(method, path);
  if (!permission) throw new Error("候补业务路由未登记权限");
  return { method, path: "/api" + path, operationId, tag: "RentalCore", permissions: [permission], summary, ...data };
}
function common(personal: boolean) {
  const staff = personal ? "" : "Staff";
  return [route(personal,"intents/{intentId}","Detail","当前可见候补、修订和通知履历",undefined,"Detail"),
    route(personal,"orders/{orderId}/source","OrderSource","同时核原订单、候补与客户范围，按建单收据回查来源",undefined,"OrderSource"),
    route(personal,"operations/{operationId}","Original","只核原号，未知不重做",undefined,"Original"),
    route(personal,"list","List","在客户及地点可见范围内查询候补",staff + "List","Page"),
    route(personal,"search","Search","核对整单候选，不登记、不锁货",staff + "Search","Match"),
    route(personal,"register","Register","登记缺货需求，等价需求返回原编号",staff + "Register"),
    route(personal,"revise","Revise","按原修订更新需求或同意",staff + "Revise"),
    route(personal,"control","Control","暂停、恢复或取消候补",staff + "Control")];
}
export const WAITLIST_OPERATIONS: ContractOperation[] = [
  ...common(true), ...common(false),
  route(true,"quotes/{quoteId}/selection","QuoteSelection","只读本人原清单、已选差异和正式报价，消费未明只核原号",undefined,"QuoteSelection"),
  route(true,"delegations","Delegations","本人候补委托及当前状态",undefined,"Delegations"),
  route(true,"delegate","Delegate","本人授权指定员工及地点代办","Delegate"),
  route(true,"revoke","Revoke","本人撤销候补委托","Revoke"),
  route(true,"open","Open","本人查看原提醒并回到当前清单","Open"),
  route(true,"quote","Quote","本人确认方案后取得正式报价","QuoteInput"),
  route(true,"order","Order","本人明确提交原报价并复核原建单结果","OrderInput"),
  route(false,"preview","Preview","按队列逐项核对当前供给与联系条件","Preview","Batch"),
  route(false,"notify","Notify","确认原预览批次并登记原通知任务，不表示送达","Notify"),
  route(false,"insight","Insight","按门店和型号核对缺货影响、选定方案、整单成交与资产经营，按原版复验导出","InsightQuery","Insight"),
  route(false,"conversions","Conversions","按登记期和截止时点核对原报价、成交、整单及部分取消（后台原报价与订单读权）","ConversionQuery","ConversionPage"),
  route(false,"statistics","Statistics","登记期及截至时点的需求、缺件与实际转单","Period","Statistics")
];
