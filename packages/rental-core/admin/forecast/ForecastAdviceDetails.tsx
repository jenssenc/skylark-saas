/** 建议、准备与实际结果分别投影，金额只取原记录；原来源和原退出仍逐次核权。 */
import { ActionButton, Alert, Button, ConfirmAction, RecordDetailStack, RecordDisclosure, RecordFacts } from "@rental-os/platform-admin/ui";
import { useCorePageHost } from "@rental-os/platform-admin/core";
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { ACQUISITION_COST_VIEW, ASSET_TRANSFER_READ_CODES, PARTNER_VIEW, formatRentalMoney, type ForecastAdvice,
  type ForecastAdvicePreparation, type ForecastAdviceReceipt } from "@rental-os/rental-core";
import { assetExitLocation, RENTAL_CATALOG_PAGES } from "../catalog/pages";
import { useUtilizationDuration } from "../catalog/UtilizationPanel";
import { adviceActions, adviceKinds, adviceReadiness, adviceStates, useAdviceText } from "./advice-messages";
import { ForecastExitPreparation } from "./ForecastExitPreparation";
import { ForecastMaintenancePreparationFacts, ForecastMaintenancePreparationForm } from "./ForecastMaintenancePreparationForm";
import { ForecastSupplyPreparationForm } from "./ForecastSupplyPreparationForm";
import { ForecastTransferPreparationForm } from "./ForecastTransferPreparationForm";
import { ForecastMarketingPreparationFacts, ForecastMarketingPreparationForm, forecastMarketingReadPermissions } from "./ForecastMarketingPreparationForm";
import { PartnerAmount, PartnerTermsFacts } from "../partners/PartnerTerms";
import { exitStates } from "../catalog/AssetExitDetails";
import { RENTAL_WORK_ORDER_PAGES, rentalWorkOrderLocation } from "../work-orders/pages";
import { WORK_ORDER_STATUS_LABELS } from "../work-orders/work-order-labels";
import { partnerStatuses } from "../partners/partner-messages";
import { PARTNER_PAGES } from "../partners/PartnerPage";
import { marketingStatusLabels } from "../commercial/MarketingPlanEditor";
import { RENTAL_COMMERCIAL_PAGES } from "../commercial/pages";
import type { RentalOrderPageContext } from "../orders/page-context";
import { RENTAL_ORDER_PAGES } from "../orders/pages";

export function ForecastAdviceDetails({ value, context, scope, busy, canWrite, expired, historical = false, assertCurrent, command, openRun }: {
  value: ForecastAdvice; context: RentalOrderPageContext; scope: string; busy: boolean; canWrite: boolean; expired: boolean;
  historical?: boolean; assertCurrent(): void; command?(action: Exclude<ForecastAdviceReceipt["action"], "generate">): Promise<void>; openRun(id: string): Promise<void>;
}) {
  const { t, gap } = useAdviceText(), host = useCorePageHost(), duration = useUtilizationDuration();
  const number = (n: unknown) => typeof n === "number" && Number.isFinite(n) ? n : t("待核实");
  const money = (n: unknown, currency: string | null) => typeof n === "number" && Number.isFinite(n) && currency
    ? formatRentalMoney(n, currency) : t("待核实");
  const { evidence, preparation, effect } = value;
  // 已有确定原结果时只回看冻结条件。后续发布、处置和收款仍从原对象办理。
  const readOnlyPreparation = historical || !value.actions.includes("observe") || !!effect
    && (effect.state !== "unknown" || effect.originalRevision !== null);
  const maintenance = preparation?.target.kind === "preventive.arrange" ? preparation.target : undefined;
  const canReadWorkOrder = () => host.pages.has(corePageKey("rental", RENTAL_WORK_ORDER_PAGES.workOrderDetail.id))
    && host.canAccess("rental", RENTAL_WORK_ORDER_PAGES.workOrderDetail.permissions);
  const canReadControl = () => host.pages.has(corePageKey("rental", RENTAL_CATALOG_PAGES.controls.id))
    && host.canAccess("rental", RENTAL_CATALOG_PAGES.controls.permissions);
  const canReadExit = () => host.pages.has(corePageKey("rental", RENTAL_CATALOG_PAGES.exitDetail.id))
    && host.canAccess("rental", RENTAL_CATALOG_PAGES.exitDetail.permissions);
  const canReadMarketing = () => host.pages.has(corePageKey("rental", RENTAL_COMMERCIAL_PAGES.marketingPlanDetail.id))
    && host.canAccess("rental", RENTAL_COMMERCIAL_PAGES.marketingPlanDetail.permissions);
  const canReadTransfer = () => host.pages.has(corePageKey("rental", RENTAL_CATALOG_PAGES.transfers.id))
    && host.canAccess("rental", RENTAL_CATALOG_PAGES.transfers.permissions);
  const canReadTransportCost = () => context.getSession().hasPermission(ACQUISITION_COST_VIEW)
    && host.pages.has(corePageKey("rental", RENTAL_ORDER_PAGES.dispatch.id))
    && host.canAccess("rental", RENTAL_ORDER_PAGES.dispatch.permissions);
  const costLink = (row: { costId: string; revision: number }, locationId: string) => canReadTransportCost()
    ? <Button type="link" disabled={busy} onClick={() => {
      assertCurrent();
      if (!canReadTransportCost()) return;
      host.navigate(resolveCorePageLocation(host.pages, { coreId: "rental", pageId: RENTAL_ORDER_PAGES.dispatch.id })
        + "?" + new URLSearchParams({ tab: "costs", locationId, costId: row.costId, costRevision: String(row.revision) }));
    }}>{t("核对原运输成本")}</Button> : null;
  const originalState = (status: string | null) => {
    if (!status) return t("待核实");
    if (preparation?.target.kind === "preventive.arrange") return t(WORK_ORDER_STATUS_LABELS[status]?.label ?? "待核实");
    if (preparation?.target.kind === "asset_transfer.dispatch") {
      const labels: Record<string, string> = { in_transit: "在途", received: "已签收", returned: "已返源" };
      return t(labels[status] ?? "待核实");
    }
    const labels: Record<string, string> = preparation?.target.kind === "marketing.save_draft" ? marketingStatusLabels
      : preparation?.target.kind === "partner.draft" ? partnerStatuses : exitStates;
    return t(Object.prototype.hasOwnProperty.call(labels, status) ? labels[status] : "待核实");
  };
  const effects = { unknown: "原业务结果待核", original_saved: value.kind === "pricing" || value.kind === "replenish" ? "原草稿已保存" : "原申请已保存",
    effective: "原业务已生效", rejected: "原申请已拒绝", cancelled: "原业务已取消" };
  return <RecordDetailStack>
    <RecordFacts items={[
      { key: "id", label: t("原建议编号"), value: value.adviceId, wide: true },
      { key: "version", label: t("原建议修订"), value: value.revision },
      { key: "type", label: t("建议类型"), value: t(adviceKinds[value.kind]) },
      { key: "state", label: t("状态"), value: t(adviceStates[value.state]) },
      { key: "ready", label: t("建议依据"), value: t(adviceReadiness[value.readiness]) },
      { key: "model", label: t("型号"), value: value.itemGroupId },
      { key: "location", label: t("地点"), value: value.locationId },
      { key: "expires", label: t("建议有效至（UTC）"), value: value.expiresAt },
      { key: "reason", label: t("建议理由"), value: t(value.reason), wide: true },
      { key: "impact", label: t("预计影响范围"), value: t(value.expectedImpact), wide: true }
    ]} />
    {expired && <Alert type="warning" title={t("建议已到期，仅可查阅原记录与原结果。")} />}
    {value.kind === "transfer" && <RecordFacts items={[
      { key: "asset", label: t("指定调拨实物"), value: value.parameters ? value.parameters.target?.id ?? t("未指定") : t("待核实"), wide: true },
      { key: "cost", label: t("指定历史运输成本编号"), value: value.parameters ? value.parameters.transportCostId ?? t("未指定") : t("待核实"), wide: true }
    ]} />}
    <RecordDisclosure title={t("原假设")}><ul>{value.assumptions.map((text, index) => <li key={index}>{t(text)}</li>)}</ul></RecordDisclosure>
    <RecordDisclosure title={t("失效条件")}><ul>{value.invalidation.map((text, index) => <li key={index}>{t(text)}</li>)}</ul></RecordDisclosure>
    <RecordFacts items={[
      { key: "source", label: t("原固定输入"), value: <ActionButton label={t("查看原运行")} disabled={busy} onAction={() => openRun(evidence.sourceRunId)} /> },
      ...(evidence.evaluationRunId ? [{ key: "evaluation", label: t("原评估"), value: <ActionButton label={t("查看原运行")} disabled={busy}
        onAction={() => openRun(evidence.evaluationRunId!)} /> }] : []),
      { key: "hash", label: t("原输入摘要"), value: evidence.inputSha256, wide: true },
      { key: "asOf", label: t("原来源截止（UTC）"), value: evidence.sourceAsOf },
      { key: "observed", label: t("依据观察时点（UTC）"), value: evidence.observedAt },
      { key: "bookings", label: t("原观察订单数"), value: number(evidence.observedBookings) },
      { key: "intents", label: t("独立未成交意向数"), value: number(evidence.unfulfilledIntents) },
      { key: "missing", label: t("原缺件数量"), value: number(evidence.missingQuantity) },
      { key: "available", label: t("原可承诺数量"), value: number(evidence.availableQuantity) },
      { key: "contribution", label: t("原经营贡献"), value: money(evidence.contribution, evidence.currency) },
      { key: "residual", label: t("原政策残值"), value: evidence.residualBasis === "original_depreciation_policy" ? money(evidence.residual, evidence.currency) : t("待核实") },
      { key: "idle", label: t("原可证闲置数量时长"), value: duration(evidence.idleQuantityMillis) },
      { key: "gaps", label: t("来源缺口"), value: evidence.gaps.length ? evidence.gaps.map(gap).join(" · ") : "—", wide: true }
    ]} />
    {evidence.idleWindow && <RecordFacts items={[
      { key: "target", label: t("原对象编号"), value: value.parameters?.target?.id ?? t("待核实"), wide: true },
      { key: "started", label: t("单件启用或批次生效（UTC）"), value: evidence.idleWindow.serviceStartedAt ?? t("待核实") },
      { key: "continuity", label: t("连续闲置核对"), value: t({ continuous: "全段在册且闲置", interrupted: "在册或闲置中断", unverified: "待核实" }[evidence.idleWindow.status]) },
      { key: "days", label: t("观察范围内完整营业日数"), value: number(evidence.idleWindow.wholeBusinessDays) },
      { key: "min", label: t("区间最少在册量"), value: evidence.idleWindow.minimumRegistered === null ? t("待核实") : evidence.idleWindow.minimumRegistered + " " + evidence.idleWindow.unit },
      { key: "left", label: t("评估时剩余量"), value: evidence.idleWindow.remainingQuantity + " " + evidence.idleWindow.unit },
      { key: "revision", label: t("原对象修订"), value: number(evidence.idleWindow.sourceRevision) },
      { key: "month", label: t("残值依据月份"), value: evidence.idleWindow.ledgerMonth ?? t("待核实") },
      { key: "zone", label: t("营业时区"), value: evidence.idleWindow.timeZone },
      { key: "window", label: t("观察区间（UTC）"), value: evidence.idleWindow.startAt + " — " + evidence.idleWindow.endAt, wide: true }
    ]} />}
    {(evidence.idleQuantityMillis !== null || evidence.idleWindow) && <RecordDisclosure title={t("原精确读数")}>
      <RecordFacts items={[{ key: "idle", label: t("数量 × ms"), value: evidence.idleQuantityMillis ?? t("待核实") },
        ...(evidence.idleWindow ? [{ key: "proof", label: t("闲置依据摘要"), value: evidence.idleWindow.evidenceHash, wide: true }] : [])]} />
    </RecordDisclosure>}
    {evidence.maintenance && <RecordFacts items={[
      { key: "plan", label: t("原养护计划编号"), value: evidence.maintenance.planId + " · " + evidence.maintenance.planRevision },
      { key: "project", label: t("原养护项目编号"), value: evidence.maintenance.projectId },
      { key: "cycle", label: t("原养护周期"), value: evidence.maintenance.cycleId, wide: true },
      { key: "latest", label: t("最晚开始（UTC）"), value: evidence.maintenance.latestStartAt },
      { key: "start", label: t("原安排开始（UTC）"), value: evidence.maintenance.startAt },
      { key: "end", label: t("管控预计结束（UTC）"), value: evidence.maintenance.plannedEndAt },
      { key: "capacity", label: t("容量观察时点（UTC）"), value: evidence.maintenance.capacityObservedAt }
    ]} />}
    {evidence.supply && <RecordFacts items={[
      { key: "agreement", label: t("原合作协议编号"), value: evidence.supply.agreementId + " · " + evidence.supply.revision, wide: true },
      { key: "expected", label: t("原预计到达（UTC）"), value: evidence.supply.expectedAt },
      { key: "start", label: t("原供给开始（UTC）"), value: evidence.supply.startAt },
      { key: "end", label: t("原供给结束（UTC）"), value: evidence.supply.endAt },
      { key: "quantity", label: t("原计划数量"), value: number(evidence.supply.plannedQuantity) },
      { key: "fee", label: t("原费用机制"), value: evidence.supply.fee.mode === "share"
        ? t("分成比例（基点）") + " · " + evidence.supply.fee.rateBps
        : <PartnerAmount value={evidence.supply.fee.dailyUnitFee} currency={evidence.supply.currency} /> }
    ]} />}
    {evidence.pricing && <RecordFacts items={[
      { key: "plan", label: t("原营销方案编号"), value: evidence.pricing.planId, wide: true },
      { key: "revision", label: t("原修订"), value: evidence.pricing.revision },
      { key: "rules", label: t("原规则条数"), value: number(evidence.pricing.ruleCount) },
      { key: "published", label: t("原已发布版本"), value: evidence.pricing.publishedVersion ?? t("待核实") },
      { key: "quotes", label: t("原历史报价数"), value: number(evidence.pricing.historicalQuotes) },
      { key: "observed", label: t("营销历史观察时点（UTC）"), value: evidence.pricing.historyObservedAt }
    ]} />}
    {evidence.transfer && <RecordDetailStack><RecordFacts items={[
      { key: "run", label: t("原比较运行编号"), value: <ActionButton label={t("查看原运行")} disabled={busy}
        onAction={() => openRun(evidence.transfer!.comparisonRunId)} /> },
      { key: "location", label: t("原对照地点"), value: evidence.transfer.locationId },
      { key: "cutoff", label: t("原对照来源截止（UTC）"), value: evidence.transfer.sourceAsOf },
      { key: "quantity", label: t("原对照可承诺数量"), value: number(evidence.transfer.availableQuantity) },
      { key: "cost", label: t("历史运输成本参考"), value: money(evidence.transfer.transportCost, evidence.transfer.transportCurrency) },
      { key: "travel", label: t("历史运输耗时（分钟）"), value: number(evidence.transfer.travelMinutes) }
    ]} />
      {evidence.transfer.costBasis ? <RecordDisclosure title={t("历史同向同型号运输依据")}>
        <RecordFacts items={[
          { key: "id", label: t("原成本编号"), value: evidence.transfer.costBasis.costId, wide: true },
          { key: "revision", label: t("原引用修订"), value: evidence.transfer.costBasis.revision },
          { key: "transfer", label: t("原历史调拨编号"), value: evidence.transfer.costBasis.transferId, wide: true },
          { key: "recorded", label: t("原成本登记时间（UTC）"), value: evidence.transfer.costBasis.recordedAt },
          { key: "scope", label: t("参考范围"), value: t("已完成的同向同型号运输") },
          { key: "payment", label: t("实际付款"), value: t("待核实") },
          ...(canReadTransportCost() ? [{ key: "original", label: t("原件"),
            value: costLink(evidence.transfer.costBasis, evidence.transfer.locationId) }] : [])
        ]} />
      </RecordDisclosure> : (evidence.transfer.transportCost !== null || evidence.transfer.travelMinutes !== null)
        && <Alert type="warning" title={t("历史运输成本引用待核，请保留原运行与原金额核对。")} />}
    </RecordDetailStack>}
    {!historical && command && <div>{value.actions.map(action => action === "observe" || !expired ? <ConfirmAction key={action} label={t(adviceActions[action])}
      disabled={busy || !canWrite} prompt={value.adviceId + " · " + value.revision + " · " + t(adviceActions[action])}
      onConfirm={async () => { assertCurrent(); await command(action); }} /> : null)}</div>}
    {preparation && <>
      <RecordFacts items={[
        { key: "id", label: t("原准备编号"), value: preparation.preparationId, wide: true },
        { key: "expires", label: t("准备有效至（UTC）"), value: preparation.expiresAt },
        { key: "hash", label: t("原准备来源摘要"), value: preparation.sourceHash, wide: true },
        ...(preparation.target.kind !== "preventive.arrange" ? [{ key: "object", label: t("原对象编号"), value: preparation.target.objectId }] : []),
        { key: "operation", label: t("原操作号"), value: preparation.target.operationId, wide: true }
      ]} />
      {readOnlyPreparation && <RecordDisclosure title={t("原准备冻结条件")}><HistoricalPreparation
        target={preparation.target} context={context} assertCurrent={assertCurrent} />
      </RecordDisclosure>}
      {!readOnlyPreparation && (preparation.target.kind === "asset_exit.propose"
        ? <ForecastExitPreparation key={preparation.preparationId} value={value} preparation={preparation} target={preparation.target}
          context={context} scope={scope} assertAdvice={assertCurrent} />
        : preparation.target.kind === "preventive.arrange" ? <ForecastMaintenancePreparationForm key={preparation.preparationId} value={value}
          preparation={preparation} target={preparation.target} context={context} scope={scope} assertAdvice={assertCurrent} />
          : preparation.target.kind === "partner.draft" ? <ForecastSupplyPreparationForm key={preparation.preparationId} value={value}
            preparation={preparation} target={preparation.target} context={context} scope={scope} assertAdvice={assertCurrent} />
            : preparation.target.kind === "marketing.save_draft"
              ? <ForecastMarketingPreparationForm key={preparation.preparationId} value={value} preparation={preparation}
                target={preparation.target} context={context} scope={scope} assertAdvice={assertCurrent} />
              : <ForecastTransferPreparationForm key={preparation.preparationId} value={value} preparation={preparation}
                target={preparation.target} context={context} scope={scope} assertAdvice={assertCurrent} />)}
    </>}
    {effect && <>
      <Alert type={effect.state === "unknown" ? "warning" : "info"} title={t(effects[effect.state])}
        description={t("仅列原业务及原资金事实，效果未归因为建议收益。")} />
      <RecordFacts items={[
        { key: "time", label: t("效果观察时点（UTC）"), value: effect.observedAt },
        { key: "revision", label: t("原业务修订"), value: number(effect.originalRevision) },
        { key: "status", label: t("原业务状态"), value: originalState(effect.originalStatus) },
        ...(value.kind === "asset_exit" ? [
          { key: "quantity", label: t("实际处置数量"), value: number(effect.disposedQuantity) },
          { key: "received", label: t("原处置实收"), value: money(effect.received, effect.currency) },
          { key: "refunded", label: t("原处置退款"), value: money(effect.refunded, effect.currency) }
        ] : []),
        ...(value.kind === "replenish" ? [{ key: "accepted", label: t("原供给已验收数量"), value: number(effect.acceptedSupplyQuantity) }] : []),
        ...(effect.publishedVersion ? [{ key: "published", label: t("原已发布版本"), value: effect.publishedVersion }] : []),
        { key: "gaps", label: t("来源缺口"), value: effect.gaps.length ? effect.gaps.map(gap).join(" · ") : "—", wide: true }
      ]} />
      {maintenance && <RecordDisclosure title={t("原养护管控实际结果")}>
        <RecordFacts items={[
          { key: "work", label: t("原工单编号"), value: effect.workOrderId ?? t("待核实"), wide: true },
          { key: "control", label: t("原管控编号"), value: effect.controlId ?? t("待核实"), wide: true },
          { key: "status", label: t("原管控状态"), value: effect.maintenanceControl
            ? t({ active: "管控中", cancelled: "已取消", released: "已解除" }[effect.maintenanceControl.status])
            : t("原记录未列管控观察") },
          { key: "revision", label: t("原管控修订"), value: number(effect.maintenanceControl?.revision) },
          { key: "updated", label: t("原管控更新时间（UTC）"), value: effect.maintenanceControl?.updatedAt ?? t("待核实") },
          { key: "ended", label: t("原实际结束（UTC）"), value: effect.maintenanceControl?.endedAt ?? t("待核实") }
        ]} />
        <Alert type="info" title={t("工单完成、管控解除与当前可租容量分别核对。")} />
        {effect.controlId && canReadControl() && <Button disabled={busy} onClick={() => {
          assertCurrent();
          if (!canReadControl()) return;
          host.navigate(resolveCorePageLocation(host.pages, { coreId: "rental", pageId: RENTAL_CATALOG_PAGES.controls.id })
            + "?" + new URLSearchParams({ assetId: maintenance.prefill.assetId, controlId: effect.controlId! }));
        }}>{t("打开原管控")}</Button>}
      </RecordDisclosure>}
      {maintenance && <>
        <Alert type={effect.maintenanceCapacity ? "info" : "warning"} title={t("同一完整窗口容量观察")}
          description={t(effect.maintenanceCapacity
            ? "数量沿前后两个原观察时点列示，期间变化不归因于本建议，也不证明指定单件已释放。"
            : "原效果未留同一完整窗口的容量观察，保留待核。")} />
        {effect.maintenanceCapacity && <RecordFacts items={[
          { key: "location", label: t("地点"), value: effect.maintenanceCapacity.locationId, wide: true },
          { key: "model", label: t("型号"), value: effect.maintenanceCapacity.itemGroupId, wide: true },
          { key: "start", label: t("容量窗口开始（UTC）"), value: effect.maintenanceCapacity.startAt },
          { key: "end", label: t("容量窗口结束（UTC）"), value: effect.maintenanceCapacity.endAt },
          { key: "baselineAt", label: t("基线观察时点（UTC）"), value: effect.maintenanceCapacity.baselineObservedAt },
          { key: "baseline", label: t("原窗口基线可承诺量"), value: number(effect.maintenanceCapacity.baselineQuantity) },
          { key: "observedAt", label: t("本次容量观察时点（UTC）"), value: effect.maintenanceCapacity.observedAt },
          { key: "available", label: t("同窗口本次可承诺量"), value: number(effect.maintenanceCapacity.availableQuantity) }
        ]} />}
        <p>{t("管控预计结束与容量窗口结束各沿原依据，实际验收、管控解除及重新可租仍须分别核对。")}</p>
      </>}
      {effect.transfer && <RecordDisclosure title={t("原调拨实际结果")}>
        <RecordFacts items={[
          { key: "asset", label: t("原对象编号"), value: effect.transfer.assetId, wide: true },
          { key: "from", label: t("原调出地点"), value: effect.transfer.fromLocationId, wide: true },
          { key: "to", label: t("原调入地点"), value: effect.transfer.toLocationId, wide: true },
          { key: "dispatched", label: t("原实际调出（UTC）"), value: effect.transfer.dispatchedAt },
          { key: "ended", label: t("原实际结束（UTC）"), value: effect.transfer.endedAt ?? t("待核实") }
        ]} />
        {effect.objectId && canReadTransfer() && <Button onClick={() => {
            assertCurrent();
            if (!canReadTransfer()) return;
            host.navigate(resolveCorePageLocation(host.pages, { coreId: "rental", pageId: RENTAL_CATALOG_PAGES.transfers.id })
              + "?" + new URLSearchParams({ assetId: effect.transfer!.assetId, transferId: effect.objectId! }));
          }}>{t("读取原调拨单")}</Button>}
      </RecordDisclosure>}
      {effect.transportCosts && <RecordDisclosure title={t("本次原运输成本观察")}>
        <RecordFacts items={[
          { key: "coverage", label: t("原成本覆盖"), value: t({ observed: "已核到已确认运输成本", partial: "仅核到部分运输成本",
            not_observed: "本次运输成本待核", unavailable: effect.gaps.includes("actual_transport_cost_scope_limited")
              ? "运输成本读取受限" : "本次运输成本待核" }[effect.transportCosts.coverage]) },
          { key: "payment", label: t("实际付款"), value: t("待核实") }
        ]} />
        {effect.transportCosts.records.map(row => <RecordFacts key={row.costId + "/" + row.revision} items={[
          { key: "id", label: t("原成本编号"), value: row.costId, wide: true },
          { key: "revision", label: t("原修订"), value: row.revision },
          { key: "amount", label: t("原确认成本"), value: money(row.amount, row.currency) },
          ...(effect.transfer && canReadTransportCost() ? [{
            key: "source", label: t("原件"), value: costLink(row, effect.transfer.fromLocationId)
          }] : [])
        ]} />)}
      </RecordDisclosure>}
      {preparation?.target.kind === "asset_exit.propose" && effect.objectId && effect.originalRevision !== null && effect.originalStatus !== null && canReadExit() && <Button onClick={() => {
        assertCurrent();
        if (!canReadExit()) return;
        host.navigate(resolveCorePageLocation(host.pages, assetExitLocation(effect.objectId!)));
      }}>{t("读取原退出单")}</Button>}
      {effect.workOrderId && canReadWorkOrder() && <Button onClick={() => {
        assertCurrent();
        if (!canReadWorkOrder()) return;
        host.navigate(resolveCorePageLocation(host.pages, rentalWorkOrderLocation(effect.workOrderId!)));
      }}>{t("打开原工单")}</Button>}
      {!historical && preparation?.target.kind === "marketing.save_draft" && effect.objectId && canReadMarketing() && <Button onClick={() => {
        assertCurrent();
        if (!canReadMarketing()) return;
        host.navigate(resolveCorePageLocation(host.pages, { coreId: "rental", pageId: RENTAL_COMMERCIAL_PAGES.marketingPlanDetail.id,
          params: { planId: effect.objectId! } }));
      }}>{t("打开原营销方案")}</Button>}
    </>}
  </RecordDetailStack>;
}

function HistoricalPreparation({ target, context, assertCurrent }: {
  target: ForecastAdvicePreparation["target"]; context: RentalOrderPageContext; assertCurrent(): void;
}) {
  const { t } = useAdviceText(), host = useCorePageHost();
  const has = (code: string) => context.getSession().hasPermission(code);
  switch (target.kind) {
    case "asset_transfer.dispatch": {
      if (!ASSET_TRANSFER_READ_CODES.some(has)) return <Alert type="warning" title={t("建议操作权限或原版本已变化。")} />;
      return <RecordFacts items={[
        { key: "asset", label: t("原对象编号"), value: target.prefill.assetId, wide: true },
        { key: "from", label: t("原调出地点"), value: target.prefill.fromLocationId, wide: true },
        { key: "to", label: t("原调入地点"), value: target.prefill.toLocationId, wide: true },
        { key: "arrival", label: t("原预计到达（UTC）"), value: target.prefill.plannedArrivalAt ?? t("待核实") }
      ]} />;
    }
    case "asset_exit.propose": return <RecordFacts items={[
      { key: "kind", label: t("原对象类型"), value: t(target.prefill.target.kind === "asset" ? "单件资产" : "经营批次") },
      { key: "id", label: t("原对象编号"), value: target.prefill.target.id, wide: true },
      { key: "quantity", label: t("准备数量"), value: target.prefill.quantity }
    ]} />;
    case "preventive.arrange": return <ForecastMaintenancePreparationFacts fields={target.prefill} />;
    case "partner.draft": {
      const canRead = () => [PARTNER_VIEW, "rental-os:station:view"].every(has);
      const canOpen = () => canRead() && host.pages.has(corePageKey("rental", PARTNER_PAGES.detail.id))
        && host.canAccess("rental", PARTNER_PAGES.detail.permissions);
      if (!canRead()) return <Alert type="warning" title={t("合作原件读取受限，请核对当前权限。")} />;
      return <RecordDetailStack>
        <RecordFacts items={[{ key: "revision", label: t("原修订"), value: target.prefill.expectedRevision }]} />
        <PartnerTermsFacts terms={target.prefill.terms} />
        {canOpen() && <Button onClick={() => {
          assertCurrent();
          if (!canOpen()) throw new Error(t("合作原件读取受限，请核对当前权限。"));
          host.navigate(resolveCorePageLocation(host.pages, { coreId: "rental", pageId: PARTNER_PAGES.detail.id,
            params: { agreementId: target.objectId } }));
        }}>{t("打开原合作协议")}</Button>}
      </RecordDetailStack>;
    }
    case "marketing.save_draft": {
      const canRead = () => forecastMarketingReadPermissions.some(has);
      const canOpen = () => canRead() && host.pages.has(corePageKey("rental", RENTAL_COMMERCIAL_PAGES.marketingPlanDetail.id))
        && host.canAccess("rental", RENTAL_COMMERCIAL_PAGES.marketingPlanDetail.permissions);
      if (!canRead()) return <Alert type="warning" title={t("建议操作权限或原版本已变化。")} />;
      return <RecordDetailStack>
        <ForecastMarketingPreparationFacts target={target} />
        {canOpen() && <Button onClick={() => {
          assertCurrent();
          if (!canOpen()) throw new Error(t("建议操作权限或原版本已变化。"));
          host.navigate(resolveCorePageLocation(host.pages, { coreId: "rental", pageId: RENTAL_COMMERCIAL_PAGES.marketingPlanDetail.id,
            params: { planId: target.objectId } }));
        }}>{t("打开原营销方案")}</Button>}
      </RecordDetailStack>;
    }
  }
}
