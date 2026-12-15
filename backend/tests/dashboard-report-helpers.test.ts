// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * Hàm thuần dùng chung cho Dashboard + Báo cáo (2026-11-13): mốc ngày VN, trạng thái "Chốt",
 * phạm vi nhân viên, sổ nhịp tác vụ định kỳ.
 */
import { describe, it, expect } from 'vitest';
import { vnDayKey, vnDateOnly, vnDayStart, vnPeriod, vnLastDays } from '../src/shared/utils/vn-time.js';
import { pickWonStatusIds, shouldStampStatusChange, type StatusLite } from '../src/modules/dashboard/won-status.js';
import { decideStaffScope } from '../src/modules/dashboard/viewer-scope.js';
import { cronHealth, type CronDef } from '../src/shared/cron-heartbeat.js';

describe('vn-time — mốc ngày theo giờ VN', () => {
  it('vnDayKey: 23:30 UTC là sáng hôm sau ở VN', () => {
    expect(vnDayKey(new Date('2026-11-12T23:30:00.000Z'))).toBe('2026-11-13');
    expect(vnDayKey(new Date('2026-11-13T16:59:59.000Z'))).toBe('2026-11-13');
    expect(vnDayKey(new Date('2026-11-13T17:00:00.000Z'))).toBe('2026-11-14');
  });

  it('vnDateOnly: Date 00:00 UTC mang Y-M-D của ngày VN (dạng cột @db.Date)', () => {
    // 02:00 sáng 13/11 giờ VN = 19:00 UTC ngày 12 — trước đây bị ghi vào ngày 12.
    expect(vnDateOnly(new Date('2026-11-12T19:00:00.000Z')).toISOString()).toBe('2026-11-13T00:00:00.000Z');
  });

  it('vnDayStart: 00:00 giờ VN, sai dạng → null', () => {
    expect(vnDayStart('2026-11-13')!.toISOString()).toBe('2026-11-12T17:00:00.000Z');
    expect(vnDayStart('13/11/2026')).toBeNull();
  });

  it('vnPeriod: bao trọn ngày "to", đếm số ngày', () => {
    const p = vnPeriod('2026-11-07', '2026-11-13');
    expect(p.start.toISOString()).toBe('2026-11-06T17:00:00.000Z');
    expect(p.end.toISOString()).toBe('2026-11-13T17:00:00.000Z');
    expect(p.days).toBe(7);
  });

  it('vnPeriod: thiếu tham số → N ngày gần nhất tính cả hôm nay; đảo ngược thì đổi chỗ', () => {
    const now = new Date('2026-11-13T03:00:00.000Z'); // 10h sáng 13/11 VN
    const d = vnPeriod(undefined, undefined, 30, now);
    expect(d.to).toBe('2026-11-13');
    expect(d.from).toBe('2026-10-15');
    expect(d.days).toBe(30);
    const r = vnPeriod('2026-11-13', '2026-11-10', 30, now);
    expect([r.from, r.to]).toEqual(['2026-11-10', '2026-11-13']);
  });

  it('vnLastDays: cũ → mới, ngày cuối là hôm nay', () => {
    const now = new Date('2026-11-13T18:00:00.000Z'); // 01:00 sáng 14/11 VN
    expect(vnLastDays(3, now)).toEqual(['2026-11-12', '2026-11-13', '2026-11-14']);
  });
});

describe('won-status — trạng thái nào là "Chốt"', () => {
  const base: StatusLite[] = [
    { id: 'mat', name: 'Mất', order: 1, isTerminal: true, isDefault: false },
    { id: 'thatbai', name: 'Thất Bại', order: 2, isTerminal: true, isDefault: false },
    { id: 'moi', name: 'Mới', order: 3, isTerminal: false, isDefault: true },
    { id: 'tiepcan', name: 'Tiếp cận', order: 4, isTerminal: false, isDefault: false },
    { id: 'chot', name: 'Chốt', order: 8, isTerminal: true, isDefault: false },
  ];

  it('bộ mặc định: chỉ "Chốt" (kết thúc, đứng trên "Mới"); Mất/Thất Bại là thua', () => {
    expect(pickWonStatusIds(base)).toEqual(['chot']);
  });

  it('đổi tên "Chốt" thành "Đã mua" vẫn nhận đúng theo thứ tự', () => {
    const renamed = base.map((s) => (s.id === 'chot' ? { ...s, name: 'Đã mua' } : s));
    expect(pickWonStatusIds(renamed)).toEqual(['chot']);
  });

  it('không có trạng thái mặc định → dự phòng theo tên chứa "chốt"', () => {
    const noDefault = base.map((s) => ({ ...s, isDefault: false }));
    expect(pickWonStatusIds(noDefault)).toEqual(['chot']);
  });

  it('không có trạng thái nào phù hợp → rỗng (Chốt = 0, không bịa)', () => {
    expect(pickWonStatusIds(base.filter((s) => s.id !== 'chot'))).toEqual([]);
  });

  it('có trạng thái tick "Tính là Chốt" → chỉ lấy đúng các trạng thái đó', () => {
    const s: StatusLite[] = [
      { id: 'nong', name: 'Nóng', order: 1, isTerminal: false, isDefault: false, isWon: false },
      { id: 'ky', name: 'Đã Kí Hợp Đồng', order: 3, isTerminal: true, isDefault: false, isWon: true },
      { id: 'xc', name: 'Đã Xuất Cảnh', order: 4, isTerminal: true, isDefault: false, isWon: true },
      { id: 'khac', name: 'Đã ĐK Bên Khác', order: 7, isTerminal: true, isDefault: false, isWon: false },
    ];
    expect(pickWonStatusIds(s).sort()).toEqual(['ky', 'xc']);
  });

  it('ô "Tính là Chốt" đè luật theo thứ tự: tick "Tiếp cận" thì chỉ "Tiếp cận" là chốt', () => {
    const s = base.map((x) => ({ ...x, isWon: x.id === 'tiepcan' }));
    expect(pickWonStatusIds(s)).toEqual(['tiepcan']);
  });

  it('trạng thái tự đặt chưa đánh dấu gì (không kết thúc, không mặc định, không tick) → rỗng', () => {
    const s: StatusLite[] = [
      { id: 'nong', name: 'Nóng', order: 1, isTerminal: false, isDefault: false, isWon: false },
      { id: 'ky', name: 'Đã Kí Hợp Đồng', order: 3, isTerminal: false, isDefault: false, isWon: false },
    ];
    expect(pickWonStatusIds(s)).toEqual([]);
  });
});

describe('viewer-scope — decideStaffScope', () => {
  const base = { selfId: 'u1', hasViewAll: false, deptRole: null as string | null, subtreeUserIds: [] as string[] };

  it('owner/admin hoặc grant view_all → cả tổ chức', () => {
    expect(decideStaffScope({ ...base, role: 'owner' })).toEqual({ all: true, userIds: [] });
    expect(decideStaffScope({ ...base, role: 'admin' })).toEqual({ all: true, userIds: [] });
    expect(decideStaffScope({ ...base, role: 'member', hasViewAll: true })).toEqual({ all: true, userIds: [] });
  });

  it('trưởng/phó phòng → mình + cây phòng ban (không trùng)', () => {
    const s = decideStaffScope({ ...base, role: 'member', deptRole: 'leader', subtreeUserIds: ['u1', 'u2', 'u3'] });
    expect(s).toEqual({ all: false, userIds: ['u1', 'u2', 'u3'] });
    expect(decideStaffScope({ ...base, role: 'member', deptRole: 'deputy', subtreeUserIds: ['u9'] })!.userIds).toEqual(['u1', 'u9']);
  });

  it('nhân viên thường → null (báo cáo trả 403)', () => {
    expect(decideStaffScope({ ...base, role: 'member', deptRole: 'member' })).toBeNull();
    expect(decideStaffScope({ ...base, role: 'member' })).toBeNull();
  });
});

describe('cron-heartbeat — cronHealth', () => {
  const MIN = 60_000;
  const fiveMin: CronDef = { key: 'x', label: 'X', everyMs: 5 * MIN };
  const now = 1_000_000_000_000;

  it('chạy gần đây và thành công → ok', () => {
    expect(cronHealth(fiveMin, { lastRunAt: now - 3 * MIN, ok: true, durationMs: 10 }, now)).toEqual({ state: 'ok', lastRunMinAgo: 3 });
  });

  it('quá 2 chu kỳ + 5 phút chưa chạy lại → late', () => {
    expect(cronHealth(fiveMin, { lastRunAt: now - 16 * MIN, ok: true, durationMs: 10 }, now).state).toBe('late');
  });

  it('lần gần nhất lỗi → failed', () => {
    expect(cronHealth(fiveMin, { lastRunAt: now - MIN, ok: false, durationMs: 10, error: 'boom' }, now).state).toBe('failed');
  });

  it('chưa có nhịp: app mới chạy → pending; chạy lâu rồi mà vẫn chưa có → late', () => {
    expect(cronHealth(fiveMin, undefined, now, now - 2 * MIN)).toEqual({ state: 'pending', lastRunMinAgo: null });
    expect(cronHealth(fiveMin, undefined, now, now - 60 * MIN).state).toBe('late');
  });
});

describe('shouldStampStatusChange — khi nào ghi mốc "chốt lúc nào, ai chốt"', () => {
  const won = ['ky', 'xc'];
  it('đổi sang trạng thái khác → ghi', () => {
    expect(shouldStampStatusChange('nong', 'ky', won)).toBe(true);
    expect(shouldStampStatusChange(null, 'nong', won)).toBe(true);
    expect(shouldStampStatusChange('ky', 'cham', won)).toBe(true);
  });
  it('không đổi → không ghi', () => {
    expect(shouldStampStatusChange('ky', 'ky', won)).toBe(false);
  });
  it('Đã Kí Hợp Đồng → Đã Xuất Cảnh (đều là Chốt) → KHÔNG ghi: giữ tháng chốt và người chốt', () => {
    expect(shouldStampStatusChange('ky', 'xc', won)).toBe(false);
  });
});
