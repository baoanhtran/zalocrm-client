// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * pipeline-report-routes.ts — báo cáo "Pipeline & Chia lead" (2026-12-15).
 *   GET /api/v1/reports/pipeline?from=&to=
 *
 * Thay hai endpoint cũ /reports/pipeline + /reports/lead-pool (đọc bảng Lead Pool của bản trả
 * phí — bản này không ai ghi, nên luôn rỗng). Nay chạy bằng dữ liệu thật:
 *   - trạng thái khách (status_id + ô "Tính là Chốt"), số ngày ở mỗi trạng thái (nhật ký đổi trạng thái);
 *   - hiệu quả theo nhóm nguồn;
 *   - sổ Chia lead tự động (bảng lead_assignments), lead chờ chia theo tỉnh, lead đã chia chưa được nhắn.
 * Phạm vi như mọi báo cáo (viewer-scope): trưởng phòng chỉ thấy khách + sale cây phòng mình.
 * "Lead chờ chia" là hàng đợi chung của tổ chức (chưa thuộc ai) — ai vào được báo cáo đều thấy.
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { Prisma } from '@prisma/client';
import { prisma } from '../../shared/database/prisma-client.js';
import { authMiddleware } from '../auth/auth-middleware.js';
import { logger } from '../../shared/utils/logger.js';
import { vnPeriod } from '../../shared/utils/vn-time.js';
import { provinceKey } from '../../shared/utils/province.js';
import { resolveProvince } from '../lead-distribution/planner.js';
import { candidateLeadWhere } from '../lead-distribution/runner.js';
import { getWonStatusIds } from './won-status.js';
import { staffContactWhere } from './viewer-scope.js';
import { reportScope } from './report-analytics-routes.js';
import {
  SOURCE_GROUP_LABEL,
  sourceGroupOf,
  statusSpellStats,
  waitingReason,
  type SourceGroup,
  type StatusChange,
  type WaitingReason,
} from './pipeline-report-helpers.js';

const DAY_MS = 86_400_000;
/** Lead chia quá số ngày này mà sale chưa nhắn → vào danh sách "chưa được nhắn". */
const UNTOUCHED_AFTER_DAYS = 3;
const round1 = (v: number): number => Math.round(v * 10) / 10;
const pctOf = (part: number, total: number): number => (total > 0 ? round1((part / total) * 100) : 0);
const isLegacyClosed = (s: string | null) => ['converted', 'lost'].includes((s ?? '').toLowerCase());

export async function pipelineReportRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);

  app.get('/api/v1/reports/pipeline', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const scope = await reportScope(request, reply);
      if (!scope) return;
      const { orgId } = request.user!;
      const q = request.query as Record<string, string | undefined>;
      const p = vnPeriod(q.from, q.to, 30);
      const now = new Date();

      const [statuses, wonList, config] = await Promise.all([
        prisma.status.findMany({
          where: { orgId },
          orderBy: { order: 'asc' },
          select: { id: true, name: true, color: true, isTerminal: true, isWon: true },
        }),
        getWonStatusIds(orgId),
        prisma.leadDistributionConfig.findUnique({ where: { orgId }, select: { enabled: true, requirePhone: true } }),
      ]);
      const wonIds = new Set(wonList);
      const closedStatusIds = new Set(statuses.filter((s) => s.isTerminal || wonIds.has(s.id)).map((s) => s.id));
      const statusById = new Map(statuses.map((s) => [s.id, s]));
      const contactWhere: Prisma.ContactWhereInput = { orgId, mergedInto: null, ...staffContactWhere(scope) };

      // ── Khách tạo trong kỳ (tỉ lệ chốt + theo nguồn) ─────────────────────────
      const [newContacts, statusGroups] = await Promise.all([
        prisma.contact.findMany({
          where: { ...contactWhere, createdAt: { gte: p.start, lt: p.end } },
          select: { source: true, statusId: true, lastOutboundAt: true },
        }),
        prisma.contact.groupBy({ by: ['statusId'], where: contactWhere, _count: { _all: true } }),
      ]);
      const isWon = (sid: string | null) => !!sid && wonIds.has(sid);
      const newWon = newContacts.filter((c) => isWon(c.statusId)).length;

      const srcAcc = new Map<SourceGroup, { n: number; contacted: number; classified: number; closed: number }>();
      for (const c of newContacts) {
        const g = sourceGroupOf(c.source);
        const a = srcAcc.get(g) ?? { n: 0, contacted: 0, classified: 0, closed: 0 };
        a.n += 1;
        if (c.lastOutboundAt) a.contacted += 1;
        if (c.statusId) a.classified += 1;
        if (isWon(c.statusId)) a.closed += 1;
        srcAcc.set(g, a);
      }
      const bySource = [...srcAcc.entries()]
        .map(([group, a]) => ({
          group,
          label: SOURCE_GROUP_LABEL[group],
          newContacts: a.n,
          contactedPct: pctOf(a.contacted, a.n),
          classifiedPct: pctOf(a.classified, a.n),
          closed: a.closed,
          closeRate: pctOf(a.closed, a.n),
        }))
        .sort((x, y) => y.newContacts - x.newContacts);

      // ── Phân bố trạng thái (thay phễu — trạng thái tự đặt là nhóm phân loại) ──────
      const countBy = new Map(statusGroups.map((g) => [g.statusId, g._count._all]));
      const totalContacts = statusGroups.reduce((s, g) => s + g._count._all, 0);
      const statusDist = [
        ...statuses.map((s) => ({
          statusId: s.id as string | null,
          name: s.name,
          color: s.color,
          count: countBy.get(s.id) ?? 0,
          pct: pctOf(countBy.get(s.id) ?? 0, totalContacts),
        })),
        {
          statusId: null,
          name: 'Chưa phân loại',
          color: null,
          count: countBy.get(null) ?? 0,
          pct: pctOf(countBy.get(null) ?? 0, totalContacts),
        },
      ];

      // ── Số ngày ở mỗi trạng thái (từ nhật ký đổi trạng thái) ───────────────────
      const accessFilter = scope.all
        ? Prisma.empty
        : Prisma.sql`AND EXISTS (SELECT 1 FROM contact_access ca WHERE ca.contact_id = a.entity_id AND ca.user_id = ANY(${scope.userIds}::text[]))`;
      const changes = await prisma.$queryRaw<StatusChange[]>`
        SELECT a.entity_id AS "contactId", a.details->>'newStatusId' AS "statusId", a.created_at AS "at"
        FROM activity_logs a
        WHERE a.org_id = ${orgId} AND a.action = 'status_change' AND a.entity_type = 'contact'
          AND a.details ? 'newStatusId' AND a.entity_id IS NOT NULL
          ${accessFilter}
      `;
      const spells = statusSpellStats(changes.filter((c) => c.statusId), now);
      let spellSamples = 0;
      let spellDaysSum = 0;
      const timeInStatus = statuses
        .filter((s) => spells.has(s.id))
        .map((s) => {
          const v = spells.get(s.id)!;
          spellSamples += v.samples;
          spellDaysSum += v.avgDays * v.samples;
          return { name: s.name, avgDays: v.avgDays, samples: v.samples };
        });

      // ── Sổ Chia lead theo sale ───────────────────────────────────────────────
      const assignments = await prisma.leadAssignment.findMany({
        where: {
          orgId,
          contact: { mergedInto: null },
          ...(scope.all ? {} : { userId: { in: scope.userIds } }),
        },
        select: {
          contactId: true,
          userId: true,
          round: true,
          assignedAt: true,
          escalatedAt: true,
          user: { select: { fullName: true } },
          contact: { select: { fullName: true, crmName: true, statusId: true, status: true } },
        },
        orderBy: { assignedAt: 'asc' },
      });
      // Cặp (khách, sale) mà sale đã gửi ít nhất một tin thật tới khách trên nick mình sở hữu.
      const messagedRows = assignments.length === 0 ? [] : await prisma.$queryRaw<Array<{ contactId: string; userId: string }>>`
        SELECT DISTINCT la.contact_id AS "contactId", la.user_id AS "userId"
        FROM lead_assignments la
        JOIN conversations c ON c.contact_id = la.contact_id AND c.org_id = la.org_id
        JOIN zalo_accounts z ON z.id = c.zalo_account_id AND z.owner_user_id = la.user_id
        WHERE la.org_id = ${orgId}
          AND EXISTS (
            SELECT 1 FROM messages m
            WHERE m.conversation_id = c.id AND m.sender_type = 'self' AND m.is_local = false
          )
      `;
      const messaged = new Set(messagedRows.map((r) => `${r.contactId}|${r.userId}`));
      // Cùng luật "đã chốt/kết thúc" với Chia lead (runner.ts CLOSED_WHERE): kết thúc HOẶC Tính là Chốt HOẶC chuỗi cũ.
      const isClosed = (c: { statusId: string | null; status: string | null }) =>
        (!!c.statusId && closedStatusIds.has(c.statusId)) || isLegacyClosed(c.status);

      const perUser = new Map<string, {
        userId: string; name: string; round1: number; round2: number;
        messaged: number; classified: number; closed: number; overdue: number;
      }>();
      const untouchedCandidates: typeof assignments = [];
      let overdueLeads = 0;
      for (const a of assignments) {
        const u = perUser.get(a.userId) ?? {
          userId: a.userId, name: a.user.fullName ?? '', round1: 0, round2: 0,
          messaged: 0, classified: 0, closed: 0, overdue: 0,
        };
        if (a.round === 1) u.round1 += 1;
        else u.round2 += 1;
        const wasMessaged = messaged.has(`${a.contactId}|${a.userId}`);
        if (wasMessaged) u.messaged += 1;
        if (a.contact.statusId) u.classified += 1;
        if (isWon(a.contact.statusId)) u.closed += 1;
        const closed = isClosed(a.contact);
        if (a.round === 1 && a.escalatedAt && !closed) {
          u.overdue += 1;
          overdueLeads += 1;
        }
        if (!wasMessaged && !closed && now.getTime() - a.assignedAt.getTime() > UNTOUCHED_AFTER_DAYS * DAY_MS) {
          untouchedCandidates.push(a);
        }
        perUser.set(a.userId, u);
      }
      const untouched = untouchedCandidates.slice(0, 10).map((a) => ({
        contactId: a.contactId,
        contactName: a.contact.crmName || a.contact.fullName || 'Không tên',
        status: a.contact.statusId ? statusById.get(a.contact.statusId)?.name ?? null : null,
        daysSinceAssigned: Math.floor((now.getTime() - a.assignedAt.getTime()) / DAY_MS),
        saleName: a.user.fullName ?? '',
      }));

      // ── Lead chờ chia theo tỉnh ──────────────────────────────────────────────
      const [waitingGroups, members] = await Promise.all([
        prisma.contact.groupBy({
          by: ['province'],
          where: candidateLeadWhere(orgId, config?.requirePhone ?? true),
          _count: { _all: true },
        }),
        prisma.leadDistributionMember.findMany({
          where: { orgId, enabled: true, user: { isActive: true } },
          select: {
            province: true,
            user: { select: { departmentMember: { select: { department: { select: { province: true, archivedAt: true } } } } } },
          },
        }),
      ]);
      const memberKeys = new Set(
        members
          .map((m) => {
            const dept = m.user.departmentMember?.department;
            return provinceKey(resolveProvince(m.province, dept && !dept.archivedAt ? dept.province : null));
          })
          .filter(Boolean),
      );
      const waitingByProvince = waitingGroups
        .map((g) => ({
          province: g.province,
          count: g._count._all,
          reason: waitingReason(g.province, memberKeys) as WaitingReason,
        }))
        .sort((x, y) => y.count - x.count);
      const waitingLeads = waitingByProvince.reduce((s, g) => s + g.count, 0);

      return {
        from: p.from,
        to: p.to,
        kpis: {
          closeRate: pctOf(newWon, newContacts.length),
          avgDaysInStatus: spellSamples > 0 ? round1(spellDaysSum / spellSamples) : 0,
          waitingLeads,
          overdueLeads,
        },
        statusDist,
        timeInStatus,
        bySource,
        distribution: {
          enabled: config?.enabled ?? false,
          byUser: [...perUser.values()].sort((x, y) => y.round1 + y.round2 - (x.round1 + x.round2)),
        },
        waitingByProvince,
        untouched,
      };
    } catch (err) {
      logger.error('[reports] Pipeline error:', err);
      return reply.status(500).send({ error: 'Failed to fetch pipeline report' });
    }
  });
}

