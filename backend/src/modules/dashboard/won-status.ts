// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * won-status.ts — trạng thái nào tính là "Chốt" (khách đã mua). Dùng chung cho Dashboard
 * và mọi báo cáo, thay các đoạn lặp `name.includes('Chốt')` rải rác.
 *
 * Luật (2026-11-13): trạng thái KẾT THÚC (isTerminal) có thứ tự CAO HƠN trạng thái mặc định
 * (isDefault, thường là "Mới"). Bộ mặc định: Mất(1), Thất Bại(2) < Mới(3) < … < Chốt(8) →
 * chỉ "Chốt" là chốt, còn Mất/Thất Bại là kết thúc kiểu thua. Đổi tên trạng thái vẫn đúng.
 * Không có trạng thái mặc định (hoặc không trạng thái kết thúc nào đứng trên nó) → dự phòng
 * theo tên có chữ "chốt".
 */
import { prisma } from '../../shared/database/prisma-client.js';

export interface StatusLite {
  id: string;
  name: string;
  order: number;
  isTerminal: boolean;
  isDefault: boolean;
  /** Ô "Tính là Chốt" (Cài đặt → Trạng thái). Có trạng thái tick thì chỉ đếm đúng các trạng thái đó. */
  isWon?: boolean;
}

export function pickWonStatusIds(statuses: StatusLite[]): string[] {
  // Admin đã tick "Tính là Chốt" → đó là định nghĩa chốt của tổ chức, đè mọi luật suy đoán.
  // Cần cho org tự đặt trạng thái kiểu phân loại (thứ tự không phải chặng nối tiếp).
  const ticked = statuses.filter((s) => s.isWon).map((s) => s.id);
  if (ticked.length > 0) return ticked;
  const def = statuses.find((s) => s.isDefault);
  if (def) {
    const above = statuses.filter((s) => s.isTerminal && s.order > def.order).map((s) => s.id);
    if (above.length > 0) return above;
  }
  return statuses
    .filter((s) => s.isTerminal && s.name.toLocaleLowerCase('vi').includes('chốt'))
    .map((s) => s.id);
}

export async function getWonStatusIds(orgId: string): Promise<string[]> {
  const statuses = await prisma.status.findMany({
    where: { orgId },
    select: { id: true, name: true, order: true, isTerminal: true, isDefault: true, isWon: true },
  });
  return pickWonStatusIds(statuses);
}

/**
 * Có ghi mốc status_changed_at/_by khi status_id đổi từ `from` sang `to` không. Đổi giữa HAI
 * trạng thái đều là Chốt (vd "Đã Kí Hợp Đồng" → "Đã Xuất Cảnh") thì KHÔNG: hợp đồng chỉ tính một
 * lần, ở tháng ký, cho người chốt — không bị dời sang tháng xuất cảnh / người cập nhật sau.
 */
export function shouldStampStatusChange(
  from: string | null | undefined,
  to: string | null | undefined,
  wonIds: Iterable<string>,
): boolean {
  if ((from ?? null) === (to ?? null)) return false;
  const won = new Set(wonIds);
  return !(from && to && won.has(from) && won.has(to));
}

/** Prisma không nhận `in: []` an toàn cho mọi engine — dùng id giả để ra 0 kết quả. */
export function idsOrNone(ids: string[]): string[] {
  return ids.length > 0 ? ids : ['__none__'];
}
