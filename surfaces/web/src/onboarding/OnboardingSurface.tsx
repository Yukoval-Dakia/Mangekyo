import './onboarding.css';
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import {
  apiPost, ApiError, AUTH_REQUIRED_EVENT, AUTH_RESTORED_EVENT, cancelDurableJob, formatLearnerError, requestId, submissionId,
  runDurableJob, runOnboardingInterviewStream, undoOnboarding, type DurableJobRecord,
  type OnboardingInterviewDraft, type OnboardingInterviewMessage, type OnboardingRunResult, type OnboardingStatus,
} from '../api';
import { bindDeletionWatermark, subscribeDeletionWatermark } from '../deletion-watermark';
import { Icon, Mark } from '../icons';
import MathText from '../math-text';
import { formatLocalDate } from '../shared/format-time';
import {
  Banner, Button, Chip, DurableJobProgressBar, isImeComposing, LoadingIndicator, showUndoToast,
} from '../ui';
import { dismissUndoToast } from '../ui/UndoToast';
import { DraftPreviewCard, OfflineStarterCard, SetupSuccessCard } from './OnboardingCards';

export type OnboardingSurfaceProps = {
  hasModel?: boolean | undefined;
  status?: OnboardingStatus | undefined;
  initialGoal?: string | undefined;
  onNavigate?: ((href: string) => void) | undefined;
  onOpenSettings?: (() => void) | undefined;
  onApplied?: (() => void) | undefined;
};

type ChatTurn = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  suggestions?: readonly string[];
  draft?: OnboardingInterviewDraft;
};

const FIRST_TIME_STARTERS = [
  '高二理科，一个月后物理期中，电磁感应最卡，每天能学 1 小时',
  '准备考研数学和英语，每天大约 90 分钟，周日留出来休息',
  '平时想系统补一下微积分和线性代数，暂无考试，稳步推进',
  '想慢慢练英语长难句和阅读，每天 30 分钟，周末不想太累',
] as const;

const RETURNING_STARTERS = [
  '想新增一门学科，帮我一起排进日常节奏',
  '最近新增了一场考试，想把节奏调紧一点',
  '时间变紧了，改成每天 30 分钟、每周六休息',
  '想换一个全新的学习目标，重新规划起步方案',
] as const;

const DEFAULT_STAGE_LABEL = '教研团正在了解你的学习情况';

const FIRST_GREETING =
  '嗨，我是你的私人教研团。直接聊聊你最近想学什么、有没有要准备的考试或卡壳的地方吧——不用填表，像平时聊天一样说就行。';

function buildReturningGreeting(status?: OnboardingStatus, initialGoal?: string): string {
  const goalText = status?.goalText?.trim() || initialGoal?.trim() || '';
  const count = status?.disciplineCount ?? 0;
  const parts = [
    count > 0 ? `目前档案里已有 ${count} 门学科` : '之前已经保存过学习目标',
    goalText ? `当前目标是「${goalText}」` : '',
  ].filter(Boolean).join('，');
  return `又见面了！${parts}。想补充新学科、调整考期节奏，还是重新规划学习重心，直接告诉我就可以——确认前不会改动已有记录。`;
}

function SubjectReview({ subjects, reload }: { subjects: string[]; reload: (() => void) | undefined }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  async function add() {
    if (busy) return;
    const titles = [...new Set(text.split(/[,，、]/u).map(t => t.trim()).filter(Boolean))];
    if (!titles.length || titles.length > 6 || titles.some(t => t.length > 60)) {
      return setNotice('一次可补选 1 至 6 门，每个名称不超过 60 字。');
    }
    setBusy(true);
    try {
      const id = submissionId();
      await apiPost('/onboarding/subjects', {
        requestId: id, deletionWatermark: bindDeletionWatermark(id), confirmed: true, subjects: titles,
      });
      setText('');
      setNotice('已核对并补齐学科，原计划和考试范围保持不变。');
      reload?.();
    } catch (error) {
      setNotice(formatLearnerError(error, '暂时无法补选，请重试。'));
    } finally {
      setBusy(false);
    }
  }
  return <details>
    <summary>已建档：{subjects.join('、')} · 核对和补选</summary>
    <label>补选学科<input value={text} placeholder="用逗号分隔" disabled={busy} onChange={e => setText(e.target.value)} /></label>
    <p>仅为新增学科建立学习档案，供教学使用。不会自动排题或更改考试范围。</p>
    <Button size="sm" loading={busy} disabled={!text.trim() || busy} onClick={add}>确认补选</Button>
    {notice && <p role="status">{notice}</p>}
  </details>;
}

export function OnboardingSurface({
  hasModel,
  status,
  initialGoal = '',
  onNavigate,
  onOpenSettings,
  onApplied,
}: OnboardingSurfaceProps) {
  const modelReady = hasModel ?? status?.hasModel;
  const isReturning = Boolean(
    status?.completed || status?.hasDisciplines || status?.hasConcepts || status?.hasGoal || initialGoal.trim(),
  );
  const existingGoal = status?.goalText?.trim() || initialGoal.trim();
  const currentDate = status?.currentDate || formatLocalDate(new Date());

  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [inputText, setInputText] = useState('');
  const [interviewing, setInterviewing] = useState(false);
  const [stageLabel, setStageLabel] = useState(DEFAULT_STAGE_LABEL);
  const [streamingReply, setStreamingReply] = useState('');
  const [draft, setDraft] = useState<OnboardingInterviewDraft | null>(null);
  const [job, setJob] = useState<DurableJobRecord<OnboardingRunResult>>();
  const [committing, setCommitting] = useState(false);
  const [applied, setApplied] = useState<OnboardingRunResult | null>(null);
  const [undoSecondsLeft, setUndoSecondsLeft] = useState(0);
  const [undoing, setUndoing] = useState(false);
  const [error, setError] = useState('');
  const [errorNeedsSettings, setErrorNeedsSettings] = useState(false);
  const [notice, setNotice] = useState('');

  const mountedRef = useRef(true);
  const interviewSeq = useRef(0);
  const interviewAbort = useRef<AbortController | null>(null);
  const commitSeq = useRef(0);
  const commitAbort = useRef<AbortController | null>(null);
  const commitRequest = useRef<{ key: string; id: string } | null>(null);
  const undoToastId = useRef<string | undefined>(undefined);
  const undoInFlight = useRef(false);
  const onAppliedRef = useRef(onApplied);
  onAppliedRef.current = onApplied;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const threadEndRef = useRef<HTMLDivElement>(null);

  const stopInterview = useCallback(() => {
    interviewSeq.current += 1;
    interviewAbort.current?.abort();
    interviewAbort.current = null;
    setInterviewing(false);
    setStreamingReply('');
    setStageLabel(DEFAULT_STAGE_LABEL);
  }, []);

  const resetConversation = useCallback(() => {
    stopInterview();
    commitSeq.current += 1;
    commitAbort.current?.abort();
    commitAbort.current = null;
    commitRequest.current = null;
    if (undoToastId.current) {
      dismissUndoToast(undoToastId.current);
      undoToastId.current = undefined;
    }
    setTurns([]);
    setDraft(null);
    setApplied(null);
    setJob(undefined);
    setCommitting(false);
    setUndoing(false);
    setUndoSecondsLeft(0);
    setError('');
    setErrorNeedsSettings(false);
    setNotice('');
    setInputText('');
  }, [stopInterview]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      interviewSeq.current += 1;
      interviewAbort.current?.abort();
      interviewAbort.current = null;
      commitSeq.current += 1;
      commitAbort.current?.abort();
      commitAbort.current = null;
    };
  }, []);

  useEffect(() => {
    const unsubscribeWatermark = subscribeDeletionWatermark(resetConversation, true);
    window.addEventListener(AUTH_REQUIRED_EVENT, resetConversation);
    window.addEventListener(AUTH_RESTORED_EVENT, resetConversation);
    return () => {
      unsubscribeWatermark();
      window.removeEventListener(AUTH_REQUIRED_EVENT, resetConversation);
      window.removeEventListener(AUTH_RESTORED_EVENT, resetConversation);
    };
  }, [resetConversation]);

  useEffect(() => {
    if (!applied) {
      setUndoSecondsLeft(0);
      return;
    }
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((applied.expiresAtMs - Date.now()) / 1000));
      setUndoSecondsLeft(remaining);
    };
    tick();
    const timer = window.setInterval(tick, 500);
    return () => window.clearInterval(timer);
  }, [applied]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(168, Math.max(48, el.scrollHeight))}px`;
  }, [inputText]);

  useEffect(() => {
    if (typeof threadEndRef.current?.scrollIntoView === 'function') {
      threadEndRef.current.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [turns.length, interviewing, draft, applied]);

  const greetingText = isReturning ? buildReturningGreeting(status, initialGoal) : FIRST_GREETING;
  const starterChips = isReturning ? RETURNING_STARTERS : FIRST_TIME_STARTERS;
  const hasConversation = turns.length > 0;
  const latestTurn = turns[turns.length - 1];
  const latestSuggestions = latestTurn?.role === 'assistant' ? (latestTurn.suggestions ?? []) : [];
  const canSend = !interviewing && !committing && modelReady !== false && inputText.trim().length > 0;

  async function sendMessage(overrideText?: string) {
    const content = (overrideText ?? inputText).trim();
    if (!content || interviewing || committing || modelReady === false) return;
    setError('');
    setErrorNeedsSettings(false);
    setNotice('');
    setApplied(null);
    if (overrideText === undefined) setInputText('');

    const userTurn: ChatTurn = { id: `u-${Date.now()}-${turns.length}`, role: 'user', content };
    const nextTurns = [...turns, userTurn];
    setTurns(nextTurns);
    setInterviewing(true);
    setStageLabel(DEFAULT_STAGE_LABEL);
    setStreamingReply('');

    const seq = ++interviewSeq.current;
    interviewAbort.current?.abort();
    const controller = new AbortController();
    interviewAbort.current = controller;
    const messages: OnboardingInterviewMessage[] = nextTurns.map(t => ({ role: t.role, content: t.content }));
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';

    try {
      const res = await runOnboardingInterviewStream(
        {
          requestId: requestId(),
          messages,
          timeZone,
          ...(draft ? { currentDraft: draft } : {}),
        },
        {
          signal: controller.signal,
          onStage: stage => {
            if (!mountedRef.current || interviewSeq.current !== seq) return;
            setStageLabel(stage.label);
          },
          onDelta: delta => {
            if (!mountedRef.current || interviewSeq.current !== seq) return;
            setStreamingReply(prev => prev + delta);
          },
        },
      );
      if (!mountedRef.current || controller.signal.aborted || interviewSeq.current !== seq) return;
      const assistantTurn: ChatTurn = {
        id: `a-${Date.now()}-${nextTurns.length}`,
        role: 'assistant',
        content: res.reply,
        suggestions: res.suggestions,
        ...(res.ready && res.draft ? { draft: res.draft } : {}),
      };
      setTurns(prev => [...prev, assistantTurn]);
      if (res.ready && res.draft) setDraft(res.draft);
    } catch (failure) {
      if (!mountedRef.current || controller.signal.aborted || interviewSeq.current !== seq) return;
      const needsSettings = failure instanceof ApiError
        && (
          failure.status === 503
          || failure.code === 'model_unavailable'
          || failure.code === 'provider_not_authorized'
          || failure.next === 'settings'
        );
      setErrorNeedsSettings(needsSettings);
      setError(formatLearnerError(failure, '教研团暂时没能回复，可以再试一次。'));
    } finally {
      if (mountedRef.current && interviewSeq.current === seq) {
        if (interviewAbort.current === controller) interviewAbort.current = null;
        setInterviewing(false);
        setStreamingReply('');
        setStageLabel(DEFAULT_STAGE_LABEL);
      }
    }
  }

  async function executeUndo(token: string) {
    if (!token || undoInFlight.current) return;
    undoInFlight.current = true;
    if (mountedRef.current) {
      setUndoing(true);
      setError('');
    }
    try {
      await undoOnboarding(token);
      undoToastId.current = undefined;
      if (mountedRef.current) {
        setApplied(prev => (prev?.undoToken === token ? null : prev));
        setNotice('已撤回刚才的建档，你可以继续调整方案或重新确认。');
      }
      showUndoToast({ phase: 'success', message: '已撤回刚才的起步建档。' });
      onAppliedRef.current?.();
    } catch (failure) {
      const msg = formatLearnerError(failure, '暂时未能撤回，可能已超过 10 秒撤回窗口。');
      if (mountedRef.current) setError(msg);
      showUndoToast({ phase: 'error', message: msg });
    } finally {
      undoInFlight.current = false;
      if (mountedRef.current) setUndoing(false);
    }
  }

  async function runSetupJob(payload: Record<string, unknown>, dedupeKey: string) {
    if (committing) return;
    setError('');
    setErrorNeedsSettings(false);
    setNotice('');
    if (commitRequest.current?.key !== dedupeKey) {
      commitRequest.current = { key: dedupeKey, id: requestId() };
    }
    const seq = ++commitSeq.current;
    commitAbort.current?.abort();
    const controller = new AbortController();
    commitAbort.current = controller;
    setCommitting(true);
    try {
      const result = await runDurableJob<OnboardingRunResult>(
        'onboarding',
        commitRequest.current.id,
        payload,
        {
          signal: controller.signal,
          onJob: started => {
            if (!mountedRef.current || commitSeq.current !== seq) return;
            setJob({ ...started, stage: null });
            if (started.status === 'failed' || started.status === 'cancelled') commitRequest.current = null;
          },
          onEvent: ev => {
            if (!mountedRef.current || commitSeq.current !== seq) return;
            if (ev.event === 'error') commitRequest.current = null;
            if (ev.event !== 'stage' || !ev.data || typeof ev.data !== 'object' || !('label' in ev.data)) return;
            const label = String(ev.data.label);
            setJob(prev => (prev ? { ...prev, stage: label } : prev));
          },
        },
      );
      if (!mountedRef.current || controller.signal.aborted || commitSeq.current !== seq) return;
      commitRequest.current = null;
      setApplied(result);
      const token = result.undoToken;
      const durationMs = Math.max(1_000, result.expiresAtMs - Date.now());
      undoToastId.current = showUndoToast({
        phase: 'success',
        message: `起步学习空间已建好（${result.applied.disciplineCount} 门学科 · ${result.applied.conceptCount} 个概念）`,
        durationMs,
        undoToken: token,
        undoLabel: '撤回建档',
        onUndo: () => executeUndo(token),
      });
      onAppliedRef.current?.();
    } catch (failure) {
      if (!mountedRef.current || controller.signal.aborted || commitSeq.current !== seq) return;
      const needsSettings = failure instanceof ApiError
        && (
          failure.status === 503
          || failure.code === 'model_unavailable'
          || failure.code === 'provider_not_authorized'
          || failure.next === 'settings'
        );
      setErrorNeedsSettings(needsSettings);
      setError(formatLearnerError(failure, '建档还没有完成，可以稍后再试。'));
    } finally {
      if (mountedRef.current && commitSeq.current === seq) {
        if (commitAbort.current === controller) commitAbort.current = null;
        setJob(undefined);
        setCommitting(false);
      }
    }
  }

  function confirmDraft() {
    if (!draft) return;
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
    const quickPrefs = {
      subjects: draft.subjects,
      exams: draft.exams,
      restWeekdays: draft.restWeekdays,
      dailyMinutes: draft.dailyMinutes,
      campaign: draft.campaign,
    };
    void runSetupJob(
      { profileText: draft.profileSummary, quickPrefs, timeZone, mode: 'llm' },
      JSON.stringify(['llm', draft.profileSummary, quickPrefs]),
    );
  }

  function startOfflineManual(goalText: string) {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
    void runSetupJob(
      { profileText: goalText, timeZone, mode: 'offline_manual' },
      JSON.stringify(['offline_manual', goalText]),
    );
  }

  async function handleUndo() {
    if (!applied) return;
    await executeUndo(applied.undoToken);
  }

  function onComposerKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key !== 'Enter' || e.shiftKey) return;
    if (isImeComposing(e)) return;
    e.preventDefault();
    void sendMessage();
  }

  return (
    <section className="ob-page" aria-label="教研团对话建档">
      <header className="ob-header">
        <div className="ob-hero">
          <div className="ob-hero-eyebrow">
            <span className="ob-avatar-badge" aria-hidden="true"><Mark /></span>
            <Chip tone="sage">{isReturning ? '私人教研团 · 更新学习背景' : '私人教研团 · 对话建档'}</Chip>
          </div>
          <h1>{isReturning ? '聊聊想调整哪一部分' : '初次见面，聊聊你想怎么学'}</h1>
          <p className="ob-subtitle">
            {isReturning
              ? '不用重新填表，直接说出想加的学科、考期变化或节奏调整，确认前不会动已有记录。'
              : '不用填表，像平时聊天一样说说学科、目标或考试节点，教研团会整理好起步方案给你确认。'}
          </p>
        </div>
        <div className="ob-header-actions">
          {hasConversation && !committing && (
            <Button variant="text" size="sm" onClick={resetConversation}>重新聊</Button>
          )}
          <Button variant="text" href="/today" onNavigate={onNavigate}>先去今天</Button>
        </div>
      </header>

      {isReturning && (status?.disciplineCount || existingGoal) && (
        <div className="ob-context-strip" role="note">
          {status?.disciplineCount ? (
            <span>当前档案：{status.disciplineCount} 门学科 · {status.conceptCount} 个概念</span>
          ) : null}
          {existingGoal && <span className="ob-context-goal">当前目标：{existingGoal}</span>}
          {!!status?.subjects?.length && <SubjectReview subjects={status.subjects} reload={onApplied} />}
        </div>
      )}

      {modelReady === false && !applied && (
        <OfflineStarterCard
          committing={committing}
          onOpenSettings={onOpenSettings}
          onNavigate={onNavigate}
          onSubmitOffline={startOfflineManual}
        />
      )}

      <div className="ob-thread" role="log" aria-live="polite" aria-label="建档对话记录">
        <div className="ob-turn-faculty">
          <span className="ob-speaker"><Mark className="ob-speaker-mark" /> 私人教研团</span>
          <div className="ob-bubble ob-bubble--assistant">
            <MathText text={greetingText} />
          </div>
          {!hasConversation && modelReady !== false && !applied && (
            <div className="ob-chips" aria-label="开场示例">
              {starterChips.map(chip => (
                <button
                  key={chip}
                  type="button"
                  className="m3-chip m3-chip--interactive"
                  disabled={interviewing || committing}
                  onClick={() => void sendMessage(chip)}
                >
                  {chip}
                </button>
              ))}
            </div>
          )}
        </div>

        {turns.map((turn, idx) => {
          const isLatest = idx === turns.length - 1;
          if (turn.role === 'user') {
            return <div key={turn.id} className="ob-bubble ob-bubble--user">{turn.content}</div>;
          }
          return (
            <div key={turn.id} className="ob-turn-faculty">
              <span className="ob-speaker"><Mark className="ob-speaker-mark" /> 私人教研团</span>
              <div className="ob-bubble ob-bubble--assistant">
                <MathText text={turn.content} />
              </div>
              {isLatest && latestSuggestions.length > 0 && !interviewing && !committing && !applied && (
                <div className="ob-chips" aria-label="快捷回复">
                  {latestSuggestions.map(chip => (
                    <button
                      key={chip}
                      type="button"
                      className="m3-chip m3-chip--interactive"
                      onClick={() => void sendMessage(chip)}
                    >
                      {chip}
                    </button>
                  ))}
                </div>
              )}
            </div>
          );
        })}

        {interviewing && (
          <div className="ob-turn-faculty">
            <span className="ob-speaker"><Mark className="ob-speaker-mark" /> 私人教研团</span>
            <div className="ob-bubble ob-bubble--assistant ob-bubble--pending">
              <LoadingIndicator inline label={stageLabel} />
              {streamingReply && (
                <div className="ob-stream-preview">
                  <MathText text={streamingReply} streaming />
                </div>
              )}
            </div>
          </div>
        )}

        {draft && !applied && (
          <DraftPreviewCard
            draft={draft}
            currentDate={currentDate}
            committing={committing}
            disabled={interviewing || committing}
            onConfirm={confirmDraft}
          />
        )}

        {job?.status === 'running' && (
          <DurableJobProgressBar
            job={job}
            label="正在搭建学习空间"
            onCancel={() => {
              void cancelDurableJob(job.id).catch(failure => {
                setError(formatLearnerError(failure, '未能取消，请再试一次。'));
              });
            }}
          />
        )}

        {applied && (
          <SetupSuccessCard
            result={applied}
            undoSecondsLeft={undoSecondsLeft}
            undoing={undoing}
            onUndo={() => void handleUndo()}
            onNavigate={onNavigate}
          />
        )}

        {notice && (
          <Banner tone="sage" onDismiss={() => setNotice('')}>{notice}</Banner>
        )}

        {error && (
          <Banner
            tone={errorNeedsSettings ? 'amber' : 'danger'}
            onDismiss={() => {
              setError('');
              setErrorNeedsSettings(false);
            }}
            action={errorNeedsSettings && onOpenSettings ? (
              <Button variant="tonal" size="sm" onClick={onOpenSettings}>去设置连接模型</Button>
            ) : undefined}
          >
            {error}
          </Banner>
        )}
        <div ref={threadEndRef} />
      </div>

      {!applied && (
        <div className="ob-composer">
          <textarea
            ref={textareaRef}
            rows={2}
            maxLength={4000}
            value={inputText}
            disabled={interviewing || committing || modelReady === false}
            aria-label="和教研团聊聊你的学习情况"
            placeholder={
              modelReady === false
                ? '先连接 AI 模型后即可开始对话建档'
                : draft
                  ? '直接说哪里想调整，例如「去掉化学」「改成每周六休息」「每天 45 分钟」'
                  : '说说你最近想学什么、有没有考试或每天大概能抽出多少时间…'
            }
            onChange={e => setInputText(e.target.value)}
            onKeyDown={onComposerKeyDown}
          />
          <div className="ob-composer-bar">
            <span className="ob-composer-hint">
              {draft ? '继续发消息可原地微调方案，确认前不会写入' : 'Enter 发送 · Shift+Enter 换行'}
            </span>
            <div className="ob-composer-actions">
              {interviewing ? (
                <Button variant="text" size="sm" onClick={stopInterview}>停止生成</Button>
              ) : (
                <Button
                  variant="filled"
                  size="sm"
                  icon={<Icon name="send" />}
                  disabled={!canSend}
                  onClick={() => void sendMessage()}
                >
                  发送
                </Button>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
