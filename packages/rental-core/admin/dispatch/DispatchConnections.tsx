/** 外部能力只读取当前宿主正式供给。自营排程与原承运单继续沿各自入口办理。 */
import { useState } from "react";
import { QueryState } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, DataTableText, RecordDetailStack, RecordDisclosure, RecordFacts } from "@rental-os/platform-admin/ui";
import { DISPATCH_EXTERNAL_FAILURES, dispatchExternalProvider, type DispatchExternalAvailability } from "@rental-os/rental-core";
import { dispatchTime } from "./DispatchFacts";
import { externalCapabilityLabels } from "./messages";
import { useDispatchRead, type DispatchWork } from "./useDispatch";

function validCapability(value: DispatchExternalAvailability) {
  if (!value) return false;
  return value.status === "available" ? value.code === "adapter_ready" && dispatchExternalProvider.safeParse(value.provider).success
    : value.status === "unavailable" && DISPATCH_EXTERNAL_FAILURES.includes(value.code)
      && (value.provider === null || dispatchExternalProvider.safeParse(value.provider).success);
}

export function DispatchConnections({ work, locationId, zone }: { work: DispatchWork; locationId: string; zone: string }) {
  const { t, locale } = useLocale(), [requested, setRequested] = useState(false);
  const query = useDispatchRead(work, ["connections", locationId], requested, async () => {
    const view = await work.api.capabilities(locationId);
    if (view?.locationId !== locationId || !Number.isFinite(Date.parse(view.observedAt))
      || !validCapability(view.carrier) || view.carrier.fallback !== "original_shipments"
      || !validCapability(view.routing) || view.routing.fallback !== "manual_schedule")
      throw new Error(t("外部能力暂不可核对，请按原入口办理。"));
    return view;
  });
  const view = query.value;
  const capability = (value: DispatchExternalAvailability) => <DataTableText primary={t(externalCapabilityLabels[value.code])}
    secondary={t("原供应方") + " · " + (value.provider ?? t("未提供"))} />;
  return <RecordDisclosure title={t("承运与地图能力")}><RecordDetailStack>
    <ActionButton variant="secondary" label={t("核对当前宿主能力")} pending={query.loading} onAction={async () => {
      work.check(); setRequested(true); await query.onRetry();
    }} />
    {requested && <QueryState {...query}>{view && <RecordFacts items={[
      { key: "time", label: t("观察时间"), value: dispatchTime(view.observedAt, zone, locale) },
      { key: "carrier", label: t("承运服务"), value: capability(view.carrier), wide: true },
      { key: "routing", label: t("地图与预计到达"), value: capability(view.routing), wide: true }
    ]} />}</QueryState>}
    {view && <><p>{t("承运原结果沿原运单及可信事件核对。")}</p>
      <p>{t("自营路线仍按已核人工行驶缓冲安排。")}</p></>}
  </RecordDetailStack></RecordDisclosure>;
}
