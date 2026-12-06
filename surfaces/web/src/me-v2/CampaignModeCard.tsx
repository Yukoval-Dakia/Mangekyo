import { useEffect, useState, type KeyboardEvent } from 'react';
import { api, ApiError, remember, remembered, requestId } from '../api';
import { isRecord, readNumber, readTrimmed, safeParseJson } from '../shared/safe-values';
import { Banner, Button, Chip, SurfaceCard } from '../ui';
import type { CampaignMode, CampaignModeCardProps } from './types';

const LOCAL_OVERRIDE_KEY = 'campaign-mode-override';
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export const CAMPAIGN_MODE_OPTIONS: readonly {
  readonly id: CampaignMode; readonly label: string; readonly tag: string; readonly description: string;
}[] = [
  { id: 'steady', label: '日常稳步', tag: '平时主节奏', description: '均衡巩固、新学与错因清账' },
  { id: 'sprint', label: '考前冲刺', tag: '考前 ≤ 7 天', description: '聚焦高频错因、速查页与限时自测' },
  { id: 'decompress', label: '考后复盘减压', tag: '考后轻负荷', description: '轻负荷错题归因，暂停高压刷题' },
];

type StoredPlanRule = { id: string; rev: number; data: { kind: string; campaign?: string; date?: string } };
type TodayCampaignResponse = {
  day?: string; campaign?: string | Record<string, unknown>; campaignState?: Record<string, unknown>;
  recommendedCampaign?: string; campaignReason?: string; daysToExam?: number | null; rules?: readonly StoredPlanRule[];
};

export function normalizeCampaignMode(value: unknown): CampaignMode | null {
  if (value === 'steady' || value === 'sprint') return value;
  if (value === 'decompress' || value === 'recovery') return 'decompress';
  return null;
}

const campaignLabel = (mode: CampaignMode) => CAMPAIGN_MODE_OPTIONS.find(i => i.id === mode)?.label ?? '日常稳步';

function readLocalOverride(): CampaignMode | null {
  const parsed = safeParseJson<unknown>(remembered(LOCAL_OVERRIDE_KEY));
  return isRecord(parsed) ? normalizeCampaignMode(parsed.mode) : null;
}

const saveLocalOverride = (mode: CampaignMode | null) =>
  remember(LOCAL_OVERRIDE_KEY, mode === null ? null : JSON.stringify({ mode, updatedAt: new Date().toISOString() }));

function calendarDaysBetween(fromDay: string, toDay: string): number | null {
  if (!ISO_DAY_RE.test(fromDay) || !ISO_DAY_RE.test(toDay)) return null;
  const from = Date.parse(`${fromDay}T00:00:00Z`);
  const to = Date.parse(`${toDay}T00:00:00Z`);
  return Number.isFinite(from) && Number.isFinite(to) ? Math.round((to - from) / 86_400_000) : null;
}

function deriveFromExamRules(rules: readonly StoredPlanRule[], day: string | undefined) {
  const today = day && ISO_DAY_RE.test(day) ? day : new Date().toISOString().slice(0, 10);
  const dates = rules
    .filter(r => r?.data?.kind === 'exam' && typeof r.data.date === 'string' && ISO_DAY_RE.test(r.data.date))
    .map(r => r.data.date!);
  if (!dates.length) return { recommended: 'steady' as CampaignMode, daysToExam: null as number | null, reason: '' };
  const upcoming = dates.filter(d => d >= today).sort((a, b) => a.localeCompare(b))[0];
  const recentPast = dates.filter(d => d < today).sort((a, b) => b.localeCompare(a))[0];
  const delta = upcoming ? calendarDaysBetween(today, upcoming) : null;
  if (upcoming && delta !== null && delta <= 7) {
    return { recommended: 'sprint' as CampaignMode, daysToExam: delta, reason: delta === 0 ? '今日有已登记的考试日程' : `距最近考试还有 ${delta} 天` };
  }
  if (recentPast) {
    const since = calendarDaysBetween(recentPast, today);
    if (since !== null && since > 0 && since <= 2) {
      return { recommended: 'decompress' as CampaignMode, daysToExam: -since, reason: `刚考完 ${since} 天，建议先轻负荷复盘减压` };
    }
  }
  return {
    recommended: 'steady' as CampaignMode,
    daysToExam: delta,
    reason: upcoming && delta !== null ? `距下次考试还有 ${delta} 天，适合稳步积累` : '',
  };
}

export function CampaignModeCard({ recommendation, onCampaignChange }: CampaignModeCardProps) {
  const [localOverride, setLocalOverride] = useState<CampaignMode | null>(readLocalOverride);
  const [info, setInfo] = useState<{
    recommended: CampaignMode | null; reason: string; daysToExam: number | null;
    serverActive: CampaignMode | null; manualRule: StoredPlanRule | null; loading: boolean;
  }>({
    recommended: recommendation?.recommended ?? null,
    reason: recommendation?.reason ?? '',
    daysToExam: recommendation?.daysToExam ?? null,
    serverActive: recommendation?.active ?? null,
    manualRule: null,
    loading: !recommendation,
  });
  const [saving, setSaving] = useState(false);
  const [syncNotice, setSyncNotice] = useState<{ tone: 'sage' | 'amber' | 'danger'; text: string } | null>(null);

  async function syncFromServer(signal?: AbortSignal) {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const data = await api<TodayCampaignResponse>(`/today?timeZone=${encodeURIComponent(tz)}`, { cache: 'no-store', ...(signal ? { signal } : {}) });
    if (signal?.aborted) return null;
    const rules = Array.isArray(data?.rules) ? data.rules : [];
    const rule = [...rules].reverse().find(r => r?.data?.kind === 'campaign') ?? null;
    const payload = isRecord(data?.campaignState) ? data.campaignState : isRecord(data?.campaign) ? data.campaign : null;
    const active = normalizeCampaignMode(payload?.phase ?? data?.campaign);
    const derived = deriveFromExamRules(rules, data?.day);
    const isManual = Boolean(rule) || payload?.source === 'manual' || payload?.source === 'rule';
    const nextRecommended = normalizeCampaignMode(data?.recommendedCampaign)
      ?? (!isManual && payload ? normalizeCampaignMode(payload.phase) : null)
      ?? derived.recommended;
    const nextDays = readNumber(data?.daysToExam) ?? readNumber(payload?.daysToExam) ?? derived.daysToExam;
    const nextReason = readTrimmed(data?.campaignReason) ?? (!isManual ? readTrimmed(payload?.description) : null) ?? derived.reason;
    setInfo({ recommended: nextRecommended, reason: nextReason, daysToExam: nextDays, serverActive: active, manualRule: rule, loading: false });
    return { serverActive: active, recommended: nextRecommended };
  }

  useEffect(() => {
    if (recommendation) {
      setInfo(prev => ({
        ...prev,
        recommended: recommendation.recommended ?? null,
        reason: recommendation.reason ?? '',
        daysToExam: recommendation.daysToExam ?? null,
        serverActive: recommendation.active ?? null,
        loading: false,
      }));
      return;
    }
    const controller = new AbortController();
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setInfo(prev => ({ ...prev, loading: false }));
      return;
    }
    void syncFromServer(controller.signal).catch(() => {
      if (!controller.signal.aborted) setInfo(prev => ({ ...prev, loading: false }));
    });
    return () => controller.abort();
  }, [recommendation]);

  const activeMode: CampaignMode = localOverride ?? info.serverActive ?? info.recommended ?? 'steady';
  const hasManualOverride = Boolean(localOverride || info.manualRule || recommendation?.manualOverride);

  async function persistCampaignRule(mode: CampaignMode): Promise<boolean> {
    const commit = (campaign: string) => api('/today/rules', {
      method: 'POST',
      body: {
        requestId: requestId(), ...(info.manualRule ? { id: info.manualRule.id } : {}),
        expectedRev: info.manualRule?.rev ?? null, data: { kind: 'campaign', campaign },
      },
    });
    try {
      await commit(mode);
      return true;
    } catch (failure) {
      if (mode === 'decompress' && failure instanceof ApiError && failure.status === 400) {
        try {
          await commit('recovery');
          return true;
        } catch {
          return false;
        }
      }
      return false;
    }
  }

  async function selectMode(mode: CampaignMode) {
    if (saving) return;
    setSaving(true);
    saveLocalOverride(mode);
    setLocalOverride(mode);
    onCampaignChange?.(mode);
    if (await persistCampaignRule(mode)) {
      saveLocalOverride(null);
      setLocalOverride(null);
      setInfo(prev => ({ ...prev, serverActive: mode }));
      await syncFromServer().catch(() => null);
      setSyncNotice({ tone: 'sage', text: `已切换为「${campaignLabel(mode)}」。` });
    } else {
      setSyncNotice({ tone: 'amber', text: '已在当前设备保存节奏，联网后同步。' });
    }
    setSaving(false);
  }

  async function resetToAutomatic() {
    if (saving) return;
    setSaving(true);
    saveLocalOverride(null);
    setLocalOverride(null);
    let resolved = info.recommended ?? 'steady';
    if (info.manualRule) {
      try {
        await api('/today/rules', {
          method: 'POST', body: { requestId: requestId(), id: info.manualRule.id, expectedRev: info.manualRule.rev, data: null },
        });
        setInfo(prev => ({ ...prev, manualRule: null }));
        const refreshed = await syncFromServer().catch(() => null);
        resolved = refreshed?.serverActive ?? refreshed?.recommended ?? resolved;
        onCampaignChange?.(resolved);
        setSyncNotice({ tone: 'sage', text: `已恢复自动节奏（当前：${campaignLabel(resolved)}）。` });
      } catch {
        setSyncNotice({ tone: 'amber', text: '已在本机恢复自动节奏。' });
      }
    } else {
      onCampaignChange?.(resolved);
      setSyncNotice({ tone: 'sage', text: `已恢复自动节奏（${campaignLabel(resolved)}）。` });
    }
    setSaving(false);
  }

  function handleRadioKeyDown(e: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (!['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp'].includes(e.key)) return;
    e.preventDefault();
    const delta = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
    void selectMode(CAMPAIGN_MODE_OPTIONS[(index + delta + CAMPAIGN_MODE_OPTIONS.length) % CAMPAIGN_MODE_OPTIONS.length]!.id);
  }

  const recommendationLine = info.loading
    ? '正在读取计划节奏与考试日程…'
    : info.recommended
      ? `系统建议：${campaignLabel(info.recommended)}${info.reason ? ` · ${info.reason}` : typeof info.daysToExam === 'number' && info.daysToExam >= 0 ? ` · 距最近考试还有 ${info.daysToExam} 天` : ''}`
      : '暂时没有推荐节奏，可先手动选择。';

  return (
    <SurfaceCard as="section" className="me-v2-card" aria-labelledby="me-v2-campaign-title">
      <div className="me-v2-card-head">
        <div>
          <h2 id="me-v2-campaign-title">学习节奏</h2>
          <p className="me-v2-card-sub">按考试日期自动调整，你也可以随时手动切换。</p>
        </div>
        {hasManualOverride && <Button variant="tonal" size="sm" disabled={saving} onClick={() => void resetToAutomatic()}>恢复自动推荐</Button>}
      </div>
      <div className="me-v2-campaign-banner" role="status">
        <span className="me-v2-campaign-banner-copy">{recommendationLine}</span>
        {hasManualOverride && <Chip tone="amber">已手动切换</Chip>}
      </div>
      <div className="me-v2-campaign-grid" role="radiogroup" aria-label="选择学习节奏">
        {CAMPAIGN_MODE_OPTIONS.map((option, index) => {
          const selected = activeMode === option.id;
          const isRec = info.recommended === option.id;
          return (
            <button
              key={option.id} type="button" role="radio" aria-checked={selected} tabIndex={selected ? 0 : -1}
              disabled={saving} className={`me-v2-campaign-option ${selected ? 'is-selected' : ''}`}
              onKeyDown={e => handleRadioKeyDown(e, index)} onClick={() => void selectMode(option.id)}
            >
              <div className="me-v2-campaign-option-head">
                <strong>{option.label}</strong>
                <Chip tone={isRec ? 'sage' : 'neutral'}>{isRec ? '系统推荐' : option.tag}</Chip>
              </div>
              <p>{option.description}</p>
            </button>
          );
        })}
      </div>
      {syncNotice && <Banner tone={syncNotice.tone}>{syncNotice.text}</Banner>}
    </SurfaceCard>
  );
}
