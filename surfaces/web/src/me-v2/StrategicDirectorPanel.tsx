import { useEffect, useState } from 'react';
import { api, formatLearnerError } from '../api';
import { Banner, Button, Chip, SurfaceCard, showUndoToast } from '../ui';

type ArcPhase = 'sync' | 'integrate' | 'converge' | 'shield' | 'reset';
type TriageTier = 'core' | 'focus' | 'capped' | 'parked';
type SubjectPosture = 'attack' | 'hold' | 'passive';
type StopLossOpt = { readonly label: string; readonly targetSubjectId: string; readonly suggestedPosture: SubjectPosture };

export interface StrategicAlignmentView {
  readonly campaignArc: {
    readonly phase: ArcPhase;
    readonly daysToExam: number | null;
    readonly activeDormantScopeIds: readonly string[];
    readonly policy: { readonly label: string; readonly description: string };
  };
  readonly triagePolicy: { readonly entries: readonly { readonly scopeId: string; readonly label?: string; readonly tier: TriageTier }[] };
  readonly capacityLedger: {
    readonly subjectSummaries: readonly { readonly subjectId: string; readonly label: string; readonly posture: SubjectPosture }[];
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

const PHASES: readonly { id: ArcPhase; label: string }[] = [
  { id: 'sync', label: '跟课' },
  { id: 'integrate', label: '整合' },
  { id: 'converge', label: '封坑' },
  { id: 'shield', label: '护盾' },
  { id: 'reset', label: '换档' },
];
const TIERS: readonly { id: TriageTier; label: string }[] = [
  { id: 'core', label: '保底' },
  { id: 'focus', label: '主攻' },
  { id: 'capped', label: '封顶' },
  { id: 'parked', label: '留白' },
];
const POSTURES: readonly { id: SubjectPosture; label: string }[] = [
  { id: 'attack', label: '主攻' },
  { id: 'hold', label: '护盘' },
  { id: 'passive', label: '托管' },
];

export function StrategicDirectorPanel() {
  const [data, setData] = useState<StrategicAlignmentView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const ac = new AbortController();
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    void api<StrategicAlignmentView>(`/strategic/alignment?timeZone=${encodeURIComponent(tz)}`, { signal: ac.signal, cache: 'no-store' })
      .then(res => {
        if (!ac.signal.aborted) setData(res);
      })
      .catch(() => {});
    return () => ac.abort();
  }, []);

  async function mutate(path: '/strategic/triage' | '/strategic/campaign', method: 'PUT' | 'POST', body: object, message: string) {
    setBusy(true);
    setError('');
    try {
      const next = await api<StrategicAlignmentView>(path, { method, body });
      setData(next);
      if (next.undoToken) {
        const token = next.undoToken;
        showUndoToast({
          phase: 'success',
          message,
          durationMs: 10_000,
          undoToken: token,
          onUndo: async () =>
            setData(
              await api<StrategicAlignmentView>('/strategic/campaign', { method: 'POST', body: { action: 'undo', undoToken: token } }),
            ),
        });
      }
    } catch (failure) {
      const msg = formatLearnerError(failure);
      setError(msg);
      showUndoToast({ phase: 'error', message: msg, durationMs: 5_000 });
    } finally {
      setBusy(false);
    }
  }

  if (!data) return null;
  const { campaignArc: arc, triagePolicy, capacityLedger: ledger, schoolPulse: pulse, alignmentBrief: brief } = data;
  const pulseNote = [
    pulse.relievedChapters.length ? `校内高频自动减免 ${pulse.relievedChapters.map(c => c.label).join('、')}` : '',
    pulse.lookaheadPaving.length ? `下周先修铺路 ${pulse.lookaheadPaving.map(p => p.label).join('、')}` : '',
  ]
    .filter(Boolean)
    .join('；');

  return (
    <SurfaceCard as="section" className="me-v2-card sd-panel" aria-label="跨学期战略掌舵">
      <div className="me-v2-card-head">
        <div>
          <h2>跨学期战略掌舵</h2>
          <p className="me-v2-card-sub">{arc.policy.description}</p>
        </div>
        <Chip tone={arc.phase === 'shield' ? 'amber' : 'sage'}>
          {arc.policy.label}
          {arc.daysToExam !== null ? ` · D-${arc.daysToExam}` : ''}
        </Chip>
      </div>
      {error && <Banner tone="danger">{error}</Banner>}
      <div className="me-v2-goal-actions">
        {PHASES.map(p => (
          <Button
            key={p.id}
            size="sm"
            variant={arc.phase === p.id ? 'filled' : 'tonal'}
            disabled={busy}
            onClick={() => void mutate('/strategic/campaign', 'POST', { phase: p.id }, `已切换「${p.label}」相位`)}
          >
            {p.label}
          </Button>
        ))}
        {arc.activeDormantScopeIds.length > 0 && <Chip tone="neutral">休眠池 {arc.activeDormantScopeIds.length} 章</Chip>}
      </div>
      {ledger.stopLossOrder && (
        <div className="sd-callout" role="status">
          <strong>{ledger.stopLossOrder.headline}</strong>
          {ledger.stopLossOrder.lines.map((line, i) => (
            <p key={i}>{line}</p>
          ))}
          <div className="me-v2-goal-actions">
            {[ledger.stopLossOrder.optionA, ledger.stopLossOrder.optionB].map(opt => (
              <Button
                key={opt.label}
                size="sm"
                variant="tonal"
                disabled={busy}
                onClick={() =>
                  void mutate(
                    '/strategic/triage',
                    'PUT',
                    { subjectId: opt.targetSubjectId, posture: opt.suggestedPosture },
                    `已执行：${opt.label}`,
                  )
                }
              >
                {opt.label}
              </Button>
            ))}
          </div>
        </div>
      )}
      {brief && (
        <div className="sd-callout">
          <strong>{brief.headline}</strong>
          <p>{brief.summary}</p>
          <div className="me-v2-goal-actions">
            {brief.actions.map(a => (
              <Button
                key={a.id}
                size="sm"
                variant="filled"
                disabled={busy}
                onClick={() =>
                  void mutate('/strategic/campaign', 'POST', { action: 'decide', briefId: brief.id, decision: a.id }, `已拍板：${a.label}`)
                }
              >
                {a.label}
              </Button>
            ))}
          </div>
        </div>
      )}
      {triagePolicy.entries.length > 0 && (
        <div className="sd-section">
          <span className="sd-label">战略取舍</span>
          {triagePolicy.entries.map(e => (
            <div key={e.scopeId} className="sd-row">
              <span className="sd-row-title">{e.label ?? e.scopeId}</span>
              <div className="me-v2-goal-actions">
                {TIERS.map(t => (
                  <Button
                    key={t.id}
                    size="sm"
                    variant={e.tier === t.id ? 'filled' : 'text'}
                    disabled={busy}
                    onClick={() =>
                      void mutate(
                        '/strategic/triage',
                        'PUT',
                        { scopeId: e.scopeId, label: e.label, tier: t.id },
                        `已设「${e.label ?? e.scopeId}」为${t.label}`,
                      )
                    }
                  >
                    {t.label}
                  </Button>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
      {ledger.subjectSummaries.length > 0 && (
        <div className="sd-section">
          <span className="sd-label">多科姿态</span>
          {ledger.subjectSummaries.map(s => (
            <div key={s.subjectId} className="sd-row">
              <span className="sd-row-title">{s.label}</span>
              <div className="me-v2-goal-actions">
                {POSTURES.map(po => (
                  <Button
                    key={po.id}
                    size="sm"
                    variant={s.posture === po.id ? 'filled' : 'text'}
                    disabled={busy}
                    onClick={() =>
                      void mutate(
                        '/strategic/triage',
                        'PUT',
                        { subjectId: s.subjectId, label: s.label, posture: po.id },
                        `已切「${s.label}」为${po.label}`,
                      )
                    }
                  >
                    {po.label}
                  </Button>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
      {pulseNote && <p className="me-v2-foot">校园脉搏：{pulseNote}</p>}
    </SurfaceCard>
  );
}
