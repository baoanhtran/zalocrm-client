// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * scoring/constants.ts — Default seed data cho Phase 6 Lead Scoring Engine.
 *
 * Match với CEO review design 2026-05-15:
 *   Weights:   E 50% · I 50% · F 0% · V 0% (nhà thuốc 2026-11-13)
 *   Decay:     -1/-3/-5/-8 per ngày (3-7/7-14/14-30/30-60)
 *   Stages:    8 stages BĐS pipeline (Mới → Tiếp cận → ... → Chốt)
 *   Bottleneck: Stage 1-2-3 (Mới/Tiếp cận/Hẹn gặp)
 *
 * Tất cả tunable từ Settings UI sau khi seed. Đây chỉ là defaults.
 */

import type {
  SignalRuleSeed,
  StageTransitionSeed,
  StuckThresholdSeed,
  NbaTemplateSeed,
} from './types.js';

// ═══════════════════════════════════════════════════════════════════════════
// SIGNAL RULES — 30+ rules tăng/hạ điểm theo dimension
// ═══════════════════════════════════════════════════════════════════════════

// 2026-11-13 — BỘ QUY TẮC NHÀ THUỐC (user duyệt), thay bộ bất động sản cũ. Chỉ gồm quy tắc có
// cơ chế phát hiện CHẠY ĐƯỢC: kiểu 'action' do code kích (LIVE_ACTION_SIGNAL_KEYS) + kiểu
// 'keyword' (khớp "có chứa cụm từ", không phân biệt hoa thường; có dấu ≠ không dấu nên kèm cả
// hai dạng). capPerDay tính bằng ĐIỂM trong 24 giờ (score-engine.filterByDayCaps).
// Bộ cũ có cả quy tắc 'profile' / 'velocity' / hành động không ai kích (đặt cọc, ký HĐ…) — đã bỏ.
export const DEFAULT_SIGNAL_RULES: SignalRuleSeed[] = [
  // ── Tự động — Tương tác ─────────────────────────────────────────────────
  { signalKey: 'inbound_message', dimension: 'engagement', ruleType: 'action', delta: 3, capPerDay: 15, label: 'Khách gửi tin nhắn' },
  { signalKey: 'fast_response', dimension: 'engagement', ruleType: 'action', delta: 5, capPerDay: 5, label: 'Khách trả lời nhanh (dưới 5 phút)' },
  { signalKey: 'long_message', dimension: 'engagement', ruleType: 'action', delta: 2, capPerDay: 10, label: 'Khách gửi tin dài (trên 50 ký tự)' },
  { signalKey: 'voice_or_call', dimension: 'engagement', ruleType: 'action', delta: 8, label: 'Khách gửi tin thoại / gọi điện' },
  { signalKey: 'kh_initiates_after_silent', dimension: 'engagement', ruleType: 'action', delta: 15, label: 'Khách chủ động nhắn lại sau 7 ngày im lặng' },
  { signalKey: 'short_reply', dimension: 'engagement', ruleType: 'action', delta: -2, capPerDay: 6, label: 'Khách trả lời cụt (1–3 ký tự)' },
  { signalKey: 'slow_response_self', dimension: 'engagement', ruleType: 'action', delta: -5, label: 'Nhà thuốc trả lời chậm (quá 24 giờ)' },

  // ── Tự động — Ý định mua ────────────────────────────────────────────────
  { signalKey: 'appointment_book', dimension: 'intent', ruleType: 'action', delta: 20, label: 'Khách đặt lịch hẹn' },
  { signalKey: 'appointment_complete', dimension: 'intent', ruleType: 'action', delta: 30, label: 'Lịch hẹn hoàn thành' },

  // ── Từ khoá — Ý định mua (cộng) ─────────────────────────────────────────
  {
    signalKey: 'kw_hoi_gia', dimension: 'intent', ruleType: 'keyword', delta: 15, capPerDay: 15, label: 'Hỏi giá',
    keywords: ['giá bao nhiêu', 'bao nhiêu tiền', 'bao tiền', 'giá sao', 'giá thế nào', 'báo giá', 'gia bao nhieu', 'bao nhieu tien'],
  },
  {
    signalKey: 'kw_con_hang', dimension: 'intent', ruleType: 'keyword', delta: 10, capPerDay: 10, label: 'Hỏi còn hàng / có bán',
    keywords: ['còn hàng', 'còn không', 'có bán', 'có sẵn', 'có loại', 'có thuốc', 'con hang', 'co ban'],
  },
  {
    signalKey: 'kw_cach_dung', dimension: 'intent', ruleType: 'keyword', delta: 8, capPerDay: 8, label: 'Hỏi cách dùng / liều dùng',
    keywords: ['cách dùng', 'cách uống', 'uống thế nào', 'uống như nào', 'liều', 'ngày uống mấy', 'trước hay sau ăn', 'tác dụng phụ', 'có dùng được', 'cach dung'],
  },
  {
    signalKey: 'kw_tu_van', dimension: 'intent', ruleType: 'keyword', delta: 8, capPerDay: 8, label: 'Hỏi tư vấn / kể triệu chứng',
    keywords: ['tư vấn', 'nên uống gì', 'uống thuốc gì', 'dùng thuốc gì', 'bị ho', 'bị sốt', 'bị đau', 'bị ngứa', 'mất ngủ', 'tu van'],
  },
  {
    signalKey: 'kw_don_thuoc', dimension: 'intent', ruleType: 'keyword', delta: 15, capPerDay: 15, label: 'Gửi / hỏi theo đơn thuốc',
    keywords: ['đơn thuốc', 'toa thuốc', 'kê đơn', 'theo đơn', 'đơn bác sĩ', 'don thuoc'],
  },
  {
    signalKey: 'kw_khuyen_mai', dimension: 'intent', ruleType: 'keyword', delta: 8, capPerDay: 8, label: 'Hỏi khuyến mãi',
    keywords: ['khuyến mãi', 'giảm giá', 'ưu đãi', 'chiết khấu', 'tặng kèm', 'combo', 'voucher', 'khuyen mai'],
  },
  {
    signalKey: 'kw_giao_hang', dimension: 'intent', ruleType: 'keyword', delta: 12, capPerDay: 12, label: 'Hỏi giao hàng',
    keywords: ['ship', 'giao hàng', 'giao tận', 'gửi về', 'phí ship', 'bao lâu thì nhận', 'freeship', 'giao hang'],
  },
  {
    signalKey: 'kw_thanh_toan', dimension: 'intent', ruleType: 'keyword', delta: 18, capPerDay: 18, label: 'Hỏi thanh toán',
    keywords: ['chuyển khoản', 'số tài khoản', 'stk', 'thanh toán', 'ship cod', 'trả tiền', 'quẹt thẻ', 'chuyen khoan'],
  },
  {
    signalKey: 'kw_dat_mua', dimension: 'intent', ruleType: 'keyword', delta: 25, capPerDay: 25, label: 'Muốn mua / chốt đơn',
    keywords: ['đặt hàng', 'lên đơn', 'chốt đơn', 'lấy cho', 'muốn mua', 'mua cho', 'mua thuốc', 'order', 'dat hang'],
  },
  {
    signalKey: 'kw_dia_chi', dimension: 'intent', ruleType: 'keyword', delta: 6, capPerDay: 6, label: 'Hỏi địa chỉ / giờ mở cửa',
    keywords: ['địa chỉ', 'ở đâu', 'mấy giờ mở', 'mở cửa', 'đóng cửa', 'chỉ đường', 'dia chi'],
  },

  // ── Từ khoá — Ý định mua (trừ) ──────────────────────────────────────────
  {
    signalKey: 'kw_che_gia', dimension: 'intent', ruleType: 'keyword', delta: -8, capPerDay: 8, label: 'Chê đắt / so giá nơi khác',
    keywords: ['đắt quá', 'đắt thế', 'sao đắt', 'chỗ khác rẻ', 'nơi khác rẻ', 'bên kia rẻ', 'dat qua'],
  },
  {
    signalKey: 'kw_tu_choi', dimension: 'intent', ruleType: 'keyword', delta: -10, capPerDay: 10, label: 'Từ chối / để sau',
    keywords: ['không cần', 'không mua', 'không lấy', 'để sau', 'thôi ạ', 'thôi em', 'khong can'],
  },
];

/**
 * Quy tắc kiểu 'action' CÓ code kích (signal-detector.detectEngagementSignals + scoring-hooks
 * onAppointmentCreate/onAppointmentComplete). Quy tắc 'action' khác không bao giờ được kích →
 * trang Chấm điểm ẩn đi; chỉ quy tắc 'keyword' được thêm/xoá tự do.
 */
export const LIVE_ACTION_SIGNAL_KEYS: readonly string[] = [
  'inbound_message', 'fast_response', 'long_message', 'voice_or_call', 'kh_initiates_after_silent',
  'short_reply', 'slow_response_self', 'appointment_book', 'appointment_complete',
];

// ═══════════════════════════════════════════════════════════════════════════
// STAGE TRANSITION RULES — auto-promote logic giữa 8 stages
// ═══════════════════════════════════════════════════════════════════════════

export const DEFAULT_STAGE_TRANSITIONS: StageTransitionSeed[] = [
  {
    fromStage: 'Mới',
    toStage: 'Tiếp cận',
    criteria: { minEngagement: 20, minInboundCount: 2 },
    requiresManualConfirm: false,
  },
  {
    fromStage: 'Tiếp cận',
    toStage: 'Hẹn gặp',
    criteria: {
      minEngagement: 40,
      minIntent: 30,
      requiresAction: ['appointment_book'],
    },
    requiresManualConfirm: false,
  },
  {
    fromStage: 'Hẹn gặp',
    toStage: 'Nóng',
    criteria: { requiresAction: ['appointment_complete'] },
    requiresManualConfirm: false,
  },
  {
    fromStage: 'Nóng',
    toStage: 'Tiềm năng',
    criteria: {
      minIntent: 70,
      minDaysInStage: 5,
      // Đàm phán giá detect qua signal "ask_promo" hoặc "ask_payment" trong 7 ngày
    },
    requiresManualConfirm: true, // sale verify
  },
  {
    fromStage: 'Tiềm năng',
    toStage: 'Chốt',
    criteria: {
      requiresAction: ['deposit', 'sign_contract'],
    },
    requiresManualConfirm: false,
  },
];

// ═══════════════════════════════════════════════════════════════════════════
// STUCK THRESHOLDS — phát hiện đình trệ per-stage
// ═══════════════════════════════════════════════════════════════════════════

export const DEFAULT_STUCK_THRESHOLDS: StuckThresholdSeed[] = [
  {
    stage: 'Mới',
    thresholdDays: 7,
    extraDecayPerDay: 2,
    nbaTemplateKey: 'stuck_stage_new_greeting',
    alertLabel: 'Chưa được tiếp cận — cần liên hệ ngay',
  },
  {
    stage: 'Tiếp cận',
    thresholdDays: 14,
    extraDecayPerDay: 1,
    nbaTemplateKey: 'stuck_stage_approach_tour',
    alertLabel: 'KH chat ít — gửi video tour + brochure',
  },
  {
    stage: 'Hẹn gặp',
    thresholdDays: 30,
    extraDecayPerDay: 2,
    nbaTemplateKey: 'stuck_stage_meeting_videocall',
    alertLabel: 'Chưa đi xem — đề xuất gọi video / tour 360°',
  },
  {
    stage: 'Nóng',
    thresholdDays: 21,
    extraDecayPerDay: 2,
    nbaTemplateKey: 'stuck_stage_hot_promo',
    alertLabel: 'Chưa quyết — push ưu đãi tháng này',
  },
  {
    stage: 'Tiềm năng',
    thresholdDays: 14,
    extraDecayPerDay: 3,
    nbaTemplateKey: 'stuck_stage_potential_call',
    alertLabel: 'KH do dự — gọi điện trực tiếp',
  },
];

// ═══════════════════════════════════════════════════════════════════════════
// NBA TEMPLATES — Next Best Action messages
// ═══════════════════════════════════════════════════════════════════════════

export const DEFAULT_NBA_TEMPLATES: NbaTemplateSeed[] = [
  {
    key: 'stuck_stage_new_greeting',
    label: 'Lời chào + dự án highlight (KH stuck stage Mới)',
    contentTemplate:
      'Chào anh/chị {{customerName}}! Em là sale của dự án {{projectName}}. ' +
      'Tháng này dự án có ưu đãi đặc biệt: {{promoMonth}}. ' +
      'Anh/chị có muốn em gửi thông tin chi tiết không ạ?',
    category: 'stuck',
  },
  {
    key: 'stuck_stage_approach_tour',
    label: 'Video tour + brochure (KH stuck stage Tiếp cận)',
    contentTemplate:
      'Anh/chị {{customerName}}, em gửi video giới thiệu nhanh dự án {{projectName}} ' +
      '({{viewingLink}}) và bảng giá chi tiết. Nếu thuận tiện, em sắp xếp ' +
      'gọi video tour trực tiếp giúp anh/chị xem rõ hơn ạ.',
    category: 'stuck',
  },
  {
    key: 'stuck_stage_meeting_videocall',
    label: 'Đề xuất video call thay xem trực tiếp (stuck stage Hẹn gặp)',
    contentTemplate:
      'Anh/chị {{customerName}}, em hiểu việc đi xem trực tiếp có thể bất tiện. ' +
      'Em đề xuất gọi video call 15 phút để em tour thực tế qua camera ' +
      'và giải đáp mọi câu hỏi. Anh/chị thuận tiện khung giờ nào ạ?',
    category: 'stuck',
  },
  {
    key: 'stuck_stage_hot_promo',
    label: 'Push ưu đãi (stuck stage Nóng)',
    contentTemplate:
      'Anh/chị {{customerName}}, ưu đãi tháng này còn áp dụng tới {{promoMonth}}: ' +
      'giảm 5% + tặng nội thất 200tr nếu ký trước ngày 20. Anh/chị xem giúp em ' +
      'có thể quyết được không ạ?',
    category: 'hot_close',
  },
  {
    key: 'stuck_stage_potential_call',
    label: 'Gọi điện trực tiếp (stuck stage Tiềm năng)',
    contentTemplate:
      'Anh/chị {{customerName}}, em sẽ gọi anh/chị lúc {{callTime}} để bàn ' +
      'chi tiết thủ tục và phương án thanh toán. Nếu bận giờ đó, anh/chị ' +
      'báo em khung khác ạ.',
    category: 'hot_close',
  },
  {
    key: 'cold_reengage_30d',
    label: 'Re-engage KH lâu không tương tác',
    contentTemplate:
      'Anh/chị {{customerName}}, lâu rồi mình chưa trao đổi! Em gửi update ' +
      'tiến độ dự án {{projectName}}: {{progressUpdate}}. ' +
      'Anh/chị còn quan tâm thì em hỗ trợ tiếp ạ.',
    category: 'cold_reengage',
  },
  {
    key: 'hot_close_push',
    label: 'Push chốt KH ready (score ≥ 80)',
    contentTemplate:
      'Anh/chị {{customerName}}, em thấy mình đã tìm hiểu kỹ rồi. ' +
      'Em xin phép chốt giúp anh/chị căn {{unitInfo}} ' +
      'với giá {{priceInfo}} + ưu đãi {{promoMonth}}. ' +
      'Anh/chị xác nhận giúp em để em làm thủ tục đặt cọc ạ.',
    category: 'hot_close',
  },
];

// ═══════════════════════════════════════════════════════════════════════════
// DEFAULT CONFIG VALUES (sync với schema defaults)
// ═══════════════════════════════════════════════════════════════════════════

export const DEFAULT_SCORING_CONFIG = {
  // 2026-11-13 nhà thuốc: Phù hợp / Đà tăng nhiệt chưa có quy tắc tự động nào chạy được → 0,
  // nếu không điểm khách cao nhất chỉ đạt 65/100 và nhóm "ưu tiên cao" không bao giờ có ai.
  weightEngagement: 50,
  weightIntent: 50,
  weightFit: 0,
  weightVelocity: 0,
  decayDay3to7: -1,
  decayDay7to14: -3,
  decayDay14to30: -5,
  decayDay30to60: -8,
  autoPromote: true,
  stuckDetectionEnabled: true,
  explainabilityEnabled: true,
};
