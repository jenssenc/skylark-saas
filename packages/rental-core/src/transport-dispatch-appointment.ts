/** 普通配送地址、服务预约及无单列服务的余量回收改约。原商品、租期和逐项费用保持原件，确认依据由后台明确代录。 */
import { z } from "zod";
import { assetProfileId, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import type { RentalDeliveryAddressSnapshot } from "./contracts";

const instant = z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)));
const assetProfileOperation = z.string().regex(new RegExp(ASSET_PROFILE_OPERATION_PATTERN));
const text = (length: number) => z.string().trim().min(1).max(length);
const draft = z.object({ recipient: text(120), phone: text(40).regex(/^\+?[0-9][0-9\s()-]{5,38}$/u),
  countryCode: text(8).optional(), province: text(100), city: text(100), district: text(100).optional(),
  detail: text(500), postalCode: text(20).optional() }).strict();
export const dispatchAppointmentPreparation = z.object({ orderId: assetProfileId, operationId: assetProfileOperation,
  expectedUpdatedAt: instant, deliveryAddressId: assetProfileId.optional(), deliveryAddressDraft: draft.optional(),
  collectionAt: instant.optional(),
  services: z.array(z.object({ occurrenceId: text(640), scheduledStartAt: instant, scheduledEndAt: instant,
    serviceLocationId: assetProfileId }).strict()).max(100).optional() }).strict().superRefine((value, ctx) => {
    if (value.deliveryAddressId && value.deliveryAddressDraft) ctx.addIssue({ code: "custom", message: "地址来源只能选一种" });
    const keys = value.services?.map(row => row.occurrenceId) ?? [];
    if (new Set(keys).size !== keys.length) ctx.addIssue({ code: "custom", message: "服务发生项不能重复" });
    if (!value.deliveryAddressId && !value.deliveryAddressDraft && !keys.length && !value.collectionAt)
      ctx.addIssue({ code: "custom", message: "请明确本次更正的地址、原服务预约或余量回收时点" });
    if (value.collectionAt && (value.deliveryAddressId || value.deliveryAddressDraft || value.services !== undefined))
      ctx.addIssue({ code: "custom", message: "余量回收改约不能同时更改地址或原服务" });
    if (value.services?.some(row => Date.parse(row.scheduledEndAt) <= Date.parse(row.scheduledStartAt)))
      ctx.addIssue({ code: "custom", message: "服务预约结束须晚于开始" });
  });
export const dispatchAppointmentConfirmation = z.object({ orderId: assetProfileId, operationId: assetProfileOperation,
  preparedOperationId: assetProfileOperation, previewHash: z.string().regex(/^[a-f0-9]{64}$/u),
  customerConfirmed: z.literal(true), confirmationReference: text(191), reason: text(500) }).strict();
export const dispatchAppointmentOriginal = z.object({ orderId: assetProfileId, operationId: assetProfileOperation,
  phase: z.enum(["prepare", "apply"]) }).strict();
export type DispatchAppointmentPreparation = z.infer<typeof dispatchAppointmentPreparation>;
export type DispatchAppointmentConfirmation = z.infer<typeof dispatchAppointmentConfirmation>;
export type DispatchAppointmentOriginal = z.infer<typeof dispatchAppointmentOriginal>;

export interface DispatchAppointmentPreview {
  status: "prepared";
  orderId: string;
  operationId: string;
  expectedUpdatedAt: string;
  previewHash: string;
  expiresAt: string;
  currency: string;
  payableAmount: number;
  depositAmount: number;
  preAuthAmount: number;
  differenceAmount: 0;
  /** 仅限无单列配送服务的普通本地余量回收；不改变计租结束、逾期或费用。 */
  collectionAt?: string;
  /** 明文联系电话沿原获权地址入口读取。 */
  deliveryAddressSnapshot?: Omit<RentalDeliveryAddressSnapshot, "phone">;
  services: Array<{ occurrenceId: string; serviceId: string; name: string; quantity: number;
    scheduledStartAt: string; scheduledEndAt: string; serviceLocationId: string; changed: boolean }>;
  confirmationChannel: "admin_recorded";
  inventory: "recheck_on_confirm";
}
export type DispatchAppointmentReceipt = DispatchAppointmentPreview
  | { status: "committed"; orderId: string; operationId: string; changeId: string; updatedAt: string }
  | { status: "rejected"; orderId: string; operationId: string; phase: "prepare" | "apply"; message: string }
  | { status: "unknown" };
