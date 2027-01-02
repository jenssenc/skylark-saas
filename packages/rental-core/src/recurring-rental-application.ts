/** 协议草稿只冻结条款和已核报价。本人确认参加原建单事务；周期出账只引用原单，不创建第二份债权。 */
import { ConflictException, ForbiddenException, HttpException, ServiceUnavailableException } from "@nestjs/common";
import { CoreAccessError } from "@rental-os/core-host";
import { randomUUID } from "node:crypto";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { postgresUtc } from "./postgres-utc";
import type { RentalIndustryEntitlement } from "./industry-entitlements";
import { cycleClock, cycleQuote, type CycleSources, type CycleTx } from "./postgres-recurring-source";
import { CycleAccess, cycleAllowed, cyclePermit, type CycleActor } from "./recurring-rental-access";
import { contactKey, cycleBillView, cycleBilling, cycleCloseout, cycleReminders, cycleSettlement, cycleStatementHeaders, enterpriseCycleBilling, type CycleBilling } from "./postgres-recurring-billing";
import { EnterpriseReaderAuditService } from "./postgres-enterprise-reader-audit";
import { EnterpriseOrderReaderService } from "./postgres-enterprise-orders";
import type { RentalEnterpriseCycleBillPage, RentalEnterpriseCycleBillQuery } from "./recurring-rental";
import type { RentalCycleBillPage, RentalStaffCycleBillQuery, RentalCycleCorrectInput } from "./recurring-rental";
import { prepareCycleRenewal } from "./postgres-recurring-renewal";
import { prepareCycleReschedule, checkCycleReschedule, applyCycleReschedule, cycleRescheduleProposalId } from "./postgres-recurring-reschedule";
import { applyCycleBillSchedule, cycleBillProjection } from "./postgres-recurring-bill-adjustments";
import type { RentalCycleRescheduleQuery, RentalCycleReschedulePrepareInput, RentalCycleRescheduleInput } from "./recurring-rental";
import { cycleIssueState, cycleProgress } from "./postgres-recurring-progress";
import type { RentalCycleRenewalInput, RentalCycleRenewalQuery } from "./recurring-rental";
import { sumMoney } from "./money";
import { CycleStore, cycleKey, cycleConflict, cycleRejected, checkCyclePlan, cycleSummary, type AgreementRow } from "./postgres-recurring-rental";
import { partnerCycleSupply } from "./postgres-partner-supply";
import { OrderQualificationRefusal } from "./order-qualification-refusal";
import { CycleTerminationApplication } from "./recurring-rental-termination-application";
import { cycleTerminations } from "./postgres-recurring-termination";
import type { RentalCycleTerminationNoticeInput, RentalCycleTerminationWithdrawInput, RentalCycleTerminationRecordInput,
  RentalCycleTerminationQuery } from "./recurring-rental-termination";
import { CYCLE_BILL, CYCLE_CONTACT, CYCLE_MANAGE, CYCLE_RECONCILE, type RentalCycleContactInput, type RentalCycleAllocateInput, type RentalCycleAgreement, type RentalCycleConfirmInput,
  type RentalCycleDraftInput, type RentalCycleIssueInput, type RentalCycleListQuery, type RentalCycleOriginal,
  type RentalCyclePage, type RentalCycleReceipt, type RentalCycleTerms, type RentalCycleWithdrawInput } from "./recurring-rental";

// 改期后的应付日同时用于筛选、排序与游标。整期冲回保留旧日期供原账检索，绝不产生催收。
function billWindow({after,dueFrom,dueBefore}:RentalEnterpriseCycleBillQuery | RentalStaffCycleBillQuery) {
  return sql`${dueFrom?sql`AND b."dueAt">=${postgresUtc(new Date(dueFrom))}`:sql``}
    ${dueBefore?sql`AND b."dueAt"<${postgresUtc(new Date(dueBefore))}`:sql``}
    ${after?sql`AND (b."dueAt",b.id)>(${postgresUtc(new Date(after.dueAt))},${after.billId})`:sql``}`;
}

// 原企业回款/冲销先逐单锁定，再锁授信账户。按应付时刻边读边取锁会和跨单回款互等。
// 只锁本页受权的企业付款单；多企业的后台页也按付款方顺序核账，展示顺序始终沿原游标。
async function lockBillOrders(tx:CycleTx,actor:CycleActor,ids:string[]) {
  const orders=[...new Set(ids)];
  if (!orders.length) return [];
  const locked=await tx.$queryRaw<Array<{id:string;payer:string}>>(sql`
    SELECT id,"payerSubjectCustomerId" AS payer FROM rental_orders
    WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND id IN (${join(orders)})
      AND "payerSubjectCustomerId"="contractSubjectCustomerId" AND "membershipSnapshot"->'enterpriseContractAndPayer'='true'::jsonb
    ORDER BY id COLLATE "C" FOR UPDATE`);
  if (locked.length!==orders.length) throw cycleConflict();
  return locked.sort((a,b)=>a.payer<b.payer?-1:a.payer>b.payer?1:0);
}

export class RecurringRentalApplication {
  private readonly access: CycleAccess;
  private readonly store: CycleStore;
  private readonly termination: CycleTerminationApplication;
  constructor(private readonly sources: CycleSources, private readonly entitlement: RentalIndustryEntitlement<CycleTx>) {
    this.access = new CycleAccess(sources,entitlement);
    this.store = new CycleStore(this.access);
    this.termination = new CycleTerminationApplication(this.access,this.store);
  }
  terminationReview(actor:CycleActor,input:RentalCycleTerminationQuery) {
    return this.termination.preview(actor,input);
  }
  terminationNotice(actor:CycleActor,input:RentalCycleTerminationNoticeInput) {
    return this.termination.notice(actor,input);
  }
  terminationWithdraw(actor:CycleActor,input:RentalCycleTerminationWithdrawInput) {
    return this.termination.withdraw(actor,input);
  }
  terminationRecord(actor:CycleActor,input:RentalCycleTerminationRecordInput) {
    return this.termination.record(actor,input);
  }
  async original(actor: CycleActor, operationId: string): Promise<RentalCycleOriginal> {
    return this.access.run(actor, async tx => (await this.store.original(tx,actor,operationId)) ??
      { state: "unknown" as const, operationId, retryable:false as const },true);
  }
  private async previous(tx: CycleTx, actor: CycleActor, operationId: string, request: object) {
    const prior = await this.store.original(tx,actor,operationId,request);
    if (prior?.state === "unknown") throw cycleConflict();
    if (prior?.state === "rejected") throw cycleRejected(prior);
    return prior;
  }
  /** 同号并发可能在等协议锁时已经提交。写事务取锁后用新语句核原收据，再对首次办理核修订。
   * 沟通有独立的旧修订拒绝收据，仍走 contact 的判定。 */
  private async lockedAction(tx:CycleTx, actor:CycleActor, request:{action:string;
    input:RentalCycleRenewalInput|RentalCycleIssueInput|RentalCycleAllocateInput|RentalCycleCorrectInput}) {
    const {agreementId,operationId,revision,planHash}=request.input;
    const row=await this.store.get(tx,actor,agreementId,"lock");
    const prior=await this.previous(tx,actor,operationId,request);
    if (!prior && (row.revision!==revision || row.planHash!==planHash)) throw cycleConflict();
    return {row,prior};
  }
  list(actor: CycleActor, input: RentalCycleListQuery): Promise<RentalCyclePage> {
    const { page=1,pageSize=20,locationId,status } = input;
    return this.access.run(actor,async tx => {
      const where = sql`${this.access.scope(actor)} ${locationId ? sql`AND a."locationId"=${locationId}` : sql``}
        ${status ? sql`AND a.status=${status}` : sql``}`;
      const [count] = await tx.$queryRaw<{total: bigint}[]>(sql`SELECT count(*) AS total FROM rental_cycle_agreements a WHERE ${where}`);
      const rows = await tx.$queryRaw<AgreementRow[]>(sql`SELECT a.* FROM rental_cycle_agreements a WHERE ${where}
        ORDER BY a."createdAt" DESC,a.id LIMIT ${pageSize} OFFSET ${(page-1)*pageSize}`);
      return { page,pageSize,total:Number(count.total),items:rows.map(row => { checkCyclePlan(actor,row); return cycleSummary(row); }) };
    });
  }
  bills(actor:CycleActor,input:RentalStaffCycleBillQuery):Promise<RentalCycleBillPage> {
    if (actor.client ? input.customerId!==undefined : !cycleAllowed(actor,"rental-os:finance:view"))
      throw new ForbiddenException("周期账单仅供本人或当前财务可见范围核对");
    return this.access.run(actor,async tx=>{
      const at=await cycleClock(tx), {locationId,agreementId,customerId}=input;
      // 先按账单日索引读有界区间，再按同一快照的原资金做状态筛选。不能把未核销或回包未知当欠费。
      const limit=12;
      const candidates=await tx.$queryRaw<Array<{agreementId:string;billId:string;dueAt:Date;sequence:number}>>(sql`
        SELECT b."agreementId",b.id AS "billId",b."dueAt",b.sequence FROM rental_cycle_bills b
        JOIN rental_cycle_agreements a ON a."tenantId"=b."tenantId" AND a."workspaceId"=b."workspaceId" AND a.id=b."agreementId"
        WHERE ${this.access.scope(actor)}
          ${agreementId?sql`AND a.id=${agreementId}`:sql``}
          ${customerId?sql`AND a."customerId"=${customerId}`:sql``}
          ${locationId?sql`AND a."locationId"=${locationId}`:sql``}
          ${billWindow(input)}
        ORDER BY b."dueAt",b.id LIMIT ${limit+1}`);
      const checked=new Map<string,{agreement:AgreementRow;state:CycleBilling}>();
      const headers=new Map<string,{agreement:AgreementRow} & Awaited<ReturnType<typeof cycleStatementHeaders>>>();
      const page:RentalCycleBillPage={observedAt:at.toISOString(),items:[]};
      const selected=candidates.slice(0,limit), corporate=new Map<string,AgreementRow>();
      for (const id of new Set(selected.map(k=>k.agreementId))) {
        const agreement=await this.store.get(tx,actor,id);
        if (!agreement.orderId || agreement.status!=="active") throw cycleConflict();
        if (!agreement.plan.enterprisePayer) checked.set(id,{agreement,state:await cycleBilling(tx,this.store,actor,agreement,false)});
        else if (actor.client) headers.set(id,{agreement,...await cycleStatementHeaders(tx,this.store,actor,agreement)});
        else {
          if (corporate.has(agreement.orderId)) throw cycleConflict();
          corporate.set(agreement.orderId,agreement);
        }
      }
      for (const order of await lockBillOrders(tx,actor,[...corporate.keys()])) {
        const agreement=corporate.get(order.id)!;
        checked.set(agreement.id,{agreement,state:await cycleBilling(tx,this.store,actor,agreement,false)});
      }
      for (const key of selected) {
        const entry=checked.get(key.agreementId);
        if (!entry) {
          const {agreement,bills,windows}=headers.get(key.agreementId)!;
          const bill=bills[key.sequence-1], period=windows[key.sequence-1];
          if (!period || !bill || bill.billId!==key.billId || bill.dueAt!==key.dueAt.toISOString() || !agreement.orderId) throw cycleConflict();
          if (input.collection && input.collection!=="unknown" || input.overdue!==undefined) continue;
          const {allocations:_,...view}=bill;
          page.items.push({...view,agreementId:agreement.id,revision:agreement.revision,planHash:agreement.planHash,
            orderId:agreement.orderId,locationId:agreement.locationId,currency:agreement.plan.currency,startAt:period.startAt,endAt:period.endAt});
          continue;
        }
        const {agreement,state}=entry, bill=state.issued[key.sequence-1];
        if (!bill || bill.id!==key.billId || bill.dueAt.getTime()!==key.dueAt.getTime()) throw cycleConflict();
        const {allocations:_,...view}=cycleBillView(state,bill,at,cycleAllowed(actor,CYCLE_CONTACT));
        if (input.collection!==undefined && input.collection!==view.collection || input.overdue!==undefined && input.overdue!==view.overdue) continue;
        page.items.push({...view,agreementId:agreement.id,revision:agreement.revision,planHash:agreement.planHash,
          orderId:state.orderId,locationId:agreement.locationId,currency:bill.currency,startAt:bill.startAt.toISOString(),
          endAt:bill.endAt.toISOString(),review:state.review});
      }
      if (candidates.length>limit) {
        const last=candidates[limit-1];
        page.next={dueAt:last.dueAt.toISOString(),billId:last.billId};
      }
      return page;
    });
  }
  /** 企业财务按原付款单分页，不借普通客户的本人范围读同事的协议和个人收款明细。 */
  async enterpriseBills(actor:CycleActor,input:RentalEnterpriseCycleBillQuery):Promise<RentalEnterpriseCycleBillPage> {
    const {client,tenantId,workspaceId}=actor, {corporateCustomerId,orderId}=input;
    if (!client) throw new ForbiddenException("企业财务须从企业客户入口核对");
    const authority=this.sources.customers.enterpriseAccess;
    const requireGrant=async(tx:CycleTx)=>{
      const grant=await authority.requireWorkspaceAction(client,corporateCustomerId,"finance:read",tx);
      if (!grant.actions.includes("orders:read")) throw new ForbiddenException("缺少企业订单查看权限");
      return grant;
    };
    const {page,membershipId,orders}=await this.access.run(actor,async tx=>{
      const grant=await requireGrant(tx), at=await cycleClock(tx), limit=12;
      const page:RentalEnterpriseCycleBillPage={corporateCustomerId,workspaceId,permissionRevision:grant.permissionRevision,
        observedAt:at.toISOString(),items:[]};
      const keys=await tx.$queryRaw<Array<{billId:string;agreementId:string;orderId:string;sequence:number;dueAt:Date}>>(sql`
        SELECT b.id AS "billId",b."agreementId",b."orderId",b.sequence,b."dueAt" FROM rental_cycle_bills b
        JOIN rental_cycle_agreements a ON a."tenantId"=b."tenantId" AND a."workspaceId"=b."workspaceId"
          AND a.id=b."agreementId" AND a."orderId"=b."orderId" AND a.status='active'
        JOIN rental_orders o ON o."tenantId"=b."tenantId" AND o."workspaceId"=b."workspaceId" AND o.id=b."orderId"
        WHERE b."tenantId"=${tenantId} AND b."workspaceId"=${workspaceId} AND o."contractSubjectCustomerId"=${corporateCustomerId}
          AND o."payerSubjectCustomerId"=${corporateCustomerId} ${orderId?sql`AND b."orderId"=${orderId}`:sql``}
          ${billWindow(input)} ORDER BY b."dueAt",b.id LIMIT ${limit+1}`);
      const orders=new Map<string,RentalEnterpriseCycleBillPage["items"]>();
      const checked=new Map<string,CycleBilling>();
      const selected=keys.slice(0,limit);
      await lockBillOrders(tx,actor,selected.map(k=>k.orderId));
      for (const key of selected) {
        let state=checked.get(key.agreementId);
        if (!state) {
          const observed=await enterpriseCycleBilling(tx,this.store,actor,corporateCustomerId,key.orderId,key.agreementId);
          if (observed.grant.membershipId!==grant.membershipId || observed.grant.permissionRevision!==grant.permissionRevision)
            throw new ForbiddenException("企业财务授权已变化");
          state=observed.state;
          checked.set(key.agreementId,state);
          if (orders.has(key.orderId)) throw cycleConflict();
          orders.set(key.orderId,[]);
        }
        const bill=state.issued[key.sequence-1];
        if (!bill || state.orderId!==key.orderId || bill.id!==key.billId || bill.dueAt.getTime()!==key.dueAt.getTime()) throw cycleConflict();
        const view=cycleBillView(state,bill,at);
        if (input.collection!==undefined && input.collection!==view.collection || input.overdue!==undefined && input.overdue!==view.overdue) continue;
        const item={orderId:key.orderId,billId:bill.id,sequence:bill.sequence,currency:bill.currency,
          startAt:bill.startAt.toISOString(),endAt:bill.endAt.toISOString(),issuedAt:view.issuedAt,dueAt:view.dueAt,
          amount:view.amount,issuedAmount:view.issuedAmount,collected:view.collected,refunded:view.refunded,corporateApplied:view.corporateApplied,excess:view.excess,
          unpaid:view.unpaid,collection:view.collection,overdue:view.overdue,review:state.review,termination:view.termination};
        page.items.push(item);
        orders.get(key.orderId)!.push(item);
      }
      if (keys.length>limit) page.next={dueAt:keys[limit-1].dueAt.toISOString(),billId:keys[limit-1].billId};
      return {page,membershipId:grant.membershipId,orders};
    });
    // 审计按原单计数，不在持有客户/授信锁时再开日志事务。最后一单审计完才允许交付整页。
    const audit=new EnterpriseReaderAuditService(this.sources.database,authority);
    for (const [id,items] of orders) {
      const projection={corporateCustomerId,workspaceId,orderId:id,permissionRevision:page.permissionRevision,observedAt:page.observedAt,items};
      await audit.record(client,corporateCustomerId,"finance.order.read",id,null,1,projection);
    }
    return this.access.run(actor,async tx=>{
      const current=await requireGrant(tx);
      if (current.membershipId!==membershipId || current.permissionRevision!==page.permissionRevision)
        throw new ForbiddenException("企业财务授权已变化");
      const reader=new EnterpriseOrderReaderService(this.sources.database,authority);
      for (const id of orders.keys()) await reader.assertHistoryOrder(client,corporateCustomerId,id,tx,true);
      return page;
    });
  }
  private async previewIn(tx: CycleTx, actor: CycleActor, terms: RentalCycleTerms) {
    cyclePermit(actor,CYCLE_MANAGE);
    const source = await cycleQuote(this.sources,tx,actor,terms,true);
    await this.access.customer(tx,actor,source.customerId);
    if (source.corporateId) {
      if (!cycleAllowed(actor,"rental-os:corporate:view") && !cycleAllowed(actor,"rental-os:corporate:manage"))
        throw new ForbiddenException("缺少企业客户查看权");
      await this.access.customer(tx,actor,source.corporateId);
    }
    return source;
  }
  preview(actor: CycleActor, terms: RentalCycleTerms) {
    return this.access.run(actor,async tx => (await this.previewIn(tx,actor,terms)).plan);
  }
  draft(actor: CycleActor, input: RentalCycleDraftInput) {
    const request = {action:"draft",input}, {tenantId,workspaceId} = actor;
    return this.access.run(actor,async tx => {
      const prior = await this.previous(tx,actor,input.operationId,request);
      if (prior) return prior;
      const {plan,places,customerId,quoteHash} = await this.previewIn(tx,actor,input.terms);
      if (plan.planHash !== input.planHash) throw cycleConflict();
      // 拟约不留库存、不消费报价。只在这次短事务内与原报价消费互斥；已授权试算不持这把锁。
      const [locked]=await tx.$queryRaw<{id:string}[]>(sql`SELECT id FROM rental_quotes WHERE "tenantId"=${tenantId}
        AND "workspaceId"=${workspaceId} AND id=${plan.terms.quoteId} AND "consumedAt" IS NULL AND "consumedOrderId" IS NULL FOR SHARE`);
      const at = await cycleClock(tx), id = randomUUID();
      const deadline = Math.min(Date.parse(plan.expiresAt),Date.parse(plan.startAt));
      if (!locked || !(at.getTime()<deadline)) throw cycleConflict();
      if (await tx.$executeRaw(sql`INSERT INTO rental_cycle_agreements ("tenantId","workspaceId",id,"customerId","locationId","quoteId",
        "liveQuoteId","createdBy","createdAt","updatedAt",revision,status,"planHash",plan,"quoteHash",places)
        VALUES (${tenantId},${workspaceId},${id},${customerId},${plan.locationId},${plan.terms.quoteId},${plan.terms.quoteId},${actor.userId},
          ${postgresUtc(at)},${postgresUtc(at)},1,'draft',${plan.planHash},CAST(${JSON.stringify(plan)} AS JSONB),${quoteHash},
          CAST(${JSON.stringify(places)} AS JSONB)) ON CONFLICT ("tenantId","workspaceId","liveQuoteId") DO NOTHING`) !== 1)
        throw new ConflictException("该报价已有关联协议，请核对原协议或原操作号");
      const receipt=await this.store.record(tx,actor,request,{ state:"committed",action:"draft",agreementId:id,revision:1,
        operationId:input.operationId,planHash:plan.planHash,occurredAt:at.toISOString() },{ plan,quoteHash },async () => {});
      if (receipt.agreementId!==id || (await cycleClock(tx)).getTime()>=deadline) throw cycleConflict();
      return receipt;
    });
  }
  withdraw(actor: CycleActor, input: RentalCycleWithdrawInput) {
    cyclePermit(actor,CYCLE_MANAGE);
    const request = { action:"withdraw",input };
    return this.access.run(actor,async tx => {
      const prior = await this.previous(tx,actor,input.operationId,request);
      if (prior) return prior;
      const row = await this.store.get(tx,actor,input.agreementId,input);
      if (row.status !== "draft") throw cycleConflict();
      return this.store.record(tx,actor,request,{ state:"committed",action:"withdraw",agreementId:row.id,
        revision:row.revision+1,planHash:row.planHash,operationId:input.operationId,occurredAt:(await cycleClock(tx)).toISOString() },
      { reason:input.reason },async () => {
        if (await tx.$executeRaw(sql`UPDATE rental_cycle_agreements SET status='withdrawn',"liveQuoteId"=NULL
          WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND id=${row.id} AND status='draft'`) !== 1)
          throw cycleConflict();
      });
    });
  }
  async confirm(actor: CycleActor, input: RentalCycleConfirmInput): Promise<RentalCycleReceipt> {
    if (!actor.client || input.acceptTerms !== true) throw new ForbiddenException("须由当前客户本人明确确认协议");
    const { tenantId,workspaceId,userId,client } = actor, { agreementId,operationId } = input;
    const request = { action:"confirm" as const,input }, orderKey = cycleKey(actor,operationId);
    const pending = await this.access.run(actor, async tx => {
      const prior = await this.previous(tx,actor,operationId,request);
      if (prior) return { prior };
      const row = await this.store.get(tx,actor,agreementId);
      if (row.status !== "draft" || row.planHash !== input.planHash || row.revision !== input.revision) throw cycleConflict();
      if ((row.plan.terms.proration === "whole_period") !== (input.acceptWholePeriod === true))
        throw new ConflictException("整期收费必须单独确认，折算方式不得变更");
      if (!!row.plan.enterprisePayer !== (input.acceptEnterprisePayer===true))
        throw new ConflictException("企业合同与付款主体须由本人另行确认，不能改变原付款选择");
      return { quoteId:row.quoteId };
    });
    if (pending.prior) return pending.prior;
    const { quoteId } = pending;
    let expectedId: string | undefined;
    let supplyRefusal: ConflictException | undefined;
    const submit = () => this.sources.client.api.createOrder(client,{quoteId},{headers:{"idempotency-key":orderKey}},undefined,{
      begin: async (tx,binding) => {
        if (binding.tenantId !== tenantId || binding.workspaceId !== workspaceId || binding.idempotencyKey !== orderKey
          || binding.request.quoteId !== quoteId || binding.request.customerId !== userId || binding.request.customerType !== "personal"
          || !!binding.request.bookingIdentity?.enterpriseContractAndPayer!==(input.acceptEnterprisePayer===true)) throw cycleConflict();
        const check = await this.access.enter(tx,actor);
        const row = await this.store.get(tx,actor,agreementId,input);
        // 本人锁外的预检与建单间可能已有同号拒绝落账，不能让迟到请求重新执行。
        if (await this.previous(tx,actor,operationId,request)) throw cycleConflict();
        if (row.status !== "draft" || row.quoteId !== quoteId) throw cycleConflict();
        const source = await cycleQuote(this.sources,tx,actor,row.plan.terms,true,row.plan);
        if (source.plan.planHash !== input.planHash || source.customerId !== userId
          || source.corporateId && source.corporateId!==binding.request.bookingIdentity?.corporateCustomerId) throw cycleConflict();
        return { revalidate: async () => {
          // 原预占、券、资格、容量与建单幂等已写入同一未提交事务。只接收本次原键，不按最新订单猜测。
          const created = await cycleQuote(this.sources,tx,actor,row.plan.terms,false,row.plan);
          const orderId = created.consumedOrderId;
          if (!orderId || created.quoteHash !== row.quoteHash || created.plan.planHash !== row.planHash || !created.consumedAt)
            throw cycleConflict();
          const orderHash = binding.requestFingerprint;
          if (!await this.store.orderBound(tx,actor,{ ...row,orderId,orderKey,orderHash })) throw cycleConflict();
          const order = await this.access.order(tx,actor,orderId,userId);
          if (order.startAt.toISOString() !== row.plan.startAt || order.endAt.toISOString() !== row.plan.endAt
            || order.fulfillmentLocationId !== row.locationId || order.finalPayableAmount == null
            || Number(order.finalPayableAmount) !== row.plan.payable) throw cycleConflict();
          // 持有原本人会话、租户与预占锁。由合作域按同一有限区间核自有和外部供给，不能靠自报权属放行。
          const supply = await partnerCycleSupply(tx,{tenantId,workspaceId},orderId,order.startAt,order.endAt,this.entitlement)
            .catch(error=>{
              // 只记下本次供给门禁明确拒绝的异常实例；原事务必须退出，不能留下任何建单或预占。
              if (error instanceof ConflictException) supplyRefusal=error;
              throw error;
            });
          const at = await cycleClock(tx);
          const deadline = new Date(Math.min(Date.parse(row.plan.expiresAt),order.startAt.getTime()));
          if (at < order.createdAt || at >= deadline) throw cycleConflict();
          await this.store.record(tx,actor,request,{ state:"committed",action:"confirm",agreementId,revision:row.revision+1,
            planHash:row.planHash,operationId,orderId,occurredAt:at.toISOString() },{ input,orderKey,orderHash,supply },async () => {
            if (await tx.$executeRaw(sql`UPDATE rental_cycle_agreements SET status='active',"confirmedAt"=${postgresUtc(at)},
              "orderId"=${orderId},"orderKey"=${orderKey},"orderHash"=${orderHash}
              WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${agreementId} AND status='draft'
              AND "customerId"=${userId} AND "liveQuoteId"=${quoteId} AND "confirmedAt" IS NULL
              AND (clock_timestamp() AT TIME ZONE 'UTC')<${postgresUtc(deadline)}`) !== 1) throw cycleConflict();
          });
          await check();
          if ((await cycleClock(tx))>=deadline) throw cycleConflict();
          expectedId=orderId;
        } };
      }
    });
    // 原事务提交后还有本人订单投影、快照同步。此时丢回复只在新事务核原号，不能重调建单。
    const denied = (error:unknown) => error instanceof HttpException && [401,403].includes(error.getStatus())
      || error instanceof CoreAccessError && error.code==="denied";
    const unknown = () => new ServiceUnavailableException({state:"unknown",operationId,retryable:false,
      message:"协议确认结果尚未核齐，请保留原操作号只读核对"});
    const result=await submit().catch(async (error:unknown) => {
      // 资格会在准备原单和提交事务里各核一次。只认原服务的明确裁定，不能凭 409 或错误文案定案。
      const refusal = error instanceof OrderQualificationRefusal ? "qualification_not_approved"
        : supplyRefusal && error === supplyRefusal ? "supply_not_approved" : undefined;
      if (refusal && !expectedId) {
        // 重新取得本人和原协议锁。无原消费只是附加条件，超时、并发冲突和旧号未见不进入此分支。
        const decision=await this.access.run(actor,async tx=>{
          const prior=await this.previous(tx,actor,operationId,request);
          if (prior) return prior;
          const row=await this.store.get(tx,actor,agreementId,input);
          if (row.status!=="draft" || row.quoteId!==quoteId) throw cycleConflict();
          const [unused]=await tx.$queryRaw<{id:string}[]>(sql`SELECT q.id FROM rental_quotes q
            WHERE q."tenantId"=${tenantId} AND q."workspaceId"=${workspaceId} AND q.id=${quoteId}
              AND q."consumedAt" IS NULL AND q."consumedOrderId" IS NULL AND q.request->>'customerId'=${userId}
              AND NOT EXISTS (SELECT 1 FROM rental_orders o WHERE o."tenantId"=q."tenantId" AND o."workspaceId"=q."workspaceId"
                AND o."quoteId"=q.id) FOR SHARE OF q`);
          if (!unused) throw cycleConflict();
          return this.store.refuse(tx,actor,row,{...request,reason:refusal});
        },false,true);
        if (decision.state==="rejected") throw cycleRejected(decision);
        return decision;
      }
      if (!expectedId || denied(error)) throw error;
      return undefined;
    });
    if (result && "state" in result) return result;
    if (result && expectedId && expectedId!==result.order.id) throw unknown();
    expectedId ??=result?.order.id;
    if (!expectedId) throw unknown();
    try {
      const receipt=await this.access.run(actor,tx=>this.store.original(tx,actor,operationId,request),true);
      if (receipt?.state==="committed" && receipt.action==="confirm" && receipt.orderId===expectedId
        && receipt.agreementId===agreementId && receipt.planHash===input.planHash && receipt.revision===input.revision+1) return receipt;
    } catch (error) {
      if (denied(error)) throw error;
    }
    throw unknown();
  }
  private async prepareRenewal(tx:CycleTx,actor:CycleActor,input:RentalCycleRenewalQuery,locked?:AgreementRow) {
    if (!actor.client) throw new ForbiddenException("请由本人办理续约");
    const row=locked ?? await this.store.get(tx,actor,input.agreementId,input);
    if (row.plan.enterprisePayer) throw new ForbiddenException("企业续租须沿原企业支出与授权办理");
    if ("acceptTerms" in input && (row.plan.terms.proration==="whole_period")!==("acceptWholePeriod" in input && input.acceptWholePeriod===true))
      throw new ConflictException("续约整期收费必须单独确认，折算方式不得变更");
    const current=await cycleBilling(tx,this.store,actor,row,true);
    if (current.review && current.review!=="allocation_pending" || current.renewals.length>=366) throw cycleConflict();
    if (current.issued.length>current.periods.length) throw new ConflictException("改期已冲回原账期，续约不能复用已开出的期号");
    return prepareCycleRenewal(tx,this.sources,actor,{...row,plan:current.effectivePlan},input,current.periods.length,this.entitlement);
  }
  renewal(actor:CycleActor,input:RentalCycleRenewalQuery) {
    return this.access.run(actor,async tx=>(await this.prepareRenewal(tx,actor,input)).preview);
  }
  renew(actor:CycleActor,input:RentalCycleRenewalInput):Promise<RentalCycleReceipt> {
    if (!actor.client || input.acceptTerms!==true) throw new ForbiddenException("请由本人明确确认续约");
    const {tenantId,workspaceId,userId}=actor, {operationId,agreementId,newEndAt}=input;
    const key=cycleKey(actor,operationId), request={action:"renew",input};
    return this.access.run(actor,async tx=>{
      const {row,prior}=await this.lockedAction(tx,actor,request);
      if (prior) return prior;
      const {preview,priced,basisHash,supply}=await this.prepareRenewal(tx,actor,input,row);
      const {orderId}=preview;
      if (preview.previewHash!==input.previewHash) throw cycleConflict();
      const result=await this.sources.foundation.idempotent.executeInTransaction({tenantId,orderId,action:"order.extend",key,
        fallbackKey:key,request:{orderId,newEndAt,services:[]},replay:async()=>undefined,
        run:async()=>{
          // 同一次订单锁内使用刚核定的价格和原动作；既不模拟支付，也不把待补款的申请视为已预占。
          const applied=await this.sources.primary.core.requestOrderExtension(tenantId,orderId,priced,
            {idempotencyKey:key,operator:"client:"+userId},tx);
          await this.sources.primary.business.synchronizeExtensionCoupon(tenantId,applied.extension,tx);
          return applied;
        }},tx);
      const {extension}=result.result, at=await cycleClock(tx);
      if (extension.tenantId!==tenantId || extension.workspaceId!==workspaceId || extension.orderId!==orderId
        || extension.idempotencyKey!==key || extension.status!==(priced.paymentRequired?"pending_payment":"effective")
        || extension.newEndAt!==newEndAt || extension.originalEndAt!==preview.originalEndAt || extension.serviceSnapshots?.length
        || at.getTime()>=Date.parse(preview.originalEndAt)) throw cycleConflict();
      return this.store.record(tx,actor,request,{state:"committed",action:"renew",agreementId,operationId,orderId,
        revision:input.revision+1,planHash:input.planHash,extensionId:extension.id,extensionState:priced.paymentRequired?"pending_payment":"effective",
        occurredAt:at.toISOString()},{input,preview,basisHash,supply},async()=>{});
    },false,true);
  }
  reschedulePreview(actor:CycleActor,input:RentalCycleRescheduleQuery) {
    cyclePermit(actor,CYCLE_MANAGE);
    return this.access.run(actor,async tx=>{
      const row=await this.store.get(tx,actor,input.agreementId,input);
      return (await prepareCycleReschedule(tx,this.store,actor,row,input)).preview;
    },false,true);
  }
  /** 只在锁内、未改动原单时封存拒绝。原生变更、报价消费及协议落账的失败必须整笔回滚。
   * HTTP 冲突在事务提交以后才抛出，丢失回包的四端可沿原号核回裁定。 */
  private async rescheduleDecision<T>(actor:CycleActor,request:{action:"reschedule_prepare";input:RentalCycleReschedulePrepareInput}
    |{action:"reschedule";input:RentalCycleRescheduleInput},check:(tx:CycleTx,row:AgreementRow)=>Promise<T>,
    commit:(tx:CycleTx,row:AgreementRow,verified:T)=>Promise<RentalCycleReceipt>) {
    const result=await this.access.run(actor,async tx=>{
      const {input}=request;
      const row=await this.store.get(tx,actor,input.agreementId,"lock");
      const prior=await this.previous(tx,actor,input.operationId,request);
      if (prior) return prior;
      if (input.planHash!==row.planHash || input.revision>row.revision || !row.orderId || row.status!=="active") throw cycleConflict();
      if (input.revision<row.revision) return this.store.refuse(tx,actor,row,{...request,reason:"revision_changed"});
      let checked:T;
      try { checked=await check(tx,row); }
      catch (error) {
        if (!(error instanceof ConflictException)) throw error;
        return this.store.refuse(tx,actor,row,{...request,reason:"recheck_failed"});
      }
      return commit(tx,row,checked);
    },false,true);
    if (result.state==="rejected") throw cycleRejected(result);
    return result;
  }
  reschedulePrepare(actor:CycleActor,input:RentalCycleReschedulePrepareInput):Promise<RentalCycleReceipt> {
    cyclePermit(actor,CYCLE_MANAGE);
    const request={action:"reschedule_prepare" as const,input};
    return this.rescheduleDecision(actor,request,async (tx,row)=>{
      const {preview,plan,quoteHash}=await prepareCycleReschedule(tx,this.store,actor,row,
        {agreementId:input.agreementId,revision:input.revision,planHash:input.planHash,quoteId:input.quoteId});
      const at=await cycleClock(tx);
      if (!input.operatorConfirmed || preview.sourceHash!==input.sourceHash || Date.parse(preview.expiresAt)<=at.getTime()) throw cycleConflict();
      return {preview,plan,quoteHash,at};
    },async (tx,row,{preview,plan,quoteHash,at})=>{
      const receipt=await this.store.record(tx,actor,request,{state:"committed",action:"reschedule_prepare",operationId:input.operationId,
        agreementId:row.id,revision:row.revision+1,planHash:row.planHash,orderId:row.orderId!,
        proposalId:cycleRescheduleProposalId(row,actor,input.operationId,row.revision+1),
        occurredAt:at.toISOString()},{input,preview,plan,quoteHash},async()=>{});
      return {...receipt,quoteId:preview.quoteId,sourceHash:preview.sourceHash};
    });
  }
  reschedule(actor:CycleActor,input:RentalCycleRescheduleInput):Promise<RentalCycleReceipt> {
    if (!actor.client || !input.acceptTerms) throw new ForbiddenException("请由原客户本人明确确认改期");
    const request={action:"reschedule" as const,input};
    return this.rescheduleDecision(actor,request,(tx,row)=>checkCycleReschedule(tx,this.store,actor,row,input),async (tx,row,verified)=>{
      const {result,at,proposal}=await applyCycleReschedule(tx,this.store,actor,row,verified);
      const receipt=await this.store.record(tx,actor,request,{state:"committed",action:"reschedule",operationId:input.operationId,
        agreementId:row.id,revision:row.revision+1,planHash:row.planHash,orderId:row.orderId!,proposalId:input.proposalId,
        changeId:result.change.id,occurredAt:at.toISOString()},{input},
      ()=>applyCycleBillSchedule(tx,actor,row,proposal.preview.issuedAdjustments));
      return {...receipt,quoteId:proposal.preview.quoteId,sourceHash:proposal.preview.sourceHash};
    });
  }
  detail(actor: CycleActor, id: string): Promise<RentalCycleAgreement> {
    return this.access.run(actor,async tx => {
      const row = await this.store.get(tx,actor,id);
      const termination=row.status==="active" ? {notices:(await cycleTerminations(tx,actor,row)).notices} : undefined;
      if (row.status==="active" && row.plan.enterprisePayer && (actor.client || !cycleAllowed(actor,"rental-os:finance:view"))) {
        const {windows:_,...headers}=await cycleStatementHeaders(tx,this.store,actor,row);
        return {...cycleSummary(row),plan:row.plan,observedAt:(await cycleClock(tx)).toISOString(),confirmedAt:row.confirmedAt?.toISOString(),...headers,termination};
      }
      const state = row.status==="active" ? await cycleBilling(tx,this.store,actor,row,false) : undefined;
      const at = await cycleClock(tx);
      const view: RentalCycleAgreement = { ...cycleSummary(row),plan:row.plan,observedAt:at.toISOString(),bills:[],termination };
      if (!state) return view;
      const financial = !!actor.client || actor.permissions.some(p=>["*","rental-os:finance:view"].includes(p));
      if (state.correction) { view.correction=state.correction; view.corrections=state.corrections; }
      if (state.pendingCorrection && cycleAllowed(actor,CYCLE_RECONCILE) && cycleAllowed(actor,CYCLE_BILL))
        view.pendingCorrection=state.pendingCorrection;
      if (financial) view.funding=state.funding;
      view.confirmedAt=row.confirmedAt?.toISOString(); view.orderStatus=state.orderStatus;
      view.renewals=state.renewals;
      view.reschedules=state.reschedules; view.rescheduleProposal=state.rescheduleProposal;
      view.progress=await cycleProgress(tx,actor,row,state,at,financial);
      if (financial || state.review==="original_changed" || state.review==="original_cancelled") view.review=state.review;
      if (cycleAllowed(actor,CYCLE_RECONCILE)) view.sources=[...state.sources.values()];
      const mayContact=cycleAllowed(actor,CYCLE_CONTACT);
      if (mayContact) view.contacts=[...state.contacts.values()];
      view.bills=state.issued.map(b=>{
        const bill=cycleBillView(state,b,at,mayContact);
        if (financial) return bill;
        const {billId,sequence,issuedRevision,issuedAt,dueAt,amount,issuedAmount,termination}=bill;
        return {billId,sequence,issuedRevision,issuedAt,dueAt,amount,issuedAmount,termination,allocations:[],collected:null,refunded:null,unpaid:null,overdue:null,collection:"unknown" as const};
      });
      if (financial) {
        view.settlement=cycleSettlement(state,view.bills,at);
        if (state.ending) view.settlement.closeout=await cycleCloseout(tx,actor,row,state,at,view.progress);
      }
      const next=state.periods[state.issued.length];
      if (next && (!row.plan.enterprisePayer || state.creditSettlement!==undefined) && cycleAllowed(actor,CYCLE_BILL)
        && cycleIssueState(state,next,at)==="due") view.nextIssue=next.sequence;
      view.reminders=cycleReminders(state,view);
      return view;
    });
  }
  issue(actor:CycleActor,input:RentalCycleIssueInput) {
    cyclePermit(actor,CYCLE_BILL);
    const request={ action:"issue",input }, {tenantId,workspaceId}=actor;
    return this.access.run(actor,async tx=>{
      const {row,prior}=await this.lockedAction(tx,actor,request);
      if (prior) return prior;
      const state=await cycleBilling(tx,this.store,actor,row,true);
      if (row.plan.enterprisePayer && state.creditSettlement===undefined) throw cycleConflict();
      const at=await cycleClock(tx), p=state.periods[state.issued.length];
      if (!p || p.sequence!==input.sequence || cycleIssueState(state,p,at)!=="due")
        throw new ConflictException("未到出账时点或原单与期次需重新核对");
      const id=randomUUID(), revision=row.revision+1;
      return this.store.record(tx,actor,request,{state:"committed",action:"issue",operationId:input.operationId,
        agreementId:row.id,revision,planHash:row.planHash,orderId:state.orderId,sequence:p.sequence,billId:id,occurredAt:at.toISOString()},
        {period:p,quoteHash:row.quoteHash},async()=>{
          await tx.$executeRaw(sql`INSERT INTO rental_cycle_bills ("tenantId","workspaceId","agreementId",id,revision,sequence,
            "orderId","startAt","endAt","issuedAt","dueAt",amount,currency) VALUES (${tenantId},${workspaceId},${row.id},${id},
            ${revision},${p.sequence},${state.orderId},${postgresUtc(new Date(p.startAt))},${postgresUtc(new Date(p.endAt))},
            ${postgresUtc(at)},${postgresUtc(new Date(p.dueAt))},${p.amount},${row.plan.currency})`);
        });
    },false,true);
  }
  correct(actor:CycleActor,input:RentalCycleCorrectInput) {
    cyclePermit(actor,CYCLE_BILL);
    cyclePermit(actor,CYCLE_RECONCILE);
    const request={action:"correct",input};
    return this.access.run(actor,async tx=>{
      const {row,prior}=await this.lockedAction(tx,actor,request);
      if (prior) return prior;
      const state=await cycleBilling(tx,this.store,actor,row,true);
      const pending=state.pendingCorrection,at=await cycleClock(tx);
      if (!pending || input.confirmed!==true || pending.changeId!==input.changeId
        || pending.sourceHash!==input.sourceHash || at.getTime()<Date.parse(pending.appliedAt)
        || state.funding.pending || state.pendingRenewal) throw cycleConflict();
      const {sourceHash, ...change}=pending;
      // 只追加同一协议的修订与收据。既不改旧账单，也不向原订单重复追加费用、实退或券调整。
      return this.store.record(tx,actor,request,{state:"committed",action:"correct",operationId:input.operationId,
        agreementId:row.id,revision:row.revision+1,planHash:row.planHash,orderId:state.orderId,
        changeId:change.changeId,occurredAt:at.toISOString()},{input,change},async()=>{});
    },false,true);
  }
  async contact(actor:CycleActor,input:RentalCycleContactInput) {
    cyclePermit(actor,CYCLE_CONTACT);
    const request={action:"contact" as const,input};
    const result=await this.access.run(actor,async tx=>{
      const prior=await this.previous(tx,actor,input.operationId,request);
      if (prior) return prior;
      // 原协议锁串行不同操作号；原订单锁内重取资金和待入账事实。只记已发生的沟通，不触发发送。
      const row=await this.store.get(tx,actor,input.agreementId,"lock");
      const recorded=await this.previous(tx,actor,input.operationId,request);
      if (recorded) return recorded;
      if (input.planHash!==row.planHash || input.revision>row.revision) throw cycleConflict();
      const state=await cycleBilling(tx,this.store,actor,row,true);
      const bill=state.issued.find(b=>b.id===input.billId);
      if (!bill || bill.revision>input.revision) throw cycleConflict();
      const original=cycleBillProjection(bill,state.reschedules.filter(r=>r.appliedRevision<=input.revision).at(-1),false);
      if (original.stopped || contactKey(state.orderId,original)!==input.reminderId) throw cycleConflict();
      const at=await cycleClock(tx), current=cycleBillView(state,bill,at,true);
      const reason=input.revision!==row.revision?"revision_changed":current.collection==="settled"?"bill_settled":
        state.contacts.has(bill.id)?"already_contacted":undefined;
      if (reason) return this.store.refuse(tx,actor,row,{...request,reason});
      if (!current.contactReminderId || current.contactReminderId!==input.reminderId || !current.overdue || !current.unpaid)
        throw new ConflictException("本期欠款、跟进记录或收款依据已变化，请核对原账单");
      return this.store.record(tx,actor,request,{state:"committed",action:"contact",agreementId:row.id,revision:row.revision+1,
        planHash:row.planHash,operationId:input.operationId,orderId:state.orderId,billId:bill.id,sequence:bill.sequence,occurredAt:at.toISOString()},
        {input,unpaidAtContact:current.unpaid},async()=>{});
    },false,true);
    if (result.state==="rejected") throw cycleRejected(result);
    return result;
  }
  allocate(actor:CycleActor,input:RentalCycleAllocateInput) {
    cyclePermit(actor,CYCLE_RECONCILE);
    const request={action:"allocate",input}, {tenantId,workspaceId}=actor;
    return this.access.run(actor,async tx=>{
      const {row,prior}=await this.lockedAction(tx,actor,request);
      if (prior) return prior;
      const state=await cycleBilling(tx,this.store,actor,row,true);
      const source=state.sources.get(input.sourceId), bill=state.issued.find(b=>b.id===input.billId), at=await cycleClock(tx);
      if (!source || !bill || source.sourceHash!==input.sourceHash || source.remaining<input.amount || state.funding.pending
        || source.reversedAt || (source.kind!=="refund" && (state.review==="original_cancelled" || state.review==="original_changed"))
        || Date.parse(source.occurredAt)>at.getTime()) throw cycleConflict();
      const current=cycleBillView(state,bill,at);
      // 新核销不能将已停止的未来期变成已履行。原来已分配的款项仍允许沿同一原款核实实退。
      if (source.kind!=="refund" && (bill.stopped || state.ending && (!state.closing || state.closing.cutoff>at
        || state.feeReviewPending!==false || current.termination==="stopped"))) throw cycleConflict();
      if (current.allocations.some(a=>a.sourceId===source.sourceId) || current.collected===null || current.refunded===null)
        throw cycleConflict();
      const net=sumMoney([current.collected,current.corporateApplied ?? 0,-current.refunded]);
      if (source.kind==="refund" && (!source.paymentSourceId ||
        (state.appliedPayments.get(bill.id)?.get(source.paymentSourceId) ?? 0)<input.amount))
        throw new ConflictException("退款必须对应本期已核销的同一笔原收款，且不得超过其剩余分配额");
      if ((source.kind!=="refund" ? sumMoney([current.amount,-net]) : net)<input.amount)
        throw new ConflictException("分配金额超过本期剩余租金或已收金额");
      const id=randomUUID(), revision=row.revision+1;
      return this.store.record(tx,actor,request,{state:"committed",action:"allocate",operationId:input.operationId,
        agreementId:row.id,revision,planHash:row.planHash,orderId:state.orderId,sequence:bill.sequence,billId:bill.id,
        allocationId:id,occurredAt:at.toISOString()},input,async()=>{
          await tx.$executeRaw(sql`INSERT INTO rental_cycle_allocations ("tenantId","workspaceId",id,"agreementId",revision,"billId",
            "sourceKind","sourceId","sourceHash",amount,"allocatedAt") VALUES (${tenantId},${workspaceId},${id},${row.id},${revision},
            ${bill.id},${source.kind},${source.sourceId},${source.sourceHash},${input.amount},${postgresUtc(at)})`);
        });
    },false,true);
  }
}
