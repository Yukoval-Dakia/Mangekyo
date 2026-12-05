import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { CraftEntryView } from './ElasticTextbookWidgets';
import { RecordQuestionLink } from '../current-record';
import {
  api,
  describeAuthoringError,
  generatePersonalTextbook,
  listDurableJobs,
  requestId,
  subscribeDurableJobEvents,
  type AuthoringUiError,
  type DurableJobRecord,
  type GenerateTextbookResponse,
} from '../api';
import { AuthoringFeedback } from '../AuthoringFeedback';
import { Icon } from '../icons';
import { ReadState, useResource } from '../workspace';
import { Disclosure } from '../components/Disclosure';
import { TextbookWorkspace, textbookLink, type Block, type Page, type Slots, type Transport } from './index';

import { pulseRows } from './pulse-projection';
import { PageProposals } from './ProposalReview';

const CraftPlaybookPanel = lazy(() => import('./ElasticTextbookWidgets').then(m => ({ default: m.CraftPlaybookPanel })));
const editorPath = '/textbooks/page';
const pagePath = (id: string) => editorPath + textbookLink({ id });
type WirePage = Omit<Page, 'pulse'> & {kind: string; masteryPulse?: unknown; pulse?: never};
const transport: Transport = {
  async read({ id, rev }) {
    const wire = await api<WirePage>('/textbooks/' + encodeURIComponent(id) +
      (rev === undefined ? '' : '?rev=' + encodeURIComponent(rev)), {cache: 'no-store'});
    const {masteryPulse, pulse: _unused, ...page} = wire;
    if (page.kind !== 'textbook') throw new Error('这是一份学习笔记，请从笔记入口打开。');
    if (rev === undefined) {
      try { localStorage.setItem(seenKey(id), String(page.rev)); } catch { /* 阅读仍可继续。 */ }
    }
    if (rev !== undefined || !masteryPulse) return page;
    const initial = pulseRows(page, masteryPulse);
    return {...page, pulse: {initial, async read(signal: AbortSignal) {
      const current = await api<typeof wire>('/textbooks/' + encodeURIComponent(id), {signal, cache: 'no-store'});
      return current.kind === 'textbook' && current.id === id && current.rev === page.rev &&
        current.accessEpoch === page.accessEpoch ? pulseRows(current, current.masteryPulse) : new Map();
    }}};
  },
  async revise(request) {
    const { id, clientEditSeq } = request;
    const response = await fetch('/api/textbooks/' + encodeURIComponent(id), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...request, requestId: id + '-' + clientEditSeq }),
    });
    const result = await response.json();
    if (
      response.status === 409 &&
      result.current &&
      (result.originalEdit?.clientEditSeq === undefined || result.originalEdit.clientEditSeq === clientEditSeq)
    )
      return { kind: 'conflict', clientEditSeq, page: result.current };
    if (!response.ok) throw new Error(result.error || '教材保存失败。');
    if (result.id !== id || result.clientEditSeq !== clientEditSeq || result.expectedRev !== request.expectedRev)
      throw new Error('教材保存回执与编辑不符。');
    const current = await transport.read({ id }).catch(() => null);
    const page = current && current.rev === result.rev ? current : await transport.read({ id, rev: result.rev });
    return { kind: 'saved', clientEditSeq, page };
  },
};

type UpdateSource = 'goal' | 'mistakes' | 'material';
type ShelfPage = {
  id: string; title: string; rev: number; updatedAt?: string; updateSource?: UpdateSource;
  form?: 'full' | 'cheatsheet' | 'note'; subject?: string; exerciseCount?: number;
};
type Shelf = {
  pages: ShelfPage[]; enabled?: boolean; hasLearningBasis?: boolean;
  preparing?: { title: string; reason: UpdateSource } | null;
  recommendedTopics?: { id: string; title: string }[];
  craftPlaybook?: { active: readonly CraftEntryView[]; graduated: readonly CraftEntryView[]; capReached?: boolean };
};
const sources: Record<UpdateSource, string> = { goal: '根据你的学习目标起草', mistakes: '根据近期错题补充', material: '根据新交入的材料整理' };
const forms = { full: '完整精讲', cheatsheet: '考前速查', note: '笔记页' };
const seenKey = (id: string) => `mangekyo-textbook-seen:${id}`;
function unread(page: ShelfPage) {
  try { return Boolean(page.updateSource && Number(localStorage.getItem(seenKey(page.id))) < page.rev); }
  catch { return false; }
}

export default function StudioTextbooks({ editor, openGoal }: { editor: boolean; openAccess?: () => void; embedded?: boolean; openGoal?: () => void }) {
  const index = useResource<Shelf>(editor ? '/textbooks' : '/textbooks?shelf=1');
  const [sheet, setSheet] = useState(false);
  const [tab, setTab] = useState<'generate' | 'note'>('generate');
  const [title, setTitle] = useState('');
  const [mode, setMode] = useState<'full' | 'cheatsheet'>('full');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AuthoringUiError | null>(null);
  const [filter, setFilter] = useState('');
  const [bgJob, setBgJob] = useState<DurableJobRecord<GenerateTextbookResponse> | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const intent = useRef<{ key: string; id: string } | null>(null);
  const kicked = useRef(false);
  const shelf = index.data;
  const poll = Boolean(!editor && shelf?.enabled && shelf.hasLearningBasis);
  const needsKick = Boolean(poll && !shelf?.pages.length && !shelf?.preparing);
  useEffect(() => {
    if (!needsKick || kicked.current) return;
    kicked.current = true;
    void api('/research/maintenance/run?automatic=1', { method: 'POST' }).catch(() => undefined);
  }, [needsKick]);
  useEffect(() => {
    if (!poll) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) index.reload();
    }, shelf?.preparing || !shelf?.pages.length ? 2_000 : 10_000);
    return () => window.clearInterval(timer);
  }, [poll, Boolean(shelf?.preparing), Boolean(shelf?.pages.length)]);
  useEffect(() => { if (sheet) dialog.current?.showModal(); }, [sheet]);
  useEffect(() => {
    if (editor) return;
    const controller = new AbortController();
    listDurableJobs<GenerateTextbookResponse>('textbook_generate', 'running', 1, controller.signal)
      .then(jobs => {
        if (controller.signal.aborted) return;
        const active = jobs[0];
        if (!active) return;
        setBgJob(active);
        return subscribeDurableJobEvents<GenerateTextbookResponse>(active.id, undefined, controller.signal, 0)
          .then(() => {
            if (controller.signal.aborted) return;
            setBgJob(null);
            index.reload();
          })
          .catch(() => {
            if (!controller.signal.aborted) setBgJob(null);
          });
      })
      .catch(() => {});
    return () => { controller.abort(); };
  }, [editor]);

  async function submit(kind: 'generate' | 'note', topic: string, conceptId?: string) {
    if (busy || (!topic.trim() && !conceptId)) return;
    const key = JSON.stringify([kind, topic, conceptId, mode]);
    if (intent.current?.key !== key) intent.current = { key, id: requestId() };
    setBusy(true);
    setError(null);
    try {
      const id = intent.current.id;
      if (kind === 'note') {
        const created = await api<{ id: string }>('/textbooks', {
          method: 'POST', body: { requestId: id, clientEditSeq: 0, page: { title: topic, blocks: [] } },
        });
        location.assign(pagePath(created.id));
      } else {
        const result = await generatePersonalTextbook({ requestId: id, ...(conceptId ? { conceptId } : {}), topic, mode: conceptId ? 'full' : mode });
        location.assign(result.href);
      }
    } catch (failure) {
      setError(describeAuthoringError(failure));
      setBusy(false);
    }
  }
  function renderBlockResource(page: Page, block: Block) {
    const body = block.body as Record<string, unknown>;
    if (body.kind === 'image') {
      const targetId = (body.source as { fact?: { id?: string } } | undefined)?.fact?.id
        ?? (body.assetId as string | undefined);
      return targetId ? (
        <div className="tb-embed-resource">
          <img
            src={`/api/calc-artifacts/${encodeURIComponent(targetId)}`}
            alt={typeof body.alt === 'string' ? body.alt : '教材插图'}
            className="calc-artifact-img"
            loading="lazy"
            onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = 'none'; }}
          />
          <a className="text-button" href={`/materials/records/${encodeURIComponent(targetId)}`}>
            查看原图记录
          </a>
        </div>
      ) : (
        <a className="text-button" href={`/materials/records/${encodeURIComponent(page.id)}`}>查看关联材料</a>
      );
    }
    if (body.kind === 'reference') {
      const targetId = (body.target as { fact?: { id?: string } } | undefined)?.fact?.id;
      return targetId ? (
        <a className="text-button" href={`/materials/records/${encodeURIComponent(targetId)}`}>
          打开引用记录
        </a>
      ) : (
        <a className="text-button" href={`/materials/records/${encodeURIComponent(page.id)}`}>查看来源记录</a>
      );
    }
    if (body.kind === 'related') {
      const ids = Array.isArray(body.allOf)
        ? body.allOf.map((c: unknown) => (typeof c === 'string' ? c : (c as { id?: string })?.id)).filter(Boolean)
        : [];
      return (
        <a className="text-button" href={ids[0] ? `/materials/records/${encodeURIComponent(String(ids[0]))}` : '/materials'}>
          查看关联{body.target === 'work' ? '旧作' : '题目'}（{ids.length}）
        </a>
      );
    }
    return null;
  }

  const textbookSlots: Slots = {
    review: page => <PageProposals key={page.id} id={page.id} />,
    practice: page =>
      page.purpose?.some(value => value === 'teaching' || value === 'all')
        ? <RecordQuestionLink kind="page" record={page} />
        : <p className="field-help">尚未进入伴学范围。可在「学习设置 → 访问与授权」统一核对学习记录开放状态。</p>,
    revisions: (page, open) => {
      const versions = Array.from({ length: Math.min(page.rev, 12) }, (_, idx) => page.rev - idx);
      return (
        <Disclosure className="tb-popover" variant="inline" summary={`版本历史 (v${page.rev})`}>
          <div className="tb-menu tb-revisions">
            <button type="button" onClick={() => open({ id: page.id })}>
              最新当前版 (v{page.rev})
            </button>
            {versions.map(v => (
              <button key={v} type="button" onClick={() => open({ id: page.id, rev: v })}>
                固定版本 v{v}
              </button>
            ))}
          </div>
        </Disclosure>
      );
    },
    receipts: page => (
      <Disclosure className="tb-receipt" summary={`页面版本与授权回执 · v${page.rev}`}>
        <p>
          页标识 <code>{page.id.slice(-8)}</code> · 当前版次 v{page.rev}
          {page.accessEpoch ? ` · 授权纪元 #${page.accessEpoch}` : ''}
        </p>
        <p>
          已授权用途：{page.purpose?.length ? page.purpose.join('、') : '仅存储（storage）'}
        </p>
        <a className="text-button" href={`/materials/records/${encodeURIComponent(page.id)}`}>
          查看完整记录与流向
        </a>
      </Disclosure>
    ),
    resource: renderBlockResource,
    backlinks: (page, block) => (
      <a href={`/materials/records/${encodeURIComponent(page.id)}?block=${encodeURIComponent(block.id)}`}>
        查看关联与反链
      </a>
    ),
    reportError: (page, block) => (
      <a href={`/companion?record=${encodeURIComponent(`page:${page.id}:${page.rev}`)}&block=${encodeURIComponent(block.id)}`}>
        反馈此块有误 / 问同伴
      </a>
    ),
  };

  if (editor) return <>
    <a className="back-link" href="/textbooks">‹ 教材列表</a>
    <ReadState resource={index} />
    {shelf && <TextbookWorkspace chapters={[{ title: '我的教材页', pages: shelf.pages }]}
      initialPage={shelf.pages[0]?.id ?? ''} draftScope="studio" transport={transport} slots={textbookSlots} />}
  </>;

  const filters = [...new Set(shelf?.pages.flatMap(page => [page.subject, forms[page.form ?? 'note']]).filter((item): item is string => Boolean(item)) ?? [])];
  const visible = shelf?.pages.filter(page => !filter || page.subject === filter || forms[page.form ?? 'note'] === filter);
  const progress = shelf?.preparing;
  return <>
    <header className="tb-shelf-head">
      <div><h1>个人教材</h1><p>{shelf?.enabled === false ? '后台自动整理已关闭' : '教研团随你的目标与错题自动更新'}</p></div>
      <button type="button" className="tonal-button" onClick={() => { setError(null); setSheet(true); }}><Icon name="plus" />新建或指定主题</button>
    </header>
    <ReadState resource={index} />
    {shelf?.craftPlaybook && (shelf.craftPlaybook.active.length > 0 || shelf.craftPlaybook.graduated.length > 0) && <Suspense fallback={null}><CraftPlaybookPanel {...shelf.craftPlaybook} /></Suspense>}
    {bgJob && !busy && (
      <p role="status" className="field-help">
        后台正在生成教材{typeof bgJob.input?.topic === 'string' && bgJob.input.topic.trim() ? `「${bgJob.input.topic.trim()}」` : ''}，完成后会自动刷新书架…
      </p>
    )}
    {shelf && shelf.pages.length > 6 && <div className="tb-shelf-chips" role="group" aria-label="筛选教材">
      {['', ...filters].map(item => <button key={item} type="button" className="tonal-button" aria-pressed={filter === item} onClick={() => setFilter(item ?? '')}>{item || '全部'}</button>)}
    </div>}
    {shelf && (shelf.pages.length > 0 || progress) && <div className="tb-page-grid" aria-label="活教材书架">
      {progress && <article className="tb-page-card tb-preparing" role="status"><span>{sources[progress.reason]}</span><strong>正在整理「{progress.title}」</strong><div /></article>}
      {visible?.map(page => <a key={page.id} className="tb-page-card" href={pagePath(page.id)}>
        <div className="tb-card-top"><span>{page.subject ?? '学习资料'}</span><span>{forms[page.form ?? 'note']}</span>{unread(page) && <i aria-label="未读自动更新" />}</div>
        <strong>{page.title}</strong>
        <div className="tb-card-source">{page.updateSource ? sources[page.updateSource] : page.form === 'note' ? '个人笔记' : '按指定主题生成'}</div>
        <span>{page.updatedAt ? new Date(page.updatedAt).toLocaleDateString('zh-CN') : '更新时间未记录'} · {page.exerciseCount ?? 0} 道关联练习</span>
      </a>)}
    </div>}
    {shelf && !shelf.pages.length && (shelf.hasLearningBasis ? <section className="tb-shelf-start">
      <p role="status">{progress?.reason === 'goal' ? '教研团已收到你的学习目标，正在为你准备首批章节…' :
        progress ? '教研团正在为你准备首批章节…' : shelf.enabled ? '你可以先从已有的学习内容开始。' : '你可以按主题生成章节。'}</p>
      {!!shelf.recommendedTopics?.length && <>
        <p>或先点一个你现在最想看的主题</p>
        <div className="tb-shelf-chips">{shelf.recommendedTopics.map(topic => <button type="button" className="tonal-button" key={topic.id}
          disabled={busy} onClick={() => void submit('generate', topic.title, topic.id)}>{topic.title}</button>)}</div>
      </>}
    </section> : <section className="tb-shelf-start tb-shelf-start--blank">
      <h2>你的个人教材会随学习自动长出来</h2>
      <div className="tb-shelf-chips">
        {openGoal ? <button type="button" className="tonal-button" onClick={openGoal}>设定学习目标</button> : <a className="tonal-button" href="/me?section=goals">设定学习目标</a>}
        <a className="tonal-button" href="/intake"><Icon name="plus" />交入第一份材料</a>
      </div>
    </section>)}
    {!sheet && busy && <p role="status">正在生成个人活教材…</p>}
    {!sheet && error && <AuthoringFeedback error={error} className="tb-ai-create-error" linkClassName="text-button" />}
    {sheet && <dialog ref={dialog} className="tb-new-sheet" aria-labelledby="tb-new-title" onClose={() => setSheet(false)}
      onClick={event => { if (event.target === event.currentTarget) event.currentTarget.close(); }}>
      <div className="tb-new-sheet-body">
        <header><h2 id="tb-new-title">新建或指定主题</h2><button type="button" className="icon-button" aria-label="关闭新建教材" onClick={() => dialog.current?.close()}><Icon name="close" /></button></header>
        <div className="m3e-btn-group" role="group" aria-label="新建方式">
          <button type="button" className="tonal-button" aria-pressed={tab === 'generate'} disabled={busy} onClick={() => { setTab('generate'); setError(null); }}>AI 按主题生成</button>
          <button type="button" className="tonal-button" aria-pressed={tab === 'note'} disabled={busy} onClick={() => { setTab('note'); setError(null); }}>新建空白笔记页</button>
        </div>
        <form onSubmit={event => { event.preventDefault(); void submit(tab, title.trim()); }}>
          <label className="field">{tab === 'generate' ? '学习主题' : '笔记页标题'}
            <input required maxLength={240} value={title} disabled={busy} onChange={event => setTitle(event.target.value)} />
          </label>
          {tab === 'generate' && <div className="m3e-btn-group" role="group" aria-label="教材形态">
            <button type="button" className="tonal-button" aria-pressed={mode === 'full'} disabled={busy} onClick={() => setMode('full')}>精讲</button>
            <button type="button" className="tonal-button" aria-pressed={mode === 'cheatsheet'} disabled={busy} onClick={() => setMode('cheatsheet')}>考前速查</button>
          </div>}
          <button type="submit" className="primary-button" disabled={busy || !title.trim()}>{busy ? '处理中…' : tab === 'generate' ? '生成教材' : '创建笔记页'}</button>
          {error && <AuthoringFeedback error={error} className="tb-ai-create-error" linkClassName="text-button" />}
        </form>
      </div>
    </dialog>}
  </>;
}
