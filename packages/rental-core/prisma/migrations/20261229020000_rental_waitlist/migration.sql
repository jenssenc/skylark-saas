-- 候补仅记录需求和原业务来源；不持有库存、订单或发送任务的第二份执行账。
CREATE TABLE "rental_waitlist_delegations" (
  "id" TEXT NOT NULL, "tenantId" TEXT NOT NULL, "workspaceId" TEXT NOT NULL, "customerId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL, "locationId" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL, "revokedAt" TIMESTAMP(3),
  CONSTRAINT "wait_delegations_pk" PRIMARY KEY ("tenantId","workspaceId","id"),
  CONSTRAINT "wait_delegations_owner_fk" FOREIGN KEY ("tenantId","customerId") REFERENCES "customer_profiles" ("tenantId","id"),
  CONSTRAINT "wait_delegations_place_fk" FOREIGN KEY ("tenantId","workspaceId","locationId") REFERENCES "rental_fulfillment_locations" ("tenantId","workspaceId","id"),
  CONSTRAINT "wait_delegations_time_ck" CHECK ("expiresAt" > "createdAt")
);
CREATE INDEX "wait_delegations_owner" ON "rental_waitlist_delegations" ("tenantId","customerId","workspaceId","createdAt");
CREATE INDEX "wait_delegations_place" ON "rental_waitlist_delegations" ("tenantId","workspaceId","locationId","employeeId");

CREATE TABLE "rental_waitlist_intents" (
  "id" TEXT NOT NULL, "tenantId" TEXT NOT NULL, "workspaceId" TEXT NOT NULL, "customerId" TEXT NOT NULL,
  "locationId" TEXT NOT NULL, "demandKey" VARCHAR(64) NOT NULL, "activeKey" VARCHAR(64),
  "revision" INTEGER NOT NULL, "status" TEXT NOT NULL, "source" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL, "queuedAt" TIMESTAMP(3) NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL, "fields" JSONB NOT NULL, "contactHash" VARCHAR(64),
  "observation" JSONB, "checkedAt" TIMESTAMP(3), "sweptAt" TIMESTAMP(3), "supply" INTEGER NOT NULL DEFAULT 0,
  "places" JSONB NOT NULL, "items" JSONB NOT NULL, "startAt" TIMESTAMP(3) NOT NULL, "endAt" TIMESTAMP(3) NOT NULL,
  "available" BOOLEAN NOT NULL DEFAULT FALSE, "orderId" TEXT,
  CONSTRAINT "wait_intents_pk" PRIMARY KEY ("tenantId","workspaceId","id"),
  CONSTRAINT "wait_intents_live_key" UNIQUE ("tenantId","customerId","workspaceId","activeKey"),
  CONSTRAINT "wait_intents_owner_fk" FOREIGN KEY ("tenantId","customerId") REFERENCES "customer_profiles" ("tenantId","id"),
  CONSTRAINT "wait_intents_place_fk" FOREIGN KEY ("tenantId","workspaceId","locationId") REFERENCES "rental_fulfillment_locations" ("tenantId","workspaceId","id"),
  CONSTRAINT "wait_intents_order_fk" FOREIGN KEY ("tenantId","workspaceId","orderId") REFERENCES "rental_orders" ("tenantId","workspaceId","id"),
  CONSTRAINT "wait_intents_order_key" UNIQUE ("tenantId","workspaceId","orderId"),
  CONSTRAINT "wait_intents_state_ck" CHECK ("revision">0 AND "supply">=0 AND "status" IN ('active','paused','cancelled','expired','converted')
    AND "source" IN ('personal','delegated') AND ("status"='converted')=("orderId" IS NOT NULL)
    AND (("status" IN ('active','paused') AND "activeKey" IS NOT NULL AND "activeKey"="demandKey")
      OR ("status" NOT IN ('active','paused') AND "activeKey" IS NULL)))
);
CREATE INDEX "wait_intents_queue" ON "rental_waitlist_intents" ("tenantId","workspaceId","locationId","status","queuedAt","id");
CREATE INDEX "wait_intents_period" ON "rental_waitlist_intents" ("tenantId","workspaceId","createdAt","id");
CREATE INDEX "wait_intents_due" ON "rental_waitlist_intents" ("tenantId","workspaceId","status","expiresAt");
CREATE INDEX "wait_intents_scan" ON "rental_waitlist_intents" ("tenantId","workspaceId","status","checkedAt");
CREATE INDEX "wait_intents_sweep" ON "rental_waitlist_intents" ("tenantId","workspaceId","status","sweptAt");
CREATE INDEX "wait_intents_window" ON "rental_waitlist_intents" ("tenantId","workspaceId","status","startAt","endAt");

CREATE TABLE "rental_waitlist_revisions" (
  "tenantId" TEXT NOT NULL, "workspaceId" TEXT NOT NULL, "intentId" TEXT NOT NULL, "revision" INTEGER NOT NULL,
  "actorId" TEXT NOT NULL, "source" TEXT NOT NULL, "delegationId" TEXT, "operationId" TEXT NOT NULL,
  "action" TEXT NOT NULL, "reason" TEXT, "occurredAt" TIMESTAMP(3) NOT NULL, "snapshot" JSONB NOT NULL,
  CONSTRAINT "wait_revisions_pk" PRIMARY KEY ("tenantId","workspaceId","intentId","revision"),
  CONSTRAINT "wait_revisions_intent_fk" FOREIGN KEY ("tenantId","workspaceId","intentId") REFERENCES "rental_waitlist_intents" ("tenantId","workspaceId","id"),
  CONSTRAINT "wait_revisions_grant_fk" FOREIGN KEY ("tenantId","workspaceId","delegationId") REFERENCES "rental_waitlist_delegations" ("tenantId","workspaceId","id")
);
CREATE INDEX "wait_revisions_grant" ON "rental_waitlist_revisions" ("tenantId","workspaceId","delegationId");

CREATE TABLE "rental_waitlist_observations" (
  "id" TEXT NOT NULL, "tenantId" TEXT NOT NULL, "workspaceId" TEXT NOT NULL, "customerId" TEXT NOT NULL,
  "intentId" TEXT, "revision" INTEGER, "locationId" TEXT NOT NULL, "observedAt" TIMESTAMP(3) NOT NULL,
  "actorId" TEXT NOT NULL, "source" TEXT NOT NULL, "demandKey" VARCHAR(64) NOT NULL, "items" JSONB NOT NULL,
  "result" JSONB NOT NULL, "places" JSONB NOT NULL,
  CONSTRAINT "wait_observations_pk" PRIMARY KEY ("tenantId","workspaceId","id"),
  CONSTRAINT "wait_observations_revision_fk" FOREIGN KEY ("tenantId","workspaceId","intentId","revision") REFERENCES "rental_waitlist_revisions" ("tenantId","workspaceId","intentId","revision"),
  CONSTRAINT "wait_observations_source_ck" CHECK (("intentId" IS NULL)=("revision" IS NULL))
);
CREATE INDEX "wait_observations_intent" ON "rental_waitlist_observations" ("tenantId","workspaceId","intentId","revision","observedAt");
CREATE INDEX "wait_observations_owner" ON "rental_waitlist_observations" ("tenantId","workspaceId","customerId","observedAt");

CREATE TABLE "rental_waitlist_opportunities" (
  "id" TEXT NOT NULL, "tenantId" TEXT NOT NULL, "workspaceId" TEXT NOT NULL, "intentId" TEXT NOT NULL, "revision" INTEGER NOT NULL,
  "supply" INTEGER NOT NULL, "observationId" TEXT NOT NULL, "demandKey" VARCHAR(64) NOT NULL, "customerId" TEXT NOT NULL,
  "locationId" TEXT NOT NULL, "observedAt" TIMESTAMP(3) NOT NULL, "expiresAt" TIMESTAMP(3) NOT NULL,
  "batchId" TEXT, "queuedAt" TIMESTAMP(3), "logId" TEXT, "openedAt" TIMESTAMP(3), "reason" TEXT,
  "deliveredAt" TIMESTAMP(3), "acceptedAt" TIMESTAMP(3), "dispatchedAt" TIMESTAMP(3), "approvedBy" TEXT,
  "previewKey" VARCHAR(64), "previewBy" TEXT, "previewSource" VARCHAR(64), "previewSize" INTEGER,
  CONSTRAINT "wait_opportunities_pk" PRIMARY KEY ("tenantId","workspaceId","id"),
  CONSTRAINT "wait_opportunities_cycle" UNIQUE ("tenantId","workspaceId","intentId","supply"),
  CONSTRAINT "wait_opportunities_revision_fk" FOREIGN KEY ("tenantId","workspaceId","intentId","revision") REFERENCES "rental_waitlist_revisions" ("tenantId","workspaceId","intentId","revision"),
  CONSTRAINT "wait_opportunities_evidence_fk" FOREIGN KEY ("tenantId","workspaceId","observationId") REFERENCES "rental_waitlist_observations" ("tenantId","workspaceId","id"),
  CONSTRAINT "wait_opportunities_log_fk" FOREIGN KEY ("tenantId","workspaceId","logId") REFERENCES "rental_notification_logs" ("tenantId","workspaceId","id"),
  CONSTRAINT "wait_opportunities_log_key" UNIQUE ("tenantId","workspaceId","logId")
);
CREATE INDEX "wait_opp_revision" ON "rental_waitlist_opportunities" ("tenantId","workspaceId","intentId","revision");
CREATE INDEX "wait_opp_evidence" ON "rental_waitlist_opportunities" ("tenantId","workspaceId","observationId");
CREATE INDEX "wait_opp_frequency" ON "rental_waitlist_opportunities" ("tenantId","workspaceId","customerId","demandKey","queuedAt");
CREATE INDEX "wait_opp_batch" ON "rental_waitlist_opportunities" ("tenantId","workspaceId","locationId","queuedAt");
CREATE INDEX "wait_opp_preview" ON "rental_waitlist_opportunities" ("tenantId","workspaceId","previewBy","previewKey");

CREATE TABLE "rental_waitlist_selections" (
  "tenantId" TEXT NOT NULL, "workspaceId" TEXT NOT NULL, "customerId" TEXT NOT NULL, "quoteId" TEXT NOT NULL,
  "quoteOperationId" TEXT NOT NULL, "observationId" TEXT NOT NULL, "candidate" JSONB NOT NULL,
  "intentId" TEXT, "revision" INTEGER, "createdAt" TIMESTAMP(3) NOT NULL,
  "orderKey" TEXT, "orderOperationId" TEXT, "orderRequest" JSONB, "orderId" TEXT, "convertedAt" TIMESTAMP(3), "convertedIntent" TEXT,
  CONSTRAINT "wait_selections_pk" PRIMARY KEY ("tenantId","workspaceId","quoteId"),
  CONSTRAINT "wait_selections_original" UNIQUE ("tenantId","workspaceId","customerId","quoteOperationId"),
  CONSTRAINT "wait_selections_order" UNIQUE ("tenantId","workspaceId","orderId"),
  CONSTRAINT "wait_selections_intent_order" UNIQUE ("tenantId","workspaceId","convertedIntent"),
  CONSTRAINT "wait_selections_order_op" UNIQUE ("tenantId","workspaceId","customerId","orderOperationId"),
  CONSTRAINT "wait_selections_quote_fk" FOREIGN KEY ("quoteId") REFERENCES "rental_quotes" ("id"),
  CONSTRAINT "wait_selections_evidence_fk" FOREIGN KEY ("tenantId","workspaceId","observationId") REFERENCES "rental_waitlist_observations" ("tenantId","workspaceId","id"),
  CONSTRAINT "wait_selections_revision_fk" FOREIGN KEY ("tenantId","workspaceId","intentId","revision") REFERENCES "rental_waitlist_revisions" ("tenantId","workspaceId","intentId","revision"),
  CONSTRAINT "wait_selections_order_fk" FOREIGN KEY ("tenantId","workspaceId","orderId") REFERENCES "rental_orders" ("tenantId","workspaceId","id"),
  CONSTRAINT "wait_selections_source_ck" CHECK (("intentId" IS NULL)=("revision" IS NULL) AND ("orderId" IS NULL)=("convertedAt" IS NULL)
    AND "convertedIntent" IS NOT DISTINCT FROM CASE WHEN "orderId" IS NULL THEN NULL ELSE "intentId" END)
);
CREATE INDEX "wait_selections_quote" ON "rental_waitlist_selections" ("quoteId");
CREATE INDEX "wait_selections_revision" ON "rental_waitlist_selections" ("tenantId","workspaceId","intentId","revision");
CREATE INDEX "wait_selections_evidence" ON "rental_waitlist_selections" ("tenantId","workspaceId","observationId");
