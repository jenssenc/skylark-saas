/** 原案件与承保记录的受权报案、核款和分款入口。资金事实沿受信交易，分款保存原款关联与修订。 */
import { Body, Controller, Get, Header, HttpCode, Inject, Param, Post, Req } from "@nestjs/common";
import { RENTAL_HTTP_CLAIMS, type RentalHttpApplications } from "./http-applications";
import { rentalHttpIdempotencyKey } from "./http-context";

type Params = { orderId: string; insuranceId: string; caseId: string };
type Request = Parameters<typeof rentalHttpIdempotencyKey>[0];

@Controller("rental/v1/orders/:orderId/insurance/:insuranceId/claims/:caseId")
export class RentalInsuranceClaimController {
  constructor(@Inject(RENTAL_HTTP_CLAIMS) private readonly claims: RentalHttpApplications["claims"]) {}

  @Get() @Header("Cache-Control", "private, no-store")
  detail(@Param() target: Params) { return this.claims.insurance.detail(target); }

  @Get("operations/:operationId") @Header("Cache-Control", "private, no-store")
  original(@Param() target: Params, @Param("operationId") id: string) { return this.claims.insurance.original(target, id); }

  @Get("fund-links") @Header("Cache-Control", "private, no-store")
  fundLinks(@Param() target: Params) { return this.claims.insurance.fundLinks(target); }

  @Get("fund-links/operations/:operationId") @Header("Cache-Control", "private, no-store")
  fundLinkOriginal(@Param() target: Params, @Param("operationId") id: string) {
    return this.claims.insurance.fundLinkOriginal(target, id);
  }

  @Post("fund-links") @HttpCode(200) @Header("Cache-Control", "private, no-store")
  linkFunds(@Param() target: Params, @Body() input: unknown, @Req() req: Request) {
    return this.claims.insurance.linkFunds(target, input, rentalHttpIdempotencyKey(req));
  }

  @Post("charge-reductions") @HttpCode(200) @Header("Cache-Control", "private, no-store")
  reduceCharge(@Param() target: Params, @Body() input: unknown, @Req() req: Request) {
    return this.claims.insurance.reduceCharge(target, input, rentalHttpIdempotencyKey(req));
  }

  @Get("charge-reductions/operations/:operationId") @Header("Cache-Control", "private, no-store")
  reductionOriginal(@Param() target: Params, @Param("operationId") id: string) {
    return this.claims.insurance.reductionOriginal(target, id);
  }

  @Post("submit") @HttpCode(200) @Header("Cache-Control", "private, no-store")
  submit(@Param() target: Params, @Body() input: unknown, @Req() req: Request) {
    return this.claims.insurance.submit(target, input, rentalHttpIdempotencyKey(req));
  }

  @Post("verify-payment") @HttpCode(200) @Header("Cache-Control", "private, no-store")
  verify(@Param() target: Params, @Body() input: unknown, @Req() req: Request) {
    return this.claims.insurance.verifyPayment(target, input, rentalHttpIdempotencyKey(req));
  }

  @Post("requests/:requestId/query") @HttpCode(200) @Header("Cache-Control", "private, no-store")
  query(@Param() target: Params, @Param("requestId") id: string) { return this.claims.insurance.query(target, id); }
}
