// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * cron-heartbeat.ts — sổ nhịp của các tác vụ định kỳ (2026-11-13), cho báo cáo Audit.
 *
 * Trước đây báo cáo Audit in một danh sách cron VIẾT CỨNG luôn "OK" (kể cả 2 cron của bản mở
 * rộng không tồn tại ở bản Community). Giờ mỗi tác vụ được bọc bằng cronRun(key, fn): ghi lần
 * chạy gần nhất, thành công/lỗi, thời lượng — vào bộ nhớ + Redis hash `cron:heartbeat` (để
 * khởi động lại app vẫn còn nhịp của tác vụ chạy mỗi ngày).
 *
 * Trạng thái (cronHealth): ok | late (quá 2 chu kỳ chưa chạy) | failed (lần gần nhất lỗi) |
 * pending (chưa có nhịp nào nhưng app mới chạy chưa tới 2 chu kỳ — không tính là hỏng).
 */
import cron, { type ScheduledTask, type TaskContext, type TaskOptions } from 'node-cron';
import { getRedis } from './redis-client.js';
import { logger } from './utils/logger.js';

export interface CronDef {
  key: string;
  label: string;
  /** Chu kỳ dự kiến (ms) — để biết tác vụ có bị trễ không. */
  everyMs: number;
}

export interface CronBeat {
  lastRunAt: number;
  ok: boolean;
  durationMs: number;
  error?: string;
}

export type CronState = 'ok' | 'late' | 'failed' | 'pending';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Danh sách tác vụ định kỳ đang chạy ở bản Community (khởi động trong app.ts). */
export const CRON_DEFS: CronDef[] = [
  { key: 'zalo-health', label: 'Kiểm tra kết nối nick', everyMs: 5 * MIN },
  { key: 'zalo-health-hourly', label: 'Rà soát nick theo giờ', everyMs: HOUR },
  { key: 'zalo-health-daily', label: 'Rà soát nick hằng ngày', everyMs: DAY },
  { key: 'status-log-checkpoint', label: 'Chốt nhật ký trạng thái nick', everyMs: 5 * MIN },
  { key: 'presence', label: 'Cập nhật bạn bè đang online', everyMs: 5 * MIN },
  { key: 'friend-sync', label: 'Đồng bộ bạn bè', everyMs: HOUR },
  { key: 'group-info-sync', label: 'Đồng bộ thông tin nhóm', everyMs: 6 * HOUR },
  { key: 'contact-profile-sync', label: 'Đồng bộ hồ sơ khách từ Zalo', everyMs: DAY },
  { key: 'appointment-digest', label: 'Tổng hợp lịch hẹn hằng ngày', everyMs: DAY },
  { key: 'appointment-overdue', label: 'Đánh dấu lịch hẹn quá giờ', everyMs: 5 * MIN },
  { key: 'appointment-prompts', label: 'Gửi link đánh dấu lịch hẹn', everyMs: 5 * MIN },
  { key: 'contact-intelligence', label: 'Phân tích khách hằng ngày', everyMs: DAY },
  { key: 'interaction-silent', label: 'Phát hiện khách im lặng 30 ngày', everyMs: DAY },
  { key: 'engagement-daily', label: 'Xếp nhãn tương tác (Engagement)', everyMs: DAY },
  { key: 'scoring-decay', label: 'Giảm điểm khách im lặng', everyMs: HOUR },
  { key: 'scoring-stuck', label: 'Phát hiện khách đình trệ', everyMs: DAY },
  { key: 'scoring-autotag', label: 'Gắn nhãn tự động theo điểm', everyMs: DAY },
  { key: 'media-trash-gc', label: 'Dọn thùng rác media', everyMs: DAY },
  { key: 'lead-distribution', label: 'Chia lead tự động', everyMs: DAY },
];

const REDIS_KEY = 'cron:heartbeat';
const beats = new Map<string, CronBeat>();
const processStartedAt = Date.now();

async function record(key: string, beat: CronBeat): Promise<void> {
  beats.set(key, beat);
  try {
    const r = await getRedis();
    if (r) await r.hset(REDIS_KEY, key, JSON.stringify(beat));
  } catch { /* nhịp chỉ là số đo — không được làm hỏng tác vụ */ }
}

/**
 * Bọc một lần chạy tác vụ: ghi nhịp rồi trả kết quả. Lỗi được ghi lại rồi NÉM TIẾP để
 * caller giữ nguyên cách xử lý lỗi cũ (log, bỏ qua…).
 */
export async function cronRun<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const startedAt = Date.now();
  try {
    const result = await fn();
    await record(key, { lastRunAt: startedAt, ok: true, durationMs: Date.now() - startedAt });
    return result;
  } catch (err) {
    await record(key, {
      lastRunAt: startedAt,
      ok: false,
      durationMs: Date.now() - startedAt,
      error: String((err as Error)?.message ?? err).slice(0, 300),
    });
    throw err;
  }
}

/** Đọc nhịp đã ghi (Redis nếu có, bộ nhớ tiến trình đè lên vì mới hơn). */
export async function readCronBeats(): Promise<Map<string, CronBeat>> {
  const out = new Map<string, CronBeat>();
  try {
    const r = await getRedis();
    if (r) {
      const all = await r.hgetall(REDIS_KEY);
      for (const [k, v] of Object.entries(all)) {
        try { out.set(k, JSON.parse(v) as CronBeat); } catch { /* bỏ dòng hỏng */ }
      }
    }
  } catch (err) {
    logger.warn('[cron-heartbeat] read redis failed: %s', (err as Error).message);
  }
  for (const [k, v] of beats) {
    const prev = out.get(k);
    if (!prev || v.lastRunAt >= prev.lastRunAt) out.set(k, v);
  }
  return out;
}

/** Hàm thuần — tách để unit test. Trễ = quá 2 chu kỳ + 5 phút chưa có lần chạy mới. */
export function cronHealth(
  def: CronDef,
  beat: CronBeat | undefined,
  now: number,
  startedAt: number = processStartedAt,
): { state: CronState; lastRunMinAgo: number | null } {
  const graceMs = 2 * def.everyMs + 5 * MIN;
  if (!beat) {
    return { state: now - startedAt <= graceMs ? 'pending' : 'late', lastRunMinAgo: null };
  }
  const lastRunMinAgo = Math.max(0, Math.round((now - beat.lastRunAt) / MIN));
  if (!beat.ok) return { state: 'failed', lastRunMinAgo };
  if (now - beat.lastRunAt > graceMs) return { state: 'late', lastRunMinAgo };
  return { state: 'ok', lastRunMinAgo };
}

/**
 * Thay cho cron.schedule(expr, fn, opts): cùng tham số, thêm khoá nhịp ở ĐẦU — sửa chỗ gọi chỉ là
 * đổi "cron.schedule(" thành "scheduleTracked('khoá', ", thân tác vụ giữ nguyên.
 */
export function scheduleTracked(
  key: string,
  expression: string,
  fn: (ctx: TaskContext) => unknown,
  options?: TaskOptions,
): ScheduledTask {
  return cron.schedule(expression, (ctx: TaskContext) => cronRun(key, async () => { await fn(ctx); }), options);
}
