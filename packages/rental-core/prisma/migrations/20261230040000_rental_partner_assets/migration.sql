-- 仅记录合作权利和对账原件。实物、客户收付、原取得与押金仍归原账。
CREATE TABLE "rental_partner_agreements" (
  "tenantId" TEXT NOT NULL, "workspaceId" TEXT NOT NULL, "id" TEXT NOT NULL, "operatorId" TEXT NOT NULL,
  "agreementNo" TEXT NOT NULL, "locationId" TEXT NOT NULL, "itemGroupId" TEXT NOT NULL, "createdBy" TEXT NOT NULL,
  "revision" INTEGER NOT NULL, "status" TEXT NOT NULL, "endsAt" TIMESTAMPTZ(3) NOT NULL,
  "body" JSONB NOT NULL, "fingerprint" VARCHAR(64) NOT NULL,
  CONSTRAINT "partner_agreements_pk" PRIMARY KEY ("tenantId","workspaceId","id"),
  CONSTRAINT "partner_agreements_no" UNIQUE ("tenantId","workspaceId","operatorId","agreementNo"),
  CONSTRAINT "partner_agreements_location_fk" FOREIGN KEY ("tenantId","workspaceId","locationId")
    REFERENCES "rental_fulfillment_locations" ("tenantId","workspaceId","id"),
  CONSTRAINT "partner_agreements_operator_fk" FOREIGN KEY ("operatorId") REFERENCES "rental_fulfillment_operators" ("id"),
  CONSTRAINT "partner_agreements_item_fk" FOREIGN KEY ("itemGroupId") REFERENCES "rental_item_groups" ("id"),
  CONSTRAINT "partner_agreements_body_ck" CHECK ("revision">0 AND "status" IN ('draft','active','terminated')
    AND jsonb_typeof("body")='object' AND "body" @> jsonb_build_object('id',"id",'revision',"revision",'status',"status"))
);
CREATE INDEX "partner_agreements_location" ON "rental_partner_agreements" ("tenantId","workspaceId","locationId","itemGroupId","status");
CREATE INDEX "partner_agreements_operator" ON "rental_partner_agreements" ("operatorId");
CREATE INDEX "partner_agreements_item" ON "rental_partner_agreements" ("itemGroupId");

CREATE TABLE "rental_partner_events" (
  "tenantId" TEXT NOT NULL, "workspaceId" TEXT NOT NULL, "id" TEXT NOT NULL, "agreementId" TEXT NOT NULL,
  "revision" INTEGER NOT NULL, "actorId" TEXT NOT NULL, "action" TEXT NOT NULL, "operationKey" VARCHAR(64) NOT NULL,
  "recordedAt" TIMESTAMPTZ(3) NOT NULL, "requestHash" VARCHAR(64) NOT NULL, "fingerprint" VARCHAR(64) NOT NULL,
  "paymentLine" TEXT, "exitId" TEXT, "body" JSONB NOT NULL,
  CONSTRAINT "partner_events_pk" PRIMARY KEY ("tenantId","workspaceId","id"),
  CONSTRAINT "partner_events_revision" UNIQUE ("tenantId","workspaceId","agreementId","revision"),
  CONSTRAINT "partner_events_operation" UNIQUE ("tenantId","workspaceId","operationKey"),
  CONSTRAINT "partner_events_payment" UNIQUE ("tenantId","workspaceId","paymentLine"),
  CONSTRAINT "partner_events_exit" UNIQUE ("tenantId","workspaceId","exitId"),
  CONSTRAINT "partner_events_agreement_fk" FOREIGN KEY ("tenantId","workspaceId","agreementId")
    REFERENCES "rental_partner_agreements" ("tenantId","workspaceId","id"),
  CONSTRAINT "partner_events_exit_fk" FOREIGN KEY ("tenantId","workspaceId","exitId")
    REFERENCES "rental_asset_exits" ("tenantId","workspaceId","id"),
  CONSTRAINT "partner_events_source_ck" CHECK ("revision">0 AND jsonb_typeof("body")='object'
    AND ("action" IN ('pay','reverse_payment'))=("paymentLine" IS NOT NULL) AND ("action"='return')=("exitId" IS NOT NULL))
);

-- 仅作原对象反查索引。数量及归还事实取自接收与退出原件，单件与批次分开占用。
CREATE TABLE "rental_partner_receipts" (
  "tenantId" TEXT NOT NULL, "workspaceId" TEXT NOT NULL, "agreementId" TEXT NOT NULL, "revision" INTEGER NOT NULL,
  "kind" TEXT NOT NULL, "targetId" TEXT NOT NULL, "receiptId" TEXT NOT NULL,
  CONSTRAINT "partner_receipts_pk" PRIMARY KEY ("tenantId","workspaceId","receiptId"),
  CONSTRAINT "partner_receipts_revision" UNIQUE ("tenantId","workspaceId","agreementId","revision"),
  CONSTRAINT "partner_receipts_target" UNIQUE ("tenantId","workspaceId","kind","targetId"),
  CONSTRAINT "partner_receipts_event_fk" FOREIGN KEY ("tenantId","workspaceId","agreementId","revision")
    REFERENCES "rental_partner_events" ("tenantId","workspaceId","agreementId","revision"),
  CONSTRAINT "partner_receipts_id_fk" FOREIGN KEY ("tenantId","workspaceId","receiptId")
    REFERENCES "rental_partner_events" ("tenantId","workspaceId","id"),
  CONSTRAINT "partner_receipts_kind_ck" CHECK ("kind" IN ('asset','lot'))
);
