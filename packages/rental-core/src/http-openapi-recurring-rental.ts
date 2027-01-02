/** 周期协议的正式请求与结果。资金来源只在当前财务可见范围投影。 */
import { arrayOf,objectOf,clientOperation,ref,type SchemaObject,type ContractOperation } from "./http-openapi-contract";
import { ASSET_PROFILE_ID_PATTERN,ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import { cyclePermission } from "./http-recurring-rental-policy";
import { RENTAL_PRICING_UNIT_CODES } from "./contracts";
const text={type:"string"}, id={...text,pattern:ASSET_PROFILE_ID_PATTERN}, operationId={...text,pattern:ASSET_PROFILE_OPERATION_PATTERN};
const proposalId={...text,pattern:"^cycle-reschedule:[a-f0-9]{64}$"};
const at={...text,format:"date-time"}, planHash={...text,pattern:"^[a-f0-9]{64}$"}, bool={type:"boolean"};
const positive={type:"integer",minimum:1}, count={type:"integer",minimum:0}, amount={type:"number",minimum:0,multipleOf:0.01};
const lead={...count,maximum:366}, sequence={...positive,maximum:366}, kind=values("payment","refund","corporate_allocation");
const status=values("draft","withdrawn","active"), version={agreementId:id,revision:{...positive,maximum:2147483647},planHash};
function values(...items:string[]):SchemaObject {return {...text,enum:items};}
function obj(fields:Record<string,SchemaObject>,required=Object.keys(fields)) {return objectOf(fields,required,false);}
const terms=obj({quoteId:id,pricing:values("installments","per_cycle"),cadence:{oneOf:[obj({unit:values("fixed_days"),days:sequence}),
  obj({unit:values("calendar_month","calendar_quarter","monthly_anniversary","yearly_anniversary")})]},
  proration:values("actual_days","whole_period"),issueLeadDays:lead,dueLeadDays:lead,
  liability:{...text,minLength:1,maxLength:2000},termination:{...text,minLength:1,maxLength:2000},renewal:values("manual")});
const period=obj({sequence,startAt:at,endAt:at,periodStartAt:at,periodEndAt:at,days:positive,periodDays:positive,
  issueAt:at,dueAt:at,amount,roundingCent:{...count,maximum:1}});
const unitValue={type:"number",minimum:0};
const rate=obj({quoteLine:positive,unit:values(...RENTAL_PRICING_UNIT_CODES),baseAmount:unitValue,minimumUnits:unitValue,
  gross:amount,hourGranularityMinutes:positive},["quoteLine","unit","baseAmount","minimumUnits","gross"]);
const pricingBasis=obj({version:values("quote-rent-1"),pricingPlanVersion:text,rates:arrayOf(rate),
  groups:arrayOf(obj({quoteLines:arrayOf(positive),gross:amount,marketing:amount,membership:amount,coupon:amount,net:amount})),
  service:amount,fulfillment:amount,nonRentDiscount:amount,nonRentPayable:amount});
const planFields={terms,planHash,startAt:at,endAt:at,timeZone:text,locationId:id,quoteNo:text,expiresAt:at,currency:text,taxRate:{type:"number"},
  lines:arrayOf(obj({quoteLine:count,itemGroupId:id,quantity:positive})),gross:amount,marketing:amount,coupon:amount,membership:amount,rent:amount,
  payable:amount,deposit:amount,preauthorization:amount,periods:arrayOf(period)};
const plan=obj({...planFields,pricingBasis,enterprisePayer:obj({name:text,noticeVersion:text})},Object.keys(planFields));
const head={...version,status,createdAt:at,quoteId:id,locationId:id,startAt:at,endAt:at,currency:text,rent:amount};
const allocation=obj({allocationId:id,sourceId:id,kind,allocatedAt:at,amount,reversedAt:at},["allocationId","sourceId","kind","allocatedAt","amount"]);
const optionalAmount={...amount,nullable:true};
const funds={collected:amount,refunded:amount,due:amount,depositHeld:amount,preauthorizationHeld:amount,
  pending:bool,unallocated:amount,unallocatedRefund:amount};
const security=obj({depositRequired:amount,depositDue:amount,preauthorizationRequired:amount,captured:amount,
  depositRefunded:amount,preauthorizationReleased:amount,pendingExtensionDeposit:amount,pendingExtensionPreauthorization:amount},
  ["depositRequired","depositDue","preauthorizationRequired","captured","pendingExtensionDeposit","pendingExtensionPreauthorization"]);
const collection=values("unknown","unpaid","partial","settled","excess");
const review=values("original_changed","original_cancelled","funding_pending","allocation_pending");
const billFields={billId:id,sequence,issuedAt:at,dueAt:at,amount,collected:optionalAmount,
  refunded:optionalAmount,unpaid:optionalAmount,overdue:{...bool,nullable:true},collection};
const termination=values("cut_short","stopped");
const bill=obj({...billFields,termination,allocations:arrayOf(allocation),issuedRevision:version.revision,issuedAmount:amount,corporateApplied:amount,excess:amount,contactReminderId:planHash},[...Object.keys(billFields),"allocations"]);
const correction={changeId:id,appliedAt:at,originalRent:amount,revisedRent:amount,
  periods:arrayOf(obj({sequence,originalAmount:amount,amount,delta:{type:"number",multipleOf:0.01}}))};
const contactFields={billId:id,reminderId:planHash,channel:values("phone","in_person"),outcome:values("reached","unanswered","disputed")};
const contact=obj({...contactFields,revision:positive,sequence,recordedAt:at,unpaidAtContact:amount});
const reminder=obj({reminderId:planHash,kind:values("issue","bill_issued","payment_due","overdue","funding_review",
  "security_review","renewal_review","renewal_pending"),sequence,billId:id,eventAt:at},["reminderId","kind"]);
const closeout=obj({payable:amount,outstanding:optionalAmount,excess:optionalAmount,feeReviewPending:{...bool,nullable:true},
  cancelledAt:at,completedAt:at,returnRecordedAt:at,cancellation:obj({fee:amount,unperformedReduction:amount}),
  earlyReturn:{...obj({status:values("no_adjustment","pending","approved","rejected","direct"),
    suggestedAmount:optionalAmount,maximumAmount:amount,reduction:amount,recordedAt:at},["status"]),nullable:true,
    description:"整单提前归还的原费用核减；不是退款凭证。缺依据时待核。"},
  returnRent:obj({status:values("no_reduction","awaiting_review","correction_pending","corrected","unverified"),
    stoppedPeriods:arrayOf(sequence),cutShortPeriod:sequence,correctionRevision:positive},["status","stoppedPeriods"]),
  checks:obj({unbilledPeriods:{...arrayOf(sequence),nullable:true},returnsPending:{...bool,nullable:true},
    originalServicesPending:{...bool,nullable:true},usage:values("recorded","incomplete","not_applicable"),securityPending:{...bool,nullable:true}}),
  serviceReviews:{...arrayOf(obj({occurrenceId:text,status:values("pending","approved","rejected"),reduction:amount,reviewedAt:at},
    ["occurrenceId","status"])),nullable:true,description:"原报价服务的费用裁定。核减不表示资金已退，缺原件时待核。"}},
  ["payable","outstanding","excess","feeReviewPending"]);
const settlement=obj({closeout,billedUnpaid:optionalAmount,billedExcess:optionalAmount,dueNow:optionalAmount,overdue:optionalAmount,pendingRenewal:amount,
  basis:values("order_balance","different_balance","none_due","review"),
  transactions:arrayOf(obj({kind,occurredAt:at,amount,reversedAt:at,applied:arrayOf(obj({sequence,amount,allocatedAt:at}))},
    ["kind","occurredAt","amount","applied"]))},["billedUnpaid","dueNow","overdue","pendingRenewal","basis","transactions"]);
const cursor=obj({dueAt:at,billId:id});
const billQuery={dueFrom:at,dueBefore:at,agreementId:id,locationId:id,collection,overdue:bool,after:cursor};
const billItem={...version,...billFields,orderId:id,locationId:id,currency:text,startAt:at,endAt:at};
const enterpriseBill={...billFields,orderId:id,currency:text,startAt:at,endAt:at};
const delta={type:"number",multipleOf:0.01};
const change={changeId:id,sequence:positive,appliedAt:at,type:values("partial_line_cancel","service_cancel","post_pickup_exchange")};
const reading={orderLineId:id,itemGroupId:id,fieldCode:text,unit:text,startAt:at,endAt:at,
  baseline:unitValue,current:unitValue,delta:unitValue,corrected:bool};
const progress=obj({effectiveStartAt:at,effectiveEndAt:at,orderRenewalPending:bool,pickupResumedAt:arrayOf(at),changesComplete:bool,originalServices:ref("RentalOriginalServiceProgress"),
  usage:obj({state:values("recorded","incomplete","not_applicable"),
    readingsComplete:{...bool,description:"原取还读数与修正证据是否齐全。已核读数仍可能尚未归入某一期。"},
    intervals:arrayOf(obj({...reading,sequence,unassignedReason:values("before_term","after_term","term_boundary","cross_period","unverified")},
      Object.keys(reading)))},["state","intervals"]),
  changes:arrayOf(obj({...change,amounts:obj({additional:amount,refund:amount,depositDelta:delta,preauthorizationDelta:delta}),
    exchangeAdjustment:{oneOf:[obj({status:values("awaiting_review","not_posted","unresolved")}),
      obj({status:values("posted"),rentalDelta:delta,serviceDelta:delta,totalDelta:delta,recordedAt:at})]},
    exchange:obj({orderLineId:id,returnedItemGroupId:id,replacementItemGroupId:id,quantity:positive,receivedAt:at})},Object.keys(change))),
  periods:arrayOf(obj({sequence,startAt:at,endAt:at,phase:values("future","current","elapsed"),
    extensionId:id,plannedAmount:amount,scheduledAmount:amount,
    issue:values("issued","scheduled","due","review"),termination,billId:id},["sequence","startAt","endAt","phase","issue"])),
  possession:arrayOf(obj({orderLineId:id,itemGroupId:id,quantity:positive,from:at,until:at,receivedAt:at,
    outcome:values("in_use","exchanged","partial_return","return_recorded"),firstPeriod:sequence,lastPeriod:sequence},
    ["orderLineId","itemGroupId","quantity","from","outcome"])),
  handovers:obj({evidenceComplete:bool,pickups:arrayOf(obj({orderLineId:id,itemGroupId:id,quantity:positive,pickedUpAt:at,
    pendingReturnQuantity:{...count,description:"按本次领取及其实际分批实收核定，缺省时待核。"}},["orderLineId","quantity","pickedUpAt"])),
    returns:arrayOf(obj({orderLineId:id,itemGroupId:id,quantity:positive,returnedAt:at},["orderLineId","quantity","returnedAt"])),
    consumptions:arrayOf(obj({orderLineId:id,itemGroupId:id,quantity:positive})),
    warehouseReceipts:arrayOf(obj({itemGroupId:id,quantity:positive,receivedAt:at}))},["evidenceComplete","pickups","returns","warehouseReceipts"])},
    ["effectiveEndAt","changesComplete","changes","periods","handovers"]);
const renewalQuery={...version,newEndAt:at};
const renewalPreview={...renewalQuery,orderId:id,originalEndAt:at,currency:text,previewHash:planHash,rentalAmount:amount,
  payableAmount:amount,depositDelta:amount,preAuthDelta:amount,paymentRequired:bool,periods:arrayOf(period)};
const renewal=obj({...renewalPreview,extensionId:id,confirmedAt:at,effectiveAt:at,supersededAt:at,status:values("pending_payment","effective","cancelled","expired")},
  [...Object.keys(renewalPreview),"extensionId","confirmedAt","status"]);
const rescheduleQuery={...version,quoteId:id};
const reschedulePreview={...rescheduleQuery,orderId:id,sourceHash:planHash,expectedUpdatedAt:at,originalStartAt:at,originalEndAt:at,
  startAt:at,endAt:at,expiresAt:at,currency:text,payableAmount:amount,differenceAmount:delta,
  additionalAmount:{...amount,description:"本次改期增加的租金。实际待收沿原单核定。"},
  refundReviewAmount:{...amount,description:"本次改期核减的租金。退款另核原单余额和实际收款。"},
  periods:arrayOf(period),inventory:values("recheck_on_confirm")};
const issuedAdjustments=arrayOf(obj({billId:id,sequence,issuedRevision:version.revision,
  before:{...period,nullable:true},after:{...period,nullable:true},differenceAmount:delta}));
const previewSchema=obj({...reschedulePreview,issuedAdjustments},Object.keys(reschedulePreview));
const reschedule=obj({...reschedulePreview,issuedAdjustments,changeId:id,proposalId,appliedAt:at,appliedRevision:version.revision},
  [...Object.keys(reschedulePreview),"changeId","proposalId","appliedAt","appliedRevision"]);
const receipt=obj({...version,operationId,state:values("committed"),action:values("draft","withdraw","confirm","issue","allocate","renew","contact","correct","reschedule_prepare","reschedule",
  "termination_notice","termination_withdraw","termination_record"),changeId:id,proposalId,noticeRevision:{...positive,minimum:3},
  quoteId:id,sourceHash:planHash,extensionId:id,extensionState:values("pending_payment","effective"),
  occurredAt:at,orderId:id,sequence,billId:id,allocationId:id},[...Object.keys(version),"operationId","state","action","occurredAt"]);
const command={...version,operationId}, yes={...bool,enum:[true]};
const refused={...command,state:values("rejected"),occurredAt:at,observedRevision:version.revision,retryable:{...bool,enum:[false]}};
const noticeRevision={...positive,minimum:3};
const terminationNotice=obj({revision:noticeRevision,notifiedAt:at,requestedReturnAt:at,reason:text,
  withdrawn:obj({revision:noticeRevision,recordedAt:at,reason:text}),
  recorded:obj({revision:noticeRevision,recordedAt:at,returnRecordedAt:at,sourceHash:planHash})},
  ["revision","notifiedAt","requestedReturnAt","reason"]);
const enterpriseDebt:SchemaObject={oneOf:[
  obj({status:values("not_applicable"),settlement:values("per_order")},["status"]),
  obj({status:values("unverified"),settlement:values("credit")},["status"]),
  obj({status:values("verified"),settlement:values("credit"),receivable:amount,reserved:amount,
    settlementRecorded:bool,basisVersion:planHash})]};
const terminationReviewFields={...version,orderId:id,currency:text,observedAt:at,sourceHash:planHash,basisVersion:planHash,
  terms:text,mode:values("return"),buyout:values("not_configured"),orderStatus:text,scheduledEndAt:at,
  notice:terminationNotice,noticeTiming:{...values("before_return","after_return"),nullable:true},
  returnRecordedAt:{...at,nullable:true},remainingQuantity:{...count,nullable:true},
  handovers:progress.properties!.handovers,usage:progress.properties!.usage,
  periods:arrayOf(obj({sequence,startAt:at,endAt:at,phase:values("future","current","elapsed"),termination,billId:id},
    ["sequence","startAt","endAt","phase"])),
  financial:obj({settlement,charges:arrayOf(obj({code:text,type:text,amount:delta,recordedAt:at},["code","type","amount"])),
    enterpriseReceivable:bool,enterpriseDebt,contractCharge:values("manual_review")},["settlement","charges","contractCharge"]),canRecord:bool};
export const CYCLE_SCHEMAS: Record<string,SchemaObject> = {
  CycleTerms:terms,CyclePlan:plan,CycleReceipt:receipt,CycleOriginal:{oneOf:[receipt,
    obj({...refused,action:values("confirm"),reason:values("supply_not_approved","qualification_not_approved")}),
    obj({...refused,action:values("contact"),reason:values("revision_changed","bill_settled","already_contacted"),billId:id}),
    obj({...refused,action:values("reschedule_prepare"),reason:values("revision_changed","recheck_failed"),orderId:id,quoteId:id,sourceHash:planHash}),
    obj({...refused,action:values("reschedule"),reason:values("revision_changed","recheck_failed"),orderId:id,proposalId,sourceHash:planHash}),
    obj({...refused,action:values("termination_notice"),reason:values("revision_changed","recheck_failed"),orderId:id}),
    obj({...refused,action:values("termination_withdraw"),reason:values("revision_changed","recheck_failed"),orderId:id,noticeRevision}),
    obj({...refused,action:values("termination_record"),reason:values("revision_changed","recheck_failed"),orderId:id,noticeRevision,sourceHash:planHash}),
    obj({state:values("unknown"),operationId,retryable:{...bool,enum:[false]}})]},
  CycleList:obj({page:{...positive,maximum:100000},pageSize:{...positive,maximum:100},locationId:id,status},[]),
  CycleBills:obj(billQuery,[]),CycleStaffBills:obj({...billQuery,customerId:id},[]),
  CycleEnterpriseBills:obj({corporateCustomerId:id,orderId:id,dueFrom:at,dueBefore:at,collection,overdue:bool,after:cursor},["corporateCustomerId"]),
  CycleEnterpriseBillPage:obj({corporateCustomerId:id,workspaceId:id,permissionRevision:text,observedAt:at,
    items:arrayOf(obj({...enterpriseBill,termination,corporateApplied:amount,issuedAmount:amount,excess:amount,review},Object.keys(enterpriseBill))),next:cursor},
    ["corporateCustomerId","workspaceId","permissionRevision","observedAt","items"]),
  CycleBillPage:obj({observedAt:at,items:arrayOf(obj({...billItem,termination,issuedRevision:version.revision,issuedAmount:amount,corporateApplied:amount,excess:amount,review,contactReminderId:planHash},Object.keys(billItem))),next:cursor},["observedAt","items"]),
  CyclePage:obj({items:arrayOf(obj({...head,orderId:id},Object.keys(head))),total:count,page:positive,pageSize:positive}),
  CycleDetail:obj({...head,orderId:id,confirmedAt:at,plan,observedAt:at,orderStatus:text,bills:arrayOf(bill),nextIssue:sequence,renewals:arrayOf(renewal),
    termination:obj({notices:arrayOf(terminationNotice)}),
    reschedules:arrayOf(reschedule),rescheduleProposal:obj({proposalId,preparedRevision:version.revision,preparedAt:at,reason:text,preview:previewSchema}),
    review,progress,settlement,contacts:arrayOf(contact),reminders:arrayOf(reminder),
    correction:obj({...correction,revision:version.revision,recordedAt:at}),
    corrections:{...arrayOf(obj({...correction,revision:version.revision,recordedAt:at})),maxItems:51},
    pendingCorrection:obj({...correction,sourceHash:planHash}),
    funding:obj({...funds,security,corporatePaid:amount,unallocatedCorporate:amount,
      excess:{...optionalAmount,description:"当前原单超收，已计入未生效续约占款。与各期超收不能相加，退款另核。"}},Object.keys(funds)),
    sources:arrayOf(obj({sourceId:id,sourceHash:planHash,kind,occurredAt:at,amount,remaining:amount,
      reversedAt:at,paymentSourceId:id},["sourceId","sourceHash","kind","occurredAt","amount","remaining"]))},
    [...Object.keys(head),"plan","observedAt","bills"]),
  CycleDraft:obj({operationId,terms,planHash}),CycleWithdraw:obj({...command,reason:{...text,minLength:1,maxLength:500}}),
  CycleConfirm:obj({...command,acceptTerms:yes,acceptWholePeriod:yes,acceptEnterprisePayer:yes},[...Object.keys(command),"acceptTerms"]),
  CycleRenewalQuery:obj(renewalQuery),CycleRenewalPreview:obj(renewalPreview),
  CycleRescheduleQuery:obj(rescheduleQuery),CycleReschedulePreview:previewSchema,
  CycleTerminationQuery:obj(version),
  CycleTerminationNotice:obj({...command,requestedReturnAt:at,reason:{...text,minLength:1,maxLength:500},acceptTerms:yes}),
  CycleTerminationWithdraw:obj({...command,noticeRevision,reason:{...text,minLength:1,maxLength:500}}),
  CycleTerminationRecord:obj({...command,noticeRevision,sourceHash:planHash,confirmContractReview:yes,acknowledgeOutstanding:yes}),
  CycleTerminationReview:obj(terminationReviewFields,Object.keys(terminationReviewFields).filter(key=>
    !["notice","usage","financial"].includes(key))),
  CycleReschedulePrepare:obj({...rescheduleQuery,operationId,sourceHash:planHash,reason:{...text,minLength:1,maxLength:500},operatorConfirmed:yes}),
  CycleReschedule:obj({...command,proposalId,sourceHash:planHash,acceptTerms:yes,acceptWholePeriod:yes,acceptEnterprisePayer:yes},
    [...Object.keys(command),"proposalId","sourceHash","acceptTerms"]),
  CycleRenew:obj({...renewalQuery,operationId,previewHash:planHash,acceptTerms:yes,acceptWholePeriod:yes},
    [...Object.keys(renewalQuery),"operationId","previewHash","acceptTerms"]),
  CycleContact:obj({...command,...contactFields}),
  CycleCorrect:obj({...command,changeId:id,sourceHash:planHash,confirmed:yes}),
  CycleIssue:obj({...command,sequence}),CycleAllocate:obj({...command,billId:id,sourceId:id,sourceHash:planHash,
    amount:{...amount,exclusiveMinimum:true,maximum:9999999999.99}})
};
function endpoint(personal:boolean,suffix:string,name:string,summary:string,body?:string,result="Receipt"):ContractOperation {
  const path=(personal?"/client":"/rental")+"/v1/cycles/"+suffix, method=body?"post":"get";
  const operationId=(personal?"clientCycle":"rentalCycle")+name;
  const data={responseSchema:"Cycle"+result,...(body?{requestSchema:"Cycle"+body}:{}),
    ...(result==="Receipt"?{parameters:[{name:"Idempotency-Key",in:"header" as const,required:true,schema:operationIdSchema,description:"与正文 operationId 相同"}]}:{})};
  if (personal) return clientOperation(method,"/api"+path,operationId,summary,data);
  const permission=cyclePermission(method,path);
  if (!permission) throw new Error("周期路由未登记权限");
  return {path:"/api"+path,method,operationId,tag:"RentalCore",summary,permissions:[permission],...data};
}
const operationIdSchema=operationId;
const common=(personal:boolean)=>[
  endpoint(personal,"agreements/{agreementId}","Detail","核对可见协议、当期账单和原单金额",undefined,"Detail"),
  endpoint(personal,"operations/{operationId}","Original","只核原号，不重新签约或入账",undefined,"Original"),
  endpoint(personal,"bills","Bills","按应付区间和原账收款状态查账单，有 next 时可继续核对",personal?"Bills":"StaffBills","BillPage"),
  endpoint(personal,"list","List","查询当前受权周期协议","List","Page")];
export const CYCLE_OPERATIONS: ContractOperation[] = [
  ...common(true),...common(false),endpoint(true,"confirm","Confirm","本人确认协议并沿原报价建单","Confirm"),
  endpoint(true,"enterprise/bills","EnterpriseBills","按当前企业订单及财务读权核对本空间企业付款账期，逐单审计","EnterpriseBills","EnterpriseBillPage"),
  endpoint(true,"renewal","Renewal","本人复核原单下一段有限租期及应补金额，不占货","RenewalQuery","RenewalPreview"),
  endpoint(true,"renew","Renew","按已确认试算提交原续租申请，待补款不延长租期","Renew"),
  endpoint(true,"reschedule","Reschedule","本人确认经办原报价方案，同事务核库存并改期，不派发补退款","Reschedule"),
  endpoint(true,"termination-notice","TerminationNotice","本人提交普通提前终止通知，实际交回与收退款沿原单办理","TerminationNotice"),
  endpoint(true,"termination-withdraw","TerminationWithdraw","本人撤回未登记交回复核的通知，保留原通知及实物历史","TerminationWithdraw"),
  endpoint(false,"termination-review","TerminationReview","复核原合同、实际交回及财务待办，只读当前受权原件","TerminationQuery","TerminationReview"),
  endpoint(false,"termination-record","TerminationRecord","登记已证实的提前交回与合同复核，原待收待退逐项保留","TerminationRecord"),
  endpoint(false,"reschedule-preview","ReschedulePreview","按未使用原报价核原单可改排期，确认时重新核库存","RescheduleQuery","ReschedulePreview"),
  endpoint(false,"reschedule-prepare","ReschedulePrepare","经办确认改期方案，保留原号并等待原客户本人确认","ReschedulePrepare"),
  endpoint(false,"preview","Preview","按原报价试算，不占货或产生应收","Terms","Plan"),
  endpoint(false,"draft","Draft","按试算版本拟定协议","Draft"),endpoint(false,"withdraw","Withdraw","撤回未确认协议","Withdraw"),
  endpoint(false,"issue","Issue","按原单租金确认到期账单，不另记应收","Issue"),
  endpoint(false,"correct","Correct","核销及出账岗位按已确认的原单变更追加分期更正，不重记退款","Correct"),
  endpoint(false,"contact","Contact","登记已逾期账单的人工沟通，不发送消息或扣款","Contact"),
  endpoint(false,"allocate","Allocate","核销已确认的原单收退款流水，不发起扣款","Allocate")
];
