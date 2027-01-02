-- 经营建议只保存依据、用户准备和原结果观察；不建立库存、价格、费用或执行账。
CREATE TABLE "rental_forecast_advices" (
  "tenantId" TEXT NOT NULL,"workspaceId" TEXT NOT NULL,"id" TEXT NOT NULL,
  "createdBy" TEXT NOT NULL,"sourceRunId" TEXT NOT NULL,"locationId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,"revision" INTEGER NOT NULL,"createdAt" TIMESTAMP(3) NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,"bodySha256" VARCHAR(64) NOT NULL,"body" JSONB NOT NULL,
  CONSTRAINT "rental_forecast_advices_pk" PRIMARY KEY ("tenantId","workspaceId","id"),
  CONSTRAINT "rental_forecast_advices_run_fk" FOREIGN KEY ("tenantId","workspaceId","sourceRunId")
    REFERENCES "rental_forecast_runs" ("tenantId","workspaceId","id"),
  CONSTRAINT "rental_forecast_advices_body_ck" CHECK (jsonb_typeof("body")='object' AND "revision">0
    AND "bodySha256"~'^[a-f0-9]{64}$' AND "createdAt"<="updatedAt"),
  CONSTRAINT "rental_forecast_advices_kind_ck" CHECK ("kind" IN ('replenish','transfer','maintenance','asset_exit','pricing'))
);
CREATE INDEX "rental_forecast_advices_run_idx" ON "rental_forecast_advices" ("tenantId","workspaceId","sourceRunId");
CREATE INDEX "rental_forecast_advices_page_idx" ON "rental_forecast_advices" ("tenantId","workspaceId","locationId","createdAt","id");
CREATE TABLE "rental_forecast_advice_events" (
  "tenantId" TEXT NOT NULL,"workspaceId" TEXT NOT NULL,"adviceId" TEXT NOT NULL,
  "revision" INTEGER NOT NULL,"actorId" TEXT NOT NULL,"operationId" TEXT NOT NULL,"action" TEXT NOT NULL,
  "occurredAt" TIMESTAMP(3) NOT NULL,"requestSha256" VARCHAR(64) NOT NULL,
  "bodySha256" VARCHAR(64) NOT NULL,"body" JSONB NOT NULL,"receipt" JSONB NOT NULL,
  CONSTRAINT "rental_forecast_advice_events_pk" PRIMARY KEY ("tenantId","workspaceId","adviceId","revision"),
  CONSTRAINT "rental_forecast_advice_events_operation_uq" UNIQUE ("tenantId","workspaceId","actorId","operationId"),
  CONSTRAINT "rental_forecast_advice_events_advice_fk" FOREIGN KEY ("tenantId","workspaceId","adviceId")
    REFERENCES "rental_forecast_advices" ("tenantId","workspaceId","id"),
  CONSTRAINT "rental_forecast_advice_events_body_ck" CHECK (jsonb_typeof("body")='object' AND jsonb_typeof("receipt")='object'
    AND "revision">0 AND "bodySha256"~'^[a-f0-9]{64}$' AND "requestSha256"~'^[a-f0-9]{64}$'),
  CONSTRAINT "rental_forecast_advice_events_action_ck" CHECK ("action" IN ('generate','view','ignore','prepare','observe'))
);
