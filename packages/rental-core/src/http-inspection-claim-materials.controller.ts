/** 内部案件与客户本人使用独立响应。原生媒体在宿主最终复权后才发出。 */
import { Body, Controller, Get, Header, HttpCode, Inject, Param, Post, Req, Res, UnauthorizedException } from "@nestjs/common";
import type { ClientRequestContext } from "./client-context";
import { RENTAL_HTTP_CLAIM_MATERIALS, type RentalHttpApplications } from "./http-applications";
import { rentalHttpIdempotencyKey } from "./http-context";
import { rentalNativeResponse } from "./http-native-response";

type Application = RentalHttpApplications["claimMaterials"];
type CustomerRequest = { client?: ClientRequestContext };
type Response = { setHeader(name: string, value: string): unknown; send(value: Buffer): unknown };

function customer(req: CustomerRequest) {
  if (!req.client) throw new UnauthorizedException("请登录本人账号");
  return req.client;
}

function send(response: Response, file: Awaited<ReturnType<Application["read"]>>) {
  const out = rentalNativeResponse(response);
  out.setHeader("Cache-Control", "private, no-store");
  out.setHeader("Vary", "Authorization");
  out.setHeader("Content-Type", file.mediaType);
  out.setHeader("Content-Length", String(file.bytes.length));
  out.setHeader("X-Content-Type-Options", "nosniff");
  out.send(file.bytes);
}

@Controller("rental/v1/inspection-claims/:orderId/cases/:caseId/materials")
export class RentalClaimMaterialsController {
  constructor(@Inject(RENTAL_HTTP_CLAIM_MATERIALS) private readonly app: Application) {}

  @Get() @Header("Cache-Control", "no-store")
  detail(@Param("orderId") orderId: string, @Param("caseId") caseId: string) {
    return this.app.detail(orderId, caseId);
  }

  // 原号允许 content，静态 operations 前缀须先于影像参数路由登记。
  @Get("operations/:operationId") @Header("Cache-Control", "no-store")
  original(@Param("orderId") orderId: string, @Param("caseId") caseId: string, @Param("operationId") id: string) {
    return this.app.original(orderId, caseId, id);
  }

  @Get(":materialId/content")
  async content(@Param("orderId") orderId: string, @Param("caseId") caseId: string,
    @Param("materialId") id: string, @Res() response: Response) {
    send(response, await this.app.read(orderId, caseId, id));
  }

  @Post("commands") @HttpCode(200) @Header("Cache-Control", "no-store")
  record(@Req() req: { headers?: Record<string, unknown> }, @Param("orderId") orderId: string,
    @Param("caseId") caseId: string, @Body() body: unknown) {
    return this.app.record(orderId, caseId, body, rentalHttpIdempotencyKey(req));
  }

}

@Controller("client/v1/orders/:orderId/claim-materials")
export class ClientClaimMaterialsController {
  constructor(@Inject(RENTAL_HTTP_CLAIM_MATERIALS) private readonly app: Application) {}

  @Get() @Header("Cache-Control", "private, no-store") @Header("Vary", "Authorization")
  detail(@Req() req: CustomerRequest, @Param("orderId") orderId: string) {
    return this.app.customerDetail(customer(req), orderId);
  }

  @Get(":materialId/content")
  async content(@Req() req: CustomerRequest, @Param("orderId") orderId: string, @Param("materialId") id: string,
    @Res() response: Response) {
    send(response, await this.app.customerRead(customer(req), orderId, id));
  }
}
