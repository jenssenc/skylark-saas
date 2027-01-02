-- 周期协议不产生第二笔应收。草稿也不消费报价，确认由原建单事务同时写回。
CREATE TABLE "rental_cycle_agreements" (
  "tenantId" TEXT NOT NULL, "workspaceId" TEXT NOT NULL, "id" TEXT NOT NULL,
  "customerId" TEXT NOT NULL, "locationId" TEXT NOT NULL, "quoteId" TEXT NOT NULL, "liveQuoteId" TEXT,
  "createdBy" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL,
  "revision" INTEGER NOT NULL, "status" TEXT NOT NULL, "planHash" VARCHAR(64) NOT NULL,
  "plan" JSONB NOT NULL, "quoteHash" VARCHAR(64) NOT NULL, "places" JSONB NOT NULL,
  "orderId" TEXT, "orderKey" TEXT, "orderHash" VARCHAR(64), "confirmedAt" TIMESTAMP(3),
  CONSTRAINT "cycle_agreements_pk" PRIMARY KEY ("tenantId","workspaceId","id"),
  CONSTRAINT "cycle_agreements_order_key" UNIQUE ("tenantId","workspaceId","orderId"),
  CONSTRAINT "cycle_agreements_live_key" UNIQUE ("tenantId","workspaceId","liveQuoteId"),
  CONSTRAINT "cycle_agreements_order_fk" FOREIGN KEY ("tenantId","workspaceId","orderId") REFERENCES "rental_orders" ("tenantId","workspaceId","id"),
  CONSTRAINT "cycle_agreements_customer_fk" FOREIGN KEY ("tenantId","customerId") REFERENCES "customer_profiles" ("tenantId","id"),
  CONSTRAINT "cycle_agreements_location_fk" FOREIGN KEY ("tenantId","workspaceId","locationId") REFERENCES "rental_fulfillment_locations" ("tenantId","workspaceId","id"),
  CONSTRAINT "cycle_agreements_state_ck" CHECK ("revision">0 AND "updatedAt">="createdAt" AND "status" IN ('draft','withdrawn','active')
    AND ("status"='withdrawn')=("liveQuoteId" IS NULL) AND ("liveQuoteId" IS NULL OR "liveQuoteId"="quoteId")
    AND ("status"='active')=("confirmedAt" IS NOT NULL) AND ("status"='active')=("orderId" IS NOT NULL)
    AND ("status"='active')=("orderKey" IS NOT NULL) AND ("status"='active')=("orderHash" IS NOT NULL)
    AND jsonb_typeof("plan")='object' AND jsonb_typeof("places")='array')
);
CREATE INDEX "cycle_agreements_customer" ON "rental_cycle_agreements" ("tenantId","customerId","workspaceId","createdAt","id");
CREATE INDEX "cycle_agreements_location" ON "rental_cycle_agreements" ("tenantId","workspaceId","locationId","status","createdAt","id");
CREATE INDEX "cycle_agreements_page" ON "rental_cycle_agreements" ("tenantId","workspaceId","createdAt","id");

CREATE TABLE "rental_cycle_revisions" (
  "tenantId" TEXT NOT NULL, "workspaceId" TEXT NOT NULL, "agreementId" TEXT NOT NULL, "revision" INTEGER NOT NULL,
  "actorId" TEXT NOT NULL, "audience" TEXT NOT NULL, "operationKey" TEXT NOT NULL, "occurredAt" TIMESTAMP(3) NOT NULL,
  "action" TEXT NOT NULL, "requestHash" VARCHAR(64) NOT NULL, "evidence" JSONB NOT NULL,
  CONSTRAINT "cycle_revisions_pk" PRIMARY KEY ("tenantId","workspaceId","agreementId","revision"),
  CONSTRAINT "cycle_revisions_operation" UNIQUE ("tenantId","workspaceId","operationKey"),
  CONSTRAINT "cycle_revisions_agreement_fk" FOREIGN KEY ("tenantId","workspaceId","agreementId") REFERENCES "rental_cycle_agreements" ("tenantId","workspaceId","id"),
  CONSTRAINT "cycle_revisions_value_ck" CHECK ("revision">0 AND jsonb_typeof("evidence")='object')
);

CREATE TABLE "rental_cycle_bills" (
  "tenantId" TEXT NOT NULL, "workspaceId" TEXT NOT NULL, "agreementId" TEXT NOT NULL,
  "id" TEXT NOT NULL, "revision" INTEGER NOT NULL, "sequence" INTEGER NOT NULL, "orderId" TEXT NOT NULL,
  "startAt" TIMESTAMP(3) NOT NULL, "endAt" TIMESTAMP(3) NOT NULL, "issuedAt" TIMESTAMP(3) NOT NULL, "dueAt" TIMESTAMP(3) NOT NULL,
  "amount" DECIMAL(12,2) NOT NULL, "currency" VARCHAR(8) NOT NULL,
  CONSTRAINT "cycle_bills_pk" PRIMARY KEY ("tenantId","workspaceId","id"),
  CONSTRAINT "cycle_bills_period" UNIQUE ("tenantId","workspaceId","agreementId","sequence"),
  CONSTRAINT "cycle_bills_source" UNIQUE ("tenantId","workspaceId","orderId","startAt","endAt"),
  CONSTRAINT "cycle_bills_revision_fk" FOREIGN KEY ("tenantId","workspaceId","agreementId","revision") REFERENCES "rental_cycle_revisions" ("tenantId","workspaceId","agreementId","revision"),
  CONSTRAINT "cycle_bills_order_fk" FOREIGN KEY ("tenantId","workspaceId","orderId") REFERENCES "rental_orders" ("tenantId","workspaceId","id"),
  CONSTRAINT "cycle_bills_term_ck" CHECK ("endAt">"startAt" AND "sequence">0 AND "amount">=0)
);
CREATE INDEX "cycle_bills_revision" ON "rental_cycle_bills" ("tenantId","workspaceId","agreementId","revision");
CREATE INDEX "cycle_bills_due" ON "rental_cycle_bills" ("tenantId","workspaceId","dueAt","id");

-- 仅记录核销出处，不发起支付。同一来源对同一账单只分配一次，金额上限在原订单锁内按全来源复核。
CREATE TABLE "rental_cycle_allocations" (
  "tenantId" TEXT NOT NULL, "workspaceId" TEXT NOT NULL, "id" TEXT NOT NULL,
  "agreementId" TEXT NOT NULL, "revision" INTEGER NOT NULL, "billId" TEXT NOT NULL,
  "sourceKind" TEXT NOT NULL, "sourceId" TEXT NOT NULL, "sourceHash" VARCHAR(64) NOT NULL,
  "amount" DECIMAL(12,2) NOT NULL, "allocatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "cycle_allocations_pk" PRIMARY KEY ("tenantId","workspaceId","id"),
  CONSTRAINT "cycle_allocations_source" UNIQUE ("tenantId","workspaceId","sourceKind","sourceId","billId"),
  CONSTRAINT "cycle_allocations_bill_fk" FOREIGN KEY ("tenantId","workspaceId","billId") REFERENCES "rental_cycle_bills" ("tenantId","workspaceId","id"),
  CONSTRAINT "cycle_allocations_revision_fk" FOREIGN KEY ("tenantId","workspaceId","agreementId","revision") REFERENCES "rental_cycle_revisions" ("tenantId","workspaceId","agreementId","revision"),
  CONSTRAINT "cycle_allocations_source_ck" CHECK ("sourceKind" IN ('payment','refund','corporate_allocation') AND "amount">0)
);
CREATE INDEX "cycle_allocations_bill" ON "rental_cycle_allocations" ("tenantId","workspaceId","billId");
CREATE INDEX "cycle_allocations_revision" ON "rental_cycle_allocations" ("tenantId","workspaceId","agreementId","revision");
