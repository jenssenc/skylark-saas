/** 仅出具本合作方当月已确认的资料。结算单和明细分开列，避免每个接收行重复计算整单实付。 */
import { useLayoutEffect, useRef, useState } from "react";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, downloadCsv, ListSection, RecordDetailStack, RecordDisclosure, RecordFacts } from "@rental-os/platform-admin/ui";
import { PARTNER_EXPORT, type PartnerStatement } from "@rental-os/rental-core";
import { paymentStates } from "./partner-messages";
import type { RecordProps } from "./PartnerRecords";
import { PartnerAmount, partnerTime } from "./PartnerTerms";

type Props = Pick<RecordProps, "work" | "agreement"> & { month: string };
export function PartnerStatementExport({ work, agreement, month }: Props) {
  const { t, locale } = useLocale();
  const [preview, setPreview] = useState<PartnerStatement>();
  const [pending, setPending] = useState(false);
  const active = useRef(false);
  useLayoutEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const mayExport = () => work.seeSettlement() && work.has(PARTNER_EXPORT);
  const check = (value: PartnerStatement) => {
    if (!active.current || !work.seeSettlement() || value.revision !== agreement.revision || value.agreementId !== agreement.id
      || value.operatorId !== agreement.operatorId || value.partnerName !== agreement.partnerName || value.month !== month
      || value.agreementNo !== agreement.agreementNo || value.currency !== agreement.terms.currency || !value.settlements.length)
      throw new Error(t("合作协议或原件已变化，请重新核对"));
  };
  const mode = (value: PartnerStatement) => t(value.mode === "share" ? "托管分成" : "固定租入费");
  const load = async (source?: PartnerStatement) => {
    if (pending || work.busy || source && (!source.canExport || !mayExport())) return;
    setPending(true);
    setPreview(undefined);
    try {
      const value = await work.protect(() => source ? work.api.exportStatement(source)
        : work.api.statement(agreement.id, agreement.operatorId, month));
      check(value);
      if (source) {
        if (!mayExport() || !value.canExport || value.previewToken !== source.previewToken)
          throw new Error(t("合作协议或原件已变化，请重新核对"));
        // 只从导出响应选取对外字段。预览凭据、内部订单、账户、来源证据均不进入文件。
        downloadCsv(["partner", value.agreementId, month, value.revision].join("-"), [
          [t("合作主体"), t("合作协议号"), t("原协议修订"), t("结算月份"), t("营业时区"), t("币种"), t("结算条款")],
          [value.partnerName, value.agreementNo, value.revision, month, value.zone, value.currency, mode(value)], [],
          [t("原对账单"), t("结算条款修订"), t("确认时间"), t("本次应付差额"), t("累计实付"), t("待支付或追回"), t("付款状态")],
          ...value.settlements.map(bill => [bill.id, bill.termsRevision, bill.confirmedAt, bill.difference,
            bill.paid ?? t("无实付凭证"), bill.outstanding, t(paymentStates[bill.paymentStatus])]), [],
          [t("原对账单"), t("结算行号"), t("原接收编号"), t("实际到货时点"), t("经营对象"), t("原接收实物"), t("原接收修订"),
            t("数量"), t("原费用基数"), t("实际扣项"), t("应付金额"), t("已确认累计"), t("本次应付差额"),
            t("本行实付"), t("本行待支付或追回"), t("付款状态"), t("状态")],
          ...value.settlements.flatMap(bill => bill.lines.map(line => [bill.id, line.id, line.receiptId, line.receivedAt,
            t(line.kind === "asset" ? "单件资产" : "经营批次"), line.target.id, line.target.revision, line.quantity, line.base,
            line.deductions, line.payable, line.previouslyConfirmed, line.difference, line.paid ?? t("无实付凭证"),
            line.outstanding, t(paymentStates[line.paymentStatus]), t(line.disputed ? "本行争议中" : "本行已确认")]))
        ]);
      }
      setPreview(value);
    } finally { if (active.current) setPending(false); }
  };
  const money = (value: number | null) => <PartnerAmount value={value} currency={agreement.terms.currency} />;
  return <ListSection title={t("合作方对账资料")} extra={<ActionButton variant="secondary" label={t("预览已确认行")}
    pending={pending} disabled={work.busy} onAction={() => load()} />}>
    {preview && work.seeSettlement() && <RecordDetailStack>
      <Alert type="info" title={[preview.partnerName, preview.agreementNo, month, preview.zone, mode(preview), preview.currency].join(" · ")}
        description={t("仅含本月已确认行。每次追加按差额核对，单据合计与分行实付请勿重复相加。")}/>
      {preview.settlements.map(bill => <RecordDisclosure key={bill.id} title={[bill.id, t(paymentStates[bill.paymentStatus])].join(" · ")}>
        <RecordFacts items={[
          { key: "version", label: t("结算条款修订"), value: bill.termsRevision },
          { key: "time", label: t("确认时间"), value: partnerTime(bill.confirmedAt, preview.zone, locale) },
          { key: "delta", label: t("本次应付差额"), value: money(bill.difference) },
          { key: "paid", label: t("累计实付"), value: bill.paid === null ? t("无实付凭证") : money(bill.paid) },
          { key: "due", label: t("待支付或追回"), value: money(bill.outstanding) }
        ]} />
        {bill.lines.map(line => <RecordFacts key={line.id} items={[
          { key: "line", label: t("结算行号"), value: line.id }, { key: "receipt", label: t("原接收编号"), value: line.receiptId },
          { key: "kind", label: t("经营对象"), value: t(line.kind === "asset" ? "单件资产" : "经营批次") },
          { key: "target", label: t("原接收实物"), value: line.target.id },
          { key: "revision", label: t("原接收修订"), value: line.target.revision },
          { key: "qty", label: t("数量"), value: line.quantity },
          { key: "at", label: t("实际到货时点"), value: partnerTime(line.receivedAt, preview.zone, locale) },
          { key: "base", label: t("原费用基数"), value: money(line.base) },
          { key: "deductions", label: t("实际扣项"), value: line.deductions === null ? "—" : money(line.deductions) },
          { key: "total", label: t("应付金额"), value: money(line.payable) },
          { key: "prior", label: t("已确认累计"), value: money(line.previouslyConfirmed) },
          { key: "delta", label: t("本次应付差额"), value: money(line.difference) },
          { key: "paid", label: t("本行实付"), value: line.paid === null ? t("无实付凭证") : money(line.paid) },
          { key: "balance", label: t("本行待支付或追回"), value: money(line.outstanding) },
          { key: "payment", label: t("付款状态"), value: t(paymentStates[line.paymentStatus]) },
          { key: "status", label: t("状态"), value: t(line.disputed ? "本行争议中" : "本行已确认") }
        ]} />)}
      </RecordDisclosure>)}
      {preview.canExport && mayExport() && <ActionButton label={t("导出本次对账资料")} disabled={pending || work.busy} onAction={() => load(preview)} />}
    </RecordDetailStack>}
  </ListSection>;
}
