// Báo cáo Pipeline & Chia lead — hàm thuần (2026-12-15).
import { describe, it, expect } from 'vitest';
import {
  sourceGroupOf,
  statusSpellStats,
  waitingReason,
  avgDaysExcluding,
} from '../src/modules/dashboard/pipeline-report-helpers.js';
import { provinceKey } from '../src/shared/utils/province.js';

const keys = (xs: string[]) => new Set(xs.map(provinceKey));

describe('sourceGroupOf — nhóm nguồn khách', () => {
  it('phiếu khảo sát / nhập Excel mang tỉnh sau dấu hai chấm', () => {
    expect(sourceGroupOf('khao-sat:Hà Nội')).toBe('khao-sat');
    expect(sourceGroupOf('nhap-excel:Bắc Ninh')).toBe('nhap-excel');
  });
  it('nguồn trống = khách tự nhắn Zalo', () => {
    expect(sourceGroupOf(null)).toBe('zalo');
    expect(sourceGroupOf('')).toBe('zalo');
    expect(sourceGroupOf('zalo')).toBe('zalo');
  });
  it('quét nhóm và nguồn lạ', () => {
    expect(sourceGroupOf('quet-nhom')).toBe('quet-nhom');
    expect(sourceGroupOf('contacts_quick')).toBe('khac');
  });
});

describe('statusSpellStats — số ngày ở mỗi trạng thái', () => {
  const now = new Date('2026-12-15T00:00:00Z');
  it('lượt kết thúc ở lần đổi kế tiếp, lượt cuối kéo tới bây giờ', () => {
    const m = statusSpellStats([
      { contactId: 'A', statusId: 'nong', at: new Date('2026-12-01T00:00:00Z') },
      { contactId: 'A', statusId: 'cham', at: new Date('2026-12-11T00:00:00Z') },
    ], now);
    expect(m.get('nong')).toEqual({ samples: 1, avgDays: 10 });
    expect(m.get('cham')).toEqual({ samples: 1, avgDays: 4 });
  });
  it('đầu vào lộn thứ tự, nhiều khách vẫn tách đúng', () => {
    const m = statusSpellStats([
      { contactId: 'B', statusId: 'nong', at: new Date('2026-12-13T00:00:00Z') },
      { contactId: 'A', statusId: 'cham', at: new Date('2026-12-11T00:00:00Z') },
      { contactId: 'A', statusId: 'nong', at: new Date('2026-12-01T00:00:00Z') },
    ], now);
    // nong: A 10 ngày + B 2 ngày → TB 6
    expect(m.get('nong')).toEqual({ samples: 2, avgDays: 6 });
    expect(m.get('cham')).toEqual({ samples: 1, avgDays: 4 });
  });
  it('làm tròn 1 chữ số', () => {
    const m = statusSpellStats([
      { contactId: 'A', statusId: 'x', at: new Date('2026-12-14T12:00:00Z') },
    ], now);
    expect(m.get('x')).toEqual({ samples: 1, avgDays: 0.5 });
  });
});

describe('waitingReason — vì sao lead chưa được chia', () => {
  it('khách không có tỉnh', () => {
    expect(waitingReason(null, keys(['Bắc Ninh']))).toBe('no_province');
    expect(waitingReason('  ', keys(['Bắc Ninh']))).toBe('no_province');
  });
  it('tỉnh chưa có sale nào đang bật nhận', () => {
    expect(waitingReason('Lạng Sơn', keys(['Bắc Ninh']))).toBe('no_branch');
  });
  it('khác hoa/thường, thừa khoảng trắng vẫn khớp chi nhánh', () => {
    expect(waitingReason(' bắc ninh ', keys(['Bắc Ninh']))).toBe('waiting');
  });
});

describe('avgDaysExcluding — KPI số ngày TB, bỏ trạng thái khách nằm luôn (chốt / kết thúc)', () => {
  const spells = new Map([
    ['nong', { samples: 2, avgDays: 6 }],
    ['cham', { samples: 1, avgDays: 30 }],
    ['ky', { samples: 5, avgDays: 200 }],
  ]);
  it('trung bình có trọng số theo số lượt, bỏ trạng thái bị loại', () => {
    expect(avgDaysExcluding(spells, new Set(['ky']))).toBe(14); // (2*6 + 30) / 3
  });
  it('không còn lượt nào → 0', () => {
    expect(avgDaysExcluding(spells, new Set(['nong', 'cham', 'ky']))).toBe(0);
  });
});
