// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * vn-time.ts — Mốc "hôm nay" / "đầu tháng" theo giờ VN (UTC+7), trả về Date UTC để
 * so trực tiếp với cột timestamp trong DB.
 *
 * BUG 2026-08-11 (org BMA) — vì sao phải có file này:
 *   Helper cũ (nhân bản trong dashboard-routes + dashboard-action-hub-routes) dựng mốc
 *   bằng `new Date(y, m, d)`. Constructor này diễn giải tham số theo TZ ĐỊA PHƯƠNG của
 *   tiến trình. Container app chạy TZ=Asia/Ho_Chi_Minh nên nó đã trả 00:00 giờ VN —
 *   rồi code TRỪ TIẾP 7h nữa. Kết quả: "hôm nay" bắt đầu lúc 17:00 chiều hôm trước.
 *   Chỉ đúng khi TZ tiến trình là UTC.
 *
 * Cách làm đúng: chỉ dùng getUTC* + Date.UTC → kết quả độc lập hoàn toàn với TZ máy
 * chủ. VN không có DST nên offset +7 là hằng số, không cần thư viện timezone.
 */

/** Lệch giờ VN so với UTC. Cố định — VN không đổi giờ theo mùa. */
const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

/**
 * Cửa sổ [today, tomorrow) của NGÀY VN chứa `now`, biểu diễn bằng mốc UTC.
 * Dùng cho các KPI "hôm nay": tin đã gửi, KH phản hồi, bạn mới, lead mới, hẹn hôm nay.
 */
export function vnDayRange(now: Date = new Date()): { today: Date; tomorrow: Date } {
  const vnNow = new Date(now.getTime() + VN_OFFSET_MS);
  const vnMidnightAsUtc = Date.UTC(vnNow.getUTCFullYear(), vnNow.getUTCMonth(), vnNow.getUTCDate());
  const today = new Date(vnMidnightAsUtc - VN_OFFSET_MS);
  const tomorrow = new Date(today.getTime() + 24 * 60 * 60 * 1000);
  return { today, tomorrow };
}

/** Mốc 00:00 VN ngày 1 của THÁNG VN chứa `now`. Dùng cho KPI "chốt tháng". */
export function vnMonthStart(now: Date = new Date()): Date {
  const vnNow = new Date(now.getTime() + VN_OFFSET_MS);
  const vnMonthStartAsUtc = Date.UTC(vnNow.getUTCFullYear(), vnNow.getUTCMonth(), 1);
  return new Date(vnMonthStartAsUtc - VN_OFFSET_MS);
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** 'YYYY-MM-DD' của NGÀY VN chứa `d` (không phụ thuộc TZ tiến trình). */
export function vnDayKey(d: Date): string {
  return new Date(d.getTime() + VN_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Ngày VN chứa `d`, biểu diễn bằng Date 00:00 UTC cùng Y-M-D — đúng dạng Prisma ghi vào cột
 * `@db.Date` (vd contact_engagement_daily.date). KHÁC vnDayRange().today (00:00 VN = 17:00 UTC
 * hôm trước): cột DATE không có giờ nên phải mang Y-M-D của ngày VN.
 */
export function vnDateOnly(d: Date): Date {
  const vn = new Date(d.getTime() + VN_OFFSET_MS);
  return new Date(Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth(), vn.getUTCDate()));
}

/** Mốc 00:00 giờ VN của ngày 'YYYY-MM-DD', dạng Date UTC. Chuỗi sai dạng → null. */
export function vnDayStart(ymd: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - VN_OFFSET_MS;
  return Number.isFinite(ms) ? new Date(ms) : null;
}

/**
 * Kỳ báo cáo [start, end) bao trọn các ngày VN từ `from` tới HẾT ngày `to` (cả hai dạng
 * 'YYYY-MM-DD'). Thiếu/sai → `defaultDays` ngày gần nhất tính cả hôm nay. Đảo ngược thì đổi chỗ.
 */
export function vnPeriod(
  from: string | undefined,
  to: string | undefined,
  defaultDays = 30,
  now: Date = new Date(),
): { from: string; to: string; start: Date; end: Date; days: number } {
  const { today } = vnDayRange(now);
  let start = (from && vnDayStart(from)) || new Date(today.getTime() - (defaultDays - 1) * DAY_MS);
  let lastDay = (to && vnDayStart(to)) || today;
  if (start.getTime() > lastDay.getTime()) [start, lastDay] = [lastDay, start];
  const end = new Date(lastDay.getTime() + DAY_MS);
  return {
    from: vnDayKey(start),
    to: vnDayKey(lastDay),
    start,
    end,
    days: Math.round((end.getTime() - start.getTime()) / DAY_MS),
  };
}

/** Danh sách 'YYYY-MM-DD' (VN) của `n` ngày gần nhất, cũ → mới, ngày cuối là hôm nay. */
export function vnLastDays(n: number, now: Date = new Date()): string[] {
  const { today } = vnDayRange(now);
  const out: string[] = [];
  for (let i = n - 1; i >= 0; i--) out.push(vnDayKey(new Date(today.getTime() - i * DAY_MS)));
  return out;
}
