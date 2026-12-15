-- 2026-11-27: hội thoại tạo bằng "Bắt đầu chat" (từ Bạn bè / Tìm Zalo / nhóm) trước đây lưu
-- is_replied = false dù chưa có tin nào → Dashboard đếm "Chưa rep" và hiện "20784 ngày trước"
-- ở đầu "Cần rep gấp". Hội thoại chưa có tin thì không có gì để rep → đặt lại true.
-- Có tin thật đến, message-handler tự đặt lại cờ theo chiều tin.
UPDATE "conversations" c
SET "is_replied" = true
WHERE c."is_replied" = false
  AND c."last_message_at" IS NULL
  AND NOT EXISTS (SELECT 1 FROM "messages" m WHERE m."conversation_id" = c."id");
