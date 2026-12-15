// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * scoring/scoring-routes.ts — REST API cho Lead Scoring Engine.
 *
 * Endpoints:
 *   GET    /api/v1/scoring/config             — get org-level config
 *   PUT    /api/v1/scoring/config             — update weights/decay/flags
 *   GET    /api/v1/scoring/rules              — list signal rules
 *   PUT    /api/v1/scoring/rules/:id          — update 1 rule
 *   GET    /api/v1/scoring/stage-transitions  — list rules
 *   GET    /api/v1/scoring/stuck-thresholds   — list per-stage stuck
 *   GET    /api/v1/scoring/nba-templates      — list NBA templates
 *   POST   /api/v1/scoring/seed-defaults      — admin trigger seed (idempotent)
 *
 *   GET    /api/v1/friends/:id/score-breakdown — full breakdown for explainability
 *   POST   /api/v1/friends/:id/promote         — manual promote stage
 *   POST   /api/v1/scoring/recompute-all       — admin recompute all friends (sau khi đổi weights)
 *
 *   GET    /api/v1/leads/stuck                — stuck deals dashboard (PR4)
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { prisma } from '../../shared/database/prisma-client.js';
import { authMiddleware } from '../auth/auth-middleware.js';
import { logger } from '../../shared/utils/logger.js';
import { logActivity } from '../activity/activity-logger.js';
import { getScoringConfig, invalidateCache } from './config-cache.js';
import { manualPromote, evaluateAndPromote } from './stage-promotion.js';
import { seedScoringDefaults, resetScoringToDefaults } from './seed-defaults.js';
import { DEFAULT_SCORING_CONFIG, LIVE_ACTION_SIGNAL_KEYS } from './constants.js';
import { validateRuleEdit, makeKeywordRuleKey } from './rule-validation.js';
import { validateEngagementConfig } from '../engagement/engagement-config.js';
import { startOrgEngagementRecompute, getOrgEngagementRecomputeStatus } from '../engagement/engagement-cron.js';
import { Prisma } from '@prisma/client';
import { recomputeFriendFinalScore } from './scoring-hooks.js';
import { zaloPool } from '../zalo/zalo-pool.js';
import { zaloRateLimiter } from '../zalo/zalo-rate-limiter.js';
import { formatMessage } from '../../shared/text-formatter.js';
import { renderMessageTemplate } from '../../shared/templating/template-renderer.js';
import { randomUUID } from 'node:crypto';

export async function scoringRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);

  // ──── Config ──────────────────────────────────────────────────────────

  app.get('/api/v1/scoring/config', async (request: FastifyRequest, reply: FastifyReply) => {
    const user = request.user!;
    // Phase Marketing+Analytics Scope 2026-05-27: admin-only — leak chiến lược chấm điểm
    if (user.role !== 'admin' && user.role !== 'owner') {
      return reply.status(403).send({ error: 'forbidden', code: 'scoring_admin_only' });
    }
    try {
      const config = await getScoringConfig(user.orgId);
      return config;
    } catch (err) {
      logger.error({ err }, 'GET scoring config failed');
      return reply.status(500).send({ error: 'internal_error' });
    }
  });

  app.put('/api/v1/scoring/config', async (request: FastifyRequest, reply: FastifyReply) => {
    const user = request.user!;
    if (user.role !== 'admin' && user.role !== 'owner') {
      return reply.status(403).send({ error: 'forbidden' });
    }
    const body = (request.body ?? {}) as Record<string, any>;

    // Validate weights sum
    if (
      body.weightEngagement != null ||
      body.weightIntent != null ||
      body.weightFit != null ||
      body.weightVelocity != null
    ) {
      const existing = await prisma.scoringConfig.findUnique({ where: { orgId: user.orgId } });
      const e = body.weightEngagement ?? existing?.weightEngagement ?? DEFAULT_SCORING_CONFIG.weightEngagement;
      const i = body.weightIntent ?? existing?.weightIntent ?? DEFAULT_SCORING_CONFIG.weightIntent;
      const f = body.weightFit ?? existing?.weightFit ?? DEFAULT_SCORING_CONFIG.weightFit;
      const v = body.weightVelocity ?? existing?.weightVelocity ?? DEFAULT_SCORING_CONFIG.weightVelocity;
      const sum = e + i + f + v;
      if (sum !== 100) {
        return reply.status(400).send({ error: 'weights_must_sum_100', message: `Tổng trọng số phải bằng 100 (đang là ${sum})`, got: sum });
      }
    }

    // 2026-11-13 — cấu hình Engagement (điểm tương tác/ngày + ngưỡng nóng/nguội).
    let engagement: ReturnType<typeof validateEngagementConfig> | null = null;
    if (body.engagement !== undefined) {
      engagement = validateEngagementConfig(body.engagement);
      if (!engagement.ok) return reply.status(400).send({ error: 'invalid_engagement_config', message: engagement.error });
    }

    try {
      const before = engagement ? await getScoringConfig(user.orgId) : null;
      const updated = await prisma.scoringConfig.upsert({
        where: { orgId: user.orgId },
        update: {
          weightEngagement: body.weightEngagement,
          weightIntent: body.weightIntent,
          weightFit: body.weightFit,
          weightVelocity: body.weightVelocity,
          decayDay3to7: body.decayDay3to7,
          decayDay7to14: body.decayDay7to14,
          decayDay14to30: body.decayDay14to30,
          decayDay30to60: body.decayDay30to60,
          autoPromote: body.autoPromote,
          stuckDetectionEnabled: body.stuckDetectionEnabled,
          explainabilityEnabled: body.explainabilityEnabled,
          ...(engagement?.ok ? { engagementConfig: engagement.value as unknown as Prisma.InputJsonValue } : {}),
        },
        create: {
          orgId: user.orgId,
          ...DEFAULT_SCORING_CONFIG,
          ...(engagement?.ok ? { engagementConfig: engagement.value as unknown as Prisma.InputJsonValue } : {}),
        },
      });

      invalidateCache(user.orgId);

      // Đổi điểm tương tác/ngưỡng → tính lại điểm ngày + nhãn cả tổ chức (chạy nền).
      let engagementRecompute = null;
      if (engagement?.ok && before && JSON.stringify(before.engagement) !== JSON.stringify(engagement.value)) {
        engagementRecompute = startOrgEngagementRecompute(user.orgId);
      }

      logActivity({
        orgId: user.orgId,
        userId: user.id,
        action: 'scoring_config_update',
        entityType: 'scoring_config',
        entityId: updated.id,
        category: 'system',
        details: body,
      });

      return { ...(await getScoringConfig(user.orgId)), engagementRecompute };
    } catch (err) {
      logger.error({ err }, 'PUT scoring config failed');
      return reply.status(500).send({ error: 'internal_error' });
    }
  });

  // ──── Signal Rules ─────────────────────────────────────────────────────

  app.get('/api/v1/scoring/rules', async (request: FastifyRequest, reply: FastifyReply) => {
    const user = request.user!;
    if (user.role !== 'admin' && user.role !== 'owner') {
      return reply.status(403).send({ error: 'forbidden', code: 'scoring_admin_only' });
    }
    try {
      const rules = await prisma.scoreSignalRule.findMany({
        where: { orgId: user.orgId },
        orderBy: [{ ruleType: 'asc' }, { dimension: 'asc' }, { createdAt: 'asc' }],
      });
      // 2026-11-13: chỉ trả quy tắc có cơ chế phát hiện chạy được (từ khoá + hành động có code
      // kích). Quy tắc 'profile'/'velocity'/hành động không ai kích còn sót ở tổ chức cũ → ẩn.
      return rules.filter((r) => r.ruleType === 'keyword' || (r.ruleType === 'action' && LIVE_ACTION_SIGNAL_KEYS.includes(r.signalKey)));
    } catch (err) {
      logger.error({ err }, 'GET scoring rules failed');
      return reply.status(500).send({ error: 'internal_error' });
    }
  });

  // Thêm quy tắc TỪ KHOÁ (quy tắc tự động gắn với code nên không thêm được).
  app.post('/api/v1/scoring/rules', async (request: FastifyRequest, reply: FastifyReply) => {
    const user = request.user!;
    if (user.role !== 'admin' && user.role !== 'owner') {
      return reply.status(403).send({ error: 'forbidden' });
    }
    const v = validateRuleEdit(request.body, { ruleType: 'keyword', isCreate: true });
    if (!v.ok) return reply.status(400).send({ error: 'invalid_rule', message: v.error });
    try {
      const existing = await prisma.scoreSignalRule.findMany({ where: { orgId: user.orgId }, select: { signalKey: true } });
      const signalKey = makeKeywordRuleKey(v.value.label!, new Set(existing.map((r) => r.signalKey)));
      const created = await prisma.scoreSignalRule.create({
        data: {
          orgId: user.orgId,
          signalKey,
          dimension: v.value.dimension!,
          ruleType: 'keyword',
          delta: v.value.delta!,
          capPerDay: v.value.capPerDay ?? null,
          capTotal: v.value.capTotal ?? null,
          keywords: v.value.keywords!,
          label: v.value.label!,
          applicableStages: [],
          enabled: v.value.enabled ?? true,
        },
      });
      invalidateCache(user.orgId);
      logActivity({
        orgId: user.orgId, userId: user.id, action: 'scoring_rule_create',
        entityType: 'score_signal_rule', entityId: created.id, category: 'system',
        details: { signalKey, label: created.label },
      });
      return created;
    } catch (err) {
      logger.error({ err }, 'POST scoring rule failed');
      return reply.status(500).send({ error: 'internal_error' });
    }
  });

  app.delete<{ Params: { id: string } }>('/api/v1/scoring/rules/:id', async (request, reply) => {
    const user = request.user!;
    if (user.role !== 'admin' && user.role !== 'owner') {
      return reply.status(403).send({ error: 'forbidden' });
    }
    try {
      const rule = await prisma.scoreSignalRule.findFirst({ where: { id: request.params.id, orgId: user.orgId } });
      if (!rule) return reply.status(404).send({ error: 'rule_not_found' });
      if (rule.ruleType !== 'keyword') {
        return reply.status(400).send({ error: 'rule_not_deletable', message: 'Quy tắc tự động gắn với code — chỉ tắt được, không xoá được' });
      }
      await prisma.scoreSignalRule.delete({ where: { id: rule.id } });
      invalidateCache(user.orgId);
      logActivity({
        orgId: user.orgId, userId: user.id, action: 'scoring_rule_delete',
        entityType: 'score_signal_rule', entityId: rule.id, category: 'system',
        details: { signalKey: rule.signalKey, label: rule.label },
      });
      return { ok: true };
    } catch (err) {
      logger.error({ err }, 'DELETE scoring rule failed');
      return reply.status(500).send({ error: 'internal_error' });
    }
  });

  // Khôi phục bộ mặc định NHÀ THUỐC (thay toàn bộ quy tắc + trọng số/giảm điểm/cấu hình tương tác).
  app.post('/api/v1/scoring/reset-defaults', async (request: FastifyRequest, reply: FastifyReply) => {
    const user = request.user!;
    if (user.role !== 'admin' && user.role !== 'owner') {
      return reply.status(403).send({ error: 'forbidden' });
    }
    try {
      const result = await resetScoringToDefaults(user.orgId);
      const engagementRecompute = startOrgEngagementRecompute(user.orgId);
      logActivity({
        orgId: user.orgId, userId: user.id, action: 'scoring_reset_defaults',
        entityType: 'scoring_config', entityId: user.orgId, category: 'system',
        details: result,
      });
      return { ...result, engagementRecompute };
    } catch (err) {
      logger.error({ err }, 'reset scoring defaults failed');
      return reply.status(500).send({ error: 'internal_error' });
    }
  });

  // Trạng thái lần "tính lại Engagement cả tổ chức" gần nhất (giao diện hỏi định kỳ khi đang chạy).
  app.get('/api/v1/scoring/engagement-recompute', async (request: FastifyRequest, reply: FastifyReply) => {
    const user = request.user!;
    if (user.role !== 'admin' && user.role !== 'owner') {
      return reply.status(403).send({ error: 'forbidden' });
    }
    return getOrgEngagementRecomputeStatus(user.orgId);
  });

  app.put<{ Params: { id: string } }>(
    '/api/v1/scoring/rules/:id',
    async (request, reply: FastifyReply) => {
      const user = request.user!;
      if (user.role !== 'admin' && user.role !== 'owner') {
        return reply.status(403).send({ error: 'forbidden' });
      }
      const body = (request.body ?? {}) as Record<string, any>;

      try {
        const rule = await prisma.scoreSignalRule.findUnique({
          where: { id: request.params.id },
        });
        if (!rule || rule.orgId !== user.orgId) {
          return reply.status(404).send({ error: 'rule_not_found' });
        }

        // 2026-11-13: kiểm dữ liệu (trước đây ghi thẳng body vào DB). Không cho đổi kiểu quy tắc.
        const v = validateRuleEdit(body, { ruleType: rule.ruleType, isCreate: false });
        if (!v.ok) return reply.status(400).send({ error: 'invalid_rule', message: v.error });

        const updated = await prisma.scoreSignalRule.update({
          where: { id: request.params.id },
          data: {
            ...v.value,
            ...(Array.isArray(body.applicableStages) ? { applicableStages: body.applicableStages.filter((s: unknown) => typeof s === 'string') } : {}),
          },
        });

        invalidateCache(user.orgId);

        logActivity({
          orgId: user.orgId,
          userId: user.id,
          action: 'scoring_rule_update',
          entityType: 'score_signal_rule',
          entityId: updated.id,
          category: 'system',
          details: { signalKey: updated.signalKey, changes: body },
        });

        return updated;
      } catch (err) {
        logger.error({ err }, 'PUT scoring rule failed');
        return reply.status(500).send({ error: 'internal_error' });
      }
    }
  );

  // ──── Stage Transitions + Stuck Thresholds + NBA (read-only for now) ──

  app.get('/api/v1/scoring/stage-transitions', async (request, reply) => {
    const user = request.user!;
    const rules = await prisma.stageTransitionRule.findMany({
      where: { orgId: user.orgId },
      orderBy: { fromStage: 'asc' },
    });
    return rules;
  });

  app.get('/api/v1/scoring/stuck-thresholds', async (request, reply) => {
    const user = request.user!;
    const t = await prisma.stuckThreshold.findMany({
      where: { orgId: user.orgId },
      orderBy: { stage: 'asc' },
    });
    return t;
  });

  app.get('/api/v1/scoring/nba-templates', async (request, reply) => {
    const user = request.user!;
    const tpl = await prisma.nbaTemplate.findMany({
      where: { orgId: user.orgId },
      orderBy: [{ category: 'asc' }, { key: 'asc' }],
    });
    return tpl;
  });

  // ──── Seed defaults (admin idempotent) ────────────────────────────────

  app.post('/api/v1/scoring/seed-defaults', async (request, reply) => {
    const user = request.user!;
    if (user.role !== 'admin' && user.role !== 'owner') {
      return reply.status(403).send({ error: 'forbidden' });
    }
    try {
      const result = await seedScoringDefaults(user.orgId);
      return result;
    } catch (err) {
      logger.error({ err }, 'seed-defaults failed');
      return reply.status(500).send({ error: 'internal_error' });
    }
  });

  // ──── Friend score breakdown (explainability) ─────────────────────────

  app.get<{ Params: { id: string } }>(
    '/api/v1/friends/:id/score-breakdown',
    async (request, reply) => {
      const user = request.user!;
      const friend = await prisma.friend.findUnique({
        where: { id: request.params.id },
        select: {
          id: true,
          orgId: true,
          leadScore: true,
          scoreBreakdown: true,
          scoreUpdatedAt: true,
          statusRef: { select: { name: true, color: true } },
          stageEnteredAt: true,
          stuckSince: true,
          autoTags: true,
          contact: {
            select: {
              id: true,
              fullName: true,
              crmName: true,
              leadScore: true,
              aggregateBreakdown: true,
            },
          },
        },
      });
      if (!friend) return reply.status(404).send({ error: 'friend_not_found' });
      if (friend.orgId !== user.orgId) return reply.status(403).send({ error: 'forbidden' });

      return friend;
    }
  );

  // ──── Manual promote ───────────────────────────────────────────────────

  app.post<{ Params: { id: string } }>(
    '/api/v1/friends/:id/promote',
    async (request, reply) => {
      const user = request.user!;
      const body = request.body as { statusId: string; reason?: string };

      if (!body.statusId) {
        return reply.status(400).send({ error: 'statusId_required' });
      }

      const result = await manualPromote(
        user.orgId,
        user.id,
        request.params.id,
        body.statusId,
        body.reason
      );

      if (!result.ok) {
        return reply.status(400).send(result);
      }
      return result;
    }
  );

  // ──── Re-evaluate auto-promote (admin trigger) ────────────────────────

  app.post<{ Params: { id: string } }>(
    '/api/v1/friends/:id/evaluate-promote',
    async (request, reply) => {
      const user = request.user!;
      const friend = await prisma.friend.findUnique({
        where: { id: request.params.id },
        select: { orgId: true },
      });
      if (!friend || friend.orgId !== user.orgId) {
        return reply.status(404).send({ error: 'friend_not_found' });
      }
      const result = await evaluateAndPromote(request.params.id);
      return result;
    }
  );

  // ──── Stuck Detection Dashboard ────────────────────────────────────────

  /**
   * GET /api/v1/leads/stuck — Stuck deals dashboard data.
   * Response shape:
   *   {
   *     totalStuck: 10,
   *     byStage: [
   *       { stage: "Mới", thresholdDays: 7, alertLabel: "...", nbaTemplateKey: "...",
   *         friends: [{ friendId, contactId, contactName, score, daysInStage,
   *                     daysSinceLastInbound, autoTags, nbaTemplate? }] }
   *       ...
   *     ]
   *   }
   */
  app.get('/api/v1/leads/stuck', async (request, reply) => {
    const user = request.user!;
    try {
      const thresholds = await prisma.stuckThreshold.findMany({
        where: { orgId: user.orgId, enabled: true },
        orderBy: { stage: 'asc' },
      });

      const stuckFriends = await prisma.friend.findMany({
        where: {
          orgId: user.orgId,
          stuckSince: { not: null },
        },
        select: {
          id: true,
          contactId: true,
          leadScore: true,
          stuckSince: true,
          stageEnteredAt: true,
          createdAt: true,
          lastInboundAt: true,
          autoTags: true,
          zaloDisplayName: true,
          aliasInNick: true,
          statusRef: { select: { id: true, name: true, color: true } },
          contact: {
            select: {
              id: true,
              fullName: true,
              crmName: true,
              avatarUrl: true,
              phone: true,
            },
          },
        },
        orderBy: { stuckSince: 'asc' },
      });

      // Group by stage
      const byStageMap = new Map<
        string,
        {
          stage: string;
          color: string | null;
          thresholdDays: number;
          alertLabel: string;
          nbaTemplateKey: string | null;
          friends: any[];
        }
      >();

      for (const t of thresholds) {
        byStageMap.set(t.stage, {
          stage: t.stage,
          color: null,
          thresholdDays: t.thresholdDays,
          alertLabel: t.alertLabel,
          nbaTemplateKey: t.nbaTemplateKey,
          friends: [],
        });
      }

      for (const f of stuckFriends) {
        const stageName = f.statusRef?.name;
        if (!stageName) continue;
        const group = byStageMap.get(stageName);
        if (!group) continue;

        if (!group.color && f.statusRef?.color) group.color = f.statusRef.color;

        const referenceTime = f.stageEnteredAt ?? f.createdAt;
        const daysInStage = Math.floor((Date.now() - referenceTime.getTime()) / (24 * 3600 * 1000));
        const daysSinceLastInbound = f.lastInboundAt
          ? Math.floor((Date.now() - f.lastInboundAt.getTime()) / (24 * 3600 * 1000))
          : null;

        group.friends.push({
          friendId: f.id,
          contactId: f.contactId,
          contactName:
            f.aliasInNick ||
            f.zaloDisplayName ||
            f.contact?.crmName ||
            f.contact?.fullName ||
            'Khách hàng',
          contactAvatar: f.contact?.avatarUrl ?? null,
          phone: f.contact?.phone ?? null,
          score: f.leadScore,
          daysInStage,
          daysSinceLastInbound,
          stuckSince: f.stuckSince,
          autoTags: f.autoTags ?? [],
        });
      }

      // Attach NBA template content
      const allTemplateKeys = Array.from(byStageMap.values())
        .map((g) => g.nbaTemplateKey)
        .filter((k): k is string => !!k);
      const templates =
        allTemplateKeys.length > 0
          ? await prisma.nbaTemplate.findMany({
              where: { orgId: user.orgId, key: { in: allTemplateKeys }, enabled: true },
            })
          : [];
      const templateMap = new Map(templates.map((t) => [t.key, t]));

      const byStage = Array.from(byStageMap.values())
        .map((g) => ({
          ...g,
          friends: g.friends.sort((a, b) => b.daysInStage - a.daysInStage), // most stuck first
          nbaTemplate: g.nbaTemplateKey ? templateMap.get(g.nbaTemplateKey) ?? null : null,
        }))
        .filter((g) => g.friends.length > 0);

      return {
        totalStuck: stuckFriends.length,
        byStage,
      };
    } catch (err) {
      logger.error({ err }, 'GET /leads/stuck failed');
      return reply.status(500).send({ error: 'internal_error' });
    }
  });

  /**
   * POST /api/v1/leads/stuck/scan — admin trigger stuck detection scan now.
   * Don't wait for daily cron.
   */
  app.post('/api/v1/leads/stuck/scan', async (request, reply) => {
    const user = request.user!;
    if (user.role !== 'admin' && user.role !== 'owner') {
      return reply.status(403).send({ error: 'forbidden' });
    }
    try {
      const { runStuckDetectionForOrg } = await import('./stuck-detection.js');
      const result = await runStuckDetectionForOrg(user.orgId);
      return result;
    } catch (err) {
      logger.error({ err }, 'manual stuck scan failed');
      return reply.status(500).send({ error: 'internal_error' });
    }
  });

  /**
   * POST /api/v1/leads/stuck/send-template
   * Phase 6 polish P1 — Gửi NBA template trực tiếp từ Stuck Dashboard thay vì
   * copy-paste clipboard. Server-side: lookup Friend → Conversation → render template
   * (qua template-renderer + org config promo) → formatMessage markdown → send Zalo.
   *
   * Body: { friendId, templateKey, overrideContent? }
   */
  app.post<{
    Body: { friendId: string; templateKey?: string; overrideContent?: string };
  }>('/api/v1/leads/stuck/send-template', async (request, reply) => {
    const user = request.user!;
    const { friendId, templateKey, overrideContent } = request.body;
    if (!friendId) return reply.status(400).send({ error: 'friendId required' });

    try {
      const friend = await prisma.friend.findFirst({
        where: { id: friendId, orgId: user.orgId },
        include: {
          contact: { select: { id: true, fullName: true, crmName: true, phone: true, email: true, status: true, tags: true } },
          zaloAccount: { select: { id: true, displayName: true } },
        },
      });
      if (!friend) return reply.status(404).send({ error: 'friend_not_found' });

      // Lookup conversation theo (zaloAccountId, contactId)
      const conv = await prisma.conversation.findFirst({
        where: {
          orgId: user.orgId,
          zaloAccountId: friend.zaloAccountId,
          contactId: friend.contactId,
        },
        select: { id: true, externalThreadId: true, threadType: true },
      });
      if (!conv?.externalThreadId) {
        return reply.status(400).send({ error: 'no_conversation', message: 'KH chưa có cuộc hội thoại — mở chat trước.' });
      }

      // Resolve raw content: either explicit override (preview text user đã edit) or load template
      let raw = overrideContent ?? '';
      if (!raw && templateKey) {
        const tpl = await prisma.nbaTemplate.findFirst({
          where: { orgId: user.orgId, key: templateKey, enabled: true },
        });
        if (!tpl) return reply.status(404).send({ error: 'template_not_found' });
        raw = tpl.contentTemplate;
      }
      if (!raw?.trim()) return reply.status(400).send({ error: 'empty_content' });

      // Phase 6 polish P1 #2 — substitute variables qua template-renderer (đã có cho automation)
      // + thêm context org-level (promo/project) qua getOrgPromoContext()
      const promoCtx = await getOrgPromoContext(user.orgId);
      const rendered = renderMessageTemplate(raw, {
        org: { id: user.orgId, name: promoCtx.orgName },
        contact: friend.contact ? { ...friend.contact, zaloName: friend.zaloDisplayName } : null,
        conversation: { id: conv.id },
      })
        // Extra variables specific to NBA template — projectName + promoMonth từ org config
        .replace(/\{\{projectName\}\}/g, promoCtx.projectName)
        .replace(/\{\{promoMonth\}\}/g, promoCtx.promoMonth)
        .replace(/\{\{customerName\}\}/g, friend.contact?.crmName || friend.contact?.fullName || friend.zaloDisplayName || 'Anh/chị')
        .replace(/\{\{viewingLink\}\}/g, promoCtx.viewingLink)
        .replace(/\{\{callTime\}\}/g, promoCtx.callTime)
        .replace(/\{\{progressUpdate\}\}/g, '')
        .replace(/\{\{unitInfo\}\}/g, '')
        .replace(/\{\{priceInfo\}\}/g, '')
        .trim();
      if (!rendered) return reply.status(400).send({ error: 'empty_after_render' });

      const instance = zaloPool.getInstance(friend.zaloAccountId);
      if (!instance?.api) return reply.status(400).send({ error: 'nick_disconnected' });

      const limits = await zaloRateLimiter.checkLimits(friend.zaloAccountId);
      if (!limits.allowed) return reply.status(429).send({ error: 'rate_limited', message: limits.reason });

      // Format markdown → Zalo styles (bold/italic/color/etc)
      const formatted = formatMessage(rendered);
      zaloRateLimiter.recordSend(friend.zaloAccountId);

      const threadType = conv.threadType === 'group' ? 1 : 0;
      const sendPayload: Record<string, unknown> = { msg: formatted.text };
      if (formatted.styles?.length) sendPayload.styles = formatted.styles;
      if (formatted.mentions?.length) sendPayload.mentions = formatted.mentions;

      const sendResult = await instance.api.sendMessage(sendPayload, conv.externalThreadId, threadType);
      const sr = sendResult as unknown as { message?: { msgId?: number | string } | null };
      const zaloMsgId = String(sr?.message?.msgId ?? '');

      const message = await prisma.message.create({
        data: {
          id: randomUUID(),
          conversationId: conv.id,
          zaloMsgId: zaloMsgId || null,
          zaloMsgIdNum: zaloMsgId && /^\d+$/.test(zaloMsgId) ? BigInt(zaloMsgId) : null,
          senderType: 'self',
          senderUid: null,
          senderName: 'NBA',
          content: rendered,
          contentType: 'text',
          sentAt: new Date(),
          repliedByUserId: user.id,
          // Phase metrics 2026-05-22: NBA = AI suggest engine, counted as automation
          sentVia: 'automation',
        },
      });

      await prisma.conversation.update({
        where: { id: conv.id },
        data: { lastMessageAt: new Date(), isReplied: true, unreadCount: 0 },
      });

      logActivity({
        orgId: user.orgId,
        userId: user.id,
        action: 'nba_template_sent',
        entityType: 'friend',
        entityId: friendId,
        category: 'automation',
        details: { templateKey, contentPreview: rendered.slice(0, 120) },
      });

      return { ok: true, messageId: message.id, conversationId: conv.id, content: rendered };
    } catch (err) {
      logger.error({ err, friendId }, 'send-template failed');
      return reply.status(500).send({ error: 'internal_error' });
    }
  });

  // ──── Recompute final scores (after weights change) ───────────────────

  /**
   * Org-level promo/project context — Phase 6 polish P1 #2.
   * Hiện chưa có Org.promoSettings table; v1 hardcode fallback với org name.
   * Future: extend `Organization` model với `promoSettings` JSON field, hoặc tách
   * `OrgPromoSettings` table (project list, current promo month, viewing link, ...).
   */

  app.post('/api/v1/scoring/recompute-all', async (request, reply) => {
    const user = request.user!;
    if (user.role !== 'admin' && user.role !== 'owner') {
      return reply.status(403).send({ error: 'forbidden' });
    }
    try {
      // Get all friends with scoreBreakdown set
      const friends = await prisma.friend.findMany({
        where: { orgId: user.orgId, scoreUpdatedAt: { not: null } },
        select: { id: true },
        take: 5000, // safety limit
      });

      let updated = 0;
      let unchanged = 0;
      for (const f of friends) {
        const r = await recomputeFriendFinalScore(user.orgId, f.id);
        if (!r) continue;
        if (r.delta !== 0) updated++;
        else unchanged++;
      }

      return { total: friends.length, updated, unchanged };
    } catch (err) {
      logger.error({ err }, 'recompute-all failed');
      return reply.status(500).send({ error: 'internal_error' });
    }
  });
}

// ─── Helpers ──────────────────────────────────────────────────────────────

interface OrgPromoContext {
  orgName: string;
  projectName: string;
  promoMonth: string;
  viewingLink: string;
  callTime: string;
}

/**
 * Resolve org-level promo context cho NBA template substitution.
 *
 * v1: lookup Organization + tự derive promoMonth từ tháng hiện tại (vi-VN).
 * Defer table OrgPromoSettings tách riêng (Phase 6+ P2) khi org admin cần
 * config nhiều variable hơn (projectList, scriptLibrary, viewingLink dynamic).
 */
async function getOrgPromoContext(orgId: string): Promise<OrgPromoContext> {
  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { name: true },
  });
  const now = new Date();
  const month = now.getMonth() + 1;
  const year = now.getFullYear();
  return {
    orgName: org?.name ?? 'Công ty',
    projectName: 'dự án', // TODO: bind Org.promoSettings.currentProject khi có table
    promoMonth: `ưu đãi tháng ${month}/${year}`,
    viewingLink: '',
    callTime: '',
  };
}
