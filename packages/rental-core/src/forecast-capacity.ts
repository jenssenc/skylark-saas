/** 固定运行和养护效果共用同一库存读口。按整段租期观察，不拆占用、不锁货、不用现量回填历史。 */
import { BadRequestException, ForbiddenException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { assertForecastCurrent, forecastAllows, type ForecastActor } from "./forecast-access";
import type { ForecastServices } from "./forecast-application";
import type { ForecastCapacitySource, ForecastSourceQuery } from "./forecast";

export async function readForecastCapacity(tx: Prisma.TransactionClient, services: ForecastServices, actor: ForecastActor,
  locationId: string, itemGroupIds: readonly string[], period: NonNullable<ForecastSourceQuery["capacity"]>,
  observedAt: string): Promise<ForecastCapacitySource> {
  assertForecastCurrent(actor, locationId);
  if (!forecastAllows(actor, "rental-core:asset:view")) throw new ForbiddenException("缺少原库存读取权限");
  const { startAt, endAt } = period;
  if (!(Date.parse(startAt) >= Date.parse(observedAt) && Date.parse(endAt) > Date.parse(startAt)))
    throw new BadRequestException("当前容量只可观察快照之后的目标租期");
  const result = await services.primary.core.readAvailabilityInTransaction(actor.tenantId, {
    locationId, startAt, endAt, lines: itemGroupIds.map(itemGroupId => ({ itemGroupId, quantity: 1 }))
  }, tx, AbortSignal.timeout(15000), () => assertForecastCurrent(actor, locationId));
  assertForecastCurrent(actor, locationId);
  if (result.locationId !== locationId || result.startAt !== startAt || result.endAt !== endAt
    || result.lines.length !== itemGroupIds.length || new Set(result.lines.map(l => l.itemGroupId)).size !== itemGroupIds.length
    || result.lines.some(l => !itemGroupIds.includes(l.itemGroupId) || l.requestedQuantity !== 1
      || !Number.isSafeInteger(l.availableQuantity) || l.availableQuantity < 0))
    throw new BadRequestException("原库存容量结果不完整");
  return { observedAt, startAt, endAt, locationId, source: "rental.readAvailabilityInTransaction",
    lines: result.lines.map(({ itemGroupId, inventoryMode, availableQuantity, reasons }) =>
      ({ itemGroupId, inventoryMode, availableQuantity, reasons })) };
}
