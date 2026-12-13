import { useContext, useState, type ReactNode } from 'react';
import { BankPractice } from '../bank-practice';
import type { TextbookLinkedConcept } from '../api';
import MathTextView from '../math-text.tsx';
import { stripInline, stripMkxToFallback } from '@mangekyo/presentation-runtime/mkx';
import { AuthorNotes } from '../presentation/mkx/Inline';
import { MkxBlock } from '../presentation/mkx/MkxBlock';
import { useVisualMode } from '../presentation/visual-mode';
import { ArtifactView } from '../presentation/ArtifactView.tsx';
import { isRecord, safeParseJson } from '../shared/safe-values.ts';
import { openDeskLens } from '../shell/desk-lens-events';
import { Disclosure } from '../ui/Disclosure';
import { showUndoToast } from '../ui/UndoToast.tsx';
import { link, type Block, type Body, type Edit, type Page, type QuickEdit } from './contract.ts';
import { ElasticBlockChrome, TextbookZoomContext, type ElasticBlockView } from './ElasticTextbookWidgets.tsx';
import { blockTitle, outline, REF_ROLES, relatedLabel } from './outline.ts';
import { SteadyBookmark, useSteadyBookmarks } from './SteadyBookmark.tsx';
import { BlockPulseMarks } from './TextbookPulse';

export type TextbookAssistAction = 'analogy' | 'interactive_lab' | 'micro_check';
export type PedagogicalCalloutKind = 'intuition' | 'example' | 'pitfall' | 'check';
export interface PedagogicalCheckOption { readonly label: string; readonly text: string; readonly correct: boolean }
export interface PedagogicalCallout {
  readonly kind: PedagogicalCalloutKind; readonly title: string; readonly body: string;
  readonly steps?: readonly { readonly title?: string; readonly content: string }[];
  readonly pitfallRows?: readonly { readonly label: string; readonly value: string }[];
  readonly options?: readonly PedagogicalCheckOption[]; readonly explanation?: string;
}

export const blockNames = {
  text: '段落', list: '列表', table: '表格', formula: '公式',
  image: '插图', reference: '出处', related: '关联内容', interaction: '互动实验', mkx: '互动图解',
};
export const newBodies = {
  text: { kind: 'text', text: '' }, list: { kind: 'list', order: 'bullet' },
  formula: { kind: 'formula', latex: '' }, table: { kind: 'table', rows: [['', ''], ['', '']] },
} satisfies Record<string, Body>;

const CALC_IMAGE_SPLIT_RE = /(!\[[^\]]*\]\(\/api\/calc-artifacts\/[0-9A-HJKMNP-TV-Z]{26}\))/g;
const CALC_IMAGE_ONE_RE = /^!\[([^\]]*)\]\((\/api\/calc-artifacts\/[0-9A-HJKMNP-TV-Z]{26})\)$/;
const CALC_BINDING_RE = /\n?<!--\s*calcBinding:[^>]*-->/g;
const INLINE_PIN_RE = /\[pin:([^\]]+)\]/u;
const STRIP_PIN_RE = /\[pin:[^\]]+\]\s*/gu;
const CALLOUT_HEAD_RE = /^>\s*\[!(intuition|example|pitfall|check)\][ \t]*(.*)$/i;
const PITFALL_ROLES: Readonly<Record<string, string>> = {
  触发: 'trigger', 误区: 'misconception', 陷阱: 'misconception', 原因: 'reason', 本质原因: 'reason',
  判据: 'criterion', 正解: 'criterion', 正确判据: 'criterion', 核对: 'criterion', 核查: 'criterion',
};
const PITFALL_ROW_RE = new RegExp(`^(?:[-*•]\\s*)?(${Object.keys(PITFALL_ROLES).join('|')})\\s*[：:]\\s*(.+)$`);
const STEP_SPLIT_RE = /^(?:---step---\s*(.*)|#{2,4}\s*(第\s*[0-9一二三四五六七八九十]+\s*步.*)|\[!step\][ \t]*(.*))$/i;
const CHECK_OPT_RE = /^[-*+]\s*\[([ xX✓])\]\s*(.+)$/;
const CHECK_EXPLAIN_RE = /^(?:\*\*)?(?:解析|要点|答案)(?:\*\*)?[：:]\s*(.*)$/;
const KICKERS: Record<PedagogicalCalloutKind, string> = {
  intuition: '直觉锚点', example: '分步例题', pitfall: '易错提醒', check: '随读微检验',
};
const ASSIST_ITEMS: readonly [TextbookAssistAction, string][] = [
  ['analogy', '换个更直觉的例子'], ['interactive_lab', '插一个可拖动图解'], ['micro_check', '出一道随读微检验'],
];
const PIN_MAX = 60;
const recordHref = (id: string) => `/materials/records/${encodeURIComponent(id)}`;
const KEY_DIRS: Readonly<Record<string, 'up' | 'down' | 'in' | 'out'>> = {
  ArrowUp: 'up', ArrowDown: 'down', ArrowRight: 'in', ArrowLeft: 'out',
};

export function extractBlockThoughtPin(body: Body): string | null {
  return body.kind === 'text' ? (stripMkxToFallback(body.text).match(INLINE_PIN_RE)?.[1]?.trim() || null) : null;
}

export function buildThoughtPinEdit(block: Block, pinText: string | null, newId: () => string = () => crypto.randomUUID()): Edit {
  const sanitized = pinText ? [...pinText.replace(/[\r\n\]]+/gu, ' ').trim()].slice(0, PIN_MAX).join('') : '';
  if (block.body.kind === 'text') {
    const bare = block.body.text.replace(STRIP_PIN_RE, '').trim();
    const text = sanitized ? (bare ? `[pin:${sanitized}] ${bare}` : `[pin:${sanitized}]`) : bare || block.body.text;
    return { kind: 'rewrite', blockId: block.id, body: { kind: 'text', text } };
  }
  return {
    kind: 'insert', blockId: newId(), parentId: block.id, beforeId: null,
    body: { kind: 'text', text: `[pin:${sanitized || '自留保护'}]` },
  };
}

export function parsePedagogicalCallout(raw: string): PedagogicalCallout | null {
  const lines = raw.replace(CALC_BINDING_RE, '').replace(STRIP_PIN_RE, '').trim().split(/\r?\n/);
  const head = lines[0]?.match(CALLOUT_HEAD_RE);
  if (!head) return null;
  const kind = head[1]!.toLowerCase() as PedagogicalCalloutKind;
  const title = (head[2] ?? '').trim() || KICKERS[kind];
  const rest = lines.slice(1).map(l => l.replace(/^>[ \t]?/, ''));
  if (kind === 'intuition') return { kind, title, body: rest.join('\n').trim() };
  if (kind === 'pitfall') {
    const pitfallRows: { label: string; value: string }[] = [];
    const prose = rest.filter(l => {
      const m = l.trim().match(PITFALL_ROW_RE);
      if (m) pitfallRows.push({ label: m[1]!, value: m[2]!.trim() });
      return !m;
    });
    return { kind, title, body: prose.join('\n').trim(), ...(pitfallRows.length ? { pitfallRows } : {}) };
  }
  if (kind === 'example') {
    const stem: string[] = [];
    const rawSteps: { title?: string; lines: string[] }[] = [];
    for (const line of rest) {
      const m = line.trim().match(STEP_SPLIT_RE);
      if (m) rawSteps.push({ ...((m[1] || m[2] || m[3] || '').trim() ? { title: (m[1] || m[2] || m[3] || '').trim() } : {}), lines: [] });
      else (rawSteps.length ? rawSteps[rawSteps.length - 1]!.lines : stem).push(line);
    }
    const steps = rawSteps.map(s => ({ ...(s.title ? { title: s.title } : {}), content: s.lines.join('\n').trim() }))
      .filter(s => s.content || s.title);
    return { kind, title, body: stem.join('\n').trim(), ...(steps.length ? { steps } : {}) };
  }
  const stem: string[] = [];
  const options: PedagogicalCheckOption[] = [];
  const explain: string[] = [];
  let inExplain = false;
  for (const line of rest) {
    const t = line.trim();
    const exp = !inExplain ? t.match(CHECK_EXPLAIN_RE) : null;
    if (exp) { inExplain = true; if (exp[1]?.trim()) explain.push(exp[1].trim()); }
    else if (inExplain) explain.push(line);
    else {
      const opt = t.match(CHECK_OPT_RE);
      if (opt) {
        options.push({
          label: String.fromCharCode(65 + options.length),
          text: opt[2]!.trim().replace(/^[A-H][.、)]\s*/, ''), correct: opt[1] !== ' ',
        });
      } else stem.push(line);
    }
  }
  const explanation = explain.join('\n').trim();
  return { kind, title, body: stem.join('\n').trim(), ...(options.length ? { options } : {}), ...(explanation ? { explanation } : {}) };
}

function PedagogicalCalloutView({ callout }: { readonly callout: PedagogicalCallout }) {
  const [revealed, setRevealed] = useState(0);
  const [picked, setPicked] = useState<number | null>(null);
  const [openExplain, setOpenExplain] = useState(false);
  const kicker = KICKERS[callout.kind];
  const steps = callout.steps ?? [];
  const options = callout.options ?? [];
  return (
    <section className={`tb-callout tb-callout--${callout.kind}`} aria-label={callout.title}>
      <div className="tb-callout-head">
        <span className="tb-callout-kicker">{kicker}</span>
        {callout.title && callout.title !== kicker && (
          <strong className="tb-callout-title"><MathText text={callout.title} /></strong>
        )}
      </div>
      {callout.body && <div className="tb-callout-body"><MathText text={callout.body} /></div>}
      {callout.pitfallRows && (
        <dl className="tb-pitfall-rows">{callout.pitfallRows.map((row, idx) => (
          <div key={idx} className="tb-pitfall-row" data-role={PITFALL_ROLES[row.label]}>
            <dt>{row.label}</dt>
            <dd><MathText text={row.value} /></dd>
          </div>
        ))}</dl>
      )}
      {callout.kind === 'example' && steps.length > 0 && (
        <div className="tb-steps">
          {steps.slice(0, revealed).map((step, idx) => (
            <div key={idx} className="tb-step-card">
              <span className="tb-step-num">{idx + 1}</span>
              <div className="tb-callout-body">
                {step.title && <strong>{stripInline(step.title)}</strong>}
                <MathText text={step.content} />
              </div>
            </div>
          ))}
          <div className="tb-step-controls">
            <button type="button" className={`m3-btn m3-btn--${revealed < steps.length ? 'tonal' : 'text'} m3-btn--sm`}
              onClick={() => setRevealed(c => (c < steps.length ? c + 1 : 0))}>
              {revealed === 0 ? `看第 1 步（共 ${steps.length} 步）`
                : revealed < steps.length ? `继续看第 ${revealed + 1} 步` : '收起解题步骤'}
            </button>
            {revealed > 0 && revealed < steps.length && (
              <button type="button" className="m3-btn m3-btn--text m3-btn--sm" onClick={() => setRevealed(steps.length)}>全部展开</button>
            )}
          </div>
        </div>
      )}
      {callout.kind === 'check' && options.length > 0 && (
        <div className="tb-choices" role="group" aria-label="微检验选项">
          {options.map((opt, idx) => (
            <button key={opt.label} type="button" className="tb-choice-btn" aria-pressed={picked === idx}
              data-state={picked === null ? undefined : opt.correct ? 'correct' : picked === idx ? 'wrong' : undefined}
              onClick={() => setPicked(idx)}>
              <span className="tb-choice-key">{opt.label}</span>
              <span className="tb-choice-text"><MathText text={stripInline(opt.text)} /></span>
            </button>
          ))}
          {picked !== null && (
            <div className="tb-check-feedback" data-tone={options[picked]?.correct ? 'sage' : 'amber'} role="status">
              <strong>{options[picked]?.correct ? '答对了' : '再对照一下'}</strong>
              {callout.explanation && <div className="tb-check-explain"><MathText text={callout.explanation} /></div>}
            </div>
          )}
        </div>
      )}
      {callout.kind === 'check' && !options.length && callout.explanation && (
        <div className="tb-step-controls">
          <button type="button" className="m3-btn m3-btn--tonal m3-btn--sm" onClick={() => setOpenExplain(v => !v)}>
            {openExplain ? '收起要点解析' : '查看要点解析'}
          </button>
          {openExplain && <div className="tb-check-explain"><MathText text={callout.explanation} /></div>}
        </div>
      )}
    </section>
  );
}

function MathText({ text }: { text: string }) {
  const titles = useContext(TextbookZoomContext)?.conceptTitles;
  return <MathTextView textbook text={text} recordTitles={titles} />;
}

function renderTextWithCalcImages(text: string) {
  const callout = parsePedagogicalCallout(text);
  if (callout) return <PedagogicalCalloutView callout={callout} />;
  const cleaned = text.replace(CALC_BINDING_RE, '').replace(STRIP_PIN_RE, '');
  const parts = cleaned.split(CALC_IMAGE_SPLIT_RE);
  if (parts.length === 1) return <div className="tb-text"><MathText text={cleaned} /></div>;
  return (
    <div className="tb-text">{parts.map((part, idx) => {
      const img = idx % 2 === 1 ? part.match(CALC_IMAGE_ONE_RE) : null;
      if (!img) return part.trim() ? <MathText key={idx} text={part} /> : null;
      const alt = img[1] || '计算图表';
      return (
        <figure key={idx} className="calc-artifact-figure">
          <img src={img[2]!} alt={alt} className="calc-artifact-img" loading="lazy" />
          <figcaption className="calc-artifact-caption">{alt}</figcaption>
        </figure>
      );
    })}</div>
  );
}

const readBridgeState = (key: string) => {
  try { const p = safeParseJson(sessionStorage.getItem(key)); return isRecord(p) ? p : undefined; }
  catch { return undefined; }
};

function BlockResourceLink({ page, block }: { page: Page; block: Block }) {
  const b = block.body;
  if (b.kind === 'image') {
    const id = b.source?.fact?.id ?? (b as { assetId?: string }).assetId;
    if (!id) return <a className="text-button" href={recordHref(page.id)}>查看关联材料</a>;
    return (
      <div className="tb-embed-resource">
        <img src={`/api/calc-artifacts/${encodeURIComponent(id)}`} alt={b.alt || '教材插图'} className="calc-artifact-img"
          loading="lazy" onError={e => { e.currentTarget.style.display = 'none'; }} />
        <a className="text-button" href={recordHref(id)}>查看原图记录</a>
      </div>
    );
  }
  if (b.kind === 'reference') {
    const id = b.target?.fact?.id;
    if (id && b.role === 'question' && b.presentation === 'embed' && b.target.type === 'content.asset') {
      const { rev } = b.target.fact;
      return <>
        <a className="text-button" href={recordHref(id)}>打开题目记录</a>
        <BankPractice key={`${id}:${rev}`} source={{ id, rev }} />
      </>;
    }
    return <a className="text-button" href={recordHref(id ?? page.id)}>{id ? '打开出处记录' : '查看来源记录'}</a>;
  }
  if (b.kind !== 'related') return null;
  const ids = b.allOf.map(c => c.id).filter(Boolean);
  return (
    <a className="text-button" href={ids[0] ? recordHref(ids[0]) : '/materials'}>
      查看关联{b.target === 'work' ? '旧作' : '题目'}（{ids.length}）
    </a>
  );
}

function EditorialTable({ rows }: Extract<Body, { kind: 'table' }>) {
  const rich = useVisualMode() !== 'simple';
  const cell = (text: string) => <MathText text={stripMkxToFallback(text, { preserveSymbols: rich })} />;
  const table = <div className="tb-grid"><table>
    {rows[0] && <thead><tr>{rows[0].map((c, j) => <th key={j} scope="col">{cell(c)}</th>)}</tr></thead>}
    <tbody>{rows.slice(1).map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{cell(c)}</td>)}</tr>)}</tbody>
  </table></div>;
  return rich && rows.some(r => r.some(c => c.includes(':note['))) ? <AuthorNotes>{table}</AuthorNotes> : table;
}

function EditorialBody({ body, id }: { body: Extract<Body, { kind: 'mkx' | 'text' }>; id: string | undefined }) {
  const visualMode = useVisualMode();
  const simple = visualMode === 'simple';
  const content = body.kind === 'mkx' ? <MkxBlock {...body} id={id} visualMode={visualMode} /> :
    renderTextWithCalcImages(stripMkxToFallback(body.text, { preserveSymbols: !simple }));
  const source = body.kind === 'mkx' ? body.source : body.text;
  return !simple && source.includes(':note[') ? <AuthorNotes>{content}</AuthorNotes> : content;
}

export function BodyView({ body, pageId, pageRev, blockId, pinned }: {
  body: Body; pageId?: string; pageRev?: number; blockId?: string; pinned?: boolean;
}) {
  if (body.kind === 'mkx' || body.kind === 'text') return <EditorialBody body={body} id={blockId} />;
  if (body.kind === 'formula') {
    const latex = stripMkxToFallback(body.latex, { preserveSymbols: true });
    return <div className="tb-formula"><MathText text={`$$\n${latex}\n$$`} /></div>;
  }
  if (body.kind === 'table') return <EditorialTable {...body} />;
  if (body.kind === 'interaction') {
    const mountId = `tb-${pageId ?? 'page'}-${blockId ?? 'blk'}-v${pageRev ?? 1}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 96);
    const stateKey = `mangekyo:tb-bridge:${pageId ?? 'page'}:${blockId ?? 'blk'}`;
    return (
      <div className="tb-interaction-block">
        <div className="tb-interaction-head">互动实验</div>
        <ArtifactView view={body.view} mount={{ mountId, stateRev: pageRev ?? 1 }} bridgeState={readBridgeState(stateKey)}
          readOnly={Boolean(pinned)} onAction={() => undefined} onBridgeStateChange={patch => {
            if (pinned) return;
            try { sessionStorage.setItem(stateKey, JSON.stringify({ ...(readBridgeState(stateKey) ?? {}), ...patch })); }
            catch { /* ignore */ }
          }} />
      </div>
    );
  }
  return <strong>{blockTitle(body)}</strong>;
}

export function Fields({ body, change }: { body: Body; change: (body: Body) => void }) {
  if (body.kind === 'text' || body.kind === 'formula') {
    return (
      <label className="field">{blockNames[body.kind]}
        <textarea aria-label={blockNames[body.kind]} value={body.kind === 'text' ? body.text : body.latex} onChange={e => change(
          body.kind === 'text' ? { kind: 'text', text: e.target.value } : { kind: 'formula', latex: e.target.value },
        )} />
      </label>
    );
  }
  if (body.kind === 'list') {
    return (
      <label className="field">条目标记
        <select aria-label="条目标记" value={body.order}
          onChange={e => change({ kind: 'list', order: e.target.value === 'number' ? 'number' : 'bullet' })}>
          <option value="bullet">圆点</option><option value="number">编号</option>
        </select>
      </label>
    );
  }
  if (body.kind === 'table') {
    const updateCell = (i: number, j: number, val: string) => change({
      ...body, rows: body.rows.map((r, ri) => (ri === i ? r.map((v, ci) => (ci === j ? val : v)) : r)),
    });
    return (
      <>
        <div className="tb-grid"><table><tbody>{body.rows.map((row, i) => (
          <tr key={i}>{row.map((cell, j) => (
            <td key={j}><input aria-label={`第 ${i + 1} 行第 ${j + 1} 列`} value={cell} onChange={e => updateCell(i, j, e.target.value)} /></td>
          ))}</tr>
        ))}</tbody></table></div>
        <button onClick={() => change({ ...body, rows: [...body.rows, body.rows[0]!.map(() => '')] })}>添加行</button>
        <button onClick={() => change({ ...body, rows: body.rows.map(r => [...r, '']) })}>添加列</button>
      </>
    );
  }
  return <BodyView body={body} />;
}

function placement(block: Block, page: Page, direction: 'up' | 'down' | 'in' | 'out') {
  const siblings = page.blocks.filter(b => b.parentId === block.parentId);
  const i = siblings.findIndex(b => b.id === block.id);
  const prev = siblings[i - 1];
  if (direction === 'up') return prev && { parentId: block.parentId, beforeId: prev.id };
  if (direction === 'down') return siblings[i + 1] && { parentId: block.parentId, beforeId: siblings[i + 2]?.id ?? null };
  if (direction === 'in') return prev && { parentId: prev.id, beforeId: null };
  const parent = page.blocks.find(b => b.id === block.parentId);
  if (!parent) return undefined;
  const uncles = page.blocks.filter(b => b.parentId === parent.parentId);
  return { parentId: parent.parentId, beforeId: uncles[uncles.indexOf(parent) + 1]?.id ?? null };
}

export function blockSource(block: Block, children: readonly Block[] = []): string {
  const { body } = block;
  if (body.kind === 'table') {
    const [head, ...rest] = body.rows;
    const row = (cells: readonly string[]) =>
      `| ${cells.map(c => stripMkxToFallback(c).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')).join(' | ')} |`;
    return head?.length ? [row(head), `| ${head.map(() => '---').join(' | ')} |`, ...rest.map(row)].join('\n') : '';
  }
  if (body.kind === 'list') {
    return children.length
      ? children.map((c, i) => `${body.order === 'number' ? `${i + 1}.` : '-'} ${blockSource(c)}`).join('\n') : blockNames.list;
  }
  if (body.kind === 'image') return `![${stripMkxToFallback(body.alt)}]()`;
  if (body.kind === 'reference') return `> ${REF_ROLES[body.role]}`;
  if (body.kind === 'related') return `${relatedLabel(body.target)}：${body.allOf.map(c => c.id).join('、')}`;
  return body.kind === 'interaction' ? JSON.stringify(body.view, null, 2) : blockTitle(body);
}

export function BlockTree({
  page, editable, pinned, stage, onQuickCommit, onAssist, assistingBlockId,
  guided = true, activeBlockId, dogEars, busy = false, expandAll = false, elasticBlocks,
  readingComparison, linkedConcepts, onLinkBlockConcept, conceptFooter,
}: {
  page: Page; editable: boolean; pinned: boolean; stage: (edit: Edit, original: Block | null) => void;
  onQuickCommit?: (edit: QuickEdit, original: Block | null) => Promise<boolean>;
  onAssist?: (block: Block, action: TextbookAssistAction) => Promise<void> | void;
  assistingBlockId?: string | null; busy?: boolean; expandAll?: boolean; guided?: boolean;
  activeBlockId?: string | undefined;
  dogEars?: { pending: boolean; toggle: (blockId: string) => void } | undefined;
  conceptFooter?: { blockId: string; content: ReactNode } | undefined;
  elasticBlocks?: ReadonlyMap<string, ElasticBlockView>; readingComparison?: { blockId: string; trigger: ReactNode };
  linkedConcepts?: readonly TextbookLinkedConcept[]; onLinkBlockConcept?: (block: Block) => void;
}) {
  const tree = outline(page.blocks).children;
  const [panel, setPanel] = useState<{ id: string; kind: 'pin' | 'assist' | 'menu' } | null>(null);
  const [pinDraft, setPinDraft] = useState('');
  const commitPin = async (block: Block, nextText: string | null) => {
    if (!onQuickCommit || busy) return;
    if (await onQuickCommit(buildThoughtPinEdit(block, nextText), block.body.kind === 'text' ? block : null)) setPanel(null);
  };
  const copySource = async (text: string) => {
    const ok = await navigator.clipboard?.writeText(text).then(() => true, () => false);
    showUndoToast(ok ? { phase: 'success', message: '已复制段落源码', durationMs: 3000 }
      : { phase: 'error', message: '无法写入剪贴板，请手动选中复制。', durationMs: 3500 });
  };
  const closeAnd = (fn: () => void) => () => { setPanel(null); fn(); };
  const insertText = (parentId: string | null, beforeId: string | null) =>
    stage({ kind: 'insert', blockId: crypto.randomUUID(), parentId, beforeId, body: newBodies.text }, null);

  const bookmarks = useSteadyBookmarks(elasticBlocks);
  function renderList(list: readonly Block[], numbered = false): ReactNode {
    if (!guided || expandAll || !elasticBlocks) return list.map(block => row(block));
    const positions = numbered ? new Map(list.map((block, index) => [block.id, index + 1])) : undefined;
    const groups = bookmarks.group(list, block =>
      Boolean(tree.get(block.id)?.length ||
        page.reflections?.pending.some(item => item.blockId === block.id) ||
        page.reflections?.pinned.some(item => item.blockId === block.id))
    );
    return groups.map(group => {
      const start = positions?.get(group[0]!.id);
      return group.length === 1 ? row(group[0]!, false, start) : (
        <SteadyBookmark key={'run:' + group[0]!.id} blocks={group} views={elasticBlocks} row={row}
          numbered={numbered} {...(start !== undefined ? { start } : {})}
          {...(activeBlockId ? { activeBlockId } : {})}
          open={bookmarks.opened.has(group[0]!.id)} onChange={open => bookmarks.toggle(group, open)} />
      );
    });
  }

  function row(block: Block, bundleOpen = false, orderNumber?: number) {
    const view = elasticBlocks?.get(block.id);
    const move = (dir: 'up' | 'down' | 'in' | 'out') => {
      const p = placement(block, page, dir);
      if (editable && p) stage({ kind: 'move', blockId: block.id, ...p }, block);
    };
    const children = tree.get(block.id) ?? [];
    const currentPin = extractBlockThoughtPin(block.body);
    const pins = page.reflections?.pinned.filter(item => item.blockId === block.id);
    const isPinned = Boolean(pins?.length || currentPin || children.some(c => Boolean(extractBlockThoughtPin(c.body))));
    const openKind = panel?.id === block.id ? panel.kind : null;
    const assisting = assistingBlockId === block.id;
    const blockConcepts = linkedConcepts?.filter(c => c.blockId === block.id) ?? [];
    const List = block.body.kind === 'list' && block.body.order === 'number' ? 'ol' : 'ul';
    return (
      <li key={block.id} {...(orderNumber !== undefined ? { value: orderNumber } : {})}>
        <article tabIndex={-1} id={'tb-' + block.id} data-block-id={block.id} data-thought-pinned={isPinned ? 'true' : undefined}
          onKeyDown={e => {
            const dir = e.target === e.currentTarget && e.altKey && editable ? KEY_DIRS[e.key] : undefined;
            if (dir) { e.preventDefault(); move(dir); }
          }}>
          <div className="tb-margin-tools" data-active={openKind || assisting ? 'true' : undefined}>
            <button type="button" className="tb-tool-btn" onClick={() => openDeskLens('companion', {
              ...(!pinned && page.accessEpoch && page.purpose?.some(p => p === 'teaching' || p === 'all') ? {
                textbookAsk: { kind: 'text_ask', pageId: page.id, rev: page.rev, accessEpoch: page.accessEpoch, blockId: block.id },
              } : {}),
              title: page.title, conceptId: page.id, conceptTitle: page.title, anchorText: blockTitle(block.body).slice(0, 140),
            })}>问同伴</button>
            {editable && onAssist && (
              <Disclosure className="tb-popover" variant="inline" summary={assisting ? '补强中…' : 'AI 补强'}
                triggerClassName="tb-tool-btn" open={openKind === 'assist'}
                onOpenChange={o => setPanel(o ? { id: block.id, kind: 'assist' } : null)}>
                <div className="tb-menu">{ASSIST_ITEMS.map(([act, label]) => (
                  <button key={act} type="button" disabled={busy || Boolean(assistingBlockId)}
                    onClick={closeAnd(() => void onAssist(block, act))}>{label}</button>
                ))}</div>
              </Disclosure>
            )}
            {editable && onQuickCommit && (
              <button type="button" className="tb-tool-btn tb-pin-btn" aria-pressed={isPinned} disabled={busy}
                aria-label={isPinned ? '编辑或取消思维图钉' : '钉上思维图钉（防覆写保护）'}
                title={isPinned ? '已钉住 · 编辑或取消思维图钉' : '思维图钉 · 保护你的笔记不被覆写'}
                onClick={() => {
                  if (openKind === 'pin') setPanel(null);
                  else { setPinDraft(currentPin ?? ''); setPanel({ id: block.id, kind: 'pin' }); }
                }}>📌</button>
            )}
            <Disclosure className="tb-popover" variant="inline" summary="⋯" triggerLabel={'更多操作 ' + block.id}
              triggerClassName="tb-tool-btn" open={openKind === 'menu'}
              onOpenChange={o => setPanel(o ? { id: block.id, kind: 'menu' } : null)}>
              <div className="tb-menu">
                <button type="button" onClick={closeAnd(() => void copySource(blockSource(block, children)))}>复制源码</button>
                <a href={link({ id: page.id, block: block.id, ...(pinned ? { rev: page.rev } : {}) })}>定位此段</a>
                <a href={link({ id: page.id, block: block.id, rev: page.rev })}>固定版本链接</a>
                {editable && <>
                  {onLinkBlockConcept && <button type="button" onClick={closeAnd(() => onLinkBlockConcept(block))}>关联到知识点</button>}
                  {block.body.kind in newBodies && (
                    <button onClick={closeAnd(() => stage({ kind: 'rewrite', blockId: block.id, body: block.body }, block))}>
                      编辑{blockNames[block.body.kind]}
                    </button>
                  )}
                  <button onClick={closeAnd(() => insertText(block.id, null))}>添加子段落</button>
                  <button onClick={closeAnd(() => {
                    const sibs = tree.get(block.parentId)!;
                    insertText(block.parentId, sibs[sibs.indexOf(block) + 1]?.id ?? null);
                  })}>在下方插入</button>
                  {(['up', 'down', 'in', 'out'] as const).map((dir, i) => (
                    <button key={dir} disabled={!placement(block, page, dir)} onClick={closeAnd(() => move(dir))}>
                      {['上移', '下移', '缩进', '提升一级'][i]}
                    </button>
                  ))}
                  <button type="button" onClick={closeAnd(() => stage({ kind: 'delete_block', blockId: block.id }, block))}>删除此段</button>
                </>}
                <a href={`${recordHref(page.id)}?block=${encodeURIComponent(block.id)}`}>查看出处与反链</a>
                <a href={`/companion?record=${encodeURIComponent(`page:${page.id}:${page.rev}`)}&block=${encodeURIComponent(block.id)}`}>
                  反馈有误 / 问同伴
                </a>
              </div>
            </Disclosure>
          </div>
          <div className="tb-inline-signals">
            {currentPin && !elasticBlocks?.get(block.id)?.inlineMeta.thoughtPin && <span className="tb-pin-badge">📌 {currentPin}</span>}
            {blockConcepts.map(c => (
              <a key={c.edgeId} className="tb-block-concept-tag" href={`/materials?tab=concepts&concept=${encodeURIComponent(c.id)}`}>
                🔗 {c.title}
              </a>
            ))}
            <BlockPulseMarks blockId={block.id} />
            {readingComparison?.blockId === block.id && readingComparison.trigger}
          </div>
          {openKind === 'pin' && editable && onQuickCommit && (
            <form className="tb-pin-bar" aria-label="思维图钉批注"
              onSubmit={e => { e.preventDefault(); void commitPin(block, pinDraft.trim() || '自留保护'); }}>
              <input type="text" maxLength={PIN_MAX} aria-label="思维图钉口诀或批注"
                placeholder="一句话口诀/批注（留空即默认防覆写钉住）" value={pinDraft} disabled={busy}
                onChange={e => setPinDraft(e.target.value)} onKeyDown={e => { if (e.key === 'Escape') setPanel(null); }} />
              <button type="submit" className="tb-primary" disabled={busy}>{busy ? '钉住中…' : '钉住'}</button>
              {currentPin && <button type="button" disabled={busy} onClick={() => void commitPin(block, null)}>取消图钉</button>}
              <button type="button" disabled={busy} onClick={() => setPanel(null)}>收起</button>
            </form>
          )}
          <ElasticBlockChrome
            sourceLink={['reference', 'related'].includes(block.body.kind) && <BlockResourceLink page={page} block={block} />}
            block={view} expandAll={expandAll} bundleOpen={bundleOpen} dogEars={dogEars}
            {...(guided && view?.depth === 'collapsed' ? {
              open: bookmarks.opened.has(block.id), onOpenChange: (open: boolean) => bookmarks.toggle([block], open),
            } : {})}>
            <BodyView body={block.body} pageId={page.id} pageRev={page.rev} blockId={block.id} pinned={pinned} />
            {block.body.kind === 'image' && <BlockResourceLink page={page} block={block} />}
          </ElasticBlockChrome>
          {pins?.map(pin => (
            <aside className="tb-reflection-pin" aria-label="我的思维图钉" key={pin.sourceId}>{pin.thoughtPin}</aside>
          ))}
          {editable && onQuickCommit && page.reflections?.pending.filter(item => item.blockId === block.id).map(item => {
            const { kind, blockId, sourceId, sourceRev, accessEpoch, conceptId } = item;
            const decide = (decision: 'accept' | 'dismiss') => void onQuickCommit(
              { kind, blockId, sourceId, sourceRev, accessEpoch, conceptId, decision }, null,
            );
            return (
              <aside key={sourceId} className="tb-reflection-row">
                <span title={item.thoughtPin}>{item.sourceLabel}：『{item.thoughtPin}』</span>
                <button className="text-button" disabled={busy} type="button" onClick={() => decide('accept')}>钉在段旁</button>
                <button className="text-button" disabled={busy} type="button" onClick={() => decide('dismiss')}>先不用</button>
              </aside>
            );
          })}
          {conceptFooter?.blockId === block.id && conceptFooter.content}
          {assisting && <p className="tb-assist-status" role="status">教研团正在补强这一节…</p>}
        </article>
        {children.length > 0 && (
          <List className={block.body.kind === 'list' ? 'tb-items' : 'tb-nested'}>{renderList(children, List === 'ol')}</List>
        )}
      </li>
    );
  }
  return <ul className="tb-blocks">{renderList(tree.get(null) ?? [])}</ul>;
}
