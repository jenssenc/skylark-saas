/** 企业授信原账。单笔回款按原键核对，债权到期按原流水查收据，账面余额仅作为登记前的复核依据。 */
import { useLayoutEffect, useRef, useState } from "react";
import { resolveCorePageLocation } from "@rental-os/core-contracts";
import { useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, Button, DataTableText, Drawer, ListSection, RecordDetailStack, RecordDisclosure,
  RecordFacts, Segmented, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { formatRentalMoney, type CustomerCorporateCreditAccountSummary as Account,
  type CustomerCorporateCreditLedgerEntry as Entry, type CustomerCorporateCreditMaturityReceipt as Maturity,
  type CustomerCorporateCreditPaymentReversalReceipt as Reversal,
  type RecordCustomerCorporateCreditPaymentRequest, type RecordCustomerCorporateCreditMaturityRequest } from "@rental-os/rental-core";
import { businessInstantValid } from "../business-date";
import { RENTAL_ORDER_PAGES, rentalOrderLocation } from "../orders/pages";
import { useRentalMembershipContext } from "./page-context";
import { CorporateCreditEditor, type CreditInput } from "./CorporateCreditEditor";
import { canRecordCorporateCredit, isDebt, ledgerDenied, ledgerIdentifier, matchesMaturity, matchesReversalLedger, originalPayment, validPaymentAmount } from "./corporate-settlement";
import { useCorporatePosting } from "./useCorporatePosting";

const creditEntryLabel: Record<Entry["entryType"], string> = {
  reserve: "占用额度", release: "释放额度", settle: "转为应收", adjust: "账务调整",
  payment: "企业回款", payment_allocation: "回款核销", payment_reversal: "回款冲销", allocation_reversal: "核销冲销",
};

type Editor = { kind: "payment"; ledger: Entry[]; account: Account } | { kind: "maturity"; debt: Entry };

type LedgerProps = {
  company: string;
  customerId: string;
  account?: Account;
  rows: Entry[];
  refreshing: boolean;
  canReverse: boolean;
  reversal?: Reversal;
  showReversal(receipt?: Reversal): void;
  onReverse(row: Entry): void;
  current(): boolean;
  deny(): void;
  reloadLedger(): Promise<Entry[]>;
  reloadAccount(): Promise<Account>;
};

export function CorporateCreditLedger(props: LedgerProps) {
  const { customerId, account, company, rows, refreshing, reloadLedger, reloadAccount } = props;
  const { customerApi, session, getSession } = useRentalMembershipContext();
  const { locale, t } = useLocale();
  const { compact, toggle } = useCompactList();
  const host = useCorePageHost();
  const live = useRef(false), working = useRef(false);
  const [busy, setBusy] = useState(false);
  const [editor, setEditor] = useState<Editor>();
  const [section, setSection] = useState("all");
  const [notice, setNotice] = useState("");
  const [paymentKey, setPaymentKey] = useState<string>();
  const [maturities, setMaturities] = useState<Map<string, Maturity | null>>(new Map());
  const [selectedDebt, setSelectedDebt] = useState<string>();
  const at = (value: string) => businessInstantValid(value) ? new Date(value).toLocaleString(locale) : t("待核实");
  useLayoutEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  const check = (write = false) => {
    if (!live.current || !props.current() || (write && !canRecordCorporateCredit(getSession())))
      throw new DOMException(t("资料已变更，请刷新后重新选择"), "AbortError");
  };
  const payment = useCorporatePosting("payment", customerId, check);
  const maturity = useCorporatePosting("maturity", customerId, check);
  const writable = !!account && canRecordCorporateCredit(session);
  const locked = refreshing || busy;
  const blocked = editor?.kind === "maturity" ? maturity.blocked : payment.blocked;
  // 已发出的草稿只能回读。另一标签确认并清除引用后，不重新打开旧表单。
  useLayoutEffect(() => {
    if (!busy && (blocked || !writable)) setEditor(undefined);
  }, [busy, blocked, writable]);
  const perform = async (action: () => Promise<void>) => {
    check();
    if (working.current || refreshing) throw new Error(t("正在保存，请等待操作完成。"));
    working.current = true;
    setBusy(true);
    setNotice("");
    try {
      await action();
    } catch (error) {
      check();
      if (ledgerDenied(error)) props.deny();
      else {
        const known = [t("原账已变化，请核对最新流水再登记"), t("原债权到期日已核定"), t("本次登记已被拒绝，请重新核对原账和依据。")];
        const reason = error instanceof Error && known.includes(error.message) ? error.message : undefined;
        if (reason) setEditor(undefined);
        setNotice(reason ?? t("企业账务结果待核，请重新读取原账或原收据。"));
      }
      throw error;
    } finally {
      working.current = false;
      if (live.current) setBusy(false);
    }
  };
  const ownDebt = (row: Entry) => isDebt(row) && row.workspaceId === session.currentWorkspaceId;
  const readMaturity = async (debt: Entry) => {
    check();
    if (!ownDebt(debt) || debt.customerId !== customerId || !rows.includes(debt)) throw new Error(t("原债权流水待核对"));
    const receipt = await customerApi.creditMaturity(customerId, debt.id);
    check();
    const previous = maturities.get(debt.id);
    if (receipt !== null && !matchesMaturity(receipt, debt) || previous && receipt?.idempotencyKey !== previous.idempotencyKey)
      throw new Error(t("原债权流水待核对"));
    setMaturities(current => new Map(current).set(debt.id, receipt));
    setSelectedDebt(debt.id);
    return receipt;
  };
  const inspectDebt = (debt: Entry) => perform(async () => {
    const receipt = await readMaturity(debt);
    if (receipt === null && !maturity.blocked && writable && canRecordCorporateCredit(getSession())) setEditor({ kind: "maturity", debt });
  });
  const confirmMaturity = async (debt: Entry, key: string, input?: CreditInput) => {
    const receipt = await readMaturity(debt);
    if (!receipt || receipt.idempotencyKey !== key || receipt.recordedBy !== session.user?.id
      || input && (receipt.dueAt !== input.dueAt || receipt.basisRef !== input.basisRef || receipt.reason !== input.reason.trim()))
      throw new Error(t("原债权流水待核对"));
    setSection("debts");
  };
  const confirmPayment = async (key: string, input?: RecordCustomerCorporateCreditPaymentRequest) => {
    check();
    const fresh = await reloadLedger();
    check();
    const row = originalPayment(fresh, key, input);
    if (!row) throw new Error(t("请先核对原企业账务操作"));
    setPaymentKey(row.idempotencyKey);
    setSection("payments");
  };
  const recordPayment = async (opened: Extract<Editor, { kind: "payment" }>, values: CreditInput) => {
    const amount = values.amount;
    if (amount === undefined || !validPaymentAmount(amount, opened.account.receivableAmount) || account?.currency !== "CNY")
      throw new Error(t("请输入不超过当前应收的正数，最多两位小数"));
    const input = { amount, reason: values.reason.trim(), currency: account.currency };
    await payment.run(key => confirmPayment(key, { ...input, idempotencyKey: key }), {
      ledgerId: null,
      prepare: async () => {
        // 防止另一标签已办完相同回款后用旧表单另起一笔。回款范围和核销顺序均由服务端裁定。
        const [balance, entries] = await Promise.all([reloadAccount(), reloadLedger()]);
        const ids = new Set(opened.ledger.map(row => row.id));
        if (balance.receivableAmount !== opened.account.receivableAmount || balance.currency !== input.currency
          || entries.length !== ids.size || entries.some(row => !ids.has(row.id))) {
          setEditor(undefined);
          throw new Error(t("原账已变化，请核对最新流水再登记"));
        }
      },
      post: key => customerApi.recordCreditPayment(customerId, { ...input, idempotencyKey: key }),
    });
  };
  const recordMaturity = async (debt: Entry, values: CreditInput) => {
    const { dueAt, basisRef } = values;
    if (!dueAt || !businessInstantValid(dueAt) || !basisRef || !ledgerIdentifier.test(basisRef)) throw new Error(t("原债权流水待核对"));
    await maturity.run(key => confirmMaturity(debt, key, values), {
      ledgerId: debt.id,
      prepare: async () => {
        if (await readMaturity(debt)) {
          setEditor(undefined);
          throw new Error(t("原债权到期日已核定"));
        }
      },
      post: async key => {
        const input: RecordCustomerCorporateCreditMaturityRequest = {
          ledgerId: debt.id, dueAt, reason: values.reason.trim(), basisRef, idempotencyKey: key,
        };
        const receipt = await customerApi.recordCreditMaturity(customerId, input);
        if (!matchesMaturity(receipt, debt) || receipt.idempotencyKey !== key) throw new Error(t("原债权流水待核对"));
      },
    });
  };
  const refreshAfterPayment = async () => {
    try { await reloadAccount(); }
    catch (error) {
      check();
      if (ledgerDenied(error)) throw error;
      setNotice(t("回款原流水已核对，余额刷新失败。"));
    }
  };
  const save = (input: CreditInput) => perform(async () => {
    check(true);
    if (!editor || !input.confirmed || !input.reason?.trim()) throw new Error(t("请先核对原始凭证"));
    if (editor.kind === "payment") await recordPayment(editor, input);
    else await recordMaturity(editor.debt, input);
    check();
    setEditor(undefined);
    if (editor.kind === "payment") await refreshAfterPayment();
  });
  const recoverPayment = () => perform(async () => {
    await payment.run(confirmPayment);
    await refreshAfterPayment();
  });
  const recoverMaturity = () => perform(async () => {
    const debt = rows.find(row => row.id === maturity.pending?.ledgerId);
    if (!debt) throw new Error(t("原债权流水待核对"));
    await maturity.run(key => confirmMaturity(debt, key));
  });
  const inspectReversal = (row: Entry) => perform(async () => {
    if (row.entryType !== "payment" || row.customerId !== customerId || !rows.includes(row)) throw new Error(t("原企业账务范围已变化"));
    const original = await customerApi.creditPaymentReversal(customerId, row.id);
    check();
    if (original === null) {
      setNotice(t("暂未查到这笔回款的冲销收据。如有待核操作，请继续按原操作号查询。"));
      return;
    }
    if (!matchesReversalLedger(original, row.id, rows)) throw new Error(t("原操作结果尚待核对"));
    props.showReversal(original);
  });
  const showOrder = (row: Pick<Entry, "workspaceId" | "orderId">) => {
    const id = row.orderId;
    if (!id) return "—";
    const allowed = () => row.workspaceId === session.currentWorkspaceId && host.canAccess("rental", RENTAL_ORDER_PAGES.orderDetail.permissions);
    return allowed() ? <Button type="link" disabled={locked} onClick={() => {
      check();
      if (allowed()) host.navigate(resolveCorePageLocation(host.pages, rentalOrderLocation(id)) + "?tab=finance");
    }}>{id}</Button> : id;
  };
  const posted = paymentKey && rows.find(row => row.entryType === "payment" && row.idempotencyKey === paymentKey);
  const receipt = selectedDebt ? maturities.get(selectedDebt) : undefined;
  const reversal = props.reversal?.customerId === customerId ? props.reversal : undefined;
  const shown = rows.filter(row => section === "all" || (section === "debts" ? isDebt(row)
    : ["payment", "payment_allocation", "payment_reversal", "allocation_reversal"].includes(row.entryType)));
  const actions = (row: Entry) => {
    if (row.entryType === "payment") return <>
      <Button type="link" disabled={locked} onClick={() => { check(); setPaymentKey(row.idempotencyKey); setSection("payments"); }}>{t("原回款")}</Button>
      <Button type="link" disabled={!props.canReverse || locked || payment.blocked} onClick={() => { check(true); props.onReverse(row); }}>{t("冲销回款")}</Button>
    </>;
    if (!isDebt(row)) return null;
    if (!ownDebt(row)) return t("请在原空间核对到期日");
    const recorded = maturities.get(row.id);
    return <ActionButton variant="secondary" disabled={locked} onAction={() => inspectDebt(row)}
      label={recorded ? at(recorded.dueAt) : t(recorded === null ? "尚未核定到期日" : "核对到期日")} />;
  };
  const balance = (value: number | undefined, currency: string) => typeof value === "number" && Number.isFinite(value)
    ? formatRentalMoney(value, currency) : t("待核实");
  const details = (row: Entry) => <RecordFacts items={[
    { key: "id", label: t("流水号"), value: row.id, wide: true },
    { key: "operation", label: t("原操作号"), value: row.idempotencyKey, wide: true },
    { key: "workspace", label: t("经营空间"), value: row.workspaceId || "—", wide: true },
    { key: "reservedAfter", label: t("占用后余额"), value: balance(row.reservedAfter, row.currency) },
    { key: "receivableAfter", label: t("应收后余额"), value: balance(row.receivableAfter, row.currency) },
    { key: "reason", label: t("原因"), value: row.reason, wide: true },
    { key: "operator", label: t("操作人"), value: row.operator || "—" },
    { key: "recorded", label: t("登记时间"), value: at(row.createdAt) }
  ]} />;
  return <ListSection title={t("授信账务流水")} style={{ marginTop: "var(--rental-layout-section-gap)" }}
    extra={writable && <Button type="primary" disabled={locked || payment.blocked || account.currency !== "CNY" || !(account.receivableAmount > 0)}
      onClick={() => { check(true); setEditor({ kind: "payment", ledger: rows, account }); }}>{t("登记企业回款")}</Button>}>
    <Segmented value={section} onChange={value => setSection(String(value))} options={[
      { value: "all", label: t("全部") }, { value: "debts", label: t("原债权") }, { value: "payments", label: t("回款与核销") },
    ]} />
    <p className="muted">{t("时区")} · <bdi translate="no" dir="ltr">{Intl.DateTimeFormat().resolvedOptions().timeZone}</bdi></p>
    {notice && <Alert type="warning" title={notice} />}
    {writable && (payment.unavailable || maturity.unavailable) && <Alert type="warning" title={t("无法可靠保存原操作")} />}
    {(payment.otherOwner || maturity.otherOwner) && <Alert type="warning" title={t("本企业有待核操作，请由原经办人在原空间核对。")}/>}
    {payment.pending && !busy && <Alert type="warning" title={t("原回款登记待核，勿重复登记")} description={payment.pending.key}
      action={<ActionButton label={t("核对原回款")} disabled={locked || payment.unavailable} onAction={recoverPayment} />} />}
    {maturity.pending && !busy && <Alert type="warning" title={t("原债权到期核定待核")} description={[maturity.pending.ledgerId, maturity.pending.key].join(" · ")}
      action={<ActionButton label={t("读取原核定收据")} disabled={locked || maturity.unavailable} onAction={recoverMaturity} />} />}
    {section === "payments" && <Alert type="info" title={t("企业总回款只登记一次。应收变化按各原订单核销及冲销流水核对。")}/>}
    {section === "payments" && posted && <RecordFacts items={[
      { key: "id", label: t("原企业回款号"), value: posted.id },
      { key: "operation", label: t("原操作号"), value: posted.idempotencyKey },
      { key: "amount", label: t("企业回款"), value: formatRentalMoney(posted.amount, posted.currency) },
      { key: "at", label: t("发生时间"), value: at(posted.occurredAt) },
      { key: "reason", label: t("到账凭证与登记原因"), value: posted.reason },
      { key: "reversal", label: t("回款冲销"), value: <ActionButton variant="secondary" label={t("读取原冲销收据")}
        disabled={locked} onAction={() => inspectReversal(posted)} /> },
    ]} />}
    {section !== "payments" && receipt && <RecordFacts items={[
      { key: "id", label: t("原债权流水号"), value: receipt.ledgerId }, { key: "order", label: t("原订单"), value: receipt.orderId },
      { key: "due", label: t("核定到期时点"), value: at(receipt.dueAt) }, { key: "basis", label: t("原合同或账单引用"), value: receipt.basisRef },
      { key: "reason", label: t("核定原因"), value: receipt.reason }, { key: "actor", label: t("核定人"), value: receipt.recordedBy },
      { key: "at", label: t("登记时间"), value: at(receipt.recordedAt) }, { key: "operation", label: t("原操作号"), value: receipt.idempotencyKey },
    ]} />}
    <Table<Entry> size="small" rowKey="id" dataSource={shown} pagination={{ defaultPageSize: 20 }} scroll={{ x: 1160 }}
      toolbarAction={toggle} compactRow={compact ? row => <RecordDetailStack>
        <RecordFacts items={[
          { key: "type", label: t("业务类型"), value: t(creditEntryLabel[row.entryType]) },
          { key: "at", label: t("发生时间"), value: at(row.occurredAt) },
          { key: "amount", label: t("发生金额"), value: formatRentalMoney(row.amount, row.currency) },
          { key: "reserved", label: t("占用变化"), value: formatRentalMoney(row.reservedDelta, row.currency) },
          { key: "receivable", label: t("应收变化"), value: formatRentalMoney(row.receivableDelta, row.currency) },
          { key: "order", label: t("原订单"), value: showOrder(row), wide: true },
          { key: "action", label: t("操作"), value: actions(row) ?? "—", wide: true }
        ]} />
        <RecordDisclosure title={t("原账明细")}>{details(row)}</RecordDisclosure>
      </RecordDetailStack> : undefined}
      expandable={compact ? undefined : { expandedRowRender: details }}
      refreshing={refreshing} onRefresh={() => perform(async () => { await Promise.all([reloadAccount(), reloadLedger()]); setMaturities(new Map()); })}
      columns={[
        { title: t("业务类型"), render: (_, row) => <DataTableText primary={t(creditEntryLabel[row.entryType])} secondary={row.id} /> },
        { title: t("发生时间"), render: (_, row) => at(row.occurredAt) },
        { title: t("发生金额"), render: (_, row) => formatRentalMoney(row.amount, row.currency) },
        { title: t("占用变化"), render: (_, row) => formatRentalMoney(row.reservedDelta, row.currency) },
        { title: t("应收变化"), render: (_, row) => formatRentalMoney(row.receivableDelta, row.currency) },
        { title: t("原订单"), render: (_, row) => <DataTableText primary={showOrder(row)} secondary={row.workspaceId} /> },
        { title: t("原因"), dataIndex: "reason" }, { title: t("操作人"), render: (_, row) => row.operator || "—" },
        { title: t("操作"), fixed: "end", render: (_, row) => actions(row) },
      ]} />
    {reversal && <Drawer open destroyOnHidden title={t("企业回款冲销收据")} size={800} onClose={() => props.showReversal()}>
      <RecordFacts items={[
        { key: "company", label: t("企业会员"), value: company },
        { key: "payment", label: t("原企业回款号"), value: reversal.paymentId },
        { key: "id", label: t("回款冲销流水号"), value: reversal.reversalId },
        { key: "amount", label: t("回款冲销"), value: formatRentalMoney(reversal.amount, reversal.currency) },
        { key: "basis", label: t("冲销依据引用"), value: reversal.basisRef },
        { key: "reason", label: t("冲销原因"), value: reversal.reason },
        { key: "actor", label: t("操作人"), value: reversal.recordedBy },
        { key: "time", label: t("登记时间"), value: at(reversal.recordedAt) },
        { key: "operation", label: t("原操作号"), value: reversal.idempotencyKey },
      ]} />
      <ListSection title={t("逐单核销冲销")}>
        <Table<Reversal["allocations"][number]> size="small" rowKey="allocationId" dataSource={reversal.allocations}
          pagination={{ defaultPageSize: 10 }} scroll={{ x: 760 }} toolbarAction={toggle}
          compactRow={compact ? row => <RecordFacts items={[
            { key: "order", label: t("原订单"), value: showOrder(row), wide: true },
            { key: "workspace", label: t("经营空间"), value: row.workspaceId, wide: true },
            { key: "allocation", label: t("原核销流水号"), value: row.allocationId, wide: true },
            { key: "reversal", label: t("核销冲销流水号"), value: row.reversalId, wide: true },
            { key: "amount", label: t("应收恢复金额"), value: formatRentalMoney(row.amount, reversal.currency) }
          ]} /> : undefined} columns={[
            { title: t("原订单"), render: (_, row) => <DataTableText primary={showOrder(row)} secondary={row.workspaceId} /> },
            { title: t("原核销流水号"), dataIndex: "allocationId" },
            { title: t("核销冲销流水号"), dataIndex: "reversalId" },
            { title: t("应收恢复金额"), render: (_, row) => formatRentalMoney(row.amount, reversal.currency) },
          ]} />
      </ListSection>
    </Drawer>}
    {editor && writable && (!blocked || busy) && <CorporateCreditEditor company={company}
      account={editor.kind === "payment" ? editor.account : account} debt={editor.kind === "maturity" ? editor.debt : undefined}
      disabled={locked || blocked} onSave={save} close={() => setEditor(undefined)} />}
  </ListSection>;
}
