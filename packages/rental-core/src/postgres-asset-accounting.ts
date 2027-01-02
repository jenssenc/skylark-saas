/** 经营期间一律重读原范围与来源。按空间串行核对版本，成本实付和月结只追加至同一业务事务。 */
import { BadRequestException, ConflictException, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RequestIdentity } from "@rental-os/platform-server/request-identity";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ASSET_ACCOUNTING_VIEW, ASSET_ACCOUNTING_EXPORT, ASSET_DEPRECIATION_VIEW, ASSET_PERIOD_WRITES, ASSET_PERIOD_ACTIONS,
  assetPeriodCommand, assetPeriodTarget, periodMonth, type AssetPeriodAction, type AssetPeriodCommand, type AssetPeriodTarget,
  type AssetPeriodReceipt } from "./asset-accounting-period";
import { accountingSources, accountingSourcesByTarget, accountingWorkBasis, type AccountingSources, type AccountingScope } from "./postgres-asset-accounting-sources";
import { readPartnerCostsByTarget } from "./postgres-partner-costs";
import { readDispatchCostsByTarget } from "./postgres-dispatch-cost-accounting";
import { accountingGapSource } from "./asset-accounting-gaps";
import { addAccountingMonths, periodInstant } from "./asset-depreciation";
import { lotReportProjection, parseReport, reportResult, reportRow, reportTargets } from "./postgres-asset-report";
import type { AssetReportRow } from "./asset-accounting-report";
import { projectStatement, recordPeriod, statement, type PeriodAccess, type PeriodEvent } from "./asset-accounting-statement";
import { accountingCutoffAt, type AccountingSourceChange } from "./postgres-asset-accounting-cutoff";
import { readAccountingRentalHandovers } from "./postgres-asset-accounting-handovers";
import { assetUtilizationBounds, type AssetUtilizationWindow } from "./asset-utilization";
import { ACQUISITION_COST_VIEW } from "./acquisition-cost-basis";
import { ACQUISITION_READ_CODES } from "./asset-acquisitions";
import { RENTAL_REVENUE_VIEW } from "./order-rent-basis";
import { PARTNER_PAY, PARTNER_SETTLE, PARTNER_VIEW } from "./partner-assets";
import { RENT_CASH_FINANCE_READ } from "./confirmed-rent-cash";
import { ASSET_EXIT_READ_CODES, ASSET_EXIT_CASH } from "./asset-exit";
import { assertAssetPaymentReferenceAvailable } from "./postgres-asset-exit-storage";
import { ASSET_PROFILE_READ_CODES } from "./asset-operating-profile";
import { LOT_READ_CODES } from "./operating-lots";
import { isValidTimeZone } from "./business-day";
import { requestFingerprint } from "./postgres-idempotency";
import { lockRentalBusinessTenant } from "./postgres-business-fence";
import { RENTAL_INDUSTRY_FEATURES, requireRentalIndustryEntitlement } from "./industry-entitlements";
import type { RentalCoreFactContacts, RentalCoreFactStorage, RentalCoreFactTransaction } from "./core-fact-storage";

const forbidden = () => new ForbiddenException("缺少资产、成本、原交易或经营期间的当前权限");
const invalid = () => new ServiceUnavailableException("经营期间版本与原办理记录不一致");
function sourceAuthority(identity: Partial<RequestIdentity> | undefined, tenantId: string, workspaceId: string,
  target: Pick<AssetPeriodTarget,"kind">) {
  const any = (codes: readonly string[]) => !!identity?.permissions?.some(code => code === "*" || codes.includes(code));
  if (!workspaceId || !identity?.userId || identity.isSaasAdmin || identity.tenantId !== tenantId || identity.workspaceId !== workspaceId
    || !["operator","staff"].includes(identity.audience ?? "") || !Array.isArray(identity.permissions)
    || !any([ASSET_ACCOUNTING_VIEW]) || !any([ACQUISITION_COST_VIEW]) || !any(ACQUISITION_READ_CODES)
    || !any(["rental-core:asset:view","rental-core:asset:manage"]) || !any(RENT_CASH_FINANCE_READ)
    || !any([ASSET_EXIT_READ_CODES[0], ASSET_EXIT_CASH]) || !any(target.kind === "asset" ? ASSET_PROFILE_READ_CODES : LOT_READ_CODES)) throw forbidden();
  return { actor: identity.userId, audience: identity.audience, any };
}
export function periodAuthority(identity: Partial<RequestIdentity> | undefined, tenantId: string, workspaceId: string,
  target: Pick<AssetPeriodTarget,"kind">, action?: AssetPeriodAction) {
  const { actor, audience, any } = sourceAuthority(identity, tenantId, workspaceId, target);
  if (target.kind === "asset" && ![RENTAL_REVENUE_VIEW,"rental-os:order:view","rental-core:maintenance:view"].every(code => any([code]))) throw forbidden();
  const depreciation = any([ASSET_DEPRECIATION_VIEW]);
  const actions = ASSET_PERIOD_ACTIONS.filter(value => audience === "operator" && any([ASSET_PERIOD_WRITES[value]])
    && (depreciation || !["close","adjust","depreciation"].includes(value)));
  if (action && !actions.includes(action)) throw forbidden();
  const access: PeriodAccess = { actions, depreciation, exportable: any([ASSET_ACCOUNTING_EXPORT]) };
  return { actor, access };
}
function leaseWorkAuthority(identity: Partial<RequestIdentity> | undefined, tenantId: string, workspaceId: string,
  target: Pick<AssetPeriodTarget,"kind">) {
  const { actor, audience, any } = sourceAuthority(identity, tenantId, workspaceId, target);
  if (audience !== "operator" || identity?.staffApi || !any([PARTNER_VIEW]) || !any([PARTNER_SETTLE, PARTNER_PAY])
    || !any(["rental-core:maintenance:view"])) throw forbidden();
  const access: PeriodAccess = { actions: [], depreciation: false, exportable: false };
  return { actor, access };
}
function checkSourceBatch(tx: RentalCoreFactTransaction, kind: "asset" | "lot", ids: readonly string[]) {
  if (!tx || "$transaction" in tx) throw new BadRequestException("经营来源须沿调用方原事务读取");
  if (kind !== "asset" && kind !== "lot" || !Array.isArray(ids) || ids.length > 100
    || ids.some(id => !assetPeriodTarget.safeParse({ kind, id }).success))
    throw new BadRequestException("一次最多核对一百个有效经营对象");
}
type EventRow = Pick<PeriodEvent,"id"|"revision"|"recordedBy"> & { kind: AssetPeriodTarget["kind"]; targetId: string; recordedAt: Date; operationId: string; action: string;
  month: string; closedMonth: string | null; adjustmentMonth: string | null; paymentLine: string | null; body: unknown };
const lineOf = (input: AssetPeriodCommand) => "reference" in input ? input.reference : null;
type OperatingBasis = { scope: AccountingScope; facts: Awaited<ReturnType<typeof accountingSources>>;
  events: PeriodEvent[]; access: PeriodAccess; changedAfterCutoff: boolean;
  /** 仅当前请求内使用，按同一授权快照判断来源修订或未知。晚登业务仍以 facts 的原发生及登记时点核对。 */
  changedAfter(cutoffAt: string): boolean };
async function history(tx: RentalCoreFactTransaction, scope: AccountingScope): Promise<PeriodEvent[]> {
  return (await histories(tx, scope, scope.target.kind, [scope.target.id])).get(scope.target.id)!;
}
async function histories(tx: RentalCoreFactTransaction, scope: Omit<AccountingScope, "target">, kind: AssetPeriodTarget["kind"], ids: readonly string[]) {
  const { tenantId, workspaceId } = scope;
  const results = new Map(ids.map(id => [id, [] as PeriodEvent[]]));
  if (!ids.length) return results;
  const rows = await tx.$queryRaw<EventRow[]>(sql`SELECT * FROM rental_asset_accounting_events WHERE "tenantId"=${tenantId}
    AND "workspaceId"=${workspaceId} AND kind=${kind}
    AND "targetId" IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(ids)} AS JSONB))) ORDER BY "targetId",revision`);
  for (const row of rows) {
    const events = results.get(row.targetId), target = { kind, id: row.targetId };
    if (!events || row.kind !== kind) throw invalid();
    const { event, fingerprint } = row.body as { event?: PeriodEvent; fingerprint?: string } ?? {};
    if (!event || !assetPeriodCommand.safeParse(event.input).success || fingerprint !== requestFingerprint({ tenantId, workspaceId, target, event })
      || row.revision !== events.length + 1 || row.revision !== event.revision || row.id !== event.id || row.recordedBy !== event.recordedBy
      || row.recordedAt.toISOString() !== event.recordedAt || row.action !== event.input.action || row.operationId !== event.input.operationId
      || row.month !== event.input.month || row.closedMonth !== (row.action === "close" ? row.month : null)
      || row.paymentLine !== lineOf(event.input) || row.adjustmentMonth !== (event.input.action === "adjust" ? event.input.adjustmentMonth : null)
      || !!event.snapshot !== (row.action === "close" || row.action === "adjust") || !!event.policy !== (row.action === "depreciation")
      || !!event.differences !== (row.action === "adjust")) throw invalid();
    events.push(event);
  }
  return results;
}
export class RentalAssetAccountingRepository<Tx extends RentalCoreFactTransaction> {
  constructor(private readonly store: RentalCoreFactStorage<Tx>, private readonly contacts: RentalCoreFactContacts<Tx>,
    private readonly dependencies: AccountingSources<Tx>) {}
  private async context(tx: Tx, tenantId: string, target: Pick<AssetPeriodTarget,"kind">, action?: AssetPeriodAction,
    authority = periodAuthority) {
    const identity = structuredClone(this.contacts.getRequestIdentity()) as Partial<RequestIdentity> | undefined;
    const workspaceId = this.contacts.getRequestWorkspaceId() ?? "", locations = structuredClone(this.contacts.getRequestLocationIds());
    const dataScope = this.contacts.getRequestDataScope();
    const { actor, access } = authority(identity, tenantId, workspaceId, target, action);
    const assertCurrent = () => {
      if (!isDeepStrictEqual(identity,this.contacts.getRequestIdentity())
        || this.contacts.getRequestUserId() !== actor || this.contacts.getRequestWorkspaceId() !== workspaceId
        || !isDeepStrictEqual(locations,this.contacts.getRequestLocationIds()) || this.contacts.getRequestDataScope() !== dataScope) throw forbidden();
    };
    const current = async () => {
      if (await this.contacts.resolveWorkspaceId(tx,tenantId) !== workspaceId) throw forbidden();
      assertCurrent();
    };
    await current();
    await requireRentalIndustryEntitlement(this.contacts.industryEntitlement, tx, { tenantId,workspaceId }, RENTAL_INDUSTRY_FEATURES.assetLifecycle);
    return { workspaceId, actor, access, locations, dataScope, current, assertCurrent };
  }
  private async preview(tx: Tx, tenantId: string, target: AssetPeriodTarget, month: string, action?: AssetPeriodAction, exporting = false) {
    if (!assetPeriodTarget.safeParse(target).success) throw new BadRequestException("经营对象无效");
    if (!periodMonth.safeParse(month).success) throw new BadRequestException("经营月份格式为 YYYY-MM");
    if (action) await lockRentalBusinessTenant(tx,tenantId);
    const { workspaceId,actor,access,locations,dataScope,current } = await this.context(tx,tenantId,target,action);
    if (exporting && !access.exportable) throw forbidden();
    if (action) {
      const locked = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM business_workspaces WHERE "tenantId"=${tenantId} AND id=${workspaceId} FOR UPDATE`);
      if (locked.length !== 1) throw forbidden();
    }
    const zone = await this.timeZone(tx,tenantId,workspaceId,!!action);
    const scope: AccountingScope = { tenantId, workspaceId, actor, locations, own: dataScope === "own", target, zone };
    const observedAt = new Date().toISOString();
    const { events, facts } = await this.inputs(tx,scope,!!action,observedAt);
    const view = statement(scope, facts, events, month, observedAt, access);
    await current();
    return { scope, current, facts, events, view };
  }
  private async timeZone(tx: Tx, tenantId: string, workspaceId: string, lock: boolean) {
    const settings = await tx.$queryRaw<{ zone: string }[]>(sql`SELECT settings #>> '{calendar,timeZone}' AS zone
      FROM rental_tenant_business_settings WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} ${lock ? sql`FOR SHARE` : sql``}`);
    const zone = settings[0]?.zone;
    if (settings.length !== 1 || !zone || !isValidTimeZone(zone)) throw new ConflictException("经营核算需要明确有效的营业时区");
    return zone;
  }
  /** 上游原件在本批订单和工单完成授权后读取。运输只归原确认份额，分成不循环进入合作计费。 */
  private async partnerCosts(tx: Tx, scope: Omit<AccountingScope, "target">, kind: AssetPeriodTarget["kind"],
    targets: Map<string, OperatingBasis["facts"]>, observedAt: string, cutoffAt?: string) {
    const transport = await readDispatchCostsByTarget(tx, this.contacts, scope, this.dependencies, kind, targets, observedAt, cutoffAt);
    for (const [id, basis] of transport) {
      const facts = targets.get(id);
      if (!facts) throw invalid();
      facts.transportCosts = basis;
      facts.costs.push(...basis.costs);
      facts.entries.push(...basis.entries);
      facts.revisions.push(...basis.versions);
      facts.sourceLocations.push(...basis.locations);
      const issues = new Map<string, typeof basis.gaps>();
      for (const issue of basis.gaps) {
        facts.gaps.add(issue.code);
        const rows = issues.get(issue.code) ?? [];
        rows.push(issue);
        issues.set(issue.code, rows);
      }
      for (const [code, rows] of issues) facts.gapSources.push(accountingGapSource(code, rows, scope.zone));
    }
    const costs = await readPartnerCostsByTarget(tx, this.contacts, scope, kind, targets, observedAt);
    for (const [id, basis] of costs) {
      const facts = targets.get(id);
      if (!facts) throw invalid();
      facts.partnerCosts = basis;
      facts.revisions.push(basis.version);
      for (const { month, throughMonth, code, recordedAt } of basis.gaps) {
        facts.gaps.add(code);
        if (!month) continue;
        facts.gapSources.push(accountingGapSource(code, [{ id, revision: basis.version, recordedAt,
          from: periodInstant(month, scope.zone), until: periodInstant(addAccountingMonths(throughMonth ?? month, 1), scope.zone) }], scope.zone, "cash"));
      }
    }
  }
  private async inputs(tx: Tx, scope: AccountingScope, lock: boolean, observedAt: string) {
    const events = await history(tx,scope);
    const facts = await accountingSources(tx,scope,this.dependencies,lock,observedAt);
    await this.partnerCosts(tx, scope, scope.target.kind, new Map([[scope.target.id, facts]]), observedAt);
    if (events.some(row => row.currency !== facts.currency || row.zone !== scope.zone))
      throw new ConflictException("原经营币种或时区已变化，须先核对既有期间");
    return { events, facts };
  }
  /** 合作域入口核合作权益、原实物和签退。原号恢复仅复核工单读权，不把关闭合作权益当作原收据失效。 */
  async leaseWorkBasis(tx: Tx, tenantId: string, kind: "asset" | "lot", ids: readonly string[]) {
    checkSourceBatch(tx, kind, ids);
    const { workspaceId, actor, locations, dataScope, current } = await this.context(tx, tenantId, { kind }, undefined, leaseWorkAuthority);
    const zone = await this.timeZone(tx, tenantId, workspaceId, false);
    const scope = { tenantId, workspaceId, actor, locations, own: dataScope === "own", zone };
    const rows = await accountingWorkBasis(tx, scope, this.dependencies, kind, [...new Set(ids)]);
    await current();
    return new Map([...rows].map(([id, facts]) => [id, { scope, facts }]));
  }
  /** 内部联查沿调用方原事务。facts/events 是当前已核版，先核 changedAfter，再按发生与登记时点选择口径。
   * lotCostBasis 标识原根成本，inheritedPayments 标识承接原款。跨父子追溯按原份额与现金编号核对。 */
  async operatingBasis(tx: Tx, tenantId: string, kind: "asset" | "lot", ids: readonly string[],
    observedAt: string): Promise<Map<string, OperatingBasis>> {
    checkSourceBatch(tx, kind, ids);
    const cutoff = accountingCutoffAt(observedAt);
    const { workspaceId, actor, access, locations, dataScope, current, assertCurrent } = await this.context(tx, tenantId, { kind });
    const zone = await this.timeZone(tx, tenantId, workspaceId, false);
    const snapshotAt = new Date().toISOString();
    const scope = { tenantId, workspaceId, actor, locations, own: dataScope === "own", zone };
    const targets = [...new Set(ids)], changedTargets = new Set<string>(), changes = new Map<string, AccountingSourceChange>();
    const eventsByTarget = await histories(tx, scope, kind, targets);
    // 实物余量与当前来源同版核验，登记截止另作批量比较，供调用方识别历史是否仍可证明。
    const factsByTarget = await accountingSourcesByTarget(tx, scope, this.dependencies, kind, targets, snapshotAt,
      { observedAt: new Date(cutoff).toISOString(), changedTargets, changes });
    await this.partnerCosts(tx, scope, kind, factsByTarget, snapshotAt, new Date(cutoff).toISOString());
    const result = new Map<string, OperatingBasis>();
    for (const id of targets) {
      const facts = factsByTarget.get(id), events = eventsByTarget.get(id);
      const change = changes.get(id);
      if (!facts || !events || !change) throw invalid();
      if (events.some(row => row.currency !== facts.currency || row.zone !== zone))
        throw new ConflictException("原经营币种或时区已变化，须先核对既有期间");
      let latestAt = change.latestAt, unknown = change.unknown;
      if (facts.transportCosts?.changedAt) latestAt = Math.max(latestAt, Date.parse(facts.transportCosts.changedAt));
      else if (facts.transportCosts?.gaps.length) unknown = true;
      if (facts.partnerCosts) {
        if (!facts.partnerCosts.changedAt) unknown = true;
        else latestAt = Math.max(latestAt, Date.parse(facts.partnerCosts.changedAt));
      }
      for (const event of events) {
        const at = Date.parse(event.recordedAt);
        if (!Number.isFinite(at)) unknown = true;
        else latestAt = Math.max(latestAt, at);
      }
      const changedAfter = (cutoffAt: string) => {
        assertCurrent();
        const at = accountingCutoffAt(cutoffAt, Date.parse(snapshotAt));
        return unknown || latestAt > at;
      };
      result.set(id, { scope: { ...scope, target: { kind, id } }, facts, events, access,
        changedAfterCutoff: changedAfter(observedAt), changedAfter });
    }
    await current();
    return result;
  }
  /** 与固定经营输入同一截止。后来登记的折旧政策、回款或交接不能用于补齐当时的残值。 */
  async periodAt(tx: Tx, tenantId: string, target: AssetPeriodTarget, month: string, asOf: string) {
    if (!assetPeriodTarget.safeParse(target).success || !periodMonth.safeParse(month).success)
      throw new BadRequestException("经营对象或月份无效");
    const basis = (await this.operatingBasis(tx, tenantId, target.kind, [target.id], asOf)).get(target.id);
    if (!basis || basis.changedAfterCutoff) return null;
    return statement(basis.scope, basis.facts, basis.events, month, asOf, basis.access);
  }
  /** 原出租交接按需读取，调用方继续以原组合身份与逐版成员核对；本口不认定组套成交。 */
  async rentalHandovers(tx: Tx, tenantId: string, kind: "asset" | "lot", ids: readonly string[], window: AssetUtilizationWindow) {
    if (!tx || "$transaction" in tx) throw new BadRequestException("出租交接须沿调用方原事务读取");
    if (kind !== "asset" && kind !== "lot" || !Array.isArray(ids) || ids.length > 100
      || ids.some(id => !assetPeriodTarget.safeParse({ kind, id }).success))
      throw new BadRequestException("一次最多核对一百个有效经营对象");
    try { assetUtilizationBounds(window); }
    catch { throw new BadRequestException("出租交接期间及观察时点须含有效时区且先后完整"); }
    if (Date.parse(window.asOf) > Date.now()) throw new BadRequestException("不能在未来观察出租交接");
    const { workspaceId, actor, locations, dataScope, current } = await this.context(tx, tenantId, { kind });
    const zone = await this.timeZone(tx, tenantId, workspaceId, false);
    const scope = { tenantId, workspaceId, actor, locations, own: dataScope === "own", zone };
    const result = await readAccountingRentalHandovers(tx, this.contacts, scope, this.dependencies, kind, [...new Set(ids)], window);
    await current();
    return result;
  }
  report(tenantId: string, value: unknown, exporting: boolean) {
    const input = parseReport(value,exporting);
    return this.store.$transaction(async tx => {
      const { workspaceId,actor,access,locations,dataScope,current } = await this.context(tx,tenantId,input.filter);
      if (exporting && !access.exportable) throw forbidden();
      const zone = await this.timeZone(tx,tenantId,workspaceId,false), observedAt = new Date().toISOString();
      const scope = { tenantId,workspaceId,actor,locations,own: dataScope === "own",zone };
      const targets = await reportTargets(tx,scope,input.filter,"period");
      if (targets.length > 1000 || targets.length * input.months.length > 12000)
        throw new ConflictException("一次最多核对一千个经营对象、一万二千个对象月，请缩小范围");
      const { kind, basis, targetId } = input.filter;
      const rows: AssetReportRow[] = [], versions: string[] = [];
      for (let offset = 0; offset < targets.length; offset += 100) {
        const batch = targets.slice(offset, offset + 100), ids = batch.map(target => target.id);
        const eventsByTarget = await histories(tx, scope, kind, ids);
        const sourcesByTarget = await accountingSourcesByTarget(tx, scope, this.dependencies, kind, ids, observedAt);
        await this.partnerCosts(tx, scope, kind, sourcesByTarget, observedAt);
        for (const target of batch) {
          const subject = { ...scope,target };
          // 各块沿同一快照和观察时点，单个对象的所有月份复用同版来源。
          const events = eventsByTarget.get(target.id), facts = sourcesByTarget.get(target.id);
          if (!events || !facts) throw invalid();
          if (events.some(row => row.currency !== facts.currency || row.zone !== zone))
            throw new ConflictException("原经营币种或时区已变化，须先核对既有期间");
          const project = kind === "lot" && !targetId ? lotReportProjection(facts) : reportRow;
          for (const month of input.months) {
            const { view, adjustmentPending } = projectStatement(subject,facts,events,month,observedAt,access,
              basis === "recorded" ? "recorded" : "service");
            const row = project(view, basis, adjustmentPending);
            if (!row) continue;
            rows.push(row);
            versions.push(kind === "lot" && !targetId
              ? requestFingerprint([view.previewToken, row.version, row.amounts, row.taxBasis, row.gaps]) : view.previewToken);
          }
        }
        await current();
      }
      await current();
      return reportResult(scope,input,rows,versions,access.exportable,observedAt,access.depreciation);
    }, { isolationLevel: "RepeatableRead", timeout: 120_000 });
  }
  read(tenantId: string, target: AssetPeriodTarget, month: string, exporting: boolean, token?: string) {
    return this.store.$transaction(async tx => {
      const { view } = await this.preview(tx,tenantId,target,month,undefined,exporting);
      if (exporting && (!token || token !== view.previewToken)) throw new ConflictException("导出范围或原件版本已变化，请重新核对");
      return view;
    }, { isolationLevel: "RepeatableRead" });
  }
  verifyReceipt(tenantId: string, receipt: Exclude<AssetPeriodReceipt,{ status: "unknown" }>) {
    return this.store.$transaction(async tx => {
      const { target,action,operationId } = receipt;
      if (!assetPeriodTarget.safeParse(target).success) throw new BadRequestException("经营对象无效");
      const { workspaceId,actor,current } = await this.context(tx,tenantId,target,action);
      if (target.kind === "asset") await this.dependencies.profiles.accountingSource(tx,tenantId,target.id,false);
      else await this.dependencies.lots.exitSource(tx,tenantId,target.id,false);
      const rows = await tx.$queryRaw<{ id: string; revision: number; action: string; targetId: string; kind: string }[]>(sql`
        SELECT id,revision,action,"targetId",kind FROM rental_asset_accounting_events WHERE "tenantId"=${tenantId}
        AND "workspaceId"=${workspaceId} AND "recordedBy"=${actor} AND "operationId"=${operationId}`);
      await current();
      return receipt.status === "rejected" ? rows.length === 0 : rows.length === 1 && rows[0].id === receipt.eventId
        && rows[0].revision === receipt.revision && rows[0].action === action && rows[0].targetId === target.id && rows[0].kind === target.kind;
    }, { isolationLevel: "RepeatableRead" });
  }
  async command(tx: Tx, tenantId: string, target: AssetPeriodTarget, input: AssetPeriodCommand) {
    const parsed = assetPeriodCommand.safeParse(input);
    if (!parsed.success || !isDeepStrictEqual(parsed.data,input)) throw new BadRequestException("请核对经营操作和原件");
    const { scope, current, facts, events, view } = await this.preview(tx,tenantId,target,input.month,input.action);
    const { workspaceId, actor } = scope;
    const event = recordPeriod(scope,facts,events,view,input,randomUUID());
    // 期间与处置分表记录。持有同一空间锁时核查两边，避免一张资金凭证行重复入账。
    if ("reference" in input) await assertAssetPaymentReferenceAvailable(tx, tenantId, workspaceId, input.reference);
    const { id,revision,recordedAt } = event, { action,operationId,month } = input;
    const body = { event, fingerprint: requestFingerprint({ tenantId,workspaceId,target,event }) };
    const count = await tx.$executeRaw(sql`INSERT INTO rental_asset_accounting_events
      (id,"tenantId","workspaceId",kind,"targetId",revision,action,month,"closedMonth","adjustmentMonth","operationId","recordedBy","recordedAt","paymentLine",body)
      VALUES (${id},${tenantId},${workspaceId},${target.kind},${target.id},${revision},${action},${month},${action === "close" ? month : null},
        ${action === "adjust" ? input.adjustmentMonth : null},${operationId},${actor},${new Date(recordedAt)},${lineOf(input)},${JSON.stringify(body)}::jsonb)
      ON CONFLICT DO NOTHING`);
    if (count !== 1) throw new ConflictException("经营版本已更新、原支付凭证行已使用或该期间已结，请先核对原操作");
    await current();
    return { revision, eventId: id };
  }
}
