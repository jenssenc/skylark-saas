/** 固定运行沿原收据恢复。清单、原输入和评估各自复读，未知不重采或重算。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Space } from "antd";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, ConfirmAction, ListSection, RecordDetailStack, RecordDisclosure, RecordFacts, Select, Table,
  useCompactList } from "@rental-os/platform-admin/ui";
import { FORECAST_RUN, FORECAST_VIEW, assetProfileId, type ForecastCaptureReceipt, type ForecastEvaluation, type ForecastEvaluationReceipt,
  type ForecastRun, type ForecastRunPage, type ForecastSourceQuery, type ForecastSeries } from "@rental-os/rental-core";
import { createRentalForecastClient } from "@rental-os/rental-core/clients/forecast";
import { businessDateKey, businessInstantAt, isValidTimeZone } from "@rental-os/rental-core/business-day";
import { rentalOrderSessionIdentity, rentalOrderSessionScope, type RentalOrderPageContext } from "../orders/page-context";
import { ForecastSources } from "./ForecastSources";
import { ForecastSeriesChart } from "./ForecastSeriesChart";
import { ForecastBacktest } from "./ForecastBacktest";
import { ForecastAdvicePanel } from "./ForecastAdvicePanel";
import { useForecastText } from "./messages";

type Reference = { operationId: string; locationId: string; action?: "capture" }
  | { operationId: string; locationId: string; action: "evaluate"; sourceRunId: string; inputSha256: string; horizonDays: number };
type SavedReceipt = (ForecastCaptureReceipt | ForecastEvaluationReceipt) & { referenceCleanupPending?: true };
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const at = (value: string) => Number.isFinite(Date.parse(value));
function isRunReadDenied(error: unknown) {
  const failure = error as { status?: number; response?: { status?: number } } | undefined;
  const status = failure?.response?.status ?? failure?.status;
  return status === 401 || status === 403 || status === 404;
}
function parseReference(value: unknown): Reference | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const ref = value as Reference;
  if (!assetProfileId.safeParse(ref.operationId).success || !assetProfileId.safeParse(ref.locationId).success) return null;
  if (ref.action === undefined) return Object.keys(ref).length === 2 ? ref : null;
  if (ref.action === "capture") return Object.keys(ref).length === 3 ? ref : null;
  return ref.action === "evaluate" && Object.keys(ref).length === 6 && assetProfileId.safeParse(ref.sourceRunId).success
    && hash(ref.inputSha256) && Number.isInteger(ref.horizonDays) && ref.horizonDays >= 1 && ref.horizonDays <= 7 ? ref : null;
}
function evaluationDates(run: ForecastRun) {
  if (run.algorithm !== "source-snapshot-1") return false;
  const { input } = run, zone = input.timeZone;
  try {
    const midnight = (iso: string) => businessInstantAt(businessDateKey(iso, zone), 0, zone);
    return midnight(input.from) === Date.parse(input.from) && midnight(input.before) === Date.parse(input.before)
      && midnight(input.before) === midnight(input.asOf);
  } catch { return false; }
}
function validRun(run: ForecastRun, id: string, context: RentalOrderPageContext) {
  if (!run || run.runId !== id || run.version !== "rental-forecast-run-1" || !hash(run.inputSha256)
    || !assetProfileId.safeParse(run.operationId).success || !at(run.createdAt)) return false;
  if (run.algorithm === "source-snapshot-1") return run.input?.tenantId === context.getSession().tenant?.tenantId
    && run.input.workspaceId === context.getSession().currentWorkspaceId && run.input.inputSha256 === run.inputSha256
    && run.input.capturedAt === run.createdAt && isValidTimeZone(run.input.timeZone) && Array.isArray(run.input.coverage)
    && at(run.input.from) && at(run.input.before) && at(run.input.asOf) && assetProfileId.safeParse(run.input.locationId).success
    && Array.isArray(run.input.orders) && Array.isArray(run.input.waitlist) && Array.isArray(run.input.costs)
    && run.input.interpretation?.missingIsZero === false;
  return run.algorithm === "rental-forecast-baseline-1" && run.evaluation?.version === run.algorithm
    && run.evaluation.sourceInputSha256 === run.inputSha256 && isValidTimeZone(run.evaluation.timeZone)
    && assetProfileId.safeParse(run.evaluation.sourceRunId).success && at(run.evaluation.cutoff)
    && run.evaluation.target === "observed_visible_booking_creation" && Array.isArray(run.evaluation.series) && Array.isArray(run.evaluation.gaps);
}

export function ForecastRuns({ context, scope, locationId, query, openOrder, onShowRun, initialRunId, initialAdviceId, onShowAdvice }: {
  context: RentalOrderPageContext; scope: string; locationId: string; query?: ForecastSourceQuery; initialRunId?: string; initialAdviceId?: string;
  openOrder(id: string): void; onShowRun(runId: string): void; onShowAdvice(adviceId: string): void;
}) {
  const { t, gap } = useForecastText(), { references, getSession, runtime } = context;
  const { compact, toggle } = useCompactList();
  const runType = (algorithm: ForecastRun["algorithm"]) => t(algorithm === "source-snapshot-1" ? "固定来源快照"
    : algorithm === "rental-forecast-baseline-1" ? "基准评估" : "待核实");
  const sourceRange = (row: ForecastRunPage["rows"][number]) => [row.from, row.before]
    .map(value => value && at(value) ? value : t("待核实")).join(" → ");
  const [page, setPage] = useState<ForecastRunPage>(), [run, setRun] = useState<ForecastRun>();
  const [returnEvaluationId, setReturnEvaluationId] = useState<string>();
  const [receipt, setReceipt] = useState<SavedReceipt>(), [problem, setProblem] = useState("");
  const [horizonDays, setHorizonDays] = useState(7);
  const [busy, setBusy] = useState(false), [, redraw] = useState(0);
  const active = useRef(false), running = useRef<object | undefined>(undefined), generation = useRef(0), currentLocation = useRef(locationId), snapshot = useRef(run);
  snapshot.current = run;
  if (currentLocation.current !== locationId) { currentLocation.current = locationId; generation.current++; }
  const owner = rentalOrderSessionScope(context.session), key = owner && "rental:forecast-capture:v1:" + owner;
  let storage: Storage | undefined, locks: LockManager | undefined;
  try { storage = window.localStorage; locks = navigator.locks; } catch { /* 原只读入口仍可用。 */ }
  const saved = references.read(storage, key, parseReference);
  const allowed = () => {
    const now = getSession();
    return active.current && document.visibilityState !== "hidden" && now.sessionVerified && now.authenticated && !now.user?.isSaasAdmin
      && rentalOrderSessionIdentity(now, runtime.currentSessionEpoch()) === scope
      && [FORECAST_VIEW, "rental-os:report:view", "rental-os:order:view"].every(code => now.hasPermission(code));
  };
  const ticket = () => {
    const version = generation.current;
    return () => { if (!allowed() || version !== generation.current) throw new DOMException(t("分析来源权限或范围已变化，请重新进入。"), "AbortError"); };
  };
  const api = createRentalForecastClient({ request: (path, request) => context.requestOriginal(path,
    { method: request.method === "POST" ? "post" : "get", data: request.data, retryAuthentication: false,
      headers: request.idempotencyKey ? { "Idempotency-Key": request.idempotencyKey } : undefined }) });
  const clear = () => {
    generation.current++; running.current = undefined; setBusy(false);
    snapshot.current = undefined; setPage(undefined); setRun(undefined); setReturnEvaluationId(undefined); setReceipt(undefined); setProblem("");
  };
  useLayoutEffect(() => { active.current = true; return () => { active.current = false; generation.current++; }; }, []);
  useEffect(() => { clear(); }, [locationId]);
  useEffect(() => {
    const hidden = () => { if (document.visibilityState === "hidden") clear(); };
    const changed = (event: StorageEvent) => { if (event.key === null || event.key === key) { clear(); redraw(n => n + 1); } };
    document.addEventListener("visibilitychange", hidden); window.addEventListener("storage", changed);
    window.addEventListener("pagehide", clear);
    return () => {
      document.removeEventListener("visibilitychange", hidden); window.removeEventListener("storage", changed);
      window.removeEventListener("pagehide", clear);
    };
  }, [key]);
  const perform = async <T,>(work: (check: () => void) => Promise<T>) => {
    const version = generation.current;
    const check = ticket(); check();
    if (running.current) throw new Error(t("正在读取原运行，请稍候。"));
    const request = {};
    running.current = request; setBusy(true); setProblem("");
    try { return await work(check); }
    catch (error) {
      check();
      if (allowed() && version === generation.current) {
        snapshot.current = undefined; setRun(undefined); setPage(undefined); setProblem(t("运行读取或保存结果待核，请沿原号及当前权限核对。"));
        setReturnEvaluationId(undefined);
        if (isRunReadDenied(error)) setReceipt(undefined);
      }
      throw error;
    } finally {
      if (running.current === request) {
        running.current = undefined; if (active.current) { setBusy(false); redraw(n => n + 1); }
      }
    }
  };
  const readRun = async (id: string, check: () => void, expected?: { receipt: SavedReceipt; ref: Reference }) => {
    check(); snapshot.current = undefined; setRun(undefined); setReturnEvaluationId(undefined);
    const next = await api.detail(id); check();
    if (!validRun(next, id, context)) throw new Error(t("原运行输入或版本不一致，请重新核对。"));
    if (expected) {
      const { receipt: result, ref } = expected;
      if (next.operationId !== result.operationId || next.inputSha256 !== result.inputSha256 || next.createdAt !== result.createdAt
        || (ref.action === "evaluate" ? next.algorithm !== "rental-forecast-baseline-1"
          || next.evaluation.sourceRunId !== ref.sourceRunId || next.evaluation.horizonDays !== ref.horizonDays || next.inputSha256 !== ref.inputSha256
          : next.algorithm !== "source-snapshot-1" || next.input.locationId !== ref.locationId))
        throw new Error(t("原运行输入或版本不一致，请重新核对。"));
    }
    onShowRun(next.runId); snapshot.current = next; setRun(next);
  };
  const list = (nextPage = false) => perform(async check => {
    if (!assetProfileId.safeParse(locationId).success || nextPage && !page?.next) throw new Error(t("请选择地点"));
    const cursor = nextPage ? page!.next : undefined;
    const next = await api.list({ locationId, ...(cursor ? { before: cursor } : {}) }); check();
    if (!Array.isArray(next.rows) || new Set(next.rows.map(row => row.runId)).size !== next.rows.length
      || next.rows.some(row => !assetProfileId.safeParse(row.runId).success || !hash(row.inputSha256) || !at(row.createdAt))
      || cursor && next.next?.runId === cursor.runId && next.next.createdAt === cursor.createdAt)
      throw new Error(t("原运行输入或版本不一致，请重新核对。"));
    snapshot.current = undefined; setRun(undefined); setReturnEvaluationId(undefined); setPage(next);
  });
  const command = (mode: "capture" | "evaluate" | "original") => perform(async check => {
    if (!storage || !locks || saved.blocked) throw new Error(t("无法可靠保存原操作号，当前仅可查阅。"));
    await locks.request(key, { ifAvailable: true }, async lock => {
      check(); const state = references.read(storage, key, parseReference);
      if (!lock || state.blocked) throw new Error(t("无法可靠保存原操作号，当前仅可查阅。"));
      let ref = state.pending;
      if (mode === "original") {
        if (!ref || ref.operationId !== saved.pending?.operationId) throw new Error(t("请沿原号核对固定输入结果。"));
      } else {
        if (ref || !getSession().hasPermission(FORECAST_RUN))
          throw new Error(t("请先核对当前来源和运行权限。"));
        if (mode === "capture") {
          if (!query || query.locationId !== locationId) throw new Error(t("请先核对当前来源和运行权限。"));
          ref = { operationId: crypto.randomUUID(), locationId, action: "capture" };
        } else {
          if (!run || snapshot.current !== run || run.algorithm !== "source-snapshot-1" || !evaluationDates(run)
            || !Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 7)
            throw new Error(t("原固定输入须覆盖完整营业日，且结束于截止前最近完整营业日。"));
          const source = await api.detail(run.runId); check();
          if (!validRun(source, run.runId, context) || source.algorithm !== "source-snapshot-1" || source.inputSha256 !== run.inputSha256)
            throw new Error(t("原运行输入或版本不一致，请重新核对。"));
          ref = { operationId: crypto.randomUUID(), locationId: run.input.locationId, action: "evaluate", sourceRunId: run.runId,
            inputSha256: run.inputSha256, horizonDays };
        }
        references.retain(storage, key, ref); redraw(n => n + 1);
      }
      check();
      const reference = ref!;
      const answer = await (mode === "original" ? api.original(reference.operationId)
        : reference.action === "evaluate" ? api.evaluate({ operationId: reference.operationId, sourceRunId: reference.sourceRunId, horizonDays: reference.horizonDays })
          : api.capture({ operationId: reference.operationId, input: structuredClone(query!) }));
      check();
      if (answer.state !== "committed" || answer.action !== (reference.action ?? "capture") || answer.operationId !== reference.operationId
        || !assetProfileId.safeParse(answer.runId).success || !hash(answer.inputSha256) || !at(answer.createdAt))
        throw new Error(t("请沿原号核对固定输入结果。"));
      setReceipt(answer);
      try {
        await readRun(answer.runId, check, { receipt: answer, ref: reference }); check();
      } catch (error) {
        check(); snapshot.current = undefined; setRun(undefined);
        if (isRunReadDenied(error)) throw error;
        setProblem(t("原运行已固定，明细读取失败；可按已核运行号重新读取。"));
        return;
      }
      try { references.clear(storage, key, reference); }
      catch { check(); setReceipt({ ...answer, referenceCleanupPending: true }); }
    });
  });
  const canCapture = !!query && query.locationId === locationId && context.session.hasPermission(FORECAST_RUN)
    && !saved.pending && !saved.blocked && !!storage && !!locks;
  return <ListSection title={t("固定输入与历史运行")} extra={<Space wrap>{toggle}
    <ActionButton variant="secondary" label={t("读取本地点已存运行")} disabled={busy || !assetProfileId.safeParse(locationId).success} onAction={() => list()} />
    {canCapture && <ConfirmAction label={t("固定本次来源")} confirmLabel={t("确认固定来源")} disabled={busy}
      prompt={t("固定时重新核对原来源，以新收据快照为准。") + " · " + locationId} onConfirm={() => command("capture")} />}
  </Space>}>
    <RecordDetailStack>
      {problem && <Alert type="warning" title={problem} />}
      {initialRunId && initialRunId !== run?.runId && <Alert type="info" title={t("原运行定位已保留，请按当前权限重新读取。")}
        description={initialRunId} action={<ActionButton label={t("读取已核原运行")}
          disabled={busy || !assetProfileId.safeParse(initialRunId).success} onAction={() => perform(check => readRun(initialRunId, check))} />} />}
      {saved.blocked && <Alert type="warning" title={t("无法可靠保存原操作号，当前仅可查阅。")} />}
      {saved.pending && <Alert type="warning" title={t(receipt?.operationId === saved.pending.operationId
        ? receipt.referenceCleanupPending ? "原运行已核实，本机原号清理待核。" : "原运行已固定，请继续核对原明细。"
        : "原固定输入结果待核")}
        description={[t(saved.pending.action === "evaluate" ? "评估原固定输入" : "固定本次来源"), saved.pending.operationId, saved.pending.locationId,
          ...(saved.pending.action === "evaluate" ? [saved.pending.sourceRunId, t("{days} 天", { days: saved.pending.horizonDays })] : [])].join(" · ")}
        action={<ActionButton label={t("核对原运行操作")} disabled={busy || saved.blocked} onAction={() => command("original")} />} />}
      {receipt && <Alert type="success" title={t("原运行已固定")} description={receipt.runId + " · " + receipt.operationId + " · " + receipt.inputSha256}
        action={<ActionButton variant="secondary" label={t("读取已核原运行")} disabled={busy} onAction={() => perform(check => readRun(receipt.runId, check))} />} />}
      {page && <><Table rowKey="runId" dataSource={page.rows} pagination={false} scroll={{ x: "max-content" }}
        compactRow={compact ? row => <RecordFacts items={[
          { key: "id", label: t("原运行号"), value: row.runId, wide: true },
          { key: "type", label: t("运行类型"), value: runType(row.algorithm) },
          { key: "created", label: t("创建时间"), value: row.createdAt },
          { key: "range", label: t("原来源区间（结束不含）"), value: sourceRange(row), wide: true },
          { key: "cutoff", label: t("当时可知截止"), value: row.asOf },
          { key: "open", label: t("详情"), value: <ActionButton label={t("查看原运行")} disabled={busy}
            onAction={() => perform(check => readRun(row.runId, check))} /> }
        ]} /> : undefined} columns={[
          { title: t("原运行号"), dataIndex: "runId" },
          { title: t("运行类型"), render: (_, row) => runType(row.algorithm) },
          { title: t("创建时间"), dataIndex: "createdAt" },
          { title: t("原来源区间（结束不含）"), render: (_, row) => sourceRange(row) },
          { title: t("当时可知截止"), dataIndex: "asOf" },
          { title: t("操作"), render: (_, row) => <ActionButton variant="secondary" label={t("查看原运行")} disabled={busy}
            onAction={() => perform(check => readRun(row.runId, check))} /> }
        ]} />{page.next && <ActionButton variant="secondary" label={t("读取下一页")} disabled={busy} onAction={() => list(true)} />}</>}
      {run && <>{returnEvaluationId && <ActionButton variant="secondary" label={t("返回原评估")} disabled={busy}
        onAction={() => perform(check => readRun(returnEvaluationId, check))} />}
      <Alert type="info" title={t("历史运行按原输入展示，来源筛选不改写该运行。")} /><RecordFacts items={[
        { key: "id", label: t("原运行号"), value: run.runId, wide: true },
        { key: "operation", label: t("原操作号"), value: run.operationId, wide: true },
        { key: "type", label: t("运行类型"), value: runType(run.algorithm) },
        { key: "version", label: t("版本"), value: run.algorithm },
        { key: "hash", label: t("原输入摘要"), value: run.inputSha256, wide: true }
      ]} />{run.algorithm === "source-snapshot-1" ? <>
        {context.session.hasPermission(FORECAST_RUN) && !saved.pending && !saved.blocked && !!storage && !!locks && <>
          {!evaluationDates(run) && <Alert type="warning" title={t("原固定输入须覆盖完整营业日，且结束于截止前最近完整营业日。")} />}
          <Space wrap><Select aria-label={t("预测天数")} value={horizonDays} disabled={busy} onChange={value => setHorizonDays(Number(value))}
            options={Array.from({ length: 7 }, (_, index) => ({ value: index + 1, label: t("{days} 天", { days: index + 1 }) }))} />
            <ConfirmAction label={t("评估原固定输入")} confirmLabel={t("确认评估原输入")} disabled={busy || !evaluationDates(run)}
              prompt={run.runId + " · " + run.inputSha256 + " · " + t("{days} 天", { days: horizonDays })}
              onConfirm={() => command("evaluate")} /></Space>
        </>}
        <ForecastSources input={run.input} assertCurrent={() => {
          const check = ticket(); check();
          if (snapshot.current !== run) throw new DOMException("Aborted", "AbortError");
        }} openOrder={id => {
        const check = ticket(); check();
        if (snapshot.current !== run || !(run.input.orders.some(row => row.orderId === id)
          || run.input.waitlist.some(row => row.conversion?.state === "observed" && row.conversion.orderId === id)))
          throw new DOMException("Aborted", "AbortError");
        openOrder(id);
      }} /></> : <><Alert type="info" title={t("预测只针对当时可见的订单创建记录；经验区间不代表准确率保证。")} />
        <RecordFacts items={[
          { key: "cutoff", label: t("当时可知截止"), value: run.evaluation.cutoff },
          { key: "zone", label: t("营业时区"), value: run.evaluation.timeZone },
          { key: "horizon", label: t("预测天数"), value: run.evaluation.horizonDays },
          { key: "validated", label: t("历史回测最长验证天数"), value: run.evaluation.maxValidatedHorizonDays },
          { key: "source", label: t("原固定输入"), value: <ActionButton label={t("查看原运行")} disabled={busy}
            onAction={() => perform(async check => {
              if (snapshot.current !== run) throw new DOMException("Aborted", "AbortError");
              await readRun(run.evaluation.sourceRunId, check); check();
              setReturnEvaluationId(run.runId);
            })} /> },
          { key: "gaps", label: t("来源缺口"), value: run.evaluation.gaps.map(code => gap(code)).join(" · ") || "—", wide: true }
        ]} /><EvaluationParameters value={run.evaluation.parameters} />
        {run.evaluation.series.map(series => <Series key={series.metric.key} value={series} compact={compact}
          rolling={run.evaluation.parameters?.evaluationPolicy === "rolling_origin_1"} />)}</>}
      </>}
      <ForecastAdvicePanel context={context} scope={scope} locationId={locationId} run={run} initialAdviceId={initialAdviceId}
        onShowAdvice={onShowAdvice} openRun={id => perform(check => readRun(id, check))}
        assertRun={value => {
          const check = ticket(); check();
          if (snapshot.current !== value || value.algorithm === "source-snapshot-1" && value.input.locationId !== locationId)
            throw new DOMException("Aborted", "AbortError");
        }} />
    </RecordDetailStack>
  </ListSection>;
}

function EvaluationParameters({ value }: { value: ForecastEvaluation["parameters"] | undefined }) {
  const { t } = useForecastText();
  const number = (n: number | undefined) => typeof n === "number" && Number.isFinite(n) ? n : t("待核实");
  const verifiedStart = value?.samplePolicy === "complete_known_day_3";
  const completeKnownDays = verifiedStart || value?.samplePolicy === "complete_known_day_2";
  return <RecordDisclosure title={t("原评估参数")}>
    <RecordFacts items={[
      { key: "granularity", label: t("时间粒度"), value: t(value?.granularity === "business_day" ? "营业日" : "待核实") },
      { key: "sampling", label: t("采样口径"), value: t(completeKnownDays
        ? "按当时已知的完整营业日采样" : value?.samplePolicy === undefined ? "原记录未列采样口径" : "待核实"), wide: true },
      ...(value?.samplePolicy ? [{ key: "samplingVersion", label: t("原采样策略编号"), value: value.samplePolicy, wide: true }] : []),
      { key: "evaluation", label: t("回测方法"), value: value?.evaluationPolicy === "rolling_origin_1"
        ? t("逐日向前选模") + " · " + value.evaluationPolicy : t("旧版统计未记录逐日选模"), wide: true },
      { key: "pricePolicy", label: t("租金可比性"), value: value?.pricePolicy === "frozen_price_version_1"
        ? t("按原基础价、计价方案和规则版本核对") + " · " + value.pricePolicy : t("原评估未记录基础价核对口径"), wide: true },
      { key: "training", label: t("训练窗口（营业日）"), value: number(value?.trainingDays) },
      { key: "baseline", label: t("朴素基线窗口（营业日）"), value: number(value?.baselineDays) },
      { key: "weekday", label: t("同星期样本数"), value: number(value?.weekdaySamples) },
      { key: "origins", label: t("最多回测起点数"), value: number(value?.maxOrigins) },
      { key: "minimum", label: t("每个预测日最少回测起点数"), value: number(value?.minOriginsPerHorizon) },
      { key: "quantile", label: t("绝对残差经验分位"), value: number(value?.residualQuantile) },
      { key: "guarantee", label: t("区间依据"), value: t(value?.intervalGuarantee === "empirical_only" ? "仅原样本经验区间" : "待核实") }
    ]} />
    {completeKnownDays && <p>{t("含迟到原建单依据的营业日，须在原回测起点已核全后才可进入训练。未核全的日值保留缺失。")}</p>}
    {verifiedStart && <p>{t("回测时须已有覆盖训练起点的原始记录。首笔凭据尚未到达时，空白日保留缺失。")}</p>}
  </RecordDisclosure>;
}

function Series({ value, compact, rolling }: { value: ForecastSeries; compact: boolean; rolling: boolean }) {
  const { t, gap } = useForecastText(), { locale } = useLocale();
  const number = (n: number | null) => n !== null && Number.isFinite(n) ? n.toLocaleString(locale, { maximumSignificantDigits: 12 }) : t("待核实");
  const metricNames = { bookings: "原订单笔数", requested_quantity: "原需求数量", quoted_rent: "原报价租金" };
  const states = { forecast: "采用候选基线", baseline: "保留朴素基线", insufficient: "样本不足" };
  const { intervalHits, intervalObservations } = value.quality;
  const intervalCount = intervalHits == null || intervalObservations == null ? t("待核实")
    : intervalObservations === 0 ? t("无可核区间") : intervalHits + " / " + intervalObservations;
  return <RecordDisclosure title={[t(metricNames[value.metric.kind]), value.metric.itemGroupId,
    value.metric.currency, value.metric.unit].filter(Boolean).join(" · ")}>
    <RecordFacts items={[
      { key: "state", label: t("状态"), value: t(states[value.state]) },
      { key: "method", label: t("基线方法"), value: t(value.selected === "trailing_7_day_mean" ? "近七日均值"
        : value.selected === "same_weekday_4_week_mean" ? "前四周同星期均值" : "待核实") },
      { key: "validated", label: t("历史回测验证天数"), value: value.validatedHorizonDays },
      { key: "forecastDays", label: t("本次可用预测天数"), value: value.forecast.length },
      { key: "n", label: t(rolling ? "验证段观察数" : "原回测观察数"), value: value.quality.observations },
      { key: "mae", label: t("平均绝对误差"), value: number(value.quality.meanAbsoluteError) + " · " + value.metric.unit },
      { key: "bias", label: t("平均方向偏差"), value: number(value.quality.meanBias) + " · " + value.metric.unit },
      { key: "baseline", label: t("朴素基线误差"), value: number(value.quality.baselineMeanAbsoluteError) },
      { key: "candidate", label: t("候选基线误差"), value: number(value.quality.candidateMeanAbsoluteError) },
      ...(rolling ? [{ key: "intervals", label: t("命中数 / 可核区间数"), value: intervalCount }] : []),
      { key: "coverage", label: t("原样本经验覆盖率"), value: rolling && intervalObservations === 0 ? t("无可核区间") : value.quality.empiricalCoverage == null
        || !Number.isFinite(value.quality.empiricalCoverage) ? t("待核实")
        : new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 }).format(value.quality.empiricalCoverage) },
      ...(value.metric.kind === "quoted_rent" ? [{ key: "tax", label: t("税率"), value: value.metric.taxRate ?? t("待核实") }] : []),
      { key: "gaps", label: t("来源缺口"), value: value.gaps.map(code => gap(code)).join(" · ") || "—", wide: true }
    ]} />
    <p>{t(rolling ? "误差只统计验证段当时采用的预测。偏差为预测减实际，正值表示高估。" : "旧版统计未记录逐日选模，不能用来判定前向预测质量。")}</p>
    <ForecastSeriesChart value={value} />
    <Table rowKey="date" dataSource={value.forecast} pagination={{ pageSize: 20 }} scroll={{ x: "max-content" }}
      compactRow={compact ? row => <RecordFacts items={[
        { key: "date", label: t("日期"), value: row.date }, { key: "value", label: t("预测值"), value: number(row.value) },
        { key: "baseline", label: t("朴素基线"), value: number(row.baseline) },
        { key: "range", label: t("经验区间"), value: number(row.lower) + " → " + number(row.upper) },
        ...(rolling ? [{ key: "samples", label: t("区间样本数"), value: number(row.intervalSamples ?? null) }] : [])
      ]} /> : undefined} columns={[{ title: t("日期"), dataIndex: "date" },
        { title: t("预测值"), render: (_, row) => number(row.value) }, { title: t("朴素基线"), render: (_, row) => number(row.baseline) },
        { title: t("经验区间"), render: (_, row) => number(row.lower) + " → " + number(row.upper) },
        ...(rolling ? [{ title: t("区间样本数"), dataIndex: "intervalSamples" }] : [])]} />
    <RecordDisclosure title={t("原历史观察")}><Table rowKey="date" dataSource={value.observed} pagination={{ pageSize: 20 }} scroll={{ x: "max-content" }}
      compactRow={compact ? row => <RecordFacts items={[
        { key: "date", label: t("日期"), value: row.date }, { key: "actual", label: t("实际观察"), value: number(row.value) }
      ]} /> : undefined}
      columns={[{ title: t("日期"), dataIndex: "date" }, { title: t("实际观察"), render: (_, row) => number(row.value) }]} /></RecordDisclosure>
    <ForecastBacktest series={value} compact={compact} />
  </RecordDisclosure>;
}
