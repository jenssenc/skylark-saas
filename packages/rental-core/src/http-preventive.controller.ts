/** 养护请求沿唯一宿主实例办理。写动作须与原键和授权路径一致，原键查询不发起重试。 */
import { BadRequestException, Body, Controller, Get, HttpCode, Inject, Param, Post, Req } from "@nestjs/common";
import { RENTAL_HTTP_PREVENTIVE, type RentalHttpApplications } from "./http-applications";
import { rentalHttpIdempotencyKey } from "./http-context";
import { preventiveCommand, type PreventiveCommand, type PreventiveListInput, type PreventivePreviewInput } from "./preventive-maintenance";
import { readPreventive } from "./preventive-maintenance-application";
import { preventiveExecution, type PreventiveExecution } from "./preventive-execution";
import { preventiveMaterialCommand, type PreventiveMaterialsQuery, type PreventiveTaskQuery } from "./preventive-materials";
import type { PreventiveAssetQuery, PreventiveScheduleQuery } from "./preventive-maintenance";

type Request = { headers?: Record<string, unknown> };
@Controller("rental/v1/preventive")
export class RentalPreventiveController {
  constructor(@Inject(RENTAL_HTTP_PREVENTIVE) private readonly app: RentalHttpApplications["preventive"]) {}
  @Get("options/:locationId") options(@Param("locationId") id: string) { return this.app.options(id); }
  @Post("schedule") @HttpCode(200) schedule(@Body() query: PreventiveScheduleQuery) { return this.app.schedule(query); }
  @Post("asset-schedule") @HttpCode(200) assetSchedule(@Body() query: PreventiveAssetQuery) { return this.app.assetSchedule(query); }
  @Get("plans/:planId") detail(@Param("planId") id: string) { return this.app.detail(id); }
  @Get("plans/:planId/versions/:revision") version(@Param("planId") id: string, @Param("revision") revision: string) {
    if (!/^[1-9]\d{0,9}$/u.test(revision)) throw new BadRequestException("养护修订无效");
    return this.app.detail(id, Number(revision));
  }
  @Get("operations/:operationId") original(@Param("operationId") id: string) { return this.app.original(id); }
  @Get("work/:workOrderId") work(@Param("workOrderId") id: string) { return this.app.work(id); }
  @Post("materials") @HttpCode(200) materials(@Body() query: PreventiveMaterialsQuery) { return this.app.materials(query); }
  @Post("materials/task") @HttpCode(200) providerTask(@Body() query: PreventiveTaskQuery) { return this.app.providerTask(query); }
  @Get("materials/operations/:operationId") materialOriginal(@Param("operationId") id: string) { return this.app.materialOriginal(id); }
  @Post("materials/record") @HttpCode(200) recordMaterial(@Req() req: Request, @Body() body: unknown) {
    const command = readPreventive(preventiveMaterialCommand, body);
    if (rentalHttpIdempotencyKey(req) !== command.operationId) throw new BadRequestException("养护材料原键与请求不一致");
    return this.app.recordMaterial(command);
  }
  @Get("executions/:operationId") executionOriginal(@Param("operationId") id: string) { return this.app.executionOriginal(id); }
  @Post("list") @HttpCode(200) list(@Body() query: PreventiveListInput) { return this.app.list(query); }
  @Post("preview") @HttpCode(200) preview(@Body() body: PreventivePreviewInput) { return this.app.preview(body); }
  @Post("draft") @HttpCode(200) draft(@Req() req: Request, @Body() body: unknown) { return this.write("draft", req, body); }
  @Post("activate") @HttpCode(200) activate(@Req() req: Request, @Body() body: unknown) { return this.write("activate", req, body); }
  @Post("disable") @HttpCode(200) disable(@Req() req: Request, @Body() body: unknown) { return this.write("disable", req, body); }
  @Post("scan") @HttpCode(200) scan(@Req() req: Request, @Body() body: unknown) { return this.write("scan", req, body); }
  @Post("arrange") @HttpCode(200) arrange(@Req() req: Request, @Body() body: unknown) { return this.write("arrange", req, body); }
  @Post("review") @HttpCode(200) review(@Req() req: Request, @Body() body: unknown) { return this.write("review", req, body); }
  private write(action: PreventiveCommand["action"] | PreventiveExecution["action"], req: Request, body: unknown) {
    const command = action === "arrange" || action === "review" ? readPreventive(preventiveExecution, body) : readPreventive(preventiveCommand, body);
    if (action !== command.action || rentalHttpIdempotencyKey(req) !== command.operationId)
      throw new BadRequestException("养护操作路径或原键与请求不一致");
    return command.action === "arrange" || command.action === "review" ? this.app.execute(command) : this.app.command(command);
  }
}
