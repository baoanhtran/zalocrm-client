-- 2026-12-15: ô "Tính là Chốt" trên trạng thái khách. Dashboard/Báo cáo/Chia lead đếm chốt theo cờ này.
ALTER TABLE "statuses" ADD COLUMN "is_won" BOOLEAN NOT NULL DEFAULT false;
