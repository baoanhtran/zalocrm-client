-- Điền lại contacts.status_changed_at / status_changed_by_user_id cho khách đổi trạng thái TRƯỚC khi
-- có hai cột này (2026-12-15), lấy từ nhật ký thao tác (activity_logs action='status_change').
--
-- CHẠY SAU KHI đã tick "Tính là Chốt" ở Cài đặt → Trạng thái: luật giống shouldStampStatusChange()
-- (won-status.ts) — đổi giữa HAI trạng thái đều là Chốt (Kí HĐ → Xuất cảnh) không tính là mốc mới,
-- nên khách đã xuất cảnh vẫn giữ tháng ký + người chốt. Không thể là migration vì lúc migrate chưa
-- trạng thái nào được tick.
--
-- Chạy lại nhiều lần vô hại (chỉ điền ô còn trống). Cách chạy trên VPS:
--   docker exec -i zalo-crm-db psql -U crmuser -d zalocrm < backend/scripts/backfill-status-changed.sql
WITH won AS (
  SELECT id FROM statuses WHERE is_won
),
ch AS (
  SELECT a.entity_id AS cid, a.user_id AS uid, a.created_at AS at,
         a.details->>'newStatusId' AS sid,
         lag(a.details->>'newStatusId') OVER (PARTITION BY a.entity_id ORDER BY a.created_at) AS prev_sid
  FROM activity_logs a
  WHERE a.action = 'status_change' AND a.entity_type = 'contact'
    AND a.details->>'newStatusId' IS NOT NULL
),
stamps AS (
  SELECT ch.* FROM ch
  WHERE NOT (coalesce(ch.sid IN (SELECT id FROM won), false)
             AND coalesce(ch.prev_sid IN (SELECT id FROM won), false))
),
last AS (
  SELECT DISTINCT ON (cid) cid, uid, at, sid FROM stamps ORDER BY cid, at DESC
)
UPDATE contacts c
SET status_changed_at = l.at,
    status_changed_by_user_id = l.uid
FROM last l
WHERE c.id = l.cid
  AND c.status_changed_at IS NULL
  AND (c.status_id = l.sid
       OR (c.status_id IN (SELECT id FROM won) AND l.sid IN (SELECT id FROM won)));
