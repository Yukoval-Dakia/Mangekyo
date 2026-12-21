import { useRef, useState } from 'react';
import { paperPracticePath } from '../builtin-packs';
import { citeToCompanionDrawer } from '../shell/AppShell';
import { openDeskLens, setPendingCompanionDraft } from '../shell/desk-lens-events';
import { handleInternalLinkClick } from '../shared/safe-navigation';
import { buildThoughtPinEdit } from '../textbook/blocks';
import { link as textbookLink } from '../textbook/contract';
import { useEditor } from '../textbook/useEditor';
import { Button, Chip, Disclosure, SurfaceCard } from '../ui';
import { materialPath } from '../workspace';
import type { ConceptEvolutionCompression, ConceptResource, EvolutionRef } from './types';

type Card = Extract<ConceptEvolutionCompression, { mode: 'compressed' }>;
type Navigate = ((href: string) => void) | undefined;
type Saved = (() => void) | undefined;
type EvolutionIntent = {
  readonly id: string;
  readonly label: string;
  readonly pinStarter: string;
  readonly copilotGoal: string;
};
const names = { textbook: '活教材', source: '原件与笔记', question: '题目', mistake: '错题' };
const labels = { notation: '符号与定义', scope: '考纲口径', milestone: '学习记录' };
const EVOLUTION_INTENTS: readonly EvolutionIntent[] = [
  {
    id: 'intuitive-example',
    label: '换个直观例子',
    pinStarter: '直观来看，这个概念就像',
    copilotGoal: '请帮我换一个贴近直觉的例子，并提炼成一句不超过 60 字的母思想。',
  },
  {
    id: 'pitfall-contrast',
    label: '补一个常见误区对照',
    pinStarter: '核心区别在于',
    copilotGoal: '请帮我补一个最常见的误区对照（正确思路 vs 易错直觉），并压缩成一句不超过 60 字的提醒。',
  },
  {
    id: 'tighten-boundary',
    label: '收紧定义边界',
    pinStarter: '只在满足前提时成立：',
    copilotGoal: '请帮我收紧这个概念的适用前提与定义边界，指出何时失效，并提炼成一句不超过 60 字的母思想。',
  },
];

function handoffEvolutionToCopilot(card: Card, intent?: EvolutionIntent, draftIdea?: string) {
  const topic = card.idea.target?.title?.trim()
    || card.active[0]?.title?.trim()
    || card.settled[0]?.title?.trim()
    || '当前概念';
  const title = intent ? `概念演进 · ${intent.label}` : `概念演进 · ${topic}`;
  const ideaText = (draftIdea ?? card.idea.text ?? '').trim();
  const stepSummary = card.steps.slice(0, 3).map(step => `${labels[step.kind]}：${step.text}`).join('\n');
  const excerpt = [
    ideaText ? `当前母思想：${ideaText}` : '尚未填写母思想',
    stepSummary ? `演进对照：\n${stepSummary}` : '',
  ].filter(Boolean).join('\n');
  const draft = intent
    ? `针对「${topic}」，${intent.copilotGoal}`
    : `请结合演进对照，帮我修订「${topic}」的母思想，压缩成一句不超过 60 字、边界清晰的表达。`;
  setPendingCompanionDraft({ title, topic, draft });
  citeToCompanionDrawer({ title, text: excerpt, topic });
  openDeskLens('companion');
}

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

function PinEditor({ card, target, initial, close, onSaved }: {
  card: Card; target: EvolutionRef; initial: string; close: () => void; onSaved: Saved;
}) {
  const editor = useEditor({ id: target.id });
  const [text, setText] = useState(initial);
  const [selectedIntent, setSelectedIntent] = useState<EvolutionIntent | undefined>(undefined);
  const inputRef = useRef<HTMLInputElement>(null);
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
  const applyIntent = (intent: EvolutionIntent) => {
    setSelectedIntent(intent);
    const trimmed = text.trim();
    if (!trimmed || EVOLUTION_INTENTS.some(item => item.pinStarter === trimmed)) {
      setText(intent.pinStarter);
    }
    inputRef.current?.focus();
  };
  return (
    <form className="kg-stack" onSubmit={e => { e.preventDefault(); void save(); }}>
      <input
        ref={inputRef}
        aria-label="微调我的理解"
        placeholder="用一句话写下你的母思想（不超过 60 字），或点下方芯片起手"
        value={text}
        disabled={editor.busy}
        onChange={e => setText(e.target.value)}
      />
      <div className="kg-evolution-intents" role="group" aria-label="演进起手芯片">
        {EVOLUTION_INTENTS.map(intent => (
          <Chip
            key={intent.id}
            selected={selectedIntent?.id === intent.id}
            onClick={() => applyIntent(intent)}
          >
            {intent.label}
          </Chip>
        ))}
      </div>
      {changed ? <p role="alert">教材已有更新，请重新打开概念后再试。</p>
        : editor.draft ? <p role="alert">这页有未保存的草稿，请先在活教材里处理。</p>
        : editor.notice ? <p role="alert">{editor.notice}</p>
        : <p className="kg-muted">写一句不超过 60 字的理解，保存为这段教材的思维图钉。</p>}
      <div className="kg-actions">
        <Button
          type="submit"
          size="sm"
          loading={editor.busy}
          disabled={!valid || !block || !!changed || !!editor.draft}
        >
          保存图钉
        </Button>
        <Button
          type="button"
          size="sm"
          variant="tonal"
          disabled={editor.busy}
          onClick={() => handoffEvolutionToCopilot(card, selectedIntent, text)}
        >
          交给 Copilot 辅助修订
        </Button>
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
        ? (
          <PinEditor
            card={card}
            target={idea.target}
            initial={idea.text ?? ''}
            close={() => edit(false)}
            onSaved={onSaved}
          />
        )
        : (
          <>
            <p className="kg-idea">{idea.text ?? '还没有留下自己的理解。'}</p>
            <div className="kg-evolution-intents" role="group" aria-label="快捷演进意图">
              {EVOLUTION_INTENTS.map(intent => (
                <Chip key={intent.id} onClick={() => handoffEvolutionToCopilot(card, intent)}>
                  {intent.label}
                </Chip>
              ))}
            </div>
          </>
        )}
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
