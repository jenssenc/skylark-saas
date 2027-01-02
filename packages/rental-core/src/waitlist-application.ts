/** 标准装配共用原认证、到期任务、报价、交易和通知；不创建独立队列或身份。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { isDeepStrictEqual } from "node:util";
import { CoreAccessError } from "@rental-os/core-host";
import { MemberCoreAssignmentSchema } from "@rental-os/core-contracts";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalApplication } from "./application";
import type { RentalBusinessFactContacts } from "./business-fact-storage";
import { canonicalSmsRecipient } from "./business-runtime-ports";
import { RENTAL_APPLICATION_JOB_DESCRIPTORS, type RentalApplicationWorkerAuthority } from "./application-participants";
import { resolveUserBusinessLocationScope } from "./business-location-scope";
import { RENTAL_CORE_ID } from "./core-identity";
import { RENTAL_INDUSTRY_FEATURES, type RentalIndustryEntitlement } from "./industry-entitlements";
import { readRentalFulfillmentAdmission } from "./postgres-fulfillment-admission";
import { confirmedWaitDispatch, effectiveStatus, WaitStore, waitClock, waitNoticeObservation, waitRow } from "./postgres-waitlist";
import { batchReceipt, WaitRead } from "./postgres-waitlist-read";
import { scanWaitlist, waitSupplyUnchanged, type WaitNoticeBasis } from "./postgres-waitlist-scan";
import { lockWaitApprover, WaitAuthority, waitCustomer, type WaitActor, type WaitScope, type WaitTx } from "./waitlist-authority";
import { lockWaitSpecifications, matchInput, WaitTrade, waitSameCandidate } from "./waitlist-trade";
import { createWaitlistMatcher } from "./waitlist-matching";
import { waitLocations } from "./waitlist-validation";
import { WaitNotifications, waitEvent, waitFrequency, waitNoticeCandidate, waitNoticeEntry, waitPriceCurrent, waitSmsKeys,
  waitSmsVariables, previewSource, smsRevision } from "./waitlist-notifications";
import { storedWaitPolicy } from "./waitlist-policy";
import { WAITLIST_NOTIFY, WAITLIST_VIEW, type WaitlistOriginal, type WaitlistMatch } from "./waitlist";
import { canManageWorkspaceWideNotifications } from "./workbench";

type Sources = Pick<RentalApplication, "database" | "primary" | "client" | "foundation" | "customers" | "authSource" | "integrations" | "secrets">;
export interface WaitlistApplication {
  store: Pick<WaitStore, "grants" | "grant" | "change">;
  read: WaitRead;
  trade: Pick<WaitTrade, "search" | "quote" | "order">;
  notifications: Pick<WaitNotifications, "preview" | "notify" | "open">;
  original(actor: WaitActor, key: string): Promise<WaitlistOriginal>;
  scan(tenantId: string, workspaceId: string): Promise<void>;
  dispatch: NonNullable<RentalBusinessFactContacts<WaitTx>["waitlistDispatch"]>;
}
export function createWaitlistApplication(input: Sources, entitlement: RentalIndustryEntitlement<WaitTx>,
  authority: RentalApplicationWorkerAuthority<WaitTx>): WaitlistApplication {
  const { primary, client, foundation, customers, integrations } = input;
  const access = new WaitAuthority(input.database, client.auth, customers.customerOperations, entitlement, input.secrets);
  const store = new WaitStore(access, foundation.idempotent);
  const match = createWaitlistMatcher(primary.core, primary.business);
  // 预览并非库存或发送租约。原预览人失权后允许另一名获权人重新查货、封批；
  // 不在持意向锁时反向等待他人的身份锁。真正派发仍锁定本次确认人的全部撤权依据。
  async function approver(tx: WaitTx, { tenantId, workspaceId }: WaitScope, userId: string, customerId: string,
    purpose: "preview" | "dispatch") {
    const [assigned] = await tx.$queryRaw<{ state: string; revision: bigint; operationId: string }[]>(sql`
      SELECT state,revision,operation_id AS "operationId" FROM platform_member_core_assignments
      WHERE tenant_id=${tenantId} AND core_id=${RENTAL_CORE_ID} AND user_id=${userId}
      ${purpose === "dispatch" ? sql`FOR SHARE NOWAIT` : sql``}`);
    if (!assigned) return "revoked";
    const assignment = MemberCoreAssignmentSchema.safeParse({ ...assigned, revision: Number(assigned.revision),
      tenantId, coreId: RENTAL_CORE_ID, userId });
    if (!assignment.success) return "unknown";
    if (assignment.data.state !== "assigned") return "revoked";
    if (purpose === "dispatch") await lockWaitApprover(tx, {tenantId,workspaceId}, userId);
    const current = await input.authSource.resolveTrustedWorkspacePrincipal({ tenantId, workspaceId, userId }, tx);
    const user = current?.user;
    if (current?.workspaceValid !== true || current.workspaceId !== workspaceId
      || !user?.isActive || user.id !== userId || user.tenantId !== tenantId || !user.locationScope || user.isSaasAdmin || user.mustChangePassword
      || !user.dataScope || ![WAITLIST_VIEW, WAITLIST_NOTIFY, "rental-os:member:view", "system:integration:manage"].every(code => user.permissions.includes(code)
        || user.permissions.includes("*"))) return "revoked";
    const permitted = await resolveUserBusinessLocationScope(user, workspaceId, user.locationScope, tx);
    const locations = permitted.mode === "selected" ? permitted.locationIds : undefined;
    if (!canManageWorkspaceWideNotifications(user.dataScope, locations)) return "revoked";
    try { await customers.customerOperations.checkWaitlistDispatcher(tx,tenantId,workspaceId,customerId,userId,user.dataScope,locations); }
    catch (error) {
      if (purpose === "preview" && (error instanceof ForbiddenException || error instanceof NotFoundException)) return "revoked";
      throw error;
    }
    return { locations };
  }
  const notifications = new WaitNotifications(store, match, primary.core, primary.business, integrations.integrations,
    async (tx, row, userId) => await approver(tx,row,userId,row.customerId,"preview") === "revoked");
  const scan = RENTAL_APPLICATION_JOB_DESCRIPTORS.find(job => job.id === "scan_waitlist");
  return {
    store, read: new WaitRead(store, primary.core, foundation.businessFacts), trade: new WaitTrade(store, client.api, match, primary.core), notifications,
    original: (actor, key) => access.db.$transaction(async tx => {
      const check = await access.enter(tx, actor, true);
      const original = await store.original(tx, actor, key);
      const result = original.state === "committed" && original.action === "notify" ? await batchReceipt(store, tx, actor, original) : original;
      await check(); return result;
    }, { isolationLevel: "ReadCommitted" }),
    scan: (tenantId, workspaceId) => scanWaitlist(access, tenantId, workspaceId),
    async dispatch(tx, log) {
      // 原任务认领不代表仍具备新业务资格；原员工与作业的权限分别复验，绝不构造员工会话。
      const { tenantId, workspaceId, businessObjectId: id } = log;
      if (!scan || !id || log.eventCode !== waitEvent || log.businessObjectType !== "waitlist" || log.attempts !== 0
        || log.maxAttempts !== 1 || log.sentAt !== null || log.providerMessageId !== null || log.provider !== "sms_pending"
        || (log.status !== "queued" && log.status !== "failed")
        || log.idempotencyKey !== waitEvent + ":" + id) return "invalid_source";
      const scope = { tenantId, workspaceId };
      try {
        await entitlement(tx, scope, RENTAL_INDUSTRY_FEATURES.waitlist);
        // 原投递 fence 已按 retry_due_notifications 锁定同一工作区并复核配置。
        // 再核停新、部署、租期和绑定；不能在配置读取期间把执行器换成另一作业。
        await authority.assertParentCurrent({ ...scope, ...scan, jobId: scan.id }, tx);
        const [entry] = await tx.$queryRaw<Array<{ intentId: string; customerId: string; revision: number; approvedBy: string; supply: number; observedAt: Date; expiresAt: Date; expired: boolean;
          result: WaitlistMatch & WaitNoticeBasis & { priceSequence?: number; approvalKey?: unknown }; previewSource: string; present: boolean; policy: unknown; providerTemplateCode: string;
          body: string; variableSchema: Record<string,unknown> }>>(sql`
          SELECT p."intentId",p."customerId",p.revision,p."approvedBy",p.supply,p."expiresAt",o."observedAt",o.result,p."previewSource",t."providerTemplateCode",t.body,t."variableSchema",
            p."expiresAt"<=(clock_timestamp() AT TIME ZONE 'UTC') AS expired,
            s.settings ? 'waitlist' AS present,s.settings->'waitlist' AS policy FROM rental_waitlist_opportunities p
          JOIN rental_waitlist_observations o ON ${waitNoticeObservation}
          JOIN rental_notification_templates t ON t."tenantId"=p."tenantId" AND t."workspaceId"=p."workspaceId"
          JOIN rental_tenant_business_settings s ON s."tenantId"=p."tenantId" AND s."workspaceId"=p."workspaceId"
          WHERE p."tenantId"=${tenantId} AND p."workspaceId"=${workspaceId} AND p.id=${id} AND p."logId"=${log.id}
            AND p."dispatchedAt" IS NULL AND p.reason IS NULL
            AND p."acceptedAt" IS NULL AND p."deliveredAt" IS NULL AND p."openedAt" IS NULL
            AND t.id=${log.templateId} AND t.version=${log.templateVersion}
            AND t."eventCode"=${waitEvent} AND t.channel='sms' AND t.status='enabled' AND length(trim(t."providerTemplateCode"))>0
            AND jsonb_typeof(t."variableSchema")='object'
            AND s.settings->'notifications'->'enabledEvents' ? ${waitEvent} AND s.settings->'notifications'->'editableChannels' ? 'sms'
          FOR SHARE OF t,s`);
        if (!entry?.approvedBy) return "notice_unavailable";
        if (entry.expired) return "opportunity_expired";
        if (!await confirmedWaitDispatch(tx,scope,entry.approvedBy,log.id,entry.result.approvalKey)) return "invalid_source";
        const variableKeys = waitSmsKeys(entry.body, entry.variableSchema);
        if (!variableKeys) return "notice_unavailable";
        const policy = storedWaitPolicy(entry.present ? entry.policy : undefined);
        // 运输前只认仍通过原连通检查的同一默认出口，不取密钥，也不在事务内探测渠道。
        const defaults = await tx.tenantIntegrationConfig.findMany({ where: { tenantId, capability: "sms", enabled: true, isDefault: true },
          select: { id: true, provider: true, updatedAt: true, lastTestStatus: true, lastTestMode: true }, take: 2 });
        const sms = defaults[0];
        if (defaults.length !== 1 || !sms || sms.lastTestStatus !== "passed" || sms.lastTestMode !== "live"
          || (sms.provider !== "aliyun_sms" && sms.provider !== "tencent_sms")) return "channel_unavailable";
        const template = { id: log.templateId, version: log.templateVersion, providerTemplateCode: entry.providerTemplateCode,
          channelRevision: smsRevision(sms.id, sms.provider, sms.updatedAt) };
        if (!entry.previewSource || entry.result.observedAt !== entry.observedAt.toISOString()) return "notice_unavailable";
        const authorized = await approver(tx,scope,entry.approvedBy,entry.customerId,"dispatch");
        if (typeof authorized === "string") return "authority_changed";
        const { locations } = authorized;
        const contact = await waitCustomer(tx, scope, entry.customerId);
        const row = await waitRow(tx, scope, entry.intentId, true);
        if (row.customerId !== entry.customerId) return "invalid_source";
        if (locations && waitLocations(row.fields.demand).some(place => !locations.includes(place))) return "authority_changed";
        if (!row.fields.consent?.sms) return "not_consented";
        const at = await waitClock(tx);
        if (entry.expiresAt<=at) return "opportunity_expired";
        if (row.orderBound || row.orderId !== null || row.revision !== entry.revision || effectiveStatus(row,at) !== "active") return "intent_changed";
        if (!row.available || row.supply !== entry.supply) return "supply_lost";
        // 补扫清除检查时点只表示原供给须再核实，不代表客户改过清单或整单已经缺货。
        if (!row.checkedAt) return "supply_changed";
        const variables = log.variables, candidate = waitNoticeCandidate(entry.result,at);
        if (!candidate || entry.previewSource !== previewSource(candidate, template, policy)) return "notice_unavailable";
        if (candidate.observedAt !== entry.result.observedAt || !variables
          || typeof variables !== "object" || Array.isArray(variables)) return "invalid_source";
        const specifications = await lockWaitSpecifications(tx,primary.core,scope);
        try {
          // 原经营主体可独立停用。复用报价的取还准入，不能仅凭更新时间或仍在售的商品放行。
          const { fulfillmentLocationId, fulfillmentMode, returnLocationId } = candidate.request;
          await readRentalFulfillmentAdmission(tx,tenantId,workspaceId,[
            { locationId: fulfillmentLocationId, capability: ["delivery", "onsite_delivery"].includes(fulfillmentMode) ? "delivery" : "pickup",
              partner: fulfillmentMode === "partner_pickup_return" },
            { locationId: returnLocationId ?? fulfillmentLocationId, capability: "return" }
          ]);
          specifications(matchInput(row),candidate,Math.min(entry.expiresAt.getTime(),Date.parse(candidate.expiresAt)));
        } catch (error) {
          // 只处理原履约或规格明确拒绝。数据库异常由原事务回滚，保留待核任务。
          if (error instanceof ConflictException) return "supply_changed";
          throw error;
        }
        // available 标记连续供给轮次，不保证排队后仍可成交。较新观察必须仍能证明原方案，
        // 不能换成另一方案；原方案的展示排序改变本身也不代表供给消失。
        // 原样缺件摘要不随单方案确认推进。运输仍取最新真实查货/定向凭证，不能用保留的旧摘要放行。
        const latest = await tx.$queryRaw<Array<{ result: WaitlistMatch; observedAt: Date }>>(sql`SELECT result,"observedAt" FROM rental_waitlist_observations
          WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "customerId"=${row.customerId}
            AND "intentId"=${row.id} AND revision=${row.revision} AND "demandKey"=${row.demandKey} AND "locationId"=${row.locationId}
          ORDER BY "observedAt" DESC,id LIMIT 2`);
        const currentObservation = latest[0];
        if (!currentObservation || currentObservation.result.observedAt !== currentObservation.observedAt.toISOString()
          || currentObservation.result.observedAt < entry.result.observedAt
          || latest[1]?.observedAt.getTime() === currentObservation.observedAt.getTime()) return "notice_unavailable";
        // 失败或未查全只说明原依据待核，不能记成供给已变化/已中断；原任务仍不派发、不重排或续期。
        if (currentObservation.result.status !== "available") return currentObservation.result.status==="shortage"
          && currentObservation.result.complete ? "supply_changed" : "notice_unavailable";
        if (!Array.isArray(currentObservation.result.candidates)
          || !currentObservation.result.candidates.some(current =>
            current.observedAt === currentObservation.result.observedAt && Date.parse(current.expiresAt)>at.getTime()
            && waitSameCandidate(candidate, current))) return currentObservation.result.complete ? "supply_changed" : "notice_unavailable";
        if (!contact.phone) return "contact_unavailable";
        // 旧消息的纯定位入口仍可核验；不得借本次派发改写服务、清单、观察或截止。
        const service = variables.entry === waitNoticeEntry(id) ? undefined : contact.serviceCode;
        const expected = await waitSmsVariables(tx, scope, candidate, id, entry.expiresAt, service);
        if (!expected || !isDeepStrictEqual(variables, expected)) return "invalid_source";
        if (!log.recipientEncrypted || !log.recipientFingerprint) return "contact_unavailable";
        let recipient: string;
        try { recipient = input.secrets.decrypt(log.recipientEncrypted).recipient; }
        catch { return "contact_unavailable"; }
        if (recipient !== contact.phone.trim() || access.contactKey(scope, row.customerId, contact.phone) !== row.contactHash)
          return "contact_changed";
        if (input.secrets.fingerprint(canonicalSmsRecipient(recipient)) !== log.recipientFingerprint) return "invalid_source";
        if (!await waitFrequency(tx, row, policy, id)) return "frequency_limited";
        // 作业无权冒充客户试算；若队列等待期间依据已变化，必须回到真实受权预览。
        if (!await waitPriceCurrent(tx, scope, candidate, entry.result.priceSequence)
          || !await waitSupplyUnchanged(tx, row, candidate, entry.result, access)) return "supply_changed";
        await integrations.integrations.assertEnabledInTransaction(tx, tenantId, "sms", sms.provider, { requireDefault: true });
        const selected = await tx.tenantIntegrationConfig.findFirst({ where: { id: sms.id, tenantId, updatedAt: sms.updatedAt,
          capability: "sms", provider: sms.provider, enabled: true, isDefault: true }, select: { id: true } });
        if (!selected) return "channel_unavailable";
        return { providerTemplateCode: entry.providerTemplateCode, variableKeys,
          channel: { id: sms.id, provider: sms.provider, updatedAt: sms.updatedAt, expiresAt: entry.expiresAt } };
      } catch (error) {
        if (error instanceof ForbiddenException || error instanceof NotFoundException
          || error instanceof CoreAccessError && error.code === "denied") return "permission_unavailable";
        throw error;
      }
    }
  };
}
