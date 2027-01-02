/** 采用准备只打开原退出表单。保留预分配对象/原号，提交前复读权属与建议，未知不换号重做。 */
import { useEffect, useRef, useState } from "react";
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { useCorePageHost } from "@rental-os/platform-admin/core";
import { formSnapshotFingerprint } from "@rental-os/platform-admin/forms";
import { ActionButton, Alert, Button, RecordFacts } from "@rental-os/platform-admin/ui";
import { ASSET_EXIT_READ_CODES, type AssetExitCommand, type AssetExitReceipt, type AssetExitSource, type ForecastAdvice,
  type ForecastAdvicePreparation, type ForecastAssetExitPreparation } from "@rental-os/rental-core";
import { createRentalForecastClient } from "@rental-os/rental-core/clients/forecast";
import { AssetExitEditor } from "../catalog/AssetExitEditor";
import { useRentalCatalogPageContext } from "../catalog/page-context";
import { assetExitLocation, RENTAL_CATALOG_PAGES } from "../catalog/pages";
import { parseExitReference, type ExitRef } from "../catalog/asset-exit-reference";
import { useAssetOperation } from "../catalog/useAssetOperation";
import { rentalOrderSessionIdentity, type RentalOrderPageContext } from "../orders/page-context";
import { useAdviceText } from "./advice-messages";
import { validAdvice } from "./useForecastAdvice";

export function ForecastExitPreparation({ value, preparation, target, context, scope, assertAdvice }: {
  value: ForecastAdvice; preparation: ForecastAdvicePreparation; target: ForecastAssetExitPreparation;
  context: RentalOrderPageContext; scope: string; assertAdvice(): void;
}) {
  const { t } = useAdviceText(), catalog = useRentalCatalogPageContext(), host = useCorePageHost();
  const [source, setSource] = useState<AssetExitSource>(), [receipt, setReceipt] = useState<Exclude<AssetExitReceipt, { status: "unknown" }>>();
  const [busy, setBusy] = useState(false), [denied, setDenied] = useState(false), [problem, setProblem] = useState("");
  const generation = useRef(0), running = useRef<object | undefined>(undefined), currentSource = useRef(source);
  currentSource.current = source;
  const mayRead = () => {
    const session = context.getSession(), has = (code: string) => session.hasPermission(code);
    return !denied && document.visibilityState !== "hidden" && session.sessionVerified && session.authenticated && !session.user?.isSaasAdmin
      && rentalOrderSessionIdentity(session, context.runtime.currentSessionEpoch()) === scope
      && ASSET_EXIT_READ_CODES.some(has) && (target.prefill.target.kind === "asset"
        ? ["rental-core:asset:view", "rental-core:asset:manage"].some(has)
          && ["rental-core:asset:profile:view", "rental-core:asset:profile:manage"].some(has)
        : ["rental-core:asset:batch:view", "rental-core:asset:batch:manage"].some(has));
  };
  const canOpenOriginal = () => mayRead() && host.pages.has(corePageKey("rental", RENTAL_CATALOG_PAGES.exitDetail.id))
    && host.canAccess("rental", RENTAL_CATALOG_PAGES.exitDetail.permissions);
  const matches = (ref: ExitRef, result: Exclude<AssetExitReceipt, { status: "unknown" }>) => result.id === ref.id
    && result.operationId === ref.operationId && result.action === ref.action && (result.status === "committed"
      ? result.revision === ref.expectedRevision + 1 : result.expectedRevision === ref.expectedRevision);
  const remember = (ref: ExitRef, result: AssetExitReceipt) => {
    if (result.status !== "unknown" && matches(ref, result)) setReceipt(result);
    return result;
  };
  const work = useAssetOperation<ExitRef, AssetExitReceipt>(catalog, { name: "asset-exit", parse: parseExitReference, current: mayRead,
    onDenied() { setDenied(true); currentSource.current = undefined; setSource(undefined); setReceipt(undefined); },
    original: async ref => {
      const version = generation.current, result = await catalog.api.exitReceipt(ref.id, ref.action, ref.operationId);
      work.check(); assertAdvice();
      if (version !== generation.current) throw new DOMException("Aborted", "AbortError");
      return remember(ref, result);
    }, matches });
  const clear = () => {
    generation.current++; running.current = undefined; currentSource.current = undefined;
    setSource(undefined); setReceipt(undefined); setProblem(""); setBusy(false);
  };
  useEffect(() => {
    const hidden = () => { if (document.visibilityState === "hidden") clear(); };
    document.addEventListener("visibilitychange", hidden); window.addEventListener("pagehide", clear);
    return () => { generation.current++; document.removeEventListener("visibilitychange", hidden); window.removeEventListener("pagehide", clear); };
  }, []);
  const stillPrepared = async () => {
    work.check(); assertAdvice();
    const advice = createRentalForecastClient({ request: (path, request) => context.requestOriginal(path, {
      method: request.method === "GET" ? "get" : "post", data: request.data, retryAuthentication: false
    }) });
    const fresh = await advice.advice.detail(value.adviceId); work.check(); assertAdvice();
    if (!validAdvice(fresh, value.locationId) || fresh.adviceId !== value.adviceId || fresh.revision !== value.revision
      || fresh.adviceHash !== value.adviceHash || formSnapshotFingerprint(fresh.preparation) !== formSnapshotFingerprint(preparation)
      || Date.parse(fresh.expiresAt) <= Date.now() || Date.parse(preparation.expiresAt) <= Date.now()
      || !context.getSession().hasPermission("rental-core:asset:exit:manage"))
      throw new Error(t("准备期限已过，请核对原号；不能用此准备另建申请。"));
  };
  const sourceFor = async () => {
    const next = await work.protect(() => catalog.api.exitSource(target.prefill.target.kind, target.prefill.target.id));
    work.check(); assertAdvice();
    if (formSnapshotFingerprint(next.target) !== formSnapshotFingerprint(target.prefill.target)
      || next.itemGroupId !== value.itemGroupId || next.target.locationId !== value.locationId
      || !Number.isSafeInteger(target.prefill.quantity) || target.prefill.quantity <= 0 || next.remainingQuantity < target.prefill.quantity)
      throw new Error(t("原准备与当前权属、地点、型号或数量不一致，请重新核对。"));
    return next;
  };
  const open = async () => {
    work.check(); if (running.current || work.busy) return;
    const request = {}, version = generation.current; running.current = request; setBusy(true); setProblem("");
    currentSource.current = undefined; setSource(undefined);
    try {
      await stillPrepared(); const next = await sourceFor();
      if (version !== generation.current) throw new DOMException("Aborted", "AbortError");
      currentSource.current = next; setSource(next);
    } catch (error) {
      if (version === generation.current && mayRead()) setProblem(error instanceof Error ? error.message : t("原退出单读取待核，请核对当前退出与资产权限。"));
      throw error;
    } finally { if (running.current === request) { running.current = undefined; setBusy(false); } }
  };
  const ownPending = work.pending?.id === target.objectId && work.pending.operationId === target.operationId && work.pending.action === "propose";
  const submit = async (command: AssetExitCommand) => {
    const version = generation.current;
    const originalSource = currentSource.current;
    if (!originalSource || source !== originalSource || command.operationId !== target.operationId || command.expectedRevision !== 0
      || !("fields" in command) || command.fields.quantity !== target.prefill.quantity
      || formSnapshotFingerprint(command.fields.target) !== formSnapshotFingerprint(target.prefill.target))
      throw new Error(t("原准备与当前权属、地点、型号或数量不一致，请重新核对。"));
    await stillPrepared(); const fresh = await sourceFor();
    if (version !== generation.current) throw new DOMException("Aborted", "AbortError");
    if (formSnapshotFingerprint(fresh) !== formSnapshotFingerprint(originalSource)) {
      currentSource.current = undefined; setSource(undefined);
      throw new Error(t("原准备与当前权属、地点、型号或数量不一致，请重新核对。"));
    }
    const ref: ExitRef = { id: target.objectId, operationId: target.operationId, action: "propose", expectedRevision: 0 };
    const answer = await work.run({ ref, assertWrite() {
      assertAdvice();
      if (currentSource.current !== originalSource || Date.parse(preparation.expiresAt) <= Date.now())
        throw new Error(t("准备期限已过，请核对原号；不能用此准备另建申请。"));
    }, send: async () => {
      const result = await catalog.api.exitCommand(ref.id, "propose", command); work.check(); assertAdvice();
      if (version !== generation.current) throw new DOMException("Aborted", "AbortError");
      return remember(ref, result);
    } });
    currentSource.current = undefined; setSource(undefined);
    if (answer.status === "rejected") throw new Error(t("原退出申请明确拒绝"));
  };
  const expired = Date.parse(preparation.expiresAt) <= Date.now() || Date.parse(value.expiresAt) <= Date.now();
  if (!mayRead()) return <Alert type="warning" title={t("原退出单读取待核，请核对当前退出与资产权限。")} />;
  return <>
    <Alert type="info" title={t("原退出申请只保存人工申请，审批、交接与资金沿原退出单分别办理。")} />
    <RecordFacts items={[{ key: "quantity", label: t("准备数量"), value: target.prefill.quantity },
      { key: "object", label: t("原对象编号"), value: target.prefill.target.id }]} />
    {problem && <Alert type="warning" title={problem} />}
    {expired && <Alert type="warning" title={t("准备期限已过，请核对原号；不能用此准备另建申请。")} />}
    {work.pending && <Alert type="warning" title={t("原退出申请结果待核，请沿准备中的原号读取。")}
      description={work.pending.id + " · " + work.pending.operationId}
      action={ownPending ? <ActionButton label={t("核对原操作")} disabled={work.busy}
        onAction={async () => { await work.run(); currentSource.current = undefined; setSource(undefined); }} /> : undefined} />}
    {receipt && <Alert type={receipt.status === "committed" ? "success" : "warning"}
      title={t(receipt.status === "committed" ? "原退出申请已记录" : "原退出申请明确拒绝")}
      description={receipt.id + " · " + receipt.operationId} action={receipt.status === "committed" && canOpenOriginal() ? <Button onClick={() => {
        work.check(); assertAdvice();
        if (!canOpenOriginal()) return;
        host.navigate(resolveCorePageLocation(host.pages, assetExitLocation(receipt.id)));
      }}>{t("读取原退出单")}</Button> : undefined} />}
    {!expired && !receipt && !value.effect?.originalRevision && context.session.hasPermission("rental-core:asset:exit:manage")
      && <ActionButton label={t("打开原退出申请")} pending={busy} disabled={work.busy || work.blocked || !!work.pending} onAction={open} />}
    {source && <AssetExitEditor key={target.operationId} edit={{ action: "propose", source, preparation: target }} places={[]}
      disabled={busy || work.busy || work.blocked || !!work.pending || expired} submit={submit}
      recover={ownPending ? async () => { await work.run(); currentSource.current = undefined; setSource(undefined); } : undefined}
      onClose={() => { currentSource.current = undefined; setSource(undefined); }} />}
  </>;
}
