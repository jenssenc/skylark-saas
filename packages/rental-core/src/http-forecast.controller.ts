/** 经营分析只读入口。范围与来源由应用重核，不接受客户端事实或隐含跨空间查询。 */
import { BadRequestException, Body, Controller, Get, Header, HttpCode, Inject, Param, Post, Req } from "@nestjs/common";
import { RENTAL_HTTP_FORECAST, type RentalHttpApplications } from "./http-applications";
import { forecastCapture, forecastEvaluate, forecastId, forecastList, forecastOperation, forecastQuery, readForecastInput } from "./forecast-validation";
import { rentalHttpIdempotencyKey } from "./http-context";
@Controller("rental/v1/forecast")
export class RentalForecastController {
  constructor(@Inject(RENTAL_HTTP_FORECAST) private readonly forecast: RentalHttpApplications["forecast"]) {}
  @Post("sources") @HttpCode(200) @Header("Cache-Control", "no-store")
  sources(@Body() input: unknown) {
    return this.forecast.sources(readForecastInput(forecastQuery, input));
  }
  @Post("runs") @HttpCode(200) @Header("Cache-Control", "no-store")
  capture(@Req() req: { headers?: Record<string, unknown> }, @Body() value: unknown) {
    const input = readForecastInput(forecastCapture, value);
    if (rentalHttpIdempotencyKey(req) !== input.operationId) throw new BadRequestException("分析操作号与请求头不一致");
    return this.forecast.capture(input);
  }
  @Post("evaluate") @HttpCode(200) @Header("Cache-Control", "no-store")
  evaluate(@Req() req: { headers?: Record<string, unknown> }, @Body() value: unknown) {
    const input = readForecastInput(forecastEvaluate, value);
    if (rentalHttpIdempotencyKey(req) !== input.operationId) throw new BadRequestException("分析操作号与请求头不一致");
    return this.forecast.evaluate(input);
  }
  @Post("list") @HttpCode(200) @Header("Cache-Control", "no-store")
  list(@Body() input: unknown) { return this.forecast.list(readForecastInput(forecastList, input)); }
  @Get("runs/:runId") @Header("Cache-Control", "no-store")
  detail(@Param("runId") runId: string) { return this.forecast.detail(readForecastInput(forecastId, runId)); }
  @Get("operations/:operationId") @Header("Cache-Control", "no-store")
  original(@Param("operationId") operationId: string) { return this.forecast.original(readForecastInput(forecastOperation, operationId)); }
}
