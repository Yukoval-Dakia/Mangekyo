import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type KeyboardEvent } from 'react';
import { api, formatLearnerError, remember, remembered, requestId, type Settings } from './api';
import { recordFromQuery, recordLabel } from './current-record';
import { Icon } from './icons';
import { chatRoute } from './model-route';
import { PageTitle, useResource } from './workspace';
import { navigateSpa } from './shared/safe-navigation';
import { prepClassroom, recentRooms, rejected, rememberRoom, roomPath, roomApi, type Classroom, type ClassroomWrite } from './classroom-contract';
import { Dictation } from './classroom-voice';
import { StudyMethodTemplateDrawer } from './StudyMethodTemplateDrawer';
import { studyMethodPath, type StudyMethodTemplate } from './study-method-templates-model';
import { observedDeletionWatermark, subscribeDeletionWatermark } from './deletion-watermark';
import {
  Banner, Button, extractSingleCurrentObject, formatStudyObjectClassroomTopic, isImeComposing,
  LoadingIndicator, SegmentedItem, SegmentedList, StudyObjectChips, StudyObjectPickerTrigger,
  studyObjectKey, usePersistentDraft, useLiveResource, type StudyObjectItem,
} from './ui';
import './classroom.css';

const DURATION_PRESETS = [
  { value: '', label: '不限' },
  { value: '10', label: '10 分钟' },
  { value: '20', label: '20 分钟' },
  { value: '30', label: '30 分钟' },
  { value: 'custom', label: '自定义' },
] as const;

type ActiveClassrooms = {
  items: { id: string; topic: string; activeStepTitle: string; handoutReady?: true; blockCount?: number; preparedByJobId?: string }[];
};
type ServerClassroomItem = {
  id: string;
  topic: string;
  status: 'active' | 'finished' | 'archived';
  minutes?: number;
  activeStepTitle?: string | null;
  stepCount?: number;
  completedSteps?: number;
};
type ClassroomHistoryResponse = { items: ServerClassroomItem[] };
type TodaySuggestionSource = {
  items?: readonly {
    candidate?: {
      id?: string;
      topic?: string;
      title?: string;
      minutes?: number;
      reason?: string;
    };
  }[];
};
type ReviewSuggestionSource = readonly {
  id?: string;
  concept?: string;
  prompt?: string;
  faultSummary?: string;
}[];
type LessonStarter = {
  key: string;
  item: StudyObjectItem;
  note: string;
  minutes?: string;
};

const CLASSROOM_STATUS_LABEL: Record<ServerClassroomItem['status'], string> = {
  active: '上课中',
  finished: '已结课',
  archived: '已归档',
};
const PREP_STAGES = [
  '正在整理主题与学法模板…',
  '正在结合你的学习记录编排本课讲义与步骤…',
  '正在核对关键例题与互动练习，即将进入课堂…',
];

function cleanTopicLabel(raw: string | undefined): string {
  if (!raw) return '';
  return raw
    .replace(/^(?:摸底自测|巩固练习|复习回顾|专项练习|梳理)[:：]\s*/u, '')
    .replace(/（\d+\s*题）$/u, '')
    .trim();
}

export function ClassroomStart({ settings, onNavigate }: { settings?: Settings | undefined; onNavigate?: ((href: string) => void) | undefined }) {
  const query = useMemo(() => new URLSearchParams(location.search), []);
  const currentObject = useMemo(() => recordFromQuery(query), [query]);
  const from = query.get('from');
  const [topic, setTopic, clearTopicDraft] = usePersistentDraft(from ? `draft:classroom-from:${from}` : 'draft:classroom-start:topic');
  const [selectedItems, setSelectedItems] = useState<StudyObjectItem[]>([]);
  const [minutes, setMinutes] = useState('');
  const [durationOpen, setDurationOpen] = useState(false);
  const [customOpen, setCustomOpen] = useState(false);
  const [pending, setPending] = useState<ClassroomWrite>();
  const [busy, setBusy] = useState(false);
  const [prepStage, setPrepStage] = useState(0);
  const [preppingBg, setPreppingBg] = useState(false);
  const [prepNotice, setPrepNotice] = useState('');
  const [error, setError] = useState('');
  const methods = useLiveResource<{ templates: readonly StudyMethodTemplate[] }>({
    path: studyMethodPath, watchDeletionWatermark: true,
  });
  const [selectedTemplateId, selectTemplateId] = useState(() => remembered('study-method-selected:v1') ?? 'predict_counterexample_check');
  const generation = useSyncExternalStore(subscribeDeletionWatermark, observedDeletionWatermark);
  function selectTemplate(id: string) {
    selectTemplateId(id);
    remember('study-method-selected:v1', id);
  }
  const [methodDrawerOpen, setMethodDrawerOpen] = useState(false);
  const tz = useMemo(() => {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'; }
    catch { return 'Asia/Shanghai'; }
  }, []);
  const activeClassrooms = useResource<ActiveClassrooms>('/classrooms?status=active');
  const serverHistory = useResource<ClassroomHistoryResponse>('/classrooms?limit=20');
  const todayPlan = useResource<TodaySuggestionSource>(`/today?timeZone=${encodeURIComponent(tz)}`);
  const reviewQueue = useResource<ReviewSuggestionSource>('/review');
  const topicInput = useRef<HTMLTextAreaElement>(null);
  const sending = useRef(false);
  const startAbort = useRef<AbortController | null>(null);
  const [seed, setSeed] = useState<'loading' | 'ready' | 'failed'>(from ? 'loading' : 'ready');

  useEffect(() => {
    if (!busy) {
      setPrepStage(0);
      return;
    }
    const t1 = window.setTimeout(() => setPrepStage(1), 4000);
    const t2 = window.setTimeout(() => setPrepStage(2), 14000);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [busy]);

  useEffect(() => {
    if (!from) return;
    const controller = new AbortController();
    void api<Classroom>(roomApi(from), { signal: controller.signal }).then(prior => {
      if (prior.id !== from || prior.carePause) throw new Error();
      if (controller.signal.aborted) return;
      setTopic(prior.topic);
      setMinutes(String(prior.minutes));
      if (!['10', '20', '30'].includes(String(prior.minutes))) setCustomOpen(true);
      setSeed('ready');
    }).catch(() => { if (!controller.signal.aborted) setSeed('failed'); });
    return () => controller.abort();
  }, [from]);

  const selectedTemplate = methods.data?.templates.find(item => item.templateId === selectedTemplateId);
  const missingSelectedTemplate = Boolean(selectedTemplateId && !selectedTemplate);
  const route = settings && chatRoute(settings, 'companion');
  const effectiveObject = currentObject ?? extractSingleCurrentObject(selectedItems);
  const blocked = !route || (effectiveObject && !route.accountRevision);
  const composedTopic = useMemo(() => formatStudyObjectClassroomTopic(selectedItems, topic), [selectedItems, topic]);
  const hasTopicInput = Boolean(composedTopic.trim());
  const canSubmit = !busy && !blocked && (Boolean(pending) || !missingSelectedTemplate) && hasTopicInput;

  const starters = useMemo<LessonStarter[]>(() => {
    const out: LessonStarter[] = [];
    const seen = new Set<string>();
    const push = (entry: LessonStarter) => {
      const key = entry.item.title.toLowerCase();
      if (!entry.item.title || seen.has(key) || out.length >= 4) return;
      seen.add(key);
      out.push(entry);
    };
    const mistakes = Array.isArray(reviewQueue.data) ? reviewQueue.data : [];
    for (const entry of mistakes) {
      const title = cleanTopicLabel(entry.concept || entry.prompt?.slice(0, 28));
      if (!title) continue;
      push({
        key: `review:${entry.id ?? title}`,
        item: { id: entry.id ?? `mistake:${title}`, kind: 'mistake', title, subtitle: entry.faultSummary?.trim() },
        note: entry.faultSummary?.trim() || '来自待复盘错题',
        minutes: '15',
      });
    }
    for (const item of todayPlan.data?.items ?? []) {
      const c = item.candidate;
      const title = cleanTopicLabel(c?.topic || c?.title);
      if (!title) continue;
      const note = c?.reason?.trim()
        ? c.reason.trim().replace(/[。；;]+$/u, '')
        : '来自你的当前学习进度';
      const rawId = c?.id?.replace(/^concept:/, '').split('@')[0] || `concept:${title}`;
      push({
        key: `today:${c?.id ?? title}`,
        item: { id: rawId, kind: 'concept', title, subtitle: note },
        note,
        ...(c?.minutes && c.minutes >= 5 && c.minutes <= 45 ? { minutes: String(Math.max(10, Math.round(c.minutes / 5) * 5)) } : {}),
      });
    }
    return out;
  }, [reviewQueue.data, todayPlan.data]);

  async function launchTopic(nextTopic: string, nextMinutes?: string) {
    if (sending.current || busy || blocked) return;
    const clean = nextTopic.trim();
    if (!clean) return;
    if (!pending && missingSelectedTemplate) return;
    sending.current = true; setBusy(true); setError('');
    const chosenMinutes = nextMinutes ?? minutes;
    const baseBody = {
      requestId: requestId(),
      topic: clean,
      ...(chosenMinutes && { minutes: Number(chosenMinutes) }),
      ...(effectiveObject && { currentObject: effectiveObject }),
      route,
    };
    const operation = pending ?? {
      path: '/classrooms',
      body: {
        ...baseBody,
        ...(selectedTemplate && { studyMethodTemplateId: selectedTemplate.templateId, studyMethodTemplateVersion: selectedTemplate.version }),
      },
    };
    setPending(operation);
    const controller = new AbortController();
    startAbort.current = controller;
    try {
      const room = await api<Classroom>(operation.path, { method: 'POST', body: operation.body, signal: controller.signal });
      rememberRoom(room.id, room.topic);
      clearTopicDraft();
      setSelectedItems([]);
      navigateSpa(roomPath(room.id), onNavigate);
    } catch (failure) {
      if (controller.signal.aborted) {
        setPending(undefined);
        setError('已取消本次等待，主题草稿已保留。');
      } else {
        if (rejected(failure)) setPending(undefined);
        setError(formatLearnerError(failure, '尚未收到开课回执，草稿已保留，可重新发送。'));
      }
    } finally {
      startAbort.current = null;
      sending.current = false;
      setBusy(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!canSubmit) return;
    await launchTopic(composedTopic);
  }

  function cancelStartWait() {
    startAbort.current?.abort();
  }

  async function handleBgPrep() {
    if (preppingBg || !hasTopicInput) return;
    setPreppingBg(true);
    setError('');
    setPrepNotice('');
    try {
      const res = await prepClassroom({ topic: composedTopic, ...(minutes ? { minutes: Number(minutes) } : {}) });
      if (res.mode === 'ready' && res.classroom) {
        rememberRoom(res.classroom.id, res.classroom.topic);
        clearTopicDraft();
        setSelectedItems([]);
        navigateSpa(roomPath(res.classroom.id), onNavigate);
      } else {
        setPrepNotice('已开始在后台预备讲义，完成后会出现在上方「继续课堂」。');
      }
    } catch (failure) {
      setError(formatLearnerError(failure, '后台备课请求失败，请稍后重试。'));
    } finally {
      setPreppingBg(false);
    }
  }

  function handleTopicKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !isImeComposing(e)) {
      e.preventDefault(); e.currentTarget.form?.requestSubmit();
    }
  }

  function toggleStarter(starter: LessonStarter) {
    if (pending || busy) return;
    const key = studyObjectKey(starter.item);
    setSelectedItems(prev => {
      if (prev.some(item => studyObjectKey(item) === key)) {
        return prev.filter(item => studyObjectKey(item) !== key);
      }
      if (prev.length >= 6) return prev;
      return [...prev, starter.item];
    });
    if (starter.minutes && !minutes) {
      setCustomOpen(!['10', '20', '30'].includes(starter.minutes));
      setMinutes(starter.minutes);
    }
  }

  const active = activeClassrooms.data?.items ?? [];
  const storedRooms = useMemo(() => recentRooms(), []);
  const history = useMemo<ServerClassroomItem[]>(() => {
    const serverItems = serverHistory.data?.items;
    if (serverItems && serverItems.length > 0) {
      return serverItems.filter(p => !active.some(r => r.id === p.id));
    }
    if (serverHistory.error || !serverItems) {
      return storedRooms
        .filter(p => !active.some(r => r.id === p.id))
        .map(p => ({ id: p.id, topic: p.topic, status: 'finished' as const }));
    }
    return [];
  }, [serverHistory.data, serverHistory.error, storedRooms, active]);

  if (seed !== 'ready') {
    return (
      <div className="classroom-start">
        <PageTitle title="学习课堂" />
        {seed === 'loading' ? <LoadingIndicator label="正在读取原课堂主题…" /> : (
          <Banner tone="amber" action={<Button variant="tonal" size="sm" href="/classroom">自行填写主题</Button>}>当前无法读取原课堂主题。</Banner>
        )}
      </div>
    );
  }
  if (query.has('record') && !currentObject) {
    return (
      <div className="classroom-start">
        <PageTitle title="学习课堂" />
        <Banner tone="danger" action={<Button variant="tonal" size="sm" href="/classroom">按主题开课</Button>}>记录链接已失效，请从原记录重新进入。</Banner>
      </div>
    );
  }

  const durationChoice = customOpen || (minutes !== '' && !['10', '20', '30'].includes(minutes)) ? 'custom' : minutes;
  const durationLabel = minutes ? `${minutes} 分钟` : '时长';
  const methodLabel = selectedTemplate?.name ?? (selectedTemplateId ? '核对学法' : '默认学法');

  return (
    <div className="classroom-start">
      <PageTitle title="学习课堂" />

      {active.length > 0 && (
        <section className="classroom-room-list" aria-label="进行中的课堂">
          <h2>继续课堂</h2>
          <SegmentedList>
            {active.map(room => (
              <SegmentedItem key={room.id}>
                <a className="classroom-room-link" href={roomPath(room.id)}>
                  <div className="classroom-room-copy">
                    <strong>{room.topic || '未命名课堂'}</strong>
                    <span>
                      {room.handoutReady ? `活讲义已就绪${room.blockCount ? ` · ${room.blockCount} 块` : ''}` : room.activeStepTitle}
                    </span>
                  </div>
                  <Icon name="chevron" />
                </a>
              </SegmentedItem>
            ))}
          </SegmentedList>
        </section>
      )}

      <form className="classroom-composer" onSubmit={submit}>
        {currentObject && (
          <div className="classroom-composer-context">
            <Banner tone="sage" action={<Button variant="text" size="sm" href="/classroom">解除关联</Button>}>
              随课材料：{recordLabel(currentObject)}
            </Banner>
          </div>
        )}
        {selectedItems.length > 0 && (
          <div className="classroom-composer-picks">
            <StudyObjectChips
              items={selectedItems}
              disabled={!!pending || busy}
              onRemove={item => setSelectedItems(prev => prev.filter(p => studyObjectKey(p) !== studyObjectKey(item)))}
            />
          </div>
        )}
        <textarea
          ref={topicInput}
          className="classroom-composer-input"
          aria-label="这节课想学什么"
          required={selectedItems.length === 0}
          maxLength={300}
          rows={3}
          value={topic}
          disabled={!!pending}
          onChange={e => setTopic(e.target.value)}
          onKeyDown={handleTopicKey}
          placeholder={
            selectedItems.length > 0
              ? `已选 ${selectedItems.length} 项，可直接点击「开始上课」，或补充一句想重点讲的地方…`
              : '点左下角「选学习项」添加知识点、错因、题目或笔记，或直接写下想学的内容…'
          }
        />

        {durationOpen && !pending && (
          <div className="classroom-duration-strip" role="group" aria-label="本课预计时长">
            {DURATION_PRESETS.map(opt => {
              const selected = durationChoice === opt.value;
              return (
                <button
                  key={opt.value || 'auto'}
                  type="button"
                  className={`classroom-pill-opt ${selected ? 'is-selected' : ''}`}
                  aria-pressed={selected}
                  onClick={() => {
                    if (opt.value === 'custom') {
                      setCustomOpen(true);
                    } else {
                      setCustomOpen(false);
                      setMinutes(opt.value);
                      setDurationOpen(false);
                    }
                  }}
                >
                  {opt.label}
                </button>
              );
            })}
            {durationChoice === 'custom' && (
              <input
                type="number"
                className="classroom-duration-custom"
                aria-label="自定义分钟数"
                min="5"
                max="90"
                step="1"
                value={minutes}
                onChange={e => setMinutes(e.target.value)}
                placeholder="5–90 分"
              />
            )}
          </div>
        )}

        <div className="classroom-composer-bar">
          <div className="classroom-composer-tools">
            <StudyObjectPickerTrigger
              selected={selectedItems}
              onChange={setSelectedItems}
              label="选学习项"
              title="选择要加入本节课的学习项"
              confirmLabel="加入本课"
              disabled={!!pending || busy}
            />
            {!pending && <Dictation compact append={spoken => setTopic(prev => (prev + spoken).slice(0, 300))} />}
            <button
              type="button"
              className={`classroom-tool-trigger ${minutes || durationOpen ? 'is-active' : ''}`}
              aria-expanded={durationOpen}
              disabled={!!pending}
              onClick={() => setDurationOpen(open => !open)}
            >
              {durationLabel}
            </button>
            <button
              type="button"
              className="classroom-tool-trigger"
              disabled={!!pending}
              aria-haspopup="dialog"
              aria-expanded={methodDrawerOpen}
              title={route ? `当前模型：${route.model}` : undefined}
              onClick={() => setMethodDrawerOpen(true)}
            >
              {methodLabel}
            </button>
          </div>
          <div className="classroom-composer-submit">
            {hasTopicInput && !busy && !pending && (
              <Button type="button" variant="text" size="sm" loading={preppingBg} disabled={preppingBg} onClick={() => void handleBgPrep()}>
                先备讲义
              </Button>
            )}
            <Button type="submit" variant="filled" size="sm" loading={busy} disabled={!canSubmit}>
              {busy ? '正在开课…' : pending ? '重试开课' : '开始上课'}
            </Button>
          </div>
        </div>

        {(missingSelectedTemplate || blocked || error || busy || prepNotice) && (
          <div className="classroom-composer-notices">
            {missingSelectedTemplate && (
              <Banner tone="amber" action={<Button type="button" variant="text" size="sm" onClick={() => setMethodDrawerOpen(true)}>选择学法</Button>}>
                {methods.loading ? '正在核对所选学法。' : '暂时无法确认所选学法，请重新选择或切回默认。'}
              </Banner>
            )}
            {blocked && <Banner tone="amber">还没有可用模型，请先在设置里连接模型。</Banner>}
            {error && <Banner tone="danger">{error}</Banner>}
            {busy && (
              <div className="classroom-prep-progress" role="status">
                <LoadingIndicator inline label={`${PREP_STAGES[prepStage]}（${prepStage + 1}/${PREP_STAGES.length}）`} />
                <Button type="button" variant="text" size="sm" onClick={cancelStartWait}>取消</Button>
              </div>
            )}
            {prepNotice && <Banner tone="sage">{prepNotice}</Banner>}
          </div>
        )}
      </form>

      {starters.length > 0 && (
        <section className="classroom-starters" aria-label="从当前进度直接加入">
          <div className="classroom-section-head">
            <h2>从当前进度快速加入</h2>
            <span>点选加入本课，不写字也能直接开课</span>
          </div>
          <div className="classroom-starter-grid">
            {starters.map(entry => {
              const activeStarter = selectedItems.some(i => studyObjectKey(i) === studyObjectKey(entry.item));
              return (
                <button
                  key={entry.key}
                  type="button"
                  aria-pressed={activeStarter}
                  className={`classroom-starter-card ${activeStarter ? 'is-selected' : ''}`}
                  disabled={busy || !!pending}
                  onClick={() => toggleStarter(entry)}
                >
                  <strong>{entry.item.title}</strong>
                  <span>{entry.note}</span>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {methodDrawerOpen && (
        <StudyMethodTemplateDrawer
          key={generation}
          templates={methods.data?.templates ?? []}
          selected={selectedTemplate}
          useDefault={!selectedTemplateId}
          onSelect={selectTemplate}
          onRefresh={() => methods.reload()}
          onClose={() => setMethodDrawerOpen(false)}
          onReceipt={(id, template) => {
            methods.replace({ templates: [...(methods.data?.templates ?? []).filter(item => item.templateId !== id), ...(template ? [template] : [])] });
            if (!template && selectedTemplateId === id) selectTemplate('');
          }}
        />
      )}

      {history.length > 0 && (
        <section className="classroom-room-list" aria-label="过往课堂">
          <h2>过往课堂</h2>
          <SegmentedList>
            {history.map(room => (
              <SegmentedItem key={room.id}>
                <a className="classroom-room-link" href={roomPath(room.id)}>
                  <div className="classroom-room-copy">
                    <strong>{room.topic || '打开课堂记录'}</strong>
                    <span>
                      {CLASSROOM_STATUS_LABEL[room.status] ?? '课堂记录'}
                      {room.stepCount ? ` · ${room.completedSteps ?? 0}/${room.stepCount} 步` : ''}
                    </span>
                  </div>
                  <Icon name="chevron" />
                </a>
              </SegmentedItem>
            ))}
          </SegmentedList>
        </section>
      )}
    </div>
  );
}
