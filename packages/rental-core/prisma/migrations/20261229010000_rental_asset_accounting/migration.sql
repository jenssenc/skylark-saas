-- 期间原版、前向政策和原支出凭证均追加。本人原操作的成功或拒绝仍由 Rental 统一收据记录。
CREATE TABLE "rental_asset_accounting_events" (
  "id" VARCHAR(191) NOT NULL,
  "tenantId" VARCHAR(191) NOT NULL,
  "workspaceId" VARCHAR(191) NOT NULL,
  "kind" VARCHAR(16) NOT NULL,
  "targetId" VARCHAR(191) NOT NULL,
  "revision" INTEGER NOT NULL,
  "action" VARCHAR(24) NOT NULL,
  "month" VARCHAR(7) NOT NULL,
  "closedMonth" VARCHAR(7),
  "adjustmentMonth" VARCHAR(7),
  "operationId" VARCHAR(128) NOT NULL,
  "recordedBy" VARCHAR(191) NOT NULL,
  "recordedAt" TIMESTAMPTZ(3) NOT NULL,
  "paymentLine" VARCHAR(200),
  "body" JSONB NOT NULL,
  CONSTRAINT "rental_asset_accounting_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "rental_asset_accounting_kind_ck" CHECK ("kind" IN ('asset','lot') AND "revision" > 0),
  CONSTRAINT "rental_asset_accounting_action_ck" CHECK ("action" IN ('policy','depreciation','close','adjust','spend','reverse','refund')),
  CONSTRAINT "rental_asset_accounting_payment_ck" CHECK (("paymentLine" IS NOT NULL) = ("action" IN ('spend','reverse','refund'))),
  CONSTRAINT "rental_asset_accounting_close_ck" CHECK (("action" = 'close' AND "closedMonth" IS NOT NULL AND "closedMonth" = "month") OR ("action" <> 'close' AND "closedMonth" IS NULL)),
  CONSTRAINT "rental_asset_accounting_month_ck" CHECK (("adjustmentMonth" IS NOT NULL) = ("action" = 'adjust') AND ("adjustmentMonth" IS NULL OR "adjustmentMonth" > "month"))
);
CREATE UNIQUE INDEX "rental_asset_accounting_revision_key" ON "rental_asset_accounting_events"("tenantId", "workspaceId", "kind", "targetId", "revision");
CREATE UNIQUE INDEX "rental_asset_accounting_operation_key" ON "rental_asset_accounting_events"("tenantId", "workspaceId", "recordedBy", "operationId");
CREATE UNIQUE INDEX "rental_asset_accounting_payment_line_key" ON "rental_asset_accounting_events"("tenantId", "workspaceId", "paymentLine");
CREATE UNIQUE INDEX "rental_asset_accounting_close_key" ON "rental_asset_accounting_events"("tenantId", "workspaceId", "kind", "targetId", "closedMonth");
