import type { DispatchIncident, DispatchManifestItem, DispatchRouteDetail, TransportLoad } from "@rental-os/rental-core/clients/staff";
import { isReliefReceiver, isTaskDriver, type TaskAction } from "../../api/dispatch";
import { formatBusinessDate, formatBusinessTime, zonedParts, zoneSupported } from "../../core/time";

export const states: Record<DispatchRouteDetail["state"], string> = {
  assigned: "待接单", accepted: "已接单，待装车", en_route: "前往站点", in_review: "已到场，待核交接", returning: "返仓中",
  completed: "路线已完成", cancelled: "路线已取消", declined: "已拒单，待安排", incident: "异常待处理"
};
export const incidents: Record<DispatchIncident["kind"], string> = {
  refused: "客户拒收", absent: "客户不在", address: "地址有误", window: "时段有误", vehicle: "车辆故障", driver: "人员异常",
  missing: "缺件", damage: "损坏", lost: "丢失"
};
export function time(value: string, zone: string) {
  if (!Number.isFinite(Date.parse(value))) return "时间待核";
  if (!zone || !zoneSupported(zone)) return value;
  return formatBusinessDate(value, zone) + " " + formatBusinessTime(value, zone) + ":" + String(zonedParts(new Date(value), zone).second).padStart(2, "0");
}
function weight(load: TransportLoad) {
  return load.pieces + " 件 · " + load.grams + " 克 · " + load.cubicCentimeters + " 立方厘米";
}
export function manifestMatches(route: DispatchRouteDetail) {
  const { plan, preview } = route;
  if (!Array.isArray(preview.manifest) || !Array.isArray(plan.stops) || !plan.stops.length || plan.stops.length > 100
    || preview.manifest.length !== plan.stops.length) return false;
  const id = (value: unknown) => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/u.test(value);
  const seen = new Set<string>(), orders = new Set<string>();
  return preview.manifest.every((row, index) => {
    const stop = plan.stops[index];
    if (!row || !stop || !stop.source || stop.source.kind !== "local" || !["outbound", "collection"].includes(stop.source.direction)
      || !id(row.orderId) || row.orderId !== stop.source.orderId || orders.has(row.orderId)
      || !Array.isArray(row.items) || !row.items.length || !Array.isArray(stop.goods) || stop.goods.length !== row.items.length
      || stop.goods.some(item => !item || !id(item.allocationId) || !Number.isSafeInteger(item.quantity) || item.quantity <= 0)) return false;
    const goods = new Map(stop.goods.map(item => [item.allocationId, item.quantity]));
    if (goods.size !== stop.goods.length) return false;
    orders.add(row.orderId);
    return row.items.every(item => {
      if (!item || !id(item.allocationId) || !id(item.orderLineId) || !id(item.itemGroupId) || item.assetId !== null && !id(item.assetId)
        || seen.has(item.allocationId) || seen.size >= 1000 || !Number.isSafeInteger(item.quantity) || item.quantity <= 0
        || !Number.isSafeInteger(item.sourceQuantity) || item.quantity !== goods.get(item.allocationId) || item.sourceQuantity < item.quantity) return false;
      seen.add(item.allocationId);
      return true;
    });
  });
}
export function taskActions(route: DispatchRouteDetail): TaskAction[] {
  if (route.relief) return isReliefReceiver(route) ? reliefItems(route) ? ["relief_accept", "relief_decline"] : ["relief_decline"] : [];
  if (!isTaskDriver(route)) return [];
  if (route.state === "assigned") return manifestMatches(route) ? ["accept", "decline"] : ["decline"];
  if (!manifestMatches(route)) return [];
  const returning = route.returnLoad?.goods ?? (route.execution?.plan.mode === "return" ? route.execution.preview.goods : undefined);
  if (returning && !manifestItemsFor(route, returning)) return [];
  switch (route.state) {
    case "accepted": return ["depart"];
    case "en_route": return ["arrive", "incident"];
    case "in_review": return route.action === "arrive" ? ["handover", "incident"] : [];
    case "returning": return returning || route.action === "backhaul" ? ["incident"] : ["warehouse", "incident"];
    case "incident": return ["backhaul"];
    default: return [];
  }
}
export function reliefItems(route: DispatchRouteDetail): DispatchManifestItem[] | null {
  return route.relief ? manifestItemsFor(route, route.relief.preview.goods) : null;
}
export function manifestItemsFor(
  route: DispatchRouteDetail,
  goods: ReadonlyArray<Pick<DispatchManifestItem, "allocationId" | "quantity">> | undefined
): DispatchManifestItem[] | null {
  if (!manifestMatches(route) || !Array.isArray(goods)) return null;
  const all = route.preview.manifest!.flatMap(row => row.items), seen = new Set<string>();
  const items: DispatchManifestItem[] = [];
  for (const row of goods) {
    if (!row) return null;
    const matches = all.filter(item => item.allocationId === row.allocationId);
    if (seen.has(row.allocationId) || matches.length !== 1 || !Number.isSafeInteger(row.quantity)
      || row.quantity <= 0 || row.quantity > matches[0].quantity) return null;
    seen.add(row.allocationId); items.push({ ...matches[0], quantity: row.quantity });
  }
  return items;
}
export function purpose(route: DispatchRouteDetail) {
  const current = route.plan.stops[route.stop - 1];
  if (route.relief) return isReliefReceiver(route)
    ? "按本次救援原安排，在原故障位置核对全部实际接管物品。确认接管后才变更保管责任。"
    : "已有待确认的救援安排。接收人确认实物前仍沿当前保管责任核对，由调度人员管理原安排。";
  if (route.state === "incident") return "核对车上仍由本人保管的货物。按实际数量登记返仓，丢失或缺少的物品另循原处置。";
  if (route.returnLoad || route.action === "backhaul" || route.execution?.plan.mode === "return") return "返仓安排已登记，须由其他获权接收人独立清点。原订单验收另行核对。";
  if (route.state === "returning") return "各站交接已登记。回收件仍须仓库按原单验收，逐站核对原归还操作号。";
  if (route.state === "accepted") return "请逐件核实本趟送出物品。错货、缺货或需换型请先联系原配货人员。";
  if (route.state === "in_review" && current) return current.source.direction === "outbound"
    ? "请先办理原订单交付，取得原领取或检查的操作号，再核对本站物品。"
    : "按本次清单核对后请客户现场签字。回收后物品在途，回仓仍需按原单验收。";
  return "客户签收、租金及库存状态请分别核对原订单和验收记录。";
}
export function itemTitle(item: DispatchManifestItem) {
  return ["型号 " + item.itemGroupId, ...(item.assetId ? ["单件 " + item.assetId] : []),
    "订单行 " + item.orderLineId, "原分配 " + item.allocationId, "本次 " + item.quantity + " / 原分配 " + item.sourceQuantity].join("\n");
}
export function presentRoute(route: DispatchRouteDetail) {
  const { plan, preview, execution } = route;
  const at = (value: string) => time(value, preview.timeZone);
  const manifest = manifestMatches(route) ? preview.manifest : undefined;
  const portions = (rows: { allocationId: string; quantity: number }[], label: string) => rows.map(row => {
    const matches = manifest?.flatMap(entry => entry.items.filter(item => item.allocationId === row.allocationId)
      .map(item => ({ orderId: entry.orderId, item }))) ?? [];
    const original = matches.length === 1 && Number.isSafeInteger(row.quantity) && row.quantity > 0
      && row.quantity <= matches[0].item.quantity ? matches[0] : undefined;
    return [label + row.quantity, "原分配 " + row.allocationId, ...(original
      ? ["原订单 " + original.orderId, "订单行 " + original.item.orderLineId, "型号 " + original.item.itemGroupId,
        ...(original.item.assetId ? ["单件 " + original.item.assetId] : []), "本次计划份额 " + original.item.quantity]
      : ["原物品归属待核，请核对冻结清单与原单"])].join("\n");
  }).join("\n\n");
  const stops = plan.stops.map((stop, index) => {
    const entry = manifest?.[index], leg = preview.legs.find(row => row.fromStop === index);
    const replacementIndex = execution?.plan.stops.findIndex(row => row.stop === index + 1) ?? -1;
    const replacement = execution?.plan.stops[replacementIndex];
    // 接管首段从故障点 0 出发，后续路段沿原站号追溯。
    const replacementFrom = replacementIndex > 0 ? execution?.plan.stops[replacementIndex - 1]?.stop : 0;
    const replacementLeg = replacement && execution?.preview.legs.find(row => row.fromStop === replacementFrom);
    const number = index + 1, stage = stop.source.direction === "outbound" ? "送出" : "回收";
    return { orderId: stop.source.orderId, number, title: "第 " + number + " 站 · " + stage, recoverable: false,
      pickup: isTaskDriver(route) && stop.source.direction === "outbound" && number === route.stop && route.state === "in_review" && !!entry,
      receive: isTaskDriver(route) && stop.source.direction === "collection" && number < route.stop && route.state === "returning" && !!entry,
      current: number === route.stop && ["en_route", "in_review"].includes(route.state),
      facts: ["原订单 " + stop.source.orderId, stop.source.occurrenceId ? "配送发生项 " + stop.source.occurrenceId : "原订单约定",
        entry ? "原预约窗 " + at(entry.windowStart) + " 至 " + at(entry.windowEnd) : "原预约窗待核",
        "原预计到站 " + at(stop.arrivalAt), "原行驶 " + stop.travelMinutes + " 分钟 · 原装卸 " + stop.handlingMinutes + " 分钟",
        ...(replacement ? ["接管后预计到站 " + at(replacement.arrivalAt),
          "接管后行驶 " + replacement.travelMinutes + " 分钟 · 装卸 " + replacement.handlingMinutes + " 分钟",
          "接管后途中载荷 " + (replacementLeg ? weight(replacementLeg.load) : "待核实")] : []),
        "现场条件 " + stop.siteConditions, "所需资质 " + stop.requiredQualifications.join("、"),
        ...(stop.requiredHandling.length ? ["装卸要求 " + stop.requiredHandling.join("、")] : []),
        "本站载荷 " + weight(stop.load), "载荷依据 " + stop.loadReference,
        ...(leg ? ["原计划途中载荷 " + weight(leg.load)] : [])].join("\n"),
      items: entry?.items.map(item => ({ id: item.allocationId, text: itemTitle(item) })) ?? [] };
  });
  const incident = route.incident;
  const returnIncident = route.returnIncident;
  const sameIncident = incident?.revision !== undefined && Number.isSafeInteger(incident.revision) && incident.revision > 0
    && incident.revision === returnIncident?.revision;
  const incidentFacts = (value: NonNullable<DispatchRouteDetail["incident"]>) => ["异常类型 " + incidents[value.kind],
    "异常原件修订 " + (value.revision !== undefined && Number.isSafeInteger(value.revision) && value.revision > 0
      && value.revision <= route.revision ? value.revision : "待核实"), "原异常凭证 " + value.reference,
    "实物保管情况 " + value.custody, "联系尝试 " + (value.contactAttempt ?? "未提供"),
    "位置依据 " + (value.positionReference ?? "未提供"),
    ...(value.stockSourceDocumentNo ? ["库存来源单号 " + value.stockSourceDocumentNo] : []),
    ...(value.affected?.length ? [portions(value.affected, "本次涉及数量 ")] : [])].join("\n");
  const returnLoad = route.returnLoad;
  const relief = route.relief, resources = execution?.plan ?? plan;
  const returnFrom = execution?.plan.stops.length ? execution.plan.stops[execution.plan.stops.length - 1].stop : 0;
  const returnLeg = execution?.preview.legs.find(row => row.fromStop === returnFrom);
  const returning = returnLoad?.goods ?? (execution?.plan.mode === "return" ? execution.preview.goods : undefined);
  return { title: states[route.state], purpose: purpose(route), stops, missingManifest: !manifest,
    missingReturnLoad: !!returning && !manifestItemsFor(route, returning),
    missingReturnIncident: !!returning && !returnIncident,
    returnIncidentTitle: sameIncident ? "返仓起因与当前异常" : "返仓起因",
    returnIncidentFacts: returnIncident ? incidentFacts(returnIncident) : "",
    reliefFacts: relief ? ["原救援安排号 " + relief.operationId + " · 修订 " + relief.revision,
      "待接管人员 " + relief.plan.driverId + " · 修订 " + relief.plan.driverRevision,
      "待接管运力 " + relief.plan.capacityId + " · 修订 " + relief.plan.capacityRevision,
      "原故障位置依据 " + relief.plan.positionReference, "计划接管至卸货 " + at(relief.plan.startsAt) + " 至 " + at(relief.preview.endsAt),
      "后续安排 " + (relief.plan.mode === "return" ? "回原仓核验" : "沿原剩余站点继续"),
      "原保管人 " + relief.preview.fromDriverId + " · 原运力 " + relief.preview.fromCapacityId,
      reliefItems(route) ? (relief.preview.goods.length ? portions(relief.preview.goods, "待接管数量 ") : "原安排清单无随车物品") : "接管物品与原冻结清单无法核对，须联系调度人员重新安排"].join("\n") : "",
    incidentFacts: incident && !sameIncident ? incidentFacts(incident) : "",
    returnLoadFacts: returnLoad ? ["原返仓凭证 " + returnLoad.reference, returnLoad.goods.length
      ? portions(returnLoad.goods, "实际返仓数量 ") : "本次返仓清单未登记物品。"].join("\n") : "",
    facts: ["路线 " + route.routeId + " · 修订 " + route.revision + " · 排程修订 " + route.planRevision,
      "当前保管人 " + resources.driverId + " · 修订 " + resources.driverRevision,
      "当前运力 " + resources.capacityId + " · 修订 " + resources.capacityRevision,
      "原计划装车至卸货 " + at(preview.startsAt) + " 至 " + at(preview.endsAt), "营业时区 " + preview.timeZone,
      ...(execution ? ["原接管安排号 " + execution.offerOperationId + " · 修订 " + execution.offerRevision,
        "实际接管 " + at(execution.acceptedAt) + " · 凭证 " + execution.reference,
        "接管前人员 " + execution.fromDriverId + " · 运力 " + execution.fromCapacityId,
        "接管后预计卸货结束 " + at(execution.preview.endsAt),
        "接管后各项峰值 " + weight(execution.preview.peak),
        "接管后返仓途中载荷 " + (returnLeg ? weight(returnLeg.load) : "待核实"),
        manifestItemsFor(route, execution.preview.goods) ? (execution.preview.goods.length
          ? portions(execution.preview.goods, "实际接管数量 ") : "原接管清单无随车物品")
          : "接管物品与原冻结清单无法核对，请重新读取任务"] : []),
      "原计划各项峰值 " + weight(preview.peak), "原装车 / 返程 / 卸货（分钟） " + [plan.loadingMinutes, plan.returnMinutes, plan.unloadingMinutes].join(" / "),
      "行驶缓冲依据 " + plan.manualTravelBasis, "上次事件 " + at(route.occurredAt),
      ...(route.reason ? ["原办理依据 " + route.reason] : []),
      ...(route.originReceipts.length ? ["关联原收据 " + route.originReceipts.join("、")] : [])].join("\n") };
}
