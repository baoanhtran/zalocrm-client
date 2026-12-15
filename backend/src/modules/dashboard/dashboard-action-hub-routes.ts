// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * dashboard-action-hub-routes.ts — 3 tab Dashboard theo role.
 *   GET /dashboard/action-hub/me?asUserId=X  — "Việc của tôi"
 *   GET /dashboard/action-hub/team           — "Quản lý team"
 *   GET /dashboard/action-hub/system         — "Quản lý hệ thống" (owner/admin)
 *
 * 2026-11-13 — viết lại phần số liệu (user chốt 3A/4A/5A):
 *   - "của ai" theo viewer-scope.ts: nick/khách/lịch hẹn/chốt — thôi dùng assigned_user_id
 *     (khách vào từ Zalo không được gán nên mọi ô đếm theo nó luôn 0).
 *   - Trạng thái khách đọc status_id → bảng statuses; "Chốt" theo won-status.ts, "chốt trong
 *     kỳ" theo status_changed_at (trước đây tìm mã 'closed_won/chot/closed' của cột status cũ —
 *     mã không bao giờ có → luôn 0).
 *   - Bỏ Lead Pool + Phiên theo dõi (care_sessions không ai ghi ở bản Community).
 *
 * Privacy v2: KPI hội thoại tách {public, private} theo privacyMode của nick ('main' = riêng tư).
 * Nội dung tin nick riêng tư redact server-side (canSeeConversationContent) — ĐỪNG bỏ.
 * GET không ghi audit (anh chốt Q3 2026-05-29 — view spam).
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { Prisma } from '@prisma/client';
import { prisma } from '../../shared/database/prisma-client.js';
import { authMiddleware } from '../auth/auth-middleware.js';
import { logger } from '../../shared/utils/logger.js';
import { getOwnerScope } from '../rbac/owner-scope.js';
import { vnDayRange, vnMonthStart } from '../../shared/utils/vn-time.js';
import { unrepliedKpiWhere, urgentConversationWhere } from '../chat/unreplied-filter.js';
import { zaloPool } from '../zalo/zalo-pool.js';
import { zaloRateLimiter } from '../zalo/zalo-rate-limiter.js';
import { getEffectiveLimit } from '../zalo/sdk-limit-service.js';
import { getWonStatusIds, idsOrNone } from './won-status.js';
import {
  resolvePersonalScope,
  personalContactWhere,
  personalApptWhere,
  personalClosedByWhere,
  resolveStaffScope,
  staffUserWhere,
  staffContactWhere,
  staffApptWhere,
  type PersonalScope,
} from './viewer-scope.js';

const DAY_MS = 86_400_000;
/** Số nick tối đa hiện ở thẻ "Quota nick hôm nay" (chủ/admin có thể có ~100 nick). */
const QUOTA_NICK_LIMIT = 8;

interface PrivacySplit {
  public: number;
  private: number;
}

/** Cộng dồn count theo nick thành {public, private}. */
function splitByNick(rows: Array<{ zaloAccountId: string; _count: number }>, privateIds: Set<string>): PrivacySplit {
  const out: PrivacySplit = { public: 0, private: 0 };
  for (const r of rows) {
    if (privateIds.has(r.zaloAccountId)) out.private += r._count;
    else out.public += r._count;
  }
  return out;
}

/** Điều kiện SQL "khách thuộc phạm vi cá nhân" cho các truy vấn thô (alias bảng contacts = c). */
function personalContactSql(scope: PersonalScope): Prisma.Sql {
  return scope.contactAll
    ? Prisma.sql`TRUE`
    : Prisma.sql`EXISTS (SELECT 1 FROM contact_access ca WHERE ca.contact_id = c.id AND ca.user_id = ${scope.userId})`;
}

/**
 * RBAC xem-hộ: viewer == target → ok; owner/admin/view_all → ok; trưởng phòng → target thuộc
 * cây phòng ban; còn lại → 403.
 */
async function canViewUserDashboard(args: {
  viewerId: string;
  viewerOrgId: string;
  viewerRole: string;
  targetUserId: string;
}): Promise<boolean> {
  const { viewerId, viewerOrgId, viewerRole, targetUserId } = args;
  if (viewerId === targetUserId) return true;
  const scope = await getOwnerScope({ userId: viewerId, orgId: viewerOrgId, legacyRole: viewerRole, resource: 'contact' });
  if (scope.canViewAll) return true;
  return scope.visibleUserIds.includes(targetUserId);
}

type ApptRow = {
  id: string;
  title: string | null;
  appointmentDate: Date;
  appointmentTime: string | null;
  location: string | null;
  contact: { id: string; fullName: string | null; crmName: string | null } | null;
};
const APPT_SELECT = {
  id: true, title: true, appointmentDate: true, appointmentTime: true, location: true,
  contact: { select: { id: true, fullName: true, crmName: true } },
} as const;
const apptItem = (a: ApptRow) => ({
  id: a.id,
  title: a.title,
  appointmentDate: a.appointmentDate,
  appointmentTime: a.appointmentTime,
  location: a.location,
  contactId: a.contact?.id,
  contactName: a.contact?.crmName || a.contact?.fullName || null,
});

export async function dashboardActionHubRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);

  // ─── GET /dashboard/action-hub/me — "Việc của tôi" ───────────────────────
  app.get('/api/v1/dashboard/action-hub/me', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const viewer = request.user!;
      const orgId = viewer.orgId;
      const query = request.query as { asUserId?: string };
      const targetUserId = query.asUserId ?? viewer.id;

      const canView = await canViewUserDashboard({
        viewerId: viewer.id, viewerOrgId: orgId, viewerRole: viewer.role, targetUserId,
      });
      if (!canView) {
        return reply.status(403).send({ error: 'Bạn không có quyền xem dashboard của user này', code: 'DASHBOARD_FORBIDDEN' });
      }
      // Xem hộ → áp luật phạm vi theo role của NGƯỜI ĐƯỢC XEM.
      const target = targetUserId === viewer.id
        ? { id: viewer.id, role: viewer.role }
        : await prisma.user.findFirst({ where: { id: targetUserId, orgId }, select: { id: true, role: true } });
      if (!target) return reply.status(404).send({ error: 'User not found' });

      const scope = await resolvePersonalScope(target.id, orgId, target.role);
      const nickIds = scope.nickIds;
      const contactWhere: Prisma.ContactWhereInput = { orgId, mergedInto: null, ...personalContactWhere(scope) };
      const apptWhere: Prisma.AppointmentWhereInput = { orgId, ...personalApptWhere(scope) };
      const { today, tomorrow } = vnDayRange();
      const monthStart = vnMonthStart();
      const wonIds = await getWonStatusIds(orgId);

      const nicks = await prisma.zaloAccount.findMany({
        where: { id: { in: nickIds } },
        select: { id: true, displayName: true, privacyMode: true, ownerUserId: true },
      });
      const privateIds = new Set(nicks.filter((n) => n.privacyMode === 'main').map((n) => n.id));
      const sevenDaysAgo = new Date(Date.now() - 7 * DAY_MS);

      const [
        unrepliedRows, dormantRows, totalContacts, newContactsToday, closedThisMonth, todayAppointments,
        sentToday, repliedToday, newFriendsToday,
      ] = await Promise.all([
        prisma.conversation.groupBy({ by: ['zaloAccountId'], where: unrepliedKpiWhere(orgId, nickIds), _count: true }),
        // KH đình trệ: hội thoại 1-1 im > 7 ngày (nhóm Zalo không phải KH cần chăm — luật CRM 2026-05-29).
        prisma.conversation.groupBy({
          by: ['zaloAccountId'],
          where: { orgId, zaloAccountId: { in: nickIds }, threadType: 'user', deletedAt: null, contactId: { not: null }, lastMessageAt: { lt: sevenDaysAgo } },
          _count: true,
        }),
        prisma.contact.count({ where: contactWhere }),
        prisma.contact.count({ where: { ...contactWhere, createdAt: { gte: today, lt: tomorrow } } }),
        prisma.contact.count({
          where: { orgId, mergedInto: null, statusId: { in: idsOrNone(wonIds) }, statusChangedAt: { gte: monthStart }, ...personalClosedByWhere(scope) },
        }),
        prisma.appointment.count({ where: { ...apptWhere, appointmentDate: { gte: today, lt: tomorrow }, status: 'scheduled' } }),
        prisma.message.count({ where: { conversation: { zaloAccountId: { in: nickIds } }, senderType: 'self', isLocal: false, sentAt: { gte: today, lt: tomorrow } } }),
        prisma.message.count({ where: { conversation: { zaloAccountId: { in: nickIds } }, senderType: 'contact', isLocal: false, sentAt: { gte: today, lt: tomorrow } } }),
        prisma.friend.count({ where: { zaloAccountId: { in: nickIds }, becameFriendAt: { gte: today, lt: tomorrow } } }),
      ]);

      // 📊 Điểm số khách: "Ý định mua" = phần intent của điểm khách (aggregate_breakdown), TB trên
      // khách đã được chấm ít nhất một lần; "Tương tác 28 ngày" = engagement_score; "Ưu tiên cao" ≥ 70.
      const scopeSql = personalContactSql(scope);
      const intentExpr = Prisma.sql`CASE WHEN jsonb_typeof(c.aggregate_breakdown->'intent') = 'number' THEN (c.aggregate_breakdown->>'intent')::numeric ELSE 0 END`;
      const [scoreRow] = await prisma.$queryRaw<Array<{
        intent_avg: number | null; intent_hi: number; intent_mid: number;
        eng_avg: number | null; eng_hi: number; eng_mid: number; prio_hi: number;
      }>>`
        SELECT
          AVG(${intentExpr}) FILTER (WHERE c.aggregate_score_updated_at IS NOT NULL)::float AS intent_avg,
          COUNT(*) FILTER (WHERE ${intentExpr} >= 70)::int AS intent_hi,
          COUNT(*) FILTER (WHERE ${intentExpr} >= 40 AND ${intentExpr} < 70)::int AS intent_mid,
          AVG(c.engagement_score)::float AS eng_avg,
          COUNT(*) FILTER (WHERE c.engagement_score >= 70)::int AS eng_hi,
          COUNT(*) FILTER (WHERE c.engagement_score >= 40 AND c.engagement_score < 70)::int AS eng_mid,
          COUNT(*) FILTER (WHERE c.priority_score >= 70)::int AS prio_hi
        FROM contacts c
        WHERE c.org_id = ${orgId} AND c.merged_into IS NULL AND ${scopeSql}
      `;

      // 🏷️ Trạng thái khách (status_id → bảng statuses).
      const [statusGroups, statuses] = await Promise.all([
        prisma.contact.groupBy({ by: ['statusId'], where: contactWhere, _count: true }),
        prisma.status.findMany({ where: { orgId }, select: { id: true, name: true, color: true, order: true } }),
      ]);
      const statusById = new Map(statuses.map((s) => [s.id, s]));
      const statusBreakdown = statusGroups
        .map((g) => {
          const s = g.statusId ? statusById.get(g.statusId) : undefined;
          return { statusId: g.statusId, name: s?.name ?? 'Chưa có trạng thái', color: s?.color ?? null, count: g._count };
        })
        .filter((s) => s.count > 0)
        .sort((a, b) => b.count - a.count)
        .slice(0, 6);

      // 🔖 Tag phổ biến của khách trong phạm vi.
      const topTagRows = await prisma.$queryRaw<Array<{ tag: string; n: bigint }>>`
        SELECT tag, COUNT(*)::bigint AS n
        FROM contacts c, jsonb_array_elements_text(c.tags) AS tag
        WHERE c.org_id = ${orgId} AND c.merged_into IS NULL AND ${scopeSql}
          AND tag NOT LIKE 'auto:%' AND length(tag) >= 2
        GROUP BY tag ORDER BY n DESC LIMIT 5
      `;

      // 🔥 Cần rep gấp — CÙNG luật với thẻ "Chưa rep" (unreplied-filter.ts), mới nhất trước.
      const urgentConvs = await prisma.conversation.findMany({
        where: urgentConversationWhere(orgId, nickIds),
        select: {
          id: true,
          unreadCount: true,
          lastMessageAt: true,
          contact: { select: { id: true, fullName: true, crmName: true, avatarUrl: true, statusId: true } },
          // privacyMode + ownerUserId BẮT BUỘC để canSeeConversationContent quyết đúng
          // (thiếu → coi như nick thường → LỘ tin nick main). Đừng bỏ.
          zaloAccount: { select: { id: true, displayName: true, privacyMode: true, ownerUserId: true } },
          messages: {
            take: 1,
            orderBy: [{ zaloMsgIdNum: { sort: 'desc', nulls: 'last' } }, { sentAt: 'desc' }],
            select: { content: true, contentType: true, senderType: true, isDeleted: true },
          },
        },
        orderBy: { lastMessageAt: { sort: 'desc', nulls: 'last' } },
        take: 5,
      });
      // Quyết blur theo chủ nick vs NGƯỜI XEM (không theo target) → manager xem-hộ nick riêng tư bị blur.
      const { buildPrivacyContext, canSeeConversationContent, PRIVACY_BLUR_TOKEN } = await import('../privacy/redact.js');
      const privacyCtx = await buildPrivacyContext(request);

      // 🔔 Nhắc nhở — hẹn quá hạn / hôm nay / ngày mai + 🎂 sinh nhật hôm nay (giờ VN).
      const dayAfter = new Date(tomorrow.getTime() + DAY_MS);
      const [overdueAppts, todayAppts, tomorrowAppts, birthdayRows] = await Promise.all([
        prisma.appointment.findMany({ where: { ...apptWhere, status: 'scheduled', appointmentDate: { lt: today } }, select: APPT_SELECT, orderBy: { appointmentDate: 'desc' }, take: 5 }),
        prisma.appointment.findMany({ where: { ...apptWhere, status: 'scheduled', appointmentDate: { gte: today, lt: tomorrow } }, select: APPT_SELECT, orderBy: { appointmentDate: 'asc' }, take: 5 }),
        prisma.appointment.findMany({ where: { ...apptWhere, status: 'scheduled', appointmentDate: { gte: tomorrow, lt: dayAfter } }, select: APPT_SELECT, orderBy: { appointmentDate: 'asc' }, take: 5 }),
        prisma.$queryRaw<Array<{ id: string; name: string | null }>>`
          SELECT c.id, COALESCE(c.crm_name, c.full_name) AS name FROM contacts c
          WHERE c.org_id = ${orgId} AND c.merged_into IS NULL AND ${scopeSql}
            AND c.birth_date IS NOT NULL
            AND to_char(c.birth_date, 'MM-DD') = to_char((now() AT TIME ZONE 'Asia/Ho_Chi_Minh'), 'MM-DD')
          LIMIT 5
        `,
      ]);

      // ⚡ Quota gửi tin hôm nay (trần thật từ Cài đặt → Giới hạn SDK, nhóm 'message').
      // Nick riêng tư của NGƯỜI KHÁC → che tên + số như trước.
      const quotaAll = await Promise.all(nicks.map(async (n) => {
        const masked = n.privacyMode === 'main' && n.ownerUserId !== viewer.id;
        if (masked) return { id: n.id, displayName: 'Nick riêng tư', isPrivate: true, sentToday: null as number | null, cap: null as number | null };
        const [used, limit] = await Promise.all([
          zaloRateLimiter.getDailyCount(n.id, 'message'),
          getEffectiveLimit(n.id, 'message'),
        ]);
        return { id: n.id, displayName: n.displayName, isPrivate: n.privacyMode === 'main', sentToday: used, cap: limit.daily };
      }));
      const quotaNicks = quotaAll
        .sort((a, b) => (b.sentToday ?? -1) - (a.sentToday ?? -1))
        .slice(0, QUOTA_NICK_LIMIT);

      return {
        targetUserId,
        isViewingSelf: targetUserId === viewer.id,
        scope: { nickAll: scope.nickAll, contactAll: scope.contactAll, nickCount: nickIds.length },
        kpi: {
          unreplied: splitByNick(unrepliedRows, privateIds),
          todayAppointments,
          dormantContacts: splitByNick(dormantRows, privateIds),
          totalContacts,
          newContactsToday,
          closedThisMonth,
        },
        urgent: urgentConvs.map((c) => {
          const canSee = canSeeConversationContent(c as { zaloAccount: { privacyMode: string; ownerUserId: string } }, privacyCtx);
          const m = c.messages[0];
          let preview = '';
          if (m) {
            if (m.isDeleted) preview = 'Tin nhắn đã thu hồi';
            else if (!canSee) preview = PRIVACY_BLUR_TOKEN;
            else if (m.contentType && m.contentType !== 'text') preview = `[${m.contentType}]`;
            else preview = (m.content ?? '').slice(0, 60);
          }
          const st = c.contact?.statusId ? statusById.get(c.contact.statusId) : undefined;
          return {
            conversationId: c.id,
            contactId: c.contact?.id,
            contactName: c.contact?.crmName || c.contact?.fullName || 'Không tên',
            contactAvatar: c.contact?.avatarUrl,
            unreadCount: c.unreadCount,
            lastMessageAt: c.lastMessageAt,
            nickName: c.zaloAccount.displayName,
            statusName: st?.name ?? null,
            statusColor: st?.color ?? null,
            messagePreview: preview,
            redacted: !canSee && !!m && !m.isDeleted,
            isPrivateNick: c.zaloAccount.privacyMode === 'main',
          };
        }),
        reminders: {
          overdue: overdueAppts.map(apptItem),
          today: todayAppts.map(apptItem),
          tomorrow: tomorrowAppts.map(apptItem),
          birthdays: birthdayRows.map((b) => ({ id: b.id, contactName: b.name ?? 'Không tên' })),
        },
        quotaNicks,
        quotaNickTotal: nicks.length,
        scores: {
          intentAvg: Math.round(scoreRow?.intent_avg ?? 0),
          intentHi: scoreRow?.intent_hi ?? 0,
          intentMid: scoreRow?.intent_mid ?? 0,
          engagementAvg: Math.round(scoreRow?.eng_avg ?? 0),
          engHi: scoreRow?.eng_hi ?? 0,
          engMid: scoreRow?.eng_mid ?? 0,
          priorityHigh: scoreRow?.prio_hi ?? 0,
        },
        statusBreakdown,
        topTags: topTagRows.map((t) => ({ tag: t.tag, count: Number(t.n) })),
        interactionToday: {
          sent: sentToday,
          replied: repliedToday,
          // Cap 100%: KH có thể nhắn nhiều hơn số tin mình gửi.
          replyRate: sentToday > 0 ? Math.min(100, Math.round((repliedToday / sentToday) * 100)) : 0,
          newFriends: newFriendsToday,
          newContacts: newContactsToday,
        },
      };
    } catch (err) {
      logger.error('[dashboard-action-hub] /me error:', err);
      return reply.status(500).send({ error: 'Failed to fetch /me dashboard' });
    }
  });

  // ─── GET /dashboard/action-hub/team — "Quản lý team" ─────────────────────
  // Quyền: owner/admin, grant contact.view_all, trưởng/phó phòng (cây phòng ban). Trước đây chỉ
  // nhận view_all nên trưởng phòng thường thấy tab trống dù tab vẫn hiện.
  app.get('/api/v1/dashboard/action-hub/team', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const viewer = request.user!;
      const orgId = viewer.orgId;
      const scope = await resolveStaffScope(viewer);
      if (!scope) {
        return reply.status(403).send({ error: 'Tab "Quản lý team" dành cho trưởng phòng / quản lý', code: 'DASHBOARD_TEAM_FORBIDDEN' });
      }
      const { today, tomorrow } = vnDayRange();
      const weekStart = new Date(today.getTime() - 6 * DAY_MS); // 7 ngày gần nhất, tính cả hôm nay
      const wonIds = await getWonStatusIds(orgId);

      const users = await prisma.user.findMany({
        where: { orgId, isActive: true, ...staffUserWhere(scope) },
        select: {
          id: true, fullName: true, email: true, avatarUrl: true,
          // Avatar nick Zalo làm fallback nếu user chưa có ảnh hồ sơ.
          zaloAccounts: { where: { archivedAt: null }, select: { avatarUrl: true }, orderBy: { lastConnectedAt: { sort: 'desc', nulls: 'last' } }, take: 1 },
          departmentMember: { select: { deptRole: true, department: { select: { id: true, name: true } } } },
        },
      });
      const userIds = users.map((u) => u.id);
      const teamNicks = await prisma.zaloAccount.findMany({
        where: { orgId, archivedAt: null, ownerUserId: { in: userIds } },
        select: { id: true, ownerUserId: true, privacyMode: true },
      });
      const teamNickIds = teamNicks.map((n) => n.id);
      const nickOwner = new Map(teamNicks.map((n) => [n.id, n.ownerUserId]));
      const privateIds = new Set(teamNicks.filter((n) => n.privacyMode === 'main').map((n) => n.id));

      const [unrepliedRows, apptRows, contactRows, closedRows, teamTotalContacts, teamClosedWeek, teamAppts, sent, replied, forgotten] = await Promise.all([
        prisma.conversation.groupBy({ by: ['zaloAccountId'], where: unrepliedKpiWhere(orgId, teamNickIds), _count: true }),
        prisma.appointment.groupBy({
          by: ['assignedUserId'],
          where: { orgId, assignedUserId: { in: userIds }, appointmentDate: { gte: today, lt: tomorrow }, status: 'scheduled' },
          _count: true,
        }),
        prisma.contactAccess.groupBy({ by: ['userId'], where: { orgId, userId: { in: userIds }, contact: { mergedInto: null } }, _count: true }),
        prisma.contact.groupBy({
          by: ['statusChangedByUserId'],
          where: { orgId, mergedInto: null, statusId: { in: idsOrNone(wonIds) }, statusChangedAt: { gte: weekStart }, statusChangedByUserId: { in: userIds } },
          _count: true,
        }),
        // Tổng của team: đếm KHÁCH KHÁC NHAU (khách chia cho hai người chỉ tính một lần).
        prisma.contact.count({ where: { orgId, mergedInto: null, ...staffContactWhere(scope) } }),
        prisma.contact.count({
          where: {
            orgId, mergedInto: null, statusId: { in: idsOrNone(wonIds) }, statusChangedAt: { gte: weekStart },
            ...(scope.all ? {} : { statusChangedByUserId: { in: userIds } }),
          },
        }),
        prisma.appointment.count({ where: { orgId, ...staffApptWhere(scope), appointmentDate: { gte: today, lt: tomorrow }, status: 'scheduled' } }),
        prisma.message.count({ where: { conversation: { zaloAccountId: { in: teamNickIds } }, senderType: 'self', isLocal: false, sentAt: { gte: today, lt: tomorrow } } }),
        prisma.message.count({ where: { conversation: { zaloAccountId: { in: teamNickIds } }, senderType: 'contact', isLocal: false, sentAt: { gte: today, lt: tomorrow } } }),
        // KH bị bỏ quên: hội thoại 1-1 im > 30 ngày trên nick của team.
        prisma.conversation.count({
          where: { orgId, zaloAccountId: { in: teamNickIds }, threadType: 'user', deletedAt: null, contactId: { not: null }, lastMessageAt: { lt: new Date(Date.now() - 30 * DAY_MS) } },
        }),
      ]);

      const unrepliedByUser = new Map<string, PrivacySplit>();
      for (const r of unrepliedRows) {
        const owner = nickOwner.get(r.zaloAccountId);
        if (!owner) continue;
        const cur = unrepliedByUser.get(owner) ?? { public: 0, private: 0 };
        if (privateIds.has(r.zaloAccountId)) cur.private += r._count;
        else cur.public += r._count;
        unrepliedByUser.set(owner, cur);
      }
      const apptByUser = new Map(apptRows.map((r) => [r.assignedUserId, r._count]));
      const contactsByUser = new Map(contactRows.map((r) => [r.userId, r._count]));
      const closedByUser = new Map(closedRows.map((r) => [r.statusChangedByUserId, r._count]));
      const privateCountByUser = new Map<string, number>();
      for (const n of teamNicks) {
        if (n.privacyMode === 'main' && n.ownerUserId) privateCountByUser.set(n.ownerUserId, (privateCountByUser.get(n.ownerUserId) ?? 0) + 1);
      }
      const nickOwnerIds = new Set(teamNicks.map((n) => n.ownerUserId).filter(Boolean));

      const perUser = users.map((u) => {
        const privateNickCount = privateCountByUser.get(u.id) ?? 0;
        return {
          userId: u.id,
          fullName: u.fullName,
          email: u.email,
          avatarUrl: u.avatarUrl ?? u.zaloAccounts[0]?.avatarUrl ?? null,
          departmentName: u.departmentMember?.department.name ?? null,
          deptRole: u.departmentMember?.deptRole ?? null,
          hasPrivateNick: privateNickCount > 0,
          privateNickCount,
          unreplied: unrepliedByUser.get(u.id) ?? { public: 0, private: 0 },
          todayAppointments: apptByUser.get(u.id) ?? 0,
          totalContacts: contactsByUser.get(u.id) ?? 0,
          closedThisWeek: closedByUser.get(u.id) ?? 0,
        };
      })
        // Ẩn người không giữ nick nào và không có số liệu (vd chủ/admin chỉ quản lý) — chỉ là dòng 0.
        .filter((u) => nickOwnerIds.has(u.userId) || u.totalContacts > 0 || u.todayAppointments > 0 || u.closedThisWeek > 0)
        .sort((a, b) => b.closedThisWeek - a.closedThisWeek || b.totalContacts - a.totalContacts);

      const teamUnreplied = splitByNick(unrepliedRows, privateIds);
      const top = perUser[0] && perUser[0].closedThisWeek > 0 ? perUser[0] : null;

      return {
        scope: { all: scope.all, userCount: users.length },
        teamKpi: {
          unreplied: teamUnreplied,
          todayAppointments: teamAppts,
          totalContacts: teamTotalContacts,
          closedThisWeek: teamClosedWeek,
        },
        topUser: top ? { userId: top.userId, fullName: top.fullName, closedThisWeek: top.closedThisWeek } : null,
        perUser,
        responsePerf: {
          sent,
          replied,
          replyRate: sent > 0 ? Math.min(100, Math.round((replied / sent) * 100)) : 0,
          forgotten,
        },
      };
    } catch (err) {
      logger.error('[dashboard-action-hub] /team error:', err);
      return reply.status(500).send({ error: 'Failed to fetch /team dashboard' });
    }
  });

  // ─── GET /dashboard/action-hub/system — "Quản lý hệ thống" (owner/admin) ──
  app.get('/api/v1/dashboard/action-hub/system', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const viewer = request.user!;
      const orgId = viewer.orgId;
      if (viewer.role !== 'owner' && viewer.role !== 'admin') {
        return reply.status(403).send({ error: 'Section "Quản lý hệ thống" chỉ dành cho admin/owner', code: 'DASHBOARD_SYSTEM_FORBIDDEN' });
      }
      const { today, tomorrow } = vnDayRange();
      const monthStart = vnMonthStart();
      const wonIds = await getWonStatusIds(orgId);

      // Sức khoẻ nick — trạng thái SỐNG của pool như trang quản lý nick (/zalo-accounts/stats).
      const nicks = await prisma.zaloAccount.findMany({ where: { orgId, archivedAt: null }, select: { id: true, privacyMode: true } });
      let healthy = 0;
      for (const n of nicks) if (zaloPool.getStatus(n.id) === 'connected') healthy++;
      const nickHealth = {
        healthy,
        needRelogin: nicks.length - healthy,
        private: nicks.filter((n) => n.privacyMode === 'main').length,
      };

      const [totalContacts, newContactsThisMonth, statusGroups, statuses, depts, unassignedUsers] = await Promise.all([
        prisma.contact.count({ where: { orgId, mergedInto: null } }),
        prisma.contact.count({ where: { orgId, mergedInto: null, createdAt: { gte: monthStart } } }),
        prisma.contact.groupBy({ by: ['statusId'], where: { orgId, mergedInto: null, statusId: { not: null } }, _count: true }),
        prisma.status.findMany({ where: { orgId }, orderBy: { order: 'asc' }, select: { id: true, name: true, color: true } }),
        prisma.department.findMany({ where: { orgId }, select: { id: true, name: true, members: { select: { userId: true } } } }),
        prisma.user.findMany({ where: { orgId, isActive: true, departmentMember: { is: null } }, select: { id: true } }),
      ]);

      const groups: Array<{ departmentId: string | null; departmentName: string; memberIds: string[] }> = depts.map((d) => ({
        departmentId: d.id, departmentName: d.name, memberIds: d.members.map((m) => m.userId),
      }));
      if (unassignedUsers.length > 0) {
        groups.push({ departmentId: null, departmentName: 'Chưa phân phòng', memberIds: unassignedUsers.map((u) => u.id) });
      }
      const deptRanking = await Promise.all(groups.map(async (g) => {
        if (g.memberIds.length === 0) {
          return { departmentId: g.departmentId, departmentName: g.departmentName, memberCount: 0, newContactsThisMonth: 0, closedThisMonth: 0 };
        }
        const [newC, closed] = await Promise.all([
          prisma.contact.count({ where: { orgId, mergedInto: null, createdAt: { gte: monthStart }, contactAccess: { some: { userId: { in: g.memberIds } } } } }),
          prisma.contact.count({ where: { orgId, mergedInto: null, statusId: { in: idsOrNone(wonIds) }, statusChangedAt: { gte: monthStart }, statusChangedByUserId: { in: g.memberIds } } }),
        ]);
        return { departmentId: g.departmentId, departmentName: g.departmentName, memberCount: g.memberIds.length, newContactsThisMonth: newC, closedThisMonth: closed };
      }));

      const countByStatus = new Map(statusGroups.map((g) => [g.statusId, g._count]));
      const funnel = statuses
        .map((s) => ({ statusId: s.id, name: s.name, color: s.color, count: countByStatus.get(s.id) ?? 0 }))
        .filter((f) => f.count > 0);

      // Audit: thao tác "xem hộ" (impersonate) hôm nay.
      const [recentAudit, auditCountToday] = await Promise.all([
        prisma.activityLog.findMany({
          where: { orgId, category: 'impersonate', createdAt: { gte: today } },
          select: { id: true, action: true, details: true, createdAt: true, user: { select: { id: true, fullName: true } } },
          orderBy: { createdAt: 'desc' },
          take: 5,
        }),
        prisma.activityLog.count({ where: { orgId, category: 'impersonate', createdAt: { gte: today, lt: tomorrow } } }),
      ]);

      return {
        orgKpi: { totalNicks: nicks.length, nickHealth, newContactsThisMonth, totalContacts, auditCountToday },
        deptRanking: deptRanking.sort((a, b) => b.closedThisMonth - a.closedThisMonth || b.newContactsThisMonth - a.newContactsThisMonth),
        funnel,
        recentAudit: recentAudit.map((a) => ({
          id: a.id,
          actorName: a.user?.fullName ?? 'Hệ thống',
          actorId: a.user?.id,
          action: a.action,
          details: a.details,
          createdAt: a.createdAt,
        })),
      };
    } catch (err) {
      logger.error('[dashboard-action-hub] /system error:', err);
      return reply.status(500).send({ error: 'Failed to fetch /system dashboard' });
    }
  });

  // ─── GET /dashboard/action-hub/picker/users ───────────────────────────────
  // Bộ chọn "xem hộ": user viewer được phép xem dashboard cá nhân.
  app.get('/api/v1/dashboard/action-hub/picker/users', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const viewer = request.user!;
      const scope = await getOwnerScope({ userId: viewer.id, orgId: viewer.orgId, legacyRole: viewer.role, resource: 'contact' });
      const users = await prisma.user.findMany({
        where: scope.canViewAll
          ? { orgId: viewer.orgId, isActive: true }
          : { id: { in: scope.visibleUserIds }, orgId: viewer.orgId, isActive: true },
        select: {
          id: true,
          fullName: true,
          email: true,
          departmentMember: { select: { department: { select: { id: true, name: true } } } },
        },
        orderBy: { fullName: 'asc' },
      });
      return {
        canViewAll: scope.canViewAll,
        users: users.map((u) => ({
          id: u.id,
          fullName: u.fullName,
          email: u.email,
          departmentId: u.departmentMember?.department.id,
          departmentName: u.departmentMember?.department.name,
          isSelf: u.id === viewer.id,
        })),
      };
    } catch (err) {
      logger.error('[dashboard-action-hub] /picker/users error:', err);
      return reply.status(500).send({ error: 'Failed to fetch picker users' });
    }
  });

  // ─── GET /dashboard/action-hub/picker/depts ───────────────────────────────
  app.get('/api/v1/dashboard/action-hub/picker/depts', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const viewer = request.user!;
      const scope = await getOwnerScope({ userId: viewer.id, orgId: viewer.orgId, legacyRole: viewer.role, resource: 'contact' });
      type DeptRow = { id: string; name: string; path: string; _count: { members: number } };
      const deptSelect = { id: true, name: true, path: true, _count: { select: { members: true } } } as const;
      let depts: DeptRow[];
      if (scope.canViewAll) {
        depts = await prisma.department.findMany({ where: { orgId: viewer.orgId }, select: deptSelect, orderBy: { path: 'asc' } });
      } else {
        // Leader/deputy: depts trong subtree
        const me = await prisma.user.findFirst({
          where: { id: viewer.id, orgId: viewer.orgId },
          select: { departmentMember: { select: { department: { select: { path: true } } } } },
        });
        depts = me?.departmentMember
          ? await prisma.department.findMany({
              where: { orgId: viewer.orgId, path: { startsWith: me.departmentMember.department.path } },
              select: deptSelect,
              orderBy: { path: 'asc' },
            })
          : [];
      }
      return {
        canViewAll: scope.canViewAll,
        depts: depts.map((d) => ({ id: d.id, name: d.name, path: d.path, memberCount: d._count.members })),
      };
    } catch (err) {
      logger.error('[dashboard-action-hub] /picker/depts error:', err);
      return reply.status(500).send({ error: 'Failed to fetch picker depts' });
    }
  });
}
