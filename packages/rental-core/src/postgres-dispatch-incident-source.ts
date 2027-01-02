/** 共用原异常、派单、站点和影响份额核对。检查、案件及通知另核各自权限。 */
import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { dispatchRelatedRevision, readDispatchRoute } from "./postgres-dispatch-storage";
import { dispatchReturnCargo, loadDispatchManifest } from "./postgres-dispatch-execution";
import { dispatchRouteResources } from "./transport-dispatch-relief";
import { DISPATCH_EXECUTE } from "./transport-dispatch";
import type { DispatchActor, DispatchTx } from "./transport-dispatch-access";

export async function readDispatchIncidentSource(tx: DispatchTx, actor: DispatchActor,
  query: { routeId: string; revision?: number; incidentRevision: number; stop: number }) {
  const route = await readDispatchRoute(tx, actor, query.routeId, query.revision);
  if (!route || !actor.managesRoute(route.createdBy)
    && !(actor.allowed(DISPATCH_EXECUTE) && dispatchRouteResources(route).driverId === actor.userId))
    throw new NotFoundException("当前责任范围未找到该路线");
  const incident = await dispatchRelatedRevision(tx, actor, route, query.incidentRevision);
  if (incident.command.action !== "incident" || incident.state !== "incident"
    || incident.recordedBy !== dispatchRouteResources(incident).driverId) throw new ConflictException("请核对明确的运输异常原修订");
  const command = incident.command, manifest = loadDispatchManifest(incident);
  const selected = route.plan.stops[query.stop - 1], entry = manifest[query.stop - 1];
  if (!selected || !entry) throw new BadRequestException("原异常站点不存在");
  let items = entry.items;
  if (["missing", "damage", "lost"].includes(command.kind)) {
    dispatchReturnCargo(incident, manifest, command);
    const affected = new Map(command.affected!.map(part => [part.allocationId, part.quantity]));
    if (affected.size !== command.affected!.length) throw new ConflictException("原异常分配重复，须核对原件");
    items = entry.items.flatMap(item => {
      const quantity = affected.get(item.allocationId);
      return quantity ? [{ ...item, quantity }] : [];
    });
    if (!items.length) throw new BadRequestException("该站不在原异常实物范围");
  } else if (["refused", "absent", "address", "window"].includes(command.kind) && query.stop !== incident.stop
    || selected.source.direction === "outbound" && query.stop < incident.stop)
    throw new BadRequestException("该站不在原异常后续办理范围");
  return { route, incident: { ...incident, command }, selected, items };
}
