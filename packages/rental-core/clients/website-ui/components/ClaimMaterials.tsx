/** 本人主动查看已披露的原图。离页、切换身份或收起时释放当前内存地址。 */
import { useEffect, useRef, useState } from "react";
import type { ClientInspectionClaimMaterials } from "@rental-os/rental-core/clients/website";
import { claimMaterialsApi } from "../data/authClient";
import { Receipt } from "./SiteIcon";

type Material = ClientInspectionClaimMaterials["materials"][number];

function materialTime(value?: string) {
  if (!value || !Number.isFinite(Date.parse(value))) return undefined;
  return new Date(value).toISOString();
}

export function ClaimMaterials({ orderId, current, en }: { orderId: string; current(): boolean; en: boolean }) {
  const [items, setItems] = useState<Material[]>();
  const [selected, setSelected] = useState<{ id: string; url: string }>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const version = useRef(0);
  const image = useRef("");

  const release = () => {
    version.current++;
    if (image.current) URL.revokeObjectURL(image.current);
    image.current = "";
  };
  function clear() {
    release();
    setSelected(undefined);
    setBusy(false);
    setFailed(false);
  }
  useEffect(() => {
    clear(); setItems(undefined);
    const hide = () => {
      if (document.hidden) { clear(); setItems(undefined); }
    };
    const leave = () => { clear(); setItems(undefined); };
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", leave);
    return () => { document.removeEventListener("visibilitychange", hide); window.removeEventListener("pagehide", leave); release(); };
  }, [orderId, current]);

  async function view(item?: Material) {
    if (busy || !current()) return;
    clear();
    if (item && item.materialId === selected?.id) return;
    const captured = version.current;
    const active = () => current() && captured === version.current;
    setBusy(true);
    try {
      if (!item) {
        setItems(undefined);
        const list = await claimMaterialsApi.list(orderId);
        if (list.orderId !== orderId || !Array.isArray(list.materials)) throw new Error();
        if (active()) setItems(list.materials);
      } else {
        const bytes = await claimMaterialsApi.content(orderId, item.materialId);
        if (!active()) return;
        if (bytes.byteLength !== item.sizeBytes || !["image/png", "image/jpeg"].includes(item.mediaType)) throw new Error();
        image.current = URL.createObjectURL(new Blob([bytes], { type: item.mediaType }));
        setSelected({ id: item.materialId, url: image.current });
      }
    } catch {
      if (active()) { setItems(undefined); setFailed(true); }
    } finally {
      if (active()) setBusy(false);
    }
  }
  if (!current()) return null;
  return <section className="order-section claim-materials" aria-busy={busy}>
    <h2><Receipt aria-hidden="true" />{en ? "Inspection evidence" : "检查材料"}</h2>
    <button type="button" className="button button-outline" disabled={busy} onClick={() => void view()}>
      {busy ? (en ? "Loading…" : "读取中…") : items ? (en ? "Refresh" : "刷新材料") : (en ? "View shared files" : "查看商户向我披露的材料")}
    </button>
    {failed && <p role="alert">{en ? "Could not verify access. Refresh to try again." : "暂时无法核对查看权限，请重新读取。"}</p>}
    {items?.length === 0 && <p role="status">{en ? "No files have been shared with you." : "目前没有向你披露的材料。"}</p>}
    {items?.map((item, index) => {
      const open = selected?.id === item.materialId;
      const uploadedAt = materialTime(item.uploadedAt);
      const disclosedAt = materialTime(item.disclosedAt);
      const unverified = en ? "Not verified" : "待核实";
      const exceptionIndex = item.source?.exceptionIndex;
      const label = en ? `Inspection photo ${index + 1}` : `检查照片 ${index + 1}`;
      return <div className="claim-material" key={item.materialId}>
        <button type="button" className="button button-outline" aria-expanded={open} disabled={busy} onClick={() => void view(item)}>
          {open ? (en ? "Hide" : "收起") : label}
        </button>
        <dl className="spec-list">
          <div><dt>{en ? "Original inspection" : "原检查编号"}</dt><dd>{item.source?.inspectionId || unverified}</dd></div>
          <div><dt>{en ? "Exception item" : "异常项"}</dt><dd>{Number.isInteger(exceptionIndex) && exceptionIndex >= 0 ? exceptionIndex + 1 : unverified}</dd></div>
          <div><dt>{en ? "Uploaded" : "上传时间"}</dt><dd><time dateTime={uploadedAt}>{uploadedAt ? uploadedAt.replace("T", " ").replace("Z", " UTC") : unverified}</time></dd></div>
          <div><dt>{en ? "Shared" : "披露时间"}</dt><dd><time dateTime={disclosedAt}>{disclosedAt ? disclosedAt.replace("T", " ").replace("Z", " UTC") : unverified}</time></dd></div>
        </dl>
        {open && <img src={selected.url} alt={label} onError={() => { clear(); setFailed(true); }} />}
      </div>;
    })}
  </section>;
}
