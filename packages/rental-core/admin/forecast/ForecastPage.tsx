/** 经营分析先核获权原来源。请求固定范围和截止，旧回包、失权及浏览器返回不恢复旧事实。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Col, Row } from "antd";
import dayjs, { type Dayjs } from "dayjs";
import { CorePage } from "@rental-os/platform-admin/core";
import { ActionButton, Alert, Checkbox, DatePicker, Form, Input, RecordDetailStack, Select } from "@rental-os/platform-admin/ui";
import { FORECAST_SOURCE_LIMITS, FORECAST_SOURCE_VERSION, FORECAST_VIEW, assetProfileId,
  assetPeriodTarget,
  type ForecastSourceInput, type ForecastSourceQuery } from "@rental-os/rental-core";
import { createRentalForecastClient } from "@rental-os/rental-core/clients/forecast";
import { isValidTimeZone } from "@rental-os/rental-core/business-day";
import { rentalOrderSessionIdentity, rentalRecordRead, useRentalOrderContext, type RentalOrderPageContext } from "../orders/page-context";
import { sourceNames, sourceStates, forecastFailure, useForecastText } from "./messages";
import { ForecastSources } from "./ForecastSources";
import { ForecastRuns } from "./ForecastRuns";

type Fields = { from?: Dayjs; before?: Dayjs; asOf?: Dayjs; locationId?: string; itemGroupIds?: string[];
  waitlist?: boolean; costs?: boolean; capacity?: boolean; startAt?: Dayjs; endAt?: Dayjs };
const owns = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);
const finiteAt = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
function fieldsFor(params: URLSearchParams): Fields {
  const date = (key: string) => params.get(key) && dayjs(params.get(key)).isValid() ? dayjs(params.get(key)) : undefined;
  const empty = !params.toString();
  return { from: empty ? dayjs().startOf("day").subtract(30, "day") : date("from"),
    before: empty ? dayjs().startOf("day") : date("before"), asOf: date("asOf"), locationId: params.get("locationId") ?? undefined,
    itemGroupIds: params.getAll("model"), waitlist: params.get("waitlist") === "1", costs: params.get("costs") === "1",
    capacity: params.get("capacity") === "1", startAt: date("startAt"), endAt: date("endAt") };
}
function validInput(input: ForecastSourceInput, query: ForecastSourceQuery, context: RentalOrderPageContext) {
  return input?.version === FORECAST_SOURCE_VERSION && input.tenantId === context.getSession().tenant?.tenantId
    && input.workspaceId === context.getSession().currentWorkspaceId && input.locationId === query.locationId
    && input.from === query.from && input.before === query.before && (!query.asOf || input.asOf === query.asOf)
    && finiteAt(input.asOf) && finiteAt(input.capturedAt) && input.before <= input.asOf && input.asOf <= input.capturedAt
    && typeof input.inputSha256 === "string" && /^[a-f0-9]{64}$/u.test(input.inputSha256) && isValidTimeZone(input.timeZone)
    && Array.isArray(input.itemGroupIds) && input.itemGroupIds.length === query.itemGroupIds.length
    && new Set(input.itemGroupIds).size === input.itemGroupIds.length && input.itemGroupIds.every(id => query.itemGroupIds.includes(id))
    && Array.isArray(input.coverage) && input.coverage.length === Object.keys(sourceNames).length
    && new Set(input.coverage.map(row => row.source)).size === input.coverage.length
    && input.coverage.every(row => owns(sourceNames, row.source) && owns(sourceStates, row.state)
      && (row.rows === null || Number.isSafeInteger(row.rows) && row.rows >= 0) && row.knownThrough === input.asOf && Array.isArray(row.gaps))
    && Array.isArray(input.orders) && input.orders.length <= FORECAST_SOURCE_LIMITS.orders
    && new Set(input.orders.map(row => row.orderId)).size === input.orders.length
    && input.orders.every(row => assetProfileId.safeParse(row.orderId).success && finiteAt(row.createdAt) && Array.isArray(row.gaps)
      && Array.isArray(row.lines) && new Set(row.lines.map(line => line.quoteLine)).size === row.lines.length
      && row.lines.every(line => Number.isSafeInteger(line.quoteLine) && line.quoteLine >= 0 && Number.isFinite(line.quantity) && line.quantity > 0))
    && Array.isArray(input.waitlist) && input.waitlist.length <= FORECAST_SOURCE_LIMITS.intents
    && (!input.waitlist.length || query.include?.includes("waitlist"))
    && new Set(input.waitlist.map(row => row.intentId)).size === input.waitlist.length
    && input.waitlist.every(row => assetProfileId.safeParse(row.intentId).success && Number.isSafeInteger(row.revision) && row.revision > 0
      && row.locationId === query.locationId && Array.isArray(row.gaps) && Array.isArray(row.originalMissing))
    && Array.isArray(input.costs) && (!input.costs.length || query.include?.includes("costs"))
    && new Set(input.costs.map(row => row.result?.itemGroupId)).size === input.costs.length
    && input.costs.every(row => typeof row.sourceVersion === "string" && !!row.sourceVersion && row.result?.locationId === query.locationId
      && query.itemGroupIds.includes(row.result.itemGroupId) && Array.isArray(row.result.gaps) && Array.isArray(row.result.assets)
      && row.result.assets.every(item => assetPeriodTarget.safeParse(item.target).success && Array.isArray(item.gaps)))
    && (input.capacity === null || !!query.capacity && input.capacity.locationId === query.locationId
      && input.capacity.startAt === query.capacity.startAt && input.capacity.endAt === query.capacity.endAt
      && input.capacity.observedAt === input.asOf && input.capacity.source === "rental.readAvailabilityInTransaction"
      && input.capacity.lines.length === query.itemGroupIds.length && new Set(input.capacity.lines.map(row => row.itemGroupId)).size === query.itemGroupIds.length
      && input.capacity.lines.every(row => query.itemGroupIds.includes(row.itemGroupId) && Number.isFinite(row.availableQuantity) && row.availableQuantity >= 0))
    && input.interpretation?.missingIsZero === false;
}

export function ForecastPage() {
  const context = useRentalOrderContext();
  const scope = rentalOrderSessionIdentity(context.session, context.runtime.currentSessionEpoch());
  return <SourcesPage key={scope} context={context} scope={scope} />;
}

function SourcesPage({ context, scope }: { context: RentalOrderPageContext; scope: string }) {
  const { t } = useForecastText(), [params, setParams] = useSearchParams(), [form] = Form.useForm<Fields>();
  const [input, setInput] = useState<ForecastSourceInput>(), [problem, setProblem] = useState("");
  const [applied, setApplied] = useState<ForecastSourceQuery>(), [readVersion, bumpReadVersion] = useState(0);
  const [busy, setBusy] = useState(false), mounted = useRef(false), running = useRef<object | undefined>(undefined), generation = useRef(0);
  const currentInput = useRef(input), ownParams = useRef(params.toString());
  currentInput.current = input;
  const { api, session, getSession, runtime } = context;
  const current = () => {
    const now = getSession();
    return mounted.current && document.visibilityState !== "hidden" && now.sessionVerified && now.authenticated && !now.user?.isSaasAdmin
      && rentalOrderSessionIdentity(now, runtime.currentSessionEpoch()) === scope
      && [FORECAST_VIEW, "rental-os:report:view", "rental-os:order:view"].every(code => now.hasPermission(code));
  };
  const check = () => { if (!current()) throw new DOMException(t("分析来源权限或范围已变化，请重新进入。"), "AbortError"); };
  const clear = (notice = "") => {
    generation.current++; currentInput.current = undefined; setInput(undefined); setApplied(undefined); setProblem(notice);
    running.current = undefined; setBusy(false);
    bumpReadVersion(n => n + 1);
  };
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; generation.current++; }; }, []);
  useEffect(() => {
    const leave = () => clear(t("页面返回后请重新读取来源。"));
    const hidden = () => { if (document.visibilityState === "hidden") leave(); };
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pagehide", leave);
    return () => { document.removeEventListener("visibilitychange", hidden); window.removeEventListener("pagehide", leave); };
  }, []);
  useEffect(() => {
    if (params.toString() === ownParams.current) return;
    ownParams.current = params.toString(); clear(); form.resetFields(); form.setFieldsValue(fieldsFor(params));
  }, [params]);
  const canLocations = session.hasPermission("rental-os:station:view");
  const canModels = session.hasPermission("rental-os:catalog:view") || session.hasPermission("rental-os:catalog:manage");
  const sites = useQuery({ ...rentalRecordRead, queryKey: ["rental-core", "forecast-sites", scope], enabled: canLocations,
    refetchOnWindowFocus: false, refetchOnReconnect: false, meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      check(); const value = await api.locations({ signal }); check(); return value;
    } });
  const models = useQuery({ ...rentalRecordRead, queryKey: ["rental-core", "forecast-models", scope], enabled: canModels,
    refetchOnWindowFocus: false, refetchOnReconnect: false, meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      check(); const value = await api.itemGroups({ signal }); check(); return value;
    } });
  const activeCapacity = Form.useWatch("capacity", form);
  const selectedLocation = Form.useWatch("locationId", form) ?? "";
  const client = createRentalForecastClient({ request: (path, request) => context.requestOriginal(path,
    { method: request.method === "POST" ? "post" : "get", data: request.data, retryAuthentication: false,
      headers: request.idempotencyKey ? { "Idempotency-Key": request.idempotencyKey } : undefined }) });
  const load = async () => {
    check();
    if (running.current) return;
    clear();
    const request = {};
    running.current = request; setBusy(true);
    const version = generation.current;
    const ready = () => { check(); if (version !== generation.current) throw new DOMException("Aborted", "AbortError"); };
    try {
      const values = await form.validateFields(); ready();
      const from = values.from?.isValid() ? values.from.toISOString() : "", before = values.before?.isValid() ? values.before.toISOString() : "";
      const locationId = values.locationId?.trim() ?? "", itemGroupIds = values.itemGroupIds ?? [];
      const asOf = values.asOf?.isValid() ? values.asOf.toISOString() : undefined;
      if (!from || !before || !(from < before) || Date.parse(before) - Date.parse(from) > FORECAST_SOURCE_LIMITS.days * 86400000
        || !assetProfileId.safeParse(locationId).success || !itemGroupIds.length || itemGroupIds.length > FORECAST_SOURCE_LIMITS.itemGroups
        || new Set(itemGroupIds).size !== itemGroupIds.length || itemGroupIds.some(id => !assetProfileId.safeParse(id).success)
        || asOf && before > asOf) throw new Error(t("请核对来源期间、地点、型号和观察截止。"));
      const query: ForecastSourceQuery = { from, before, locationId, itemGroupIds, ...(asOf ? { asOf } : {}),
        include: [...(values.waitlist ? ["waitlist" as const] : []), ...(values.costs ? ["costs" as const] : [])] };
      if (values.capacity) {
        if (!values.startAt?.isValid() || !values.endAt?.isValid() || !values.startAt.isBefore(values.endAt)
          || values.endAt.valueOf() - values.startAt.valueOf() > FORECAST_SOURCE_LIMITS.days * 86400000)
          throw new Error(t("请核对来源期间、地点、型号和观察截止。"));
        query.capacity = { startAt: values.startAt.toISOString(), endAt: values.endAt.toISOString() };
      }
      const next = await client.sources(query); ready();
      if (!validInput(next, query, context)) throw new Error(t("来源读取失败，请核对范围、权限和读取上限后重试。"));
      const search = new URLSearchParams({ from, before, locationId });
      for (const id of itemGroupIds) search.append("model", id);
      if (asOf) search.set("asOf", asOf);
      if (values.waitlist) search.set("waitlist", "1");
      if (values.costs) search.set("costs", "1");
      if (query.capacity) { search.set("capacity", "1"); search.set("startAt", query.capacity.startAt); search.set("endAt", query.capacity.endAt); }
      ownParams.current = search.toString(); setParams(search, { replace: true });
      currentInput.current = next; setInput(next); setApplied(query);
    } catch (error) {
      if (mounted.current && version === generation.current && current()) {
        const message = error && typeof error === "object" && "response" in error
          ? (error.response as { data?: { message?: unknown } } | undefined)?.data?.message : undefined;
        const local = error instanceof Error && [t("请核对来源期间、地点、型号和观察截止。")].includes(error.message) ? error.message : undefined;
        setProblem(local ?? t(forecastFailure(message)));
      }
      throw error;
    } finally {
      if (running.current === request) { running.current = undefined; if (mounted.current) setBusy(false); }
    }
  };
  const authorized = session.sessionVerified && session.authenticated && !session.user?.isSaasAdmin
    && [FORECAST_VIEW, "rental-os:report:view", "rental-os:order:view"].every(code => session.hasPermission(code));
  const locations = session.user?.locationScope;
  const allowedLocations = locations?.mode === "selected" ? locations.locationIds : undefined;
  const locationOptions = sites.isSuccess && !sites.isPlaceholderData && !sites.isFetching ? sites.data
    .filter(row => !allowedLocations || allowedLocations.includes(row.id)).map(row => ({ value: row.id, label: row.name + " · " + row.id })) : [];
  const modelOptions = models.isSuccess && !models.isPlaceholderData && !models.isFetching ? models.data
    .map(row => ({ value: row.id, label: row.name + " · " + row.code + " · " + row.id })) : [];
  return <CorePage title={t("经营预测与建议")}><RecordDetailStack>
    {!authorized ? <Alert type="warning" title={t("分析来源权限或范围已变化，请重新进入。")} /> : <>
      <Alert type="info" title={t("以下为原来源与质量核对；预测运行、对照和建议沿正式运行结果提供。")} />
      <p>{t("输入时间按设备时区 {timeZone}；读取结果按经营时区展示。", { timeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone })}</p>
      <Form form={form} layout="vertical" initialValues={fieldsFor(params)} disabled={busy} onValuesChange={() => clear()}
        onSubmitCapture={event => { event.preventDefault(); event.stopPropagation(); if (!running.current) void load().catch(() => undefined); }}>
        <Row gutter={[16, 0]}>
        <Col xs={24} md={12} xl={8}><Form.Item name="from" label={t("来源登记开始")} rules={[{ required: true }]}>
          <DatePicker showTime needConfirm format="YYYY-MM-DD HH:mm:ss" /></Form.Item></Col>
        <Col xs={24} md={12} xl={8}><Form.Item name="before" label={t("来源登记结束（不含）")} rules={[{ required: true }]}>
          <DatePicker showTime needConfirm format="YYYY-MM-DD HH:mm:ss" /></Form.Item></Col>
        <Col xs={24} md={12} xl={8}><Form.Item name="asOf" label={t("观察截止")}>
          <DatePicker showTime needConfirm format="YYYY-MM-DD HH:mm:ss" /></Form.Item></Col>
        <Col xs={24} md={12} xl={8}><Form.Item name="locationId" label={t("地点")} rules={[{ required: true }]}>
          {locationOptions.length ? <Select options={locationOptions} showSearch optionFilterProp="label" />
            : <Input maxLength={191} placeholder={t("请输入已获权的地点编号")} />}
        </Form.Item></Col>
        <Col xs={24} xl={16}><Form.Item name="itemGroupIds" label={t("型号")} rules={[{ required: true }]}><Select mode="tags" tokenSeparators={[","]}
          maxCount={FORECAST_SOURCE_LIMITS.itemGroups} placeholder={t("选择或输入型号编号")} options={modelOptions} optionFilterProp="label" /></Form.Item></Col>
        <Col xs={24} md={8}><Form.Item name="waitlist" valuePropName="checked"><Checkbox>{t("包含原候补")}</Checkbox></Form.Item></Col>
        <Col xs={24} md={8}><Form.Item name="costs" valuePropName="checked"><Checkbox>{t("包含原成本收益")}</Checkbox></Form.Item></Col>
        <Col xs={24} md={8}><Form.Item name="capacity" valuePropName="checked"><Checkbox>{t("观察未来容量")}</Checkbox></Form.Item></Col>
        {activeCapacity && <>
          <Col xs={24} md={12}><Form.Item name="startAt" label={t("目标租期开始")} rules={[{ required: true }]}>
            <DatePicker showTime needConfirm format="YYYY-MM-DD HH:mm:ss" /></Form.Item></Col>
          <Col xs={24} md={12}><Form.Item name="endAt" label={t("目标租期结束")} rules={[{ required: true }]}>
            <DatePicker showTime needConfirm format="YYYY-MM-DD HH:mm:ss" /></Form.Item></Col>
        </>}
        <Col span={24}><ActionButton type="button" label={t("读取固定截止来源")} pending={busy} onAction={load} /></Col>
        </Row>
      </Form>
      {problem && <Alert type="warning" title={problem} />}
      {input && <ForecastSources input={input} assertCurrent={() => {
        check();
        if (currentInput.current !== input) throw new DOMException("Aborted", "AbortError");
      }} openOrder={id => {
        check();
        if (currentInput.current !== input || !(input.orders.some(row => row.orderId === id)
          || input.waitlist.some(row => row.conversion?.state === "observed" && row.conversion.orderId === id)))
          throw new Error(t("分析来源权限或范围已变化，请重新进入。"));
        context.navigation.openOrder(id);
      }} />}
      <ForecastRuns key={JSON.stringify([scope, selectedLocation, readVersion])} context={context} scope={scope}
        locationId={selectedLocation.trim()} query={applied} initialRunId={params.get("runId") ?? undefined}
        initialAdviceId={params.get("adviceId") ?? undefined} onShowAdvice={adviceId => {
          if (params.get("adviceId") === adviceId) return;
          const next = new URLSearchParams(params); next.set("adviceId", adviceId);
          ownParams.current = next.toString(); setParams(next, { replace: true });
        }}
        onShowRun={runId => {
          currentInput.current = undefined; setInput(undefined); setApplied(undefined);
          const next = new URLSearchParams(params); next.set("runId", runId);
          ownParams.current = next.toString(); setParams(next, { replace: true });
        }}
        openOrder={id => { check(); context.navigation.openOrder(id); }} />
    </>}
  </RecordDetailStack></CorePage>;
}
