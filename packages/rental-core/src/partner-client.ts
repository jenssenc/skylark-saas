/** 合作供给 SDK。宿主维持当前会话与空间代次，失联后由 original 读取同一操作号。 */
import type { PartnerAgreement, PartnerAgreementSummary, PartnerAssetList, PartnerAssetQuery, PartnerCommand, PartnerList, PartnerListQuery,
  PartnerOperation, PartnerPreview, PartnerStatement } from "./partner-assets";

export interface RentalPartnerClientPorts {
  request<T>(path: string, options: { method: "GET" | "POST"; data?: PartnerCommand; query?: Record<string, string | undefined>;
    scope: "workspace"; idempotencyKey?: string; replayAfterRefresh: false }): Promise<T>;
  contextVersion(): number;
  staleContext(): Error;
}

function matchesOperation(value: PartnerOperation, id: string, operationId: string, input?: Pick<PartnerCommand, "action" | "expectedRevision">) {
  if (value.status === "unknown") return true;
  if (value.id !== id || value.operationId !== operationId || !value.action || input && value.action !== input.action) return false;
  if (value.status === "committed") return Number.isSafeInteger(value.revision) && value.revision > 0
    && !!value.eventId && Number.isFinite(Date.parse(value.recordedAt)) && (!input || value.revision === input.expectedRevision + 1);
  return value.status === "rejected" && Number.isSafeInteger(value.expectedRevision) && value.expectedRevision >= 0
    && !!value.message && (!input || value.expectedRevision === input.expectedRevision);
}

function matchesDirectory(row: Pick<PartnerAgreementSummary, "operatorId" | "ownerName" | "itemGroupId"> & { locationId: string | null },
  filter: PartnerListQuery | PartnerAssetQuery) {
  return (!filter.operatorId || row.operatorId === filter.operatorId) && (!filter.locationId || row.locationId === filter.locationId)
    && (!filter.ownerName || row.ownerName === filter.ownerName.trim()) && (!filter.itemGroupId || row.itemGroupId === filter.itemGroupId);
}

/** 仅放行对外字段，嵌套明细逐层核对。导出还须与本次预览的各行同值，不能只看整单应付或版本号。 */
function statementFields<T extends object>(value: T, fields: (keyof T)[], preview?: T, child?: keyof T) {
  if (!value || typeof value !== "object" || Object.keys(value).length !== fields.length) return false;
  return fields.every(key => {
    if (!Object.prototype.hasOwnProperty.call(value, key)) return false;
    if (key === child) return true;
    const field = value[key];
    if (field !== null && typeof field !== "string" && typeof field !== "boolean" && !Number.isFinite(field)) return false;
    return !preview || field === preview[key];
  });
}
function matchesStatement(view: PartnerStatement, id: string, operatorId: string, month: string, preview?: PartnerStatement) {
  if (!statementFields(view, ["agreementId", "agreementNo", "operatorId", "partnerName", "revision", "month", "currency", "zone",
    "mode", "settlements", "previewToken", "canExport"], preview, "settlements")
    || view.agreementId !== id || view.operatorId !== operatorId || view.month !== month || typeof view.canExport !== "boolean"
    || !Number.isSafeInteger(view.revision) || view.revision < 1 || !/^[a-f0-9]{64}$/u.test(view.previewToken)
    || !Array.isArray(view.settlements) || !view.settlements.length
    || preview && view.settlements.length !== preview.settlements.length) return false;
  const targets = new Map<string, string>();
  const bills = new Set<string>();
  for (const [index, bill] of view.settlements.entries()) {
    const expectedBill = preview?.settlements[index];
    if (!statementFields(bill, ["id", "termsRevision", "confirmedAt", "difference", "paid", "outstanding", "paymentStatus", "lines"], expectedBill, "lines")
      || !bill.id || bills.has(bill.id) || !Number.isFinite(Date.parse(bill.confirmedAt)) || !Array.isArray(bill.lines) || !bill.lines.length
      || expectedBill && bill.lines.length !== expectedBill.lines.length) return false;
    bills.add(bill.id);
    const included = new Set<string>();
    for (const [position, line] of bill.lines.entries()) {
      const expected = expectedBill?.lines[position];
      if (!statementFields(line, ["id", "receiptId", "kind", "target", "quantity", "receivedAt", "base", "deductions", "payable",
        "previouslyConfirmed", "difference", "disputed", "paid", "outstanding", "paymentStatus"], expected, "target")
        || !statementFields(line.target, ["kind", "id", "revision"], expected?.target) || line.target.kind !== line.kind
        || !line.target.id || !Number.isSafeInteger(line.target.revision) || line.target.revision < 1
        || !line.receiptId || included.has(line.receiptId) || !Number.isSafeInteger(line.quantity) || line.quantity < 1) return false;
      const ref = JSON.stringify([line.kind, line.target.id, line.target.revision, line.quantity, line.receivedAt]);
      if (targets.has(line.receiptId) && targets.get(line.receiptId) !== ref) return false;
      targets.set(line.receiptId, ref);
      included.add(line.receiptId);
    }
  }
  return true;
}

export function createRentalPartnerClient(ports: RentalPartnerClientPorts) {
  const base = "/rental/v1/partner-agreements";
  const agreement = (id: string) => base + "/" + encodeURIComponent(id);
  async function call<T>(path: string, matches: (value: T) => boolean, query?: Record<string, string | undefined>, data?: PartnerCommand) {
    const version = ports.contextVersion();
    const value = await ports.request<T>(path, { method: data ? "POST" : "GET", scope: "workspace", query, data,
      idempotencyKey: data?.operationId, replayAfterRefresh: false });
    if (version !== ports.contextVersion() || !value || !matches(value)) throw ports.staleContext();
    return value;
  }
  return {
    list(input: PartnerListQuery = {}) {
      const query = { ...input };
      return call<PartnerList>(base, value => Array.isArray(value.rows) && value.rows.every(row => matchesDirectory(row, query)
        && (!query.status || row.status === query.status) && (!query.expiresBy || Date.parse(row.endAt) <= Date.parse(query.expiresBy))), query);
    },
    assets(input: PartnerAssetQuery = {}) {
      const query = { ...input };
      return call<PartnerAssetList>("/rental/v1/partner-assets", value => Array.isArray(value.rows)
        && value.rows.every(row => matchesDirectory(row, query) && (!query.agreementId || row.agreementId === query.agreementId)
          && Array.isArray(row.conflicts) && row.conflicts.every(conflict => conflict.receiptId === row.receiptId)
          && (!query.expiresBy || Date.parse(row.expiresAt) <= Date.parse(query.expiresBy))
          && (!query.status || row.status === query.status)), query);
    },
    detail(id: string) {
      return call<PartnerAgreement>(agreement(id), value => value.id === id && value.revision > 0);
    },
    preview(id: string, month: string) {
      return call<PartnerPreview>(agreement(id) + "/preview", value => value.month === month && !!value.previewToken, { month });
    },
    statement(id: string, operatorId: string, month: string) {
      return call<PartnerStatement>(agreement(id) + "/statement", value => matchesStatement(value, id, operatorId, month), { operatorId, month });
    },
    async exportStatement(preview: PartnerStatement) {
      const { agreementId, operatorId, month, previewToken, revision } = preview;
      if (!preview.canExport || !matchesStatement(preview, agreementId, operatorId, month)) throw ports.staleContext();
      return call<PartnerStatement>(agreement(agreementId) + "/statement/export", value => value.canExport
        && value.previewToken === previewToken && value.revision === revision && matchesStatement(value, agreementId, operatorId, month, preview),
        { operatorId, month, previewToken });
    },
    command(id: string, input: PartnerCommand) {
      const { operationId, action, expectedRevision } = input;
      return call<PartnerOperation>(agreement(id) + "/commands", value =>
        matchesOperation(value, id, operationId, { action, expectedRevision }), undefined, input);
    },
    original(id: string, operationId: string) {
      return call<PartnerOperation>(agreement(id) + "/operations/" + encodeURIComponent(operationId), value =>
        matchesOperation(value, id, operationId));
    }
  };
}
