-- 2026-12-15: khách đổi trạng thái TRƯỚC khi có cột status_changed_at/_by_user_id → điền lại từ
-- nhật ký thao tác (activity_logs action='status_change', details.newStatusId). Chỉ lấy dòng nhật
-- ký MỚI NHẤT của mỗi khách và chỉ khi nó khớp trạng thái hiện tại, nên số "Chốt" các tháng trước
-- hiện đúng thời điểm + người chốt. Chạy lại nhiều lần vô hại (chỉ điền ô còn trống).
WITH last AS (
  SELECT DISTINCT ON (entity_id) entity_id, user_id, created_at, details->>'newStatusId' AS sid
  FROM activity_logs
  WHERE action = 'status_change' AND entity_type = 'contact' AND details ? 'newStatusId'
  ORDER BY entity_id, created_at DESC
)
UPDATE contacts c
SET status_changed_at = l.created_at,
    status_changed_by_user_id = l.user_id
FROM last l
WHERE c.id = l.entity_id
  AND c.status_id = l.sid
  AND c.status_changed_at IS NULL;
