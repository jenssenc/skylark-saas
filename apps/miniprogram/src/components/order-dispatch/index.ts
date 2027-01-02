/** 本人按需读取最小运输投影。隐藏或会话变化后撤下上次结果，迟到响应不回填。 */
import { presentPersonalCarrier, type DispatchPersonalProgress } from "@rental-os/rental-core/clients/miniprogram";
import { dispatch } from "../../api/dispatch";
import { formatBusinessDateTime, zoneLabel } from "../../core/time";
import { contextVersion, currentSession, principalVersion, sessionEvents } from "../../core/session";

type Stop = DispatchPersonalProgress["stops"][number];
type Appointment = NonNullable<DispatchPersonalProgress["appointment"]>;
const statuses: Record<Stop["status"], string> = {
  scheduled: "已安排", travelling: "前往交接地点", arrived: "已到场，待交接",
  in_transit: "回收在途", completed: "本次运输已完成", follow_up: "待商户跟进"
};
type Row = { direction: string; label: string; status: string; planLabel: string; plannedAt: string };
type AppointmentView = {
  unverified: boolean; changeId: string; changedAt: string; addressChanged: string; collectionAt: string; empty: boolean;
  windows: { occurrenceId: string; name: string; quantity: number; startAt: string; endAt: string }[];
  reasons: string[];
};
const appointmentReasons: Record<string, string> = {
  "回收时点沿本次已生效更正确认，实际排车进度另行核对": "回收时刻以本次生效的更正为准。",
  "配送预约依据待核，已核生效更正保留原更正号与生效时间": "配送预约依据待核，已核生效更正保留原更正号与生效时间。",
  "原配送预约或生效更正收据待核，请沿原订单和已持有的更正号查询": "原配送预约或生效更正收据待核，请沿原订单和已持有的更正号查询。",
  "原单未单列配送服务预约窗，实际配送安排沿原调度进度核对": "原单未单列配送服务预约窗，实际配送安排沿原调度进度核对。",
  "此为原更正生效时的预约，当前安排请读取本人订单最新进度": "此为原更正生效时的预约，当前安排请读取本人订单最新进度。"
};
const instant = (value: string) => new Date(value).toISOString().slice(0, 19).replace("T", " ") + " UTC";

function verify(view: DispatchPersonalProgress, orderId: string, changeId?: string) {
  if (view?.orderId !== orderId || !Array.isArray(view.stops)
    || new Set(view.stops.map(row => row.direction)).size !== view.stops.length
    || view.stops.some(row => !["outbound", "collection"].includes(row.direction)
      || row.previousPlanOnly !== undefined && (typeof row.previousPlanOnly !== "boolean" || row.previousPlanOnly && row.status !== "follow_up")
      || !Object.prototype.hasOwnProperty.call(statuses, row.status) || !Number.isFinite(Date.parse(row.plannedAt)))) throw new Error();
  const appointment = view.appointment;
  if (!appointment) { if (changeId) throw new Error(); return; }
  if (!["available", "unverified"].includes(appointment.state)
    || appointment.selection !== (changeId ? "original" : "current")
    || (changeId && appointment.changeId !== changeId)
    || !(appointment.changeId === null || typeof appointment.changeId === "string" && !!appointment.changeId)
    || !(appointment.changedAt === null || typeof appointment.changedAt === "string" && Number.isFinite(Date.parse(appointment.changedAt)))
    || !(appointment.addressChanged === null || typeof appointment.addressChanged === "boolean")
    || (appointment.collectionAt !== undefined && (appointment.state !== "available"
      || typeof appointment.collectionAt !== "string" || !Number.isFinite(Date.parse(appointment.collectionAt))))
    || !Array.isArray(appointment.reasons) || appointment.reasons.some(reason => typeof reason !== "string")
    || !Array.isArray(appointment.windows)
    || new Set(appointment.windows.map(row => row.occurrenceId)).size !== appointment.windows.length
    || appointment.windows.some(row => !row.occurrenceId || !row.serviceId || typeof row.name !== "string" || !row.name
      || !Number.isSafeInteger(row.quantity) || row.quantity <= 0
      || !Number.isFinite(Date.parse(row.scheduledStartAt)) || !Number.isFinite(Date.parse(row.scheduledEndAt))
      || Date.parse(row.scheduledStartAt) >= Date.parse(row.scheduledEndAt))
    || appointment.state === "unverified" && appointment.windows.length > 0) throw new Error();
}

function present(appointment?: Appointment): AppointmentView | null {
  if (!appointment) return null;
  return {
    unverified: appointment.state === "unverified", changeId: appointment.changeId ?? "未提供",
    changedAt: appointment.changedAt ? instant(appointment.changedAt) : "未提供",
    addressChanged: appointment.addressChanged === null ? "更址依据未提供" : appointment.addressChanged ? "已更址" : "本次更正未更址",
    collectionAt: appointment.collectionAt ? instant(appointment.collectionAt) : "",
    empty: appointment.state === "available" && !appointment.collectionAt && appointment.windows.length === 0 && !appointment.reasons.length,
    windows: appointment.windows.map((row, index) => ({ occurrenceId: row.occurrenceId,
      name: String(index + 1) + ". " + row.name, quantity: row.quantity,
      startAt: instant(row.scheduledStartAt), endAt: instant(row.scheduledEndAt) })),
    reasons: Array.from(new Set(appointment.reasons.map(reason => appointmentReasons[reason] ?? "部分预约依据仍须与商户核对。")))
  };
}
interface Instance {
  data: { orderId: string; shipped: boolean; timeZone: string; available: boolean; busy: boolean; loaded: boolean; error: string; returned: boolean; rows: Row[];
    appointment: AppointmentView | null; original: AppointmentView | null; changeId: string; originalError: string };
  setData(data: Record<string, unknown>): void;
  epoch: number; shown: boolean; unsubscribe?: () => void;
  clear(returned?: boolean): void;
  current(epoch: number, scope: string, orderId: string): boolean;
  read(changeId?: string): Promise<void>;
}
function owner() {
  const session = currentSession();
  return session?.customer.customerType === "personal"
    ? JSON.stringify([principalVersion(), contextVersion(), session.tenantCode, session.customer.customerId, session.serviceCode]) : "";
}

Component({
  options: { addGlobalClass: true },
  properties: {
    orderId: { type: String, value: "", observer(this: Instance) { this.clear(); } },
    shipped: { type: Boolean, value: false, observer(this: Instance) { this.clear(); } },
    timeZone: { type: String, value: "", observer(this: Instance) { this.clear(); } }
  },
  data: { available: false, busy: false, loaded: false, error: "", returned: false, rows: [] as Row[],
    carrier: null as ReturnType<typeof presentPersonalCarrier> | null, zone: "",
    appointment: null as AppointmentView | null, original: null as AppointmentView | null, changeId: "", originalError: "" },
  lifetimes: {
    attached(this: Instance) {
      this.shown = true; this.clear();
      this.unsubscribe = sessionEvents.on(() => this.clear());
    },
    detached(this: Instance) { this.shown = false; this.unsubscribe?.(); this.unsubscribe = undefined; this.clear(); }
  },
  pageLifetimes: {
    show(this: Instance) { this.shown = true; this.clear(true); },
    hide(this: Instance) { this.shown = false; this.clear(true); }
  },
  methods: {
    clear(this: Instance, returned = false) {
      this.epoch = (this.epoch ?? 0) + 1;
      this.setData({ available: !!owner() && !!this.data.orderId, busy: false, loaded: false, error: "", returned, rows: [],
        carrier: null, zone: "", appointment: null, original: null, changeId: "", originalError: "" });
    },
    current(this: Instance, epoch: number, scope: string, orderId: string) {
      return this.shown && this.epoch === epoch && !!scope && scope === owner() && orderId === this.data.orderId;
    },
    refresh(this: Instance) { return this.read(); },
    onChangeId(this: Instance, event: WechatMiniprogram.Input) {
      if (this.data.busy || !this.shown || !owner()) return;
      this.setData({ changeId: event.detail.value, original: null, originalError: "" });
    },
    readOriginal(this: Instance) {
      const id = this.data.changeId.trim();
      if (id) void this.read(id);
    },
    async read(this: Instance, changeId?: string) {
      if (this.data.busy || !owner() || !this.data.orderId || !this.shown || (changeId && this.data.shipped)) return;
      const epoch = ++this.epoch, scope = owner(), orderId = this.data.orderId;
      this.setData({ busy: true, original: null, originalError: "", returned: false,
        ...(!changeId ? { loaded: false, appointment: null, carrier: null, zone: "", error: "", rows: [] } : {}) });
      try {
        const view = changeId ? await dispatch.appointmentOriginal(orderId, changeId) : await dispatch.progress(orderId);
        if (!this.current(epoch, scope, orderId)) return;
        verify(view, orderId, changeId);
        if (this.data.shipped) {
          const carrier = presentPersonalCarrier(view), zone = this.data.timeZone;
          this.setData({ loaded: true, zone: zone ? zoneLabel(zone) : "UTC", carrier: { ...carrier,
            rows: carrier.rows.map(row => ({ label: row.label, at: zone ? formatBusinessDateTime(row.at, zone) : instant(row.at) })) } });
          return;
        }
        if (view.carrier) throw new Error();
        if (changeId) { this.setData({ original: present(view.appointment) }); return; }
        this.setData({ loaded: true, appointment: present(view.appointment), changeId: view.appointment?.changeId ?? "",
          rows: view.stops.map(row => ({ direction: row.direction,
            label: row.direction === "outbound" ? "送货" : "回收",
            status: row.previousPlanOnly ? "尚未重新排车，待商户跟进" : statuses[row.status],
            planLabel: row.previousPlanOnly ? "上次计划到场" : row.status === "follow_up" ? "该趟原计划到场" : "计划到场",
            plannedAt: instant(row.plannedAt) })) });
      } catch (error) {
        if (this.current(epoch, scope, orderId)) {
          const status = (error as { status?: number; response?: { status?: number } })?.response?.status
            ?? (error as { status?: number })?.status;
          this.setData({ original: null,
            ...([401, 403, 404].includes(status ?? 0) ? { changeId: "" } : {}),
            ...(!changeId || [401, 403, 404].includes(status ?? 0) ? { loaded: false, appointment: null, carrier: null, zone: "", rows: [],
              error: "运输进度或查看权限暂不可核对，请以原本人和所属服务重新读取。" } : {}),
            ...(changeId ? { originalError: "本单原更正或查看权限暂不可核对，请核原更正号后重新读取。" } : {}) });
        }
      } finally { if (this.current(epoch, scope, orderId)) this.setData({ busy: false }); }
    }
  }
});
