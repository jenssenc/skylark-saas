/** 只传递原始请求和部署登记的接收器。验签、原件、权益与入账均由各自独立的原交易处理，
 * 对外只确认本次回执已处理，不返回原单、客户、商户或内部核验失败细节。 */
import { BadRequestException, Controller, Header, HttpCode, HttpException, Inject, Post, Req,
  ServiceUnavailableException, SetMetadata, UnauthorizedException } from "@nestjs/common";
import { RAW_HTTP_RESPONSE } from "@rental-os/platform-server/request-id";
import { PaymentWebhookRateLimiter } from "@rental-os/platform-server/integration-payment";
import { getRequestIdentity } from "@rental-os/platform-server/request-identity";
import type { IncomingMessage } from "node:http";
import type { RentalDispatchCarrierCallbackAccess } from "./dispatch-carrier-callback-access";
import type { RentalInsuranceCallbackAccess } from "./rental-insurance-callback-access";
import { PROVIDER_CALLBACK_PATH, PROVIDER_CALLBACK_LIMIT, rentalProviderCallbackRoute,
  type ProviderCallbackChannel } from "./provider-callback-route";

export const RENTAL_PROVIDER_CALLBACKS = Symbol("rental.provider.callbacks");
export interface RentalProviderCallbacks {
  readonly carrier?: RentalDispatchCarrierCallbackAccess;
  readonly insurance?: Pick<RentalInsuranceCallbackAccess, "receivePolicy">;
  readonly claims?: Pick<RentalInsuranceCallbackAccess, "receiveClaim">;
}
type Request = IncomingMessage & { ip?: string; rawBody?: Buffer; originalUrl?: string; staffApiRequest?: boolean };
const unavailable = () => new ServiceUnavailableException("当前无法核实该业务回执，请保留原事件号");

@Controller(PROVIDER_CALLBACK_PATH)
export class RentalProviderCallbackController {
  private readonly limiter = new PaymentWebhookRateLimiter();
  constructor(@Inject(RENTAL_PROVIDER_CALLBACKS) private readonly callbacks: RentalProviderCallbacks) {}

  @Post("carrier/:provider/:integrationId") @HttpCode(200)
  @SetMetadata(RAW_HTTP_RESPONSE, true) @Header("Cache-Control", "no-store")
  carrier(@Req() request: Request) { return this.receive("carrier", request); }

  @Post("policy/:provider/:integrationId") @HttpCode(200)
  @SetMetadata(RAW_HTTP_RESPONSE, true) @Header("Cache-Control", "no-store")
  policy(@Req() request: Request) { return this.receive("policy", request); }

  @Post("claim/:provider/:integrationId") @HttpCode(200)
  @SetMetadata(RAW_HTTP_RESPONSE, true) @Header("Cache-Control", "no-store")
  claim(@Req() request: Request) { return this.receive("claim", request); }

  private async receive(channel: ProviderCallbackChannel, request: Request) {
    if (!this.limiter.allow(request.ip)) throw new HttpException("渠道回执过于频繁", 429);
    const target = rentalProviderCallbackRoute(request), identity = getRequestIdentity();
    if (!target || target.channel !== channel || !identity || Reflect.ownKeys(identity).length)
      throw new UnauthorizedException("渠道回执必须使用原签名地址和独立请求");
    const { carrier, insurance, claims } = this.callbacks;
    const accept = channel === "carrier" ? carrier?.receive.bind(carrier) : channel === "policy"
      ? insurance?.receivePolicy.bind(insurance) : claims?.receiveClaim.bind(claims);
    if (!accept) throw unavailable();
    // 保留重复签名头的原始顺序，禁止将解析后的 JSON 重新编码后交给验签器。
    const { rawBody, headersDistinct } = request;
    if (!Buffer.isBuffer(rawBody) || !rawBody.length || rawBody.length > PROVIDER_CALLBACK_LIMIT || !headersDistinct
      || (request.headers["content-encoding"] ?? "identity").toLowerCase() !== "identity")
      throw new BadRequestException("渠道回执需要有界、未压缩的原始正文");
    const headers: Record<string, string | readonly string[]> = Object.create(null);
    for (const [key, values] of Object.entries(headersDistinct)) {
      if (!values?.length) throw new BadRequestException("回执请求头不完整");
      headers[key] = values.length === 1 ? values[0] : values;
    }
    try {
      const receipt = await accept({ provider: target.provider, integrationId: target.integrationId, rawBody, headers });
      if (receipt.status === "recorded" || receipt.status === "superseded") return { received: true };
    } catch (error) {
      if (error instanceof HttpException && [400, 401, 403, 409].includes(error.getStatus()))
        throw new HttpException("原渠道回执未通过核验", error.getStatus());
      throw unavailable();
    }
    throw unavailable();
  }
}
