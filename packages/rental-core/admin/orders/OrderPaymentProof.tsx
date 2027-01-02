/** 线下处置只选本单的已完成凭证。上传不产生资金流水，断线后以原文件或同单目录核对。 */
import { useLayoutEffect, useRef, useState } from "react";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, FileUpload, Input, Select, type FileUploadItem } from "@rental-os/platform-admin/ui";
import type { FileAssetSummary } from "@rental-os/platform-contracts/files";
import { rentalOrderSessionScope, useRentalOrderContext } from "./page-context";
import { originalEvidencePutTarget } from "./original-exchange-inspection-media";
import { returnOperationHash } from "./return-operation-reference";
import { canReadOfflineProof } from "./offline-funding";
import styles from "./OrderDetail.module.css";

const accepted = ["image/jpeg", "image/png", "image/webp", "application/pdf"];
const matches = (file: FileAssetSummary, orderId: string) => file.status === "active" && file.businessModule === "rental-core"
  && file.businessType === "rental_order" && file.businessId === orderId && file.uploadScene === "offline-payment-proof"
  && !!file.storageProvider && !!file.id;

export function OrderPaymentProof({ orderId, value, onChange, disabled, onBusy, check }: {
  orderId: string; value?: string; onChange?: (value: string) => void; disabled: boolean;
  onBusy(busy: boolean): void; check(): void;
}) {
  const { api, session, getSession } = useRentalOrderContext(), { t } = useLocale();
  const [files, setFiles] = useState<FileUploadItem[]>([]), [list, setList] = useState<FileAssetSummary[]>();
  const [notice, setNotice] = useState("");
  const [simulation, setSimulation] = useState<string>();
  const canManageFiles = session.hasPermission("system:integration:manage") && canReadOfflineProof(session);
  const owner = useRef<AbortController | null>(null), working = useRef(false);
  useLayoutEffect(() => {
    const current = new AbortController();
    owner.current = current;
    return () => current.abort();
  }, [orderId]);

  const chooseReference = (id: string) => {
    if (working.current || disabled) return;
    setFiles([]);
    setNotice("");
    onChange?.(id);
  };

  const run = async (file?: File) => {
    const active = owner.current;
    if (!active || disabled || working.current) return;
    const current = () => {
      check();
      const auth = getSession();
      if (active.signal.aborted || !auth.hasPermission("system:integration:manage") || !canReadOfflineProof(auth))
        throw new DOMException("", "AbortError");
    };
    working.current = true;
    onBusy(true);
    setNotice("");
    let failure = file ? "凭证上传待核，请刷新同单凭证或重新选择原文件核对" : "凭证目录读取失败，请核对文件与财务权限后刷新";
    try {
      current();
      if (!file) {
        setList(undefined);
        const rows = await api.offlinePaymentProofs(orderId, { signal: active.signal });
        current();
        setList(rows.filter(row => matches(row, orderId)));
        return;
      }
      const fileName = file.name.trim();
      if (!fileName || fileName.length > 180 || !accepted.includes(file.type) || !file.size || file.size > 20 * 1024 * 1024) {
        failure = "请选择不超过 20 MiB 的图片或 PDF，文件名最多 180 字";
        throw new Error(t(failure));
      }
      const bytes = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
      const checksum = Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, "0")).join("");
      // 同一操作者重选原文件只核对原会话。服务端仍按实际上传字节冻结内容。
      const idempotencyKey = "rental-proof:" + await returnOperationHash([rentalOrderSessionScope(session), orderId, checksum]);
      current();
      const upload = await api.createOfflinePaymentProof(orderId, { fileName, sizeBytes: file.size, mimeType: file.type, idempotencyKey });
      current();
      if (!(upload.mode === "provider" || upload.mode === "simulation" && upload.provider === "local_mock")
        || !upload.sessionId || !upload.fileAssetId || !["pending_upload", "freeze_pending", "completed"].includes(upload.status))
        throw new Error(t("原附件上传状态待核对"));
      if (upload.mode === "provider" && upload.status === "pending_upload") {
        if (!upload.uploadUrl || !upload.uploadHeaders || !(Date.parse(upload.expiresAt) > Date.now())) throw new Error(t("原附件上传状态待核对"));
        const target = originalEvidencePutTarget(upload.uploadUrl, upload.uploadHeaders, file.type);
        const sent = await fetch(target.url, { method: "PUT", headers: target.headers, body: file, signal: active.signal,
          credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" });
        current();
        if (!sent.ok) throw new Error(t("原附件上传状态待核对"));
      }
      const result = await api.completeOfflinePaymentProof(upload.sessionId, checksum);
      current();
      if (!matches(result, orderId) || result.id !== upload.fileAssetId || result.fileName !== fileName || result.storageProvider !== upload.provider
        || result.sizeBytes !== file.size || result.mimeType !== file.type) throw new Error(t("原附件上传状态待核对"));
      setFiles([]);
      setList(undefined);
      setSimulation(result.storageProvider === "local_mock" ? result.id : undefined);
      onChange?.(result.id);
    } catch {
      if (active.signal.aborted) return;
      setNotice(t(failure));
      throw new Error(t(failure));
    } finally {
      working.current = false;
      if (!active.signal.aborted) onBusy(false);
    }
  };
  return <div className={styles.proofControls}>
    <Input aria-label={t("已完成的本单线下凭证引用")} placeholder={t("输入原凭证编号")} maxLength={191} disabled={disabled}
      value={value ?? ""} onChange={event => chooseReference(event.target.value)} />
    {canManageFiles && <>
      <ActionButton label={t("刷新同单凭证")} disabled={disabled} onAction={() => run()} />
      {list?.length === 0 && <p className={styles.note}>{t("尚无可读取的同单线下凭证")}</p>}
      {!!list?.length && <Select aria-label={t("选择同单凭证")} placeholder={t("选择同单凭证")} disabled={disabled}
        showSearch={{ optionFilterProp: "label" }} value={list.some(row => row.id === value) ? value : undefined}
        options={list.map(row => ({ value: row.id, label: [row.storageProvider === "local_mock" && t("模拟凭证"), row.fileName, row.id].filter(Boolean).join(" · ") }))}
        onChange={id => {
          setSimulation(list.find(row => row.id === id)?.storageProvider === "local_mock" ? id : undefined);
          chooseReference(id);
        }} />}
      <FileUpload label={t("选择线下凭证")} description={t("图片或 PDF，最大 20 MiB。上传完成后自动填入编号。")}
        accept={accepted.join(",")} multiple={false} maxSize={20 * 1024 * 1024} disabled={disabled} value={files}
        onChange={next => { setFiles(next); setNotice(""); if (next.length) onChange?.(""); }} />
      {files.length > 0 && <ActionButton label={t("上传本单凭证")} intent="upload" disabled={disabled || files.length !== 1 || !!files[0]?.error}
        onAction={() => run(files[0].file)} />}
    </>}
    {value && (simulation === value || list?.some(row => row.id === value && row.storageProvider === "local_mock")) &&
      <Alert type="warning" title={t("开发空间模拟凭证，未存储实际文件。正式空间须提供真实凭证。")}/>}
    {notice && <Alert type="warning" title={notice} />}
  </div>;
}
