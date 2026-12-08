import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { api, ApiError, formatLearnerError, remember, remembered, requestId } from '../api';
import { isRecord, readNumber, readTrimmed, safeParseJson } from '../shared/safe-values';
import { Banner, Button, Chip, SurfaceCard, showUndoToast } from '../ui';
import type { CampaignMode, RhythmPanelProps } from './types';

const LOCAL_OVERRIDE_KEY = 'campaign-mode-override';
const UNDO_MS = 10_000;

export const CAMPAIGN_MODE_OPTIONS: readonly { readonly id: CampaignMode; readonly label: string }[] = [
  { id: 'steady', label: '日常稳步' },
  { id: 'sprint', label: '考前冲刺' },
  { id: 'decompress', label: '考后复盘减压' },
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

type StopLossOpt = { readonly label: string; readonly targetSubjectId: string; readonly suggestedPosture: 'attack' | 'hold' | 'passive' };

export interface StrategicAlignmentView {
  readonly campaignArc: {
    readonly phase: 'sync' | 'integrate' | 'converge' | 'shield' | 'reset';
    readonly daysToExam: number | null;
    readonly activeDormantScopeIds: readonly string[];
    readonly policy: { readonly label: string; readonly description: string };
  };
  readonly capacityLedger: {
    readonly stopLossOrder: {
      readonly headline: string;
      readonly lines: readonly [string, string, string];
      readonly optionA: StopLossOpt;
      readonly optionB: StopLossOpt;
    } | null;
  };
  readonly schoolPulse: {
    readonly relievedChapters: readonly { readonly chapterId: string; readonly label: string }[];
    readonly lookaheadPaving: readonly { readonly conceptId: string; readonly label: string }[];
  };
  readonly alignmentBrief: {
    readonly id: string;
    readonly headline: string;
    readonly summary: string;
    readonly actions: readonly { readonly id: string; readonly label: string }[];
  } | null;
  readonly undoToken?: string;
}

export function RhythmPanel({ campaignRecommendation, onCampaignChange }: RhythmPanelProps) {
  const recommendation = campaignRecommendation;
  const [localOverride, setLocalOverride] = useState<CampaignMode | null>(readLocalOverride);
  const [info, setInfo] = useState({
    recommended: recommendation?.recommended ?? null as CampaignMode | null,
    reason: recommendation?.reason ?? '',
    daysToExam: recommendation?.daysToExam ?? null as number | null,
    serverActive: recommendation?.active ?? null as CampaignMode | null,
    manualRule: null as StoredPlanRule | null,
    loading: !recommendation,
  });
  const [strategic, setStrategic] = useState<StrategicAlignmentView | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'sage' | 'amber'; text: string } | null>(null);
  const [error, setError] = useState('');
  const [undoToken, setUndoToken] = useState<string | null>(null);
  const timerRef = useRef<number | undefined>(undefined);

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
      return undefined;
    } else {
      const controller = new AbortController();
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setInfo(prev => ({ ...prev, loading: false }));
      } else {
        void syncFromServer(controller.signal).catch(() => {
          if (!controller.signal.aborted) setInfo(prev => ({ ...prev, loading: false }));
        });
      }
      return () => controller.abort();
    }
  }, [recommendation]);

  useEffect(() => {
    const ac = new AbortController();
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    void api<StrategicAlignmentView>(`/strategic/alignment?timeZone=${encodeURIComponent(tz)}`, { signal: ac.signal, cache: 'no-store' })
      .then(res => { if (!ac.signal.aborted) setStrategic(res); })
      .catch(() => {});
    return () => {
      ac.abort();
      window.clearTimeout(timerRef.current);
    };
  }, []);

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

  async function runStrategic(
    path: '/strategic/triage' | '/strategic/campaign',
    method: 'PUT' | 'POST',
    body: object,
    toastMessage?: string,
  ) {
    setSaving(true);
    setError('');
    try {
      const next = await api<StrategicAlignmentView>(path, { method, body });
      setStrategic(next);
      window.clearTimeout(timerRef.current);
      if (toastMessage && next.undoToken) {
        const token = next.undoToken;
        setUndoToken(token);
        timerRef.current = window.setTimeout(() => setUndoToken(null), UNDO_MS);
        showUndoToast({
          phase: 'success',
          message: toastMessage,
          durationMs: UNDO_MS,
          undoToken: token,
          onUndo: () => runStrategic('/strategic/campaign', 'POST', { action: 'undo', undoToken: token }),
        });
      } else {
        setUndoToken(null);
      }
    } catch (failure) {
      const msg = formatLearnerError(failure);
      setError(msg);
      showUndoToast({ phase: 'error', message: msg, durationMs: 5_000 });
    } finally {
      setSaving(false);
    }
  }

  const arc = strategic?.campaignArc ?? null;
  const ledger = strategic?.capacityLedger ?? null;
  const pulse = strategic?.schoolPulse ?? null;
  const brief = strategic?.alignmentBrief ?? null;
  const daysToExam = arc?.daysToExam ?? info.daysToExam;
  const examTag = daysToExam === null || daysToExam === undefined ? '' : daysToExam === 0 ? ' · 今日考试' : ` · 距考试 ${daysToExam} 天`;
  const autoNotes = strategic ? [
    pulse && pulse.relievedChapters.length ? `校内高频自动减免：${pulse.relievedChapters.map(c => c.label).join('、')}` : '',
    pulse && pulse.lookaheadPaving.length ? `下周先修铺路：${pulse.lookaheadPaving.map(p => p.label).join('、')}` : '',
    arc && arc.activeDormantScopeIds.length ? `休眠池暂存 ${arc.activeDormantScopeIds.length} 章，大考前自动唤醒` : '',
  ].filter(Boolean) : [];
  const stopLoss = ledger?.stopLossOrder ?? null;
  const callout = stopLoss
    ? {
        headline: stopLoss.headline,
        summary: stopLoss.lines[0],
        actions: [stopLoss.optionA, stopLoss.optionB].map(opt => ({
          key: opt.label,
          label: opt.label,
          onRun: () =>
            runStrategic(
              '/strategic/triage',
              'PUT',
              { subjectId: opt.targetSubjectId, posture: opt.suggestedPosture },
              `已执行：${opt.label}`,
            ),
        })),
      }
    : brief
      ? {
          headline: brief.headline,
          summary: brief.summary,
          actions: brief.actions.slice(0, 2).map(a => ({
            key: a.id,
            label: a.label,
            onRun: () =>
              runStrategic('/strategic/campaign', 'POST', { action: 'decide', briefId: brief.id, decision: a.id }, `已确认：${a.label}`),
          })),
        }
      : null;

  const tail = info.reason
    ? ` · ${info.reason}`
    : typeof daysToExam === 'number' && daysToExam >= 0 ? ` · 距最近考试还有 ${daysToExam} 天` : '';
  const summaryLine = info.loading ? '正在读取今日节奏…' : `自动推导：${campaignLabel(info.recommended ?? 'steady')}${tail}`;

  return (
    <SurfaceCard as="section" className="me-v2-card sd-panel" aria-labelledby="me-v2-rhythm-title">
      <div className="me-v2-card-head">
        <div>
          <h2 id="me-v2-rhythm-title">学习节奏与备考安排</h2>
          <p className="me-v2-card-sub">
            {arc?.policy.description ?? '按考试日程自动推导负荷与教研团排程，需要临时调整时可一键切档。'}
          </p>
        </div>
        <div className="me-v2-goal-actions">
          {arc && <Chip tone={arc.phase === 'shield' ? 'amber' : 'sage'}>{arc.policy.label}{examTag}</Chip>}
          {hasManualOverride && (
            <Button variant="tonal" size="sm" disabled={saving} onClick={() => void resetToAutomatic()}>恢复自动</Button>
          )}
        </div>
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
      {error && <Banner tone="danger">{error}</Banner>}
      {autoNotes.length > 0 && (
        <div className="sd-section">
          {autoNotes.map(note => <p key={note} className="me-v2-foot">{note}</p>)}
        </div>
      )}
      {callout && (
        <div className="sd-callout" role="status">
          <strong>{callout.headline}</strong>
          <p>{callout.summary}</p>
          <div className="me-v2-goal-actions">
            {callout.actions.map(a => (
              <Button key={a.key} size="sm" variant="tonal" disabled={saving} onClick={() => void a.onRun()}>{a.label}</Button>
            ))}
          </div>
        </div>
      )}
      <div className="me-v2-goal-actions">
        <Button size="sm" variant="tonal" href="/companion">告诉同伴调整节奏</Button>
        {undoToken && (
          <Button
            size="sm"
            variant="text"
            disabled={saving}
            onClick={() => void runStrategic('/strategic/campaign', 'POST', { action: 'undo', undoToken })}
          >
            撤回上次变更
          </Button>
        )}
      </div>
    </SurfaceCard>
  );
}
