/** 只沿原空间经营设置收紧候补规则。配置缺省沿用原边界，缺记录或损坏都不能当作缺省。 */
import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { getRequestIdentity, getRequestLocationIds } from "@rental-os/platform-server/request-identity";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { z } from "zod";
import type { RentalWaitlistPolicy } from "./contracts";
import { WAITLIST_NOTIFY } from "./waitlist";
import { canManageWorkspaceWideNotifications } from "./workbench";
import type { WaitScope, WaitTx } from "./waitlist-authority";

const defaults: RentalWaitlistPolicy = Object.freeze({ limit: 8, displayMinutes: 15, intervalMinutes: 5, intervalHours: 24 });
const schema = z.object({
  limit: z.number().int().min(1).max(defaults.limit),
  displayMinutes: z.number().int().min(1).max(defaults.displayMinutes),
  intervalMinutes: z.number().int().min(defaults.intervalMinutes).max(1440),
  intervalHours: z.number().int().min(defaults.intervalHours).max(8760),
  retentionDays: z.number().int().min(1).max(3650).optional()
}).strict() satisfies z.ZodType<RentalWaitlistPolicy>;

export function storedWaitPolicy(value: unknown): RentalWaitlistPolicy {
  if (value === undefined) return defaults;
  const policy = schema.safeParse(value);
  if (!policy.success) throw new ConflictException("候补经营设置无效，请由原管理员核对");
  return policy.data;
}

/** 旧表单不含候补字段，不能通过保存别的设置把商户已有的低频策略重置。 */
export function mergeWaitPolicy(previous: unknown, input: RentalWaitlistPolicy | undefined) {
  if (input === undefined) return { policy: previous === undefined ? undefined : storedWaitPolicy(previous), changed: false };
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new BadRequestException("候补批次、通知频率或保留天数超出允许范围");
  return { policy: parsed.data, changed: requestFingerprint(previous) !== requestFingerprint(parsed.data) };
}

/** 仅恢复到货短信开关也会重新允许派发，不能略过与调整候补策略相同的管理权校验。 */
export function assertWaitPolicyManager(scope: WaitScope) {
  const current = getRequestIdentity();
  if (current?.tenantId !== scope.tenantId || current.workspaceId !== scope.workspaceId || !current.userId
    || current.audience !== "operator" || current.isSaasAdmin || current.locationScope?.mode !== "all"
    || !canManageWorkspaceWideNotifications(current.dataScope, getRequestLocationIds())
    || ![WAITLIST_NOTIFY, "system:integration:manage"].every(code => current.permissions?.includes(code) || current.permissions?.includes("*")))
    throw new ForbiddenException("修改候补通知策略需要当前空间通知及候补管理权限");
}

export async function readWaitPolicy(tx: Pick<WaitTx, "$queryRaw">, scope: WaitScope): Promise<RentalWaitlistPolicy> {
  const [row] = await tx.$queryRaw<Array<{ present: boolean; policy: unknown }>>(sql`
    SELECT settings ? 'waitlist' AS present,settings->'waitlist' AS policy FROM rental_tenant_business_settings
    WHERE "tenantId"=${scope.tenantId} AND "workspaceId"=${scope.workspaceId} FOR SHARE`);
  if (!row) throw new ConflictException("缺少原经营设置");
  return storedWaitPolicy(row.present ? row.policy : undefined);
}
