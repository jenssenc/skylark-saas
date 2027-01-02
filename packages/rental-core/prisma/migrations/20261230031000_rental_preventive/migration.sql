-- 草稿单独追加，已启用修订只由下一次发布或停用替代。周期唯一性独立于配置修订。
CREATE TABLE "rental_preventive_versions" (
  "tenantId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "planId" TEXT NOT NULL,
  "locationId" TEXT NOT NULL,
  "revision" INTEGER NOT NULL,
  "action" VARCHAR(16) NOT NULL,
  "operationId" VARCHAR(128) NOT NULL,
  "createdBy" TEXT NOT NULL,
  "recordedBy" TEXT NOT NULL,
  "recordedAt" TIMESTAMPTZ(3) NOT NULL,
  "body" JSONB NOT NULL,
  "digest" VARCHAR(64) NOT NULL,
  CONSTRAINT "preventive_versions_pk" PRIMARY KEY ("tenantId","workspaceId","planId","revision"),
  CONSTRAINT "preventive_versions_location_fk" FOREIGN KEY ("tenantId","workspaceId","locationId") REFERENCES "rental_fulfillment_locations" ("tenantId","workspaceId","id"),
  CONSTRAINT "preventive_versions_operation_key" UNIQUE ("tenantId","workspaceId","recordedBy","operationId"),
  CONSTRAINT "preventive_versions_valid" CHECK ("revision">0 AND "action" IN ('draft','activate','disable'))
);
CREATE INDEX "preventive_versions_location" ON "rental_preventive_versions" ("tenantId","workspaceId","locationId","planId","revision");
CREATE INDEX "preventive_versions_author" ON "rental_preventive_versions" ("tenantId","workspaceId","createdBy","planId");

CREATE TABLE "rental_preventive_cycles" (
  "tenantId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "cycleId" VARCHAR(64) NOT NULL,
  "planId" TEXT NOT NULL,
  "planRevision" INTEGER NOT NULL,
  "projectId" TEXT NOT NULL,
  "generation" INTEGER NOT NULL,
  "kind" VARCHAR(16) NOT NULL,
  "targetId" TEXT NOT NULL,
  "locationId" TEXT NOT NULL,
  "recordedAt" TIMESTAMPTZ(3) NOT NULL,
  "recordedBy" TEXT NOT NULL,
  "observation" JSONB NOT NULL,
  "digest" VARCHAR(64) NOT NULL,
  CONSTRAINT "preventive_cycles_pk" PRIMARY KEY ("tenantId","workspaceId","cycleId"),
  CONSTRAINT "preventive_cycles_series" UNIQUE ("tenantId","workspaceId","planId","targetId","projectId","generation"),
  CONSTRAINT "preventive_cycles_plan_fk" FOREIGN KEY ("tenantId","workspaceId","planId","planRevision") REFERENCES "rental_preventive_versions" ("tenantId","workspaceId","planId","revision"),
  CONSTRAINT "preventive_cycles_kind" CHECK ("kind" IN ('asset','lot') AND "generation">0)
);
CREATE INDEX "preventive_cycles_plan" ON "rental_preventive_cycles" ("tenantId","workspaceId","planId","planRevision");
CREATE INDEX "preventive_cycles_target" ON "rental_preventive_cycles" ("tenantId","workspaceId","kind","targetId","recordedAt");
CREATE INDEX "preventive_cycles_site" ON "rental_preventive_cycles" ("tenantId","workspaceId","locationId","recordedAt");

-- 只保留周期与原工单的关联、逐项验收及原操作。返工仍在原工单，验收通过对每个周期只记一条。
CREATE TABLE "rental_preventive_actions" (
  "tenantId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "cycleId" VARCHAR(64) NOT NULL,
  "revision" INTEGER NOT NULL,
  "action" VARCHAR(20) NOT NULL,
  "workOrderId" TEXT NOT NULL,
  "controlId" TEXT,
  "operationId" VARCHAR(128) NOT NULL,
  "recordedBy" TEXT NOT NULL,
  "recordedAt" TIMESTAMPTZ(3) NOT NULL,
  "completedCycleId" VARCHAR(64),
  "body" JSONB NOT NULL,
  "digest" VARCHAR(64) NOT NULL,
  CONSTRAINT "preventive_actions_pk" PRIMARY KEY ("tenantId","workspaceId","cycleId","revision"),
  CONSTRAINT "preventive_actions_cycle_fk" FOREIGN KEY ("tenantId","workspaceId","cycleId") REFERENCES "rental_preventive_cycles" ("tenantId","workspaceId","cycleId"),
  CONSTRAINT "preventive_actions_work_fk" FOREIGN KEY ("workOrderId") REFERENCES "rental_work_orders" ("id"),
  CONSTRAINT "preventive_actions_passed" UNIQUE ("tenantId","workspaceId","completedCycleId"),
  CONSTRAINT "preventive_actions_valid" CHECK ("revision">0 AND "action" IN ('arrange','passed','failed','not_performed')
    AND ("action"='passed')=("completedCycleId" IS NOT NULL) AND ("completedCycleId" IS NULL OR "completedCycleId"="cycleId"))
);
CREATE INDEX "preventive_actions_work" ON "rental_preventive_actions" ("workOrderId","tenantId","workspaceId","cycleId");
CREATE INDEX "preventive_actions_operation" ON "rental_preventive_actions" ("tenantId","workspaceId","recordedBy","operationId");
