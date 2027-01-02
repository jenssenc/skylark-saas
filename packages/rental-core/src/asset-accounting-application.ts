/** 接入原幂等服务。只传回本人当次结果，核算明细每次沿原件重新授权。 */
import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import { getRequestIdentity, getRequestLocationIds } from "@rental-os/platform-server/request-identity";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { ASSET_PERIOD_ACTIONS, assetPeriodCommand, assetPeriodTarget, type AssetPeriodAction,
  type AssetPeriodReceipt, type AssetPeriodTarget } from "./asset-accounting-period";
import type { RentalHttpApplications } from "./http-applications";
import { requestFingerprint } from "./postgres-idempotency";
import { periodAuthority } from "./postgres-asset-accounting";
import { rentOperationId } from "./order-rent-confirmation";
import { assetProfileId } from "./asset-operating-profile";

const namespace = "asset_period.command";
const keyFields = z.object({ target: assetPeriodTarget, action: z.enum(ASSET_PERIOD_ACTIONS), operationId: rentOperationId }).strict();
const original = z.object({ tenantId: assetProfileId, workspaceId: assetProfileId, actorId: assetProfileId,
  receipt: z.discriminatedUnion("status", [
    keyFields.extend({ status: z.literal("committed"), revision: z.number().int().positive(), eventId: z.string().uuid() }),
    keyFields.extend({ status: z.literal("rejected"), message: z.string().min(1).max(500) })
  ]) }).strict();
type Original = z.infer<typeof original>;

export class RentalAssetAccountingApplication {
  constructor(private readonly core: RentalHttpApplications["core"], private readonly idempotent: RentalHttpApplications["idempotent"]) {}
  private context(tenantId: string, actorId: string, target: AssetPeriodTarget, action: AssetPeriodAction, operationId: string) {
    if (!keyFields.safeParse({ target,action,operationId }).success) throw new BadRequestException("经营对象、动作或操作号无效");
    const identity = structuredClone(getRequestIdentity()), locations = structuredClone(getRequestLocationIds());
    const workspaceId = identity?.workspaceId ?? "";
    const current = () => {
      const { actor } = periodAuthority(getRequestIdentity(),tenantId,workspaceId,target,action);
      if (actorId !== actor || !isDeepStrictEqual(identity,getRequestIdentity()) || !isDeepStrictEqual(locations,getRequestLocationIds()))
        throw new ForbiddenException("经营操作的身份或可见范围已变化");
    };
    current();
    const replay = async (value: unknown): Promise<Original | undefined> => {
      current();
      const result = original.safeParse(value);
      if (!result.success) return undefined;
      const { data } = result, { receipt } = data;
      if (data.tenantId !== tenantId || data.workspaceId !== workspaceId || data.actorId !== actorId || !isDeepStrictEqual(receipt.target,target)
        || receipt.action !== action || receipt.operationId !== operationId || !await this.core.verifyAssetPeriodReceipt(tenantId,receipt)) return undefined;
      current();
      return data;
    };
    return { current, replay, key: requestFingerprint([workspaceId,actorId,operationId]), workspaceId };
  }
  async read(tenantId: string, actorId: string, target: AssetPeriodTarget, action: AssetPeriodAction, operationId: string): Promise<AssetPeriodReceipt> {
    const { current,replay,key } = this.context(tenantId,actorId,target,action,operationId);
    const result = await this.idempotent.readReceipt({ tenantId,action: namespace,key,replay,orderId: null });
    current();
    return result?.receipt ?? { status: "unknown" };
  }
  async execute(tenantId: string, actorId: string, target: AssetPeriodTarget, value: unknown): Promise<AssetPeriodReceipt> {
    const parsed = assetPeriodCommand.safeParse(value);
    if (!parsed.success) throw new BadRequestException("请核对月份、凭证、操作号和确认信息");
    const input = parsed.data, { action,operationId } = input;
    const { current,replay,key,workspaceId } = this.context(tenantId,actorId,target,action,operationId);
    const source = { tenantId,workspaceId,actorId }, reference = { target,action,operationId };
    const result = await this.idempotent.execute<Original>({ tenantId,action: namespace,key,fallbackKey: key,orderId: null,
      request: { ...source,target,input }, replay, run: async tx => {
        current();
        await tx.$executeRaw(sql`SAVEPOINT rental_period_command`);
        try {
          const outcome = await this.core.commandAssetPeriod(tenantId,target,input,tx);
          current();
          await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_period_command`);
          return { ...source,receipt: { ...reference,status: "committed",...outcome } };
        } catch (error) {
          if (!(error instanceof ConflictException || error instanceof BadRequestException)) throw error;
          current();
          await tx.$executeRaw(sql`ROLLBACK TO SAVEPOINT rental_period_command`);
          await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_period_command`);
          return { ...source,receipt: { ...reference,status: "rejected",message: error.message } };
        }
      } });
    current();
    return result.receipt;
  }
}
