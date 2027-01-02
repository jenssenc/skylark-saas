/** 原运输异常的获权后续读取。检查、案件和通知分别沿原业务办理，引用只说明原件关系。 */
import { z } from "zod";
import { assetProfileId } from "./asset-operating-profile";
import type { RentalNotificationSendLogV1 } from "./contracts";
import type { DispatchLocal, DispatchManifestItem, DispatchRouteIncident, DispatchRoute } from "./transport-dispatch";
import type { DispatchNotificationDelivery, DispatchNotificationReference, DispatchNotificationTemplate } from "./transport-dispatch-notifications";

const revision = z.number().int().min(1).max(2147483647);
export const dispatchFollowUpQuery = z.object({
  routeId: z.string().uuid(), revision: revision.optional(), incidentRevision: revision, stop: revision.max(100),
  /** 只核调用者已持有的原通知号；原订单通知不证明本次运输异常已通知。 */
  notificationId: assetProfileId.optional()
}).strict();
export type DispatchFollowUpQuery = z.infer<typeof dispatchFollowUpQuery>;
export const DISPATCH_FOLLOW_UP_STATES = ["available", "pending", "restricted"] as const;
export type DispatchFollowUpState = typeof DISPATCH_FOLLOW_UP_STATES[number];
export interface DispatchFollowUpInspection {
  inspectionId: string; revision: number; stage: "pickup" | "return"; locationId: string;
  /** 交接前已存在的领取检查仅供基线回读，不视为本次异常的事后检查。 */
  role: "baseline" | "handover";
  items: Array<{ sourceAllocationId: string; allocationId: string; itemGroupId: string; assetId: string | null; quantity: number }>;
}
export interface DispatchFollowUpView {
  routeId: string; revision: number; planRevision: number; state: DispatchRoute["state"]; observedAt: string;
  incident: DispatchRouteIncident & { revision: number; operationId: string; occurredAt: string; stop: number };
  stop: number; source: DispatchLocal; locationId: string; items: DispatchManifestItem[];
  /** 仅有异常前或同刻的基线时保留 pending。canRecord 表示当前动作权限，实际阶段由原订单核定。 */
  inspection: { state: DispatchFollowUpState; canRecord: boolean; references: DispatchFollowUpInspection[]; reasons: string[] };
  claims: {
    state: DispatchFollowUpState; sourceVersion: string | null;
    references: Array<{ inspectionId: string; exceptionIndex: number; allocationId: string; quantity: number;
      caseId: string | null; caseRevision: number | null; caseState: "open" | "closed" | null; canRegister: boolean }>;
    reasons: string[];
  };
  /** available 表示原消息可读。只有 reference 精确核回本次异常站点时才投影 incidentDelivery。 */
  notifications: {
    scope: "order"; state: DispatchFollowUpState; canRead: boolean; canSend: boolean;
    incidentDelivery: DispatchNotificationDelivery;
    reference?: DispatchNotificationReference;
    /** 当前原异常尚无绑定且发送准备通过时返回，旧响应缺字段沿原通知只读。 */
    templates?: DispatchNotificationTemplate[];
    original: Pick<RentalNotificationSendLogV1, "id" | "eventCode" | "channel" | "status" | "createdAt"> | null;
    reasons: string[];
  };
}
