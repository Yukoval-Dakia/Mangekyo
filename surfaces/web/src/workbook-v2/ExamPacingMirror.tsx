import { useState } from 'react';
import { Chip } from '../ui';
import { runOptimisticUndoAction } from '../ui/UndoToast.tsx';
import { useLiveResource } from '../ui/useLiveResource.ts';
import {
  loadExamPacingMirror, loadOpeningReminder, loadAttemptPermission, requestId, savePacingReminder, undoPacingReminder,
} from './api.ts';
import type { WorkbookV2Attempt } from './types.ts';

const quiet = { keepStaleOnError: false, refreshOnFocus: true, watchDeletionWatermark: true };
type Today = {
  paused?: boolean;
  campaignState?: { phase: string; daysSinceExam: number | null };
  examTaper?: { stage: string } | null;
};

function usePacingAllowed(enabled: boolean) {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const today = useLiveResource<Today>({ path: `/today?timeZone=${encodeURIComponent(zone)}`, enabled, ...quiet });
  const plan = today.data;
  if (!plan || today.error || plan.paused || plan.examTaper?.stage === 'quiet') return false;
  // MAN-132 按本地考试日计时。返卷后的 postExamAutopsy 是独立的 48 小时窗口。
  const state = plan.campaignState;
  return state?.daysSinceExam !== 1 && !(state?.phase === 'decompress' && state.daysSinceExam == null);
}

export function PacingOpeningReminder({ paperId }: { paperId: string }) {
  const enabled = usePacingAllowed(true);
  const { data, error } = useLiveResource({ fetcher: signal => loadOpeningReminder(paperId, signal), enabled, ...quiet });
  const line = data?.activeReminder?.line;
  return enabled && !error && data?.status !== 'unknown' && line ? <p className="wbv2-pacing-opening" role="note">{line}</p> : null;
}

type CardProps = { paperId: string; attempt: WorkbookV2Attempt; onChange?: () => Promise<void> };

export function ExamPacingMirrorCard({ paperId, attempt, onChange }: CardProps) {
  const verdicts = new Map(attempt.assessments?.map(item => [item.questionId, item.verdict]));
  const graded = !attempt.focusIds && (attempt.formalAssessment
    ? attempt.formalAssessment.state === 'complete'
    : Boolean(attempt.feedback?.length) &&
      !attempt.feedback?.some(item => (verdicts.get(item.questionId) ?? item.result) === 'pending') &&
      !attempt.assessments?.some(item => item.verdict === 'pending'));
  const allowed = usePacingAllowed(graded);
  const enabled = graded && allowed;
  const review = useLiveResource({ fetcher: signal => loadExamPacingMirror(paperId, signal), enabled, ...quiet });
  const mirror = review.data;
  const matches = (item: { attemptId: string; attemptRev: number }) =>
    item.attemptId === attempt.id && (attempt.rev === undefined || item.attemptRev === attempt.rev);
  const value = attempt.examTimeValue;
  const recovered = mirror?.formalProcesses?.some(ref => ref.id === attempt.id && ref.rev === attempt.rev) &&
    value?.kind === 'observed' && value.paper.id === paperId &&
    value.attempt_ref.id === attempt.id && value.attempt_ref.rev === attempt.rev &&
    value.items.find(item => item.state === 'recovered-skip');
  const positive = mirror?.positiveStrategyExamples?.find(matches) ?? (recovered ? {
    position: recovered.position, summaryLabel: '先跳过，回头再做时拿到了分。', attemptRev: value.attempt_ref.rev,
  } : undefined);
  const bottleneck = mirror?.bottleneckItems?.find(matches);
  const tradeoff = mirror?.crossAttemptTradeoffs?.find(row => matches(row) &&
    Date.parse(row.previousSubmittedAt) < Date.parse(attempt.submittedAt));
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const alreadySaved = saved || mirror?.activeReminder?.paperId === paperId;
  const permission = useLiveResource({
    fetcher: signal => loadAttemptPermission(paperId, attempt.id, signal),
    enabled: enabled && Boolean(positive) && !alreadySaved,
    requireFreshAccess: true,
  });
  if (!enabled || review.error || !mirror || (mirror.status !== 'ready' && !recovered) ||
      !(positive || bottleneck || tradeoff)) return null;

  const canSave = positive && attempt.rev === positive.attemptRev && !permission.error &&
    permission.data?.revision === positive.attemptRev &&
    permission.data.attemptId === attempt.id && permission.data.paperId === paperId && typeof permission.data.allowed === 'boolean';
  const needsGrant = permission.data?.allowed === false;
  const onCarry = async () => {
    if (!positive || !canSave || busy) return;
    if (needsGrant && !confirming) {
      setConfirming(true);
      return;
    }
    setBusy(true);
    const outcome = await runOptimisticUndoAction({
      pendingMessage: '正在保存配速经验…',
      successMessage: '已记下，下次开整卷时会在卷首提醒你。',
      execute: () => savePacingReminder(paperId, {
        requestId: requestId(), attemptId: attempt.id, attemptRev: positive.attemptRev, allowResearch: needsGrant,
      }),
      getUndoToken: result => result.undo_token,
      onUndo: async (_token, result) => {
        await undoPacingReminder(paperId, result.undo_token);
        setSaved(false);
        review.reload();
        await onChange?.().catch(() => {});
      },
    });
    setBusy(false);
    setConfirming(false);
    if (outcome.ok) {
      setSaved(true);
      await onChange?.().catch(() => {});
    }
  };

  return (
    <section className="wbv2-pacing-mirror" aria-label="整卷配速镜像">
      <div className="wbv2-pacing-lines">
        {positive && <p className="wbv2-pacing-positive">第 {positive.position} 题{positive.summaryLabel}</p>}
        {bottleneck ? <p className="wbv2-pacing-bottleneck">第 {bottleneck.position} 题{bottleneck.summaryLabel}</p>
          : tradeoff && <p className="wbv2-pacing-bottleneck">
            与 {new Date(tradeoff.previousSubmittedAt).toLocaleString('zh-CN')} 交的同版整卷相比，{tradeoff.summaryLabel}
          </p>}
        {alreadySaved && <p className="wbv2-pacing-saved" role="status">这张卷已有配速提醒。</p>}
        {confirming && needsGrant && <p>保存会授权后台教研使用这次作答整理复习资料。已有教学授权时也可供自动巡检。撤回提醒会一并撤销这次新增的授权。</p>}
        {confirming && needsGrant && !busy && <Chip onClick={() => setConfirming(false)}>取消</Chip>}
      </div>
      {canSave && !alreadySaved && !busy && (
        <Chip tone="sage" onClick={onCarry} className="wbv2-pacing-carry">
          {confirming && needsGrant ? '允许这次作答用于后台教研并保存' : '下次开整卷前用这句提醒我'}
        </Chip>
      )}
    </section>
  );
}
