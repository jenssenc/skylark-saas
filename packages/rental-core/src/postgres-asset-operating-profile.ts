/** 经营资料独立版本链；沿原资产可见性和 Tenant/空间/资产锁提交，历史不会由当前资料回填。 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { isDeepStrictEqual } from "node:util";
import type { RequestIdentity } from "@rental-os/platform-server/request-identity";
import type { RentalCoreFactContacts, RentalCoreFactStorage, RentalCoreFactTransaction } from "./core-fact-storage";
import { lockRentalBusinessTenant } from "./postgres-business-fence";
import { postgresUtc } from "./postgres-utc";
import { retainPartnerProfile } from "./postgres-partner-custody";
import { RENTAL_INDUSTRY_FEATURES, requireRentalIndustryEntitlement } from "./industry-entitlements";
import { readAssetRegistrationSource, readAssetRegistrationSources } from "./postgres-asset-receiving-sources";
import { ACQUISITION_COST_VIEW } from "./acquisition-cost-basis";
import { ACQUISITION_READ_CODES } from "./asset-acquisitions";
import type { ReceiptCostRecord, SerializedAcquisitionCost } from "./receipt-costs";
import { readAssetRentalLineage } from "./postgres-asset-rental-lineage";
import { exitedQuantity, exitHandoverTotals, type AssetExitSubject } from "./postgres-asset-exit-facts";
import { AssetRentalLineageQuerySchema, type RentalAssetRentalLineageQuery } from "./asset-rental-lineage";
import { ASSET_PROFILE_READ_CODES, AssetOperatingProfileSchema, AssetOperatingProfileEventSchema,
  SaveAssetOperatingProfileSchema, assetProfileId, type RentalAssetOperatingProfile,
  type RentalAssetOperatingProfileView, type SaveRentalAssetOperatingProfile } from "./asset-operating-profile";

export function assertAssetProfileAuthority(identity: Partial<RequestIdentity> | undefined, tenantId: string, workspaceId: string, write = false) {
  const codes: readonly string[] = write ? ["rental-core:asset:profile:manage"] : ASSET_PROFILE_READ_CODES;
  if (!identity?.userId || identity.tenantId !== tenantId || identity.workspaceId !== workspaceId || !workspaceId
    || identity.isSaasAdmin || !["operator", "staff"].includes(identity.audience ?? "") || !Array.isArray(identity.permissions)
    || !codes.some(code => identity.permissions!.includes(code)) && !identity.permissions.includes("*"))
    throw new ForbiddenException("当前身份缺少资产经营档案权限");
  return identity.userId;
}
type Row = { tenantId: string; workspaceId: string; assetId: string; revision: number; body: unknown };
type MemberAsset = { id: string; tenantId: string; workspaceId: string; assetNo: string; itemGroupId: string;
  locationId: string; itemGroup: { inventoryMode: string } };
type AcquisitionLink = { id: string; acquisitionId: string; quantity: number };
const decode = (body: unknown) => typeof body === "string" ? JSON.parse(body) as unknown : body;
export class RentalAssetOperatingProfileRepository<Tx extends RentalCoreFactTransaction> {
  constructor(private readonly store: RentalCoreFactStorage<Tx>, private readonly contacts: RentalCoreFactContacts<Tx>,
    private readonly assetWhere: (tx: Tx, tenantId: string, workspaceId: string, assetId: string | string[]) => Promise<Prisma.RentalAssetWhereInput>) {}
  private scope(tx: Tx, tenantId: string, assetId: string, write: boolean) {
    if (!assetProfileId.safeParse(assetId).success) throw new BadRequestException("资产引用无效");
    const identity = structuredClone(this.contacts.getRequestIdentity()) as Partial<RequestIdentity> | undefined;
    const workspaceId = this.contacts.getRequestWorkspaceId() ?? "", locations = structuredClone(this.contacts.getRequestLocationIds());
    const dataScope = this.contacts.getRequestDataScope();
    const actor = assertAssetProfileAuthority(identity, tenantId, workspaceId, write);
    const assertCurrent = () => {
      assertAssetProfileAuthority(this.contacts.getRequestIdentity() as Partial<RequestIdentity>, tenantId, workspaceId, write);
      if (!isDeepStrictEqual(identity, this.contacts.getRequestIdentity()) || !isDeepStrictEqual(locations, this.contacts.getRequestLocationIds())
        || actor !== this.contacts.getRequestUserId() || dataScope !== this.contacts.getRequestDataScope()
        || workspaceId !== this.contacts.getRequestWorkspaceId()) throw new ForbiddenException("资产经营档案身份或范围已变化");
    };
    const current = async () => {
      assertCurrent();
      const resolved = await this.contacts.resolveWorkspaceId(tx, tenantId);
      assertCurrent();
      if (resolved !== workspaceId) throw new ForbiddenException("资产经营档案身份或范围已变化");
    };
    return { workspaceId, actor, current };
  }
  private async asset(tx: Tx, tenantId: string, workspaceId: string, assetId: string) {
    const asset = await tx.rentalAsset.findFirst({ where: { id: assetId, tenantId, workspaceId,
      AND: [await this.assetWhere(tx, tenantId, workspaceId, assetId)] },
      include: { itemGroup: { select: { inventoryMode: true } }, location: { select: { name: true } } } });
    return this.assetResult(asset, tenantId, workspaceId, assetId);
  }
  private assetResult<T extends MemberAsset>(asset: T | null, tenantId: string, workspaceId: string, assetId: string): T {
    if (!asset || asset.id !== assetId || asset.tenantId !== tenantId || asset.workspaceId !== workspaceId) throw new NotFoundException("资产不在当前经营档案范围");
    if (asset.itemGroup.inventoryMode !== "SERIALIZED") throw new ConflictException("经营档案当前仅支持有单件身份的资产，批次来源尚未接入");
    return asset;
  }
  private assetIds(tx: Tx, ids: readonly string[]) {
    if (!tx || "$transaction" in tx) throw new ServiceUnavailableException("资产批读须使用调用方的原事务");
    if (!Array.isArray(ids) || ids.length > 1000 || Array.from(ids).some(id => !assetProfileId.safeParse(id).success))
      throw new BadRequestException("资产批量引用无效，单次最多读取1000件");
    return [...new Set(ids)];
  }
  private async assets(tx: Tx, tenantId: string, workspaceId: string, ids: string[]) {
    const rows = await tx.rentalAsset.findMany({ where: { tenantId, workspaceId, id: { in: ids },
      AND: [await this.assetWhere(tx, tenantId, workspaceId, ids)] },
      select: { id: true, tenantId: true, workspaceId: true, assetNo: true, itemGroupId: true, locationId: true,
        itemGroup: { select: { tenantId: true, workspaceId: true, inventoryMode: true, unit: true } } },
      orderBy: { id: "asc" } });
    const assets = new Map(rows.map(row => [row.id, row]));
    if (rows.length !== ids.length || assets.size !== ids.length) throw new NotFoundException("资产不在当前经营档案范围");
    for (const id of ids) this.assetResult(assets.get(id) ?? null, tenantId, workspaceId, id);
    return assets;
  }
  private profile(row: Row, tenantId: string, workspaceId: string, assetId: string) {
    const result = AssetOperatingProfileSchema.safeParse(decode(row.body));
    if (!result.success || row.tenantId !== tenantId || row.workspaceId !== workspaceId || row.assetId !== assetId
      || result.data.tenantId !== tenantId || result.data.workspaceId !== workspaceId || result.data.assetId !== assetId
      || result.data.revision !== row.revision) throw new ServiceUnavailableException("经营档案原事实不完整");
    return result.data;
  }
  read(tenantId: string, assetId: string) {
    return this.readScoped(tenantId, assetId, true);
  }
  /** 固定组合复用调用方事务的原成员读取权和资产范围；当前名称/地点明确为登记快照。 */
  async compositionSource(tx: Tx, tenantId: string, assetId: string, lock = false): Promise<import("./fixed-compositions").CompositionMemberSource> {
    return (await this.memberSource(tx, tenantId, assetId, lock)).member;
  }
  async exitSource(tx: Tx, tenantId: string, assetId: string, lock: boolean): Promise<AssetExitSubject> {
    const { member, profile } = await this.memberSource(tx, tenantId, assetId, lock);
    const count = await exitedQuantity(tx, tenantId, profile.workspaceId, "asset", assetId);
    // 原取得行已声明托管或租入时，经营档案不能单方面把它改成可出售的自购资产。
    const registration = await readAssetRegistrationSource(tx, tenantId, profile.workspaceId, assetId);
    const claims = registration.status === "recorded" ? await tx.$queryRaw<Array<{ source: string; status: string; quantity: number }>>(sql`
      SELECT a.body->'fields'->>'source' AS source, a.status, c.quantity
        FROM rental_asset_acquisition_claims c JOIN rental_asset_acquisitions a
          ON a.id=c."acquisitionId" AND a."tenantId"=c."tenantId" AND a."workspaceId"=c."workspaceId"
        WHERE c."tenantId"=${tenantId} AND c."workspaceId"=${profile.workspaceId} AND c."sourceType"='asset_onboarding'
          AND c."sourceId"=${registration.eventId} AND c.status='active' LIMIT 2`) : [];
    const known = profile.source !== "unknown" && !!profile.sourceReference && profile.ownerKind !== "unknown"
      && registration.status !== "conflict" && claims.length <= 1
      && claims.every(row => row.status === "confirmed" && row.quantity === 1 && row.source === profile.source);
    return { ended: count === 1, ownershipKnown: known,
      serviceStart: { at: profile.activatedAt, recordedAt: profile.recordedAt },
      registrationId: registration.status === "recorded" ? registration.eventId : undefined,
      source: { target: { kind: "asset", id: assetId, revision: profile.revision, locationId: member.locationId },
        itemGroupId: member.itemGroupId, label: member.label, unit: member.unit, quantity: 1, exitedQuantity: count, remainingQuantity: 1 - count,
        ownerKind: profile.ownerKind, ownerName: profile.ownerName, currency: profile.currency, effectiveFrom: profile.effectiveFrom,
        sourceReference: profile.sourceReference, acquisitionSources: [profile.source],
        requiresOwnerAuthorization: profile.ownerKind === "external" || profile.source === "entrusted" || profile.source === "leased" } };
  }
  private async memberSource(tx: Tx, tenantId: string, assetId: string, lock: boolean) {
    const scope=this.scope(tx,tenantId,assetId,false),identity=this.contacts.getRequestIdentity() as Partial<RequestIdentity>;
    if(!identity.permissions?.some(code=>["rental-core:asset:view","rental-core:asset:manage","*"].includes(code)))throw new ForbiddenException("单件来源需要当前资产读取权限");
    await scope.current();
    if(lock)await tx.$queryRaw(sql`SELECT id FROM rental_assets WHERE "tenantId"=${tenantId} AND "workspaceId"=${scope.workspaceId} AND id=${assetId} FOR UPDATE`);
    const asset=await this.asset(tx,tenantId,scope.workspaceId,assetId);
    const rows=await tx.$queryRaw<Row[]>(sql`SELECT "tenantId","workspaceId","assetId",revision,body FROM rental_asset_operating_profiles
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${scope.workspaceId} AND "assetId"=${assetId} ${lock?sql`FOR UPDATE`:sql``}`);
    if(rows.length!==1)throw new ConflictException("单件成员须先登记经营档案");
    const profile=this.profile(rows[0],tenantId,scope.workspaceId,assetId);
    const group=await tx.rentalItemGroup.findFirst({where:{id:asset.itemGroupId,tenantId,workspaceId:scope.workspaceId},select:{unit:true}});
    await scope.current();
    return this.memberResult(profile, asset, group?.unit);
  }
  private memberResult(profile: RentalAssetOperatingProfile, asset: MemberAsset, unit: string | undefined) {
    if (!unit) throw new ConflictException("单件成员计量单位缺失");
    return { profile, member: { kind: "asset" as const, id: asset.id, revision: profile.revision, label: asset.assetNo,
      itemGroupId: asset.itemGroupId, locationId: asset.locationId, unit, quantity: 1,
      effectiveFrom: profile.effectiveFrom, sourceRecordedAt: profile.recordedAt } };
  }
  /** 与单件来源共用裁定；调用方持有本次事务与经营权益，任何一件不可见或缺档案均拒绝整批。 */
  async accountingSources(tx: Tx, tenantId: string, value: readonly string[]) {
    const ids = this.assetIds(tx, value);
    const results = new Map<string, Awaited<ReturnType<typeof this.memberSource>>>();
    if (!ids.length) return results;
    const scope = this.scope(tx, tenantId, ids[0], false), { workspaceId } = scope;
    const identity = this.contacts.getRequestIdentity() as Partial<RequestIdentity>;
    if (!identity.permissions?.some(code => ["rental-core:asset:view", "rental-core:asset:manage", "*"].includes(code)))
      throw new ForbiddenException("单件来源需要当前资产读取权限");
    await scope.current();
    const assets = await this.assets(tx, tenantId, workspaceId, ids);
    const rows = await tx.$queryRaw<Row[]>(sql`SELECT "tenantId","workspaceId","assetId",revision,body
      FROM rental_asset_operating_profiles WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
      AND "assetId" IN (${join(ids)}) ORDER BY "assetId"`);
    const profiles = new Map<string, RentalAssetOperatingProfile>();
    for (const row of rows) {
      if (!assets.has(row.assetId) || profiles.has(row.assetId)) throw new ServiceUnavailableException("经营档案原事实不唯一或范围不符");
      profiles.set(row.assetId, this.profile(row, tenantId, workspaceId, row.assetId));
    }
    for (const id of ids) {
      const profile = profiles.get(id), asset = assets.get(id)!;
      if (!profile) throw new ConflictException("单件成员须先登记经营档案");
      const group = asset.itemGroup;
      const unit = group.tenantId === tenantId && group.workspaceId === workspaceId ? group.unit : undefined;
      results.set(id, this.memberResult(profile, asset, unit));
    }
    await scope.current();
    return results;
  }
  acquisitionCost(tenantId: string, assetId: string, confirmed: (tx: Tx, claimId: string) => Promise<ReceiptCostRecord | null>, existingTx?: Tx): Promise<SerializedAcquisitionCost> {
    const read = async (tx: Tx): Promise<SerializedAcquisitionCost> => {
      const { workspaceId, current } = this.acquisitionScope(tx, tenantId, assetId);
      await current();
      await requireRentalIndustryEntitlement(this.contacts.industryEntitlement, tx, { tenantId, workspaceId }, RENTAL_INDUSTRY_FEATURES.assetLifecycle);
      await this.asset(tx, tenantId, workspaceId, assetId);
      const registration = await readAssetRegistrationSource(tx, tenantId, workspaceId, assetId);
      if (registration.status !== "recorded") {
        await current();
        return { assetId, status: registration.status === "missing" ? "registration_missing" : "registration_conflict" };
      }
      const registrationId = registration.eventId;
      const links = await tx.$queryRaw<Array<{ id: string; acquisitionId: string; quantity: number }>>(sql`SELECT id,"acquisitionId",quantity
        FROM rental_asset_acquisition_claims WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
        AND "sourceType"='asset_onboarding' AND "sourceId"=${registrationId} AND status='active' LIMIT 2`);
      if (!links.length) { await current(); return { assetId, registrationId, status: "unlinked" }; }
      if (links.length !== 1 || links[0].quantity !== 1) throw new ServiceUnavailableException("原单件接收关联不唯一或数量不符");
      const { id: claimId, acquisitionId } = links[0];
      const cost = await confirmed(tx, claimId);
      await current();
      return this.acquisitionResult(assetId, registrationId, { id: claimId, acquisitionId, quantity: 1 }, cost);
    };
    return existingTx ? read(existingTx) : this.store.$transaction(read, { isolationLevel: "RepeatableRead" });
  }
  private acquisitionScope(tx: Tx, tenantId: string, assetId: string) {
    const scope = this.scope(tx, tenantId, assetId, false);
    return { workspaceId: scope.workspaceId, current: async () => {
      await scope.current();
      const identity = this.contacts.getRequestIdentity() as Partial<RequestIdentity>;
      const has = (codes: readonly string[]) => identity.permissions?.some(code => code === "*" || codes.includes(code));
      if (!has([ACQUISITION_COST_VIEW]) || !has(ACQUISITION_READ_CODES) || !has(["rental-core:asset:view", "rental-core:asset:manage"]))
        throw new ForbiddenException("单件取得成本需要资产、凭证及成本读取权限");
    } };
  }
  private acquisitionResult(assetId: string, registrationId: string, link: AcquisitionLink,
    cost: ReceiptCostRecord | null): SerializedAcquisitionCost {
    const { id: claimId, acquisitionId } = link;
    if (!cost) return { assetId, registrationId, acquisitionId, claimId, status: "pending" };
    if (cost.id !== claimId || cost.source.acquisitionId !== acquisitionId || cost.source.receiptType !== "asset_onboarding" ||
      cost.source.receiptId !== registrationId || cost.source.assetId !== assetId || cost.source.quantity !== 1)
      throw new ServiceUnavailableException("单件已确认成本与原登记不一致");
    const allocation = (kind: "capital" | "expense") => cost.fields.allocations.find(row => row.classification === kind)?.amount ?? 0;
    return { assetId, registrationId, acquisitionId, claimId, status: "confirmed", acquisitionRevision: cost.source.acquisitionRevision,
      costRevision: cost.revision, recordedAt: cost.recordedAt, currency: cost.source.currency, amount: cost.source.amount,
      capital: allocation("capital"), expense: allocation("expense") };
  }
  /** 批读原登记及有效接收关联；原成本可由同事务批量确认读口提供，不以关联存在替代成本已确认。 */
  async acquisitionCosts(tx: Tx, tenantId: string, value: readonly string[],
    confirmed: (tx: Tx, claimId: string) => Promise<ReceiptCostRecord | null>,
    confirmedMany?: (tx: Tx, claimIds: readonly string[]) => Promise<Map<string, ReceiptCostRecord | null>>): Promise<Map<string, SerializedAcquisitionCost>> {
    const ids = this.assetIds(tx, value), results = new Map<string, SerializedAcquisitionCost>();
    if (!ids.length) return results;
    const { workspaceId, current } = this.acquisitionScope(tx, tenantId, ids[0]);
    await current();
    await requireRentalIndustryEntitlement(this.contacts.industryEntitlement, tx,
      { tenantId, workspaceId }, RENTAL_INDUSTRY_FEATURES.assetLifecycle);
    await this.assets(tx, tenantId, workspaceId, ids);
    const registrations = await readAssetRegistrationSources(tx, tenantId, workspaceId, ids);
    const links = new Map<string, AcquisitionLink[]>();
    for (const registration of registrations.values()) {
      if (registration.status === "recorded") links.set(registration.eventId, []);
    }
    if (links.size) {
      // 仍按每份原登记取两条以发现冲突，不能让异常重复关联耗尽全批限额后把其余件误判未关联。
      const rows = await tx.$queryRaw<Array<AcquisitionLink & { sourceId: string }>>(sql`
        SELECT requested.id AS "sourceId",c.id,c."acquisitionId",c.quantity
        FROM unnest(ARRAY[${join([...links.keys()])}]::text[]) AS requested(id)
        CROSS JOIN LATERAL (
          SELECT id,"acquisitionId",quantity FROM rental_asset_acquisition_claims
          WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
            AND "sourceType"='asset_onboarding' AND "sourceId"=requested.id AND status='active'
          ORDER BY id LIMIT 2
        ) c`);
      for (const row of rows) {
        const claims = links.get(row.sourceId);
        if (!claims) throw new ServiceUnavailableException("原单件接收关联超出本次登记范围");
        claims.push(row);
      }
      for (const claims of links.values()) {
        if (claims.length > 1 || claims.length === 1 && claims[0].quantity !== 1)
          throw new ServiceUnavailableException("原单件接收关联不唯一或数量不符");
      }
    }
    const costs = confirmedMany ? await confirmedMany(tx, [...links.values()].flatMap(rows => rows.map(row => row.id))) : null;
    for (const assetId of ids) {
      const registration = registrations.get(assetId)!;
      if (registration.status !== "recorded") {
        results.set(assetId, { assetId, status: registration.status === "missing" ? "registration_missing" : "registration_conflict" });
        continue;
      }
      const registrationId = registration.eventId, [link] = links.get(registrationId)!;
      if (!link) results.set(assetId, { assetId, registrationId, status: "unlinked" });
      else {
        if (costs && !costs.has(link.id)) throw new ServiceUnavailableException("原确认成本批读结果不完整");
        results.set(assetId, this.acquisitionResult(assetId, registrationId, link, costs ? costs.get(link.id)! : await confirmed(tx, link.id)));
      }
    }
    await current();
    return results;
  }
  accountingSource(tx: Tx, tenantId: string, assetId: string, lock: boolean) {
    return this.memberSource(tx, tenantId, assetId, lock);
  }
  rentalLineage(tenantId: string, assetId: string, input: RentalAssetRentalLineageQuery, orderWhere: () => Prisma.RentalOrderWhereInput) {
    const query = AssetRentalLineageQuerySchema.safeParse(input);
    if (!query.success) throw new BadRequestException("资产租赁追溯分页引用无效");
    return this.store.$transaction(async tx => {
      const scope = this.scope(tx, tenantId, assetId, false), workspaceId = scope.workspaceId;
      const assertOrderRead = () => {
        const identity = this.contacts.getRequestIdentity() as Partial<RequestIdentity> | undefined;
        if (!identity?.permissions?.some(code => code === "rental-os:order:view" || code === "*"))
          throw new ForbiddenException("资产租赁追溯需要当前订单读取权限");
        if (!identity.permissions.some(code => ["rental-core:asset:view", "rental-core:asset:manage", "*"].includes(code)))
          throw new ForbiddenException("资产租赁追溯需要当前资产读取权限");
      };
      assertOrderRead();
      await requireRentalIndustryEntitlement(this.contacts.industryEntitlement, tx, { tenantId, workspaceId }, RENTAL_INDUSTRY_FEATURES.assetLifecycle);
      await scope.current();
      await this.asset(tx, tenantId, workspaceId, assetId);
      const originalOrderWhere = structuredClone(orderWhere());
      const value = await readAssetRentalLineage(tx, tenantId, workspaceId, assetId, query.data, originalOrderWhere,
        this.contacts.getRequestLocationIds());
      await scope.current(); assertOrderRead();
      if (!isDeepStrictEqual(originalOrderWhere, orderWhere())) throw new ForbiddenException("资产租赁追溯订单范围已变化");
      return value;
    }, { isolationLevel: "RepeatableRead" });
  }
  async receiptRevision(tenantId: string, assetId: string) {
    return (await this.readScoped(tenantId, assetId, false)).profile?.revision ?? null;
  }
  private async readScoped(tenantId: string, assetId: string, requireEntitlement: boolean): Promise<Omit<RentalAssetOperatingProfileView, "timeZone">> {
    return this.store.$transaction(async tx => {
      const scope = this.scope(tx, tenantId, assetId, false), workspaceId = scope.workspaceId;
      if (requireEntitlement) await requireRentalIndustryEntitlement(this.contacts.industryEntitlement, tx,
        { tenantId, workspaceId }, RENTAL_INDUSTRY_FEATURES.assetLifecycle);
      await scope.current();
      const asset = await this.asset(tx, tenantId, workspaceId, assetId);
      const registration = await readAssetRegistrationSource(tx, tenantId, workspaceId, assetId);
      const rows = await tx.$queryRaw<Row[]>(sql`SELECT "tenantId","workspaceId","assetId",revision,body FROM rental_asset_operating_profiles
        WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "assetId"=${assetId}`);
      if (rows.length > 1) throw new ServiceUnavailableException("经营档案原事实不唯一");
      const profile = rows[0] ? this.profile(rows[0], tenantId, workspaceId, assetId) : null;
      const events = await tx.$queryRaw<Row[]>(sql`SELECT "tenantId","workspaceId","assetId",revision,body FROM rental_asset_operating_profile_events
        WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "assetId"=${assetId} ORDER BY revision DESC LIMIT 201`);
      const history = events.slice(0, 200).map((row, index) => {
        const parsed = AssetOperatingProfileEventSchema.safeParse(decode(row.body));
        if (!parsed.success) throw new ServiceUnavailableException("经营档案履历不完整");
        const event = parsed.data;
        this.profile({ ...row, body: event.after }, tenantId, workspaceId, assetId);
        if (!profile || event.after.revision !== profile.revision - index
          || index === 0 && !isDeepStrictEqual(event.after, profile)
          || (event.after.revision === 1 ? event.before !== null : !event.before
            || event.before.assetId !== assetId || event.before.tenantId !== tenantId || event.before.workspaceId !== workspaceId
            || event.before.revision !== event.after.revision - 1)) throw new ServiceUnavailableException("经营档案修订链不一致");
        return event;
      });
      if (profile && history.length !== Math.min(profile.revision, 200)) throw new ServiceUnavailableException("经营档案缺少原修订记录");
      for (let i = 1; i < history.length; i++) if (!isDeepStrictEqual(history[i - 1].before, history[i].after))
        throw new ServiceUnavailableException("经营档案修订前像不一致");
      await scope.current();
      return { assetId, profile, registration, custody: { locationId: asset.locationId, locationName: asset.location.name }, history, historyTruncated: events.length > 200 };
    }, { isolationLevel: "RepeatableRead" });
  }
  /** 档案允许事后补件。锁内按实际交接限定已结束的区间，币种回到原件核对，允许纠正早期误改。 */
  private async retainExitBasis(tx: Tx, before: RentalAssetOperatingProfile, after: RentalAssetOperatingProfile) {
    if (before.currency === after.currency && before.acquiredAt === after.acquiredAt && before.activatedAt === after.activatedAt) return;
    const { tenantId, workspaceId, assetId } = after;
    const exit = (await exitHandoverTotals(tx, tenantId, workspaceId, "asset", [assetId])).get(assetId);
    if (!exit) return;
    if ([after.acquiredAt, after.activatedAt].some(at => at && Date.parse(at) > exit.lastHandoverAt.getTime()))
      throw new ConflictException("取得和启用时间不能晚于单件实际退出交接，请核对原履历");
    if (before.currency === after.currency) return;
    const rows = await tx.$queryRaw<Array<{ currency: string | null }>>(sql`SELECT body#>>'{source,currency}' AS currency
      FROM rental_asset_exits WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
        AND kind='asset' AND "targetId"=${assetId} AND status='disposed' AND body->'source' ? 'currency'`);
    if (rows.length !== 1) throw new ServiceUnavailableException("单件退出原币种依据不完整");
    if (rows[0].currency !== null && rows[0].currency !== after.currency)
      throw new ConflictException("经营币种与实际退出的原币种不符，请核对原交接");
  }
  async save(tenantId: string, assetId: string, value: SaveRentalAssetOperatingProfile, tx: Tx) {
    const parsed = SaveAssetOperatingProfileSchema.safeParse(structuredClone(value));
    if (!parsed.success) throw new BadRequestException("经营档案字段或时间关系无效");
    const input = parsed.data, scope = this.scope(tx, tenantId, assetId, true), workspaceId = scope.workspaceId;
    await scope.current();
    await lockRentalBusinessTenant(tx, tenantId);
    await requireRentalIndustryEntitlement(this.contacts.industryEntitlement, tx, { tenantId, workspaceId }, RENTAL_INDUSTRY_FEATURES.assetLifecycle);
    const workspace = await tx.$queryRaw<Array<{ id: string }>>(sql`SELECT id FROM business_workspaces WHERE "tenantId"=${tenantId} AND id=${workspaceId} FOR UPDATE`);
    if (workspace.length !== 1) throw new ConflictException("经营空间已变化");
    await tx.$queryRaw(sql`SELECT id FROM rental_assets WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${assetId} FOR UPDATE`);
    await this.asset(tx, tenantId, workspaceId, assetId);
    const rows = await tx.$queryRaw<Row[]>(sql`SELECT "tenantId","workspaceId","assetId",revision,body FROM rental_asset_operating_profiles
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "assetId"=${assetId} FOR UPDATE`);
    const before = rows[0] ? this.profile(rows[0], tenantId, workspaceId, assetId) : null;
    if (rows.length > 1 || input.expectedRevision !== (before?.revision ?? 0)) throw new ConflictException("经营档案已修订，请重新读取后编辑");
    const now = new Date(), recordedAt = now.toISOString();
    for (const value of [input.effectiveFrom, input.acquiredAt, input.activatedAt]) {
      if (value === null) continue;
      const time = Date.parse(value);
      if (!Number.isFinite(time) || time > now.getTime())
        throw new BadRequestException("取得、启用和生效时间须为已发生事实，不能登记未来计划");
    }
    const { operationId, expectedRevision, reason, confirmed: _confirmed, ...fields } = input;
    const after: RentalAssetOperatingProfile = { ...fields, tenantId, workspaceId, assetId, revision: expectedRevision + 1,
      recordedAt, recordedBy: scope.actor };
    if (before) {
      await this.retainExitBasis(tx, before, after);
      await retainPartnerProfile(tx, before, after);
    }
    const recordedTime = postgresUtc(now);
    await scope.current();
    if (before) {
      const count = await tx.$executeRaw(sql`UPDATE rental_asset_operating_profiles SET revision=${after.revision},body=CAST(${JSON.stringify(after)} AS JSONB),"updatedAt"=${recordedTime}
        WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "assetId"=${assetId} AND revision=${before.revision}`);
      if (count !== 1) throw new ConflictException("经营档案已被其他操作修订");
    } else await tx.$executeRaw(sql`INSERT INTO rental_asset_operating_profiles ("tenantId","workspaceId","assetId",revision,body,"updatedAt")
      VALUES (${tenantId}, ${workspaceId}, ${assetId}, 1, CAST(${JSON.stringify(after)} AS JSONB), ${recordedTime})`);
    await tx.$executeRaw(sql`INSERT INTO rental_asset_operating_profile_events ("tenantId","workspaceId","assetId",revision,body,"createdAt")
      VALUES (${tenantId}, ${workspaceId}, ${assetId}, ${after.revision}, CAST(${JSON.stringify({ operationId, reason, before, after })} AS JSONB), ${recordedTime})`);
    await scope.current(); return after;
  }
}
