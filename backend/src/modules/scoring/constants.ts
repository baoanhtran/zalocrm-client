// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * scoring/constants.ts — Default seed data cho Phase 6 Lead Scoring Engine.
 *
 * Match với CEO review design 2026-05-15:
 *   Weights:   E 50% · I 50% · F 0% · V 0% (2026-11-13)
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

// 2026-12-15 — BỘ QUY TẮC DU HỌC / XKLĐ (user duyệt), thay bộ bất động sản cũ. Chỉ gồm quy tắc có
// cơ chế phát hiện CHẠY ĐƯỢC: kiểu 'action' do code kích (LIVE_ACTION_SIGNAL_KEYS) + kiểu
// 'keyword' (khớp "có chứa cụm từ", không phân biệt hoa thường; có dấu ≠ không dấu nên kèm cả
// hai dạng). capPerDay tính bằng ĐIỂM trong 24 giờ (score-engine.filterByDayCaps).
// Bộ cũ có cả quy tắc 'profile' / 'velocity' / hành động không ai kích — đã bỏ.
const kw = (signalKey: string, label: string, delta: number, keywords: string[]): SignalRuleSeed => ({
  signalKey, dimension: 'intent', ruleType: 'keyword', delta, capPerDay: Math.abs(delta), label, keywords,
});

export const DEFAULT_SIGNAL_RULES: SignalRuleSeed[] = [
  // ── Tự động — Tương tác ─────────────────────────────────────────────────
  { signalKey: 'inbound_message', dimension: 'engagement', ruleType: 'action', delta: 3, capPerDay: 15, label: 'Khách gửi tin nhắn' },
  { signalKey: 'fast_response', dimension: 'engagement', ruleType: 'action', delta: 5, capPerDay: 5, label: 'Khách trả lời nhanh (dưới 5 phút)' },
  { signalKey: 'long_message', dimension: 'engagement', ruleType: 'action', delta: 2, capPerDay: 10, label: 'Khách gửi tin dài (trên 50 ký tự)' },
  { signalKey: 'voice_or_call', dimension: 'engagement', ruleType: 'action', delta: 8, label: 'Khách gửi tin thoại / gọi điện' },
  { signalKey: 'kh_initiates_after_silent', dimension: 'engagement', ruleType: 'action', delta: 15, label: 'Khách chủ động nhắn lại sau 7 ngày im lặng' },
  { signalKey: 'short_reply', dimension: 'engagement', ruleType: 'action', delta: -2, capPerDay: 6, label: 'Khách trả lời cụt (1–3 ký tự)' },
  { signalKey: 'slow_response_self', dimension: 'engagement', ruleType: 'action', delta: -5, label: 'Tư vấn viên trả lời chậm (quá 24 giờ)' },

  // ── Tự động — Ý định ────────────────────────────────────────────────────
  { signalKey: 'appointment_book', dimension: 'intent', ruleType: 'action', delta: 20, label: 'Khách đặt lịch hẹn' },
  { signalKey: 'appointment_complete', dimension: 'intent', ruleType: 'action', delta: 30, label: 'Lịch hẹn hoàn thành' },

  // ── Từ khoá — Ý định (cộng) ─────────────────────────────────────────────
  kw('kw_chi_phi', 'Hỏi chi phí / học phí', 15,
    ['chi phí', 'học phí', 'hết bao nhiêu', 'bao nhiêu tiền', 'tổng chi phí', 'phí bao nhiêu', 'chi phi', 'hoc phi', 'bao nhieu tien']),
  kw('kw_dieu_kien', 'Hỏi điều kiện / hồ sơ', 10,
    ['điều kiện', 'cần những gì', 'hồ sơ', 'giấy tờ', 'có đi được không', 'dieu kien', 'ho so']),
  kw('kw_truong_nganh', 'Hỏi trường / ngành / chương trình', 8,
    ['trường nào', 'ngành nào', 'ngành gì', 'chương trình', 'truong nao', 'nganh nao']),
  kw('kw_hoc_tieng', 'Hỏi học tiếng / chứng chỉ', 8,
    ['học tiếng', 'tiếng nhật', 'tiếng hàn', 'tiếng đức', 'jlpt', 'topik', 'ielts', 'chứng chỉ', 'hoc tieng']),
  kw('kw_visa_bay', 'Hỏi visa / ngày bay', 12,
    ['visa', 'bao giờ bay', 'khi nào bay', 'bao lâu thì đi', 'xuất cảnh', 'kỳ nhập học', 'bao gio bay', 'xuat canh']),
  kw('kw_viec_luong', 'Hỏi việc làm / lương / đơn hàng', 10,
    ['lương', 'làm thêm', 'việc làm', 'đơn hàng', 'thu nhập', 'tăng ca', 'luong', 'don hang', 'lam them']),
  kw('kw_hoc_bong_vay', 'Hỏi học bổng / vay vốn / trả góp', 10,
    ['học bổng', 'vay vốn', 'trả góp', 'hỗ trợ tài chính', 'hoc bong', 'vay von']),
  kw('kw_hen_gap', 'Hẹn gặp / đến văn phòng', 20,
    ['hẹn gặp', 'qua văn phòng', 'đến văn phòng', 'lên văn phòng', 'gặp trực tiếp', 'qua nhà', 'lịch tư vấn', 'hen gap', 'van phong']),
  kw('kw_phu_huynh', 'Có bố mẹ / phụ huynh tham gia', 12,
    ['bố mẹ', 'ba mẹ', 'bố em', 'mẹ em', 'phụ huynh', 'bo me', 'phu huynh']),
  kw('kw_dang_ky', 'Muốn đăng ký / làm hồ sơ / đặt cọc', 25,
    ['đăng ký', 'làm hồ sơ', 'đặt cọc', 'nộp tiền', 'chuyển khoản', 'ký hợp đồng', 'đóng phí', 'dang ky', 'dat coc', 'chuyen khoan']),

  // ── Từ khoá — Ý định (trừ) ──────────────────────────────────────────────
  kw('kw_tu_choi', 'Từ chối / chưa có nhu cầu', -10,
    ['chưa có nhu cầu', 'không có nhu cầu', 'không đi nữa', 'để sau', 'thôi ạ', 'không cần', 'chua co nhu cau', 'khong can']),
  kw('kw_ben_khac', 'Chọn trung tâm khác / chê đắt', -10,
    ['bên khác', 'trung tâm khác', 'đã đăng ký bên', 'đắt quá', 'chỗ khác rẻ', 'ben khac', 'dat qua']),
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
  // Phù hợp / Đà tăng nhiệt chưa có quy tắc tự động nào chạy được → 0,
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
