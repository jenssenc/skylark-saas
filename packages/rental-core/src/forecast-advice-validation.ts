/** 建议请求只接受原运行、对象和用户确认，金额及结论始终来自获权原件。 */
import { z } from "zod";
import { FORECAST_ADVICE_KINDS } from "./forecast-advice";
import { forecastId, forecastOperation } from "./forecast-validation";
const uuid=z.string().uuid(), digest=z.string().regex(/^[a-f0-9]{64}$/u);
export const adviceGenerate=z.object({operationId:forecastOperation,sourceRunId:uuid,evaluationRunId:uuid.optional(),
  kind:z.enum(FORECAST_ADVICE_KINDS),itemGroupId:forecastId,
  target:z.object({kind:z.enum(["asset","lot"]),id:forecastId}).strict().optional(),
  comparisonRunId:uuid.optional(),preventivePlanId:uuid.optional(),preventiveProjectId:forecastId.optional(),pricingPlanId:forecastId.optional(),
  partnerAgreementId:uuid.optional(),marketingPlanId:forecastId.optional(),preventiveControlTypeCode:forecastId.optional(),transportCostId:uuid.optional()
}).strict().superRefine((input,ctx)=>{
  if (input.kind==="asset_exit" && !input.target) ctx.addIssue({code:"custom",message:"退出建议须指定原资产或经营批次"});
  if (input.target && !["asset_exit","transfer","maintenance"].includes(input.kind)
    || input.comparisonRunId && input.kind!=="transfer" || (input.preventivePlanId || input.preventiveProjectId || input.preventiveControlTypeCode) && input.kind!=="maintenance"
    || (input.pricingPlanId || input.marketingPlanId) && input.kind!=="pricing" || input.partnerAgreementId && input.kind!=="replenish"
    || input.pricingPlanId && input.marketingPlanId || input.transportCostId && input.kind!=="transfer")
    ctx.addIssue({code:"custom",message:"建议类型与原对象不符"});
});
export const adviceCommand=z.object({operationId:forecastOperation,adviceId:uuid,revision:z.number().int().positive().max(2147483647),adviceHash:digest}).strict();
export const advicePrepare=adviceCommand.extend({confirmed:z.literal(true)});
export const adviceObserve=adviceCommand.extend({preparationId:uuid});
export const adviceList=z.object({locationId:forecastId,kind:z.enum(FORECAST_ADVICE_KINDS).optional(),
  before:z.object({createdAt:z.string().datetime({precision:3}),adviceId:uuid}).strict().optional()}).strict();
export const adviceHistory=z.object({adviceId:uuid,beforeRevision:z.number().int().positive().max(2147483647).optional()}).strict();
export const adviceReceipt=z.object({state:z.literal("committed"),action:z.enum(["generate","view","ignore","prepare","observe"]),
  adviceId:uuid,revision:z.number().int().positive(),adviceHash:digest,operationId:forecastOperation,
  occurredAt:z.string().datetime({precision:3}),preparationId:uuid.optional()}).strict();
