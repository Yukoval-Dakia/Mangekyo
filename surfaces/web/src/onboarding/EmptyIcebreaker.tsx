import { useEffect, useEffectEvent, useRef, useState, type ClipboardEvent, type FormEvent } from 'react';
import {
  apiPost, cancelDurableJob, formatLearnerError, requestId, runDurableJob, submissionId, undoOnboarding,
  type DurableJobRecord, type OnboardingRunResult,
} from '../api';
import { subscribeDeletionWatermark } from '../deletion-watermark';
import type { IntakeMetadata } from '../intake';
import { formatLocalDate } from '../shared/format-time';
import { Banner, Button, DurableJobProgressBar, isImeComposing, showUndoToast, SurfaceCard } from '../ui';
import { CaptureReceipt } from '../ui/CaptureReceipt';
import { submitIntake, suggestedCaptureTitle } from '../ui/UnifiedCaptureSheet';

export type EmptyIcebreakerProps = {
  hasModel?: boolean | undefined;
  recovering?: boolean;
  initialGoal?: string;
  onNavigate?: ((href: string) => void) | undefined;
  onOpenSettings?: (() => void) | undefined;
  onReceiptChange?: (visible: boolean) => void;
  onApplied?: (() => void) | undefined;
};

const GOAL_HINTS = ['这周想把函数的单调性理清楚', '三十天后的物理期中，电磁感应最卡'];
const EXAM_OPTIONS = [
  [0, '暂无考试'], [14, '约 2 周后'], [30, '约 1 个月后'], [60, '约 2 个月后'], [90, '约 3 个月后'],
] as const;
const ACCEPTED = '.pdf,.png,.jpg,.jpeg,.webp,.heic,.heif,.avif,.tif,.tiff,.txt,.md,.markdown';

function examDateAfter(days: number) {
  const now = new Date();
  return formatLocalDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() + days));
}

export function EmptyIcebreaker({
  hasModel, recovering, initialGoal = '', onNavigate, onOpenSettings, onReceiptChange, onApplied,
}: EmptyIcebreakerProps) {
  const [text, setText] = useState('');
  const [file, setFile] = useState<File>();
  const [busy, setBusy] = useState<'save' | 'learn' | 'goal' | null>(null);
  const [receipt, setReceipt] = useState<IntakeMetadata>();
  const [goal, setGoal] = useState(initialGoal);
  const [subjectList, setSubjectList] = useState('');
  const [examDays, setExamDays] = useState(0);
  const [restWeekdays, setRestWeekdays] = useState<number[]>([]);
  const [job, setJob] = useState<DurableJobRecord<OnboardingRunResult>>();
  const [error, setError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const camRef = useRef<HTMLInputElement>(null);
  const uploadId = useRef<string | null>(null);
  const goalRequest = useRef<{ text: string; id: string } | null>(null);
  const pending = useRef<AbortController | null>(null);
  const trimmed = text.trim();
  const canSave = !busy && Boolean(trimmed || file);

  const clearDeletedReceipt = useEffectEvent(() => {
    pending.current?.abort();
    if (receipt) dismissReceipt();
    if (uploadId.current) setError('删除状态已变化，请重新确认后再保存。');
    uploadId.current = null;
  });
  useEffect(() => {
    const unsubscribe = subscribeDeletionWatermark(() => clearDeletedReceipt());
    return () => {
      unsubscribe();
      pending.current?.abort();
    };
  }, []);

  function pick(incoming: FileList | null) {
    if (!incoming?.length || busy) return;
    if (incoming.length > 1) return setError('这里一次收一份材料，多页照片可以在「交入」里一起保存。');
    uploadId.current = null;
    setFile(incoming[0]);
    setError('');
  }

  function removeFile() {
    uploadId.current = null;
    setFile(undefined);
    if (fileRef.current) fileRef.current.value = '';
    if (camRef.current) camRef.current.value = '';
    setError('');
  }

  function paste(e: ClipboardEvent<HTMLTextAreaElement>) {
    if (!e.clipboardData.files.length) return;
    e.preventDefault();
    pick(e.clipboardData.files);
  }

  async function saveMaterial(e: FormEvent) {
    e.preventDefault();
    if (!canSave) return;
    if (file && trimmed.length > 240) return setError('随材料附上的话最多 240 字，请精简后再保存。');
    const controller = new AbortController();
    pending.current = controller;
    setBusy('save');
    setError('');
    try {
      uploadId.current ??= submissionId();
      const saved = await submitIntake({
        id: uploadId.current, purposePreset: 'save_only', extraction: 'local', signal: controller.signal,
        title: suggestedCaptureTitle(trimmed, file), files: file ? [file] : [], text: trimmed,
        note: file && trimmed ? trimmed : undefined,
      });
      if (controller.signal.aborted || saved.purposePreset !== 'save_only') return;
      setReceipt(saved);
      uploadId.current = null;
      setText('');
      setFile(undefined);
      onReceiptChange?.(true);
    } catch (failure) {
      if (!controller.signal.aborted) setError(formatLearnerError(failure, '材料还没有存好，草稿还在。'));
    } finally {
      pending.current = null;
      setBusy(null);
    }
  }

  async function enableLearning() {
    if (busy || receipt?.captureReceipt?.state !== 'saved_only' || !receipt.captureReceipt.canUpgradeToLearning) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy('learn');
    setError('');
    try {
      const next = await apiPost<IntakeMetadata>(
        `/materials/${encodeURIComponent(receipt.id)}/enable-learning`, { expectedRev: receipt.revision }, { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      if (next.id !== receipt.id || next.purposePreset !== 'learning' || next.captureReceipt?.state !== 'learning') {
        throw new Error('暂时无法确认这份材料的学习用途。');
      }
      setReceipt(next);
    } catch (failure) {
      if (!controller.signal.aborted) setError(formatLearnerError(failure, '原件已收好，稍后可以再试。'));
    } finally {
      pending.current = null;
      setBusy(null);
    }
  }

  function dismissReceipt() {
    setReceipt(undefined);
    setError('');
    onReceiptChange?.(false);
  }

  async function startGoal(e: FormEvent) {
    e.preventDefault();
    const profileText = goal.trim();
    if (busy || profileText.length < 2) return;
    const subjects = [...new Set(subjectList.split(/[,，、]/u).map(s => s.trim()).filter(Boolean))];
    if (subjects.length > 6 || subjects.some(s => s.length > 60)) {
      setError('最多可选六门学科，每个名称不超过 60 字。');
      return;
    }
    const quickPrefs = {
      ...(subjects.length && { subjects }),
      ...(examDays > 0 && { exams: [{ title: '阶段考试', date: examDateAfter(examDays), subjects: [] }] }),
      ...(restWeekdays.length && { restWeekdays }),
    };
    const text = JSON.stringify([profileText, quickPrefs]);
    if (goalRequest.current?.text !== text) goalRequest.current = { text, id: requestId() };
    setBusy('goal');
    setError('');
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
    try {
      const result = await runDurableJob<OnboardingRunResult>('onboarding', goalRequest.current.id, {
        profileText, timeZone, mode: 'auto', ...(Object.keys(quickPrefs).length && { quickPrefs }),
      }, {
        onJob: started => {
          setJob({ ...started, stage: null });
          if (started.status === 'failed' || started.status === 'cancelled') goalRequest.current = null;
        },
        onEvent: ev => {
          if (ev.event === 'error') goalRequest.current = null;
          if (ev.event !== 'stage' || !ev.data || typeof ev.data !== 'object' || !('label' in ev.data)) return;
          const stage = String(ev.data.label);
          setJob(prev => prev && { ...prev, stage });
        },
      });
      goalRequest.current = null;
      setGoal('');
      const remaining = result.expiresAtMs - Date.now();
      const { subjects: included, awaitingQuestions } = result.applied;
      const coverage = included?.length ? `已建档：${included.join('、')}。可在建档页补选。` : '';
      const deferred = awaitingQuestions?.length ? `${awaitingQuestions.join('、')}已建档，暂未排题。` : '';
      showUndoToast({
        phase: 'success', message: `${coverage}${deferred}已准备 ${result.applied.questionCount} 道起步题。${result.honestyNote}`,
        durationMs: remaining > 0 ? Math.min(remaining, 10_000) : 3800,
        onUndo: remaining > 0 ? async () => {
          showUndoToast({ phase: 'pending', message: '正在撤回…' });
          try {
            await undoOnboarding(result.undoToken);
            showUndoToast({ phase: 'success', message: '已撤回刚才的起步计划。' });
            onApplied?.();
          } catch (failure) {
            showUndoToast({ phase: 'error', message: formatLearnerError(failure, '暂时未能撤回。') });
          }
        } : undefined,
      });
      onApplied?.();
    } catch (failure) {
      setError(formatLearnerError(failure, '准备还没有完成，可以稍后再试。'));
    } finally {
      setJob(undefined);
      setBusy(null);
    }
  }

  return (
    <SurfaceCard as="section" tone="lowest" className="tv2-icebreaker" aria-label="开始学习">
      <div className="tv2-icebreaker-head">
        <h2>{recovering ? '继续完善初始化' : '今天从一份材料，或一句目标开始'}</h2>
        {!receipt && (
          <Button variant="tonal" size="sm" href="/onboarding" onNavigate={onNavigate}>
            和教研团聊两句，自动建档
          </Button>
        )}
      </div>
      {recovering && <p className="tv2-muted">学习目标已保存，学科和知识点还没准备好。可以沿用下面的目标继续。</p>}
      {!receipt ? (
        <form
          className="tv2-focus" onSubmit={saveMaterial} onDragOver={e => e.preventDefault()}
          onDrop={e => {
            e.preventDefault();
            pick(e.dataTransfer.files);
          }}
        >
          <textarea
            className="tv2-input" rows={3} maxLength={4000} value={text} disabled={!!busy}
            aria-label="放进一份材料或一段话" onPaste={paste}
            onChange={e => {
              uploadId.current = null;
              setText(e.target.value);
            }}
            placeholder={file ? '可以附一句话' : '拖入讲义，粘贴文字或照片。先只保存，不会自动识别。'}
          />
          <div className="tv2-focus-actions">
            {file ? (
              <Button variant="text" size="sm" disabled={!!busy} onClick={removeFile}>移除「{file.name}」</Button>
            ) : <>
              <Button variant="tonal" size="sm" disabled={!!busy} onClick={() => camRef.current?.click()}>拍一张</Button>
              <Button variant="tonal" size="sm" disabled={!!busy} onClick={() => fileRef.current?.click()}>选文件</Button>
            </>}
            <Button variant="tonal" size="sm" type="submit" loading={busy === 'save'} disabled={!canSave}>先存好</Button>
          </div>
          <input ref={camRef} type="file" hidden accept="image/*" capture="environment" onChange={e => pick(e.target.files)} />
          <input ref={fileRef} type="file" hidden accept={ACCEPTED} onChange={e => pick(e.target.files)} />
        </form>
      ) : receipt.kind === 'url' || receipt.captureReceipt?.state === 'learning' ? (
        <CaptureReceipt
          initial={receipt} embedded progress={undefined} updated={setReceipt} dismiss={dismissReceipt}
          onNavigate={onNavigate}
        />
      ) : (
        <div className="tv2-icebreaker-receipt" role="status">
          <span>已存好「{receipt.title}」，只有你能回看，尚未识别。</span>
          <div className="tv2-focus-actions">
            {receipt.captureReceipt?.canUpgradeToLearning && (
              <Button variant="filled" size="sm" disabled={!!busy} loading={busy === 'learn'} onClick={enableLearning}>
                让教研团开始读这份材料
              </Button>
            )}
            <Button variant="tonal" size="sm" href={'/materials/saved/' + encodeURIComponent(receipt.id)}
              onNavigate={onNavigate}>查看材料</Button>
            <Button variant="text" size="sm" disabled={!!busy} onClick={dismissReceipt}>收好了</Button>
          </div>
        </div>
      )}
      {!receipt && (
        <form className="tv2-focus" onSubmit={startGoal}>
          <input
            className="tv2-input" aria-label="一句话学习目标" maxLength={recovering ? 4000 : 200} value={goal} disabled={!!busy}
            placeholder="或者，写一句你现在想学的" onChange={e => setGoal(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && isImeComposing(e)) e.preventDefault(); }}
          />
          <details>
              <summary>补充学科和时间安排（选填）</summary>
              <label>学科<input className="tv2-input" value={subjectList} disabled={!!busy}
                placeholder="用逗号分隔，最多六门" onChange={e => setSubjectList(e.target.value)} /></label>
              <fieldset className="tv2-icebreaker-options" disabled={!!busy}>
                <legend>考试日期</legend>
                {EXAM_OPTIONS.map(([days, label]) => (
                  <button
                    key={days} type="button" className="m3-chip m3-chip--interactive"
                    aria-pressed={examDays === days} onClick={() => setExamDays(days)}
                  >
                    {label}
                  </button>
                ))}
              </fieldset>
              <fieldset className="tv2-icebreaker-options" disabled={!!busy}>
                <legend>每周休息日</legend>
                {Array.from('日一二三四五六', (day, i) => (
                  <button
                    key={day} type="button" className="m3-chip m3-chip--interactive"
                    aria-label={`周${day}`} aria-pressed={restWeekdays.includes(i)}
                    onClick={() => setRestWeekdays(days =>
                      days.includes(i) ? days.filter(d => d !== i) : [...days, i].sort((a, b) => a - b)
                    )}
                  >
                    {day}
                  </button>
                ))}
              </fieldset>
          </details>
          <div className="tv2-focus-actions">
            {GOAL_HINTS.map(hint => (
              <button key={hint} type="button" className="m3-chip m3-chip--interactive" disabled={!!busy} onClick={() => setGoal(hint)}>
                {hint}
              </button>
            ))}
            <Button variant="filled" type="submit" loading={busy === 'goal'} disabled={!!busy || goal.trim().length < 2}>
              {recovering ? '继续准备' : '开始准备'}
            </Button>
          </div>
        </form>
      )}
      {job?.status === 'running' && (
        <DurableJobProgressBar job={job} label="正在准备起步计划" onCancel={() => {
          void cancelDurableJob(job.id).catch(failure => setError(formatLearnerError(failure, '未能取消，请再试一次。')));
        }} />
      )}
      {error && <Banner tone="amber">{error}</Banner>}
      {hasModel === false && (
        <p className="tv2-muted">
          现在就能开始。{onOpenSettings
            ? <button type="button" className="tv2-inline-link" onClick={onOpenSettings}>随时接入模型</button>
            : '可随时接入模型。'}
        </p>
      )}
    </SurfaceCard>
  );
}
