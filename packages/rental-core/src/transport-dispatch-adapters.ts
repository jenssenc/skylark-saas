/** 宿主显式装配的运输参加者，由 application 服务端出口提供。事务方法只读原配置和绑定，网络观察沿 query。
 * 原凭据及业务准入由宿主和原来源持有，Core 只消费获权绑定。 */
import type { DispatchTx } from "./transport-dispatch-access";
import type { DispatchPlan } from "./transport-dispatch";
import type { DispatchCarrierEvent, DispatchCarrierObservation, DispatchCarrierOriginal, DispatchCarrierQuery,
  DispatchExternalFailure, DispatchRoutingObservation, DispatchRoutingPoint } from "./transport-dispatch-external";

export interface DispatchExternalScope { tenantId: string; workspaceId: string; locationId: string }
export type DispatchAdapterAvailability =
  | { status: "available"; provider: string }
  | { status: "unavailable"; code: DispatchExternalFailure; provider: string | null };
export interface DispatchCarrierBinding extends DispatchExternalScope, Pick<DispatchCarrierQuery, "orderId" | "direction">, DispatchCarrierOriginal {
  id: string; revision: string; provider: string; integrationId: string; originalOperationId: string;
}
/** observed.sourceHash 对应本次完整绑定/坐标依据的 requestFingerprint，适配还须核 Provider 回应中的原商户及外部单。 */
export type DispatchProviderResult<T> = { status: "observed"; sourceHash: string; observation: T } | { status: "unknown" }
  | { status: "unavailable" };
export interface DispatchCarrierCallbackRequest {
  provider: string; integrationId: string;
  rawBody: Uint8Array; headers: Readonly<Record<string, string | readonly string[] | undefined>>;
}
export interface DispatchVerifiedCarrierCallback extends DispatchExternalScope, Pick<DispatchCarrierQuery, "orderId" | "direction"> {
  provider: string; integrationId: string; bindingId: string; externalOrderId: string;
  event: DispatchCarrierEvent;
}
export interface DispatchCarrierAdapter {
  /** 在调用方事务中核真实配置、当前租户政策和原账户。查询旧单时按传入绑定核原供应方。 */
  availability(tx: DispatchTx, scope: DispatchExternalScope, binding?: DispatchCarrierBinding): Promise<DispatchAdapterAvailability>;
  /** 只返回该原单原方向唯一的持久申请及外部单绑定，可早于实物交接。歧义或缺原件拒绝或返回 null。
   * 原操作、外部单、承运商和运单号均取自受信原件，不能由手工轨迹反推。回调另核实际发运或交寄。 */
  original(tx: DispatchTx, scope: DispatchExternalScope, source: Pick<DispatchCarrierQuery, "orderId" | "direction">): Promise<DispatchCarrierBinding | null>;
  /** 查询固定原外部单。完整轨迹须覆盖同方向已验签的原事件号、状态及时点，分页未读全须 complete=false。
   * 超时或 unknown 后沿同一绑定查询。 */
  query(binding: Readonly<DispatchCarrierBinding>, signal: AbortSignal): Promise<DispatchProviderResult<DispatchCarrierObservation>>;
  /** 校验原字节签名、时间窗、供应方及原商户账户后返回映射。签名失败须拒绝。 */
  verifyCallback(request: DispatchCarrierCallbackRequest, signal: AbortSignal): Promise<DispatchVerifiedCarrierCallback>;
}
/** 地图点按本次已确认的执行安排编号，sourceStops 中 0 为本安排起点，其余为原路线站号及原仓归返点。
 * 救援起点须由 positionReference 指向真实位置原件，退回原仓时可仅有起终两点。 */
export interface DispatchRoutingSelection {
  sourceRevision: number; sourceStops: number[]; positionReference?: string;
}
export interface DispatchRoutingBasis extends DispatchExternalScope {
  provider: string; revision: string; routeId: string; planRevision: number;
  departureAt: string; points: DispatchRoutingPoint[];
  sourceRevision?: number; sourceStops?: number[]; positionReference?: string;
}
export interface DispatchRoutingAdapter {
  availability(tx: DispatchTx, scope: DispatchExternalScope): Promise<DispatchAdapterAvailability>;
  /** 取得已确认安排的真实坐标。plan 为初始安排或实际接管后的剩余安排，救援退回时 stops 为空。
   * 救援须回显 selection 并按真实位置原件提供起点，缺证返回 null；普通旧适配可沿原四参实现。 */
  original(tx: DispatchTx, scope: DispatchExternalScope, plan: Readonly<DispatchPlan>, planRevision: number,
    selection?: Readonly<DispatchRoutingSelection>): Promise<DispatchRoutingBasis | null>;
  /** plannedDepartures 按本次地图区间顺序给出已核出发时点，含等候与装卸。早到须等候，晚到仍须留足装卸时间。 */
  query(basis: Readonly<DispatchRoutingBasis>, signal: AbortSignal,
    plannedDepartures?: readonly string[]): Promise<DispatchProviderResult<DispatchRoutingObservation>>;
}
export interface DispatchCarrierCallbackAuthority {
  /** 宿主在已验签后绑定精确原对象，沿 Tenant/Core→Order→原空间/集成锁序建立同一业务事务。
   * consume 前及 revalidate 中均核真实部署、Core 授权、原空间和原商户配置；范围不得来自未验签字段。 */
  withOriginal<T>(subject: Readonly<DispatchVerifiedCarrierCallback>,
    consume: (tx: DispatchTx, revalidate: () => Promise<void>) => Promise<T>): Promise<T>;
}
export interface DispatchExternalAdapters {
  carrier?: DispatchCarrierAdapter;
  routing?: DispatchRoutingAdapter;
  callbackAuthority?: DispatchCarrierCallbackAuthority;
}
