import { outline } from './outline.ts';
import { BlockPulseMarks } from './TextbookPulse';
import MathText from '../math-text.tsx';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import type { Block, Body, Edit, Page, Slots } from './contract.ts';
import { link } from './contract.ts';
import { Disclosure } from '../components/Disclosure.tsx';
import { showUndoToast } from '../ui/UndoToast.tsx';
import { ArtifactView } from '../presentation/ArtifactView.tsx';
import { CalcBindingStrip, extractCalcBindingsFromUnknown } from '../presentation/CalcBindingBadge.tsx';
import { ElasticBlockChrome, type ElasticBlockView } from './ElasticTextbookWidgets.tsx';

export const blockNames = {
  text: '正文',
  list: '列表',
  table: '表格',
  formula: '公式',
  image: '原图',
  reference: '引用',
  related: '关联视图',
  interaction: '交互图解',
};
export const newBodies = {
  text: { kind: 'text', text: '' },
  list: { kind: 'list', order: 'bullet' },
  formula: { kind: 'formula', latex: '' },
  table: {
    kind: 'table',
    rows: [
      ['', ''],
      ['', ''],
    ],
  },
} satisfies Record<string, Body>;

const CALC_IMAGE_RE = /!\[([^\]]*)\]\((\/api\/calc-artifacts\/[0-9A-HJKMNP-TV-Z]{26})\)/g;
const CALC_BINDING_COMMENT_RE = /\n?<!--\s*calcBinding:[^>]*-->/g;

function renderTextWithCalcImages(text: string) {
  const cleaned = text.replace(CALC_BINDING_COMMENT_RE, '');
  const parts: Array<{ kind: 'text'; value: string } | { kind: 'img'; alt: string; src: string }> = [];
  let cursor = 0;
  for (const match of cleaned.matchAll(CALC_IMAGE_RE)) {
    const idx = match.index ?? 0;
    if (idx > cursor) parts.push({ kind: 'text', value: cleaned.slice(cursor, idx) });
    parts.push({ kind: 'img', alt: match[1] || '计算图表', src: match[2]! });
    cursor = idx + match[0].length;
  }
  if (parts.length === 0) return <div className="tb-text"><MathText text={cleaned} /></div>;
  if (cursor < cleaned.length) parts.push({ kind: 'text', value: cleaned.slice(cursor) });
  return (
    <div className="tb-text">
      {parts.map((part, idx) =>
        part.kind === 'img' ? (
          <figure key={idx} className="calc-artifact-figure">
            <img src={part.src} alt={part.alt} className="calc-artifact-img" loading="lazy" />
            <figcaption className="calc-artifact-caption">{part.alt}</figcaption>
          </figure>
        ) : part.value.trim() ? (
          <MathText key={idx} text={part.value} />
        ) : null,
      )}
    </div>
  );
}

function readTextbookBridgeState(key: string): Record<string, unknown> | undefined {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return undefined;
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function BodyView({
  body,
  pageId,
  pageRev,
  blockId,
  pinned,
}: {
  body: Body;
  pageId?: string;
  pageRev?: number;
  blockId?: string;
  pinned?: boolean;
}) {
  switch (body.kind) {
    case 'text':
      return renderTextWithCalcImages(body.text);
    case 'formula':
      return (
        <div
          className="tb-formula"
          dangerouslySetInnerHTML={{
            __html: katex.renderToString(body.latex, {
              displayMode: true,
              trust: false,
              throwOnError: false,
              maxSize: 10,
            }),
          }}
        />
      );
    case 'list':
      return <strong>{body.order === 'number' ? '步骤列表' : '要点列表'}</strong>;
    case 'table':
      return (
        <div className="tb-grid">
          <table>
            <tbody>
              {body.rows.map((row, i) => (
                <tr key={i}>
                  {row.map((cell, j) => (
                    <td key={j}>{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'image':
      return <strong>{body.alt}</strong>;
    case 'reference':
      return <strong>{{ work: '我的旧作', question: '关联题目', citation: '资料来源' }[body.role]}</strong>;
    case 'related':
      return (
        <strong>
          {body.target === 'work' ? '相关旧作' : '相关题目'} · {body.allOf.map((c) => c.id).join('、')}
        </strong>
      );
    case 'interaction': {
      const mountId = `tb-${pageId ?? 'page'}-${blockId ?? 'blk'}-v${pageRev ?? 1}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 96);
      const stateKey = `mangekyo:tb-bridge:${pageId ?? 'page'}:${blockId ?? 'blk'}`;
      const savedBridge = readTextbookBridgeState(stateKey);
      return (
        <div className="tb-interaction-block">
          <ArtifactView
            view={body.view}
            mount={{ mountId, stateRev: pageRev ?? 1 }}
            bridgeState={savedBridge}
            readOnly={Boolean(pinned)}
            onBridgeStateChange={(patch) => {
              if (pinned) return;
              try {
                const next = { ...(readTextbookBridgeState(stateKey) ?? {}), ...patch };
                sessionStorage.setItem(stateKey, JSON.stringify(next));
              } catch {
                // Ignore sessionStorage failures.
              }
            }}
            onAction={() => undefined}
          />
        </div>
      );
    }
  }
}
export function Fields({ body, change }: { body: Body; change: (body: Body) => void }) {
  switch (body.kind) {
    case 'text':
    case 'formula':
      return (
        <label>
          {blockNames[body.kind]}
          <textarea
            aria-label={blockNames[body.kind]}
            value={body.kind === 'text' ? body.text : body.latex}
            onChange={(e) =>
              change(
                body.kind === 'text'
                  ? { kind: 'text', text: e.target.value }
                  : { kind: 'formula', latex: e.target.value },
              )
            }
          />
        </label>
      );
    case 'list':
      return (
        <label>
          条目标记
          <select
            aria-label="条目标记"
            value={body.order}
            onChange={(e) =>
              change({ kind: 'list', order: e.target.value === 'number' ? 'number' : 'bullet' })
            }
          >
            <option value="bullet">圆点</option>
            <option value="number">编号</option>
          </select>
        </label>
      );
    case 'table':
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
                          aria-label={`第 ${i + 1} 行第 ${j + 1} 列`}
                          value={cell}
                          onChange={(e) =>
                            change({
                              ...body,
                              rows: body.rows.map((r, ri) =>
                                ri === i ? r.map((v, ci) => (ci === j ? e.target.value : v)) : r,
                              ),
                            })
                          }
                        />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <button onClick={() => change({ ...body, rows: [...body.rows, body.rows[0]!.map(() => '')] })}>
            添加行
          </button>
          <button onClick={() => change({ ...body, rows: body.rows.map((r) => [...r, '']) })}>添加列</button>
        </>
      );
    default:
      return <BodyView body={body} />;
  }
}
type Direction = 'up' | 'down' | 'in' | 'out';
function placement(block: Block, page: Page, direction: Direction) {
  const siblings = page.blocks.filter((b) => b.parentId === block.parentId);
  const i = siblings.findIndex((b) => b.id === block.id),
    prev = siblings[i - 1],
    next = siblings[i + 1];
  switch (direction) {
    case 'up':
      return prev && { parentId: block.parentId, beforeId: prev.id };
    case 'down':
      return next && { parentId: block.parentId, beforeId: siblings[i + 2]?.id ?? null };
    case 'in':
      return prev && { parentId: prev.id, beforeId: null };
    case 'out': {
      const parent = page.blocks.find((b) => b.id === block.parentId);
      if (!parent) return;
      const uncles = page.blocks.filter((b) => b.parentId === parent.parentId);
      return { parentId: parent.parentId, beforeId: uncles[uncles.indexOf(parent) + 1]?.id ?? null };
    }
  }
}
export function blockSource(block: Block, children: readonly Block[] = []): string {
  const { body } = block;
  if (body.kind === 'formula') return body.latex;
  if (body.kind === 'text') return body.text;
  if (body.kind === 'table') {
    const [head, ...rest] = body.rows;
    const row = (cells: readonly string[]) => `| ${cells.map((c) => c.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')).join(' | ')} |`;
    return head?.length ? [row(head), `| ${head.map(() => '---').join(' | ')} |`, ...rest.map(row)].join('\n') : '';
  }
  if (body.kind === 'list') return children.length ? children.map((c, i) => `${body.order === 'number' ? `${i + 1}.` : '-'} ${blockSource(c)}`).join('\n') : blockNames.list;
  if (body.kind === 'image') return `![${body.alt}]()`;
  if (body.kind === 'reference') return `> ${{ work: '我的旧作', question: '关联题目', citation: '资料来源' }[body.role]}`;
  if (body.kind === 'related') return `${body.target === 'work' ? '相关旧作' : '相关题目'}：${body.allOf.map((c) => c.id).join('、')}`;
  return JSON.stringify(body.view, null, 2);
}
async function copyBlockSource(text: string) {
  let ok = await navigator.clipboard?.writeText(text).then(() => true, () => false);
  if (!ok && typeof document !== 'undefined') {
    const el = Object.assign(document.createElement('textarea'), { value: text, readOnly: true });
    el.style.cssText = 'position:fixed;opacity:0'; document.body.append(el);
    el.select();
    try { ok = document.execCommand('copy'); } catch { ok = false; } finally { el.remove(); }
  }
  showUndoToast(ok ? { phase: 'success', message: '已复制块源码', durationMs: 3000 } : { phase: 'error', message: '无法写入剪贴板，请手动选中复制。', durationMs: 3500 });
}

export function BlockTree({
  page, editable, pinned, slots, stage, expandAll = false, elasticBlocks,
}: {
  page: Page; editable: boolean; pinned: boolean; slots: Slots | undefined;
  stage: (edit: Edit, original: Block | null) => void;
  expandAll?: boolean; elasticBlocks?: ReadonlyMap<string, ElasticBlockView>;
}) {
  const tree = outline(page.blocks).children;
  function row(block: Block) {
    const move = (dir: Direction) => {
      const point = placement(block, page, dir);
      if (editable && point) stage({ kind: 'move', blockId: block.id, ...point }, block);
    };
    const children = tree.get(block.id) ?? [];
    const List = block.body.kind === 'list' && block.body.order === 'number' ? 'ol' : 'ul';
    return (
      <li key={block.id}>
        <article
          tabIndex={-1}
          id={'tb-' + block.id}
          data-block-id={block.id}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget || !event.altKey || !editable) return;
            const dir = ({ ArrowUp: 'up', ArrowDown: 'down', ArrowRight: 'in', ArrowLeft: 'out' } as const)[
              event.key as 'ArrowUp'
            ];
            if (dir) {
              event.preventDefault();
              move(dir);
            }
          }}
        >
          <div className="tb-blockhead">
            <span>{blockNames[block.body.kind]}</span>
            <BlockPulseMarks blockId={block.id} />
            <Disclosure className="tb-popover" variant="inline" summary="•••" triggerLabel={'块操作 ' + block.id}>
              <div className="tb-menu">
                <button type="button" onClick={() => void copyBlockSource(blockSource(block, children))}>复制源码</button>
                <a href={link({ id: page.id, block: block.id, ...(pinned ? { rev: page.rev } : {}) })}>
                  定位此块
                </a>
                <a href={link({ id: page.id, block: block.id, rev: page.rev })}>固定版本链接</a>
                {editable && (
                  <>
                    {block.body.kind in newBodies && (
                      <button
                        onClick={() => stage({ kind: 'rewrite', blockId: block.id, body: block.body }, block)}
                      >
                        编辑{blockNames[block.body.kind]}
                      </button>
                    )}
                    <button
                      onClick={() =>
                        stage(
                          {
                            kind: 'insert',
                            blockId: crypto.randomUUID(),
                            parentId: block.id,
                            beforeId: null,
                            body: newBodies.text,
                          },
                          null,
                        )
                      }
                    >
                      添加子块
                    </button>
                    <button
                      onClick={() => {
                        const siblings = tree.get(block.parentId)!;
                        stage(
                          {
                            kind: 'insert',
                            blockId: crypto.randomUUID(),
                            parentId: block.parentId,
                            beforeId: siblings[siblings.indexOf(block) + 1]?.id ?? null,
                            body: newBodies.text,
                          },
                          null,
                        );
                      }}
                    >
                      在下方插入
                    </button>
                    {(['up', 'down', 'in', 'out'] as const).map((dir, i) => (
                      <button key={dir} disabled={!placement(block, page, dir)} onClick={() => move(dir)}>
                        {['上移', '下移', '缩进', '提升一级'][i]}
                      </button>
                    ))}
                    <button
                      type="button"
                      className="tb-danger"
                      onClick={() => stage({ kind: 'delete_block', blockId: block.id }, block)}
                    >
                      删除此块
                    </button>
                  </>
                )}
                {slots?.backlinks?.(page, block)}
                {slots?.reportError?.(page, block)}
              </div>
            </Disclosure>
          </div>
          <ElasticBlockChrome
            block={elasticBlocks?.get(block.id) ?? { blockId: block.id, layer: 'skill_scaffold', depth: 'expanded', inlineMeta: {} }}
            expandAll={expandAll}
          >
            <BodyView body={block.body} pageId={page.id} pageRev={page.rev} blockId={block.id} pinned={pinned} />
            {(() => {
              const calc =
                extractCalcBindingsFromUnknown(block) ?? extractCalcBindingsFromUnknown(block.body);
              return calc ? (
                <CalcBindingStrip
                  bindings={calc.bindings}
                  verification={calc.verification}
                  label="活教材块冻结计算产物"
                />
              ) : null;
            })()}
            {['reference', 'image', 'related'].includes(block.body.kind) &&
              (slots?.resource?.(page, block) ?? <small>需从已授权的材料入口查看</small>)}
          </ElasticBlockChrome>
        </article>
        {children.length > 0 && (
          <List className={block.body.kind === 'list' ? 'tb-items' : 'tb-nested'}>{children.map(row)}</List>
        )}
      </li>
    );
  }
  return <ul className="tb-blocks">{(tree.get(null) ?? []).map(row)}</ul>;
}
