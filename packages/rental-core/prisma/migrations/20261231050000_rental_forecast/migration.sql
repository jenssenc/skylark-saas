-- 固定的获权分析输入。业务执行收据仍由原幂等服务持有，本表不推进库存、价格或资金。
CREATE TABLE "rental_forecast_runs" (
  "tenantId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "createdBy" TEXT NOT NULL,
  "operationId" TEXT NOT NULL,
  "locationId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL,
  "asOf" TIMESTAMP(3) NOT NULL,
  "from" TIMESTAMP(3) NOT NULL,
  "before" TIMESTAMP(3) NOT NULL,
  "inputSha256" VARCHAR(64) NOT NULL,
  "bodySha256" VARCHAR(64) NOT NULL,
  "requestSha256" VARCHAR(64) NOT NULL,
  "request" JSONB NOT NULL,
  "body" JSONB NOT NULL,
  CONSTRAINT "rental_forecast_runs_pk" PRIMARY KEY ("tenantId","workspaceId","id"),
  CONSTRAINT "rental_forecast_runs_operation_uq" UNIQUE ("tenantId","workspaceId","createdBy","operationId"),
  CONSTRAINT "rental_forecast_runs_location_fk" FOREIGN KEY ("tenantId","workspaceId","locationId")
    REFERENCES "rental_fulfillment_locations" ("tenantId","workspaceId","id"),
  CONSTRAINT "rental_forecast_runs_body_ck" CHECK (jsonb_typeof("body")='object' AND jsonb_typeof("request")='object'),
  CONSTRAINT "rental_forecast_runs_time_ck" CHECK ("from"<"before" AND "before"<="asOf" AND "asOf"<="createdAt"),
  CONSTRAINT "rental_forecast_runs_digest_ck" CHECK ("inputSha256"~'^[a-f0-9]{64}$'
    AND "bodySha256"~'^[a-f0-9]{64}$' AND "requestSha256"~'^[a-f0-9]{64}$')
);
CREATE INDEX "rental_forecast_runs_location_idx" ON "rental_forecast_runs"
  ("tenantId","workspaceId","locationId","createdAt","id");
