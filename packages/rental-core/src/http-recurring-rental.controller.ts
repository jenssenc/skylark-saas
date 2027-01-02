/** 受理原身份和对象引用，员工拟约与客户确认分离。原号读取不触发支付或签约。 */
import { BadRequestException, Body, Controller, Get, Header, HttpCode, Inject, Param, Post, Req, UnauthorizedException } from "@nestjs/common";
import type { ClientRequestContext } from "./client-context";
import { RENTAL_HTTP_CYCLES, type RentalHttpApplications } from "./http-applications";
import { rentalHttpIdempotencyKey } from "./http-context";
import { cycleActor } from "./recurring-rental-access";
import { cycleInputs,cycleId,cycleOperation,readCycleInput } from "./recurring-rental-validation";

type Request = {headers?:Record<string,unknown>;client?:ClientRequestContext};
type Cycles = RentalHttpApplications["cycles"];
function personal(req:Request) {
  if (!req.client) throw new UnauthorizedException("请登录本人账号");
  return cycleActor(req.client);
}
function command<T extends {operationId:string}>(req:Request,input:T) {
  if (rentalHttpIdempotencyKey(req)!==input.operationId) throw new BadRequestException("周期协议请求头和操作号不一致");
  return input;
}
@Controller("client/v1/cycles")
export class ClientCyclesController {
  constructor(@Inject(RENTAL_HTTP_CYCLES) private readonly cycles:Cycles) {}
  @Get("agreements/:agreementId") detail(@Req() req:Request,@Param("agreementId") id:string) {
    return this.cycles.detail(personal(req),readCycleInput(cycleId,id));
  }
  @Get("operations/:operationId") original(@Req() req:Request,@Param("operationId") key:string) {
    return this.cycles.original(personal(req),readCycleInput(cycleOperation,key));
  }
  @Post("list") @HttpCode(200) list(@Req() req:Request,@Body() input:unknown) {
    return this.cycles.list(personal(req),readCycleInput(cycleInputs.list,input));
  }
  @Post("bills") @HttpCode(200) bills(@Req() req:Request,@Body() input:unknown) {
    return this.cycles.bills(personal(req),readCycleInput(cycleInputs.bills,input));
  }
  @Post("enterprise/bills") @HttpCode(200) @Header("Cache-Control","no-store") @Header("Vary","Authorization")
  enterpriseBills(@Req() req:Request,@Body() input:unknown) {
    return this.cycles.enterpriseBills(personal(req),readCycleInput(cycleInputs.enterpriseBills,input));
  }
  @Post("confirm") @HttpCode(200) confirm(@Req() req:Request,@Body() input:unknown) {
    return this.cycles.confirm(personal(req),command(req,readCycleInput(cycleInputs.confirm,input)));
  }
  @Post("renewal") @HttpCode(200) renewal(@Req() req:Request,@Body() input:unknown) {
    return this.cycles.renewal(personal(req),readCycleInput(cycleInputs.renewal,input));
  }
  @Post("renew") @HttpCode(200) renew(@Req() req:Request,@Body() input:unknown) {
    return this.cycles.renew(personal(req),command(req,readCycleInput(cycleInputs.renew,input)));
  }
  @Post("reschedule") @HttpCode(200) reschedule(@Req() req:Request,@Body() input:unknown) {
    return this.cycles.reschedule(personal(req),command(req,readCycleInput(cycleInputs.reschedule,input)));
  }
  @Post("termination-notice") @HttpCode(200) terminationNotice(@Req() req:Request,@Body() input:unknown) {
    return this.cycles.terminationNotice(personal(req),command(req,readCycleInput(cycleInputs.terminationNotice,input)));
  }
  @Post("termination-withdraw") @HttpCode(200) terminationWithdraw(@Req() req:Request,@Body() input:unknown) {
    return this.cycles.terminationWithdraw(personal(req),command(req,readCycleInput(cycleInputs.terminationWithdraw,input)));
  }
}
@Controller("rental/v1/cycles")
export class RentalCyclesController {
  constructor(@Inject(RENTAL_HTTP_CYCLES) private readonly cycles:Cycles) {}
  @Get("agreements/:agreementId") detail(@Param("agreementId") id:string) {
    return this.cycles.detail(cycleActor(),readCycleInput(cycleId,id));
  }
  @Get("operations/:operationId") original(@Param("operationId") key:string) {
    return this.cycles.original(cycleActor(),readCycleInput(cycleOperation,key));
  }
  @Post("list") @HttpCode(200) list(@Body() input:unknown) {
    return this.cycles.list(cycleActor(),readCycleInput(cycleInputs.list,input));
  }
  @Post("bills") @HttpCode(200) bills(@Body() input:unknown) {
    return this.cycles.bills(cycleActor(),readCycleInput(cycleInputs.staffBills,input));
  }
  @Post("preview") @HttpCode(200) preview(@Body() input:unknown) {
    return this.cycles.preview(cycleActor(),readCycleInput(cycleInputs.terms,input));
  }
  @Post("reschedule-preview") @HttpCode(200) reschedulePreview(@Body() input:unknown) {
    return this.cycles.reschedulePreview(cycleActor(),readCycleInput(cycleInputs.rescheduleQuery,input));
  }
  @Post("reschedule-prepare") @HttpCode(200) reschedulePrepare(@Req() req:Request,@Body() input:unknown) {
    return this.cycles.reschedulePrepare(cycleActor(),command(req,readCycleInput(cycleInputs.reschedulePrepare,input)));
  }
  @Post("termination-review") @HttpCode(200) @Header("Cache-Control","no-store") terminationReview(@Body() input:unknown) {
    return this.cycles.terminationReview(cycleActor(),readCycleInput(cycleInputs.terminationQuery,input));
  }
  @Post("termination-record") @HttpCode(200) terminationRecord(@Req() req:Request,@Body() input:unknown) {
    return this.cycles.terminationRecord(cycleActor(),command(req,readCycleInput(cycleInputs.terminationRecord,input)));
  }
  @Post("draft") @HttpCode(200) draft(@Req() req:Request,@Body() input:unknown) {
    return this.cycles.draft(cycleActor(),command(req,readCycleInput(cycleInputs.draft,input)));
  }
  @Post("withdraw") @HttpCode(200) withdraw(@Req() req:Request,@Body() input:unknown) {
    return this.cycles.withdraw(cycleActor(),command(req,readCycleInput(cycleInputs.withdraw,input)));
  }
  @Post("issue") @HttpCode(200) issue(@Req() req:Request,@Body() input:unknown) {
    return this.cycles.issue(cycleActor(),command(req,readCycleInput(cycleInputs.issue,input)));
  }
  @Post("allocate") @HttpCode(200) allocate(@Req() req:Request,@Body() input:unknown) {
    return this.cycles.allocate(cycleActor(),command(req,readCycleInput(cycleInputs.allocate,input)));
  }
  @Post("correct") @HttpCode(200) correct(@Req() req:Request,@Body() input:unknown) {
    return this.cycles.correct(cycleActor(),command(req,readCycleInput(cycleInputs.correct,input)));
  }
  @Post("contact") @HttpCode(200) contact(@Req() req:Request,@Body() input:unknown) {
    return this.cycles.contact(cycleActor(),command(req,readCycleInput(cycleInputs.contact,input)));
  }
}
