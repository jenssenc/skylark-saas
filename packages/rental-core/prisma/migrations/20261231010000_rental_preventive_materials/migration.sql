-- 只追加原工单的用料、人工委托与文件引用。撤销引用保留原件，库存及金额仍由原域登记。
CREATE TABLE "rental_preventive_materials" (
  "tenantId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "workOrderId" TEXT NOT NULL,
  "revision" INTEGER NOT NULL,
  "locationId" TEXT NOT NULL,
  "cycleId" VARCHAR(64),
  "kind" VARCHAR(16) NOT NULL,
  "sourceKey" VARCHAR(64),
  "quantity" INTEGER,
  "voidRevision" INTEGER,
  "operationKey" VARCHAR(64) NOT NULL,
  "recordedAt" TIMESTAMPTZ(3) NOT NULL,
  "recordedBy" TEXT NOT NULL,
  "body" JSONB NOT NULL,
  "digest" VARCHAR(64) NOT NULL,
  CONSTRAINT "preventive_materials_pk" PRIMARY KEY ("tenantId","workspaceId","workOrderId","revision"),
  CONSTRAINT "preventive_materials_work_fk" FOREIGN KEY ("workOrderId") REFERENCES "rental_work_orders" ("id"),
  CONSTRAINT "preventive_materials_site_fk" FOREIGN KEY ("tenantId","workspaceId","locationId") REFERENCES "rental_fulfillment_locations" ("tenantId","workspaceId","id"),
  CONSTRAINT "preventive_materials_cycle_fk" FOREIGN KEY ("tenantId","workspaceId","cycleId") REFERENCES "rental_preventive_cycles" ("tenantId","workspaceId","cycleId"),
  CONSTRAINT "preventive_materials_void_fk" FOREIGN KEY ("tenantId","workspaceId","workOrderId","voidRevision") REFERENCES "rental_preventive_materials" ("tenantId","workspaceId","workOrderId","revision"),
  CONSTRAINT "preventive_materials_void_key" UNIQUE ("tenantId","workspaceId","workOrderId","voidRevision"),
  CONSTRAINT "preventive_materials_operation_key" UNIQUE ("tenantId","workspaceId","operationKey"),
  CONSTRAINT "preventive_materials_valid" CHECK ("revision">0 AND "kind" IN ('consume','purchase','outsource','evidence','void')
    AND ("kind"='void')=("voidRevision" IS NOT NULL) AND ("voidRevision" IS NULL OR "voidRevision"<"revision")
    AND ("kind" IN ('consume','purchase'))=("quantity" IS NOT NULL) AND ("quantity" IS NULL OR "quantity">0))
);
CREATE INDEX "preventive_materials_source" ON "rental_preventive_materials" ("tenantId","workspaceId","sourceKey");
CREATE INDEX "preventive_materials_work" ON "rental_preventive_materials" ("workOrderId");
CREATE INDEX "preventive_materials_site" ON "rental_preventive_materials" ("tenantId","workspaceId","locationId");
CREATE INDEX "preventive_materials_cycle" ON "rental_preventive_materials" ("tenantId","workspaceId","cycleId");
