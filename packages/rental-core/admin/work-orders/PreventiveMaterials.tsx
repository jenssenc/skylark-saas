/** 仅由原工单进入。登记和恢复共用一个持久原号，翻页仍须核对当前整单修订。 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, App, Button, ListFilterBar, RecordDetailStack, RecordFacts } from "@rental-os/platform-admin/ui";
import { assetProfileId, preventiveOperation, type PreventiveMaterialCommand, type PreventiveMaterialReceipt } from "@rental-os/rental-core";
import { useAssetOperation } from "../catalog/useAssetOperation";
import { rentalRecordRead } from "../orders/page-context";
import type { PreventiveOperation } from "./usePreventiveOperation";
import { PreventiveMaterialEditor } from "./PreventiveMaterialEditor";
import { PreventiveMaterialFacts } from "./PreventiveMaterialFacts";
import { WORK_ORDER_STATUS_LABELS } from "./work-order-labels";

type Reference = Pick<PreventiveMaterialCommand, "operationId" | "workOrderId" | "expectedRevision">;
function parse(value: unknown) {
  const row = value as Reference | null;
  if (!row || typeof row !== "object" || Object.keys(row).length !== 3 || !assetProfileId.safeParse(row.workOrderId).success
    || !preventiveOperation.safeParse(row.operationId).success || !Number.isSafeInteger(row.expectedRevision)
    || row.expectedRevision < 0 || row.expectedRevision >= 2147483647) return null;
  return row;
}

export function PreventiveMaterials({ operation, workId, openWork, openProjects, openOriginal }: {
  operation: PreventiveOperation; workId: string; openWork(): void; openProjects(): void; openOriginal(id: string): void;
}) {
  const { t } = useLocale(), { message } = App.useApp();
  const { work, catalog, orders } = operation.context;
  const [denied, setDenied] = useState(false), [editing, edit] = useState(false);
  const [cursor, setCursor] = useState<{ before: number; revision: number }>();
  const current = () => !denied && operation.allowed();
  const manage = () => current() && work.permissions.manage && orders.getSession().hasPermission("rental-core:maintenance:manage");
  const write = useAssetOperation<Reference, PreventiveMaterialReceipt>(catalog, { name: "preventive-material", parse,
    current, onDenied: () => setDenied(true), original: ref => operation.api.materialOriginal(ref.operationId),
    matches: (ref, receipt) => ref.workOrderId === receipt.workOrderId && (receipt.status === "committed"
      ? ref.expectedRevision + 1 === receipt.revision : receipt.status === "rejected" && ref.expectedRevision === receipt.expectedRevision) });
  const query = useQuery({ ...rentalRecordRead, meta: { liveRefresh: false }, refetchOnWindowFocus: false, refetchOnReconnect: false,
    queryKey: ["rental-core", "preventive-materials", catalog.scopeKey, workId, cursor], enabled: current(),
    queryFn: () => write.protect(async () => {
      const [rows, view] = await Promise.all([work.api.workOrders(), operation.api.materials({ workOrderId: workId, beforeRevision: cursor?.before })]);
      const original = rows.find(row => row.id === workId);
      if (!original || view.workOrderId !== workId || original.updatedAt !== view.workOrderUpdatedAt
        || cursor && cursor.revision !== view.revision || view.cost.status === "confirmed" && view.cost.workOrderId !== workId)
        throw new Error(t("原工单或材料修订已变化，请重新核对"));
      const [site, linked] = await Promise.all([operation.api.options(original.locationId), original.preventiveReview ? operation.api.work(workId) : undefined]);
      if (linked && (linked.workOrderId !== workId || linked.status !== original.status || !linked.projects.length))
        throw new Error(t("当前工单与养护依据不符，请重新读取。"));
      return { original, view, context: { original, projects: linked?.projects ?? [], zone: site.timeZone } };
    }) });
  if (!current()) return <Alert type="warning" title={t("原件读取受限")} />;
  const data = query.isSuccess && query.fetchStatus === "idle" && !query.isPlaceholderData ? query.data : undefined;
  const blocked = !catalog.operationScopeKey || write.blocked || write.busy || !!write.pending || operation.disabled;
  const refresh = async () => {
    edit(false);
    if (cursor) setCursor(undefined);
    else await query.refetch();
  };
  const submit = async (input?: PreventiveMaterialCommand) => {
    const receipt = await write.run(input ? {
      ref: { operationId: input.operationId, workOrderId: input.workOrderId, expectedRevision: input.expectedRevision },
      assertWrite: () => {
        if (!manage() || blocked || !data || input.workOrderId !== workId || input.expectedRevision !== data.view.revision
          || input.workOrderUpdatedAt !== data.original.updatedAt) throw new Error(t("原工单或材料修订已变化，请重新核对"));
      }, send: () => operation.api.recordMaterial(input)
    } : undefined);
    if (receipt.status === "rejected") throw new Error(t(receipt.message));
    message.success([t("已登记材料修订"), receipt.revision, receipt.operationId].join(" · "));
    await refresh();
  };
  const pending = write.pending;
  const retry = <ActionButton label={t("重新读取")} variant="secondary" pending={query.isFetching} onAction={refresh} />;
  return <RecordDetailStack>
    {write.blocked && <Alert type="warning" title={t("无法可靠保存原操作")} />}
    {pending && !write.busy && <Alert type="warning" title={t("办理结果待核，请查询原操作")} description={pending.operationId}
      action={pending.workOrderId === workId ? <ActionButton variant="secondary" label={t("核对原操作")} onAction={() => submit()} />
        : <Button onClick={() => openOriginal(pending.workOrderId)}>{t("返回原工单核对")}</Button>} />}
    {!data ? <Alert type={query.isError ? "warning" : "info"} title={t(query.isError ? "材料或原工单已变化，请重新读取" : "正在读取原件")}
      action={query.isError ? retry : undefined} /> : <>
      <RecordFacts items={[
        { key: "work", label: "工单编号", value: <Button type="link" onClick={openWork}>{data.original.workNo}</Button> },
        { key: "status", label: "工单进度", value: t(WORK_ORDER_STATUS_LABELS[data.original.status].label) },
        { key: "revision", label: "材料修订", value: data.view.revision },
        { key: "cost", label: "原工单成本", value: data.view.cost.status === "confirmed" ? t("已确认修订") + " · " + data.view.cost.revision
          : t(data.view.cost.status === "restricted" ? "原件读取受限" : "未确认") },
        { key: "site", label: "地点编号", value: data.original.locationId }, { key: "zone", label: "营业时区", value: data.context.zone }
      ]} />
      <ListFilterBar>
        {data.original.preventiveReview && <Button onClick={openProjects}>{t("养护项目与验收")}</Button>}
        {!editing && retry}
        {manage() && (!["cancelled", "rejected"].includes(data.original.status) || data.view.rows.some(r => !r.voidedByRevision && r.entry?.kind !== "void" && r.state !== "scope_limited")) &&
          <Button disabled={write.busy || !editing && blocked} onClick={() => edit(!editing)}>{t(editing ? "收起登记" : "登记或撤销关联")}</Button>}
        {cursor && !editing && <Button onClick={() => setCursor(undefined)}>{t("返回最新修订")}</Button>}
        {data.view.nextBeforeRevision && !editing && <Button onClick={() => setCursor({ before: data.view.nextBeforeRevision!, revision: data.view.revision })}>{t("更早记录")}</Button>}
      </ListFilterBar>
      {editing && manage() && <PreventiveMaterialEditor operation={operation} {...data.context} view={data.view} save={submit} disabled={blocked} />}
      {!data.view.rows.length && <p>{t("暂无用料与外协记录")}</p>}
      {data.view.rows.map(row => <PreventiveMaterialFacts key={row.revision} {...data.context} operation={operation} row={row} />)}
    </>}
  </RecordDetailStack>;
}
