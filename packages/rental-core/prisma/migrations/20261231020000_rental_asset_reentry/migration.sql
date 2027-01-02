-- 仅已签退的实物可以沿原交接另立档案。原编号和退出历史不变，现行序列号仍受原唯一键保护。
CREATE TABLE "rental_asset_reentries" (
  "tenantId" TEXT NOT NULL, "workspaceId" TEXT NOT NULL, "exitId" TEXT NOT NULL,
  "originalId" TEXT NOT NULL, "successorId" TEXT NOT NULL, "serialNo" TEXT NOT NULL,
  CONSTRAINT "rental_reentry_once" PRIMARY KEY ("tenantId", "workspaceId", "exitId"),
  CONSTRAINT "rental_reentry_from" UNIQUE ("originalId"),
  CONSTRAINT "rental_reentry_to" UNIQUE ("successorId"),
  CONSTRAINT "rental_reentry_identity" CHECK ("originalId" <> "successorId" AND length("serialNo") > 0),
  CONSTRAINT "rental_reentry_exit_fk" FOREIGN KEY ("tenantId", "workspaceId", "exitId")
    REFERENCES "rental_asset_exits" ("tenantId", "workspaceId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_reentry_original_fk" FOREIGN KEY ("originalId") REFERENCES "rental_assets" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "rental_reentry_successor_fk" FOREIGN KEY ("successorId") REFERENCES "rental_assets" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT
);
