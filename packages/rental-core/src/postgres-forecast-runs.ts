/** 固定输入只追加，并与原分析动作收据同事务保存。未知只能查原键，不重采一份冒充旧结果。 */
import { ConflictException, NotFoundException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { postgresUtc } from "./postgres-utc";
import { requestFingerprint } from "./postgres-idempotency";
import { evaluateForecast } from "./forecast-baseline";
import { assertForecastInputVisible } from "./forecast-visibility";
import { assertForecastCurrent, type ForecastActor } from "./forecast-access";
import { forecastCapture, forecastEvaluate, forecastOperation } from "./forecast-validation";
import type { ForecastCaptureInput, ForecastCaptureReceipt, ForecastOriginal, ForecastSourceInput,
  ForecastSourceRun, ForecastRunListQuery, ForecastRunPage, ForecastRun, ForecastEvaluationInput, ForecastEvaluationRun,
  ForecastEvaluationReceipt } from "./forecast";
import type { ForecastServices } from "./forecast-application";
import type { Prisma } from "@prisma/client";

const action = "forecast.command";
const conflict = () => new ConflictException("预测运行缺少一致的原输入或原收据，请保留原操作号核对");
const receiptSchema = z.object({ state: z.literal("committed"), action: z.enum(["capture", "evaluate"]),
  runId: z.string().uuid(), operationId: forecastOperation, inputSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  createdAt: z.string().datetime({ precision: 3 }) }).strict();
interface Recorded {
  tenantId: string; workspaceId: string; id: string; createdBy: string; operationId: string; locationId: string;
  createdAt: Date; asOf: Date; from: Date; before: Date; inputSha256: string; bodySha256: string;
  requestSha256: string; request: ForecastCaptureInput | ForecastEvaluationInput; body: ForecastRun;
}
function originalKey(actor: Pick<ForecastActor, "tenantId" | "workspaceId" | "userId">, operationId: string) {
  return requestFingerprint([actor.tenantId, actor.workspaceId, actor.userId, action, operationId]);
}
function binding(row: Recorded) {
  const body = row.body;
  const request = body?.algorithm === "source-snapshot-1" ? forecastCapture.safeParse(row.request).data : forecastEvaluate.safeParse(row.request).data;
  if (!request || !body || body.version !== "rental-forecast-run-1"
    || body.runId !== row.id || body.operationId !== row.operationId || body.inputSha256 !== row.inputSha256
    || body.createdAt !== row.createdAt.toISOString() || request.operationId !== row.operationId
    || requestFingerprint(request) !== row.requestSha256 || requestFingerprint(body) !== row.bodySha256) throw conflict();
  if (body.algorithm === "source-snapshot-1") {
    const input = body.input;
    if (!("input" in request) || !input || !Array.isArray(input.orders) || !Array.isArray(input.waitlist)
      || !Array.isArray(input.coverage) || !Array.isArray(input.costs)
      || input.tenantId !== row.tenantId || input.workspaceId !== row.workspaceId || input.locationId !== row.locationId
      || input.capturedAt !== body.createdAt || input.inputSha256 !== row.inputSha256 || input.asOf !== row.asOf.toISOString()
      || input.from !== row.from.toISOString() || input.before !== row.before.toISOString()) throw conflict();
    if (request.input.from !== input.from || request.input.before !== input.before || request.input.locationId !== input.locationId
      || (request.input.asOf ?? input.capturedAt) !== input.asOf
      || requestFingerprint([...request.input.itemGroupIds].sort()) !== requestFingerprint(input.itemGroupIds)) throw conflict();
    const { inputSha256, ...source } = input;
    if (requestFingerprint(source) !== inputSha256) throw conflict();
  } else if (body.algorithm === "rental-forecast-baseline-1") {
    if (!("sourceRunId" in request) || body.evaluation?.sourceRunId !== request.sourceRunId
      || body.evaluation.version !== body.algorithm || body.evaluation.horizonDays !== request.horizonDays
      || body.evaluation.sourceInputSha256 !== row.inputSha256 || body.evaluation.cutoff !== row.asOf.toISOString()) throw conflict();
  } else throw conflict();
  return body;
}
export class ForecastRuns {
  constructor(private readonly services: ForecastServices) {}
  private async row(tx: Prisma.TransactionClient, actor: ForecastActor, runId: string) {
    const rows = await tx.$queryRaw<Recorded[]>(sql`SELECT * FROM rental_forecast_runs WHERE "tenantId"=${actor.tenantId}
      AND "workspaceId"=${actor.workspaceId} AND id=${runId} LIMIT 2`);
    if (!rows.length) throw new NotFoundException("当前范围未找到预测运行");
    if (rows.length !== 1) throw conflict();
    return rows[0];
  }
  private async originalIn(tx: Prisma.TransactionClient, actor: ForecastActor, operationId: string) {
    return this.services.foundation.idempotent.readReceipt({ tenantId: actor.tenantId, action,
      key: originalKey(actor, operationId), orderId: null, replay: async response => {
        const stored = storedReceipt.safeParse(response).data;
        if (!stored) return;
        const { bodySha256, ...visible } = stored;
        return visible;
      } }, tx);
  }
  async read(tx: Prisma.TransactionClient, actor: ForecastActor, runId: string): Promise<ForecastRun> {
    const row = await this.row(tx, actor, runId), body = binding(row);
    const receipt = await this.originalIn(tx, { ...actor, userId: row.createdBy }, row.operationId);
    if (!receipt || receipt.runId !== row.id || receipt.operationId !== row.operationId || receipt.createdAt !== body.createdAt
      || receipt.inputSha256 !== row.inputSha256 || receipt.action !== (body.algorithm === "source-snapshot-1" ? "capture" : "evaluate")) throw conflict();
    // 原收据必须同时绑定整份输入，不能只凭一个仍存在的运行号认领已完成。
    const [original] = await tx.$queryRaw<Array<{ bodySha256: string; requestHash: string }>>(sql`
      SELECT response->>'bodySha256' AS "bodySha256","requestHash" FROM rental_order_idempotency_records
      WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND action=${action}
        AND "idempotencyKey"=${originalKey({ ...actor, userId: row.createdBy }, row.operationId)} AND status='succeeded' LIMIT 2`);
    if (!original || original.bodySha256 !== row.bodySha256 || original.requestHash !== row.requestSha256) throw conflict();
    if (body.algorithm === "source-snapshot-1") await assertForecastInputVisible(tx, actor, body.input, this.services, row.createdBy);
    else {
      // 评估只能引用一份固定输入，不能把另一次预测结果递归当作真实订单。
      const source = binding(await this.row(tx, actor, body.evaluation.sourceRunId));
      if (source.algorithm !== "source-snapshot-1" || source.inputSha256 !== row.inputSha256
        || source.input.from !== row.from.toISOString() || source.input.before !== row.before.toISOString()) throw conflict();
      await this.read(tx, actor, source.runId);
    }
    return body;
  }
  async capture(tx: Prisma.TransactionClient, actor: ForecastActor, request: ForecastCaptureInput,
    capture: () => Promise<ForecastSourceInput>): Promise<ForecastCaptureReceipt> {
    const { tenantId, workspaceId, userId: createdBy } = actor, key = originalKey(actor, request.operationId);
    const replay = async (response: unknown) => {
      const receipt = storedReceipt.safeParse(response).data;
      if (!receipt || receipt.operationId !== request.operationId) return;
      const body = await this.read(tx, actor, receipt.runId);
      if (body.algorithm !== "source-snapshot-1" || body.inputSha256 !== receipt.inputSha256 || receipt.action !== "capture") return;
      const { bodySha256, ...visible } = receipt;
      return visible;
    };
    const outcome = await this.services.foundation.idempotent.executeInTransaction({ tenantId, action, key, fallbackKey: key,
      request, run: async () => {
        const input = await capture(), runId = randomUUID(), createdAt = input.capturedAt;
        const body: ForecastSourceRun = { version: "rental-forecast-run-1", algorithm: "source-snapshot-1",
          runId, operationId: request.operationId, createdAt, inputSha256: input.inputSha256, input };
        if (Buffer.byteLength(JSON.stringify(body), "utf8") > 8 * 1024 * 1024)
          throw new ConflictException("固定输入超过八 MiB，请缩短来源期间");
        const bodySha256 = requestFingerprint(body), requestSha256 = requestFingerprint(request);
        await tx.$executeRaw(sql`INSERT INTO rental_forecast_runs
          ("tenantId","workspaceId",id,"createdBy","operationId","locationId","createdAt","asOf","from","before",
            "inputSha256","bodySha256","requestSha256",request,body)
          VALUES (${tenantId},${workspaceId},${runId},${createdBy},${request.operationId},${input.locationId},
            ${postgresUtc(new Date(createdAt))},${postgresUtc(new Date(input.asOf))},${postgresUtc(new Date(input.from))},
            ${postgresUtc(new Date(input.before))},${input.inputSha256},${bodySha256},${requestSha256},
            CAST(${JSON.stringify(request)} AS JSONB),CAST(${JSON.stringify(body)} AS JSONB))`);
        assertForecastCurrent(actor, input.locationId);
        return { state: "committed" as const, action: "capture" as const, runId, operationId: request.operationId,
          inputSha256: input.inputSha256, createdAt, bodySha256 };
      }, replay: async response => {
        const receipt = storedReceipt.safeParse(response).data;
        if (!receipt) return;
        const visible = await replay(response);
        return visible && { ...visible, bodySha256: receipt.bodySha256 };
      } }, tx);
    const { bodySha256, ...visible } = outcome.result;
    if (visible.action !== "capture") throw conflict();
    return { ...visible, action: "capture" };
  }
  async evaluate(tx: Prisma.TransactionClient, actor: ForecastActor, request: ForecastEvaluationInput): Promise<ForecastEvaluationReceipt> {
    const { tenantId, workspaceId, userId: createdBy } = actor, key = originalKey(actor, request.operationId);
    const outcome = await this.services.foundation.idempotent.executeInTransaction({ tenantId, action, key, fallbackKey: key,
      request, run: async () => {
        const source = await this.read(tx, actor, request.sourceRunId);
        if (source.algorithm !== "source-snapshot-1") throw new ConflictException("请引用一份固定的原始输入运行");
        const evaluation = evaluateForecast(source, request.horizonDays);
        const runId = randomUUID();
        const [clock] = await tx.$queryRaw<Array<{ at: Date }>>(sql`SELECT date_trunc('milliseconds', transaction_timestamp() AT TIME ZONE 'UTC') AS at`);
        const createdAt = clock.at.toISOString(), { input } = source;
        const body: ForecastEvaluationRun = { version: "rental-forecast-run-1", algorithm: evaluation.version, evaluation,
          runId, operationId: request.operationId, inputSha256: source.inputSha256, createdAt };
        if (Buffer.byteLength(JSON.stringify(body), "utf8") > 8 * 1024 * 1024) throw new ConflictException("评估结果超出保存上限，请缩短输入期间");
        const bodySha256 = requestFingerprint(body), requestSha256 = requestFingerprint(request);
        await tx.$executeRaw(sql`INSERT INTO rental_forecast_runs
          ("tenantId","workspaceId",id,"createdBy","operationId","locationId","createdAt","asOf","from","before",
            "inputSha256","bodySha256","requestSha256",request,body)
          VALUES (${tenantId},${workspaceId},${runId},${createdBy},${request.operationId},${input.locationId},
            ${postgresUtc(clock.at)},${postgresUtc(new Date(input.asOf))},${postgresUtc(new Date(input.from))},
            ${postgresUtc(new Date(input.before))},${input.inputSha256},${bodySha256},${requestSha256},
            CAST(${JSON.stringify(request)} AS JSONB),CAST(${JSON.stringify(body)} AS JSONB))`);
        assertForecastCurrent(actor, input.locationId);
        return { state: "committed" as const, action: "evaluate" as const, runId, operationId: request.operationId,
          inputSha256: input.inputSha256, createdAt, bodySha256 };
      }, replay: async response => {
        const stored = storedReceipt.safeParse(response).data;
        if (!stored || stored.action !== "evaluate" || stored.operationId !== request.operationId) return;
        const body = await this.read(tx, actor, stored.runId);
        if (body.algorithm !== "rental-forecast-baseline-1" || body.evaluation.sourceRunId !== request.sourceRunId) return;
        return { ...stored, action: "evaluate" as const };
      } }, tx);
    const { bodySha256, ...receipt } = outcome.result;
    return receipt;
  }
  async original(tx: Prisma.TransactionClient, actor: ForecastActor, operationId: string): Promise<ForecastOriginal> {
    const original = await this.originalIn(tx, actor, operationId);
    if (!original) return { state: "unknown", operationId, retryable: false };
    const body = await this.read(tx, actor, original.runId);
    if (body.operationId !== operationId || body.inputSha256 !== original.inputSha256) throw conflict();
    if (body.algorithm === "source-snapshot-1" && original.action === "capture") return { ...original, action: "capture" };
    if (body.algorithm === "rental-forecast-baseline-1" && original.action === "evaluate") return { ...original, action: "evaluate" };
    throw conflict();
  }
  async list(tx: Prisma.TransactionClient, actor: ForecastActor, query: ForecastRunListQuery): Promise<ForecastRunPage> {
    const rows = await tx.$queryRaw<Array<{ id: string; operationId: string; inputSha256: string; createdAt: Date; asOf: Date; from: Date; before: Date;
      algorithm: ForecastRun["algorithm"] }>>(sql`
      SELECT id,"operationId","inputSha256","createdAt","asOf","from","before",body->>'algorithm' AS algorithm FROM rental_forecast_runs
      WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND "createdBy"=${actor.userId}
        AND "locationId"=${query.locationId}
        ${query.before ? sql`AND ("createdAt",id)<(${postgresUtc(new Date(query.before.createdAt))},${query.before.runId})` : sql``}
      ORDER BY "createdAt" DESC,id DESC LIMIT 21`);
    const selected = rows.slice(0, 20), last = selected.at(-1);
    return { rows: selected.map(row => ({ runId: row.id, operationId: row.operationId, inputSha256: row.inputSha256,
      createdAt: row.createdAt.toISOString(), asOf: row.asOf.toISOString(), from: row.from.toISOString(), before: row.before.toISOString(), algorithm: row.algorithm })),
      next: rows.length > 20 && last ? { createdAt: last.createdAt.toISOString(), runId: last.id } : null };
  }
}
const storedReceipt = receiptSchema.extend({ bodySha256: z.string().regex(/^[a-f0-9]{64}$/u) });
