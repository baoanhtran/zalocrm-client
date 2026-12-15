// Lời mời kết bạn gửi từ CRM được ghi vào friendship_attempts (2026-12-15) để báo cáo tính
// được "đã gửi / % chấp nhận". Gửi lỗi thì KHÔNG ghi (không thổi phồng số đã gửi).
import { describe, it, expect, vi, beforeEach } from 'vitest';

const prismaMock = {
  friendshipAttempt: { upsert: vi.fn() },
};
const sendFriendRequest = vi.fn();
const markFriendRequestSent = vi.fn();

vi.mock('../src/shared/database/prisma-client.js', () => ({ prisma: prismaMock }));
vi.mock('../src/shared/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../src/shared/zalo-operations.js', () => ({ zaloOps: { sendFriendRequest } }));
vi.mock('../src/modules/zalo/friend-event-handler.js', () => ({ markFriendRequestSent }));

const { sendFriendRequestTracked } = await import('../src/modules/zalo/friend-request-service.js');

describe('sendFriendRequestTracked', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('gửi thành công → ghi attempt state "sent" theo (nick, khách)', async () => {
    sendFriendRequest.mockResolvedValue({ ok: 1 });
    markFriendRequestSent.mockResolvedValue({ id: 'c1', orgId: 'o1' });
    prismaMock.friendshipAttempt.upsert.mockResolvedValue({});

    const data = await sendFriendRequestTracked('nick1', 'xin chào', 'uid1');

    expect(data).toEqual({ ok: 1 });
    expect(sendFriendRequest).toHaveBeenCalledWith('nick1', 'xin chào', 'uid1');
    expect(markFriendRequestSent).toHaveBeenCalledWith('nick1', 'uid1');
    expect(prismaMock.friendshipAttempt.upsert).toHaveBeenCalledTimes(1);
    const arg = prismaMock.friendshipAttempt.upsert.mock.calls[0][0];
    expect(arg.where).toEqual({ zaloAccountId_contactId: { zaloAccountId: 'nick1', contactId: 'c1' } });
    expect(arg.create).toMatchObject({ orgId: 'o1', zaloAccountId: 'nick1', contactId: 'c1', state: 'sent', source: 'user', zaloUidFound: 'uid1', requestMsg: 'xin chào' });
    expect(arg.create.sentAt).toBeInstanceOf(Date);
    expect(arg.update).toMatchObject({ state: 'sent', source: 'user', decidedAt: null, errorCode: null });
    expect(arg.update.sentAt).toBeInstanceOf(Date);
    // Gửi lại cho khách đã có dòng cũ (vd từ chiến dịch): đếm vào ngày gửi lại, nhãn thủ công.
    expect(arg.update.queuedAt).toBeInstanceOf(Date);
  });

  it('Zalo trả lỗi → ném lỗi lên, không ghi attempt', async () => {
    sendFriendRequest.mockRejectedValue(new Error('zalo:114'));
    await expect(sendFriendRequestTracked('nick1', '', 'uid1')).rejects.toThrow('zalo:114');
    expect(markFriendRequestSent).not.toHaveBeenCalled();
    expect(prismaMock.friendshipAttempt.upsert).not.toHaveBeenCalled();
  });

  it('ghi sổ lỗi → lời mời vẫn coi là gửi thành công (chỉ log)', async () => {
    sendFriendRequest.mockResolvedValue({ ok: 1 });
    markFriendRequestSent.mockResolvedValue({ id: 'c1', orgId: 'o1' });
    prismaMock.friendshipAttempt.upsert.mockRejectedValue(new Error('db down'));
    await expect(sendFriendRequestTracked('nick1', '', 'uid1')).resolves.toEqual({ ok: 1 });
  });

  it('không xác định được khách → không ghi attempt', async () => {
    sendFriendRequest.mockResolvedValue({ ok: 1 });
    markFriendRequestSent.mockResolvedValue(null);
    await sendFriendRequestTracked('nick1', '', 'uid1');
    expect(prismaMock.friendshipAttempt.upsert).not.toHaveBeenCalled();
  });
});
