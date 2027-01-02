/** 承运、保单与理赔各有唯一的签名地址。原始路径只选择验签器，不能为原账提供租户、订单或授权。 */
export const PROVIDER_CALLBACK_PATH = "rental/v1/provider-callbacks";
export const PROVIDER_CALLBACK_LIMIT = 262144;
export const PROVIDER_CALLBACK_CHANNELS = ["carrier", "policy", "claim"] as const;
export type ProviderCallbackChannel = typeof PROVIDER_CALLBACK_CHANNELS[number];
export const PROVIDER_CALLBACK_PROVIDER = "^[a-z][a-z0-9_-]{0,79}$";
export const PROVIDER_CALLBACK_INTEGRATION = "^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$";
const providerName = new RegExp(PROVIDER_CALLBACK_PROVIDER, "u");
const integration = new RegExp(PROVIDER_CALLBACK_INTEGRATION, "u");
const prefix = "/api/" + PROVIDER_CALLBACK_PATH + "/";

/** 保留集成编号的大小写。转发别名、编码路径、查询参数和员工端重写都不能改变签名目的地。 */
export function rentalProviderCallbackRoute(request: { method?: string; url?: string; originalUrl?: string; staffApiRequest?: boolean }) {
  if (request.method !== "POST" || !request.url?.startsWith(prefix) || request.staffApiRequest
    || request.originalUrl !== undefined && request.originalUrl !== request.url) return;
  const parts = request.url.slice(prefix.length).split("/");
  const channel = PROVIDER_CALLBACK_CHANNELS.find(value => value === parts[0]);
  if (parts.length !== 3 || !channel || !providerName.test(parts[1]) || !integration.test(parts[2])) return;
  return { channel, provider: parts[1], integrationId: parts[2] };
}
