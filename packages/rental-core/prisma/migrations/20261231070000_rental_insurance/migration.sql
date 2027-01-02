-- 真实保险申请持有冻结资格、报价及保险人原回应，旧模拟服务快照保留原身份。
CREATE TABLE rental_insurance_records (
  "tenantId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  id UUID NOT NULL,
  revision INTEGER NOT NULL,
  "createdBy" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  PRIMARY KEY ("tenantId","workspaceId",id),
  CONSTRAINT rental_insurance_order_uq UNIQUE ("tenantId","workspaceId","orderId",id),
  CONSTRAINT rental_insurance_revision_ck CHECK (revision > 0),
  CONSTRAINT rental_insurance_order_fk FOREIGN KEY ("tenantId","workspaceId","orderId")
    REFERENCES rental_orders ("tenantId","workspaceId",id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE INDEX rental_insurance_order_idx ON rental_insurance_records ("tenantId","workspaceId","orderId",id);
CREATE TABLE rental_insurance_events (
  "tenantId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "insuranceId" UUID NOT NULL,
  revision INTEGER NOT NULL,
  kind TEXT NOT NULL,
  "operationId" TEXT,
  "recordedBy" TEXT NOT NULL,
  "recordedAt" TIMESTAMPTZ(3) NOT NULL,
  "requestHash" VARCHAR(64),
  "previousHash" VARCHAR(64),
  fingerprint VARCHAR(64) NOT NULL,
  body JSONB NOT NULL,
  PRIMARY KEY ("tenantId","workspaceId","insuranceId",revision),
  CONSTRAINT rental_insurance_event_record_fk FOREIGN KEY ("tenantId","workspaceId","orderId","insuranceId")
    REFERENCES rental_insurance_records ("tenantId","workspaceId","orderId",id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT rental_insurance_event_revision_ck CHECK (revision > 0),
  CONSTRAINT rental_insurance_event_kind_ck CHECK (kind IN ('prepare','submit','observation','unknown')),
  CONSTRAINT rental_insurance_operation_ck CHECK ((kind IN ('prepare','submit') AND "operationId" IS NOT NULL AND "requestHash" IS NOT NULL)
    OR (kind IN ('observation','unknown') AND "operationId" IS NULL AND "requestHash" IS NULL))
);
CREATE INDEX rental_insurance_events_record_idx ON rental_insurance_events ("tenantId","workspaceId","orderId","insuranceId");
-- PostgreSQL 的普通唯一索引允许多个 NULL。观察无操作号，非空申请号始终按原人去重。
CREATE UNIQUE INDEX rental_insurance_operation_key ON rental_insurance_events ("tenantId","workspaceId","recordedBy","operationId");
