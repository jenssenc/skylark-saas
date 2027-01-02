/** 真实保险使用独立原申请入口。准备、外部提交与只查原申请分别办理，当前权限由应用逐次复核。 */
import { Body, Controller, Get, Header, HttpCode, Inject, Param, Post, Query, Req } from "@nestjs/common";
import { RENTAL_HTTP_INSURANCE, type RentalHttpApplications } from "./http-applications";
import { rentalHttpIdempotencyKey } from "./http-context";

@Controller("rental/v1/orders/:orderId/insurance")
export class RentalInsuranceController {
  constructor(@Inject(RENTAL_HTTP_INSURANCE) private readonly app: RentalHttpApplications["insurance"]) {}

  @Get("catalog") @Header("Cache-Control", "no-store")
  catalog(@Param("orderId") orderId: string) { return this.app.catalog(orderId); }

  @Get() @Header("Cache-Control", "no-store")
  list(@Param("orderId") orderId: string, @Query("after") after?: string) { return this.app.list(orderId, after); }

  @Get(":insuranceId/operations/:operationId") @Header("Cache-Control", "no-store")
  original(@Param("orderId") orderId: string, @Param("insuranceId") insuranceId: string, @Param("operationId") id: string) {
    return this.app.original(orderId, insuranceId, id);
  }

  @Get(":insuranceId") @Header("Cache-Control", "no-store")
  detail(@Param("orderId") orderId: string, @Param("insuranceId") insuranceId: string) {
    return this.app.detail(orderId, insuranceId);
  }

  @Post(":insuranceId/prepare") @HttpCode(200) @Header("Cache-Control", "no-store")
  prepare(@Param("orderId") orderId: string, @Param("insuranceId") insuranceId: string, @Body() body: unknown,
    @Req() req: Parameters<typeof rentalHttpIdempotencyKey>[0]) {
    return this.app.prepare(orderId, insuranceId, body, rentalHttpIdempotencyKey(req));
  }

  @Post(":insuranceId/submit") @HttpCode(200) @Header("Cache-Control", "no-store")
  submit(@Param("orderId") orderId: string, @Param("insuranceId") insuranceId: string, @Body() body: unknown,
    @Req() req: Parameters<typeof rentalHttpIdempotencyKey>[0]) {
    return this.app.submit(orderId, insuranceId, body, rentalHttpIdempotencyKey(req));
  }

  @Post(":insuranceId/requests/:requestId/query") @HttpCode(200) @Header("Cache-Control", "no-store")
  reconcile(@Param("orderId") orderId: string, @Param("insuranceId") insuranceId: string, @Param("requestId") requestId: string) {
    return this.app.reconcile(orderId, insuranceId, requestId);
  }

  @Post(":insuranceId/quotes/:operationId/query") @HttpCode(200) @Header("Cache-Control", "no-store")
  queryQuote(@Param("orderId") orderId: string, @Param("insuranceId") insuranceId: string, @Param("operationId") operationId: string) {
    return this.app.queryQuote(orderId, insuranceId, operationId);
  }
}
