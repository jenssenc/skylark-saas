-- 原款标识仅作跨案件、跨保单及跨空间的事务互斥，不保存金额，不代替任何原资金账。
CREATE TABLE "rental_claim_fund_link_roots" (
  "tenantId" TEXT NOT NULL,
  "rootKey" VARCHAR(64) NOT NULL,
  CONSTRAINT "rental_claim_fund_root_pk" PRIMARY KEY ("tenantId","rootKey"),
  CONSTRAINT "rental_claim_fund_root_key_ck" CHECK ("rootKey" ~ '^[a-f0-9]{64}$')
);

-- 每次人工确认保留原交易最小证据、原检查修订及合同引用。更正追加新版本，旧成功收据永久可核。
CREATE TABLE "rental_claim_fund_link_events" (
  "tenantId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "caseId" TEXT NOT NULL,
  "insuranceId" UUID NOT NULL,
  "revision" INTEGER NOT NULL,
  "caseRevision" INTEGER NOT NULL,
  "claimRevision" INTEGER NOT NULL,
  "actorId" TEXT NOT NULL,
  "operationId" TEXT NOT NULL,
  "receiptKey" VARCHAR(64) NOT NULL,
  "recordedAt" TIMESTAMPTZ(3) NOT NULL,
  "sourceKey" VARCHAR(64) NOT NULL,
  "rootKey" VARCHAR(64) NOT NULL,
  "previousHash" VARCHAR(64),
  "fingerprint" VARCHAR(64) NOT NULL,
  "body" JSONB NOT NULL,
  CONSTRAINT "rental_claim_fund_event_pk" PRIMARY KEY ("tenantId","workspaceId","orderId","caseId","insuranceId","revision"),
  CONSTRAINT "rental_claim_fund_event_origin_fk" FOREIGN KEY ("tenantId","workspaceId","orderId","caseId","caseRevision")
    REFERENCES "rental_inspection_claim_events" ("tenantId","workspaceId","orderId","caseId","revision") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_claim_fund_event_policy_fk" FOREIGN KEY ("tenantId","workspaceId","orderId","insuranceId")
    REFERENCES "rental_insurance_records" ("tenantId","workspaceId","orderId","id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_claim_fund_event_root_fk" FOREIGN KEY ("tenantId","rootKey")
    REFERENCES "rental_claim_fund_link_roots" ("tenantId","rootKey") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_claim_fund_event_operation_uq" UNIQUE ("tenantId","workspaceId","actorId","operationId"),
  CONSTRAINT "rental_claim_fund_event_receipt_uq" UNIQUE ("tenantId","workspaceId","receiptKey"),
  CONSTRAINT "rental_claim_fund_event_revision_ck" CHECK ("revision">0 AND "caseRevision">0 AND "claimRevision">=0
    AND (("revision"=1)=("previousHash" IS NULL))),
  CONSTRAINT "rental_claim_fund_event_body_ck" CHECK (jsonb_typeof("body")='object'),
  CONSTRAINT "rental_claim_fund_event_hash_ck" CHECK ("receiptKey" ~ '^[a-f0-9]{64}$'
    AND "sourceKey" ~ '^[a-f0-9]{64}$' AND "rootKey" ~ '^[a-f0-9]{64}$' AND "fingerprint" ~ '^[a-f0-9]{64}$'
    AND ("previousHash" IS NULL OR "previousHash" ~ '^[a-f0-9]{64}$'))
);
CREATE INDEX "rental_claim_fund_event_origin_idx" ON "rental_claim_fund_link_events"
  ("tenantId","workspaceId","orderId","caseId","caseRevision");
CREATE INDEX "rental_claim_fund_event_policy_idx" ON "rental_claim_fund_link_events"
  ("tenantId","workspaceId","orderId","insuranceId");
CREATE INDEX "rental_claim_fund_event_root_idx" ON "rental_claim_fund_link_events" ("tenantId","rootKey");
