/** 经营来源按原结算行追溯。差额、争议、账户核验和线下实付保持各自的版本与读权。 */
import dayjs from "dayjs";
import { useQuery } from "@tanstack/react-query";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, DatePicker, ListFilterBar, ListFilterItem, ListSection, RecordDetailStack, RecordDisclosure, RecordFacts } from "@rental-os/platform-admin/ui";
import { partnerMonth, type PartnerAgreement, type PartnerPreview, type PartnerSettlement, type PartnerSettlementLine } from "@rental-os/rental-core";
import { gapLabels } from "../catalog/asset-accounting-messages";
import { rentalRecordRead } from "../orders/page-context";
import { rentalOrderLocation } from "../orders/pages";
import { rentalWorkOrderLocation } from "../work-orders/pages";
import { billStates, partnerActions, partnerGaps, paymentStates } from "./partner-messages";
import { PartnerButton, PartnerTarget, SourceLink, type RecordProps } from "./PartnerRecords";
import { PartnerAmount, partnerTime } from "./PartnerTerms";
import { PartnerStatementExport } from "./PartnerStatementExport";

const sources = { fixed: "固定租入费", received: "原净租金实收", refunded: "原租金退款", voided: "原租金冲销", work_order: "养护成本" };
function StatementLine({ line, month, zone, currency, work, agreement }: Pick<RecordProps, "work" | "agreement"> & {
  line: PartnerSettlementLine; month: string; zone: string; currency: string;
}) {
  const { t, locale } = useLocale();
  const money = (value: number | null) => <PartnerAmount value={value} currency={currency} />;
  const at = (value: string) => partnerTime(value, zone, locale);
  return <RecordDetailStack>
    <RecordFacts items={[
      { key: "target", label: t("经营对象"), value: <PartnerTarget target={line.target} work={work} month={month} />, wide: true },
      { key: "receipt", label: t("原接收编号"), value: line.receiptId }, { key: "quantity", label: t("数量"), value: line.quantity },
      { key: "base", label: t("原费用基数"), value: money(line.base) }, { key: "deductions", label: t("实际扣项"),
        value: line.deductions === null && agreement.terms.fee?.deduction === "none" ? t("无扣项") : money(line.deductions) },
      ...(line.share ? [
        { key: "rate", label: t("分成比例（基点）"), value: line.share.rateBps },
        { key: "prior", label: t("上次累计分成基数"), value: money(line.share.basisBefore) },
        { key: "next", label: t("本次累计分成基数"), value: money(line.share.basisAfter) },
        { key: "change", label: t("应付扣项变动"), value: money(line.share.deductionChange) }
      ] : []),
      { key: "payable", label: t("应付金额"), value: money(line.payable) }, { key: "previous", label: t("已确认累计"), value: money(line.previouslyConfirmed) },
      { key: "delta", label: t("本次应付差额"), value: money(line.difference) }
    ]} />
    {!!line.gaps.length && <Alert type="warning" title={t("结算来源待核")} description={line.gaps.map(code =>
      t(Object.hasOwn(partnerGaps, code) ? partnerGaps[code] : Object.hasOwn(gapLabels, code) ? gapLabels[code] : "待核实")).join(" · ")} />}
    {line.sources.map((source, index) => <RecordDisclosure key={JSON.stringify([source.kind, source.sourceId, source.key, index])}
      title={[t(sources[source.kind] ?? "待核实"), source.sourceId, at(source.occurredAt)].join(" · ")}>
      <RecordFacts items={[
        { key: "reference", label: t("受权原件"), value: source.sourceId, wide: true },
        ...(source.fixed ? [
          { key: "quantity", label: t("租入件数"), value: source.fixed.quantity },
          { key: "days", label: t("计费营业日数"), value: source.fixed.days },
          { key: "daily", label: t("每件日费"), value: money(source.fixed.dailyUnitFee) },
          ...(source.fixed.exitId ? [{ key: "exit", label: t("签退依据"), value: source.fixed.exitId, wide: true }] : [])
        ] : []),
        ...(source.rent ? [
          { key: "line", label: t("原报价行号"), value: source.rent.quoteLine },
          { key: "fee", label: t("原行净租金"), value: money(source.rent.feeAmount) },
          { key: "assigned", label: t("本件归属租金"), value: money(source.rent.attributedAmount) },
          { key: "event", label: t("原资金事件"), value: source.rent.cashEventId, wide: true },
          { key: "confirmed", label: t("租金归属确认时间"), value: at(source.rent.confirmedAt), wide: true }
        ] : []),
        { key: "revision", label: t("修订"), value: source.revision }, { key: "amount", label: t("金额"), value: money(source.amount) },
        { key: "occurred", label: t("发生时间"), value: at(source.occurredAt) }, { key: "recorded", label: t("登记时间"), value: at(source.recordedAt) }
      ]} />
      {source.kind === "work_order" ? <SourceLink work={work} to={rentalWorkOrderLocation(source.sourceId)} label={t("查看原工单")} />
        : ["received", "refunded", "voided"].includes(source.kind) && <SourceLink work={work} to={rentalOrderLocation(source.sourceId)} label={t("查看原订单")} />}
    </RecordDisclosure>)}
  </RecordDetailStack>;
}

/** 同月原单上已冻结的接收必须逐行对应本次试算。历史单保留当时暂缓的行，不能借当前状态重写。 */
function matchesDeferred(agreement: PartnerAgreement, preview: PartnerPreview) {
  const expected = new Map<string, string>();
  if (agreement.terms.splitDisputed) for (const bill of agreement.settlements ?? []) {
    if (bill.month !== preview.month || bill.status !== "confirmed") continue;
    for (const line of bill.lines) if (line.disputed) expected.set(bill.id + "/" + line.id, line.receiptId);
  }
  const included = new Set(preview.lines.map(row => row.receiptId));
  for (const row of preview.deferredLines ?? []) {
    const key = row.settlementId + "/" + row.lineId;
    if (included.has(row.receiptId) || expected.get(key) !== row.receiptId || !expected.delete(key)) return false;
  }
  return expected.size === 0;
}

function DeferredLines({ lines }: { lines: PartnerPreview["deferredLines"] }) {
  const { t } = useLocale();
  if (!lines?.length) return null;
  return <RecordDisclosure title={t("因原单争议暂缓结算的行") + " · " + lines.length}>
    {lines.map(row => <RecordFacts key={row.settlementId + "/" + row.lineId} items={[
      { key: "bill", label: t("原对账单"), value: row.settlementId, wide: true },
      { key: "line", label: t("原争议行"), value: row.lineId, wide: true },
      { key: "receipt", label: t("原接收编号"), value: row.receiptId, wide: true }
    ]} />)}
  </RecordDisclosure>;
}

function SettlementPreview({ agreement, work, edit, month, onMonth }: RecordProps & { month: string; onMonth(month: string): void }) {
  const { t } = useLocale();
  const valid = partnerMonth.safeParse(month).success;
  const query = useQuery({ ...rentalRecordRead, refetchOnReconnect: false, refetchOnWindowFocus: false, meta: { liveRefresh: false },
    queryKey: ["rental-core", "partner-preview", work.context.catalog.scopeKey, agreement.id, agreement.revision, month],
    enabled: valid && work.seeSettlement(), queryFn: () => work.protect(async () => {
      const preview = await work.api.preview(agreement.id, month);
      if (!work.seeSettlement() || preview.month !== month || typeof preview.hasChanges !== "boolean"
        || preview.termsRevision !== agreement.termsRevision || preview.currency !== agreement.terms.currency || !matchesDeferred(agreement, preview)
        || new Set(preview.lines.map(line => line.receiptId)).size !== preview.lines.length || preview.lines.some(line => !agreement.receipts.some(row =>
          row.id === line.receiptId && row.target.id === line.target.id && row.target.kind === line.target.kind && row.quantity === line.quantity)))
        throw new Error(t("合作协议或原件已变化，请重新核对"));
      return preview;
    }) });
  const preview = valid && query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle" ? query.data : undefined;
  const prior = agreement.settlements?.filter(row => row.month === month && row.status !== "superseded") ?? [];
  const disputed = prior.some(row => (row.status !== "confirmed" || !agreement.terms.splitDisputed) && row.lines.some(line => line.disputed));
  // 收退相抵或分成尾差都可能令差额为零。新依据由服务端逐接收与上次确认的原件比对。
  const unchanged = preview?.hasChanges === false;
  return <ListSection title={t("本次结算试算")}>
    <ListFilterBar>
      <ListFilterItem label={t("结算月份")} width="date"><DatePicker picker="month" value={valid ? dayjs(month) : null} disabled={work.busy}
        onChange={date => onMonth(date ? date.format("YYYY-MM") : "")} /></ListFilterItem>
      {valid && <ActionButton variant="secondary" label={t("核对本月来源")} pending={query.isFetching} disabled={work.busy}
        onAction={() => query.refetch({ throwOnError: true })} />}
    </ListFilterBar>
    {query.isError && <Alert type="warning" title={t("结算来源待核")} description={t("请核对合作授权、交易依据与原修订")} />}
    {preview && <RecordDetailStack>
      <RecordFacts items={[
        { key: "month", label: t("结算月份"), value: preview.month + " · " + preview.zone },
        { key: "terms", label: t("结算条款修订"), value: preview.termsRevision },
        { key: "difference", label: t("本次应付差额"), value: <PartnerAmount value={preview.difference} currency={preview.currency} /> }
      ]} />
      <DeferredLines lines={preview.deferredLines} />
      {!preview.lines.length && <p>{t("本期没有可对账行")}</p>}
      {preview.lines.map(line => <RecordDisclosure key={line.receiptId} title={line.target.id + " · " + line.receiptId}>
        <StatementLine line={line} month={month} zone={preview.zone} currency={preview.currency} work={work} agreement={agreement} />
      </RecordDisclosure>)}
      {!!preview.lines.length && (disputed ? <Alert type="warning" title={t("请先沿原结算行解决争议")} />
        : unchanged ? <p>{t("本月已确认，结算依据和金额均无变化。")}</p> : <>
          {preview.difference === 0 && <p>{t("本次应付差额为零，仍有新的结算依据需要核对。")}</p>}
          <PartnerButton work={work} edit={edit} target={{ action: "reconcile", preview }} />
        </>)}
    </RecordDetailStack>}
  </ListSection>;
}

function Statement({ agreement, work, edit, bill, disputes }: RecordProps & { bill: PartnerSettlement; disputes: boolean }) {
  const { t } = useLocale();
  const active = bill.status !== "superseded";
  const eligible = bill.lines.filter(row => !row.disputed);
  const mayConfirm = eligible.length > 0 && (eligible.length === bill.lines.length || agreement.terms.splitDisputed)
    && eligible.every(row => row.difference !== null && row.payable !== null && !row.gaps.length);
  const actions = { work, edit };
  return <ListSection title={[t(billStates[bill.status]), bill.month, bill.id].join(" · ")}>
    <RecordFacts items={[
      { key: "zone", label: t("营业时区"), value: bill.zone }, { key: "terms", label: t("结算条款修订"), value: bill.termsRevision },
      { key: "difference", label: t("本次应付差额"), value: <PartnerAmount value={bill.difference} currency={bill.currency} /> },
      ...(bill.confirmedAt ? [{ key: "at", label: t("确认时间"), value: bill.confirmedAt }] : [])
    ]} />
    {!disputes && <DeferredLines lines={bill.deferredLines} />}
    {bill.lines.filter(row => !disputes || row.disputed).map(line => <RecordDisclosure key={line.id}
      title={[t(line.disputed ? "本行争议中" : line.confirmed ? "本行已确认" : "本行待确认"), line.target.id, line.id].join(" · ")}>
      <StatementLine line={line} work={work} month={bill.month} zone={bill.zone} currency={bill.currency} agreement={agreement} />
      {active && <PartnerButton {...actions} target={{ action: line.disputed ? "resolve" : "dispute", bill, line }} />}
    </RecordDisclosure>)}
    {!disputes && bill.status === "reconciling" && <PartnerButton {...actions} target={{ action: "submit", bill }} />}
    {!disputes && bill.status === "submitted" && (mayConfirm ? <PartnerButton {...actions} target={{ action: "confirm", bill }} />
      : <Alert type="warning" title={t("尚有未归集来源或未解争议，当前协议不能确认这些行")} />)}
  </ListSection>;
}
export function PartnerStatements(props: RecordProps & { disputes: boolean; month: string; onMonth(month: string): void }) {
  const { t } = useLocale();
  const { work, agreement, disputes } = props;
  if (!work.seeSettlement() || !agreement.settlements) return <Alert type="warning" title={t("当前未获结算资料")} />;
  const bills = agreement.settlements.filter(row => !disputes || row.lines.some(line => line.disputed));
  return <RecordDetailStack>
    {!disputes && agreement.activatedAt && !!agreement.receipts.length && <SettlementPreview {...props} />}
    {!disputes && bills.some(row => row.month === props.month && row.status === "confirmed") &&
      <PartnerStatementExport key={[agreement.id, agreement.revision, props.month].join(":")} {...props} />}
    {!bills.length && <p>{t(disputes ? "本次未返回争议行" : "暂无结算单")}</p>}
    {bills.map(bill => <Statement key={bill.id} bill={bill} {...props} />)}
  </RecordDetailStack>;
}
export function PartnerPayments({ agreement, work, edit }: RecordProps) {
  const { t } = useLocale();
  const accounts = work.seeAccount() ? agreement.accounts : null;
  const bills = work.seeSettlement() && agreement.settlements?.filter(row => row.status === "confirmed");
  const actions = { work, edit };
  return <RecordDetailStack>
    <ListSection title={t("付款与账户")} extra={accounts && agreement.activatedAt && <PartnerButton {...actions} target={{ action: "account" }} />}>
      <Alert type="info" title={t("已确认应付与实际付款分开核对。负差额待抵扣或追回。")} />
      {!accounts && <p>{t("未取得付款明细及账户读取授权")}</p>}
      {accounts?.map(account => <RecordDisclosure key={account.revision} title={[account.beneficiary, "•••• " + account.accountLastFour, t("修订"), account.revision].join(" · ")}>
        <RecordFacts items={[
          { key: "reference", label: t("账户引用"), value: account.accountReference }, { key: "verified", label: t("账户核验时点"), value: account.verifiedAt },
          { key: "evidence", label: t("本次操作凭证"), value: account.evidenceReference }
        ]} />
      </RecordDisclosure>)}
      {accounts && !accounts.length && <p>{t("暂无已核验收款账户")}</p>}
    </ListSection>
    {bills && bills.map(bill => {
      const account = bill.accountRevision === null ? accounts?.at(-1) : accounts?.find(row => row.revision === bill.accountRevision);
      const payable = bill.difference !== null && bill.difference > 0 && bill.outstanding !== null
        && bill.lines.some(line => line.confirmed && !line.disputed && line.difference !== null && line.difference > 0)
        && (agreement.terms.splitDisputed || !bill.lines.some(row => row.disputed));
      return <ListSection key={bill.id} title={[bill.month, bill.id, t(bill.paymentStatus ? paymentStates[bill.paymentStatus] : "待核实")].join(" · ")}
        extra={payable && account && <PartnerButton {...actions} target={{ action: "pay", bill, account }} />}>
        <RecordFacts items={[
          { key: "confirmed", label: t("本次应付差额"), value: <PartnerAmount currency={bill.currency} value={bill.difference} /> },
          { key: "paid", label: t("累计实付"), value: <PartnerAmount currency={bill.currency} value={bill.paid} /> },
          { key: "outstanding", label: t("待支付或追回"), value: <PartnerAmount currency={bill.currency} value={bill.outstanding} /> },
          { key: "account", label: t("原确认账户"), value: bill.accountRevision ?? t("首次核款时绑定") }
        ]} />
        {accounts && bill.payments.map(payment => <RecordDisclosure key={payment.id} title={t(partnerActions[payment.action]) + " · " + payment.reference}>
          <RecordFacts items={[
            { key: "id", label: t("原付款凭证"), value: payment.paymentId ?? payment.id, wide: true },
            { key: "beneficiary", label: t("收款主体"), value: payment.beneficiary }, { key: "channel", label: t("实际付款渠道"), value: payment.channel },
            { key: "version", label: t("原核验版本"), value: payment.accountRevision },
            { key: "amount", label: t("本次凭证金额"), value: <PartnerAmount value={payment.amount} currency={payment.currency} /> },
            { key: "occurred", label: t("发生时间"), value: payment.occurredAt }, { key: "recorded", label: t("登记时间"), value: payment.recordedAt },
            { key: "evidence", label: t("本次操作凭证"), value: payment.evidenceReference, wide: true },
            ...payment.allocations.map(row => ({ key: row.lineId, label: t("分行归属"), value: <>{row.lineId} · <PartnerAmount value={row.amount} currency={payment.currency} /></>, wide: true }))
          ]} />
          {payment.action === "pay" && account && account.revision === payment.accountRevision && <PartnerButton {...actions} target={{ action: "reverse_payment", bill, account, payment }} />}
        </RecordDisclosure>)}
      </ListSection>;
    })}
  </RecordDetailStack>;
}
