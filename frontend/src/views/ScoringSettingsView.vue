<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<!-- Copyright (C) 2026 Nguyễn Tiến Lộc -->
<!--
  Trang "Chấm điểm khách hàng" (Cài đặt → CRM, chỉ owner/admin).
  2026-11-13 (user chốt 1A): sửa được CẢ HAI bộ quy tắc trên cùng một trang —
    (1) quy tắc cộng/trừ điểm khách (tự động + theo từ khoá) → điểm "Ý định mua" / "Tương tác";
    (2) điểm tương tác từng ngày + ngưỡng nhãn nóng/nguội → báo cáo Engagement.
-->
<template>
  <div class="settings-view">
    <header class="settings-header">
      <button class="back-btn" @click="$router.back()">← Quay lại</button>
      <div>
        <h1>Chấm điểm khách hàng</h1>
        <p class="sub">Điểm khách = phần Tương tác và phần Ý định mua cộng theo trọng số. Nhãn nóng/nguội ở báo cáo Engagement tính theo mục "Tương tác &amp; nhãn nóng/nguội".</p>
      </div>
    </header>

    <div v-if="loading" class="loading">Đang tải…</div>

    <div v-else-if="config" class="settings-cards">
      <!-- A. Trọng số -->
      <section class="card">
        <h2>Trọng số các phần điểm — tổng phải bằng 100</h2>
        <div class="weight-rows">
          <div class="weight-row">
            <label>Tương tác</label>
            <input v-model.number="weights.engagement" type="number" min="0" max="100" />
            <span class="unit">%</span>
          </div>
          <div class="weight-row">
            <label>Ý định mua</label>
            <input v-model.number="weights.intent" type="number" min="0" max="100" />
            <span class="unit">%</span>
          </div>
          <div class="weight-row">
            <label>Phù hợp</label>
            <input v-model.number="weights.fit" type="number" min="0" max="100" />
            <span class="unit">% <em class="muted">chưa có quy tắc tự động — nên để 0</em></span>
          </div>
          <div class="weight-row">
            <label>Đà tăng nhiệt</label>
            <input v-model.number="weights.velocity" type="number" min="0" max="100" />
            <span class="unit">% <em class="muted">chưa có quy tắc tự động — nên để 0</em></span>
          </div>
        </div>
        <div class="sum-row" :class="{ invalid: weightSum !== 100 }">
          Tổng: {{ weightSum }}%
          <span v-if="weightSum !== 100" class="error-hint">— phải bằng 100%</span>
        </div>
      </section>

      <!-- B. Giảm điểm khi im lặng -->
      <section class="card">
        <h2>Giảm điểm khi khách im lặng</h2>
        <p class="hint">Mỗi ngày khách không nhắn, phần Tương tác bị trừ số điểm dưới đây.</p>
        <div class="weight-rows">
          <div class="weight-row"><label>Im lặng 3–7 ngày</label><input v-model.number="decay.day3to7" type="number" max="0" /><span class="unit">điểm/ngày</span></div>
          <div class="weight-row"><label>Im lặng 7–14 ngày</label><input v-model.number="decay.day7to14" type="number" max="0" /><span class="unit">điểm/ngày</span></div>
          <div class="weight-row"><label>Im lặng 14–30 ngày</label><input v-model.number="decay.day14to30" type="number" max="0" /><span class="unit">điểm/ngày</span></div>
          <div class="weight-row"><label>Im lặng 30–60 ngày</label><input v-model.number="decay.day30to60" type="number" max="0" /><span class="unit">điểm/ngày</span></div>
        </div>
      </section>

      <!-- D. Tương tác & nhãn nóng/nguội -->
      <section class="card">
        <h2>Tương tác &amp; nhãn nóng/nguội (báo cáo Engagement)</h2>
        <p class="hint">Mỗi ngày, mỗi khách được cộng điểm theo từng lần tương tác dưới đây (tối đa 100 điểm/ngày). Nhãn xếp theo 28 ngày gần nhất.</p>
        <div class="two-col">
          <div>
            <h3>Điểm mỗi lần trong ngày</h3>
            <div class="weight-rows">
              <div v-for="f in WEIGHT_FIELDS" :key="f.key" class="weight-row">
                <label>{{ f.label }}</label>
                <input v-model.number="engWeights[f.key]" type="number" min="0" max="100" />
                <span class="unit">điểm</span>
              </div>
            </div>
          </div>
          <div>
            <h3>Ngưỡng xếp nhãn (xét lần lượt từ trên xuống)</h3>
            <ol class="rule-steps">
              <li>
                <b>Chưa đủ dữ liệu</b> khi có tương tác dưới
                <input v-model.number="engTh.noiseMinActiveDays" type="number" min="0" max="28" class="inl" /> ngày
                và tổng điểm 28 ngày dưới <input v-model.number="engTh.noiseMinTotal" type="number" min="0" class="inl" />
              </li>
              <li>
                <b>Nóng</b> khi tuần này tăng từ <input v-model.number="engTh.hotTrendAtLeast" type="number" min="0" max="200" class="inl" />%
                và điểm trung bình tuần này từ <input v-model.number="engTh.hotWeekAvgAtLeast" type="number" min="0" max="100" class="inl" />
                <em class="muted">(trừ khách đã ở mức Bền)</em>
              </li>
              <li><b>Lạnh</b> khi điểm trung bình 28 ngày dưới <input v-model.number="engTh.coldAvgBelow" type="number" min="0" max="100" class="inl" /></li>
              <li>
                <b>Đang nguội</b> khi tuần này giảm từ
                <input v-model.number="coolingDropPct" type="number" min="0" max="100" class="inl" />% trở lên so với tuần trước
              </li>
              <li><b>Bền</b> khi điểm trung bình 28 ngày từ <input v-model.number="engTh.championAvgAtLeast" type="number" min="0" max="100" class="inl" /></li>
              <li><b>Ổn định</b>: các trường hợp còn lại</li>
            </ol>
          </div>
        </div>
        <div v-if="recompute" class="recompute-line" :class="{ running: recompute.running, failed: !!recompute.error }">
          <template v-if="recompute.running">Đang tính lại điểm tương tác và nhãn cho toàn bộ khách…</template>
          <template v-else-if="recompute.error">Tính lại thất bại: {{ recompute.error }}</template>
          <template v-else-if="recompute.finishedAt">
            Đã tính lại lúc {{ hm(recompute.finishedAt) }} — {{ recompute.result?.contactsReclassified ?? 0 }} khách được xếp lại nhãn.
          </template>
        </div>
      </section>

      <!-- C. Cờ điều khiển -->
      <section class="card">
        <h2>Tuỳ chọn</h2>
        <div class="toggle-row"><label><input v-model="flags.autoPromote" type="checkbox" /><span>Tự động chuyển giai đoạn khách khi đủ điểm</span></label></div>
        <div class="toggle-row"><label><input v-model="flags.stuckDetectionEnabled" type="checkbox" /><span>Phát hiện khách đình trệ (mỗi sáng)</span></label></div>
        <div class="toggle-row"><label><input v-model="flags.explainabilityEnabled" type="checkbox" /><span>Lưu chi tiết tín hiệu (cần cho cột "Tín hiệu mua" ở báo cáo Engagement)</span></label></div>
      </section>

      <section class="card actions-card">
        <div class="action-buttons">
          <button class="btn-primary" :disabled="saving || weightSum !== 100" @click="save">
            {{ saving ? 'Đang lưu…' : 'Lưu cấu hình' }}
          </button>
          <button class="btn-secondary" :disabled="recomputing" @click="recomputeScores">
            {{ recomputing ? 'Đang tính lại…' : 'Tính lại toàn bộ điểm khách' }}
          </button>
          <button class="btn-danger" :disabled="resetting" @click="resetDefaults">
            {{ resetting ? 'Đang khôi phục…' : 'Khôi phục bộ mặc định' }}
          </button>
        </div>
        <p class="hint" style="margin:8px 0 0">"Lưu cấu hình" áp cho trọng số, giảm điểm, tương tác &amp; tuỳ chọn. Quy tắc bên dưới lưu riêng từng dòng.</p>
      </section>

      <!-- E. Quy tắc cộng/trừ điểm -->
      <section class="card">
        <h2>Quy tắc cộng/trừ điểm</h2>
        <p class="hint">
          "Tối đa 24h" tính bằng điểm: quy tắc ngừng cộng khi đã cộng đủ số điểm đó trong 24 giờ. Để trống = không giới hạn.
        </p>

        <h3>Tự động (hệ thống tự nhận biết)</h3>
        <table class="rules-table">
          <thead><tr><th>Tên</th><th>Phần</th><th class="w-num">Điểm</th><th class="w-num">Tối đa 24h</th><th class="w-num">Tối đa tổng</th><th>Bật</th><th class="w-act"></th></tr></thead>
          <tbody>
            <tr v-for="r in actionRows" :key="r.id" :class="{ off: !r.draft.enabled }">
              <td><input v-model="r.draft.label" class="cell-input" /></td>
              <td class="muted">{{ dimLabel(r.rule.dimension) }}</td>
              <td><input v-model.number="r.draft.delta" type="number" class="cell-num" :class="r.draft.delta > 0 ? 'pos' : 'neg'" /></td>
              <td><input v-model="r.draft.capPerDay" type="number" min="0" class="cell-num" placeholder="—" /></td>
              <td><input v-model="r.draft.capTotal" type="number" min="0" class="cell-num" placeholder="—" /></td>
              <td><input v-model="r.draft.enabled" type="checkbox" /></td>
              <td class="w-act">
                <template v-if="isDirty(r)">
                  <button class="mini primary" :disabled="r.saving" @click="saveRow(r)">Lưu</button>
                  <button class="mini" @click="resetRow(r)">Huỷ</button>
                </template>
              </td>
            </tr>
          </tbody>
        </table>

        <div class="kw-head">
          <h3>Theo từ khoá trong tin nhắn của khách</h3>
          <button class="btn-secondary" @click="addKeywordRule">+ Thêm quy tắc từ khoá</button>
        </div>
        <p class="hint">Khớp kiểu "tin nhắn có chứa cụm từ", không phân biệt hoa thường. Có dấu khác không dấu — nên nhập cả hai dạng (vd "giá bao nhiêu" và "gia bao nhieu"). Mỗi tin chỉ kích một quy tắc một lần. Gõ từ khoá rồi bấm Enter.</p>
        <table class="rules-table">
          <thead><tr><th>Tên</th><th>Phần</th><th class="w-num">Điểm</th><th class="w-num">Tối đa 24h</th><th class="w-num">Tối đa tổng</th><th>Từ khoá</th><th>Bật</th><th class="w-act"></th></tr></thead>
          <tbody>
            <tr v-for="r in keywordRows" :key="r.id" :class="{ off: !r.draft.enabled, fresh: r.isNew }">
              <td><input v-model="r.draft.label" class="cell-input" placeholder="Tên quy tắc" /></td>
              <td>
                <select v-model="r.draft.dimension" class="cell-select">
                  <option value="intent">Ý định mua</option>
                  <option value="engagement">Tương tác</option>
                </select>
              </td>
              <td><input v-model.number="r.draft.delta" type="number" class="cell-num" :class="r.draft.delta > 0 ? 'pos' : 'neg'" /></td>
              <td><input v-model="r.draft.capPerDay" type="number" min="0" class="cell-num" placeholder="—" /></td>
              <td><input v-model="r.draft.capTotal" type="number" min="0" class="cell-num" placeholder="—" /></td>
              <td class="kw-cell">
                <span v-for="(k, i) in r.draft.keywords" :key="k + i" class="kw-chip">{{ k }}<button class="kw-x" title="Bỏ từ khoá" @click="r.draft.keywords.splice(i, 1)">×</button></span>
                <input v-model="r.kwInput" class="kw-input" placeholder="thêm từ khoá…" @keydown.enter.prevent="addKeyword(r)" @blur="addKeyword(r)" />
              </td>
              <td><input v-model="r.draft.enabled" type="checkbox" /></td>
              <td class="w-act">
                <template v-if="r.isNew">
                  <button class="mini primary" :disabled="r.saving" @click="saveRow(r)">Thêm</button>
                  <button class="mini" @click="dropNewRow(r)">Bỏ</button>
                </template>
                <template v-else-if="isDirty(r)">
                  <button class="mini primary" :disabled="r.saving" @click="saveRow(r)">Lưu</button>
                  <button class="mini" @click="resetRow(r)">Huỷ</button>
                </template>
                <button v-else class="mini danger" :disabled="r.saving" @click="deleteRow(r)">Xoá</button>
              </td>
            </tr>
            <tr v-if="!keywordRows.length"><td colspan="8" class="muted" style="text-align:center;padding:12px">Chưa có quy tắc từ khoá</td></tr>
          </tbody>
        </table>
      </section>
    </div>

    <div v-if="toast" class="toast" :class="toast.type">{{ toast.message }}</div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, reactive, onMounted, onUnmounted } from 'vue';
import {
  useScoring,
  type ScoringConfig,
  type SignalRule,
  type EngagementWeights,
  type EngagementThresholds,
  type EngagementRecomputeStatus,
} from '@/composables/use-scoring';

const scoring = useScoring();

const loading = ref(false);
const saving = ref(false);
const recomputing = ref(false);
const resetting = ref(false);
const config = ref<ScoringConfig | null>(null);
const toast = ref<{ type: 'success' | 'error'; message: string } | null>(null);
const recompute = ref<EngagementRecomputeStatus | null>(null);
let pollTimer: ReturnType<typeof setInterval> | null = null;

const weights = reactive({ engagement: 50, intent: 50, fit: 0, velocity: 0 });
const decay = reactive({ day3to7: -1, day7to14: -3, day14to30: -5, day30to60: -8 });
const flags = reactive({ autoPromote: true, stuckDetectionEnabled: true, explainabilityEnabled: true });
const engWeights = reactive<EngagementWeights>({
  call: 35, reaction: 30, voiceMsg: 30, quoteReply: 25, customerInitiated: 20,
  mediaShare: 15, missedCall: 5, inboundMsg: 5, outboundMsg: 5,
});
const engTh = reactive<EngagementThresholds>({
  noiseMinActiveDays: 3, noiseMinTotal: 30, coldAvgBelow: 15, coolingTrendAtMost: -30,
  championAvgAtLeast: 75, hotTrendAtLeast: 20, hotWeekAvgAtLeast: 40,
});
// Giao diện hiện "giảm từ X%" (số dương); lưu xuống là số âm.
const coolingDropPct = computed({
  get: () => -engTh.coolingTrendAtMost,
  set: (v: number) => { engTh.coolingTrendAtMost = -Math.abs(Number(v) || 0); },
});

const WEIGHT_FIELDS: Array<{ key: keyof EngagementWeights; label: string }> = [
  { key: 'call', label: 'Khách gọi điện (được nghe)' },
  { key: 'reaction', label: 'Khách thả tim / reaction' },
  { key: 'voiceMsg', label: 'Khách gửi tin thoại' },
  { key: 'quoteReply', label: 'Khách trả lời trích dẫn' },
  { key: 'customerInitiated', label: 'Khách nhắn trước trong ngày' },
  { key: 'mediaShare', label: 'Khách gửi ảnh / file / sticker' },
  { key: 'missedCall', label: 'Khách gọi nhỡ' },
  { key: 'inboundMsg', label: 'Mỗi tin khách gửi' },
  { key: 'outboundMsg', label: 'Mỗi tin mình gửi' },
];

const weightSum = computed(() => weights.engagement + weights.intent + weights.fit + weights.velocity);

// ── Quy tắc: mỗi dòng giữ bản nháp riêng để sửa tại chỗ ─────────────────────
interface RuleDraft {
  label: string;
  delta: number;
  capPerDay: number | string | null;
  capTotal: number | string | null;
  keywords: string[];
  enabled: boolean;
  dimension: 'engagement' | 'intent';
}
interface RuleRow {
  id: string;
  rule: SignalRule;
  draft: RuleDraft;
  kwInput: string;
  saving: boolean;
  isNew: boolean;
}
const rows = ref<RuleRow[]>([]);
const actionRows = computed(() => rows.value.filter((r) => r.rule.ruleType === 'action'));
const keywordRows = computed(() => rows.value.filter((r) => r.rule.ruleType === 'keyword'));

function toDraft(r: SignalRule): RuleDraft {
  return {
    label: r.label,
    delta: r.delta,
    capPerDay: r.capPerDay,
    capTotal: r.capTotal,
    keywords: [...(r.keywords ?? [])],
    enabled: r.enabled,
    dimension: r.dimension === 'engagement' ? 'engagement' : 'intent',
  };
}
function toRow(r: SignalRule): RuleRow {
  return { id: r.id, rule: r, draft: toDraft(r), kwInput: '', saving: false, isNew: false };
}
/** Ô số để trống → null (không giới hạn). */
function capValue(v: number | string | null): number | null {
  if (v === null || v === '' || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function isDirty(r: RuleRow): boolean {
  const a = r.draft;
  const b = r.rule;
  return a.label !== b.label || a.delta !== b.delta || capValue(a.capPerDay) !== b.capPerDay
    || capValue(a.capTotal) !== b.capTotal || a.enabled !== b.enabled
    || (b.ruleType === 'keyword' && (a.dimension !== b.dimension || a.keywords.join('\n') !== (b.keywords ?? []).join('\n')));
}
function resetRow(r: RuleRow) { r.draft = toDraft(r.rule); r.kwInput = ''; }
function addKeyword(r: RuleRow) {
  const parts = r.kwInput.split(',').map((s) => s.trim()).filter(Boolean);
  for (const p of parts) {
    if (!r.draft.keywords.some((k) => k.toLocaleLowerCase('vi') === p.toLocaleLowerCase('vi'))) r.draft.keywords.push(p);
  }
  r.kwInput = '';
}
function addKeywordRule() {
  const tmp: SignalRule = {
    id: `new-${Date.now()}`, signalKey: '', dimension: 'intent', ruleType: 'keyword', delta: 10,
    capPerDay: 10, capTotal: null, keywords: [], label: '', applicableStages: [], enabled: true,
  };
  rows.value.push({ ...toRow(tmp), isNew: true });
}
function dropNewRow(r: RuleRow) { rows.value = rows.value.filter((x) => x !== r); }

function errMsg(err: any, fallback: string): string {
  return err?.response?.data?.message || err?.response?.data?.error || err?.message || fallback;
}

async function saveRow(r: RuleRow) {
  addKeyword(r);
  const body = {
    label: r.draft.label,
    delta: Number(r.draft.delta),
    capPerDay: capValue(r.draft.capPerDay),
    capTotal: capValue(r.draft.capTotal),
    enabled: r.draft.enabled,
    ...(r.rule.ruleType === 'keyword' ? { keywords: r.draft.keywords, dimension: r.draft.dimension } : {}),
  };
  r.saving = true;
  const wasNew = r.isNew;
  try {
    const saved = wasNew ? await scoring.createSignalRule(body) : await scoring.updateSignalRule(r.id, body);
    Object.assign(r, toRow(saved));
    showToast('success', wasNew ? 'Đã thêm quy tắc' : 'Đã lưu quy tắc');
  } catch (err: any) {
    showToast('error', errMsg(err, 'Lưu quy tắc thất bại'));
  } finally {
    r.saving = false;
  }
}

async function deleteRow(r: RuleRow) {
  if (!window.confirm(`Xoá quy tắc "${r.rule.label}"?`)) return;
  r.saving = true;
  try {
    await scoring.deleteSignalRule(r.id);
    rows.value = rows.value.filter((x) => x !== r);
    showToast('success', 'Đã xoá quy tắc');
  } catch (err: any) {
    r.saving = false;
    showToast('error', errMsg(err, 'Xoá quy tắc thất bại'));
  }
}

// ── Cấu hình chung ───────────────────────────────────────────────────────────
function dimLabel(d: string): string {
  return d === 'engagement' ? 'Tương tác' : d === 'intent' ? 'Ý định mua' : d === 'fit' ? 'Phù hợp' : d === 'velocity' ? 'Đà tăng nhiệt' : d;
}
function hm(iso: string): string {
  const d = new Date(iso);
  return `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`;
}
function showToast(type: 'success' | 'error', message: string) {
  toast.value = { type, message };
  setTimeout(() => { toast.value = null; }, 3500);
}

function applyConfig(c: ScoringConfig) {
  config.value = c;
  Object.assign(weights, c.weights);
  Object.assign(decay, c.decay);
  flags.autoPromote = c.autoPromote;
  flags.stuckDetectionEnabled = c.stuckDetectionEnabled;
  flags.explainabilityEnabled = c.explainabilityEnabled;
  if (c.engagement) {
    Object.assign(engWeights, c.engagement.weights);
    Object.assign(engTh, c.engagement.thresholds);
  }
}

async function load() {
  loading.value = true;
  try {
    const [c, rules, status] = await Promise.all([
      scoring.getScoringConfig(),
      scoring.getSignalRules(),
      scoring.getEngagementRecomputeStatus().catch(() => null),
    ]);
    applyConfig(c);
    rows.value = rules.map(toRow);
    if (status && (status.running || status.finishedAt)) trackRecompute(status);
  } catch (err: any) {
    showToast('error', errMsg(err, 'Không tải được cấu hình'));
  } finally {
    loading.value = false;
  }
}

function trackRecompute(status: EngagementRecomputeStatus | null) {
  recompute.value = status;
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  if (!status?.running) return;
  pollTimer = setInterval(async () => {
    try {
      const s = await scoring.getEngagementRecomputeStatus();
      recompute.value = s;
      if (!s.running && pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    } catch { /* thử lại lượt sau */ }
  }, 2000);
}

async function save() {
  if (weightSum.value !== 100) { showToast('error', 'Tổng trọng số phải bằng 100'); return; }
  saving.value = true;
  try {
    const res = await scoring.updateScoringConfig({
      weightEngagement: weights.engagement,
      weightIntent: weights.intent,
      weightFit: weights.fit,
      weightVelocity: weights.velocity,
      decayDay3to7: decay.day3to7,
      decayDay7to14: decay.day7to14,
      decayDay14to30: decay.day14to30,
      decayDay30to60: decay.day30to60,
      autoPromote: flags.autoPromote,
      stuckDetectionEnabled: flags.stuckDetectionEnabled,
      explainabilityEnabled: flags.explainabilityEnabled,
      engagement: { weights: { ...engWeights }, thresholds: { ...engTh } },
    });
    applyConfig(res);
    if (res.engagementRecompute) trackRecompute(res.engagementRecompute);
    showToast('success', res.engagementRecompute ? 'Đã lưu — đang tính lại nhãn nóng/nguội' : 'Đã lưu cấu hình');
  } catch (err: any) {
    showToast('error', 'Lưu thất bại: ' + errMsg(err, ''));
  } finally {
    saving.value = false;
  }
}

async function recomputeScores() {
  recomputing.value = true;
  try {
    const result = await scoring.recomputeAll();
    showToast('success', `Đã tính lại điểm ${result.total} cặp khách–nick, ${result.updated} thay đổi`);
  } catch (err: any) {
    showToast('error', errMsg(err, 'Tính lại thất bại'));
  } finally {
    recomputing.value = false;
  }
}

async function resetDefaults() {
  if (!window.confirm('Khôi phục bộ quy tắc mặc định (du học/XKLĐ)?\n\nToàn bộ quy tắc cộng/trừ điểm sẽ được thay bằng bộ mặc định; trọng số, giảm điểm và cấu hình tương tác về mặc định. Quy tắc bạn tự thêm sẽ mất.')) return;
  resetting.value = true;
  try {
    const res = await scoring.resetDefaults();
    await load();
    trackRecompute(res.engagementRecompute);
    showToast('success', `Đã khôi phục ${res.rulesCreated} quy tắc mặc định`);
  } catch (err: any) {
    showToast('error', errMsg(err, 'Khôi phục thất bại'));
  } finally {
    resetting.value = false;
  }
}

onMounted(load);
onUnmounted(() => { if (pollTimer) clearInterval(pollTimer); });
</script>

<style scoped>
.settings-view { max-width: 1080px; margin: 0 auto; padding: 24px; }
.settings-header { display: flex; align-items: flex-start; gap: 16px; margin-bottom: 20px; }
.settings-header h1 { font-size: 22px; margin: 0; }
.settings-header .sub { margin: 4px 0 0; font-size: 12.5px; color: #6B7280; max-width: 760px; }
.back-btn { background: #fff; border: 1px solid #E5E7EB; padding: 8px 14px; border-radius: 8px; cursor: pointer; font-size: 13px; font-weight: 600; white-space: nowrap; }
.loading { text-align: center; padding: 48px; color: #6B7280; }
.settings-cards { display: flex; flex-direction: column; gap: 16px; padding-bottom: 32px; }
.card { background: white; border-radius: 12px; padding: 20px 24px; box-shadow: 0 1px 3px rgba(0,0,0,0.05); }
.card h2 { margin: 0 0 12px; font-size: 16px; }
.card h3 { margin: 14px 0 8px; font-size: 13.5px; color: #374151; }
.hint { font-size: 12px; color: #6B7280; margin: -6px 0 12px; }
.muted { color: #9CA3AF; font-style: normal; font-size: 12px; }
.weight-rows { display: flex; flex-direction: column; gap: 6px; }
.weight-row { display: grid; grid-template-columns: 220px 90px auto; align-items: center; gap: 12px; padding: 3px 0; }
.weight-row label { font-size: 13px; }
.weight-row input, .inl, .cell-num {
  border: 1px solid #E5E7EB; border-radius: 6px; padding: 5px 8px; text-align: center;
  font-family: ui-monospace, monospace; font-size: 13px;
}
.weight-row .unit { font-size: 12.5px; color: #6B7280; }
.inl { width: 64px; padding: 3px 6px; margin: 0 2px; }
.two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; }
@media (max-width: 900px) { .two-col { grid-template-columns: 1fr; } }
.rule-steps { margin: 0; padding-left: 20px; font-size: 13px; line-height: 2.1; }
.recompute-line { margin-top: 12px; padding: 8px 12px; border-radius: 8px; background: #ECFDF5; color: #047857; font-size: 12.5px; }
.recompute-line.running { background: #EFF6FF; color: #1D4ED8; }
.recompute-line.failed { background: #FEF2F2; color: #B91C1C; }
.sum-row { margin-top: 12px; padding-top: 12px; border-top: 1px solid #F3F4F6; font-size: 14px; font-weight: 600; text-align: right; }
.sum-row.invalid { color: #DC2626; }
.error-hint { font-weight: 400; font-size: 12px; margin-left: 8px; }
.toggle-row { padding: 5px 0; }
.toggle-row label { display: flex; align-items: center; gap: 8px; font-size: 13px; cursor: pointer; }
.actions-card .action-buttons { display: flex; flex-wrap: wrap; gap: 8px; }
.btn-primary, .btn-secondary, .btn-danger { border: none; padding: 8px 16px; border-radius: 8px; font-size: 13px; font-weight: 600; cursor: pointer; }
.btn-primary { background: #6366F1; color: white; }
.btn-primary:disabled, .btn-secondary:disabled, .btn-danger:disabled { opacity: 0.5; cursor: not-allowed; }
.btn-secondary { background: #F3F4F6; color: #374151; border: 1px solid #E5E7EB; }
.btn-danger { background: #FEF2F2; color: #B91C1C; border: 1px solid #FECACA; }
.kw-head { display: flex; align-items: center; justify-content: space-between; margin-top: 18px; }
.kw-head h3 { margin: 0; }
.rules-table { width: 100%; border-collapse: collapse; font-size: 12.5px; margin-top: 4px; }
.rules-table th, .rules-table td { text-align: left; padding: 5px 6px; border-bottom: 1px solid #F3F4F6; vertical-align: middle; }
.rules-table th { background: #FAFBFC; color: #6B7280; text-transform: uppercase; font-size: 10px; letter-spacing: 0.3px; }
.rules-table tr.off td { opacity: 0.55; }
.rules-table tr.fresh td { background: #FFFBEB; }
.w-num { width: 84px; }
.w-act { width: 112px; white-space: nowrap; text-align: right; }
.cell-input { width: 100%; min-width: 160px; border: 1px solid transparent; border-radius: 6px; padding: 4px 6px; font-size: 12.5px; background: transparent; }
.cell-input:hover, .cell-input:focus { border-color: #E5E7EB; background: #fff; }
.cell-num { width: 70px; padding: 3px 4px; }
.cell-num.pos { color: #047857; font-weight: 600; }
.cell-num.neg { color: #DC2626; font-weight: 600; }
.cell-select { border: 1px solid #E5E7EB; border-radius: 6px; padding: 3px 4px; font-size: 12px; background: #fff; }
.kw-cell { min-width: 280px; }
.kw-chip { display: inline-flex; align-items: center; gap: 2px; background: #EEF2FF; color: #3730A3; border-radius: 999px; padding: 1px 4px 1px 8px; margin: 2px 3px 2px 0; font-size: 11.5px; }
.kw-x { border: 0; background: transparent; color: #6366F1; cursor: pointer; font-size: 13px; line-height: 1; padding: 0 3px; }
.kw-input { border: 1px dashed #D1D5DB; border-radius: 999px; padding: 2px 8px; font-size: 11.5px; width: 120px; margin: 2px 0; }
.mini { border: 1px solid #E5E7EB; background: #fff; border-radius: 6px; padding: 3px 8px; font-size: 11.5px; cursor: pointer; margin-left: 4px; }
.mini.primary { background: #6366F1; border-color: #6366F1; color: #fff; }
.mini.danger { color: #B91C1C; border-color: #FECACA; }
.mini:disabled { opacity: 0.5; cursor: not-allowed; }
.toast { position: fixed; top: 24px; right: 24px; background: #111827; color: white; padding: 12px 20px; border-radius: 10px; font-size: 13px; box-shadow: 0 8px 24px rgba(0,0,0,0.15); z-index: 9999; max-width: 420px; }
.toast.success { background: #10B981; }
.toast.error { background: #EF4444; }
</style>
