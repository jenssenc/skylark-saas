/** 计划采用当前空间的正式品类、检查模板和营业时区。车辆旧参数只有显式选择原生效版本才会进入项目。 */
import { BadRequestException, ConflictException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { assetProfileId } from "./asset-operating-profile";
import { matchesRentalCategoryCode } from "./category-identity";
import { projectInspectionTemplatePolicy, readFrozenInspectionTemplates } from "./inspection-template-snapshot";
import { isValidTimeZone } from "./business-day";
import { requestFingerprint } from "./postgres-idempotency";
import type { PreventiveBasis, PreventiveOptions, PreventivePlan } from "./preventive-maintenance";
import { preventiveConditions } from "./preventive-maintenance-due";
import type { PreventiveActor, PreventiveServices } from "./preventive-maintenance-access";

type Tx = Prisma.TransactionClient;
const number = z.number().finite().nonnegative();
const defaults = z.object({ fleet: z.object({
  maintenance: z.object({ thresholdMileage: number, thresholdMonths: number, advanceKm: number, advanceDays: number }),
  cleaning: z.object({ thresholdCount: number, thresholdDays: number, advanceCount: number, advanceDays: number })
}) });
const fields = z.array(z.object({ code: assetProfileId, label: z.string().min(1), type: z.string().min(1),
  unit: z.string().optional(), usageMetric: z.boolean().optional() }));

export async function preventiveOptions(tx: Tx, actor: PreventiveActor, services: PreventiveServices, locationId: string, includeDefaults: boolean) {
  actor.site(locationId);
  const { tenantId, workspaceId } = actor;
  const { categoryVersionId, adoptionRevision, definition } = await services.foundation.categories.forWorkspace(tenantId, workspaceId, tx);
  const categoryCode = definition.code;
  const location = await tx.rentalFulfillmentLocation.findFirst({ where: { tenantId, workspaceId, id: locationId,
    status: "enabled" }, select: { id: true } });
  const settings = await tx.rentalTenantBusinessSettings.findFirst({ where: { tenantId, workspaceId },
    select: { settings: true, categoryCode: true } });
  const timeZone = z.object({ calendar: z.object({ timeZone: z.string() }) }).safeParse(settings?.settings).data?.calendar.timeZone;
  if (!location || !settings || !timeZone || !isValidTimeZone(timeZone))
    throw new ConflictException("养护地点、品类采用或营业时区尚未就绪");
  if (!matchesRentalCategoryCode(settings.categoryCode, categoryCode)) throw new ConflictException("经营设置与当前品类不一致");
  const rows = await tx.rentalInspectionTemplate.findMany({ where: { tenantId, workspaceId, enabled: true },
    select: { id: true, categoryCode: true, code: true, version: true, name: true, fields: true, stage: true },
    orderBy: { id: "asc" } });
  const hashes = new Map<string, string>();
  const templates = rows.filter(row => matchesRentalCategoryCode(row.categoryCode, categoryCode)).map(row => {
    // 与原报价使用同一套已采用品类的默认检查字段。历史读数另从当次冻结模板核验。
    const [original] = readFrozenInspectionTemplates([{ ...row, tenantId, enabled: true }], tenantId, categoryCode);
    const parsed = fields.safeParse(projectInspectionTemplatePolicy(definition, original).fields);
    if (!parsed.success || new Set(parsed.data.map(field => field.code)).size !== parsed.data.length)
      throw new ConflictException("养护原检查模板字段缺失或重复");
    hashes.set(row.id, requestFingerprint(row));
    const available = parsed.data.map(field => field.usageMetric && !definition.defaultCapabilities.includes("usage_reading")
      ? { ...field, usageMetric: false } : field);
    return { id: row.id, code: row.code, name: row.name, version: row.version, fields: available };
  });
  const options: PreventiveOptions = { categoryCode, categoryVersionId, adoptionRevision, timeZone, templates, vehicleDefaults: null };
  if (includeDefaults && categoryCode === "vehicle" && actor.canAdoptDefaults) {
    const row = await tx.systemParameterSet.findFirst({ where: { tenantId, module: "system-rules", status: "EFFECTIVE" },
      orderBy: { versionNo: "desc" }, select: { versionNo: true, content: true } });
    const config = row && defaults.safeParse(row.content).data;
    if (row && config) options.vehicleDefaults = { version: row.versionNo, fleet: config.fleet };
  }
  return { options, hashes };
}

export async function preventiveBasis(tx: Tx, actor: PreventiveActor, services: PreventiveServices,
  plan: PreventivePlan): Promise<PreventiveBasis> {
  const { tenantId, workspaceId } = actor;
  const { options, hashes } = await preventiveOptions(tx, actor, services, plan.locationId,
    plan.projects.some(row => row.schedule.source !== "custom"));
  const { categoryCode, categoryVersionId, adoptionRevision, timeZone } = options;
  const templates = new Map(options.templates.map(row => [row.id, row]));
  if (plan.assigneeId) {
    const staff = await services.foundation.coreFacts.listWorkOrderAssignees(tenantId, plan.locationId, tx);
    if (!staff.some(row => row.id === plan.assigneeId)) throw new ConflictException("养护负责人不在原工单可派范围");
  }
  const ids = [...new Set(plan.projects.flatMap(row => row.supplies.map(item => item.itemGroupId)))];
  const items = ids.length ? await tx.rentalItemGroup.findMany({ where: { tenantId, workspaceId, id: { in: ids }, status: "enabled" },
    select: { id: true, categoryCode: true, unit: true } }) : [];
  const units = new Map(items.filter(row => matchesRentalCategoryCode(row.categoryCode, categoryCode)).map(row => [row.id, row.unit]));
  const projects = plan.projects.map(project => {
    const template = templates.get(project.templateId);
    if (!template || template.version !== project.templateVersion || project.fieldCodes.some(code => !template.fields.some(row => row.code === code)))
      throw new ConflictException("请按当前启用的原检查模板和修订选择养护项目");
    if (project.supplies.some(row => units.get(row.itemGroupId) !== row.unit)) throw new ConflictException("养护材料当前型号或计量单位不符");
    const conditions = preventiveConditions(project, categoryCode, options.vehicleDefaults ?? undefined);
    for (const condition of conditions) {
      if (condition.kind === "meter" && (!project.fieldCodes.includes(condition.fieldCode)
        || !template.fields.some(row => row.code === condition.fieldCode && row.usageMetric && row.type === "number" && row.unit === condition.unit)))
        throw new BadRequestException("读数须与本项目原检查项、计量单位及累计读数能力一致");
    }
    return { id: project.id, templateCode: template.code, templateHash: hashes.get(template.id)!, conditions };
  });
  return { categoryCode, categoryVersionId, adoptionRevision, timeZone, projects };
}
