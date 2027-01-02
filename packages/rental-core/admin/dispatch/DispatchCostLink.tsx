/** 成本引用只回原修订。所属地点取同版原件，不用资产现址或最新修订代替历史。 */
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { useCorePageHost } from "@rental-os/platform-admin/core";
import { formSnapshotFingerprint } from "@rental-os/platform-admin/forms";
import { ActionButton } from "@rental-os/platform-admin/ui";
import { dispatchCostOriginal, dispatchCostRecord, type DispatchCostRecord, type DispatchCostView } from "@rental-os/rental-core";
import { RENTAL_ORDER_PAGES } from "../orders/pages";
import { useDispatchCostText } from "./cost-messages";

export function DispatchCostLink({ id, revision, read, check }: {
  id: string; revision?: string | number; read(id: string): Promise<DispatchCostView>; check(): void;
}) {
  const host = useCorePageHost(), { t } = useDispatchCostText();
  const target = { coreId: "rental", pageId: RENTAL_ORDER_PAGES.dispatch.id };
  const number = typeof revision === "string" && /^[1-9][0-9]*$/u.test(revision) ? Number(revision)
    : typeof revision === "number" ? revision : undefined;
  const canRead = () => {
    const page = host.pages.get(corePageKey(target.coreId, target.pageId));
    return !!page && host.canAccess(target.coreId, page.definition.permissions)
      && host.canAccess(target.coreId, [{ resource: "asset.cost", action: "view" }]);
  };
  if (!dispatchCostOriginal.shape.id.safeParse(id).success || number === undefined
    || !Number.isSafeInteger(number) || number < 1 || !canRead()) return <>{id}</>;
  return <ActionButton label={id} variant="secondary" onAction={async () => {
    check();
    if (!canRead()) throw new Error(t("运输成本状态或授权已变化。"));
    const value = await read(id);
    check();
    if (!canRead()) throw new Error(t("运输成本状态或授权已变化。"));
    const valid = (record: unknown): record is DispatchCostRecord => {
      const parsed = dispatchCostRecord.safeParse(record);
      return parsed.success && parsed.data.id === id;
    };
    if (!value || !valid(value.record) || !Array.isArray(value.history) || typeof value.historyTruncated !== "boolean"
      || value.history.some(event => !event || !valid(event.after) || event.before !== null && !valid(event.before)))
      throw new Error(t("运输成本原件或修订已变化，请重新读取。"));
    const versions = [value.record, ...value.history.flatMap(event => event.before ? [event.after, event.before] : [event.after])];
    const matches = versions.filter(record => record.revision === number);
    if (!matches.length || matches.some(record => formSnapshotFingerprint(record) !== formSnapshotFingerprint(matches[0])))
      throw new Error(t("本次未提供一致的原引用修订，请保留原编号核对历史记录。"));
    const params = new URLSearchParams({ tab: "costs", locationId: matches[0].source.locationId, costId: id, costRevision: String(number) });
    host.navigate(resolveCorePageLocation(host.pages, target) + "?" + params);
  }} />;
}
