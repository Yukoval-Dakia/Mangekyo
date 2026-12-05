import { useEffect, useRef, useState } from 'react';
import { api, ApiError, authorIqdbQuestions, describeAuthoringError, issueGraphQuickPaper, remember, remembered, requestId, submissionId, type AuthoringUiError } from '../api';
import { navigateHref } from '../shared/safe-navigation';
import { isRecord, readNumber } from '../shared/safe-values';
import { bindDeletionWatermark, observedDeletionWatermark, subscribeDeletionWatermark, synchronizeDeletion } from '../deletion-watermark';
import { clearTodayPlanCache, readGuardedValue, TODAY_PLAN_CACHE_KEY, writeGuardedValue } from '../offline/client-store';
import { enqueue } from '../offline/offline-outbox';
import { fetchMemorize, type Overview } from '../memorize/api';
import { subscribeSourceRechecks } from '../memorize/source-rechecks';
import { nextIsoDay } from '../shared/format-time';
import { citeToCompanionDrawer } from '../shell/AppShell';
import { Banner, Button, CalmEmptyCard, Chip, ConnectedGroup, Disclosure, DurableJobProgressBar, LoadingIndicator, SegmentedList, SurfaceCard, type ConnectedOption } from '../ui';
import { TodayCoPilotPanel } from './TodayCoPilotPanel';
import { ExamTaperSection } from './ExamTaperToday';
import { FocusRoomCard, FocusTaskCard, ReadyMemorizeItem, ReadyTaskItem, ResumeCard, TodayEmptyStart } from './TodayTasks';
import {
  formatDayLabel, isConceptCandidate, openLink, kindLabel, todayParams,
  type ActiveRoom, type CandidateKind, type CompanionCitation, type Confirmable, type Duration, type GoalStatus,
  type HandoffItem, type NightHandoff, type PendingOperation, type PlanRulePayload, type RuleAction,
  type ScheduledEntry, type StoredRule, type TodayCandidate, type TodayMode, type TodayPlanItem, type TodayPlanV2, type TodaySurfaceProps,
} from './today-types';
import './today-v2.css';

export {
  kindLabel,
  type CandidateKind, type CompanionCitation, type Confirmable, type GoalStatus, type HandoffItem,
  type NightHandoff, type PlanRulePayload, type RuleAction, type StoredRule, type TodayCandidate,
  type TodayMode, type TodayPlanItem, type TodayPlanV2, type TodaySurfaceProps,
};

type CachedTodayPlan = { plan: TodayPlanV2; savedAt: string; deletionWatermark: string };
type TodayProjection = TodayPlanV2 & {
  manualItems?: TodayPlanItem[];
  assumedMinutes?: number | null;
  postExamAutopsy?: {
    state: 'none' | 'window' | 'archived'; originalHref: string | null; windowEndsAt: string | null;
    correction: { title: string; href: string } | null;
  } | null;
};
type ReentryConstraintView = { active: boolean; maxExtraItems: number; maxMinutes: number; restOffered: boolean } | null;
type LocalFrictionState = {
  readonly triggered: boolean; readonly action: 'handoff_halfway' | 'none'; readonly message: string | null;
  readonly stopAddingQuestions: boolean; readonly focusTopic: string | null; readonly persistedToMastery: false;
};

const IDLE_FRICTION: LocalFrictionState = {
  triggered: false, action: 'none', message: null, stopAddingQuestions: false, focusTopic: null, persistedToMastery: false,
};

function evaluateLocalFriction(timestamps: readonly number[], explicitTopic?: string): LocalFrictionState {
  const recent = timestamps.filter((t) => Date.now() - t <= 90_000);
  if (!explicitTopic && recent.length < 2) return IDLE_FRICTION;
  return {
    triggered: true, action: 'handoff_halfway', stopAddingQuestions: true, focusTopic: explicitTopic ?? null, persistedToMastery: false,
    message: '看起来今天状态有点卡顿，先不再额外加题。要不要让同伴接手一半，陪你轻松把这一段走完？',
  };
}

const isValidTodayPlan = (value: unknown): value is TodayPlanV2 =>
  isRecord(value) && Array.isArray(value.items) && Array.isArray(value.protectedItems) &&
  Array.isArray(value.rules) && Array.isArray(value.alternatives) && Number.isFinite(value.totalMinutes);

async function readCachedTodayPlan(): Promise<CachedTodayPlan | null> {
  try {
    const saved = await readGuardedValue<unknown>(TODAY_PLAN_CACHE_KEY, observedDeletionWatermark());
    if (!isRecord(saved) || typeof saved.savedAt !== 'string' || typeof saved.deletionWatermark !== 'string' || !isValidTodayPlan(saved.plan)) return null;
    return saved as CachedTodayPlan;
  } catch { return null; }
}

async function saveCachedTodayPlan(plan: TodayPlanV2): Promise<void> {
  const watermark = observedDeletionWatermark();
  await writeGuardedValue<CachedTodayPlan>(TODAY_PLAN_CACHE_KEY, { plan, savedAt: new Date().toISOString(), deletionWatermark: watermark }, watermark);
}

export { clearTodayPlanCache };

type FilterKey = 'all' | '3min' | '15min' | '30min+';
const FILTER_OPTIONS: readonly ConnectedOption<FilterKey>[] = [
  { value: 'all', label: '全部', href: '/today?' + todayParams('any') },
  { value: '3min', label: '3分单手', href: '/today?' + todayParams('one-hand', '3min') },
  { value: '15min', label: '15分', href: '/today?' + todayParams('any', '15min') },
  { value: '30min+', label: '30+', href: '/today?' + todayParams('any', '30min+') },
];

function activeFilterKey(mode: TodayMode, duration: Duration | undefined): FilterKey {
  if (mode === 'one-hand' || duration === '3min' || duration === '5min') return '3min';
  if (duration === '15min') return '15min';
  if (duration === '30min+' || duration === '45min+') return '30min+';
  return 'all';
}

function formatMinuteOfDay(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(1440, Math.round(totalMinutes)));
  return `${String(Math.floor(clamped / 60)).padStart(2, '0')}:${String(clamped % 60).padStart(2, '0')}`;
}

function formatExpiredWindowLabel(plan: TodayPlanV2): string | undefined {
  if (plan.resting || plan.paused || plan.budgetMinutes !== 0 || !plan.goal) return undefined;
  const parsedDay = /^\d{4}-\d{2}-\d{2}$/.test(plan.day) ? new Date(plan.day) : null;
  const weekday = parsedDay && Number.isFinite(parsedDay.getTime()) ? parsedDay.getUTCDay() : new Date().getDay();
  const matching = plan.rules
    .map((rule) => rule.data)
    .filter((data): data is PlanRulePayload & { start: number; end: number } =>
      data.kind === 'window' && (data.weekday === null || data.weekday === undefined || data.weekday === weekday) &&
      typeof data.start === 'number' && typeof data.end === 'number' && data.end > data.start)
    .sort((a, b) => a.start - b.start);
  if (matching.length === 0) return undefined;
  const merged: { start: number; end: number }[] = [];
  for (const w of matching) {
    const prev = merged.at(-1);
    if (prev && w.start <= prev.end) prev.end = Math.max(prev.end, w.end);
    else merged.push({ start: w.start, end: w.end });
  }
  return merged.map((w) => `${formatMinuteOfDay(w.start)}–${formatMinuteOfDay(w.end)}`).join('、');
}

function useMemorizeOverview(enabled: boolean): Overview | undefined {
  const [overview, setOverview] = useState<Overview | undefined>(undefined);
  useEffect(() => {
    if (!enabled) { setOverview(undefined); return; }
    let request: AbortController | undefined;
    const load = () => {
      request?.abort();
      const { signal } = (request = new AbortController());
      void fetchMemorize('/memorize/overview', signal).then((value) => { if (!signal.aborted) setOverview(value); }, () => undefined);
    };
    load();
    const unsubscribe = subscribeSourceRechecks(load);
    return () => { request?.abort(); unsubscribe(); };
  }, [enabled]);
  return overview;
}

export function TodaySurface({ mode = 'any', duration, reentry, onNavigate, onFocusDraft, onOpenOnboarding, onCiteToCompanion, emptyLibrary }: TodaySurfaceProps) {
  const [plan, setPlan] = useState<TodayPlanV2 | null>(null);
  const [error, setError] = useState('');
  const [offline, setOffline] = useState(false);
  const [cachedSavedAt, setCachedSavedAt] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [reloadTick, setReloadTick] = useState(0);
  const [probeOptIn, setProbeOptIn] = useState(() => new URLSearchParams(location.search).get('probe') === '1');
  const [mutationError, setMutationError] = useState('');
  const [conflictActivity, setConflictActivity] = useState<TodayCandidate>();
  const [queuedNotice, setQueuedNotice] = useState('');
  const [activeRoom, setActiveRoom] = useState<ActiveRoom | null>(null);
  const [issuingConceptId, setIssuingConceptId] = useState('');
  const [conceptIssueError, setConceptIssueError] = useState<{ conceptId: string; message: string } | null>(null);
  const [authoringToday, setAuthoringToday] = useState(false);
  const [authoringTodayError, setAuthoringTodayError] = useState<AuthoringUiError | null>(null);
  const [frictionState, setFrictionState] = useState<LocalFrictionState>(IDLE_FRICTION);
  const [signOffDismissed, setSignOffDismissed] = useState(false);
  const busyLockRef = useRef(false);
  const issuingConceptLockRef = useRef(false);
  const quickPaperRequestIdsRef = useRef(new Map<string, string>());
  const authoringTodayLockRef = useRef(false);
  const lastVisitRef = useRef(remembered('today-last-open'));
  const frictionTimestampsRef = useRef<number[]>([]);
  const todayBodyFocus = useRef<HTMLDivElement>(null);
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

  useEffect(() => {
    const refreshOnResume = () => { if (!document.hidden) setReloadTick((c) => c + 1); };
    window.addEventListener('online', refreshOnResume);
    document.addEventListener('visibilitychange', refreshOnResume);
    const unsub = subscribeDeletionWatermark(() => {
      void readCachedTodayPlan().then((cached) => {
        if (!cached) setCachedSavedAt((prev) => { if (prev) setPlan(null); return null; });
      });
      setReloadTick((c) => c + 1);
    });
    return () => { window.removeEventListener('online', refreshOnResume); document.removeEventListener('visibilitychange', refreshOnResume); unsub(); };
  }, []);

  useEffect(() => {
    if (!navigator.onLine) { setActiveRoom(null); return; }
    const controller = new AbortController();
    void api<{ items?: ActiveRoom[] }>('/classrooms?status=active', { signal: controller.signal, cache: 'no-store' })
      .then((value) => {
        if (controller.signal.aborted) return;
        const room = Array.isArray(value?.items) ? value.items.find((i) => i && typeof i.id === 'string' && i.id.length > 0) : undefined;
        setActiveRoom(room ?? null);
      })
      .catch(() => { if (!controller.signal.aborted) setActiveRoom(null); });
    return () => controller.abort();
  }, [reloadTick]);

  useEffect(() => {
    const controller = new AbortController();
    const params = todayParams(mode, duration);
    params.set('timeZone', timeZone);
    if (lastVisitRef.current) params.set('lastOpenedAt', lastVisitRef.current);
    if (probeOptIn) params.set('probe', '1');
    if (frictionState.stopAddingQuestions) params.set('reducedPressure', '1');
    if (new URLSearchParams(location.search).get('debugPack') === '1') params.set('debugPack', '1');
    if (!navigator.onLine) {
      void readCachedTodayPlan().then((cached) => {
        if (controller.signal.aborted) return;
        setPlan(cached?.plan ?? null);
        setCachedSavedAt(cached?.savedAt ?? null);
        setOffline(true);
        setError('');
        setLoading(false);
      });
      return () => controller.abort();
    }
    setLoading(true);
    setError('');
    void api<TodayPlanV2>('/today?' + params, { signal: controller.signal })
      .then((value) => {
        if (controller.signal.aborted) return;
        if (!isValidTodayPlan(value)) throw new Error('今日安排回执不完整。');
        const normalized: TodayPlanV2 = {
          ...value,
          campaign: typeof value.campaign === 'string' ? value.campaign : '',
          conflicts: Array.isArray(value.conflicts) ? value.conflicts : [],
          actions: Array.isArray(value.actions) ? value.actions : [],
          schoolMinutes: readNumber(value.schoolMinutes) ?? 0,
          budgetMinutes: readNumber(value.budgetMinutes) ?? 0,
          budgetBasis: typeof value.budgetBasis === 'string' ? value.budgetBasis : '',
        };
        setOffline(false);
        setCachedSavedAt(null);
        setPlan(normalized);
        void saveCachedTodayPlan(normalized).catch(() => {});
        if (typeof value.openedAt === 'string') remember('today-last-open', value.openedAt);
      })
      .catch(async (failure) => {
        if (controller.signal.aborted) return;
        const cached = !navigator.onLine || !(failure instanceof ApiError) ? await readCachedTodayPlan() : null;
        if (controller.signal.aborted) return;
        if (cached) {
          setPlan(cached.plan);
          setCachedSavedAt(cached.savedAt);
          setOffline(true);
          setError('');
          return;
        }
        setPlan(null);
        setCachedSavedAt(null);
        setOffline(failure instanceof TypeError || !navigator.onLine);
        setError(failure instanceof ApiError && failure.status !== 404 ? failure.message : '暂时读不到今天的安排。');
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [mode, duration, probeOptIn, reloadTick, timeZone, frictionState.stopAddingQuestions]);

  async function commitOperation(operation: PendingOperation) {
    if (busy || busyLockRef.current) return;
    busyLockRef.current = true;
    setBusy(true);
    setMutationError('');
    setConflictActivity(undefined);
    setQueuedNotice('');
    const id = operation.requestId;
    const payload = operation.payload as Record<string, unknown>;
    try {
      if (!navigator.onLine) {
        await enqueue({ kind: 'today-rule', id, path: operation.path, payload });
        setQueuedNotice('已存入本机待发，连网后自动同步。');
        return;
      }
      const deletionWatermark = bindDeletionWatermark(id);
      await api(operation.path, { method: 'POST', body: { ...payload, requestId: id, deletionWatermark } });
      setReloadTick((c) => c + 1);
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409 && failure.code === 'deletion_watermark_stale') {
        void synchronizeDeletion().catch(() => {});
        setReloadTick((c) => c + 1);
        setMutationError('删除状态已变化，已丢弃过期调整并刷新最新安排。');
      } else if (failure instanceof ApiError && failure.status === 409) {
        setReloadTick((c) => c + 1);
        const data = payload.data as PlanRulePayload | null;
        const activityId = data?.activityId ?? plan?.rules.find(rule => rule.id === payload.id)?.data.activityId;
        setConflictActivity([...plan?.protectedItems ?? [], ...plan?.alternatives ?? [],
          ...plan?.items.map(item => item.candidate) ?? []].find(candidate => candidate.id === activityId));
        setMutationError('今日安排已更新，请按最新安排调整。');
      } else {
        setMutationError(failure instanceof ApiError ? failure.message : '调整暂时没有生效，请稍后再试。');
      }
    } finally { busyLockRef.current = false; setBusy(false); }
  }

  function recordLocalFriction(explicitTopic?: string) {
    frictionTimestampsRef.current = [...frictionTimestampsRef.current, Date.now()].slice(-8);
    const next = evaluateLocalFriction(frictionTimestampsRef.current, explicitTopic);
    if (next.triggered) setFrictionState(next);
  }

  function applyRule(data: PlanRulePayload | null, existing?: StoredRule) {
    if (data && (data.kind === 'defer' || data.kind === 'replace')) recordLocalFriction();
    void commitOperation({
      path: '/today/rules',
      payload: existing ? { id: existing.id, expectedRev: existing.rev, data } : { expectedRev: null, data },
      requestId: submissionId(),
    });
  }

  function handoffToCompanion(title: string, text: string, topic?: string) {
    const payload = { title, text, ...(topic ? { topic } : {}) };
    if (onCiteToCompanion) onCiteToCompanion(payload);
    else citeToCompanionDrawer(payload);
  }

  const memorizeActive = Boolean(plan && !plan.paused && !plan.resting && !offline && !plan.roamMode?.active);
  const memorizeOverview = useMemorizeOverview(memorizeActive);

  if (loading && !plan) return <section className="tv2" aria-label="今天"><LoadingIndicator label="正在整理今天的安排…" /></section>;
  if (!plan) {
    return (
      <section className="tv2" aria-label="今天">
        <CalmEmptyCard
          title={offline ? '离线且尚无缓存的今日安排' : error || '暂时读不到今天的安排'}
          description={offline ? '连网后会自动刷新。' : '刷新试试，或直接去交入新材料。'}
          action={<Button variant="tonal" onClick={() => setReloadTick((c) => c + 1)}>重新读取</Button>}
          offlineAction={<Button variant="text" href="/intake" onNavigate={onNavigate}>去交入材料</Button>}
        />
      </section>
    );
  }

  const locked = busy || Boolean(issuingConceptId) || authoringToday;
  const restRule = plan.rules.find((r) => r.data.kind === 'rest' && r.data.date === plan.day);
  const roamRule = plan.rules.find((r) => r.data.kind === 'roam' && r.data.date === plan.day);
  const stormRule = plan.rules.find((r) => r.data.kind === 'storm' && typeof r.data.date === 'string' && r.data.date <= plan.day && (!r.data.until || r.data.until >= plan.day));
  const roamActive = Boolean(plan.roamMode?.active || roamRule || mode === 'roam');
  const navigateTo = (href: string) => navigateHref(href, onNavigate);

  function toggleRoamMode() {
    if (!plan || locked) return;
    if (roamActive) {
      if (roamRule) applyRule(null, roamRule);
      else navigateTo('/today?' + todayParams('any', duration));
      return;
    }
    applyRule({ kind: 'roam', date: plan.day });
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
      const message = failure instanceof ApiError
        ? failure.status === 409 ? '题目或授权刚刚发生变化，组题未完成。请重试。'
          : failure.status === 403 || failure.status === 404 ? '这个概念或关联题目当前无法读取。若已恢复授权，可以重试。'
            : '暂时无法组题，请稍后重试。'
        : '无法连接，组题未完成。请检查网络后重试。';
      setConceptIssueError({ conceptId, message });
    } finally { issuingConceptLockRef.current = false; setIssuingConceptId(''); }
  }

  function startConceptPractice(candidate: TodayCandidate) {
    const count = candidate.linkedQuestionCount ?? 0;
    if (candidate.open && count > 0) void issueConceptPaper(candidate.open.id, Math.min(count, 5));
  }

  async function authorTodayPaper() {
    if (authoringTodayLockRef.current || authoringToday) return;
    authoringTodayLockRef.current = true;
    setAuthoringToday(true);
    setAuthoringTodayError(null);
    const concept = plan?.reentryPlan?.probeItems[0]?.conceptId;
    try {
      const result = await authorIqdbQuestions({ requestId: requestId(), mode: 'concept_gap', ...(concept ? { conceptId: concept } : {}), count: 2, issuePaper: true });
      const href = result.paperHref || (result.paperId ? `/papers/${encodeURIComponent(result.paperId)}` : '');
      if (!href) throw new Error('组卷回执未包含可开练的试卷。');
      const paper = new URL(href, location.origin);
      if (paper.origin !== location.origin || !/^\/papers\/[0-9A-HJKMNP-TV-Z]{26}$/.test(paper.pathname)) throw new Error('组卷入口无效。');
      paper.searchParams.set('from', '/today');
      navigateTo(paper.pathname + paper.search + paper.hash);
    } catch (failure) { setAuthoringTodayError(describeAuthoringError(failure)); }
    finally { authoringTodayLockRef.current = false; setAuthoringToday(false); }
  }

  const scheduledEntries: ScheduledEntry[] = plan.resting ? [] : [
    ...plan.protectedItems.map((candidate) => ({ candidate, why: [], actions: [] as RuleAction[], isProtected: true })),
    ...plan.items.map((item) => ({ ...item, isProtected: false })),
  ];
  const openEntries = scheduledEntries.filter((e) => e.candidate.state !== 'completed');
  const doneEntries = scheduledEntries.filter((e) => e.candidate.state === 'completed');
  const personalCount = memorizeActive ? memorizeOverview?.personal.length ?? 0 : 0;
  const personalMinutes = Math.min(10, Math.max(2, Math.ceil(personalCount / 2)));
  const resumeSnapshot = !plan.paused && !plan.resting ? reentry ?? plan.reentry ?? null : null;
  const reentryPlan = plan.reentryPlan?.triggered && !plan.paused && !plan.resting ? plan.reentryPlan : null;
  const { postExamAutopsy, manualItems = [], assumedMinutes } = plan as TodayProjection;
  const autopsy = postExamAutopsy?.originalHref && postExamAutopsy.state === 'window' && !plan.paused &&
    (!offline || Date.parse(postExamAutopsy.windowEndsAt ?? '') >= Date.now()) ? postExamAutopsy : null;
  const reentryConstraint = ((plan as { reentryConstraint?: ReentryConstraintView }).reentryConstraint ?? null);

  const focusKind = resumeSnapshot ? 'resume'
    : activeRoom && !plan.paused && !plan.resting ? 'room'
      : openEntries.length > 0 && !plan.paused && !plan.resting ? 'task'
        : personalCount > 0 && !plan.paused && !plan.resting ? 'memorize'
          : 'none';

  const remainingEntries = focusKind === 'task' ? openEntries.slice(1) : openEntries;
  const showMemorizeInList = focusKind !== 'memorize' && !plan.paused && !plan.resting && personalCount > 0;
  const readyTaskLimit = showMemorizeInList ? 1 : 2;
  const visibleReadyEntries = remainingEntries.slice(0, readyTaskLimit);
  const overflowReadyEntries: ScheduledEntry[] = [
    ...remainingEntries.slice(readyTaskLimit),
    ...manualItems.map(item => ({ ...item, isProtected: false })),
  ];
  const conflictOpen = !loading && conflictActivity && ([...scheduledEntries.map(entry => entry.candidate),
    ...manualItems.map(item => item.candidate), ...plan.alternatives].find(candidate => candidate.id === conflictActivity.id)?.open ?? conflictActivity.open);
  const tasksById = new Map(scheduledEntries.map(({ candidate }) => [candidate.id, candidate.title]));
  const locks = plan.rules.filter((r) => r.data.kind === 'lock' && r.data.date === plan.day);
  const alternateChoices = plan.alternatives.filter((c) => c.open && !tasksById.has(c.id));
  const unknownItems = plan.overview?.unknown?.filter(Boolean) ?? [];
  const signOff = !signOffDismissed && plan.signOffCard?.visible ? plan.signOffCard : null;

  return (
    <section className="tv2" aria-busy={loading} aria-label="今天">
      <header className="tv2-bar">
        <div className="tv2-bar-title">
          <h1>今天</h1>
          <span className="tv2-muted tnum">
            {formatDayLabel(plan.day)}{plan.totalMinutes > 0 && ` · 约 ${plan.totalMinutes} 分钟`}{roamActive && ' · 只听不考'}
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
      {mutationError && <Banner tone="danger" action={conflictOpen ? (
        <Button variant="text" size="sm" onClick={() => navigateTo(openLink(conflictOpen, mode, duration))}>打开行动</Button>
      ) : undefined}>{conflictActivity && `「${conflictActivity.title}」 · `}{mutationError}</Banner>}
      {(authoringToday || issuingConceptId !== '') && (
        <DurableJobProgressBar job={{ status: 'running', stage: 'thinking', error: null }} stageLabels={{ thinking: authoringToday ? '正在按你的薄弱点组卷…' : '正在抽取概念练习…' }} compact />
      )}

      {signOff && !plan.resting && (
        <SurfaceCard as="section" tone="low" className="tv2-signoff" aria-label="今日安心收工">
          <div className="tv2-signoff-copy">
            <strong>{signOff.line1}</strong>
            <p className="tv2-muted">{signOff.line2}</p>
          </div>
          <div className="tv2-focus-actions">
            {plan.actions.includes('rest') && <Button variant="tonal" size="sm" disabled={locked} onClick={() => applyRule({ kind: 'rest', date: plan.day })}>今天就到这里</Button>}
            <Button variant="text" size="sm" onClick={() => setSignOffDismissed(true)}>再看一会儿</Button>
          </div>
        </SurfaceCard>
      )}

      {frictionState.triggered && (
        <SurfaceCard as="section" tone="low" className="tv2-friction" aria-label="温和接手建议">
          <div className="tv2-focus-chips"><Chip tone="sage">已暂停加题 · 不记错题账</Chip></div>
          <p className="tv2-focus-why">{frictionState.message}</p>
          <div className="tv2-focus-actions">
            <Button
              variant="filled" size="sm"
              onClick={() => {
                const topic = frictionState.focusTopic || openEntries[0]?.candidate.title || '今天的任务';
                handoffToCompanion(`同伴接手半程 · ${topic}`, `我今天在「${topic}」有点卡顿，请你先帮我接手前半程思路，我们拆成很小的一步一起慢慢过，不用考我。`, topic);
              }}
            >
              让同伴接手半程
            </Button>
            {!roamActive && <Button variant="tonal" size="sm" disabled={locked} onClick={toggleRoamMode}>切到只听不考</Button>}
            <Button variant="text" size="sm" onClick={() => setFrictionState(IDLE_FRICTION)}>我自己继续</Button>
          </div>
        </SurfaceCard>
      )}

      <div className="tv2-body m3-calm-crossfade" data-roam={roamActive ? 'true' : 'false'}>
        {/* 考前 72h 渐隐卡与杂念卸载笺内联在常规面板顶部，不吞并口袋小抄/通勤音频/作业清场/风暴保护。 */}
        <ExamTaperSection mode={mode} {...(duration ? { duration } : {})} {...(onNavigate ? { onNavigate } : {})} onFocusToday={() => todayBodyFocus.current?.focus()} />
        <div tabIndex={-1} ref={todayBodyFocus} className="tv2-today-focus-anchor" aria-hidden="true" />
        {plan.resting ? (
          <SurfaceCard as="section" tone="low" className="tv2-focus" aria-label="今天休息">
            <h2>今晚先休息</h2>
            <p className="tv2-focus-why">今天已标记为休息，不会计入任何欠账。</p>
            {restRule && <div className="tv2-focus-actions"><Button variant="tonal" disabled={locked} onClick={() => applyRule(null, restRule)}>恢复今天的安排</Button></div>}
          </SurfaceCard>
        ) : (
          <>
            {reentryPlan && (
              <SurfaceCard as="section" tone="low" className="tv2-reentry-quiet" aria-label="回归概览">
                <div className="tv2-focus-chips">
                  <Chip tone="sage">已稳 {reentryPlan.buckets.likelyStillSolid.length} · 待回温 {reentryPlan.buckets.likelyFaded.length}</Chip>
                  {reentryPlan.suppressedOverdueCount > 0 && <Chip>已自动收起 {reentryPlan.suppressedOverdueCount} 项旧日程</Chip>}
                </div>
                <p className="tv2-muted"><strong>{reentryPlan.headline || '欢迎回来，按今天的状态接着走就行'}</strong> — {reentryConstraint?.active
                  ? `今天只安排至多 1 件 ${reentryConstraint.maxMinutes} 分钟内的小事，其余按真实状态慢慢来；不想做时点「今天就到这里」即可，没有任何欠账。`
                  : reentryPlan.reassuranceMessage}</p>
                {reentryPlan.probeItems.length > 0 && (
                  <Disclosure variant="inline" summary="想顺手轻摸底？">
                    <div className="tv2-focus-actions">
                      {!probeOptIn && <Button variant="text" size="sm" disabled={offline} onClick={() => setProbeOptIn(true)}>切到轻摸底视图</Button>}
                      {reentryPlan.probeItems.slice(0, 3).map((probe) => (
                        <Button key={probe.conceptId} variant="tonal" size="sm" loading={issuingConceptId === probe.conceptId} disabled={offline || Boolean(issuingConceptId)} onClick={() => void issueConceptPaper(probe.conceptId, 1)}>
                          轻摸底：{probe.title}
                        </Button>
                      ))}
                    </div>
                  </Disclosure>
                )}
                {plan.actions.includes('rest') && (
                  <div className="tv2-focus-actions">
                    <Button variant="tonal" size="sm" disabled={locked} onClick={() => applyRule({ kind: 'rest', date: plan.day })}>今天到这里</Button>
                  </div>
                )}
              </SurfaceCard>
            )}

            {autopsy && (
              <SurfaceCard as="section" tone="low" className="tv2-autopsy-calm" aria-label="考后恢复">
                <h2>考后安静恢复</h2>
                <div className="tv2-focus-actions">
                  {autopsy.originalHref && <a className="tonal-button" href={autopsy.originalHref}>打开这次的卷子</a>}
                  {autopsy.correction && <Button variant="tonal" size="sm" disabled={offline}
                    onClick={() => navigateTo(autopsy.correction!.href)}>订正一题</Button>}
                </div>
              </SurfaceCard>
            )}

            {focusKind === 'resume' && resumeSnapshot && <ResumeCard snapshot={resumeSnapshot} onFocusDraft={onFocusDraft} onNavigate={onNavigate} />}
            {focusKind === 'room' && activeRoom && <FocusRoomCard room={activeRoom} onNavigate={onNavigate} />}
            {focusKind === 'task' && openEntries[0] && (
              <FocusTaskCard entry={openEntries[0]} mode={mode} duration={duration} roamActive={roamActive} issuingConceptId={issuingConceptId} conceptIssueError={conceptIssueError} onStartConceptPractice={startConceptPractice} onSignalFriction={(c) => recordLocalFriction(c.title)} onNavigate={onNavigate} />
            )}
            {focusKind === 'memorize' && <ReadyMemorizeItem count={personalCount} minutes={personalMinutes} featured onNavigate={onNavigate} />}

            {(showMemorizeInList || visibleReadyEntries.length > 0) && (
              <section className="tv2-section" aria-label="备好任务">
                <div className="tv2-section-head"><h2>{roamActive ? '今天只听不考 · 轻浏览' : '接下来备好了'}</h2></div>
                <SegmentedList ariaLabel="备好任务列表">
                  {showMemorizeInList && <ReadyMemorizeItem count={personalCount} minutes={personalMinutes} onNavigate={onNavigate} />}
                  {visibleReadyEntries.map((entry) => (
                    <ReadyTaskItem key={entry.candidate.id} entry={entry} mode={mode} duration={duration} roamActive={roamActive} issuingConceptId={issuingConceptId} conceptIssueError={conceptIssueError} onStartConceptPractice={startConceptPractice} onNavigate={onNavigate} />
                  ))}
                </SegmentedList>
              </section>
            )}

            {overflowReadyEntries.length > 0 && (
              <Disclosure variant="inline" summary={manualItems.length ? '继续做' : '更多备选任务'}>
                <SegmentedList ariaLabel="更多备选任务">
                  {overflowReadyEntries.map((entry) => (
                    <ReadyTaskItem key={entry.candidate.id} entry={entry} mode={mode} duration={duration} roamActive={roamActive} issuingConceptId={issuingConceptId} conceptIssueError={conceptIssueError} onStartConceptPractice={startConceptPractice} onNavigate={onNavigate} />
                  ))}
                </SegmentedList>
              </Disclosure>
            )}

            {doneEntries.length > 0 && (
              <Disclosure variant="inline" summary={`今天已完成 ${doneEntries.length} 项`}>
                <SegmentedList ariaLabel="已完成任务">
                  {doneEntries.map((entry) => (
                    <ReadyTaskItem key={entry.candidate.id} entry={entry} mode={mode} duration={duration} roamActive={roamActive} issuingConceptId={issuingConceptId} conceptIssueError={conceptIssueError} onStartConceptPractice={startConceptPractice} onNavigate={onNavigate} />
                  ))}
                </SegmentedList>
              </Disclosure>
            )}

            {focusKind === 'none' && manualItems.length === 0 && doneEntries.length === 0 && !plan.paused && (
              <TodayEmptyStart
                emptyLibrary={emptyLibrary} hasGoal={Boolean(plan.goal)} roamActive={roamActive}
                expiredWindowLabel={formatExpiredWindowLabel(plan)} authoringToday={authoringToday}
                authoringTodayError={authoringTodayError} onAuthorTodayPaper={() => void authorTodayPaper()}
                onOpenOnboarding={onOpenOnboarding} onNavigate={onNavigate} navigateTo={navigateTo}
              />
            )}
          </>
        )}

        {!plan.paused && (
          <TodayCoPilotPanel
            day={plan.day} timeZone={timeZone} offline={offline} preClassHook={plan.preClassHook ?? null}
            {...(plan.homeworkTriage ? { homeworkTriage: plan.homeworkTriage } : {})}
            schoolStorm={plan.schoolStorm ?? null} stormRule={stormRule}
            onRetractStorm={(rule) => applyRule(null, rule)}
            onPlanChanged={() => setReloadTick((c) => c + 1)}
            onCompanionHandoff={handoffToCompanion}
          />
        )}
      </div>

      {!plan.resting && !plan.paused && (openEntries.length > 0 || locks.length > 0 || plan.actions.includes('rest')) && (
        <Disclosure summary={assumedMinutes ? `${plan.budgetBasis} · 调整今日安排` : '调整今日安排'} variant="list-row" defaultOpen={new URLSearchParams(location.search).has('adjust')}>
          <div className="tv2-arrangement">
            {locks.map((rule) => (
              <div className="tv2-arrangement-row" key={rule.id}>
                <span>{tasksById.get(rule.data.activityId ?? '') ?? '当前不可打开的任务'}</span>
                <Button variant="text" size="sm" disabled={locked} onClick={() => applyRule(null, rule)}>解除锁定</Button>
              </div>
            ))}
            {[...openEntries.filter(entry => !entry.isProtected), ...manualItems].map(({ candidate, actions }) => (
              <div className="tv2-arrangement-row" key={candidate.id}>
                <span>{candidate.title}</span>
                {actions.includes('lock') && <Button variant="text" size="sm" disabled={locked} onClick={() => applyRule({ kind: 'lock', activityId: candidate.id, date: plan.day })}>锁定</Button>}
                {actions.includes('defer') && <Button variant="text" size="sm" disabled={locked} onClick={() => applyRule({ kind: 'defer', activityId: candidate.id, until: nextIsoDay(plan.day) })}>推迟到明天</Button>}
                {actions.includes('replace') && alternateChoices.length > 0 && (
                  <select className="tv2-replace-select" aria-label={`替换 ${candidate.title}`} disabled={locked} value="" onChange={(e) => e.target.value && applyRule({ kind: 'replace', activityId: candidate.id, replacementId: e.target.value, date: plan.day })}>
                    <option value="">换一项</option>
                    {alternateChoices.map((opt) => <option key={opt.id} value={opt.id}>{opt.title}</option>)}
                  </select>
                )}
              </div>
            ))}
            {plan.actions.includes('rest') && <Button variant="text" size="sm" disabled={locked} onClick={() => applyRule({ kind: 'rest', date: plan.day })}>今天先休息</Button>}
          </div>
        </Disclosure>
      )}

      {unknownItems.length > 0 && (
        <p className="tv2-unknown-line">
          还不确定掌握情况：{unknownItems.slice(0, 2).join('、')}{unknownItems.length > 2 ? ` 等 ${unknownItems.length} 项` : ''} · 有空顺手摸底即可
        </p>
      )}
    </section>
  );
}

export default TodaySurface;
