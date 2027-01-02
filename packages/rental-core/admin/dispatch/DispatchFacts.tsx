import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, Button, DataTableText, DatePicker, Form, ListSection, RecordDetailStack, RecordFacts,
  Table, useCompactList } from "@rental-os/platform-admin/ui";
import { assetProfileId, type DispatchItem, type DispatchManifestItem, type DispatchParcelItem, type DispatchPlan, type DispatchPreview, type TransportLoad } from "@rental-os/rental-core";
import { isValidTimeZone } from "@rental-os/rental-core/business-day";
import { businessDateBinding, businessInstantValid } from "../business-date";
import { rentalOrderSessionIdentity, useRentalOrderContext } from "../orders/page-context";
import { detailStatusLabels } from "../orders/orderDetailPresentation";
import { directionLabels } from "./messages";

export function dispatchTime(value: string | null | undefined, zone: string | undefined, locale: string) {
  if (!value || !Number.isFinite(Date.parse(value))) return "—";
  if (!zone || !isValidTimeZone(zone)) return value;
  return new Intl.DateTimeFormat(locale, { timeZone: zone, dateStyle: "medium", timeStyle: "medium" }).format(new Date(value));
}

export function DispatchTimeField({ name, label, zone, original, fixed }: {
  name: string | Array<string | number>; label: string; zone: string; original?: string; fixed?: boolean;
}) {
  const { t } = useLocale();
  return <Form.Item name={name} label={t(label) + " · " + zone} {...businessDateBinding(zone, original)}
    rules={[{ required: true }, { validator: async (_, value?: string) => {
      if (!businessInstantValid(value)) throw new Error(t("请核对营业时区和时间"));
    } }]}>
    <DatePicker showTime needConfirm showNow={false} format="YYYY-MM-DD HH:mm:ss" disabled={fixed} />
  </Form.Item>;
}

export function DispatchOrder({ id, label }: { id: string; label?: string }) {
  const { session, navigation, getSession, runtime } = useRentalOrderContext();
  const identity = rentalOrderSessionIdentity(session, runtime.currentSessionEpoch());
  if (!session.hasPermission("rental-os:order:view")) return null;
  return <Button type="link" onClick={() => {
    const now = getSession();
    if (now.sessionVerified && now.authenticated && now.hasPermission("rental-os:order:view")
      && rentalOrderSessionIdentity(now, runtime.currentSessionEpoch()) === identity) navigation.openOrder(id);
  }}>{label ?? id}</Button>;
}

export function DispatchLoad({ value }: { value: TransportLoad }) {
  const { t, locale } = useLocale();
  return <>{t("{pieces} 件 · {grams} 克 · {volume} 立方厘米", { pieces: value.pieces.toLocaleString(locale),
    grams: value.grams.toLocaleString(locale), volume: value.cubicCentimeters.toLocaleString(locale) })}</>;
}

type GoodsRow = DispatchItem | DispatchManifestItem | DispatchParcelItem;
export function DispatchGoods({ items }: { items: GoodsRow[] }) {
  const { t } = useLocale(), { compact, toggle } = useCompactList();
  const showLine = items.some(row => "orderLineId" in row);
  const amount = (row: GoodsRow) => "sourceQuantity" in row
    ? t("本次 {count} / 原分配 {total}", { count: row.quantity, total: row.sourceQuantity }) : row.quantity;
  return <ListSection title={t("物品核对")} extra={toggle}>
    <Table dataSource={items} rowKey="allocationId" pagination={items.length > 20 ? { pageSize: 20 } : false} scroll={{ x: "max-content" }}
      compactRow={compact ? row => <RecordFacts items={[
        { key: "group", label: t("型号编号"), value: row.itemGroupId }, { key: "asset", label: t("单件资产"), value: row.assetId ?? "—" },
        { key: "allocation", label: t("原分配编号"), value: row.allocationId, wide: true },
        ...("orderLineId" in row ? [{ key: "line", label: t("原订单行"), value: row.orderLineId }] : []),
        { key: "amount", label: t("数量"), value: amount(row) }
      ]} /> : undefined} columns={[
        { title: t("型号与单件"), render: (_, row) => <DataTableText primary={row.itemGroupId} secondary={row.assetId ?? undefined} /> },
        ...(showLine ? [{ title: t("原订单行"), dataIndex: "orderLineId" }] : []),
        { title: t("原分配编号"), dataIndex: "allocationId" },
        { title: t("数量"), render: (_, row) => amount(row) }
      ]} />
  </ListSection>;
}

// 只接受按原站序冻结的清单。改派后不能用同号订单的新配货补写旧站。
export function matchesManifest(plan: DispatchPlan, preview: DispatchPreview) {
  const manifest = preview.manifest;
  if (!Array.isArray(manifest) || !Array.isArray(plan.stops) || !plan.stops.length || plan.stops.length > 100
    || manifest.length !== plan.stops.length) return false;
  const orders = new Set<string>(), allocationsSeen = new Set<string>();
  return manifest.every((entry, index) => {
    const stop = plan.stops[index];
    if (!entry || !stop || !stop.source || stop.source.kind !== "local" || !["outbound", "collection"].includes(stop.source.direction)
      || !assetProfileId.safeParse(entry.orderId).success || entry.orderId !== stop.source.orderId || orders.has(entry.orderId)
      || !Array.isArray(entry.items) || !entry.items.length || !Array.isArray(stop.goods)
      || stop.goods.some(item => !item || !assetProfileId.safeParse(item.allocationId).success
        || !Number.isSafeInteger(item.quantity) || item.quantity <= 0)) return false;
    const allocations = new Map(stop.goods.map(item => [item.allocationId, item.quantity]));
    if (allocations.size !== stop.goods.length || entry.items.length !== allocations.size) return false;
    orders.add(entry.orderId);
    return entry.items.every(item => {
      if (!item || !assetProfileId.safeParse(item.allocationId).success || !assetProfileId.safeParse(item.orderLineId).success
        || !assetProfileId.safeParse(item.itemGroupId).success || item.assetId !== null && !assetProfileId.safeParse(item.assetId).success
        || allocationsSeen.has(item.allocationId) || allocationsSeen.size >= 1000
        || !Number.isSafeInteger(item.quantity) || item.quantity <= 0 || !Number.isSafeInteger(item.sourceQuantity)
        || item.quantity !== allocations.get(item.allocationId) || item.sourceQuantity < item.quantity) return false;
      allocationsSeen.add(item.allocationId);
      return true;
    });
  });
}

/** 返仓或接管仅定位原冻结份额，缺证或冲突时不给出已核的物品归属。 */
export function dispatchManifestPortions(plan: DispatchPlan, preview: DispatchPreview,
  portions: ReadonlyArray<Pick<DispatchItem, "allocationId" | "quantity">> | undefined) {
  if (!matchesManifest(plan, preview) || !Array.isArray(portions) || portions.some(item => !item)) return null;
  const manifest = preview.manifest!.flatMap(entry => entry.items.map(item => ({
    ...item, orderId: entry.orderId, plannedQuantity: item.quantity
  })));
  const originals = new Map(manifest.map(item => [item.allocationId, item]));
  if (originals.size !== manifest.length || new Set(portions.map(item => item.allocationId)).size !== portions.length) return null;
  const result: typeof manifest = [];
  for (const item of portions) {
    const original = originals.get(item.allocationId);
    if (!original || !Number.isSafeInteger(item.quantity) || item.quantity <= 0 || item.quantity > original.quantity) return null;
    result.push({ ...original, quantity: item.quantity });
  }
  return result;
}

export function DispatchJourney({ plan, preview }: { plan: DispatchPlan; preview: DispatchPreview }) {
  const { t, locale } = useLocale(), { compact, toggle } = useCompactList();
  const at = (value: string) => dispatchTime(value, preview.timeZone, locale);
  const manifest = matchesManifest(plan, preview) ? preview.manifest : undefined;
  const destination = (index: number) => index === plan.stops.length ? t("回仓") : t("第 {n} 站", { n: index + 1 });
  return <RecordDetailStack>
    <RecordFacts items={[
      { key: "driver", label: t("配送人员"), value: plan.driverId + " · " + t("修订") + " " + plan.driverRevision },
      { key: "capacity", label: t("核定运力"), value: plan.capacityId + " · " + t("修订") + " " + plan.capacityRevision },
      { key: "window", label: t("预计装车至卸货结束"), value: at(preview.startsAt) + " — " + at(preview.endsAt) + " · " + preview.timeZone, wide: true },
      { key: "peak", label: t("各项峰值载荷"), value: <DispatchLoad value={preview.peak} />, wide: true },
      { key: "travel", label: t("人工行驶缓冲依据"), value: plan.manualTravelBasis, wide: true },
      { key: "loading", label: t("装车 / 返程 / 卸货（分钟）"), value: [plan.loadingMinutes, plan.returnMinutes, plan.unloadingMinutes].join(" / ") }
    ]} />
    <ListSection title={t("分段占用")} extra={toggle}>
      <Table rowKey="fromStop" dataSource={preview.legs} pagination={false} scroll={{ x: "max-content" }}
        compactRow={compact ? leg => <RecordFacts items={[
          { key: "to", label: t("前往"), value: destination(leg.fromStop) }, { key: "at", label: t("计划出发"), value: at(leg.departAt) },
          { key: "arrival", label: t("最早到达"), value: at(leg.earliestArrivalAt) },
          { key: "load", label: t("途中载荷"), value: <DispatchLoad value={leg.load} />, wide: true }
        ]} /> : undefined} columns={[
          { title: t("前往"), render: (_, leg) => destination(leg.fromStop) }, { title: t("计划出发"), render: (_, leg) => at(leg.departAt) },
          { title: t("最早到达"), render: (_, leg) => at(leg.earliestArrivalAt) }, { title: t("途中载荷"), render: (_, leg) => <DispatchLoad value={leg.load} /> }
        ]} />
    </ListSection>
    {!manifest && <Alert type="warning" title={t("本版缺少可核对的装载清单，请核对原派单。")}/>}
    {plan.stops.map((stop, index) => {
      const entry = manifest?.[index];
      return <ListSection key={stop.source.orderId} title={destination(index) + " · " + t(directionLabels[stop.source.direction])}>
        <RecordFacts items={[
          { key: "order", label: t("原订单"), value: <DispatchOrder id={stop.source.orderId} /> },
          { key: "state", label: t("派单时订单状态"), value: entry ? t(detailStatusLabels[entry.orderStatus as keyof typeof detailStatusLabels] ?? "待核实") : t("待核实") },
          { key: "source", label: t("配送发生项"), value: stop.source.occurrenceId ?? t("原单约定"), wide: true },
          { key: "range", label: t("原预约窗"), value: entry ? at(entry.windowStart) + " — " + at(entry.windowEnd) : t("待核实"), wide: true },
          { key: "arrive", label: t("到站安排"), value: at(stop.arrivalAt) },
          { key: "minutes", label: t("行驶 / 装卸（分钟）"), value: stop.travelMinutes + " / " + stop.handlingMinutes },
          { key: "conditions", label: t("现场条件"), value: stop.siteConditions, wide: true },
          { key: "qualifications", label: t("所需资质"), value: stop.requiredQualifications.join(" · ") },
          { key: "handling", label: t("装卸要求"), value: stop.requiredHandling.join(" · ") || "—" },
          { key: "load", label: t("本站载荷"), value: <DispatchLoad value={stop.load} />, wide: true },
          { key: "reference", label: t("载荷依据"), value: stop.loadReference, wide: true }
        ]} />
        {entry && <DispatchGoods items={entry.items} />}
      </ListSection>;
    })}
  </RecordDetailStack>;
}
