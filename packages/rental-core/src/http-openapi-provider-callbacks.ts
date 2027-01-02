/** 原渠道的入站回执只返回确认，不公开原租赁对象；恢复仍由有权经办人走原件查询。 */
import type { ContractOperation } from "./http-openapi-contract";
import { PROVIDER_CALLBACK_CHANNELS, PROVIDER_CALLBACK_INTEGRATION, PROVIDER_CALLBACK_LIMIT,
  PROVIDER_CALLBACK_PATH, PROVIDER_CALLBACK_PROVIDER } from "./provider-callback-route";

const names = { carrier: "承运运输事件", policy: "承保和保单变更", claim: "保险报案和理赔" } as const;
const operationIds = { carrier: "receiveRentalCarrierCallback", policy: "receiveRentalPolicyCallback",
  claim: "receiveRentalClaimCallback" } as const;
export const RENTAL_PROVIDER_CALLBACK_OPERATIONS: ContractOperation[] = PROVIDER_CALLBACK_CHANNELS.map(channel => ({
  method: "post", path: "/api/" + PROVIDER_CALLBACK_PATH + "/" + channel + "/{provider}/{integrationId}",
  tag: "Integrations", operationId: operationIds[channel],
  summary: names[channel] + "须以原渠道签名的原始字节提交，按已验签的原申请和事件核回。缺少参加者时不可用。",
  permissions: [], authRequired: false, rateLimited: true,
  parameters: [
    { name: "provider", in: "path", required: true, schema: { type: "string", pattern: PROVIDER_CALLBACK_PROVIDER } },
    { name: "integrationId", in: "path", required: true, schema: { type: "string", pattern: PROVIDER_CALLBACK_INTEGRATION } }
  ],
  requestContentType: "application/octet-stream",
  requestSchema: { type: "string", format: "binary", minLength: 1, maxLength: PROVIDER_CALLBACK_LIMIT,
    description: "原渠道签名正文。按对应服务协议携带签名头，不接受压缩或重新编码。" },
  successStatus: 200, rawResponseContentType: "application/json",
  responseSchema: { type: "object", required: ["received"], additionalProperties: false,
    properties: { received: { type: "boolean", enum: [true] } } },
  errorResponses: {
    "401": { description: "缺少有效原签名或原商户绑定", schema: "GenericObject" },
    "409": { description: "事件与原件冲突", schema: "GenericObject" },
    "503": { description: "未启用相应渠道或本次无法核清，保留原事件号核查", schema: "GenericObject" }
  }
}));
