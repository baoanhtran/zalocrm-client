// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Nguyễn Tiến Lộc
/**
 * use-dashboard-action-hub.ts — dữ liệu 3 tab Dashboard (me / team / system) + bộ chọn xem hộ.
 *
 *   - Sale            → chỉ /me
 *   - Trưởng phòng    → /me + /team
 *   - Admin/owner     → /me + /team + /system
 *
 * 2026-11-13: bỏ Lead Pool + Phiên theo dõi; "của ai" tính theo phạm vi xem (backend
 * viewer-scope.ts), trạng thái khách lấy từ bảng statuses. Server vẫn tự kiểm quyền —
 * ở đây chỉ ẩn/hiện tab.
 */
import { ref, computed } from 'vue';
import { api } from '@/api';
import { useAuthStore } from '@/stores/auth';

export interface PrivacySplit {
  public: number;
  private: number;
}

export interface MeKpi {
  unreplied: PrivacySplit;
  todayAppointments: number;
  dormantContacts: PrivacySplit;
  totalContacts: number;
  newContactsToday: number;
  closedThisMonth: number;
}

export interface ReminderAppt {
  id: string;
  title: string | null;
  appointmentDate: string;
  appointmentTime: string | null;
  location: string | null;
  contactId?: string;
  contactName?: string | null;
}
export interface RemindersBlock {
  overdue: ReminderAppt[];
  today: ReminderAppt[];
  tomorrow: ReminderAppt[];
  birthdays: Array<{ id: string; contactName: string }>;
}
export interface ScoresBlock {
  intentAvg: number;
  intentHi: number;
  intentMid: number;
  engagementAvg: number;
  engHi: number;
  engMid: number;
  priorityHigh: number;
}
export interface InteractionToday {
  sent: number;
  replied: number;
  replyRate: number;
  newFriends: number;
  newContacts: number;
}

export interface UrgentItem {
  conversationId: string;
  contactId?: string;
  contactName: string;
  contactAvatar?: string;
  unreadCount: number;
  lastMessageAt: string | null;
  nickName: string;
  statusName?: string | null;
  statusColor?: string | null;
  /** Preview tin cuối (đã redact theo privacy) + cờ blur + nick riêng tư */
  messagePreview?: string;
  redacted?: boolean;
  isPrivateNick?: boolean;
}

export interface QuotaNick {
  id: string;
  displayName: string;
  isPrivate: boolean;
  /** null = nick riêng tư của người khác (che số). */
  sentToday: number | null;
  cap: number | null;
}

export interface StatusCount {
  statusId: string | null;
  name: string;
  color: string | null;
  count: number;
}

export interface MeResponse {
  targetUserId: string;
  isViewingSelf: boolean;
  scope: { nickAll: boolean; contactAll: boolean; nickCount: number };
  kpi: MeKpi;
  urgent: UrgentItem[];
  reminders: RemindersBlock;
  quotaNicks: QuotaNick[];
  quotaNickTotal: number;
  scores: ScoresBlock;
  statusBreakdown: StatusCount[];
  topTags: Array<{ tag: string; count: number }>;
  interactionToday: InteractionToday;
}

export interface TeamUser {
  userId: string;
  fullName: string;
  email: string;
  avatarUrl: string | null;
  departmentName: string | null;
  deptRole: string | null;
  hasPrivateNick: boolean;
  privateNickCount: number;
  unreplied: PrivacySplit;
  todayAppointments: number;
  totalContacts: number;
  closedThisWeek: number;
}

export interface TeamResponse {
  scope: { all: boolean; userCount: number };
  teamKpi: {
    unreplied: PrivacySplit;
    todayAppointments: number;
    totalContacts: number;
    closedThisWeek: number;
  };
  topUser: { userId: string; fullName: string; closedThisWeek: number } | null;
  perUser: TeamUser[];
  responsePerf: { sent: number; replied: number; replyRate: number; forgotten: number };
}

export interface SystemResponse {
  orgKpi: {
    totalNicks: number;
    nickHealth: { healthy: number; needRelogin: number; private: number };
    newContactsThisMonth: number;
    totalContacts: number;
    auditCountToday: number;
  };
  deptRanking: Array<{
    departmentId: string | null;
    departmentName: string;
    memberCount: number;
    newContactsThisMonth: number;
    closedThisMonth: number;
  }>;
  funnel: StatusCount[];
  recentAudit: Array<{
    id: string;
    actorName: string;
    actorId?: string;
    action: string;
    details: Record<string, unknown>;
    createdAt: string;
  }>;
}

export interface PickerUser {
  id: string;
  fullName: string;
  email: string;
  departmentId?: string;
  departmentName?: string;
  isSelf: boolean;
}

export function useDashboardActionHub() {
  const auth = useAuthStore();
  const me = ref<MeResponse | null>(null);
  const team = ref<TeamResponse | null>(null);
  const system = ref<SystemResponse | null>(null);
  const pickerUsers = ref<PickerUser[]>([]);
  const pickerCanViewAll = ref(false);

  // Người đang được xem (bộ chọn xem hộ). null = chính mình.
  const viewAsUserId = ref<string | null>(null);

  const loadingMe = ref(false);
  const loadingTeam = ref(false);
  const loadingSystem = ref(false);

  // auth.isManager = leader/deputy/admin/grant view_all → tab "Quản lý team".
  const isAdmin = computed(() => auth.isAdmin);
  const hasTeamSection = computed(() => auth.isManager);
  const hasSystemSection = computed(() => isAdmin.value);

  async function fetchMe(asUserId?: string | null) {
    loadingMe.value = true;
    try {
      const params = asUserId ? { asUserId } : {};
      const res = await api.get('/dashboard/action-hub/me', { params });
      me.value = res.data;
      viewAsUserId.value = asUserId ?? null;
    } catch (err: any) {
      console.error('[dashboard-hub] fetchMe error:', err?.response?.data ?? err);
      throw err;
    } finally {
      loadingMe.value = false;
    }
  }

  async function fetchTeam() {
    loadingTeam.value = true;
    try {
      const res = await api.get('/dashboard/action-hub/team');
      team.value = res.data;
    } catch (err: any) {
      // 403 nếu user không có quyền — im lặng, không làm vỡ UI
      if (err?.response?.status !== 403) {
        console.error('[dashboard-hub] fetchTeam error:', err?.response?.data ?? err);
      }
      team.value = null;
    } finally {
      loadingTeam.value = false;
    }
  }

  async function fetchSystem() {
    loadingSystem.value = true;
    try {
      const res = await api.get('/dashboard/action-hub/system');
      system.value = res.data;
    } catch (err: any) {
      if (err?.response?.status !== 403) {
        console.error('[dashboard-hub] fetchSystem error:', err?.response?.data ?? err);
      }
      system.value = null;
    } finally {
      loadingSystem.value = false;
    }
  }

  async function fetchPickerUsers() {
    try {
      const res = await api.get('/dashboard/action-hub/picker/users');
      pickerUsers.value = res.data.users;
      pickerCanViewAll.value = res.data.canViewAll;
    } catch (err) {
      console.error('[dashboard-hub] picker/users error:', err);
    }
  }

  async function fetchAll() {
    const tasks: Promise<void>[] = [fetchMe()];
    if (hasTeamSection.value || isAdmin.value) {
      tasks.push(fetchTeam());
      tasks.push(fetchPickerUsers());
    }
    if (hasSystemSection.value) tasks.push(fetchSystem());
    await Promise.all(tasks);
  }

  return {
    me,
    team,
    system,
    pickerUsers,
    pickerCanViewAll,
    viewAsUserId,
    loadingMe,
    loadingTeam,
    loadingSystem,
    isAdmin,
    hasTeamSection,
    hasSystemSection,
    fetchMe,
    fetchTeam,
    fetchSystem,
    fetchPickerUsers,
    fetchAll,
  };
}
