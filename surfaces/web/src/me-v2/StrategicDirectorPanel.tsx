import { useEffect, useRef, useState } from 'react';
import { api, formatLearnerError } from '../api';
import { Banner, Button, Chip, SurfaceCard, showUndoToast } from '../ui';

type ArcPhase = 'sync' | 'integrate' | 'converge' | 'shield' | 'reset';
type SubjectPosture = 'attack' | 'hold' | 'passive';
type StopLossOpt = { readonly label: string; readonly targetSubjectId: string; readonly suggestedPosture: SubjectPosture };

export interface StrategicAlignmentView {
  readonly campaignArc: {
    readonly phase: ArcPhase;
    readonly daysToExam: number | null;
    readonly activeDormantScopeIds: readonly string[];
    readonly policy: { readonly label: string; readonly description: string };
  };
  readonly triagePolicy: { readonly entries: readonly { readonly scopeId: string; readonly label?: string; readonly tier: string }[] };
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

const UNDO_MS = 10_000;

export function StrategicDirectorPanel() {
  const [data, setData] = useState<StrategicAlignmentView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [undoToken, setUndoToken] = useState<string | null>(null);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    const ac = new AbortController();
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    void api<StrategicAlignmentView>(`/strategic/alignment?timeZone=${encodeURIComponent(tz)}`, { signal: ac.signal, cache: 'no-store' })
      .then(res => { if (!ac.signal.aborted) setData(res); })
      .catch(() => {});
    return () => {
      ac.abort();
      window.clearTimeout(timerRef.current);
    };
  }, []);

  async function runAction(
    path: '/strategic/triage' | '/strategic/campaign',
    method: 'PUT' | 'POST',
    body: object,
    toastMessage?: string,
  ) {
    setBusy(true);
    setError('');
    try {
      const next = await api<StrategicAlignmentView>(path, { method, body });
      setData(next);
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
          onUndo: () => runAction('/strategic/campaign', 'POST', { action: 'undo', undoToken: token }),
        });
      } else {
        setUndoToken(null);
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
  const { campaignArc: arc, capacityLedger: ledger, schoolPulse: pulse, alignmentBrief: brief } = data;
  const examTag = arc.daysToExam === null ? '' : arc.daysToExam === 0 ? ' · 今日考试' : ` · 距考试 ${arc.daysToExam} 天`;
  const autoNotes = [
    pulse.relievedChapters.length ? `校内高频自动减免：${pulse.relievedChapters.map(c => c.label).join('、')}` : '',
    pulse.lookaheadPaving.length ? `下周先修铺路：${pulse.lookaheadPaving.map(p => p.label).join('、')}` : '',
    arc.activeDormantScopeIds.length ? `休眠池暂存 ${arc.activeDormantScopeIds.length} 章，大考前自动唤醒` : '',
  ].filter(Boolean);
  const callout = ledger.stopLossOrder
    ? {
        headline: ledger.stopLossOrder.headline,
        summary: ledger.stopLossOrder.lines[0],
        actions: [ledger.stopLossOrder.optionA, ledger.stopLossOrder.optionB].map(opt => ({
          key: opt.label,
          label: opt.label,
          onRun: () =>
            runAction(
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
              runAction('/strategic/campaign', 'POST', { action: 'decide', briefId: brief.id, decision: a.id }, `已确认：${a.label}`),
          })),
        }
      : null;

  return (
    <SurfaceCard as="section" className="me-v2-card sd-panel" aria-label="教研团自动节奏摘要">
      <div className="me-v2-card-head">
        <div>
          <h2>教研团自动节奏</h2>
          <p className="me-v2-card-sub">{arc.policy.description}</p>
        </div>
        <Chip tone={arc.phase === 'shield' ? 'amber' : 'sage'}>{arc.policy.label}{examTag}</Chip>
      </div>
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
              <Button key={a.key} size="sm" variant="tonal" disabled={busy} onClick={() => void a.onRun()}>{a.label}</Button>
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
            disabled={busy}
            onClick={() => void runAction('/strategic/campaign', 'POST', { action: 'undo', undoToken })}
          >
            撤回上次变更
          </Button>
        )}
      </div>
    </SurfaceCard>
  );
}
