import type { RentalOrderReferenceJournal, RentalOrderReferenceStorage as SettingsReferenceStorage } from "./page-context";

/** 保留原键与请求摘要。实款另存原收款和凭证编号，不能从本地引用恢复金额、原因或文件。 */
export interface ReturnOperationReference {
  version: 1;
  scope: string;
  orderId: string;
  kind: "partial" | "inspection" | "deposit" | "rental";
  key: string;
  hash: string;
  funding?: { action: "refund" | "capture" | "capture_refund"; sourceEventId: string; evidenceFileAssetId: string };
}
const storageKey = (scope: string, orderId: string, kind: ReturnOperationReference["kind"]) =>
  scope && orderId ? `rental.return.v1:${encodeURIComponent(scope)}:${encodeURIComponent(orderId)}:${kind}` : "";

export async function returnOperationHash(payload: unknown) {
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)])) : value;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(canonical(payload))));
  return Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, "0")).join("");
}

export function createRentalReturnReferences(journal: RentalOrderReferenceJournal) {
  const { read: readSettingsReference, retain: retainSettingsReference, clear: clearSettingsReference } = journal;
  function readReturnOperation(storage: SettingsReferenceStorage | undefined, scope: string, orderId: string, kind: ReturnOperationReference["kind"]) {
    return readSettingsReference<ReturnOperationReference>(storage, storageKey(scope, orderId, kind), value => {
      const row = value as ReturnOperationReference | null;
      if (!row || row.version !== 1 || row.scope !== scope || row.orderId !== orderId || row.kind !== kind
        || typeof row.key !== "string" || !/^[0-9a-f-]{36}$/u.test(row.key) || typeof row.hash !== "string" || !/^[0-9a-f]{64}$/u.test(row.hash)) return null;
      const keys = Object.keys(row).sort().join(",");
      if (kind !== "rental" && keys === "hash,key,kind,orderId,scope,version") return row;
      const proof = row.funding;
      if (!proof || (kind !== "rental" && kind !== "deposit") || keys !== "funding,hash,key,kind,orderId,scope,version"
        || Object.keys(proof).sort().join(",") !== "action,evidenceFileAssetId,sourceEventId") return null;
      return (proof.action === "refund" || kind === "deposit" && (proof.action === "capture" || proof.action === "capture_refund"))
        && [proof.sourceEventId, proof.evidenceFileAssetId].every(id => typeof id === "string" && /^[A-Za-z0-9_.:-]{1,191}$/u.test(id)) ? row : null;
    });
  }

  async function retainReturnOperation(storage: SettingsReferenceStorage | undefined, scope: string, orderId: string,
    kind: ReturnOperationReference["kind"], payload: unknown, funding?: ReturnOperationReference["funding"]): Promise<ReturnOperationReference> {
    const hash = await returnOperationHash(payload);
    const key = storageKey(scope, orderId, kind);
    if (kind === "partial" || kind === "inspection") {
      const other = readReturnOperation(storage, scope, orderId, kind === "partial" ? "inspection" : "partial");
      if (other.blocked || other.pending) throw new Error("原归还批次结果待核对，不能切换归还入口另建批次");
    }
    const state = readReturnOperation(storage, scope, orderId, kind);
    if ((kind === "rental" || kind === "deposit") && (!funding || state.blocked || state.pending))
      throw new Error("请核对原线下处置流水");
    if (state.blocked || state.pending && state.pending.hash !== hash) throw new Error("原归还批次结果待核对，请保留原数量和检查内容重试，不可另建批次");
    const reference = state.pending ?? { version: 1 as const, scope, orderId, kind, key: crypto.randomUUID(), hash, ...(funding && { funding }) };
    retainSettingsReference(storage, key, reference);
    return reference;
  }

  function clearReturnOperation(storage: SettingsReferenceStorage | undefined, reference: ReturnOperationReference) {
    clearSettingsReference(storage, storageKey(reference.scope, reference.orderId, reference.kind), reference);
  }
  return { readReturnOperation, retainReturnOperation, clearReturnOperation };
}
