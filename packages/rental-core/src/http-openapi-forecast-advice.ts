/** 建议与原动作准备的正式投影。准备引用不含任意 URL、授权凭据或自动执行指令。 */
import { arrayOf,objectOf,ref,type SchemaObject,type ContractOperation } from "./http-openapi-contract";
import { FORECAST_ADVICE_KINDS,FORECAST_ADOPT,FORECAST_ADVISE } from "./forecast-advice";
import { FORECAST_VIEW } from "./forecast";
import { PARTNER_SCHEMAS } from "./http-openapi-partner";
import { RENTAL_MARKETING_SCHEMAS } from "./http-openapi-marketing-schemas";
const text:SchemaObject={type:"string"},at:SchemaObject={...text,format:"date-time"},uuid:SchemaObject={...text,format:"uuid"};
const id:SchemaObject={...text,pattern:"^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$"},digest:SchemaObject={...text,pattern:"^[a-f0-9]{64}$"};
const operationId:SchemaObject={...text,pattern:"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$"};
const count:SchemaObject={type:"integer",minimum:0},amount:SchemaObject={type:"number",minimum:0},yes:SchemaObject={type:"boolean",enum:[true]};
const values=(...enumValues:string[]):SchemaObject=>({...text,enum:enumValues});
const obj=(properties:Record<string,SchemaObject>,required=Object.keys(properties))=>objectOf(properties,required,false);
const nullable=(schema:SchemaObject):SchemaObject=>({...schema,nullable:true});
const target=obj({kind:values("asset","lot"),id}),kind=values(...FORECAST_ADVICE_KINDS);
const parameters={kind,itemGroupId:id,target,comparisonRunId:uuid,preventivePlanId:uuid,preventiveProjectId:id,preventiveControlTypeCode:id,
  pricingPlanId:id,partnerAgreementId:uuid,marketingPlanId:id,transportCostId:uuid};
const supplyTerms=PARTNER_SCHEMAS.PartnerCommand.oneOf?.find(row=>row.properties?.action?.enum?.includes("draft"))?.properties?.terms;
if (!supplyTerms?.properties?.fee) throw new Error("原合作草稿合同未装配");
const originalMarketing=RENTAL_MARKETING_SCHEMAS.SaveRentalMarketingPlanDraftRequest;
if (!originalMarketing?.properties || !originalMarketing.required) throw new Error("原营销草稿合同未装配");
const {operationId:_marketingOperation,changeReason:_marketingReason,...marketingFields}=originalMarketing.properties;
const marketingPrefill=obj(marketingFields,originalMarketing.required.filter(key=>!["operationId","changeReason"].includes(key)));
const version={adviceId:uuid,revision:{type:"integer",minimum:1},adviceHash:digest};
const command={...version,operationId};
const cursor=obj({createdAt:at,adviceId:uuid});
export const FORECAST_ADVICE_SCHEMAS:Record<string,SchemaObject>={
  ForecastAdviceGenerateInput:obj({...parameters,operationId,sourceRunId:uuid,evaluationRunId:uuid},["operationId","sourceRunId","kind","itemGroupId"]),
  ForecastAdviceCommand:obj(command),ForecastAdvicePrepareInput:obj({...command,confirmed:yes}),
  ForecastAdviceObserveInput:obj({...command,preparationId:uuid}),
  ForecastAdviceListQuery:obj({locationId:id,kind,before:cursor},["locationId"]),
  ForecastAdviceHistoryQuery:obj({adviceId:uuid,beforeRevision:{type:"integer",minimum:1}},["adviceId"]),
  ForecastAdviceHistoryPage:obj({rows:{...arrayOf(obj({receipt:ref("ForecastAdviceReceipt"),advice:ref("ForecastAdvice")})),maxItems:20},
    nextBeforeRevision:nullable({type:"integer",minimum:1})}),
  ForecastAdvicePreparation:obj({preparationId:uuid,preparedAt:at,expiresAt:at,sourceHash:digest,
    target:{oneOf:[obj({kind:values("asset_exit.propose"),objectId:uuid,operationId,expectedRevision:{type:"integer",enum:[0]},
      prefill:obj({target:obj({kind:values("asset","lot"),id,revision:{type:"integer",minimum:1},locationId:id}),quantity:{type:"integer",minimum:1}}),
      requiresOriginalConfirmation:yes}),obj({kind:values("preventive.arrange"),operationId,requiresOriginalConfirmation:yes,
        prefill:obj({action:values("arrange"),assetId:id,assigneeId:nullable(id),
          cycles:{...arrayOf(obj({planId:uuid,planRevision:{type:"integer",minimum:1},cycleId:digest,expectedRevision:count})),minItems:1,maxItems:1},
          control:nullable(obj({typeCode:id,revision:count,startAt:nullable(at),plannedEndAt:nullable(at),emergency:{type:"boolean"}}))})}),
      obj({kind:values("partner.draft"),objectId:uuid,operationId,requiresOriginalConfirmation:yes,
        prefill:obj({action:values("draft"),expectedRevision:{type:"integer",minimum:1},terms:supplyTerms})}),
      obj({kind:values("marketing.save_draft"),objectId:id,operationId,requiresOriginalConfirmation:yes,prefill:marketingPrefill}),
      obj({kind:values("asset_transfer.dispatch"),objectId:id,operationId,requiresOriginalConfirmation:yes,
        prefill:obj({assetId:id,fromLocationId:id,toLocationId:id,expectedRevision:{type:"integer",enum:[0]},plannedArrivalAt:at},
          ["assetId","fromLocationId","toLocationId","expectedRevision"])})]}}),
  ForecastAdviceEffect:obj({state:values("unknown","original_saved","effective","rejected","cancelled"),observedAt:at,
    objectId:nullable(id),operationId,originalRevision:nullable({type:"integer",minimum:1}),originalStatus:nullable(text),
    disposedQuantity:nullable(count),received:nullable(amount),refunded:nullable(amount),currency:nullable(text),
    causalAttribution:{type:"boolean",enum:[false]},gaps:arrayOf(text),workOrderId:id,controlId:nullable(id),acceptedSupplyQuantity:nullable(count),publishedVersion:text,
    maintenanceControl:obj({status:values("active","cancelled","released"),revision:{type:"integer",minimum:1},updatedAt:at,endedAt:nullable(at)}),
    maintenanceCapacity:{...obj({locationId:id,itemGroupId:id,startAt:at,endAt:at,
      baselineObservedAt:at,baselineQuantity:count,observedAt:at,availableQuantity:count}),
      description:"原运行与本次观察的同地点、同型号、同一完整租期可承诺量。只读原库存，两次差异不作因果归因。"},
    transfer:obj({assetId:id,fromLocationId:id,toLocationId:id,dispatchedAt:at,endedAt:nullable(at)}),
    transportCosts:obj({coverage:values("observed","partial","not_observed","unavailable"),
      records:{...arrayOf(obj({costId:uuid,revision:{type:"integer",minimum:1},currency:text,amount})),maxItems:100},
      paymentObserved:{type:"boolean",enum:[false]}})},
    ["state","observedAt","objectId","operationId","originalRevision","originalStatus","disposedQuantity","received","refunded","currency","causalAttribution","gaps"]),
  ForecastAdviceReceipt:obj({...version,state:values("committed"),action:values("generate","view","ignore","prepare","observe"),operationId,occurredAt:at,
    preparationId:uuid},[...Object.keys(version),"state","action","operationId","occurredAt"]),
  ForecastAdviceOriginal:{oneOf:[ref("ForecastAdviceReceipt"),obj({state:values("unknown"),operationId,retryable:{type:"boolean",enum:[false]}})]},
  ForecastAdvice:obj({...version,version:values("rental-forecast-advice-1"),kind,itemGroupId:id,locationId:id,createdAt:at,updatedAt:at,expiresAt:at,
    state:values("generated","viewed","prepared","effective","ignored","expired"),readiness:values("ready","needs_evidence","no_action"),reason:text,
    assumptions:arrayOf(text),expectedImpact:text,invalidation:arrayOf(text),parameters:obj(parameters,["kind","itemGroupId"]),
    evidence:obj({sourceRunId:uuid,inputSha256:digest,evaluationRunId:nullable(uuid),sourceAsOf:at,observedAt:at,
      observedBookings:nullable(count),unfulfilledIntents:nullable(count),missingQuantity:nullable(count),availableQuantity:nullable(count),
      currency:nullable(text),contribution:nullable({type:"number"}),residual:nullable(amount),
      residualBasis:values("original_depreciation_policy","unavailable"),idleQuantityMillis:nullable({...text,pattern:"^[0-9]+$"}),gaps:arrayOf(text),
      idleWindow:obj({startAt:at,endAt:at,timeZone:text,wholeBusinessDays:count,status:values("continuous","interrupted","unverified"),
        minimumRegistered:nullable(count),remainingQuantity:count,unit:text,sourceRevision:{type:"integer",minimum:1},
        ledgerMonth:nullable({...text,pattern:"^[0-9]{4}-[0-9]{2}$"}),evidenceHash:digest,serviceStartedAt:nullable(at)},
        ["startAt","endAt","timeZone","wholeBusinessDays","status","minimumRegistered","remainingQuantity","unit","sourceRevision","ledgerMonth","evidenceHash"]),
      maintenance:obj({planId:uuid,planRevision:{type:"integer",minimum:1},projectId:id,cycleId:digest,latestStartAt:at,startAt:at,plannedEndAt:at,capacityObservedAt:at}),
      supply:obj({agreementId:uuid,revision:{type:"integer",minimum:1},expectedAt:at,startAt:at,endAt:at,plannedQuantity:count,
        currency:text,fee:supplyTerms.properties.fee}),
      pricing:obj({planId:id,revision:{type:"integer",minimum:1},ruleCount:count,publishedVersion:nullable(text),historicalQuotes:count,historyObservedAt:at}),
      transfer:obj({comparisonRunId:uuid,locationId:id,sourceAsOf:at,availableQuantity:nullable(count),transportCost:nullable(amount),
        transportCurrency:nullable(text),travelMinutes:nullable({type:"number",minimum:0}),
        costBasis:obj({costId:uuid,revision:{type:"integer",minimum:1},transferId:id,recordedAt:at,
          scope:values("historical_same_route_model"),paymentObserved:{type:"boolean",enum:[false]}})},
        ["comparisonRunId","locationId","sourceAsOf","availableQuantity","transportCost","transportCurrency","travelMinutes"])},
      ["sourceRunId","inputSha256","evaluationRunId","sourceAsOf","observedAt","observedBookings","unfulfilledIntents","missingQuantity","availableQuantity","currency","contribution","residual","residualBasis","idleQuantityMillis","gaps"]),
    preparation:nullable(ref("ForecastAdvicePreparation")),effect:nullable(ref("ForecastAdviceEffect")),
    actions:arrayOf(values("view","ignore","prepare","observe"))}),
  ForecastAdvicePage:obj({rows:{...arrayOf(ref("ForecastAdvice")),maxItems:20},next:nullable(cursor)})
};
const base="/api/rental/v1/forecast/advice",tag="RentalCore";
function post(action:string,input:string,output:string,permission:string,summary:string,write=true):ContractOperation {
  return {operationId:"rentalForecastAdvice"+action[0].toUpperCase()+action.slice(1),method:"post",path:base+"/"+action,tag,summary,
    permissions:[permission],requestSchema:ref(input),responseSchema:ref(output),
    ...(write?{parameters:[{name:"Idempotency-Key",in:"header" as const,required:true,schema:operationId}]}:{})};
}
export const FORECAST_ADVICE_OPERATIONS:ContractOperation[]=[
  post("generate","ForecastAdviceGenerateInput","ForecastAdviceReceipt",FORECAST_ADVISE,"沿固定原输入生成有据建议，不执行业务"),
  post("list","ForecastAdviceListQuery","ForecastAdvicePage",FORECAST_VIEW,"有界读取当前合法范围的经营建议并重核原件",false),
  post("history","ForecastAdviceHistoryQuery","ForecastAdviceHistoryPage",FORECAST_VIEW,"按原修订读取建议、采用准备与效果观察历史",false),
  post("view","ForecastAdviceCommand","ForecastAdviceReceipt",FORECAST_VIEW,"记录本人查看建议，不认领采用或生效"),
  post("ignore","ForecastAdviceCommand","ForecastAdviceReceipt",FORECAST_ADVISE,"记录忽略尚未采用的建议，保留原历史"),
  post("prepare","ForecastAdvicePrepareInput","ForecastAdviceReceipt",FORECAST_ADOPT,"核当前原对象、权限和期限，仅准备原业务表单"),
  post("observe","ForecastAdviceObserveInput","ForecastAdviceReceipt",FORECAST_ADOPT,"只核准备中的原业务号和实物/资金事实，不重做"),
  {operationId:"rentalForecastAdviceDetail",method:"get",path:base+"/{adviceId}",tag,summary:"读取建议原依据、当前状态及最近原结果观察",
    permissions:[FORECAST_VIEW],parameters:[{name:"adviceId",in:"path",required:true,schema:uuid}],responseSchema:ref("ForecastAdvice")},
  {operationId:"rentalForecastAdviceOriginal",method:"get",path:base+"/operations/{operationId}",tag,summary:"只核本人原建议操作号，未知不重发目标动作",
    permissions:[FORECAST_VIEW],parameters:[{name:"operationId",in:"path",required:true,schema:operationId}],responseSchema:ref("ForecastAdviceOriginal")}
];
