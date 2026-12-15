-- Dashboard / Báo cáo / Engagement (2026-11-13).
--
-- 1) contacts.status_changed_at + status_changed_by_user_id: mốc đổi status_id để đếm
--    "chốt trong kỳ" và "ai chốt". Trước đây Dashboard đếm chốt bằng updated_at (sửa
--    tên một khách đã chốt cũng bị tính là chốt lại) và đọc cột status kiểu cũ.
--    Khách cũ được điền lại từ nhật ký bằng backend/scripts/backfill-status-changed.sql (chạy sau khi tick "Tính là Chốt").
-- 2) scoring_configs.engagement_config: điểm tương tác/ngày + ngưỡng nhãn nóng/nguội,
--    sửa được ở trang "Chấm điểm khách hàng". NULL = dùng mặc định trong code.
--
-- Additive hoàn toàn + IF NOT EXISTS → an toàn chạy trên prod đang có dữ liệu.

ALTER TABLE "contacts" ADD COLUMN IF NOT EXISTS "status_changed_at" TIMESTAMP(3);
ALTER TABLE "contacts" ADD COLUMN IF NOT EXISTS "status_changed_by_user_id" TEXT;
CREATE INDEX IF NOT EXISTS "contacts_org_id_status_changed_at_idx" ON "contacts"("org_id", "status_changed_at");

ALTER TABLE "scoring_configs" ADD COLUMN IF NOT EXISTS "engagement_config" JSONB;
