import { mapDollarMath } from '@mangekyo/presentation-runtime/mkx';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { api, ApiError, formatLearnerError, remember, remembered, requestId, type Settings } from './api';
import {
  CLASSROOM_STATUS_LABEL, prepClassroom, recentRooms, rejected, rememberRoom, ROOM_ID_RE, roomApi, roomPath,
  DRAFT_LABEL, handoutReady, type Classroom, type ClassroomWrite, type HandoutStatus,
} from './classroom-contract';
import { preparationKey, type Preparation, type useClassroomPreparations } from './classroom-preparations';
import { Dictation } from './classroom-voice';
import { recordFromQuery, recordLabel, RecordTitle, type CurrentObject } from './current-record';
import { foldTexEscapes, normalizeMathDelimiters } from './math-blocks';
import { MathLabel } from './math-text';
import { Icon } from './icons';
import { chatRoute } from './model-route';
import { navigateSpa } from './shared/safe-navigation';
import { citeToCompanionDrawer } from './shell/AppShell';
import { openDeskLens, setPendingCompanionDraft } from './shell/desk-lens-events';
import {
  CLASSROOM_DURATION_PRESETS, inferDefaultRhythmIntent, resolveRhythmPresetTemplate, RHYTHM_INTENT_PRESETS,
  snapDurationBudget, studyMethodPath, type ClassroomDurationValue, type RhythmIntentId, type StudyMethodTemplate,
} from './study-method-templates-model';
import {
  Banner, Button, CalmEmptyCard, Chip, ConnectedGroup, extractSingleCurrentObject, formatStudyObjectClassroomTopic,
  isImeComposing, LoadingIndicator, ModalDialog, SegmentedItem, SegmentedList, StudyObjectChips,
  StudyObjectPickerTrigger, studyObjectKey, SurfaceCard, useLiveResource, usePersistentDraft, type StudyObjectItem,
} from './ui';
import { PageTitle, useResource } from './workspace';
import './classroom.css';

type ClassroomRow = HandoutStatus & {
  id: string; sessionId?: string; topic: string; status: 'active' | 'finished' | 'archived';
  minutes?: number; activeStepTitle?: string | null;
  blockCount?: number; completedBlocks?: number; stepCount?: number; completedSteps?: number; preparedByJobId?: string;
};
type TodayPlan = {
  totalMinutes?: number; assumedMinutes?: number;
  items?: readonly { candidate?: { id?: string; topic?: string; title?: string; minutes?: number; reason?: string } }[];
};
type ReviewQueue = readonly {
  id?: string; concept?: string; prompt?: string; faultSummary?: string; question?: { title?: string; prompt?: string };
}[];
type CuratedCourse = {
  key: string; title: string; reason: string; sourceKind: 'mistake' | 'plan'; minutes: string; rationale?: string;
};
type CardPrep = { status: 'prepping' | 'queued' | 'ready' | 'draft' | 'error'; roomId?: string; message?: string };
type StartWrite = ClassroomWrite & { body: { currentObject?: CurrentObject; topic: string } };
// The app retains just this outstanding submission across SPA navigation. Never persist the payload.
export type ClassroomSubmission = { roomId: string; custom: boolean } | {
  operation: StartWrite; targetKey: string | undefined; controller?: AbortController;
  minutes: ClassroomDurationValue; rhythm: RhythmIntentId; selectedItems: StudyObjectItem[];
};
const prepLabels: Record<Preparation['status'], string> = {
  checking: '正在核对备课进度…', paused: '已暂停跟踪，后台仍可能完成。',
  sending: '正在提交备课请求…', running: '正在后台准备讲义，可以先离开。', disconnected: '暂时无法确认备课进度。',
  failed: '备课没有完成。', cancelled: '备课已取消。', unknown: '提交结果待确认，重试将沿用原请求。',
  draft: DRAFT_LABEL, ready: '活讲义已就绪', created: '课堂已创建',
};

const TOPIC_DRAFT = 'draft:classroom-start:topic';
const CLASSROOM_FALLBACK_INTENTS = [
  {
    key: 'intent:weak',
    label: '讲透我最近最容易错的概念',
    topic: '针对我最近最容易错的概念做一节拆解微课',
    minutes: '15' as const,
  },
  {
    key: 'intent:intuition',
    label: '先用生活例子把难点讲通',
    topic: '用直观生活例子入门当前核心难点',
    minutes: '15' as const,
  },
  {
    key: 'intent:outline',
    label: '15 分钟梳理本章知识脉络',
    topic: '15 分钟梳理本章核心脉络与前置联系',
    minutes: '15' as const,
  },
  {
    key: 'intent:preview',
    label: '快速预习下节课重点',
    topic: '快速预习下节课的重点概念与典型例题',
    minutes: '15' as const,
  },
] as const;
const cleanTopicLabel = (raw?: string) =>
  (raw ?? '').replace(/^(?:摸底自测|巩固练习|复习回顾|专项练习|梳理)[:：]\s*/u, '').replace(/（\d+\s*题）$/u, '').trim();
const normTopicKey = (raw: string) => cleanTopicLabel(raw).toLowerCase().replace(/\s+/g, '');

// Prefer a clause, then a whole equation or a word boundary. Keep quantities and bracketed groups intact.
export function questionExcerpt(raw: string, limit: number) {
  if (raw.length <= limit) return raw;
  const prompt = normalizeMathDelimiters(foldTexEscapes(raw)).trim();
  const parts = mapDollarMath(prompt, text => ({ text, math: false }), text => ({ text, math: true }));
  let clause = 0;
  let fallback = 0;
  let depth = 0;
  let at = 0;
  // Let a short final quantity or equation finish just beyond the preferred length.
  const excerpt = (end: number) => {
    const cut = end <= limit + 8 ? end : fallback || end;
    return prompt.slice(0, clause || cut).trim();
  };
  for (const { text, math } of parts) {
    if (math) {
      if (!depth && at <= limit) fallback = at;
      at += text.length;
      if (!depth && at > limit) return excerpt(at);
      if (!depth) fallback = at;
      continue;
    }
    for (const char of text) {
      if ('([{（【'.includes(char)) depth++;
      if (')]}）】'.includes(char)) depth = Math.max(0, depth - 1);
      if (!depth) {
        const boundary = /[。！？；，\n]/u.test(char) || (char === ',' && !/\d/u.test(prompt[at + 1] ?? ''));
        if (boundary && at > limit) return excerpt(at);
        if (boundary) clause = at;
        if (at < limit && /[\p{Script=Han}\s]/u.test(char)) fallback = at + char.length;
      }
      at += char.length;
    }
  }
  return excerpt(at);
}

function buildCuratedCourses(reviewData: ReviewQueue | undefined, todayData: TodayPlan | undefined): CuratedCourse[] {
  const out: CuratedCourse[] = [];
  const seen = new Set<string>();
  const push = (entry: CuratedCourse) => {
    const key = normTopicKey(entry.title);
    if (!key || seen.has(key) || out.length >= 6) return;
    seen.add(key);
    out.push(entry);
  };
  for (const entry of Array.isArray(reviewData) ? reviewData : []) {
    const prompt = (entry.question?.prompt || entry.prompt || '').trim();
    const label = cleanTopicLabel(entry.question?.title) || cleanTopicLabel(entry.concept);
    const excerpt = label || questionExcerpt(cleanTopicLabel(prompt), 28);
    const title = excerpt.length <= 300 ? excerpt : '错题回顾';
    const rationale = questionExcerpt(prompt, 320);
    if (title) {
      push({
        key: `review:${entry.id ?? title}`, title, sourceKind: 'mistake', minutes: '15',
        ...(rationale && rationale !== title && rationale.length <= 320 ? { rationale } : {}),
        reason: entry.faultSummary?.trim() || '从最近做错的题入手，弄懂后再试一道',
      });
    }
  }
  for (const { candidate: c } of todayData?.items ?? []) {
    const title = cleanTopicLabel(c?.topic || c?.title);
    if (!title) continue;
    const mins = c?.minutes && c.minutes >= 5 && c.minutes <= 45 ? String(Math.max(10, Math.round(c.minutes / 5) * 5)) : '20';
    push({
      key: `today:${c?.id ?? title}`, title, sourceKind: 'plan', minutes: mins,
      reason: c?.reason?.trim().replace(/[。；;]+$/u, '') || '承接你当前的学习节奏，教研团建议今天拿下这节',
    });
  }
  return out;
}

function ShelfCard({
  className, chips, duration, title, body, actions,
}: { className: string; chips: ReactNode; duration?: string | undefined; title: string; body: ReactNode; actions: ReactNode }) {
  return (
    <SurfaceCard as="article" tone="lowest" pad="comfortable" className={className}>
      <div className="classroom-card-meta">
        <div className="classroom-card-chips">{chips}</div>
        {duration && <span className="classroom-card-duration">{duration}</span>}
      </div>
      <h3 className="classroom-card-title"><MathLabel text={title} /></h3>
      {body}
      <div className="classroom-card-actions">{actions}</div>
    </SurfaceCard>
  );
}

function RoomOpenActions({ id, topic, draft, started, onNavigate }: {
  id: string; topic: string; draft?: boolean; started?: boolean; onNavigate?: ((href: string) => void) | undefined;
}) {
  return (
    <>
      <Button variant="filled" size="sm" href={roomPath(id)} onNavigate={onNavigate} onClick={() => rememberRoom(id, topic)}>
        {draft ? '进入自查' : started ? '继续课堂' : '直接上课'}
      </Button>
      <Button variant="text" size="sm" icon={<Icon name="document" />} href={`${roomPath(id)}/print`}>打印讲义</Button>
    </>
  );
}

export function ClassroomStart({
  search, settings, onNavigate, preparations, submission: [submission, setSubmission],
}: {
  search: string; settings?: Settings | undefined; onNavigate?: ((href: string) => void) | undefined;
  preparations: ReturnType<typeof useClassroomPreparations>;
  submission: ReturnType<typeof useState<ClassroomSubmission>>;
}) {
  const attempt = submission && 'operation' in submission ? submission : undefined;
  const pending = attempt?.operation;
  const busy = Boolean(attempt?.controller);
  const locked = Boolean(submission);
  const direct = attempt?.targetKey !== undefined;
  const query = useMemo(() => new URLSearchParams(search), [search]);
  const currentObject = useMemo(() => recordFromQuery(query), [query]);
  const sessionParam = query.get('session')?.trim() ?? '';
  const initialTopic = query.get('topic')?.trim() ?? '';
  const [topic, setTopic, clearTopicDraft] = usePersistentDraft(TOPIC_DRAFT);
  const [selectedItems, setSelectedItems] = useState<StudyObjectItem[]>(() => attempt?.selectedItems ?? []);
  const [chosenDuration, setChosenDuration] = useState<ClassroomDurationValue | null>(direct ? null : attempt?.minutes ?? null);
  const [launchError, setLaunchError] = useState<{ key?: string | undefined; message: string }>();
  const [topicOnlyCourse, setTopicOnlyCourse] = useState<string>();
  const [skipMethod, setSkipMethod] = useState(false);
  const [customOpen, setCustomOpen] = useState(
    () => Boolean(currentObject || initialTopic || (attempt && !direct)),
  );
  const [detailsOpen, setDetailsOpen] = useState(
    () => Boolean(currentObject || (attempt?.selectedItems?.length ?? 0) > 0),
  );
  const [filter, setFilter] = useState<'all' | 'pending' | 'ready'>('all');
  const [cardPreps, setCardPreps] = useState<Record<string, CardPrep>>({});
  const [sessionLinkState, setSessionLinkState] = useState<'idle' | 'loading' | 'failed'>(sessionParam ? 'loading' : 'idle');
  const [pickedIntent, setPickedIntent] = useState<RhythmIntentId | null>(direct ? null : attempt?.rhythm ?? null);
  const tz = useMemo(() => {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'; } catch { return 'Asia/Shanghai'; }
  }, []);

  const hasQueuedPrep = Object.values(cardPreps).some(s => s.status === 'queued');
  const methods = useLiveResource<{ templates: readonly StudyMethodTemplate[]; recommendedTemplateId?: string }>({
    path: studyMethodPath, watchDeletionWatermark: true,
  });
  const activeClassrooms = useLiveResource<{ items: ClassroomRow[]; firstLessonMinutes?: number }>({
    path: '/classrooms?status=active', pollIntervalMs: hasQueuedPrep ? 6_000 : 0, keepStaleOnError: false,
  });
  const serverHistory = useResource<{ items: ClassroomRow[] }>('/classrooms?limit=20');
  const todayPlan = useResource<TodayPlan>(`/today?timeZone=${encodeURIComponent(tz)}`);
  const reviewQueue = useResource<ReviewQueue>('/review');
  const sending = useRef(false);
  const seenRevision = useRef(preparations.revision);
  useEffect(() => {
    if (seenRevision.current === preparations.revision) return;
    seenRevision.current = preparations.revision;
    activeClassrooms.reload();
  }, [preparations.revision, activeClassrooms.reload]);
  const composedTopic = useMemo(() => formatStudyObjectClassroomTopic(selectedItems, topic), [selectedItems, topic]);
  const draftContent = JSON.stringify([topic.trim(), composedTopic.trim(), currentObject,
    selectedItems.map(item => [studyObjectKey(item), item.recordKind, item.rev])]);
  const route = settings && chatRoute(settings, 'companion');
  const keyFor = (intent: RhythmIntentId) => {
    const template = resolveRhythmPresetTemplate(methods.data?.templates, intent);
    return preparationKey(JSON.stringify([draftContent, route, template?.templateId, template?.version]));
  };
  const topicKey = useMemo(() => preparationKey(JSON.stringify(topic.trim())), [topic]);
  const linked = Boolean(currentObject || selectedItems.length);
  const related = !linked && preparations.items.some(item => item.linkedTopic === topicKey && !item.collapsed && !item.roomId);
  const prior = preparations.items.find(item => item.key === keyFor(item.rhythm));
  const rhythmIntent = pickedIntent ?? prior?.rhythm ?? inferDefaultRhythmIntent(
    methods.data?.templates,
    remembered('study-method-selected:v1'),
    methods.data?.recommendedTemplateId,
  );
  const selectRhythmIntent = (next: RhythmIntentId) => {
    setSkipMethod(false);
    setPickedIntent(next);
    const preset = RHYTHM_INTENT_PRESETS.find(item => item.value === next);
    if (preset) remember('study-method-selected:v1', preset.templateId);
  };
  const effectiveMinutes = chosenDuration ?? prior?.minutes
    ?? snapDurationBudget(todayPlan.data?.assumedMinutes ?? todayPlan.data?.totalMinutes);

  const activeSearch = useRef<string | null>(search);
  useLayoutEffect(() => {
    activeSearch.current = search;
    if (currentObject || initialTopic) setCustomOpen(true);
    if (currentObject) setDetailsOpen(true);
    setLaunchError(undefined);
    return () => { activeSearch.current = null; };
  }, [search, currentObject, initialTopic]);
  useEffect(() => {
    if (initialTopic && !topic.trim() && !pending) setTopic(initialTopic);
  }, [initialTopic, setTopic, topic, pending]);

  useEffect(() => {
    if (!sessionParam) return;
    if (!ROOM_ID_RE.test(sessionParam)) return setSessionLinkState('failed');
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

  const selectedTemplate = resolveRhythmPresetTemplate(methods.data?.templates, rhythmIntent);
  const key = keyFor(rhythmIntent);
  const effectiveObject = currentObject ?? extractSingleCurrentObject(selectedItems);
  const selection = (includeContext: boolean) => ({
    ...(route && { route }), ...(includeContext && effectiveObject && { currentObject: effectiveObject }),
    ...(selectedTemplate && {
      studyMethodTemplateId: selectedTemplate.templateId, studyMethodTemplateVersion: selectedTemplate.version,
    }),
  });
  const incomplete = linked && (!effectiveObject || selectedItems.length + Number(!!currentObject) > 1);
  const methodUnavailable = !selectedTemplate && Boolean(methods.error || methods.data);
  const courseMethodReady = (courseKey: string | undefined) =>
    !!selectedTemplate || (methodUnavailable && !!courseKey && topicOnlyCourse === courseKey);
  const cannotBind = incomplete || Boolean(effectiveObject && !route?.accountRevision)
    || (!selectedTemplate && !(skipMethod && methodUnavailable && !linked));
  const active = activeClassrooms.data?.items ?? [];
  const readyCount = active.filter(room => handoutReady(room) && !room.started).length;
  const firstMinutes = activeClassrooms.data?.firstLessonMinutes;
  const minutes = firstMinutes ?? Number(effectiveMinutes);
  const firstLessonFallback = !effectiveObject && Boolean(firstMinutes);
  const awaitingDuration = !activeClassrooms.data;
  const blocked = awaitingDuration || Boolean((effectiveObject && !route?.accountRevision) || (!route && !firstLessonFallback));
  const hasTopicInput = Boolean(composedTopic.trim());
  const draftKey = JSON.stringify([key, effectiveMinutes, rhythmIntent]);
  const currentPrep = preparations.items.find(item => item.key === key
    && item.minutes === effectiveMinutes && item.rhythm === rhythmIntent);
  const canPrepare = !currentPrep || ['unknown', 'failed', 'cancelled', 'paused'].includes(currentPrep.status);
  const error = launchError && (!launchError.key || launchError.key === draftKey) ? launchError.message : '';
  const pendingObject = pending?.body.currentObject;
  const selectionChanged = Boolean(pending && (pendingObject?.kind !== effectiveObject?.kind
    || pendingObject?.id !== effectiveObject?.id || pendingObject?.rev !== effectiveObject?.rev));
  const retryCustom = !!pending && !direct && !selectionChanged && pending.body.topic === composedTopic.trim();
  const matchesCourse = (key: string | undefined, title: string) =>
    direct && attempt?.targetKey === key && pending?.body.topic === title.trim();
  const canSubmit = !busy && !blocked && !cannotBind && hasTopicInput && (locked ? retryCustom : canPrepare && currentPrep?.status !== 'unknown');
  const courseEntries = useMemo(() => {
    const activeByNorm = new Map<string, ClassroomRow>();
    for (const room of active) {
      const key = normTopicKey(room.topic);
      if (key && !activeByNorm.has(key)) activeByNorm.set(key, room);
    }
    return buildCuratedCourses(reviewQueue.data, todayPlan.data).map(course => {
      const localPrep = cardPreps[course.key];
      const current = activeByNorm.get(normTopicKey(course.title));
      const roomId = current?.id ?? localPrep?.roomId;
      const state = current
        ? current.handoutDegraded ? 'draft' : handoutReady(current) && !current.started ? 'ready' : 'active'
        : localPrep?.status === 'queued' ? 'prepping' : localPrep?.status ?? 'pending';
      return { course, localPrep, roomId, state, current };
    });
  }, [active, cardPreps, reviewQueue.data, todayPlan.data]);

  const readyCourses = courseEntries.filter(e => e.state === 'ready');
  const pendingCourses = courseEntries.filter(e => !e.roomId);
  const filteredCourses = filter === 'all' ? courseEntries : filter === 'ready' ? readyCourses : pendingCourses;
  const quickIntents = useMemo(() => {
    const items: Array<{
      key: string;
      label: string;
      topic: string;
      minutes?: string;
      tone?: 'amber' | 'sage' | 'neutral';
    }> = [];
    const seen = new Set<string>();
    for (const { course } of courseEntries) {
      if (items.length >= 3) break;
      const key = normTopicKey(course.title);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      items.push({
        key: course.key,
        label: course.title,
        topic: course.title,
        minutes: course.minutes,
        tone: course.sourceKind === 'mistake' ? 'amber' : 'sage',
      });
    }
    for (const fallback of CLASSROOM_FALLBACK_INTENTS) {
      if (items.length >= 4) break;
      const key = normTopicKey(fallback.label);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({
        key: fallback.key,
        label: fallback.label,
        topic: fallback.topic,
        minutes: fallback.minutes,
        tone: 'neutral',
      });
    }
    return items;
  }, [courseEntries]);
  const rhythmLabel = RHYTHM_INTENT_PRESETS.find(p => p.value === rhythmIntent)?.label ?? '默认节奏';

  function applyQuickIntent(intentTopic: string, intentMinutes?: string) {
    if (locked) return;
    setTopic(intentTopic.slice(0, 300));
    if (intentMinutes) {
      const snapped = snapDurationBudget(Number(intentMinutes));
      setChosenDuration(snapped);
    }
  }

  function handoffClassroomToCopilot(overrideTopic?: string) {
    const focusTopic = (overrideTopic ?? composedTopic).trim();
    const title = '课前备课协同';
    const topicLabel = focusTopic || '临时约课';
    const contextParts = [
      focusTopic ? `想学方向：${focusTopic}` : '',
      currentObject ? `随课材料：${recordLabel(currentObject)}` : '',
      selectedItems.length ? `已选学习项：${selectedItems.map(i => i.title).join('、')}` : '',
    ].filter(Boolean);
    const contextText = contextParts.join(' · ') || '从课堂页发起备课讨论';
    const draftBody = focusTopic
      ? `我想开一节关于「${focusTopic}」的课，先和你聊两句定一下讲课重点和节奏（约 ${minutes} 分钟）。`
      : '我准备开一节新课，先和你聊两句帮我挑个最值得现在突破的知识点和讲课节奏吧。';
    setPendingCompanionDraft({ title, topic: topicLabel, draft: draftBody });
    citeToCompanionDrawer({ title, topic: topicLabel, text: contextText });
    openDeskLens('companion');
    if (!busy) {
      setCustomOpen(false);
      setSkipMethod(false);
    }
  }
  const historyRooms = useMemo<ClassroomRow[]>(() => {
    const activeIds = new Set(active.map(r => r.id));
    const serverItems = serverHistory.data?.items;
    if (serverItems?.length) return serverItems.filter(p => !activeIds.has(p.id));
    return serverHistory.error || !serverItems
      ? recentRooms().filter(p => !activeIds.has(p.id)).map(p => ({ id: p.id, topic: p.topic, status: 'finished' as const }))
      : [];
  }, [active, serverHistory.data, serverHistory.error]);

  function openRoom(room: Pick<Classroom, 'id' | 'topic'>, custom = true) {
    rememberRoom(room.id, room.topic);
    if (custom) {
      if (remembered(TOPIC_DRAFT) === topic) clearTopicDraft();
      setSelectedItems([]);
    }
    setSkipMethod(false);
    setCustomOpen(false);
    navigateSpa(roomPath(room.id), onNavigate);
  }

  async function launchTopic(nextTopic: string, nextMinutes?: string, targetKey?: string, includeContext = false) {
    if (sending.current || busy || blocked) return;
    if (!pending && (includeContext ? cannotBind : !courseMethodReady(targetKey))) return;
    const clean = nextTopic.trim();
    if (locked && !(includeContext ? retryCustom : matchesCourse(targetKey, clean))) return;
    if (!clean) return;
    sending.current = true;
    const chosenMinutes = firstMinutes ?? nextMinutes ?? effectiveMinutes;
    const rationale = courseEntries.find(({ course }) => course.key === targetKey)?.course.rationale;
    const operation: StartWrite = pending ?? {
      path: '/classrooms',
      body: {
        requestId: requestId(), topic: clean, ...(rationale ? { rationale } : {}),
        ...(chosenMinutes && { minutes: Number(chosenMinutes) }),
        ...selection(includeContext),
      },
    };
    if (includeContext) {
      setChosenDuration(effectiveMinutes);
      setPickedIntent(rhythmIntent);
    }
    const controller = new AbortController();
    const request = attempt ?? {
      operation, targetKey, minutes: effectiveMinutes, rhythm: rhythmIntent,
      selectedItems: includeContext
        ? selectedItems.map(({ id, kind, title, rev, recordKind }) => ({ id, kind, title, rev, recordKind }))
        : [],
    };
    setTopicOnlyCourse(undefined);
    setSubmission({ ...request, controller });
    setLaunchError(undefined);
    try {
      const room = await api<Classroom>(operation.path, { method: 'POST', body: operation.body, signal: controller.signal });
      if (activeSearch.current !== search) {
        // The originating form may have unmounted. Don't erase a newer draft from another tab.
        if (includeContext && remembered(TOPIC_DRAFT) === topic) clearTopicDraft();
        setSubmission({ roomId: room.id, custom: includeContext });
      } else {
        setSubmission(undefined);
        openRoom(room, includeContext);
      }
    } catch (failure) {
      // A lost response or stopped wait does not prove the classroom wasn't created.
      const uncertain = failure instanceof ApiError && (failure.status === 408 || failure.code === 'effect_outcome_unknown');
      if (!rejected(failure) || uncertain) {
        if (failure instanceof ApiError && failure.code === 'external_source_unconfirmed') {
          setLaunchError({ message: failure.message });
        }
        setSubmission(request);
        return;
      }
      setSubmission(undefined);
      if (activeSearch.current === search) {
        setLaunchError({ key: includeContext ? draftKey : undefined, message: formatLearnerError(failure) });
      }
    } finally {
      sending.current = false;
    }
  }

  async function prepCourse(course: CuratedCourse) {
    const cur = cardPreps[course.key];
    if (cur?.status === 'prepping' || cur?.status === 'queued' || !courseMethodReady(course.key)) return;
    setTopicOnlyCourse(undefined);
    setCardPreps(prev => ({ ...prev, [course.key]: { status: 'prepping' } }));
    try {
      const res = await prepClassroom({
        ...selection(false),
        topic: course.title, minutes: firstMinutes ?? Number(course.minutes),
        ...(course.rationale ? { rationale: course.rationale } : {}),
      });
      if (res.mode === 'ready' && res.classroom) {
        const room = res.classroom;
        rememberRoom(room.id, room.topic);
        setCardPreps(prev => ({ ...prev, [course.key]: { status: handoutReady(room) ? 'ready' : 'draft', roomId: room.id } }));
        activeClassrooms.reload();
      } else {
        setCardPreps(prev => ({ ...prev, [course.key]: { status: 'queued', message: '教研团正在准备讲义，做好后会放在页面顶部' } }));
      }
    } catch (failure) {
      setCardPreps(prev => ({ ...prev, [course.key]: { status: 'error', message: formatLearnerError(failure, '后台备课请求失败，请稍后重试。') } }));
    }
  }

  function prepModal() {
    if (!canPrepare || !hasTopicInput || locked || sending.current) return;
    if (cannotBind && currentPrep?.status !== 'paused') return;
    setLaunchError(undefined);
    setChosenDuration(effectiveMinutes);
    setPickedIntent(rhythmIntent);
    void preparations.submit({
      key, selection: selection(true), topic: composedTopic.trim(), minutes: effectiveMinutes, rhythm: rhythmIntent,
      effectiveMinutes: currentPrep?.effectiveMinutes ?? minutes,
      ...(linked && { linkedTopic: topicKey }),
    }, currentPrep);
  }

  function prepReceipt(item: Preparation) {
    const failed = item.status === 'failed' || item.status === 'cancelled';
    const roomId = item.roomId;
    const uncertain = item.status === 'unknown' || item.status === 'disconnected';
    const waiting = item.status === 'sending' || item.status === 'checking' || item.status === 'running';
    const action = roomId ? (
      <Button type="button" variant="tonal" size="sm" href={roomPath(roomId)} onNavigate={onNavigate}
        onClick={() => rememberRoom(roomId, item.topic)}>{item.status === 'draft' ? '进入自查' : '进入课堂'}</Button>
    ) : item.status === 'paused' && !customOpen ? (
      <Button variant="text" size="sm" onClick={() => void preparations.reconnect(item)}>恢复跟踪</Button>
    ) : failed && !customOpen && item.topic ? (
      <Button variant="text" size="sm" onClick={() => void preparations.submit(item, item)}>重试备课</Button>
    ) : uncertain || waiting ? (
      <>
        {uncertain && <Button variant="text" size="sm" onClick={() => void preparations.reconnect(item)}>重新核对</Button>}
        <Button variant="text" size="sm" onClick={() => preparations.pause(item)}>暂停跟踪</Button>
      </>
    ) : undefined;
    return (
      <Banner key={item.requestId} className="classroom-prep-receipt" action={action}
        tone={failed ? 'danger' : uncertain ? 'amber' : roomId ? 'sage' : 'info'}
        onDismiss={roomId || failed ? () => preparations.dismiss(item) : undefined}>
        <strong>{item.topic || (item === currentPrep ? composedTopic : '上次备课')} · {item.effectiveMinutes ?? item.minutes} 分钟　</strong>
        {!customOpen && <span>{new Date(item.submitted).toLocaleString()} · {item.linkedTopic && '有关联 · '}</span>}
        {item.failure ?? prepLabels[item.status]}
      </Banner>
    );
  }

  const completed = submission && 'roomId' in submission ? submission : undefined;
  const completedId = completed?.roomId;
  useLayoutEffect(() => {
    if (!completed?.custom) return;
    setSelectedItems([]);
    setChosenDuration(null);
    setPickedIntent(null);
    setTopic(remembered(TOPIC_DRAFT) ?? '');
  }, [completed, setTopic]);
  useEffect(() => {
    if (completedId || (pending && !busy)) activeClassrooms.reload();
  }, [completedId, pending, busy, activeClassrooms.reload]);

  const deepLinkBanner = sessionParam
    ? (sessionLinkState === 'loading'
      ? { loading: '正在打开这次课堂记录…' }
      : { tone: 'amber' as const, text: '找不到这次课堂记录，可能已被归档或链接已失效。' })
    : query.has('record') && !currentObject
      ? { tone: 'danger' as const, text: '记录链接已失效，请从原记录重新进入。' } : null;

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

  const allLoaded = [activeClassrooms, todayPlan, reviewQueue].every(r => r.data !== undefined || Boolean(r.error));
  const emptyShelf = allLoaded && active.length === 0 && courseEntries.length === 0;
  const launchProgressBar = (
    <div className="classroom-prep-progress" role="status">
      <LoadingIndicator inline label="教研团正在准备这节课的讲义…" />
      <Button type="button" variant="text" size="sm" onClick={() => attempt?.controller?.abort()}>停止等待</Button>
    </div>
  );

  const receipt = completedId ? (
    <Banner tone="sage" action={<Button type="button" variant="text" size="sm" onClick={() => setSubmission(undefined)}>知道了</Button>}>
      上一次提交已开课。
      <Button type="button" variant="text" size="sm" onClick={() => {
        setSubmission(undefined);
        navigateSpa(roomPath(completedId), onNavigate);
      }}>进入课堂</Button>
    </Banner>
  ) : pending && !busy && (
    <Banner tone="amber" action={
      <Button type="button" variant="text" size="sm" onClick={() => setSubmission(undefined)}>已核对，放弃重试</Button>
    }>
      上次开课结果未知，请先核对进行中的课堂。
      {direct ? '如需重试，请使用原推荐微课。' : selectionChanged ? '随课材料已变更，回到原选择才能重试。'
        : retryCustom ? '重试会沿用原请求。' : '当前草稿与原提交不同，无法重试。'}
    </Banner>
  );

  return (
    <div className="classroom-start">
      <PageTitle title="课堂" meta="教研团按你的错因、目标与讲义提前备好的微课">
        {!emptyShelf && (
          <Button variant="tonal" size="sm" icon={<Icon name="plus" />} onClick={() => setCustomOpen(true)}>临时约课</Button>
        )}
      </PageTitle>
      {firstMinutes && <Banner tone="info">首课体验约 {firstMinutes} 分钟，结课或归档后可选择常规时长。</Banner>}
      {awaitingDuration && <Banner tone="info" action={activeClassrooms.error &&
        <Button size="sm" onClick={() => activeClassrooms.reload()}>重新核对</Button>}>正在核对本次课时…</Banner>}
      {!awaitingDuration && (!route || blocked) && (
        <Banner tone="amber" action={<Button variant="text" size="sm" href="/me?section=models" onNavigate={onNavigate}>前往设置模型</Button>}>
          {effectiveObject && !route?.accountRevision
            ? '请先确认模型账户，才能带上所选材料开课。'
            : firstLessonFallback
              ? '暂时没有可用模型，首课可以先做自查。'
              : '请先在设置中配置可用模型，才能开启新的课堂。'}
        </Banner>
      )}
      {!customOpen && error && <Banner tone="danger">{error}</Banner>}
      {!customOpen && receipt}
      {!customOpen && preparations.items.filter(item => !item.collapsed).map(prepReceipt)}
      {!customOpen && busy && <SurfaceCard tone="low" pad="compact">{launchProgressBar}</SurfaceCard>}

      <SurfaceCard as="section" tone="lowest" pad="comfortable" className="classroom-quick-entry"
        aria-labelledby="classroom-quick-entry-title">
        <div className="classroom-quick-head">
          <h2 id="classroom-quick-entry-title">选一个想学方向，或直接说一句开始上课</h2>
          <Button type="button" variant="tonal" size="sm" onClick={() => handoffClassroomToCopilot()}>
            先和 Copilot 聊两句备课
          </Button>
        </div>
        <div className="classroom-quick-chips" role="group" aria-label="快捷开课意图">
          {quickIntents.map(intent => (
            <Chip
              key={intent.key}
              tone={intent.tone}
              selected={topic.trim() === intent.topic}
              onClick={() => applyQuickIntent(intent.topic, intent.minutes)}
            >
              {intent.label}
            </Chip>
          ))}
        </div>
        <form
          className="classroom-quick-form"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (canSubmit) void launchTopic(composedTopic, effectiveMinutes, undefined, true);
          }}
        >
          <input
            type="text"
            className="classroom-quick-input"
            aria-label="直接说一句开始上课"
            maxLength={300}
            value={topic}
            disabled={locked}
            onChange={e => setTopic(e.target.value)}
            placeholder="例如：讲清贝叶斯定理的直觉，或者帮我拆解刚才那道错题…"
          />
          <Button type="submit" variant="filled" size="sm" loading={busy && !direct} disabled={!canSubmit}>
            {busy && !direct ? '正在开课…' : awaitingDuration ? '核对课时中' : `开始上课 · ${minutes} 分钟`}
          </Button>
          <Button type="button" variant="text" size="sm" onClick={() => setCustomOpen(true)}>
            补充细节
          </Button>
        </form>
      </SurfaceCard>

      <section className="classroom-shelf" aria-label="进行中的课堂">
        <div className="classroom-section-head">
          <h2>进行中的课堂</h2>
          {!emptyShelf && (
            <span>
              {readyCount ? `${readyCount} 节课已备好，点开就能学`
                : active.length ? '选择一节课继续学习' : '选一节推荐微课直接开课，或先准备讲义'}
            </span>
          )}
        </div>
        {active.length > 0 ? (
          <div className="classroom-ready-grid">
            {active.map(room => {
              const total = room.blockCount ?? room.stepCount ?? 0;
              const done = room.blockCount ? (room.completedBlocks ?? 0) : (room.completedSteps ?? 0);
              const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
              return (
                <ShelfCard
                  key={room.id} className="classroom-ready-card" title={room.topic || '未命名课堂'}
                  duration={room.minutes ? `${room.minutes} 分钟` : undefined}
                  chips={<>
                    <Chip tone={handoutReady(room) ? 'sage' : 'info'}>
                      {room.handoutDegraded ? DRAFT_LABEL : room.started ? '进行中' : handoutReady(room) ? '活讲义已就绪' : '正在上课'}
                    </Chip>
                    {handoutReady(room) && room.preparedByJobId && <Chip tone="neutral">教研团预备</Chip>}
                  </>}
                  body={<>
                    <p className="classroom-card-sub">
                      {room.handoutDegraded
                        ? '可以先做自查，也可以重新准备讲义。'
                        : room.blockCount
                          ? `活讲义 · 已推进 ${done}/${room.blockCount} 块`
                          : <MathLabel text={`当前进度：${room.activeStepTitle ?? '进行中'}`} />}
                    </p>
                    {total > 0 && <div className="classroom-card-track" aria-hidden="true"><span style={{ width: `${pct}%` }} /></div>}
                  </>}
                  actions={<RoomOpenActions id={room.id} topic={room.topic} draft={!!room.handoutDegraded}
                    started={!!room.started} onNavigate={onNavigate} />}
                />
              );
            })}
          </div>
        ) : courseEntries.length > 0 ? (
          <SurfaceCard tone="low" pad="compact" className="classroom-shelf-hint">
            <span>当前没有进行中的课堂——教研团已在下方按你的错因与节奏排好微课，点任意一节即可直接上课，或先后台备好活讲义。</span>
          </SurfaceCard>
        ) : emptyShelf ? (
          <CalmEmptyCard
            title="教研团还在等你交入第一份学习资料"
            description="交入笔记、错题或试卷后，教研团会为你安排微课、准备讲义。你也可以现在就选个主题开课。"
            action={<div className="classroom-card-actions">
              <Button variant="filled" size="sm" onClick={() => setCustomOpen(true)}>临时约课</Button>
              <Button variant="tonal" size="sm" href="/materials" onNavigate={onNavigate}>去材料库</Button>
            </div>}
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
                待备课 {pendingCourses.length}
              </Chip>
              <Chip selected={filter === 'ready'} onClick={() => setFilter('ready')}>已备好 {readyCourses.length}</Chip>
            </div>
          </div>
          {filteredCourses.length > 0 ? (
            <div className="classroom-course-grid">
              {filteredCourses.map(({ course, localPrep, roomId, state, current }) => {
                const matching = matchesCourse(course.key, course.title);
                const launchingThis = busy && matching;
                const preppingThis = localPrep?.status === 'prepping' || localPrep?.status === 'queued';
                return (
                  <ShelfCard
                    key={course.key} className={`classroom-course-card ${state === 'ready' ? 'is-ready' : ''}`}
                    title={course.title} duration={`${current?.minutes ?? firstMinutes ?? course.minutes} 分钟`}
                    chips={<>
                      <Chip tone={course.sourceKind === 'mistake' ? 'amber' : 'sage'}>
                        {course.sourceKind === 'mistake' ? '错因微课' : '主线微课'}
                      </Chip>
                      {state === 'ready' && <Chip tone="sage">已备好</Chip>}
                      {state === 'active' && <Chip tone="info">进行中</Chip>}
                      {state === 'draft' && <Chip tone="info">{DRAFT_LABEL}</Chip>}
                      {state === 'prepping' && <Chip tone="info">备讲义中…</Chip>}
                    </>}
                    body={<>
                      <p className="classroom-course-reason"><MathLabel text={course.reason} /></p>
                      {course.rationale && <p className="classroom-card-sub"><MathLabel text={course.rationale} /></p>}
                      {!roomId && !matching && !selectedTemplate && (
                        <Banner tone="amber" action={methodUnavailable && !courseMethodReady(course.key) && (
                          <Button type="button" size="sm" variant="text" onClick={() => setTopicOnlyCourse(course.key)}>
                            仅按主题
                          </Button>
                        )}>
                          {!methodUnavailable ? '正在核对学法…' : courseMethodReady(course.key)
                            ? '本次只按主题开课或备课。' : '学法不可用，请刷新重试，或选择仅按主题。'}
                        </Banner>
                      )}
                      {!roomId && localPrep?.message && (
                        <p className={`classroom-course-status ${localPrep.status === 'error' ? 'is-error' : ''}`}>{localPrep.message}</p>
                      )}
                    </>}
                    actions={roomId ? (
                      <RoomOpenActions id={roomId} topic={course.title} draft={state === 'draft'}
                        started={!!current?.started} onNavigate={onNavigate} />
                    ) : <>
                      <Button type="button" variant="filled" size="sm" loading={launchingThis}
                        disabled={busy || blocked || (!matching && (locked || !courseMethodReady(course.key)))}
                        onClick={() => void launchTopic(course.title, course.minutes, course.key, false)}>
                        {launchingThis ? '正在开课…' : matching ? '重试开课' : '直接上课'}
                      </Button>
                      <Button type="button" variant="tonal" size="sm" loading={localPrep?.status === 'prepping'}
                        disabled={awaitingDuration || preppingThis || locked || !courseMethodReady(course.key)}
                        onClick={() => void prepCourse(course)}>
                        {localPrep?.status === 'queued' ? '后台备课中…' : '先后台备讲义'}
                      </Button>
                    </>}
                  />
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
            <span>已归档讲义随时可回看与打印</span>
          </div>
          <SegmentedList>
            {historyRooms.map(room => {
              const progressText = room.handoutDegraded ? '自查草稿' : room.blockCount
                ? `${room.completedBlocks ?? 0}/${room.blockCount} 块讲义`
                : room.stepCount ? `${room.completedSteps ?? 0}/${room.stepCount} 步` : '';
              const subtitle = [CLASSROOM_STATUS_LABEL[room.status] ?? '课堂记录', room.minutes ? `${room.minutes} 分钟` : '', progressText]
                .filter(Boolean).join(' · ');
              return (
                <SegmentedItem key={room.id} className="classroom-archive-item">
                  <a className="classroom-room-link" href={roomPath(room.id)} onClick={() => rememberRoom(room.id, room.topic)}>
                    <div className="classroom-room-copy">
                      <strong><MathLabel text={room.topic || '打开课堂记录'} /></strong><span>{subtitle}</span>
                    </div>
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

      <ModalDialog open={customOpen} onClose={() => { if (!busy) { setCustomOpen(false); setSkipMethod(false); } }}
        title="选一个想学方向，或直接说一句开始上课"
        subtitle="点选方向或一句话描述即可开课，关联材料与节奏按需展开"
        className="classroom-custom-dialog">
        <form className="classroom-modal-form" onSubmit={(e: FormEvent) => {
          e.preventDefault();
          if (canSubmit) void launchTopic(composedTopic, effectiveMinutes, undefined, true);
        }}>
          {currentObject && (
            <Banner tone="sage" action={<Button variant="text" size="sm" href="/classroom" onNavigate={onNavigate}>解除关联</Button>}>
              随课材料：<RecordTitle record={currentObject} />
            </Banner>
          )}
          {selectedItems.length > 0 && (
            <StudyObjectChips items={selectedItems} disabled={locked}
              onRemove={item => setSelectedItems(prev => prev.filter(p => studyObjectKey(p) !== studyObjectKey(item)))} />
          )}
          <div className="classroom-quick-chips" role="group" aria-label="快捷开课方向">
            {quickIntents.map(intent => (
              <Chip
                key={intent.key}
                tone={intent.tone}
                selected={topic.trim() === intent.topic}
                onClick={() => applyQuickIntent(intent.topic, intent.minutes)}
              >
                {intent.label}
              </Chip>
            ))}
          </div>
          <div className="classroom-modal-input-row">
            <textarea
              className="classroom-modal-input" aria-label="这节课想学什么" required={selectedItems.length === 0}
              maxLength={300} rows={1} value={topic} disabled={locked} onChange={e => setTopic(e.target.value)}
              onKeyDown={(e: KeyboardEvent<HTMLTextAreaElement>) => {
                const submitKey = e.key === 'Enter' && (!e.shiftKey || e.metaKey || e.ctrlKey);
                if (submitKey && !isImeComposing(e)) {
                  e.preventDefault();
                  e.currentTarget.form?.requestSubmit();
                }
              }}
              placeholder={selectedItems.length > 0
                ? `已选 ${selectedItems.length} 项，可直接点击「开始上课」，或补充一句想重点讲的地方…`
                : '直接说一句想学的知识点、题目或困惑…'}
            />
            {!locked && <Dictation compact append={spoken => setTopic(prev => (prev + spoken).slice(0, 300))} />}
          </div>
          <div className="classroom-modal-copilot-row">
            <Button type="button" variant="tonal" size="sm" onClick={() => handoffClassroomToCopilot()}>
              先和 Copilot 聊两句备课
            </Button>
            <span className="classroom-inline-hint">不确定讲什么？让教研团先帮你定焦点</span>
          </div>
          <details
            className="classroom-modal-details"
            open={detailsOpen}
            onToggle={e => setDetailsOpen(e.currentTarget.open)}
          >
            <summary className="classroom-modal-details-summary">
              补充细节（选学习项 · {rhythmLabel} · {minutes} 分钟）
            </summary>
            <div className="classroom-modal-details-body">
              <div className="classroom-modal-tools">
                <StudyObjectPickerTrigger selected={selectedItems} onChange={setSelectedItems} label="选学习项"
                  title="选择要加入本节课的学习项" confirmLabel="加入本课" disabled={locked} />
              </div>
              <div className="classroom-modal-presets">
                <ConnectedGroup
                  size="sm" ariaLabel="本课节奏意图" value={rhythmIntent} onChange={selectRhythmIntent}
                  options={RHYTHM_INTENT_PRESETS.map(p => ({ value: p.value, label: p.label, disabled: locked }))}
                />
                {!firstMinutes && <ConnectedGroup
                  size="sm" ariaLabel="本课预计时长" value={effectiveMinutes} onChange={setChosenDuration}
                  options={CLASSROOM_DURATION_PRESETS.map(p => ({ value: p.value, label: p.label, disabled: locked }))}
                />}
              </div>
              <p className="classroom-inline-hint">个性学法微调直接对同伴说一句即可生效，并支持随时撤回。</p>
            </div>
          </details>
          {firstMinutes && <Banner tone="info">本次开课或后台备课均为 {firstMinutes} 分钟首课体验，结课或归档后可自选时长。</Banner>}
          {incomplete && <Banner tone="amber">
            每次只能带一份可读取的材料或作答。请保留一份，或移除全部关联后仅按主题备课。
          </Banner>}
          {effectiveObject && !route?.accountRevision && <Banner tone="amber">
            请先确认模型账户，或移除关联后仅按主题备课。
          </Banner>}
          {!selectedTemplate && <Banner tone="amber" action={methodUnavailable && !linked && !skipMethod && (
            <Button type="button" variant="text" size="sm" onClick={() => setSkipMethod(true)}>仅按主题</Button>
          )}>
            {!methodUnavailable ? '正在核对所选学法…' : linked ? '学法不可用，请换一种学法或移除关联后仅按主题备课。'
              : skipMethod ? '本次仅按主题，不使用学法模板。' : '未能读取学法，请刷新重试或选择仅按主题。'}
          </Banner>}
          {error && <Banner tone="danger">{error}</Banner>}
          {receipt}
          {busy && launchProgressBar}
          {currentPrep && !currentPrep.collapsed && prepReceipt(currentPrep)}
          {related && !currentPrep && (
            <Banner tone="info" action={<Button type="button" variant="text" size="sm" onClick={() => setCustomOpen(false)}>
              查看原任务
            </Button>}>课程架上有带关联的备课。当前草稿未关联材料，将另开一课。</Banner>
          )}
          <div className="classroom-modal-foot">
            {hasTopicInput && !locked && canPrepare && (
              <Button type="button" variant="tonal" size="sm" disabled={(awaitingDuration || cannotBind)
                && currentPrep?.status !== 'paused'} onClick={prepModal}>
                {currentPrep?.status === 'paused' ? '恢复跟踪' : currentPrep ? '重试备课' : related ? '另备一课' : '先后台备讲义'}
              </Button>
            )}
            <Button type="submit" variant="filled" size="sm" loading={busy} disabled={!canSubmit}>
              {busy ? '正在开课…' : pending && !direct ? '重试开课'
                : currentPrep?.status === 'paused' ? '另开新课' : '开始上课'}
            </Button>
          </div>
        </form>
      </ModalDialog>
    </div>
  );
}
