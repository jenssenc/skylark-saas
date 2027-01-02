/** 后台代办的单协议对账资料。仅投影已核结算行，用接收号核对实物，隔离原订单、账户、凭证和内部经手人。 */
import { ConflictException, NotFoundException } from "@nestjs/common";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { assetProfileId } from "./asset-operating-profile";
import { PARTNER_EXPORT, partnerMonth, type PartnerAgreement, type PartnerStatement } from "./partner-assets";
import { partnerPaymentPosition, paymentState } from "./partner-payments";
import { requestFingerprint } from "./postgres-idempotency";
import { invalidPartner, type PartnerActor, type PartnerRecord } from "./postgres-partner-storage";

export const statementQuery = z.object({ operatorId: assetProfileId, month: partnerMonth,
  previewToken: z.string().regex(/^[0-9a-f]{64}$/u).optional() }).strict();

/** 同月可能有多次追加及分行争议。各次只列实际确认的差额，保留实付和待追回的原口径。 */
export function partnerStatement(actor: PartnerActor, record: PartnerRecord, month: string,
  conflicts: PartnerAgreement["conflicts"], expected?: string): PartnerStatement {
  const receipts = new Map(record.receipts.map(receipt => [receipt.id, receipt]));
  const changed = new Set(conflicts.filter(row => row.code === "source_changed").map(row => row.receiptId));
  const settlements: PartnerStatement["settlements"] = [];
  let zone: string | undefined;
  for (const bill of record.settlements) {
    if (bill.status !== "confirmed" || bill.month !== month) continue;
    zone ??= bill.zone;
    const { paymentStatus, paid, paidByLine, remaining } = partnerPaymentPosition(bill);
    if (bill.zone !== zone || bill.currency !== record.terms.currency || !bill.confirmedAt || !paymentStatus
      || bill.difference === null || bill.outstanding === null || paid !== bill.paid) throw invalidPartner();
    const lines = bill.lines.filter(line => line.confirmed).map(line => {
      const { id, receiptId, quantity, base, deductions, payable, previouslyConfirmed, difference, disputed } = line;
      const receipt = receipts.get(receiptId);
      if (!receipt || !isDeepStrictEqual(line.target, receipt.target) || quantity !== receipt.quantity
        || base === null || payable === null || difference === null || line.gaps.length) throw invalidPartner();
      if (changed.has(receiptId)) throw new ConflictException("本期已确认行的合作实物归属待核，请先核对原接收");
      const { kind, id: targetId, revision } = receipt.target;
      const linePaid = paidByLine.get(id) ?? null;
      return { id, receiptId, kind, target: { kind, id: targetId, revision }, quantity, receivedAt: receipt.receivedAt,
        base, deductions, payable, previouslyConfirmed, difference, disputed, paid: linePaid,
        outstanding: remaining.get(id) ?? difference, paymentStatus: paymentState(difference, linePaid) };
    });
    if (!lines.length) throw invalidPartner();
    settlements.push({ id: bill.id, termsRevision: bill.termsRevision, confirmedAt: bill.confirmedAt,
      difference: bill.difference, paid, outstanding: bill.outstanding, paymentStatus, lines });
  }
  if (!zone) throw new NotFoundException("该合作协议本月没有已确认的对账行");
  const view = { agreementId: record.id, agreementNo: record.agreementNo, operatorId: record.operatorId,
    partnerName: record.partnerName, revision: record.revision, month, zone, currency: record.terms.currency,
    mode: record.terms.fee.mode, settlements, canExport: actor.has(PARTNER_EXPORT) };
  const { tenantId, workspaceId, userId, audience, locations, own } = actor;
  const previewToken = requestFingerprint({ tenantId, workspaceId, userId, audience, own,
    locations: locations ? [...locations].sort() : null, view });
  if (expected !== undefined && expected !== previewToken) throw new ConflictException("合作对账资料或读取范围已变化，请重新预览");
  return { ...view, previewToken };
}
