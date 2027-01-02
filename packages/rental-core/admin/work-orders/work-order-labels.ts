import type { RentalWorkOrderType } from "@rental-os/rental-core";

export const WORK_ORDER_TYPE_LABELS: Record<RentalWorkOrderType, string> = {
  cleaning: "清洁",
  restock: "补货/缺件",
  calibration: "校准",
  repair: "维修"
};

export const WORK_ORDER_STATUS_LABELS: Record<string, { label: string; tone: "neutral" | "info" | "warning" | "success" | "error" }> = {
  pending: { label: "待处理", tone: "neutral" },
  in_progress: { label: "处理中", tone: "info" },
  pending_review: { label: "待验收", tone: "warning" },
  completed: { label: "已完成", tone: "success" },
  rejected: { label: "验收驳回", tone: "error" },
  cancelled: { label: "已取消", tone: "neutral" }
};
