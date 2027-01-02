-- 普通案件只追加跟进事件。原检查异常按订单、检查和序号唯一认领，重开也不能重复归案。
CREATE TABLE "rental_inspection_claim_events" (
  "tenantId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "caseId" TEXT NOT NULL,
  "revision" INTEGER NOT NULL,
  "action" TEXT NOT NULL,
  "inspectionId" TEXT,
  "exceptionIndex" INTEGER,
  "recordedAt" TIMESTAMP(3) NOT NULL,
  "recordedBy" TEXT NOT NULL,
  "operationId" TEXT NOT NULL,
  "requestHash" VARCHAR(64) NOT NULL,
  "body" JSONB NOT NULL,
  CONSTRAINT "rental_claim_version" PRIMARY KEY ("tenantId","workspaceId","orderId","caseId","revision"),
  CONSTRAINT "rental_claim_origin" UNIQUE ("tenantId","workspaceId","orderId","inspectionId","exceptionIndex"),
  CONSTRAINT "rental_claim_operation" UNIQUE ("tenantId","workspaceId","recordedBy","operationId"),
  CONSTRAINT "rental_claim_order_fk" FOREIGN KEY ("tenantId","workspaceId","orderId")
    REFERENCES "rental_orders" ("tenantId","workspaceId","id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_claim_inspection_fk" FOREIGN KEY ("tenantId","workspaceId","inspectionId","orderId")
    REFERENCES "rental_inspection_records" ("tenantId","workspaceId","id","orderId") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_claim_event_type" CHECK (
    (("action"='register' AND "revision"=1) OR ("action" IN ('link','supplement','verify_time','close','reopen') AND "revision">1))
    AND (("action" IN ('register','link') AND "inspectionId" IS NOT NULL AND "exceptionIndex" IS NOT NULL AND "exceptionIndex">=0)
      OR ("action" NOT IN ('register','link') AND "inspectionId" IS NULL AND "exceptionIndex" IS NULL)))
);
