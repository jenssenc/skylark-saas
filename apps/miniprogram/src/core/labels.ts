/** 原客户页面词条入口。公共词条沿 Rental 客户客户端，逐笔履约状态在本端呈现。 */
import { fulfillmentLabel as rentalFulfillmentLabel } from "@rental-os/rental-core/clients/miniprogram";
export { inventoryLabel, pricingUnitLabel, membershipLabel, reviewLabel, qualificationLabel, chargeLabel, extensionLabel, paymentMethodLabel, categoryIcon, categoryImage } from "@rental-os/rental-core/clients/miniprogram";

export function fulfillmentLabel(code?: string | null) {
  return code === "carrier_shipping" ? "承运寄送" : rentalFulfillmentLabel(code);
}

const allocationLabels: Record<string, string> = {
  pre_assigned: "预分配", locked: "已锁定", allocated: "已分配", picked_up: "已领取",
  consumed: "已领用", returned: "已归还", released: "已释放"
};

/** 沿本人订单的逐条履约状态展示，分批归还的数量保持各自原值。 */
export function allocationLabel(status: string) {
  return Object.prototype.hasOwnProperty.call(allocationLabels, status) ? allocationLabels[status] : status;
}
