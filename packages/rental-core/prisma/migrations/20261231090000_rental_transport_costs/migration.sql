-- 已执行运输的实际成本只追加修订，不代表外部付款或客户收费。
CREATE TABLE rental_dispatch_costs (
  "tenantId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  status VARCHAR(20) NOT NULL,
  "locationId" TEXT NOT NULL,
  body JSONB NOT NULL,
  digest VARCHAR(64) NOT NULL,
  CONSTRAINT dispatch_costs_pk PRIMARY KEY ("tenantId","workspaceId",id),
  CONSTRAINT dispatch_costs_site_fk FOREIGN KEY ("tenantId","workspaceId","locationId")
    REFERENCES rental_fulfillment_locations ("tenantId","workspaceId",id),
  CONSTRAINT dispatch_costs_valid CHECK (revision>0 AND status IN ('draft','pending_review','confirmed','reversed'))
);
CREATE INDEX dispatch_costs_site ON rental_dispatch_costs ("tenantId","workspaceId","locationId",id);

CREATE TABLE rental_dispatch_cost_events (
  "tenantId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  "recordedAt" TIMESTAMPTZ(3) NOT NULL,
  body JSONB NOT NULL,
  digest VARCHAR(64) NOT NULL,
  CONSTRAINT dispatch_cost_events_pk PRIMARY KEY ("tenantId","workspaceId",id,revision),
  CONSTRAINT dispatch_cost_events_record_fk FOREIGN KEY ("tenantId","workspaceId",id)
    REFERENCES rental_dispatch_costs ("tenantId","workspaceId",id),
  CONSTRAINT dispatch_cost_events_revision CHECK (revision>0)
);
CREATE INDEX dispatch_cost_events_time ON rental_dispatch_cost_events ("tenantId","workspaceId","recordedAt",id);

-- 保留各版出现过的受益对象，撤销或重分摊后仍能发现已关期的原份额。
CREATE TABLE rental_dispatch_cost_targets (
  "tenantId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "costId" TEXT NOT NULL,
  kind VARCHAR(8) NOT NULL,
  "targetId" TEXT NOT NULL,
  CONSTRAINT dispatch_cost_targets_pk PRIMARY KEY ("tenantId","workspaceId","costId",kind,"targetId"),
  CONSTRAINT dispatch_cost_targets_record_fk FOREIGN KEY ("tenantId","workspaceId","costId")
    REFERENCES rental_dispatch_costs ("tenantId","workspaceId",id),
  CONSTRAINT dispatch_cost_targets_kind CHECK (kind IN ('asset','lot'))
);
CREATE INDEX dispatch_cost_targets_lookup ON rental_dispatch_cost_targets ("tenantId","workspaceId",kind,"targetId","costId");

-- 原结算凭证行跨工单和运输只能由一个原成本消费。更正、撤销均不回收历史来源键。
CREATE TABLE rental_actual_cost_sources (
  "tenantId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "sourceHash" CHAR(64) NOT NULL,
  "ownerKind" VARCHAR(16) NOT NULL,
  "ownerId" TEXT NOT NULL,
  CONSTRAINT actual_cost_sources_pk PRIMARY KEY ("tenantId","workspaceId","sourceHash"),
  CONSTRAINT actual_cost_sources_kind CHECK ("ownerKind" IN ('work_order','transport'))
);
-- 旧工单来源键保持原账，由统一申领入口与新登记表共同核验，不搬写或释放历史来源。
CREATE INDEX actual_cost_sources_owner ON rental_actual_cost_sources ("tenantId","workspaceId","ownerKind","ownerId");
