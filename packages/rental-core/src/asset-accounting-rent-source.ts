/** 冻结正文缺证保留原财务拒绝。经营交接读口仅消费已核权的原行定位和实物依据。 */
import { ServiceUnavailableException } from "@nestjs/common";
import type { OrderRentBasis } from "./order-rent-basis";

export class RentConfirmationSourceInvalid extends ServiceUnavailableException {
  constructor(readonly quoteLine: number, readonly original?: OrderRentBasis) {
    super("原确认分摊记录不能核对");
    // 已核原行只供服务端内部定位，常规异常序列化保留原拒绝信息。
    Object.defineProperty(this, "original", { enumerable: false });
  }
}
