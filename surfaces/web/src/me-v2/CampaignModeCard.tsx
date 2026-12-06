import { useEffect, useState, type KeyboardEvent } from 'react';
import { api, ApiError, remember, remembered, requestId } from '../api';
import { isRecord, readNumber, readTrimmed, safeParseJson } from '../shared/safe-values';
import { Banner, Button, Chip, SurfaceCard } from '../ui';
import type { CampaignMode, CampaignModeCardProps } from './types';

const LOCAL_OVERRIDE_KEY = 'campaign-mode-override';
const ISO_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const CAMPAIGN_MODE_OPTIONS: readonly {
  readonly id: CampaignMode;
  readonly label: string;
  readonly tag: string;
  readonly description: string;
}[] = [
  { id: 'steady', label: '日常稳步', tag: '平时主节奏', description: '均衡巩固、新学与错因清账' },
  { id: 'sprint', label: '考前冲刺', tag: '考前 ≤ 7 天', description: '聚焦高频错因、速查页与限时自测' },
  { id: 'decompress', label: '考后复盘减压', tag: '考后轻负荷', description: '轻负荷错题归因，暂停高压刷题' },
] as const;

type StoredPlanRule = { id: string; rev: number; data: { kind: string; campaign?: string; date?: string } };
type TodayCampaignResponse = {
  day?: string;
  campaign?: string | Record<string, unknown>;
  campaignState?: Record<string, unknown>;
  recommendedCampaign?: string;
  campaignReason?: string;
  daysToExam?: number | null;
  rules?: readonly StoredPlanRule[];
};
type LocalOverride = { mode: CampaignMode; updatedAt: string };

export function normalizeCampaignMode(value: unknown): CampaignMode | null {
  if (value === 'steady') return 'steady';
  if (value === 'sprint') return 'sprint';
  if (value === 'decompress' || value === 'recovery') return 'decompress';
  return null;
}

function campaignLabel(mode: CampaignMode): string {
  return CAMPAIGN_MODE_OPTIONS.find(item => item.id === mode)?.label ?? '日常稳步';
}

function readLocalOverride(): LocalOverride | null {
  const parsed = safeParseJson<unknown>(remembered(LOCAL_OVERRIDE_KEY));
  if (!isRecord(parsed)) return null;
  const mode = normalizeCampaignMode(parsed.mode);
  if (!mode) return null;
  return { mode, updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '' };
}

function saveLocalOverride(mode: CampaignMode | null): void {
  remember(LOCAL_OVERRIDE_KEY, mode === null ? null : JSON.stringify({ mode, updatedAt: new Date().toISOString() }));
}

function calendarDaysBetween(fromDay: string, toDay: string): number | null {
  if (!ISO_DAY_PATTERN.test(fromDay) || !ISO_DAY_PATTERN.test(toDay)) return null;
  const from = Date.parse(`${fromDay}T00:00:00Z`);
  const to = Date.parse(`${toDay}T00:00:00Z`);
  return Number.isFinite(from) && Number.isFinite(to) ? Math.round((to - from) / 86_400_000) : null;
}

function deriveFromExamRules(rules: readonly StoredPlanRule[], day: string | undefined) {
  const today = day && ISO_DAY_PATTERN.test(day) ? day : new Date().toISOString().slice(0, 10);
  const examDates = rules
    .filter(rule => rule?.data?.kind === 'exam' && typeof rule.data.date === 'string')
    .map(rule => rule.data.date!)
    .filter(d => ISO_DAY_PATTERN.test(d));
  if (examDates.length === 0) return { recommended: 'steady' as CampaignMode, daysToExam: null as number | null };

  const upcoming = examDates.filter(d => d >= today).sort((a, b) => a.localeCompare(b))[0];
  const recentPast = examDates.filter(d => d < today).sort((a, b) => b.localeCompare(a))[0];
  const upcomingDelta = upcoming ? calendarDaysBetween(today, upcoming) : null;

  if (upcoming && upcomingDelta !== null && upcomingDelta <= 7) {
    return {
      recommended: 'sprint' as CampaignMode,
      daysToExam: upcomingDelta,
      reason: upcomingDelta === 0 ? '今日有已登记的考试日程' : `距最近考试还有 ${upcomingDelta} 天`,
    };
  }
  if (recentPast) {
    const since = calendarDaysBetween(recentPast, today);
    if (since !== null && since > 0 && since <= 2) {
      return {
        recommended: 'decompress' as CampaignMode,
        daysToExam: -since,
        reason: `刚考完 ${since} 天，建议先轻负荷复盘减压`,
      };
    }
  }
  if (upcoming) {
    return {
      recommended: 'steady' as CampaignMode,
      daysToExam: upcomingDelta,
      ...(upcomingDelta !== null ? { reason: `距下次考试还有 ${upcomingDelta} 天，适合稳步积累` } : {}),
    };
  }
  return { recommended: 'steady' as CampaignMode, daysToExam: null as number | null };
}

async function fetchTodayCampaign(signal?: AbortSignal) {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const data = await api<TodayCampaignResponse>(`/today?timeZone=${encodeURIComponent(tz)}`, {
    ...(signal ? { signal } : {}),
    cache: 'no-store',
  });
  const rules = Array.isArray(data?.rules) ? data.rules : [];
  const manualRule = [...rules].reverse().find(rule => rule?.data?.kind === 'campaign') ?? null;
  const statePayload = isRecord(data?.campaignState)
    ? data.campaignState
    : isRecord(data?.campaign)
      ? data.campaign
      : null;
  const serverActive = normalizeCampaignMode(statePayload?.phase ?? data?.campaign);
  return { data, rules, manualRule, statePayload, serverActive };
}

export function CampaignModeCard({ recommendation, onCampaignChange }: CampaignModeCardProps) {
  const [localOverride, setLocalOverride] = useState<LocalOverride | null>(() => readLocalOverride());
  const [recommended, setRecommended] = useState<CampaignMode | null>(recommendation?.recommended ?? null);
  const [recommendedReason, setRecommendedReason] = useState<string>(recommendation?.reason ?? '');
  const [daysToExam, setDaysToExam] = useState<number | null>(recommendation?.daysToExam ?? null);
  const [serverActive, setServerActive] = useState<CampaignMode | null>(recommendation?.active ?? null);
  const [manualRule, setManualRule] = useState<StoredPlanRule | null>(null);
  const [loading, setLoading] = useState(!recommendation);
  const [saving, setSaving] = useState(false);
  const [syncNotice, setSyncNotice] = useState<{ tone: 'sage' | 'amber' | 'danger'; text: string } | null>(null);

  async function syncFromServer(signal?: AbortSignal) {
    const { data, rules, manualRule: rule, statePayload, serverActive: active } =
      await fetchTodayCampaign(signal);
    if (signal?.aborted) return null;
    setManualRule(rule);
    setServerActive(active);
    const derived = deriveFromExamRules(rules, data?.day);
    const isManualSource =
      Boolean(rule) || statePayload?.source === 'manual' || statePayload?.source === 'rule';
    const explicitRecommended =
      normalizeCampaignMode(data?.recommendedCampaign) ??
      (!isManualSource && statePayload ? normalizeCampaignMode(statePayload.phase) : null);
    const nextRecommended = explicitRecommended ?? derived.recommended;
    const nextDaysToExam =
      readNumber(data?.daysToExam) ?? readNumber(statePayload?.daysToExam) ?? derived.daysToExam;
    const nextReason =
      readTrimmed(data?.campaignReason) ??
      (!isManualSource ? readTrimmed(statePayload?.description) : null) ??
      derived.reason ??
      '';
    setRecommended(nextRecommended);
    setDaysToExam(nextDaysToExam);
    setRecommendedReason(nextReason);
    return { manualRule: rule, serverActive: active, recommended: nextRecommended };
  }

  useEffect(() => {
    if (recommendation) {
      setRecommended(recommendation.recommended ?? null);
      setRecommendedReason(recommendation.reason ?? '');
      setDaysToExam(recommendation.daysToExam ?? null);
      setServerActive(recommendation.active ?? null);
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    async function load() {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setLoading(false);
        return;
      }
      try {
        await syncFromServer(controller.signal);
      } catch {
        // 离线或服务未就绪时保留本机偏好，不伪造建议。
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [recommendation]);

  const activeMode: CampaignMode = localOverride?.mode ?? serverActive ?? recommended ?? 'steady';
  const hasManualOverride =
    Boolean(localOverride) || Boolean(manualRule) || Boolean(recommendation?.manualOverride);

  async function refreshManualRule() {
    try {
      return await syncFromServer();
    } catch {
      return null;
    }
  }

  async function persistCampaignRule(mode: CampaignMode): Promise<'synced' | 'local'> {
    const commit = (wireCampaign: string) =>
      api('/today/rules', {
        method: 'POST',
        body: {
          requestId: requestId(),
          ...(manualRule ? { id: manualRule.id } : {}),
          expectedRev: manualRule?.rev ?? null,
          data: { kind: 'campaign', campaign: wireCampaign },
        },
      });
    try {
      await commit(mode);
      return 'synced';
    } catch (failure) {
      if (mode === 'decompress' && failure instanceof ApiError && failure.status === 400) {
        try { await commit('recovery'); return 'synced'; }
        catch { return 'local'; }
      }
      return 'local';
    }
  }

  async function selectMode(mode: CampaignMode) {
    if (saving) return;
    setSaving(true);
    saveLocalOverride(mode);
    setLocalOverride({ mode, updatedAt: new Date().toISOString() });
    onCampaignChange?.(mode);

    const status = await persistCampaignRule(mode);
    if (status === 'synced') {
      // 同步成功后归还真值给服务端，避免本机缓存长期锁死跨设备变更
      saveLocalOverride(null);
      setLocalOverride(null);
      setServerActive(mode);
      await refreshManualRule();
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
    let resolvedMode = recommended ?? 'steady';

    if (manualRule) {
      try {
        await api('/today/rules', {
          method: 'POST',
          body: { requestId: requestId(), id: manualRule.id, expectedRev: manualRule.rev, data: null },
        });
        setManualRule(null);
        const refreshed = await refreshManualRule();
        resolvedMode = refreshed?.serverActive ?? refreshed?.recommended ?? resolvedMode;
        onCampaignChange?.(resolvedMode);
        setSyncNotice({ tone: 'sage', text: `已恢复自动节奏（当前：${campaignLabel(resolvedMode)}）。` });
      } catch {
        setSyncNotice({ tone: 'amber', text: '已在本机恢复自动节奏。' });
      }
    } else {
      onCampaignChange?.(resolvedMode);
      setSyncNotice({ tone: 'sage', text: `已恢复自动节奏（${campaignLabel(resolvedMode)}）。` });
    }
    setSaving(false);
  }

  function handleRadioKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowDown' && event.key !== 'ArrowLeft' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const delta = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1;
    const next = CAMPAIGN_MODE_OPTIONS[(index + delta + CAMPAIGN_MODE_OPTIONS.length) % CAMPAIGN_MODE_OPTIONS.length]!;
    void selectMode(next.id);
  }

  const recommendationLine = loading
    ? '正在读取计划节奏与考试日程…'
    : recommended
      ? `系统建议：${campaignLabel(recommended)}${recommendedReason ? ` · ${recommendedReason}` : typeof daysToExam === 'number' && daysToExam >= 0 ? ` · 距最近考试还有 ${daysToExam} 天` : ''}`
      : '暂时没有推荐节奏，可先手动选择。';

  return (
    <SurfaceCard as="section" className="me-v2-card" aria-labelledby="me-v2-campaign-title">
      <div className="me-v2-card-head">
        <div>
          <h2 id="me-v2-campaign-title">学习节奏</h2>
          <p className="me-v2-card-sub">按考试日期自动调整，你也可以随时手动切换。</p>
        </div>
        {hasManualOverride && (
          <Button variant="tonal" size="sm" disabled={saving} onClick={() => void resetToAutomatic()}>
            恢复自动推荐
          </Button>
        )}
      </div>

      <div className="me-v2-campaign-banner" role="status">
        <span className="me-v2-campaign-banner-copy">{recommendationLine}</span>
        {hasManualOverride && <Chip tone="amber">已手动切换</Chip>}
      </div>

      <div className="me-v2-campaign-grid" role="radiogroup" aria-label="选择学习节奏">
        {CAMPAIGN_MODE_OPTIONS.map((option, index) => {
          const selected = activeMode === option.id;
          const isRecommended = recommended === option.id;
          return (
            <button
              key={option.id}
              type="button"
              role="radio"
              aria-checked={selected}
              tabIndex={selected ? 0 : -1}
              disabled={saving}
              className={`me-v2-campaign-option ${selected ? 'is-selected' : ''}`}
              onKeyDown={e => handleRadioKeyDown(e, index)}
              onClick={() => void selectMode(option.id)}
            >
              <div className="me-v2-campaign-option-head">
                <strong>{option.label}</strong>
                <Chip tone={isRecommended ? 'sage' : 'neutral'}>
                  {isRecommended ? '系统推荐' : option.tag}
                </Chip>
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
