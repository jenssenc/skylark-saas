-- 申请及审批不占用实物。实际交接原件与资产历史或库存流水一一对应。
CREATE TABLE "rental_asset_exits" (
  "id" VARCHAR(191) NOT NULL,
  "tenantId" VARCHAR(191) NOT NULL,
  "workspaceId" VARCHAR(191) NOT NULL,
  "kind" VARCHAR(16) NOT NULL,
  "targetId" VARCHAR(191) NOT NULL,
  "itemGroupId" VARCHAR(191) NOT NULL,
  "locationId" VARCHAR(191) NOT NULL,
  "targetLocationId" VARCHAR(191),
  "type" VARCHAR(24) NOT NULL,
  "quantity" INTEGER NOT NULL,
  "status" VARCHAR(24) NOT NULL,
  "revision" INTEGER NOT NULL,
  "createdBy" VARCHAR(191) NOT NULL,
  "body" JSONB NOT NULL,
  CONSTRAINT "rental_asset_exits_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "rental_exit_scope_key" UNIQUE ("tenantId","workspaceId","id"),
  CONSTRAINT "rental_exit_group_fk" FOREIGN KEY ("itemGroupId") REFERENCES "rental_item_groups" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_exit_location_fk" FOREIGN KEY ("tenantId","workspaceId","locationId") REFERENCES "rental_fulfillment_locations" ("tenantId","workspaceId","id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_exit_target_location_fk" FOREIGN KEY ("tenantId","workspaceId","targetLocationId") REFERENCES "rental_fulfillment_locations" ("tenantId","workspaceId","id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_exit_quantity_ck" CHECK ("quantity" BETWEEN 1 AND 10000000 AND ("kind" = 'lot' OR ("kind" = 'asset' AND "quantity" = 1))),
  CONSTRAINT "rental_exit_type_ck" CHECK ("type" IN ('retire','scrap','sell','return_to_owner')),
  CONSTRAINT "rental_exit_status_ck" CHECK ("revision" > 0 AND "status" IN ('proposed','blocked','checked','approved','rejected','cancelled','disposed'))
);
CREATE INDEX "rental_exit_target_idx" ON "rental_asset_exits" ("tenantId","workspaceId","kind","targetId","id");
CREATE INDEX "rental_exit_list_idx" ON "rental_asset_exits" ("tenantId","workspaceId","locationId","status","id");
CREATE INDEX "rental_exit_target_location_idx" ON "rental_asset_exits" ("tenantId","workspaceId","targetLocationId");
CREATE INDEX "rental_exit_group_idx" ON "rental_asset_exits" ("itemGroupId");

CREATE TABLE "rental_asset_exit_events" (
  "tenantId" VARCHAR(191) NOT NULL,
  "workspaceId" VARCHAR(191) NOT NULL,
  "exitId" VARCHAR(191) NOT NULL,
  "revision" INTEGER NOT NULL,
  "action" VARCHAR(24) NOT NULL,
  "operationId" VARCHAR(128) NOT NULL,
  "recordedBy" VARCHAR(191) NOT NULL,
  "recordedAt" TIMESTAMP(3) NOT NULL,
  "body" JSONB NOT NULL,
  CONSTRAINT "rental_asset_exit_events_pkey" PRIMARY KEY ("tenantId","workspaceId","exitId","revision"),
  CONSTRAINT "rental_exit_operation_key" UNIQUE ("tenantId","workspaceId","recordedBy","operationId"),
  CONSTRAINT "rental_exit_event_exit_fk" FOREIGN KEY ("tenantId","workspaceId","exitId") REFERENCES "rental_asset_exits" ("tenantId","workspaceId","id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_exit_event_action_ck" CHECK ("revision" > 0 AND "action" IN ('propose','check','approve','reject','cancel','dispose','receive','reverse','refund'))
);

CREATE TABLE "rental_asset_exit_dispositions" (
  "tenantId" VARCHAR(191) NOT NULL,
  "workspaceId" VARCHAR(191) NOT NULL,
  "exitId" VARCHAR(191) NOT NULL,
  "revision" INTEGER NOT NULL,
  "approvalRevision" INTEGER NOT NULL,
  "assetId" VARCHAR(191),
  "lotId" VARCHAR(191),
  "assetHistoryId" VARCHAR(191),
  "stockLedgerEntryId" VARCHAR(191),
  "quantity" INTEGER NOT NULL,
  "handedOverAt" TIMESTAMP(3) NOT NULL,
  "recordedAt" TIMESTAMP(3) NOT NULL,
  "recordedBy" VARCHAR(191) NOT NULL,
  "evidenceReference" VARCHAR(1000) NOT NULL,
  CONSTRAINT "rental_asset_exit_dispositions_pkey" PRIMARY KEY ("exitId"),
  CONSTRAINT "rental_exit_asset_once_key" UNIQUE ("assetId"),
  CONSTRAINT "rental_exit_history_once_key" UNIQUE ("assetHistoryId"),
  CONSTRAINT "rental_exit_ledger_once_key" UNIQUE ("stockLedgerEntryId"),
  CONSTRAINT "rental_exit_physical_fk" FOREIGN KEY ("tenantId","workspaceId","exitId","revision") REFERENCES "rental_asset_exit_events" ("tenantId","workspaceId","exitId","revision") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_exit_approval_fk" FOREIGN KEY ("tenantId","workspaceId","exitId","approvalRevision") REFERENCES "rental_asset_exit_events" ("tenantId","workspaceId","exitId","revision") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_exit_asset_fk" FOREIGN KEY ("assetId") REFERENCES "rental_assets" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_exit_lot_fk" FOREIGN KEY ("tenantId","workspaceId","lotId") REFERENCES "rental_operating_lots" ("tenantId","workspaceId","id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_exit_history_fk" FOREIGN KEY ("assetHistoryId") REFERENCES "rental_asset_status_history" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_exit_stock_fk" FOREIGN KEY ("stockLedgerEntryId") REFERENCES "rental_stock_ledger_entries" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_exit_sequence_ck" CHECK ("handedOverAt" <= "recordedAt" AND "approvalRevision" < "revision"),
  CONSTRAINT "rental_exit_physical_ck" CHECK (("assetId" IS NOT NULL AND "assetHistoryId" IS NOT NULL AND "lotId" IS NULL AND "stockLedgerEntryId" IS NULL AND "quantity" = 1) OR ("lotId" IS NOT NULL AND "stockLedgerEntryId" IS NOT NULL AND "assetId" IS NULL AND "assetHistoryId" IS NULL AND "quantity" BETWEEN 1 AND 10000000))
);
CREATE INDEX "rental_exit_lot_dispositions_idx" ON "rental_asset_exit_dispositions" ("tenantId","workspaceId","lotId","handedOverAt");
CREATE INDEX "rental_exit_physical_event_idx" ON "rental_asset_exit_dispositions" ("tenantId","workspaceId","exitId","revision");
CREATE INDEX "rental_exit_approval_event_idx" ON "rental_asset_exit_dispositions" ("tenantId","workspaceId","exitId","approvalRevision");

-- 原收款凭证人工核验，撤回与退款追加原款调整，不录入订单支付账。
CREATE TABLE "rental_asset_exit_cash" (
  "id" VARCHAR(191) NOT NULL,
  "tenantId" VARCHAR(191) NOT NULL,
  "workspaceId" VARCHAR(191) NOT NULL,
  "exitId" VARCHAR(191) NOT NULL,
  "revision" INTEGER NOT NULL,
  "action" VARCHAR(16) NOT NULL,
  "originalReceiptId" VARCHAR(191),
  "amount" DECIMAL(12,2) NOT NULL,
  "currency" VARCHAR(8) NOT NULL,
  "receiptReference" VARCHAR(200) NOT NULL,
  "evidenceReference" VARCHAR(1000) NOT NULL,
  "occurredAt" TIMESTAMP(3) NOT NULL,
  "recordedAt" TIMESTAMP(3) NOT NULL,
  "recordedBy" VARCHAR(191) NOT NULL,
  "operationId" VARCHAR(128) NOT NULL,
  CONSTRAINT "rental_asset_exit_cash_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "rental_exit_cash_scope_key" UNIQUE ("tenantId","workspaceId","exitId","id"),
  CONSTRAINT "rental_exit_cash_revision_key" UNIQUE ("tenantId","workspaceId","exitId","revision"),
  CONSTRAINT "rental_exit_cash_receipt_key" UNIQUE ("tenantId","workspaceId","receiptReference"),
  CONSTRAINT "rental_exit_cash_exit_fk" FOREIGN KEY ("exitId") REFERENCES "rental_asset_exit_dispositions" ("exitId") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_exit_cash_event_fk" FOREIGN KEY ("tenantId","workspaceId","exitId","revision") REFERENCES "rental_asset_exit_events" ("tenantId","workspaceId","exitId","revision") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_exit_cash_original_fk" FOREIGN KEY ("tenantId","workspaceId","exitId","originalReceiptId") REFERENCES "rental_asset_exit_cash" ("tenantId","workspaceId","exitId","id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_exit_cash_amount_ck" CHECK ("amount" > 0 AND "amount" <= 1000000000 AND "occurredAt" <= "recordedAt"),
  CONSTRAINT "rental_exit_cash_action_ck" CHECK (("action" = 'receive' AND "originalReceiptId" IS NULL) OR ("action" IN ('reverse','refund') AND "originalReceiptId" IS NOT NULL AND "originalReceiptId" <> "id"))
);
CREATE INDEX "rental_exit_cash_disposition_idx" ON "rental_asset_exit_cash" ("exitId");
CREATE INDEX "rental_exit_cash_original_idx" ON "rental_asset_exit_cash" ("tenantId","workspaceId","exitId","originalReceiptId");
