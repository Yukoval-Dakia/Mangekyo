import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { api, ApiError, authorIqdbQuestions, describeAuthoringError, issueGraphQuickPaper, remember, remembered, requestId, type AuthoringUiError } from '../api';
import { navigateHref } from '../shared/safe-navigation';
import { isRecord, readNumber, safeParseJson } from '../shared/safe-values';
import { observedDeletionWatermark, subscribeDeletionWatermark } from '../deletion-watermark';
import { todayParams, type Duration } from '../today-pack';
import { fetchMemorize, type Overview } from '../memorize/api';
import { subscribeSourceRechecks } from '../memorize/source-rechecks';
import { nextIsoDay } from '../shared/format-time';
import { INBOX_REFRESH, useInbox } from '../inbox/inbox-model';
import { Banner, Button, Chip, ConnectedGroup, Disclosure, EmptyState, LoadingIndicator, SegmentedList, SurfaceCard, type ConnectedOption } from '../ui';
import { FocusRoomCard, FocusTaskCard, ReadyMemorizeItem, ReadyTaskItem, ResumeCard, TodayEmptyStart } from './TodayTasks';
import {
  formatDayLabel, isConceptCandidate, kindLabel,
  type ActiveRoom, type CandidateKind, type CompanionCitation, type Confirmable, type GoalStatus,
  type HandoffItem, type NightHandoff, type PendingOperation, type PlanRulePayload, type RuleAction,
  type ScheduledEntry, type StoredRule, type TodayCandidate, type TodayMode, type TodayPlanItem, type TodayPlanV2, type TodaySurfaceProps,
} from './today-types';
import './today-v2.css';

const InboxSheet = lazy(() => import('../inbox/InboxPage').then((m) => ({ default: m.InboxSheet })));

export {
  kindLabel,
  type CandidateKind, type CompanionCitation, type Confirmable, type GoalStatus, type HandoffItem,
  type NightHandoff, type PlanRulePayload, type RuleAction, type StoredRule, type TodayCandidate,
  type TodayMode, type TodayPlanItem, type TodayPlanV2, type TodaySurfaceProps,
};

type CachedTodayPlan = { plan: TodayPlanV2; savedAt: string; deletionWatermark: string };
const TODAY_CACHE_KEY = 'today-plan-cache';

const isValidTodayPlan = (value: unknown): value is TodayPlanV2 =>
  isRecord(value) && Array.isArray(value.items) && Array.isArray(value.protectedItems) &&
  Array.isArray(value.rules) && Array.isArray(value.alternatives) && Number.isFinite(value.totalMinutes);

function readCachedTodayPlan(): CachedTodayPlan | null {
  const saved = safeParseJson<unknown>(remembered(TODAY_CACHE_KEY));
  if (!isRecord(saved) || typeof saved.savedAt !== 'string' || typeof saved.deletionWatermark !== 'string' || !isValidTodayPlan(saved.plan)) return null;
  if (saved.deletionWatermark !== observedDeletionWatermark()) { remember(TODAY_CACHE_KEY, null); return null; }
  return saved as CachedTodayPlan;
}
const saveCachedTodayPlan = (plan: TodayPlanV2) =>
  remember(TODAY_CACHE_KEY, JSON.stringify({ plan, savedAt: new Date().toISOString(), deletionWatermark: observedDeletionWatermark() }));

function readPendingOperation(): PendingOperation | null {
  const saved = safeParseJson<unknown>(remembered('today-pending-rule'));
  return isRecord(saved) && (saved.path === '/today/rules' || saved.path === '/today/goal') && typeof saved.requestId === 'string' && isRecord(saved.payload)
    ? (saved as PendingOperation) : null;
}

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
    .filter(
      (data): data is PlanRulePayload & { start: number; end: number } =>
        data.kind === 'window' &&
        (data.weekday === null || data.weekday === undefined || data.weekday === weekday) &&
        typeof data.start === 'number' &&
        typeof data.end === 'number' &&
        data.end > data.start,
    )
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

export function TodaySurface({ mode = 'any', duration, reentry, onNavigate, onFocusDraft, onOpenOnboarding, emptyLibrary }: TodaySurfaceProps) {
  const [plan, setPlan] = useState<TodayPlanV2 | null>(null);
  const [error, setError] = useState('');
  const [offline, setOffline] = useState(false);
  const [cachedSavedAt, setCachedSavedAt] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [reloadTick, setReloadTick] = useState(0);
  const [mutationError, setMutationError] = useState('');
  const [activeRoom, setActiveRoom] = useState<ActiveRoom | null>(null);
  const [issuingConceptId, setIssuingConceptId] = useState('');
  const [conceptIssueError, setConceptIssueError] = useState<{ conceptId: string; message: string } | null>(null);
  const [authoringToday, setAuthoringToday] = useState(false);
  const [authoringTodayError, setAuthoringTodayError] = useState<AuthoringUiError | null>(null);
  const [inboxOpen, setInboxOpen] = useState(false);
  const inbox = useInbox('/today');
  const busyLockRef = useRef(false);
  const issuingConceptLockRef = useRef(false);
  const quickPaperRequestIdsRef = useRef(new Map<string, string>());
  const authoringTodayLockRef = useRef(false);
  const lastVisitRef = useRef(remembered('today-last-open'));
  const [pendingOperation, setPendingOperation] = useState<PendingOperation | null>(readPendingOperation);

  useEffect(() => {
    const refreshOnResume = () => { if (!document.hidden) setReloadTick((c) => c + 1); };
    window.addEventListener('online', refreshOnResume);
    document.addEventListener('visibilitychange', refreshOnResume);
    const unsub = subscribeDeletionWatermark(() => {
      if (!readCachedTodayPlan()) setCachedSavedAt((prev) => { if (prev) setPlan(null); return null; });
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
    params.set('timeZone', Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
    if (lastVisitRef.current) params.set('lastOpenedAt', lastVisitRef.current);
    if (new URLSearchParams(location.search).get('debugPack') === '1') params.set('debugPack', '1');
    if (!navigator.onLine) {
      const cached = readCachedTodayPlan();
      setPlan(cached?.plan ?? null); setCachedSavedAt(cached?.savedAt ?? null);
      setOffline(true); setError(''); setLoading(false);
      return;
    }
    setLoading(true); setError('');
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
        setOffline(false); setCachedSavedAt(null); setPlan(normalized); saveCachedTodayPlan(normalized);
        if (typeof value.openedAt === 'string') remember('today-last-open', value.openedAt);
      })
      .catch((failure) => {
        if (controller.signal.aborted) return;
        const cached = !navigator.onLine || !(failure instanceof ApiError) ? readCachedTodayPlan() : null;
        if (cached) { setPlan(cached.plan); setCachedSavedAt(cached.savedAt); setOffline(true); setError(''); return; }
        setPlan(null); setCachedSavedAt(null); setOffline(failure instanceof TypeError || !navigator.onLine);
        setError(failure instanceof ApiError && failure.status !== 404 ? failure.message : '暂时读不到今天的安排。');
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [mode, duration, reloadTick]);

  async function commitOperation(operation: PendingOperation) {
    if (busy || busyLockRef.current) return;
    busyLockRef.current = true; setBusy(true); setMutationError('');
    setPendingOperation(operation); remember('today-pending-rule', JSON.stringify(operation));
    const clearPending = () => { setPendingOperation(null); remember('today-pending-rule', null); };
    try {
      await api(operation.path, { method: 'POST', body: { ...operation.payload, requestId: operation.requestId } });
      clearPending(); setReloadTick((c) => c + 1); window.dispatchEvent(new Event(INBOX_REFRESH));
    } catch (failure) {
      if (failure instanceof ApiError && failure.status >= 400 && failure.status < 500) {
        clearPending(); setReloadTick((c) => c + 1); setMutationError(failure.message + ' 请核对最新安排。');
      } else setMutationError('结果尚未确认，可用原请求继续核对。');
    } finally { busyLockRef.current = false; setBusy(false); }
  }

  const memorizeActive = Boolean(plan && !plan.paused && !plan.resting);
  const memorizeOverview = useMemorizeOverview(memorizeActive);

  if (loading && !plan) return <section className="tv2" aria-busy="true" aria-label="今天"><LoadingIndicator label="正在整理今天的安排…" /></section>;
  if (!plan) {
    return (
      <section className="tv2" aria-label="今天">
        <EmptyState
          title={offline ? '当前处于离线状态' : '暂时读不到今天的安排'}
          description={offline ? '连网后会自动刷新，也可以先交入一份讲义或试卷。' : error}
          action={!offline ? <Button variant="filled" onClick={() => setReloadTick((c) => c + 1)}>重新读取</Button> : undefined}
        />
      </section>
    );
  }

  const locked = busy || loading || offline || !!pendingOperation;
  const restRule = plan.rules.find((r) => r.data.kind === 'rest' && r.data.date === plan.day);
  const applyRule = (data: PlanRulePayload | null, rule?: StoredRule) =>
    void commitOperation({ path: '/today/rules', requestId: requestId(), payload: { ...(rule && { id: rule.id }), expectedRev: rule?.rev ?? null, data } });
  const navigateTo = (target: string) => navigateHref(target, onNavigate);

  async function startReentryProbe(conceptId: string, count = 1) {
    if (!conceptId || issuingConceptId || issuingConceptLockRef.current) return;
    issuingConceptLockRef.current = true; setIssuingConceptId(conceptId); setConceptIssueError(null);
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
    if (candidate.open && count > 0) void startReentryProbe(candidate.open.id, Math.min(count, 5));
  }

  async function authorTodayPaper() {
    if (authoringToday || authoringTodayLockRef.current) return;
    const concept = [...plan!.protectedItems, ...plan!.items.map((item) => item.candidate)].find(isConceptCandidate)?.open?.id;
    authoringTodayLockRef.current = true; setAuthoringToday(true); setAuthoringTodayError(null);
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

  const resumeSnapshot = !plan.paused && !plan.resting ? (reentry ?? plan.reentry ?? null) : null;
  const showReentryPlan = Boolean(plan.reentryPlan?.triggered && !plan.paused && !plan.resting);
  const focusKind = showReentryPlan ? 'reentryPlan'
    : resumeSnapshot ? 'resume'
      : activeRoom && !plan.paused && !plan.resting ? 'room'
        : openEntries.length > 0 && !plan.paused && !plan.resting ? 'task'
          : personalCount > 0 && !plan.paused && !plan.resting ? 'memorize'
            : 'none';

  const remainingEntries = focusKind === 'task' ? openEntries.slice(1) : openEntries;
  const showMemorizeInList = focusKind !== 'memorize' && !plan.paused && !plan.resting && personalCount > 0;
  const readyTaskLimit = showMemorizeInList ? 1 : 2;
  const visibleReadyEntries = remainingEntries.slice(0, readyTaskLimit);
  const overflowReadyEntries = remainingEntries.slice(readyTaskLimit);
  const tasksById = new Map(scheduledEntries.map(({ candidate }) => [candidate.id, candidate.title]));
  const locks = plan.rules.filter((r) => r.data.kind === 'lock' && r.data.date === plan.day);
  const alternateChoices = plan.alternatives.filter((c) => c.open && !tasksById.has(c.id));
  const unknownItems = plan.overview?.unknown?.filter(Boolean) ?? [];

  return (
    <section className="tv2" aria-busy={loading} aria-label="今天">
      <header className="tv2-bar">
        <div className="tv2-bar-title">
          <h1>今天</h1>
          <span className="tv2-muted tnum">{formatDayLabel(plan.day)}{plan.totalMinutes > 0 && ` · 约 ${plan.totalMinutes} 分钟`}</span>
        </div>
        <ConnectedGroup options={FILTER_OPTIONS} value={activeFilterKey(mode, duration)} onNavigate={onNavigate} ariaLabel="按可用时间筛选" />
      </header>

      {offline && cachedSavedAt && <Banner tone="info">离线模式 · 展示上次同步的安排（仍可进入已缓存练习并离线排队提交）</Banner>}
      {inbox.items.length > 0 && (
        <Banner tone="amber" action={<Button variant="tonal" size="sm" onClick={() => setInboxOpen(true)}>查看处理</Button>}>
          有 {inbox.items.length} 项需要你拿主意
        </Banner>
      )}
      {mutationError && <Banner tone="danger">{mutationError}</Banner>}
      {pendingOperation && !offline && (
        <Banner tone="amber" action={<Button variant="tonal" size="sm" disabled={busy} onClick={() => void commitOperation(pendingOperation)}>核对安排</Button>}>
          上一次安排调整尚未确认，可以用原请求继续核对。
        </Banner>
      )}

      {plan.resting ? (
        <SurfaceCard as="section" tone="low" className="tv2-focus" aria-label="今天休息">
          <h2>今晚先休息</h2>
          <p className="tv2-focus-why">今天已标记为休息，不会计入任何欠账。</p>
          {restRule && <div className="tv2-focus-actions"><Button variant="tonal" disabled={locked} onClick={() => applyRule(null, restRule)}>恢复今天的安排</Button></div>}
        </SurfaceCard>
      ) : (
        <>
          {focusKind === 'reentryPlan' && plan.reentryPlan && (() => {
            const rp = plan.reentryPlan, probes = rp.probeItems.slice(0, 3);
            const probeError = probes.some((item) => item.conceptId === conceptIssueError?.conceptId) ? conceptIssueError : null;
            return (
              <SurfaceCard as="section" tone="primary" className="tv2-focus" aria-label="久别回归轻摸底">
                <div className="tv2-focus-chips">
                  <Chip tone="sage">久别回归 · {rp.inactiveDays} 天未练</Chip>
                  {rp.suppressedOverdueCount > 0 && <Chip>已免除 {rp.suppressedOverdueCount} 项逾期</Chip>}
                </div>
                <h2>{rp.headline || '欢迎回来，先做一轮轻摸底'}</h2>
                <p className="tv2-focus-why">{rp.reassuranceMessage || '先用几道轻摸底确认还稳与待回温的知识点，不堆逾期欠账墙。'}</p>
                {probes.length > 0 && (
                  <div className="tv2-focus-actions">
                    {probes.map((probe, idx) => (
                      <Button key={probe.conceptId} variant={idx === 0 ? 'filled' : 'tonal'} size={idx === 0 ? 'md' : 'sm'} loading={issuingConceptId === probe.conceptId} disabled={offline || Boolean(issuingConceptId)} onClick={() => void startReentryProbe(probe.conceptId, 1)}>
                        {idx === 0 ? `开始摸底：${probe.title}` : probe.title}
                      </Button>
                    ))}
                  </div>
                )}
                {probeError && <p className="tv2-error" role="alert">{probeError.message}</p>}
              </SurfaceCard>
            );
          })()}

          {focusKind === 'resume' && resumeSnapshot && <ResumeCard snapshot={resumeSnapshot} onFocusDraft={onFocusDraft} onNavigate={onNavigate} />}
          {focusKind === 'room' && activeRoom && <FocusRoomCard room={activeRoom} onNavigate={onNavigate} />}
          {focusKind === 'task' && openEntries[0] && (
            <FocusTaskCard entry={openEntries[0]} mode={mode} duration={duration} issuingConceptId={issuingConceptId} conceptIssueError={conceptIssueError} onStartConceptPractice={startConceptPractice} onNavigate={onNavigate} />
          )}
          {focusKind === 'memorize' && <ReadyMemorizeItem count={personalCount} minutes={personalMinutes} featured onNavigate={onNavigate} />}

          {(showMemorizeInList || visibleReadyEntries.length > 0) && (
            <section className="tv2-section" aria-label="备好任务">
              <div className="tv2-section-head"><h2>接下来备好了</h2></div>
              <SegmentedList ariaLabel="备好任务列表">
                {showMemorizeInList && <ReadyMemorizeItem count={personalCount} minutes={personalMinutes} onNavigate={onNavigate} />}
                {visibleReadyEntries.map((entry) => (
                  <ReadyTaskItem key={entry.candidate.id} entry={entry} mode={mode} duration={duration} issuingConceptId={issuingConceptId} conceptIssueError={conceptIssueError} onStartConceptPractice={startConceptPractice} onNavigate={onNavigate} />
                ))}
              </SegmentedList>
            </section>
          )}

          {overflowReadyEntries.length > 0 && (
            <Disclosure variant="inline" summary={`还有 ${overflowReadyEntries.length} 项备选任务`}>
              <SegmentedList ariaLabel="更多备选任务">
                {overflowReadyEntries.map((entry) => (
                  <ReadyTaskItem key={entry.candidate.id} entry={entry} mode={mode} duration={duration} issuingConceptId={issuingConceptId} conceptIssueError={conceptIssueError} onStartConceptPractice={startConceptPractice} onNavigate={onNavigate} />
                ))}
              </SegmentedList>
            </Disclosure>
          )}

          {doneEntries.length > 0 && (
            <Disclosure variant="inline" summary={`今天已完成 ${doneEntries.length} 项`}>
              <SegmentedList ariaLabel="已完成任务">
                {doneEntries.map((entry) => (
                  <ReadyTaskItem key={entry.candidate.id} entry={entry} mode={mode} duration={duration} issuingConceptId={issuingConceptId} conceptIssueError={conceptIssueError} onStartConceptPractice={startConceptPractice} onNavigate={onNavigate} />
                ))}
              </SegmentedList>
            </Disclosure>
          )}

          {focusKind === 'none' && doneEntries.length === 0 && !plan.paused && (
            <TodayEmptyStart
              emptyLibrary={emptyLibrary}
              hasGoal={Boolean(plan.goal)}
              expiredWindowLabel={formatExpiredWindowLabel(plan)}
              authoringToday={authoringToday}
              authoringTodayError={authoringTodayError}
              onAuthorTodayPaper={() => void authorTodayPaper()}
              onOpenOnboarding={onOpenOnboarding}
              onNavigate={onNavigate}
              navigateTo={navigateTo}
            />
          )}
        </>
      )}

      {!plan.resting && !plan.paused && (openEntries.length > 0 || locks.length > 0 || plan.actions.includes('rest')) && (
        <Disclosure summary="调整今日安排" variant="list-row" defaultOpen={new URLSearchParams(location.search).has('adjust')}>
          <div className="tv2-arrangement">
            {locks.map((rule) => (
              <div className="tv2-arrangement-row" key={rule.id}>
                <span>{tasksById.get(rule.data.activityId ?? '') ?? '当前不可打开的任务'}</span>
                <Button variant="text" size="sm" disabled={locked} onClick={() => applyRule(null, rule)}>解除锁定</Button>
              </div>
            ))}
            {openEntries.filter((entry) => !entry.isProtected).map(({ candidate, actions }) => (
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

      {inboxOpen && (
        <Suspense fallback={null}>
          <InboxSheet open={inboxOpen} onClose={() => setInboxOpen(false)} inbox={inbox} onNavigate={onNavigate} />
        </Suspense>
      )}
    </section>
  );
}

export default TodaySurface;
