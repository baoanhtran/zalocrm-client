// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * report-analytics-routes.ts — API cho module Báo cáo.
 *   GET /api/v1/reports/overview            Tổng quan điều hành
 *   GET /api/v1/reports/nick-fleet          Vận hành Nick Zalo
 *   GET /api/v1/reports/sales-performance   Hiệu suất Sale & Team
 *   GET /api/v1/reports/crm-usage           Mức độ dùng CRM (phần dưới của Sale & Team)
 *   GET /api/v1/reports/engagement          Engagement & tương tác khách
 *   GET /api/v1/reports/audit               Audit & sức khoẻ hệ thống
 *
 * 2026-11-13 (user chốt 6B): mọi ô lấy số THẬT — trước đây đầy `TODO: deepen` trả 0 viết cứng.
 * Bỏ hẳn Pipeline / Lead Pool / Automation (tính năng bản mở rộng, user chốt bỏ).
 *
 * Quy ước chung (viewer-scope.ts, won-status.ts, vn-time.ts):
 *   - Phạm vi: owner/admin/view_all → cả tổ chức; trưởng/phó phòng → cây phòng ban của mình;
 *     nhân viên thường → 403. Nick = nick nhân viên trong phạm vi sở hữu; khách = khách có
 *     contact_access của họ.
 *   - Kỳ ?from=&to= là ngày VN 'YYYY-MM-DD' (bao trọn ngày `to`). Mọi mốc "hôm nay" theo giờ VN.
 *   - "Chốt" = status_id thuộc won-status; "chốt trong kỳ" theo status_changed_at, "ai chốt"
 *     theo status_changed_by_user_id.
 *   - Tin gửi = sender_type 'self', is_local=false; quy cho replied_by_user_id, không có thì chủ nick.
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { Prisma } from '@prisma/client';
import { prisma } from '../../shared/database/prisma-client.js';
import { authMiddleware } from '../auth/auth-middleware.js';
import { logger } from '../../shared/utils/logger.js';
import { vnDayRange, vnDayStart, vnLastDays, vnPeriod } from '../../shared/utils/vn-time.js';
import { CRON_DEFS, cronHealth, readCronBeats } from '../../shared/cron-heartbeat.js';
import { zaloPool } from '../zalo/zalo-pool.js';
import { zaloRateLimiter } from '../zalo/zalo-rate-limiter.js';
import { ALL_CATEGORIES, loadDailyCaps } from '../zalo/sdk-limit-service.js';
import { uptimeWindowBatch } from '../zalo/status-log-service.js';
import { engagementWindowStart, ENGAGEMENT_WINDOW_DAYS } from '../engagement/engagement-service.js';
import { getWonStatusIds, idsOrNone } from './won-status.js';
import {
  resolveStaffScope,
  staffApptWhere,
  staffContactWhere,
  staffNickWhere,
  staffUserWhere,
  type StaffScope,
} from './viewer-scope.js';
import type { OpCategory } from '../../shared/zalo-operations.js';

type QueryParams = Record<string, string | undefined>;
const DAY_MS = 86_400_000;
const N = (v: unknown): number => Number(v ?? 0);
const round1 = (v: number): number => Math.round(v * 10) / 10;
const pctOf = (part: number, total: number): number => (total > 0 ? round1((part / total) * 100) : 0);

const NICK_STATUS_LABEL: Record<string, string> = {
  connected: 'Đang kết nối',
  connecting: 'Đang kết nối lại',
  disconnected: 'Mất kết nối',
  qr_pending: 'Chờ quét QR',
  auth_failed: 'Lỗi đăng nhập',
  expired: 'Hết phiên',
};

const SDK_CATEGORY_LABEL: Record<string, string> = {
  message: 'Gửi tin',
  reaction: 'Thả cảm xúc',
  chat_action: 'Thao tác chat',
  group_admin: 'Quản trị nhóm',
  group_read: 'Đọc nhóm',
  friend_action: 'Kết bạn',
  friend_read: 'Đọc danh sách bạn',
  presence: 'Trạng thái online',
  profile: 'Hồ sơ',
  query: 'Tra cứu',
  friend_lookup: 'Tìm SĐT',
  contact_sync: 'Đồng bộ danh bạ',
};

/** Gate + phạm vi. Nhân viên thường → 403 (sale không xem báo cáo team). */
export async function reportScope(request: FastifyRequest, reply: FastifyReply): Promise<StaffScope | null> {
  const scope = await resolveStaffScope(request.user!);
  if (!scope) {
    reply.status(403).send({
      error: 'Nhân viên không có quyền xem báo cáo team. Liên hệ trưởng phòng.',
      code: 'reports_member_forbidden',
    });
  }
  return scope;
}

interface NickRow {
  id: string;
  name: string;
  ownerUserId: string | null;
  ownerName: string;
  /** Trạng thái SỐNG của pool (như trang quản lý nick). */
  status: string;
}

async function nicksInScope(orgId: string, scope: StaffScope): Promise<NickRow[]> {
  const rows = await prisma.zaloAccount.findMany({
    where: { orgId, archivedAt: null, ...staffNickWhere(scope) },
    select: { id: true, displayName: true, ownerUserId: true, owner: { select: { fullName: true } } },
    orderBy: { displayName: 'asc' },
  });
  return rows.map((r) => ({
    id: r.id,
    name: r.displayName ?? '',
    ownerUserId: r.ownerUserId,
    ownerName: r.owner?.fullName ?? '',
    status: zaloPool.getStatus(r.id),
  }));
}

/** Tin gửi trong kỳ theo NHÂN VIÊN (replied_by_user_id, không có thì chủ nick). */
async function sentByUser(nickIds: string[], start: Date, end: Date): Promise<Map<string, number>> {
  if (nickIds.length === 0) return new Map();
  const rows = await prisma.$queryRaw<Array<{ uid: string | null; n: number }>>`
    SELECT COALESCE(m.replied_by_user_id, za.owner_user_id) AS uid, COUNT(*)::int AS n
    FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    JOIN zalo_accounts za ON za.id = c.zalo_account_id
    WHERE c.zalo_account_id = ANY(${nickIds}::text[])
      AND m.sender_type = 'self' AND m.is_local = false
      AND m.sent_at >= ${start} AND m.sent_at < ${end}
    GROUP BY 1
  `;
  const out = new Map<string, number>();
  for (const r of rows) if (r.uid) out.set(r.uid, N(r.n));
  return out;
}

interface ResponseStats {
  /** uid → số lượt trả lời trong 24h + phút trung bình của các lượt đó. */
  byUser: Map<string, { n24: number; avg24: number }>;
  overallAvg: number;
  /** <5p · 5–15p · 15–30p · 30–60p · >1h (gồm cả lượt trả lời sau 24h). */
  buckets: number[];
}

/**
 * Thời gian phản hồi: lượt khách = chuỗi tin liên tiếp của khách trong hội thoại 1-1; phản hồi =
 * tin 'self' đầu tiên sau lượt đó; tính từ tin ĐẦU của lượt. Hai lượt LAG/LEAD tuyến tính: lấy các
 * dòng "đổi người nói" (prev_type khác) — chúng xen kẽ khách/mình, nên dòng kế của một dòng khách
 * chính là tin trả lời đầu tiên. Trung bình chỉ lấy lượt được trả lời trong 24 giờ.
 */
async function responseStats(nickIds: string[], start: Date, end: Date): Promise<ResponseStats> {
  const empty: ResponseStats = { byUser: new Map(), overallAvg: 0, buckets: [0, 0, 0, 0, 0] };
  if (nickIds.length === 0) return empty;
  const ctxStart = new Date(start.getTime() - DAY_MS); // cần tin ngay trước kỳ để biết lượt bắt đầu từ đâu
  const ctxEnd = new Date(Math.max(end.getTime(), Date.now()) + DAY_MS); // trả lời có thể rơi sau kỳ
  const rows = await prisma.$queryRaw<Array<{
    uid: string | null; n24: number; avg24: number | null; b1: number; b2: number; b3: number; b4: number; b5: number;
  }>>`
    WITH m AS (
      SELECT m.conversation_id, m.sender_type, m.sent_at,
             COALESCE(m.replied_by_user_id, za.owner_user_id) AS actor,
             LAG(m.sender_type) OVER (PARTITION BY m.conversation_id ORDER BY m.sent_at, m.id) AS prev_type
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      JOIN zalo_accounts za ON za.id = c.zalo_account_id
      WHERE c.zalo_account_id = ANY(${nickIds}::text[]) AND c."threadType" = 'user'
        AND m.is_local = false AND m.sender_type IN ('self', 'contact')
        AND m.sent_at >= ${ctxStart} AND m.sent_at < ${ctxEnd}
    ), b AS (
      SELECT sender_type, sent_at,
             LEAD(sent_at) OVER w AS next_at,
             LEAD(actor) OVER w AS next_actor
      FROM m WHERE prev_type IS DISTINCT FROM sender_type
      WINDOW w AS (PARTITION BY conversation_id ORDER BY sent_at)
    ), pairs AS (
      SELECT next_actor AS uid, EXTRACT(EPOCH FROM (next_at - sent_at)) / 60.0 AS mins
      FROM b
      WHERE sender_type = 'contact' AND next_at IS NOT NULL
        AND sent_at >= ${start} AND sent_at < ${end}
    )
    SELECT uid,
      COUNT(*) FILTER (WHERE mins <= 1440)::int AS n24,
      AVG(mins) FILTER (WHERE mins <= 1440)::float AS avg24,
      COUNT(*) FILTER (WHERE mins < 5)::int AS b1,
      COUNT(*) FILTER (WHERE mins >= 5 AND mins < 15)::int AS b2,
      COUNT(*) FILTER (WHERE mins >= 15 AND mins < 30)::int AS b3,
      COUNT(*) FILTER (WHERE mins >= 30 AND mins < 60)::int AS b4,
      COUNT(*) FILTER (WHERE mins >= 60)::int AS b5
    FROM pairs GROUP BY uid
  `;
  const out: ResponseStats = { byUser: new Map(), overallAvg: 0, buckets: [0, 0, 0, 0, 0] };
  let totalN = 0;
  let totalMin = 0;
  for (const r of rows) {
    const n24 = N(r.n24);
    const avg = N(r.avg24);
    if (r.uid) out.byUser.set(r.uid, { n24, avg24: avg });
    totalN += n24;
    totalMin += avg * n24;
    out.buckets[0] += N(r.b1); out.buckets[1] += N(r.b2); out.buckets[2] += N(r.b3);
    out.buckets[3] += N(r.b4); out.buckets[4] += N(r.b5);
  }
  out.overallAvg = totalN > 0 ? round1(totalMin / totalN) : 0;
  return out;
}

/** Tin gửi hôm nay (VN) theo nick. */
async function sentTodayByNick(nickIds: string[]): Promise<Map<string, number>> {
  if (nickIds.length === 0) return new Map();
  const { today, tomorrow } = vnDayRange();
  const rows = await prisma.$queryRaw<Array<{ nick: string; n: number }>>`
    SELECT c.zalo_account_id AS nick, COUNT(*)::int AS n
    FROM messages m JOIN conversations c ON c.id = m.conversation_id
    WHERE c.zalo_account_id = ANY(${nickIds}::text[]) AND m.sender_type = 'self' AND m.is_local = false
      AND m.sent_at >= ${today} AND m.sent_at < ${tomorrow}
    GROUP BY 1
  `;
  return new Map(rows.map((r) => [r.nick, N(r.n)]));
}

export async function reportAnalyticsRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);

  // ───────────────────────────────────────────────────────────────────────
  // Tổng quan điều hành
  // ───────────────────────────────────────────────────────────────────────
  app.get('/api/v1/reports/overview', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const scope = await reportScope(request, reply);
      if (!scope) return;
      const { orgId } = request.user!;
      const q = request.query as QueryParams;
      const p = vnPeriod(q.from, q.to, 30);
      const prevStart = new Date(p.start.getTime() - p.days * DAY_MS);
      const { today, tomorrow } = vnDayRange();
      const wonIds = idsOrNone(await getWonStatusIds(orgId));
      const contactWhere: Prisma.ContactWhereInput = { orgId, mergedInto: null, ...staffContactWhere(scope) };
      const apptWhere: Prisma.AppointmentWhereInput = { orgId, ...staffApptWhere(scope) };
      const nicks = await nicksInScope(orgId, scope);
      const nickIds = nicks.map((n) => n.id);

      const [
        totalContacts, newContacts, newPrev, newClosed, prevClosed, msgToday, apptToday, apptDone,
        friendSent, friendAccepted, statusGroups, statuses,
      ] = await Promise.all([
        prisma.contact.count({ where: contactWhere }),
        prisma.contact.count({ where: { ...contactWhere, createdAt: { gte: p.start, lt: p.end } } }),
        prisma.contact.count({ where: { ...contactWhere, createdAt: { gte: prevStart, lt: p.start } } }),
        prisma.contact.count({ where: { ...contactWhere, createdAt: { gte: p.start, lt: p.end }, statusId: { in: wonIds } } }),
        prisma.contact.count({ where: { ...contactWhere, createdAt: { gte: prevStart, lt: p.start }, statusId: { in: wonIds } } }),
        prisma.message.count({ where: { conversation: { zaloAccountId: { in: nickIds } }, isLocal: false, sentAt: { gte: today, lt: tomorrow } } }),
        prisma.appointment.count({ where: { ...apptWhere, appointmentDate: { gte: today, lt: tomorrow }, status: { not: 'cancelled' } } }),
        prisma.appointment.count({ where: { ...apptWhere, status: 'completed', appointmentDate: { gte: p.start, lt: p.end } } }),
        prisma.friendshipAttempt.count({ where: { zaloAccountId: { in: nickIds }, sentAt: { gte: p.start, lt: p.end } } }),
        prisma.friendshipAttempt.count({ where: { zaloAccountId: { in: nickIds }, sentAt: { gte: p.start, lt: p.end }, state: 'accepted' } }),
        prisma.contact.groupBy({ by: ['statusId'], where: contactWhere, _count: true }),
        prisma.status.findMany({ where: { orgId }, orderBy: { order: 'asc' }, select: { id: true, name: true, color: true } }),
      ]);

      const nicksOnline = nicks.filter((n) => n.status === 'connected').length;
      const closeRate = pctOf(newClosed, newContacts);
      const prevCloseRate = pctOf(prevClosed, newPrev);

      // Tin nhắn 14 ngày (ngày VN).
      const days14 = vnLastDays(14);
      const seriesRows = nickIds.length === 0 ? [] : await prisma.$queryRaw<Array<{ d: string; sent: number; received: number }>>`
        SELECT to_char(m.sent_at + interval '7 hours', 'YYYY-MM-DD') AS d,
               COUNT(*) FILTER (WHERE m.sender_type = 'self')::int AS sent,
               COUNT(*) FILTER (WHERE m.sender_type = 'contact')::int AS received
        FROM messages m JOIN conversations c ON c.id = m.conversation_id
        WHERE c.zalo_account_id = ANY(${nickIds}::text[]) AND m.is_local = false
          AND m.sent_at >= ${vnDayStart(days14[0])!}
        GROUP BY 1
      `;
      const seriesByDay = new Map(seriesRows.map((r) => [r.d, r]));
      const msgSeries = days14.map((d) => ({ date: d, sent: N(seriesByDay.get(d)?.sent), received: N(seriesByDay.get(d)?.received) }));

      // Phễu theo trạng thái thật (thứ tự + màu từ bảng statuses).
      const countByStatus = new Map(statusGroups.map((g) => [g.statusId, g._count]));
      const funnel = statuses.map((s) => ({ status: s.name, color: s.color, count: N(countByStatus.get(s.id)) }));

      // Top sale (5): khách mới, tin gửi, chốt trong kỳ.
      const users = await prisma.user.findMany({
        where: { orgId, isActive: true, ...staffUserWhere(scope) },
        select: { id: true, fullName: true, departmentMember: { select: { department: { select: { name: true } } } } },
      });
      const userIds = users.map((u) => u.id);
      const [newByUser, closedByUser, sentMap] = await Promise.all([
        prisma.contactAccess.groupBy({
          by: ['userId'],
          where: { orgId, userId: { in: userIds }, contact: { mergedInto: null, createdAt: { gte: p.start, lt: p.end } } },
          _count: true,
        }),
        prisma.contact.groupBy({
          by: ['statusChangedByUserId'],
          where: { orgId, mergedInto: null, statusId: { in: wonIds }, statusChangedAt: { gte: p.start, lt: p.end }, statusChangedByUserId: { in: userIds } },
          _count: true,
        }),
        sentByUser(nickIds, p.start, p.end),
      ]);
      const newMap = new Map(newByUser.map((r) => [r.userId, r._count]));
      const closedMap = new Map(closedByUser.map((r) => [r.statusChangedByUserId, r._count]));
      const topSales = users
        .map((u) => ({
          userId: u.id,
          name: u.fullName,
          deptName: u.departmentMember?.department?.name || 'Chưa phân phòng',
          newContacts: newMap.get(u.id) ?? 0,
          sent: sentMap.get(u.id) ?? 0,
          closed: closedMap.get(u.id) ?? 0,
        }))
        .filter((s) => s.newContacts + s.sent + s.closed > 0)
        .sort((a, b) => b.closed - a.closed || b.newContacts - a.newContacts || b.sent - a.sent)
        .slice(0, 5);

      // Nick cần chú ý (5): mất kết nối > dùng ≥ 90% trần gửi > uptime 7 ngày dưới 80%.
      const [uptimeMap, capOf] = await Promise.all([uptimeWindowBatch(nickIds, 7), loadDailyCaps(orgId)]);
      const nickRisk = await Promise.all(nicks.map(async (n) => {
        const used = await zaloRateLimiter.getDailyCount(n.id, 'message');
        const cap = capOf(n.id, 'message');
        const quotaPct = cap > 0 ? round1((used / cap) * 100) : 0;
        const uptime7d = uptimeMap.get(n.id)?.uptimePct ?? 0;
        const risk = n.status !== 'connected' ? 'disconnect' : quotaPct >= 90 ? 'quota' : uptime7d < 80 ? 'uptime' : 'ok';
        return { id: n.id, name: n.name, ownerName: n.ownerName, status: n.status, statusLabel: NICK_STATUS_LABEL[n.status] ?? n.status, quotaPct, uptime7d, risk };
      }));
      const RISK_RANK: Record<string, number> = { disconnect: 0, quota: 1, uptime: 2, ok: 3 };
      const riskNicks = nickRisk
        .filter((n) => n.risk !== 'ok')
        .sort((a, b) => RISK_RANK[a.risk] - RISK_RANK[b.risk] || b.quotaPct - a.quotaPct || a.uptime7d - b.uptime7d)
        .slice(0, 5);

      return {
        from: p.from,
        to: p.to,
        kpis: {
          totalContacts,
          newContacts,
          newContactsDelta: newContacts - newPrev,
          nicksOnline,
          nicksTotal: nicks.length,
          nicksNeedRelogin: nicks.length - nicksOnline,
          msgToday,
          apptToday,
          apptDone,
          closeRate,
          closeRateDelta: round1(closeRate - prevCloseRate),
          friendAcceptRate: pctOf(friendAccepted, friendSent),
          friendInviteSent: friendSent,
          friendInviteAccepted: friendAccepted,
        },
        msgSeries,
        funnel,
        topSales,
        riskNicks,
      };
    } catch (err) {
      logger.error('[reports] Overview error:', err);
      return reply.status(500).send({ error: 'Failed to fetch overview report' });
    }
  });

  // ───────────────────────────────────────────────────────────────────────
  // Vận hành Nick Zalo
  // ───────────────────────────────────────────────────────────────────────
  app.get('/api/v1/reports/nick-fleet', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const scope = await reportScope(request, reply);
      if (!scope) return;
      const { orgId } = request.user!;
      const q = request.query as QueryParams;
      const p = vnPeriod(q.from, q.to, 30);
      const nicks = await nicksInScope(orgId, scope);
      const ids = nicks.map((n) => n.id);
      const days7 = vnLastDays(7);
      const start7 = vnDayStart(days7[0])!;
      const now = new Date();

      const [sentToday, friendRows, phoneRows, uptimeMap, logs7, capOf] = await Promise.all([
        sentTodayByNick(ids),
        prisma.friendshipAttempt.groupBy({
          by: ['zaloAccountId', 'state'],
          where: { zaloAccountId: { in: ids }, sentAt: { gte: p.start, lt: p.end } },
          _count: true,
        }),
        prisma.phoneSearchEvent.groupBy({
          by: ['accountId', 'result'],
          where: { accountId: { in: ids }, occurredAt: { gte: p.start, lt: p.end } },
          _count: true,
        }),
        uptimeWindowBatch(ids, 7),
        prisma.zaloAccountStatusLog.findMany({
          where: { accountId: { in: ids }, status: 'connected', startedAt: { lt: now }, OR: [{ endedAt: null }, { endedAt: { gt: start7 } }] },
          select: { accountId: true, startedAt: true, endedAt: true },
        }),
        loadDailyCaps(orgId),
      ]);

      const friendSent = new Map<string, number>();
      const friendAccepted = new Map<string, number>();
      for (const r of friendRows) {
        friendSent.set(r.zaloAccountId, (friendSent.get(r.zaloAccountId) ?? 0) + r._count);
        if (r.state === 'accepted') friendAccepted.set(r.zaloAccountId, (friendAccepted.get(r.zaloAccountId) ?? 0) + r._count);
      }
      const phoneFound = new Map<string, number>();
      const phoneDecided = new Map<string, number>();
      for (const r of phoneRows) {
        if (r.result !== 'found_zalo' && r.result !== 'no_zalo') continue; // bỏ lần tra lỗi
        phoneDecided.set(r.accountId, (phoneDecided.get(r.accountId) ?? 0) + r._count);
        if (r.result === 'found_zalo') phoneFound.set(r.accountId, (phoneFound.get(r.accountId) ?? 0) + r._count);
      }

      // Bộ đếm giới hạn SDK hôm nay (ngày UTC của bộ giới hạn — đặt lại lúc 7h sáng giờ VN).
      const usage = await Promise.all(ids.map(async (id) => [id, await zaloRateLimiter.getAllDailyCounts(id)] as const));
      const usageByNick = new Map(usage);
      const catUsed = new Map<string, number>();
      const catCap = new Map<string, number>();
      const alerts: Array<{ level: 'danger' | 'warn'; text: string }> = [];

      const rows = nicks.map((n) => {
        const counts = usageByNick.get(n.id) ?? {};
        let worst: { cat: string; pct: number } | null = null;
        for (const cat of ALL_CATEGORIES) {
          const used = N(counts[cat]);
          const cap = capOf(n.id, cat as OpCategory);
          catUsed.set(cat, (catUsed.get(cat) ?? 0) + used);
          catCap.set(cat, (catCap.get(cat) ?? 0) + cap);
          const pct = cap > 0 ? (used / cap) * 100 : 0;
          if (!worst || pct > worst.pct) worst = { cat, pct };
        }
        if (worst && worst.pct >= 90) {
          alerts.push({ level: 'warn', text: `${n.name} đã dùng ${Math.round(worst.pct)}% giới hạn "${SDK_CATEGORY_LABEL[worst.cat] ?? worst.cat}" hôm nay` });
        }
        const sent = friendSent.get(n.id) ?? 0;
        const decided = phoneDecided.get(n.id) ?? 0;
        return {
          id: n.id,
          name: n.name,
          ownerName: n.ownerName,
          status: n.status,
          statusLabel: NICK_STATUS_LABEL[n.status] ?? n.status,
          uptime7d: uptimeMap.get(n.id)?.uptimePct ?? 0,
          msgUser: sentToday.get(n.id) ?? 0,
          friendSent: sent,
          friendAcceptPct: pctOf(friendAccepted.get(n.id) ?? 0, sent),
          sdkUsed: N(counts.message),
          sdkCap: capOf(n.id, 'message'),
          phoneFoundPct: decided > 0 ? pctOf(phoneFound.get(n.id) ?? 0, decided) : null,
        };
      });

      const online = nicks.filter((n) => n.status === 'connected').length;
      const needRelogin = nicks.length - online;
      if (needRelogin > 0) alerts.unshift({ level: 'danger', text: `${needRelogin} nick mất kết nối — cần đăng nhập lại` });

      // Lưới online 7 ngày: ngày VN nào có lúc kết nối.
      const uptimeHeat = nicks.map((n) => {
        const mine = logs7.filter((l) => l.accountId === n.id);
        return {
          nickId: n.id,
          name: n.name,
          days: days7.map((d) => {
            const s = vnDayStart(d)!.getTime();
            const e = s + DAY_MS;
            return mine.some((l) => l.startedAt.getTime() < e && (l.endedAt ?? now).getTime() > s);
          }),
        };
      });

      const sdkByCategory = ALL_CATEGORIES
        .map((cat) => ({ key: cat, category: SDK_CATEGORY_LABEL[cat] ?? cat, used: catUsed.get(cat) ?? 0, usedPct: pctOf(catUsed.get(cat) ?? 0, catCap.get(cat) ?? 0) }))
        .filter((c) => c.used > 0)
        .sort((a, b) => b.usedPct - a.usedPct);

      const totalFriendSent = [...friendSent.values()].reduce((a, b) => a + b, 0);
      const totalFriendAccepted = [...friendAccepted.values()].reduce((a, b) => a + b, 0);
      const totalPhoneDecided = [...phoneDecided.values()].reduce((a, b) => a + b, 0);
      const totalPhoneFound = [...phoneFound.values()].reduce((a, b) => a + b, 0);
      const avg = (xs: number[]) => (xs.length ? round1(xs.reduce((a, b) => a + b, 0) / xs.length) : 0);

      return {
        from: p.from,
        to: p.to,
        kpis: {
          total: nicks.length,
          online,
          needRelogin,
          uptimeTeamAvg: avg(rows.map((r) => r.uptime7d)),
          friendAcceptAvg: pctOf(totalFriendAccepted, totalFriendSent),
          sdkUsedAvgPct: avg(rows.map((r) => (r.sdkCap > 0 ? (r.sdkUsed / r.sdkCap) * 100 : 0))),
          phoneFoundPct: pctOf(totalPhoneFound, totalPhoneDecided),
        },
        alerts,
        nicks: rows,
        uptimeHeat,
        days: days7,
        sdkByCategory,
      };
    } catch (err) {
      logger.error('[reports] Nick-fleet error:', err);
      return reply.status(500).send({ error: 'Failed to fetch nick-fleet report' });
    }
  });

  // ───────────────────────────────────────────────────────────────────────
  // Hiệu suất Sale & Team
  // ───────────────────────────────────────────────────────────────────────
  app.get('/api/v1/reports/sales-performance', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const scope = await reportScope(request, reply);
      if (!scope) return;
      const { orgId } = request.user!;
      const q = request.query as QueryParams;
      const p = vnPeriod(q.from, q.to, 30);
      const wonIds = idsOrNone(await getWonStatusIds(orgId));

      const users = await prisma.user.findMany({
        where: { orgId, isActive: true, ...staffUserWhere(scope) },
        select: { id: true, fullName: true, departmentMember: { select: { department: { select: { id: true, name: true } } } } },
      });
      const userIds = users.map((u) => u.id);
      const scopeNicks = await nicksInScope(orgId, scope);
      const nickIds = scopeNicks.map((n) => n.id);
      const nickOwnerIds = new Set(scopeNicks.map((n) => n.ownerUserId).filter(Boolean));

      const [contactRows, apptRows, closedRows, sentMap, resp] = await Promise.all([
        prisma.contactAccess.groupBy({ by: ['userId'], where: { orgId, userId: { in: userIds }, contact: { mergedInto: null } }, _count: true }),
        prisma.appointment.groupBy({
          by: ['assignedUserId', 'status'],
          where: { orgId, assignedUserId: { in: userIds }, appointmentDate: { gte: p.start, lt: p.end } },
          _count: true,
        }),
        prisma.contact.groupBy({
          by: ['statusChangedByUserId'],
          where: { orgId, mergedInto: null, statusId: { in: wonIds }, statusChangedAt: { gte: p.start, lt: p.end }, statusChangedByUserId: { in: userIds } },
          _count: true,
        }),
        sentByUser(nickIds, p.start, p.end),
        responseStats(nickIds, p.start, p.end),
      ]);
      const contactsMap = new Map(contactRows.map((r) => [r.userId, r._count]));
      const closedMap = new Map(closedRows.map((r) => [r.statusChangedByUserId, r._count]));
      const apptDoneMap = new Map<string, number>();
      const apptNoShowMap = new Map<string, number>();
      for (const r of apptRows) {
        if (!r.assignedUserId) continue;
        if (r.status === 'completed') apptDoneMap.set(r.assignedUserId, r._count);
        if (r.status === 'no_show') apptNoShowMap.set(r.assignedUserId, r._count);
      }

      const sales = users.map((u) => {
        const closed = closedMap.get(u.id) ?? 0;
        const apptDone = apptDoneMap.get(u.id) ?? 0;
        return {
          userId: u.id,
          name: u.fullName,
          deptName: u.departmentMember?.department?.name || 'Chưa phân phòng',
          contacts: contactsMap.get(u.id) ?? 0,
          sent: sentMap.get(u.id) ?? 0,
          avgResponseMin: round1(resp.byUser.get(u.id)?.avg24 ?? 0),
          responses: resp.byUser.get(u.id)?.n24 ?? 0,
          apptDone,
          apptNoShow: apptNoShowMap.get(u.id) ?? 0,
          closed,
          score: closed * 10 + apptDone * 2,
        };
      })
        // Ẩn người không giữ nick và không có số liệu (vd chủ/admin chỉ quản lý).
        .filter((s) => nickOwnerIds.has(s.userId) || s.contacts + s.sent + s.apptDone + s.apptNoShow + s.closed > 0)
        .sort((a, b) => b.score - a.score || b.sent - a.sent);

      const active = sales.filter((s) => s.sent > 0);
      const withContacts = sales.filter((s) => s.contacts > 0);
      const totalSent = sales.reduce((a, s) => a + s.sent, 0);

      // Theo phòng ban — Tổng KH đếm khách KHÁC NHAU của thành viên phòng.
      const deptGroups = new Map<string, { name: string; memberIds: string[] }>();
      const shownIds = new Set(sales.map((x) => x.userId));
      for (const u of users.filter((x) => shownIds.has(x.id))) {
        const key = u.departmentMember?.department?.id ?? 'none';
        const name = u.departmentMember?.department?.name ?? 'Chưa phân phòng';
        const g = deptGroups.get(key) ?? { name, memberIds: [] };
        g.memberIds.push(u.id);
        deptGroups.set(key, g);
      }
      const byDept = await Promise.all([...deptGroups.values()].map(async (g) => {
        const contacts = await prisma.contact.count({ where: { orgId, mergedInto: null, contactAccess: { some: { userId: { in: g.memberIds } } } } });
        const memberSales = sales.filter((s) => g.memberIds.includes(s.userId));
        const closed = memberSales.reduce((a, s) => a + s.closed, 0);
        return {
          deptName: g.name,
          contacts,
          sent: memberSales.reduce((a, s) => a + s.sent, 0),
          closed,
          closeRate: pctOf(closed, contacts),
        };
      }));
      byDept.sort((a, b) => b.closed - a.closed || b.contacts - a.contacts);

      const labels = ['<5p', '5-15p', '15-30p', '30-60p', '>1h'];
      return {
        from: p.from,
        to: p.to,
        kpis: {
          activeSales: active.length,
          totalSales: sales.length,
          avgSentPerSale: active.length > 0 ? Math.round(totalSent / active.length) : 0,
          avgResponseMin: resp.overallAvg,
          avgCloseRate: withContacts.length
            ? round1(withContacts.reduce((a, s) => a + (s.closed / s.contacts) * 100, 0) / withContacts.length)
            : 0,
        },
        sales,
        byDept,
        responseBuckets: labels.map((label, i) => ({ label, count: resp.buckets[i] })),
      };
    } catch (err) {
      logger.error('[reports] Sales-performance error:', err);
      return reply.status(500).send({ error: 'Failed to fetch sales-performance report' });
    }
  });

  // ───────────────────────────────────────────────────────────────────────
  // Engagement & tương tác khách (cửa sổ cố định 28 ngày VN)
  // ───────────────────────────────────────────────────────────────────────
  app.get('/api/v1/reports/engagement', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const scope = await reportScope(request, reply);
      if (!scope) return;
      const { orgId } = request.user!;
      const windowStart = engagementWindowStart();
      const contactWhere: Prisma.ContactWhereInput = { orgId, mergedInto: null, ...staffContactWhere(scope) };
      const dailyWhere: Prisma.ContactEngagementDailyWhereInput = {
        orgId,
        date: { gte: windowStart },
        ...(scope.all ? {} : { contact: staffContactWhere(scope) }),
      };

      const [patternGroups, ciTrue, ciTotal, interAgg, intensityGroups] = await Promise.all([
        prisma.contact.groupBy({ by: ['engagementPattern'], where: { ...contactWhere, engagementPattern: { not: null } }, _count: true }),
        prisma.contactEngagementDaily.count({ where: { ...dailyWhere, customerInitiated: true } }),
        prisma.contactEngagementDaily.count({ where: dailyWhere }),
        prisma.contactEngagementDaily.aggregate({
          where: dailyWhere,
          _sum: { inboundMsgCount: true, outboundMsgCount: true, reactionCount: true, voiceMsgCount: true, callCount: true },
        }),
        prisma.contactEngagementDaily.groupBy({
          by: ['contactId'],
          where: dailyWhere,
          _sum: { dailyIntensity: true },
          orderBy: { _sum: { dailyIntensity: 'desc' } },
          take: 15,
        }),
      ]);

      const countOf = (names: string[]) =>
        patternGroups.filter((g) => names.includes(g.engagementPattern ?? '')).reduce((a, g) => a + g._count, 0);
      const patternDist = patternGroups
        .filter((g) => g.engagementPattern && g.engagementPattern !== 'noise')
        .map((g) => ({ pattern: g.engagementPattern as string, count: g._count }));

      // Heatmap: 15 khách tương tác nhiều nhất, 28 ô ngày (cũ → mới).
      const topIds = intensityGroups.map((g) => g.contactId);
      const [heatContacts, dailyRows] = await Promise.all([
        prisma.contact.findMany({ where: { id: { in: idsOrNone(topIds) } }, select: { id: true, fullName: true, crmName: true } }),
        prisma.contactEngagementDaily.findMany({
          where: { orgId, contactId: { in: idsOrNone(topIds) }, date: { gte: windowStart } },
          select: { contactId: true, date: true, dailyIntensity: true },
        }),
      ]);
      const nameOf = new Map(heatContacts.map((c) => [c.id, c.crmName || c.fullName || 'Không tên']));
      const bucket = (v: number) => (v <= 0 ? 0 : v <= 20 ? 1 : v <= 40 ? 2 : v <= 60 ? 3 : v <= 80 ? 4 : 5);
      const dayIndex = new Map<string, number>();
      for (let i = 0; i < ENGAGEMENT_WINDOW_DAYS; i++) {
        dayIndex.set(new Date(windowStart.getTime() + i * DAY_MS).toISOString().slice(0, 10), i);
      }
      const cells = new Map<string, number[]>(topIds.map((id) => [id, new Array(ENGAGEMENT_WINDOW_DAYS).fill(0)]));
      for (const r of dailyRows) {
        const idx = dayIndex.get(r.date.toISOString().slice(0, 10));
        if (idx === undefined) continue;
        const arr = cells.get(r.contactId);
        if (arr) arr[idx] = bucket(N(r.dailyIntensity));
      }
      const heatmap = topIds.map((id) => ({ contactId: id, name: nameOf.get(id) ?? 'Không tên', cells: cells.get(id)! }));

      const interactionTypes = {
        inbound: N(interAgg._sum.inboundMsgCount),
        outbound: N(interAgg._sum.outboundMsgCount),
        reaction: N(interAgg._sum.reactionCount),
        voiceCall: N(interAgg._sum.voiceMsgCount) + N(interAgg._sum.callCount),
      };

      // Cần cứu: Nguội/Lạnh, khách ưu tiên cao lên trước; "Im lặng" từ tin cuối của khách.
      const now = Date.now();
      const coolingContacts = await prisma.contact.findMany({
        where: { ...contactWhere, engagementPattern: { in: ['cooling', 'cold'] } },
        orderBy: [{ priorityScore: { sort: 'desc', nulls: 'last' } }, { leadScore: 'desc' }],
        take: 5,
        select: { id: true, fullName: true, crmName: true, leadScore: true, lastInboundAt: true, engagementPattern: true },
      });
      const cooling = coolingContacts.map((c) => ({
        contactId: c.id,
        name: c.crmName || c.fullName || 'Không tên',
        pattern: c.engagementPattern,
        silentDays: c.lastInboundAt ? Math.max(0, Math.floor((now - c.lastInboundAt.getTime()) / DAY_MS)) : null,
        score: N(c.leadScore),
      }));

      // Nên đẩy: Nóng/Bền theo điểm khách; "Tín hiệu mua" = quy tắc Ý định mua (cộng) gần nhất.
      const hotContacts = await prisma.contact.findMany({
        where: { ...contactWhere, engagementPattern: { in: ['hot', 'champion'] } },
        orderBy: { leadScore: 'desc' },
        take: 5,
        select: { id: true, fullName: true, crmName: true, leadScore: true, engagementPattern: true, aggregateBreakdown: true },
      });
      const lastIntentSignal = (bd: unknown): string | null => {
        const sigs = (bd as { signals?: Array<{ dimension?: string; delta?: number; label?: string }> } | null)?.signals;
        if (!Array.isArray(sigs)) return null;
        return sigs.find((s) => s.dimension === 'intent' && N(s.delta) > 0)?.label ?? null;
      };
      const hot = hotContacts.map((c) => ({
        contactId: c.id,
        name: c.crmName || c.fullName || 'Không tên',
        pattern: c.engagementPattern,
        signal: lastIntentSignal(c.aggregateBreakdown),
        score: N(c.leadScore),
      }));

      return {
        windowDays: ENGAGEMENT_WINDOW_DAYS,
        kpis: {
          hotCount: countOf(['hot', 'champion']),
          coolingCount: countOf(['cooling', 'cold']),
          customerInitiatedPct: pctOf(ciTrue, ciTotal),
          avgInteractionsPerDay: round1((interactionTypes.inbound + interactionTypes.outbound + interactionTypes.reaction) / ENGAGEMENT_WINDOW_DAYS),
        },
        heatmap,
        patternDist,
        noiseCount: countOf(['noise']),
        cooling,
        hot,
        interactionTypes,
      };
    } catch (err) {
      logger.error('[reports] Engagement error:', err);
      return reply.status(500).send({ error: 'Failed to fetch engagement report' });
    }
  });

  // ───────────────────────────────────────────────────────────────────────
  // Audit & sức khoẻ hệ thống
  // ───────────────────────────────────────────────────────────────────────
  app.get('/api/v1/reports/audit', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const scope = await reportScope(request, reply);
      if (!scope) return;
      const { orgId } = request.user!;
      const { today } = vnDayRange();
      const last24h = new Date(Date.now() - DAY_MS);
      const nickIds = (await nicksInScope(orgId, scope)).map((n) => n.id);
      // Trưởng phòng: chỉ thao tác của người trong phòng; quản trị: mọi thao tác (kể cả hệ thống).
      const activityWhere: Prisma.ActivityLogWhereInput = { orgId, ...(scope.all ? {} : { userId: { in: scope.userIds } }) };

      const [changesToday, nickDisconnect24h, activityRows, disconnectRows, beats, groupScan, labelQueue] = await Promise.all([
        prisma.activityLog.count({ where: { ...activityWhere, createdAt: { gte: today } } }),
        prisma.zaloAccountStatusLog.count({ where: { orgId, accountId: { in: nickIds }, status: 'disconnected', startedAt: { gte: last24h } } }),
        prisma.activityLog.findMany({
          where: activityWhere,
          orderBy: { createdAt: 'desc' },
          take: 20,
          select: {
            id: true, createdAt: true, actorType: true, botName: true, systemSource: true,
            category: true, action: true, entityType: true, entityId: true, user: { select: { fullName: true } },
          },
        }),
        prisma.zaloAccountStatusLog.findMany({
          where: { orgId, accountId: { in: nickIds }, status: 'disconnected', startedAt: { gte: last24h } },
          orderBy: { startedAt: 'desc' },
          take: 50,
          select: { startedAt: true, endedAt: true, reason: true, account: { select: { displayName: true } } },
        }),
        readCronBeats(),
        import('../zalo/group-scan-queue.js').then((m) => m.getGroupScanQueueCounts()),
        import('../tags/zalo-label-queue.js').then((m) => m.getZaloLabelQueueCounts()),
      ]);

      const nowMs = Date.now();
      const cronJobs = CRON_DEFS.map((def) => {
        const beat = beats.get(def.key);
        const h = cronHealth(def, beat, nowMs);
        return {
          key: def.key,
          name: def.label,
          state: h.state,
          ok: h.state === 'ok' || h.state === 'pending',
          lastRunMinAgo: h.lastRunMinAgo,
          error: beat && !beat.ok ? beat.error ?? null : null,
        };
      });
      const queues = [
        { name: 'Quét nhóm', counts: groupScan },
        { name: 'Đồng bộ nhãn Zalo', counts: labelQueue },
      ]
        .filter((qq) => qq.counts)
        .map((qq) => ({
          name: qq.name,
          depth: N(qq.counts!.waiting) + N(qq.counts!.delayed),
          active: N(qq.counts!.active),
          failed: N(qq.counts!.failed),
        }));

      const disconnects = disconnectRows.map((d) => ({
        ts: d.startedAt.toISOString(),
        nickName: d.account?.displayName || '',
        reason: d.reason || '',
        downMinutes: Math.round(((d.endedAt ?? new Date()).getTime() - d.startedAt.getTime()) / 60000),
        ongoing: !d.endedAt,
      }));

      return {
        kpis: {
          changesToday,
          cronOk: cronJobs.filter((c) => c.ok).length,
          cronTotal: cronJobs.length,
          queueWaiting: queues.reduce((a, qq) => a + qq.depth, 0),
          nickDisconnect24h,
        },
        systemHealth: {
          cronJobs,
          queues,
          failedJobs: cronJobs.filter((c) => c.state === 'failed'),
        },
        activity: activityRows.map((a) => ({
          id: a.id,
          ts: a.createdAt.toISOString(),
          actorName: a.user?.fullName || a.botName || a.systemSource || 'Hệ thống',
          actorType: a.actorType,
          isBot: a.actorType !== 'user',
          category: a.category,
          action: a.action,
          entityType: a.entityType,
          entityId: a.entityId,
        })),
        disconnects,
      };
    } catch (err) {
      logger.error('[reports] Audit error:', err);
      return reply.status(500).send({ error: 'Failed to fetch audit report' });
    }
  });

  // ───────────────────────────────────────────────────────────────────────
  // Mức độ dùng CRM của sale (anh chốt 2026-06-17): thời gian dùng/ngày (ƯỚC TÍNH từ nhịp thao
  // tác ActivityLog), module dùng nhiều, xếp hạng dùng CRM HIỆU QUẢ = kết quả ÷ giờ dùng.
  // 2026-11-13: "chốt" theo status_changed_by_user_id; phạm vi theo viewer-scope.
  // ───────────────────────────────────────────────────────────────────────
  app.get('/api/v1/reports/crm-usage', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const scope = await reportScope(request, reply);
      if (!scope) return;
      const { orgId } = request.user!;
      const q = request.query as QueryParams;
      const p = vnPeriod(q.from, q.to, 30);
      const { start, end } = p;
      const { today: todayStart } = vnDayRange();

      // category → tên module hiển thị. security/system/admin = phụ trợ (vẫn tính giờ, không là "module chính").
      const MODULE_MAP: Record<string, string> = {
        customer_info: 'Khách hàng', tags_crm: 'Gắn thẻ', status_care: 'Trạng thái & Chăm sóc',
        appointment: 'Lịch hẹn', interaction: 'Tương tác', score: 'Chấm điểm', tags_zalo: 'Nhãn Zalo',
        automation: 'Tự động', security: 'Đăng nhập', system: 'Hệ thống', admin: 'Quản trị',
      };
      const AUX = new Set(['security', 'system', 'admin']);

      const users = await prisma.user.findMany({
        where: { orgId, isActive: true, ...staffUserWhere(scope) },
        select: { id: true, fullName: true, departmentMember: { select: { department: { select: { name: true } } } } },
      });
      const userMap = new Map(users.map((u) => [u.id, {
        name: u.fullName || '—', deptName: u.departmentMember?.department?.name || 'Chưa phân phòng',
      }]));
      const saleIds = users.map((u) => u.id);
      const wonIds = idsOrNone(await getWonStatusIds(orgId));
      const nickIds = (await nicksInScope(orgId, scope)).map((n) => n.id);

      const periodMs = end.getTime() - start.getTime();
      const prevStart = new Date(start.getTime() - periodMs);
      const [events, prevEvents, closedRows, apptDoneRows, sentMap, apptGroups, repliedGroups] = await Promise.all([
        saleIds.length === 0 ? Promise.resolve([] as Array<{ userId: string | null; category: string | null; createdAt: Date }>) : prisma.activityLog.findMany({
          where: { orgId, actorType: 'user', userId: { in: saleIds }, createdAt: { gte: start, lt: end } },
          select: { userId: true, category: true, createdAt: true },
          orderBy: { createdAt: 'asc' },
          take: 100000,
        }),
        saleIds.length === 0 ? Promise.resolve([] as Array<{ userId: string | null; createdAt: Date }>) : prisma.activityLog.findMany({
          where: { orgId, actorType: 'user', userId: { in: saleIds }, createdAt: { gte: prevStart, lt: start } },
          select: { userId: true, createdAt: true },
          orderBy: { createdAt: 'asc' },
          take: 100000,
        }),
        prisma.contact.groupBy({
          by: ['statusChangedByUserId'],
          where: { orgId, mergedInto: null, statusId: { in: wonIds }, statusChangedAt: { gte: start, lt: end }, statusChangedByUserId: { in: saleIds } },
          _count: true,
        }),
        prisma.appointment.groupBy({
          by: ['assignedUserId'],
          where: { orgId, assignedUserId: { in: saleIds }, status: 'completed', appointmentDate: { gte: start, lt: end } },
          _count: true,
        }),
        sentByUser(nickIds, start, end),
        prisma.appointment.groupBy({ by: ['assignedUserId'], where: { orgId, assignedUserId: { in: saleIds }, appointmentDate: { gte: start, lt: end } }, _count: true }),
        // KH phản hồi: khách của từng người có tin đến trong kỳ.
        prisma.contactAccess.groupBy({
          by: ['userId'],
          where: { orgId, userId: { in: saleIds }, contact: { mergedInto: null, lastInboundAt: { gte: start, lt: end } } },
          _count: true,
        }),
      ]);
      const closedMap = new Map(closedRows.map((r) => [r.statusChangedByUserId, r._count]));
      const apptDoneMap = new Map(apptDoneRows.map((r) => [r.assignedUserId, r._count]));
      const apptBySale = new Map(apptGroups.map((g) => [g.assignedUserId, g._count]));
      const repliedBySale = new Map(repliedGroups.map((g) => [g.userId, g._count]));

      // Gom theo sale theo NGÀY (giờ VN); sessionize TỪNG NGÀY (phiên không vắt nửa đêm).
      const TZ = 7 * 3600_000, GAP = 30 * 60_000, FLOOR = 5 * 60_000;
      const dayKey = (ms: number) => new Date(ms + TZ).toISOString().slice(0, 10);
      function dayActiveMs(ts: number[]): number {
        if (!ts.length) return 0;
        let ms = 0, sStart = ts[0], prev = ts[0];
        for (let i = 1; i < ts.length; i++) {
          if (ts[i] - prev > GAP) { ms += Math.max(FLOOR, prev - sStart); sStart = ts[i]; }
          prev = ts[i];
        }
        return ms + Math.max(FLOOR, prev - sStart);
      }

      const perUser = new Map<string, { byDay: Map<string, number[]>; cats: Map<string, number> }>();
      const moduleTotals = new Map<string, number>();
      const heat = new Map<string, number>();
      let heatMax = 0;
      for (const e of events) {
        if (!e.userId) continue;
        let u = perUser.get(e.userId);
        if (!u) { u = { byDay: new Map(), cats: new Map() }; perUser.set(e.userId, u); }
        const ms = e.createdAt.getTime();
        const dk = dayKey(ms);
        const arr = u.byDay.get(dk); if (arr) arr.push(ms); else u.byDay.set(dk, [ms]);
        const cat = e.category || 'system';
        u.cats.set(cat, (u.cats.get(cat) || 0) + 1);
        if (!AUX.has(cat)) moduleTotals.set(cat, (moduleTotals.get(cat) || 0) + 1);
        const local = new Date(ms + TZ);
        const hk = `${(local.getUTCDay() + 6) % 7}-${local.getUTCHours()}`; // d: 0=T2..6=CN
        const hv = (heat.get(hk) || 0) + 1; heat.set(hk, hv); if (hv > heatMax) heatMax = hv;
      }

      const dayList: string[] = [];
      for (let t = start.getTime(); t < end.getTime(); t += DAY_MS) dayList.push(dayKey(t));

      let totalActions = 0;
      const bySaleRaw = saleIds.map((uid) => {
        const u = perUser.get(uid);
        const info = userMap.get(uid)!;
        let actions = 0, activeMs = 0;
        const dayMs = new Map<string, number>();
        for (const [dk, ts] of (u?.byDay ?? new Map<string, number[]>())) {
          actions += ts.length;
          const m = dayActiveMs(ts.sort((a, b) => a - b));
          dayMs.set(dk, m); activeMs += m;
        }
        totalActions += actions;
        const activeDays = dayMs.size;
        const activeHours = Math.round((activeMs / 3600_000) * 10) / 10;
        const avgActiveMinPerDay = activeDays > 0 ? Math.round(activeMs / 60_000 / activeDays) : 0;
        let topModule = '—', topN = 0;
        for (const [cat, n] of (u?.cats ?? new Map<string, number>())) {
          if (AUX.has(cat)) continue;
          if (n > topN) { topN = n; topModule = MODULE_MAP[cat] || cat; }
        }
        const closed = closedMap.get(uid) ?? 0;
        const apptDone = apptDoneMap.get(uid) ?? 0;
        const results = closed + apptDone * 0.5;
        const effRaw = activeHours > 0 ? results / Math.max(activeHours, 0.5) : 0;
        const closesPerHour = activeHours > 0 ? Math.round((results / activeHours) * 100) / 100 : 0;
        return {
          userId: uid, name: info.name, deptName: info.deptName,
          activeDays, avgActiveMinPerDay, activeHours, actions, topModule,
          results, closed, apptDone, closesPerHour, effRaw, dayMs,
        };
      }).filter((s) => s.actions > 0);

      const maxEff = Math.max(0.0001, ...bySaleRaw.map((s) => s.effRaw));
      const bySale = bySaleRaw
        .map(({ effRaw, dayMs, ...s }) => ({ ...s, effScore: Math.round((effRaw / maxEff) * 100) }))
        .sort((a, b) => b.effScore - a.effScore || b.results - a.results);

      const PALETTE = ['#1786be', '#7a4fb0', '#b0734f', '#4fb09a', '#b04f6e', '#5b8def', '#d39237', '#157f3c'];
      const dailySeries = [...bySaleRaw].sort((a, b) => b.activeHours - a.activeHours).slice(0, 8).map((s, i) => ({
        userId: s.userId, name: s.name, color: PALETTE[i % PALETTE.length],
        points: dayList.map((d) => ({ date: d, min: Math.round((s.dayMs.get(d) || 0) / 60_000) })),
      }));

      const hourHeat = {
        max: heatMax,
        cells: Array.from(heat.entries()).map(([k, count]) => {
          const [d, h] = k.split('-').map(Number); return { d, h, count };
        }),
      };

      const funnel = bySaleRaw.map((s) => ({
        userId: s.userId, name: s.name,
        sent: sentMap.get(s.userId) || 0,
        replied: repliedBySale.get(s.userId) || 0,
        appts: apptBySale.get(s.userId) || 0,
        closed: s.closed,
      })).sort((a, b) => b.sent - a.sent).slice(0, 8);

      const prevPerUser = new Map<string, Map<string, number[]>>();
      for (const e of prevEvents) {
        if (!e.userId) continue;
        let m = prevPerUser.get(e.userId); if (!m) { m = new Map(); prevPerUser.set(e.userId, m); }
        const ms = e.createdAt.getTime(); const dk = dayKey(ms);
        const arr = m.get(dk); if (arr) arr.push(ms); else m.set(dk, [ms]);
      }
      const compare = bySaleRaw.map((s) => {
        let pAct = 0, pMs = 0, pDays = 0;
        for (const [, ts] of (prevPerUser.get(s.userId) ?? new Map<string, number[]>())) {
          pAct += ts.length; pMs += dayActiveMs(ts.sort((a, b) => a - b)); pDays++;
        }
        const prevAvgMin = pDays > 0 ? Math.round(pMs / 60_000 / pDays) : 0;
        return {
          userId: s.userId, name: s.name,
          actions: s.actions, prevActions: pAct, dActions: s.actions - pAct,
          avgMin: s.avgActiveMinPerDay, prevAvgMin, dAvgMin: s.avgActiveMinPerDay - prevAvgMin,
        };
      }).sort((a, b) => b.actions - a.actions).slice(0, 10);

      const moduleTotalSum = Array.from(moduleTotals.values()).reduce((a, b) => a + b, 0) || 1;
      const moduleUsage = Array.from(moduleTotals.entries())
        .map(([cat, n]) => ({ module: cat, label: MODULE_MAP[cat] || cat, actions: n, pct: Math.round((n / moduleTotalSum) * 1000) / 10 }))
        .sort((a, b) => b.actions - a.actions);

      const activeSalesToday = new Set(events.filter((e) => e.createdAt >= todayStart).map((e) => e.userId)).size;
      const withTime = bySale.filter((s) => s.activeDays > 0);
      const avgActiveMinPerDay = withTime.length > 0
        ? Math.round(withTime.reduce((a, s) => a + s.avgActiveMinPerDay, 0) / withTime.length) : 0;
      const topModule = moduleUsage[0]?.label || '—';

      return {
        from: p.from, to: p.to,
        kpis: { activeSalesToday, avgActiveMinPerDay, totalActions, topModule },
        bySale, moduleUsage, dailySeries, days: dayList, hourHeat, funnel, compare,
        note: 'Thời gian dùng là ƯỚC TÍNH từ nhịp thao tác trên CRM (chưa có tracking phiên chính xác).',
      };
    } catch (err) {
      logger.error('[reports] CRM-usage error:', err);
      return reply.status(500).send({ error: 'Failed to fetch CRM usage report' });
    }
  });
}
