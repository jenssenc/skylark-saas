/** 本机只保留办理人、异常站点及操作定位。受理和渠道投递分别沿原通知查证。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { DISPATCH_MANAGE, assetProfileId, dispatchNotificationSend, dispatchNotificationSource, dispatchOperation,
  type DispatchFollowUpView, type DispatchNotificationReceipt, type DispatchNotificationTemplate } from "@rental-os/rental-core";
import { rentalOrderSessionScope, useRentalOrderContext } from "../orders/page-context";
import { followUpIncidentDeliveryLabels, useDispatchFollowUpText } from "./follow-up-messages";
import type { DispatchWork } from "./useDispatch";

type Reference = { operationId: string; revision: number };
type Known = Exclude<DispatchNotificationReceipt, { status: "unknown" }>;
function reference(value: unknown): Reference | null {
  const row = value as Reference | null;
  return row && Object.keys(row).length === 2 && dispatchOperation.safeParse(row.operationId).success
    && Number.isSafeInteger(row.revision) && row.revision > 0 ? row : null;
}

function templates({ notifications }: DispatchFollowUpView) {
  const { templates: items, reference, original, state, canRead, canSend } = notifications;
  if (!canRead || !canSend || state !== "pending" || reference || original || !Array.isArray(items)) return [];
  return items.filter(item => item && assetProfileId.safeParse(item.templateId).success
    && items.filter(row => row?.templateId === item.templateId).length === 1
    && typeof item.templateVersion === "string" && !!item.templateVersion.trim() && !!item.name?.trim()
    && typeof item.title === "string" && !!item.body?.trim() && Array.isArray(item.variables)
    && item.variables.every(field => field && /^\w+$/u.test(field.name) && field.name !== "__proto__"
      && typeof field.label === "string" && typeof field.required === "boolean")
    && new Set(item.variables.map(field => field.name)).size === item.variables.length);
}

function matches(receipt: DispatchNotificationReceipt, id: string, view: DispatchFollowUpView, saved: Reference | null): receipt is Known {
  if (!receipt || receipt.status === "unknown" || receipt.operationId !== id) return false;
  if (receipt.status === "rejected") {
    // 旧拒绝只带操作号，只有本机保留的本站原号才能与它相认。拒绝本身不代表已绑定通知。
    if (!("source" in receipt)) return !!saved && !!receipt.message;
    const ref = dispatchNotificationSource.safeParse(receipt.source).data;
    return !!receipt.message && !!ref && ref.routeId === view.routeId && ref.incidentRevision === view.incident.revision
      && ref.incidentOperationId === view.incident.operationId && ref.stop === view.stop
      && ref.revision >= ref.incidentRevision && ref.revision <= view.revision && (!saved || ref.revision === saved.revision);
  }
  if (receipt.status !== "queued" || !receipt.observation) return false;
  const { reference: ref, original, incidentDelivery, reasons } = receipt.observation;
  return !!ref && !!original && ref.operationId === id && ref.routeId === view.routeId && ref.planRevision === view.planRevision
    && ref.incidentRevision === view.incident.revision && ref.incidentOperationId === view.incident.operationId
    && Number.isSafeInteger(ref.revision) && ref.revision >= ref.incidentRevision && ref.revision <= view.revision
    && (!saved || saved.revision === ref.revision) && ref.stop === view.stop && ref.orderId === view.source.orderId
    && ref.recipientScope === "order_contact" && assetProfileId.safeParse(ref.notificationId).success
    && (!view.notifications.reference || view.notifications.reference.notificationId === ref.notificationId)
    && ref.notificationId === original.id && original.eventCode === "dispatch.incident" && original.channel === "sms"
    && [ref.recordedAt, original.createdAt].every(at => Number.isFinite(Date.parse(at))) && Array.isArray(reasons)
    && Object.prototype.hasOwnProperty.call(followUpIncidentDeliveryLabels, incidentDelivery);
}

export function useDispatchNotification(work: DispatchWork, view: DispatchFollowUpView) {
  const { t } = useDispatchFollowUpText();
  const { getSession, references, session } = useRentalOrderContext();
  const owner = rentalOrderSessionScope(session);
  // 返仓后路线修订已变，仍应按原异常和站点找到未决操作。
  const key = owner && "rental:dispatch-notice:v1:" + JSON.stringify([owner, view.routeId, view.incident.revision, view.stop]);
  let storage: Storage | undefined, locks: LockManager | undefined;
  try { storage = window.localStorage; locks = navigator.locks; } catch { /* 已持有的原号仍可读。 */ }
  const read = () => references.read(storage, key, reference);
  const saved = read();
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState("");
  const [receipt, setReceipt] = useState<Known>(), [reviewOnly, setReviewOnly] = useState(false);
  const active = useRef(false), generation = useRef(0), running = useRef(false);
  useLayoutEffect(() => { active.current = true; return () => { active.current = false; generation.current++; }; }, []);
  useEffect(() => {
    const change = (event: StorageEvent) => {
      if (event.key && event.key !== key) return;
      generation.current++;
      setReviewOnly(true); setReceipt(undefined); setProblem(t("通知办理已变化，请先核对原号。"));
    };
    window.addEventListener("storage", change);
    return () => window.removeEventListener("storage", change);
  }, [key]);
  const canRead = () => work.current() && view.notifications.canRead && getSession().hasPermission("system:integration:manage")
    && getSession().hasPermission("rental-os:order:view");
  const canManage = () => canRead() && work.manage && getSession().hasPermission(DISPATCH_MANAGE);
  const persist = !!key && !!storage && !!locks && !saved.blocked;
  const options = canManage() && !reviewOnly && !receipt && !saved.pending ? templates(view) : [];
  const unknown = t("通知结果未核清，只能按原操作号查询，请勿重发。");
  const changed = t("原路线、异常或短信模板已变化，请重新读取原异常后续。");
  const rejected = new Error(t("该操作号的通知未入队。"));
  const perform = async (fn: (check: () => void) => Promise<void>) => {
    const version = generation.current;
    const check = () => {
      work.check();
      if (!active.current || generation.current !== version || !canRead()) throw new DOMException("Aborted", "AbortError");
    };
    check();
    if (running.current) throw new Error(t("正在核对原通知。"));
    running.current = true; setBusy(true); setProblem(""); setReceipt(undefined);
    try { await work.protect(() => fn(check)); }
    catch (error) {
      if (active.current && version === generation.current) {
        setReviewOnly(true);
        if (error !== rejected)
          setProblem(error instanceof Error && error.message === changed ? changed : unknown);
      }
      throw error;
    } finally {
      running.current = false;
      if (active.current) setBusy(false);
    }
  };
  const accept = (result: DispatchNotificationReceipt, id: string, ref: Reference | null) => {
    if (!matches(result, id, view, ref)) throw new Error(unknown);
    setReceipt(result); setReviewOnly(true);
    if (ref) {
      try { references.clear(storage, key, ref); }
      catch { setProblem(t("原结果已核实，本机原号暂未清理，请继续核对原号。")); }
    }
  };
  const recover = (id: string) => perform(async check => {
    if (!dispatchOperation.safeParse(id).success || saved.pending && id !== saved.pending.operationId) throw new Error(unknown);
    const result = await work.api.notificationOriginal({ operationId: id });
    check();
    accept(result, id, saved.pending);
  });
  const send = (template: DispatchNotificationTemplate, variables: Record<string, string>) => perform(async check => {
    if (!locks || !storage || !persist || !canManage() || !options.includes(template)) throw new Error(changed);
    await locks.request(key, { ifAvailable: true }, async lock => {
      check();
      const before = read();
      if (!lock || before.pending || before.blocked) throw new Error(unknown);
      const { routeId, revision, stop, incident } = view;
      const fresh = await work.api.followUp({ routeId, stop, incidentRevision: incident.revision });
      check();
      if (!canManage() || fresh.routeId !== routeId || fresh.revision !== revision || fresh.planRevision !== view.planRevision
        || fresh.incident?.operationId !== incident.operationId || fresh.incident.revision !== incident.revision
        || fresh.stop !== stop || fresh.locationId !== view.locationId || fresh.source?.orderId !== view.source.orderId
        || fresh.source.direction !== view.source.direction || fresh.source.occurrenceId !== view.source.occurrenceId
        || !templates(fresh).some(item => JSON.stringify(item) === JSON.stringify(template))) throw new Error(changed);
      const command = dispatchNotificationSend.parse({ routeId, revision, stop, incidentRevision: incident.revision,
        incidentOperationId: incident.operationId, templateId: template.templateId, templateVersion: template.templateVersion,
        variables, confirmed: true, operationId: crypto.randomUUID() });
      const current = read();
      if (current.pending || current.blocked) throw new Error(unknown);
      const ref = { operationId: command.operationId, revision };
      references.retain(storage, key, ref);
      setReviewOnly(true);
      const result = await work.api.notificationSend(command);
      check();
      accept(result, command.operationId, ref);
      if (result.status !== "queued") throw rejected;
    });
  });
  return { canRead: canRead(), persist, pending: saved.pending, options, receipt, busy, problem, recover, send };
}
