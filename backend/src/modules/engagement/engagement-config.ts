// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * engagement-config.ts — cấu hình Engagement sửa được ở trang "Chấm điểm khách hàng"
 * (2026-11-13, user chốt 1A). Lưu ở scoring_configs.engagement_config (JSON); NULL hoặc
 * thiếu khoá → giá trị mặc định dưới đây (= hằng số viết cứng trước đây, giữ hành vi cũ).
 *
 *   weights    — điểm cộng cho MỖI lần xảy ra trong một ngày; điểm ngày chặn ở 100.
 *   thresholds — ngưỡng xếp nhãn, xét THEO THỨ TỰ trong classifyPattern():
 *                Chưa đủ dữ liệu → Nóng → Lạnh → Đang nguội → Bền → còn lại Ổn định.
 *
 * File thuần (không DB) để unit test + dùng chung backend/frontend contract.
 */

export interface EngagementWeights {
  /** Khách gọi điện và được nghe (thời lượng > 0). */
  call: number;
  /** Khách thả tim / reaction vào tin của mình. */
  reaction: number;
  /** Khách gửi tin thoại. */
  voiceMsg: number;
  /** Khách trả lời có trích dẫn tin của mình. */
  quoteReply: number;
  /** Khách nhắn trước trong ngày (tính một lần/ngày). */
  customerInitiated: number;
  /** Khách gửi ảnh / video / file / sticker / vị trí… */
  mediaShare: number;
  /** Khách gọi nhỡ. */
  missedCall: number;
  /** Mỗi tin khách gửi. */
  inboundMsg: number;
  /** Mỗi tin mình gửi. */
  outboundMsg: number;
}

export interface EngagementThresholds {
  /** "Chưa đủ dữ liệu" khi số ngày có tương tác DƯỚI mức này… */
  noiseMinActiveDays: number;
  /** …VÀ tổng điểm 28 ngày DƯỚI mức này. */
  noiseMinTotal: number;
  /** "Lạnh" khi điểm trung bình 28 ngày DƯỚI mức này. */
  coldAvgBelow: number;
  /** "Đang nguội" khi xu hướng tuần này so tuần trước ≤ mức này (%, số âm). */
  coolingTrendAtMost: number;
  /** "Bền" khi điểm trung bình 28 ngày ≥ mức này. */
  championAvgAtLeast: number;
  /** "Nóng" khi xu hướng ≥ mức này (%)… */
  hotTrendAtLeast: number;
  /** …VÀ điểm trung bình tuần này ≥ mức này. */
  hotWeekAvgAtLeast: number;
}

export interface EngagementConfig {
  weights: EngagementWeights;
  thresholds: EngagementThresholds;
}

/** Trần điểm tương tác một ngày (cố định — không cho sửa). */
export const DAILY_INTENSITY_CAP = 100;

export const DEFAULT_ENGAGEMENT_CONFIG: EngagementConfig = {
  weights: {
    call: 35,
    reaction: 30,
    voiceMsg: 30,
    quoteReply: 25,
    customerInitiated: 20,
    mediaShare: 15,
    missedCall: 5,
    inboundMsg: 5,
    outboundMsg: 5,
  },
  thresholds: {
    noiseMinActiveDays: 3,
    noiseMinTotal: 30,
    // 2026-12-15: hiệu chỉnh theo nhịp chat thật của BMA (mô phỏng trên 482 khách có tương tác
    // 28 ngày: ngưỡng cũ 15/75/40 ra Nóng 2 · Bền 0 · Lạnh 281; ngưỡng này ra Nóng 38 · Bền 6 · Lạnh 146).
    coldAvgBelow: 3,
    coolingTrendAtMost: -30,
    championAvgAtLeast: 25,
    hotTrendAtLeast: 20,
    hotWeekAvgAtLeast: 10,
  },
};

/** Giới hạn hợp lệ của từng ô (dùng cho kiểm dữ liệu + gợi ý ở giao diện). */
export const ENGAGEMENT_LIMITS: {
  weights: Record<keyof EngagementWeights, [number, number]>;
  thresholds: Record<keyof EngagementThresholds, [number, number]>;
} = {
  weights: {
    call: [0, 100], reaction: [0, 100], voiceMsg: [0, 100], quoteReply: [0, 100],
    customerInitiated: [0, 100], mediaShare: [0, 100], missedCall: [0, 100],
    inboundMsg: [0, 100], outboundMsg: [0, 100],
  },
  thresholds: {
    noiseMinActiveDays: [0, 28],
    noiseMinTotal: [0, 2800],
    coldAvgBelow: [0, 100],
    coolingTrendAtMost: [-100, 0],
    championAvgAtLeast: [0, 100],
    hotTrendAtLeast: [0, 200],
    hotWeekAvgAtLeast: [0, 100],
  },
};

function pickNumber(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/** Ghép giá trị đã lưu với mặc định — khoá thiếu/sai kiểu lấy mặc định. Không ném lỗi. */
export function normalizeEngagementConfig(raw: unknown): EngagementConfig {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const w = (r.weights && typeof r.weights === 'object' ? r.weights : {}) as Record<string, unknown>;
  const t = (r.thresholds && typeof r.thresholds === 'object' ? r.thresholds : {}) as Record<string, unknown>;
  const weights = {} as EngagementWeights;
  for (const k of Object.keys(DEFAULT_ENGAGEMENT_CONFIG.weights) as Array<keyof EngagementWeights>) {
    weights[k] = pickNumber(w[k], DEFAULT_ENGAGEMENT_CONFIG.weights[k]);
  }
  const thresholds = {} as EngagementThresholds;
  for (const k of Object.keys(DEFAULT_ENGAGEMENT_CONFIG.thresholds) as Array<keyof EngagementThresholds>) {
    thresholds[k] = pickNumber(t[k], DEFAULT_ENGAGEMENT_CONFIG.thresholds[k]);
  }
  return { weights, thresholds };
}

/**
 * Kiểm dữ liệu người dùng gửi lên. Đòi ĐỦ mọi ô, mỗi ô là số nguyên trong giới hạn.
 * Trả thông báo lỗi tiếng Việt chỉ rõ ô sai.
 */
export function validateEngagementConfig(input: unknown):
  | { ok: true; value: EngagementConfig }
  | { ok: false; error: string } {
  if (!input || typeof input !== 'object') return { ok: false, error: 'Thiếu cấu hình tương tác' };
  const r = input as Record<string, unknown>;
  const groups: Array<['weights' | 'thresholds', string]> = [['weights', 'Điểm tương tác'], ['thresholds', 'Ngưỡng nhãn']];
  const out = { weights: {}, thresholds: {} } as EngagementConfig;
  for (const [group, label] of groups) {
    const src = r[group];
    if (!src || typeof src !== 'object') return { ok: false, error: `Thiếu nhóm "${label}"` };
    const limits = ENGAGEMENT_LIMITS[group] as Record<string, [number, number]>;
    for (const [key, [min, max]] of Object.entries(limits)) {
      const v = (src as Record<string, unknown>)[key];
      if (typeof v !== 'number' || !Number.isInteger(v)) {
        return { ok: false, error: `${label}: "${key}" phải là số nguyên` };
      }
      if (v < min || v > max) {
        return { ok: false, error: `${label}: "${key}" phải trong khoảng ${min} đến ${max}` };
      }
      (out[group] as unknown as Record<string, number>)[key] = v;
    }
  }
  return { ok: true, value: out };
}
