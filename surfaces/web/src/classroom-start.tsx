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
import { STUDY_METHOD_STEP_META, studyMethodPath, type StudyMethodTemplate } from './study-method-templates-model';
import { observedDeletionWatermark, subscribeDeletionWatermark } from './deletion-watermark';
import { Banner, Button, Chip, ConnectedGroup, Disclosure, EmptyState, isImeComposing, LoadingIndicator, SegmentedItem, SegmentedList, SurfaceCard, usePersistentDraft, useLiveResource } from './ui';
import './classroom.css';

const classroomTopics = [
  { label: '系统精讲', prompt: '请从定义和例题开始讲解：' },
  { label: '互动专题课', prompt: '我想一步步弄懂这个主题：' },
  { label: '专项练习', prompt: '请带我练习这种题型：' },
];
const MINUTE_OPTIONS = [{ value: '10', label: '10 分钟' }, { value: '20', label: '20 分钟' }, { value: '30', label: '30 分钟' }, { value: 'custom', label: '自定义' }] as const;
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

export function ClassroomStart({ settings, onNavigate }: { settings?: Settings | undefined; onNavigate?: ((href: string) => void) | undefined }) {
  const query = useMemo(() => new URLSearchParams(location.search), []);
  const currentObject = useMemo(() => recordFromQuery(query), [query]);
  const from = query.get('from');
  const [topic, setTopic, clearTopicDraft] = usePersistentDraft(from ? `draft:classroom-from:${from}` : 'draft:classroom-start:topic');
  const [minutes, setMinutes] = useState('');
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
  const activeClassrooms = useResource<ActiveClassrooms>('/classrooms?status=active');
  const serverHistory = useResource<ClassroomHistoryResponse>('/classrooms?limit=20');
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
  const blocked = !route || (currentObject && !route.accountRevision);
  const onlyPrefix = classroomTopics.some(o => topic.trim() === o.prompt);
  const canSubmit = !busy && !blocked && (Boolean(pending) || !missingSelectedTemplate) && Boolean(topic.trim()) && !onlyPrefix;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (sending.current || !canSubmit) return;
    sending.current = true; setBusy(true); setError('');
    const baseBody = { requestId: requestId(), topic: topic.trim(), ...(minutes && { minutes: Number(minutes) }), ...(currentObject && { currentObject }), route };
    const operation = pending ?? { path: '/classrooms', body: { ...baseBody, ...(selectedTemplate && { studyMethodTemplateId: selectedTemplate.templateId, studyMethodTemplateVersion: selectedTemplate.version }) } };
    setPending(operation);
    const controller = new AbortController();
    startAbort.current = controller;
    try {
      const room = await api<Classroom>(operation.path, { method: 'POST', body: operation.body, signal: controller.signal });
      rememberRoom(room.id, room.topic);
      clearTopicDraft();
      navigateSpa(roomPath(room.id), onNavigate);
    } catch (failure) {
      if (controller.signal.aborted) {
        setPending(undefined);
        setError('已取消本次等待，你写的主题草稿已保留。');
      } else {
        if (rejected(failure)) setPending(undefined);
        setError(formatLearnerError(failure, '尚未收到开课回执，草稿已保留，可重发同一请求。'));
      }
    } finally {
      startAbort.current = null;
      sending.current = false;
      setBusy(false);
    }
  }

  function cancelStartWait() {
    startAbort.current?.abort();
  }

  async function handleBgPrep() {
    if (preppingBg || !topic.trim() || onlyPrefix) return;
    setPreppingBg(true);
    setError('');
    setPrepNotice('');
    try {
      const res = await prepClassroom({ topic: topic.trim(), ...(minutes ? { minutes: Number(minutes) } : {}) });
      if (res.mode === 'ready' && res.classroom) {
        rememberRoom(res.classroom.id, res.classroom.topic);
        clearTopicDraft();
        navigateSpa(roomPath(res.classroom.id), onNavigate);
      } else {
        setPrepNotice('后台已开始预备活讲义，备好后会出现在上方「继续课堂」与「今天」首页。');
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
      <>
        <PageTitle title="学习课堂" />
        {seed === 'loading' ? <LoadingIndicator label="正在读取原课堂主题…" /> : (
          <Banner tone="amber" action={<Button variant="tonal" size="sm" href="/classroom">自行填写主题</Button>}>当前无法读取原课堂主题。</Banner>
        )}
      </>
    );
  }
  if (query.has('record') && !currentObject) {
    return (
      <>
        <PageTitle title="学习课堂" />
        <Banner tone="danger" action={<Button variant="tonal" size="sm" href="/classroom">按主题开课</Button>}>记录链接已失效，请从原记录重新进入。</Banner>
      </>
    );
  }

  const durationChoice = customOpen || (minutes !== '' && !['10', '20', '30'].includes(minutes)) ? 'custom' : minutes;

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
                      {room.handoutReady ? `已备好活讲义 · 立即开讲${room.blockCount ? `（${room.blockCount} 块）` : ''}` : room.activeStepTitle}
                    </span>
                  </div>
                  <Icon name="chevron" />
                </a>
              </SegmentedItem>
            ))}
          </SegmentedList>
        </section>
      )}

      <SurfaceCard as="section" tone="low" pad="comfortable" className="classroom-form-card">
        <form className="classroom-form" onSubmit={submit}>
          <div className="classroom-quick" role="group" aria-label="课堂起点">
            {classroomTopics.map(({ label, prompt }) => (
              <Chip key={label} selected={topic.startsWith(prompt)} onClick={() => {
                if (pending) return;
                const subject = classroomTopics.find(o => topic.startsWith(o.prompt));
                setTopic(prompt + (subject ? topic.slice(subject.prompt.length) : topic));
                topicInput.current?.focus();
              }}>{label}</Chip>
            ))}
          </div>
          <label className="field classroom-field">
            这节课想学什么？
            <textarea ref={topicInput} required maxLength={300} value={topic} disabled={!!pending} onChange={e => setTopic(e.target.value)}
              onKeyDown={handleTopicKey} rows={4} placeholder="写下你想搞懂的知识点、卡住的一道题，或直接贴上题干…" />
          </label>
          {onlyPrefix && <p className="classroom-inline-hint">请接着补充具体知识点或题干。</p>}
          {!pending && <Dictation append={spoken => setTopic(prev => (prev + spoken).slice(0, 300))} />}
          <div className="classroom-minutes">
            <span className="classroom-minutes-label">预计时长（可选）</span>
            <ConnectedGroup ariaLabel="快捷时长" value={durationChoice} options={MINUTE_OPTIONS.map(o => ({ ...o, disabled: !!pending }))}
              onChange={val => { if (val === 'custom') setCustomOpen(true); else { setCustomOpen(false); setMinutes(val); } }} />
            {durationChoice === 'custom' && (
              <label className="field classroom-field classroom-minutes-input">
                自定义分钟数（5–90）
                <input type="number" min="5" max="90" step="1" value={minutes} disabled={!!pending} onChange={e => setMinutes(e.target.value)} placeholder="例如 25" />
              </label>
            )}
          </div>
          {currentObject && <Banner tone="sage" action={<Button variant="text" size="sm" href="/classroom">解除关联</Button>}>随课使用的记录：{recordLabel(currentObject)}</Banner>}
          <Disclosure className="classroom-more" variant="inline" summary="学法与模型选项">
            <div className="classroom-method-card" aria-label="当前已选学法模板">
              <div className="classroom-method-head">
                <div className="classroom-method-title-wrap">
                  <span className="classroom-method-kicker">本次课堂学法模板</span>
                  <strong className="classroom-method-name">{selectedTemplate ? `${selectedTemplate.name} · v${selectedTemplate.version}` : selectedTemplateId ? '所选学法待核对' : '服务端默认学法'}</strong>
                </div>
                <Button variant="tonal" size="sm" disabled={!!pending} aria-haspopup="dialog" aria-expanded={methodDrawerOpen} onClick={() => setMethodDrawerOpen(true)}>
                  选择 / 编排学法
                </Button>
              </div>
              <div className="smt-step-chain">
                {selectedTemplate?.steps.map((step, i) => <span key={step.stepId} className="smt-chain-pill">{i + 1}. {STUDY_METHOD_STEP_META[step.kind].label}</span>)}
              </div>
            </div>
            {route && <p className="classroom-route">本次使用的模型 · {route.model}</p>}
          </Disclosure>
          {missingSelectedTemplate && <Banner tone="amber" action={<Button type="button" variant="text" onClick={() => setMethodDrawerOpen(true)}>选择学法</Button>}>
            {methods.loading ? '正在核对所选学法。' : '暂时无法确认所选学法，请刷新模板库或明确选择默认学法。'}
          </Banner>}
          {blocked && <Banner tone="amber">还没有可用的模型，请先在设置里连接一个模型。</Banner>}
          {error && <Banner tone="danger">{error}</Banner>}
          {busy && (
            <div className="classroom-prep-progress" role="status">
              <LoadingIndicator inline label={`${PREP_STAGES[prepStage]}（第 ${prepStage + 1}/${PREP_STAGES.length} 步）`} />
              <Button type="button" variant="text" size="sm" onClick={cancelStartWait}>取消等待</Button>
            </div>
          )}
          {prepNotice && <Banner tone="sage">{prepNotice}</Banner>}
          <div className="classroom-start-actions">
            <Button type="submit" variant="filled" loading={busy} disabled={!canSubmit}>{busy ? '正在开课…' : pending ? '重发开课请求' : '开始上课'}</Button>
            <Button type="button" variant="tonal" loading={preppingBg} disabled={busy || preppingBg || !topic.trim() || onlyPrefix} onClick={() => void handleBgPrep()}>
              后台先备活讲义
            </Button>
          </div>
        </form>
      </SurfaceCard>

      {methodDrawerOpen && (
        <StudyMethodTemplateDrawer key={generation} templates={methods.data?.templates ?? []} selected={selectedTemplate} useDefault={!selectedTemplateId}
          onSelect={selectTemplate} onRefresh={() => methods.reload()} onClose={() => setMethodDrawerOpen(false)}
          onReceipt={(id, template) => {
            methods.replace({ templates: [...(methods.data?.templates ?? []).filter(item => item.templateId !== id), ...(template ? [template] : [])] });
            if (!template && selectedTemplateId === id) selectTemplate('');
          }}
        />
      )}

      <section className="classroom-room-list" aria-label="课堂记录">
        <h2>课堂记录</h2>
        {history.length > 0 ? (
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
        ) : <EmptyState compact title="还没有课堂记录" description="你在任意设备上过或归档的课堂都会同步出现在这里。" />}
      </section>
    </div>
  );
}
