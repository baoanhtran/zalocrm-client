<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<!-- Copyright (C) 2026 Nguyễn Tiến Lộc -->
<!--
  PipelineReport — Pipeline & Chia lead (2026-12-15). Một API: GET /reports/pipeline.
  Trạng thái khách (status_id + ô "Tính là Chốt"), số ngày ở mỗi trạng thái, hiệu quả theo nguồn,
  sổ Chia lead tự động theo sale, lead chờ chia theo tỉnh, lead đã chia chưa được nhắn.
-->
<template>
  <div class="rpt">
    <div class="rpt-head">
      <div class="rpt-titles">
        <div class="ic"><v-icon icon="mdi-filter-variant" size="24" /></div>
        <div>
          <div class="rpt-h1">Pipeline &amp; Chia lead</div>
          <div class="rpt-sub">
            Khách đang nằm ở trạng thái nào và bao lâu, nguồn nào ra chốt, lead chia cho sale đã được
            nhắn chưa và còn bao nhiêu lead chờ chia.
          </div>
        </div>
      </div>
      <div class="rpt-actions">
        <button class="rk-btn ghost" :disabled="loading" @click="load">
          <v-icon icon="mdi-refresh" size="16" /> Làm mới
        </button>
      </div>
    </div>

    <div class="rpt-filters">
      <div class="seg">
        <button v-for="r in ranges" :key="r.key" :class="{ on: range === r.key }" @click="range = r.key">{{ r.label }}</button>
      </div>
      <span class="rk-hint">Kỳ áp cho "Tỉ lệ chốt" và "Hiệu quả theo nguồn"; các phần khác tính trên toàn bộ dữ liệu.</span>
    </div>

    <div v-if="loading" class="rk-loading">
      <v-icon icon="mdi-loading" size="20" class="mdi-spin" /> Đang tải báo cáo…
    </div>
    <div v-else-if="!data" class="rk-empty">Không tải được báo cáo. Bấm Làm mới để thử lại.</div>

    <template v-else>
      <!-- KPI -->
      <div class="grid g-4" style="margin-bottom:18px">
        <div class="kpi accent-ok">
          <div class="top"><span class="label">Tỉ lệ chốt</span><span class="kic"><v-icon icon="mdi-flag-checkered" size="17" /></span></div>
          <div class="val">{{ fmtNum(data.kpis.closeRate) }}<span class="u">%</span></div>
          <div class="delta flat">khách mới trong {{ rangeLabel.toLowerCase() }} đã chốt</div>
        </div>
        <div class="kpi">
          <div class="top"><span class="label">Số ngày TB ở một trạng thái</span><span class="kic"><v-icon icon="mdi-timer-sand" size="17" /></span></div>
          <div class="val">{{ fmtNum(data.kpis.avgDaysInStatus) }}<span class="u">ngày</span></div>
          <div class="delta flat">không tính trạng thái chốt / kết thúc</div>
        </div>
        <div class="kpi accent-warn">
          <div class="top"><span class="label">Lead chờ chia</span><span class="kic"><v-icon icon="mdi-tray-full" size="17" /></span></div>
          <div class="val">{{ fmtInt(data.kpis.waitingLeads) }}</div>
          <div class="delta flat">{{ data.distribution.enabled ? 'Chia lead tự động đang bật' : 'Chia lead tự động đang tắt' }}</div>
        </div>
        <div class="kpi accent-danger">
          <div class="top"><span class="label">Lead quá hạn chưa chốt</span><span class="kic"><v-icon icon="mdi-alarm" size="17" /></span></div>
          <div class="val">{{ fmtInt(data.kpis.overdueLeads) }}</div>
        </div>
      </div>

      <!-- Trạng thái + thời gian -->
      <div class="grid g-3" style="margin-bottom:14px">
        <div class="card col-2">
          <div class="card-h">
            <div class="t"><v-icon icon="mdi-chart-bar" size="17" /> Phân bố trạng thái khách</div>
            <div class="meta">{{ fmtInt(totalContacts) }} khách trong phạm vi</div>
          </div>
          <div class="card-b">
            <div v-if="statusRows.length" class="funnel">
              <div v-for="s in statusRows" :key="s.statusId ?? 'none'" class="stp">
                <div class="nm">{{ s.name }}</div>
                <div class="track">
                  <i :style="{ width: barWidth(s.count) + '%', background: s.color || undefined }"></i>
                  <div class="vv">{{ fmtInt(s.count) }}</div>
                </div>
                <div class="drop faint">{{ fmtNum(s.pct) }}%</div>
              </div>
            </div>
            <div v-else class="rk-empty">Chưa có dữ liệu.</div>
          </div>
        </div>

        <div class="card">
          <div class="card-h">
            <div class="t"><v-icon icon="mdi-timer-sand" size="17" /> Thời gian ở mỗi trạng thái</div>
            <div class="meta">ngày · trung bình</div>
          </div>
          <div class="card-b" style="padding:0">
            <table v-if="data.timeInStatus.length" class="tbl">
              <thead><tr><th>Trạng thái</th><th class="num">Lượt</th><th class="num">Số ngày TB</th></tr></thead>
              <tbody>
                <tr v-for="s in data.timeInStatus" :key="s.name">
                  <td>
                    <span v-if="isLong(s)" class="dot warn" style="margin-right:6px"></span>{{ s.name }}
                    <span v-if="s.closed" class="rk-hint" style="margin-left:4px">(trạng thái cuối)</span>
                  </td>
                  <td class="num">{{ fmtInt(s.samples) }}</td>
                  <td class="num">
                    <span v-if="isLong(s)" class="pill warn">{{ fmtNum(s.avgDays) }}</span>
                    <template v-else>{{ fmtNum(s.avgDays) }}</template>
                  </td>
                </tr>
              </tbody>
            </table>
            <div v-else class="rk-empty">Chưa có lần đổi trạng thái nào.</div>
          </div>
        </div>
      </div>

      <!-- Nguồn -->
      <div class="card" style="margin-bottom:14px">
        <div class="card-h">
          <div class="t"><v-icon icon="mdi-source-branch" size="17" /> Hiệu quả theo nguồn khách</div>
          <div class="meta">khách tạo trong {{ rangeLabel.toLowerCase() }}</div>
        </div>
        <div class="card-b" style="padding:0">
          <table v-if="data.bySource.length" class="tbl">
            <thead>
              <tr><th>Nguồn</th><th class="num">KH mới</th><th class="num">Đã nhắn</th><th class="num">Đã phân loại</th><th class="num">Chốt</th><th>Tỉ lệ chốt</th></tr>
            </thead>
            <tbody>
              <tr v-for="r in data.bySource" :key="r.group">
                <td>{{ r.label }}</td>
                <td class="num">{{ fmtInt(r.newContacts) }}</td>
                <td class="num">{{ fmtNum(r.contactedPct) }}%</td>
                <td class="num">{{ fmtNum(r.classifiedPct) }}%</td>
                <td class="num">{{ fmtInt(r.closed) }}</td>
                <td>
                  <div style="display:flex;align-items:center;gap:8px">
                    <div class="bar ok" style="flex:1;max-width:90px"><i :style="{ width: clampPct(r.closeRate) + '%' }"></i></div>
                    <span class="b">{{ fmtNum(r.closeRate) }}%</span>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
          <div v-else class="rk-empty">Không có khách mới trong kỳ.</div>
        </div>
      </div>

      <!-- Chia lead theo sale -->
      <div class="card" style="margin-bottom:14px">
        <div class="card-h">
          <div class="t"><v-icon icon="mdi-scale-balance" size="17" /> Chia lead tự động — theo sale</div>
          <div class="meta">toàn bộ sổ từ khi bật chia lead</div>
        </div>
        <div class="card-b" style="padding:0">
          <table v-if="data.distribution.byUser.length" class="tbl">
            <thead>
              <tr>
                <th>Sale</th><th class="num">Nhận (vòng 1)</th><th class="num">Chăm cùng (vòng 2)</th>
                <th class="num">Đã nhắn</th><th class="num">Đã phân loại</th><th class="num">Chốt</th><th class="num">Quá hạn</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="u in data.distribution.byUser" :key="u.userId">
                <td>{{ u.name || 'Không rõ' }}</td>
                <td class="num">{{ fmtInt(u.round1) }}</td>
                <td class="num">{{ fmtInt(u.round2) }}</td>
                <td class="num">{{ fmtInt(u.messaged) }}</td>
                <td class="num">{{ fmtInt(u.classified) }}</td>
                <td class="num">{{ fmtInt(u.closed) }}</td>
                <td class="num"><span class="pill" :class="overduePillCls(u.overdue)">{{ fmtInt(u.overdue) }}</span></td>
              </tr>
            </tbody>
          </table>
          <div v-else class="rk-empty">Chưa có lead nào được chia.</div>
        </div>
      </div>

      <div class="grid g-2">
        <div class="card">
          <div class="card-h">
            <div class="t"><v-icon icon="mdi-map-marker-question-outline" size="17" /> Lead chờ chia theo tỉnh</div>
            <div class="meta">{{ fmtInt(data.kpis.waitingLeads) }} lead</div>
          </div>
          <div class="card-b" style="padding:0">
            <table v-if="data.waitingByProvince.length" class="tbl">
              <thead><tr><th>Tỉnh</th><th class="num">Số lead</th><th>Lý do</th></tr></thead>
              <tbody>
                <tr v-for="(w, i) in data.waitingByProvince" :key="(w.province ?? '') + i">
                  <td>{{ w.province || '(chưa có tỉnh)' }}</td>
                  <td class="num">{{ fmtInt(w.count) }}</td>
                  <td><span class="pill" :class="w.reason === 'waiting' ? '' : 'warn'">{{ REASON_LABEL[w.reason] }}</span></td>
                </tr>
              </tbody>
            </table>
            <div v-else class="rk-empty">Không còn lead nào chờ chia.</div>
          </div>
        </div>

        <div class="card">
          <div class="card-h">
            <div class="t"><v-icon icon="mdi-alert-circle-outline" size="17" /> Lead đã chia chưa được nhắn</div>
            <div class="meta">chia quá 3 ngày · cũ nhất trước</div>
          </div>
          <div class="card-b" style="padding:0">
            <table v-if="data.untouched.length" class="tbl">
              <thead><tr><th>Khách hàng</th><th>Trạng thái</th><th class="num">Số ngày</th><th>Sale</th></tr></thead>
              <tbody>
                <tr v-for="s in data.untouched" :key="s.contactId + s.saleName">
                  <td>{{ s.contactName }}</td>
                  <td>{{ s.status || 'Chưa phân loại' }}</td>
                  <td class="num"><span class="pill" :class="stuckPillCls(s.daysSinceAssigned)">{{ fmtInt(s.daysSinceAssigned) }}</span></td>
                  <td>{{ s.saleName || '—' }}</td>
                </tr>
              </tbody>
            </table>
            <div v-else class="rk-empty">Lead nào cũng đã được nhắn.</div>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { api } from '@/api';
import { ref, computed, onMounted, watch } from 'vue';

type Reason = 'no_province' | 'no_branch' | 'waiting';
interface PipelineData {
  from: string;
  to: string;
  kpis: { closeRate: number; avgDaysInStatus: number; waitingLeads: number; overdueLeads: number };
  statusDist: Array<{ statusId: string | null; name: string; color: string | null; count: number; pct: number }>;
  timeInStatus: Array<{ name: string; avgDays: number; samples: number; closed: boolean }>;
  bySource: Array<{ group: string; label: string; newContacts: number; contactedPct: number; classifiedPct: number; closed: number; closeRate: number }>;
  distribution: {
    enabled: boolean;
    byUser: Array<{ userId: string; name: string; round1: number; round2: number; messaged: number; classified: number; closed: number; overdue: number }>;
  };
  waitingByProvince: Array<{ province: string | null; count: number; reason: Reason }>;
  untouched: Array<{ contactId: string; contactName: string; status: string | null; daysSinceAssigned: number; saleName: string }>;
}

const REASON_LABEL: Record<Reason, string> = {
  no_province: 'Chưa có tỉnh',
  no_branch: 'Chưa có sale nhận tỉnh này',
  waiting: 'Chờ lượt chia',
};
/** Trạng thái giữ khách lâu hơn số ngày này thì tô vàng. */
const LONG_DAYS = 30;
/** Trạng thái chốt / kết thúc thì khách nằm luôn — số ngày dài là bình thường, không cảnh báo. */
const isLong = (s: { avgDays: number; closed: boolean }) => !s.closed && s.avgDays > LONG_DAYS;

const loading = ref(true);
const data = ref<PipelineData | null>(null);
const range = ref<'7d' | '30d' | 'quarter'>('30d');
const ranges = [
  { key: '7d' as const, label: '7 ngày', days: 7 },
  { key: '30d' as const, label: '30 ngày', days: 30 },
  { key: 'quarter' as const, label: '90 ngày', days: 90 },
];
const rangeLabel = computed(() => ranges.find((r) => r.key === range.value)?.label ?? '');

function ymd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function dateRange(): { from: string; to: string } {
  const days = ranges.find((r) => r.key === range.value)?.days ?? 30;
  const to = new Date();
  const from = new Date();
  from.setDate(from.getDate() - (days - 1));
  return { from: ymd(from), to: ymd(to) };
}

const vi = new Intl.NumberFormat('vi-VN');
const vi1 = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 1 });
const fmtInt = (v: unknown) => (Number.isFinite(Number(v)) ? vi.format(Math.round(Number(v))) : '0');
const fmtNum = (v: unknown) => (Number.isFinite(Number(v)) ? vi1.format(Number(v)) : '0');
const clampPct = (v: unknown) => Math.max(0, Math.min(100, Number(v) || 0));

/** Bỏ trạng thái 0 khách cho gọn; "Chưa phân loại" luôn hiện để thấy bao nhiêu khách chưa xếp. */
const statusRows = computed(() =>
  (data.value?.statusDist ?? []).filter((s) => s.count > 0 || s.statusId === null),
);
const totalContacts = computed(() => (data.value?.statusDist ?? []).reduce((a, s) => a + s.count, 0));
const statusMax = computed(() => Math.max(1, ...statusRows.value.map((s) => s.count)));
const barWidth = (n: number) => Math.max(2, (n / statusMax.value) * 100);

function overduePillCls(n: number): string {
  if (n >= 10) return 'danger';
  if (n >= 3) return 'warn';
  return '';
}
function stuckPillCls(n: number): string {
  if (n >= 21) return 'danger';
  if (n >= 10) return 'warn';
  return '';
}

async function load() {
  loading.value = true;
  try {
    data.value = (await api.get<PipelineData>('/reports/pipeline', { params: dateRange() })).data;
  } catch (e) {
    console.error('[PipelineReport] load failed', e);
    data.value = null;
  } finally {
    loading.value = false;
  }
}

onMounted(load);
watch(range, load);
</script>

<style scoped>
.mdi-spin { animation: rpt-spin 0.9s linear infinite; }
@keyframes rpt-spin { to { transform: rotate(360deg); } }
.rk-hint { font-size: 12px; color: var(--rk-muted, #6b7280); margin-left: 10px; }
</style>
