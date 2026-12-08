import { useEffect, useState, type KeyboardEvent } from 'react';
import { api, ApiError, remember, remembered, requestId } from '../api';
import { isRecord, readNumber, readTrimmed, safeParseJson } from '../shared/safe-values';
import { Banner, Button, Chip, SurfaceCard } from '../ui';
import type { CampaignMode, CampaignModeCardProps } from './types';

const LOCAL_OVERRIDE_KEY = 'campaign-mode-override';

export const CAMPAIGN_MODE_OPTIONS: readonly {
  readonly id: CampaignMode; readonly label: string; readonly tag: string; readonly description: string;
}[] = [
  { id: 'steady', label: '日常稳步', tag: '平时主节奏', description: '均衡巩固、新学与错因清账' },
  { id: 'sprint', label: '考前冲刺', tag: '考前 ≤ 7 天', description: '聚焦高频错因、速查页与限时自测' },
  { id: 'decompress', label: '考后复盘减压', tag: '考后轻负荷', description: '轻负荷错题归因，暂停高压刷题' },
];

type StoredPlanRule = { id: string; rev: number; data: { kind: string; campaign?: string } };
type TodayCampaignResponse = {
  campaign?: string | Record<string, unknown>; campaignState?: Record<string, unknown>;
  recommendedCampaign?: string; campaignReason?: string; daysToExam?: number | null; rules?: readonly StoredPlanRule[];
};

export function normalizeCampaignMode(value: unknown): CampaignMode | null {
  if (value === 'steady' || value === 'sprint') return value;
  return value === 'decompress' || value === 'recovery' ? 'decompress' : null;
}

const campaignLabel = (mode: CampaignMode) => CAMPAIGN_MODE_OPTIONS.find(i => i.id === mode)?.label ?? '日常稳步';
const readLocalOverride = (): CampaignMode | null => {
  const parsed = safeParseJson<unknown>(remembered(LOCAL_OVERRIDE_KEY));
  return isRecord(parsed) ? normalizeCampaignMode(parsed.mode) : null;
};
const saveLocalOverride = (mode: CampaignMode | null) =>
  remember(LOCAL_OVERRIDE_KEY, mode === null ? null : JSON.stringify({ mode, updatedAt: new Date().toISOString() }));

export function CampaignModeCard({ recommendation, onCampaignChange }: CampaignModeCardProps) {
  const [localOverride, setLocalOverride] = useState<CampaignMode | null>(readLocalOverride);
  const [info, setInfo] = useState({
    recommended: recommendation?.recommended ?? null as CampaignMode | null,
    reason: recommendation?.reason ?? '',
    daysToExam: recommendation?.daysToExam ?? null as number | null,
    serverActive: recommendation?.active ?? null as CampaignMode | null,
    manualRule: null as StoredPlanRule | null,
    loading: !recommendation,
  });
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'sage' | 'amber'; text: string } | null>(null);

  async function syncFromServer(signal?: AbortSignal) {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const data = await api<TodayCampaignResponse>(`/today?timeZone=${encodeURIComponent(tz)}`, {
      cache: 'no-store', ...(signal ? { signal } : {}),
    });
    if (signal?.aborted) return null;
    const rules = Array.isArray(data?.rules) ? data.rules : [];
    const rule = [...rules].reverse().find(r => r?.data?.kind === 'campaign') ?? null;
    const payload = isRecord(data?.campaignState) ? data.campaignState : isRecord(data?.campaign) ? data.campaign : null;
    const active = normalizeCampaignMode(payload?.phase ?? data?.campaign);
    const isManual = Boolean(rule) || payload?.source === 'manual' || payload?.source === 'rule';
    const recommended =
      normalizeCampaignMode(data?.recommendedCampaign) ?? (!isManual && payload ? normalizeCampaignMode(payload.phase) : null) ?? 'steady';
    const daysToExam = readNumber(data?.daysToExam) ?? readNumber(payload?.daysToExam) ?? null;
    const reason = readTrimmed(data?.campaignReason) ?? (!isManual ? readTrimmed(payload?.description) : null) ?? '';
    setInfo({ recommended, reason, daysToExam, serverActive: active, manualRule: rule, loading: false });
    return { serverActive: active, recommended };
  }

  useEffect(() => {
    if (recommendation) {
      setInfo(prev => ({
        ...prev,
        recommended: recommendation.recommended ?? null, reason: recommendation.reason ?? '',
        daysToExam: recommendation.daysToExam ?? null, serverActive: recommendation.active ?? null, loading: false,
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

  async function selectMode(mode: CampaignMode) {
    if (saving) return;
    setSaving(true);
    saveLocalOverride(mode);
    setLocalOverride(mode);
    onCampaignChange?.(mode);
    const commit = (campaign: string) => api('/today/rules', {
      method: 'POST',
      body: {
        requestId: requestId(), ...(info.manualRule ? { id: info.manualRule.id } : {}),
        expectedRev: info.manualRule?.rev ?? null, data: { kind: 'campaign', campaign },
      },
    });
    const ok = await commit(mode).then(
      () => true,
      err => {
        if (mode === 'decompress' && err instanceof ApiError && err.status === 400) return commit('recovery').then(() => true, () => false);
        return false;
      },
    );
    if (ok) {
      saveLocalOverride(null);
      setLocalOverride(null);
      setInfo(prev => ({ ...prev, serverActive: mode }));
      await syncFromServer().catch(() => null);
      setNotice({ tone: 'sage', text: `已切档为「${campaignLabel(mode)}」。` });
    } else {
      setNotice({ tone: 'amber', text: '已在本机记住当前档位，联网后同步。' });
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
      } catch {
        setNotice({ tone: 'amber', text: '已在本机恢复自动节奏。' });
        setSaving(false);
        return;
      }
    }
    onCampaignChange?.(resolved);
    setNotice({ tone: 'sage', text: `已恢复自动推导（当前：${campaignLabel(resolved)}）。` });
    setSaving(false);
  }

  function onRadioKeyDown(e: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (!['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp'].includes(e.key)) return;
    e.preventDefault();
    const delta = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
    void selectMode(CAMPAIGN_MODE_OPTIONS[(index + delta + CAMPAIGN_MODE_OPTIONS.length) % CAMPAIGN_MODE_OPTIONS.length]!.id);
  }

  const tail = info.reason
    ? ` · ${info.reason}`
    : typeof info.daysToExam === 'number' && info.daysToExam >= 0 ? ` · 距最近考试还有 ${info.daysToExam} 天` : '';
  const summaryLine = info.loading ? '正在读取今日节奏…' : `自动推导：${campaignLabel(info.recommended ?? 'steady')}${tail}`;

  return (
    <SurfaceCard as="section" className="me-v2-card" aria-labelledby="me-v2-campaign-title">
      <div className="me-v2-card-head">
        <div>
          <h2 id="me-v2-campaign-title">学习节奏</h2>
          <p className="me-v2-card-sub">按考试日程自动推导负荷，需要临时调整时可一键切档。</p>
        </div>
        {hasManualOverride && <Button variant="tonal" size="sm" disabled={saving} onClick={() => void resetToAutomatic()}>恢复自动</Button>}
      </div>
      <div className="me-v2-campaign-banner" role="status">
        <span className="me-v2-campaign-banner-copy">{summaryLine}</span>
        {hasManualOverride && <Chip tone="amber">已手动切档</Chip>}
      </div>
      <div className="me-v2-goal-actions" role="radiogroup" aria-label="选择学习节奏">
        {CAMPAIGN_MODE_OPTIONS.map((option, index) => {
          const selected = activeMode === option.id;
          return (
            <Button
              key={option.id} size="sm" variant={selected ? 'filled' : 'tonal'} role="radio"
              aria-checked={selected} tabIndex={selected ? 0 : -1} disabled={saving}
              onKeyDown={e => onRadioKeyDown(e, index)} onClick={() => void selectMode(option.id)}
            >{option.label}</Button>
          );
        })}
      </div>
      {notice && <Banner tone={notice.tone}>{notice.text}</Banner>}
    </SurfaceCard>
  );
}
