import { useState, type ReactNode } from 'react';
import type { SourceRefV1 } from '@mangekyo/contracts/source-ref';
import { Message } from './message';
import { Disclosure } from './ui/Disclosure';
import { PageTitle, ReadState, useResource } from './workspace';
import './concept-reading.css';

export type Reference = SourceRefV1;
type Item = { sourceRef: Reference; title: string; kind: string; exposure?: string };
const RELATION_COPY = {
  prereq_of: ['是', '的先修概念'], part_of: ['是', '的一部分'], variant_of: ['是', '的变式'],
  targets_concept: ['考查', ''], contrasts_with: ['可对照', ''], derived_from: ['源自', ''],
  explains: ['解释', ''], addresses_pitfall: ['针对', ''], supersedes: ['替代', ''],
} as const;
type Edge = { id: string; rev: number; kind: keyof typeof RELATION_COPY; scope: string; sourceRef: Reference; from: Reference; to: Reference; sources: Reference[] };
type Graph = { items: Item[]; edges: (Edge & { hop: number })[]; truncated: boolean };
type ReviewTarget = { id: string; rev: number; reviewPaperId?: string; occurredAt?: string | null };
type Source = ReviewTarget & { title: string; content: string | number | null };

export function AttemptReviewLink({ item }: { item: ReviewTarget }) {
  if (!item.reviewPaperId) return null;
  const query = new URLSearchParams({ attempt: item.id, attemptRev: String(item.rev) });
  return <p>
    {item.occurredAt && <time dateTime={item.occurredAt}>{new Date(item.occurredAt).toLocaleString()}</time>}
    <a className="text-button" href={`/papers/${encodeURIComponent(item.reviewPaperId)}?${query}`}>
      查看本次作答与最新批改
    </a>
  </p>;
}

const version = (ref: Reference) => `${ref.fact.id}:${ref.fact.rev}`;
export const fixedLink = (ref: Reference) => `/materials/records/${encodeURIComponent(ref.fact.id)}?${new URLSearchParams({ ref: JSON.stringify(ref) })}`;

export function Relation({ kind, from, to }: { kind: Edge['kind']; from: ReactNode; to: ReactNode }) {
  const [verb, suffix] = RELATION_COPY[kind];
  return <>{from} {verb} {to}{suffix}</>;
}

function Results({ conceptId, hops }: { conceptId: string; hops: number }) {
  const params = new URLSearchParams({ conceptId, direction: 'both', hops: String(hops) });
  for (const kind of ['prereq_of', 'targets_concept', 'variant_of']) params.append('edgeKinds', kind);
  const resource = useResource<Graph>('/workspace/access?' + params);
  const graph = resource.data;
  if (!graph || resource.error) return <ReadState resource={resource} />;
  const items = new Map(graph.items.map(i => [version(i.sourceRef), i]));
  const endpoint = (ref: Reference) => <a href={fixedLink(ref)}>{items.get(version(ref))?.title || '学习记录'} · 第 {ref.fact.rev} 版</a>;
  return (
    <>
      {!graph.edges.length && <p role="status">这个范围内暂无可读的概念关系或题目。</p>}
      {[1, 2].map(hop => {
        const edges = graph.edges.filter(e => e.hop === hop);
        return edges.length > 0 && (
          <section key={hop}>
            <h3>{hop === 1 ? '第一跳 · 直接关联' : '第二跳 · 经由上一跳'}</h3>
            <ul className="read-list">
              {edges.map(e => (
                <li key={e.id}>
                  <div><Relation kind={e.kind} from={endpoint(e.from)} to={endpoint(e.to)} /></div>
                  <small>{e.scope}{[e.from, e.to].some(r => items.get(version(r))?.exposure === 'unknown') && ' · 题目是否看过：未知'}</small>
                  <a className="relation-source" href={fixedLink(e.sourceRef)}>查看关系依据 · 第 {e.rev} 版</a>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      {graph.truncated && <p role="status">关联较多，当前仅显示部分结果。</p>}
    </>
  );
}

export function ConceptReading({ conceptId }: { conceptId: string }) {
  const [hops, setHops] = useState(1);
  const [open, setOpen] = useState(false);
  return (
    <Disclosure className="concept-reading" variant="card" summary="先修概念、相关题与变式" open={open} onOpenChange={setOpen}>
      {open && (
        <>
          <div className="filter-row" role="group" aria-label="关联范围">
            {[1, 2].map(n => <button key={n} aria-pressed={hops === n} onClick={() => setHops(n)}>{n === 1 ? '只看一跳' : '看到两跳'}</button>)}
          </div>
          <Results key={hops} conceptId={conceptId} hops={hops} />
        </>
      )}
    </Disclosure>
  );
}

export function FixedRecord({ id, refValue }: { id: string; refValue: string }) {
  const resource = useResource<Source | Edge>(`/workspace/access/records/${encodeURIComponent(id)}?${new URLSearchParams({ ref: refValue, view: 'preview' })}`);
  const record = resource.error ? undefined : resource.data;
  const source = record && 'content' in record ? record : undefined;
  const edge = record && 'sources' in record ? record : undefined;
  return (
    <>
      <PageTitle title={source?.title ?? (edge ? '关系依据' : '固定版资料')} {...(record ? { meta: `固定引用 · 第 ${record.rev} 版` } : {})}>
        <a href="/materials/workspace">返回同伴工作区</a>
      </PageTitle>
      <ReadState resource={resource} />
      {source && <article className="companion-turn">
        <AttemptReviewLink item={source} />
        {source.content != null && source.content !== ''
          ? <Message text={String(source.content)} /> : <p>暂无可预览的正文。</p>}
      </article>}
      {edge && (
        <section className="concept-reading">
          <h2>{edge.scope}</h2>
          <p><Relation kind={edge.kind} from={<a href={fixedLink(edge.from)}>来源条目</a>} to={<a href={fixedLink(edge.to)}>目标条目</a>} /></p>
          <h3>引用资料</h3>
          <ul className="read-list">{edge.sources.map((ref, idx) => <li key={version(ref)}><a href={fixedLink(ref)}>资料 {idx + 1} · 第 {ref.fact.rev} 版</a></li>)}</ul>
        </section>
      )}
    </>
  );
}
