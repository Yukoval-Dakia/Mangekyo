import { useState, type ReactNode } from 'react';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import MathText from '../math-text.tsx';
import { ArtifactView } from '../presentation/ArtifactView.tsx';
import { isRecord, safeParseJson } from '../shared/safe-values.ts';
import { Disclosure } from '../ui/Disclosure';
import { showUndoToast } from '../ui/UndoToast.tsx';
import { link, type Block, type Body, type Edit, type Page } from './contract.ts';
import { ElasticBlockChrome, type ElasticBlockView } from './ElasticTextbookWidgets.tsx';
import { blockTitle, outline, REF_ROLES, relatedLabel } from './outline.ts';
import { BlockPulseMarks } from './TextbookPulse';

export const blockNames = {
  text: '正文', list: '列表', table: '表格', formula: '公式',
  image: '原图', reference: '引用', related: '关联视图', interaction: '交互图解',
};
export const newBodies = {
  text: { kind: 'text', text: '' },
  list: { kind: 'list', order: 'bullet' },
  formula: { kind: 'formula', latex: '' },
  table: { kind: 'table', rows: [['', ''], ['', '']] },
} satisfies Record<string, Body>;

const CALC_IMAGE_RE = /!\[([^\]]*)\]\((\/api\/calc-artifacts\/[0-9A-HJKMNP-TV-Z]{26})\)/g;
const CALC_BINDING_RE = /\n?<!--\s*calcBinding:[^>]*-->/g;
const INLINE_PIN_RE = /\[pin:([^\]]+)\]/u;
const STRIP_INLINE_PIN_RE = /\[pin:[^\]]+\]\s*/gu;
const PIN_MAX_CHARS = 60;
const recordHref = (id: string) => `/materials/records/${encodeURIComponent(id)}`;
const KEY_DIRS: Readonly<Record<string, 'up' | 'down' | 'in' | 'out'>> = {
  ArrowUp: 'up', ArrowDown: 'down', ArrowRight: 'in', ArrowLeft: 'out',
};

export function extractBlockThoughtPin(body: Body): string | null {
  return body.kind === 'text' ? (body.text.match(INLINE_PIN_RE)?.[1]?.trim() || null) : null;
}

export function buildThoughtPinEdit(block: Block, pinText: string | null, newId: () => string = () => crypto.randomUUID()): Edit {
  const sanitized = pinText ? [...pinText.replace(/[\r\n\]]+/gu, ' ').trim()].slice(0, PIN_MAX_CHARS).join('') : '';
  if (block.body.kind === 'text') {
    const bare = block.body.text.replace(STRIP_INLINE_PIN_RE, '').trim();
    const text = sanitized ? (bare ? `[pin:${sanitized}] ${bare}` : `[pin:${sanitized}]`) : bare || block.body.text;
    return { kind: 'rewrite', blockId: block.id, body: { kind: 'text', text } };
  }
  return {
    kind: 'insert', blockId: newId(), parentId: block.id, beforeId: null,
    body: { kind: 'text', text: `[pin:${sanitized || '自留保护'}]` },
  };
}

function renderTextWithCalcImages(text: string) {
  const cleaned = text.replace(CALC_BINDING_RE, '').replace(STRIP_INLINE_PIN_RE, '');
  const matches = [...cleaned.matchAll(CALC_IMAGE_RE)];
  if (!matches.length) return <div className="tb-text"><MathText text={cleaned} /></div>;
  let cursor = 0;
  const nodes: ReactNode[] = [];
  matches.forEach((m, idx) => {
    const start = m.index ?? 0;
    const before = cleaned.slice(cursor, start);
    if (before.trim()) nodes.push(<MathText key={`t-${idx}`} text={before} />);
    const alt = m[1] || '计算图表';
    nodes.push(
      <figure key={`i-${idx}`} className="calc-artifact-figure">
        <img src={m[2]!} alt={alt} className="calc-artifact-img" loading="lazy" />
        <figcaption className="calc-artifact-caption">{alt}</figcaption>
      </figure>,
    );
    cursor = start + m[0].length;
  });
  if (cleaned.slice(cursor).trim()) nodes.push(<MathText key="tail" text={cleaned.slice(cursor)} />);
  return <div className="tb-text">{nodes}</div>;
}

const readBridgeState = (key: string) => {
  try {
    const p = safeParseJson(sessionStorage.getItem(key));
    return isRecord(p) ? p : undefined;
  } catch { return undefined; }
};

function BlockResourceLink({ page, block }: { page: Page; block: Block }) {
  const b = block.body;
  if (b.kind === 'image') {
    const id = b.source?.fact?.id ?? (b as { assetId?: string }).assetId;
    if (!id) return <a className="text-button" href={recordHref(page.id)}>查看关联材料</a>;
    return (
      <div className="tb-embed-resource">
        <img
          src={`/api/calc-artifacts/${encodeURIComponent(id)}`} alt={b.alt || '教材插图'} className="calc-artifact-img"
          loading="lazy" onError={e => { e.currentTarget.style.display = 'none'; }}
        />
        <a className="text-button" href={recordHref(id)}>查看原图记录</a>
      </div>
    );
  }
  if (b.kind === 'reference') {
    const id = b.target?.fact?.id;
    return <a className="text-button" href={recordHref(id ?? page.id)}>{id ? '打开引用记录' : '查看来源记录'}</a>;
  }
  if (b.kind === 'related') {
    const ids = b.allOf.map(c => c.id).filter(Boolean);
    return (
      <a className="text-button" href={ids[0] ? recordHref(ids[0]) : '/materials'}>
        查看关联{b.target === 'work' ? '旧作' : '题目'}（{ids.length}）
      </a>
    );
  }
  return null;
}

export function BodyView({ body, pageId, pageRev, blockId, pinned }: {
  body: Body; pageId?: string; pageRev?: number; blockId?: string; pinned?: boolean;
}) {
  if (body.kind === 'text') return renderTextWithCalcImages(body.text);
  if (body.kind === 'formula') {
    return (
      <div
        className="tb-formula"
        dangerouslySetInnerHTML={{
          __html: katex.renderToString(body.latex, { displayMode: true, trust: false, throwOnError: false, maxSize: 10 }),
        }}
      />
    );
  }
  if (body.kind === 'table') {
    return (
      <div className="tb-grid">
        <table><tbody>{body.rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody></table>
      </div>
    );
  }
  if (body.kind === 'interaction') {
    const mountId = `tb-${pageId ?? 'page'}-${blockId ?? 'blk'}-v${pageRev ?? 1}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 96);
    const stateKey = `mangekyo:tb-bridge:${pageId ?? 'page'}:${blockId ?? 'blk'}`;
    return (
      <div className="tb-interaction-block">
        <ArtifactView
          view={body.view} mount={{ mountId, stateRev: pageRev ?? 1 }} bridgeState={readBridgeState(stateKey)}
          readOnly={Boolean(pinned)} onAction={() => undefined}
          onBridgeStateChange={patch => {
            if (!pinned) {
              try { sessionStorage.setItem(stateKey, JSON.stringify({ ...(readBridgeState(stateKey) ?? {}), ...patch })); }
              catch { /* ignore */ }
            }
          }}
        />
      </div>
    );
  }
  return <strong>{blockTitle(body)}</strong>;
}

export function Fields({ body, change }: { body: Body; change: (body: Body) => void }) {
  if (body.kind === 'text' || body.kind === 'formula') {
    return (
      <label className="field">
        {blockNames[body.kind]}
        <textarea
          aria-label={blockNames[body.kind]}
          value={body.kind === 'text' ? body.text : body.latex}
          onChange={e => change(body.kind === 'text' ? { kind: 'text', text: e.target.value } : { kind: 'formula', latex: e.target.value })}
        />
      </label>
    );
  }
  if (body.kind === 'list') {
    return (
      <label className="field">
        条目标记
        <select aria-label="条目标记" value={body.order}
          onChange={e => change({ kind: 'list', order: e.target.value === 'number' ? 'number' : 'bullet' })}>
          <option value="bullet">圆点</option>
          <option value="number">编号</option>
        </select>
      </label>
    );
  }
  if (body.kind === 'table') {
    return (
      <>
        <div className="tb-grid">
          <table>
            <tbody>
              {body.rows.map((row, i) => (
                <tr key={i}>
                  {row.map((cell, j) => (
                    <td key={j}>
                      <input
                        aria-label={`第 ${i + 1} 行第 ${j + 1} 列`} value={cell}
                        onChange={e => change({
                          ...body,
                          rows: body.rows.map((r, ri) => (ri === i ? r.map((v, ci) => (ci === j ? e.target.value : v)) : r)),
                        })}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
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
    const row = (cells: readonly string[]) => `| ${cells.map(c => c.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')).join(' | ')} |`;
    return head?.length ? [row(head), `| ${head.map(() => '---').join(' | ')} |`, ...rest.map(row)].join('\n') : '';
  }
  if (body.kind === 'list') {
    return children.length
      ? children.map((c, i) => `${body.order === 'number' ? `${i + 1}.` : '-'} ${blockSource(c)}`).join('\n') : blockNames.list;
  }
  if (body.kind === 'image') return `![${body.alt}]()`;
  if (body.kind === 'reference') return `> ${REF_ROLES[body.role]}`;
  if (body.kind === 'related') return `${relatedLabel(body.target)}：${body.allOf.map(c => c.id).join('、')}`;
  return body.kind === 'interaction' ? JSON.stringify(body.view, null, 2) : blockTitle(body);
}

export function BlockTree({
  page, editable, pinned, stage, onQuickCommit, busy = false, expandAll = false, elasticBlocks, readingComparison,
}: {
  page: Page; editable: boolean; pinned: boolean; stage: (edit: Edit, original: Block | null) => void;
  onQuickCommit?: (edit: Edit, original: Block | null) => Promise<boolean>; busy?: boolean; expandAll?: boolean;
  elasticBlocks?: ReadonlyMap<string, ElasticBlockView>; readingComparison?: { blockId: string; trigger: ReactNode };
}) {
  const tree = outline(page.blocks).children;
  const [pinOpenId, setPinOpenId] = useState<string | null>(null);
  const [pinDraft, setPinDraft] = useState('');
  const commitPin = async (block: Block, nextText: string | null) => {
    if (!onQuickCommit || busy) return;
    const ok = await onQuickCommit(buildThoughtPinEdit(block, nextText), block.body.kind === 'text' ? block : null);
    if (ok) setPinOpenId(null);
  };
  const copySource = async (text: string) => {
    const ok = await navigator.clipboard?.writeText(text).then(() => true, () => false);
    showUndoToast(ok
      ? { phase: 'success', message: '已复制块源码', durationMs: 3000 }
      : { phase: 'error', message: '无法写入剪贴板，请手动选中复制。', durationMs: 3500 });
  };
  function row(block: Block) {
    const move = (dir: 'up' | 'down' | 'in' | 'out') => {
      const p = placement(block, page, dir);
      if (editable && p) stage({ kind: 'move', blockId: block.id, ...p }, block);
    };
    const children = tree.get(block.id) ?? [];
    const currentPin = extractBlockThoughtPin(block.body);
    const isPinned = Boolean(currentPin || children.some(c => Boolean(extractBlockThoughtPin(c.body))));
    const pinOpen = pinOpenId === block.id;
    const List = block.body.kind === 'list' && block.body.order === 'number' ? 'ol' : 'ul';
    return (
      <li key={block.id}>
        <article
          tabIndex={-1} id={'tb-' + block.id} data-block-id={block.id} data-thought-pinned={isPinned ? 'true' : undefined}
          onKeyDown={e => {
            const dir = e.target === e.currentTarget && e.altKey && editable ? KEY_DIRS[e.key] : undefined;
            if (dir) {
              e.preventDefault();
              move(dir);
            }
          }}
        >
          <div className="tb-blockhead">
            <span>{blockNames[block.body.kind]}</span>
            {currentPin && !elasticBlocks?.get(block.id)?.inlineMeta.thoughtPin && (
              <span className="tb-elastic-pin">📌 {currentPin}</span>
            )}
            <BlockPulseMarks blockId={block.id} />
            {readingComparison?.blockId === block.id && readingComparison.trigger}
            {editable && onQuickCommit && (
              <button
                type="button" className="tb-pin-btn" aria-pressed={isPinned} disabled={busy}
                aria-label={isPinned ? '编辑或取消思维图钉' : '钉上思维图钉（防覆写保护）'}
                onClick={() => {
                  if (pinOpen) setPinOpenId(null);
                  else {
                    setPinDraft(currentPin ?? '');
                    setPinOpenId(block.id);
                  }
                }}
              >{isPinned ? '📌 已钉住' : '📌 思维图钉'}</button>
            )}
            <Disclosure className="tb-popover" variant="inline" summary="•••" triggerLabel={'块操作 ' + block.id}>
              <div className="tb-menu">
                <button type="button" onClick={() => void copySource(blockSource(block, children))}>复制源码</button>
                <a href={link({ id: page.id, block: block.id, ...(pinned ? { rev: page.rev } : {}) })}>定位此块</a>
                <a href={link({ id: page.id, block: block.id, rev: page.rev })}>固定版本链接</a>
                {editable && (
                  <>
                    {block.body.kind in newBodies && (
                      <button onClick={() => stage({ kind: 'rewrite', blockId: block.id, body: block.body }, block)}>
                        编辑{blockNames[block.body.kind]}
                      </button>
                    )}
                    <button onClick={() => stage({
                      kind: 'insert', blockId: crypto.randomUUID(), parentId: block.id, beforeId: null, body: newBodies.text,
                    }, null)}>添加子块</button>
                    <button onClick={() => {
                      const s = tree.get(block.parentId)!;
                      stage({
                        kind: 'insert', blockId: crypto.randomUUID(), parentId: block.parentId,
                        beforeId: s[s.indexOf(block) + 1]?.id ?? null, body: newBodies.text,
                      }, null);
                    }}>在下方插入</button>
                    {(['up', 'down', 'in', 'out'] as const).map((dir, i) => (
                      <button key={dir} disabled={!placement(block, page, dir)} onClick={() => move(dir)}>
                        {['上移', '下移', '缩进', '提升一级'][i]}
                      </button>
                    ))}
                    <button type="button" onClick={() => stage({ kind: 'delete_block', blockId: block.id }, block)}>删除此块</button>
                  </>
                )}
                <a href={`${recordHref(page.id)}?block=${encodeURIComponent(block.id)}`}>查看关联与反链</a>
                <a href={`/companion?record=${encodeURIComponent(`page:${page.id}:${page.rev}`)}&block=${encodeURIComponent(block.id)}`}>
                  反馈此块有误 / 问同伴
                </a>
              </div>
            </Disclosure>
          </div>
          {pinOpen && editable && onQuickCommit && (
            <form className="tb-pin-bar" aria-label="思维图钉批注" onSubmit={e => {
              e.preventDefault();
              void commitPin(block, pinDraft.trim() || '自留保护');
            }}>
              <input
                type="text" maxLength={PIN_MAX_CHARS} aria-label="思维图钉口诀或批注"
                placeholder="一句话口诀/批注（留空即默认防覆写钉住）" value={pinDraft} disabled={busy}
                onChange={e => setPinDraft(e.target.value)}
                onKeyDown={e => { if (e.key === 'Escape') setPinOpenId(null); }}
              />
              <button type="submit" className="tb-primary" disabled={busy}>{busy ? '钉住中…' : '钉住'}</button>
              {currentPin && <button type="button" disabled={busy} onClick={() => void commitPin(block, null)}>取消图钉</button>}
              <button type="button" disabled={busy} onClick={() => setPinOpenId(null)}>收起</button>
            </form>
          )}
          <ElasticBlockChrome block={elasticBlocks?.get(block.id)} expandAll={expandAll}>
            <BodyView body={block.body} pageId={page.id} pageRev={page.rev} blockId={block.id} pinned={pinned} />
            <BlockResourceLink page={page} block={block} />
          </ElasticBlockChrome>
        </article>
        {children.length > 0 && <List className={block.body.kind === 'list' ? 'tb-items' : 'tb-nested'}>{children.map(row)}</List>}
      </li>
    );
  }
  return <ul className="tb-blocks">{(tree.get(null) ?? []).map(row)}</ul>;
}
