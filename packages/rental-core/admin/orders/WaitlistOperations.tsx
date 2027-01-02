/** 预览只说明扫描当时的范围。发送前由服务端按原批次再核，断线只查原操作。 */
import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { useLocale } from "@rental-os/platform-admin/locale";
import { QueryState } from "@rental-os/platform-admin/core";
import { ActionButton, Alert, Button, ConfirmAction, DataTableText, DatePicker, Input, ListFilterBar, ListFilterItem, ListSection, RecordDetailStack,
  RecordFacts, Select, Table, useCompactList } from "@rental-os/platform-admin/ui";
import dayjs from "dayjs";
import { createRentalGovernanceApi } from "../governance/client";
import type { WaitlistClient } from "./WaitlistOrderSource";
import { rentalOrderSessionIdentity, rentalRecordRead, useRentalOrderContext } from "./page-context";
import { samePeriod, WaitlistInsightPanel } from "./WaitlistInsightPanel";
import { WaitlistConversions } from "./WaitlistConversions";
import { WAITLIST_OMISSION_REASONS, type WaitlistBatch, type WaitlistOpportunity, type WaitlistPeriod } from "@rental-os/rental-core";
import { useWaitlistOperation } from "./useWaitlistOperation";
import { waitlistNoticeStages, waitlistNoticeReason, waitlistReason } from "./waitlist-messages";

type Options = Array<{ value: string; label: string }>;
type Props = { scope: string; client: WaitlistClient; places: Options };
type BatchReceipt = Awaited<ReturnType<WaitlistClient["notify"]>>;
type BatchNotice = NonNullable<BatchReceipt["notices"]>[number];
type Notice = WaitlistOpportunity & Partial<Pick<BatchNotice, "intentId" | "notificationLogId" | "receiptQueryable">>;

export function WaitlistNotices({ rows, at, compact, open, queryReceipt, currentRevision }: {
  rows: Notice[]; at(value: string): string; compact: boolean; open?(id: string): void; queryReceipt?(row: Notice): Promise<void>;
  currentRevision?: number;
}) {
  const { t } = useLocale();
  const time = (value?: string) => value ? at(value) : "—";
  const expiry = (entry: Notice) => at(entry.expiresAt) + (Date.parse(entry.expiresAt) <= Date.now()
    && entry.reason !== "opportunity_expired" ? " · " + t("机会已过期") : "");
  const intent = (id?: string) => open && id && <>{compact && <div>{id}</div>}
    <Button type="link" onClick={() => open(id)}>{compact ? t("候补详情") : id}</Button></>;
  const receipt = (row: Notice) => queryReceipt && row.receiptQueryable === true && row.notificationLogId
    ? <ActionButton variant="secondary" label={t("查询回执")} onAction={() => queryReceipt(row)} /> : "—";
  const revision = (row: Notice) => <DataTableText primary={row.revision}
    secondary={currentRevision !== undefined && row.revision !== currentRevision
      ? t("该提醒对应其他修订，请核对当前候补条件。") : undefined} />;
  return <Table<Notice> rowKey="opportunityId" dataSource={rows} pagination={false} scroll={{ x: "max-content" }}
    compactRow={compact ? entry => <RecordFacts items={[
      ...(open ? [{ key: "intent", label: t("候补编号"), value: intent(entry.intentId), wide: true }] : []),
      { key: "opportunity", label: t("机会编号"), value: entry.opportunityId, wide: true },
      { key: "revision", label: t("修订"), value: revision(entry) }, { key: "stage", label: t("通知运输"), value: t(waitlistNoticeStages[entry.status]) },
      { key: "observed", label: t("观察时间"), value: at(entry.observedAt) }, { key: "expiry", label: t("有效期至"), value: expiry(entry) },
      { key: "accepted", label: t("受理时间"), value: time(entry.acceptedAt) }, { key: "delivered", label: t("送达时间"), value: time(entry.deliveredAt) },
      { key: "opened", label: t("打开时间"), value: time(entry.openedAt) },
      { key: "reason", label: t("该次提醒原因"), value: entry.reason ? t(waitlistNoticeReason(entry.reason)) : "—" },
      ...(queryReceipt ? [{ key: "log", label: t("原通知任务"), value: entry.notificationLogId, wide: true },
        { key: "receipt", label: t("操作"), value: receipt(entry), wide: true }] : [])
    ]} /> : undefined} columns={[
    ...(open ? [{ title: t("候补编号"), render: (_: unknown, row: Notice) => intent(row.intentId) }] : []),
    { title: t("机会编号"), dataIndex: "opportunityId" },
    { title: t("修订"), render: (_, entry) => revision(entry) },
    { title: t("通知运输"), render: (_, entry) => t(waitlistNoticeStages[entry.status]) },
    { title: t("观察时间"), render: (_, entry) => at(entry.observedAt) },
    { title: t("有效期至"), render: (_, entry) => expiry(entry) },
    { title: t("受理时间"), render: (_, entry) => time(entry.acceptedAt) },
    { title: t("送达时间"), render: (_, entry) => time(entry.deliveredAt) },
    { title: t("打开时间"), render: (_, entry) => time(entry.openedAt) },
    { title: t("该次提醒原因"), render: (_, entry) => entry.reason ? t(waitlistNoticeReason(entry.reason)) : "—" },
    ...(queryReceipt ? [
      { title: t("原通知任务"), render: (_: unknown, row: Notice) => row.notificationLogId ?? "—" },
      { title: t("操作"), render: (_: unknown, row: Notice) => receipt(row) }
    ] : [])
  ]} />;
}

export function WaitlistBatchPanel({ client, scope, places, open }: Props & { open(id: string): void }) {
  const { t, locale } = useLocale(), cache = useQueryClient();
  const { compact, toggle } = useCompactList();
  const { requestOriginal, getSession } = useRentalOrderContext();
  const [lookup, setLookup] = useState("");
  const [reading, setReading] = useState(false);
  const clock = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "medium" });
  const [location, setLocation] = useState<string>();
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState<BatchReceipt>();
  const lookingUp = useRef(false);
  const recordedBatch = (original: Awaited<ReturnType<WaitlistClient["original"]>>, key: string, expected?: string) => {
    if (original.state !== "committed" || original.operationId !== key || original.action !== "notify" || !original.batchId
      || expected && original.batchId !== expected) throw new Error(t("通知批次原收据待核，请按原操作号重查"));
    const { notices, opportunities, notQueued } = original;
    const invalid = () => new Error(t("通知批次原收据待核，请按原操作号重查"));
    // 旧收据可缺数量或名单。已提供的字段必须自洽，缺省继续沿原号核对。
    if (opportunities !== undefined && (!Number.isSafeInteger(opportunities) || opportunities < 0)
      || notices !== undefined && (!Array.isArray(notices) || opportunities !== undefined && notices.length !== opportunities
        || notices.some(row => !row || !Object.hasOwn(waitlistNoticeStages, row.status)
          || !Number.isFinite(Date.parse(row.observedAt)) || !Number.isFinite(Date.parse(row.expiresAt))))
      || notQueued !== undefined && (!Array.isArray(notQueued) || !notices || opportunities === undefined
        || notQueued.some(row => !row || !WAITLIST_OMISSION_REASONS.includes(row.reason)))) throw invalid();
    // 确认入队与当时剔除的机会必须互斥。后续状态变化不能把原机会改记到另一份名单。
    const items = [...(notices ?? []), ...(notQueued ?? [])];
    if (items.some(row => !row.opportunityId || !row.intentId || !Number.isSafeInteger(row.revision) || row.revision < 1)
      || new Set(items.map(row => row.opportunityId)).size !== items.length
      || new Set(items.map(row => row.intentId)).size !== items.length) throw invalid();
    return original;
  };
  // 新提交和失联恢复都在解除原键前核对原收据的实际入队数及名单。
  const state = useWaitlistOperation(scope, { ...client, original: async key => recordedBatch(await client.original(key), key) }, "notify");
  const { blocked, check } = state;
  // 主动预览可复用本人仍有效的原批次，期限沿原记录；已办理的预览不能从查询缓存恢复。
  const scan = useMutation({ retry: false, gcTime: 0, networkMode: "always",
    mutationFn: async (locationId: string) => {
      check();
      if (!locationId || locationId !== location || !places.some(place => place.value === locationId)) throw new Error(t("请选择地点"));
      const preview = await client.preview(locationId);
      check();
      if (preview.locationId !== locationId || !preview.batchKey) throw new Error(t("候补范围已变化"));
      return preview;
    } });
  const busy = state.busy || reading || scan.isPending;
  const batch = scan.isSuccess && scan.data.locationId === location && !receipt && !error && !state.pending && !reading ? scan.data : undefined;
  const eligible = batch?.entries.filter(row => row.eligible).length ?? 0;
  const previewReason = (reason?: string) => reason ? t(waitlistReason(reason, "通知资格原因待核，请重新预览。")) : "—";
  const snapshot = useRef(batch); snapshot.current = batch;
  const visibleReceipt = useRef(receipt); visibleReceipt.current = receipt;
  const clearBatch = () => {
    snapshot.current = undefined; visibleReceipt.current = undefined;
    scan.reset(); setReceipt(undefined); setError("");
  };
  const readBatch = async (key: string, expected?: string) => {
    check();
    const original = await client.original(key);
    check();
    return recordedBatch(original, key, expected);
  };
  const lookupBatch = async (notice?: Notice) => {
    const key = lookup.trim();
    if (busy || lookingUp.current || state.pending) throw new Error(t("请核对通知原操作号"));
    check();
    if (!/^[A-Za-z0-9_-]{1,128}$/u.test(key)) {
      const error = t("请核对通知原操作号");
      setError(error);
      throw new Error(error);
    }
    if (notice && (!receipt || visibleReceipt.current !== receipt || !receipt.notices?.some(row => row === notice)))
      throw new Error(t("候补范围已变化"));
    const expected = receipt?.operationId === key ? receipt.batchId : undefined;
    lookingUp.current = true;
    clearBatch(); setReading(true);
    try {
      const original = await readBatch(key, expected);
      if (!notice) return setReceipt(original);
      // 回执查询只沿本次重新授权的原任务。最终送达和打开时间仍按原批次投影展示。
      const row = original.notices?.find(entry => entry.opportunityId === notice.opportunityId);
      if (!expected || !row || row.intentId !== notice.intentId || row.revision !== notice.revision
        || !row.notificationLogId || row.notificationLogId !== notice.notificationLogId
        || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,190}$/u.test(row.notificationLogId)) throw new Error(t("候补范围已变化"));
      if (row.receiptQueryable !== true) return setReceipt(original);
      const governance = createRentalGovernanceApi((path, options) => requestOriginal(path, { ...options, retryAuthentication: false }));
      const log = await governance.queryNotificationDelivery(row.notificationLogId);
      check();
      if (log.id !== row.notificationLogId || log.tenantId !== getSession().tenant?.tenantId || log.channel !== "sms"
        || log.eventCode !== "waitlist.available" || log.businessObjectType !== "waitlist" || log.businessObjectId !== row.opportunityId)
        throw new Error(t("候补范围已变化"));
      setReceipt(await readBatch(key, expected));
      void cache.invalidateQueries({ queryKey: ["rental-core", "waitlist", scope, "statistics"] });
    } catch (failure) {
      check();
      setError(t(notice ? "回执结果待核，请先按原操作号重查批次" : "未能核对原批次，请按原操作号重查"));
      throw failure;
    } finally { lookingUp.current = false; setReading(false); }
  };
  const perform = async (preview?: WaitlistBatch) => {
    setError("");
    try {
      const operationId = preview ? crypto.randomUUID() : "";
      const result = await state.run(preview ? {
        reference: { operationId, locationId: preview.locationId },
        check: () => { if (snapshot.current !== preview) throw new Error(t("请重新预览通知范围")); },
        send: async () => {
          clearBatch();
          const original = await client.notify({ locationId: preview.locationId, batchKey: preview.batchKey, confirmed: true, operationId });
          check();
          const result = recordedBatch(original, operationId);
          const eligible = preview.entries.filter(entry => entry.eligible);
          const resolved = [...(result.notices ?? []), ...(result.notQueued ?? [])];
          if (result.notQueued !== undefined && resolved.length !== eligible.length
            || resolved.some(row => !eligible.some(entry => entry.intentId === row.intentId && entry.revision === row.revision)))
            throw new Error(t("通知批次原收据待核，请按原操作号重查"));
          return result;
        }
      } : undefined);
      check(false);
      setReceipt(result);
      setLookup(result.operationId);
      void cache.invalidateQueries({ queryKey: ["rental-core", "waitlist", scope, "list"] });
    } catch (failure) {
      check(false);
      setError(failure instanceof Error ? t(failure.message) : t("通知结果待核，请查询原操作"));
      throw failure;
    }
  };
  return <RecordDetailStack>
    {blocked && <Alert type="warning" title={t("无法保留通知原操作")} />}
    {state.pending && <Alert type="warning" title={t("通知结果待核，请查询原操作")} description={state.pending.operationId}
      action={<ActionButton label={t("核对原操作")} disabled={blocked} pending={busy} onAction={() => perform()} />} />}
    {error && <Alert type="error" title={error} />}
    <ListFilterBar>
      <ListFilterItem label={t("通知原操作号")} width="search"><Input value={lookup} disabled={busy || !!state.pending}
        maxLength={128} onChange={event => { clearBatch(); setLookup(event.target.value); }} /></ListFilterItem>
      <ListFilterItem kind="action"><ActionButton variant="secondary" label={t("核对批次回执")} pending={reading}
        disabled={!lookup.trim() || busy || !!state.pending} onAction={() => lookupBatch()} /></ListFilterItem>
    </ListFilterBar>
    {receipt && <>
      <Alert type={receipt.notices && receipt.opportunities !== undefined ? "info" : "warning"}
        title={receipt.opportunities === undefined ? t("原收据入队数量待核") : t("原收据确认入队 {count} 条", { count: receipt.opportunities })}
        description={t(receipt.notices && receipt.opportunities !== undefined
          ? "入队名单与数量取原收据，逐项运输状态见下方。其他候补的当前资格请进入原记录核对。"
          : "原收据未提供完整入队数量或名单，请按原操作号重新核对。")} />
      <RecordFacts items={[
        { key: "operation", label: t("通知原操作号"), value: receipt.operationId, wide: true },
        { key: "batch", label: t("原批次编号"), value: receipt.batchId, wide: true },
        { key: "omitted", label: t("确认时未入队"), value: receipt.notQueued?.length ?? t("原收据未记录") }
      ]} />
      {receipt.notices && <ListSection title={t("原批次入队名单") + " · " + clock.resolvedOptions().timeZone} extra={toggle}>
        <WaitlistNotices compact={compact} rows={receipt.notices} at={value => clock.format(new Date(value))}
          open={id => { check(); open(id); }} queryReceipt={lookupBatch} />
      </ListSection>}
      {!!receipt.notQueued?.length && <ListSection title={t("确认时未入队")}>
        <p>{t("这些候补在预览时符合条件，确认时未生成通知任务。原因以本批确认时为准。")}</p>
        <Table dataSource={receipt.notQueued} rowKey="opportunityId" pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
          compactRow={compact ? row => <RecordFacts items={[
            { key: "intent", label: t("候补编号"), value: row.intentId, wide: true },
            { key: "opportunity", label: t("机会编号"), value: row.opportunityId, wide: true },
            { key: "revision", label: t("修订"), value: row.revision },
            { key: "reason", label: t("未入队原因"), value: t(waitlistReason(row.reason)), wide: true },
            { key: "open", label: t("操作"), value: <Button onClick={() => { check(); open(row.intentId); }}>{t("候补详情")}</Button> }
          ]} /> : undefined} columns={[
            { title: t("候补编号"), render: (_, row) => <Button type="link" onClick={() => { check(); open(row.intentId); }}>{row.intentId}</Button> },
            { title: t("修订"), dataIndex: "revision" }, { title: t("机会编号"), dataIndex: "opportunityId" },
            { title: t("未入队原因"), render: (_, row) => t(waitlistReason(row.reason)) }
          ]} />
      </ListSection>}
    </>}
    <ListFilterBar>
      <ListFilterItem><Select aria-label={t("地点")} placeholder={t("请选择地点")} options={places} value={location} disabled={busy}
        onChange={value => { clearBatch(); setLookup(""); setLocation(value); }} /></ListFilterItem>
      <ListFilterItem kind="action"><ActionButton variant="secondary" label={t("预览通知范围")} pending={scan.isPending} disabled={!location || busy || !!state.pending}
        onAction={async () => {
          if (busy || !location || state.pending) throw new Error(t("请重新预览通知范围"));
          clearBatch();
          await scan.mutateAsync(location);
        }} /></ListFilterItem>
    </ListFilterBar>
    {scan.isError && <Alert type="error" title={t(scan.error.message)} />}
    {batch && <>
      <Alert type={eligible ? "info" : "warning"}
        title={t("本次预览共 {total} 条，可通知 {eligible} 条，跳过 {skipped} 条。", { total: batch.entries.length, eligible, skipped: batch.entries.length - eligible })}
        description={t(eligible ? "本批尚未入队。确认时会重新核对通知资格，送达结果沿通知履历核对。"
          : "本批尚未入队。可按扫描间隔重新预览，逐项原因见下方。")} />
      <p>{t("重新预览可沿用仍有效的原批次，机会期限沿原记录。")}</p>
      <RecordFacts items={[
        { key: "limit", label: t("批次上限"), value: batch.limit },
        { key: "display", label: t("展示分钟数"), value: batch.displayMinutes },
        { key: "interval", label: t("扫描间隔分钟数"), value: batch.intervalMinutes },
        { key: "hours", label: t("同一需求提醒间隔（小时）"), value: batch.intervalHours },
        { key: "days", label: t("新需求保留天数"), value: batch.retentionDays ?? t("按原截止规则") }
      ]} />
      <Table dataSource={batch.entries} rowKey="intentId" scroll={{ x: "max-content" }} pagination={{ pageSize: 10 }} toolbarAction={toggle}
        compactRow={compact ? row => <RecordFacts items={[
          { key: "intent", label: t("候补编号"), value: row.intentId, wide: true },
          { key: "revision", label: t("修订"), value: row.revision },
          { key: "eligible", label: t("通知资格"), value: t(row.eligible ? "可通知" : "已跳过") },
          { key: "reason", label: t("原因"), value: previewReason(row.reason), wide: true },
          { key: "open", label: t("操作"), value: <Button onClick={() => { check(); open(row.intentId); }}>{t("候补详情")}</Button> }
        ]} /> : undefined} columns={[
        { title: t("候补编号"), render: (_, row) => <Button type="link" onClick={() => { check(); open(row.intentId); }}>{row.intentId}</Button> },
        { title: t("修订"), dataIndex: "revision" },
        { title: t("通知资格"), render: (_, row) => t(row.eligible ? "可通知" : "已跳过") },
        { title: t("原因"), render: (_, row) => previewReason(row.reason) }
      ]} />
      <ConfirmAction label={t("确认本批通知")} prompt={t("仅提醒本批仍符合条件的客户，继续吗？")}
        disabled={busy || blocked || !!state.pending || !eligible} onConfirm={() => perform(batch)} />
    </>}
  </RecordDetailStack>;
}

export function WaitlistStatisticsPanel({ client, scope, places, items, open }: Props & { items: Options; open(id: string): void }) {
  const { t, locale } = useLocale();
  const { getSession, runtime } = useRentalOrderContext();
  const { compact, toggle } = useCompactList();
  const allowed = () => {
    const current = getSession();
    return current.sessionVerified && current.authenticated && rentalOrderSessionIdentity(current, runtime.currentSessionEpoch()) === scope
      && current.hasPermission("rental-core:waitlist:view") && current.hasPermission("rental-core:waitlist:analyze")
      && current.hasPermission("rental-os:member:view") && current.hasPermission("rental-os:order:view");
  };
  const [params, setParams] = useSearchParams();
  const [initial] = useState(() => {
    const now = dayjs();
    return { from: now.subtract(30, "day").toISOString(), before: now.toISOString(), asOf: now.toISOString() };
  });
  // 清单筛选按租期，统计按登记期。钻取时分别保留，并固定本次观察截止。
  const period: WaitlistPeriod = {
    from: params.get("registeredFrom") ?? initial.from, before: params.get("registeredBefore") ?? initial.before,
    asOf: params.get("asOf") ?? initial.asOf, locationId: params.get("statLocation") ?? undefined,
    itemGroupId: params.get("statProduct") ?? undefined
  };
  const setPeriod = (value: WaitlistPeriod, insight = false, tradeIntent?: string) => {
    const next = new URLSearchParams(params);
    if (!samePeriod(value, period)) {
      next.delete("conversionPage");
      next.delete("conversionIntent");
    }
    next.set("registeredFrom", value.from);
    next.set("registeredBefore", value.before);
    next.set("asOf", value.asOf);
    for (const [key, id] of Object.entries({ statLocation: value.locationId, statProduct: value.itemGroupId,
      insight: insight ? "1" : undefined, tradeIntent })) {
      if (id) next.set(key, id);
      else next.delete(key);
    }
    setParams(next, { replace: true });
  };
  const valid = Date.parse(period.from) < Date.parse(period.before) && Date.parse(period.from) <= Date.parse(period.asOf)
    && Date.parse(period.asOf) <= Date.now() && Date.parse(period.before) - Date.parse(period.from) <= 366 * 86400000;
  const query = useQuery({ ...rentalRecordRead, queryKey: ["rental-core", "waitlist", scope, "statistics", period], enabled: valid && allowed(),
    queryFn: async ({ signal }) => {
      if (!allowed()) throw new Error(t("候补读取受限"));
      const result = await client.statistics(period);
      if (signal.aborted || !allowed() || !samePeriod(result.period, period)) throw new Error(t("候补范围已变化"));
      return result;
    } });
  if (!allowed()) return null;
  const data = valid && query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle" ? query.data : undefined;
  return <RecordDetailStack>
    <ListFilterBar>
      <ListFilterItem label={t("登记区间")} width="dateRange"><DatePicker.RangePicker showTime allowClear={false}
        value={dayjs(period.from).isValid() && dayjs(period.before).isValid() ? [dayjs(period.from), dayjs(period.before)] : null} onChange={range => {
          if (range?.[0] && range[1]) setPeriod({ ...period, from: range[0].toISOString(), before: range[1].toISOString() });
        }} /></ListFilterItem>
      <ListFilterItem width="date" label={t("截至时点")}><DatePicker showTime allowClear={false} aria-label={t("截至时点")} value={dayjs(period.asOf).isValid() ? dayjs(period.asOf) : null}
        onChange={date => { if (date) setPeriod({ ...period, asOf: date.toISOString() }); }} /></ListFilterItem>
      <ListFilterItem><Select aria-label={t("地点")} allowClear placeholder={t("全部地点")} value={period.locationId} options={places} onChange={locationId => setPeriod({ ...period, locationId })} /></ListFilterItem>
      <ListFilterItem><Select aria-label={t("商品")} allowClear placeholder={t("全部商品")} value={period.itemGroupId} options={items} onChange={itemGroupId => setPeriod({ ...period, itemGroupId })} /></ListFilterItem>
      <ListFilterItem kind="action"><Button onClick={() => setPeriod({ ...period, asOf: new Date().toISOString() })}>{t("截至现在")}</Button></ListFilterItem>
    </ListFilterBar>
    <p>{t("登记区间")} · {Intl.DateTimeFormat().resolvedOptions().timeZone} · {t("含起不含止")}</p>
    {valid && <WaitlistConversions key={JSON.stringify(period)} client={client} scope={scope} period={period} openIntent={open}
      product={id => items.find(row => row.value === id)?.label ?? id} place={id => places.find(row => row.value === id)?.label ?? id} />}
    {valid && <WaitlistInsightPanel key={JSON.stringify([scope,period])} client={client} scope={scope} period={period} items={items} places={places}
      monthToDate={from => setPeriod({ ...period, from, before: period.asOf }, true)}
      open={params.get("insight") === "1"} tradeIntent={params.get("tradeIntent")}
      setOpen={(value, id) => setPeriod(period, value, id)} openIntent={open} />}
    {!valid ? <Alert type="warning" title={t("请核对登记区间与截至时点")} /> :
      <QueryState loading={query.isPending || query.isFetching} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
        {data && <RecordDetailStack>
          <RecordFacts items={[
            { key: "registered", label: t("有效登记"), value: data.registered }, { key: "converted", label: t("已转单"), value: data.converted },
            { key: "rate", label: t("候补转单率"), value: data.conversionRate == null ? t("不适用") : data.conversionRate.toLocaleString(locale, { style: "percent", maximumFractionDigits: 2 }) },
            { key: "active", label: t("等待中"), value: data.active }, { key: "paused", label: t("已暂停"), value: data.paused },
            { key: "expired", label: t("已过期"), value: data.expired }, { key: "cancelled", label: t("已取消"), value: data.cancelled },
            { key: "opportunities", label: t("通知机会"), value: data.opportunities }, { key: "accepted", label: t("渠道已受理"), value: data.accepted },
            { key: "delivered", label: t("已送达"), value: data.delivered }, { key: "opened", label: t("已打开"), value: data.opened },
            { key: "quotes", label: t("报价"), value: data.quotes }, { key: "orders", label: t("成交订单"), value: data.orders },
            { key: "cancelledOrders", label: t("成交后撤单"), value: data.cancelledOrders },
            { key: "instantSearches", label: t("当次找货查询"), value: data.instantSearches },
            { key: "instantQuotes", label: t("当次找货报价"), value: data.instantQuotes }, { key: "instantOrders", label: t("当次找货成交"), value: data.instantOrders },
            { key: "instantCancelled", label: t("当次找货撤单"), value: data.instantCancelledOrders ?? t("未提供") }
          ]} />
          <p>{t("转单率按已转单意向数除以有效登记意向数计算。撤单另列，实际收款请查经营核对。")}</p>
          <ListSection title={t("截至时点仍在等待的最近缺件")} extra={toggle}>
            <Table rowKey="itemGroupId" dataSource={data.shortages} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
              compactRow={compact ? row => <RecordFacts items={[
                { key: "goods", label: t("商品"), value: items.find(item => item.value === row.itemGroupId)?.label ?? row.itemGroupId, wide: true },
                { key: "intents", label: t("缺件意向数"), value: row.intents },
                { key: "missing", label: t("缺件数量"), value: row.missingQuantity ?? t("待核实") }
              ]} /> : undefined}
              locale={{ emptyText: t("等待中的意向暂无最近缺件记录。已恢复或已结束等待的历史缺件另计。") }} columns={[
                { title: t("商品"), render: (_, row) => items.find(item => item.value === row.itemGroupId)?.label ?? row.itemGroupId },
                { title: t("缺件意向数"), dataIndex: "intents" }, { title: t("缺件数量"), render: (_, row) => row.missingQuantity ?? t("待核实") }
              ]} />
          </ListSection>
        </RecordDetailStack>}
      </QueryState>}
  </RecordDetailStack>;
}
