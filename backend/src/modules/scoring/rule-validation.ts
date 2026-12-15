// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * rule-validation.ts — kiểm dữ liệu khi sửa/thêm quy tắc chấm điểm ở trang "Chấm điểm khách
 * hàng" (2026-11-13). Hàm thuần, unit test ở tests/scoring-rule-validation.test.ts.
 *
 * Luật:
 *   - Tên không trống (≤ 120 ký tự). Điểm là số nguyên −50..+50, khác 0.
 *   - Tối đa trong 24 giờ (điểm) / tối đa tổng: để trống = không giới hạn, hoặc số nguyên ≥ 0.
 *   - Từ khoá chỉ cho quy tắc kiểu 'keyword': mỗi từ ≥ 2 ký tự, bỏ trùng (không phân biệt hoa
 *     thường), tối đa 50 từ, phải còn ít nhất 1 từ.
 *   - Quy tắc 'keyword' chọn được phần Tương tác / Ý định mua. Quy tắc 'action' gắn với code nên
 *     KHÔNG đổi phần, không đổi từ khoá.
 */

export type EditableDimension = 'engagement' | 'intent';

export interface RuleEditValue {
  label?: string;
  delta?: number;
  capPerDay?: number | null;
  capTotal?: number | null;
  keywords?: string[];
  enabled?: boolean;
  dimension?: EditableDimension;
}

type Result = { ok: true; value: RuleEditValue } | { ok: false; error: string };

const MAX_LABEL = 120;
const MAX_KEYWORDS = 50;

function optionalCap(v: unknown, name: string, max: number): { ok: true; value: number | null } | { ok: false; error: string } {
  if (v === null || v === '') return { ok: true, value: null };
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > max) {
    return { ok: false, error: `${name} phải để trống hoặc là số nguyên từ 0 đến ${max}` };
  }
  return { ok: true, value: v };
}

/** Chuẩn hoá danh sách từ khoá: cắt khoảng trắng, bỏ trùng không phân biệt hoa thường. */
export function normalizeKeywords(list: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const kw = raw.trim().replace(/\s+/g, ' ');
    const key = kw.toLocaleLowerCase('vi');
    if (!kw || seen.has(key)) continue;
    seen.add(key);
    out.push(kw);
  }
  return out;
}

export function validateRuleEdit(
  input: unknown,
  ctx: { ruleType: string; isCreate: boolean },
): Result {
  if (!input || typeof input !== 'object') return { ok: false, error: 'Dữ liệu quy tắc không hợp lệ' };
  const b = input as Record<string, unknown>;
  const isKeyword = ctx.ruleType === 'keyword';
  const value: RuleEditValue = {};

  if (b.label !== undefined || ctx.isCreate) {
    if (typeof b.label !== 'string' || !b.label.trim()) return { ok: false, error: 'Tên quy tắc không được để trống' };
    if (b.label.trim().length > MAX_LABEL) return { ok: false, error: `Tên quy tắc tối đa ${MAX_LABEL} ký tự` };
    value.label = b.label.trim();
  }

  if (b.delta !== undefined || ctx.isCreate) {
    if (typeof b.delta !== 'number' || !Number.isInteger(b.delta) || b.delta < -50 || b.delta > 50 || b.delta === 0) {
      return { ok: false, error: 'Điểm phải là số nguyên từ −50 đến +50 và khác 0' };
    }
    value.delta = b.delta;
  }

  if (b.capPerDay !== undefined) {
    const r = optionalCap(b.capPerDay, 'Tối đa trong 24 giờ', 500);
    if (!r.ok) return r;
    value.capPerDay = r.value;
  }
  if (b.capTotal !== undefined) {
    const r = optionalCap(b.capTotal, 'Tối đa tổng', 1000);
    if (!r.ok) return r;
    value.capTotal = r.value;
  }

  if (b.keywords !== undefined || (ctx.isCreate && isKeyword)) {
    if (!isKeyword) return { ok: false, error: 'Quy tắc tự động không dùng từ khoá' };
    if (!Array.isArray(b.keywords) || b.keywords.some((k) => typeof k !== 'string')) {
      return { ok: false, error: 'Từ khoá phải là danh sách chữ' };
    }
    const kws = normalizeKeywords(b.keywords as string[]);
    const short = kws.find((k) => k.length < 2);
    if (short !== undefined) return { ok: false, error: `Từ khoá "${short}" quá ngắn (cần ít nhất 2 ký tự)` };
    if (kws.length === 0) return { ok: false, error: 'Quy tắc từ khoá cần ít nhất 1 từ khoá' };
    if (kws.length > MAX_KEYWORDS) return { ok: false, error: `Tối đa ${MAX_KEYWORDS} từ khoá mỗi quy tắc` };
    value.keywords = kws;
  }

  if (b.enabled !== undefined) {
    if (typeof b.enabled !== 'boolean') return { ok: false, error: 'Bật/tắt không hợp lệ' };
    value.enabled = b.enabled;
  }

  if (b.dimension !== undefined || (ctx.isCreate && isKeyword)) {
    if (!isKeyword) return { ok: false, error: 'Không đổi được phần điểm của quy tắc tự động' };
    if (b.dimension !== 'engagement' && b.dimension !== 'intent') {
      return { ok: false, error: 'Phần điểm phải là Tương tác hoặc Ý định mua' };
    }
    value.dimension = b.dimension;
  }

  return { ok: true, value };
}

/** Khoá cho quy tắc từ khoá mới: kw_<tên không dấu>, thêm _2, _3… nếu trùng. */
export function makeKeywordRuleKey(label: string, existingKeys: Set<string>): string {
  const slug = label
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40) || 'quy_tac';
  const base = `kw_${slug}`;
  if (!existingKeys.has(base)) return base;
  for (let i = 2; ; i++) {
    const key = `${base}_${i}`;
    if (!existingKeys.has(key)) return key;
  }
}
