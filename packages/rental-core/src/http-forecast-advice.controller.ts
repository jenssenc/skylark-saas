/** 建议动作不执行目标域。所有变更核原操作号，准备和原收据观察使用不同动作。 */
import { BadRequestException,Body,Controller,Get,Header,HttpCode,Inject,Param,Post,Req } from "@nestjs/common";
import { RENTAL_HTTP_FORECAST,type RentalHttpApplications } from "./http-applications";
import { rentalHttpIdempotencyKey } from "./http-context";
import { adviceCommand,adviceGenerate,adviceList,adviceHistory,adviceObserve,advicePrepare } from "./forecast-advice-validation";
import { forecastId,forecastOperation,readForecastInput } from "./forecast-validation";
type Request={headers?:Record<string,unknown>};
function key(req:Request,operationId:string) {
  if (rentalHttpIdempotencyKey(req)!==operationId) throw new BadRequestException("建议操作号与请求头不一致");
}
@Controller("rental/v1/forecast/advice")
export class RentalForecastAdviceController {
  constructor(@Inject(RENTAL_HTTP_FORECAST) private readonly forecast:RentalHttpApplications["forecast"]) {}
  @Post("generate") @HttpCode(200) @Header("Cache-Control","no-store")
  generate(@Req() req:Request,@Body() value:unknown) {
    const input=readForecastInput(adviceGenerate,value);key(req,input.operationId);return this.forecast.advice.generate(input);
  }
  @Post("list") @HttpCode(200) @Header("Cache-Control","no-store")
  list(@Body() value:unknown) {return this.forecast.advice.list(readForecastInput(adviceList,value));}
  @Post("history") @HttpCode(200) @Header("Cache-Control","no-store")
  history(@Body() value:unknown) {return this.forecast.advice.history(readForecastInput(adviceHistory,value));}
  @Get("operations/:operationId") @Header("Cache-Control","no-store")
  original(@Param("operationId") id:string) {return this.forecast.advice.original(readForecastInput(forecastOperation,id));}
  @Get(":adviceId") @Header("Cache-Control","no-store")
  detail(@Param("adviceId") id:string) {return this.forecast.advice.detail(readForecastInput(forecastId,id));}
  @Post("view") @HttpCode(200) @Header("Cache-Control","no-store")
  view(@Req() req:Request,@Body() value:unknown) {
    const input=readForecastInput(adviceCommand,value);key(req,input.operationId);return this.forecast.advice.mark(input,"view");
  }
  @Post("ignore") @HttpCode(200) @Header("Cache-Control","no-store")
  ignore(@Req() req:Request,@Body() value:unknown) {
    const input=readForecastInput(adviceCommand,value);key(req,input.operationId);return this.forecast.advice.mark(input,"ignore");
  }
  @Post("prepare") @HttpCode(200) @Header("Cache-Control","no-store")
  prepare(@Req() req:Request,@Body() value:unknown) {
    const input=readForecastInput(advicePrepare,value);key(req,input.operationId);return this.forecast.advice.prepare(input);
  }
  @Post("observe") @HttpCode(200) @Header("Cache-Control","no-store")
  observe(@Req() req:Request,@Body() value:unknown) {
    const input=readForecastInput(adviceObserve,value);key(req,input.operationId);return this.forecast.advice.observe(input);
  }
}
