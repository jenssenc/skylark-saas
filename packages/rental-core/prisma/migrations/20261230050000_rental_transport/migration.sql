-- 人员与运力为核定排班资料；原订单、服务容量、实际交接、计费和库存仍取各自原件。
CREATE TABLE rental_dispatch_resources (
  "tenantId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  kind VARCHAR(16) NOT NULL,
  id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  "locationId" TEXT NOT NULL,
  body JSONB NOT NULL,
  digest VARCHAR(64) NOT NULL,
  CONSTRAINT dispatch_resources_pk PRIMARY KEY ("tenantId","workspaceId",kind,id,revision),
  CONSTRAINT dispatch_resources_site_fk FOREIGN KEY ("tenantId","workspaceId","locationId")
    REFERENCES rental_fulfillment_locations ("tenantId","workspaceId",id),
  CONSTRAINT dispatch_resources_valid CHECK (kind IN ('driver','capacity') AND revision>0)
);
CREATE INDEX dispatch_resources_site ON rental_dispatch_resources ("tenantId","workspaceId","locationId",kind,id,revision);

-- 仅替换当前版本标记。后续执行指向当时完整排程，不在每次到场重新复制整条路线。
CREATE TABLE rental_dispatch_routes (
  "tenantId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "routeId" TEXT NOT NULL,
  revision INTEGER NOT NULL,
  "planRevision" INTEGER NOT NULL,
  "locationId" TEXT NOT NULL,
  "driverId" TEXT NOT NULL,
  "capacityId" TEXT NOT NULL,
  "createdBy" TEXT NOT NULL,
  "startsAt" TIMESTAMPTZ(3) NOT NULL,
  "endsAt" TIMESTAMPTZ(3) NOT NULL,
  state VARCHAR(20) NOT NULL,
  "isCurrent" BOOLEAN NOT NULL DEFAULT TRUE,
  body JSONB NOT NULL,
  digest VARCHAR(64) NOT NULL,
  CONSTRAINT dispatch_routes_pk PRIMARY KEY ("tenantId","workspaceId","routeId",revision),
  CONSTRAINT dispatch_routes_site_fk FOREIGN KEY ("tenantId","workspaceId","locationId")
    REFERENCES rental_fulfillment_locations ("tenantId","workspaceId",id),
  CONSTRAINT dispatch_routes_plan_fk FOREIGN KEY ("tenantId","workspaceId","routeId","planRevision")
    REFERENCES rental_dispatch_routes ("tenantId","workspaceId","routeId",revision),
  CONSTRAINT dispatch_routes_valid CHECK ("planRevision">0 AND revision>="planRevision" AND "startsAt"<"endsAt"
    AND state IN ('assigned','accepted','en_route','in_review','returning','completed','cancelled','declined','incident'))
);
CREATE UNIQUE INDEX dispatch_routes_current ON rental_dispatch_routes ("tenantId","workspaceId","routeId") WHERE "isCurrent";
CREATE INDEX dispatch_routes_plan ON rental_dispatch_routes ("tenantId","workspaceId","routeId","planRevision");
CREATE INDEX dispatch_routes_site ON rental_dispatch_routes ("tenantId","workspaceId","locationId","routeId");
CREATE INDEX dispatch_routes_driver ON rental_dispatch_routes ("tenantId","driverId","startsAt") WHERE "isCurrent";
CREATE INDEX dispatch_routes_capacity ON rental_dispatch_routes ("tenantId","capacityId","startsAt") WHERE "isCurrent";

-- 分批回收沿原分配号取量。路线变更按原修订追溯，不以目的地、收件人或同名商品猜测订单。
CREATE TABLE rental_dispatch_stops (
  "tenantId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "routeId" TEXT NOT NULL,
  "planRevision" INTEGER NOT NULL,
  stop INTEGER NOT NULL,
  "orderId" TEXT NOT NULL,
  direction VARCHAR(16) NOT NULL,
  CONSTRAINT dispatch_stops_pk PRIMARY KEY ("tenantId","workspaceId","routeId","planRevision",stop),
  CONSTRAINT dispatch_stops_route_fk FOREIGN KEY ("tenantId","workspaceId","routeId","planRevision")
    REFERENCES rental_dispatch_routes ("tenantId","workspaceId","routeId",revision),
  CONSTRAINT dispatch_stops_order_fk FOREIGN KEY ("tenantId","workspaceId","orderId")
    REFERENCES rental_orders ("tenantId","workspaceId",id),
  CONSTRAINT dispatch_stops_valid CHECK (stop>0 AND direction IN ('outbound','collection'))
);
CREATE INDEX dispatch_stops_order ON rental_dispatch_stops ("tenantId","workspaceId","orderId",direction);
