/** 本单承运进度只读获权原来源。签收和仓库实收继续走原检查，页面变化撤回旧结果。 */
import { canReadCarrierProgress, carrierOrderCurrent, readCarrierProgress,
  type StaffCarrierOrder } from "../../api/carrier-shipment";
import { contextEvents } from "../../core/context";
import { describeError } from "../../core/errors";
import { sessionEvents } from "../../core/session";

interface Runtime {
  epoch: number;
  visible: boolean;
  order: StaffCarrierOrder | null;
  parcels: Progress["parcels"];
  offSession?: () => void;
  offContext?: () => void;
}
const runtimes = new WeakMap<object, Runtime>();
function runtime(owner: object): Runtime {
  let state = runtimes.get(owner);
  if (!state) {
    state = { epoch: 0, visible: true, order: null, parcels: [] };
    runtimes.set(owner, state);
  }
  return state;
}
type Progress = Awaited<ReturnType<typeof readCarrierProgress>>;
const PARCEL_PAGE_SIZE = 50;
function parcelPage(parcel: Progress["parcels"][number], page = 1) {
  const total = parcel.contents.length, pages = Math.max(1, Math.ceil(total / PARCEL_PAGE_SIZE));
  const start = (page - 1) * PARCEL_PAGE_SIZE;
  return { ...parcel, contents: parcel.contents.slice(start, start + PARCEL_PAGE_SIZE), total, page, pages,
    first: total ? start + 1 : 0, last: Math.min(total, start + PARCEL_PAGE_SIZE) };
}
const empty = () => ({ loaded: false, busy: false, error: "", status: "", missingParcels: false, viewEpoch: 0,
  rows: [] as Progress["rows"], parcels: [] as ReturnType<typeof parcelPage>[], gaps: [] as string[] });

Component({
  options: { addGlobalClass: true },
  properties: { order: { type: Object, value: null as StaffCarrierOrder | null,
    observer() { if (runtimes.has(this)) this.openOrder(); } } },
  data: empty(),
  lifetimes: {
    attached() {
      const state = runtime(this);
      const changed = () => {
        if (state.order && !canReadCarrierProgress(state.order)) {
          this.withdraw();
          this.setData({ error: "本人、权限或地点范围已改变，请重新读取原订单。" });
        }
      };
      state.offSession = sessionEvents.on(changed);
      state.offContext = contextEvents.on(changed);
      this.openOrder();
    },
    detached() {
      const state = runtime(this);
      state.visible = false; this.withdraw(); state.offSession?.(); state.offContext?.(); runtimes.delete(this);
    }
  },
  pageLifetimes: {
    hide() { const state = runtime(this); state.visible = false; this.withdraw(); },
    show() { runtime(this).visible = true; }
  },
  methods: {
    withdraw() {
      const state = runtime(this);
      state.epoch++; state.order = null; state.parcels = [];
      this.setData(empty());
    },
    async openOrder() {
      const state = runtime(this);
      this.withdraw();
      const order = this.properties.order as StaffCarrierOrder | null;
      if (!state.visible || !order || !carrierOrderCurrent(order)) return;
      if (!canReadCarrierProgress(order)) {
        this.setData({ error: "查看承运进度需要当前订单和调度查看权限。" });
        return;
      }
      state.order = order;
      const epoch = state.epoch;
      const current = () => runtimes.get(this) === state && state.visible && state.epoch === epoch
        && state.order === order && canReadCarrierProgress(order);
      this.setData({ busy: true });
      try {
        const progress = await readCarrierProgress(order);
        if (!current()) return;
        // 完整原清单仅留本次组件内存，跨微信视图桥接时每个原包裹只送当前页。
        const { parcels, ...summary } = progress;
        state.parcels = parcels;
        this.setData({ ...summary, parcels: parcels.map(parcel => parcelPage(parcel)), viewEpoch: epoch, loaded: true });
      } catch (error) {
        if (current()) this.setData({ error: describeError(error).message });
      } finally { if (current()) this.setData({ busy: false }); }
    },
    onParcelPage(event: WechatMiniprogram.TouchEvent) {
      const state = runtimes.get(this);
      if (!state || this.data.busy || Number(event.currentTarget.dataset.epoch) !== state.epoch) return;
      if (!state.visible || !state.order || !canReadCarrierProgress(state.order)) {
        this.withdraw();
        this.setData({ error: "本人、权限或地点范围已改变，请重新读取原订单。" });
        return;
      }
      const id = String(event.currentTarget.dataset.parcel ?? "");
      const index = state.parcels.findIndex(parcel => parcel.id === id);
      const parcel = state.parcels[index], page = Number(event.currentTarget.dataset.page);
      if (!parcel || !Number.isSafeInteger(page) || page < 1
        || page > Math.max(1, Math.ceil(parcel.contents.length / PARCEL_PAGE_SIZE))) return;
      this.setData({ ["parcels[" + index + "]"]: parcelPage(parcel, page) });
    },
    onReload() { if (!this.data.busy) this.triggerEvent("reload"); }
  }
});
