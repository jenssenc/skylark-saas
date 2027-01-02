/** 运输异常通知沿原通知账办理。这里只声明来源和原号，收件资料由服务端从原订单读取。 */
import { z } from "zod";
import { assetProfileId } from "./asset-operating-profile";
import { dispatchOperation } from "./transport-dispatch";
import type { RentalNotificationSendLogV1 } from "./contracts";

export const DISPATCH_INCIDENT_NOTIFICATION_EVENT = "dispatch.incident";
export const DISPATCH_INCIDENT_NOTIFICATION_KEY = "dispatch.incident:";
export const DISPATCH_NOTIFICATION_DELIVERY = ["unverified", "queued", "accepted", "delivered", "failed", "unknown"] as const;
export type DispatchNotificationDelivery = typeof DISPATCH_NOTIFICATION_DELIVERY[number];
const revision = z.number().int().min(1).max(2147483647);
export const dispatchNotificationSource = z.object({ routeId: z.string().uuid(), revision,
  incidentRevision: revision, incidentOperationId: dispatchOperation, stop: revision.max(100) }).strict();
export const dispatchNotificationSend = dispatchNotificationSource.extend({ operationId: dispatchOperation,
  templateId: assetProfileId, templateVersion: z.string().trim().min(1).max(191),
  variables: z.record(z.string().max(1000)).refine(value => Object.keys(value).length <= 30),
  confirmed: z.literal(true) }).strict();
export const dispatchNotificationOriginal = z.object({ operationId: dispatchOperation }).strict();
export type DispatchNotificationSource = z.infer<typeof dispatchNotificationSource>;
export type DispatchNotificationSend = z.infer<typeof dispatchNotificationSend>;
export type DispatchNotificationOriginal = z.infer<typeof dispatchNotificationOriginal>;
/** 获权准备只投影原短信模板的填写资料，供应商编码与原订单联系资料留在服务端。 */
export interface DispatchNotificationTemplate {
  templateId: string; templateVersion: string; name: string; title: string; body: string;
  variables: Array<{ name: string; label: string; required: boolean }>;
}
export type DispatchNotificationLog = Pick<RentalNotificationSendLogV1, "id" | "eventCode" | "channel" | "status" | "createdAt">;
export interface DispatchNotificationReference extends DispatchNotificationSource {
  planRevision: number; orderId: string; notificationId: string; operationId: string;
  recipientScope: "order_contact"; recordedAt: string;
}
export interface DispatchNotificationObservation {
  reference: DispatchNotificationReference;
  incidentDelivery: DispatchNotificationDelivery;
  original: DispatchNotificationLog;
  reasons: string[];
}
export type DispatchNotificationReceipt = { status: "unknown" }
  | { status: "queued"; operationId: string; observation: DispatchNotificationObservation }
  /** 仅标识原拒绝请求的定位。旧接口可能未提供，不能由此认定通知已与异常绑定。 */
  | { status: "rejected"; operationId: string; message: string; source?: DispatchNotificationSource };

/** 受理不等于送达，失联和模拟均不能充当本次异常的已送达证据。 */
export function dispatchNotificationDelivery(status: string): DispatchNotificationDelivery {
  switch (status) {
    case "queued": return "queued";
    case "sent": case "delivery_pending": return "accepted";
    case "delivered": return "delivered";
    case "failed": case "delivery_failed": return "failed";
    case "delivery_uncertain": return "unknown";
    default: return "unverified";
  }
}
