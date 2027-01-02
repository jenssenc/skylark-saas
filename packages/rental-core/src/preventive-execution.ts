/** 按已核周期引用原管控、原工单。执行结果逐项目留证，工单与库存状态仍取原域。 */
import { z } from "zod";
import { assetProfileId as id } from "./asset-operating-profile";
import { preventiveLot, preventiveOperation, type PreventiveLotProgress, type PreventiveProject } from "./preventive-maintenance";

const revision = z.number().int().min(0).max(2147483647);
const hash = z.string().regex(/^[0-9a-f]{64}$/u);
const time = z.string().datetime({ offset: true });
const command = z.object({ operationId: preventiveOperation, confirmed: z.literal(true), reason: z.string().trim().min(1).max(500) }).strict();
const cycle = z.object({ cycleId: hash, expectedRevision: revision }).strict();
const pending = cycle.extend({ planId: z.string().uuid(), planRevision: revision.min(1) });
const inspection = z.object({ id, revision: revision.min(1) }).strict();
const result = cycle.extend({ decision: z.enum(["passed", "failed", "not_performed"]), occurredAt: time, quantity: revision.min(1).optional(),
  description: z.string().trim().min(1).max(1000), inspection: inspection.nullable(),
  evidence: z.array(z.object({ requirement: z.string().trim().min(1).max(120), attachment: id }).strict()).max(32) });
export const preventiveExecution = z.union([
  command.extend({ action: z.literal("arrange"), assetId: id, assigneeId: id.nullable(),
    cycles: z.array(pending).min(1).max(32),
    control: z.object({ typeCode: id, revision, startAt: time.nullable(), plannedEndAt: time.nullable(), emergency: z.boolean() }).strict().nullable() }),
  // 数量没有逐件编号，不把多项各自通过的数量当作同一批实际通过的实物。
  command.extend({ action: z.literal("arrange"), lot: preventiveLot, assigneeId: id.nullable(),
    cycles: z.array(pending).length(1), control: z.null() }),
  command.extend({ action: z.literal("review"), workOrderId: id, submissionHash: hash, results: z.array(result).min(1).max(32) })
]);
export type PreventiveExecution = z.infer<typeof preventiveExecution>;
export type PreventiveResult = z.infer<typeof result>;
/** 原管控创建时的安排。预计结束后仍须原工单验收和单独解除。 */
const deferral = z.object({ reason: command.shape.reason, startAt: time, plannedEndAt: time.nullable(), latestStartAt: time,
  typeCode: id, typeRevision: revision, releaseRequiresAcceptance: z.literal(true) }).strict();
export type PreventiveDeferral = z.infer<typeof deferral>;
export interface PreventiveWorkView {
  lotProgress?: PreventiveLotProgress;
  deferral?: PreventiveDeferral;
  workOrderId: string; status: string; controlId: string | null; submissionHash: string | null;
  projects: { planId: string; planRevision: number; cycleId: string; project: PreventiveProject;
    revision: number; result: PreventiveResult | null; recordedAt: string; recordedBy: string }[];
}
const receipt = z.object({ action: z.enum(["arrange", "review"]), operationId: preventiveOperation }).strict();
export const preventiveLotProgress = z.object({ lotId: z.string().uuid(), unit: preventiveLot.shape.unit,
  quantity: revision.min(1), acceptedQuantity: revision, remainingQuantity: revision }).strict()
  .refine(row => row.quantity === row.acceptedQuantity + row.remainingQuantity);
export const preventiveExecutionRecord = z.discriminatedUnion("status", [
  receipt.extend({ status: z.literal("rejected"), message: z.string().min(1) }),
  receipt.extend({ status: z.literal("committed"), workOrderId: id, controlId: id.nullable(),
    lotProgress: preventiveLotProgress.optional(), acceptedNow: revision.min(1).optional(), deferral: deferral.optional(),
    cycles: z.array(z.object({ cycleId: hash, revision: revision.min(1) }).strict()).min(1).max(32) })
]);
export type PreventiveExecutionReceipt = { status: "unknown" } | z.infer<typeof preventiveExecutionRecord>;
