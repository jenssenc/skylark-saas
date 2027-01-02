/** 工单只引用已发生的耗材领用或已确认采购行，候选数量并非当前未分配数量，提交时由原业务复核。 */
import type { PreventiveMaterialEntry } from "../../src/preventive-materials";
import type { AcquisitionList } from "../../src/asset-acquisitions";
import type { RentalItemGroup, RentalStockLedgerEntry } from "../../src/contracts";

type Part = Extract<PreventiveMaterialEntry, { kind: "consume" | "purchase" }>;
export type PartChoice = { value: string; label: string; part: Omit<Part, "quantity" | "cycleId" | "fileIds"> &
  ({ kind: "consume"; ledgerEntryId: string } | { kind: "purchase"; acquisitionId: string; revision: number; lineId: string }); maximum: number };

export async function materialOptions(api: {
  itemGroups(): Promise<RentalItemGroup[]>;
  stockLedger(filters: { locationId: string; limit: number; sourceDocumentNo?: string }): Promise<RentalStockLedgerEntry[]>;
  acquisitions(input: { offset: number }): Promise<AcquisitionList>;
}, locationId: string, kind: Part["kind"],
  offset: number, document: string, at: (time: string) => string) {
  const rows: PartChoice[] = [];
  const items = new Map((await api.itemGroups()).map(group => [group.id, group]));
  if (kind === "consume") {
    const ledger = await api.stockLedger({ locationId, limit: 200, ...(document && { sourceDocumentNo: document }) });
    for (const entry of ledger) {
      const group = items.get(entry.itemGroupId);
      if (entry.locationId !== locationId || entry.operationType !== "consume" || entry.entryKind !== "out"
        || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(entry.operationId)
        || entry.sourceOrderId || entry.sourceDispositionId || entry.sourceInspectionId || entry.maintenanceDelta !== 0
        || entry.quantityDelta >= 0 || group?.inventoryMode !== "consumable" || !group.unit) continue;
      rows.push({ value: entry.id, maximum: -entry.quantityDelta,
        label: [at(entry.createdAt), group.name, group.code, -entry.quantityDelta + " " + group.unit, entry.sourceDocumentNo, entry.id].filter(Boolean).join(" · "),
        part: { kind, ledgerEntryId: entry.id, itemGroupId: group.id, unit: group.unit } });
    }
    return { rows, nextOffset: null };
  }
  const page = await api.acquisitions({ offset });
  for (const { status, fields, id, revision } of page.rows) {
    if (status !== "confirmed" || fields.source !== "purchased") continue;
    for (const line of fields.lines) {
      if (line.locationId !== locationId || !line.unit) continue;
      const item = items.get(line.itemGroupId);
      rows.push({ value: [id, revision, line.id].join(":"), maximum: line.quantity,
        label: [fields.sourceReference, fields.supplierName, item?.name ?? line.itemGroupId, line.quantity + " " + line.unit, line.id].join(" · "),
        part: { kind, itemGroupId: line.itemGroupId, unit: line.unit, acquisitionId: id, revision, lineId: line.id } });
    }
  }
  return { rows, nextOffset: page.hasMore && page.rows.length ? page.offset + page.rows.length : null };
}
