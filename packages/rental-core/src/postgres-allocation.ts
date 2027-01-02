/** Rental配货、办理锁和自动扫描的唯一应用实现，保留原资产/数量占用、历史异常来源及原事务。
 * 宿主只登记一个执行者并供给同一事实/核心与可选失败事件；事件不决定库存或重试。 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import {
  RentalAssetStatus,
  RentalCoreOrderStatus,
  RentalInventoryMode,
  type ManageRentalAllocationRequest,
  type RentalAllocation,
  type RentalAllocationCandidates,
  type RentalAsset,
  type RentalOrder,
  type RentalReservation,
  type RentalRuleConfig,
  type TenantRentalBusinessSettings,
} from "./contracts";
import type { RentalCoreFactStore } from "./postgres-core-facts";
import type { RentalCoreService } from "./postgres-core-runtime";
import { resolveScopeWorkspaceId } from "./postgres-workspace-scope";
import { bufferedRentalPeriod, peakReservedQuantity, reservedRentalPeriod } from "./occupancy";
import { serializedReservationLoad } from "./inventory-capacity";
import { readReservationLoads } from "./postgres-dispatch-occupancy";
import { rentalOrderDueAt } from "./carrier-shipment";
import { excludedPartnerControl, partnerPoolKey, type PartnerAvailability, type PartnerPool } from "./postgres-partner-supply";
import { readAssetControlReservations } from "./postgres-asset-control-read";
import { readWaitlistAssetHolds } from "./postgres-waitlist-matching";
import { getRequestIdentity, getRequestTenantId, getRequestWorkspaceId, runWithRequestIdentity } from "@rental-os/platform-server/request-identity";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import type { RentalAllocationTransaction, RentalAllocationStorage, RentalAllocationFailureEvents, RentalAllocationWorkerAuthority } from "./allocation-storage";
import {
  ACTIVE_ASSIGNMENTS,
  allocationComplete,
  allocationConflict,
  isRentalCapacityStatus,
  lockedAssignment,
  type AssignmentOccupancy,
} from "./allocation-policy";

export type { RentalAllocationTransaction, RentalAllocationStorage, RentalAllocationFailureEvents } from "./allocation-storage";

/** The original recorded issue, not current inventory availability, a near-term
 * policy or permission to capture/execute an AI action. No free issue text or
 * allocations are projected. Consumers recheck this same source revision. */
export interface RentalRecordedFulfillmentIssueSource {
  tenantId: string;
  workspaceId: string;
  orderId: string;
  assignmentRevision: number;
  orderUpdatedAt: string;
  startAt: string;
  fulfillmentLocationId: string;
  state: "issue_recorded";
  issueSource?: NonNullable<RentalOrder["assignment"]>["issueSource"];
  sourceHash?: string;
}

type FulfillmentIssueSource = NonNullable<NonNullable<RentalOrder["assignment"]>["issueSource"]>;
const issueCodes: FulfillmentIssueSource["code"][] = ["configuration_unavailable", "assigned_resource_unavailable", "resource_shortage", "allocation_incomplete"];

function byAsset<T extends { assetId?: string }>(rows: T[]) {
  const result = new Map<string, T[]>();
  for (const row of rows) {
    if (!row.assetId) continue;
    const entries = result.get(row.assetId);
    if (entries) entries.push(row);
    else result.set(row.assetId, [row]);
  }
  return result;
}

function matchesReservation(allocation: RentalAllocation, reservation: RentalReservation) {
  return allocation.metadata?.reservationId
    ? allocation.metadata.reservationId === reservation.id
    : allocation.orderLineId === reservation.orderLineId && allocation.itemGroupId === reservation.itemGroupId;
}

type ReservationChoice = RentalAllocationCandidates["reservations"][number];
type AllocationSupply = {
  options: RentalAllocationCandidates;
  assets: RentalAsset[];
  controls: Awaited<ReturnType<typeof readAssetControlReservations>>;
  unverifiedPools: ReadonlySet<string>;
  admission?: PartnerAvailability;
};

function stockBased(row: ReservationChoice) {
  return row.inventoryMode === RentalInventoryMode.Quantity || row.inventoryMode === RentalInventoryMode.Consumable;
}

export class RentalAllocationService<TTransaction extends RentalAllocationTransaction>
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private stopping = false;
  private drain?: Promise<void>;
  private finishDrain?: () => void;
  private readonly logger = new Logger(RentalAllocationService.name);
  constructor(
    private readonly prisma: RentalAllocationStorage<TTransaction>,
    private readonly facts: RentalCoreFactStore<TTransaction>,
    private readonly core: RentalCoreService<TTransaction>,
    private readonly failureEvents?: RentalAllocationFailureEvents<TTransaction>,
    private readonly workerAuthority?: RentalAllocationWorkerAuthority<TTransaction>,
  ) {}

  onApplicationBootstrap() {
    if (this.timer) return;
    this.stopping = false;
    this.timer = setInterval(() => {
      void this.runDue().catch(() =>
        this.logger.error("自动分配任务失败，请检查数据库连接"),
      );
    }, 60_000);
    this.timer.unref();
  }
  onModuleDestroy() {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    // 停止新扫描后等待已进入的原事务结束；退出不代表其外部结果已经回滚。
    return this.drain ?? Promise.resolve();
  }

  private async occupancies(
    tenantId: string,
    tx: TTransaction,
    assets: readonly RentalAsset[],
  ) {
    const assetIds = assets.filter(asset => isRentalCapacityStatus(asset.status)).map(asset => asset.id);
    if (!assetIds.length) return { occupancy: new Map<string, AssignmentOccupancy[]>(), held: new Map<string, string>(),
      controls: [], missing: new Set<string>() };
    // 资产按当前可见候选限定，前后单仍跨店核对，避免漏掉异地归还或在途调拨。
    const workspaceId = await resolveScopeWorkspaceId(tx, tenantId);
    const rows = await tx.rentalAllocation.findMany({
      where: {
        status: { in: ACTIVE_ASSIGNMENTS },
        assetId: { in: assetIds },
        order: { tenantId, workspaceId },
      },
      select: {
        id: true, orderId: true, assetId: true, status: true, metadata: true,
        order: { select: {
          startAt: true, effectiveEndAt: true, endAt: true, actualRentalStartAt: true, carrierRentalDueAt: true, ruleSnapshot: true,
          fulfillmentMode: true, fulfillmentLocationId: true, returnLocationId: true,
        } },
      },
    });
    const clock = new Date();
    // 原归还入口把带换货号的旧 locked 件视为已交付。配货也须核回收在途和逾期占用。
    const sources = rows.map(({ orderId, order, status, metadata }) => {
      const exchanged = status === "locked" && metadata !== null && typeof metadata === "object" && !Array.isArray(metadata)
        && typeof metadata.exchangeId === "string" && metadata.exchangeId.length > 0;
      return { orderId, fulfillmentMode: order.fulfillmentMode, fulfilled: status === "picked_up" || exchanged };
    });
    const { loads, collectedAllocations } = await readReservationLoads(tx, tenantId, workspaceId, clock, [], sources);
    const assignments = rows.map((r, index) => {
      const { fulfilled } = sources[index];
      const startAt = r.order.fulfillmentMode === "carrier_shipping" ? r.order.actualRentalStartAt ?? r.order.startAt : r.order.startAt;
      const p = reservedRentalPeriod(
        startAt.toISOString(),
        rentalOrderDueAt(r.order),
        fulfilled ? "FULFILLED" : "CONFIRMED",
        r.order.ruleSnapshot as unknown as RentalRuleConfig,
        clock, collectedAllocations.get(r.id) ?? loads.get(r.orderId),
      );
      return {
        orderId: r.orderId,
        assetId: r.assetId!,
        status: fulfilled ? "picked_up" : r.status,
        ...p,
        locationId: r.order.fulfillmentLocationId,
        returnLocationId:
          r.order.returnLocationId ?? r.order.fulfillmentLocationId,
      };
    });
    // 归还处置和无管控承接的工单须等原件放行。已绑定管控的养护按管控时段核，不提前扣一件。
    const holds = await readWaitlistAssetHolds(tx, tenantId, workspaceId, assetIds, clock);
    const held = new Map(holds.map(row => [row.id, row.missingAssignment
      ? "在租或预留状态缺少对应的有效原分配，请先核对" : "原归还处置或养护工单尚未放行"]));
    const controls = await readAssetControlReservations(tx, tenantId, workspaceId, assetIds.filter(id => !held.has(id)));
    const occupancy = byAsset<AssignmentOccupancy>([...assignments, ...controls.map(row => ({ orderId: `control:${row.assetIds[0]}`, assetId: row.assetIds[0],
      startAt: row.startAt, endAt: row.endAt, status: "asset_control", locationId: row.locationId, returnLocationId: row.locationId }))]);
    const missing = new Set(holds.filter(row => row.missingAssignment && !row.held).map(row => row.id));
    return { occupancy, held, controls, missing };
  }

  async candidates(
    tenantId: string,
    orderId: string,
  ): Promise<RentalAllocationCandidates> {
    return this.prisma.$transaction(async (tx) => {
      const order = await this.facts.findOrder(tenantId, orderId, tx);
      if (!order) throw new NotFoundException("订单不存在");
      return (await this.buildCandidates(tenantId, order, tx)).options;
    });
  }

  /**
   * ORDER-CHANGE-01E：取货后换货只读候选资产。
   *
   * 不复用 `manage`：那条路径故意只允许待领取订单，放宽它会让已租赁订单被
   * 普通配货接口改写。这里单独复用同一套缓冲冲突判定，并排除当前订单自己的
   * 占用，确认时仍由核心事务重新加锁复查。
   */
  async exchangeAssetCandidates(
    tenantId: string,
    order: RentalOrder,
    itemGroupId: string,
    locationId: string,
    tx: TTransaction,
    selectedAssetId?: string,
    transactionGroup?: { id: string; inventoryMode: RentalInventoryMode }
  ) {
    if (locationId !== order.fulfillmentLocationId) return [];
    const group = transactionGroup ?? this.core.listItemGroups(tenantId).find((row) => row.id === itemGroupId);
    if (group?.id !== itemGroupId || group.inventoryMode !== RentalInventoryMode.Serialized) return [];
    // 试算和提交已有目标件，只按该件读全时段分配、在途与管控。未选件的候选列表仍查整池。
    const assets = await this.facts.listAssets(tenantId, tx, selectedAssetId ? [selectedAssetId] : undefined, [{ itemGroupId, locationId }]);
    const { occupancy, held } = await this.occupancies(tenantId, tx, assets);
    // 换入件只承担交接后的剩余租期。候选按同一时点复核合作授权和冲突，确认时沿锁内重报价的生效时刻再核。
    const exchangeAt = Date.now();
    if (!(Date.parse(order.startAt) <= exchangeAt && exchangeAt < Date.parse(order.effectiveEndAt ?? order.endAt))) return [];
    const replacement = { ...order, startAt: new Date(exchangeAt).toISOString() };
    const admission = await this.partnerAdmission(tenantId, replacement, [{ itemGroupId, locationId }], tx);
    const assigned = new Set(order.allocations.filter(row => ACTIVE_ASSIGNMENTS.includes(row.status)).map(row => row.assetId));
    return assets
      .filter((asset) => asset.itemGroupId === itemGroupId && asset.locationId === locationId)
      .map((asset) => {
        const reason = assigned.has(asset.id) ? "资产已被当前订单占用"
          : admission?.blockedAssets.has(asset.id) ? "合作授权未覆盖交付期间"
          : held.get(asset.id) ?? allocationConflict(replacement, asset, occupancy.get(asset.id) ?? [], exchangeAt);
        return { assetId: asset.id, assetNo: asset.assetNo, itemGroupId: asset.itemGroupId, available: !reason, reason };
      })
      .sort((left, right) => left.assetNo.localeCompare(right.assetNo));
  }

  private partnerAdmission(tenantId: string, order: RentalOrder, pools: PartnerPool[], tx: TTransaction) {
    return this.core.partnerWindow(tenantId, pools, {
      ...bufferedRentalPeriod(order.startAt, order.effectiveEndAt ?? order.endAt, order.ruleSnapshot),
      returnLocationId: order.returnLocationId, fulfillmentMode: order.fulfillmentMode,
    }, tx);
  }

  private async buildCandidates(
    tenantId: string,
    order: RentalOrder,
    tx: TTransaction,
    checkSupply = true,
  ) {
    const groups = this.core.listItemGroups(tenantId);
    const groupsById = new Map(groups.map(group => [group.id, group]));
    const reservations = order.reservations.filter(row => row.status === "confirmed")
      .map(row => ({ row, allowed: this.allowedModels(order, row) }));
    const pools = reservations.flatMap(({ row, allowed }) => allowed.map(itemGroupId => ({ itemGroupId, locationId: row.locationId })));
    const serial = pools.filter(pool => groupsById.get(pool.itemGroupId)?.inventoryMode === RentalInventoryMode.Serialized);
    const assets = serial.length ? await this.facts.listAssets(tenantId, tx, undefined, serial) : [];
    const { occupancy, held, controls, missing } = await this.occupancies(tenantId, tx, assets);
    const admission = checkSupply ? await this.partnerAdmission(tenantId, order, pools, tx) : undefined;
    const active = order.allocations.filter(row => ACTIVE_ASSIGNMENTS.includes(row.status));
    const allocated = byAsset(active);
    const assetsByLocation = new Map<string, typeof assets>();
    for (const asset of assets) {
      const rows = assetsByLocation.get(asset.locationId);
      if (rows) rows.push(asset);
      else assetsByLocation.set(asset.locationId, [asset]);
    }
    const options: RentalAllocationCandidates = {
      revision: order.assignment?.revision ?? 0,
      reservations: reservations
        .map(({ row: r, allowed: ids }) => {
          const group = groupsById.get(r.itemGroupId);
          const allowed = new Set(ids);
          const models = groups.filter(
            (g) =>
              allowed.has(g.id) &&
              g.inventoryMode === group?.inventoryMode,
          );
          const matches = active.filter(row => matchesReservation(row, r));
          const modelById = new Map(models.map(model => [model.id, model]));
          return {
            reservationId: r.id,
            orderLineId: r.orderLineId,
            itemGroupId: r.itemGroupId,
            itemGroupName:
              group?.name ??
              order.lines.find((l) => l.id === r.orderLineId)?.itemGroupName ??
              r.itemGroupId,
            locationId: r.locationId,
            inventoryMode:
              group?.inventoryMode ?? RentalInventoryMode.Serialized,
            quantity: r.quantity - r.releasedQuantity,
            assignedQuantity: matches.reduce((s, a) => s + a.quantity, 0),
            lockedQuantity: matches
              .filter(lockedAssignment)
              .reduce((s, a) => s + a.quantity, 0),
            models: models.map((g) => ({
              itemGroupId: g.id,
              name: g.name,
              enabled: g.status === "enabled",
            })),
            candidates: (assetsByLocation.get(r.locationId) ?? [])
              .filter(asset => modelById.has(asset.itemGroupId))
              .map((a) => {
                const selectedElsewhere = allocated.get(a.id)?.some(row => !matchesReservation(row, r));
                const reason =
                  modelById.get(a.itemGroupId)?.status !==
                  "enabled"
                    ? "型号已停用"
                    : selectedElsewhere
                      ? "已分配到本单其他明细"
                      : admission?.blockedAssets.has(a.id) ? "合作授权未覆盖交付期间"
                      : held.get(a.id) ?? allocationConflict(order, a, occupancy.get(a.id) ?? []);
                return {
                  assetId: a.id,
                  assetNo: a.assetNo,
                  itemGroupId: a.itemGroupId,
                  available: !reason,
                  reason,
                };
              })
              .sort((a, b) => a.assetNo.localeCompare(b.assetNo)),
          };
        }),
    };
    const unverifiedPools = new Set<string>();
    const eligible = assets.filter(asset => {
      if (!isRentalCapacityStatus(asset.status) || admission?.blockedAssets.has(asset.id)) return false;
      if (missing.has(asset.id)) unverifiedPools.add(partnerPoolKey(asset));
      return !held.has(asset.id);
    });
    return { options, admission, assets: eligible, controls, unverifiedPools };
  }

  /** 只使用下单时成员快照；套装组件不能借用父级定价组越界替换。 */
  private allowedModels(
    order: RentalOrder,
    reservation: RentalReservation,
  ): string[] {
    const line = order.lines.find((l) => l.id === reservation.orderLineId);
    if (
      !line?.pricingGroupId ||
      line.reservationPrecision === "exact_model" ||
      line.inventoryMode === RentalInventoryMode.Bundle ||
      !line.pricingGroupMemberItemGroupIds?.includes(reservation.itemGroupId)
    )
      return [reservation.itemGroupId];
    return [
      ...new Set([
        reservation.itemGroupId,
        ...line.pricingGroupMemberItemGroupIds,
      ]),
    ];
  }

  /** 配货复核与自动扫描按同一批原预占合计。已配一行时，仍须为同池未配齐的套内件和散租留足数量。 */
  private async capacityShortages(tenantId: string, order: RentalOrder, tx: TTransaction,
    { options, assets, admission, controls, unverifiedPools }: AllocationSupply, selected: ReservationChoice[]) {
    const shortages: Array<{ name: string; code: FulfillmentIssueSource["code"] }> = [];
    const selectedPools = new Set(selected.map(partnerPoolKey));
    const demand = new Map<string, { row: ReservationChoice; quantity: number }>();
    for (const row of options.reservations) {
      const key = partnerPoolKey(row);
      // 旧行全部释放且没有在配实物时没有需求。逐行验余量，避免错账抵消同池其他行。
      if (!selectedPools.has(key) || row.quantity === 0 && row.assignedQuantity === 0) continue;
      if (!Number.isSafeInteger(row.quantity) || row.quantity <= 0 || !Number.isSafeInteger(row.assignedQuantity)
        || row.assignedQuantity < 0 || row.assignedQuantity > row.quantity) {
        shortages.push({ name: row.itemGroupName, code: "configuration_unavailable" });
        selectedPools.delete(key);
        demand.delete(key);
        continue;
      }
      const pool = demand.get(key) ?? { row, quantity: 0 };
      pool.quantity += row.quantity;
      demand.set(key, pool);
    }
    if (!demand.size) return shortages;
    const pools = [...demand.values()].map(entry => entry.row);
    const { stocks, reservations } = await this.facts.readAllocationSupply(tenantId, tx, pools);
    const period = bufferedRentalPeriod(order.startAt, order.effectiveEndAt ?? order.endAt, order.ruleSnapshot);
    const balances = new Map<string, number>();
    for (const balance of stocks) {
      const key = partnerPoolKey(balance);
      const withheld = admission?.withheld.get(key) ?? 0;
      const { onHandQuantity, maintenanceQuantity } = balance;
      // 先核原在手与隔离份额。负隔离量会虚增可配数，超额隔离也不能作为真实缺货发出。
      if (!Number.isSafeInteger(onHandQuantity) || !Number.isSafeInteger(maintenanceQuantity)
        || maintenanceQuantity < 0 || maintenanceQuantity > onHandQuantity || !Number.isSafeInteger(withheld) || withheld < 0) continue;
      balances.set(key, onHandQuantity - maintenanceQuantity - withheld);
    }
    const capacities = new Map<string, Set<string>>();
    for (const asset of assets) {
      const key = partnerPoolKey(asset);
      if (!demand.has(key)) continue;
      const units = capacities.get(key) ?? new Set<string>();
      units.add(asset.id);
      capacities.set(key, units);
    }
    const otherReservations = new Map<string, typeof reservations>();
    // 与逐件复核共用本次读到的管控和调拨。原预占包含已配份额，只扣其他订单一次。
    for (const row of reservations.concat(controls)) {
      if (row.orderId === order.id || excludedPartnerControl(row, admission)) continue;
      const key = partnerPoolKey(row);
      if (!demand.has(key)) continue;
      const bucket = otherReservations.get(key) ?? [];
      bucket.push(row);
      otherReservations.set(key, bucket);
    }
    for (const [key, { row, quantity }] of demand) {
      const others = otherReservations.get(key) ?? [];
      const units = capacities.get(key);
      const reserved = row.inventoryMode === RentalInventoryMode.Consumable
        ? others.reduce((sum, other) => sum + other.quantity, 0)
        : units ? serializedReservationLoad(others, units, period.startAt, period.endAt).required
        : peakReservedQuantity(others, period.startAt, period.endAt);
      const capacity = stockBased(row) ? balances.get(key) : units?.size ?? 0;
      if (capacity === undefined || !Number.isSafeInteger(quantity) || quantity < 0 || !Number.isSafeInteger(reserved) || reserved < 0) {
        shortages.push({ name: row.itemGroupName, code: "configuration_unavailable" });
      } else if (capacity - reserved < quantity) {
        shortages.push({ name: row.itemGroupName, code: unverifiedPools.has(key) ? "configuration_unavailable" : "resource_shortage" });
      }
    }
    return shortages;
  }

  async manage(
    tenantId: string,
    orderId: string,
    input: ManageRentalAllocationRequest,
    tx: TTransaction,
    actor: string,
    source: "manual" | "automatic" = "manual",
  ) {
    await this.facts.lockOrder(tenantId, orderId, tx);
    const order = await this.facts.findOrder(tenantId, orderId, tx);
    if (!order) throw new NotFoundException("订单不存在");
    await this.core.assertCarrierOrderResourcesMutable(tenantId, order, tx, true);
    if (
      ![
        RentalCoreOrderStatus.Reserved,
        RentalCoreOrderStatus.ReadyForPickup,
      ].includes(order.status)
    )
      throw new ConflictException("只有已确认、尚未交付的订单可以分配");
    // Partial preassignment is new work too. Admit it before inventory locks;
    // release/unlock remain possible after a location or operator is disabled.
    if (!["release", "unlock"].includes(input.action))
      await this.core.assertOrderFulfillmentAdmission(tenantId, order, tx);
    const state = order.assignment ?? { revision: 0, history: [] };
    if (state.revision !== input.expectedRevision)
      throw new ConflictException("分配结果已更新，请刷新后重试");
    // 已生效的续租不一定推进分配版本。以锁内原单复核用户确认过的时段。
    if (input.expectedPeriod && (
      Date.parse(input.expectedPeriod.startAt) !== Date.parse(order.startAt) ||
      Date.parse(input.expectedPeriod.endAt) !== Date.parse(order.effectiveEndAt ?? order.endAt)
    )) throw new ConflictException("订单租期已变化，请重新核对资源");
    if (
      state.operationLock &&
      Date.parse(state.operationLock.expiresAt) > Date.now()
    )
      throw new ConflictException(
        `订单正在由 ${state.operationLock.ownerName} 办理，请先结束办理`,
      );
    if (state.operationLock)
      throw new ConflictException("办理已超时，请先接手并结束办理，再修改资源");
    if (
      ["unlock", "release", "reassign"].includes(input.action) &&
      !input.reason?.trim()
    )
      throw new BadRequestException("解锁、释放或改配必须填写原因");
    // 所有候选资产按固定顺序加锁；读占用必须在取锁后，避免最后一台被并发重复分配。
    const groups = this.core.listItemGroups(tenantId);
    const knownModels = new Set(groups.map(group => group.id));
    const targets = order.reservations
      .filter((r) => r.status === "confirmed")
      .flatMap((r) =>
        this.allowedModels(order, r)
          .filter((id) => knownModels.has(id))
          .map((itemGroupId) => ({ locationId: r.locationId, itemGroupId })),
      );
    const lockedTargets = new Set<string>();
    for (const r of targets.sort((a, b) =>
      `${a.itemGroupId}:${a.locationId}`.localeCompare(
        `${b.itemGroupId}:${b.locationId}`,
      ),
    )) {
      const key = JSON.stringify([r.itemGroupId, r.locationId]);
      if (lockedTargets.has(key)) continue;
      const group = this.core
        .listItemGroups(tenantId)
        .find((g) => g.id === r.itemGroupId);
      if (!group) throw new ConflictException("预留型号不存在，请人工复核");
      await this.facts.lockInventoryTargets(
        tenantId,
        r.locationId,
        [{ itemGroupId: r.itemGroupId, inventoryMode: group.inventoryMode }],
        tx,
      );
      await this.facts.lockAssetsForAllocation(
        tenantId,
        r.itemGroupId,
        r.locationId,
        tx,
      );
      lockedTargets.add(key);
    }
    const before = structuredClone(order.allocations);
    const movedModels = new Set<string>();
    const active = () =>
      order.allocations.filter((a) => ACTIVE_ASSIGNMENTS.includes(a.status));
    const at = new Date().toISOString();
    if (["preassign", "reassign"].includes(input.action)) {
      if (input.action === "reassign" && !input.selections?.length)
        throw new BadRequestException("请选择改配资源");
      const { options } = await this.buildCandidates(tenantId, order, tx);
      const selections: NonNullable<
        ManageRentalAllocationRequest["selections"]
      > =
        input.selections ??
        options.reservations
          .filter((r) => r.assignedQuantity < r.quantity)
          .map((r) => ({ reservationId: r.reservationId }));
      if (
        new Set(selections.map((s) => s.reservationId)).size !==
        selections.length
      )
        throw new BadRequestException("同一明细不可重复提交");
      const used = new Set(
        active()
          .map((a) => a.assetId)
          .filter(Boolean),
      );
      const optionsById = new Map(options.reservations.map(row => [row.reservationId, row]));
      let protectManual: boolean | undefined;
      for (const selected of selections) {
        const r = optionsById.get(selected.reservationId);
        if (!r) throw new BadRequestException("预留明细不存在或不属于本订单");
        const modelId = selected.itemGroupId ?? r.itemGroupId;
        const model = r.models.find((g) => g.itemGroupId === modelId);
        if (!model?.enabled)
          throw new ConflictException("型号已停用，不能继续分配");
        if (
          modelId !== r.itemGroupId &&
          (input.action !== "reassign" || !input.reason?.trim())
        )
          throw new BadRequestException("跨型号必须使用改配操作并填写原因");
        const previous = active().filter((a) =>
          a.metadata?.reservationId
            ? a.metadata.reservationId === r.reservationId
            : a.orderLineId === r.orderLineId &&
              a.itemGroupId === r.itemGroupId,
        );
        const preserveLock =
          input.action === "reassign" && previous.some(lockedAssignment);
        if (input.selections) {
          if (previous.some(lockedAssignment) && input.action !== "reassign")
            throw new ConflictException("已锁定资源只能通过改配更换");
          if (
            source === "automatic" &&
            previous.some((a) => a.metadata?.protected || lockedAssignment(a))
          )
            continue;
          previous.forEach((a) => {
            a.status = "released";
            if (a.assetId) used.delete(a.assetId);
          });
        }
        const remaining =
          r.quantity - (input.selections ? 0 : r.assignedQuantity);
        const candidates = new Map(r.candidates.filter(row => row.itemGroupId === modelId).map(row => [row.assetId, row]));
        const ids = selected.assetIds ??
          [...candidates.values()]
            .filter(c => c.available && !used.has(c.assetId))
            .slice(0, remaining)
            .map((c) => c.assetId);
        const quantity =
          r.inventoryMode === RentalInventoryMode.Serialized
            ? ids.length
            : (selected.quantity ?? remaining);
        if (
          !Number.isInteger(quantity) ||
          quantity <= 0 ||
          quantity > remaining
        )
          throw new ConflictException(
            `${r.itemGroupName} 无足够资源或数量不合法`,
          );
        if (
          r.inventoryMode === RentalInventoryMode.Serialized &&
          (new Set(ids).size !== ids.length ||
            ids.some(
              (id) =>
                used.has(id) ||
                !candidates.get(id)?.available,
            ))
        )
          throw new ConflictException(
            `${r.itemGroupName} 所选资产不可用，请刷新候选`,
          );
        if (modelId !== r.itemGroupId) {
          // 整条预留随实际型号迁移；部分分配也必须保留尚未配齐数量的库存保障。
          order.reservations.find(
            (x) => x.id === r.reservationId,
          )!.itemGroupId = modelId;
          movedModels.add(modelId);
        }
        // 首次写入前在原事务内读设置。工作空间锁一直持有到本次分配结束。
        if (protectManual === undefined) {
          const settings = await this.core.readVersionedBusinessSettings(tenantId, tx);
          protectManual = settings.settings.allocation?.protectManual ?? true;
        }
        const add = (assetId?: string) => {
          const locked = preserveLock;
          order.allocations.push({
            id: randomUUID(),
            orderId,
            orderLineId: r.orderLineId,
            itemGroupId: modelId,
            assetId,
            assetNo: assetId ? candidates.get(assetId)?.assetNo : undefined,
            quantity: assetId ? 1 : quantity,
            status: locked ? "locked" : "pre_assigned",
            metadata: {
              reservationId: r.reservationId,
              source,
              protected:
                source === "manual" &&
                protectManual === true,
              assignedAt: at,
              lockedAt: locked ? at : undefined,
              itemGroupName: model.name,
              locationId: r.locationId,
            },
          });
          if (assetId) used.add(assetId);
        };
        if (r.inventoryMode === RentalInventoryMode.Serialized)
          ids.forEach(add);
        else add();
      }
    } else {
      const requested = input.allocationIds && new Set(input.allocationIds);
      const chosen = requested ? active().filter(row => requested.has(row.id)) : active();
      if (!chosen.length || (requested && chosen.length !== requested.size))
        throw new BadRequestException("请选择本订单有效分配明细");
      for (const a of chosen) {
        if (input.action === "lock") {
          a.status = "locked";
          if (a.metadata) a.metadata.lockedAt = at;
        }
        if (input.action === "unlock") {
          a.status = "pre_assigned";
          if (a.metadata) a.metadata.lockedAt = undefined;
        }
        if (input.action === "release") a.status = "released";
      }
    }
    // 对整个最终组合再校验，而不是仅验证这次新增的一件。
    const requiresCapacity = !["release", "unlock"].includes(input.action);
    const supply = await this.buildCandidates(tenantId, order, tx, requiresCapacity);
    const availableAssets = new Set<string>();
    for (const r of supply.options.reservations) {
      for (const candidate of r.candidates) {
        if (candidate.available) availableAssets.add(candidate.assetId);
      }
    }
    const assigned = active();
    const complete = allocationComplete(order);
    if (requiresCapacity) {
      // 待签收、待仓收可能使同池其他预占延长。配齐前仍允许原型单件部分预分配，配齐时须保住未指定机号的后单。
      const selected = complete ? supply.options.reservations
        : supply.options.reservations.filter(row => stockBased(row) || movedModels.has(row.itemGroupId));
      const shortages = await this.capacityShortages(tenantId, order, tx, supply, selected);
      const pending = shortages.find(row => row.code === "configuration_unavailable");
      if (pending) throw new ConflictException(`${pending.name} 库存余额或原占用待核对`);
      if (shortages.length) throw new ConflictException(`${shortages[0].name} 可交付数量不足，请先处理库存`);
      const enabled = new Set(this.core.listItemGroups(tenantId).filter(row => row.status === "enabled").map(row => row.id));
      for (const row of assigned) {
        if (!row.itemGroupId || !enabled.has(row.itemGroupId)) throw new ConflictException("型号已停用，不能锁定");
        if (row.assetId && !availableAssets.has(row.assetId))
          throw new ConflictException("实际分配组合已不可用，不能锁定或保留冲突资源");
      }
      if (complete) await this.core.validateAllocationEquipment(tenantId, order, assigned, tx, actor);
    }
    const allLocked = allocationComplete(order, true);
    order.status = allLocked
      ? RentalCoreOrderStatus.ReadyForPickup
      : RentalCoreOrderStatus.Reserved;
    const invalid = assigned.some(row => row.assetId && !availableAssets.has(row.assetId));
    order.assignment = {
      ...state,
      revision: state.revision + 1,
      // This action changes resources without running the complete scan below.
      // Preserve its issue text, but never carry a prior scan cause forward.
      issueSource: undefined,
      issue: invalid
        ? "分配资源不可交付，请释放或改配"
        : !complete && source === "automatic"
          ? "资源未配齐，待人工处理"
          : undefined,
      history: [
        ...state.history,
        {
          id: randomUUID(),
          at,
          actor,
          action: input.action,
          ...(input.submissionId ? { submissionId: input.submissionId, expectedRevision: state.revision } : {}),
          reason: input.reason?.trim(),
          before,
          after: structuredClone(order.allocations),
        },
      ],
    };
    order.updatedAt = at;
    // 旧配货把资产写为 Reserved；首次转入时段分配后解除这份即时标记，
    // 但不得改动真实在租资产或其他旧订单仍持有的即时占用。
    const changes: Array<{ assetId: string; status: RentalAssetStatus }> = [];
    const retired = new Set(before.flatMap(row => row.status === "allocated" && row.assetId ? [row.assetId] : []));
    for (const row of order.allocations) {
      if (row.status === "allocated" && row.assetId) retired.delete(row.assetId);
    }
    if (retired.size) {
      const previous = await this.facts.listAssets(tenantId, tx, [...retired]);
      const reserved = previous.filter(row => retired.has(row.id) && row.status === RentalAssetStatus.Reserved);
      const occupied = reserved.length ? await tx.rentalAllocation.findMany({
        where: { assetId: { in: reserved.map(row => row.id) }, orderId: { not: orderId }, status: { in: ["allocated", "picked_up"] },
          order: { tenantId, workspaceId: await resolveScopeWorkspaceId(tx, tenantId) } },
        select: { assetId: true },
      }) : [];
      const held = new Set(occupied.map(row => row.assetId));
      for (const asset of reserved) {
        if (!held.has(asset.id)) changes.push({ assetId: asset.id, status: RentalAssetStatus.Available });
      }
    }
    await this.facts.saveOrderAggregate(order, changes, tx);
    return order;
  }

  async operationLock(
    tenantId: string,
    orderId: string,
    action: "acquire" | "release" | "force-release",
    userId: string,
    name: string,
    token: string | undefined,
    allowedStatuses: RentalCoreOrderStatus[] = [
      RentalCoreOrderStatus.ReadyForPickup,
      RentalCoreOrderStatus.Renting,
    ],
    reason?: string,
    existingTx?: TTransaction,
  ) {
    const run = async (tx: TTransaction) => {
        await this.facts.lockOrder(tenantId, orderId, tx);
        const order = await this.facts.findOrder(tenantId, orderId, tx);
        if (!order) throw new NotFoundException("订单不存在");
        if (!allowedStatuses.includes(order.status))
          throw new ConflictException("订单阶段已变化或没有该阶段的办理权限");
        if (
          ![
            RentalCoreOrderStatus.ReadyForPickup,
            RentalCoreOrderStatus.Renting,
          ].includes(order.status)
        )
          throw new ConflictException("只有待交付或在租订单可以办理交接");
        const state = order.assignment ?? { revision: 0, history: [] };
        const previous = state.operationLock;
        const normalizedReason = reason?.trim();
        if (action === "force-release") {
          if (!normalizedReason) throw new BadRequestException("人工解除交接锁必须填写原因");
          if (!previous) throw new ConflictException("当前订单没有可解除的交接锁");
          if (Date.parse(previous.expiresAt) <= Date.now()) throw new ConflictException("交接锁已过期，请刷新订单后继续办理");
          if (previous.ownerId === userId) throw new ConflictException("本人持有的交接锁请正常结束办理");
        }
        if (
          action !== "force-release" &&
          previous &&
          Date.parse(previous.expiresAt) > Date.now() &&
          (previous.ownerId !== userId || previous.token !== token)
        )
          throw new ConflictException(
            `${previous.ownerName} 正在办理，请其结束办理或等待锁过期`,
          );
        if (
          action === "release" &&
          (!previous || previous.ownerId !== userId || previous.token !== token)
        )
          throw new ConflictException("办理凭证无效，不能释放他人的操作锁");
        const at = new Date().toISOString();
        order.assignment = {
          ...state,
          revision: state.revision + 1,
          issueSource: undefined,
          operationLock:
            action === "acquire"
              ? {
                  ownerId: userId,
                  ownerName: name,
                  token: randomUUID(),
                  expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
                }
              : undefined,
          history: [
            ...state.history,
            {
              id: randomUUID(),
              at,
              actor: name,
              action: action === "force-release" ? "operation_force_release" : `operation_${action}`,
              reason:
                action === "force-release"
                  ? `${normalizedReason}（解除${previous?.ownerName ?? "其他员工"}的交接锁）`
                  : previous && Date.parse(previous.expiresAt) <= Date.now()
                  ? "超时后重新接手"
                  : undefined,
              before: [],
              after: [],
            },
          ],
        };
        await this.facts.saveOrderAggregate(order, [], tx);
        if (action === "force-release" && previous) {
          const workspaceId = getRequestWorkspaceId();
          if (!workspaceId) throw new ConflictException("缺少经营空间上下文，无法记录人工解除审计");
          await tx.operationLog.create({
            data: {
              tenantId,
              workspaceId,
              userId,
              rentalOrderId: order.id,
              action: "rental.order.operation_lock.force_release",
              detail: {
                operator: name,
                reason: normalizedReason,
                releasedOwnerId: previous.ownerId,
                releasedOwnerName: previous.ownerName,
                expiresAt: previous.expiresAt,
                revision: order.assignment.revision,
              },
            },
          });
          return { released: true, releasedOwnerName: previous.ownerName, expiresAt: previous.expiresAt };
        }
        return {
          token: order.assignment.operationLock?.token,
          expiresAt: order.assignment.operationLock?.expiresAt,
        };
    };
    if (existingTx) return run(existingTx);
    return this.prisma.$transaction(run, { isolationLevel: "ReadCommitted" });
  }

  /** Internal source read in the caller's original transaction. Never calls
   * scanOrder/recordIssue, acquires resource locks, starts a transaction or
   * substitutes an allocation preference for a formal near-fulfillment policy.
   * The existing fact reader preserves original order visibility. */
  async readRecordedFulfillmentIssue(tenantId: string, orderId: string, tx: TTransaction): Promise<RentalRecordedFulfillmentIssueSource | undefined> {
    const workspaceId = getRequestWorkspaceId(), identity = requestFingerprint(getRequestIdentity());
    if (!tx || !workspaceId || getRequestTenantId() !== tenantId) throw new ForbiddenException("履约来源缺少原事务或当前租户空间");
    const order = await this.facts.findOrder(tenantId, orderId, tx);
    if (getRequestTenantId() !== tenantId || getRequestWorkspaceId() !== workspaceId
      || requestFingerprint(getRequestIdentity()) !== identity) throw new ForbiddenException("履约来源读取期间授权范围变化");
    if (!order) return undefined;
    if (order.id !== orderId || order.tenantId !== tenantId) throw new ConflictException("履约来源订单与原范围不一致");
    const revision = order.assignment?.revision;
    if (![RentalCoreOrderStatus.Reserved, RentalCoreOrderStatus.ReadyForPickup].includes(order.status)
      || typeof order.assignment?.issue !== "string" || !order.assignment.issue.trim()
      || !Number.isSafeInteger(revision) || revision! < 1 || !order.fulfillmentLocationId
      || !Number.isFinite(Date.parse(order.startAt)) || !Number.isFinite(Date.parse(order.updatedAt))) return undefined;
    const raw = order.assignment?.issueSource;
    const hasRecordedAllocation = order.allocations.some(allocation =>
      ACTIVE_ASSIGNMENTS.includes(allocation.status) && Number.isFinite(allocation.quantity) && allocation.quantity > 0);
    const known = hasRecordedAllocation && raw && !Array.isArray(raw) && typeof raw === "object" &&
      Object.keys(raw).every(key => key === "version" || key === "code") &&
      raw.version === "rental-fulfillment-issue-1" && issueCodes.includes(raw.code);
    const issueSource = known ? structuredClone(raw) : undefined;
    return { tenantId, workspaceId, orderId, assignmentRevision: revision!, orderUpdatedAt: order.updatedAt,
      startAt: order.startAt, fulfillmentLocationId: order.fulfillmentLocationId, state: "issue_recorded",
      ...(issueSource ? { issueSource, sourceHash: requestFingerprint({ tenantId, workspaceId, orderId,
        assignmentRevision: revision, orderUpdatedAt: order.updatedAt, startAt: order.startAt,
        fulfillmentLocationId: order.fulfillmentLocationId, status: order.status, issueSource }) } : {}) };
  }

  /** 无论是否开启自动分配，都检查已有预分配/锁定；异常不自动解除资源锁。 */
  async scanOrder(tenantId: string, orderId: string) {
    return this.scanOrderInScope(tenantId, orderId);
  }

  private async scanOrderInScope(tenantId: string, orderId: string,
    workerScope?: { tenantId: string; workspaceId: string }) {
    return this.prisma.$transaction(
      async (tx) => {
        await this.facts.lockOrder(tenantId, orderId, tx);
        // 作业准入会持经营空间锁，沿原履约的订单→空间顺序，避免与续租或换货互等。
        if (workerScope) await this.workerAuthority?.assertCurrent({ ...workerScope, orderId }, tx);
        const order = await this.facts.findOrder(tenantId, orderId, tx);
        if (
          !order ||
          ![
            RentalCoreOrderStatus.Reserved,
            RentalCoreOrderStatus.ReadyForPickup,
          ].includes(order.status)
        )
          return order;
        const active = order.allocations.filter((a) =>
          ACTIVE_ASSIGNMENTS.includes(a.status),
        );
        if (!active.length) return order;
        const supply = await this.buildCandidates(tenantId, order, tx);
        const { options } = supply;
        const issues: string[] = [];
        const causes = new Set<FulfillmentIssueSource["code"]>();
        if (
          this.core
            .listLocations(tenantId)
            .find((l) => l.id === order.fulfillmentLocationId)?.status !==
          "enabled"
        ) {
          issues.push("领取地点已停用");
          causes.add("configuration_unavailable");
        }
        for (const a of active) {
          const row = options.reservations.find((r) =>
            a.metadata?.reservationId
              ? r.reservationId === a.metadata.reservationId
              : r.orderLineId === a.orderLineId &&
                r.itemGroupId === a.itemGroupId,
          );
          const model = row?.models.find(
            (m) => m.itemGroupId === a.itemGroupId,
          );
          if (!model?.enabled) {
            issues.push("预留或型号已失效");
            causes.add("configuration_unavailable");
          }
          if (a.assetId) {
            const c = row?.candidates.find(
              (x) => x.assetId === a.assetId && x.itemGroupId === a.itemGroupId,
            );
            if (!c?.available) {
              issues.push(
                `${a.assetNo ?? a.assetId}：${c?.reason ?? "资产不在约定地点或型号已变更"}`,
              );
              causes.add("assigned_resource_unavailable");
            }
          }
        }
        const selected = options.reservations.filter(row => row.assignedQuantity > 0);
        for (const shortage of await this.capacityShortages(tenantId, order, tx, supply, selected)) {
          issues.push(shortage.code === "configuration_unavailable"
            ? `${shortage.name}：库存余额或原占用待核对` : `${shortage.name}：可交付数量不足`);
          causes.add(shortage.code);
        }
        const issue = issues.length
          ? [...new Set(issues)].join("；")
          : !allocationComplete(order)
            ? "资源未配齐，待人工处理"
            : undefined;
        if (issue && !causes.size) causes.add("allocation_incomplete");
        // Keep every original text cause. A configuration/assigned-asset problem
        // takes precedence, so their concurrent quantity check cannot claim a
        // usable resource-shortage source. No inventory decision is changed.
        const code = issueCodes.find(value => causes.has(value));
        await this.recordIssue(order, issue, tx, code ? { version: "rental-fulfillment-issue-1", code } : undefined);
        return order;
      },
      { isolationLevel: "ReadCommitted" },
    );
  }

  private async recordIssue(
    order: RentalOrder,
    issue: string | undefined,
    tx: TTransaction,
    issueSource?: FulfillmentIssueSource,
  ) {
    if (order.assignment?.issue === issue && requestFingerprint(order.assignment?.issueSource ?? null) === requestFingerprint(issueSource ?? null)) {
      await this.captureFulfillment(order, tx);
      return;
    }
    const state = order.assignment ?? { revision: 0, history: [] };
    const at = new Date().toISOString();
    order.assignment = {
      ...state,
      revision: state.revision + 1,
      issue,
      issueSource: issue ? issueSource : undefined,
      history: [
        ...state.history,
        {
          id: randomUUID(),
          at,
          actor: "分配检查",
          action: issue ? "exception" : "exception_resolved",
          reason: issue ?? "资源恢复可交付",
          before: structuredClone(order.allocations),
          after: structuredClone(order.allocations),
        },
      ],
    };
    order.updatedAt = at;
    await this.facts.saveOrderAggregate(order, [], tx);
    await this.captureFulfillment(order, tx);
  }

  /** Participate after the original aggregate write, in that same transaction.
   * The adapter owns source/policy checks; absence stays uncaptured. Never scan,
   * start another transaction, swallow unknown results or call a model here. */
  private async captureFulfillment(order: RentalOrder, tx: TTransaction) {
    if (!this.failureEvents?.fulfillment) return;
    const workspaceId = getRequestWorkspaceId();
    if (!workspaceId || getRequestTenantId() !== order.tenantId) throw new ForbiddenException("履约事件缺少原事务的可信空间范围");
    await this.failureEvents.fulfillment(tx, { tenantId: order.tenantId, workspaceId }, order.id);
  }

  /** 自动操作仅在管理员显式开启时执行；逐订单事务，失败记录待人工处理。 */
  async runDue() {
    if (this.running || this.stopping) return;
    this.running = true;
    this.drain = new Promise<void>(resolve => { this.finishDrain = resolve; });
    try {
      const settings =
        await this.prisma.rentalTenantBusinessSettings.findMany();
      for (const row of settings) {
        if (this.stopping) break;
        const workerScope = { tenantId: row.tenantId, workspaceId: row.workspaceId };
        try {
          await this.workerAuthority?.assertCurrent(workerScope);
        } catch {
          // 一个租户停用或授权读取失败不阻断其他租户，也不把拒绝写成业务异常。
          this.logger.warn(`自动分配作业准入不可用 tenant=${row.tenantId} workspace=${row.workspaceId}`);
          continue;
        }
        const config = (row.settings as unknown as TenantRentalBusinessSettings)
          .allocation;
        await runWithRequestIdentity(
          {
            tenantId: row.tenantId,
            workspaceId: row.workspaceId,
            userId: "allocation-scheduler",
          },
          async () => {
            const orders = await this.facts.listOrders(row.tenantId);
            for (const candidate of orders.filter((o) =>
              [
                RentalCoreOrderStatus.Reserved,
                RentalCoreOrderStatus.ReadyForPickup,
              ].includes(o.status),
            )) {
              if (this.stopping) break;
              const order = await this.scanOrderInScope(row.tenantId, candidate.id, workerScope);
              // 扫描等待也计入排空；返回后已退出就不能开始下一段配货事务。
              if (this.stopping) break;
              if (
                !order ||
                order.status !== RentalCoreOrderStatus.Reserved ||
                order.assignment?.operationLock ||
                Date.parse(order.effectiveEndAt ?? order.endAt) <= Date.now() ||
                (!config?.autoPreassign && !config?.autoLock)
              )
                continue;
              const minutes = (Date.parse(order.startAt) - Date.now()) / 60_000;
              if (
                !(
                  (config.autoPreassign &&
                    minutes <= config.preassignDays * 1440) ||
                  (config.autoLock && minutes <= config.lockMinutes)
                )
              )
                continue;
              try {
                await this.prisma.$transaction(
                  async (tx) => {
                    await this.facts.lockOrder(row.tenantId, order.id, tx);
                    await this.workerAuthority?.assertCurrent({ ...workerScope, orderId: order.id }, tx);
                    let current = order;
                    if (!allocationComplete(current))
                      current = await this.manage(
                        row.tenantId,
                        order.id,
                        {
                          action: "preassign",
                          expectedRevision: current.assignment?.revision ?? 0,
                        },
                        tx,
                        "自动分配",
                        "automatic",
                      );
                    if (
                      config.autoLock &&
                      minutes <= config.lockMinutes &&
                      allocationComplete(current)
                    )
                      await this.manage(
                        row.tenantId,
                        order.id,
                        {
                          action: "lock",
                          expectedRevision: current.assignment?.revision ?? 0,
                        },
                        tx,
                        "自动锁定",
                        "automatic",
                      );
                  },
                  { isolationLevel: "ReadCommitted" },
                );
              } catch (error) {
                // 已进入的事务已排空，退出期间保留原结果，不能另开失败写入事务。
                if (this.stopping) break;
                await this.prisma.$transaction(async (tx) => {
                  // 当前收尾准入失效后不能为这次自动执行写入失败事实；保留原未知结果供核对。
                  await this.facts.lockOrder(row.tenantId, order.id, tx);
                  await this.workerAuthority?.assertCurrent({ ...workerScope, orderId: order.id }, tx);
                  const latest = await this.facts.findOrder(
                    row.tenantId,
                    order.id,
                    tx,
                  );
                  if (
                    !latest ||
                    latest.status !== RentalCoreOrderStatus.Reserved
                  )
                    return;
                  const issue =
                    error instanceof ConflictException ||
                    error instanceof BadRequestException
                      ? error.message
                      : "自动分配失败，请人工复核";
                  // 扫描后若人工已处理，不能将旧失败覆盖到新结果上。
                  if (
                    (latest.assignment?.revision ?? 0) !==
                    (order.assignment?.revision ?? 0)
                  )
                    return;
                  await this.recordIssue(latest, issue, tx);
                }, { isolationLevel: "ReadCommitted" });
              }
            }
          },
        );
      }
    } finally {
      this.running = false;
      this.finishDrain?.();
      this.finishDrain = undefined;
      this.drain = undefined;
    }
  }
}
