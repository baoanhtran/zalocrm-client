// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * pipeline-report-helpers.ts — hàm thuần của báo cáo "Pipeline & Chia lead" (2026-12-15).
 * Tách khỏi route để unit test không cần DB.
 */
import { provinceKey } from '../../shared/utils/province.js';

const DAY_MS = 86_400_000;

export type SourceGroup = 'zalo' | 'khao-sat' | 'nhap-excel' | 'quet-nhom' | 'khac';

export const SOURCE_GROUP_LABEL: Record<SourceGroup, string> = {
  zalo: 'Khách tự nhắn Zalo',
  'khao-sat': 'Phiếu khảo sát',
  'nhap-excel': 'Nhập từ Excel',
  'quet-nhom': 'Quét nhóm',
  khac: 'Khác',
};

/**
 * Nhóm nguồn của `contacts.source`. Khách vào từ Zalo không có nguồn (NULL/''), phiếu khảo sát
 * và nhập Excel mang kèm tỉnh ("khao-sat:Hà Nội") — gộp theo tiền tố.
 */
export function sourceGroupOf(source: string | null | undefined): SourceGroup {
  const s = (source ?? '').trim();
  if (s === '' || s === 'zalo') return 'zalo';
  const head = s.split(':')[0];
  if (head === 'khao-sat' || head === 'nhap-excel' || head === 'quet-nhom') return head;
  return 'khac';
}

export interface StatusChange {
  contactId: string;
  statusId: string;
  at: Date;
}

/**
 * Số ngày ở mỗi trạng thái: mỗi lần đổi sang trạng thái X mở một "lượt", lượt kết thúc ở lần đổi
 * kế tiếp của cùng khách, lượt cuối kéo tới `now`. Trả TB ngày (làm tròn 1 chữ số) theo trạng thái.
 */
export function statusSpellStats(
  changes: StatusChange[],
  now: Date,
): Map<string, { samples: number; avgDays: number }> {
  const sorted = [...changes].sort(
    (a, b) => a.contactId.localeCompare(b.contactId) || a.at.getTime() - b.at.getTime(),
  );
  const acc = new Map<string, { samples: number; totalMs: number }>();
  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i];
    const next = sorted[i + 1];
    const endMs = next && next.contactId === cur.contactId ? next.at.getTime() : now.getTime();
    const ms = Math.max(0, endMs - cur.at.getTime());
    const a = acc.get(cur.statusId) ?? { samples: 0, totalMs: 0 };
    a.samples += 1;
    a.totalMs += ms;
    acc.set(cur.statusId, a);
  }
  const out = new Map<string, { samples: number; avgDays: number }>();
  for (const [id, a] of acc) {
    out.set(id, { samples: a.samples, avgDays: Math.round((a.totalMs / a.samples / DAY_MS) * 10) / 10 });
  }
  return out;
}

export type WaitingReason = 'no_province' | 'no_branch' | 'waiting';

/**
 * Vì sao một lead đủ điều kiện mà chưa được chia: không có tỉnh / tỉnh chưa có sale nào đang bật
 * nhận / còn lại là chờ tới lượt (hết hạn mức ngày). So tỉnh qua provinceKey như Chia lead.
 * `memberProvinceKeys` là tập provinceKey() của các sale đang bật.
 */
export function waitingReason(province: string | null | undefined, memberProvinceKeys: Set<string>): WaitingReason {
  const key = provinceKey(province);
  if (!key) return 'no_province';
  return memberProvinceKeys.has(key) ? 'waiting' : 'no_branch';
}

/**
 * KPI "Số ngày TB ở một trạng thái": trung bình có trọng số theo số lượt, BỎ các trạng thái khách
 * nằm luôn (chốt / kết thúc) — lượt ở đó kéo tới "bây giờ" nên KPI sẽ tăng mãi dù pipeline không đổi.
 */
export function avgDaysExcluding(
  spells: Map<string, { samples: number; avgDays: number }>,
  excludeStatusIds: Set<string>,
): number {
  let n = 0;
  let sum = 0;
  for (const [id, v] of spells) {
    if (excludeStatusIds.has(id)) continue;
    n += v.samples;
    sum += v.avgDays * v.samples;
  }
  return n > 0 ? Math.round((sum / n) * 10) / 10 : 0;
}
