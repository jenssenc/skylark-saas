/** 单件和经营批次共用原报价行确认与收据。批次只提交人工核实的分配份额，权重和金额取正式预览。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { InputNumber } from "antd";
import { LOT_RENT_METHOD, RENTAL_REVENUE_CONFIRM, RENTAL_REVENUE_VIEW, RentalCoreOrderStatus, RentalInventoryMode,
  type ConfirmedRent, type ConfirmRentInput, type LotRentPreview, type LotRentPreviewInput,
  type OperatingLot, type OperatingLotList, type OrderRentBasis, type RentBasisLine, type RentConfirmationReceipt, type RentalAllocation,
  type RentalOrder } from "@rental-os/rental-core";
import { QueryState, UnsavedChangesGuard, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, App, Button, Input, ListSection, Modal, RecordDetailStack, Select, Table } from "@rental-os/platform-admin/ui";
import { useRentalCatalogPageContext } from "../catalog/page-context";
import { RENTAL_CATALOG_PAGES } from "../catalog/pages";
import { rentalOrderSessionIdentity, rentalOrderSessionScope, rentalRecordRead, useRentalOrderContext } from "./page-context";
import { OrderMoney } from "./OrderDetailSummary";
import { RentAssetShares } from "./RentAssetShares";
import styles from "./OrderDetail.module.css";

type Reference = { orderId: string; quoteLine: number; operationId: string; previewToken: string };
type LotMapping = LotRentPreviewInput["lotMapping"];
type LotPreparation = { preview: LotRentPreview; mapping: LotMapping; current(): boolean };
type Target = { line: number; token: string; basis: OrderRentBasis; lot?: LotPreparation };

function accessDenied(error: unknown) {
  const failure = error as { response?: { status?: number }; status?: number } | undefined;
  const status = failure?.response?.status ?? failure?.status;
  return status === 401 || status === 403;
}

/** 原归还分配号是份额的定位键。部分归还可共用领取号，实际地点沿该项的原预约核对。 */
function lotAllocationRows(order: RentalOrder, line: RentBasisLine) {
  const reservations = new Map(order.reservations.map(row => [row.id, row]));
  const bundle = order.lines.find(item => item.id === line.originalOrderLineId)?.inventoryMode === RentalInventoryMode.Bundle;
  return order.allocations.filter(row => row.orderId === order.id && row.orderLineId === line.originalOrderLineId
    && row.status === "returned" && !row.assetId && row.quantity > 0).map(row => {
    const reservation = row.metadata?.reservationId ? reservations.get(row.metadata.reservationId) : undefined;
    const locationId = reservation?.locationId ?? row.metadata?.locationId;
    // 报价行保留套装身份，选择经营批次时只按本次交接的组成型号和预占地点查找。
    const itemGroupId = bundle ? row.itemGroupId : line.itemGroupId;
    const mismatch = (bundle && (!reservation || !itemGroupId || itemGroupId === line.itemGroupId))
      || (row.itemGroupId && row.itemGroupId !== itemGroupId) || (reservation &&
      (reservation.orderId !== order.id || reservation.orderLineId !== row.orderLineId || reservation.itemGroupId !== itemGroupId
        || row.metadata?.locationId && reservation.locationId !== row.metadata.locationId));
    return { ...row, itemGroupId, locationId: mismatch ? undefined : locationId };
  });
}

export function lotRentIssue(order: RentalOrder, line: RentBasisLine) {
  if (order.status !== RentalCoreOrderStatus.Settling && order.status !== RentalCoreOrderStatus.Completed)
    return "订单进入待结算或已完成后可核对批次归集";
  const original = order.lines.find(row => row.id === line.originalOrderLineId);
  if (!original || original.cancelledQuantity || original.quantity !== line.quantity || original.itemGroupId !== line.itemGroupId)
    return "原订单行已取消部分数量或与原报价不一致";
  const rows = lotAllocationRows(order, line);
  if (!rows.length) return "此报价行暂无可核对的已归还数量分配项";
  if (rows.some(row => !row.locationId || !row.itemGroupId || !Number.isSafeInteger(row.quantity))
    || new Set(rows.map(row => row.id)).size !== rows.length)
    return "原分配地点或归还数量待核，请先核对交接记录";
  if (original.inventoryMode === RentalInventoryMode.Bundle) {
    // 分批归还的多个分配项可以对应同一次预占。同池散租属于另一原行，不能在这里补足数量。
    const parts = order.reservations.filter(row => row.orderLineId === original.id);
    const remaining = new Map(parts.map(row => [row.id, row.quantity]));
    const problem = "套装组成与交接数量待核，请逐项核对原预占和归还记录";
    if (!parts.length || parts.length !== remaining.size || parts.some(row => row.orderId !== order.id
      || row.status !== "released" || row.releasedQuantity !== row.quantity || !Number.isSafeInteger(row.quantity) || row.quantity <= 0)
      || order.allocations.some(row => row.orderLineId === original.id && row.status !== "released"
        && (row.orderId !== order.id || row.status !== "returned" || row.assetId))) return problem;
    for (const row of rows) {
      const id = row.metadata?.reservationId;
      if (!id || !remaining.has(id)) return problem;
      remaining.set(id, remaining.get(id)! - row.quantity);
    }
    if ([...remaining.values()].some(quantity => quantity !== 0)) return problem;
  } else if (original.inventoryMode !== RentalInventoryMode.Quantity || rows.reduce((sum, row) => sum + row.quantity, 0) !== line.quantity) {
    return "原分配地点或归还数量待核，请先核对交接记录";
  }
  if (rows.length > 400) return "一次最多选择30个批次、400份";
}

export function OrderRentConfirmationPanel({ order, scopeKey, basis, checkingBasis, refreshBasis }: {
  order: RentalOrder; scopeKey: string; basis?: OrderRentBasis; checkingBasis: boolean; refreshBasis(): Promise<unknown>;
}) {
  const orderId = order.id;
  const context = useRentalOrderContext(), { session, api, runtime, references } = context, { t } = useLocale();
  const host = useCorePageHost();
  const { modal } = App.useApp();
  const queryClient = useQueryClient();
  const canSeeAssets = session.hasPermission("rental-core:asset:view") || session.hasPermission("rental-core:asset:manage");
  const canRead = session.authenticated && session.sessionVerified && canSeeAssets && session.hasPermission(RENTAL_REVENUE_VIEW) && session.hasPermission("rental-os:order:view");
  const canConfirm = canRead && session.hasPermission(RENTAL_REVENUE_CONFIRM);
  const canAssignLots = canConfirm && session.hasPermission("rental-core:asset:batch:manage")
    && host.canAccess("rental", RENTAL_CATALOG_PAGES.operatingLots.permissions);
  const originalPath = `/rental/v1/orders/${encodeURIComponent(orderId)}/original-rent-attribution`;
  const browserScope = rentalOrderSessionScope(session);
  const journalKey = browserScope ? `rental:confirmed-rent:v1:${browserScope}:${orderId}` : "";
  const [target, setTarget] = useState<Target>();
  const [chosenLine, setChosenLine] = useState<number>();
  const [draft, setDraft] = useState(false);
  const [denied, setDenied] = useState(false);
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState("");
  const [, changed] = useState(0);
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (!event.key || event.key === journalKey) changed(value => value + 1);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [journalKey]);
  let storage: Storage | undefined;
  try { storage = globalThis.localStorage; } catch { storage = undefined; }
  const read = () => references.read(storage, journalKey, value => {
    const ref = value as Reference | undefined;
    return ref?.orderId === orderId && Number.isSafeInteger(ref.quoteLine) && ref.quoteLine > 0 && ref.quoteLine <= 200
      && typeof ref.operationId === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(ref.operationId)
      && typeof ref.previewToken === "string" && /^[0-9a-f]{64}$/u.test(ref.previewToken) ? ref : null;
  });
  const query = useQuery({
    queryKey: ["rental-core", "order", orderId, "confirmed-rent", scopeKey, order.updatedAt],
    ...rentalRecordRead, enabled: canRead,
    refetchOnWindowFocus: !draft && !target, refetchOnReconnect: !draft && !target,
    queryFn: async ({ signal }) => {
      const rows = await api.confirmedOriginalRent(orderId, { signal });
      if (signal.aborted || rows.some(row => row.orderId !== orderId)) throw new Error(t("订单范围已变化"));
      return rows;
    }
  });
  const assertCurrent = () => {
    const current = context.getSession();
    if (!active.current || !current.authenticated || !current.sessionVerified || rentalOrderSessionIdentity(current, runtime.currentSessionEpoch()) !== scopeKey)
      throw new Error(t("订单范围已变化"));
  };
  const available = Boolean(journalKey && storage && globalThis.navigator?.locks);
  const pending = canRead && available ? read() : undefined;
  const rows = canRead && !denied && query.isSuccess && !query.isPlaceholderData && query.fetchStatus !== "paused" ? query.data : undefined;
  const checking = checkingBasis || query.isFetching;
  const completed = new Set(rows?.map(row => row.quoteLine) ?? []);
  const options = Object.keys(basis?.previewTokens ?? {}).map(Number).filter(line => !completed.has(line))
    .map(value => ({ label: t("报价行") + " " + value, value }));
  const lotLines = canAssignLots && basis?.status === "available" && basis.lineLinkStatus === "available"
    ? basis.groups.flatMap(group => group.lines).filter(line => line.net != null && line.originalOrderLineId
      && !completed.has(line.quoteLine) && !basis.previewTokens[line.quoteLine] && !lotRentIssue(order, line)) : [];
  for (const line of lotLines) {
    const name = order.lines.find(item => item.id === line.originalOrderLineId)?.itemGroupName;
    options.push({ label: [t("报价行") + " " + line.quoteLine, name, t("经营批次")].join(" · "), value: line.quoteLine });
  }
  const lotLine = lotLines.find(line => line.quoteLine === chosenLine);
  const selectedToken = chosenLine && !completed.has(chosenLine) ? basis?.previewTokens[chosenLine] : undefined;
  const preview = basis?.assetAttributions.find(row => row.quoteLine === target?.line);
  const validPreview = !checking && !!target && target.basis === basis && !!rows && !completed.has(target.line) && chosenLine === target.line
    && (target.lot ? canAssignLots && !!lotLine && target.lot.current() : preview?.status === "preview" && selectedToken === target.token);
  const prepared = validPreview ? target.lot?.preview ?? (preview?.status === "preview" ? preview : undefined) : undefined;
  const disabled = !available || busy || checking || Boolean(pending?.pending || pending?.blocked);
  const liveTarget = useRef(target);
  liveTarget.current = validPreview && canConfirm ? target : undefined;
  const complete = (reference: Reference, result: RentConfirmationReceipt) => {
    assertCurrent();
    if ((result.status !== "committed" && result.status !== "rejected") || result.orderId !== reference.orderId || result.operationId !== reference.operationId
      || result.quoteLine !== reference.quoteLine || (result.status === "committed" ? result.previewToken !== reference.previewToken : !result.message))
      throw new Error(t("原归集结果待核，请按原操作继续查询"));
    references.clear(storage, journalKey, reference);
    setNotice(result.status === "committed" ? t("原租金分摊已确认") : result.message);
  };
  const run = async (recover: boolean) => {
    if (!available || busy) return;
    setBusy(true); setNotice("");
    try {
      assertCurrent();
      await navigator.locks.request(journalKey, { ifAvailable: true }, async lock => {
        if (!lock) throw new Error(t("另一个页面正在办理原租金归集"));
        assertCurrent();
        const state = read();
        if (state.blocked) throw new Error(t("原归集引用无法核对"));
        if (recover) {
          if (!state.pending || state.pending.operationId !== pending?.pending?.operationId
            || state.pending.quoteLine !== pending.pending.quoteLine || state.pending.previewToken !== pending.pending.previewToken)
            throw new Error(t("原操作已变化，请重新核对"));
          complete(state.pending, await context.requestOriginal<RentConfirmationReceipt>(
            `${originalPath}/operations/${encodeURIComponent(state.pending.operationId)}`));
          return;
        }
        if (!canConfirm || state.pending || !target || !reason.trim() || liveTarget.current !== target
          || (target.lot && !target.lot.current()))
          throw new Error(t("原分摊依据已变化，请重新选择报价行"));
        const ref = { orderId, quoteLine: target.line, previewToken: target.token, operationId: crypto.randomUUID() };
        references.retain(storage, journalKey, ref);
        changed(value => value + 1);
        const data: ConfirmRentInput = { quoteLine: ref.quoteLine, previewToken: ref.previewToken, operationId: ref.operationId,
          reason: reason.trim(), confirmed: true, ...(target.lot && { lotMapping: target.lot.mapping }) };
        complete(ref, await context.requestOriginal<RentConfirmationReceipt>(`${originalPath}/confirm`, {
          method: "post", data
        }));
      });
      setTarget(undefined); setChosenLine(undefined); setReason(""); setDenied(false);
      await Promise.allSettled([query.refetch(), refreshBasis(),
        queryClient.invalidateQueries({ queryKey: ["rental-core", "order", orderId, "funding", "confirmed-rent-cash", scopeKey] }),
        queryClient.invalidateQueries({ queryKey: ["rental-core", "order", orderId, "exchange-rent-adjustments", scopeKey] })]);
    } catch (error) {
      if (!active.current) return;
      if (accessDenied(error)) {
        setDenied(true);
        setChosenLine(undefined);
        setReason("");
        setTarget(undefined);
      } else if (read().pending) setTarget(undefined);
      setNotice(error instanceof Error ? error.message : t("原归集结果待核，请按原操作继续查询"));
    }
    finally { setBusy(false); changed(value => value + 1); }
  };
  if (!canRead) return null;
  const selectLine = (line: number) => {
    if (line === chosenLine || disabled || target) return;
    const change = () => { assertCurrent(); setChosenLine(line); setNotice(""); };
    if (!draft) return change();
    modal.confirm({ title: t("放弃本次编辑？"), okText: t("放弃"), cancelText: t("继续编辑"), onOk: change });
  };
  return <ListSection title={t("已确认的原租金分摊")}>
    {notice && <p role="status">{notice}</p>}
    {pending?.pending && <Alert type="warning" title={t("原归集结果待核，请按原操作继续查询")}
      description={[t("报价行"), pending.pending.quoteLine, pending.pending.operationId].join(" · ")}
      action={<Button loading={busy} onClick={() => void run(true)}>{t("核对原归集操作")}</Button>} />}
    {pending?.blocked && <Alert type="warning" title={t("原归集引用无法核对")} />}
    {denied && <Alert type="warning" title={t("订单范围已变化")} action={<Button disabled={busy} loading={query.isFetching}
      onClick={async () => {
        const result = await query.refetch();
        if (result.isSuccess && active.current) { setDenied(false); setNotice(""); }
      }}>{t("重新读取")}</Button>} />}
    {canConfirm && !available && <Alert type="warning" title={t("当前浏览器无法可靠保留原归集操作")} />}
    <QueryState loading={query.isFetching} error={query.error} onRetry={() => query.refetch()}>
      {rows && <Table<ConfirmedRent> rowKey="quoteLine" dataSource={rows} pagination={false} scroll={{ x: 520 }} columns={[
        { title: t("报价行"), dataIndex: "quoteLine" },
        { title: t("原始净租金"), render: (_, row) => <OrderMoney value={row.amount} currency={row.currency} /> },
        { title: t("原关联订单行"), dataIndex: "orderLineId" },
        { title: t("登记时间"), dataIndex: "recordedAt" },
        { title: t("确认原因"), dataIndex: "reason" }
      ]} expandable={{ expandedRowRender: row => <RentAssetShares record={row} currency={row.currency} /> }} />}
    </QueryState>
    {canConfirm && rows && options.length > 0 && <>
      <Select aria-label={t("选择报价行")} placeholder={t("选择报价行")} value={options.some(row => row.value === chosenLine) ? chosenLine : undefined}
        disabled={disabled || !!target} options={options} onChange={selectLine} />
      {lotLine && basis ? <LotRentEditor key={JSON.stringify([order.updatedAt, lotLine.quoteLine, lotLine.originalOrderLineId])}
        order={order} line={lotLine} scopeKey={scopeKey} disabled={disabled || !!target} onDirty={setDraft}
        onPrepared={lot => { setReason(""); setNotice(""); setTarget({ line: lotLine.quoteLine, token: lot.preview.previewToken, lot, basis }); }} />
        : <Button disabled={disabled || !selectedToken}
        onClick={() => { if (chosenLine && selectedToken && basis) { setReason(""); setTarget({ line: chosenLine, token: selectedToken, basis }); } }}>
        {t("确认报价行分摊")}
      </Button>}
    </>}
    <Modal open={Boolean(target)} title={t(target?.lot ? "确认原租金批次归集" : "确认原租金逐件分摊")} onCancel={() => { if (!busy) setTarget(undefined); }}
      onConfirm={() => run(false)} confirmLoading={busy} okButtonProps={{ disabled: !validPreview || !canConfirm || !reason.trim() || Boolean(pending?.pending || pending?.blocked) }}
      cancelButtonProps={{ disabled: busy }} closable={!busy}>
      <p>{t(target?.lot ? "确认后保存本行分配项、批次、履约区间、份额与尾差。" : "确认后保存该报价行的资产区间、金额和尾差。")}</p>
      {prepared && basis ? <>
        <p>{t("报价行")} {prepared.quoteLine} · <OrderMoney value={prepared.amount} currency={basis.currency} /></p>
        <RentAssetShares record={prepared} currency={basis.currency} preview />
      </> : <Alert type="warning" title={t("原分摊依据已变化，请重新选择报价行")} />}
      {notice && <p role="status">{notice}</p>}
      <label>{t("确认原因")}<Input.TextArea value={reason} onChange={event => setReason(event.target.value)} maxLength={500} disabled={busy} /></label>
    </Modal>
  </ListSection>;
}

type Portion = LotMapping["portions"][number];
type DraftPortion = { key: string; allocationId: string; lotId?: string; revision?: number; quantity?: number };

function lotMappingFor(allocations: RentalAllocation[], choices: DraftPortion[], lots: Map<string, OperatingLot[]>, evidence: string): LotMapping | undefined {
  if (!evidence.trim() || !allocations.length || !choices.length || choices.length > 400) return;
  const portions: Portion[] = [];
  const remaining = new Map(allocations.map(row => [row.id, row.quantity]));
  if (remaining.size !== allocations.length) return;
  const seen = new Set<string>();
  for (const { allocationId, lotId, revision, quantity } of choices) {
    const lot = lots.get(allocationId)?.find(row => row.id === lotId);
    const balance = remaining.get(allocationId);
    if (!lot || lot.revision !== revision || !quantity || !Number.isSafeInteger(quantity) || quantity <= 0
      || balance == null || quantity > Math.min(balance, lot.quantity)) return;
    const key = allocationId + "/" + lot.id;
    if (seen.has(key)) return;
    seen.add(key);
    remaining.set(allocationId, balance - quantity);
    portions.push({ allocationId, lotId: lot.id, revision: lot.revision, quantity });
  }
  if ([...remaining.values()].some(value => value !== 0) || new Set(portions.map(row => row.lotId)).size > 30) return;
  return { evidence: evidence.trim(), portions };
}

// 同一分配可来自多个批次，同一批次也可分次归还。按这两个原标识核对响应，不使用数组序号或领取来源号。
function matchesLotPreview(value: LotRentPreview, input: LotRentPreviewInput, line: RentBasisLine) {
  if (value.method !== LOT_RENT_METHOD || value.quoteLine !== line.quoteLine || value.amount !== line.net
    || value.lotEvidence !== input.lotMapping.evidence || !/^[a-f0-9]{64}$/u.test(value.previewToken)
    || !(Date.parse(value.feeStartAt) < Date.parse(value.feeEndAt))) return false;
  const expected = new Map(input.lotMapping.portions.map(row => [row.allocationId + "/" + row.lotId, row]));
  const lots = new Set<string>();
  for (const lot of value.assets) {
    if (lot.assetId !== "lot:" + lot.lotId || lots.has(lot.lotId) || !lot.slices.length) return false;
    lots.add(lot.lotId);
    for (const slice of lot.slices) {
      const key = slice.allocationId + "/" + lot.lotId;
      const portion = expected.get(key);
      if (!portion || portion.revision !== lot.lotRevision || portion.quantity !== slice.quantity) return false;
      expected.delete(key);
    }
  }
  return !expected.size;
}

function LotRentEditor({ order, line, scopeKey, disabled, onPrepared, onDirty }: {
  order: RentalOrder; line: RentBasisLine; scopeKey: string; disabled: boolean; onPrepared(value: LotPreparation): void; onDirty(value: boolean): void;
}) {
  const context = useRentalOrderContext(), catalog = useRentalCatalogPageContext(), { t } = useLocale();
  const allocations = lotAllocationRows(order, line);
  const [choices, setChoices] = useState<DraftPortion[]>(() => allocations.map(row => ({ key: row.id, allocationId: row.id })));
  const [evidence, setEvidence] = useState("");
  const dirty = !!evidence || choices.some(row => row.lotId || row.quantity != null);
  useLayoutEffect(() => {
    onDirty(dirty);
    return () => onDirty(false);
  }, [onDirty, dirty]);
  const [error, setError] = useState(""), [busy, setBusy] = useState(false), [denied, setDenied] = useState(false);
  const active = useRef(false), checking = useRef(false);
  useLayoutEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const authorized = () => {
    const session = context.getSession();
    return session.authenticated && session.sessionVerified && !!catalog.scopeKey && catalog.currentScopeKey() === catalog.scopeKey
      && rentalOrderSessionIdentity(session, context.runtime.currentSessionEpoch()) === scopeKey
      && session.hasPermission("rental-os:order:view") && session.hasPermission(RENTAL_REVENUE_VIEW)
      && session.hasPermission(RENTAL_REVENUE_CONFIRM) && session.hasPermission("rental-core:asset:batch:manage");
  };
  const list = useInfiniteQuery({
    queryKey: ["rental-core", "rent-lot-options", scopeKey, catalog.scopeKey, order.id, line.quoteLine],
    enabled: !!allocations.length && authorized(), initialPageParam: null as string | null,
    gcTime: 0, retry: false, refetchOnWindowFocus: false, meta: { liveRefresh: false },
    queryFn: async ({ pageParam, signal }): Promise<OperatingLotList> => {
      if (!authorized()) throw new Error(t("经营批次读取受限"));
      const page = await catalog.api.operatingLots({ after: pageParam ?? undefined }, { signal });
      if (!authorized() || signal.aborted || page.after !== pageParam || (page.nextAfter && page.nextAfter === pageParam)
        || page.rows.some(row => row.tenantId !== order.tenantId || row.workspaceId !== context.session.currentWorkspaceId))
        throw new Error(t("经营批次与当前对象不一致"));
      return page;
    },
    getNextPageParam: (page: OperatingLotList) => page.nextAfter
  });
  const ready = list.isSuccess && !list.isPlaceholderData && !denied && authorized();
  const candidates = ready ? list.data.pages.flatMap(page => page.rows).filter(lot => lot.currency === order.currency) : [];
  const lots = new Map(allocations.map(allocation => {
    return [allocation.id, candidates.filter(lot => lot.itemGroupId === allocation.itemGroupId && lot.locationId === allocation.locationId)];
  }));
  const version = useRef({ choices, evidence, pages: list.data });
  version.current = { choices, evidence, pages: ready ? list.data : undefined };
  const mapping = lotMappingFor(allocations, choices, lots, evidence);
  const selectedLots = new Set(choices.flatMap(row => row.lotId ? [row.lotId] : []));
  const locked = disabled || busy || list.isFetching;
  const change = (next: DraftPortion[]) => { setChoices(next); setError(""); };
  const update = (key: string, patch: Partial<DraftPortion>) => change(choices.map(row => row.key === key ? { ...row, ...patch } : row));
  const preview = async () => {
    if (locked || checking.current || !mapping || !ready) return;
    const current = () => active.current && authorized() && version.current.choices === choices
      && version.current.evidence === evidence && version.current.pages === list.data;
    if (!current()) return;
    checking.current = true;
    setBusy(true);
    setError("");
    try {
      const data: LotRentPreviewInput = { quoteLine: line.quoteLine, lotMapping: mapping };
      const value = await context.requestOriginal<LotRentPreview>("/rental/v1/orders/" + encodeURIComponent(order.id)
        + "/original-rent-attribution/lot-preview", { method: "post", data });
      if (!current()) return;
      if (!matchesLotPreview(value, data, line)) throw new Error(t("经营批次已变化，请重新准备"));
      onPrepared({ preview: value, mapping, current });
    } catch (failure) {
      if (!current()) return;
      if (accessDenied(failure)) {
        setDenied(true);
        setEvidence("");
        setChoices(allocations.map(row => ({ key: row.id, allocationId: row.id })));
      }
      setError(failure instanceof Error ? t(failure.message) : t("批次归集预览失败，请核对原分配与批次"));
    } finally {
      checking.current = false;
      if (active.current) setBusy(false);
    }
  };
  if (!authorized()) return null;
  if (!allocations.length) return <Alert type="info" title={t("此报价行暂无可核对的已归还数量分配项")} />;
  return <RecordDetailStack>
    <UnsavedChangesGuard dirty={dirty} busy={busy} />
    <div className={styles.actions}>
      <Button loading={list.isRefetching} disabled={locked} onClick={async () => {
        const result = await list.refetch();
        if (active.current && authorized() && result.isSuccess) { setDenied(false); setError(""); }
      }}>{t("重新读取批次")}</Button>
      {list.hasNextPage && ready && <Button loading={list.isFetchingNextPage} disabled={locked}
        onClick={() => void list.fetchNextPage()}>{t("加载更多批次")}</Button>}
    </div>
    {error && <Alert type="warning" title={error} />}
    <QueryState loading={list.isPending} error={list.error} onRetry={() => list.refetch({ throwOnError: true })}>
      {ready && <>
        <p className={styles.note}>{t("按原分配项填写实际归还的批次份额，每项须分完。最多选择30个批次、400份。")}</p>
        {allocations.map(allocation => {
          const parts = choices.filter(row => row.allocationId === allocation.id);
          const assigned = parts.reduce((total, part) => total + (part.quantity ?? 0), 0);
          const item = allocation.metadata?.itemGroupName || allocation.itemGroupId;
          const place = allocation.locationId === order.fulfillmentLocationId ? order.fulfillmentLocationName || allocation.locationId : allocation.locationId;
          const options = lots.get(allocation.id) ?? [];
          const pickup = allocation.metadata?.pickupReceipt;
          return <section className={styles.rentAllocation} key={allocation.id}>
            <strong>{t("原分配项")} · {allocation.id}</strong>
            <p className={styles.note}>{item} · {place} · {t("已分配份额 / 已归还数量")} {assigned} / {allocation.quantity}</p>
            {pickup && <p className={styles.note}>{t("原领取批次号")} · {pickup.batchId} · {pickup.pickedUpAt}</p>}
            {allocation.metadata?.returnReceipt && <p className={styles.note}>{t("归还批次")} · {allocation.metadata.returnReceipt.batchId} · {allocation.metadata.returnReceipt.returnedAt}</p>}
            {assigned > allocation.quantity && <p role="alert">{t("已分配份额超过本项归还数量")}</p>}
            {parts.map((part, index) => {
              const lot = options.find(row => row.id === part.lotId && row.revision === part.revision);
              const label = allocation.id + " · " + (index + 1) + " · ";
              return <div key={part.key}>
                <div className={styles.rentPortion}>
                  <Select aria-label={label + t("选择经营批次")} placeholder={t("选择经营批次")} disabled={locked} allowClear
                    showSearch={{ optionFilterProp: "label" }} value={lot?.id}
                    options={options.map(row => ({ value: row.id, label: [row.label, row.id, t("修订") + " " + row.revision].join(" · "),
                      disabled: parts.some(other => other !== part && other.lotId === row.id) }))}
                    onChange={lotId => update(part.key, { lotId, revision: options.find(row => row.id === lotId)?.revision })} />
                  <InputNumber aria-label={label + t("份额数量")} placeholder={t("份额数量")} min={1} max={Math.min(lot?.quantity ?? allocation.quantity, allocation.quantity)}
                    changeOnBlur={false} precision={0} value={part.quantity ?? null} disabled={locked} onChange={quantity => update(part.key, { quantity: quantity ?? undefined })} />
                  {parts.length > 1 && <Button disabled={locked} onClick={() => change(choices.filter(row => row !== part))}>{t("移除份额")}</Button>}
                </div>
                {part.lotId && !lot && <p role="alert">{t("经营批次已变化，请重新准备")}</p>}
                {lot && part.quantity != null && part.quantity > lot.quantity && <p role="alert">{t("份额数量超过该批次登记数量")}</p>}
                {lot && <p className={styles.note}>{lot.label} · {lot.id} · {t("批次修订")} {lot.revision} · {lot.quantity} {lot.unit}
                  <br />{t("经营生效时间")} {lot.effectiveFrom} — {lot.effectiveTo ?? t("未结束")}</p>}
              </div>;
            })}
            {!options.length && <p role="status">{t(list.hasNextPage ? "已加载的批次暂无匹配项，请继续加载" : "当前范围缺少同型号、同地点、同币种的经营批次")}</p>}
            {allocation.quantity > parts.length && choices.length < 400 && <div><Button disabled={locked}
              onClick={() => change([...choices, { key: crypto.randomUUID(), allocationId: allocation.id }])}>{t("增加份额")}</Button></div>}
          </section>;
        })}
        {(selectedLots.size > 30 || choices.length > 400) && <Alert type="warning" title={t("一次最多选择30个批次、400份")} />}
        <label>{t("批次归集依据")}<Input.TextArea rows={2} value={evidence} maxLength={1000} disabled={locked}
          onChange={event => { setEvidence(event.target.value); setError(""); }} /></label>
        <div><Button type="primary" disabled={!mapping || locked} loading={busy} onClick={() => void preview()}>{t("预览批次归集")}</Button></div>
      </>}
    </QueryState>
  </RecordDetailStack>;
}
