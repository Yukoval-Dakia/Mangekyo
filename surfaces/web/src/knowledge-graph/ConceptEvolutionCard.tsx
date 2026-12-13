import { useState } from 'react';
import { paperPracticePath } from '../builtin-packs';
import { handleInternalLinkClick } from '../shared/safe-navigation';
import { buildThoughtPinEdit } from '../textbook/blocks';
import { link as textbookLink } from '../textbook/contract';
import { useEditor } from '../textbook/useEditor';
import { Button, Disclosure, SurfaceCard } from '../ui';
import { materialPath } from '../workspace';
import type { ConceptEvolutionCompression, ConceptResource, EvolutionRef } from './types';

type Card = Extract<ConceptEvolutionCompression, { mode: 'compressed' }>;
type Navigate = ((href: string) => void) | undefined;
type Saved = (() => void) | undefined;
const names = { textbook: '活教材', source: '原件与笔记', question: '题目', mistake: '错题' };
const labels = { notation: '符号与定义', scope: '考纲口径', milestone: '学习记录' };

export const textbookHref = ({ id }: ConceptResource) => '/textbooks/page' + textbookLink({ id });
export function resourceHref({ id, factType, paperId, blockId }: ConceptResource & { blockId?: string }) {
  if (paperId) return paperPracticePath(paperId);
  if (factType === 'capture.source' || factType === 'activity.intakeDocument' || factType === 'activity.textMaterial')
    return materialPath(id, blockId);
  if (factType === 'activity.organizerNote') return '/notes?id=' + encodeURIComponent(id);
  return '/materials/records/' + encodeURIComponent(id);
}

function Citation({ item, onNavigate }: { item: EvolutionRef; onNavigate: Navigate }) {
  const href = item.kind === 'textbook'
    ? '/textbooks/page' + textbookLink({ ...item, ...(item.blockId ? { block: item.blockId } : {}) })
    : resourceHref(item);
  return (
    <a className="kg-detail-link" href={href} onClick={e => handleInternalLinkClick(e, href, onNavigate)}>
      {item.title}
    </a>
  );
}

function PinEditor({ target, initial, close, onSaved }: {
  target: EvolutionRef; initial: string; close: () => void; onSaved: Saved;
}) {
  const editor = useEditor({ id: target.id });
  const [text, setText] = useState(initial);
  const block = editor.page?.blocks.find(b => b.id === target.blockId);
  const changed = editor.page && (editor.page.rev !== target.rev || !block || editor.page.archived);
  const valid = !!text.trim() && !/[\]\r\n]|[。！？!?].+|\.\s+\S/u.test(text.trim()) && [...text].length <= 60;
  const save = async () => {
    if (!block || changed || !valid || editor.draft) return;
    if (await editor.quickCommit(buildThoughtPinEdit(block, text), block.body.kind === 'text' ? block : null)) {
      close();
      onSaved?.();
    }
  };
  return (
    <form className="kg-stack" onSubmit={e => { e.preventDefault(); void save(); }}>
      <input aria-label="微调我的理解" value={text} disabled={editor.busy} onChange={e => setText(e.target.value)} />
      {changed ? <p role="alert">教材已有更新，请重新打开概念后再试。</p>
        : editor.draft ? <p role="alert">这页有未保存的草稿，请先在活教材里处理。</p>
        : editor.notice ? <p role="alert">{editor.notice}</p>
        : <p className="kg-muted">写一句不超过 60 字的理解，保存为这段教材的思维图钉。</p>}
      <div className="kg-actions">
        <Button type="submit" size="sm" loading={editor.busy} disabled={!valid || !block || !!changed || !!editor.draft}>保存图钉</Button>
        <Button size="sm" variant="text" disabled={editor.busy} onClick={close}>取消</Button>
      </div>
    </form>
  );
}

export function ConceptEvolutionCard({ card, onNavigate, onSaved }: {
  card: Card; onNavigate: Navigate; onSaved: Saved;
}) {
  const [editing, edit] = useState(false);
  const { idea } = card;
  const groups = [['仍活跃', card.active], ['已跨过沉淀', card.settled]] as const;
  return (
    <SurfaceCard tone="low" pad="comfortable" className="kg-stack kg-evolution">
      <div className="kg-actions">
        <h4 className="kg-card-title">我的当前母思想</h4>
        {!editing && idea.canEditInPlace && <Button size="sm" variant="text" onClick={() => edit(true)}>微调</Button>}
      </div>
      {editing && idea.target
        ? <PinEditor target={idea.target} initial={idea.text ?? ''} close={() => edit(false)} onSaved={onSaved} />
        : <p className="kg-idea">{idea.text ?? '还没有留下自己的理解。'}</p>}
      <h4 className="kg-card-title">演进与口径对照</h4>
      {card.steps.length ? (
        <ol className="kg-row-list">
          {card.steps.map(({ kind, month, text, refs }, i) => (
            <li className="kg-step" key={i}>
              <span className="kg-muted">{month && <time>{month} · </time>}{labels[kind]}</span>
              <span>{text}</span>
              <div className="kg-actions">
                {refs.map(item => <Citation key={item.id} item={item} onNavigate={onNavigate} />)}
              </div>
            </li>
          ))}
        </ol>
      ) : <p className="kg-muted">还没有可核对的变化。</p>}
      <Disclosure summary="历史证据" lazy>
        {groups.map(([label, items]) => (
          <section aria-label={label} key={label}>
            <h5 className="kg-card-title">{label}</h5>
            {items.length ? (
              <ul className="kg-row-list">
                {items.map(item => (
                  <li className="kg-actions" key={item.kind + item.id}>
                    <span className="kg-muted">{names[item.kind]}</span>
                    <Citation item={item} onNavigate={onNavigate} />
                  </li>
                ))}
              </ul>
            ) : <p className="kg-muted">暂无记录</p>}
          </section>
        ))}
      </Disclosure>
    </SurfaceCard>
  );
}
