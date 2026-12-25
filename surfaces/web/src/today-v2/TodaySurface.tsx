import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { roomPath } from '../classroom-contract';
import {
  api, ApiError, authorIqdbQuestions, describeAuthoringError,
  issueGraphQuickPaper, requestId, submissionId, type AuthoringUiError,
} from '../api';
import { bindDeletionWatermark, observedDeletionWatermark, synchronizeDeletion } from '../deletion-watermark';
import { summarizeTodayMemorize } from '../memorize/session-model';
import { offlinePackCacheKey, readGuardedValue, subscribeQueueChanged, writeGuardedValue } from '../offline/client-store';
import { enqueue, type OutboxReplayEvent } from '../offline/offline-outbox';
import { navigateHref } from '../shared/safe-navigation';
import { CarePauseContext, useCheckCarePause } from '../shell/care-pause';
import { citeToCompanionDrawer, openHelpSheet } from '../shell/AppShell';
import {
  Banner, Button, CalmEmptyCard, Chip, ConnectedGroup, Disclosure,
  DurableJobProgressBar, LoadingIndicator, SegmentedList, showUndoToast, SurfaceCard, type ConnectedOption,
} from '../ui';
import { ExamTaperSection } from './ExamTaperToday';
import {
  formatExpiredWindowLabel, isEntryOfflineReady, partitionOfflineEntries,
  useCachedOfflineKeys, useMemorizeOverview, useTodayPlan,
} from './today-plan';
import {
  formatDayLabel, isConceptCandidate, openLink, todayParams, type ActivityRef, type ActiveRoom, type CompanionCitation, type Duration,
  type RuleAction, type ScheduledEntry, type StoredRule, type TodayCandidate,
  type TodayMode, type TodayPlanV2, type TodaySurfaceProps,
} from './today-types';
import { TodayCoPilotPanel } from './TodayCoPilotPanel';
import { OvernightDigestNote } from './OvernightDigestNote';
import {
  FocusRoomCard, FocusTaskCard, OfflinePackCard, PostExamRecoveryCard,
  ReadyMemorizeItem, ReadyTaskItem, ResumeCard, TodayArrangementPanel, TodayEmptyStart,
  TodayReentryCard, TomorrowWarmupCard, type ExtendedRulePayload, type OpenedOfflinePack,
  type PostExamAttributionItemView, type TomorrowWarmupView,
} from './TodayTasks';
import './today-v2.css';

export type { CompanionCitation, TodaySurfaceProps };

type ExamEntry = { date: string; title: string | null; scope: readonly string[] };
type TodayPlanExtended = TodayPlanV2 & {
  quietExtras?: boolean;
  schoolPulse?: import('./TodayCoPilotPanel').TodaySchoolPulseView | null;
  campaign?: string;
  campaignArc?: { phase?: string; daysToExam?: number | null };
  examSchedule?: { next?: (ExamEntry & { daysToExam: number }) | null; recent?: (ExamEntry & { daysSinceExam: number }) | null };
  tomorrowWarmup?: TomorrowWarmupView | null;
  examLossAttribution?: {
    plannedConcessions?: readonly PostExamAttributionItemView[];
    unexpectedGaps?: readonly PostExamAttributionItemView[];
  };
};
type PackResult = { result: 'correct' | 'incorrect'; explanation: string };
type FilterKey = 'all' | '3min' | '15min' | '30min+';

const FILTER_OPTIONS: readonly ConnectedOption<FilterKey>[] = [
  { value: 'all', label: '全部', href: '/today?' + todayParams('any') },
  { value: '3min', label: '3分单手', href: '/today?' + todayParams('one-hand', '3min') },
  { value: '15min', label: '15分', href: '/today?' + todayParams('any', '15min') },
  { value: '30min+', label: '30+', href: '/today?' + todayParams('any', '30min+') },
];

const activeFilterKey = (mode: TodayMode, duration?: Duration): FilterKey =>
  mode === 'one-hand' || duration === '3min' || duration === '5min' ? '3min'
    : duration === '15min' ? '15min'
      : duration === '30min+' || duration === '45min+' ? '30min+' : 'all';

const allPlanCandidates = (plan: TodayPlanExtended | null): TodayCandidate[] =>
  plan
    ? [...plan.protectedItems, ...plan.items.map(i => i.candidate), ...(plan.manualItems ?? []).map(i => i.candidate), ...plan.alternatives]
    : [];

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const cleanTopic = (value: string | null | undefined) => value?.trim().slice(0, 200) || undefined;
export type TodayAuthoringTarget = Readonly<{ conceptId?: string; topic?: string }>;

export function resolveTodayAuthoringTarget(plan: TodayPlanExtended | null, activeRoom: ActiveRoom | null): TodayAuthoringTarget {
  const probe = plan?.reentryPlan?.probeItems.find(item => ULID.test(item.conceptId));
  if (probe) {
    const topic = cleanTopic(probe.title);
    return { conceptId: probe.conceptId, ...(topic ? { topic } : {}) };
  }
  const cands = allPlanCandidates(plan);
  const concept = cands.find(c => isConceptCandidate(c) && ULID.test(c.open?.id ?? ''));
  if (concept?.open) {
    const topic = cleanTopic(concept.topic) ?? cleanTopic(concept.title);
    return { conceptId: concept.open.id, ...(topic ? { topic } : {}) };
  }
  const topic = [
    ...cands.flatMap(c => [c.topic, c.title]), activeRoom?.topic, activeRoom?.activeStepTitle, plan?.preClassHook?.topic,
    ...(plan?.overview?.faded ?? []), ...(plan?.overview?.unknown ?? []), ...(plan?.overview?.retained ?? []),
    ...(plan?.examSchedule?.next?.scope ?? []), ...(plan?.examSchedule?.recent?.scope ?? []), plan?.goal?.text,
  ].map(cleanTopic).find(Boolean);
  return topic ? { topic } : {};
}

function describeConceptIssueError(failure: unknown): string {
  if (!(failure instanceof ApiError)) return '无法连接，组题未完成。请检查网络后重试。';
  if (failure.status === 409) return '题目或授权刚刚发生变化，组题未完成。请重试。';
  if (failure.status === 403 || failure.status === 404) return '这个概念或关联题目当前无法读取。若已恢复授权，可以重试。';
  return '暂时无法组题，请稍后重试。';
}

function QuietStatusCard({
  className = 'tv2-focus', ariaLabel, chips, title, body, actions,
}: { className?: string; ariaLabel: string; chips?: ReactNode; title?: string; body?: ReactNode; actions?: ReactNode }) {
  return (
    <SurfaceCard as="section" tone="low" className={className} aria-label={ariaLabel}>
      {chips && <div className="tv2-focus-chips">{chips}</div>}
      {title && <h2>{title}</h2>}
      {body}
      {actions && <div className="tv2-focus-actions">{actions}</div>}
    </SurfaceCard>
  );
}

export function TodaySurface({
  posttests,
  mode = 'any', duration, reentry, onNavigate, onFocusDraft, hasModel, onOpenSettings, onLibrarySaved, onCiteToCompanion, emptyLibrary,
}: TodaySurfaceProps) {
  const [skips, setSkips] = useState<{ day: string; ids: string[] }>({ day: '', ids: [] });
  const [savingRule, setSavingRule] = useState(false);
  const [probeOptIn] = useState(() => new URLSearchParams(location.search).get('probe') === '1');
  const [mutationError, setMutationError] = useState('');
  const [conflictActivity, setConflictActivity] = useState<TodayCandidate>();
  const [queuedNotice, setQueuedNotice] = useState('');
  const [issue, setIssue] = useState<{ conceptId: string; error: { conceptId: string; message: string } | null }>({
    conceptId: '', error: null,
  });
  const [authoring, setAuthoring] = useState<{ busy: boolean; error: AuthoringUiError | null }>({ busy: false, error: null });
  const [friction, setFriction] = useState<{ focusTopic: string | null } | null>(null);
  const [dismissed, setDismissed] = useState({ signOff: false, warmup: false });
  const [pack, setPack] = useState<{
    active: OpenedOfflinePack | null; submitting: boolean; queued: boolean; result: PackResult | null;
  }>({ active: null, submitting: false, queued: false, result: null });

  const locksRef = useRef({ busy: false, issue: false, author: false });
  const quickPaperIdsRef = useRef(new Map<string, string>());
  const frictionTimesRef = useRef<number[]>([]);
  const todayBodyFocus = useRef<HTMLDivElement>(null);
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

  const { plan: rawPlan, error, offline, cachedSavedAt, loading, activeRoom, reload, evening } = useTodayPlan(
    mode, duration, timeZone, probeOptIn, friction !== null,
  );
  const cachedOfflineKeys = useCachedOfflineKeys();
  const { active: carePaused } = useContext(CarePauseContext);
  useCheckCarePause(rawPlan?.paused && !offline ? rawPlan.day : undefined);
  const plan = rawPlan as TodayPlanExtended | null;
  const paused = carePaused || plan?.paused;
  const weekArc = plan?.firstWeekArc?.active ? plan.firstWeekArc : null;
  const inPostExam = Boolean(
    plan && !paused &&
    (plan.postExamAutopsy?.state === 'window' || plan.campaign === 'recovery' || plan.campaignArc?.phase === 'reset'),
  );
  const quietExtras = Boolean(plan?.quietExtras || plan?.resting || plan?.examTaper || inPostExam || paused);
  const memorizeActive = Boolean(plan && !quietExtras && !offline && !plan.roamMode?.active);
  const memorizeOverview = useMemorizeOverview(memorizeActive);

  useEffect(() => {
    if (paused || offline || !plan || typeof navigator !== 'undefined' && !navigator.onLine) return;
    const packs = [...plan.protectedItems, ...plan.items.map(i => i.candidate)]
      .filter(c => c.state !== 'completed' && c.open?.kind === 'pack')
      .slice(0, 2);
    if (!packs.length) return;
    const ac = new AbortController();
    const wm = observedDeletionWatermark();
    for (const c of packs) {
      const ref = c.open!;
      const cacheKey = offlinePackCacheKey(ref.id, ref.rev);
      if (cachedOfflineKeys.has(cacheKey)) continue;
      const q = new URLSearchParams({ kind: 'pack', id: ref.id, rev: String(ref.rev) });
      void api<OpenedOfflinePack>(`/today/open?${q}`, { signal: ac.signal, cache: 'no-store' })
        .then(opened => writeGuardedValue(cacheKey, opened, wm))
        .catch(() => {});
    }
    return () => ac.abort();
  }, [paused, offline, plan, cachedOfflineKeys]);

  useEffect(() => {
    if (!pack.active || !pack.queued) return;
    const { id, rev } = pack.active;
    const onQueueChange = (detail: unknown) => {
      const ev = detail && typeof detail === 'object' ? (detail as Partial<OutboxReplayEvent>) : null;
      if (ev?.kind === 'replayed' && ev.commandKind === 'today-pack' && ev.packId === id && ev.rev === rev) {
        setPack(prev => (prev.active?.id === id && prev.active.rev === rev
          ? { ...prev, queued: false, result: { result: ev.result!, explanation: ev.explanation ?? '' } }
          : prev));
        reload();
      }
    };
    const unsubscribe = subscribeQueueChanged(onQueueChange);
    return () => unsubscribe();
  }, [pack.active, pack.queued]);

  async function runLocked(key: 'busy' | 'issue' | 'author', fn: () => Promise<void>) {
    if (locksRef.current[key]) return;
    locksRef.current[key] = true;
    try { await fn(); } finally { locksRef.current[key] = false; }
  }

  function recordLocalFriction(explicitTopic?: string) {
    const now = Date.now();
    const recent = [...frictionTimesRef.current, now].slice(-8).filter(t => now - t <= 90_000);
    frictionTimesRef.current = recent;
    if (explicitTopic || recent.length >= 2) setFriction({ focusTopic: explicitTopic ?? null });
  }

  function handoffToCompanion(title: string, text: string, topic?: string) {
    const payload = { title, text, ...(topic ? { topic } : {}) };
    if (onCiteToCompanion) onCiteToCompanion(payload);
    else citeToCompanionDrawer(payload);
  }

  const setApiError = (failure: unknown, fallback: string) =>
    setMutationError(failure instanceof ApiError ? failure.message : fallback);

  const applyRule = (
    data: ExtendedRulePayload | null,
    existing?: StoredRule,
    meta?: { readonly replacementTitle?: string; readonly standardLine?: string; readonly undoToken?: string },
  ) => {
    if (data && (data.kind === 'defer' || data.kind === 'replace')) recordLocalFriction();
    if (savingRule) return;
    void runLocked('busy', async () => {
      setSavingRule(true);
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
        const saved = await api<{ id?: string; rev?: number }>('/today/rules', {
          method: 'POST',
          body: { ...payload, requestId: id, deletionWatermark: bindDeletionWatermark(id) },
        });
        reload();
        if (data?.kind === 'replace' && saved?.id && typeof saved.rev === 'number') {
          const created: StoredRule = { id: saved.id, rev: saved.rev, data };
          showUndoToast({
            phase: 'success',
            message: meta?.replacementTitle ? `已换为更轻的「${meta.replacementTitle}」` : '已换为更轻的任务',
            undoLabel: '撤回替换',
            onUndo: () => applyRule(null, created),
          });
        } else if (data?.kind === 'standard_rhythm' && saved?.id && typeof saved.rev === 'number') {
          const created: StoredRule = { id: saved.id, rev: saved.rev, data };
          showUndoToast({
            phase: 'success',
            message: meta?.standardLine ?? '好，今天先按常规节奏来。',
            undoLabel: '撤回',
            ...(meta?.undoToken ? { undoToken: meta.undoToken } : {}),
            onUndo: () => applyRule(null, created),
          });
        }
      } catch (failure) {
        if (failure instanceof ApiError && failure.status === 409 && failure.code === 'deletion_watermark_stale') {
          void synchronizeDeletion().catch(() => {});
          reload();
          setMutationError('删除状态已变化，已丢弃过期调整并刷新最新安排。');
        } else if (failure instanceof ApiError && failure.status === 409) {
          reload();
          const activityId = data?.activityId ?? plan?.rules.find(r => r.id === existing?.id)?.data.activityId;
          setConflictActivity(allPlanCandidates(plan).find(c => c.id === activityId));
          setMutationError('今日安排已更新，请按最新安排调整。');
        } else setApiError(failure, '调整暂时没有生效，请稍后再试。');
      } finally { setSavingRule(false); }
    });
  };

  if (paused) {
    return (
      <section className="tv2" aria-label="今天">
        <h1>今天</h1>
        <QuietStatusCard
          ariaLabel="安心暂停中" title="现在可以放心缓一缓"
          body={<p className="tv2-focus-why">学习记录都在，休息的这段时间不用补回来。</p>}
          actions={<Button variant="tonal" onClick={openHelpSheet}>需要帮助</Button>}
        />
      </section>
    );
  }
  if (!plan) {
    return (
      <section className="tv2" aria-label="今天">
        {loading ? <LoadingIndicator label="正在整理今天的安排…" /> : (
          <CalmEmptyCard
            title={offline ? '离线且尚无缓存的今日安排' : error || '暂时读不到今天的安排'}
            description={offline ? '连网后会自动刷新。' : '刷新试试，或直接去交入新材料。'}
            action={<Button variant="tonal" onClick={reload}>重新读取</Button>}
            offlineAction={<Button variant="text" href="/intake" onNavigate={onNavigate}>去交入材料</Button>}
          />
        )}
      </section>
    );
  }

  const findRule = (kind: string, pred: (d: ExtendedRulePayload) => boolean) =>
    plan.rules.find(r => r.data.kind === kind && pred(r.data as ExtendedRulePayload));
  const locked = savingRule || Boolean(issue.conceptId) || authoring.busy;
  const restRule = findRule('rest', d => d.date === plan.day);
  const roamRule = findRule('roam', d => d.date === plan.day);
  const standardRhythmRule = findRule('standard_rhythm', d => d.date === plan.day);
  const roamActive = Boolean(plan.roamMode?.active || roamRule || mode === 'roam');
  const navigateTo = (href: string) => navigateHref(href, onNavigate);
  const restToday = () => applyRule({ kind: 'rest', date: plan.day });
  const keepStandardRhythm = () => {
    if (!weekArc?.day4 || locked) return;
    const { undoToken, standardLine } = weekArc.day4.override;
    applyRule({ kind: 'standard_rhythm', date: plan.day }, undefined, { standardLine, undoToken });
  };
  const clearRule = (rule: StoredRule) => applyRule(null, rule);

  function toggleRoamMode() {
    if (!plan || locked) return;
    if (!roamActive) applyRule({ kind: 'roam', date: plan.day });
    else if (roamRule) clearRule(roamRule);
    else navigateTo('/today?' + todayParams('any', duration));
  }

  const issueConceptPaper = (conceptId: string, count = 1) => {
    if (!conceptId || issue.conceptId !== '') return;
    void runLocked('issue', async () => {
      setIssue({ conceptId, error: null });
      const intent = `${conceptId}:${count}`;
      const id = quickPaperIdsRef.current.get(intent) ?? requestId();
      quickPaperIdsRef.current.set(intent, id);
      try {
        const result = await issueGraphQuickPaper(conceptId, { requestId: id, count });
        quickPaperIdsRef.current.delete(intent);
        if (result.kind === 'paper' && result.paperId) navigateTo(`/papers/${encodeURIComponent(result.paperId)}?from=/today`);
        else setIssue({ conceptId: '', error: { conceptId, message: result.reason || '这个概念暂时没有可练的题目。' } });
      } catch (failure) {
        if (failure instanceof ApiError && failure.status === 409) quickPaperIdsRef.current.delete(intent);
        setIssue({ conceptId: '', error: { conceptId, message: describeConceptIssueError(failure) } });
      } finally {
        setIssue(prev => (prev.conceptId ? { ...prev, conceptId: '' } : prev));
      }
    });
  };

  async function openStrategy(candidate: TodayCandidate) {
    if (candidate.open?.kind !== 'activity') return;
    const ref = candidate.open.id + '@' + timeZone;
    const query = new URLSearchParams({ kind: 'strategy', id: ref });
    const result = await api<{ available: boolean }>(`/today/open?${query}`, { cache: 'no-store' }).catch(() => null);
    if (!result?.available) return setMutationError('暂时无法核验原题或同伴授权，请刷新后重新选择。');
    setMutationError('');
    handoffToCompanion(candidate.title, `[[blind:${ref}]]\n请用这两道旧题盲选第一步，一次一题。`, candidate.topic);
  }

  async function openPackActivity(ref: ActivityRef) {
    setMutationError('');
    setPack(prev => ({ ...prev, queued: false, result: null }));
    const cacheKey = offlinePackCacheKey(ref.id, ref.rev);
    const wm = observedDeletionWatermark();
    const showPack = (active: OpenedOfflinePack) => setPack({ active, submitting: false, queued: false, result: null });
    const readCached = () => readGuardedValue<OpenedOfflinePack>(cacheKey, wm).catch(() => null);
    if (!navigator.onLine) {
      const cached = await readCached();
      if (cached) showPack(cached);
      else setMutationError('这项练习尚未缓存在本机，联网后可用。');
      return;
    }
    try {
      const q = new URLSearchParams({ kind: 'pack', id: ref.id, rev: String(ref.rev) });
      const opened = await api<OpenedOfflinePack>(`/today/open?${q}`, { cache: 'no-store' });
      void writeGuardedValue(cacheKey, opened, wm).catch(() => {});
      showPack(opened);
    } catch (failure) {
      const cached = await readCached();
      if (cached) showPack(cached);
      else setApiError(failure, '暂时无法打开这项三分钟练习。');
    }
  }

  async function submitPackChoice(choice: number) {
    if (!pack.active || pack.submitting) return;
    setPack(prev => ({ ...prev, submitting: true }));
    setMutationError('');
    const id = submissionId();
    const payload = { id: pack.active.id, rev: pack.active.rev, choice, consent: 'teaching' as const };
    const queuePackOffline = async () => {
      await enqueue({ kind: 'today-pack', id, packId: pack.active!.id, rev: pack.active!.rev, choice, consent: 'teaching' });
      setPack(prev => ({ ...prev, queued: true, result: null }));
      setQueuedNotice('作答已保存在本机，联网后会自动判分。');
    };
    try {
      if (!navigator.onLine) return void (await queuePackOffline());
      const res = await api<PackResult>('/today/submit', {
        method: 'POST', body: { ...payload, requestId: id, deletionWatermark: bindDeletionWatermark(id) },
      });
      setPack(prev => ({ ...prev, queued: false, result: res }));
      reload();
    } catch (failure) {
      if (!navigator.onLine || !(failure instanceof ApiError)) {
        try { await queuePackOffline(); return; } catch { /* fall through */ }
      }
      setApiError(failure, '提交练习失败，请重试。');
    } finally { setPack(prev => ({ ...prev, submitting: false })); }
  }

  const authorTodayPaper = () => {
    if (authoring.busy) return;
    void runLocked('author', async () => {
      setAuthoring({ busy: true, error: null });
      const target = resolveTodayAuthoringTarget(plan, activeRoom);
      try {
        const result = await authorIqdbQuestions({
          requestId: requestId(), mode: 'concept_gap', ...target, count: 2, issuePaper: true,
        });
        const href = result.paperHref || (result.paperId ? `/papers/${encodeURIComponent(result.paperId)}` : '');
        if (!href) throw new Error('暂时打不开新试卷，请稍后重试。');
        const paper = new URL(href, location.origin);
        if (paper.origin !== location.origin || !/^\/papers\/[0-9A-HJKMNP-TV-Z]{26}$/.test(paper.pathname)) throw new Error('组卷入口无效。');
        paper.searchParams.set('from', '/today');
        navigateTo(paper.pathname + paper.search + paper.hash);
      } catch (failure) {
        setAuthoring({ busy: false, error: describeAuthoringError(failure) });
      } finally {
        setAuthoring(prev => (prev.busy ? { ...prev, busy: false } : prev));
      }
    });
  };

  const startConceptPractice = (candidate: TodayCandidate) => {
    const count = candidate.linkedQuestionCount ?? 0;
    if (candidate.open && count > 0) issueConceptPaper(candidate.open.id, candidate.compression ? 1 : Math.min(count, 5));
  };

  // T−2 起只由既备只读组合负责呈递。锁定规则仍可在安排里查看和撤销。
  const examReadOnly = !!plan.examTaper && (plan.examTaper.stage !== 'steady' ||
    Date.parse(plan.examTaper.date) - Date.parse(plan.day) <= 2 * 86_400_000);
  const quietExam = !offline && !paused && !plan.resting && !inPostExam && plan.examTaper?.stage === 'quiet'
    ? plan.examTaper : null;
  const stableTopics = quietExam?.stableTopics.filter(t =>
    t.trim() && !quietExam.pocketTopics.includes(t.trim())) ?? [];
  const scheduledEntries: ScheduledEntry[] = plan.resting || examReadOnly ? [] : [
    ...plan.protectedItems.map(candidate => ({ candidate, why: [], actions: [] as RuleAction[], isProtected: true })),
    ...plan.items.map(item => ({ ...item, isProtected: false })),
  ];
  if (!offline && plan.recoveryRhythm) {
    for (const entry of scheduledEntries) {
      const text = Object.hasOwn(plan.recoveryRhythm, entry.candidate.id) && plan.recoveryRhythm[entry.candidate.id];
      if (typeof text === 'string' && text.trim()) entry.recoveryRhythm = text;
    }
  }
  const skipped = skips.day === plan.day ? skips.ids : [];
  const onSwap = (id: string, skip: boolean) => setSkips(previous => {
    const ids = previous.day === plan.day ? previous.ids.filter(key => key !== id) : [];
    return { day: plan.day, ids: skip ? [...ids, id] : ids };
  });
  const rawOpenEntries = scheduledEntries.filter(e => e.candidate.state !== 'completed');
  const recommendations = rawOpenEntries.filter(e => offline || e.isProtected || !skipped.includes(e.candidate.id));
  const swappedOut = recommendations.length < rawOpenEntries.length;
  if (swappedOut) {
    const taken = new Set([...scheduledEntries, ...(plan.manualItems ?? [])].map(entry => entry.candidate.id));
    for (const candidate of plan.alternatives) {
      if (recommendations.length >= rawOpenEntries.length) break;
      if (!candidate.open || candidate.state || skipped.includes(candidate.id) || taken.has(candidate.id)) continue;
      recommendations.push({ candidate, why: [], actions: [], isProtected: false });
      taken.add(candidate.id);
    }
  }
  const partitionedOffline = offline ? partitionOfflineEntries(rawOpenEntries, cachedOfflineKeys) : null;
  const openEntries = partitionedOffline ? [...partitionedOffline.ready, ...partitionedOffline.onlineOnly] : recommendations;
  const isOfflineUnavailable = (entry: ScheduledEntry) => offline && !isEntryOfflineReady(entry, cachedOfflineKeys);
  const doneEntries = scheduledEntries.filter(e => e.candidate.state === 'completed');
  const hasScheduledVocab = openEntries.some(e => e.candidate.open?.kind === 'vocab');
  const todayMemorize = memorizeActive ? summarizeTodayMemorize(memorizeOverview, hasScheduledVocab) : null;
  const activeDay = !plan.resting;
  const resumeSnapshot = !quietExtras ? (reentry ?? plan.reentry ?? null) : null;
  const reentryPlan = !quietExtras && plan.reentryPlan?.triggered ? plan.reentryPlan : null;
  const manualItems = examReadOnly ? [] : plan.manualItems ?? [];
  const autopsy =
    plan.postExamAutopsy?.originals?.length && plan.postExamAutopsy.state === 'window' &&
    (!offline || Date.parse(plan.postExamAutopsy.windowEndsAt ?? '') >= Date.now())
      ? plan.postExamAutopsy : null;

  const focusKind = reentryPlan ? 'reentry' : resumeSnapshot ? 'resume' : !activeDay ? 'none'
    : inPostExam ? 'recovery' : activeRoom && !quietExtras ? 'room'
    : openEntries.length > 0 ? 'task' : todayMemorize ? 'memorize' : 'none';

  const remainingEntries = focusKind === 'task' ? openEntries.slice(1) : openEntries;
  const showMemorizeInList = !reentryPlan && focusKind !== 'memorize' && activeDay && Boolean(todayMemorize);
  const readyLimit = reentryPlan ? 0 : showMemorizeInList ? 1 : 2;
  const visibleReadyEntries = remainingEntries.slice(0, readyLimit);
  const overflowReadyEntries: ScheduledEntry[] = [
    ...remainingEntries.slice(readyLimit),
    ...manualItems.map(i => ({ ...i, isProtected: false })),
  ];
  const currentConflict = conflictActivity && allPlanCandidates(plan).find(c => c.id === conflictActivity.id);
  const conflictOpen = !loading && (currentConflict?.open ?? (conflictActivity?.pendingCorrection ? null : conflictActivity?.open));
  const conflictHref = conflictOpen && openLink(conflictOpen, mode, duration, currentConflict?.pendingCorrection?.itemAttempts?.[0]);
  const tasksById = new Map([...plan.protectedItems, ...plan.items.map(i => i.candidate)].map(c => [c.id, c.title]));
  const locks = plan.rules.filter(r => r.data.kind === 'lock' && r.data.date === plan.day && !(r.data as ExtendedRulePayload).warmup);
  const examRules = plan.rules.filter(r => r.data.kind === 'exam');
  const nextExam = plan.examSchedule?.next ?? null;
  const upcomingExamNote = nextExam
    ? nextExam.daysToExam === 0 ? ` · 今日${nextExam.title || '考试'}` : ` · 距${nextExam.title || '考试'} ${nextExam.daysToExam} 天`
    : '';
  const preview = plan.tomorrowWarmup;
  const focus = focusKind === 'task' ? openEntries[0]?.candidate : undefined;
  const warmup = preview?.state === 'locked' ? preview : (preview?.suggestions ?? (preview ? [preview] : []))
    .find(s => !focus || s.activityId !== focus.id || (s.open && (s.open.id !== focus.open?.id ||
      s.open.kind !== focus.open.kind || s.open.rev !== focus.open.rev)));
  const existingWarmupRule = warmup ? findRule('lock', d => d.warmup?.timeZone === warmup.timeZone) : undefined;
  const showWarmup = Boolean(warmup && (warmup.state === 'locked' ||
    (warmup.state === 'suggested' && !inPostExam && !plan.examTaper && !dismissed.warmup)));
  const losses = inPostExam && autopsy?.exposure === 'consented' ? plan.examLossAttribution : undefined;
  const plannedConcessions = losses?.plannedConcessions ?? [];
  const unexpectedGaps = losses?.unexpectedGaps ?? [];
  const showPostExamCard = inPostExam || Boolean(autopsy);
  const alternateChoices = examReadOnly ? [] : plan.alternatives.filter(c => c.open && !tasksById.has(c.id));
  const unknownItems = plan.overview?.unknown?.filter(Boolean) ?? [];
  const signOff = !dismissed.signOff && plan.signOffCard?.visible ? plan.signOffCard : null;
  const signoffVisible = Boolean(signOff && activeDay);

  const swapRecommendation = offline || roamActive ? undefined : onSwap;
  const taskSharedProps = {
    mode, duration, roamActive, issuingConceptId: issue.conceptId, conceptIssueError: issue.error,
    onOpenStrategy: openStrategy, onStartConceptPractice: startConceptPractice,
    onOpenPack: (ref: ActivityRef) => void openPackActivity(ref), onNavigate,
  };
  const renderReadyItems = (entries: readonly ScheduledEntry[]) =>
    entries.map(entry => (
      <ReadyTaskItem key={entry.candidate.id} entry={entry} offlineUnavailable={isOfflineUnavailable(entry)} {...taskSharedProps}
        onSwap={openEntries.includes(entry) ? swapRecommendation : undefined} />
    ));
  const renderReadyDisclosure = (entries: readonly ScheduledEntry[], summary: string, ariaLabel: string) =>
    entries.length > 0 && (
      <Disclosure variant="inline" summary={summary}>
        <SegmentedList ariaLabel={ariaLabel}>{renderReadyItems(entries)}</SegmentedList>
      </Disclosure>
    );

  return (
    <section className="tv2" aria-busy={loading} aria-label="今天" data-offline={offline ? 'true' : undefined}>
      <header className="tv2-bar">
        <div className="tv2-bar-title">
          <h1>今天</h1>
          <span className="tv2-muted tnum">
            {formatDayLabel(plan.day)}{plan.totalMinutes > 0 && ` · 约 ${plan.totalMinutes} 分钟`}{upcomingExamNote}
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
      {reentryPlan && <TodayReentryCard reentryPlan={reentryPlan} offline={offline} onNavigate={onNavigate} />}

      {!quietExtras && !reentryPlan && plan.firstLessonReview && activeDay && !offline && !roamActive && (
        <div className="tv2-focus-actions">
          <p className="tv2-muted">「{plan.firstLessonReview.title}」 · {plan.firstLessonReview.prompt}</p>
          <Button variant="text" size="sm" href={roomPath(plan.firstLessonReview.classroomId)} onNavigate={onNavigate}>
            回看微课
          </Button>
        </div>
      )}

      {weekArc?.day4 && !plan.resting && (
        <div className="tv2-focus-actions" data-first-week="day4" role="status">
          <p className="tv2-muted">
            {standardRhythmRule ? weekArc.day4.override.standardLine : weekArc.day4.quietLine}
          </p>
          {standardRhythmRule ? (
            <Button variant="text" size="sm" disabled={locked} onClick={() => clearRule(standardRhythmRule)}>
              恢复前三天节律
            </Button>
          ) : (
            <Button variant="text" size="sm" disabled={locked} onClick={keepStandardRhythm}>
              {weekArc.day4.override.label}
            </Button>
          )}
        </div>
      )}

      {!quietExtras && plan.roamMode?.suggested && !roamActive && (
        <Banner tone="sage" action={<Button variant="text" size="sm" disabled={locked} onClick={toggleRoamMode}>一键切到只听不考</Button>}>
          根据你近期的学习节奏，今天切到「只听不考」漫游模式会更省力。
        </Banner>
      )}
      {offline && cachedSavedAt && (
        <Banner tone="info">你正在离线学习，可以先做排在前面的练习。作答和笔记照片会先保存在本机，联网后再同步。</Banner>
      )}
      {queuedNotice && <Banner tone="info">{queuedNotice}</Banner>}
      {mutationError && (
        <Banner
          tone="danger"
          action={conflictHref ? <Button variant="text" size="sm" onClick={() => navigateTo(conflictHref)}>打开行动</Button> : undefined}
        >
          {conflictActivity && `「${conflictActivity.title}」 · `}{mutationError}
        </Banner>
      )}
      {(authoring.busy || issue.conceptId !== '') && (
        <DurableJobProgressBar
          job={{ status: 'running', stage: 'thinking', error: null }}
          stageLabels={{ thinking: authoring.busy ? '正在按你的薄弱点组卷…' : '正在抽取概念练习…' }}
          compact
        />
      )}

      {signoffVisible && signOff && (
        <QuietStatusCard
          className="tv2-signoff" ariaLabel="今日安心收工"
          body={
            <div className="tv2-signoff-copy">
              <strong>{signOff.line1}</strong>
              <p className="tv2-muted">{signOff.line2}</p>
              {signOff.hintLine && <p className="tv2-muted">{signOff.hintLine}</p>}
            </div>
          }
          actions={<>
            {plan.actions.includes('rest') && <Button variant="tonal" size="sm" disabled={locked} onClick={restToday}>今天就到这里</Button>}
            <Button variant="text" size="sm" onClick={() => setDismissed(d => ({ ...d, signOff: true }))}>再看一会儿</Button>
          </>}
        />
      )}

      {friction && (
        <QuietStatusCard
          className="tv2-friction" ariaLabel="温和接手建议" chips={<Chip tone="sage">已暂停加题 · 不记错题账</Chip>}
          body={<p className="tv2-focus-why">看起来今天状态有点卡顿，先不再额外加题。要不要让同伴接手一半，陪你轻松把这一段走完？</p>}
          actions={<>
            <Button variant="filled" size="sm" onClick={() => {
              const topic = friction.focusTopic || openEntries[0]?.candidate.title || '今天的任务';
              handoffToCompanion(`同伴接手半程 · ${topic}`, `我今天在「${topic}」有点卡顿，请你先帮我接手前半程思路，我们拆成很小的一步一起慢慢过，不用考我。`, topic);
            }}>让同伴接手半程</Button>
            {!roamActive && <Button variant="tonal" size="sm" disabled={locked} onClick={toggleRoamMode}>切到只听不考</Button>}
            <Button variant="text" size="sm" onClick={() => setFriction(null)}>我自己继续</Button>
          </>}
        />
      )}

      <div className="tv2-body m3-calm-crossfade" data-roam={roamActive ? 'true' : 'false'}>
        {!quietExtras && !offline && <OvernightDigestNote onNavigate={onNavigate} />}
        {quietExam && (stableTopics.length > 0 || quietExam.pocketTopics.length > 0) && (
          <QuietStatusCard ariaLabel="考前稳盘" title="考前安心看一眼" body={<>
            {stableTopics.length > 0 && <p>已经稳住：{stableTopics.join('、')}</p>}
            {quietExam.pocketTopics.length > 0 && <p>留神这几处：{quietExam.pocketTopics.join('、')}</p>}
          </>} />
        )}
        {!examReadOnly && !plan.resting && !inPostExam && <ExamTaperSection
          plan={plan} evening={evening} offline={offline}
          mode={mode} {...(duration ? { duration } : {})} {...(onNavigate ? { onNavigate } : {})}
          onFocusToday={() => todayBodyFocus.current?.focus()}
        />}
        <div tabIndex={-1} ref={todayBodyFocus} className="tv2-today-focus-anchor" aria-hidden="true" />
        {plan.rollingLoad?.state === 'compressed' && (
        <Banner
          tone="sage"
          action={
            <Button
              variant="text"
              size="sm"
              disabled={locked || offline}
              onClick={() => {
                const next = new URLSearchParams(location.search);
                next.set('intensity', 'normal');
                navigateTo(`${location.pathname}?${next.toString()}`);
              }}
            >
              {plan.rollingLoad.resumeLabel ?? '按正常强度来'}
            </Button>
          }
        >
          {plan.rollingLoad.headline}
        </Banner>
      )}
        {plan.resting ? (
          <QuietStatusCard
            ariaLabel="今天休息" title={restRule ? '今晚先休息' : '今天安心休息'}
            body={<p className="tv2-focus-why">{restRule ? '今天已标记为休息，不会计入任何欠账。' : plan.budgetBasis || '今天已按你的学习规则设为休息日，不会计入任何欠账。'}</p>}
            actions={<>
              <Button variant="tonal" href="/textbooks" onNavigate={onNavigate}>临时想翻 5 分钟</Button>
              {restRule
                ? <Button variant="text" disabled={locked} onClick={() => clearRule(restRule)}>恢复今天的安排</Button>
                : <Button variant="text" href="/me?section=memory" onNavigate={onNavigate}>查看或调整学习规则</Button>}
            </>}
          />
        ) : (
          <>
            {showPostExamCard && (
              <PostExamRecoveryCard
                originals={autopsy?.originals ?? []} correction={unexpectedGaps.length ? autopsy?.correction : null} offline={offline}
                plannedConcessions={plannedConcessions} unexpectedGaps={unexpectedGaps} onOpenCorrection={navigateTo}
              />
            )}
            {pack.active && (
              <OfflinePackCard
                pack={pack.active} submitting={pack.submitting} queuedOffline={pack.queued} result={pack.result}
                onSubmit={choice => void submitPackChoice(choice)}
                onClose={() => setPack({ active: null, submitting: false, queued: false, result: null })}
              />
            )}
            {focusKind === 'resume' && resumeSnapshot && (
              <ResumeCard snapshot={resumeSnapshot} onFocusDraft={onFocusDraft} onNavigate={onNavigate} />
            )}
            {focusKind === 'room' && activeRoom && <FocusRoomCard room={activeRoom} onNavigate={onNavigate} />}
            {focusKind === 'task' && openEntries[0] && (
              <FocusTaskCard
                entry={openEntries[0]} onSwap={swapRecommendation}
                offlineUnavailable={isOfflineUnavailable(openEntries[0])}
                {...taskSharedProps}
                onSignalFriction={c => recordLocalFriction(c.title)}
              />
            )}
            {focusKind === 'memorize' && todayMemorize && (
              <ReadyMemorizeItem summary={todayMemorize} featured onNavigate={onNavigate} />
            )}
            {!quietExtras && !reentryPlan && plan.shadowWarmup && (
              <Button variant="text" size="sm" href={plan.shadowWarmup.href} onNavigate={onNavigate}>回听上次跟读的那句话</Button>
            )}
            {(showMemorizeInList || visibleReadyEntries.length > 0) && (
              <section className="tv2-section" aria-label="备好任务">
                <div className="tv2-section-head"><h2>{roamActive ? '今天只听不考 · 轻浏览' : '接下来备好了'}</h2></div>
                <SegmentedList ariaLabel="备好任务列表">
                  {showMemorizeInList && todayMemorize && <ReadyMemorizeItem summary={todayMemorize} onNavigate={onNavigate} />}
                  {renderReadyItems(visibleReadyEntries)}
                </SegmentedList>
              </section>
            )}
            {renderReadyDisclosure(overflowReadyEntries, manualItems.length ? '继续做' : '更多备选任务', '更多备选任务')}
            {!quietExtras && !offline && !reentryPlan && posttests}
            {renderReadyDisclosure(doneEntries, `今天已完成 ${doneEntries.length} 项`, '已完成任务')}
          </>
        )}
        {swappedOut && focusKind === 'none' && (
          <p className="tv2-muted" role="status">暂时没有下一项推荐，今天可以先歇一歇。</p>
        )}
        {!quietExtras && !swappedOut && ((emptyLibrary && plan.goal) ||
          (!plan.resting && focusKind === 'none' && !manualItems.length && !doneEntries.length && !plan.examTaper)) && (
          <TodayEmptyStart
            postExamRecovery={plan.campaign === 'recovery'}
            emptyLibrary={emptyLibrary} hasGoal={Boolean(plan.goal)} goalText={plan.goal?.text ?? null} roamActive={roamActive}
            expiredWindowLabel={formatExpiredWindowLabel(plan)} authoringToday={authoring.busy}
            authoringTodayError={authoring.error} onAuthorTodayPaper={authorTodayPaper}
            hasModel={hasModel} onOpenSettings={onOpenSettings}
            onLibrarySaved={() => {
              onLibrarySaved?.();
              reload();
            }}
            onNavigate={onNavigate} navigateTo={navigateTo}
          />
        )}

        {showWarmup && warmup && (
          <TomorrowWarmupCard
            warmup={warmup} locked={locked} canUnlock={Boolean(existingWarmupRule)}
            onLock={() => {
              if (!warmup.activityId || !warmup.open) return;
              applyRule(
                { kind: 'lock', date: warmup.day, activityId: warmup.activityId, warmup: { timeZone: warmup.timeZone, open: warmup.open } },
                existingWarmupRule,
              );
            }}
            onUnlock={existingWarmupRule ? () => clearRule(existingWarmupRule) : undefined}
            onDismiss={() => setDismissed(d => ({ ...d, warmup: true }))}
          />
        )}

        <TodayCoPilotPanel
          day={plan.day} timeZone={timeZone} offline={offline} preClassHook={plan.preClassHook ?? null}
          examQuiet={quietExtras}
          {...(plan.schoolPulse !== undefined && { schoolPulse: plan.schoolPulse })}
          {...(plan.homeworkTriage ? { homeworkTriage: plan.homeworkTriage } : {})}
          schoolStorm={plan.schoolStorm ?? null} schoolRules={plan.rules}
          onRetractSchoolRule={clearRule} locked={locked} onPlanChanged={reload} onCompanionHandoff={handoffToCompanion}
        />
        {weekArc?.day7 && (
          <section className="tv2-section" aria-label="首周真实证据">
            <p className="tv2-muted">{weekArc.day7.sentence}</p>
            <div className="tv2-focus-actions">
              {weekArc.day7.evidence.map((item, index) => (
                <a key={`${item.href}:${index}`} className="tv2-inline-link" href={item.href}>{item.label}</a>
              ))}
            </div>
          </section>
        )}
      </div>

      {activeDay && (
        <TodayArrangementPanel
          day={plan.day} summary={plan.assumedMinutes ? `${plan.budgetBasis} · 调整今日安排` : '调整今日安排'}
          locks={locks} exams={examRules} tasksById={tasksById}
          adjustableEntries={[...rawOpenEntries.filter(e => !e.isProtected), ...manualItems]}
          alternateChoices={alternateChoices}
          planActions={signoffVisible ? plan.actions.filter(a => a !== 'rest') : plan.actions} locked={locked}
          defaultOpen={new URLSearchParams(location.search).has('adjust')} onApplyRule={applyRule}
          onPromptExamSchedule={() => handoffToCompanion('登记考试日程', '帮我登记一场考试并调整近期学习节奏：', '考试日程')}
        />
      )}

      {!quietExtras && !reentryPlan && unknownItems.length > 0 && (
        <p className="tv2-unknown-line">
          还不确定掌握情况：{unknownItems.slice(0, 2).join('、')}
          {unknownItems.length > 2 ? ` 等 ${unknownItems.length} 项` : ''} · 有空顺手摸底即可
        </p>
      )}
    </section>
  );
}

export default TodaySurface;
