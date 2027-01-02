/** 本人主动读取逐件披露的原图。图片只留当前页面内存，隐藏、换本人或换服务时立即清除。 */
import type { ClientInspectionClaimMaterials } from "@rental-os/rental-core/clients/miniprogram";
import { claimMaterials } from "../../api/claim-materials";
import { contextVersion, currentSession, principalVersion, sessionEvents } from "../../core/session";

type Material = ClientInspectionClaimMaterials["materials"][number];
interface Instance {
  data: { orderId: string; available: boolean; busy: boolean; loaded: boolean; error: string;
    items: Array<Material & { label: string; inspection: string; exception: string; uploaded: string; disclosed: string }>; selected: string; image: string };
  setData(value: Record<string, unknown>): void;
  epoch: number; shown: boolean; unsubscribe?: () => void;
  clear(): void; current(epoch: number, scope: string): boolean;
}
function owner() {
  const session = currentSession();
  return session?.customer.customerType === "personal"
    ? JSON.stringify([principalVersion(), contextVersion(), session.tenantCode, session.customer.customerId, session.serviceCode]) : "";
}

function materialTime(value?: string) {
  if (!value || !Number.isFinite(Date.parse(value))) return "待核实";
  return new Date(value).toISOString().replace("T", " ").replace("Z", " UTC");
}

Component({
  options: { addGlobalClass: true },
  properties: { orderId: { type: String, value: "", observer(this: Instance) { this.clear(); } } },
  data: { available: false, busy: false, loaded: false, error: "", items: [] as Material[], selected: "", image: "" },
  lifetimes: {
    attached(this: Instance) {
      this.shown = true;
      this.clear();
      this.unsubscribe = sessionEvents.on(() => this.clear());
    },
    detached(this: Instance) { this.shown = false; this.unsubscribe?.(); this.unsubscribe = undefined; this.clear(); }
  },
  pageLifetimes: {
    show(this: Instance) { this.shown = true; this.clear(); },
    hide(this: Instance) { this.shown = false; this.clear(); }
  },
  methods: {
    clear(this: Instance) {
      this.epoch = (this.epoch ?? 0) + 1;
      if (this.data.image) wx.revokeBufferURL(this.data.image);
      this.setData({ available: !!owner(), busy: false, loaded: false, error: "", items: [], selected: "", image: "" });
    },
    current(this: Instance, epoch: number, scope: string) {
      return this.shown && this.epoch === epoch && !!scope && scope === owner();
    },
    async refresh(this: Instance) {
      if (this.data.busy || !owner() || !this.shown) return;
      this.clear();
      const epoch = this.epoch, scope = owner(), orderId = this.data.orderId;
      this.setData({ busy: true });
      try {
        const view = await claimMaterials.list(orderId);
        if (!this.current(epoch, scope)) return;
        if (view.orderId !== orderId || !Array.isArray(view.materials)) throw new Error();
        this.setData({ loaded: true, items: view.materials.map((item, index) => {
          const exceptionIndex = item.source?.exceptionIndex;
          return { ...item, label: "检查照片 " + (index + 1),
            inspection: item.source?.inspectionId || "待核实",
            exception: Number.isInteger(exceptionIndex) && exceptionIndex >= 0 ? String(exceptionIndex + 1) : "待核实",
            uploaded: materialTime(item.uploadedAt), disclosed: materialTime(item.disclosedAt) };
        }) });
      } catch {
        if (this.current(epoch, scope)) this.setData({ items: [], error: "材料或查看权限暂不可核对，请重新读取。" });
      } finally { if (this.current(epoch, scope)) this.setData({ busy: false }); }
    },
    async view(this: Instance, event: WechatMiniprogram.TouchEvent) {
      const material = this.data.items.find(item => item.materialId === event.currentTarget.dataset.id);
      if (!material || this.data.busy || !owner() || !this.shown) return;
      const selected = material.materialId === this.data.selected;
      const epoch = ++this.epoch, scope = owner(), orderId = this.data.orderId;
      if (this.data.image) wx.revokeBufferURL(this.data.image);
      this.setData({ selected: "", image: "", error: "" });
      if (selected) return;
      this.setData({ busy: true });
      try {
        const bytes = await claimMaterials.content(orderId, material.materialId);
        if (!this.current(epoch, scope)) return;
        if (bytes.byteLength !== material.sizeBytes || !["image/png", "image/jpeg"].includes(material.mediaType)) throw new Error();
        this.setData({ selected: material.materialId, image: wx.createBufferURL(bytes) });
      } catch {
        if (this.current(epoch, scope)) this.setData({ items: [], loaded: false, error: "材料或查看授权已变化，请重新读取。" });
      } finally { if (this.current(epoch, scope)) this.setData({ busy: false }); }
    },
    imageError(this: Instance) {
      if (this.data.image) wx.revokeBufferURL(this.data.image);
      this.setData({ selected: "", image: "", error: "图片暂不可显示，请重新读取。" });
    }
  }
});
