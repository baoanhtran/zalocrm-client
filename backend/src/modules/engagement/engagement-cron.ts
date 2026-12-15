// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * engagement-cron.ts — tác vụ hằng đêm của Engagement + "tính lại cả tổ chức" khi đổi cấu hình.
 *
 * Lịch: 02:30 giờ VN (khai timezone tường minh — container chạy TZ=Asia/Ho_Chi_Minh nên biểu
 * thức cũ '30 19 * * *' "19:30 UTC" thực ra chạy lúc 19:30 giờ VN).
 *
 * Mỗi tổ chức (runEngagementForOrg):
 *   0. (chỉ khi đổi cấu hình) tính lại điểm ngày của mọi dòng còn giữ từ bộ đếm thô đã lưu
 *   1. xếp lại nhãn cho khách có dữ liệu trong 28 ngày
 *   2. khách đang có nhãn mà 28 ngày không còn tương tác → "Lạnh" (trước đây giữ nhãn cũ mãi)
 *   3. xoá dòng cũ hơn 84 ngày
 *   4. tính lại điểm Ưu tiên cho mọi khách
 *   5. đồng bộ tag tự động Nóng/Lạnh theo nhãn mới
 *
 * Nhãn của khách vẫn được cập nhật trong ngày ngay sau tin nhắn (scheduleEngagementReclassify);
 * tác vụ đêm cần cho bước 2 (khách im lặng không có tin nào để kích).
 */
import cron from 'node-cron';
import { prisma } from '../../shared/database/prisma-client.js';
import { logger } from '../../shared/utils/logger.js';
import { runSystemQuery, withTenant } from '../../shared/tenant/tenant-context.js';
import { cronRun } from '../../shared/cron-heartbeat.js';
import { getScoringConfig } from '../scoring/config-cache.js';
import { recomputeContactEngagement, engagementWindowStart } from './engagement-service.js';
import { DAILY_INTENSITY_CAP } from './engagement-config.js';

const CLEANUP_RETENTION_DAYS = 84;
const ACTIVE_PATTERNS = ['hot', 'champion', 'stable', 'cooling', 'noise'];

export function startEngagementCron(): void {
  cron.schedule('30 2 * * *', async () => {
    logger.info('[engagement-cron] Daily classification + cleanup starting');
    try {
      await cronRun('engagement-daily', () => runEngagementCron());
    } catch (err) {
      logger.error('[engagement-cron] error', err);
    }
  }, { timezone: 'Asia/Ho_Chi_Minh' });
  logger.info('[engagement-cron] scheduled daily at 02:30 Asia/Ho_Chi_Minh');
}

export interface OrgEngagementResult {
  rowsRescored: number;
  contactsReclassified: number;
  contactsCooledDown: number;
  prioritiesUpdated: number;
  engagementTagsSynced: number;
  rowsCleaned: number;
}

/** Xử lý một tổ chức — PHẢI gọi trong withTenant(orgId). */
export async function runEngagementForOrg(
  orgId: string,
  opts: { rewriteIntensity?: boolean } = {},
): Promise<OrgEngagementResult> {
  const { recomputeContactPriority } = await import('./priority-service.js');
  const { syncEngagementTagForOrg } = await import('./engagement-tag-service.js');
  const windowStart = engagementWindowStart();
  const cutoffCleanup = new Date(Date.now() - CLEANUP_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const res: OrgEngagementResult = {
    rowsRescored: 0, contactsReclassified: 0, contactsCooledDown: 0,
    prioritiesUpdated: 0, engagementTagsSynced: 0, rowsCleaned: 0,
  };

  // 0. Điểm ngày theo trọng số MỚI — một câu UPDATE, đọc bộ đếm thô đã lưu ở từng dòng.
  if (opts.rewriteIntensity) {
    const w = (await getScoringConfig(orgId)).engagement.weights;
    res.rowsRescored = await prisma.$executeRaw`
      UPDATE contact_engagement_daily SET daily_intensity = LEAST(${DAILY_INTENSITY_CAP}, GREATEST(0,
        call_count * ${w.call} + reaction_count * ${w.reaction} + voice_msg_count * ${w.voiceMsg}
        + quote_reply_count * ${w.quoteReply} + (CASE WHEN customer_initiated THEN ${w.customerInitiated} ELSE 0 END)
        + media_share_count * ${w.mediaShare} + missed_call_count * ${w.missedCall}
        + inbound_msg_count * ${w.inboundMsg} + outbound_msg_count * ${w.outboundMsg}))
      WHERE org_id = ${orgId}
    `;
  }

  // 1. Xếp lại nhãn cho khách còn dữ liệu trong cửa sổ.
  const contactsWithData = await prisma.contactEngagementDaily.findMany({
    where: { orgId, date: { gte: windowStart } },
    select: { contactId: true },
    distinct: ['contactId'],
  });
  for (const c of contactsWithData) {
    try {
      await recomputeContactEngagement(c.contactId);
      res.contactsReclassified++;
    } catch (err) {
      logger.warn('[engagement-cron] recompute failed', { contactId: c.contactId, err: (err as Error).message });
    }
  }

  // 2. Có nhãn mà hết tương tác trong cửa sổ → Lạnh.
  const cooled = await prisma.contact.updateMany({
    where: { orgId, engagementPattern: { in: ACTIVE_PATTERNS }, engagementDaily: { none: { date: { gte: windowStart } } } },
    data: { engagementPattern: 'cold', engagementTrend: 0, engagementScore: 0, engagementUpdatedAt: new Date() },
  });
  res.contactsCooledDown = cooled.count;

  // 3. Dọn dòng quá hạn giữ.
  const cleanup = await prisma.contactEngagementDaily.deleteMany({ where: { orgId, date: { lt: cutoffCleanup } } });
  res.rowsCleaned = cleanup.count;

  // 4. Ưu tiên phản ánh xu hướng mới nhất (tự bỏ qua nếu không đổi).
  const allContacts = await prisma.contact.findMany({ where: { orgId }, select: { id: true } });
  for (const c of allContacts) {
    const r = await recomputeContactPriority(c.id);
    if (r !== null) res.prioritiesUpdated++;
  }

  // 5. Tag tự động Nóng/Lạnh — chạy tuần tự sau khi xếp nhãn (tránh cạn pool).
  const tagSync = await syncEngagementTagForOrg(orgId);
  res.engagementTagsSynced = tagSync.synced;
  return res;
}

export async function runEngagementCron(): Promise<OrgEngagementResult & { durationMs: number }> {
  const start = Date.now();
  // Liệt kê org ở chế độ SYSTEM (cross-org), rồi xử lý từng org TRONG withTenant.
  const orgs = await runSystemQuery(() => prisma.organization.findMany({ select: { id: true } }));
  const total: OrgEngagementResult = {
    rowsRescored: 0, contactsReclassified: 0, contactsCooledDown: 0,
    prioritiesUpdated: 0, engagementTagsSynced: 0, rowsCleaned: 0,
  };
  for (const org of orgs) {
    const r = await withTenant(org.id, () => runEngagementForOrg(org.id));
    for (const k of Object.keys(total) as Array<keyof OrgEngagementResult>) total[k] += r[k];
  }
  const result = { ...total, durationMs: Date.now() - start };
  logger.info('[engagement-cron] done', result);
  return result;
}

// ── Tính lại cả tổ chức sau khi đổi cấu hình (chạy nền, giao diện hỏi trạng thái) ──────

export interface OrgRecomputeStatus {
  running: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  result: OrgEngagementResult | null;
  error: string | null;
}

const recomputeStatus = new Map<string, OrgRecomputeStatus>();

export function getOrgEngagementRecomputeStatus(orgId: string): OrgRecomputeStatus {
  return recomputeStatus.get(orgId) ?? { running: false, startedAt: null, finishedAt: null, result: null, error: null };
}

/** Khởi chạy nền; đang chạy rồi thì không chạy chồng. Trả trạng thái hiện tại. */
export function startOrgEngagementRecompute(orgId: string): OrgRecomputeStatus {
  const cur = recomputeStatus.get(orgId);
  if (cur?.running) return cur;
  const status: OrgRecomputeStatus = { running: true, startedAt: new Date().toISOString(), finishedAt: null, result: null, error: null };
  recomputeStatus.set(orgId, status);
  void withTenant(orgId, () => runEngagementForOrg(orgId, { rewriteIntensity: true }))
    .then((result) => {
      recomputeStatus.set(orgId, { ...status, running: false, finishedAt: new Date().toISOString(), result });
      logger.info('[engagement] org recompute done', { orgId, ...result });
    })
    .catch((err) => {
      recomputeStatus.set(orgId, { ...status, running: false, finishedAt: new Date().toISOString(), error: (err as Error).message });
      logger.error('[engagement] org recompute failed', { orgId, err: (err as Error).message });
    });
  return status;
}
