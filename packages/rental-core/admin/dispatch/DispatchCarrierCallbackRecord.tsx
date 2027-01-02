/** 沿本单原回执或供应方事件读取留据。缺结果保留原号，交付与计租另核原订单。 */
import { useState } from "react";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { Col, Row } from "antd";
import { QueryState } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, Form, Input, RecordDetailStack, RecordDisclosure, RecordFacts, Select } from "@rental-os/platform-admin/ui";
import { dispatchCarrierCallbackLookup, dispatchCarrierEvent, dispatchExternalProvider, dispatchExternalTime,
  type DispatchCarrierCallbackLookup, type DispatchCarrierCallbackResult } from "@rental-os/rental-core";
import { dispatchTime } from "./DispatchFacts";
import { carrierObservationLabels } from "./messages";
import { useDispatchRead, type DispatchWork } from "./useDispatch";

type Fields = { mode: "receipt" | "event"; receiptId: string; provider: string; eventId: string; direction?: "outbound" | "collection" };
function callbackFields(input?: DispatchCarrierCallbackLookup, direction?: "outbound" | "collection"): Fields {
  if (!input || "receiptId" in input)
    return { mode: "receipt", receiptId: input?.receiptId ?? "", provider: "", eventId: "", direction };
  return { mode: "event", receiptId: "", provider: input.provider, eventId: input.eventId, direction: input.direction };
}

function matchesCallback(value: DispatchCarrierCallbackResult, input: DispatchCarrierCallbackLookup) {
  if (!value || value.orderId !== input.orderId) return false;
  if (value.status !== "unknown" && (value.status !== "recorded" || value.review !== "original_order"
    || !dispatchCarrierCallbackLookup.safeParse({ orderId: value.orderId, receiptId: value.receiptId }).success
    || !dispatchExternalProvider.safeParse(value.provider).success || !["outbound", "collection"].includes(value.direction)
    || !dispatchExternalTime.safeParse(value.receivedAt).success || !dispatchCarrierEvent.safeParse(value.event).success
    || value.eventId !== value.event.eventId || Date.parse(value.receivedAt) < Date.parse(value.event.occurredAt))) return false;
  return "receiptId" in input ? "receiptId" in value && value.receiptId === input.receiptId
    : "provider" in value && value.provider === input.provider && "direction" in value && value.direction === input.direction
      && "eventId" in value && value.eventId === input.eventId;
}

export function DispatchCarrierCallbackRecord({ work, orderId, zone, direction }: {
  work: DispatchWork; orderId: string; zone?: string; direction?: "outbound" | "collection";
}) {
  const { t, locale } = useLocale();
  const cache = useQueryClient(), owner = JSON.stringify([work.scope, orderId, direction]);
  const referenceKey = ["rental-core", "dispatch", work.scope, "carrier-callback-reference", orderId, direction];
  // 仅保存主动提交的原件定位。重新进入须显式核对，缓存不提供留据事实或读权。
  const reference = useQuery<DispatchCarrierCallbackLookup>({ queryKey: referenceKey, queryFn: skipToken,
    gcTime: Infinity, meta: { liveRefresh: false } });
  const [draft, setDraft] = useState(() => ({ owner, fields: callbackFields(reference.data, direction) }));
  const fields = !work.current() ? callbackFields() : draft.owner === owner ? draft.fields : callbackFields(reference.data, direction);
  const [request, setRequest] = useState<string>();
  const input = dispatchCarrierCallbackLookup.safeParse(fields.mode === "receipt"
    ? { orderId, receiptId: fields.receiptId.trim() }
    : { orderId, provider: fields.provider.trim(), eventId: fields.eventId.trim(), direction: direction ?? fields.direction });
  const identity = JSON.stringify([owner, input.success ? input.data : null]), requested = request === identity;
  const query = useDispatchRead(work, ["carrier-callback-original", orderId, direction, input.success ? input.data : null], requested && input.success, async () => {
    if (!input.success) throw new Error(t("请核对原回执号或原供应方、方向及事件号。"));
    const next = await work.api.carrierCallbackOriginal(input.data);
    if (!matchesCallback(next, input.data) || next.status === "recorded" && direction !== undefined && next.direction !== direction)
      throw new Error(t("承运回调原件不符，请保留原号并重新核对。"));
    return next;
  });
  const change = (patch: Partial<Fields>) => {
    work.check(); setRequest(undefined); setDraft({ owner, fields: { ...fields, ...patch } });
  };
  const read = async () => {
    work.check();
    if (!input.success) throw new Error(t("请核对原回执号或原供应方、方向及事件号。"));
    cache.setQueryData<DispatchCarrierCallbackLookup>(referenceKey, input.data);
    setRequest(identity);
    await query.onRetry();
  };
  const view = query.value;
  const at = (value: string) => dispatchTime(value, zone, locale);
  return <RecordDisclosure title={t("核对原承运回调")}><RecordDetailStack>
    <Form layout="vertical" disabled={query.loading} onSubmitCapture={event => {
      event.preventDefault(); event.stopPropagation(); if (!query.loading) void read().catch(() => undefined);
    }}>
      <Row gutter={[16, 0]}>
        <Col xs={24} md={12}><Form.Item label={t("回调核对方式")}>
          <Select aria-label={t("回调核对方式")} value={fields.mode} onChange={mode => change({ mode })} options={[
            { value: "receipt", label: t("按原回执号") }, { value: "event", label: t("按原供应方事件号") }
          ]} />
        </Form.Item></Col>
        {fields.mode === "receipt" ? <Col xs={24} md={12}><Form.Item label={t("原回执号（64 位 SHA-256）")}>
          <Input aria-label={t("原回执号（64 位 SHA-256）")} value={fields.receiptId} maxLength={64}
            onChange={event => change({ receiptId: event.target.value })} />
        </Form.Item></Col> : <>
          <Col xs={24} md={12}><Form.Item label={t("原供应方")}>
            <Input aria-label={t("原供应方")} value={fields.provider} maxLength={80} onChange={event => change({ provider: event.target.value })} />
          </Form.Item></Col>
          <Col xs={24} md={12}><Form.Item label={t("承运方向")}>
            <Select aria-label={t("承运方向")} value={direction ?? fields.direction} disabled={direction !== undefined}
              placeholder={t("请选择承运方向")} onChange={direction => change({ direction })}
              options={[{ value: "outbound", label: t("承运去程") }, { value: "collection", label: t("承运返程") }]} />
          </Form.Item></Col>
          <Col xs={24} md={12}><Form.Item label={t("原事件号")}>
            <Input aria-label={t("原事件号")} value={fields.eventId} maxLength={191} onChange={event => change({ eventId: event.target.value })} />
          </Form.Item></Col>
        </>}
      </Row>
      <ActionButton label={t("核对原承运回调")} disabled={!input.success} pending={query.loading} onAction={read} />
    </Form>
    {requested && <QueryState {...query}>{view && (view.status === "unknown"
      ? <Alert type="warning" title={t("原承运回调留据待核，请继续沿同一原号核对。")} />
      : <><Alert type="success" title={t("原承运回调已留据")} /><RecordFacts items={[
          { key: "receipt", label: t("原回执号"), value: view.receiptId, wide: true },
          { key: "order", label: t("原订单"), value: view.orderId, wide: true },
          { key: "provider", label: t("原供应方"), value: view.provider },
          { key: "direction", label: t("承运方向"), value: t(view.direction === "outbound" ? "承运去程" : "承运返程") },
          { key: "event", label: t("原事件号"), value: view.eventId, wide: true },
          { key: "status", label: t("承运观察状态"), value: t(carrierObservationLabels[view.event.status]) },
          { key: "occurred", label: t("发生时间"), value: at(view.event.occurredAt) },
          { key: "received", label: t("回调留据时间"), value: at(view.receivedAt) }
        ]} /></>)}</QueryState>}
    <p>{t("回调留据与供应方当前查询分别核对，原交付、计租及库存仍沿原订单和仓库验收办理。")}</p>
  </RecordDetailStack></RecordDisclosure>;
}
