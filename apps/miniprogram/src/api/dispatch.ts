/** 本人原订单的运输进度沿正式客户会话读取。 */
import { createRentalMiniProgramDispatchApi } from "@rental-os/rental-core/clients/miniprogram";
import { request } from "../core/http";

export const dispatch = createRentalMiniProgramDispatchApi({ request });
