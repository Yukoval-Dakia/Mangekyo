import { useEffect, useRef, useState } from 'react';
import {
  api,
  ApiError,
  authorIqdbQuestions,
  describeAuthoringError,
  issueGraphQuickPaper,
  remember,
  remembered,
  requestId,
  type AuthoringUiError,
} from '../api';
import { navigateHref, safeInternalHref } from '../shared/safe-navigation';
import { isRecord, readNumber, safeParseJson } from '../shared/safe-values';
import { observedDeletionWatermark, subscribeDeletionWatermark } from '../deletion-watermark';
import { todayParams, type Duration } from '../today-pack';
import { fetchMemorize, type Overview } from '../memorize/api';
import { subscribeSourceRechecks } from '../memorize/source-rechecks';
import type { AiHandoffItem } from '../shell/aiActivity';
import { useResource } from '../workspace';
import { Disclosure } from '../components/Disclosure';
import { nextIsoDay } from '../shared/format-time';
import { INBOX_REFRESH } from '../inbox/inbox-model';
import { BreathDot, Dot, handleSpaNavigation } from './shared';
import {
  ActivityFeedRow,
  humanHandoffText,
  TodayEmptyStart,
  TodayMemorizeRow,
  TodayRoomRow,
  TodayTaskRow,
} from './TodayTasks';
import {
  formatDayLabel,
  isConceptCandidate,
  kindLabel,
  type ActiveRoom,
  type CandidateKind,
  type CompanionCitation,
  type Confirmable,
  type GoalStatus,
  type HandoffItem,
  type NightHandoff,
  type PendingOperation,
  type PlanRulePayload,
  type RuleAction,
  type ScheduledEntry,
  type StoredRule,
  type TodayCandidate,
  type TodayMode,
  type TodayPlanItem,
  type TodayPlanV2,
  type TodaySurfaceProps,
} from './today-types';
import './today-v2.css';

export {
  kindLabel,
  type CandidateKind,
  type CompanionCitation,
  type Confirmable,
  type GoalStatus,
  type HandoffItem,
  type NightHandoff,
  type PlanRulePayload,
  type RuleAction,
  type StoredRule,
  type TodayCandidate,
  type TodayMode,
  type TodayPlanItem,
  type TodayPlanV2,
  type TodaySurfaceProps,
};

type PaperProgress = { id: string; title: string; lastAttemptAt: string | null };
type CachedTodayPlan = { plan: TodayPlanV2; savedAt: string; deletionWatermark: string };
const TODAY_CACHE_KEY = 'today-plan-cache';

function isValidTodayPlan(value: unknown): value is TodayPlanV2 {
  return isRecord(value) && Array.isArray(value.items) && Array.isArray(value.protectedItems) &&
    Array.isArray(value.rules) && Array.isArray(value.alternatives) && Number.isFinite(value.totalMinutes);
}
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
  if (
    isRecord(saved) &&
    (saved.path === '/today/rules' || saved.path === '/today/goal') &&
    typeof saved.requestId === 'string' &&
    isRecord(saved.payload)
  ) {
    return saved as PendingOperation;
  }
  return null;
}

const TIME_FILTER_OPTIONS: readonly { value: Duration | undefined; label: string }[] = [
  { value: undefined, label: '不限' },
  { value: '5min', label: '5分' },
  { value: '15min', label: '15分' },
  { value: '30min+', label: '30分+' },
];

function useMemorizeOverview(enabled: boolean): Overview | undefined {
  const [overview, setOverview] = useState<Overview | undefined>(undefined);
  useEffect(() => {
    if (!enabled) {
      setOverview(undefined);
      return;
    }
    let request: AbortController | undefined;
    const load = () => {
      request?.abort();
      const { signal } = (request = new AbortController());
      void fetchMemorize('/memorize/overview', signal).then(
        value => {
          if (!signal.aborted) setOverview(value);
        },
        () => undefined,
      );
    };
    load();
    const unsubscribe = subscribeSourceRechecks(load);
    return () => {
      request?.abort();
      unsubscribe();
    };
  }, [enabled]);
  return overview;
}

export function TodaySurface({
  mode = 'any',
  duration,
  onNavigate,
  onOpenOnboarding,
  emptyLibrary,
}: TodaySurfaceProps) {
  const [plan, setPlan] = useState<TodayPlanV2 | null>(null);
  const [handoffs, setHandoffs] = useState<readonly AiHandoffItem[]>([]);
  const papers = useResource<PaperProgress[]>('/papers');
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
  const busyLockRef = useRef(false);
  const issuingConceptLockRef = useRef(false);
  const quickPaperRequestIdsRef = useRef(new Map<string, string>());
  const authoringTodayLockRef = useRef(false);
  const lastVisitRef = useRef(remembered('today-last-open'));
  const [pendingOperation, setPendingOperation] = useState<PendingOperation | null>(readPendingOperation);

  useEffect(() => {
    const refreshOnResume = () => {
      if (!document.hidden) setReloadTick((count) => count + 1);
    };
    window.addEventListener('online', refreshOnResume);
    document.addEventListener('visibilitychange', refreshOnResume);
    const unsubscribeWatermark = subscribeDeletionWatermark(() => {
      if (!readCachedTodayPlan()) {
        setCachedSavedAt((prev) => {
          if (prev) setPlan(null);
          return null;
        });
      }
      setReloadTick((count) => count + 1);
    });
    return () => {
      window.removeEventListener('online', refreshOnResume);
      document.removeEventListener('visibilitychange', refreshOnResume);
      unsubscribeWatermark();
    };
  }, []);

  useEffect(() => {
    if (!navigator.onLine) {
      setHandoffs([]);
      setActiveRoom(null);
      return;
    }
    const controller = new AbortController();
    void api<{ handoffs?: AiHandoffItem[] }>('/ai/activity', { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) setHandoffs(Array.isArray(value?.handoffs) ? value.handoffs : []);
      })
      .catch(() => {
        if (!controller.signal.aborted) setHandoffs([]);
      });
    void api<{ items?: ActiveRoom[] }>('/classrooms?status=active', {
      signal: controller.signal,
      cache: 'no-store',
    })
      .then((value) => {
        if (controller.signal.aborted) return;
        const room = Array.isArray(value?.items)
          ? value.items.find((item) => item && typeof item.id === 'string' && item.id.length > 0)
          : undefined;
        setActiveRoom(room ?? null);
      })
      .catch(() => {
        if (!controller.signal.aborted) setActiveRoom(null);
      });
    return () => controller.abort();
  }, [reloadTick]);

  useEffect(() => {
    const controller = new AbortController();
    const params = todayParams(mode, duration);
    params.set('timeZone', Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
    if (lastVisitRef.current) params.set('lastOpenedAt', lastVisitRef.current);
    if (!navigator.onLine) {
      const cached = readCachedTodayPlan();
      setPlan(cached?.plan ?? null);
      setCachedSavedAt(cached?.savedAt ?? null);
      setOffline(true);
      setError('');
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    void api<TodayPlanV2>('/today?' + params, { signal: controller.signal })
      .then((value) => {
        if (controller.signal.aborted) return;
        if (!isValidTodayPlan(value)) {
          throw new Error('今日安排回执不完整。');
        }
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
        saveCachedTodayPlan(normalized);
        if (typeof value.openedAt === 'string') remember('today-last-open', value.openedAt);
      })
      .catch((failure) => {
        if (controller.signal.aborted) return;
        const isNetworkError = !navigator.onLine || !(failure instanceof ApiError);
        const cached = isNetworkError ? readCachedTodayPlan() : null;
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
        setError(
          failure instanceof ApiError && failure.status !== 404
            ? failure.message
            : '暂时读不到今天的安排。',
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [mode, duration, reloadTick]);

  async function commitOperation(operation: PendingOperation) {
    if (busy || busyLockRef.current) return;
    busyLockRef.current = true;
    setBusy(true);
    setMutationError('');
    setPendingOperation(operation);
    remember('today-pending-rule', JSON.stringify(operation));
    const clearPending = () => {
      setPendingOperation(null);
      remember('today-pending-rule', null);
    };
    try {
      await api(operation.path, { method: 'POST', body: { ...operation.payload, requestId: operation.requestId } });
      clearPending();
      setReloadTick((count) => count + 1);
      window.dispatchEvent(new Event(INBOX_REFRESH));
    } catch (failure) {
      if (failure instanceof ApiError && failure.status >= 400 && failure.status < 500) {
        clearPending();
        setReloadTick((count) => count + 1);
        setMutationError(failure.message + ' 请核对最新安排。');
      } else {
        setMutationError('结果尚未确认，可用原请求继续核对。');
      }
    } finally {
      busyLockRef.current = false;
      setBusy(false);
    }
  }

  const memorizeActive = Boolean(plan && !plan.paused && !plan.resting);
  const memorizeOverview = useMemorizeOverview(memorizeActive);

  if (loading && !plan) {
    return (
      <section className="tv2" aria-busy="true" aria-label="今天">
        <div className="tv2-loading-shell" role="status">
          <BreathDot />
          <span>正在整理今天的安排…</span>
        </div>
      </section>
    );
  }

  if (!plan) {
    return (
      <section className="tv2" aria-label="今天">
        <div className="tv2-empty-start" role="alert">
          <strong>{offline ? '当前处于离线状态' : '暂时读不到今天的安排'}</strong>
          <p className="tv2-muted">
            {offline ? '连网后会自动刷新今天的组合，也可以先交入一份讲义或试卷。' : error}
          </p>
          {!offline && (
            <div className="tv2-hero-actions">
              <button
                type="button"
                className="tv2-btn tv2-btn--primary"
                onClick={() => setReloadTick((count) => count + 1)}
              >
                重新读取
              </button>
            </div>
          )}
        </div>
      </section>
    );
  }

  const locked = busy || loading || offline || !!pendingOperation;
  const restRule = plan.rules.find((rule) => rule.data.kind === 'rest' && rule.data.date === plan.day);
  const applyRule = (data: PlanRulePayload | null, rule?: StoredRule) => void commitOperation({
    path: '/today/rules', requestId: requestId(),
    payload: { ...(rule && { id: rule.id }), expectedRev: rule?.rev ?? null, data },
  });
  const navigateTo = (target: string) => navigateHref(target, onNavigate);

  async function startReentryProbe(conceptId: string, count = 1) {
    if (!conceptId || issuingConceptId || issuingConceptLockRef.current) return;
    issuingConceptLockRef.current = true;
    setIssuingConceptId(conceptId);
    setConceptIssueError(null);
    const intent = `${conceptId}:${count}`;
    const id = quickPaperRequestIdsRef.current.get(intent) ?? requestId();
    quickPaperRequestIdsRef.current.set(intent, id);
    try {
      const result = await issueGraphQuickPaper(conceptId, { requestId: id, count });
      if (result.kind === 'paper' && result.paperId) {
        quickPaperRequestIdsRef.current.delete(intent);
        navigateTo(`/papers/${encodeURIComponent(result.paperId)}?from=/today`);
      } else {
        quickPaperRequestIdsRef.current.delete(intent);
        setConceptIssueError({ conceptId, message: result.reason || '这个概念暂时没有可练的题目。' });
      }
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) quickPaperRequestIdsRef.current.delete(intent);
      const message = failure instanceof ApiError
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

  function startConceptPractice(candidate: TodayCandidate) {
    const count = candidate.linkedQuestionCount ?? 0;
    if (candidate.open && count > 0) void startReentryProbe(candidate.open.id, Math.min(count, 5));
  }

  async function authorTodayPaper() {
    if (authoringToday || authoringTodayLockRef.current) return;
    const concept = [...plan!.protectedItems, ...plan!.items.map((item) => item.candidate)].find(isConceptCandidate)?.open?.id;
    authoringTodayLockRef.current = true;
    setAuthoringToday(true);
    setAuthoringTodayError(null);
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

  // 今日 Tasklist：继续课堂 > 个人背诵复习 > 已排任务（进行中/锁定在前，已完成沉底带勾选）。
  const scheduledEntries: ScheduledEntry[] = plan.resting
    ? []
    : [
        ...plan.protectedItems.map((candidate) => ({ candidate, why: [], actions: [] as RuleAction[], isProtected: true })),
        ...plan.items.map((item) => ({ ...item, isProtected: false })),
      ];
  const openEntries = scheduledEntries.filter((entry) => entry.candidate.state !== 'completed');
  const doneEntries = scheduledEntries.filter((entry) => entry.candidate.state === 'completed');
  const personalCount = memorizeActive ? memorizeOverview?.personal.length ?? 0 : 0;
  const personalMinutes = Math.min(10, Math.max(2, Math.ceil(personalCount / 2)));

  const finishedPapers = [...(papers.data ?? [])]
    .filter(paper => paper.lastAttemptAt && Number.isFinite(Date.parse(paper.lastAttemptAt)))
    .sort((left, right) => right.lastAttemptAt!.localeCompare(left.lastAttemptAt!))
    .slice(0, 3)
    .map(paper => ({ id: paper.id, title: `做完了《${paper.title}》`, summary: '回看这次作答。',
      at: paper.lastAttemptAt, href: `/papers/${encodeURIComponent(paper.id)}?from=/today` }));
  const backgroundFeed = handoffs
    .filter(item => ['completed', 'ready', 'synced'].includes(item.status) && item.href)
    .map((item) => {
      const text = humanHandoffText(item.title, item.summary);
      if (!text) return null;
      const href = safeInternalHref(item.href);
      if (!href) return null;
      const title = item.channel === 'night_chain' ? '学习记录已整理' : text.title;
      return { id: item.id, ...text, title, href, at: item.occurredAt ?? item.completedAt ?? null };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .slice(0, 6);
  const feedItems = [...finishedPapers, ...backgroundFeed]
    .sort((left, right) => (right.at ?? '').localeCompare(left.at ?? ''))
    .slice(0, 6);
  const tasksById = new Map(scheduledEntries.map(({ candidate }) => [candidate.id, candidate.title]));
  const locks = plan.rules.filter(rule => rule.data.kind === 'lock' && rule.data.date === plan.day);
  const alternateChoices = plan.alternatives.filter(candidate => candidate.open && !tasksById.has(candidate.id));

  return (
    <section className="tv2" aria-busy={loading} aria-label="今天">
      <header className="tv2-bar tv2-bar--rhythm">
        <div className="tv2-bar-title">
          <span className="tv2-rhythm-date tnum">
            {formatDayLabel(plan.day)}
            {plan.totalMinutes > 0 && ` · 约 ${plan.totalMinutes} 分钟`}
          </span>
        </div>
        <div className="m3e-btn-group tv2-time-filter" role="group" aria-label="按可用时间筛选">
          {TIME_FILTER_OPTIONS.map((option) => {
            const href = '/today?' + todayParams(mode, option.value);
            return (
              <a
                key={option.value ?? 'any'}
                className="tv2-time-option"
                aria-current={duration === option.value ? 'page' : undefined}
                href={href}
                onClick={(event) => handleSpaNavigation(event, href, onNavigate)}
              >
                {option.label}
              </a>
            );
          })}
        </div>
      </header>

      {offline && cachedSavedAt && (
        <div className="tv2-notice" role="status">离线模式 · 展示上次同步的安排（仍可进入已缓存练习并离线排队提交）</div>
      )}
      {plan.reentryPlan?.triggered && !plan.paused && !plan.resting && (() => {
        const reentry = plan.reentryPlan, probes = reentry.probeItems.slice(0, 3);
        const probeError = probes.some(item => item.conceptId === conceptIssueError?.conceptId) ? conceptIssueError : null;
        return (
          <section className="tv2-hero tv2-hero--calm" aria-label="久别回归轻摸底">
            <div className="tv2-hero-kicker">
              <span className="tv2-chip">久别回归 · {reentry.inactiveDays} 天未练</span>
              {reentry.suppressedOverdueCount > 0 && <span className="tv2-chip">已免除 {reentry.suppressedOverdueCount} 项逾期堆积</span>}
            </div>
            <h2>{reentry.headline || '欢迎回来，先做一轮轻摸底'}</h2>
            <p className="tv2-why">{reentry.reassuranceMessage || '先用几道轻摸底确认还稳与待回温的知识点，不堆逾期欠账墙。'}</p>
            <p className="tv2-muted">可能还稳 {reentry.buckets.likelyStillSolid.length} · 待摸底 {reentry.buckets.uncertainNeedsProbe.length} · 建议回温 {reentry.buckets.likelyFaded.length}</p>
            {probes.length > 0 && (
              <div className="tv2-hero-actions">
                {probes.map((probe, idx) => (
                  <button key={probe.conceptId} type="button" className={idx === 0 ? 'tv2-btn tv2-btn--primary' : 'tv2-btn tv2-btn--tonal tv2-btn--sm'}
                    disabled={offline || Boolean(issuingConceptId)} onClick={() => void startReentryProbe(probe.conceptId, 1)}>
                    {issuingConceptId === probe.conceptId ? '正在组题…' : idx === 0 ? `开始摸底：${probe.title}` : `摸底：${probe.title}`}
                  </button>
                ))}
              </div>
            )}
            {probeError && <p className="tv2-error" role="alert">{probeError.message}</p>}
          </section>
        );
      })()}

      {mutationError && <p className="tv2-error" role="alert">{mutationError}</p>}
      {pendingOperation && !offline && (
        <div className="tv2-confirm" role="status">
          <Dot tone="amber" />
          <span>上一次安排调整尚未确认，可以用原请求继续核对。</span>
          <button
            type="button"
            className="tv2-btn tv2-btn--tonal tv2-btn--sm"
            disabled={busy}
            onClick={() => void commitOperation(pendingOperation)}
          >
            核对安排
          </button>
        </div>
      )}

      <section className="tv2-section tv2-tasklist" aria-label="今日学习任务">
        <h1 className="tv2-task-heading">今日学习任务</h1>
        {plan.resting ? (
          <div className="tv2-rest-row">
            <div className="tv2-task-copy">
              <strong>今晚先休息</strong>
              <small className="tv2-task-meta">今天已标记为休息，不会计入任何欠账。</small>
            </div>
            {restRule && (
              <button
                type="button"
                className="tv2-btn tv2-btn--tonal tv2-btn--sm"
                disabled={locked}
                onClick={() =>
                  void commitOperation({
                    path: '/today/rules',
                    requestId: requestId(),
                    payload: { id: restRule.id, expectedRev: restRule.rev, data: null },
                  })
                }
              >
                恢复今天的组合
              </button>
            )}
          </div>
        ) : (
          <ul className="tv2-task-list">
            {activeRoom && !plan.paused && <TodayRoomRow room={activeRoom} onNavigate={onNavigate} />}
            {!plan.paused && personalCount > 0 && (
              <TodayMemorizeRow count={personalCount} minutes={personalMinutes} onNavigate={onNavigate} />
            )}
            {openEntries.map((entry) => (
              <TodayTaskRow
                key={entry.candidate.id}
                entry={entry}
                mode={mode}
                duration={duration}
                issuingConceptId={issuingConceptId}
                conceptIssueError={conceptIssueError}
                onStartConceptPractice={startConceptPractice}
                onNavigate={onNavigate}
              />
            ))}
            {doneEntries.map((entry) => (
              <TodayTaskRow
                key={entry.candidate.id}
                entry={entry}
                mode={mode}
                duration={duration}
                issuingConceptId={issuingConceptId}
                conceptIssueError={conceptIssueError}
                onStartConceptPractice={startConceptPractice}
                onNavigate={onNavigate}
              />
            ))}
          </ul>
        )}
        {!plan.resting && !plan.paused && openEntries.length === 0 && doneEntries.length === 0 && !activeRoom && personalCount === 0 && (
          <TodayEmptyStart
            emptyLibrary={emptyLibrary}
            authoringToday={authoringToday}
            authoringTodayError={authoringTodayError}
            onAuthorTodayPaper={() => void authorTodayPaper()}
            onOpenOnboarding={onOpenOnboarding}
            onNavigate={onNavigate}
            navigateTo={navigateTo}
          />
        )}
      </section>

      {!plan.resting && !plan.paused && (openEntries.length > 0 || locks.length > 0 || plan.actions.includes('rest')) && (
        <Disclosure summary="调整今日安排" variant="list-row" defaultOpen={new URLSearchParams(location.search).has('adjust')}>
          <div className="tv2-arrangement">
            {locks.map(rule => (
              <div className="tv2-arrangement-row" key={rule.id}>
                <span>{tasksById.get(rule.data.activityId ?? '') ?? '当前不可打开的任务'}</span>
                <button className="text-button" type="button" disabled={locked}
                  onClick={() => applyRule(null, rule)}>解除锁定</button>
              </div>
            ))}
            {openEntries.filter(entry => !entry.isProtected).map(({ candidate, actions }) => (
              <div className="tv2-arrangement-row" key={candidate.id}>
                <span>{candidate.title}</span>
                {actions.includes('lock') && <button className="text-button" type="button" disabled={locked}
                  onClick={() => applyRule({ kind: 'lock', activityId: candidate.id, date: plan.day })}>锁定</button>}
                {actions.includes('defer') && <button className="text-button" type="button" disabled={locked}
                  onClick={() => applyRule({ kind: 'defer', activityId: candidate.id, until: nextIsoDay(plan.day) })}>推迟到明天</button>}
                {actions.includes('replace') && alternateChoices.length > 0 && <select aria-label={`替换 ${candidate.title}`} disabled={locked}
                  value="" onChange={event => event.target.value && applyRule({
                    kind: 'replace', activityId: candidate.id, replacementId: event.target.value, date: plan.day,
                  })}>
                  <option value="">换一项</option>
                  {alternateChoices.map(option => <option key={option.id} value={option.id}>{option.title}</option>)}
                </select>}
              </div>
            ))}
            {plan.actions.includes('rest') && <button className="text-button" type="button" disabled={locked}
              onClick={() => applyRule({ kind: 'rest', date: plan.day })}>今天休息</button>}
          </div>
        </Disclosure>
      )}

      <section className="tv2-section" aria-label="最近动态">
          <div className="tv2-section-head">
            <h2>最近动态</h2>
          </div>
          {feedItems.length ? (
          <ul className="tv2-feed-list">
            {feedItems.map((item) => (
              <ActivityFeedRow
                key={item.id}
                title={item.title}
                summary={item.summary}
                href={item.href}
                at={item.at}
                onNavigate={onNavigate}
              />
            ))}
          </ul>
          ) : <p className="tv2-muted">完成学习任务或有新材料整理好后，会在这里看到。</p>}
      </section>
    </section>
  );
}

export default TodaySurface;
