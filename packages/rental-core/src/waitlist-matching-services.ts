/** 候选服务安排只取当次原报价快照。按原选择顺序核显式时地和原缺省解析，容量与权限仍由原供给事务复核。 */
import { ServiceUnavailableException } from "@nestjs/common";
import type { RentalQuoteSnapshotV1 } from "./contracts";
import type { WaitlistCandidate } from "./waitlist";
import { readWaitServicePreview } from "./waitlist-service-preview";

export function waitlistQuoteServicePreview(quote: Pick<RentalQuoteSnapshotV1, "request" | "serviceSnapshots">,
  workspaceId: string): NonNullable<WaitlistCandidate["servicePreview"]> {
  const selections = quote.request.services ?? [];
  if (!Array.isArray(selections) || !Array.isArray(quote.serviceSnapshots)
    || quote.serviceSnapshots.length !== selections.length)
    throw new ServiceUnavailableException("候补缺少对应的原服务安排");
  const seen = new Set<string>();
  const preview = Array.from(quote.serviceSnapshots, (row, index) => {
    const selected = selections[index];
    if (!row || !selected || typeof row.serviceId !== "string" || !row.serviceId
      || typeof row.serviceLocationId !== "string" || !row.serviceLocationId || seen.has(row.serviceId)
      || row.workspaceId !== workspaceId || row.serviceId !== selected.serviceId
      || !Number.isSafeInteger(row.quantity) || row.quantity < 1 || row.quantity !== selected.quantity
      || row.capacityQuantity !== selected.quantity
      || row.serviceLocationId !== (selected.serviceLocationId ?? quote.request.fulfillmentLocationId)
      || typeof row.scheduledStartAt !== "string" || typeof row.scheduledEndAt !== "string"
      || row.scheduledStartAt !== (selected.scheduledStartAt ?? quote.request.startAt)
      || row.scheduledEndAt !== (selected.scheduledEndAt ?? quote.request.endAt)
      || !Number.isFinite(Date.parse(row.scheduledStartAt)) || !Number.isFinite(Date.parse(row.scheduledEndAt))
      || Date.parse(row.scheduledEndAt) <= Date.parse(row.scheduledStartAt))
      throw new ServiceUnavailableException("候补原服务安排与选择或空间依据不一致");
    seen.add(row.serviceId);
    return { serviceId: row.serviceId, quantity: row.quantity, scheduledStartAt: row.scheduledStartAt,
      scheduledEndAt: row.scheduledEndAt, serviceLocationId: row.serviceLocationId };
  });
  readWaitServicePreview({ servicePreview: preview });
  return preview;
}
