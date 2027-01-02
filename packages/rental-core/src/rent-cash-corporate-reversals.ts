/** Apply current original corporate reversals to a verified attribution history.
 * No history is deleted: reverse dependent refund attribution, then the original
 * collection attribution before assigning replacement funds. */
import { reconciledCashPartsByLine, splitAssetCash } from "./asset-cash-portions";
import { rentCashTargetKey, type RentCashBasis, type RentCashReconciliation } from "./rent-cash-reconciliation";

export function reflectCorporateCashReversals(bases: readonly RentCashBasis[],
  sheet: Omit<RentCashReconciliation, "canAllocate" | "canReverse">) {
  const revoked = new Set(sheet.events.filter(row => row.origin && row.reversal).map(row => row.id));
  if (!revoked.size) return { ...sheet, sourceReversed: false };
  const parts = reconciledCashPartsByLine(sheet);
  const records = new Map(bases.map(basis => [rentCashTargetKey(basis), basis]));
  let sourceReversed = false;
  const lines = sheet.lines.map(line => {
    const key = rentCashTargetKey(line), assigned = parts.get(key) ?? [];
    const voided = assigned.reduce((sum, part) => sum + (revoked.has(part.event.id) ? Math.round(part.amount * 100) : 0), 0);
    if (!voided) return line;
    sourceReversed = true;
    const basis = records.get(key);
    const totals = basis && splitAssetCash(basis, new Map(line.assets.map(row => [row.assetId, row])), assigned);
    // 只冲原笔实际分得的份额。无法还原到分时保留原行及可撤销的操作，逐件金额待核。
    const assets = totals && [...totals.values()].reduce((sum, row) => sum + row.voided, 0) === voided
      ? line.assets.map(asset => {
        const { received, refunded, voided } = totals.get(asset.assetId)!;
        return { ...asset, voided: voided / 100, net: (received - refunded - voided) / 100 };
      }) : [];
    return { ...line, voided: voided / 100, collectable: 0, refundable: 0, assets };
  });
  return { ...sheet, sourceReversed, lines,
    events: sheet.events.map(row => revoked.has(row.id) ? { ...row, remaining: 0 } : row) };
}
