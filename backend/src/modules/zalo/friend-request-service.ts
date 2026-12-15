// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * friend-request-service.ts — gửi lời mời kết bạn từ CRM (nút Kết bạn) và GHI SỔ (2026-12-15).
 *
 * Trước đây luồng thủ công chỉ đặt Friend.pending_sent, không có dòng friendship_attempts nên báo
 * cáo "Kết bạn đã gửi / % chấp nhận" luôn 0. Nay mỗi lời mời gửi thành công ghi (hoặc làm mới)
 * một dòng theo (nick, khách) với state 'sent'; friend-event-handler đổi sang accepted/rejected
 * khi khách trả lời. Gửi lỗi thì không ghi. Ghi sổ lỗi thì chỉ log — lời mời đã đi rồi.
 * Luồng campaign-service tự quản dòng attempt của nó, không đi qua đây.
 */
import { prisma } from '../../shared/database/prisma-client.js';
import { zaloOps } from '../../shared/zalo-operations.js';
import { logger } from '../../shared/utils/logger.js';
import { markFriendRequestSent } from './friend-event-handler.js';

export async function sendFriendRequestTracked(accountId: string, message: string, uid: string): Promise<unknown> {
  const data = await zaloOps.sendFriendRequest(accountId, message, uid);
  const contact = await markFriendRequestSent(accountId, uid);
  if (!contact) return data;
  const now = new Date();
  try {
    await prisma.friendshipAttempt.upsert({
      where: { zaloAccountId_contactId: { zaloAccountId: accountId, contactId: contact.id } },
      create: {
        orgId: contact.orgId,
        zaloAccountId: accountId,
        contactId: contact.id,
        state: 'sent',
        // 'user' = lời mời thủ công (nick-metrics + bảng Tài khoản Zalo đếm 'thủ công' theo giá trị này).
        source: 'user',
        zaloUidFound: uid,
        requestMsg: message,
        queuedAt: now,
        sentAt: now,
      },
      update: {
        state: 'sent',
        source: 'user',
        queuedAt: now,
        zaloUidFound: uid,
        requestMsg: message,
        sentAt: now,
        decidedAt: null,
        errorCode: null,
        errorDetail: null,
      },
    });
  } catch (err) {
    logger.warn(`[friend-request] ghi friendship_attempts lỗi (lời mời vẫn đã gửi): ${(err as Error).message}`);
  }
  return data;
}
