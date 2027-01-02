/** 固定半开区间及单空间读量。客户端只能选择范围，不能提交预测事实或金额。 */
import { BadRequestException } from "@nestjs/common";
import { z } from "zod";
import { FORECAST_SOURCE_LIMITS } from "./forecast";
export const forecastId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/u);
export const forecastOperation = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u);
const instant = z.string().datetime({ precision: 3 });
export const forecastQuery = z.object({ from: instant, before: instant, asOf: instant.optional(), locationId: forecastId,
  itemGroupIds: z.array(forecastId).min(1).max(FORECAST_SOURCE_LIMITS.itemGroups)
    .refine(ids => new Set(ids).size === ids.length, "商品型号不可重复"),
  include: z.array(z.enum(["waitlist", "costs"])).max(2).refine(ids => new Set(ids).size === ids.length).optional(),
  capacity: z.object({ startAt: instant, endAt: instant }).strict().optional()
}).strict().superRefine((q, ctx) => {
  if (!(q.from < q.before) || Date.parse(q.before) - Date.parse(q.from) > FORECAST_SOURCE_LIMITS.days * 86400000)
    ctx.addIssue({ code: "custom", message: "来源区间须大于零且不超过366天" });
  if (q.asOf && q.before > q.asOf) ctx.addIssue({ code: "custom", message: "历史区间不能晚于观察截止" });
  if (q.capacity && (!(q.capacity.startAt < q.capacity.endAt)
    || Date.parse(q.capacity.endAt) - Date.parse(q.capacity.startAt) > FORECAST_SOURCE_LIMITS.days * 86400000))
    ctx.addIssue({ code: "custom", message: "容量观察区间无效" });
});
export const forecastCapture = z.object({ operationId: forecastOperation, input: forecastQuery }).strict();
export const forecastEvaluate = z.object({ operationId: forecastOperation, sourceRunId: z.string().uuid(),
  horizonDays: z.number().int().min(1).max(7) }).strict();
export const forecastList = z.object({ locationId: forecastId,
  before: z.object({ createdAt: instant, runId: z.string().uuid() }).strict().optional() }).strict();
export function readForecastInput<S extends z.ZodTypeAny>(schema: S, value: unknown): z.output<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestException(parsed.error.issues[0]?.message ?? "预测参数无效");
  return parsed.data;
}
