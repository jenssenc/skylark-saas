/** 原核损、决定依据、申请清单及逐笔实收分别展示，观察顺序沿原序号和标识核对。 */
import { Alert, RecordDetailStack, RecordDisclosure, RecordFacts, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { claimProviderEvidence, claimSubmission, coveredLoss, INSURANCE_CLAIM_ACTIONS, insuranceCompareTime,
  insuranceHash, insuranceProduct, insuranceTime } from "@rental-os/rental-core";
import type { InsuranceClaimDetail } from "@rental-os/rental-core/clients/staff";
import { OrderMoney } from "./OrderDetailSummary";
import { insuranceCaseActions, insuranceCaseBeneficiaries, insuranceCaseStates, useInsuranceClaimCaseText } from "./insurance-claim-case-messages";

export type InsuranceCasePayment = InsuranceClaimDetail["payments"][number];
type InsuranceCaseHistory = InsuranceClaimDetail["history"][number];
export function insuranceCaseObservation(row: InsuranceCaseHistory) {
  const observation = row.observation;
  return row.action === "observation" && row.state !== undefined && observation && typeof observation === "object"
    && !Array.isArray(observation) && claimProviderEvidence.shape.sequence.safeParse(observation.sequence).success
    && insuranceTime.safeParse(observation.occurredAt).success && insuranceTime.safeParse(observation.observedAt).success
    && ["recorded", "superseded"].includes(observation.receiptStatus)
    && typeof observation.latestForRequest === "boolean" && typeof observation.currentDecision === "boolean"
    ? observation : undefined;
}
export function insuranceCaseDecisionMatches(value: InsuranceClaimDetail, row: InsuranceCaseHistory) {
  const decision = value.decision;
  if (!decision || row.action !== "observation" || row.state !== decision.state
    || row.reason !== undefined && row.reason !== decision.reason) return false;
  if (row.observation === undefined) return true;
  const observation = insuranceCaseObservation(row);
  return !!observation && observation.currentDecision && observation.latestForRequest
    && observation.receiptStatus === "recorded" && insuranceTime.safeParse(decision.observedAt).success
    && insuranceCompareTime(observation.observedAt, decision.observedAt) === 0 && row.reason === decision.reason;
}
/** 历史接收方沿当时申请保留，材料必须全部仍在本次获权清单中唯一命中。 */
export function insuranceCaseSubmission(value: InsuranceClaimDetail, row: InsuranceCaseHistory) {
  const submission = row.submission;
  if (!submission || typeof submission !== "object" || Array.isArray(submission)
    || !INSURANCE_CLAIM_ACTIONS.some(action => action === row.action)
    || !Number.isSafeInteger(submission.caseRevision) || submission.caseRevision < 1 || submission.caseRevision > value.caseRevision
    || !claimProviderEvidence.shape.policyVersion.safeParse(submission.policyVersion).success
    || !insuranceProduct.shape.insurer.safeParse(submission.recipient).success
    || !Array.isArray(submission.materials) || !Array.isArray(value.materials) || !Array.isArray(value.losses)
    || !claimSubmission.shape.materials.safeParse(submission.materials.map(material => ({
      materialId: material?.materialId, contentHash: material?.contentHash
    }))).success) return undefined;
  const materials: InsuranceClaimDetail["materials"] = [];
  for (const selected of submission.materials) {
    if (!coveredLoss.shape.source.safeParse(selected.source).success) return undefined;
    const matches = value.materials.filter(material => material?.materialId === selected.materialId);
    const current = matches[0];
    if (matches.length !== 1 || !current || !insuranceHash.safeParse(current.materialId).success
      || !insuranceHash.safeParse(current.contentHash).success || current.contentHash !== selected.contentHash
      || !coveredLoss.shape.source.safeParse(current.source).success
      || current.source.inspectionId !== selected.source.inspectionId || current.source.exceptionIndex !== selected.source.exceptionIndex
      || !value.losses.some(loss => loss?.source?.inspectionId === current.source.inspectionId
        && loss.source.exceptionIndex === current.source.exceptionIndex)) return undefined;
    materials.push({ materialId: current.materialId, contentHash: current.contentHash,
      source: { inspectionId: current.source.inspectionId, exceptionIndex: current.source.exceptionIndex } });
  }
  return { caseRevision: submission.caseRevision, policyVersion: submission.policyVersion,
    recipient: { id: submission.recipient.id, name: submission.recipient.name }, materials };
}
export function insuranceCaseObservationText(row: InsuranceCaseHistory) {
  if (row.action === "unknown") return "原请求结果待核";
  if (row.action === "observation") return row.state ? insuranceCaseStates[row.state] : "待核实";
  return "—";
}
function observationSequence(row: InsuranceCaseHistory) {
  return insuranceCaseObservation(row)?.sequence;
}
export function insuranceCaseRequestObservation(history: InsuranceClaimDetail["history"], requestId: string): {
  row?: InsuranceCaseHistory; text: string;
} {
  const records = history.filter(row => row.requestId === requestId);
  const observations = records.filter(row => row.action === "observation");
  if (!observations.length) {
    const unknown = records.filter(row => row.action === "unknown");
    return { row: unknown.length === 1 ? unknown[0] : undefined,
      text: unknown.length ? "原请求结果待核" : "未提供该原申请的观察记录" };
  }
  // 旧版唯一观察仍可查阅，多条缺序记录不能用本地修订或登记时点猜先后。
  if (observations.length === 1 && observations[0].observation === undefined) {
    return { row: observations[0], text: insuranceCaseObservationText(observations[0]) };
  }
  const unverified = { text: "原观察顺序待核" };
  if (observations.some(row => observationSequence(row) === undefined)) return unverified;
  const highest = Math.max(...observations.map(row => observationSequence(row)!));
  const latest = observations.filter(row => row.observation?.latestForRequest === true);
  const highestRows = observations.filter(row => observationSequence(row) === highest);
  if (latest.length !== 1 || highestRows.length !== 1 || latest[0] !== highestRows[0]) return unverified;
  return { row: latest[0], text: insuranceCaseObservationText(latest[0]) };
}
export function insuranceCaseTime(value?: string | null) {
  const parsed = insuranceTime.safeParse(value);
  if (!parsed.success) return undefined;
  const original = parsed.data;
  const fraction = /\.(\d+)(?:Z|[+-]\d{2}:?\d{2})$/u.exec(original)?.[1];
  // UTC 偏移只改变整秒，原小数直接保留，避免 Date 的毫秒精度合并不同交易时刻。
  return new Date(original).toISOString().replace(/\.\d{3}Z$/u, (fraction ? "." + fraction : "") + "Z").replace("T", " ");
}
export function InsuranceClaimAmount({ value, currency }: { value?: number | null; currency?: string | null }) {
  const { t } = useInsuranceClaimCaseText();
  return value != null && Number.isFinite(value) && currency ? <OrderMoney value={value} currency={currency} /> : <>{t("待核实")}</>;
}
export function InsuranceClaimObservationFacts({ row }: { row: InsuranceCaseHistory }) {
  const { t } = useInsuranceClaimCaseText();
  const observation = insuranceCaseObservation(row);
  return <RecordFacts items={[
    { key: "sequence", label: t("原观察序号"), value: observationSequence(row) ?? t("待核实") },
    { key: "occurred", label: t("实际发生时间（UTC）"), value: insuranceCaseTime(observation?.occurredAt) ?? t("待核实"), wide: true },
    { key: "observed", label: t("原观察时间（UTC）"), value: insuranceCaseTime(observation?.observedAt) ?? t("待核实"), wide: true },
    { key: "recorded", label: t("登记时间（UTC）"), value: insuranceCaseTime(row.recordedAt) ?? t("待核实"), wide: true },
    { key: "receipt", label: t("原观察登记结果"), value: t(observation?.receiptStatus === "recorded" ? "原观察已登记"
      : observation?.receiptStatus === "superseded" ? "较旧观察已由更新原件覆盖" : "待核实"), wide: true },
    { key: "latest", label: t("本申请观察范围"), value: t(observation?.latestForRequest === true ? "本申请最高序观察"
      : observation?.latestForRequest === false ? "本申请其他观察" : "待核实"), wide: true },
    { key: "decision", label: t("案件决定依据"), value: t(observation?.currentDecision === true ? "当前案件决定依据"
      : observation?.currentDecision === false ? "该观察未作为当前案件决定" : "待核实"), wide: true }
  ]} />;
}
function InsuranceClaimSubmissionFacts({ value, row }: { value: InsuranceClaimDetail; row: InsuranceCaseHistory }) {
  const { t } = useInsuranceClaimCaseText();
  const submission = insuranceCaseSubmission(value, row);
  if (!submission) return ["report", "supplement", "reopen"].includes(row.action)
    ? <span>{t("当前未提供获权的当时申请清单，提交与收件状态请沿原收据核对。")}</span> : <>—</>;
  return <RecordDisclosure title={t("当时申请清单")}>
    <RecordDetailStack>
      <p>{t("此处为当时申请确认的清单，保险人是否收件须沿真实回执核对。")}</p>
      <RecordFacts items={[
        { key: "request", label: t("原保险申请号"), value: row.requestId, wide: true },
        { key: "recipient", label: t("原接收方"), value: submission.recipient.name + " · " + submission.recipient.id, wide: true },
        { key: "policy", label: t("原保单版本"), value: submission.policyVersion, wide: true },
        { key: "caseRevision", label: t("案件来源修订"), value: submission.caseRevision }
      ]} />
      {submission.materials.map(material => <RecordFacts key={material.materialId} items={[
        { key: "id", label: t("材料编号"), value: material.materialId, wide: true },
        { key: "hash", label: t("材料内容摘要"), value: material.contentHash, wide: true },
        { key: "source", label: t("原检查与异常序号"), value: material.source.inspectionId + " / " + material.source.exceptionIndex, wide: true }
      ]} />)}
    </RecordDetailStack>
  </RecordDisclosure>;
}
export function InsuranceClaimPaymentFacts({ row }: { row: InsuranceCasePayment }) {
  const { t } = useInsuranceClaimCaseText();
  return <RecordFacts items={[
    { key: "id", label: t("原交易编号"), value: row.transactionId, wide: true },
    { key: "version", label: t("原交易版本"), value: row.transactionVersion, wide: true },
    { key: "request", label: t("原保险申请号"), value: row.requestId, wide: true },
    { key: "direction", label: t("类型"), value: t(row.direction === "payment" ? "赔付" : "追回") },
    { key: "original", label: t("对应原交易"), value: row.originalTransactionId ?? "—", wide: true },
    { key: "amount", label: t("金额"), value: <InsuranceClaimAmount value={row.amount} currency={row.currency} /> },
    { key: "at", label: t("实际交易时间（UTC）"), value: insuranceCaseTime(row.occurredAt) ?? t("待核实") },
    { key: "beneficiary", label: t("原受益方"), value: t(insuranceCaseBeneficiaries[row.beneficiary]) },
    { key: "recipient", label: t("原收款人"), value: row.recipientId, wide: true },
    { key: "authority", label: t("原收款授权"), value: row.authorityReference, wide: true },
    { key: "evidence", label: t("原资金凭据"), value: row.evidenceReference, wide: true },
    { key: "verified", label: t("核实时间（UTC）"), value: insuranceCaseTime(row.verifiedAt) ?? t("待逐笔核实") }
  ]} />;
}

export function InsuranceClaimCaseFacts({ value, orderCurrency }: { value: InsuranceClaimDetail; orderCurrency?: string }) {
  const { t } = useInsuranceClaimCaseText(), { compact, toggle } = useCompactList();
  // 原申请须先核订单同币种。核损、应收和原申请汇总沿原案件，逐笔交易保留各自原币种。
  const money = (amount: number | null | undefined) => <InsuranceClaimAmount value={amount} currency={orderCurrency} />;
  const policyMoney = (amount: number | null | undefined) => <InsuranceClaimAmount value={amount} currency={value.policy?.currency} />;
  const source = (row: { inspectionId: string; exceptionIndex: number }) => row.inspectionId + " / " + row.exceptionIndex;
  const observations = value.history.filter(row => row.action === "observation");
  const decisionRows = observations.filter(row => row.observation?.currentDecision === true);
  const currentDecision = decisionRows.length === 1
    && insuranceCaseRequestObservation(value.history, decisionRows[0].requestId).row === decisionRows[0]
    && insuranceCaseDecisionMatches(value, decisionRows[0])
    ? decisionRows[0] : undefined;
  const legacyDecision = observations.length === 1 && observations[0].observation === undefined
    && insuranceCaseDecisionMatches(value, observations[0]) ? observations[0] : undefined;
  const decisionObservation = currentDecision ?? legacyDecision;
  return <RecordDetailStack>
    <p>{t("原件时间统一换算为 UTC，保留原小数精度。")}</p>
    <RecordFacts items={[
      { key: "order", label: t("原订单"), value: value.orderId, wide: true }, { key: "case", label: t("案件编号"), value: value.caseId, wide: true },
      { key: "insurance", label: t("原保险记录编号"), value: value.insuranceId, wide: true },
      { key: "revision", label: t("理赔修订"), value: value.revision }, { key: "caseRevision", label: t("案件修订"), value: value.caseRevision },
      { key: "policyRevision", label: t("原保单修订"), value: value.insuranceRevision },
      { key: "orderCurrency", label: t("原订单币种"), value: orderCurrency ?? t("待核实") },
      { key: "policyCurrency", label: t("原保单币种"), value: value.policy?.currency ?? t("待核实") },
      { key: "incident", label: t("事故时点（UTC）"), value: insuranceCaseTime(value.incidentAt) ?? t("待核实") },
      { key: "policy", label: t("原保单号"), value: value.policy?.policyNo ?? t("待核实"), wide: true },
      { key: "version", label: t("原保单版本"), value: value.policy?.policyVersion ?? t("待核实"), wide: true },
      { key: "sum", label: t("原保额"), value: policyMoney(value.policy?.sumInsured) },
      { key: "deductible", label: t("原免赔额"), value: policyMoney(value.policy?.deductible) },
      { key: "remaining", label: t("原保障剩余额度"), value: policyMoney(value.remainingLimit) },
      { key: "recipient", label: t("原接收方"), value: value.recipient ? value.recipient.name + " · " + value.recipient.id : t("待核实"), wide: true },
      { key: "request", label: t("最新原申请"), value: value.latestRequestId ?? t("待核实"), wide: true }
    ]} />
    {orderCurrency && value.policy && orderCurrency !== value.policy.currency && <Alert type="warning"
      title={t("原保单与订单币种不同，请分别核对原金额及保障依据。")} />}
    {!!value.gaps.length && <Alert type="warning" title={value.gaps.map(t).join(" · ")} />}
    <RecordDisclosure title={t("原逐项损失与份额")}>
      {toggle}<Table dataSource={value.losses} rowKey={row => source(row.source) + "/" + row.allocationId} pagination={false} scroll={{ x: "max-content" }}
        compactRow={compact ? row => <RecordFacts items={[
          { key: "source", label: t("原检查与异常序号"), value: source(row.source), wide: true },
          { key: "allocation", label: t("原分配编号"), value: row.allocationId, wide: true },
          { key: "model", label: t("型号"), value: row.itemGroupId }, { key: "asset", label: t("实物"), value: row.assetId ?? t("待核实") },
          { key: "quantity", label: t("数量"), value: row.quantity }, { key: "assessed", label: t("原始核损"), value: money(row.assessed) },
          { key: "charge", label: t("原客户应收"), value: money(row.customerCharge) }, { key: "waiver", label: t("原免赔减免"), value: money(row.waiverReduction) }
        ]} /> : undefined} columns={[
          { title: t("原检查与异常序号"), render: (_, row) => source(row.source) }, { title: t("原分配编号"), dataIndex: "allocationId" },
          { title: t("型号"), dataIndex: "itemGroupId" }, { title: t("实物"), render: (_, row) => row.assetId ?? t("待核实") },
          { title: t("数量"), dataIndex: "quantity" }, { title: t("原始核损"), render: (_, row) => money(row.assessed) },
          { title: t("原客户应收"), render: (_, row) => money(row.customerCharge) }, { title: t("原免赔减免"), render: (_, row) => money(row.waiverReduction) }
        ]} />
    </RecordDisclosure>
    {value.decision && <RecordDisclosure title={t("当前案件决定")}>
      <p>{t("当前案件决定沿原决定标识核对，迟到赔款与追回仍须逐笔核实。")}</p>
      {!decisionObservation && <Alert type="warning" title={t("当前案件决定的原观察顺序待核，请核对原申请与回执。")} />}
      {legacyDecision && <p>{t("旧版仅提供唯一观察，保留原结果，原序号待核。")}</p>}
      <RecordFacts items={[
        { key: "state", label: t("状态"), value: t(insuranceCaseStates[value.decision.state]) },
        { key: "request", label: t("原保险申请号"), value: decisionObservation?.requestId ?? t("待核实"), wide: true },
        { key: "sequence", label: t("原观察序号"), value: decisionObservation ? observationSequence(decisionObservation) ?? t("待核实") : t("待核实") },
        { key: "claim", label: t("保险人原案件号"), value: value.decision.externalClaimId, wide: true },
        { key: "requirement", label: t("原要求编号"), value: value.decision.requirementId ?? "—", wide: true },
        { key: "approved", label: t("原核定金额"), value: policyMoney(value.decision.approved) },
        { key: "observed", label: t("原观察时间（UTC）"), value: insuranceCaseTime(value.decision.observedAt) ?? t("待核实") },
        { key: "reason", label: t("原依据"), value: value.decision.reason, wide: true }
      ]} />
      {value.decision.decisions.map(row => <RecordFacts key={source(row.source)} items={[
        { key: "source", label: t("原检查与异常序号"), value: source(row.source), wide: true },
        { key: "amount", label: t("保险人逐项核定"), value: policyMoney(row.amount) },
        { key: "reason", label: t("原核定依据"), value: row.decisionReference, wide: true }
      ]} />)}
    </RecordDisclosure>}
    <RecordDisclosure title={t("已核款汇总")}>
      <Alert type="info" title={t("核定金额与已核赔款沿原保单币种，核损与客户应收沿原订单币种。")} />
      <RecordFacts items={Object.entries(insuranceCaseBeneficiaries).map(([key, label]) => ({
        key, label: t(label), value: policyMoney(value.verified?.[key as keyof NonNullable<InsuranceClaimDetail["verified"]>])
      }))} />
    </RecordDisclosure>
    {value.reconciliation && <RecordDisclosure title={t("原应收核对")}><RecordFacts items={[
      { key: "assessed", label: t("原始核损"), value: money(value.reconciliation.assessed) },
      { key: "charge", label: t("原客户应收"), value: money(value.reconciliation.customerCharge) },
      { key: "received", label: t("已核商户赔款"), value: policyMoney(value.reconciliation.verifiedTenantPayment) },
      { key: "review", label: t("状态"), value: t(value.reconciliation.reviewRequired ? "仍需原复核" : "按原结果查阅") },
      { key: "reasons", label: t("原依据"), value: value.reconciliation.reasons.map(t).join(" · ") || "—", wide: true }
    ]} /></RecordDisclosure>}
    {!!value.history.length && <RecordDisclosure title={t("理赔原历史")}>
      <p>{t("历史保留发生、观察与登记时点及原序号。较晚登记的赔款或追回不代表当前决定已被覆盖。")}</p>
      <Table dataSource={value.history} rowKey="revision" pagination={false}
      scroll={{ x: "max-content" }} compactRow={compact ? row => <RecordDetailStack>
        <RecordFacts items={[
          { key: "revision", label: t("理赔修订"), value: row.revision },
          { key: "action", label: t("动作"), value: t(row.action === "observation" ? "保险人原结果观察" : row.action === "unknown" ? "原请求结果待核" : insuranceCaseActions[row.action]) },
          { key: "request", label: t("原保险申请号"), value: row.requestId, wide: true },
          { key: "state", label: t("该次保险人观察结果"), value: t(insuranceCaseObservationText(row)) },
          { key: "evidence", label: t("原观察凭证"), value: row.evidenceReference ?? t("待核实"), wide: true },
          { key: "reason", label: t("原依据"), value: row.reason ?? t("待核实"), wide: true }
        ]} />
        <InsuranceClaimObservationFacts row={row} />
        <InsuranceClaimSubmissionFacts value={value} row={row} />
      </RecordDetailStack> : undefined} columns={[
        { title: t("理赔修订"), dataIndex: "revision" },
        { title: t("动作"), render: (_, row) => t(row.action === "observation" ? "保险人原结果观察" : row.action === "unknown" ? "原请求结果待核" : insuranceCaseActions[row.action]) },
        { title: t("原保险申请号"), dataIndex: "requestId" },
        { title: t("该次保险人观察结果"), render: (_, row) => t(insuranceCaseObservationText(row)) },
        { title: t("原观察依据"), render: (_, row) => <InsuranceClaimObservationFacts row={row} /> },
        { title: t("原观察凭证"), render: (_, row) => row.evidenceReference ?? t("待核实") },
        { title: t("原依据"), render: (_, row) => row.reason ?? t("待核实") },
        { title: t("当时申请清单"), render: (_, row) => <InsuranceClaimSubmissionFacts value={value} row={row} /> }
      ]} /></RecordDisclosure>}
  </RecordDetailStack>;
}
