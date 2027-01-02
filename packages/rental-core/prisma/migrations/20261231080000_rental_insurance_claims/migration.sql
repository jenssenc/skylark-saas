-- 绑定原案件与承保记录。一次提交、一笔观察、一次赔款核对各有修订。赔付观察不生成租金、押金或退款。
CREATE TABLE "rental_insurance_claim_events" (
  "tenantId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "caseId" TEXT NOT NULL,
  "caseRevision" INTEGER NOT NULL,
  "insuranceId" UUID NOT NULL,
  "revision" INTEGER NOT NULL,
  "action" TEXT NOT NULL,
  "requestId" UUID NOT NULL,
  "submission" BOOLEAN NOT NULL,
  "operationId" TEXT,
  "actorId" TEXT NOT NULL,
  "recordedAt" TIMESTAMPTZ(3) NOT NULL,
  "limitKey" VARCHAR(64) NOT NULL,
  -- 仅第一份有效观察占用原保险商户的外部案件号，补件和重开不再占用。
  "externalCaseKey" VARCHAR(64),
  "externalEventKey" VARCHAR(64),
  "paymentKey" VARCHAR(64),
  "previousHash" VARCHAR(64),
  "fingerprint" VARCHAR(64) NOT NULL,
  "body" JSONB NOT NULL,
  CONSTRAINT "rental_ins_claim_pk" PRIMARY KEY ("tenantId","workspaceId","orderId","caseId","insuranceId","revision"),
  CONSTRAINT "rental_ins_claim_origin_fk" FOREIGN KEY ("tenantId","workspaceId","orderId","caseId","caseRevision")
    REFERENCES "rental_inspection_claim_events" ("tenantId","workspaceId","orderId","caseId","revision") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_ins_claim_policy_fk" FOREIGN KEY ("tenantId","workspaceId","orderId","insuranceId")
    REFERENCES "rental_insurance_records" ("tenantId","workspaceId","orderId","id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_ins_claim_command_uq" UNIQUE ("tenantId","workspaceId","actorId","operationId"),
  CONSTRAINT "rental_ins_claim_external_case_uq" UNIQUE ("tenantId","workspaceId","externalCaseKey"),
  CONSTRAINT "rental_ins_claim_event_uq" UNIQUE ("tenantId","workspaceId","externalEventKey"),
  CONSTRAINT "rental_ins_claim_payment_uq" UNIQUE ("tenantId","workspaceId","paymentKey"),
  CONSTRAINT "rental_ins_claim_revision_ck" CHECK ("revision">0 AND "caseRevision">0 AND jsonb_typeof("body")='object'),
  CONSTRAINT "rental_ins_claim_submission_ck" CHECK ("submission"=("action" IN ('report','supplement','reopen'))),
  CONSTRAINT "rental_ins_claim_action_ck" CHECK (
    ("action" IN ('report','supplement','reopen','verify_payment') AND "operationId" IS NOT NULL)
    OR ("action" IN ('unknown','observation') AND "operationId" IS NULL)),
  CONSTRAINT "rental_ins_claim_identity_ck" CHECK (
    ("externalCaseKey" IS NULL OR "action"='observation') AND
    (("action"='observation')=("externalEventKey" IS NOT NULL)) AND (("action"='verify_payment')=("paymentKey" IS NOT NULL)))
);
CREATE UNIQUE INDEX "rental_ins_claim_request_uq" ON "rental_insurance_claim_events" ("tenantId","workspaceId","requestId")
  WHERE "submission";
CREATE INDEX "rental_ins_claim_limit_idx" ON "rental_insurance_claim_events" ("tenantId","workspaceId","limitKey");
