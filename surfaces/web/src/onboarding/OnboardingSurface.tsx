import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ApiError,
  applyOnboarding,
  cancelDurableJob,
  listDurableJobs,
  onboardingStatus,
  proposeOnboarding,
  proposeOnboardingStream,
  requestId,
  subscribeDurableJobEvents,
  type DurableJobRecord,
  type OnboardingApplyResponse,
  type OnboardingProposal,
  type OnboardingProposeInput,
  type OnboardingStatus,
  type OnboardingStreamEvent,
  type OnboardingStreamResult,
  type OnboardingStreamStageId,
} from '../api';
import MathText from '../math-text';
import { SETTINGS_SAVED_EVENT } from '../settings';
import { handleSpaNavigation } from '../today-v2/shared';
import { Banner, Button, Chip, Disclosure, FloatingToolbar, SurfaceCard } from '../ui';
import { GeneratingWorkbench } from './GeneratingWorkbench';
import {
  initialWorkbenchState,
  markStageError,
  reduceStreamEvent,
  type OnboardingWorkbenchState,
} from './stream-types';
import {
  countSelectedEdges,
  fromDraftProposal,
  minutesToTime,
  timeToMinutes,
  toDraftProposal,
  toQuickPrefs,
  type DraftCompletedExam,
  type DraftProposal,
  type DraftUpcomingExam,
  type QuickPrefDraft,
} from './types';
import './onboarding.css';

export type OnboardingSurfaceProps = {
  onNavigate?: (href: string) => void;
  onOpenSettings?: (() => void) | undefined;
  onApplied?: (() => void) | undefined;
  onSkip?: (() => void) | undefined;
};

type Step = 'intro' | 'generating' | 'review' | 'done';

const INTRO_STORAGE_KEY = 'mangekyo:ob-intro:v1';
const DRAFT_STORAGE_KEY = 'mangekyo:ob-draft:v1';
const HANDLED_JOBS_KEY = 'mangekyo:ob-handled-jobs:v1';

function readHandledJobs(): string[] {
  try {
    const raw = localStorage.getItem(HANDLED_JOBS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function isJobHandled(jobId: string): boolean {
  return readHandledJobs().includes(jobId);
}

function markJobHandled(jobId: string): void {
  try {
    const prev = readHandledJobs().filter(id => id !== jobId);
    localStorage.setItem(HANDLED_JOBS_KEY, JSON.stringify([...prev.slice(-19), jobId]));
  } catch {}
}

const EXAMPLES = [
  {
    chip: '高二 · 物化技',
    text: '我是高二高中生，选科物理、化学、技术，晚自习后每天有 45 分钟，喜欢先懂原理再刷变式题',
  },
  {
    chip: '大三考研 408',
    text: '我是计算机大三学生，准备年底考研 408（数据结构、计组、操作系统、计网），每晚可学 60 分钟，偏好真题例题与错因剖析',
  },
  {
    chip: '自学 Rust + 系统设计',
    text: '我是后端工程师，工作之余自学 Rust 所有权/异步运行时与分布式系统设计，每天通勤+晚间 30 分钟，偏好简洁直接少废话',
  },
];

const DAILY_MINUTES_OPTIONS = [15, 30, 45, 60] as const;

const CAMPAIGN_OPTIONS: readonly { value: 'steady' | 'sprint' | 'recovery'; label: string }[] = [
  { value: 'steady', label: '稳步' },
  { value: 'sprint', label: '冲刺' },
  { value: 'recovery', label: '轻量恢复' },
];

const TEACHING_STYLE_OPTIONS = [
  '先懂直觉再看公式',
  '例题变式驱动',
  '启发式追问',
  '简洁直接',
] as const;

const DIFFICULTY_LABELS = { foundation: '基础', core: '核心', stretch: '进阶' } as const;
const DIFFICULTY_TONE = { foundation: 'sage', core: 'neutral', stretch: 'danger' } as const;
const MEMO_LIMIT = 780;

function localId() {
  return `local-${requestId()}`;
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

function readStoredIntro(): { profileText: string; quickPrefs: QuickPrefDraft } {
  try {
    const raw = sessionStorage.getItem(INTRO_STORAGE_KEY);
    if (!raw) return { profileText: '', quickPrefs: {} };
    const parsed = JSON.parse(raw) as { profileText?: unknown; quickPrefs?: QuickPrefDraft };
    return {
      profileText: typeof parsed.profileText === 'string' ? parsed.profileText : '',
      quickPrefs: parsed.quickPrefs && typeof parsed.quickPrefs === 'object' ? parsed.quickPrefs : {},
    };
  } catch {
    return { profileText: '', quickPrefs: {} };
  }
}

function readStoredDraft(): DraftProposal | null {
  try {
    const raw = sessionStorage.getItem(DRAFT_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as DraftProposal) : null;
  } catch {
    return null;
  }
}

export function OnboardingSurface({ onNavigate, onOpenSettings, onApplied, onSkip }: OnboardingSurfaceProps) {
  const savedIntro = useMemo(readStoredIntro, []);
  const [step, setStep] = useState<Step>('intro');
  const [status, setStatus] = useState<OnboardingStatus | null>(null);
  const [modelJustReady, setModelJustReady] = useState(false);
  const [profileText, setProfileText] = useState(savedIntro.profileText);
  const [quickPrefs, setQuickPrefs] = useState<QuickPrefDraft>(savedIntro.quickPrefs);
  const [savedDraft] = useState<DraftProposal | null>(() => readStoredDraft());
  const [generateError, setGenerateError] = useState<ApiError | TypeError | null>(null);
  const [workbench, setWorkbench] = useState<OnboardingWorkbenchState>(initialWorkbenchState);
  const [runStartedAt, setRunStartedAt] = useState<number | null>(null);
  const [streamRunning, setStreamRunning] = useState(false);
  const [draft, setDraft] = useState<DraftProposal | null>(null);
  const [applyBusy, setApplyBusy] = useState(false);
  const [applyError, setApplyError] = useState('');
  const [applyResult, setApplyResult] = useState<OnboardingApplyResponse | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const activeJobIdRef = useRef<string | null>(null);
  const lastInputRef = useRef<OnboardingProposeInput | null>(null);
  const generationRef = useRef(0);
  const applyRequestIdRef = useRef<string | null>(null);
  const prevHasModelRef = useRef<boolean | null>(null);

  const attachRunningJob = useCallback((job: DurableJobRecord<OnboardingStreamResult>) => {
    activeJobIdRef.current = job.id;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    setGenerateError(null);
    setWorkbench(initialWorkbenchState());
    const createdMs = Date.parse(job.createdAt);
    setRunStartedAt(Number.isFinite(createdMs) ? createdMs : Date.now());
    setStep('generating');
    setStreamRunning(true);

    const forwarded = new Set(['meta', 'stage', 'finding', 'done', 'error']);
    subscribeDurableJobEvents<OnboardingStreamResult>(
      job.id,
      ev => {
        if (!forwarded.has(ev.event)) return;
        if (controller.signal.aborted || generationRef.current !== generation) return;
        setWorkbench(current => reduceStreamEvent(current, { event: ev.event, data: ev.data } as OnboardingStreamEvent));
      },
      controller.signal,
      0,
    )
      .then(result => {
        if (controller.signal.aborted || generationRef.current !== generation) return;
        setStreamRunning(false);
        if (result?.proposal) {
          applyRequestIdRef.current = null;
          setDraft(toDraftProposal(result.proposal, localId));
          setStep('review');
        }
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted || isAbort(failure) || generationRef.current !== generation) return;
        setStreamRunning(false);
        const stageId =
          failure instanceof ApiError
            ? (failure as ApiError & { stage?: OnboardingStreamStageId }).stage
            : undefined;
        setWorkbench(current => markStageError(current, stageId));
        setGenerateError(
          failure instanceof ApiError || failure instanceof TypeError
            ? failure
            : new ApiError(0, '推演暂时失败，请重试。'),
        );
      });
  }, []);

  // 自动监听模型保存事件，彻底打破「配完模型回到引导页仍显示未配置」死循环
  useEffect(() => {
    let controller = new AbortController();
    const load = () => {
      controller.abort();
      controller = new AbortController();
      onboardingStatus()
        .then(value => {
          if (controller.signal.aborted) return;
          if (prevHasModelRef.current === false && value.hasModel) setModelJustReady(true);
          prevHasModelRef.current = value.hasModel;
          setStatus(value);
        })
        .catch(() => {});
    };
    load();
    window.addEventListener(SETTINGS_SAVED_EVENT, load);
    return () => {
      controller.abort();
      window.removeEventListener(SETTINGS_SAVED_EVENT, load);
    };
  }, []);

  // 挂载时自动恢复后台正在运行或已完成但尚未应用的冷启动任务（切后台、刷新、重启容器均无缝接续）
  useEffect(() => {
    const controller = new AbortController();
    listDurableJobs<OnboardingStreamResult>('onboarding', undefined, 1, controller.signal)
      .then(jobs => {
        if (controller.signal.aborted || generationRef.current > 0) return;
        const latest = jobs[0];
        if (!latest) return;
        if (latest.status === 'running') {
          attachRunningJob(latest);
        } else if (latest.status === 'done' && latest.result?.proposal && !isJobHandled(latest.id)) {
          activeJobIdRef.current = latest.id;
          applyRequestIdRef.current = null;
          setDraft(toDraftProposal(latest.result.proposal, localId));
          setStep('review');
        }
      })
      .catch(() => {});
    return () => {
      controller.abort();
    };
  }, [attachRunningJob]);

  // 离开页面仅断开本地 SSE，不取消服务端正在进行的持久任务
  useEffect(() => () => {
    abortRef.current?.abort();
  }, []);

  useEffect(() => {
    try {
      sessionStorage.setItem(INTRO_STORAGE_KEY, JSON.stringify({ profileText, quickPrefs }));
    } catch {}
  }, [profileText, quickPrefs]);

  useEffect(() => {
    if (!draft) return;
    try {
      sessionStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draft));
    } catch {}
  }, [draft]);

  const timeZone = useMemo(
    () => status?.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    [status?.timeZone],
  );

  const beginPropose = useCallback(
    (mode: 'llm' | 'offline_manual') => {
      const input: OnboardingProposeInput = {
        profileText: profileText.trim(),
        timeZone,
        ...(toQuickPrefs(quickPrefs) ? { quickPrefs: toQuickPrefs(quickPrefs) } : {}),
        mode,
      };
      if (activeJobIdRef.current) {
        markJobHandled(activeJobIdRef.current);
        activeJobIdRef.current = null;
      }
      lastInputRef.current = input;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const generation = generationRef.current + 1;
      generationRef.current = generation;
      setGenerateError(null);
      setWorkbench(initialWorkbenchState());
      setRunStartedAt(Date.now());
      setStep('generating');

      const settle = (proposal: OnboardingProposal) => {
        if (controller.signal.aborted || generationRef.current !== generation) return;
        setStreamRunning(false);
        applyRequestIdRef.current = null;
        setDraft(toDraftProposal(proposal, localId));
        setStep('review');
      };
      const fail = (failure: unknown, stageId?: OnboardingStreamStageId) => {
        if (controller.signal.aborted || isAbort(failure) || generationRef.current !== generation) return;
        setStreamRunning(false);
        setWorkbench(current => markStageError(current, stageId));
        setGenerateError(
          failure instanceof ApiError || failure instanceof TypeError
            ? failure
            : new ApiError(0, '推演暂时失败，请重试。'),
        );
      };
      // 忽略高频 thinking delta 避免每秒 40+ 次无用整树重渲
      const onEvent = (event: OnboardingStreamEvent) => {
        if (event.event === 'thinking') return;
        if (controller.signal.aborted || generationRef.current !== generation) return;
        setWorkbench(current => reduceStreamEvent(current, event));
      };

      setStreamRunning(true);
      if (mode === 'offline_manual') {
        proposeOnboarding(input, controller.signal)
          .then(response => settle(response.proposal))
          .catch((failure: unknown) => fail(failure));
        return;
      }

      proposeOnboardingStream(input, onEvent, controller.signal, {
        onJob: job => {
          if (generationRef.current === generation) activeJobIdRef.current = job.id;
        },
      })
        .then(result => settle(result.proposal))
        .catch((failure: unknown) => {
          const stageId =
            failure instanceof ApiError
              ? (failure as ApiError & { stage?: OnboardingStreamStageId }).stage
              : undefined;
          fail(failure, stageId);
        });
    },
    [profileText, quickPrefs, timeZone],
  );

  function cancelGenerating() {
    generationRef.current += 1;
    const jobId = activeJobIdRef.current;
    activeJobIdRef.current = null;
    if (jobId) {
      markJobHandled(jobId);
      void cancelDurableJob(jobId).catch(() => {});
    }
    abortRef.current?.abort();
    setStreamRunning(false);
    setGenerateError(null);
    setStep('intro');
  }

  const updateDraft = useCallback((mutator: (current: DraftProposal) => DraftProposal) => {
    applyRequestIdRef.current = null;
    setDraft(current => (current ? mutator(current) : current));
  }, []);

  async function confirmApply() {
    if (!draft || applyBusy) return;
    setApplyBusy(true);
    setApplyError('');
    // 同一份草稿重试沿用同一个 requestId，保证幂等不重复写入
    const reqId = applyRequestIdRef.current ?? requestId();
    applyRequestIdRef.current = reqId;
    try {
      const result = await applyOnboarding({
        requestId: reqId,
        proposal: fromDraftProposal(draft),
      });
      try {
        sessionStorage.removeItem(INTRO_STORAGE_KEY);
        sessionStorage.removeItem(DRAFT_STORAGE_KEY);
      } catch {}
      if (activeJobIdRef.current) {
        markJobHandled(activeJobIdRef.current);
        activeJobIdRef.current = null;
      }
      setApplyResult(result);
      setStep('done');
      onApplied?.();
    } catch (failure) {
      setApplyError(
        failure instanceof ApiError
          ? failure.message || '保存方案时出了点小状况，你的修改都还在，点一下重试即可。'
          : '保存方案时网络中断，你的修改都还在，点一下重试即可。',
      );
    } finally {
      setApplyBusy(false);
    }
  }

  if (step === 'intro') {
    return (
      <section key="intro" className="ob page-stage" aria-label="快速设置">
        <IntroStep
          status={status}
          modelJustReady={modelJustReady}
          hasSavedDraft={Boolean(savedDraft)}
          onRestoreDraft={() => { if (savedDraft) { setDraft(savedDraft); setStep('review'); } }}
          profileText={profileText}
          setProfileText={setProfileText}
          quickPrefs={quickPrefs}
          setQuickPrefs={setQuickPrefs}
          onSubmit={() => beginPropose('llm')}
          onOffline={() => beginPropose('offline_manual')}
          onSkip={() => (onSkip ? onSkip() : onNavigate?.('/today'))}
          onOpenSettings={onOpenSettings}
          onNavigate={onNavigate}
        />
      </section>
    );
  }

  if (step === 'generating') {
    return (
      <section key="generating" className="ob ob--wide page-stage" aria-label="准备学习方案">
        <GeneratingWorkbench
          state={workbench}
          running={streamRunning}
          runStartedAt={runStartedAt}
          error={
            generateError
              ? {
                  message:
                    generateError instanceof TypeError
                      ? '网络好像断了一下，方案还没整理完。'
                      : generateError.message || '这次没能整理完成，可以重试。',
                  ...(generateError instanceof ApiError && generateError.code ? { code: generateError.code } : {}),
                  ...(generateError instanceof ApiError && generateError.next ? { next: generateError.next } : {}),
                  ...(generateError instanceof ApiError &&
                  (generateError as ApiError & { stage?: OnboardingStreamStageId }).stage
                    ? { stage: (generateError as ApiError & { stage?: OnboardingStreamStageId }).stage }
                    : {}),
                }
              : null
          }
          onCancel={cancelGenerating}
          onOpenSettings={onOpenSettings}
          onOffline={() => beginPropose('offline_manual')}
          onRetry={() =>
            beginPropose(lastInputRef.current?.mode === 'offline_manual' ? 'offline_manual' : 'llm')
          }
        />
      </section>
    );
  }

  if (step === 'review' && draft) {
    return (
      <section key="review" className="ob ob--review page-stage" aria-label="确认方案">
        <ReviewStep
          draft={draft}
          updateDraft={updateDraft}
          onBack={() => {
            if (activeJobIdRef.current) {
              markJobHandled(activeJobIdRef.current);
              activeJobIdRef.current = null;
            }
            setStep('intro');
          }}
          onApply={confirmApply}
          applyBusy={applyBusy}
          applyError={applyError}
        />
      </section>
    );
  }

  if (step === 'done' && applyResult) {
    return (
      <section key="done" className="ob page-stage" aria-label="配置完成">
        <DoneStep result={applyResult} onNavigate={onNavigate} />
      </section>
    );
  }

  return null;
}

function PrefChipGroup<T extends string | number>({
  label,
  options,
  selected,
  onToggle,
}: {
  label: string;
  options: readonly { value: T; label: string }[];
  selected: T | undefined;
  onToggle: (value: T) => void;
}) {
  return (
    <div className="ob-pref-group" role="group" aria-label={label}>
      <span className="ob-pref-label">{label}</span>
      <div className="ob-pref-chips">
        {options.map(option => (
          <Chip
            key={String(option.value)}
            selected={selected === option.value}
            tone={selected === option.value ? 'sage' : 'neutral'}
            onClick={() => onToggle(option.value)}
          >
            {option.label}
          </Chip>
        ))}
      </div>
    </div>
  );
}

function IntroStep({
  status,
  modelJustReady,
  hasSavedDraft,
  onRestoreDraft,
  profileText,
  setProfileText,
  quickPrefs,
  setQuickPrefs,
  onSubmit,
  onOffline,
  onSkip,
  onOpenSettings,
  onNavigate,
}: {
  status: OnboardingStatus | null;
  modelJustReady: boolean;
  hasSavedDraft: boolean;
  onRestoreDraft: () => void;
  profileText: string;
  setProfileText: (value: string) => void;
  quickPrefs: QuickPrefDraft;
  setQuickPrefs: (updater: (current: QuickPrefDraft) => QuickPrefDraft) => void;
  onSubmit: () => void;
  onOffline: () => void;
  onSkip: () => void;
  onOpenSettings?: (() => void) | undefined;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  const [undoText, setUndoText] = useState<string | null>(null);
  const textLength = profileText.trim().length;
  const prefCount = Number(Boolean(quickPrefs.dailyMinutes)) + Number(Boolean(quickPrefs.campaign)) + Number(Boolean(quickPrefs.teachingStyle));
  const canSubmit = textLength >= 8 || (textLength >= 2 && prefCount >= 2);
  const noModel = Boolean(status) && !status!.hasModel;

  const openSettings = () => {
    if (onOpenSettings) onOpenSettings();
    else if (onNavigate) onNavigate('/me?section=models');
    else window.location.assign('/me?section=models');
  };
  const goIntake = () => {
    if (onNavigate) onNavigate('/intake');
    else window.location.assign('/intake');
  };

  return (
    <div className="ob-intro">
      <header className="ob-hero">
        <p className="ob-kicker">60 秒快速起步</p>
        <h1>告诉 Mangekyō 你在学什么</h1>
        <p className="ob-hero-sub">
          一小段自然语言就够。教研团会帮你整理考试日程、知识脉络与第一批摸底题，确认后再写入你的学习空间。
        </p>
      </header>

      {noModel && (
        <Banner
          tone="amber"
          action={<Button variant="filled" size="sm" onClick={openSettings}>立即连接模型</Button>}
        >
          第 1 步：先连接你的 AI 模型（约 20 秒，支持 DeepSeek / OpenAI / Claude / 本地 Ollama），即可开启自动整理。
        </Banner>
      )}

      {modelJustReady && (
        <Banner tone="sage">模型已连接就绪，写下你的学习情况即可生成专属方案。</Banner>
      )}

      {hasSavedDraft && (
        <Banner
          tone="info"
          action={<Button variant="tonal" size="sm" onClick={onRestoreDraft}>继续确认</Button>}
        >
          发现你刚才还有一份未确认的学习方案草稿。
        </Banner>
      )}

      <div className="ob-examples" role="group" aria-label="示例">
        {EXAMPLES.map(example => (
          <Chip
            key={example.chip}
            selected={profileText === example.text}
            tone={profileText === example.text ? 'sage' : 'neutral'}
            onClick={() => {
              if (profileText.trim() && profileText !== example.text) setUndoText(profileText);
              setProfileText(example.text);
            }}
          >
            {example.chip}
          </Chip>
        ))}
        {undoText !== null && (
          <Button variant="text" size="sm" onClick={() => { setProfileText(undoText); setUndoText(null); }}>
            撤销填入
          </Button>
        )}
      </div>

      <SurfaceCard className="ob-input-card">
        <label className="ob-input-label" htmlFor="ob-profile">
          你是谁、在准备什么、每天能学多久、喜欢怎么被讲明白
        </label>
        <textarea
          id="ob-profile"
          className="ob-textarea"
          rows={4}
          value={profileText}
          placeholder="例如：我是高二学生，选科物理、化学、技术，晚自习后每天有 45 分钟，喜欢先懂原理再刷变式题"
          onChange={event => { setProfileText(event.target.value); setUndoText(null); }}
          onKeyDown={event => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && canSubmit && !noModel) {
              event.preventDefault();
              onSubmit();
            }
          }}
        />
        <div className="ob-input-meta">
          <span className="ob-shortcut-hint">{textLength > 0 ? `${textLength} 字` : '写清学段、科目和每天时间效果更好'}</span>
          {textLength > 0 && !canSubmit && <span>再补充几个字（≥8 字）或点选下方偏好</span>}
        </div>
      </SurfaceCard>

      <Disclosure
        variant="card"
        defaultOpen={!noModel}
        summary={`学习节奏与讲解偏好${prefCount > 0 ? `（已选 ${prefCount} 项）` : '（可选）'}`}
      >
        <div className="ob-prefs">
          <PrefChipGroup
            label="每日可用时间"
            options={DAILY_MINUTES_OPTIONS.map(m => ({ value: m, label: m === 60 ? '60+ 分钟' : `${m} 分钟` }))}
            selected={quickPrefs.dailyMinutes}
            onToggle={minutes => setQuickPrefs(c => ({ ...c, dailyMinutes: c.dailyMinutes === minutes ? undefined : minutes }))}
          />
          <PrefChipGroup
            label="当前节奏"
            options={CAMPAIGN_OPTIONS}
            selected={quickPrefs.campaign}
            onToggle={campaign => setQuickPrefs(c => ({ ...c, campaign: c.campaign === campaign ? undefined : campaign }))}
          />
          <PrefChipGroup
            label="讲解偏好"
            options={TEACHING_STYLE_OPTIONS.map(s => ({ value: s, label: s }))}
            selected={quickPrefs.teachingStyle}
            onToggle={style => setQuickPrefs(c => ({ ...c, teachingStyle: c.teachingStyle === style ? undefined : style }))}
          />
        </div>
      </Disclosure>

      {status?.completed && (
        <p className="ob-model-hint" role="status">
          你已做过初始配置，本次运行会在现有学习记录上平滑补充。
        </p>
      )}

      <div className="ob-actions">
        {noModel ? (
          <>
            <Button variant="filled" onClick={openSettings}>先连接学习模型</Button>
            <Button variant="tonal" onClick={goIntake}>直接去交入材料</Button>
            <Button variant="text" onClick={onSkip}>先自己逛逛</Button>
          </>
        ) : (
          <>
            <Button variant="filled" disabled={!canSubmit} onClick={onSubmit}>
              AI 为我整理专属方案
            </Button>
            <Button variant="tonal" onClick={onOffline}>离线手动配置</Button>
            <Button variant="text" onClick={onSkip}>先自己逛逛</Button>
          </>
        )}
      </div>
    </div>
  );
}

function ReviewStep({
  draft,
  updateDraft,
  onBack,
  onApply,
  applyBusy,
  applyError,
}: {
  draft: DraftProposal;
  updateDraft: (mutator: (current: DraftProposal) => DraftProposal) => void;
  onBack: () => void;
  onApply: () => void;
  applyBusy: boolean;
  applyError: string;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [newExam, setNewExam] = useState({ subject: '', examName: '' });
  const [newNote, setNewNote] = useState('');
  const [memoOpen, setMemoOpen] = useState(false);
  const [newUpcoming, setNewUpcoming] = useState({ title: '', date: '' });

  type DraftConcept = DraftProposal['knowledgeGraph']['concepts'][number];

  // 完整保留所有学科分组（即使全部取消也不会从 DOM 蒸发）
  const subjectGroups = useMemo(() => {
    const map = new Map<string, { concepts: DraftConcept[]; selectedCount: number }>();
    for (const concept of draft.knowledgeGraph.concepts) {
      let group = map.get(concept.subject);
      if (!group) {
        group = { concepts: [], selectedCount: 0 };
        map.set(concept.subject, group);
      }
      group.concepts.push(concept);
      if (concept.selected) group.selectedCount += 1;
    }
    return [...map.entries()];
  }, [draft.knowledgeGraph.concepts]);

  const conceptTitleByKey = useMemo(
    () => new Map(draft.knowledgeGraph.concepts.map(c => [c.key, c.title])),
    [draft.knowledgeGraph.concepts],
  );

  const upcomingSorted = useMemo(
    () => [...draft.examStatus.upcomingExams].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)),
    [draft.examStatus.upcomingExams],
  );

  const selectedConceptCount = useMemo(
    () => draft.knowledgeGraph.concepts.filter(c => c.selected).length,
    [draft.knowledgeGraph.concepts],
  );
  const selectedQuestionCount = useMemo(
    () => draft.starterQuestions.filter(q => q.selected).length,
    [draft.starterQuestions],
  );
  const selectedEdgeCount = useMemo(() => countSelectedEdges(draft), [draft]);

  const patchSummary = (patch: Partial<DraftProposal['learnerSummary']>) =>
    updateDraft(c => ({ ...c, learnerSummary: { ...c.learnerSummary, ...patch } }));
  const patchExamStatus = (mutate: (es: DraftProposal['examStatus']) => Partial<DraftProposal['examStatus']>) =>
    updateDraft(c => ({ ...c, examStatus: { ...c.examStatus, ...mutate(c.examStatus) } }));
  const patchStudyPlan = (mutate: (sp: DraftProposal['studyPlan']) => Partial<DraftProposal['studyPlan']>) =>
    updateDraft(c => ({ ...c, studyPlan: { ...c.studyPlan, ...mutate(c.studyPlan) } }));
  const patchWindow = (patch: Partial<DraftProposal['studyPlan']['dailyWindow']>) =>
    patchStudyPlan(sp => ({ dailyWindow: { ...sp.dailyWindow, ...patch } }));
  const patchConcepts = (mutate: (concept: DraftConcept) => DraftConcept) =>
    updateDraft(c => ({
      ...c,
      knowledgeGraph: { ...c.knowledgeGraph, concepts: c.knowledgeGraph.concepts.map(mutate) },
    }));

  const toggleQuestion = useCallback((key: string) => {
    updateDraft(current => ({
      ...current,
      starterQuestions: current.starterQuestions.map(q => (q.key === key ? { ...q, selected: !q.selected } : q)),
    }));
  }, [updateDraft]);

  function patchCompleted(localIdValue: string, patch: Partial<DraftCompletedExam>) {
    patchExamStatus(es => ({
      completedExams: es.completedExams.map(item => (item.localId === localIdValue ? { ...item, ...patch } : item)),
    }));
  }

  function patchUpcoming(localIdValue: string, patch: Partial<DraftUpcomingExam>) {
    patchExamStatus(es => ({
      upcomingExams: es.upcomingExams.map(item => (item.localId === localIdValue ? { ...item, ...patch } : item)),
    }));
  }

  function addCompletedExam() {
    if (!newExam.subject.trim() || !newExam.examName.trim()) return;
    const entry: DraftCompletedExam = {
      localId: localId(),
      subject: newExam.subject.trim(),
      examName: newExam.examName.trim(),
      status: 'upcoming',
      confidence: 'high',
      reason: '手动添加',
    };
    patchExamStatus(es => ({ completedExams: [...es.completedExams, entry] }));
    setNewExam({ subject: '', examName: '' });
  }

  function addUpcomingExam() {
    if (!newUpcoming.title.trim() || !newUpcoming.date) return;
    const entry: DraftUpcomingExam = {
      localId: localId(),
      id: localId(),
      title: newUpcoming.title.trim(),
      date: newUpcoming.date,
      dateCertainty: 'estimated',
      scope: [],
      weights: [],
      note: '手动添加',
    };
    patchExamStatus(es => ({ upcomingExams: [...es.upcomingExams, entry] }));
    setNewUpcoming({ title: '', date: '' });
  }

  function addPreferenceNote() {
    if (!newNote.trim()) return;
    patchStudyPlan(sp => ({ preferenceNotes: [...sp.preferenceNotes, newNote.trim()] }));
    setNewNote('');
  }

  const nextExam = upcomingSorted[0];

  return (
    <div className="ob-review">
      <header className="ob-review-head">
        <p className="ob-kicker">{draft.meta.source === 'llm' ? 'AI 整理草稿' : '离线基础草稿'} · {draft.meta.currentDate}</p>
        <h1>{draft.learnerSummary.headline || '你的初始学习方案'}</h1>
        <p className="ob-honesty">{draft.meta.honestyNote}</p>
      </header>

      <SurfaceCard as="section" className="ob-summary" aria-label="方案摘要">
        <h2>你的学习方案</h2>
        <dl className="ob-summary-list">
          <div><dt>学习目标</dt><dd>{draft.studyPlan.goalText || draft.learnerSummary.headline || '待补充'}</dd></div>
          <div>
            <dt>学科与考试</dt>
            <dd>
              {[...new Set(draft.disciplines.map(d => d.title))].join('、') || '待识别'}
              {upcomingSorted.length > 0 && ` · ${upcomingSorted.length} 场考试`}
              {nextExam && `（最近：${nextExam.title} · ${nextExam.date}）`}
            </dd>
          </div>
          <div><dt>知识点与摸底题</dt><dd>已选 {selectedConceptCount} 个知识点 · {selectedQuestionCount} 道摸底题</dd></div>
        </dl>
        {applyError && <Banner tone="danger">{applyError}</Banner>}
        <div className="ob-actions">
          <Button variant="filled" loading={applyBusy} onClick={onApply}>
            {applyBusy ? '正在写入空间…' : '确认并开始学习'}
          </Button>
          <Button variant="text" disabled={applyBusy} onClick={onBack}>返回重填</Button>
        </div>
      </SurfaceCard>

      <Disclosure
        variant="card"
        className="ob-details"
        open={detailsOpen}
        onOpenChange={setDetailsOpen}
        summary={`查看并调整细节（${subjectGroups.length} 学科 · ${upcomingSorted.length} 考试 · ${selectedConceptCount} 知识点 · ${selectedQuestionCount} 题）`}
      >
        <div className="ob-details-stack">
          <div className="ob-summary-fields">
            <label>
              <span>学段</span>
              <input value={draft.learnerSummary.stage} onChange={e => patchSummary({ stage: e.target.value })} />
            </label>
            <label>
              <span>学校 / 地区</span>
              <input value={draft.learnerSummary.regionOrSchool} onChange={e => patchSummary({ regionOrSchool: e.target.value })} />
            </label>
            <label>
              <span>当前学期</span>
              <input value={draft.learnerSummary.inferredPeriod} onChange={e => patchSummary({ inferredPeriod: e.target.value })} />
            </label>
          </div>

          <SurfaceCard as="section" tone="lowest" className="ob-card" aria-label="已考与待考科目">
            <h2>已考与待考科目</h2>
            <p className="ob-card-sub">点一下在「已考完 ↔ 待考」之间切换；不确定的会标注「请核对」。</p>
            <ul className="ob-exam-list">
              {draft.examStatus.completedExams.map(item => (
                <li key={item.localId} className="ob-exam-item">
                  <button
                    type="button"
                    className={`ob-exam-status ob-exam-status--${item.status}`}
                    title={item.reason || '点击切换状态'}
                    onClick={() => patchCompleted(item.localId, { status: item.status === 'completed' ? 'upcoming' : 'completed' })}
                  >
                    {item.status === 'completed' ? '已考完 ✓' : item.status === 'upcoming' ? '待考' : '免考'}
                  </button>
                  <span className="ob-exam-name">
                    <strong>{item.subject}</strong>
                    <span>{item.examName}</span>
                  </span>
                  {item.confidence === 'needs_confirm' && <Chip tone="amber">请核对</Chip>}
                  <button
                    type="button"
                    className="ob-icon-remove"
                    aria-label={`移除 ${item.subject} ${item.examName}`}
                    onClick={() => patchExamStatus(es => ({ completedExams: es.completedExams.filter(entry => entry.localId !== item.localId) }))}
                  >×</button>
                </li>
              ))}
            </ul>
            <div className="ob-add-row">
              <input
                placeholder="科目"
                value={newExam.subject}
                onChange={e => setNewExam(c => ({ ...c, subject: e.target.value }))}
                onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); addCompletedExam(); } }}
              />
              <input
                placeholder="考试名称"
                value={newExam.examName}
                onChange={e => setNewExam(c => ({ ...c, examName: e.target.value }))}
                onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); addCompletedExam(); } }}
              />
              <Button variant="tonal" size="sm" disabled={!newExam.subject.trim() || !newExam.examName.trim()} onClick={addCompletedExam}>
                + 添加
              </Button>
            </div>
          </SurfaceCard>

          <SurfaceCard as="section" tone="lowest" className="ob-card" aria-label="考试时间轴">
            <h2>考试日程</h2>
            <p className="ob-card-sub">按日期排序，可改名、改日期或切换「大致时间 ↔ 确切日期」。</p>
            <ol className="ob-timeline">
              {upcomingSorted.map(item => (
                <li key={item.localId} className="ob-timeline-item">
                  <span className="ob-timeline-dot" aria-hidden="true" />
                  <div className="ob-timeline-body">
                    <div className="ob-timeline-top">
                      <input
                        className="ob-timeline-title"
                        value={item.title}
                        onChange={e => patchUpcoming(item.localId, { title: e.target.value })}
                      />
                      <button
                        type="button"
                        className="ob-icon-remove"
                        aria-label={`删除 ${item.title}`}
                        onClick={() => patchExamStatus(es => ({ upcomingExams: es.upcomingExams.filter(entry => entry.localId !== item.localId) }))}
                      >×</button>
                    </div>
                    <div className="ob-timeline-meta">
                      <input type="date" value={item.date} onChange={e => patchUpcoming(item.localId, { date: e.target.value })} />
                      <Chip
                        tone={item.dateCertainty === 'exact' ? 'sage' : 'neutral'}
                        onClick={() => patchUpcoming(item.localId, { dateCertainty: item.dateCertainty === 'exact' ? 'estimated' : 'exact' })}
                      >
                        {item.dateCertainty === 'exact' ? '确切日期' : '大致时间'}
                      </Chip>
                    </div>
                    {item.scope.length > 0 && <p className="ob-timeline-scope">范围：{item.scope.join('、')}</p>}
                    <textarea
                      rows={2}
                      value={item.note}
                      placeholder="备注"
                      onChange={e => patchUpcoming(item.localId, { note: e.target.value })}
                    />
                  </div>
                </li>
              ))}
            </ol>
            <div className="ob-add-row">
              <input
                placeholder="考试名称"
                value={newUpcoming.title}
                onChange={e => setNewUpcoming(c => ({ ...c, title: e.target.value }))}
                onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); addUpcomingExam(); } }}
              />
              <input type="date" value={newUpcoming.date} onChange={e => setNewUpcoming(c => ({ ...c, date: e.target.value }))} />
              <Button variant="tonal" size="sm" disabled={!newUpcoming.title.trim() || !newUpcoming.date} onClick={addUpcomingExam}>
                + 添加日程
              </Button>
            </div>
          </SurfaceCard>

          <SurfaceCard as="section" tone="lowest" className="ob-card" aria-label="学习目标与偏好">
            <h2>学习目标与偏好</h2>
            <label className="ob-field">
              <span>学习目标</span>
              <textarea rows={3} value={draft.studyPlan.goalText} onChange={e => patchStudyPlan(() => ({ goalText: e.target.value }))} />
            </label>
            <div className="ob-inline-fields">
              <div className="ob-field" role="group" aria-label="节奏">
                <span>节奏</span>
                <div className="ob-pref-chips">
                  {CAMPAIGN_OPTIONS.map(option => (
                    <Chip
                      key={option.value}
                      selected={draft.studyPlan.campaign === option.value}
                      tone={draft.studyPlan.campaign === option.value ? 'sage' : 'neutral'}
                      onClick={() => patchStudyPlan(() => ({ campaign: option.value }))}
                    >
                      {option.label}
                    </Chip>
                  ))}
                </div>
              </div>
              <div className="ob-field">
                <span>每日学习时段</span>
                <div className="ob-window">
                  <input value={draft.studyPlan.dailyWindow.label} placeholder="如：晚自习后" onChange={e => patchWindow({ label: e.target.value })} />
                  <input type="time" value={minutesToTime(draft.studyPlan.dailyWindow.start)} onChange={e => { const s = timeToMinutes(e.target.value); if (s !== null) patchWindow({ start: s }); }} />
                  <span aria-hidden="true">—</span>
                  <input type="time" value={minutesToTime(draft.studyPlan.dailyWindow.end)} onChange={e => { const end = timeToMinutes(e.target.value); if (end !== null) patchWindow({ end }); }} />
                </div>
              </div>
            </div>

            <div className="ob-field">
              <span>偏好备注</span>
              <ul className="ob-notes">
                {draft.studyPlan.preferenceNotes.map((note, index) => (
                  <li key={`${index}-${note.slice(0, 12)}`}>
                    <span>{note}</span>
                    <button
                      type="button"
                      className="ob-icon-remove"
                      aria-label="移除这条偏好"
                      onClick={() => patchStudyPlan(sp => ({ preferenceNotes: sp.preferenceNotes.filter((_, i) => i !== index) }))}
                    >×</button>
                  </li>
                ))}
              </ul>
              <div className="ob-add-row">
                <input
                  placeholder="补充一条偏好，如：先讲例题再总结"
                  value={newNote}
                  onChange={e => setNewNote(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); addPreferenceNote(); } }}
                />
                <Button variant="tonal" size="sm" disabled={!newNote.trim()} onClick={addPreferenceNote}>+ 添加</Button>
              </div>
            </div>

            <div className="ob-field">
              <Button variant="text" size="sm" aria-expanded={memoOpen} onClick={() => setMemoOpen(v => !v)}>
                {memoOpen ? '收起同伴长期备注' : '查看或微调同伴长期备注'}
              </Button>
              {memoOpen && (
                <>
                  <textarea rows={5} value={draft.studyPlan.companionMemo} onChange={e => patchStudyPlan(() => ({ companionMemo: e.target.value.slice(0, MEMO_LIMIT) }))} />
                  <span className="ob-field-meta">{draft.studyPlan.companionMemo.length} / {MEMO_LIMIT}</span>
                </>
              )}
            </div>
          </SurfaceCard>

          <SurfaceCard as="section" tone="lowest" className="ob-card" aria-label="初始知识图谱预览">
            <h2>初始知识脉络</h2>
            <p className="ob-card-sub">已选 {selectedConceptCount} 个知识点 · {selectedEdgeCount} 条关联</p>
            {subjectGroups.map(([subject, { concepts, selectedCount }]) => {
              const allSelected = selectedCount === concepts.length && concepts.length > 0;
              return (
                <div key={subject} className="ob-graph-group">
                  <div className="ob-graph-head">
                    <strong>{subject}</strong>
                    <span className="ob-field-meta">已选 {selectedCount} / {concepts.length}</span>
                    <Button
                      variant="text"
                      size="sm"
                      onClick={() => patchConcepts(c => (c.subject === subject ? { ...c, selected: !allSelected } : c))}
                    >
                      {allSelected ? '全部取消' : '全选'}
                    </Button>
                  </div>
                  <div className="ob-concepts">
                    {concepts.map(concept => (
                      <button
                        key={concept.key}
                        type="button"
                        className="ob-concept"
                        aria-pressed={concept.selected}
                        title={`${concept.semesterTag ? concept.semesterTag + ' · ' : ''}${concept.summary}`}
                        onClick={() => patchConcepts(c => (c.key === concept.key ? { ...c, selected: !c.selected } : c))}
                      >
                        {concept.title}
                      </button>
                    ))}
                  </div>
                </div>
              );
            })}
          </SurfaceCard>

          <SurfaceCard as="section" tone="lowest" className="ob-card" aria-label="初始摸底题库预览">
            <h2>初始摸底题</h2>
            <p className="ob-card-sub">
              已选 {selectedQuestionCount} / {draft.starterQuestions.length} 道；点开可预览题干，答案不会提前剧透。
            </p>
            <ul className="ob-questions">
              {draft.starterQuestions.map(question => (
                <QuestionPreview
                  key={question.key}
                  question={question}
                  conceptTitleByKey={conceptTitleByKey}
                  onToggle={toggleQuestion}
                />
              ))}
            </ul>
          </SurfaceCard>
        </div>
      </Disclosure>

      {detailsOpen && (
        <FloatingToolbar ariaLabel="确认方案操作栏" className="ob-sticky-bar">
          <span className="ob-sticky-summary">
            已选 {selectedConceptCount} 知识点 · {selectedQuestionCount} 摸底题
          </span>
          <Button variant="text" size="sm" disabled={applyBusy} onClick={onBack}>返回重填</Button>
          <Button variant="filled" size="sm" loading={applyBusy} onClick={onApply}>
            确认并开始学习
          </Button>
        </FloatingToolbar>
      )}
    </div>
  );
}

const QuestionPreview = memo(function QuestionPreview({
  question,
  conceptTitleByKey,
  onToggle,
}: {
  question: DraftProposal['starterQuestions'][number];
  conceptTitleByKey: ReadonlyMap<string, string>;
  onToggle: (key: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <li className={`ob-question${question.selected ? '' : ' ob-question--off'}`}>
      <div className="ob-question-head">
        <label className="ob-question-toggle">
          <input type="checkbox" checked={question.selected} onChange={() => onToggle(question.key)} />
          <span className="ob-question-title">{question.title}</span>
        </label>
        <div className="ob-question-meta">
          <Chip>{question.subject}</Chip>
          <Chip tone={DIFFICULTY_TONE[question.difficulty]}>{DIFFICULTY_LABELS[question.difficulty]}</Chip>
          {question.parts && question.parts.length >= 2 && <Chip>{question.parts.length} 小问</Chip>}
          {question.conceptKeys
            .map(key => conceptTitleByKey.get(key))
            .filter(Boolean)
            .slice(0, 2)
            .map(title => <Chip key={title}>{title}</Chip>)}
          <Button variant="text" size="sm" aria-expanded={open} onClick={() => setOpen(v => !v)}>
            {open ? '收起题干' : '看题干'}
          </Button>
        </div>
      </div>
      {open && (
        <div className="ob-question-body">
          <div className="ob-question-block">
            <span className="ob-question-label">{question.parts && question.parts.length >= 2 ? '公共题干' : '题干'}</span>
            <MathText text={question.prompt} />
          </div>
          {question.parts && question.parts.length >= 2 && question.parts.map(part => (
            <div key={part.key} className="ob-question-block">
              <span className="ob-question-label">小问 {part.label}</span>
              <MathText text={part.prompt} />
            </div>
          ))}
        </div>
      )}
    </li>
  );
});

function DoneStep({
  result,
  onNavigate,
}: {
  result: OnboardingApplyResponse;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  const { applied, links } = result;
  const stats = [
    '1 项目标',
    `${applied.disciplineCount} 个学科`,
    `${applied.conceptCount} 个知识点`,
    `${applied.edgeCount} 条关联`,
    `${applied.questionCount} 道摸底题`,
  ];
  if (applied.ruleCount > 0) stats.splice(1, 0, `${applied.ruleCount} 场考试日程`);
  const targets = [
    { label: '去今天开始第一项', href: links.today || '/today', primary: true },
    { label: '查看知识图谱', href: links.graph || '/materials?tab=graph' },
    { label: '去摸底题库开练', href: links.bank || '/materials?tab=bank' },
    { label: '跟同伴聊聊', href: links.companion || '/companion' },
  ];
  return (
    <div className="ob-done">
      <p className="ob-kicker">配置完成</p>
      <h1>你的学习空间已经就绪</h1>
      <ul className="ob-done-stats">
        {stats.map(item => <li key={item}>{item}</li>)}
        <li>{applied.memoryUpdated ? '同伴长期记忆已更新' : '同伴长期记忆保持原样'}</li>
        {applied.skippedExistingConcepts > 0 && (
          <li>已自动保留 {applied.skippedExistingConcepts} 个原有知识点</li>
        )}
      </ul>
      <div className="ob-done-links">
        {targets.map(target => (
          <a
            key={target.href}
            className={target.primary ? 'm3-btn m3-btn--filled' : 'm3-btn m3-btn--tonal'}
            href={target.href}
            onClick={event => handleSpaNavigation(event, target.href, onNavigate)}
          >
            {target.label}
          </a>
        ))}
      </div>
    </div>
  );
}
