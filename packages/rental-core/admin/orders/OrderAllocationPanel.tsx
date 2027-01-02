import { useRentalOrderContext, rentalOrderSessionIdentity, rentalOrderSessionScope } from "./page-context";
import { createRentalOrderApi } from "./client";
import { useEffect, useState } from "react";
import { isAxiosError } from "axios";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Card, InputNumber, Space, Timeline } from "antd";
import { ActionButton, DataTableStatus, ListSection, App } from "@rental-os/platform-admin/ui";
import { Alert, Table } from "@rental-os/platform-admin/ui";
import { Input } from "@rental-os/platform-admin/ui";
import { Select } from "@rental-os/platform-admin/ui";
import { Button, Drawer, Modal, RecordFacts } from "@rental-os/platform-admin/ui";
import dayjs from "dayjs";
import {
  RentalInventoryMode,
  rentalAllocationProgress,
  type ManageRentalAllocationRequest,
  type RentalAllocation,
  type RentalAllocationCandidates,
  type RentalOrder,
} from "@rental-os/rental-core";
import { QueryState } from "@rental-os/platform-admin/ui";
import { useLocale } from "@rental-os/platform-admin/locale";

const labels: Record<string, string> = {
  pre_assigned: "预分配",
  locked: "已锁定",
  allocated: "已锁定",
  picked_up: "已交付",
  consumed: "已消耗",
  returned: "已归还",
  released: "已释放",
  preassign: "预分配",
  lock: "锁定",
  unlock: "解锁",
  release: "释放",
  reassign: "改配",
  operation_acquire: "开始办理",
  operation_release: "结束办理",
  exception: "发现分配异常",
  exception_resolved: "分配异常已解除",
};
type AllocationSelection = NonNullable<ManageRentalAllocationRequest["selections"]>[number];
type AllocationDraft = Record<string, Omit<AllocationSelection, "reservationId">>;

type AllocationReference = Required<Pick<ManageRentalAllocationRequest, "submissionId" | "action" | "expectedRevision">>;

function allocationStorage() {
  try { return window.localStorage; } catch { return undefined; }
}

function parseAllocation(value: unknown): AllocationReference | null {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 3) return null;
  const { submissionId, action, expectedRevision } = value as AllocationReference;
  if (typeof submissionId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(submissionId)
    || !["preassign", "lock", "unlock", "release", "reassign"].includes(action)
    || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) return null;
  return { submissionId, action, expectedRevision };
}

// 其他经办人、定时分配和交接锁也会推进版本。只有原提交所在的历史行才能解除待核。
function matchesAllocation(result: RentalOrder, order: RentalOrder, reference: AllocationReference) {
  const state = result.assignment;
  if (result.id !== order.id || result.tenantId !== order.tenantId || !state || state.revision <= reference.expectedRevision) return false;
  const rows = state.history.filter(row => row.submissionId === reference.submissionId);
  return rows.length === 1 && rows[0].action === reference.action && rows[0].expectedRevision === reference.expectedRevision;
}

// 别单占用可能只改变候选可用性，不会推进本单分配版本。仅撤下失效选择，保留其他明细及改配原因。
function availableSelection(draft: AllocationDraft, options: RentalAllocationCandidates) {
  const next = { ...draft };
  let changed = false;
  for (const [reservationId, choice] of Object.entries(draft)) {
    const row = options.reservations.find(item => item.reservationId === reservationId);
    const modelId = choice.itemGroupId ?? row?.itemGroupId;
    if (!row || !row.models.some(model => model.itemGroupId === modelId && model.enabled)
      || (choice.quantity ?? choice.assetIds?.length ?? 0) > row.quantity) {
      delete next[reservationId];
      changed = true;
    } else if (choice.assetIds?.length) {
      const assetIds = choice.assetIds.filter(id => row.candidates.some(asset =>
        asset.assetId === id && asset.itemGroupId === modelId && asset.available));
      if (assetIds.length !== choice.assetIds.length) {
        next[reservationId] = { ...choice, assetIds };
        changed = true;
      }
    }
  }
  return changed ? next : draft;
}

export function OrderAllocationPanel({ order }: { order: RentalOrder }) {
  const { t, locale } = useLocale();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const context = useRentalOrderContext();
  const rentalCoreApi = context.api;
  const queryScope = rentalOrderSessionIdentity(context.session, context.runtime.currentSessionEpoch());
  const scope = rentalOrderSessionScope(context.session);
  const journalKey = scope ? JSON.stringify(["rental.assignment.v1", scope, order.id]) : "";
  const readJournal = () => context.references.read(allocationStorage(), journalKey, parseAllocation);
  const [journal, setJournal] = useState(readJournal);
  const pending = journal.pending;
  const isCurrent = () => queryScope === rentalOrderSessionIdentity(context.getSession(), context.runtime.currentSessionEpoch());
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === null || event.key === journalKey) setJournal(readJournal());
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [journalKey]);
  const { ItemGroupPhoto } = context.components;
  const has = context.session.hasPermission;
  const canOperate = has("rental-os:order:operate");
  const canReassign = has("rental-os:order:reassign");
  const editable = ["reserved", "ready_for_pickup"].includes(order.status);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [draftRevision, setDraftRevision] = useState<number>();
  const [historyOpen, setHistoryOpen] = useState(false);
  const [selection, setSelection] = useState<AllocationDraft>({});
  const [review, setReview] = useState<{ command: ManageRentalAllocationRequest; startAt: string; endAt: string }>();
  const [changedAssets, setChangedAssets] = useState<AllocationDraft>();
  const [confirmation, setConfirmation] = useState<{
    action: ManageRentalAllocationRequest["action"];
    ids?: string[];
  }>();
  const groups = useQuery({
    queryKey: ["rental-core", "groups", queryScope],
    refetchInterval: false,
    queryFn: ({ signal }) => rentalCoreApi.itemGroups({ signal }),
  });
  const candidates = useQuery({
    queryKey: [
      "rental-core",
      "order",
      order.id,
      "allocation-candidates",
      order.assignment?.revision, order.startAt, order.effectiveEndAt ?? order.endAt, queryScope,
    ],
    queryFn: ({ signal }) => rentalCoreApi.allocationCandidates(order.id, undefined, { signal }),
    enabled: editable && canOperate && open && !confirmation,
  });
  const operationLock = order.assignment?.operationLock;
  const locked = Boolean(operationLock || pending || journal.blocked);
  const endAt = order.effectiveEndAt ?? order.endAt;
  const staleRevision = draftRevision !== undefined && (draftRevision !== (order.assignment?.revision ?? 0)
    || !!candidates.data && candidates.data.revision !== draftRevision);
  const stalePeriod = !!review && (review.startAt !== order.startAt || review.endAt !== endAt);
  // 轮询期间保留下拉焦点。占用变化会撤下失效选择，确认仍须等待当前核对结束。
  const current = candidates.isSuccess ? candidates.data : undefined;
  const validSelection = current ? availableSelection(selection, current) : selection;
  const hasSelection = Object.values(selection).some(choice => choice.assetIds?.length || choice.quantity);
  const canChoose = !!current && draftRevision !== undefined && !staleRevision && !stalePeriod
    && validSelection === selection && editable && canOperate && !locked;
  const canReview = canChoose && hasSelection;
  const unavailableAssets = changedAssets && current?.reservations.flatMap(row => row.candidates
    .filter(asset => !asset.available && changedAssets[row.reservationId]?.assetIds?.includes(asset.assetId))
    .map(asset => ({ ...asset, reservationId: row.reservationId })));
  const chosenAssets = new Set(Object.values(selection).flatMap(choice => choice.assetIds ?? []));
  useEffect(() => {
    if (!open || confirmation || pending) return;
    if (candidates.isError || locked) setReview(undefined);
    if (draftRevision === undefined && current) setDraftRevision(current.revision);
    if (staleRevision || stalePeriod || validSelection !== selection) {
      setReview(undefined);
      if (Object.keys(selection).length) setChangedAssets(selection);
      if (staleRevision || stalePeriod) {
        if (Object.keys(selection).length) setSelection({});
      } else setSelection(validSelection);
    }
  }, [open, confirmation, pending, candidates.isError, locked, draftRevision, current, staleRevision, stalePeriod, validSelection, selection]);
  const progress = rentalAllocationProgress(order);
  const active = order.allocations.filter((a) => !["released", "returned", "consumed"].includes(a.status));
  const withAllocationLock = async (work: () => Promise<void>) => {
    if (!navigator.locks || !journalKey) throw new Error(t("无法核对原分配编号，已暂停操作。"));
    return navigator.locks.request(journalKey, { ifAvailable: true }, async lock => {
      if (!lock || !isCurrent()) throw new Error(t("请先核对原分配结果"));
      try { await work(); }
      finally { if (isCurrent()) setJournal(readJournal()); }
    });
  };
  const refreshAllocation = () => Promise.all([
    qc.invalidateQueries({ queryKey: ["rental-core", "order", order.id] }),
    qc.invalidateQueries({ queryKey: ["rental-core", "orders"] }),
    qc.invalidateQueries({ queryKey: ["rental-core", "asset-schedule"] }),
  ]);
  const recover = useMutation({
    retry: false,
    mutationFn: () => withAllocationLock(async () => {
      const reference = readJournal().pending;
      if (!reference || reference.submissionId !== pending?.submissionId) throw new Error(t("请先核对原分配结果"));
      const result = await rentalCoreApi.order(order.id);
      if (!matchesAllocation(result, order, reference)) throw new Error(t("原分配结果待核对"));
      context.references.clear(allocationStorage(), journalKey, reference);
    }),
    onSuccess: async () => {
      if (!isCurrent()) return;
      setHistoryOpen(true);
      message.success(t("原分配记录已核实"));
      await refreshAllocation();
    },
  });
  const mutation = useMutation({
    retry: false,
    mutationFn: (
      input: Omit<ManageRentalAllocationRequest, "expectedRevision"> & { expectedRevision?: number },
    ) => withAllocationLock(async () => {
      // 表单始终使用打开时冻结的版本；列表直接动作携带点击时的订单版本，
      // 不借用上次关闭的表单版本，也不在请求时采用后来刷新的候选版本。
      const expectedRevision = input.expectedRevision ?? draftRevision;
      if (expectedRevision === undefined) throw new Error(t("请重新打开分配窗口获取原版本"));
      const original = readJournal();
      if (original.pending || original.blocked || locked) throw new Error(t("请先核对原分配结果"));
      const reference = { submissionId: crypto.randomUUID(), action: input.action, expectedRevision };
      context.references.retain(allocationStorage(), journalKey, reference);
      try {
        const result = await createRentalOrderApi(context.requestOriginal).manageAllocations(order.id, { ...input, ...reference });
        if (!matchesAllocation(result, order, reference)) throw new Error(t("原分配结果待核对"));
      } catch (error) {
        const response = isAxiosError(error) ? error.response : undefined;
        if (response && ([400, 403, 404, 422].includes(response.status) || response.status === 409 &&
          (response.data?.rejectedSubmissionId === reference.submissionId
            || response.data?.message === "相同幂等键提交了不同的请求内容，请更换幂等键"))) {
          context.references.clear(allocationStorage(), journalKey, reference);
        }
        throw error;
      }
      context.references.clear(allocationStorage(), journalKey, reference);
    }),
    onSuccess: async () => {
      if (!isCurrent()) return;
      setOpen(false);
      setReview(undefined);
      setConfirmation(undefined);
      setSelection({});
      setReason("");
      await refreshAllocation();
      message.success(t("分配结果已更新"));
    },
    onError: async (error: Error, input) => {
      if (!isCurrent()) return;
      setReview(undefined);
      const original = readJournal();
      setJournal(original);
      if (original.pending || original.blocked) {
        setOpen(false);
        return;
      }
      if (input.selections && isAxiosError(error) && error.response?.status === 409) {
        setChangedAssets(selection);
      }
      const detail = isAxiosError(error)
        ? error.response?.data?.message
        : undefined;
      message.error(
        (Array.isArray(detail) ? detail.join("；") : detail) ||
          error.message ||
          t("资源已变化，请刷新后重试"),
      );
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["rental-core", "order", order.id] }),
        qc.invalidateQueries({ queryKey: ["rental-core", "asset-schedule"] }),
      ]);
    },
  });
  const begin = () => {
    setDraftRevision(undefined);
    setSelection({});
    setReview(undefined);
    setChangedAssets(undefined);
    setReason("");
    setConfirmation(undefined);
    setOpen(true);
  };
  const confirmAction = (
    action: ManageRentalAllocationRequest["action"],
    ids?: string[],
  ) => {
    setReview(undefined);
    setDraftRevision(order.assignment?.revision ?? 0);
    setConfirmation({ action, ids });
    setReason("");
    setOpen(true);
  };
  const reviewSelection = () => {
    if (!canReview || draftRevision === undefined || !current) return;
    const entries = Object.entries(selection).filter(
      ([, s]) => s.assetIds?.length || s.quantity,
    );
    const replacing = entries.some(([id, s]) => {
      const row = current.reservations.find(
        (r) => r.reservationId === id,
      );
      return (
        (s.itemGroupId && s.itemGroupId !== row?.itemGroupId) ||
        order.allocations.some(
          (a) =>
            (a.metadata?.reservationId
              ? a.metadata.reservationId === id
              : a.orderLineId === row?.orderLineId &&
                a.itemGroupId === row?.itemGroupId) &&
            ["locked", "allocated"].includes(a.status),
        )
      );
    });
    if (replacing && (!canReassign || !reason.trim())) {
      message.warning(t("跨型号或更换锁定资源需要改配权限，并填写原因"));
      return;
    }
    setChangedAssets(undefined);
    setReview({
      startAt: order.startAt, endAt,
      command: {
        action: replacing ? "reassign" : "preassign", expectedRevision: draftRevision,
        selections: entries.map(([reservationId, choice]) => ({ reservationId, ...choice })), reason,
      },
    });
  };
  const confirmSelection = async () => {
    if (!review || !canReview || candidates.fetchStatus !== "idle" || review.command.expectedRevision !== draftRevision
      || (review.command.action === "reassign" && !canReassign)) throw new Error(t("候选资源已变化，请重新选择"));
    return mutation.mutateAsync({ ...review.command, expectedPeriod: { startAt: review.startAt, endAt: review.endAt } });
  };
  // 核对弹窗由 UIArc 管理焦点，避免下层抽屉在弹窗打开时反复抢回焦点。
  const reviewing = Boolean(review && open && editable && canOperate && !locked && !candidates.isError);
  const periodLabel = (start: string, end: string) => (
    <>{dayjs(start).format("YYYY-MM-DD HH:mm")} — <wbr />{dayjs(end).format("YYYY-MM-DD HH:mm")}</>
  );
  return (
    <>
      {journal.blocked && <Alert type="warning" showIcon title={t("无法核对原分配编号，已暂停操作。")}
        action={<Button onClick={() => setJournal(readJournal())}>{t("重新读取")}</Button>} />}
      {pending && <Alert type="warning" showIcon title={t("原分配结果待核对")}
        description={<>
          <p>{t("本次分配还未确认，请核对原订单的办理记录。")}</p>
          <RecordFacts items={[
            { key: "order", label: t("原订单"), value: order.orderNo },
            { key: "action", label: t("操作"), value: t(labels[pending.action]) },
            { key: "revision", label: t("分配版本"), value: pending.expectedRevision },
            { key: "id", label: t("操作编号"), value: pending.submissionId, wide: true },
          ]} />
          <ActionButton label={t("核对原结果")} intent="refresh" variant="secondary" pending={recover.isPending}
            onAction={() => recover.mutateAsync()} />
        </>} />}
      {(editable || active.length > 0 || order.assignment?.issue) && <ListSection title={t("预约商品与实际分配")} extra={
          editable &&
          canOperate && (
            <Space wrap>
              <Button disabled={locked || mutation.isPending} onClick={begin}>
                {t("选择资源 / 改配")}
              </Button>
              <ActionButton
                label={t("自动补齐预分配")}
                variant="secondary"
                pending={mutation.isPending}
                disabled={
                  locked ||
                  progress.assigned >= progress.required ||
                  mutation.isPending
                }
                onAction={() => mutation.mutateAsync({ action: "preassign", expectedRevision: order.assignment?.revision ?? 0 })}
              />
              <ActionButton
                label={t("锁定已分配资源")}
                pending={mutation.isPending}
                disabled={
                  locked ||
                  !progress.assigned ||
                  progress.locked >= progress.assigned ||
                  mutation.isPending
                }
                onAction={() => mutation.mutateAsync({ action: "lock", expectedRevision: order.assignment?.revision ?? 0 })}
              />
            </Space>
          )
        }>
        <Alert
          showIcon
          type={
            order.assignment?.issue
              ? "error"
              : progress.locked < progress.required
                ? "warning"
                : "success"
          }
          title={
            order.assignment?.issue ??
            (editable
              ? `${t(progress.label)} · ${t("已分配")} ${progress.assigned}/${progress.required} · ${t("已锁定")} ${progress.locked}/${progress.required}`
              : t("交付资源记录"))
          }
          description={
            editable && progress.locked < progress.required
              ? t("资源全部锁定后才能办理领取。")
              : undefined
          }

        />
        {operationLock && (
          <Alert
            type="info"
            title={`${operationLock.ownerName} ${t("正在办理，结束办理后才能改配")}`}

          />
        )}
        <Table<RentalAllocation>
          rowKey="id"
          pagination={false}
          dataSource={active}
          scroll={{ x: 760 }}
          locale={{ emptyText: t("尚未分配实际资源，预约库存仍保留") }}
          columns={[
            {
              title: t("商品照片"),
              width: 88,
              render: (_, a) => {
                const g = groups.data?.find((g) => g.id === a.itemGroupId);
                const cover =
                  g?.images?.find((i) => i.isCover) ?? g?.images?.[0];
                return g && cover ? (
                  <ItemGroupPhoto groupId={g.id} image={cover} />
                ) : (
                  t("未上传")
                );
              },
            },
            {
              title: t("预订分组 / 实际型号"),
              render: (_, a) => (
                <>
                  <b>
                    {order.lines.find((l) => l.id === a.orderLineId)
                      ?.pricingGroupName ??
                      order.lines.find((l) => l.id === a.orderLineId)
                        ?.itemGroupName}
                  </b>
                  <br />
                  {a.metadata?.itemGroupName ??
                    groups.data?.find((g) => g.id === a.itemGroupId)?.name ??
                    a.itemGroupId}
                </>
              ),
            },
            {
              title: t("资源编号 / 数量"),
              render: (_, a) => (
                <>
                  {a.assetNo ?? t("数量库存")} × {a.quantity}
                </>
              ),
            },
            {
              title: t("分配状态"),
              render: (_, a) => (
                <Space orientation="vertical" size={0}>
                  <DataTableStatus variant="soft" tone={a.status === "pre_assigned" ? "warning" : "info"}>
                    {t(labels[a.status] ?? a.status)}
                  </DataTableStatus>
                  {a.metadata?.protected && (
                    <span className="muted">{t("人工保护")}</span>
                  )}
                </Space>
              ),
            },
            {
              title: t("操作"),
              render: (_, a) =>
                editable && canOperate ? (
                  <Space>
                    {a.status === "pre_assigned" && (
                      <ActionButton
                        label={t("锁定")}
                        variant="secondary"
                        pending={mutation.isPending}
                        disabled={locked || mutation.isPending}
                        onAction={() =>
                          mutation.mutateAsync({
                            action: "lock",
                            allocationIds: [a.id],
                            expectedRevision: order.assignment?.revision ?? 0,
                          })
                        }
                      />
                    )}
                    {canReassign &&
                      ["locked", "allocated"].includes(a.status) && (
                        <Button
                          type="link"
                          disabled={locked || mutation.isPending}
                          onClick={() => confirmAction("unlock", [a.id])}
                        >
                          {t("解锁")}
                        </Button>
                      )}
                    {canReassign && (
                      <Button
                        type="link"
                        danger
                        disabled={locked || mutation.isPending}
                        onClick={() => confirmAction("release", [a.id])}
                      >
                        {t("释放")}
                      </Button>
                    )}
                  </Space>
                ) : (
                  "—"
                ),
            },
          ]}
        />
      </ListSection>}
      {!!order.assignment?.history.length && (
        <ListSection
          title={`${t("分配与办理记录")} (${order.assignment.history.length})`}
          extra={
            <Button type="text" onClick={() => setHistoryOpen((v) => !v)}>
              {historyOpen ? t("收起记录") : t("展开记录")}
            </Button>
          }
        >
          {!historyOpen && (
            <span className="muted">
              {t("最近")}：
              {new Date(order.assignment.history.at(-1)!.at).toLocaleString()} ·{" "}
              {order.assignment.history.at(-1)!.actor} ·{" "}
              {labels[order.assignment.history.at(-1)!.action] ??
                order.assignment.history.at(-1)!.action}
            </span>
          )}
          {historyOpen && (
            <Timeline
              style={{ maxHeight: 400, overflowY: "auto" }}
              items={[...order.assignment.history].reverse().map((h) => ({
                title: new Date(h.at).toLocaleString(),
                content: (
                  <>
                    <b>
                      {h.actor} · {t(labels[h.action] ?? h.action)}
                    </b>
                    {h.reason && <p>{h.reason}</p>}
                    {!!h.before.length && (
                      <div className="muted">
                        {t("变更前")}：
                        {h.before
                          .filter((a) => !["released", "returned", "consumed"].includes(a.status))
                          .map(
                            (a) =>
                              `${a.assetNo ?? a.metadata?.itemGroupName ?? t("数量库存")} × ${a.quantity} (${t(labels[a.status] ?? a.status)})`,
                          )
                          .join(locale === "en-US" ? ", " : "、") || t("无分配")}
                      </div>
                    )}
                    {!!h.after.length && (
                      <div className="muted">
                        {t("变更后")}：
                        {h.after
                          .filter((a) => !["released", "returned", "consumed"].includes(a.status))
                          .map(
                            (a) =>
                              `${a.assetNo ?? a.metadata?.itemGroupName ?? t("数量库存")} × ${a.quantity} (${t(labels[a.status] ?? a.status)})`,
                          )
                          .join("、")}
                      </div>
                    )}
                  </>
                ),
              }))}
            />
          )}
        </ListSection>
      )}
      <Drawer
        title={
          confirmation
            ? `${t(labels[confirmation.action] ?? confirmation.action)}${t("资源")}`
            : t("选择本次履约资源")
        }
        open={open && editable && canOperate && !pending && !journal.blocked}
        focusable={{ trap: !reviewing }}
        keyboard={!reviewing && !mutation.isPending}
        onClose={() => { if (!mutation.isPending && !review) setOpen(false); }}
        size={860}
        footer={
          <Space>
            <Button disabled={mutation.isPending} onClick={() => setOpen(false)}>{t("取消")}</Button>
            {confirmation ? <ActionButton label={t("确认操作")} intent="confirm" pending={mutation.isPending}
              disabled={!reason.trim() || locked || !canReassign}
              onAction={() => mutation.mutateAsync({ action: confirmation.action, allocationIds: confirmation.ids, reason })} />
              : <Button type="primary" disabled={!canReview || mutation.isPending} onClick={reviewSelection}>{t("核对安排")}</Button>}
          </Space>
        }
      >
        {!confirmation && (
          <QueryState loading={candidates.isLoading} error={candidates.error} onRetry={() => candidates.refetch({ throwOnError: true })}>
            <Space orientation="vertical" style={{ width: "100%" }} size={16}>
              <RecordFacts items={[
                { key: "order", label: t("原订单"), value: order.orderNo },
                { key: "location", label: t("履约地点"), value: order.fulfillmentLocationName },
                { key: "period", label: t("候选时段"), value: periodLabel(order.startAt, endAt), wide: true },
              ]} />
              {(changedAssets || staleRevision) && <Alert type="warning" showIcon title={t("候选资源已变化，请重新选择")}
                description={<>{staleRevision ? t("本单分配版本已变化。请重新读取后选择资源。") : t("请按当前可用情况核对资源，原订单时段已保留。")}
                  {unavailableAssets?.map(asset => <div key={`${asset.reservationId}:${asset.assetId}`}>{asset.assetNo} · {asset.reason ? t(asset.reason) : t("不可用")}</div>)}
                </>}
                action={<ActionButton variant="secondary" label={t("重新选择资源")} intent="refresh" pending={candidates.isFetching}
                  disabled={mutation.isPending} onAction={async () => {
                    await qc.invalidateQueries({ queryKey: ["rental-core", "order", order.id, queryScope], exact: true }, { throwOnError: true });
                    await candidates.refetch({ throwOnError: true });
                    setDraftRevision(undefined);
                    setChangedAssets(undefined);
                  }} />} />}
              {candidates.data?.reservations.map((r) => (
                <Card
                  key={r.reservationId}
                  size="small"
                  title={`${r.itemGroupName} · ${t("需要")} ${r.quantity} · ${t("已分配")} ${r.assignedQuantity}`}
                >
                  <Select
                    aria-label={t("履约型号")}
                    disabled={!canChoose || mutation.isPending}
                    style={{ width: "100%", marginBottom: 12 }}
                    value={
                      selection[r.reservationId]?.itemGroupId ?? r.itemGroupId
                    }
                    options={r.models.map((m) => ({
                      value: m.itemGroupId,
                      label: m.name,
                      disabled:
                        !m.enabled ||
                        (!canReassign && m.itemGroupId !== r.itemGroupId),
                    }))}
                    onChange={(itemGroupId) =>
                      setSelection((s) => ({
                        ...s,
                        [r.reservationId]: { itemGroupId },
                      }))
                    }
                  />
                  {r.inventoryMode === RentalInventoryMode.Serialized ? (
                    <><Select
                      aria-label={t("选择实际资产")}
                      disabled={!canChoose || mutation.isPending}
                      mode="multiple"
                      style={{ width: "100%" }}
                      placeholder={t("选择实际资产；不可用项会说明原因")}
                      value={validSelection[r.reservationId]?.assetIds ?? []}
                      onChange={(assetIds) =>
                        setSelection((s) => ({
                          ...s,
                          [r.reservationId]: {
                            ...s[r.reservationId],
                            assetIds,
                          },
                        }))
                      }
                      options={r.candidates
                        .filter(
                          (c) =>
                            c.itemGroupId ===
                            (selection[r.reservationId]?.itemGroupId ??
                              r.itemGroupId),
                        )
                        .map((c) => {
                          const inRow = selection[r.reservationId]?.assetIds ?? [];
                          const elsewhere = chosenAssets.has(c.assetId) && !inRow.includes(c.assetId);
                          const reason = c.reason || (elsewhere && "其他明细已选择此资产");
                          return {
                            value: c.assetId,
                            label: `${c.assetNo}${reason ? ` · ${t(reason)}` : ""}`,
                            disabled: !c.available || elsewhere || (inRow.length >= r.quantity && !inRow.includes(c.assetId)),
                          };
                        })}
                    />
                    {current && !r.candidates.some(asset => asset.available && asset.itemGroupId === (selection[r.reservationId]?.itemGroupId ?? r.itemGroupId)) &&
                      <Alert type="warning" showIcon title={t("此时段暂无该型号的可用资产")}
                        description={t("可查看不可用原因，或切换到获准的其他型号。")}/>}
                    </>
                  ) : (
                    <InputNumber
                      aria-label={t("分配数量")}
                      disabled={!canChoose || mutation.isPending}
                      min={1}
                      max={r.quantity}
                      precision={0}
                      placeholder={t("分配数量")}
                      value={selection[r.reservationId]?.quantity}
                      onChange={(quantity) =>
                        setSelection((s) => ({
                          ...s,
                          [r.reservationId]: {
                            ...s[r.reservationId],
                            quantity: quantity ?? undefined,
                          },
                        }))
                      }
                    />
                  )}
                  <p className="muted" style={{ marginBlock: "var(--space-3) 0" }}>
                    {t("未选择的明细保持不变。可在下单时定价组范围内切换型号，每条预留选择一种型号；库存预留同步转移，订单价格不变。跨型号或更换已锁定资源需改配权限与原因。")}
                  </p>
                </Card>
              ))}
            </Space>
          </QueryState>
        )}
        <p>{t("操作原因")}{confirmation && `（${t("必填")}）`}</p>
        <Input.TextArea
          aria-label={t("操作原因")}
          disabled={mutation.isPending}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder={t("解锁、释放、改配请说明原因")}
          rows={3}
        />
      </Drawer>
      <Modal open={reviewing} destroyOnHidden
        title={t("核对安排")} okText={t("确认安排")} cancelText={t("返回修改")}
        confirmLoading={mutation.isPending} okButtonProps={{ disabled: !canReview || candidates.fetchStatus !== "idle" || mutation.isPending }}
        cancelButtonProps={{ disabled: mutation.isPending }} closable={!mutation.isPending}
        onCancel={() => { if (!mutation.isPending) setReview(undefined); }} onConfirm={confirmSelection}>
        {review && <Space orientation="vertical" style={{ width: "100%" }} size={16}>
          <RecordFacts items={[
            { key: "order", label: t("原订单"), value: order.orderNo },
            { key: "action", label: t("操作"), value: t(labels[review.command.action]) },
            { key: "period", label: t("候选时段"), value: periodLabel(review.startAt, review.endAt), wide: true },
            ...(review.command.reason?.trim() ? [{ key: "reason", label: t("操作原因"), value: review.command.reason }] : []),
          ]} />
          {review.command.selections?.map(choice => {
            const row = candidates.data?.reservations.find(item => item.reservationId === choice.reservationId);
            if (!row) return null;
            const model = row.models.find(item => item.itemGroupId === (choice.itemGroupId ?? row.itemGroupId));
            const previous = active.filter(item => item.metadata?.reservationId ? item.metadata.reservationId === row.reservationId
              : item.orderLineId === row.orderLineId && item.itemGroupId === row.itemGroupId);
            const separator = locale === "en-US" ? ", " : "、";
            return <RecordFacts key={choice.reservationId} items={[
              { key: "model", label: t("履约型号"), value: model?.name },
              { key: "previous", label: t("原分配"), value: previous.map(item => item.assetNo ?? `${item.metadata?.itemGroupName ?? row.itemGroupName} × ${item.quantity}`).join(separator) || t("无分配") },
              { key: "selection", label: t("本次安排"), value: choice.assetIds?.map(id => row.candidates.find(item => item.assetId === id)?.assetNo).join(separator) ?? choice.quantity },
            ]} />;
          })}
          <Alert type="info" showIcon title={t("确认时将重新检查资源占用和操作权限。")}/>
        </Space>}
      </Modal>
    </>
  );
}
