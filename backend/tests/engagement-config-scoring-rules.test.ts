// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * Bộ quy tắc sửa được (2026-11-13): cấu hình Engagement (điểm ngày + ngưỡng nhãn) và kiểm dữ
 * liệu quy tắc cộng/trừ điểm. Cùng bộ quy tắc mặc định du học/XKLĐ (2026-12-15).
 */
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_ENGAGEMENT_CONFIG,
  normalizeEngagementConfig,
  validateEngagementConfig,
} from '../src/modules/engagement/engagement-config.js';
import { computeDailyIntensity, classifyPattern } from '../src/modules/engagement/engagement-service.js';
import { validateRuleEdit, normalizeKeywords, makeKeywordRuleKey } from '../src/modules/scoring/rule-validation.js';
import { DEFAULT_SIGNAL_RULES, DEFAULT_SCORING_CONFIG, LIVE_ACTION_SIGNAL_KEYS } from '../src/modules/scoring/constants.js';

const zeroRow = {
  inboundMsgCount: 0, outboundMsgCount: 0, reactionCount: 0, mediaShareCount: 0, voiceMsgCount: 0,
  callCount: 0, missedCallCount: 0, quoteReplyCount: 0, customerInitiated: false,
};

describe('engagement-config', () => {
  it('normalize: NULL/thiếu khoá → mặc định; khoá đúng kiểu được giữ', () => {
    expect(normalizeEngagementConfig(null)).toEqual(DEFAULT_ENGAGEMENT_CONFIG);
    const c = normalizeEngagementConfig({ weights: { call: 50, reaction: 'x' }, thresholds: { coldAvgBelow: 10 } });
    expect(c.weights.call).toBe(50);
    expect(c.weights.reaction).toBe(DEFAULT_ENGAGEMENT_CONFIG.weights.reaction);
    expect(c.thresholds.coldAvgBelow).toBe(10);
    expect(c.thresholds.hotTrendAtLeast).toBe(DEFAULT_ENGAGEMENT_CONFIG.thresholds.hotTrendAtLeast);
  });

  it('validate: đòi đủ ô, số nguyên trong giới hạn, báo đúng ô sai', () => {
    expect(validateEngagementConfig(DEFAULT_ENGAGEMENT_CONFIG)).toEqual({ ok: true, value: DEFAULT_ENGAGEMENT_CONFIG });
    const bad = structuredClone(DEFAULT_ENGAGEMENT_CONFIG) as any;
    bad.weights.call = 101;
    const r1 = validateEngagementConfig(bad);
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.error).toContain('call');
    const bad2 = structuredClone(DEFAULT_ENGAGEMENT_CONFIG) as any;
    bad2.thresholds.coolingTrendAtMost = 10; // phải là số âm
    expect(validateEngagementConfig(bad2).ok).toBe(false);
    const bad3 = structuredClone(DEFAULT_ENGAGEMENT_CONFIG) as any;
    bad3.weights.inboundMsg = 2.5;
    expect(validateEngagementConfig(bad3).ok).toBe(false);
    expect(validateEngagementConfig({ weights: DEFAULT_ENGAGEMENT_CONFIG.weights }).ok).toBe(false);
  });

  it('computeDailyIntensity theo trọng số cấu hình, chặn 100', () => {
    const row = { ...zeroRow, inboundMsgCount: 2, reactionCount: 1 };
    expect(computeDailyIntensity(row)).toBe(2 * 5 + 30);
    const w = { ...DEFAULT_ENGAGEMENT_CONFIG.weights, inboundMsg: 10, reaction: 0 };
    expect(computeDailyIntensity(row, w)).toBe(20);
    expect(computeDailyIntensity({ ...zeroRow, callCount: 5 })).toBe(100);
  });

  it('classifyPattern theo ngưỡng cấu hình (ngày VN)', () => {
    const now = new Date('2026-11-13T03:00:00.000Z'); // 10h sáng 13/11 VN
    // 20 ngày liền điểm 2 → TB 28 ngày ≈ 1.4 → mặc định "Lạnh" (dưới 3).
    const rows = Array.from({ length: 20 }, (_, i) => ({
      date: new Date(Date.UTC(2026, 10, 13 - i)),
      dailyIntensity: 2,
    }));
    expect(classifyPattern(rows, now).pattern).toBe('cold');
    // Hạ ngưỡng "Lạnh" xuống 1 → không còn Lạnh.
    const th = { ...DEFAULT_ENGAGEMENT_CONFIG.thresholds, coldAvgBelow: 1 };
    expect(classifyPattern(rows, now, th).pattern).not.toBe('cold');
  });

  it('khách mới nhắn dồn dập cả tuần → "Nóng", không bị TB 28 ngày kéo thành "Lạnh"', () => {
    const now = new Date('2026-11-13T03:00:00.000Z');
    // Tuần này mỗi ngày 10 điểm (nhịp chat thật của BMA), trước đó im → TB 28 ngày 2,5 dưới ngưỡng Lạnh.
    const week = Array.from({ length: 7 }, (_, i) => ({ date: new Date(Date.UTC(2026, 10, 13 - i)), dailyIntensity: 10 }));
    const r = classifyPattern(week, now);
    expect((7 * 10) / 28).toBeLessThan(DEFAULT_ENGAGEMENT_CONFIG.thresholds.coldAvgBelow); // TB 28 ngày thật 2,5 (score làm tròn)
    expect(r.pattern).toBe('hot');
  });

  it('khách ở mức "Bền" tăng thêm vẫn giữ "Bền"; khách đang giảm mạnh → "Đang nguội"', () => {
    const now = new Date('2026-11-13T03:00:00.000Z');
    const champ = Array.from({ length: 28 }, (_, i) => ({ date: new Date(Date.UTC(2026, 10, 13 - i)), dailyIntensity: i < 7 ? 100 : 80 }));
    expect(classifyPattern(champ, now).pattern).toBe('champion');
    const dropping = Array.from({ length: 14 }, (_, i) => ({ date: new Date(Date.UTC(2026, 10, 13 - i)), dailyIntensity: i < 7 ? 20 : 60 }));
    expect(classifyPattern(dropping, now).pattern).toBe('cooling');
  });
});

describe('ngưỡng nóng/nguội mặc định theo nhịp chat BMA', () => {
  it('Lạnh <3 · Bền ≥25 · Nóng: xu hướng ≥+20% và TB tuần ≥10 · còn lại giữ như cũ', () => {
    expect(DEFAULT_ENGAGEMENT_CONFIG.thresholds).toEqual({
      noiseMinActiveDays: 3,
      noiseMinTotal: 30,
      coldAvgBelow: 3,
      coolingTrendAtMost: -30,
      championAvgAtLeast: 25,
      hotTrendAtLeast: 20,
      hotWeekAvgAtLeast: 10,
    });
  });
});

describe('rule-validation', () => {
  it('sửa quy tắc tự động: được đổi tên/điểm/giới hạn/bật tắt; KHÔNG đổi từ khoá hay phần', () => {
    expect(validateRuleEdit({ label: 'Khách nhắn', delta: 4, capPerDay: 20, enabled: false }, { ruleType: 'action', isCreate: false }))
      .toEqual({ ok: true, value: { label: 'Khách nhắn', delta: 4, capPerDay: 20, enabled: false } });
    expect(validateRuleEdit({ keywords: ['giá'] }, { ruleType: 'action', isCreate: false }).ok).toBe(false);
    expect(validateRuleEdit({ dimension: 'intent' }, { ruleType: 'action', isCreate: false }).ok).toBe(false);
  });

  it('điểm phải là số nguyên −50..+50 và khác 0; giới hạn để trống = không giới hạn', () => {
    expect(validateRuleEdit({ delta: 0 }, { ruleType: 'keyword', isCreate: false }).ok).toBe(false);
    expect(validateRuleEdit({ delta: 51 }, { ruleType: 'keyword', isCreate: false }).ok).toBe(false);
    expect(validateRuleEdit({ delta: 1.5 }, { ruleType: 'keyword', isCreate: false }).ok).toBe(false);
    expect(validateRuleEdit({ capPerDay: '' }, { ruleType: 'keyword', isCreate: false })).toEqual({ ok: true, value: { capPerDay: null } });
    expect(validateRuleEdit({ capPerDay: -1 }, { ruleType: 'keyword', isCreate: false }).ok).toBe(false);
  });

  it('thêm quy tắc từ khoá: đòi tên, điểm, phần, ít nhất 1 từ khoá ≥ 2 ký tự', () => {
    const ok = validateRuleEdit(
      { label: ' Hỏi ship ', delta: 12, dimension: 'intent', keywords: ['ship', ' Ship ', 'giao hàng'] },
      { ruleType: 'keyword', isCreate: true },
    );
    expect(ok).toEqual({ ok: true, value: { label: 'Hỏi ship', delta: 12, dimension: 'intent', keywords: ['ship', 'giao hàng'] } });
    expect(validateRuleEdit({ label: 'X', delta: 5, dimension: 'intent', keywords: [] }, { ruleType: 'keyword', isCreate: true }).ok).toBe(false);
    expect(validateRuleEdit({ label: 'X', delta: 5, dimension: 'intent', keywords: ['a'] }, { ruleType: 'keyword', isCreate: true }).ok).toBe(false);
    expect(validateRuleEdit({ label: 'X', delta: 5, dimension: 'fit', keywords: ['ab'] }, { ruleType: 'keyword', isCreate: true }).ok).toBe(false);
    expect(validateRuleEdit({ delta: 5, dimension: 'intent', keywords: ['ab'] }, { ruleType: 'keyword', isCreate: true }).ok).toBe(false);
  });

  it('normalizeKeywords bỏ trùng không phân biệt hoa thường, gộp khoảng trắng', () => {
    expect(normalizeKeywords(['Giá  bao nhiêu', 'giá bao nhiêu', ' ', 'stk'])).toEqual(['Giá bao nhiêu', 'stk']);
  });

  it('makeKeywordRuleKey: không dấu, đánh số khi trùng', () => {
    expect(makeKeywordRuleKey('Hỏi giao hàng / ship', new Set())).toBe('kw_hoi_giao_hang_ship');
    expect(makeKeywordRuleKey('Hỏi giá', new Set(['kw_hoi_gia']))).toBe('kw_hoi_gia_2');
    expect(makeKeywordRuleKey('!!!', new Set())).toBe('kw_quy_tac');
    expect(makeKeywordRuleKey('Đăng ký', new Set())).toBe('kw_dang_ky');
  });
});

describe('bộ quy tắc mặc định du học/XKLĐ', () => {
  it('đủ 12 quy tắc từ khoá đã duyệt, điểm đúng bảng', () => {
    const byKey = new Map(DEFAULT_SIGNAL_RULES.map((r) => [r.signalKey, r]));
    const expected: Record<string, number> = {
      kw_chi_phi: 15, kw_dieu_kien: 10, kw_truong_nganh: 8, kw_hoc_tieng: 8, kw_visa_bay: 12,
      kw_viec_luong: 10, kw_hoc_bong_vay: 10, kw_hen_gap: 20, kw_phu_huynh: 12, kw_dang_ky: 25,
      kw_tu_choi: -10, kw_ben_khac: -10,
    };
    for (const [k, delta] of Object.entries(expected)) {
      const rule = byKey.get(k);
      expect(rule, k).toBeDefined();
      expect(rule!.ruleType).toBe('keyword');
      expect(rule!.dimension).toBe('intent');
      expect(rule!.delta).toBe(delta);
      expect(rule!.capPerDay).toBe(Math.abs(delta));
    }
    expect(DEFAULT_SIGNAL_RULES.filter((r) => r.ruleType === 'keyword')).toHaveLength(12);
    expect(byKey.get('kw_dang_ky')!.keywords).toContain('đặt cọc');
    expect(byKey.get('kw_hoc_tieng')!.keywords).toContain('jlpt');
  });

  it('không còn chữ bất động sản trong nhãn và từ khoá', () => {
    const text = JSON.stringify(DEFAULT_SIGNAL_RULES).toLowerCase();
    expect(text).not.toMatch(/sổ đỏ|sổ hồng|bàn giao|mặt tiền|dự án/);
  });

  it('chỉ gồm quy tắc chạy được: từ khoá hoặc hành động có code kích', () => {
    for (const r of DEFAULT_SIGNAL_RULES) {
      expect(['keyword', 'action']).toContain(r.ruleType);
      if (r.ruleType === 'action') expect(LIVE_ACTION_SIGNAL_KEYS).toContain(r.signalKey);
      if (r.ruleType === 'keyword') expect(r.keywords?.length ?? 0).toBeGreaterThan(0);
    }
  });

  it('khoá không trùng; không còn quy tắc bất động sản', () => {
    const keys = DEFAULT_SIGNAL_RULES.map((r) => r.signalKey);
    expect(new Set(keys).size).toBe(keys.length);
    for (const bds of ['deposit', 'sign_contract', 'ask_legal', 'budget_match', 'ask_project_detail']) {
      expect(keys).not.toContain(bds);
    }
  });

  it('mỗi quy tắc mặc định qua được kiểm dữ liệu của trang sửa', () => {
    for (const r of DEFAULT_SIGNAL_RULES) {
      const v = validateRuleEdit(
        { label: r.label, delta: r.delta, capPerDay: r.capPerDay ?? null, ...(r.ruleType === 'keyword' ? { keywords: r.keywords, dimension: r.dimension } : {}) },
        { ruleType: r.ruleType, isCreate: r.ruleType === 'keyword' },
      );
      expect(v.ok, `${r.signalKey}: ${!v.ok ? v.error : ''}`).toBe(true);
    }
  });

  it('trọng số mặc định 50/50/0/0 (tổng 100)', () => {
    const { weightEngagement, weightIntent, weightFit, weightVelocity } = DEFAULT_SCORING_CONFIG;
    expect([weightEngagement, weightIntent, weightFit, weightVelocity]).toEqual([50, 50, 0, 0]);
  });
});
