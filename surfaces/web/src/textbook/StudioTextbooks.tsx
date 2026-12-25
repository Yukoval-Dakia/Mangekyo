import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api, ApiError, describeAuthoringError, generatePersonalTextbook, listDurableJobs, requestId, runResearchMaintenance,
  subscribeDurableJobEvents, cancelDurableJob, getDurableJob, type GenerateTextbookInput,
  type AuthoringUiError, type DurableJobRecord, type GenerateTextbookResponse,
} from '../api';
import { AuthoringFeedback } from '../AuthoringFeedback';
import { Icon } from '../icons';
import MathText, { MathLabel } from '../math-text';
import { GreenLightInkBadge, useOvernightDigest } from '../today-v2/OvernightDigestNote';
import { citeToCompanionDrawer } from '../shell/AppShell';
import { openDeskLens, setPendingCompanionDraft } from '../shell/desk-lens-events';
import { Banner, Button, ConnectedGroup, DurableJobProgressBar, EmptyState } from '../ui';
import { ReadState, useResource } from '../workspace';
import { link, seenKey } from './contract';
import { TextbookWorkspace } from './TextbookWorkspace';
import './textbook-shelf.css';

export const TEXTBOOK_POLL_INTERVAL_MS = 2_000;
export const TEXTBOOK_POLL_TIMEOUT_MS = 90_000;
const POLL_PAUSED_MESSAGE = '后台生成暂时响应较慢或服务未就绪，已停止自动刷新，可稍后手动重试。';
const SOURCES = { goal: '按目标起草', mistakes: '根据错题补充', material: '随课堂整理' } as const;
const FORMS = { full: '精讲', cheatsheet: '考前速查', note: '笔记' } as const;
type QuickTextbookIntent = {
  readonly label: string;
  readonly topic: string;
  readonly kind: 'generate' | 'note';
  readonly mode: 'full' | 'cheatsheet';
};
const QUICK_TEXTBOOK_INTENTS: readonly QuickTextbookIntent[] = [
  { label: '核心概念精讲', topic: '核心概念与易混边界梳理', kind: 'generate', mode: 'full' },
  { label: '高频错题考前速查', topic: '近期高频错题与考前速查', kind: 'generate', mode: 'cheatsheet' },
  { label: '关键推导与反例', topic: '关键推导步骤与常见反例对照', kind: 'generate', mode: 'full' },
  { label: '一页速记框架', topic: '个人知识框架随记', kind: 'note', mode: 'full' },
];

type UpdateSource = keyof typeof SOURCES;
type ShelfPage = {
  id: string; title: string; rev: number; updatedAt?: string; updateSource?: UpdateSource;
  form?: keyof typeof FORMS; subject?: string; exerciseCount?: number;
  blockCount?: number; interactiveCount?: number; excerpt?: string;
  linkedConceptTitles?: readonly string[]; linkedConceptCount?: number;
};
type Shelf = {
  pages: ShelfPage[]; enabled?: boolean; hasLearningBasis?: boolean;
  bootstrapFailure?: { at?: string } | null;
  preparing?: { title: string; reason: UpdateSource; jobId?: string } | null;
  recommendedTopics?: { id: string; title: string }[];
};

const pagePath = (id: string) => '/textbooks/page' + link({ id });
const subjectOf = (page: ShelfPage) => page.subject?.trim() || '个人书册';
const isServiceUnavailableError = (err: unknown) =>
  !(err instanceof ApiError) || err.status === 0 || err.status === 502 || err.status === 503 || err.status === 504;

function spineClass(subject: string) {
  let hash = 0;
  for (let i = 0; i < subject.length; i += 1) hash = (hash * 31 + subject.charCodeAt(i)) >>> 0;
  return `tb-spine-${hash % 4}`;
}

function shortDate(iso?: string) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
}

function unread(p: ShelfPage) {
  try { return Boolean(p.updateSource && Number(localStorage.getItem(seenKey(p.id))) < p.rev); }
  catch { return false; }
}

type BookJob = DurableJobRecord<GenerateTextbookResponse>;
const jobPointer = 'mangekyo:textbook-job';
function rememberedJob() {
  try { return sessionStorage.getItem(jobPointer); } catch { return null; }
}

function createStallController(onTimeout: () => void) {
  const ctrl = new AbortController();
  let timer: number | undefined;
  const clear = () => {
    if (timer !== undefined) window.clearTimeout(timer);
    timer = undefined;
  };
  const arm = () => {
    clear();
    timer = window.setTimeout(() => {
      timer = undefined;
      ctrl.abort();
      onTimeout();
    }, TEXTBOOK_POLL_TIMEOUT_MS);
  };
  ctrl.signal.addEventListener('abort', clear, { once: true });
  return { ctrl, arm, clear };
}

function BookCard({ page }: { page: ShelfPage }) {
  const origin = page.updateSource ? SOURCES[page.updateSource] : page.form === 'note' ? '个人随记' : '按主题起草';
  const minutes = Math.max(1, Math.ceil((page.blockCount ?? 4) / 3));
  const meta = [origin, `${minutes} 分钟`, shortDate(page.updatedAt)].filter(Boolean).join(' · ');
  const labs = page.interactiveCount ?? 0;
  const excerpt = page.excerpt?.trim();
  const concepts = page.linkedConceptTitles ?? [];
  const extraConcepts = Math.max(0, (page.linkedConceptCount ?? concepts.length) - 3);
  return (
    <a className={`m3-card tb-book-card ${spineClass(subjectOf(page))}`} href={pagePath(page.id)}>
      <div className="tb-book-top">
        <span className="m3-chip tb-form-chip">{FORMS[page.form ?? 'note']}</span>
        {labs > 0 && <span className="m3-chip tb-lab-chip" data-tone="amber">互动实验 ×{labs}</span>}
        {unread(page) && <i className="tb-unread-dot" role="img" aria-label="未读更新" title="未读更新" />}
      </div>
      <strong className="tb-book-title"><MathLabel text={page.title} /></strong>
      {excerpt ? <div className="tb-book-excerpt"><MathText text={excerpt} /></div> : <span aria-hidden="true" />}
      {concepts.length > 0 && (
        <div className="tb-book-concepts" aria-label="关联知识点">
          {concepts.slice(0, 3).map(t => (
            <span key={t} className="tb-book-concept-chip"><MathLabel text={t} /></span>
          ))}
          {extraConcepts > 0 && <span className="tb-book-concept-chip tb-book-concept-more">+{extraConcepts}</span>}
        </div>
      )}
      <footer className="tb-book-foot">{meta}</footer>
    </a>
  );
}

export default function StudioTextbooks({
  editor, openGoal, active = true,
}: { editor: boolean; openAccess?: () => void; embedded?: boolean; openGoal?: () => void; active?: boolean }) {
  const index = useResource<Shelf>(editor ? '/textbooks' : '/textbooks?shelf=1');
  const overnight = useOvernightDigest(active && !editor);
  const [title, setTitle] = useState('');
  const [selectedConceptId, setSelectedConceptId] = useState<string | undefined>(undefined);
  const [filter, setFilter] = useState('');
  const [tab, setTab] = useState<'generate' | 'note'>('generate');
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<'full' | 'cheatsheet'>('full');
  const [error, setError] = useState<AuthoringUiError | null>(null);
  const [bgJob, setBgJob] = useState<BookJob | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [trackingPaused, pauseTracking] = useState(false);
  const [restoring, setRestoring] = useState(() => Boolean(active && !editor && rememberedJob()));
  const [pollPaused, setPollPaused] = useState<'timeout' | 'unreachable' | null>(null);
  const [jobCheckSeq, setJobCheckSeq] = useState(0);
  const [bootstrapRetry, setBootstrapRetry] = useState<'idle' | 'pending' | 'failed'>('idle');
  const [bootstrapJob, setBootstrapJob] = useState<string>();
  const intentInputRef = useRef<HTMLInputElement>(null);
  const intent = useRef<{ key: string; id: string } | null>(null);
  const submitAbort = useRef<AbortController | null>(null);
  const hadProgressRef = useRef(false);
  const kicked = useRef(false);
  const shelf = index.data;
  const hasActiveBgJob = bgJob?.status === 'running';
  const failedBootstrap = shelf?.enabled !== false && Boolean(shelf?.bootstrapFailure);
  const progress = shelf?.enabled !== false && shelf?.preparing?.title?.trim() && SOURCES[shelf.preparing.reason] ? shelf.preparing : null;
  const shelfProgressKey = shelf
    ? `${shelf.pages.map(p => `${p.id}:${p.rev}`).join(',')}|${progress?.title ?? ''}:${progress?.reason ?? ''}`
    : '';

  const retryBackgroundSync = useCallback(() => {
    setPollPaused(null);
    setError(null);
    index.reload();
    setJobCheckSeq(n => n + 1);
  }, [index]);

  function showJob(job: BookJob) {
    setBgJob(job);
    setRestoring(false);
    setBusy(false);
    pauseTracking(false);
    try {
      if (job.status === 'running') sessionStorage.setItem(jobPointer, job.id);
      else if (rememberedJob() === job.id) sessionStorage.removeItem(jobPointer);
    } catch { /* The running list is still available on re-entry. */ }
    if (job.status !== 'running') {
      intent.current = null;
      index.reload();
    }
  }

  async function track(input?: GenerateTextbookInput, cancelId?: string) {
    submitAbort.current?.abort();
    if (input) setBusy(true);
    const guard = createStallController(() => {
      setBusy(false);
      setRestoring(false);
      setCancelling(false);
      pauseTracking(true);
    });
    submitAbort.current = guard.ctrl;
    const { signal } = guard.ctrl;
    let job: BookJob | undefined;
    const known = cancelId ?? (input ? null : rememberedJob() ?? (hasActiveBgJob && bgJob.id));
    const receive = (next: BookJob) => {
      if (signal.aborted || next.kind !== 'textbook_generate' || (known && known !== next.id)) return;
      job = next;
      showJob(next);
      guard.arm();
    };
    const progressEvent = ({ event, data }: { event: string; data: unknown }) => {
      const stage = (data as { stage?: string } | null)?.stage;
      if (job && (event === 'job' || event === 'stage') && stage && stage !== job.stage) receive({ ...job, stage });
    };
    setCancelling(Boolean(cancelId));
    pauseTracking(false);
    guard.arm();
    try {
      let result: GenerateTextbookResponse;
      if (input) {
        setBgJob(null);
        result = await generatePersonalTextbook(input, { signal, onJob: receive, onEvent: progressEvent });
      } else {
        const next = cancelId ? await cancelDurableJob<GenerateTextbookResponse>(cancelId)
          : known ? await getDurableJob<GenerateTextbookResponse>(known, signal)
          : (await listDurableJobs<GenerateTextbookResponse>('textbook_generate', 'running', 1, signal))[0];
        if (!next || signal.aborted) return;
        receive(next);
        if (!job || next.status !== 'running') return;
        setCancelling(false);
        result = await subscribeDurableJobEvents<GenerateTextbookResponse>(next.id, progressEvent, signal, next.lastSeq);
      }
      if (signal.aborted) return;
      if (job && job.status !== 'done') showJob({ ...job, status: 'done', result });
      else if (job) return;
      else location.assign(result.href);
    } catch (reason) {
      if (signal.aborted) return;
      const id = job?.id ?? known;
      if (job && job.status !== 'running') return;
      if (id && reason instanceof ApiError && [403, 404].includes(reason.status) && !job && !cancelId) {
        try { if (rememberedJob() === id) sessionStorage.removeItem(jobPointer); } catch { /* storage unavailable */ }
        setBgJob(null);
        setError(describeAuthoringError(reason));
      } else if (id) {
        // A dropped cancellation response or a terminal error frame still needs a server verdict.
        const current = await getDurableJob<GenerateTextbookResponse>(id, signal).catch(() => undefined);
        if (signal.aborted) return;
        if (current?.id === id && current.kind === 'textbook_generate') showJob(current);
        if (!current || current.status === 'running') pauseTracking(true);
      } else if (isServiceUnavailableError(reason)) pauseTracking(true);
      else if (input) setError(describeAuthoringError(reason));
    } finally {
      guard.clear();
      if (!signal.aborted) {
        setBusy(false);
        setCancelling(false);
        setRestoring(false);
      }
    }
  }

  async function retryBootstrap() {
    if (bootstrapRetry === 'pending') return;
    kicked.current = true;
    setBootstrapRetry('pending');
    setPollPaused(null);
    try {
      await runResearchMaintenance(undefined, 'retryBootstrap');
      setBootstrapRetry('idle');
      index.reload();
    } catch {
      setBootstrapRetry('failed');
    }
  }

  useEffect(() => {
    if (failedBootstrap || bootstrapRetry !== 'idle' || bootstrapJob || hadProgressRef.current) return;
    if (!active || editor || !shelf?.enabled || !shelf.hasLearningBasis || shelf.pages.length || progress || hasActiveBgJob || kicked.current) {
      return;
    }
    kicked.current = true;
    let alive = true;
    void runResearchMaintenance(undefined, true)
      .then(() => { if (alive) index.reload(); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [
    active, editor, shelf?.enabled, shelf?.hasLearningBasis, Boolean(shelf?.pages.length), Boolean(progress),
    hasActiveBgJob, failedBootstrap, bootstrapRetry, bootstrapJob,
  ]);

  // 首批起草可能跨过轮询上限或两次模型调用间的空档。跟随已获准的作业直到终态，再读一次书架。
  const preparingJob = progress?.jobId;
  useEffect(() => {
    if (preparingJob) setBootstrapJob(preparingJob);
    else if (failedBootstrap || shelf?.pages.length || shelf?.enabled === false) setBootstrapJob(undefined);
  }, [preparingJob, failedBootstrap, shelf?.pages.length, shelf?.enabled]);
  useEffect(() => {
    if (!active || editor || !bootstrapJob) return;
    const ctrl = new AbortController();
    const refresh = () => {
      if (ctrl.signal.aborted) return;
      setBootstrapJob(undefined);
      setPollPaused(null);
      index.reload();
    };
    void subscribeDurableJobEvents(bootstrapJob, undefined, ctrl.signal).then(refresh, refresh);
    return () => ctrl.abort();
  }, [active, editor, bootstrapJob, index.reload]);

  useEffect(() => {
    if (!active || editor) return;
    const hadProgress = hadProgressRef.current;
    hadProgressRef.current = Boolean(progress);
    if (!progress) {
      if (hadProgress && !index.error && !hasActiveBgJob) setPollPaused(null);
      return;
    }
    if (index.error) return setPollPaused('unreachable');
    if (pollPaused) return;
    const interval = window.setInterval(() => {
      if (!document.hidden) index.reload();
    }, TEXTBOOK_POLL_INTERVAL_MS);
    const deadline = window.setTimeout(() => {
      window.clearInterval(interval);
      setPollPaused('timeout');
    }, TEXTBOOK_POLL_TIMEOUT_MS);
    return () => {
      window.clearInterval(interval);
      window.clearTimeout(deadline);
    };
  }, [active, editor, Boolean(progress), index.error, pollPaused, shelfProgressKey, hasActiveBgJob]);

  useEffect(() => {
    if (active && !editor) void track();
    return () => submitAbort.current?.abort();
  }, [active, editor, jobCheckSeq]);

  async function submit(kind: 'generate' | 'note', topic: string, conceptId?: string) {
    if (busy || (!topic.trim() && !conceptId) || (kind === 'generate' && (hasActiveBgJob || restoring))) return;
    const key = JSON.stringify([kind, topic, conceptId, mode]);
    if (intent.current?.key !== key) intent.current = { key, id: requestId() };
    const id = intent.current.id;
    setBusy(true);
    setError(null);
    if (kind === 'generate') return track({ requestId: id, ...(conceptId ? { conceptId } : {}), topic, mode: conceptId ? 'full' : mode });
    try {
      const page = await api<{ id: string }>('/textbooks', {
        method: 'POST', body: { requestId: id, clientEditSeq: 0, page: { title: topic, blocks: [] } },
      });
      intent.current = null;
      location.assign(pagePath(page.id));
    } catch (reason) {
      setError(describeAuthoringError(reason));
      setBusy(false);
    }
  }

  if (editor) return (<><ReadState resource={index} />{shelf && <TextbookWorkspace pages={shelf.pages} />}</>);

  const pages = shelf?.pages ?? [];
  const showRetry = failedBootstrap && !progress && !hasActiveBgJob && !bootstrapJob && bootstrapRetry !== 'pending';
  const subjects = [...new Set(pages.map(subjectOf))];
  const forms = [...new Set(pages.map(p => FORMS[p.form ?? 'note']))];
  const filters = [...new Set([...(subjects.length >= 2 ? subjects : []), ...(forms.length >= 2 ? forms : [])])];
  const activeFilter = filters.includes(filter) ? filter : '';
  const visible = pages.filter(p => !activeFilter || subjectOf(p) === activeFilter || FORMS[p.form ?? 'note'] === activeFilter);
  const groups = Map.groupBy(visible, subjectOf);
  const grouped = groups.size > 1 || (!activeFilter && visible.some(p => Boolean(p.subject?.trim())));
  const bgTopic = typeof bgJob?.input?.topic === 'string' ? bgJob.input.topic.trim() : '';
  const preparingCard = progress && !pollPaused && (
    <article className="m3-card tb-book-card tb-spine-0" role="status">
      <div className="tb-book-top"><span className="m3-chip tb-form-chip">{SOURCES[progress.reason]}</span></div>
      <strong className="tb-book-title">正在整理「{progress.title}」</strong>
      <div className="tb-shimmer-lines" aria-hidden="true"><span /><span /></div>
      <footer className="tb-book-foot">章节排版与互动梳理中…</footer>
    </article>
  );

  const createShape: 'full' | 'cheatsheet' | 'note' = tab === 'note' ? 'note' : mode;
  const recommendedTopics = shelf?.recommendedTopics?.slice(0, 4) ?? [];

  function selectShape(next: 'full' | 'cheatsheet' | 'note') {
    if (busy) return;
    setError(null);
    if (next !== 'full') setSelectedConceptId(undefined);
    if (next === 'note') {
      setTab('note');
    } else {
      setTab('generate');
      setMode(next);
    }
  }

  function pickRecommendedTopic(item: { id: string; title: string }) {
    if (busy) return;
    setError(null);
    setTab('generate');
    setMode('full');
    setTitle(item.title);
    setSelectedConceptId(item.id);
    intentInputRef.current?.focus();
  }

  function pickQuickIntent(preset: QuickTextbookIntent) {
    if (busy) return;
    setError(null);
    setTab(preset.kind);
    setMode(preset.mode);
    setTitle(preset.topic);
    setSelectedConceptId(undefined);
    intentInputRef.current?.focus();
  }

  function askCopilotOutline() {
    const topic = title.trim();
    const label = topic ? `活教材定目录 · ${topic}` : '活教材定目录';
    const formLabel = tab === 'note' ? '个人随记' : mode === 'cheatsheet' ? '考前速查' : '精讲活教材';
    const draft = topic
      ? `我想把「${topic}」编成一章${formLabel}，先帮我拟一版 3–5 节的目录骨架，并标出最容易混淆的前提。`
      : `我想新编一章${formLabel}，先和我聊聊我最近卡壳的知识点，帮我一起定一版目录骨架。`;
    setPendingCompanionDraft({ title: label, ...(topic ? { topic } : {}), draft });
    citeToCompanionDrawer({
      title: label,
      text: topic ? `计划形态：${formLabel}` : '',
      ...(topic ? { topic } : {}),
    });
    openDeskLens('companion');
  }

  return (
    <>
      <header className="tb-shelf-head">
        <div>
          <h1>我的活教材</h1>
          <p>{shelf?.enabled === false ? '自动整理已暂停，随时可手动新增章节' : '随你的课堂、错题与灵感持续生长的个人交互书架'}</p>
          {Array.isArray(overnight.data?.outcomes) && (
            <GreenLightInkBadge
              items={overnight.data.outcomes.filter(item => visible.some(page => page.id === item?.id))}
              onUndone={() => index.reload()}
            />
          )}
        </div>
        <button
          type="button"
          className="m3-btn m3-btn--tonal"
          onClick={() => { setError(null); intentInputRef.current?.focus(); }}
        >
          <Icon name="plus" />新建一章
        </button>
      </header>
      <section className="m3-card tb-intent-card" aria-label="快速编一章活教材">
        <form
          className="tb-intent-form"
          onSubmit={e => {
            e.preventDefault();
            void submit(tab, title.trim(), tab === 'generate' ? selectedConceptId : undefined);
          }}
        >
          <input
            ref={intentInputRef}
            className="tb-intent-input"
            aria-label="想把哪块知识编成一本活教材"
            maxLength={240}
            placeholder="想把哪块知识编成一本活教材？说一句主题、困惑或章节范围…"
            value={title}
            disabled={busy}
            onChange={e => {
              setTitle(e.target.value);
              setSelectedConceptId(undefined);
            }}
          />
          <div className="tb-intent-chips" role="group" aria-label="常见主题芯片">
            {recommendedTopics.map(item => (
              <button
                key={item.id}
                type="button"
                className={`m3-chip m3-chip--interactive${busy ? ' tb-intent-chip--disabled' : ''}`}
                data-tone="sage"
                aria-pressed={selectedConceptId === item.id}
                disabled={busy}
                aria-disabled={busy || undefined}
                onClick={() => pickRecommendedTopic(item)}
              >
                {item.title}
              </button>
            ))}
            {QUICK_TEXTBOOK_INTENTS.map(preset => {
              const presetShape = preset.kind === 'note' ? 'note' : preset.mode;
              const isSelected = !selectedConceptId && title === preset.topic && createShape === presetShape;
              return (
                <button
                  key={preset.label}
                  type="button"
                  className={`m3-chip m3-chip--interactive${busy ? ' tb-intent-chip--disabled' : ''}`}
                  aria-pressed={isSelected}
                  disabled={busy}
                  aria-disabled={busy || undefined}
                  onClick={() => pickQuickIntent(preset)}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
          <div className="tb-intent-foot">
            <ConnectedGroup
              size="sm"
              ariaLabel="章节形态"
              value={createShape}
              onChange={selectShape}
              options={[
                { value: 'full', label: '精讲', disabled: busy },
                { value: 'cheatsheet', label: '考前速查', disabled: busy },
                { value: 'note', label: '空白随记', disabled: busy },
              ]}
            />
            <div className="tb-intent-actions">
              <Button type="submit" size="sm" loading={busy}
                disabled={busy || !title.trim() || (tab === 'generate' && (hasActiveBgJob || restoring))}>
                {busy ? '处理中…' : tab === 'note' ? '创建空白随记' : '一键生成'}
              </Button>
              <Button type="button" variant="tonal" size="sm" disabled={busy} onClick={askCopilotOutline}>
                交给 Copilot 一起定目录
              </Button>
            </div>
          </div>
          {busy && <p role="status" className="tb-shelf-status">正在提交《{title}》…</p>}
          {error && <AuthoringFeedback error={error} className="tb-ai-create-error" linkClassName="text-button" />}
        </form>
      </section>
      {!pollPaused && <ReadState resource={index} />}
      {pollPaused && (
        <Banner tone="amber" action={<Button type="button" variant="tonal" size="sm" onClick={retryBackgroundSync}>手动重试</Button>}>
          {POLL_PAUSED_MESSAGE}
        </Banner>
      )}
      {bgJob && <section className="tb-shelf-status" aria-label="教材起草任务">
        <strong>{bgTopic || '个人教材'}</strong>
        {trackingPaused && hasActiveBgJob
          ? <Button variant="text" disabled={cancelling} onClick={() => void track(undefined, bgJob.id)}>取消后台任务</Button>
          : <DurableJobProgressBar job={bgJob} label="起草章节"
              {...(!cancelling && { onCancel: () => void track(undefined, bgJob.id) })} />}
        {cancelling && <p role="status">正在核实取消结果…</p>}
        {bgJob.status === 'done' && bgJob.result && <a href={pagePath(bgJob.result.id)}>打开完成的章节</a>}
        {['failed', 'cancelled'].includes(bgJob.status) && bgTopic &&
          <Button variant="tonal" disabled={busy} onClick={() => void track({
            requestId: bgJob.requestId, topic: bgTopic, mode: bgJob.input.mode === 'cheatsheet' ? 'cheatsheet' : 'full',
            ...(typeof bgJob.input.conceptId === 'string' && { conceptId: bgJob.input.conceptId }),
          })}>重新起草</Button>}
      </section>}
      {trackingPaused && <Banner tone="amber" action={
        <Button type="button" variant="tonal" size="sm" onClick={() => void track()}>重新核实任务</Button>
      }>已停止跟踪，后台任务可能仍在运行。可以先离开，稍后核实结果。</Banner>}
      {filters.length >= 2 && (
        <div className="tb-shelf-chips" role="group" aria-label="按学科或形态筛选">
          {['', ...filters].map(item => (
            <button key={item || 'all'} type="button" className="m3-chip m3-chip--interactive"
              aria-pressed={activeFilter === item} onClick={() => setFilter(item)}>{item || '全部'}</button>
          ))}
        </div>
      )}
      {shelf && (pages.length > 0 || Boolean(preparingCard)) && (
        grouped ? (
          <div className="tb-shelf-sections" aria-label="活教材书架">
            {preparingCard && <div className="tb-book-grid">{preparingCard}</div>}
            {[...groups.entries()].map(([subject, items]) => (
              <section key={subject} className="tb-subject-shelf" aria-label={`${subject} · 活教材`}>
                <header className="tb-subject-head">
                  <span className={`tb-subject-mark ${spineClass(subject)}`} aria-hidden="true" />
                  <h2>{subject} · 活教材</h2>
                  <span className="m3-chip tb-count-pill">{items.length} 章</span>
                </header>
                <div className="tb-book-grid">{items.map(page => <BookCard key={page.id} page={page} />)}</div>
              </section>
            ))}
          </div>
        ) : (
          <div className="tb-book-grid" aria-label="活教材书架">
            {preparingCard}
            {visible.map(page => <BookCard key={page.id} page={page} />)}
          </div>
        )
      )}
      {shelf && !pages.length && (
        shelf.hasLearningBasis || failedBootstrap ? (
          <section className="m3-card tb-shelf-start">
            {showRetry ? (
              <Banner action={
                <Button type="button" variant="tonal" size="sm" disabled={busy} onClick={retryBootstrap}>重新起草</Button>
              }>
                {bootstrapRetry === 'failed' ? '这次没能完成起草，稍后可以再试。' : '首批活教材暂时没整理出来，可以再试一次。'}
              </Banner>
            ) : (
              <p role="status">
                {bootstrapRetry === 'pending' ? '教研团正在重新起草首批活教材…'
                  : !pollPaused && progress?.reason === 'goal' ? '教研团已收到你的学习目标，正在为你准备首批章节…'
                  : !pollPaused && (progress || bootstrapJob) ? '教研团正在为你准备首批章节…'
                  : shelf.enabled ? '你可以先从已有的学习内容开始。' : '你可以按主题生成章节。'}
              </p>
            )}
            {!!shelf.recommendedTopics?.length && (
              <>
                <p>或先点一个你现在最想看的主题</p>
                <div className="tb-shelf-chips">
                  {shelf.recommendedTopics.map(t => (
                    <button key={t.id} type="button" className="tonal-button" disabled={busy}
                      onClick={() => void submit('generate', t.title, t.id)}>{t.title}</button>
                  ))}
                </div>
              </>
            )}
          </section>
        ) : (
          <EmptyState title="你的活教材会随学习自动长出来" action={
            <div className="tb-shelf-chips">
              {openGoal ? <button type="button" className="tonal-button" onClick={openGoal}>设定学习目标</button>
                : <a className="tonal-button" href="/me?section=goals">设定学习目标</a>}
              <a className="tonal-button" href="/intake"><Icon name="plus" />交入第一份材料</a>
            </div>
          } />
        )
      )}
    </>
  );
}
