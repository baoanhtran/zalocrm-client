// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * viewer-scope.ts — "của ai" cho Dashboard + Báo cáo (2026-11-13). Một chỗ quyết định, mọi
 * endpoint dùng chung để các màn không lệch nhau.
 *
 * 1) PHẠM VI CÁ NHÂN (tab "Việc của tôi"):
 *    - Nick: người xem-mọi-hội-thoại (getZaloScope().canViewAll: owner/admin hoặc grant
 *      conversation/zalo_account view_all) → MỌI nick còn sống, khớp màn Tin nhắn (user chốt
 *      3A). Người khác → nick mình SỞ HỮU + nick được chia quyền trực tiếp; KHÔNG gồm nick của
 *      cấp dưới (cái đó ở tab Quản lý team).
 *    - Khách / lịch hẹn / chốt: owner/admin hoặc grant contact.view_all → cả tổ chức (khớp màn
 *      Khách hàng). Người khác → khách có contact_access của CHÍNH MÌNH, lịch hẹn giao cho mình,
 *      khách mình chốt.
 *    Thôi dùng contacts.assigned_user_id cho mọi ô đếm: khách vào từ Zalo không được gán ai,
 *    quyền thật nằm ở contact_access (hook ensureContactCollaborator).
 *
 * 2) PHẠM VI NHÂN VIÊN (tab Quản lý team + mọi báo cáo):
 *    - owner/admin hoặc grant contact.view_all → cả tổ chức.
 *    - trưởng/phó phòng → mình + nhân viên trong cây phòng ban của mình.
 *    - nhân viên thường → null (endpoint trả 403).
 *    Nick = nick do họ sở hữu; khách = khách có contact_access của họ; tin = tin trên các nick đó.
 */
import type { Prisma } from '@prisma/client';
import { prisma } from '../../shared/database/prisma-client.js';
import { getZaloScope } from '../zalo/zalo-scope.js';
import { userHasGrant } from '../rbac/permission-group-service.js';

const isOrgAdminRole = (role: string) => role === 'owner' || role === 'admin';

// ── 1) Phạm vi cá nhân ──────────────────────────────────────────────────────

export interface PersonalScope {
  userId: string;
  /** true → nick của cả tổ chức. */
  nickAll: boolean;
  /** Nick CÒN SỐNG trong phạm vi (đã giải sẵn, kể cả khi nickAll). */
  nickIds: string[];
  /** true → khách / lịch hẹn / chốt của cả tổ chức. */
  contactAll: boolean;
}

/** Cùng điều kiện "xem toàn org" với getContactScope (role HOẶC grant contact.view_all). */
async function canViewAllContacts(userId: string, role: string): Promise<boolean> {
  if (isOrgAdminRole(role)) return true;
  return userHasGrant(userId, 'contact', 'view_all').catch(() => false);
}

export async function resolvePersonalScope(userId: string, orgId: string, role: string): Promise<PersonalScope> {
  const [zScope, contactAll] = await Promise.all([
    getZaloScope(userId, orgId, role),
    canViewAllContacts(userId, role),
  ]);
  if (zScope.canViewAll) {
    return { userId, nickAll: true, nickIds: zScope.accessibleIds, contactAll };
  }
  const [owned, granted] = await Promise.all([
    prisma.zaloAccount.findMany({ where: { orgId, ownerUserId: userId, archivedAt: null }, select: { id: true } }),
    prisma.zaloAccountAccess.findMany({
      where: { userId, zaloAccount: { orgId, archivedAt: null } },
      select: { zaloAccountId: true },
    }),
  ]);
  const nickIds = [...new Set([...owned.map((n) => n.id), ...granted.map((g) => g.zaloAccountId)])];
  return { userId, nickAll: false, nickIds, contactAll };
}

export function personalContactWhere(s: PersonalScope): Prisma.ContactWhereInput {
  return s.contactAll ? {} : { contactAccess: { some: { userId: s.userId } } };
}

export function personalApptWhere(s: PersonalScope): Prisma.AppointmentWhereInput {
  return s.contactAll ? {} : { assignedUserId: s.userId };
}

/** Khách "mình chốt": người đổi sang trạng thái Chốt là mình (xem-tất-cả → mọi người). */
export function personalClosedByWhere(s: PersonalScope): Prisma.ContactWhereInput {
  return s.contactAll ? {} : { statusChangedByUserId: s.userId };
}

// ── 2) Phạm vi nhân viên ────────────────────────────────────────────────────

export interface StaffScope {
  /** true → cả tổ chức (userIds bỏ qua). */
  all: boolean;
  /** Khi all=false: chính mình + nhân viên cây phòng ban. */
  userIds: string[];
}

/** Hàm thuần — tách để unit test. null = không được xem (nhân viên thường). */
export function decideStaffScope(input: {
  selfId: string;
  role: string;
  hasViewAll: boolean;
  deptRole: string | null;
  subtreeUserIds: string[];
}): StaffScope | null {
  if (isOrgAdminRole(input.role) || input.hasViewAll) return { all: true, userIds: [] };
  if (input.deptRole === 'leader' || input.deptRole === 'deputy') {
    return { all: false, userIds: [...new Set([input.selfId, ...input.subtreeUserIds])] };
  }
  return null;
}

export async function resolveStaffScope(user: { id: string; orgId: string; role: string }): Promise<StaffScope | null> {
  if (isOrgAdminRole(user.role)) return { all: true, userIds: [] };
  const hasViewAll = await userHasGrant(user.id, 'contact', 'view_all').catch(() => false);
  if (hasViewAll) return { all: true, userIds: [] };

  const me = await prisma.user.findFirst({
    where: { id: user.id, orgId: user.orgId },
    select: { departmentMember: { select: { deptRole: true, department: { select: { path: true } } } } },
  });
  const deptRole = me?.departmentMember?.deptRole ?? null;
  let subtreeUserIds: string[] = [];
  if (me?.departmentMember && (deptRole === 'leader' || deptRole === 'deputy')) {
    const members = await prisma.departmentMember.findMany({
      where: { department: { orgId: user.orgId, path: { startsWith: me.departmentMember.department.path } } },
      select: { userId: true },
    });
    subtreeUserIds = members.map((m) => m.userId);
  }
  return decideStaffScope({ selfId: user.id, role: user.role, hasViewAll: false, deptRole, subtreeUserIds });
}

export function staffUserWhere(s: StaffScope): Prisma.UserWhereInput {
  return s.all ? {} : { id: { in: s.userIds } };
}

export function staffNickWhere(s: StaffScope): Prisma.ZaloAccountWhereInput {
  return s.all ? {} : { ownerUserId: { in: s.userIds } };
}

export function staffContactWhere(s: StaffScope): Prisma.ContactWhereInput {
  return s.all ? {} : { contactAccess: { some: { userId: { in: s.userIds } } } };
}

export function staffApptWhere(s: StaffScope): Prisma.AppointmentWhereInput {
  return s.all ? {} : { assignedUserId: { in: s.userIds } };
}

/** Nick còn sống trong phạm vi nhân viên — cho truy vấn SQL thô cần danh sách id. */
export async function staffNickIds(orgId: string, s: StaffScope): Promise<string[]> {
  const rows = await prisma.zaloAccount.findMany({
    where: { orgId, archivedAt: null, ...staffNickWhere(s) },
    select: { id: true },
  });
  return rows.map((r) => r.id);
}
