import { useEffect, useRef, useState } from 'react';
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
import { ConnectedGroup, EmptyState, SideSheet } from '../ui';
import { ReadState, useResource } from '../workspace';
import { link, seenKey } from './contract';
import { TextbookWorkspace } from './TextbookWorkspace';

const pagePath = (id: string) => '/textbooks/page' + link({ id });
type UpdateSource = 'goal' | 'mistakes' | 'material';
type ShelfPage = {
  id: string;
  title: string;
  rev: number;
  updatedAt?: string;
  updateSource?: UpdateSource;
  form?: 'full' | 'cheatsheet' | 'note';
  subject?: string;
  exerciseCount?: number;
};
type Shelf = {
  pages: ShelfPage[];
  enabled?: boolean;
  hasLearningBasis?: boolean;
  preparing?: { title: string; reason: UpdateSource } | null;
  recommendedTopics?: { id: string; title: string }[];
};
const SOURCES: Record<UpdateSource, string> = {
  goal: '根据你的学习目标起草',
  mistakes: '根据近期错题补充',
  material: '根据新交入的材料整理',
};
const FORMS = { full: '完整精讲', cheatsheet: '考前速查', note: '笔记页' };
const unread = (p: ShelfPage) => {
  try {
    return Boolean(p.updateSource && Number(localStorage.getItem(seenKey(p.id))) < p.rev);
  } catch {
    return false;
  }
};

export default function StudioTextbooks({
  editor,
  openGoal,
}: {
  editor: boolean;
  openAccess?: () => void;
  embedded?: boolean;
  openGoal?: () => void;
}) {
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
  const poll = Boolean(!editor && shelf?.enabled && shelf.hasLearningBasis);

  useEffect(() => {
    if (!poll) return;
    if (!shelf?.pages.length && !shelf?.preparing && !kicked.current) {
      kicked.current = true;
      void api('/research/maintenance/run?automatic=1', { method: 'POST' }).catch(() => undefined);
    }
    const timer = window.setInterval(
      () => {
        if (!document.hidden) index.reload();
      },
      shelf?.preparing || !shelf?.pages.length ? 2_000 : 10_000,
    );
    return () => window.clearInterval(timer);
  }, [poll, Boolean(shelf?.preparing), Boolean(shelf?.pages.length)]);

  useEffect(() => {
    if (editor) return;
    const ctrl = new AbortController();
    listDurableJobs<GenerateTextbookResponse>('textbook_generate', 'running', 1, ctrl.signal)
      .then(jobs => {
        const active = !ctrl.signal.aborted ? jobs[0] : undefined;
        if (!active) return;
        setBgJob(active);
        return subscribeDurableJobEvents<GenerateTextbookResponse>(active.id, undefined, ctrl.signal, 0).then(
          () => {
            if (!ctrl.signal.aborted) {
              setBgJob(null);
              index.reload();
            }
          },
          () => {
            if (!ctrl.signal.aborted) setBgJob(null);
          },
        );
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [editor]);

  async function submit(kind: 'generate' | 'note', topic: string, conceptId?: string) {
    if (busy || (!topic.trim() && !conceptId)) return;
    const key = JSON.stringify([kind, topic, conceptId, mode]);
    if (intent.current?.key !== key) intent.current = { key, id: requestId() };
    setBusy(true);
    setError(null);
    try {
      const id = intent.current.id;
      const href =
        kind === 'note'
          ? pagePath(
              (
                await api<{ id: string }>('/textbooks', {
                  method: 'POST',
                  body: { requestId: id, clientEditSeq: 0, page: { title: topic, blocks: [] } },
                })
              ).id,
            )
          : (await generatePersonalTextbook({ requestId: id, ...(conceptId ? { conceptId } : {}), topic, mode: conceptId ? 'full' : mode }))
              .href;
      location.assign(href);
    } catch (f) {
      setError(describeAuthoringError(f));
      setBusy(false);
    }
  }

  if (editor) {
    return (
      <>
        <a className="back-link tb-back-link" href="/textbooks">
          ‹ 教材列表
        </a>
        <ReadState resource={index} />
        {shelf && <TextbookWorkspace pages={shelf.pages} />}
      </>
    );
  }

  const filters = [
    ...new Set(shelf?.pages.flatMap(p => [p.subject, FORMS[p.form ?? 'note']]).filter((x): x is string => Boolean(x)) ?? []),
  ];
  const visible = shelf?.pages.filter(p => !filter || p.subject === filter || FORMS[p.form ?? 'note'] === filter);
  const progress = shelf?.preparing;

  return (
    <>
      <header className="tb-shelf-head">
        <div>
          <h1>个人教材</h1>
          <p>{shelf?.enabled === false ? '后台自动整理已关闭' : '教研团随你的目标与错题自动更新'}</p>
        </div>
        <button
          type="button"
          className="tonal-button"
          onClick={() => {
            setError(null);
            setSheet(true);
          }}
        >
          <Icon name="plus" />
          新建或指定主题
        </button>
      </header>
      <ReadState resource={index} />
      {bgJob && !busy && (
        <p role="status" className="field-help">
          后台正在生成教材{typeof bgJob.input?.topic === 'string' && bgJob.input.topic.trim() ? `「${bgJob.input.topic.trim()}」` : ''}
          ，完成后会自动刷新书架…
        </p>
      )}
      {shelf && shelf.pages.length > 6 && (
        <div className="tb-shelf-chips" role="group" aria-label="筛选教材">
          {['', ...filters].map(item => (
            <button key={item} type="button" className="tonal-button" aria-pressed={filter === item} onClick={() => setFilter(item ?? '')}>
              {item || '全部'}
            </button>
          ))}
        </div>
      )}
      {shelf && (shelf.pages.length > 0 || progress) && (
        <div className="tb-page-grid" aria-label="活教材书架">
          {progress && (
            <article className="m3-card tb-page-card tb-preparing" role="status">
              <span>{SOURCES[progress.reason]}</span>
              <strong>正在整理「{progress.title}」</strong>
              <div />
            </article>
          )}
          {visible?.map(page => (
            <a key={page.id} className="m3-card tb-page-card" href={pagePath(page.id)}>
              <div className="tb-card-top">
                <span className="m3-chip">{page.subject ?? '学习资料'}</span>
                <span className="m3-chip">{FORMS[page.form ?? 'note']}</span>
                {unread(page) && <i aria-label="未读自动更新" />}
              </div>
              <strong>{page.title}</strong>
              <span className="m3-chip" data-tone="sage">
                {page.updateSource ? SOURCES[page.updateSource] : page.form === 'note' ? '个人笔记' : '按指定主题生成'}
              </span>
              <span>
                {page.updatedAt ? new Date(page.updatedAt).toLocaleDateString('zh-CN') : '更新时间未记录'} · {page.exerciseCount ?? 0}{' '}
                道关联练习
              </span>
            </a>
          ))}
        </div>
      )}
      {shelf &&
        !shelf.pages.length &&
        (shelf.hasLearningBasis ? (
          <section className="m3-card tb-shelf-start">
            <p role="status">
              {progress?.reason === 'goal'
                ? '教研团已收到你的学习目标，正在为你准备首批章节…'
                : progress
                  ? '教研团正在为你准备首批章节…'
                  : shelf.enabled
                    ? '你可以先从已有的学习内容开始。'
                    : '你可以按主题生成章节。'}
            </p>
            {!!shelf.recommendedTopics?.length && (
              <>
                <p>或先点一个你现在最想看的主题</p>
                <div className="tb-shelf-chips">
                  {shelf.recommendedTopics.map(t => (
                    <button
                      type="button"
                      className="tonal-button"
                      key={t.id}
                      disabled={busy}
                      onClick={() => void submit('generate', t.title, t.id)}
                    >
                      {t.title}
                    </button>
                  ))}
                </div>
              </>
            )}
          </section>
        ) : (
          <EmptyState
            title="你的个人教材会随学习自动长出来"
            action={
              <div className="tb-shelf-chips">
                {openGoal ? (
                  <button type="button" className="tonal-button" onClick={openGoal}>
                    设定学习目标
                  </button>
                ) : (
                  <a className="tonal-button" href="/me?section=goals">
                    设定学习目标
                  </a>
                )}
                <a className="tonal-button" href="/intake">
                  <Icon name="plus" />
                  交入第一份材料
                </a>
              </div>
            }
          />
        ))}
      {!sheet && busy && <p role="status">正在生成个人活教材…</p>}
      {!sheet && error && <AuthoringFeedback error={error} className="tb-ai-create-error" linkClassName="text-button" />}
      <SideSheet open={sheet} onClose={() => setSheet(false)} title="新建或指定主题" mobileMode="bottom-sheet">
        <ConnectedGroup
          size="sm"
          ariaLabel="新建方式"
          value={tab}
          onChange={v => {
            setTab(v);
            setError(null);
          }}
          options={[
            { value: 'generate', label: 'AI 按主题生成' },
            { value: 'note', label: '新建空白笔记页' },
          ]}
        />
        <form
          className="tb-new-form"
          onSubmit={e => {
            e.preventDefault();
            void submit(tab, title.trim());
          }}
        >
          <label className="field">
            {tab === 'generate' ? '学习主题' : '笔记页标题'}
            <input required maxLength={240} value={title} disabled={busy} onChange={e => setTitle(e.target.value)} />
          </label>
          {tab === 'generate' && (
            <ConnectedGroup
              size="sm"
              ariaLabel="教材形态"
              value={mode}
              onChange={setMode}
              options={[
                { value: 'full', label: '精讲' },
                { value: 'cheatsheet', label: '考前速查' },
              ]}
            />
          )}
          <button type="submit" className="primary-button" disabled={busy || !title.trim()}>
            {busy ? '处理中…' : tab === 'generate' ? '生成教材' : '创建笔记页'}
          </button>
          {error && <AuthoringFeedback error={error} className="tb-ai-create-error" linkClassName="text-button" />}
        </form>
      </SideSheet>
    </>
  );
}
