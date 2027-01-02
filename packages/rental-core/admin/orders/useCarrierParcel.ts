/** 手工发运和客户交寄沿原里程碑办理。浏览器仅保留原号、方向和摘要，恢复时从原单重新取证，不用当前配货重建旧包裹。 */
import { useState } from "react";
import { useLocale } from "@rental-os/platform-admin/locale";
import type { CreateRentalCarrierShipmentEventRequest, RentalCarrierShipmentEvent, RentalOrder } from "@rental-os/rental-core";
import { useAssetOperation } from "../catalog/useAssetOperation";
import { rentalOrderSessionIdentity, rentalOrderSessionScope, useRentalOrderContext } from "./page-context";
import { returnOperationHash } from "./return-operation-reference";

type Input = CreateRentalCarrierShipmentEventRequest;
type Contents = NonNullable<Input["contents"]>;
type Reference = { operationId: string; type: Input["type"]; hash: string };
type Result = { status: "unknown" } | { status: "committed"; operationId: string; event: RentalCarrierShipmentEvent }
  | { status: "rejected"; operationId: string; error: unknown };

function parse(value: unknown): Reference | null {
  const row = value as Reference | null;
  return row && Object.keys(row).sort().join() === "hash,operationId,type" && typeof row.operationId === "string"
    && /^[0-9a-f-]{36}$/u.test(row.operationId) && typeof row.hash === "string" && /^[0-9a-f]{64}$/u.test(row.hash)
    && (row.type === "outbound_dispatched" || row.type === "customer_handoff") ? row : null;
}

/** 只取本方向原单已锁定或仍持有的分配。套装、换货用实际组成型号，不根据报价行扩展或拼凑。 */
export function carrierParcelItems(order: RentalOrder, type: Input["type"]) {
  const lines = new Map(order.lines.map(line => [line.id, line]));
  return order.allocations.filter(item => type === "outbound_dispatched"
    ? item.status === "locked" || item.status === "allocated" : item.status === "picked_up").map(item => {
    const line = lines.get(item.orderLineId);
    return { ...item, name: item.metadata?.itemGroupName || (line?.itemGroupId === item.itemGroupId ? line?.itemGroupName : undefined) };
  }).sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export function useCarrierParcel(order: RentalOrder) {
  const { t } = useLocale();
  const { api, session, getSession, runtime } = useRentalOrderContext();
  const owner = rentalOrderSessionScope(session), scopeKey = rentalOrderSessionIdentity(session, runtime.currentSessionEpoch());
  const currentScopeKey = () => rentalOrderSessionIdentity(getSession(), runtime.currentSessionEpoch());
  const [denied, setDenied] = useState(false);
  const canRead = () => !!owner && !denied && order.tenantId === getSession().tenant?.tenantId
    && getSession().authenticated && getSession().hasPermission("rental-os:order:view");
  const canWrite = () => canRead() && getSession().hasPermission("rental-os:order:operate");
  const receipt = async (ref: Reference, event?: RentalCarrierShipmentEvent): Promise<Result> => {
    const contents = event?.parcelContents;
    if (!event?.id || event.orderId !== order.id || event.tenantId !== order.tenantId
      || event.workspaceId !== session.currentWorkspaceId || event.type !== ref.type || !contents
      || contents.version !== "carrier-parcel-1" || !contents.hash || !Array.isArray(contents.items)
      || contents.direction !== (ref.type === "outbound_dispatched" ? "outbound" : "collection")) return { status: "unknown" };
    const { occurredAt, carrierName, trackingNumber, evidenceFileAssetIds } = event;
    const hash = await returnOperationHash({ type: ref.type, occurredAt, carrierName, trackingNumber, evidenceFileAssetIds,
      contents: { version: contents.version, orderUpdatedAt: contents.orderUpdatedAt, confirmed: true,
        items: contents.items.map(({ allocationId, quantity }) => ({ allocationId, quantity })) } });
    return hash === ref.hash ? { status: "committed", operationId: ref.operationId, event } : { status: "unknown" };
  };
  const original = useAssetOperation<Reference, Result>({ scopeKey, currentScopeKey,
    operationScopeKey: owner ? JSON.stringify([owner, order.id]) : undefined }, {
    name: "carrier-parcel", parse, current: canRead, onDenied: () => setDenied(true),
    original: async ref => {
      const rows = await api.carrierShipmentEventOriginal(order.id, ref.operationId);
      return receipt(ref, rows.length === 1 ? rows[0] : undefined);
    },
    matches: (ref, result) => result.status === "rejected" || result.event.type === ref.type
  });
  const record = async (data: Input & { contents: Contents }, assertForm: () => void) => {
    const ref = { operationId: crypto.randomUUID(), type: data.type, hash: await returnOperationHash(data) };
    const result = await original.run({ ref, assertWrite: () => {
      assertForm();
      if (!canWrite()) throw new Error(t("经营范围已变化"));
    }, send: async () => {
      let event: RentalCarrierShipmentEvent;
      try { event = await api.createCarrierShipmentEvent(order.id, data, ref.operationId); }
      catch (error) {
        // 只有本次单事务明确拒绝才能重新编辑。超时、撤权、恢复失败和不完整的成功响应仍保留原号。
        const failure = error as { response?: { status?: number }; status?: number } | null;
        const code = failure?.response?.status ?? failure?.status;
        if (code === 400 || code === 409 || code === 422) return { status: "rejected", operationId: ref.operationId, error };
        throw error;
      }
      return receipt(ref, event);
    } });
    if (result.status === "rejected") throw result.error;
    return result.event;
  };
  return { ...original, scopeKey, record, canRead, canWrite };
}
