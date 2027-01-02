/** 本人材料只经当前客户会话读取，冻结字节不使用公开地址或下载缓存。 */
import { createRentalMiniProgramClaimMaterialsApi } from "@rental-os/rental-core/clients/miniprogram";
import { request } from "../core/http";

export const claimMaterials = createRentalMiniProgramClaimMaterialsApi({ request,
  readBytes: (path, options) => request<ArrayBuffer>(path, { ...options, responseType: "arraybuffer" }) });
