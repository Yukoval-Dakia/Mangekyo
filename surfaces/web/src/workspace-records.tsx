import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  issueGraphQuickPaper,
  workspaceRecordFlow,
  type RecordFlowMasteryLevel,
  type RecordFlowProvenance,
  type RecordFlowView,
} from './api';
import { BankPractice } from './bank-practice';
import { ConceptReading, FixedRecord } from './concept-reading';
import { RecordQuestionLink, teachingPage, type CurrentObject } from './current-record';
import { attemptVerdictLabel, errorStageLabel, hypothesisStatusLabel, recordKindLabel, relationLabel } from './learning-labels.ts';
import MathText from './math-text';
import { ConceptVisualStage } from './presentation/ConceptVisualStage';
import { Disclosure } from './research';
import { navigateHref } from './shared/safe-navigation';
import { citeToCompanionDrawer } from './shell/AppShell';
import { Banner } from './ui';
import { PageTitle, ReadState, useResource } from './workspace';
import './workspace-records.css';

type Entry = { id: string; kind?: string; rev: number; title: string; excerpt: string; author: string };
type Detail = Entry & {
  type?: string;
  category?: string;
  teaching?: boolean;
  text: string;
  nextOffset: number | null;
  related?: { id: string; title: string }[];
  question?: { prompt: string; answer?: string; rubric?: string };
  conceptVisual?: unknown;
  purposes?: string[];
};

const NAMES: Record<string, string> = {
  question: '题目',
  page: '教材页',
  concept: '概念',
  relation: '概念关系',
  observation: '学情观察',
  annotation: '作答批注',
};
const MASTERY_LABELS: Record<RecordFlowMasteryLevel, string> = {
  unknown: '待摸底',
  fragile: '待巩固',
  developing: '进阶中',
  solid: '稳固',
};
const MASTERY_TONES: Record<RecordFlowMasteryLevel, string> = { unknown: 'neutral', fragile: 'amber', developing: 'sage', solid: 'sage' };
const ISSUED_PAPER_HREF = /^\/papers\/[0-9A-HJKMNP-TV-Z]{26}/;
const QUICK_PAPER_KINDS = new Set(['concept', 'method', 'archetype']);

const masteryText = (flow: RecordFlowView) =>
  flow.mastery.level === 'unknown' && !flow.attempts.length ? '待摸底（尚无作答记录）' : MASTERY_LABELS[flow.mastery.level];

function currentObjectOf(item: Detail | undefined): CurrentObject | undefined {
  if (!item || !Number.isSafeInteger(item.rev) || item.rev < 1) return;
  if (item.category === 'attempt' || item.kind === 'attempt') return { kind: 'attempt', id: item.id, rev: item.rev };
  if (teachingPage(item)) return { kind: 'page', id: item.id, rev: item.rev };
  return;
}

function useRecordFlow(id: string | undefined) {
  const [flow, setFlow] = useState<RecordFlowView | null>(null);
  useEffect(() => {
    if (!id) return;
    const ctrl = new AbortController();
    workspaceRecordFlow(id, ctrl.signal)
      .then(res => {
        if (!ctrl.signal.aborted) setFlow(res);
      })
      .catch(() => undefined);
    return () => ctrl.abort();
  }, [id]);
  return flow;
}

function RecordSection({
  title,
  count,
  ariaLabel,
  className,
  children,
}: {
  title: string;
  count?: string;
  ariaLabel: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={className ? `record-section ${className}` : 'record-section'} aria-label={ariaLabel}>
      <div className="record-section-head">
        <strong>{title}</strong>
        {count && <small>{count}</small>}
      </div>
      {children}
    </section>
  );
}

function ProvenanceCard({ entry }: { entry: RecordFlowProvenance }) {
  const meta = [...new Set([relationLabel(entry.relation), recordKindLabel(entry.kind)].filter((x): x is string => Boolean(x)))].join(
    ' · ',
  );
  const body = (
    <>
      <div className="record-chip-row">
        <span className="m3-chip" data-tone="sage">
          {entry.originBadge?.trim() || '来源'}
        </span>
        {meta && <small className="record-meta">{meta}</small>}
      </div>
      <strong className="record-row-title">{entry.title}</strong>
      {entry.excerpt && <small className="record-meta">{entry.excerpt}</small>}
    </>
  );
  return (
    <li className="m3e-seg-item">
      {entry.href ? (
        <a className="record-row" href={entry.href}>
          {body}
        </a>
      ) : (
        <div className="record-row">{body}</div>
      )}
    </li>
  );
}

function FlowPanel({ flow }: { flow: RecordFlowView }) {
  const provenance = flow.provenance ?? [];
  const derived = flow.derived ?? [];
  const provTotal = provenance.length + derived.length;
  return (
    <div className="record-flow-side" aria-label="学习证据">
      <RecordSection
        title="数据溯源"
        {...(provTotal ? { count: `${provTotal} 条` } : {})}
        ariaLabel="数据溯源脉络"
        className="record-prov-section"
      >
        {!provTotal ? (
          <p className="record-meta">暂无登记的上游原件或派生来源。</p>
        ) : (
          <>
            <div className="record-prov-band">
              <p className="record-prov-label">
                <span aria-hidden="true">↓</span> 来源 · 从哪来
              </p>
              {provenance.length ? (
                <ul className="m3e-seg-list">
                  {provenance.map(e => (
                    <ProvenanceCard key={e.id} entry={e} />
                  ))}
                </ul>
              ) : (
                <p className="record-meta">暂无登记的上游原件或派生来源。</p>
              )}
            </div>
            {derived.length > 0 && (
              <div className="record-prov-band">
                <p className="record-prov-label">
                  <span aria-hidden="true">↑</span> 下游 · 流向哪
                </p>
                <ul className="m3e-seg-list">
                  {derived.map(e => (
                    <ProvenanceCard key={e.id} entry={e} />
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </RecordSection>

      <RecordSection title="掌握度" count={`${flow.mastery.evidenceCount} 条证据`} ariaLabel="掌握度与记忆保持">
        <strong>{masteryText(flow)}</strong>
      </RecordSection>

      {flow.misconceptions.length > 0 && (
        <RecordSection title="关联错因" count={`${flow.misconceptions.length} 条`} ariaLabel="关联错因与失分环节">
          <ul className="m3e-seg-list">
            {flow.misconceptions.map(item => (
              <li className="m3e-seg-item" key={item.id}>
                <div className="record-row">
                  <div className="record-chip-row">
                    {item.errorStage && (
                      <span className="m3-chip" data-tone="amber">
                        {errorStageLabel(item.errorStage)}
                      </span>
                    )}
                    <span className="m3-chip">{hypothesisStatusLabel(item.status)}</span>
                    {item.supportCount > 0 && <span className="m3-chip">支持 {item.supportCount}</span>}
                    {item.contradictCount > 0 && <span className="m3-chip">反驳 {item.contradictCount}</span>}
                  </div>
                  <span className="record-row-text">{item.summary}</span>
                  {item.evidenceHref && (
                    <a className="record-row-link" href={item.evidenceHref}>
                      直达证据源
                    </a>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </RecordSection>
      )}

      {flow.attempts.length > 0 && (
        <RecordSection title="做题记录" count={`${flow.attempts.length} 条`} ariaLabel="做题记录">
          <ul className="record-timeline">
            {flow.attempts.map(a => (
              <li key={a.attemptId + ':' + a.itemId} data-verdict={a.verdict}>
                <a className="record-timeline-link" href={a.href}>
                  <strong className="record-row-title">{a.paperTitle}</strong>
                  <div className="record-chip-row">
                    <span
                      className="m3-chip"
                      data-tone={a.verdict === 'correct' ? 'sage' : a.verdict === 'incorrect' ? 'amber' : 'neutral'}
                    >
                      {attemptVerdictLabel(a.verdict)}
                    </span>
                    {a.errorStage && <span className="m3-chip">{errorStageLabel(a.errorStage)}</span>}
                    {a.scoreText && <span className="m3-chip">{a.scoreText}</span>}
                  </div>
                  {a.occurredAt && <small className="record-meta">{new Date(a.occurredAt).toLocaleString('zh-CN')}</small>}
                </a>
              </li>
            ))}
          </ul>
        </RecordSection>
      )}

      {flow.graphNeighbors.length > 0 && (
        <RecordSection title="图谱脉络" count={`${flow.graphNeighbors.length} 个节点`} ariaLabel="知识图谱上下游">
          <ul className="m3e-seg-list">
            {flow.graphNeighbors.map(n => (
              <li className="m3e-seg-item" key={n.id + ':' + n.direction}>
                <a className="record-neighbor" href={n.href}>
                  <span className="m3-chip" aria-hidden="true">
                    {n.direction === 'in' ? '前置' : '延伸'}
                  </span>
                  <span className="record-neighbor-body">
                    <strong className="record-row-title">{n.title}</strong>
                    <small className="record-meta">
                      {[recordKindLabel(n.kind), relationLabel(n.relation)].filter((x): x is string => Boolean(x)).join(' · ')}
                    </small>
                  </span>
                  <span className="record-meta" aria-hidden="true">
                    {n.direction === 'in' ? '→' : '↗'}
                  </span>
                </a>
              </li>
            ))}
          </ul>
        </RecordSection>
      )}

      {flow.discussions.length > 0 && (
        <RecordSection title="关联对话" count={`${flow.discussions.length} 条`} ariaLabel="关联同伴对话">
          <ul className="m3e-seg-list">
            {flow.discussions.map(item => (
              <li className="m3e-seg-item" key={item.sessionId + ':' + item.turnId}>
                <a className="record-row" href={item.href}>
                  <strong className="record-row-title">{item.title}</strong>
                  <small className="record-meta">{item.excerpt}</small>
                  {item.occurredAt && <small className="record-meta">{new Date(item.occurredAt).toLocaleString('zh-CN')}</small>}
                </a>
              </li>
            ))}
          </ul>
        </RecordSection>
      )}
    </div>
  );
}

function NextActionsBar({
  flow,
  title,
  item,
  onNavigate,
}: {
  flow: RecordFlowView;
  title: string;
  item?: Detail | undefined;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  const [issuing, setIssuing] = useState(false);
  const [notice, setNotice] = useState('');
  const busyRef = useRef(false);
  if (!flow.nextActions.length) return null;
  const firstMisconception = flow.misconceptions[0]?.summary;
  const concept = item?.kind === 'concept';
  const actions = flow.nextActions.filter(
    a => a.kind !== 'practice' || !concept || ISSUED_PAPER_HREF.test(a.href) || flow.graphNeighbors.some(n => n.kind === 'question'),
  );
  const practice = actions.some(a => a.kind === 'practice');

  async function quickPaper() {
    if (busyRef.current) return;
    busyRef.current = true;
    setIssuing(true);
    setNotice('');
    try {
      const result = await issueGraphQuickPaper(flow.identity.id);
      if (result.kind === 'paper' && result.href) {
        navigateHref(result.href, onNavigate);
        return;
      }
      setNotice(result.reason ?? '该知识点尚未收录可自测题，可以先看看概念脉络或交入练习。');
    } catch {
      setNotice('抽题暂时没有成功，可以打开概念脉络或稍后再试。');
    } finally {
      busyRef.current = false;
      setIssuing(false);
    }
  }

  return (
    <div className="record-flow-actions">
      {notice && <Banner tone="sage">{notice}</Banner>}
      <div className="record-action-bar" role="group" aria-label="学习操作">
        {actions.map(action => {
          if (action.kind === 'ask_companion') {
            return (
              <button
                type="button"
                className={practice ? 'tonal-button' : 'primary-button'}
                key={action.kind + action.href}
                onClick={() => {
                  const currentObject = currentObjectOf(item);
                  citeToCompanionDrawer({
                    title,
                    text: firstMisconception ? `错因：${firstMisconception}` : title,
                    focusLabel: title,
                    ...(currentObject ? { currentObject } : {}),
                  });
                }}
              >
                问同伴
              </button>
            );
          }
          if (action.kind === 'practice' && QUICK_PAPER_KINDS.has(flow.identity.kind) && !ISSUED_PAPER_HREF.test(action.href)) {
            return (
              <button
                type="button"
                className="m3-btn m3-btn--filled m3-btn--sm"
                key={action.kind + action.href}
                disabled={issuing}
                onClick={() => void quickPaper()}
              >
                {issuing ? '正在组题…' : concept ? '做一道关联题' : action.label}
              </button>
            );
          }
          return (
            <a className={action.kind === 'practice' ? 'primary-button' : 'text-button'} key={action.kind + action.href} href={action.href}>
              {concept && action.kind === 'practice' ? '做一道关联题' : action.label}
            </a>
          );
        })}
      </div>
    </div>
  );
}

export function WorkspaceLibrary() {
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState('');
  const [kind, setKind] = useState(() => new URLSearchParams(location.search).get('kind') ?? '');
  const resource = useResource<{ items: Entry[]; nextCursor: string | null }>(
    `/workspace/access?category=entry&kind=${encodeURIComponent(kind)}&query=${encodeURIComponent(query)}&cursor=${encodeURIComponent(cursor)}`,
  );
  return (
    <>
      <PageTitle title="同伴工作区">
        <a className="text-button" href="/materials">返回材料</a>
      </PageTitle>
      <form
        className="library-actions workspace-search-form"
        onSubmit={e => {
          e.preventDefault();
          setCursor('');
          setQuery(search);
        }}
      >
        <label className="field workspace-search-query">
          <span>查找题目、教材、学情和概念关系</span>
          <input placeholder="输入关键词…" value={search} onChange={e => setSearch(e.target.value)} />
        </label>
        <label className="field workspace-search-kind">
          <span>类别</span>
          <select
            value={kind}
            onChange={e => {
              setCursor('');
              setKind(e.target.value);
            }}
          >
            <option value="">全部</option>
            {Object.entries(NAMES).map(([v, label]) => (
              <option value={v} key={v}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" className="tonal-button workspace-search-submit">查找</button>
      </form>
      <ReadState resource={resource} />
      <ul className="read-list">
        {resource.data?.items.map(item => (
          <li key={item.id}>
            <small>{NAMES[item.kind ?? ''] ?? '记录'}</small>
            <div>
              <a href={'/materials/records/' + item.id}>{item.title}</a>
            </div>
            <p>{item.excerpt}</p>
          </li>
        ))}
      </ul>
      {resource.data?.items.length === 0 && <p>没有找到对应的学习条目。</p>}
      {cursor && (
        <button className="text-button" onClick={() => setCursor('')}>
          返回第一页
        </button>
      )}
      {resource.data?.nextCursor && (
        <button className="text-button" onClick={() => setCursor(resource.data!.nextCursor!)}>
          下一页
        </button>
      )}
    </>
  );
}

export function WorkspaceRecord({ id }: { id: string }) {
  const refValue = new URLSearchParams(location.search).get('ref');
  return refValue === null ? <CurrentRecord key={id} id={id} /> : <FixedRecord key={refValue} id={id} refValue={refValue} />;
}

function CurrentRecord({ id }: { id: string }) {
  const [offset, setOffset] = useState(0);
  const [problem, setProblem] = useState('');
  const resource = useResource<Detail>(`/workspace/access/records/${encodeURIComponent(id)}?offset=${offset}`);
  const flow = useRecordFlow(id);
  const item = resource.error ? undefined : resource.data;
  const exactFlow = item && flow?.identity.id === item.id && flow.identity.rev === item.rev ? flow : null;

  function preparePaper() {
    if (!item?.question) return;
    try {
      sessionStorage.setItem(
        'mangekyo:paper-proposal',
        JSON.stringify({ title: item.title, questions: [{ ...item.question, sourceQuestionRef: { id: item.id, rev: item.rev } }] }),
      );
      location.assign('/papers/new?proposal=1');
    } catch {
      setProblem('浏览器暂时无法保存组卷草稿。');
    }
  }

  return (
    <div className="record-flow">
      <PageTitle title={item?.title ?? '学习记录'}>
        <a className="text-button" href="/materials/workspace">
          返回同伴工作区
        </a>
      </PageTitle>
      <ReadState resource={resource} />
      {item && (
        <div className="record-flow-main">
          {exactFlow && (
            <span className="record-mastery-label m3-chip" data-tone={MASTERY_TONES[exactFlow.mastery.level]}>
              {masteryText(exactFlow)}
            </span>
          )}
          {exactFlow && <NextActionsBar flow={exactFlow} title={item.title} item={item} />}
          <article className="m3-card record-body" aria-label="记录正文">
            {teachingPage(item) && <RecordQuestionLink kind="page" record={item} />}
            {item.type === 'content.asset' && item.kind === 'question' && item.teaching && (
              <BankPractice key={`${item.id}:${item.rev}`} source={{ id: item.id, rev: item.rev }} />
            )}
            {item.question && (
              <button type="button" className="tonal-button" onClick={preparePaper}>
                用这道题组卷
              </button>
            )}
            <MathText text={item.text} />
            {item.conceptVisual ? <ConceptVisualStage enhancement={item.conceptVisual} object={{ id: item.id, rev: item.rev }} /> : null}
            {!!item.related?.length && (
              <ul className="record-related-list" aria-label="关联记录">
                {item.related.map(link => (
                  <li key={link.id}>
                    <a href={'/materials/records/' + link.id}>{link.title}</a>
                  </li>
                ))}
              </ul>
            )}
          </article>
          {item.kind === 'concept' && <ConceptReading conceptId={item.id} />}
          {problem && <p role="alert">{problem}</p>}
          {offset > 0 && (
            <button className="text-button" onClick={() => setOffset(0)}>
              回到开头
            </button>
          )}
          {item.nextOffset != null && (
            <button className="text-button" onClick={() => setOffset(item.nextOffset!)}>
              继续阅读
            </button>
          )}
          <Disclosure title="来源、修订与用途">
            <p className="muted">
              {item.author === 'companion' ? '同伴创建' : '本人保存'}
              {item.teaching ? ' · 可用于教学' : ''}
            </p>
            {exactFlow && <FlowPanel flow={exactFlow} />}
          </Disclosure>
        </div>
      )}
    </div>
  );
}
