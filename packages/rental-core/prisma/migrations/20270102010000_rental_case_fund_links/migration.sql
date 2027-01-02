-- 普通分款只引用原案件修订。与保险分款共用原款锁及操作收据，保留保险表的原主键和保单外键。
CREATE TABLE "rental_case_fund_link_events" (
  "tenantId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "caseId" TEXT NOT NULL,
  "revision" INTEGER NOT NULL,
  "caseRevision" INTEGER NOT NULL,
  "actorId" TEXT NOT NULL,
  "operationId" TEXT NOT NULL,
  "receiptKey" VARCHAR(64) NOT NULL,
  "recordedAt" TIMESTAMPTZ(3) NOT NULL,
  "sourceKey" VARCHAR(64) NOT NULL,
  "rootKey" VARCHAR(64) NOT NULL,
  "previousHash" VARCHAR(64),
  "fingerprint" VARCHAR(64) NOT NULL,
  "body" JSONB NOT NULL,
  CONSTRAINT "rental_case_fund_event_pk" PRIMARY KEY ("tenantId","workspaceId","orderId","caseId","revision"),
  CONSTRAINT "rental_case_fund_event_origin_fk" FOREIGN KEY ("tenantId","workspaceId","orderId","caseId","caseRevision")
    REFERENCES "rental_inspection_claim_events" ("tenantId","workspaceId","orderId","caseId","revision") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_case_fund_event_root_fk" FOREIGN KEY ("tenantId","rootKey")
    REFERENCES "rental_claim_fund_link_roots" ("tenantId","rootKey") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_case_fund_event_operation_uq" UNIQUE ("tenantId","workspaceId","actorId","operationId"),
  CONSTRAINT "rental_case_fund_event_receipt_uq" UNIQUE ("tenantId","workspaceId","receiptKey"),
  CONSTRAINT "rental_case_fund_event_revision_ck" CHECK ("revision">0 AND "caseRevision">0
    AND (("revision"=1)=("previousHash" IS NULL))),
  CONSTRAINT "rental_case_fund_event_source_ck" CHECK (jsonb_typeof("body")='object'
    AND ("body" #>> '{input,reference,kind}') IS NOT DISTINCT FROM 'customer_funding_event'
    AND ("body" #>> '{source,reference,kind}') IS NOT DISTINCT FROM 'customer_funding_event'),
  CONSTRAINT "rental_case_fund_event_hash_ck" CHECK ("receiptKey" ~ '^[a-f0-9]{64}$'
    AND "sourceKey" ~ '^[a-f0-9]{64}$' AND "rootKey" ~ '^[a-f0-9]{64}$' AND "fingerprint" ~ '^[a-f0-9]{64}$'
    AND ("previousHash" IS NULL OR "previousHash" ~ '^[a-f0-9]{64}$'))
);
CREATE INDEX "rental_case_fund_event_origin_idx" ON "rental_case_fund_link_events"
  ("tenantId","workspaceId","orderId","caseId","caseRevision");
CREATE INDEX "rental_case_fund_event_root_idx" ON "rental_case_fund_link_events" ("tenantId","rootKey");
