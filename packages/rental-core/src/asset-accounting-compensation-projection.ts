/** 逐项赔偿的期间证据与当前字段裁剪。原应收和订单款不参与租金、经营收支的二次合计。 */
import { ForbiddenException } from "@nestjs/common";
import type { AssetCompensation, AssetCompensationFund, AssetCompensationInsuranceFund, AssetCompensationPartner } from "./asset-accounting-compensation";
import type { AssetPeriodSnapshot } from "./asset-accounting-period";
import type { AssetAccounting } from "./asset-accounting";
import { accountingGapSource, type AccountingGapSource } from "./asset-accounting-gaps";
import { businessDateKey } from "./business-day";
import { requestFingerprint } from "./postgres-idempotency";
import { sumMoney } from "./money";
import { insuranceCompareTime } from "./rental-insurance-policy";

export const compensationKey = (row: Pick<AssetCompensation, "orderId" | "source">) =>
  JSON.stringify([row.orderId, row.source.inspectionId, row.source.exceptionIndex]);
const gapCode = (code: string) => code.startsWith("compensation_") ? code : "compensation_" + code;
const linkGaps = new Set(["fund_link_source_changed", "fund_loss_allocation_unverified", "fund_source_overlap",
  "fund_link_history_unverified", "fund_links_restricted"]);

function unverifiedFundLink(fund: AssetCompensationFund, gap: string): AssetCompensationFund {
  return { ...fund, allocatedAmount: null, linkRevision: null, allocations: [], linkRecordedAt: null, linkVersion: null,
    gaps: [...new Set([...fund.gaps.filter(code => !linkGaps.has(code)), gap])].sort() };
}

const partnerReferenceKey = (part: AssetCompensationPartner) => JSON.stringify([part.agreementId, part.settlementId,
  part.lineId, part.revision, part.deduction.sourceId, part.deduction.key, part.deduction.revision, part.amount, part.recordedAt]);
const fundIdentity = (fund: AssetCompensationFund) => requestFingerprint([fund.eventId, fund.originalEventId, fund.instrument,
  fund.action, fund.currency, fund.occurredAt, fund.recordedAt, fund.orderAmount, fund.receipt, fund.accounting]);
const fundLinkIdentity = (fund: AssetCompensationFund) => requestFingerprint([fund.linkVersion, fund.linkRevision,
  fund.linkRecordedAt, fund.allocatedAmount, fund.allocations.map(part => requestFingerprint(part)).sort()]);
const hasFundLink = (fund: AssetCompensationFund) => fund.allocatedAmount !== null || fund.allocations.length > 0
  || fund.linkVersion != null || fund.linkRevision != null || fund.linkRecordedAt != null;
const insuranceFundKey = (fund: AssetCompensationInsuranceFund) => JSON.stringify([fund.caseId, fund.insuranceId, fund.transactionId]);
const insuranceFundIdentity = (fund: AssetCompensationInsuranceFund) => requestFingerprint([insuranceFundKey(fund), fund.requestId,
  fund.policyVersion, fund.transactionVersion, fund.originalTransactionId, fund.beneficiary, fund.direction,
  fund.currency, fund.transactionAmount, fund.occurredAt, fund.recordedAt]);
const insuranceFundLinkIdentity = (fund: AssetCompensationInsuranceFund) => requestFingerprint([fund.linkVersion,
  fund.linkRecordedAt, fund.allocatedAmount, fund.verifiedAt, fund.basisRecordedAt, fund.allocations.map(part => requestFingerprint(part)).sort()]);
function unverifiedInsuranceFund(fund: AssetCompensationInsuranceFund, gap: string): AssetCompensationInsuranceFund {
  return { ...fund, insuranceRevision: null, claimRevision: null, allocatedAmount: null, allocations: [],
    verifiedAt: null, basisRecordedAt: null, linkRecordedAt: null, linkVersion: null,
    gaps: [...new Set([gap, ...fund.gaps.filter(code => code.endsWith("_restricted"))])].sort() };
}
const timeKnownAt = (at: string | null | undefined, observedAt: string) => typeof at === "string"
  && insuranceCompareTime(at, observedAt) <= 0;

function customerFundAt(fund: AssetCompensationFund, observedAt: string): AssetCompensationFund | null {
  if (!timeKnownAt(fund.recordedAt, observedAt) || !timeKnownAt(fund.occurredAt, observedAt)) return null;
  if (hasFundLink(fund) && (!timeKnownAt(fund.linkRecordedAt, observedAt) || !fund.linkVersion)
    || fund.allocations.some(part => !timeKnownAt(part.recordedAt, observedAt)))
    return unverifiedFundLink(fund, "fund_link_history_unverified");
  return fund;
}

function partnerAt(part: AssetCompensationPartner, observedAt: string): AssetCompensationPartner | null {
  if (!timeKnownAt(part.recordedAt, observedAt)) return null;
  return timeKnownAt(part.basisRecordedAt, observedAt) ? part : { ...part, confirmed: false, basisRecordedAt: null,
    gaps: ["partner_history_unverified", ...part.gaps.filter(code => code.endsWith("_restricted"))].sort() };
}

// 首次登记和发生均已知才显示原款，后续核款与分款须分别可证，旧已结版也沿原观察时点裁剪。
function insuranceFundAt(fund: AssetCompensationInsuranceFund, observedAt: string): AssetCompensationInsuranceFund | null {
  if (!timeKnownAt(fund.recordedAt, observedAt) || !timeKnownAt(fund.occurredAt, observedAt)) return null;
  const evidenceKnown = timeKnownAt(fund.basisRecordedAt, observedAt)
    && (fund.verifiedAt === null || timeKnownAt(fund.verifiedAt, observedAt))
    && (fund.linkRecordedAt === null || timeKnownAt(fund.linkRecordedAt, observedAt))
    && fund.allocations.every(part => timeKnownAt(part.recordedAt, observedAt));
  return evidenceKnown ? fund : unverifiedInsuranceFund(fund, "insurance_fund_history_unverified");
}

/** 已定位但费用原件未核的异常只影响原目标，无法定位或非损失费用缺证继续影响整单。 */
export function compensationFeeGaps(order: Pick<AssetAccounting, "compensations" | "fees" | "confirmedAdjustments">) {
  const owners = new Map<string, { row: AssetCompensation; amount: number }>(), duplicated = new Set<string>();
  for (const row of order.compensations ?? []) for (const charge of row.charges) {
    if (owners.has(charge.code)) duplicated.add(charge.code);
    owners.set(charge.code, { row, amount: charge.amount });
  }
  const gaps = new Set<string | null>();
  if (sumMoney(order.fees.filter(fee => fee.linked).map(fee => fee.amount)) !== (order.confirmedAdjustments ?? 0)) gaps.add(null);
  for (const fee of order.fees) {
    if (fee.linked) continue;
    const owner = owners.get(fee.code);
    if (fee.type !== "damage" || !owner || duplicated.has(fee.code) || owner.amount !== fee.amount) gaps.add(null);
    else if (!owner.row.target || owner.row.chargeNet === null)
      gaps.add(owner.row.target ? (owner.row.target.kind === "lot" ? "lot:" : "") + owner.row.target.id : null);
  }
  return gaps;
}

export function operatingCompensations(rows: readonly AssetCompensation[] | null,
  responsibilities: ReadonlyMap<string, AssetCompensationPartner[]> | undefined) {
  return rows?.map(original => {
    const partner = responsibilities?.get(compensationKey(original)) ?? null;
    const gaps = [...original.gaps];
    if (responsibilities && !responsibilities.has(compensationKey(original))) gaps.push("compensation_partner_unverified");
    if (partner?.some(row => !row.confirmed && !row.gaps.includes("responsibility_superseded"))) gaps.push("compensation_partner_unverified");
    const row = { ...original, partner, gaps: [...new Set(gaps)].sort() };
    return { ...row, sourceVersion: requestFingerprint(row) };
  }) ?? null;
}

export function compensationGapSources(rows: readonly AssetCompensation[], zone: string): AccountingGapSource[] {
  const evidence = new Map<string, Parameters<typeof accountingGapSource>[1][number][]>();
  for (const row of rows) for (const gap of row.gaps) {
    const code = gapCode(gap), items = evidence.get(code) ?? [];
    if (code === "compensation_funds_unverified" && row.funds.length) {
      for (const fund of row.funds) if (fund.gaps.length) items.push({
        id: compensationKey(row) + ":" + fund.eventId, revision: row.sourceVersion,
        from: fund.occurredAt, until: fund.occurredAt,
        recordedAt: fund.linkRecordedAt && insuranceCompareTime(fund.linkRecordedAt, fund.recordedAt) > 0 ? fund.linkRecordedAt : fund.recordedAt,
        registrations: [fund.recordedAt, ...(fund.linkRecordedAt ? [fund.linkRecordedAt] : [])]
      });
    } else if (code === "compensation_insurance_funds_unverified" && row.insuranceFunds?.length) {
      for (const fund of row.insuranceFunds) if (fund.gaps.length) items.push({
        id: compensationKey(row) + ":" + insuranceFundKey(fund), revision: requestFingerprint(fund),
        from: fund.occurredAt, until: fund.occurredAt, recordedAt: fund.basisRecordedAt ?? fund.recordedAt,
        registrations: [fund.recordedAt, ...(fund.basisRecordedAt ? [fund.basisRecordedAt] : []), ...(fund.verifiedAt ? [fund.verifiedAt] : []),
          ...(fund.linkRecordedAt ? [fund.linkRecordedAt] : [])]
      });
    } else {
      const unknownFunds = code === "compensation_funding_incomplete";
      items.push({ id: compensationKey(row), revision: row.sourceVersion, from: unknownFunds ? null : row.incidentAt,
        until: unknownFunds ? null : row.incidentAt, recordedAt: unknownFunds ? null : row.recordedAt });
    }
    evidence.set(code, items);
  }
  return [...evidence].map(([code, items]) => accountingGapSource(code, items, zone,
    code === "compensation_funds_unverified" || code === "compensation_funding_incomplete"
      || code === "compensation_insurance_funds_unverified" ? "cash" : "service"));
}

/** changes 沿各自原登记，chargeNet 仍是原异常净额。不能还原的历史保留待核，当前来源修订只供重读核对。 */
export function periodCompensations(rows: readonly AssetCompensation[] | null, month: string, zone: string, observedAt: string,
  basis: "service" | "recorded"): AssetCompensation[] | undefined {
  if (rows === null) return undefined;
  const knownAt = (at: string | null | undefined) => timeKnownAt(at, observedAt);
  const inMonth = (at: string | null | undefined) => typeof at === "string"
    && knownAt(at) && businessDateKey(at, zone).slice(0, 7) === month;
  const projected: AssetCompensation[] = [];
  for (const original of rows) {
    if (!knownAt(original.discoveredAt)) continue;
    const row = structuredClone(original);
    const known = knownAt(row.recordedAt);
    if (row.incidentAt && !knownAt(row.incidentRecordedAt)) {
      row.incidentAt = null; row.incidentRecordedAt = null;
      row.changes = row.changes.map(change => ({ ...change, occurredAt: null }));
      row.gaps.push("compensation_history_unverified");
    }
    const changes = row.changes.filter(change => knownAt(change.recordedAt) && (basis === "recorded"
      ? inMonth(change.recordedAt) : change.occurredAt !== null && inMonth(change.occurredAt)));
    const funds = row.funds.filter(fund => knownAt(fund.recordedAt) && (basis === "recorded"
      ? inMonth(fund.recordedAt) || fund.linkRecordedAt !== null && inMonth(fund.linkRecordedAt) : inMonth(fund.occurredAt)))
      .flatMap(fund => {
        const historical = customerFundAt(fund, observedAt);
        if (!historical) return [];
        return [known ? historical : unverifiedFundLink(historical, "fund_link_history_unverified")];
      });
    // 案件后续关闭、重开或补件后，各笔实际保险收退仍沿独立证据截止。
    const insuranceFunds = row.insuranceFunds?.filter(fund => knownAt(fund.recordedAt) && (basis === "recorded"
      ? inMonth(fund.recordedAt) || inMonth(fund.basisRecordedAt) || fund.verifiedAt !== null && inMonth(fund.verifiedAt)
        || fund.linkRecordedAt !== null && inMonth(fund.linkRecordedAt) : inMonth(fund.occurredAt)))
      .flatMap(fund => {
        const historical = insuranceFundAt(fund, observedAt);
        if (!historical) return [];
        return [known ? historical : unverifiedInsuranceFund(historical, "insurance_fund_history_unverified")];
      }) ?? row.insuranceFunds;
    // 原引用的登记时点不能证明当前争议、替代和跨协议占用状态在当时已存在。
    const partner = known ? row.partner?.filter(part => knownAt(part.recordedAt) && (basis === "recorded"
      ? inMonth(part.recordedAt) : row.incidentAt !== null && inMonth(row.incidentAt)))
      .flatMap(part => {
        const historical = partnerAt(part, observedAt);
        return historical ? [historical] : [];
      }) ?? null : null;
    const listed = basis === "recorded" ? inMonth(known ? row.recordedAt! : row.discoveredAt)
      : inMonth(row.incidentAt ?? row.discoveredAt);
    if (!listed && !changes.length && !funds.length && !insuranceFunds?.length && !partner?.length) continue;
    if (!known) {
      row.review = null; row.reviewedAt = null; row.waiver = null;
      row.assessed = null; row.approved = null; row.chargeNet = null; row.liability = null; row.response = null;
      row.caseId = null; row.caseRevision = null; row.charges = []; row.recordedAt = null; row.incidentAt = null; row.incidentRecordedAt = null;
      row.target = null; row.allocationId = null; row.quantity = null; row.incidentNotBefore = null;
      row.gaps = ["compensation_history_unverified", ...row.gaps.filter(code => code.endsWith("_restricted"))];
    }
    row.changes = changes; row.funds = funds; row.partner = partner;
    if (insuranceFunds !== undefined) row.insuranceFunds = insuranceFunds;
    row.gaps = row.gaps.filter(code => code !== "compensation_funds_unverified" && code !== "compensation_partner_unverified"
      && code !== "compensation_insurance_funds_unverified");
    if (funds.some(fund => fund.gaps.length)) row.gaps.push("compensation_funds_unverified");
    if (insuranceFunds?.some(fund => fund.gaps.length)
      || insuranceFunds === null && original.gaps.includes("compensation_insurance_funds_unverified"))
      row.gaps.push("compensation_insurance_funds_unverified");
    if (partner?.some(part => !part.confirmed && !part.gaps.includes("responsibility_superseded")))
      row.gaps.push("compensation_partner_unverified");
    if (partner?.some(part => part.gaps.includes("partner_history_unverified"))) row.gaps.push("compensation_history_unverified");
    if (known && original.gaps.includes("compensation_partner_unverified") && partner === null)
      row.gaps.push("compensation_partner_unverified");
    row.gaps = [...new Set(row.gaps)].sort();
    row.sourceVersion = requestFingerprint({ ...row, sourceVersion: original.sourceVersion });
    projected.push(row);
  }
  return projected.sort((a, b) => compensationKey(a).localeCompare(compensationKey(b)));
}

/** 已结版保留原金额和原版本。当前原件不可见时裁掉新增详情，不能借旧快照恢复被撤销的字段读权。 */
export function visibleCompensationSnapshot(snapshot: AssetPeriodSnapshot | null, current: readonly AssetCompensation[] | null) {
  if (!snapshot?.compensations) return snapshot;
  const { compensations, ...original } = snapshot;
  if (current === null) return original;
  const visible = new Map(current.map(row => [compensationKey(row), row]));
  const rows = compensations.map(frozen => {
    const source = visible.get(compensationKey(frozen));
    if (!source) throw new ForbiddenException("已结赔偿原件不在当前可核范围");
    const funds = new Map(source.funds.map(fund => [fund.eventId, fund]));
    const linksReadable = !source.gaps.includes("compensation_fund_links_restricted");
    const row = structuredClone(frozen);
    row.funds = row.funds.flatMap(fund => {
      const historical = customerFundAt(fund, snapshot.observedAt);
      if (!historical) {
        row.gaps.push("compensation_funds_unverified");
        return [];
      }
      const allowed = funds.get(fund.eventId);
      if (!allowed || fundIdentity(fund) !== fundIdentity(allowed)) {
        row.gaps.push("compensation_funds_unverified");
        return [];
      }
      if (!hasFundLink(fund)) return [historical];
      if (linksReadable && frozen.caseId !== null && frozen.caseId === source.caseId && !allowed.gaps.length
        && fund.linkVersion != null && fundLinkIdentity(fund) === fundLinkIdentity(allowed)) {
        if (historical.gaps.includes("fund_link_history_unverified")) row.gaps.push("compensation_funds_unverified");
        return [historical];
      }
      row.gaps.push(linksReadable ? "compensation_funds_unverified" : "compensation_fund_links_restricted");
      return [unverifiedFundLink(historical, linksReadable ? "fund_link_source_changed" : "fund_links_restricted")];
    });
    if (row.insuranceFunds !== undefined) {
      if (source.insuranceFunds == null) {
        row.insuranceFunds = null;
        row.gaps.push(source.gaps.includes("compensation_insurance_funds_restricted")
          ? "compensation_insurance_funds_restricted" : "compensation_insurance_funds_unverified");
      } else {
        const insurance = new Map(source.insuranceFunds.map(fund => [insuranceFundKey(fund), fund]));
        row.insuranceFunds = row.insuranceFunds?.flatMap(fund => {
          const historical = insuranceFundAt(fund, snapshot.observedAt);
          if (!historical) {
            row.gaps.push("compensation_insurance_funds_unverified");
            return [];
          }
          const allowed = insurance.get(insuranceFundKey(fund));
          if (!allowed || insuranceFundIdentity(fund) !== insuranceFundIdentity(allowed)) {
            row.gaps.push("compensation_insurance_funds_unverified");
            return [];
          }
          if (frozen.caseId === source.caseId && !allowed.gaps.length && fund.linkVersion !== null
            && insuranceFundLinkIdentity(fund) === insuranceFundLinkIdentity(allowed)) {
            if (historical.gaps.includes("insurance_fund_history_unverified"))
              row.gaps.push("compensation_insurance_funds_unverified");
            return [historical];
          }
          row.gaps.push("compensation_insurance_funds_unverified");
          return [unverifiedInsuranceFund(historical, "fund_link_source_changed")];
        }) ?? row.insuranceFunds;
      }
    }
    if (source.partner === null || frozen.caseId !== source.caseId) {
      if (row.partner?.length) row.gaps.push("compensation_partner_unverified");
      row.partner = null;
    } else if (row.partner) {
      const references = new Set(source.partner.map(partnerReferenceKey));
      const permitted = row.partner.filter(part => references.has(partnerReferenceKey(part))).flatMap(part => {
        const historical = partnerAt(part, snapshot.observedAt);
        return historical ? [historical] : [];
      });
      if (permitted.length !== row.partner.length) {
        row.gaps.push("compensation_partner_unverified");
        row.partner = permitted.length ? permitted : null;
      } else row.partner = permitted;
      if (permitted.some(part => part.gaps.includes("partner_history_unverified")))
        row.gaps.push("compensation_partner_unverified", "compensation_history_unverified");
    }
    if (frozen.caseId !== source.caseId) {
      row.caseId = null; row.caseRevision = null;
      row.gaps.push("compensation_history_unverified");
    }
    row.gaps = [...new Set(row.gaps)].sort();
    return row;
  });
  return { ...original, compensations: rows };
}
