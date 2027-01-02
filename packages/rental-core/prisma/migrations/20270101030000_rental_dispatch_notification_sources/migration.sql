-- 只关联原异常与原通知，不复制投递账或回填历史同单消息。
CREATE TABLE rental_dispatch_notification_sources (
  "tenantId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "routeId" TEXT NOT NULL,
  "routeRevision" INTEGER NOT NULL,
  "planRevision" INTEGER NOT NULL,
  "incidentRevision" INTEGER NOT NULL,
  stop INTEGER NOT NULL,
  "orderId" TEXT NOT NULL,
  "notificationId" TEXT NOT NULL,
  body JSONB NOT NULL,
  digest VARCHAR(64) NOT NULL,
  CONSTRAINT dispatch_notice_pk PRIMARY KEY ("tenantId","workspaceId","routeId","planRevision","incidentRevision",stop),
  CONSTRAINT dispatch_notice_log_key UNIQUE ("tenantId","workspaceId","notificationId"),
  CONSTRAINT dispatch_notice_route_fk FOREIGN KEY ("tenantId","workspaceId","routeId","routeRevision")
    REFERENCES rental_dispatch_routes ("tenantId","workspaceId","routeId",revision),
  CONSTRAINT dispatch_notice_incident_fk FOREIGN KEY ("tenantId","workspaceId","routeId","incidentRevision")
    REFERENCES rental_dispatch_routes ("tenantId","workspaceId","routeId",revision),
  CONSTRAINT dispatch_notice_stop_fk FOREIGN KEY ("tenantId","workspaceId","routeId","planRevision",stop)
    REFERENCES rental_dispatch_stops ("tenantId","workspaceId","routeId","planRevision",stop),
  CONSTRAINT dispatch_notice_order_fk FOREIGN KEY ("tenantId","workspaceId","orderId")
    REFERENCES rental_orders ("tenantId","workspaceId",id),
  CONSTRAINT dispatch_notice_log_fk FOREIGN KEY ("tenantId","workspaceId","notificationId")
    REFERENCES rental_notification_logs ("tenantId","workspaceId",id),
  CONSTRAINT dispatch_notice_valid CHECK ("planRevision">0 AND "incidentRevision">="planRevision"
    AND "routeRevision">="incidentRevision" AND stop BETWEEN 1 AND 100 AND jsonb_typeof(body)='object')
);
