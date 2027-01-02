/** 冻结报价与已签发保单分别展示原版本。金额缺失待核，原条款始终作为文本显示。 */
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, ListSection, RecordDetailStack, RecordDisclosure, RecordFacts, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { formatRentalMoney } from "@rental-os/rental-core";
import type { InsuranceOffer, InsurancePolicy, InsuranceProduct, InsuranceSourceReview, RentalInsuranceView } from "@rental-os/rental-core/clients/staff";
import { insuranceCaseTime } from "./InsuranceClaimCaseFacts";
import { detailResourceLabels, detailStatusLabels } from "./orderDetailPresentation";
import { insuranceSourceReviewFor } from "./useInspectionClaimInsurance";
import { insuranceSourceDifferences, insuranceSourceGaps, useInsuranceText } from "./inspection-claim-insurance-messages";

const sourceStates: Record<string, string> = { ...detailStatusLabels, ...detailResourceLabels };

export function InsuranceSourceReviewFacts({ value }: { value: RentalInsuranceView }) {
  const { t } = useInsuranceText(), { locale } = useLocale(), { compact, toggle } = useCompactList();
  if (value.sourceReview === undefined)
    return <Alert type="info" title={t("本记录未提供来源对照明细，原依据是否变化待核。")} />;
  const review = insuranceSourceReviewFor(value);
  if (!review) return <Alert type="warning" title={t("原保障与当前订单的对照依据待核，请重读原件。")} />;
  const at = (time: string) => insuranceCaseTime(time) ?? t("待核实");
  const quantity = (n: number | null | undefined) => n != null && Number.isSafeInteger(n) && n >= 0 ? n.toLocaleString(locale) : t("待核实");
  const subject = (item: InsuranceSourceReview["subjectChanges"][number]["original"], state: InsuranceSourceReview["subjectChanges"][number]["originalState"]) => item
    ? <RecordFacts items={[
      { key: "line", label: t("原订单行"), value: item.orderLineId, wide: true },
      { key: "allocation", label: t("原分配"), value: item.allocationId ?? "—", wide: true },
      { key: "model", label: t("型号"), value: item.itemGroupId, wide: true },
      { key: "asset", label: t("原资产"), value: item.assetId ?? "—", wide: true },
      { key: "quantity", label: t("标的数量"), value: quantity(item.quantity) },
      { key: "active", label: t("仍有效份额"), value: quantity(state?.activeQuantity) },
      { key: "status", label: t("原件状态"), value: t(state ? sourceStates[state.status] ?? "待核实" : "待核实") }
    ]} /> : <span>{t("该版未列此标的")}</span>;
  return <RecordDetailStack>
    {review.status === "unavailable" ? <Alert type="warning" title={t("原订单对照未能完整核实，请核对缺证项。")} />
      : review.originalSourceVersion !== review.currentSourceVersion && <Alert type="warning" title={t({
        policy: "已核实原保单依据与当前订单存在变化，保障仍按原保单查阅。",
        request: "已核实原申请依据与当前订单存在变化，原结果继续按原申请核对。",
        draft: "已核实原草稿依据与当前订单存在变化，请重新核对本次草稿。"
      }[review.basis])} />}
    <RecordDisclosure title={t("原保障与当前订单依据")}><RecordDetailStack>
      <p>{t("对照仅适用于所列原依据，保障、批改结果及收退沿原保单和原回执核对。")}</p>
      <RecordFacts items={[
        { key: "basis", label: t("原对照依据"), value: t({ policy: "已签发保单依据", request: "原申请依据", draft: "原冻结草稿依据" }[review.basis]) },
        { key: "status", label: t("来源对照状态"), value: t(review.status === "compared" ? "原对照证据完整" : "原对照缺证待核") },
        { key: "request", label: t("原保险申请号"), value: review.requestId ?? "—", wide: true },
        { key: "original", label: t("原订单来源摘要"), value: review.originalSourceVersion, wide: true },
        { key: "current", label: t("当前订单来源摘要"), value: review.currentSourceVersion ?? t("待核实"), wide: true },
        { key: "before", label: t("原依据租期（UTC）"), value: at(review.rentalPeriod.original.startAt) + " → " + at(review.rentalPeriod.original.endAt), wide: true },
        { key: "after", label: t("当前订单租期（UTC）"), value: review.rentalPeriod.current
          ? at(review.rentalPeriod.current.startAt) + " → " + at(review.rentalPeriod.current.endAt) : t("待核实"), wide: true },
        { key: "differences", label: t("已提供的变化项"), value: review.differences.length
          ? review.differences.map(code => t(insuranceSourceDifferences[code] ?? "待核实")).join(" · ")
          : t(review.status === "unavailable" ? "对照缺证，尚不能核实是否存在变化。" : "原对照未列差异"), wide: true }
      ]} />
      {!!review.gaps.length && <Alert type="warning" title={review.gaps.map(code => t(insuranceSourceGaps[code] ?? "待核实")).join(" · ")} />}
      {!!review.subjectChanges.length && <ListSection title={t("原标的与当前份额变化")} extra={toggle}>
        <Table dataSource={review.subjectChanges} pagination={false} scroll={{ x: "max-content" }}
          rowKey={row => JSON.stringify([row.original?.kind, row.original?.orderLineId, row.original?.allocationId,
            row.current?.kind, row.current?.orderLineId, row.current?.allocationId])}
          compactRow={compact ? row => <RecordFacts items={[
            { key: "original", label: t("原依据标的"), value: subject(row.original, row.originalState), wide: true },
            { key: "current", label: t("当前订单标的"), value: subject(row.current, row.currentState), wide: true }
          ]} /> : undefined} columns={[
            { title: t("原依据标的"), render: (_, row) => subject(row.original, row.originalState) },
            { title: t("当前订单标的"), render: (_, row) => subject(row.current, row.currentState) }
          ]} />
      </ListSection>}
    </RecordDetailStack></RecordDisclosure>
  </RecordDetailStack>;
}

export function InsuranceProductFacts({ product }: { product: InsuranceProduct }) {
  const { t } = useInsuranceText();
  const at = (value: string) => insuranceCaseTime(value) ?? t("待核实");
  const subjectKinds = { serialized: "按序列号实物", quantity: "按数量实物", order_line: "原订单行" };
  return <RecordDetailStack><p>{t("原件时间统一换算为 UTC，保留原小数精度。")}</p><RecordFacts items={[
    { key: "name", label: t("保险产品"), value: product.name },
    { key: "insurer", label: t("保险人"), value: product.insurer.name + " · " + product.insurer.id },
    { key: "id", label: t("原产品与版本"), value: product.productId + " · " + product.productVersion, wide: true },
    { key: "terms", label: t("原条款与版本"), value: product.termsVersion },
    { key: "hash", label: t("条款摘要"), value: product.termsHash, wide: true },
    { key: "regions", label: t("原产品适用区域"), value: product.regions.join(" · "), wide: true },
    { key: "categories", label: t("原产品适用品类"), value: product.categoryCodes.join(" · "), wide: true },
    { key: "models", label: t("原产品限定商品"), value: product.itemGroupIds.length ? product.itemGroupIds.join(" · ") : t("未限定具体商品"), wide: true },
    { key: "subjects", label: t("原产品标的类型"), value: product.subjectKinds.map(kind => t(subjectKinds[kind])).join(" · ") },
    { key: "validity", label: t("原产品有效期间（UTC）"), value: at(product.validFrom) + " → " + at(product.validTo), wide: true },
    { key: "amend", label: t("原产品批改许可"), value: t(product.changeSupported ? "允许" : "不允许") },
    { key: "cancel", label: t("原产品退保许可"), value: t(product.cancellationSupported ? "允许" : "不允许") }
  ]} /><p>{t("产品适用条件不替代保险人原资格结论，也不改写已签发保单。")}</p>
    <RecordDisclosure title={t("条款原文")}><p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{product.terms}</p></RecordDisclosure></RecordDetailStack>;
}

export function InsuranceCoverageFacts({ value }: { value: InsuranceOffer | InsurancePolicy }) {
  const { t } = useInsuranceText(), { locale } = useLocale(), { compact, toggle } = useCompactList();
  const at = (value: string | null) => insuranceCaseTime(value) ?? t("待核实");
  const money = (n: unknown) => typeof n === "number" && Number.isFinite(n) && value.currency ? formatRentalMoney(n, value.currency) : t("待核实");
  const parties = ["policyholder", "insured", "beneficiary"] as const;
  const labels = { policyholder: "投保人", insured: "被保险人", beneficiary: "受益人" };
  const eligibility = { region: "区域资格", subject: "标的资格", parties: "主体资格", period: "期间资格", pre_existing_risk: "既有风险与事故" };
  return <RecordDetailStack><InsuranceProductFacts product={value.product} />
    <RecordFacts items={[
      ...parties.map(key => ({ key, label: t(labels[key]), value: value[key].label + " · " + value[key].id + " · " + value[key].version, wide: true })),
      { key: "region", label: t("保险区域"), value: value.region },
      { key: "from", label: t("承保开始（UTC）"), value: at(value.coverageFrom) },
      { key: "to", label: t("承保结束（UTC）"), value: at(value.coverageTo) },
      { key: "premium", label: t("原保费报价"), value: money(value.premium) },
      { key: "sumInsured", label: t("原保险金额"), value: money(value.sumInsured) },
      { key: "deductible", label: t("原免赔额"), value: money(value.deductible) },
      { key: "evidence", label: t("原依据"), value: value.evidenceReference, wide: true },
      ...("offerId" in value ? [
        { key: "quote", label: t("保险人原报价号"), value: value.quoteReference },
        { key: "expires", label: t("冻结报价有效至（UTC）"), value: at(value.expiresAt) },
        { key: "delta", label: t("本次保费变化"), value: money(value.premiumDelta) },
        { key: "refund", label: t("预计退费报价"), value: money(value.expectedRefund) }
      ] : [
        { key: "no", label: t("原保单号"), value: value.policyNo },
        { key: "version", label: t("原保单版本"), value: value.policyVersion + " · " + value.sequence },
        { key: "application", label: t("保险人原申请号"), value: value.externalApplicationId },
        { key: "effective", label: t("原生效时间（UTC）"), value: at(value.effectiveAt) },
        { key: "issued", label: t("原出单时间（UTC）"), value: at(value.issuedAt) },
        { key: "cancelled", label: t("原退保时点（UTC）"), value: value.cancelledAt === null ? "—" : at(value.cancelledAt) }
      ])
    ]} />
    <ListSection title={t("保险原标的")} extra={toggle}>
      <Table dataSource={value.subjects} rowKey={row => JSON.stringify([row.kind, row.allocationId, row.orderLineId])} pagination={false}
        scroll={{ x: "max-content" }} compactRow={compact ? row => <RecordFacts items={[
          { key: "line", label: t("原订单行"), value: row.orderLineId, wide: true },
          { key: "allocation", label: t("原分配"), value: row.allocationId ?? "—" },
          { key: "model", label: t("型号"), value: row.itemGroupId },
          { key: "asset", label: t("原资产"), value: row.assetId ?? "—" },
          { key: "quantity", label: t("数量"), value: row.quantity.toLocaleString(locale) },
          { key: "period", label: t("原保障期间（UTC）"), value: at(row.coverageFrom) + " → " + at(row.coverageTo), wide: true }
        ]} /> : undefined} columns={[
          { title: t("原订单行"), dataIndex: "orderLineId" }, { title: t("原分配"), render: (_, row) => row.allocationId ?? "—" },
          { title: t("型号"), dataIndex: "itemGroupId" }, { title: t("原资产"), render: (_, row) => row.assetId ?? "—" },
          { title: t("数量"), dataIndex: "quantity" },
          { title: t("原保障期间（UTC）"), render: (_, row) => at(row.coverageFrom) + " → " + at(row.coverageTo) }
        ]} />
    </ListSection>
    {"eligibility" in value && <RecordDisclosure title={t("原资格与事故依据")}>
      {value.eligibility.map(row => <RecordFacts key={row.rule} items={[
        { key: "rule", label: t(eligibility[row.rule]), value: t(row.passed ? "原依据已通过" : "原依据未通过") },
        { key: "reason", label: t("原依据"), value: row.reason + " · " + row.evidenceReference, wide: true }
      ]} />)}
    </RecordDisclosure>}
  </RecordDetailStack>;
}
