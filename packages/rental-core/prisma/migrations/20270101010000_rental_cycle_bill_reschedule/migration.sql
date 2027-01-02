-- 单条 DDL 保留原期间唯一键和应付日索引。历史开单修订、原金额、首次出账时间及收据不变。
-- 只有本人确认改期才把首次期间另存在 issued 三列。startAt、endAt 始终索引当前有效期，整期冲回空出原键。
ALTER TABLE "rental_cycle_bills"
  ADD COLUMN "scheduleRevision" INTEGER,
  ADD COLUMN "issuedStartAt" TIMESTAMP(3),
  ADD COLUMN "issuedEndAt" TIMESTAMP(3),
  ADD COLUMN "issuedDueAt" TIMESTAMP(3),
  ALTER COLUMN "startAt" DROP NOT NULL,
  ALTER COLUMN "endAt" DROP NOT NULL,
  ADD CONSTRAINT "cycle_bills_schedule_revision_fk" FOREIGN KEY ("tenantId","workspaceId","agreementId","scheduleRevision")
    REFERENCES "rental_cycle_revisions" ("tenantId","workspaceId","agreementId","revision"),
  ADD CONSTRAINT "cycle_bills_schedule_ck" CHECK (
    ("scheduleRevision" IS NULL AND "issuedStartAt" IS NULL AND "issuedEndAt" IS NULL AND "issuedDueAt" IS NULL
      AND "startAt" IS NOT NULL AND "endAt" IS NOT NULL) OR
    ("scheduleRevision" IS NOT NULL AND "scheduleRevision" > revision
      AND "issuedStartAt" IS NOT NULL AND "issuedEndAt" IS NOT NULL AND "issuedDueAt" IS NOT NULL
      AND "issuedStartAt" < "issuedEndAt" AND (("startAt" IS NOT NULL AND "endAt" IS NOT NULL)
        OR ("startAt" IS NULL AND "endAt" IS NULL AND "dueAt" = "issuedDueAt")))
  );
