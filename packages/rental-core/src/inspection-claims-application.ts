/** 普通争议沿原经营事务和本人收据。案件只串联检查，不能代替原审核、通知或收退款。 */
import { isDeepStrictEqual } from "node:util";
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { isPrismaKnownRequestError } from "@rental-os/platform-server/prisma-runtime";
import { z } from "zod";
import type { RentalApplication } from "./application";
import { getRentalHumanRequestIdentity } from "./server-fact-context";
import { assertRentalBusinessOrderAccessAfterLock, hasRentalBusinessTenantFence, lockRentalBusinessTenant } from "./postgres-business-fence";
import { RENTAL_INDUSTRY_FEATURES, type RentalIndustryEntitlement } from "./industry-entitlements";
import { assetProfileId } from "./asset-operating-profile";
import { CLAIM_ACTIONS, CLAIM_MANAGE, CLAIM_VIEW, claimOperationId, inspectionClaimInput, type InspectionClaimReceipt } from "./inspection-claims";
import { requestFingerprint } from "./postgres-idempotency";
import { appendClaimEvent, claimDenial, claimRequest, inspectionClaimBook, type ClaimScope } from "./postgres-inspection-claims";
import { InsuranceClaimApplication, type InsuranceClaimSourceReads } from "./insurance-claim-application";
import { InspectionClaimFundLinksApplication } from "./inspection-claim-fund-links-application";
import type { RentalInsuranceProvider } from "./rental-insurance-ports";

type Tx = Prisma.TransactionClient;
type Services = Pick<RentalApplication, "database" | "foundation"> & { entitlement: RentalIndustryEntitlement<Tx> };
type Book = Awaited<ReturnType<typeof inspectionClaimBook>>;
const action = "rental.inspection.claim";
const fields = { caseId: assetProfileId, orderId: assetProfileId, operationId: claimOperationId, action: z.enum(CLAIM_ACTIONS) };
const stored = z.discriminatedUnion("status", [
  z.object({ ...fields, status: z.literal("committed"), revision: z.number().int().positive(), recordedAt: z.string().datetime() }).strict(),
  z.object({ ...fields, status: z.literal("rejected"), expectedRevision: z.number().int().nonnegative(), message: z.string().min(1) }).strict()
]);
type Stored = z.infer<typeof stored>;
const denied = () => new ForbiddenException("当前经办人、经营范围或争议权限不可用");
const keyOf = (actor: ClaimScope, operationId: string) => requestFingerprint([actor.userId, operationId]);

function recover(book: Book, actor: ClaimScope, operationId: string, value: unknown, hash: string): Stored | undefined {
  const receipt = stored.safeParse(value).data;
  if (!receipt || receipt.orderId !== book.view.orderId || receipt.operationId !== operationId) return;
  const row = book.rows.find(entry => entry.operationId === operationId && entry.recordedBy === actor.userId);
  if (receipt.status === "rejected") return row ? undefined : receipt;
  if (row && row.caseId === receipt.caseId && row.revision === receipt.revision && row.action === receipt.action
    && row.recordedAt.toISOString() === receipt.recordedAt && row.requestHash === hash) return receipt;
}

export class InspectionClaimsApplication {
  readonly insurance: InsuranceClaimApplication;
  readonly fundLinks: InspectionClaimFundLinksApplication;
  constructor(private readonly services: Services & Pick<RentalApplication, "claimMaterials"> & InsuranceClaimSourceReads,
    provider?: RentalInsuranceProvider) {
    this.insurance = new InsuranceClaimApplication(services, provider,
      (orderId, mode, work) => this.run(orderId, mode === "write" ? "insurance" : mode, work));
    this.fundLinks = new InspectionClaimFundLinksApplication(services,
      (orderId, mode, work) => this.run(orderId, mode === "write" ? "insurance" : mode, work));
  }

  private async run<T>(orderId: string, mode: "read" | "original" | "write" | "insurance",
    work: (tx: Tx, actor: ClaimScope, book: Book) => Promise<T>) {
    if (!assetProfileId.safeParse(orderId).success) throw new BadRequestException("请核对案件原订单号");
    const identity = structuredClone(getRentalHumanRequestIdentity());
    const has = (code: string) => !!identity?.permissions?.some(item => item === "*" || item === code);
    const manage = has(CLAIM_MANAGE);
    if (!hasRentalBusinessTenantFence() || !identity?.userId || !identity.tenantId || !identity.workspaceId
      || identity.isSaasAdmin || !["operator", "staff"].includes(identity.audience ?? "") || !has(CLAIM_VIEW)
      || !has("rental-os:order:view") || mode === "write" && !manage) throw denied();
    const { tenantId, workspaceId, userId } = identity, actor = { tenantId, workspaceId, userId, manage };
    const transaction = () => this.services.database.$transaction(async (tx: Tx) => {
      await lockRentalBusinessTenant(tx, tenantId);
      // 权益到期只允许在当前原单读权内查本人历史收据，不能读取案件详情或新写。
      if (mode !== "original") await this.services.entitlement(tx, actor, RENTAL_INDUSTRY_FEATURES.claims);
      const workspace = await tx.businessWorkspace.findFirst({ where: { tenantId, id: workspaceId, status: "ACTIVE" }, select: { id: true } });
      if (!workspace) throw denied();
      // 报案、核款各自核独立权限，沿争议同一原件、范围和锁序，不授予修改案件的权力。
      if (mode === "write" || mode === "insurance") {
        const rows = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM rental_orders WHERE "tenantId"=${tenantId}
          AND "workspaceId"=${workspaceId} AND id=${orderId} FOR UPDATE`);
        if (!rows.length) throw new NotFoundException("原检查订单或交接地点不在当前范围");
        await assertRentalBusinessOrderAccessAfterLock(tx, tenantId, workspaceId, orderId);
      }
      const result = await work(tx, actor, await inspectionClaimBook(tx, actor, orderId));
      await lockRentalBusinessTenant(tx, tenantId);
      if (!isDeepStrictEqual(identity, getRentalHumanRequestIdentity())) throw denied();
      return result;
    }, { isolationLevel: mode === "write" || mode === "insurance" ? "Serializable" : "RepeatableRead", timeout: 15000 });
    for (let attempt = 0; ; attempt++) {
      try { return await transaction(); }
      catch (error) {
        // 仅在数据库已确定回滚时沿原号复核。连接中断不能重做。
        if (mode !== "write" || !isPrismaKnownRequestError(error) || !(error.code === "P2034" || error.code === "P2002"
          || error.code === "P2010" && ["40001", "40P01", "23505"].includes(String(error.meta?.code)))) throw error;
        if (attempt >= 2) throw new ConflictException("案件或检查已变动，请按原操作号核对");
      }
    }
  }

  detail(orderId: string) { return this.run(orderId, "read", async (_tx, _actor, book) => book.view); }

  funds(orderId: string, caseId: string) {
    if (!assetProfileId.safeParse(caseId).success) throw new BadRequestException("请核对原争议案件号");
    return this.run(orderId, "read", (tx, actor, book) => this.fundLinks.readFunds(tx, actor, book, caseId));
  }

  original(orderId: string, operationId: string): Promise<InspectionClaimReceipt> {
    if (!claimOperationId.safeParse(operationId).success) throw new BadRequestException("请核对案件原操作号");
    return this.run<InspectionClaimReceipt>(orderId, "original", async (tx, actor, book) => {
      const value = await this.services.foundation.receipts.find(actor.tenantId, action, keyOf(actor, operationId), tx);
      if (value?.status !== "succeeded" || value.orderId !== orderId) return { status: "unknown" };
      return recover(book, actor, operationId, value.response, value.requestHash) ?? { status: "unknown" };
    });
  }

  record(orderId: string, input: unknown, keyHeader: string | undefined): Promise<InspectionClaimReceipt> {
    const parsed = inspectionClaimInput.safeParse(input).data;
    if (!parsed || parsed.command.operationId !== keyHeader) throw new BadRequestException("请核对案件、原操作号、修订和确认依据");
    const { command } = parsed, { operationId } = command;
    return this.run(orderId, "write", async (tx, actor, book) => {
      const key = keyOf(actor, operationId);
      const caseId = parsed.caseId ?? "claim_" + requestFingerprint([actor.tenantId, actor.workspaceId, orderId, key]);
      const request = claimRequest(orderId, caseId, command);
      const { result } = await this.services.foundation.idempotent.executeInTransaction<Stored>({
        tenantId: actor.tenantId, orderId, action, key, fallbackKey: key, request,
        replay: async value => recover(book, actor, operationId, value, requestFingerprint(request)),
        run: async () => {
          const base = { orderId, caseId, operationId, action: command.action };
          const message = claimDenial(book, caseId, command);
          if (message) return { ...base, status: "rejected", message, expectedRevision: command.expectedRevision };
          const recordedAt = await appendClaimEvent(tx, actor, orderId, caseId, command);
          return { ...base, status: "committed", recordedAt, revision: command.expectedRevision + 1 };
        }
      }, tx);
      return result;
    });
  }
}
