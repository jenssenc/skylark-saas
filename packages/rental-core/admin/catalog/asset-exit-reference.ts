/** 普通退出与建议准备共用原操作定位，允许正式合同中的命名操作号。 */
import { ASSET_EXIT_ACTIONS, ASSET_PROFILE_OPERATION_PATTERN, type AssetExitAction } from "@rental-os/rental-core";

export type ExitRef = { id: string; operationId: string; action: AssetExitAction; expectedRevision: number };
export function parseExitReference(value: unknown): ExitRef | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const ref = value as ExitRef;
  return Object.keys(ref).length === 4 && typeof ref.id === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(ref.id)
    && ASSET_EXIT_ACTIONS.includes(ref.action) && typeof ref.operationId === "string"
    && new RegExp(ASSET_PROFILE_OPERATION_PATTERN).test(ref.operationId) && Number.isSafeInteger(ref.expectedRevision)
    && (ref.action === "propose" ? ref.expectedRevision === 0 : ref.expectedRevision > 0) ? ref : null;
}
