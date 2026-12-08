import { useEffect, useRef, useState } from 'react';
import {
  api, describeAuthoringError, generatePersonalTextbook, listDurableJobs, requestId, subscribeDurableJobEvents,
  type AuthoringUiError, type DurableJobRecord, type GenerateTextbookResponse,
} from '../api';
import { AuthoringFeedback } from '../AuthoringFeedback';
import { Icon } from '../icons';
import MathText from '../math-text';
import { ConnectedGroup, EmptyState, SideSheet } from '../ui';
import { ReadState, useResource } from '../workspace';
import { link, seenKey } from './contract';
import { TextbookWorkspace } from './TextbookWorkspace';
import './textbook-shelf.css';

const pagePath = (id: string) => '/textbooks/page' + link({ id });
type UpdateSource = 'goal' | 'mistakes' | 'material';
type ShelfPage = {
  id: string; title: string; rev: number; updatedAt?: string; updateSource?: UpdateSource;
  form?: 'full' | 'cheatsheet' | 'note'; subject?: string; exerciseCount?: number;
  blockCount?: number; interactiveCount?: number; excerpt?: string;
  linkedConceptTitles?: readonly string[]; linkedConceptCount?: number;
};
type Shelf = {
  pages: ShelfPage[]; enabled?: boolean; hasLearningBasis?: boolean;
  preparing?: { title: string; reason: UpdateSource } | null; recommendedTopics?: { id: string; title: string }[];
};

const SOURCES: Record<UpdateSource, string> = { goal: '按目标起草', mistakes: '根据错题补充', material: '随课堂整理' };
const FORMS = { full: '精讲', cheatsheet: '考前速查', note: '笔记' } as const;
const subjectOf = (page: ShelfPage) => page.subject?.trim() || '个人书册';
const spineClass = (subject: string) => {
  let hash = 0;
  for (let i = 0; i < subject.length; i += 1) hash = (hash * 31 + subject.charCodeAt(i)) >>> 0;
  return `tb-spine-${hash % 4}`;
};
const shortDate = (iso?: string) => {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
};
const unread = (p: ShelfPage) => {
  try { return Boolean(p.updateSource && Number(localStorage.getItem(seenKey(p.id))) < p.rev); }
  catch { return false; }
};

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
      <strong className="tb-book-title">{page.title}</strong>
      {excerpt ? <div className="tb-book-excerpt"><MathText text={excerpt} /></div> : <span aria-hidden="true" />}
      {concepts.length > 0 && (
        <div className="tb-book-concepts" aria-label="关联知识点">
          {concepts.slice(0, 3).map(t => <span key={t} className="tb-book-concept-chip">{t}</span>)}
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
  const [sheet, setSheet] = useState(false);
  const [title, setTitle] = useState('');
  const [filter, setFilter] = useState('');
  const [tab, setTab] = useState<'generate' | 'note'>('generate');
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<'full' | 'cheatsheet'>('full');
  const [error, setError] = useState<AuthoringUiError | null>(null);
  const [bgJob, setBgJob] = useState<DurableJobRecord<GenerateTextbookResponse> | null>(null);
  const intent = useRef<{ key: string; id: string } | null>(null);
  const kicked = useRef(false);
  const shelf = index.data;
  const hasActiveBgJob = bgJob?.status === 'running';
  const progress =
    shelf?.enabled !== false && shelf?.preparing?.title?.trim() && SOURCES[shelf.preparing.reason] ? shelf.preparing : null;

  useEffect(() => {
    if (!active || editor || !shelf?.enabled || !shelf.hasLearningBasis || shelf.pages.length || progress || hasActiveBgJob || kicked.current) {
      return;
    }
    kicked.current = true;
    let alive = true;
    void api('/research/maintenance/run?automatic=1', { method: 'POST' })
      .then(() => { if (alive) index.reload(); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [active, editor, shelf?.enabled, shelf?.hasLearningBasis, Boolean(shelf?.pages.length), Boolean(progress), hasActiveBgJob]);

  useEffect(() => {
    if (!active || editor || !progress) return;
    const timer = window.setInterval(() => { if (!document.hidden) index.reload(); }, 2_000);
    return () => window.clearInterval(timer);
  }, [active, editor, Boolean(progress)]);

  useEffect(() => {
    if (!active || editor) return;
    const ctrl = new AbortController();
    listDurableJobs<GenerateTextbookResponse>('textbook_generate', 'running', 1, ctrl.signal).then(jobs => {
      const activeJob = !ctrl.signal.aborted && jobs[0]?.status === 'running' ? jobs[0] : null;
      if (!activeJob) { if (!ctrl.signal.aborted) setBgJob(null); return; }
      setBgJob(activeJob);
      return subscribeDurableJobEvents<GenerateTextbookResponse>(activeJob.id, undefined, ctrl.signal, 0).then(
        () => { if (!ctrl.signal.aborted) { setBgJob(null); index.reload(); } },
        () => { if (!ctrl.signal.aborted) setBgJob(null); },
      );
    }).catch(() => {});
    return () => ctrl.abort();
  }, [active, editor]);

  async function submit(kind: 'generate' | 'note', topic: string, conceptId?: string) {
    if (busy || (!topic.trim() && !conceptId)) return;
    const key = JSON.stringify([kind, topic, conceptId, mode]);
    if (intent.current?.key !== key) intent.current = { key, id: requestId() };
    setBusy(true);
    setError(null);
    try {
      const id = intent.current.id;
      const href = kind === 'note'
        ? pagePath((await api<{ id: string }>('/textbooks', {
            method: 'POST', body: { requestId: id, clientEditSeq: 0, page: { title: topic, blocks: [] } },
          })).id)
        : (await generatePersonalTextbook(
            { requestId: id, ...(conceptId ? { conceptId } : {}), topic, mode: conceptId ? 'full' : mode },
            { onJob: job => setBgJob(job) },
          )).href;
      intent.current = null;
      location.assign(href);
    } catch (f) {
      intent.current = null;
      setBgJob(null);
      setError(describeAuthoringError(f));
      setBusy(false);
    }
  }

  if (editor) return (<><ReadState resource={index} />{shelf && <TextbookWorkspace pages={shelf.pages} />}</>);

  const pages = shelf?.pages ?? [];
  const subjects = [...new Set(pages.map(subjectOf))];
  const forms = [...new Set(pages.map(p => FORMS[p.form ?? 'note']))];
  const filters = [...new Set([...(subjects.length >= 2 ? subjects : []), ...(forms.length >= 2 ? forms : [])])];
  const activeFilter = filters.includes(filter) ? filter : '';
  const visible = pages.filter(p => !activeFilter || subjectOf(p) === activeFilter || FORMS[p.form ?? 'note'] === activeFilter);
  const groups = Map.groupBy(visible, subjectOf);
  const grouped = groups.size > 1 || (!activeFilter && visible.some(p => Boolean(p.subject?.trim())));
  const bgTopic = typeof bgJob?.input?.topic === 'string' ? bgJob.input.topic.trim() : '';
  const preparingCard = progress && (
    <article className="m3-card tb-book-card tb-spine-0" role="status">
      <div className="tb-book-top"><span className="m3-chip tb-form-chip">{SOURCES[progress.reason]}</span></div>
      <strong className="tb-book-title">正在整理「{progress.title}」</strong>
      <div className="tb-shimmer-lines" aria-hidden="true"><span /><span /></div>
      <footer className="tb-book-foot">章节排版与互动梳理中…</footer>
    </article>
  );

  return (
    <>
      <header className="tb-shelf-head">
        <div>
          <h1>我的活教材</h1>
          <p>{shelf?.enabled === false ? '自动整理已暂停，随时可手动新增章节' : '随你的课堂、错题与灵感持续生长的个人交互书架'}</p>
        </div>
        <button type="button" className="m3-btn m3-btn--tonal" onClick={() => { setError(null); setSheet(true); }}>
          <Icon name="plus" />新建一章
        </button>
      </header>
      <ReadState resource={index} />
      {hasActiveBgJob && !busy && (
        <p role="status" className="tb-shelf-status">后台正在撰写章节{bgTopic ? `「${bgTopic}」` : ''}，完成后会自动刷新书架…</p>
      )}
      {filters.length >= 2 && (
        <div className="tb-shelf-chips" role="group" aria-label="按学科或形态筛选">
          {['', ...filters].map(item => (
            <button key={item || 'all'} type="button" className="m3-chip m3-chip--interactive"
              aria-pressed={activeFilter === item} onClick={() => setFilter(item)}>{item || '全部'}</button>
          ))}
        </div>
      )}
      {shelf && (pages.length > 0 || progress) && (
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
        shelf.hasLearningBasis ? (
          <section className="m3-card tb-shelf-start">
            <p role="status">
              {progress?.reason === 'goal' ? '教研团已收到你的学习目标，正在为你准备首批章节…'
                : progress ? '教研团正在为你准备首批章节…'
                : shelf.enabled ? '你可以先从已有的学习内容开始。' : '你可以按主题生成章节。'}
            </p>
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
      {!sheet && busy && <p role="status" className="tb-shelf-status">正在生成个人活教材…</p>}
      {!sheet && error && <AuthoringFeedback error={error} className="tb-ai-create-error" linkClassName="text-button" />}
      <SideSheet open={sheet} onClose={() => setSheet(false)} title="新建一章" mobileMode="bottom-sheet">
        <ConnectedGroup size="sm" ariaLabel="新建方式" value={tab} onChange={v => { setTab(v); setError(null); }}
          options={[{ value: 'generate', label: 'AI 生成活教材' }, { value: 'note', label: '空白随记' }]} />
        <form className="tb-new-form" onSubmit={e => { e.preventDefault(); void submit(tab, title.trim()); }}>
          <label className="field">
            {tab === 'generate' ? '章节主题' : '随记标题'}
            <input required maxLength={240} value={title} disabled={busy} onChange={e => setTitle(e.target.value)} />
          </label>
          {tab === 'generate' && (
            <ConnectedGroup size="sm" ariaLabel="章节形态" value={mode} onChange={setMode}
              options={[{ value: 'full', label: '精讲' }, { value: 'cheatsheet', label: '考前速查' }]} />
          )}
          <button type="submit" className="primary-button" disabled={busy || !title.trim()}>
            {busy ? '处理中…' : tab === 'generate' ? '生成章节' : '创建空白随记'}
          </button>
          {error && <AuthoringFeedback error={error} className="tb-ai-create-error" linkClassName="text-button" />}
        </form>
      </SideSheet>
    </>
  );
}
