-- 只追加采购凭证行与已登记原件的关联。库存数量及付款金额始终由实物和经营原账给出。
CREATE TABLE "rental_asset_purchase_returns" (
  "id" VARCHAR(191) NOT NULL,
  "tenantId" VARCHAR(191) NOT NULL,
  "workspaceId" VARCHAR(191) NOT NULL,
  "acquisitionId" VARCHAR(191) NOT NULL,
  "acquisitionRevision" INTEGER NOT NULL,
  "lineId" VARCHAR(191) NOT NULL,
  "claimId" VARCHAR(191) NOT NULL,
  "action" VARCHAR(16) NOT NULL,
  "revision" INTEGER NOT NULL,
  "operationId" VARCHAR(128) NOT NULL,
  "recordedBy" VARCHAR(191) NOT NULL,
  "recordedAt" TIMESTAMPTZ(3) NOT NULL,
  "exitId" VARCHAR(191),
  "exitRevision" INTEGER,
  "rootId" VARCHAR(191),
  "quantity" INTEGER,
  "originalId" VARCHAR(191),
  "refundId" VARCHAR(191),
  "returnId" VARCHAR(191),
  "body" JSONB NOT NULL,
  CONSTRAINT "rental_purchase_return_pk" PRIMARY KEY ("id"),
  CONSTRAINT "rental_purchase_return_revision_key" UNIQUE ("tenantId","workspaceId","claimId","action","revision"),
  CONSTRAINT "rental_purchase_return_operation_key" UNIQUE ("tenantId","workspaceId","recordedBy","operationId"),
  CONSTRAINT "rental_purchase_return_refund_key" UNIQUE ("refundId"),
  CONSTRAINT "rental_purchase_return_claim_key" UNIQUE ("tenantId","workspaceId","claimId","id"),
  CONSTRAINT "rental_purchase_return_document_fk" FOREIGN KEY ("tenantId","workspaceId","acquisitionId") REFERENCES "rental_asset_acquisitions" ("tenantId","workspaceId","id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_purchase_return_revision_fk" FOREIGN KEY ("acquisitionId","acquisitionRevision") REFERENCES "rental_asset_acquisition_events" ("acquisitionId","revision") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_purchase_return_claim_fk" FOREIGN KEY ("claimId") REFERENCES "rental_asset_acquisition_claims" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_purchase_return_physical_fk" FOREIGN KEY ("exitId") REFERENCES "rental_asset_exit_dispositions" ("exitId") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_purchase_return_exit_fk" FOREIGN KEY ("tenantId","workspaceId","exitId","exitRevision") REFERENCES "rental_asset_exit_events" ("tenantId","workspaceId","exitId","revision") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_purchase_return_root_fk" FOREIGN KEY ("tenantId","workspaceId","rootId") REFERENCES "rental_operating_lot_roots" ("tenantId","workspaceId","id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_purchase_return_original_fk" FOREIGN KEY ("originalId") REFERENCES "rental_asset_accounting_events" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_purchase_return_refund_fk" FOREIGN KEY ("refundId") REFERENCES "rental_asset_accounting_events" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_purchase_return_related_fk" FOREIGN KEY ("tenantId","workspaceId","claimId","returnId") REFERENCES "rental_asset_purchase_returns" ("tenantId","workspaceId","claimId","id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_purchase_return_action_ck" CHECK ("revision" > 0 AND "acquisitionRevision" > 0 AND (
    ("action" = 'handover' AND "exitId" IS NOT NULL AND "exitRevision" IS NOT NULL AND "exitRevision" > 0
      AND "quantity" IS NOT NULL AND "quantity" BETWEEN 1 AND 10000000
      AND "originalId" IS NULL AND "refundId" IS NULL AND "returnId" IS NULL) OR
    ("action" = 'refund' AND "exitId" IS NULL AND "exitRevision" IS NULL AND "rootId" IS NULL AND "quantity" IS NULL
      AND "originalId" IS NOT NULL AND "refundId" IS NOT NULL AND "originalId" <> "refundId" AND "returnId" IS DISTINCT FROM "id")
  ))
);
CREATE INDEX "rental_purchase_return_line_idx" ON "rental_asset_purchase_returns" ("tenantId","workspaceId","acquisitionId","lineId");
CREATE INDEX "rental_purchase_return_document_idx" ON "rental_asset_purchase_returns" ("acquisitionId","acquisitionRevision");
CREATE INDEX "rental_purchase_return_claim_idx" ON "rental_asset_purchase_returns" ("claimId");
CREATE INDEX "rental_purchase_return_physical_idx" ON "rental_asset_purchase_returns" ("exitId");
CREATE INDEX "rental_purchase_return_exit_idx" ON "rental_asset_purchase_returns" ("tenantId","workspaceId","exitId","exitRevision");
CREATE INDEX "rental_purchase_return_root_idx" ON "rental_asset_purchase_returns" ("tenantId","workspaceId","rootId");
CREATE INDEX "rental_purchase_return_spend_idx" ON "rental_asset_purchase_returns" ("originalId");
CREATE INDEX "rental_purchase_return_related_idx" ON "rental_asset_purchase_returns" ("tenantId","workspaceId","claimId","returnId");
