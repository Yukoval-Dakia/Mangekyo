import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type KeyboardEvent } from 'react';
import { api, formatLearnerError, remember, remembered, requestId, type Settings } from './api';
import {
  prepClassroom, recentRooms, rejected, rememberRoom, roomApi, roomPath, type Classroom, type ClassroomWrite,
} from './classroom-contract';
import { Dictation } from './classroom-voice';
import { recordFromQuery, recordLabel } from './current-record';
import { observedDeletionWatermark, subscribeDeletionWatermark } from './deletion-watermark';
import { Icon } from './icons';
import { chatRoute } from './model-route';
import { navigateSpa } from './shared/safe-navigation';
import { studyMethodPath, type StudyMethodTemplate } from './study-method-templates-model';
import { StudyMethodTemplateDrawer } from './StudyMethodTemplateDrawer';
import {
  Banner, Button, CalmEmptyCard, Chip, extractSingleCurrentObject, formatStudyObjectClassroomTopic, isImeComposing,
  LoadingIndicator, ModalDialog, SegmentedItem, SegmentedList, StudyObjectChips, StudyObjectPickerTrigger,
  studyObjectKey, SurfaceCard, useLiveResource, usePersistentDraft, type StudyObjectItem,
} from './ui';
import { PageTitle, useResource } from './workspace';
import './classroom.css';

const DURATION_OPTIONS = [
  { value: '', label: '不限时长' }, { value: '10', label: '10 分钟' }, { value: '20', label: '20 分钟' },
  { value: '30', label: '30 分钟' }, { value: '45', label: '45 分钟' },
] as const;
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const STATUS_LABEL: Record<ClassroomRow['status'], string> = { active: '上课中', finished: '已结课', archived: '已归档' };

type ClassroomRow = {
  id: string; sessionId?: string; topic: string; status: 'active' | 'finished' | 'archived';
  minutes?: number; activeStepTitle?: string | null; handoutReady?: true;
  blockCount?: number; completedBlocks?: number; stepCount?: number; completedSteps?: number; preparedByJobId?: string;
};
type TodaySuggestionSource = {
  items?: readonly { candidate?: { id?: string; topic?: string; title?: string; minutes?: number; reason?: string } }[];
};
type ReviewSuggestionSource = readonly { id?: string; concept?: string; prompt?: string; faultSummary?: string }[];
type CuratedCourse = { key: string; title: string; reason: string; sourceKind: 'mistake' | 'plan'; minutes: string };
type ShelfFilter = 'all' | 'pending' | 'ready';
type CardPrepState = { status: 'prepping' | 'queued' | 'ready' | 'error'; roomId?: string | undefined; message?: string | undefined };
type LaunchState = {
  targetKey?: string | undefined; pending?: ClassroomWrite | undefined; busy: boolean;
  preppingBg: boolean; prepNotice: string; error: string;
};

const cleanTopicLabel = (raw?: string) =>
  (raw ?? '').replace(/^(?:摸底自测|巩固练习|复习回顾|专项练习|梳理)[:：]\s*/u, '').replace(/（\d+\s*题）$/u, '').trim();
const normTopicKey = (raw: string) => cleanTopicLabel(raw).toLowerCase().replace(/\s+/g, '');

function RoomOpenActions({ id, topic, onNavigate }: { id: string; topic: string; onNavigate?: ((href: string) => void) | undefined }) {
  return (
    <>
      <Button variant="filled" size="sm" href={roomPath(id)} onNavigate={onNavigate} onClick={() => rememberRoom(id, topic)}>
        直接上课
      </Button>
      <Button variant="text" size="sm" icon={<Icon name="document" />} href={`${roomPath(id)}/print`}>打印讲义</Button>
    </>
  );
}

export function ClassroomStart({
  settings, onNavigate,
}: { settings?: Settings | undefined; onNavigate?: ((href: string) => void) | undefined }) {
  const query = useMemo(() => new URLSearchParams(location.search), []);
  const currentObject = useMemo(() => recordFromQuery(query), [query]);
  const sessionParam = query.get('session')?.trim() ?? '';
  const from = query.get('from');
  const [topic, setTopic, clearTopicDraft] = usePersistentDraft(from ? `draft:classroom-from:${from}` : 'draft:classroom-start:topic');
  const [selectedItems, setSelectedItems] = useState<StudyObjectItem[]>([]);
  const [minutes, setMinutes] = useState('');
  const [launch, setLaunch] = useState<LaunchState>({ busy: false, preppingBg: false, prepNotice: '', error: '' });
  const [customOpen, setCustomOpen] = useState(() => Boolean(currentObject || from));
  const [filter, setFilter] = useState<ShelfFilter>('all');
  const [cardPreps, setCardPreps] = useState<Record<string, CardPrepState>>({});
  const [sessionLinkState, setSessionLinkState] = useState<'idle' | 'loading' | 'failed'>(sessionParam ? 'loading' : 'idle');
  const methods = useLiveResource<{ templates: readonly StudyMethodTemplate[] }>({ path: studyMethodPath, watchDeletionWatermark: true });
  const [selectedTemplateId, selectTemplateId] = useState(() => remembered('study-method-selected:v1') ?? 'predict_counterexample_check');
  const generation = useSyncExternalStore(subscribeDeletionWatermark, observedDeletionWatermark);
  const [methodDrawerOpen, setMethodDrawerOpen] = useState(false);
  const [seed, setSeed] = useState<'loading' | 'ready' | 'failed'>(from ? 'loading' : 'ready');
  const tz = useMemo(() => {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'; } catch { return 'Asia/Shanghai'; }
  }, []);
  const activeClassrooms = useResource<{ items: ClassroomRow[] }>('/classrooms?status=active');
  const serverHistory = useResource<{ items: ClassroomRow[] }>('/classrooms?limit=20');
  const todayPlan = useResource<TodaySuggestionSource>(`/today?timeZone=${encodeURIComponent(tz)}`);
  const reviewQueue = useResource<ReviewSuggestionSource>('/review');
  const sending = useRef(false);
  const startAbort = useRef<AbortController | null>(null);

  const patchLaunch = (p: Partial<LaunchState>) => setLaunch(prev => ({ ...prev, ...p }));
  const selectTemplate = (id: string) => {
    selectTemplateId(id);
    remember('study-method-selected:v1', id);
  };

  useEffect(() => {
    if (!sessionParam) return;
    if (!ULID_RE.test(sessionParam)) {
      setSessionLinkState('failed');
      return;
    }
    const controller = new AbortController();
    setSessionLinkState('loading');
    void api<Classroom>(roomApi(sessionParam), { signal: controller.signal, cache: 'no-store' })
      .then(room => {
        if (controller.signal.aborted) return;
        rememberRoom(room.id, room.topic);
        navigateSpa(roomPath(room.id), onNavigate);
      })
      .catch(() => { if (!controller.signal.aborted) setSessionLinkState('failed'); });
    return () => controller.abort();
  }, [onNavigate, sessionParam]);

  useEffect(() => {
    if (!from) return;
    const controller = new AbortController();
    void api<Classroom>(roomApi(from), { signal: controller.signal })
      .then(prior => {
        if (prior.id !== from || prior.carePause) throw new Error();
        if (controller.signal.aborted) return;
        setTopic(prior.topic);
        setMinutes(String(prior.minutes));
        setCustomOpen(true);
        setSeed('ready');
      })
      .catch(() => { if (!controller.signal.aborted) setSeed('failed'); });
    return () => controller.abort();
  }, [from, setTopic]);

  const hasQueuedPrep = useMemo(() => Object.values(cardPreps).some(s => s.status === 'queued'), [cardPreps]);
  useEffect(() => {
    if (!hasQueuedPrep) return;
    let ticks = 0;
    const timer = window.setInterval(() => {
      ticks += 1;
      activeClassrooms.reload();
      if (ticks >= 10) window.clearInterval(timer);
    }, 6000);
    return () => window.clearInterval(timer);
  }, [activeClassrooms, hasQueuedPrep]);

  const selectedTemplate = methods.data?.templates.find(item => item.templateId === selectedTemplateId);
  const missingSelectedTemplate = Boolean(selectedTemplateId && !selectedTemplate);
  const route = settings && chatRoute(settings, 'companion');
  const effectiveObject = currentObject ?? extractSingleCurrentObject(selectedItems);
  const blocked = !route || (effectiveObject && !route.accountRevision);
  const composedTopic = useMemo(() => formatStudyObjectClassroomTopic(selectedItems, topic), [selectedItems, topic]);
  const hasTopicInput = Boolean(composedTopic.trim());
  const canSubmit = !launch.busy && !blocked && (Boolean(launch.pending) || !missingSelectedTemplate) && hasTopicInput;

  const active = activeClassrooms.data?.items ?? [];
  const activeByNorm = useMemo(() => {
    const map = new Map<string, ClassroomRow>();
    for (const room of active) {
      const k = normTopicKey(room.topic);
      if (k && !map.has(k)) map.set(k, room);
    }
    return map;
  }, [active]);

  const courses = useMemo<CuratedCourse[]>(() => {
    const out: CuratedCourse[] = [];
    const seen = new Set<string>();
    const push = (entry: CuratedCourse) => {
      const key = normTopicKey(entry.title);
      if (!key || seen.has(key) || out.length >= 6) return;
      seen.add(key);
      out.push(entry);
    };
    for (const entry of Array.isArray(reviewQueue.data) ? reviewQueue.data : []) {
      const title = cleanTopicLabel(entry.concept || entry.prompt?.slice(0, 28));
      if (title) {
        push({
          key: `review:${entry.id ?? title}`, title, sourceKind: 'mistake', minutes: '15',
          reason: entry.faultSummary?.trim() || '针对近期错因安排的短微课，先厘清卡点再原位检验',
        });
      }
    }
    for (const { candidate: c } of todayPlan.data?.items ?? []) {
      const title = cleanTopicLabel(c?.topic || c?.title);
      if (!title) continue;
      const mins = c?.minutes && c.minutes >= 5 && c.minutes <= 45 ? String(Math.max(10, Math.round(c.minutes / 5) * 5)) : '20';
      push({
        key: `today:${c?.id ?? title}`, title, sourceKind: 'plan', minutes: mins,
        reason: c?.reason?.trim().replace(/[。；;]+$/u, '') || '承接你当前的学习节奏，教研团建议今天拿下这节',
      });
    }
    return out;
  }, [reviewQueue.data, todayPlan.data]);

  const courseEntries = useMemo(() => courses.map(course => {
    const matchedActive = activeByNorm.get(normTopicKey(course.title));
    const localPrep = cardPreps[course.key];
    const readyRoomId = matchedActive?.id ?? (localPrep?.status === 'ready' ? localPrep.roomId : undefined);
    const state: 'ready' | 'prepping' | 'pending' = readyRoomId
      ? 'ready' : localPrep?.status === 'prepping' || localPrep?.status === 'queued' ? 'prepping' : 'pending';
    return { course, localPrep, readyRoomId, state };
  }), [activeByNorm, cardPreps, courses]);

  const readyCourseCount = courseEntries.filter(e => e.state === 'ready').length;
  const filteredCourses = useMemo(
    () => (filter === 'all' ? courseEntries : courseEntries.filter(e => (filter === 'ready') === (e.state === 'ready'))),
    [courseEntries, filter],
  );
  const storedRooms = useMemo(() => recentRooms(), []);
  const historyRooms = useMemo<ClassroomRow[]>(() => {
    const activeIds = new Set(active.map(r => r.id));
    const serverItems = serverHistory.data?.items;
    if (serverItems?.length) return serverItems.filter(p => !activeIds.has(p.id));
    return serverHistory.error || !serverItems
      ? storedRooms.filter(p => !activeIds.has(p.id)).map(p => ({ id: p.id, topic: p.topic, status: 'finished' as const })) : [];
  }, [active, serverHistory.data, serverHistory.error, storedRooms]);

  function openRoom(room: Pick<Classroom, 'id' | 'topic'>) {
    rememberRoom(room.id, room.topic);
    clearTopicDraft();
    setSelectedItems([]);
    setCustomOpen(false);
    navigateSpa(roomPath(room.id), onNavigate);
  }

  async function launchTopic(nextTopic: string, nextMinutes?: string, targetKey?: string, includeContext = false) {
    if (sending.current || launch.busy || blocked) return;
    const clean = nextTopic.trim();
    if (!clean || (!launch.pending && missingSelectedTemplate)) return;
    sending.current = true;
    const chosenMinutes = nextMinutes ?? minutes;
    const operation: ClassroomWrite = includeContext && launch.pending ? launch.pending : {
      path: '/classrooms',
      body: {
        requestId: requestId(), topic: clean, route,
        ...(chosenMinutes && { minutes: Number(chosenMinutes) }),
        ...(includeContext && effectiveObject ? { currentObject: effectiveObject } : {}),
        ...(selectedTemplate
          ? { studyMethodTemplateId: selectedTemplate.templateId, studyMethodTemplateVersion: selectedTemplate.version } : {}),
      },
    };
    patchLaunch({ busy: true, error: '', targetKey, pending: includeContext ? operation : undefined });
    const controller = new AbortController();
    startAbort.current = controller;
    try {
      openRoom(await api<Classroom>(operation.path, { method: 'POST', body: operation.body, signal: controller.signal }));
    } catch (failure) {
      patchLaunch(controller.signal.aborted
        ? { pending: undefined, error: '已取消本次开课，可随时重新进入。' }
        : { ...(rejected(failure) ? { pending: undefined } : {}), error: formatLearnerError(failure, '尚未收到开课回执，请稍后重试。') });
    } finally {
      startAbort.current = null;
      sending.current = false;
      patchLaunch({ busy: false, targetKey: undefined });
    }
  }

  async function handleCardPrep(course: CuratedCourse) {
    const cur = cardPreps[course.key];
    if (cur?.status === 'prepping' || cur?.status === 'queued') return;
    setCardPreps(prev => ({ ...prev, [course.key]: { status: 'prepping' } }));
    try {
      const res = await prepClassroom({ topic: course.title, minutes: Number(course.minutes) });
      if (res.mode === 'ready' && res.classroom) {
        rememberRoom(res.classroom.id, res.classroom.topic);
        setCardPreps(prev => ({
          ...prev, [course.key]: { status: 'ready', roomId: res.classroom!.id, message: '活讲义已就绪，点击即可 0 秒上课' },
        }));
        activeClassrooms.reload();
      } else {
        setCardPreps(prev => ({
          ...prev, [course.key]: { status: 'queued', message: '教研团正在后台备讲义，就绪后自动出现在顶部' },
        }));
      }
    } catch (failure) {
      setCardPreps(prev => ({
        ...prev, [course.key]: { status: 'error', message: formatLearnerError(failure, '后台备课请求失败，请稍后重试。') },
      }));
    }
  }

  async function handleModalBgPrep() {
    if (launch.preppingBg || !hasTopicInput) return;
    patchLaunch({ preppingBg: true, error: '', prepNotice: '' });
    try {
      const res = await prepClassroom({ topic: composedTopic, ...(minutes ? { minutes: Number(minutes) } : {}) });
      if (res.mode === 'ready' && res.classroom) openRoom(res.classroom);
      else {
        patchLaunch({ prepNotice: '已开始在后台预备讲义，完成后会出现在「教研团已备好」。' });
        activeClassrooms.reload();
      }
    } catch (failure) {
      patchLaunch({ error: formatLearnerError(failure, '后台备课请求失败，请稍后重试。') });
    } finally {
      patchLaunch({ preppingBg: false });
    }
  }

  const deepLinkBanner = sessionParam
    ? (sessionLinkState === 'loading'
      ? { loading: '正在打开这次课堂记录…' } : { tone: 'amber' as const, text: '找不到这次课堂记录，可能已被归档或链接已失效。' })
    : seed === 'loading' ? { loading: '正在读取原课堂主题…' }
    : seed === 'failed' ? { tone: 'amber' as const, text: '当前无法读取原课堂主题。' }
    : query.has('record') && !currentObject ? { tone: 'danger' as const, text: '记录链接已失效，请从原记录重新进入。' } : null;

  if (deepLinkBanner) {
    return (
      <div className="classroom-start">
        <PageTitle title="课堂" />
        {'loading' in deepLinkBanner ? <LoadingIndicator label={deepLinkBanner.loading} /> : (
          <Banner tone={deepLinkBanner.tone}
            action={<Button variant="tonal" size="sm" href="/classroom" onNavigate={onNavigate}>回到课程架</Button>}>
            {deepLinkBanner.text}
          </Banner>
        )}
      </div>
    );
  }

  const locked = Boolean(launch.pending);
  const allLoaded = [activeClassrooms, todayPlan, reviewQueue].every(r => r.data !== undefined || r.error);
  const launchProgressBar = (
    <div className="classroom-prep-progress" role="status">
      <LoadingIndicator inline label="教研团正在结合你的学习记录编排本课活讲义…" />
      <Button type="button" variant="text" size="sm" onClick={() => startAbort.current?.abort()}>取消</Button>
    </div>
  );

  return (
    <div className="classroom-start">
      <PageTitle title="课堂" meta="教研团按你的错因、目标与讲义提前备好的微课">
        <Button variant="tonal" size="sm" icon={<Icon name="plus" />} onClick={() => setCustomOpen(true)}>临时约课</Button>
      </PageTitle>

      {blocked && (
        <Banner tone="amber" action={<Button variant="text" size="sm" href="/me?section=models" onNavigate={onNavigate}>前往设置模型</Button>}>
          还没有可用模型，请先在设置里连接模型即可直接上课；已备好的历史活讲义仍可随时打开复习。
        </Banner>
      )}
      {!customOpen && launch.error && <Banner tone="danger">{launch.error}</Banner>}
      {!customOpen && launch.busy && <SurfaceCard tone="low" pad="compact">{launchProgressBar}</SurfaceCard>}

      <section className="classroom-shelf" aria-label="教研团已备好">
        <div className="classroom-section-head">
          <h2>教研团已备好 · 直接上课</h2>
          <span>{active.length > 0 ? `${active.length} 节活讲义就绪，点击 0 秒进入` : '点下方推荐微课即可开课或提前后台备讲义'}</span>
        </div>
        {active.length > 0 ? (
          <div className="classroom-ready-grid">
            {active.map(room => {
              const total = room.blockCount ?? room.stepCount ?? 0;
              const done = room.blockCount ? (room.completedBlocks ?? 0) : (room.completedSteps ?? 0);
              const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
              return (
                <SurfaceCard key={room.id} as="article" tone="lowest" pad="comfortable" className="classroom-ready-card">
                  <div className="classroom-card-meta">
                    <div className="classroom-card-chips">
                      <Chip tone={room.handoutReady ? 'sage' : 'info'}>{room.handoutReady ? '活讲义已就绪' : '正在上课'}</Chip>
                      {room.preparedByJobId && <Chip tone="neutral">教研团预备</Chip>}
                    </div>
                    {room.minutes ? <span className="classroom-card-duration">{room.minutes} 分钟</span> : null}
                  </div>
                  <h3 className="classroom-card-title">{room.topic || '未命名课堂'}</h3>
                  <p className="classroom-card-sub">
                    {room.blockCount
                      ? `共 ${room.blockCount} 块活讲义 · 已学 ${done}/${room.blockCount} 块`
                      : `当前进度：${room.activeStepTitle ?? '进行中'}`}
                  </p>
                  {total > 0 && <div className="classroom-card-track" aria-hidden="true"><span style={{ width: `${pct}%` }} /></div>}
                  <div className="classroom-card-actions"><RoomOpenActions id={room.id} topic={room.topic} onNavigate={onNavigate} /></div>
                </SurfaceCard>
              );
            })}
          </div>
        ) : courseEntries.length > 0 ? (
          <SurfaceCard tone="low" pad="compact" className="classroom-shelf-hint">
            <span>当前没有进行中的课堂——教研团已在下方按你的错因与节奏排好微课，点任意一节即可直接上课，或先后台备好活讲义。</span>
          </SurfaceCard>
        ) : allLoaded ? (
          <CalmEmptyCard
            title="教研团还在等你交入第一份学习资料"
            description="交入笔记、错题或试卷后，教研团会自动为你排好微课并提前备好活讲义；现在也可以点右上角「临时约课」自选主题。"
            action={
              <div className="classroom-card-actions">
                <Button variant="filled" size="sm" onClick={() => setCustomOpen(true)}>临时约课</Button>
                <Button variant="tonal" size="sm" href="/materials" onNavigate={onNavigate}>去材料库</Button>
              </div>
            }
          />
        ) : null}
      </section>

      {courseEntries.length > 0 && (
        <section className="classroom-shelf" aria-label="教研团为你排的微课架">
          <div className="classroom-section-head">
            <div>
              <h2>教研团为你排的微课架</h2>
              <span>零打字开课 · 也可提前在后台备好活讲义，随时 0 秒进入</span>
            </div>
            <div className="classroom-filter-pills" role="group" aria-label="课程状态筛选">
              <Chip selected={filter === 'all'} onClick={() => setFilter('all')}>全部 {courseEntries.length}</Chip>
              <Chip selected={filter === 'pending'} onClick={() => setFilter('pending')}>
                待备课 {courseEntries.length - readyCourseCount}
              </Chip>
              <Chip selected={filter === 'ready'} onClick={() => setFilter('ready')}>已备好 {readyCourseCount}</Chip>
            </div>
          </div>
          {filteredCourses.length > 0 ? (
            <div className="classroom-course-grid">
              {filteredCourses.map(({ course, localPrep, readyRoomId, state }) => {
                const launchingThis = launch.busy && launch.targetKey === course.key;
                const preppingThis = localPrep?.status === 'prepping' || localPrep?.status === 'queued';
                return (
                  <SurfaceCard key={course.key} as="article" tone="lowest" pad="comfortable"
                    className={`classroom-course-card ${state === 'ready' ? 'is-ready' : ''}`}>
                    <div className="classroom-card-meta">
                      <div className="classroom-card-chips">
                        <Chip tone={course.sourceKind === 'mistake' ? 'amber' : 'sage'}>
                          {course.sourceKind === 'mistake' ? '错因微课' : '主线微课'}
                        </Chip>
                        {state === 'ready' && <Chip tone="sage">已备好</Chip>}
                        {state === 'prepping' && <Chip tone="info">备讲义中…</Chip>}
                      </div>
                      <span className="classroom-card-duration">{course.minutes} 分钟</span>
                    </div>
                    <h3 className="classroom-card-title">{course.title}</h3>
                    <p className="classroom-course-reason">{course.reason}</p>
                    {localPrep?.message && (
                      <p className={`classroom-course-status ${localPrep.status === 'error' ? 'is-error' : ''}`}>{localPrep.message}</p>
                    )}
                    <div className="classroom-card-actions">
                      {readyRoomId ? <RoomOpenActions id={readyRoomId} topic={course.title} onNavigate={onNavigate} /> : (
                        <>
                          <Button type="button" variant="filled" size="sm" loading={launchingThis}
                            disabled={launch.busy || blocked || missingSelectedTemplate}
                            onClick={() => void launchTopic(course.title, course.minutes, course.key, false)}>
                            {launchingThis ? '正在开课…' : '直接上课'}
                          </Button>
                          <Button type="button" variant="tonal" size="sm" loading={localPrep?.status === 'prepping'}
                            disabled={preppingThis || launch.busy} onClick={() => void handleCardPrep(course)}>
                            {localPrep?.status === 'queued' ? '后台备课中…' : '先后台备讲义'}
                          </Button>
                        </>
                      )}
                    </div>
                  </SurfaceCard>
                );
              })}
            </div>
          ) : (
            <SurfaceCard tone="low" pad="compact" className="classroom-shelf-hint">
              <span>{filter === 'ready' ? '还没有已备好的推荐微课，点「待备课」挑一节先后台备讲义吧。' : '当前推荐微课都已备好，可以直接开课。'}</span>
            </SurfaceCard>
          )}
        </section>
      )}

      {historyRooms.length > 0 && (
        <section className="classroom-room-list" aria-label="历史课堂与活讲义归档">
          <div className="classroom-section-head">
            <h2>历史课堂与活讲义归档</h2>
            <span>冻结讲义随时可回看与打印</span>
          </div>
          <SegmentedList>
            {historyRooms.map(room => {
              const progressText = room.blockCount
                ? `${room.completedBlocks ?? 0}/${room.blockCount} 块讲义`
                : room.stepCount ? `${room.completedSteps ?? 0}/${room.stepCount} 步` : '';
              const subtitle = [STATUS_LABEL[room.status] ?? '课堂记录', room.minutes ? `${room.minutes} 分钟` : '', progressText]
                .filter(Boolean).join(' · ');
              return (
                <SegmentedItem key={room.id} className="classroom-archive-item">
                  <a className="classroom-room-link" href={roomPath(room.id)} onClick={() => rememberRoom(room.id, room.topic)}>
                    <div className="classroom-room-copy"><strong>{room.topic || '打开课堂记录'}</strong><span>{subtitle}</span></div>
                  </a>
                  <div className="classroom-archive-actions">
                    <Button variant="text" size="sm" href={roomPath(room.id)} onNavigate={onNavigate}>回看讲义</Button>
                    <Button variant="text" size="sm" icon={<Icon name="document" />} href={`${roomPath(room.id)}/print`}>打印</Button>
                  </div>
                </SegmentedItem>
              );
            })}
          </SegmentedList>
        </section>
      )}

      <ModalDialog open={customOpen} onClose={() => !launch.busy && setCustomOpen(false)}
        title="临时约课" subtitle="自定义本节微课主题、关联学习项、预计时长与学法模板" className="classroom-custom-dialog">
        <form className="classroom-modal-form" onSubmit={(e: FormEvent) => {
          e.preventDefault();
          if (canSubmit) void launchTopic(composedTopic, minutes, undefined, true);
        }}>
          {currentObject && (
            <Banner tone="sage" action={<Button variant="text" size="sm" href="/classroom" onNavigate={onNavigate}>解除关联</Button>}>
              随课材料：{recordLabel(currentObject)}
            </Banner>
          )}
          {selectedItems.length > 0 && (
            <StudyObjectChips items={selectedItems} disabled={locked || launch.busy}
              onRemove={item => setSelectedItems(prev => prev.filter(p => studyObjectKey(p) !== studyObjectKey(item)))} />
          )}
          <textarea
            className="classroom-modal-input" aria-label="这节课想学什么" required={selectedItems.length === 0}
            maxLength={300} rows={3} value={topic} disabled={locked} onChange={e => setTopic(e.target.value)}
            onKeyDown={(e: KeyboardEvent<HTMLTextAreaElement>) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !isImeComposing(e)) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
            placeholder={selectedItems.length > 0
              ? `已选 ${selectedItems.length} 项，可直接点击「开始上课」，或补充一句想重点讲的地方…`
              : '写下想学的知识点、题目或困惑，或点下方「选学习项」快速带入…'}
          />
          <div className="classroom-modal-tools">
            <StudyObjectPickerTrigger selected={selectedItems} onChange={setSelectedItems} label="选学习项"
              title="选择要加入本节课的学习项" confirmLabel="加入本课" disabled={locked || launch.busy} />
            {!locked && <Dictation compact append={spoken => setTopic(prev => (prev + spoken).slice(0, 300))} />}
            <select className="classroom-duration-select" aria-label="本课预计时长" value={minutes} disabled={locked}
              onChange={e => setMinutes(e.target.value)}>
              {DURATION_OPTIONS.map(opt => <option key={opt.value || 'auto'} value={opt.value}>{opt.label}</option>)}
            </select>
            <button type="button" className="classroom-tool-trigger" disabled={locked} aria-haspopup="dialog"
              aria-expanded={methodDrawerOpen} title={route ? `当前模型：${route.model}` : undefined}
              onClick={() => setMethodDrawerOpen(true)}>
              {selectedTemplate?.name ?? (selectedTemplateId ? '核对学法' : '默认学法')}
            </button>
          </div>
          {missingSelectedTemplate && (
            <Banner tone="amber"
              action={<Button type="button" variant="text" size="sm" onClick={() => setMethodDrawerOpen(true)}>选择学法</Button>}>
              {methods.loading ? '正在核对所选学法。' : '暂时无法确认所选学法，请重新选择或切回默认。'}
            </Banner>
          )}
          {launch.error && <Banner tone="danger">{launch.error}</Banner>}
          {launch.busy && launchProgressBar}
          {launch.prepNotice && <Banner tone="sage">{launch.prepNotice}</Banner>}
          <div className="classroom-modal-foot">
            {hasTopicInput && !launch.busy && !locked && (
              <Button type="button" variant="tonal" size="sm" loading={launch.preppingBg}
                disabled={launch.preppingBg} onClick={() => void handleModalBgPrep()}>先后台备讲义</Button>
            )}
            <Button type="submit" variant="filled" size="sm" loading={launch.busy} disabled={!canSubmit}>
              {launch.busy ? '正在开课…' : locked ? '重试开课' : '开始上课'}
            </Button>
          </div>
        </form>
      </ModalDialog>

      {methodDrawerOpen && (
        <StudyMethodTemplateDrawer
          key={generation} templates={methods.data?.templates ?? []} selected={selectedTemplate} useDefault={!selectedTemplateId}
          onSelect={selectTemplate} onRefresh={() => methods.reload()} onClose={() => setMethodDrawerOpen(false)}
          onReceipt={(id, template) => {
            const kept = (methods.data?.templates ?? []).filter(item => item.templateId !== id);
            methods.replace({ templates: template ? [...kept, template] : kept });
            if (!template && selectedTemplateId === id) selectTemplate('');
          }}
        />
      )}
    </div>
  );
}
