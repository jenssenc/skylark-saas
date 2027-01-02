/** 原协议、外部权属及实物交接分别读取。仅通过当前宿主批准的原页面回查，不把预计到货当成库存。 */
import { corePageKey, resolveCorePageLocation, type CorePageLocation } from "@rental-os/core-contracts";
import { useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, Button, ListSection, RecordDetailStack, RecordDisclosure, RecordFacts } from "@rental-os/platform-admin/ui";
import type { PartnerAgreement, PartnerReceipt } from "@rental-os/rental-core";
import { assetExitLocation, assetPeriodLocation, rentalAssetLocation, RENTAL_CATALOG_PAGES } from "../catalog/pages";
import { exitTypes } from "../catalog/AssetExitEditor";
import { exitConflictLabels } from "../catalog/AssetExitDetails";
import { partnerActions } from "./partner-messages";
import { PartnerTermsFacts } from "./PartnerTerms";
import type { BeginPartnerEdit, PartnerEdit } from "./PartnerEditor";
import type { PartnerWork } from "./usePartnerOperation";

export type RecordProps = { agreement: PartnerAgreement; work: PartnerWork; edit: BeginPartnerEdit };
export function partnerConflictLabel(item: PartnerAgreement["conflicts"][number]) {
  if (!item.poolOnly) return exitConflictLabels[item.code] ?? "待核实";
  if (item.code === "in_use") return "同池有实物在租，所属批次待核";
  if (item.code === "reservation") return "同池有预订，未指定本件";
  if (item.code === "work_order") return "同池有养护工单，未指定本批";
  if (item.code === "disposition") return "同池有归还处置，未指定本批";
  return "同池有未完业务，归属待核";
}
export function PartnerButton({ work, edit, target }: Pick<RecordProps, "work" | "edit"> & { target: PartnerEdit }) {
  const { t } = useLocale();
  if (!work.allowed(target.action)) return null;
  return <Button disabled={work.disabled} onClick={() => edit(target)}>{t(partnerActions[target.action])}</Button>;
}
export function SourceLink({ work, to, label, query }: {
  work: PartnerWork; to: CorePageLocation; label: string; query?: Record<string, string>;
}) {
  const host = useCorePageHost();
  const page = host.pages.get(corePageKey(to.coreId, to.pageId));
  if (!page || !host.canAccess(to.coreId, page.definition.permissions)) return null;
  return <Button type="link" disabled={work.busy} onClick={() => {
    work.check();
    if (host.canAccess(to.coreId, page.definition.permissions)) host.navigate(resolveCorePageLocation(host.pages, to)
      + (query ? "?" + new URLSearchParams(query) : ""));
  }}>{label}</Button>;
}
export function PartnerTarget({ work, target, month }: { work: PartnerWork; target: PartnerReceipt["target"]; month?: string }) {
  const { t } = useLocale();
  const to = target.kind === "asset" ? rentalAssetLocation(target.id) : { coreId: "rental", pageId: RENTAL_CATALOG_PAGES.operatingLotDetail.id, params: { lotId: target.id } };
  return <>{t(target.kind === "asset" ? "单件" : "经营批次")} · {target.id} · {t("修订")} {target.revision}
    <SourceLink work={work} to={to} label={t("查看原件")} />
    <SourceLink work={work} to={assetPeriodLocation(target.kind, target.id)} query={month ? { month } : undefined} label={t("经营核对")} />
  </>;
}
export function AgreementVersions({ agreement, work, edit }: RecordProps) {
  const { t } = useLocale();
  const actions = { work, edit };
  const current = agreement.status;
  return <RecordDetailStack>
    <ListSection title={t("协议与版本")} extra={<>
      {current === "draft" && agreement.terms.fee && <><PartnerButton {...actions} target={{ action: "draft" }} />
        <PartnerButton {...actions} target={{ action: "activate" }} /></>}
      {current === "active" && <>{!agreement.recalledAt && <PartnerButton {...actions} target={{ action: "extend" }} />}
        <PartnerButton {...actions} target={{ action: "recall" }} /></>}
      {current !== "terminated" && <PartnerButton {...actions} target={{ action: "terminate" }} />}
    </>}>
      <PartnerTermsFacts terms={agreement.terms} />
      {agreement.versions.map(version => <RecordDisclosure key={version.revision}
        title={[t(partnerActions[version.action]), t("修订"), version.revision, version.recordedAt].join(" · ")}>
        <RecordFacts items={[
          { key: "confirmation", label: t("双方确认依据"), value: version.counterpartyConfirmation },
          { key: "evidence", label: t("本次操作凭证"), value: version.evidenceReference }
        ]} />
        <PartnerTermsFacts terms={version.terms} />
      </RecordDisclosure>)}
    </ListSection>
    <ListSection title={t("可见办理历史")}>
      {agreement.history.map(row => <RecordDisclosure key={row.revision} title={[row.revision, t(partnerActions[row.action]), row.recordedAt].join(" · ")}>
        <RecordFacts items={[
          { key: "actor", label: t("经办人"), value: row.recordedBy }, { key: "reason", label: t("办理原因"), value: row.reason },
          { key: "evidence", label: t("本次操作凭证"), value: row.evidenceReference, wide: true }
        ]} />
      </RecordDisclosure>)}
    </ListSection>
  </RecordDetailStack>;
}
export function PartnerAssets({ agreement, work, edit, receiving, receiptId, showAll }: RecordProps & {
  receiving: boolean; receiptId: string | null; showAll(): void;
}) {
  const { t } = useLocale();
  const actions = { work, edit };
  const active = agreement.status === "active";
  const receipts = receiptId === null ? agreement.receipts : agreement.receipts.filter(row => row.id === receiptId);
  return <RecordDetailStack>
    <ListSection title={t(receiving ? "接收与退回" : "合作实物")} extra={receiving && active && !agreement.recalledAt &&
      <PartnerButton {...actions} target={{ action: "receive" }} />}>
      <Alert type="info" title={t("合作实物以已核原接收为准。预计数量不计为现货。")} />
      <RecordFacts items={[
        { key: "expected", label: t("预计到货时间"), value: agreement.terms.expectedAt },
        { key: "plan", label: t("计划数量"), value: agreement.plannedQuantity },
        { key: "in", label: t("累计接收"), value: agreement.receivedQuantity },
        { key: "out", label: t("已签收退回"), value: agreement.returnedQuantity }
      ]} />
      {!agreement.receipts.length && <p>{t("本协议暂无实际接收")}</p>}
      {receiptId !== null && <Alert type={receipts.length ? "info" : "warning"}
        title={t(receipts.length ? "上方为协议合计，下方仅列所选接收" : "当前协议中查不到所选接收")}
        action={<Button onClick={showAll}>{t("查看全部接收")}</Button>} />}
    </ListSection>
    {receipts.map(receipt => {
      const conflicts = agreement.conflicts.filter(row => row.receiptId === receipt.id);
      const handovers = agreement.handovers.filter(row => row.receiptId === receipt.id);
      return <ListSection key={receipt.id} title={t("原接收编号") + " · " + receipt.id} extra={<>
        {receiving && active && !agreement.recalledAt && !receipt.acceptedAt && !receipt.recalledAt && !receipt.returns.length
          && <PartnerButton {...actions} target={{ action: "inspect", receipt }} />}
        {!receiving && active && <PartnerButton {...actions} target={{ action: "recall", receipt }} />}
      </>}>
        <RecordFacts items={[
          { key: "target", label: t("经营对象"), value: <PartnerTarget work={work} target={receipt.target} />, wide: true },
          { key: "qty", label: t("本次接收"), value: receipt.quantity }, { key: "at", label: t("实际到货时点"), value: receipt.receivedAt },
          { key: "recorded", label: t("登记时间"), value: receipt.recordedAt },
          { key: "check", label: t("验收发生时点"), value: receipt.acceptedAt ?? t("到货待验收") },
          ...(receipt.replacesReceiptId ? [{ key: "replacement", label: t("替换的原接收"), value: receipt.replacesReceiptId }] : []),
          ...(receipt.replacesAgreement && receipt.replacesReceiptId ? [{ key: "prior", label: t("原合作协议"), wide: true,
            value: <>{receipt.replacesAgreement.id} · {t("修订")} {receipt.replacesAgreement.revision}
              <SourceLink work={work} to={{ coreId: "rental", pageId: "partner-agreement", params: { agreementId: receipt.replacesAgreement.id } }}
                query={{ tab: "receipts", receiptId: receipt.replacesReceiptId }} label={t("查看原件")} /></> }] : []),
          ...(receipt.recalledAt ? [{ key: "recall", label: t("召回生效时点"), value: receipt.recalledAt }] : []),
          { key: "conflicts", label: t("冲突"), value: conflicts.map(item => t(partnerConflictLabel(item))).join(" · ") || t("本次未返回未完冲突"), wide: true }
        ]} />
        {receiving && receipt.receiptReferences.map(source => <RecordDisclosure key={source.claimId} title={t("原接收份额编号") + " · " + source.claimId}>
          <RecordFacts items={[
            { key: "line", label: t("原取得行"), value: source.acquisitionId + " · " + source.lineId, wide: true },
            { key: "receipt", label: t("原接收编号"), value: source.receiptId },
            { key: "revision", label: t("原凭证修订"), value: source.revision }, { key: "quantity", label: t("数量"), value: source.quantity }
          ]} />
          <SourceLink work={work} to={{ coreId: "rental", pageId: RENTAL_CATALOG_PAGES.acquisitionDetail.id, params: { acquisitionId: source.acquisitionId } }}
            query={{ claimId: source.claimId }} label={t("查看原件")} />
        </RecordDisclosure>)}
        {handovers.map(row => {
          const original = receipt.returns.find(item => item.exitId === row.exitId && item.exitRevision === row.exitRevision);
          const reentry = agreement.history.find(event => event.action === "reenter" && event.exitId === row.exitId);
          const ownership = agreement.ownershipChanges?.find(change => change.exitId === row.exitId);
          return <RecordDisclosure key={row.exitId} title={[t(exitTypes[row.type]), row.quantity, t(row.awaitingAcknowledgement ? "待合作方签收"
            : original ? "已退回签收" : row.type === "return_to_owner" ? "待核实" : "其他授权处置")].join(" · ")}>
            <RecordFacts items={[
              { key: "exit", label: t("原处置交接"), value: <>{row.exitId} · {t("修订")} {row.exitRevision}
                <SourceLink work={work} to={assetExitLocation(row.exitId)} label={t("查看原件")} /></>, wide: true },
              { key: "handed", label: t("交接时间"), value: row.handedOverAt }, { key: "recorded", label: t("登记时间"), value: row.recordedAt },
              { key: "place", label: t("地点"), value: row.locationId }, { key: "remaining", label: t("剩余数量"), value: row.remainingQuantity },
              ...(original ? [{ key: "condition", label: t("实物状态与差异"), value: original.condition },
                { key: "evidence", label: t("本次操作凭证"), value: original.evidenceReference },
                { key: "files", label: t("签收附件引用"), value: original.attachmentReferences.join(" · ") || "—", wide: true }] : [])
            ]} />
            {receiving && row.type === "return_to_owner" && row.awaitingAcknowledgement && !original && <PartnerButton {...actions} target={{ action: "return", handover: row }} />}
            {reentry && <RecordFacts items={[{ key: "number", label: t("新资产编号"), value: <>{reentry.reenteredAssetNo}
              {reentry.reenteredAssetId && <SourceLink work={work} to={rentalAssetLocation(reentry.reenteredAssetId)} label={t("查看原件")} />}</> },
              { key: "registered", label: t("登记时间"), value: reentry.recordedAt }]} />}
            {ownership && <RecordFacts items={[
              { key: "method", label: t("权属变更方式"), value: t(ownership.basis.type === "purchase" ? "转为自购" : "转入另一份合作协议") },
              { key: "effective", label: t("权属生效时间"), value: ownership.effectiveAt },
              { key: "target", label: t("后继实物"), value: <PartnerTarget work={work} target={ownership.target} />, wide: true },
              { key: "basis", label: t("后继依据与修订"), wide: true, value: ownership.basis.type === "purchase"
                ? ownership.basis.claims.map(item => <div key={item.claimId}>{item.claimId} · {t("修订")} {item.revision}</div>)
                : <>{ownership.basis.agreementId} · {t("修订")} {ownership.basis.agreementRevision}
                  <SourceLink work={work} to={{ coreId: "rental", pageId: "partner-agreement", params: { agreementId: ownership.basis.agreementId } }}
                    query={{ tab: "receipts", receiptId: ownership.basis.receiptId }} label={t("查看原件")} /></> },
              { key: "confirmation", label: t("双方确认依据"), value: ownership.counterpartyConfirmation },
              { key: "proof", label: t("权属变更凭证"), value: ownership.evidenceReference }
            ]} />}
            {receiving && active && original && !reentry && receipt.target.kind === "asset" && !row.awaitingAcknowledgement
              && !ownership && !agreement.receipts.some(other => other.replacesReceiptId === receipt.id)
              && <PartnerButton {...actions} target={{ action: "reenter", receipt, handover: row }} />}
          </RecordDisclosure>;
        })}
      </ListSection>;
    })}
  </RecordDetailStack>;
}
