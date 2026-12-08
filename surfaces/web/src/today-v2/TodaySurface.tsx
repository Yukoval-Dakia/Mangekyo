import { useEffect, useRef, useState } from 'react';
import {
  api, ApiError, authorIqdbQuestions, describeAuthoringError,
  issueGraphQuickPaper, requestId, submissionId, type AuthoringUiError,
} from '../api';
import { bindDeletionWatermark, synchronizeDeletion } from '../deletion-watermark';
import { enqueue } from '../offline/offline-outbox';
import { navigateHref } from '../shared/safe-navigation';
import { citeToCompanionDrawer } from '../shell/AppShell';
import {
  Banner, Button, CalmEmptyCard, Chip, ConnectedGroup, Disclosure,
  DurableJobProgressBar, LoadingIndicator, SegmentedList, SurfaceCard, type ConnectedOption,
} from '../ui';
import { ExamTaperSection } from './ExamTaperToday';
import { formatExpiredWindowLabel, useMemorizeOverview, useTodayPlan } from './today-plan';
import {
  formatDayLabel, openLink, todayParams, type ActivityRef, type CompanionCitation, type Duration,
  type RuleAction, type ScheduledEntry, type StoredRule, type TodayCandidate,
  type TodayMode, type TodayPlanV2, type TodaySurfaceProps,
} from './today-types';
import { TodayCoPilotPanel } from './TodayCoPilotPanel';
import {
  classifyExamLossScopes, FocusRoomCard, FocusTaskCard, OfflinePackCard, PostExamRecoveryCard,
  ReadyMemorizeItem, ReadyTaskItem, ResumeCard, TodayArrangementPanel, TodayEmptyStart,
  TodayReentryCard, TomorrowWarmupCard, type ExtendedRulePayload, type OpenedOfflinePack,
  type PostExamAttributionItemView, type TomorrowWarmupView, type TriagePolicyEntryView,
} from './TodayTasks';
import './today-v2.css';

export type { CompanionCitation, TodaySurfaceProps };

type TodayPlanExtended = TodayPlanV2 & {
  campaign?: string;
  campaignArc?: { phase?: string; daysToExam?: number | null };
  examSchedule?: {
    next?: { date: string; title: string | null; daysToExam: number; scope: readonly string[] } | null;
    recent?: { date: string; title: string | null; daysSinceExam: number; scope: readonly string[] } | null;
  };
  tomorrowWarmup?: TomorrowWarmupView | null;
  examLossAttribution?: {
    plannedConcessions?: readonly PostExamAttributionItemView[];
    unexpectedGaps?: readonly PostExamAttributionItemView[];
  };
};

type FilterKey = 'all' | '3min' | '15min' | '30min+';
const FILTER_OPTIONS: readonly ConnectedOption<FilterKey>[] = [
  { value: 'all', label: '全部', href: '/today?' + todayParams('any') },
  { value: '3min', label: '3分单手', href: '/today?' + todayParams('one-hand', '3min') },
  { value: '15min', label: '15分', href: '/today?' + todayParams('any', '15min') },
  { value: '30min+', label: '30+', href: '/today?' + todayParams('any', '30min+') },
];

const activeFilterKey = (mode: TodayMode, duration?: Duration): FilterKey =>
  mode === 'one-hand' || duration === '3min' || duration === '5min'
    ? '3min'
    : duration === '15min'
      ? '15min'
      : duration === '30min+' || duration === '45min+'
        ? '30min+'
        : 'all';

export function TodaySurface({
  mode = 'any',
  duration,
  reentry,
  onNavigate,
  onFocusDraft,
  onOpenOnboarding,
  onCiteToCompanion,
  emptyLibrary,
}: TodaySurfaceProps) {
  const [busy, setBusy] = useState(false);
  const [resumingPause, setResumingPause] = useState(false);
  const [probeOptIn, setProbeOptIn] = useState(() => new URLSearchParams(location.search).get('probe') === '1');
  const [mutationError, setMutationError] = useState('');
  const [conflictActivity, setConflictActivity] = useState<TodayCandidate>();
  const [queuedNotice, setQueuedNotice] = useState('');
  const [issuingConceptId, setIssuingConceptId] = useState('');
  const [conceptIssueError, setConceptIssueError] = useState<{ conceptId: string; message: string } | null>(null);
  const [authoringToday, setAuthoringToday] = useState(false);
  const [authoringTodayError, setAuthoringTodayError] = useState<AuthoringUiError | null>(null);
  const [friction, setFriction] = useState<{ focusTopic: string | null } | null>(null);
  const [signOffDismissed, setSignOffDismissed] = useState(false);
  const [warmupDismissed, setWarmupDismissed] = useState(false);
  const [triageEntries, setTriageEntries] = useState<readonly TriagePolicyEntryView[]>([]);
  const [activePack, setActivePack] = useState<OpenedOfflinePack | null>(null);
  const [packSubmitting, setPackSubmitting] = useState(false);
  const [packResult, setPackResult] = useState<{ result: 'correct' | 'incorrect'; explanation: string } | null>(null);

  const busyLockRef = useRef(false);
  const issuingConceptLockRef = useRef(false);
  const quickPaperRequestIdsRef = useRef(new Map<string, string>());
  const authoringTodayLockRef = useRef(false);
  const frictionTimestampsRef = useRef<number[]>([]);
  const todayBodyFocus = useRef<HTMLDivElement>(null);
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

  const { plan: rawPlan, error, offline, cachedSavedAt, loading, activeRoom, reload } = useTodayPlan(
    mode,
    duration,
    timeZone,
    probeOptIn,
    friction !== null,
  );
  const plan = rawPlan as TodayPlanExtended | null;
  const memorizeActive = Boolean(plan && !plan.paused && !plan.resting && !offline && !plan.roamMode?.active);
  const memorizeOverview = useMemorizeOverview(memorizeActive);
  const inPostExam = Boolean(
    plan &&
      !plan.paused &&
      !offline &&
      (plan.postExamAutopsy?.state === 'window' || plan.campaign === 'recovery' || plan.campaignArc?.phase === 'reset'),
  );

  useEffect(() => {
    if (!inPostExam) return;
    const ac = new AbortController();
    void api<{ triagePolicy?: { entries?: readonly TriagePolicyEntryView[] } }>(
      `/strategic/alignment?timeZone=${encodeURIComponent(timeZone)}`,
      { signal: ac.signal, cache: 'no-store' },
    )
      .then(res => {
        if (!ac.signal.aborted && Array.isArray(res?.triagePolicy?.entries)) setTriageEntries(res.triagePolicy.entries);
      })
      .catch(() => {});
    return () => ac.abort();
  }, [inPostExam, timeZone]);

  async function applyRule(data: ExtendedRulePayload | null, existing?: StoredRule) {
    if (data && (data.kind === 'defer' || data.kind === 'replace')) recordLocalFriction();
    if (busy || busyLockRef.current) return;
    busyLockRef.current = true;
    setBusy(true);
    setMutationError('');
    setConflictActivity(undefined);
    setQueuedNotice('');
    const id = submissionId();
    const payload = existing ? { id: existing.id, expectedRev: existing.rev, data } : { expectedRev: null, data };
    try {
      if (!navigator.onLine) {
        await enqueue({ kind: 'today-rule', id, path: '/today/rules', payload });
        setQueuedNotice('已存入本机待发，连网后自动同步。');
        return;
      }
      await api('/today/rules', { method: 'POST', body: { ...payload, requestId: id, deletionWatermark: bindDeletionWatermark(id) } });
      reload();
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409 && failure.code === 'deletion_watermark_stale') {
        void synchronizeDeletion().catch(() => {});
        reload();
        setMutationError('删除状态已变化，已丢弃过期调整并刷新最新安排。');
      } else if (failure instanceof ApiError && failure.status === 409) {
        reload();
        const activityId = data?.activityId ?? plan?.rules.find(r => r.id === existing?.id)?.data.activityId;
        setConflictActivity(
          [...(plan?.protectedItems ?? []), ...(plan?.alternatives ?? []), ...(plan?.items.map(i => i.candidate) ?? [])].find(
            c => c.id === activityId,
          ),
        );
        setMutationError('今日安排已更新，请按最新安排调整。');
      } else {
        setMutationError(failure instanceof ApiError ? failure.message : '调整暂时没有生效，请稍后再试。');
      }
    } finally {
      busyLockRef.current = false;
      setBusy(false);
    }
  }

  async function resumeCarePause() {
    if (busy || resumingPause || busyLockRef.current) return;
    busyLockRef.current = true;
    setResumingPause(true);
    setMutationError('');
    try {
      await api('/care/pause/resume', { method: 'POST', body: { requestId: requestId() } });
      window.dispatchEvent(new CustomEvent('mangekyo:care-pause-changed', { detail: { active: false } }));
      reload();
    } catch (failure) {
      setMutationError(failure instanceof ApiError ? failure.message : '解除安心暂停暂时没有生效，请稍后再试。');
    } finally {
      busyLockRef.current = false;
      setResumingPause(false);
    }
  }

  function recordLocalFriction(explicitTopic?: string) {
    const now = Date.now();
    const recent = [...frictionTimestampsRef.current, now].slice(-8).filter(t => now - t <= 90_000);
    frictionTimestampsRef.current = recent;
    if (explicitTopic || recent.length >= 2) setFriction({ focusTopic: explicitTopic ?? null });
  }

  function handoffToCompanion(title: string, text: string, topic?: string) {
    const payload = { title, text, ...(topic ? { topic } : {}) };
    if (onCiteToCompanion) onCiteToCompanion(payload);
    else citeToCompanionDrawer(payload);
  }

  if (loading && !plan)
    return (
      <section className="tv2" aria-label="今天">
        <LoadingIndicator label="正在整理今天的安排…" />
      </section>
    );
  if (!plan) {
    return (
      <section className="tv2" aria-label="今天">
        <CalmEmptyCard
          title={offline ? '离线且尚无缓存的今日安排' : error || '暂时读不到今天的安排'}
          description={offline ? '连网后会自动刷新。' : '刷新试试，或直接去交入新材料。'}
          action={
            <Button variant="tonal" onClick={reload}>
              重新读取
            </Button>
          }
          offlineAction={
            <Button variant="text" href="/intake" onNavigate={onNavigate}>
              去交入材料
            </Button>
          }
        />
      </section>
    );
  }

  const locked = busy || resumingPause || Boolean(issuingConceptId) || authoringToday;
  const restRule = plan.rules.find(r => r.data.kind === 'rest' && r.data.date === plan.day);
  const roamRule = plan.rules.find(r => r.data.kind === 'roam' && r.data.date === plan.day);
  const stormRule = plan.rules.find(
    r =>
      r.data.kind === 'storm' && typeof r.data.date === 'string' && r.data.date <= plan.day && (!r.data.until || r.data.until >= plan.day),
  );
  const roamActive = Boolean(plan.roamMode?.active || roamRule || mode === 'roam');
  const navigateTo = (href: string) => navigateHref(href, onNavigate);

  function toggleRoamMode() {
    if (!plan || locked) return;
    if (!roamActive) void applyRule({ kind: 'roam', date: plan.day });
    else if (roamRule) void applyRule(null, roamRule);
    else navigateTo('/today?' + todayParams('any', duration));
  }

  async function issueConceptPaper(conceptId: string, count = 1) {
    if (!conceptId || issuingConceptLockRef.current || issuingConceptId !== '') return;
    issuingConceptLockRef.current = true;
    setIssuingConceptId(conceptId);
    setConceptIssueError(null);
    const intent = `${conceptId}:${count}`;
    const id = quickPaperRequestIdsRef.current.get(intent) ?? requestId();
    quickPaperRequestIdsRef.current.set(intent, id);
    try {
      const result = await issueGraphQuickPaper(conceptId, { requestId: id, count });
      quickPaperRequestIdsRef.current.delete(intent);
      if (result.kind === 'paper' && result.paperId) navigateTo(`/papers/${encodeURIComponent(result.paperId)}?from=/today`);
      else setConceptIssueError({ conceptId, message: result.reason || '这个概念暂时没有可练的题目。' });
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) quickPaperRequestIdsRef.current.delete(intent);
      const message =
        failure instanceof ApiError
          ? failure.status === 409
            ? '题目或授权刚刚发生变化，组题未完成。请重试。'
            : failure.status === 403 || failure.status === 404
              ? '这个概念或关联题目当前无法读取。若已恢复授权，可以重试。'
              : '暂时无法组题，请稍后重试。'
          : '无法连接，组题未完成。请检查网络后重试。';
      setConceptIssueError({ conceptId, message });
    } finally {
      issuingConceptLockRef.current = false;
      setIssuingConceptId('');
    }
  }

  async function openPackActivity(ref: ActivityRef) {
    setMutationError('');
    setPackResult(null);
    try {
      const q = new URLSearchParams({ kind: 'pack', id: ref.id, rev: String(ref.rev) });
      const opened = await api<OpenedOfflinePack>(`/today/open?${q}`, { cache: 'no-store' });
      setActivePack(opened);
    } catch (failure) {
      setMutationError(failure instanceof ApiError ? failure.message : '暂时无法打开这项三分钟练习。');
    }
  }

  async function submitPackChoice(choice: number) {
    if (!activePack || packSubmitting) return;
    setPackSubmitting(true);
    setMutationError('');
    const id = submissionId();
    const payload = { id: activePack.id, rev: activePack.rev, choice, consent: 'teaching' as const };
    try {
      if (!navigator.onLine) {
        setQueuedNotice('当前离线，连网后再提交即可保存这条练习记录。');
        return;
      }
      const res = await api<{ result: 'correct' | 'incorrect'; explanation: string }>('/today/submit', {
        method: 'POST',
        body: { ...payload, requestId: id, deletionWatermark: bindDeletionWatermark(id) },
      });
      setPackResult(res);
      reload();
    } catch (failure) {
      setMutationError(failure instanceof ApiError ? failure.message : '提交练习失败，请重试。');
    } finally {
      setPackSubmitting(false);
    }
  }

  const startConceptPractice = (candidate: TodayCandidate) => {
    const count = candidate.linkedQuestionCount ?? 0;
    if (candidate.open && count > 0) void issueConceptPaper(candidate.open.id, Math.min(count, 5));
  };

  async function authorTodayPaper() {
    if (authoringTodayLockRef.current || authoringToday) return;
    authoringTodayLockRef.current = true;
    setAuthoringToday(true);
    setAuthoringTodayError(null);
    const concept = plan?.reentryPlan?.probeItems[0]?.conceptId;
    try {
      const result = await authorIqdbQuestions({
        requestId: requestId(),
        mode: 'concept_gap',
        ...(concept ? { conceptId: concept } : {}),
        count: 2,
        issuePaper: true,
      });
      const href = result.paperHref || (result.paperId ? `/papers/${encodeURIComponent(result.paperId)}` : '');
      if (!href) throw new Error('组卷回执未包含可开练的试卷。');
      const paper = new URL(href, location.origin);
      if (paper.origin !== location.origin || !/^\/papers\/[0-9A-HJKMNP-TV-Z]{26}$/.test(paper.pathname)) throw new Error('组卷入口无效。');
      paper.searchParams.set('from', '/today');
      navigateTo(paper.pathname + paper.search + paper.hash);
    } catch (failure) {
      setAuthoringTodayError(describeAuthoringError(failure));
    } finally {
      authoringTodayLockRef.current = false;
      setAuthoringToday(false);
    }
  }

  const scheduledEntries: ScheduledEntry[] = plan.resting
    ? []
    : [
        ...plan.protectedItems.map(candidate => ({ candidate, why: [], actions: [] as RuleAction[], isProtected: true })),
        ...plan.items.map(item => ({ ...item, isProtected: false })),
      ];
  const openEntries = scheduledEntries.filter(e => e.candidate.state !== 'completed');
  const doneEntries = scheduledEntries.filter(e => e.candidate.state === 'completed');
  const personalCount = memorizeActive ? (memorizeOverview?.personal.length ?? 0) : 0;
  const personalMinutes = Math.min(10, Math.max(2, Math.ceil(personalCount / 2)));
  const activeDay = !plan.paused && !plan.resting;
  const resumeSnapshot = activeDay ? (reentry ?? plan.reentry ?? null) : null;
  const reentryPlan = activeDay && plan.reentryPlan?.triggered ? plan.reentryPlan : null;
  const manualItems = plan.manualItems ?? [];
  const autopsy =
    plan.postExamAutopsy?.originalHref &&
    plan.postExamAutopsy.state === 'window' &&
    !plan.paused &&
    (!offline || Date.parse(plan.postExamAutopsy.windowEndsAt ?? '') >= Date.now())
      ? plan.postExamAutopsy
      : null;

  const focusKind = resumeSnapshot
    ? 'resume'
    : activeRoom && activeDay
      ? 'room'
      : openEntries.length > 0 && activeDay
        ? 'task'
        : personalCount > 0 && activeDay
          ? 'memorize'
          : 'none';

  const remainingEntries = focusKind === 'task' ? openEntries.slice(1) : openEntries;
  const showMemorizeInList = focusKind !== 'memorize' && activeDay && personalCount > 0;
  const readyLimit = showMemorizeInList ? 1 : 2;
  const visibleReadyEntries = remainingEntries.slice(0, readyLimit);
  const overflowReadyEntries: ScheduledEntry[] = [
    ...remainingEntries.slice(readyLimit),
    ...manualItems.map(i => ({ ...i, isProtected: false })),
  ];
  const conflictOpen =
    !loading &&
    conflictActivity &&
    ([...scheduledEntries.map(e => e.candidate), ...manualItems.map(i => i.candidate), ...plan.alternatives].find(
      c => c.id === conflictActivity.id,
    )?.open ??
      conflictActivity.open);
  const tasksById = new Map(scheduledEntries.map(({ candidate }) => [candidate.id, candidate.title]));
  const locks = plan.rules.filter(r => r.data.kind === 'lock' && r.data.date === plan.day && !(r.data as ExtendedRulePayload).warmup);
  const examRules = plan.rules.filter(r => r.data.kind === 'exam');
  const nextExam = plan.examSchedule?.next ?? null;
  const upcomingExamNote = nextExam
    ? nextExam.daysToExam === 0 ? ` · 今日${nextExam.title || '考试'}` : ` · 距${nextExam.title || '考试'} ${nextExam.daysToExam} 天`
    : '';
  const warmup = !plan.paused ? (plan.tomorrowWarmup ?? null) : null;
  const existingWarmupRule = warmup
    ? plan.rules.find(r => r.data.kind === 'lock' && (r.data as ExtendedRulePayload).warmup?.timeZone === warmup.timeZone)
    : undefined;
  const showWarmup = Boolean(warmup && (warmup.state === 'locked' || (warmup.state === 'suggested' && !warmupDismissed)));
  const recentExamScopes = (plan.examSchedule?.recent?.scope ?? []).map(topic => ({ scopeId: topic, label: topic }));
  const derivedLoss = classifyExamLossScopes(recentExamScopes, triageEntries);
  const plannedConcessions = plan.examLossAttribution?.plannedConcessions ?? derivedLoss.plannedConcessions;
  const unexpectedGaps = plan.examLossAttribution?.unexpectedGaps ?? derivedLoss.unexpectedGaps;
  const showPostExamCard = Boolean(autopsy || (inPostExam && (plannedConcessions.length > 0 || unexpectedGaps.length > 0)));
  const alternateChoices = plan.alternatives.filter(c => c.open && !tasksById.has(c.id));
  const unknownItems = plan.overview?.unknown?.filter(Boolean) ?? [];
  const signOff = !signOffDismissed && plan.signOffCard?.visible ? plan.signOffCard : null;

  const taskSharedProps = {
    mode, duration, roamActive, issuingConceptId, conceptIssueError,
    onStartConceptPractice: startConceptPractice,
    onOpenPack: (ref: ActivityRef) => void openPackActivity(ref),
    onNavigate,
  };
  const renderReadyItems = (entries: readonly ScheduledEntry[]) =>
    entries.map(entry => <ReadyTaskItem key={entry.candidate.id} entry={entry} {...taskSharedProps} />);

  return (
    <section className="tv2" aria-busy={loading} aria-label="今天">
      <header className="tv2-bar">
        <div className="tv2-bar-title">
          <h1>今天</h1>
          <span className="tv2-muted tnum">
            {formatDayLabel(plan.day)}
            {plan.totalMinutes > 0 && ` · 约 ${plan.totalMinutes} 分钟`}
            {upcomingExamNote}
            {plan.paused && ' · 安心暂停中'}
            {roamActive && ' · 只听不考'}
          </span>
        </div>
        <div className="tv2-bar-controls">
          <Button variant={roamActive ? 'filled' : 'tonal'} size="sm" disabled={locked} aria-pressed={roamActive} onClick={toggleRoamMode}>
            {roamActive ? '已开启：今天只听不考' : '今天只听不考'}
          </Button>
          <ConnectedGroup options={FILTER_OPTIONS} value={activeFilterKey(mode, duration)} onNavigate={onNavigate} ariaLabel="按可用时间筛选" />
        </div>
      </header>

      {plan.roamMode?.suggested && !roamActive && (
        <Banner tone="sage" action={<Button variant="text" size="sm" disabled={locked} onClick={toggleRoamMode}>一键切到只听不考</Button>}>
          根据你近期的学习节奏，今天切到「只听不考」漫游模式会更省力。
        </Banner>
      )}
      {offline && cachedSavedAt && <Banner tone="info">离线模式 · 展示上次同步的安排（仍可进入已缓存练习并离线排队提交）</Banner>}
      {queuedNotice && <Banner tone="info">{queuedNotice}</Banner>}
      {mutationError && (
        <Banner
          tone="danger"
          action={
            conflictOpen
              ? <Button variant="text" size="sm" onClick={() => navigateTo(openLink(conflictOpen, mode, duration))}>打开行动</Button>
              : undefined
          }
        >
          {conflictActivity && `「${conflictActivity.title}」 · `}{mutationError}
        </Banner>
      )}
      {(authoringToday || issuingConceptId !== '') && (
        <DurableJobProgressBar
          job={{ status: 'running', stage: 'thinking', error: null }}
          stageLabels={{ thinking: authoringToday ? '正在按你的薄弱点组卷…' : '正在抽取概念练习…' }}
          compact
        />
      )}

      {signOff && !plan.resting && !plan.paused && (
        <SurfaceCard as="section" tone="low" className="tv2-signoff" aria-label="今日安心收工">
          <div className="tv2-signoff-copy">
            <strong>{signOff.line1}</strong>
            <p className="tv2-muted">{signOff.line2}</p>
          </div>
          <div className="tv2-focus-actions">
            {plan.actions.includes('rest') && (
              <Button variant="tonal" size="sm" disabled={locked} onClick={() => void applyRule({ kind: 'rest', date: plan.day })}>
                今天就到这里
              </Button>
            )}
            <Button variant="text" size="sm" onClick={() => setSignOffDismissed(true)}>再看一会儿</Button>
          </div>
        </SurfaceCard>
      )}

      {friction && (
        <SurfaceCard as="section" tone="low" className="tv2-friction" aria-label="温和接手建议">
          <div className="tv2-focus-chips"><Chip tone="sage">已暂停加题 · 不记错题账</Chip></div>
          <p className="tv2-focus-why">看起来今天状态有点卡顿，先不再额外加题。要不要让同伴接手一半，陪你轻松把这一段走完？</p>
          <div className="tv2-focus-actions">
            <Button
              variant="filled" size="sm"
              onClick={() => {
                const topic = friction.focusTopic || openEntries[0]?.candidate.title || '今天的任务';
                handoffToCompanion(
                  `同伴接手半程 · ${topic}`,
                  `我今天在「${topic}」有点卡顿，请你先帮我接手前半程思路，我们拆成很小的一步一起慢慢过，不用考我。`,
                  topic,
                );
              }}
            >让同伴接手半程</Button>
            {!roamActive && <Button variant="tonal" size="sm" disabled={locked} onClick={toggleRoamMode}>切到只听不考</Button>}
            <Button variant="text" size="sm" onClick={() => setFriction(null)}>我自己继续</Button>
          </div>
        </SurfaceCard>
      )}

      <div className="tv2-body m3-calm-crossfade" data-roam={roamActive ? 'true' : 'false'}>
        <ExamTaperSection
          mode={mode} {...(duration ? { duration } : {})} {...(onNavigate ? { onNavigate } : {})}
          onFocusToday={() => todayBodyFocus.current?.focus()}
        />
        <div tabIndex={-1} ref={todayBodyFocus} className="tv2-today-focus-anchor" aria-hidden="true" />
        {plan.paused ? (
          <SurfaceCard as="section" tone="low" className="tv2-focus" aria-label="安心暂停中">
            <div className="tv2-focus-chips">
              <Chip tone="amber">安心暂停中</Chip>
              <Chip tone="sage">零欠账 · 不扣进度</Chip>
            </div>
            <h2>现在可以放心缓一缓</h2>
            <p className="tv2-focus-why">
              已为你暂停学习提醒与后台教研整理，暂停期间不会产生任何逾期欠账，已有学习记录完整保留。随时准备好后再恢复即可。
            </p>
            <div className="tv2-focus-actions">
              <Button variant="filled" loading={resumingPause} disabled={locked || offline} onClick={() => void resumeCarePause()}>
                {resumingPause ? '正在恢复…' : '解除安心暂停'}
              </Button>
              <Button variant="tonal" href="/me?section=privacy" onNavigate={onNavigate}>查看安全支持与设置</Button>
            </div>
          </SurfaceCard>
        ) : plan.resting ? (
          <SurfaceCard as="section" tone="low" className="tv2-focus" aria-label="今天休息">
            <h2>今晚先休息</h2>
            <p className="tv2-focus-why">今天已标记为休息，不会计入任何欠账。</p>
            {restRule && (
              <div className="tv2-focus-actions">
                <Button variant="tonal" disabled={locked} onClick={() => void applyRule(null, restRule)}>恢复今天的安排</Button>
              </div>
            )}
          </SurfaceCard>
        ) : (
          <>
            {reentryPlan && (
              <TodayReentryCard
                reentryPlan={reentryPlan}
                maxMinutes={plan.reentryConstraint?.active ? plan.reentryConstraint.maxMinutes : undefined}
                offline={offline} locked={locked} probeOptIn={probeOptIn} issuingConceptId={issuingConceptId}
                canRest={plan.actions.includes('rest')} onEnableProbe={() => setProbeOptIn(true)}
                onIssueConcept={conceptId => void issueConceptPaper(conceptId, 1)}
                onRest={() => void applyRule({ kind: 'rest', date: plan.day })}
              />
            )}
            {showPostExamCard && (
              <PostExamRecoveryCard
                originalHref={autopsy?.originalHref} correction={autopsy?.correction} offline={offline}
                plannedConcessions={plannedConcessions} unexpectedGaps={unexpectedGaps} onOpenCorrection={navigateTo}
              />
            )}
            {activePack && (
              <OfflinePackCard
                pack={activePack} submitting={packSubmitting} result={packResult}
                onSubmit={choice => void submitPackChoice(choice)}
                onClose={() => {
                  setActivePack(null);
                  setPackResult(null);
                }}
              />
            )}
            {focusKind === 'resume' && resumeSnapshot && (
              <ResumeCard snapshot={resumeSnapshot} onFocusDraft={onFocusDraft} onNavigate={onNavigate} />
            )}
            {focusKind === 'room' && activeRoom && <FocusRoomCard room={activeRoom} onNavigate={onNavigate} />}
            {focusKind === 'task' && openEntries[0] && (
              <FocusTaskCard entry={openEntries[0]} {...taskSharedProps} onSignalFriction={c => recordLocalFriction(c.title)} />
            )}
            {focusKind === 'memorize' && (
              <ReadyMemorizeItem count={personalCount} minutes={personalMinutes} featured onNavigate={onNavigate} />
            )}
            {(showMemorizeInList || visibleReadyEntries.length > 0) && (
              <section className="tv2-section" aria-label="备好任务">
                <div className="tv2-section-head"><h2>{roamActive ? '今天只听不考 · 轻浏览' : '接下来备好了'}</h2></div>
                <SegmentedList ariaLabel="备好任务列表">
                  {showMemorizeInList && <ReadyMemorizeItem count={personalCount} minutes={personalMinutes} onNavigate={onNavigate} />}
                  {renderReadyItems(visibleReadyEntries)}
                </SegmentedList>
              </section>
            )}
            {overflowReadyEntries.length > 0 && (
              <Disclosure variant="inline" summary={manualItems.length ? '继续做' : '更多备选任务'}>
                <SegmentedList ariaLabel="更多备选任务">{renderReadyItems(overflowReadyEntries)}</SegmentedList>
              </Disclosure>
            )}
            {doneEntries.length > 0 && (
              <Disclosure variant="inline" summary={`今天已完成 ${doneEntries.length} 项`}>
                <SegmentedList ariaLabel="已完成任务">{renderReadyItems(doneEntries)}</SegmentedList>
              </Disclosure>
            )}
            {focusKind === 'none' && !manualItems.length && !doneEntries.length && !plan.paused && (
              <TodayEmptyStart
                emptyLibrary={emptyLibrary} hasGoal={Boolean(plan.goal)} roamActive={roamActive}
                expiredWindowLabel={formatExpiredWindowLabel(plan)} authoringToday={authoringToday}
                authoringTodayError={authoringTodayError} onAuthorTodayPaper={() => void authorTodayPaper()}
                onOpenOnboarding={onOpenOnboarding} onNavigate={onNavigate} navigateTo={navigateTo}
              />
            )}
          </>
        )}

        {showWarmup && warmup && (
          <TomorrowWarmupCard
            warmup={warmup} locked={locked} canUnlock={Boolean(existingWarmupRule)}
            onLock={() => {
              if (!warmup.activityId || !warmup.open) return;
              void applyRule(
                { kind: 'lock', date: warmup.day, activityId: warmup.activityId, warmup: { timeZone: warmup.timeZone, open: warmup.open } },
                existingWarmupRule,
              );
            }}
            onUnlock={existingWarmupRule ? () => void applyRule(null, existingWarmupRule) : undefined}
            onDismiss={() => setWarmupDismissed(true)}
          />
        )}

        {!plan.paused && (
          <TodayCoPilotPanel
            day={plan.day} timeZone={timeZone} offline={offline} preClassHook={plan.preClassHook ?? null}
            {...(plan.homeworkTriage ? { homeworkTriage: plan.homeworkTriage } : {})}
            schoolStorm={plan.schoolStorm ?? null} stormRule={stormRule}
            onRetractStorm={rule => void applyRule(null, rule)} onPlanChanged={reload} onCompanionHandoff={handoffToCompanion}
          />
        )}
      </div>

      {activeDay && (
        <TodayArrangementPanel
          day={plan.day} summary={plan.assumedMinutes ? `${plan.budgetBasis} · 调整今日安排` : '调整今日安排'}
          locks={locks} exams={examRules} tasksById={tasksById}
          adjustableEntries={[...openEntries.filter(e => !e.isProtected), ...manualItems]}
          alternateChoices={alternateChoices} planActions={plan.actions} locked={locked}
          defaultOpen={new URLSearchParams(location.search).has('adjust')}
          onApplyRule={(data, existing) => void applyRule(data, existing)}
        />
      )}

      {unknownItems.length > 0 && (
        <p className="tv2-unknown-line">
          还不确定掌握情况：{unknownItems.slice(0, 2).join('、')}
          {unknownItems.length > 2 ? ` 等 ${unknownItems.length} 项` : ''} · 有空顺手摸底即可
        </p>
      )}
    </section>
  );
}

export default TodaySurface;
