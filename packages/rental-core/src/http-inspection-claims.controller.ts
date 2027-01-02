/** 案件记录、受权原款关联与原号结果。费用、材料和客户回应分别沿原订单办理。 */
import { Body, Controller, Get, Header, HttpCode, Inject, Param, Post, Req } from "@nestjs/common";
import { RENTAL_HTTP_CLAIMS, type RentalHttpApplications } from "./http-applications";
import { rentalHttpIdempotencyKey } from "./http-context";

@Controller("rental/v1/inspection-claims/:orderId")
export class RentalInspectionClaimsController {
  constructor(@Inject(RENTAL_HTTP_CLAIMS) private readonly app: RentalHttpApplications["claims"]) {}

  @Get() detail(@Param("orderId") orderId: string) { return this.app.detail(orderId); }
  @Get("cases/:caseId/funds") @Header("Cache-Control", "private, no-store")
  funds(@Param("orderId") orderId: string, @Param("caseId") caseId: string) { return this.app.funds(orderId, caseId); }
  @Get("cases/:caseId/fund-links") @Header("Cache-Control", "private, no-store")
  fundLinks(@Param("orderId") orderId: string, @Param("caseId") caseId: string) { return this.app.fundLinks.detail(orderId, caseId); }
  @Get("cases/:caseId/fund-links/operations/:operationId") @Header("Cache-Control", "private, no-store")
  fundLinkOriginal(@Param("orderId") orderId: string, @Param("caseId") caseId: string, @Param("operationId") operationId: string) {
    return this.app.fundLinks.original(orderId, caseId, operationId);
  }
  @Post("cases/:caseId/fund-links") @HttpCode(200)
  linkFunds(@Param("orderId") orderId: string, @Param("caseId") caseId: string, @Body() input: unknown,
    @Req() req: { headers?: Record<string, unknown> }) {
    return this.app.fundLinks.record(orderId, caseId, input, rentalHttpIdempotencyKey(req));
  }
  @Get("operations/:operationId") original(@Param("orderId") orderId: string, @Param("operationId") operationId: string) {
    return this.app.original(orderId, operationId);
  }
  @Post("commands") @HttpCode(200) record(@Param("orderId") orderId: string, @Body() input: unknown,
    @Req() req: { headers?: Record<string, unknown> }) {
    return this.app.record(orderId, input, rentalHttpIdempotencyKey(req));
  }
}
