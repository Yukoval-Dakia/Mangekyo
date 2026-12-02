import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { api, ApiError, requestId, type Settings } from './api';
import { recordFromQuery, recordLabel } from './current-record';
import { Icon } from './icons';
import { chatRoute } from './model-route';
import { PageTitle, useResource } from './workspace';
import { navigateSpa } from './shared/safe-navigation';
import { recentRooms, rejected, rememberRoom, roomPath, roomApi, writeRoom, type Classroom, type ClassroomWrite } from './classroom-contract';
import { Dictation } from './classroom-voice';
import {
  builtInStudyMethodTemplates, loadSelectedStudyMethodTemplateId, loadStoredStudyMethodTemplates,
  saveSelectedStudyMethodTemplateId, STUDY_METHOD_STEP_META, StudyMethodTemplateDrawer, type StudyMethodTemplate,
} from './StudyMethodTemplateDrawer';
import { Banner, Button, Chip, ConnectedGroup, Disclosure, EmptyState, LoadingIndicator, SegmentedItem, SegmentedList, SurfaceCard } from './ui';
import './classroom.css';

const classroomTopics = [
  { label: '系统精讲', prompt: '请从定义和例题开始讲解：' },
  { label: '互动专题课', prompt: '我想一步步弄懂这个主题：' },
  { label: '专项练习', prompt: '请带我练习这种题型：' },
];
const MINUTE_OPTIONS = [{ value: '10', label: '10 分钟' }, { value: '20', label: '20 分钟' }, { value: '30', label: '30 分钟' }, { value: 'custom', label: '自定义' }] as const;
type ActiveClassrooms = { items: { id: string; topic: string; activeStepTitle: string }[] };

export function ClassroomStart({ settings, onNavigate }: { settings?: Settings | undefined; onNavigate?: ((href: string) => void) | undefined }) {
  const query = useMemo(() => new URLSearchParams(location.search), []);
  const currentObject = useMemo(() => recordFromQuery(query), [query]);
  const from = query.get('from');
  const [topic, setTopic] = useState('');
  const [minutes, setMinutes] = useState('');
  const [customOpen, setCustomOpen] = useState(false);
  const [pending, setPending] = useState<ClassroomWrite>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [methodTemplates, setMethodTemplates] = useState<readonly StudyMethodTemplate[]>(() => loadStoredStudyMethodTemplates());
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(() => loadSelectedStudyMethodTemplateId());
  const [methodDrawerOpen, setMethodDrawerOpen] = useState(false);
  const activeClassrooms = useResource<ActiveClassrooms>('/classrooms?status=active');
  const topicInput = useRef<HTMLTextAreaElement>(null);
  const sending = useRef(false);
  const [seed, setSeed] = useState<'loading' | 'ready' | 'failed'>(from ? 'loading' : 'ready');

  const selectedTemplate = useMemo(
    () => methodTemplates.find(i => i.templateId === selectedTemplateId) ?? methodTemplates[0] ?? builtInStudyMethodTemplates[0]!,
    [methodTemplates, selectedTemplateId],
  );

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

  const route = settings && chatRoute(settings, 'companion');
  const blocked = !route || (currentObject && !route.accountRevision);
  const onlyPrefix = classroomTopics.some(o => topic.trim() === o.prompt);
  const canSubmit = !busy && !blocked && Boolean(topic.trim()) && !onlyPrefix;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (sending.current || !canSubmit) return;
    sending.current = true; setBusy(true); setError('');
    const baseBody = { requestId: requestId(), topic: topic.trim(), ...(minutes && { minutes: Number(minutes) }), ...(currentObject && { currentObject }), route };
    const operation = pending ?? { path: '/classrooms', body: { ...baseBody, studyMethodTemplateId: selectedTemplate.templateId, studyMethodTemplateVersion: selectedTemplate.version } };
    setPending(operation);
    try {
      let room: Classroom;
      try { room = await writeRoom(operation); }
      catch (first) {
        if (!pending && first instanceof ApiError && first.status === 400 && 'studyMethodTemplateId' in operation.body) {
          const fallback: ClassroomWrite = { path: '/classrooms', body: baseBody };
          setPending(fallback);
          room = await writeRoom(fallback);
        } else throw first;
      }
      rememberRoom(room.id, room.topic);
      navigateSpa(roomPath(room.id), onNavigate);
    } catch (failure) {
      if (rejected(failure)) setPending(undefined);
      setError(failure instanceof ApiError ? failure.message : '尚未收到开课回执，可重发同一请求。');
    } finally { sending.current = false; setBusy(false); }
  }

  function handleTopicKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
      e.preventDefault(); e.currentTarget.form?.requestSubmit();
    }
  }

  const active = activeClassrooms.data?.items ?? [];
  const storedRooms = useMemo(() => recentRooms(), []);
  const history = useMemo(() => storedRooms.filter(p => !active.some(r => r.id === p.id)), [storedRooms, active]);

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
                  <div className="classroom-room-copy"><strong>{room.topic || '未命名课堂'}</strong><span>{room.activeStepTitle}</span></div>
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
                  <strong className="classroom-method-name">{selectedTemplate.name}</strong>
                </div>
                <Button variant="tonal" size="sm" disabled={!!pending} aria-haspopup="dialog" aria-expanded={methodDrawerOpen} onClick={() => setMethodDrawerOpen(true)}>
                  选择 / 编排学法
                </Button>
              </div>
              <div className="smt-step-chain">
                {selectedTemplate.steps.map((step, i) => <span key={step.stepId} className="smt-chain-pill">{i + 1}. {STUDY_METHOD_STEP_META[step.kind].label}</span>)}
              </div>
            </div>
            {route && <p className="classroom-route">本次使用的模型 · {route.model}</p>}
          </Disclosure>
          {blocked && <Banner tone="amber">还没有可用的模型，请先在设置里连接一个模型。</Banner>}
          {error && <Banner tone="danger">{error}</Banner>}
          {busy && <LoadingIndicator inline label="正在备课，通常需要 1–2 分钟，请勿重复提交…" />}
          <Button type="submit" variant="filled" loading={busy} disabled={!canSubmit}>{busy ? '正在开课…' : pending ? '重发开课请求' : '开始上课'}</Button>
        </form>
      </SurfaceCard>

      <StudyMethodTemplateDrawer open={methodDrawerOpen} templates={methodTemplates} selectedTemplateId={selectedTemplate.templateId}
        onSelectTemplate={t => { setSelectedTemplateId(t.templateId); saveSelectedStudyMethodTemplateId(t.templateId); }}
        onTemplatesChange={setMethodTemplates} onClose={() => setMethodDrawerOpen(false)} />

      <section className="classroom-room-list" aria-label="课堂记录">
        <h2>课堂记录</h2>
        {history.length > 0 ? (
          <SegmentedList>
            {history.map(room => (
              <SegmentedItem key={room.id}>
                <a className="classroom-room-link" href={roomPath(room.id)}>
                  <div className="classroom-room-copy"><strong>{room.topic || '打开课堂记录'}</strong></div>
                  <Icon name="chevron" />
                </a>
              </SegmentedItem>
            ))}
          </SegmentedList>
        ) : <EmptyState compact title="还没有课堂记录" description="在这台设备打开过的课堂会出现在这里。" />}
      </section>
    </div>
  );
}
