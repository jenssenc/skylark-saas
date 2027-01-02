/** 候补本人和代办分开登记。只接受 Guard 注入的原主体，旧链接和操作号均无授权效力。 */
import { BadRequestException, Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req, UnauthorizedException } from "@nestjs/common";
import type { ClientRequestContext } from "./client-context";
import { RENTAL_HTTP_WAITLIST, type RentalHttpApplications } from "./http-applications";
import { rentalHttpIdempotencyKey } from "./http-context";
import { WAITLIST_ANALYZE, WAITLIST_MANAGE, WAITLIST_NOTIFY } from "./waitlist";
import { waitActor } from "./waitlist-authority";
import { operation, parseWait, waitId, waitInputs } from "./waitlist-validation";

type Request = { headers?: Record<string, unknown>; client?: ClientRequestContext };
type App = RentalHttpApplications["waitlist"];
function personal(req: Request) {
  if (!req.client) throw new UnauthorizedException("请登录本人账号");
  return waitActor(req.client);
}
function command<T extends { operationId: string }>(req: Request, input: T): T {
  if (rentalHttpIdempotencyKey(req) !== input.operationId) throw new BadRequestException("候补请求头与原操作号不一致");
  return input;
}
@Controller("client/v1/waitlist")
export class ClientWaitlistController {
  constructor(@Inject(RENTAL_HTTP_WAITLIST) private readonly app: App) {}
  @Get("intents/:intentId") detail(@Req() req: Request, @Param("intentId") id: string, @Query() query: unknown) {
    return this.app.read.detail(personal(req), parseWait(waitId, id), parseWait(waitInputs.paging, query));
  }
  @Get("operations/:operationId") original(@Req() req: Request, @Param("operationId") key: string) {
    return this.app.original(personal(req), parseWait(operation, key));
  }
  @Get("delegations") grants(@Req() req: Request, @Query() query: unknown) {
    return this.app.store.grants(personal(req), parseWait(waitInputs.paging, query));
  }
  @Get("orders/:orderId/source") orderSource(@Req() req: Request, @Param("orderId") id: string) {
    return this.app.read.orderSource(personal(req), parseWait(waitId, id));
  }
  @Get("quotes/:quoteId/selection") selection(@Req() req: Request, @Param("quoteId") id: string) {
    return this.app.read.selection(personal(req), parseWait(waitId, id));
  }
  @Post("list") @HttpCode(200) list(@Req() req: Request, @Body() body: unknown) {
    return this.app.read.list(personal(req), parseWait(waitInputs.list, body));
  }
  @Post("search") @HttpCode(200) search(@Req() req: Request, @Body() body: unknown) {
    return this.app.trade.search(personal(req), parseWait(waitInputs.search, body));
  }
  @Post("register") @HttpCode(200) register(@Req() req: Request, @Body() body: unknown) {
    return this.app.store.change(personal(req), command(req, parseWait(waitInputs.register, body)));
  }
  @Post("revise") @HttpCode(200) revise(@Req() req: Request, @Body() body: unknown) {
    return this.app.store.change(personal(req), command(req, parseWait(waitInputs.revise, body)));
  }
  @Post("control") @HttpCode(200) control(@Req() req: Request, @Body() body: unknown) {
    return this.app.store.change(personal(req), command(req, parseWait(waitInputs.control, body)));
  }
  @Post("delegate") @HttpCode(200) delegate(@Req() req: Request, @Body() body: unknown) {
    return this.app.store.grant(personal(req), command(req, parseWait(waitInputs.delegate, body)));
  }
  @Post("revoke") @HttpCode(200) revoke(@Req() req: Request, @Body() body: unknown) {
    return this.app.store.grant(personal(req), command(req, parseWait(waitInputs.revoke, body)));
  }
  @Post("open") @HttpCode(200) open(@Req() req: Request, @Body() body: unknown) {
    return this.app.notifications.open(personal(req), command(req, parseWait(waitInputs.open, body)));
  }
  @Post("quote") @HttpCode(200) quote(@Req() req: Request, @Body() body: unknown) {
    return this.app.trade.quote(personal(req), command(req, parseWait(waitInputs.quote, body)));
  }
  @Post("order") @HttpCode(200) order(@Req() req: Request, @Body() body: unknown) {
    return this.app.trade.order(personal(req), command(req, parseWait(waitInputs.order, body)));
  }
}
@Controller("rental/v1/waitlist")
export class RentalWaitlistController {
  constructor(@Inject(RENTAL_HTTP_WAITLIST) private readonly app: App) {}
  @Get("intents/:intentId") detail(@Param("intentId") id: string, @Query() query: unknown) {
    return this.app.read.detail(waitActor(), parseWait(waitId, id), parseWait(waitInputs.paging, query));
  }
  @Get("operations/:operationId") original(@Param("operationId") key: string) {
    return this.app.original(waitActor(), parseWait(operation, key));
  }
  @Get("orders/:orderId/source") orderSource(@Param("orderId") id: string) {
    return this.app.read.orderSource(waitActor(), parseWait(waitId, id));
  }
  @Post("list") @HttpCode(200) list(@Body() body: unknown) {
    return this.app.read.list(waitActor(), parseWait(waitInputs.staffList, body));
  }
  @Post("search") @HttpCode(200) search(@Body() body: unknown) {
    const input = parseWait(waitInputs.staffSearch, body);
    return this.app.trade.search(waitActor(undefined, WAITLIST_MANAGE), input, input);
  }
  @Post("register") @HttpCode(200) register(@Req() req: Request, @Body() body: unknown) {
    const input = command(req, parseWait(waitInputs.staffRegister, body));
    return this.app.store.change(waitActor(undefined, WAITLIST_MANAGE), input, input);
  }
  @Post("revise") @HttpCode(200) revise(@Req() req: Request, @Body() body: unknown) {
    const input = command(req, parseWait(waitInputs.staffRevise, body));
    return this.app.store.change(waitActor(undefined, WAITLIST_MANAGE), input, input);
  }
  @Post("control") @HttpCode(200) control(@Req() req: Request, @Body() body: unknown) {
    const input = command(req, parseWait(waitInputs.staffControl, body));
    return this.app.store.change(waitActor(undefined, WAITLIST_MANAGE), input, input);
  }
  @Post("preview") @HttpCode(200) preview(@Body() body: unknown) {
    return this.app.notifications.preview(waitActor(undefined, WAITLIST_NOTIFY), parseWait(waitInputs.preview, body).locationId);
  }
  @Post("notify") @HttpCode(200) notify(@Req() req: Request, @Body() body: unknown) {
    return this.app.notifications.notify(waitActor(undefined, WAITLIST_NOTIFY), command(req, parseWait(waitInputs.notify, body)));
  }
  @Post("insight") @HttpCode(200) insight(@Body() body: unknown) {
    return this.app.read.insight(waitActor(undefined, WAITLIST_ANALYZE), parseWait(waitInputs.insight, body));
  }
  @Post("conversions") @HttpCode(200) conversions(@Body() body: unknown) {
    return this.app.read.conversions(waitActor(undefined, WAITLIST_ANALYZE), parseWait(waitInputs.conversions, body));
  }
  @Post("statistics") @HttpCode(200) statistics(@Body() body: unknown) {
    return this.app.read.statistics(waitActor(undefined, WAITLIST_ANALYZE), parseWait(waitInputs.statistics, body));
  }
}
