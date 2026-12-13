import { stripMkxToFallback } from '@mangekyo/presentation-runtime/mkx';
import { MkxBlock } from './presentation/mkx/MkxBlock.tsx';
import type { CaptureProps } from './presentation/mkx/capture.ts';
import { useVisualMode } from './presentation/visual-mode.ts';
import { useMemo } from 'react';
import { answerControlView } from '@mangekyo/contracts/answer-control';
import { validateArtifact } from '../../shared/presentation';
import { isRecord } from '@mangekyo/contracts/presentation';
import { Icon } from './icons.tsx';
import MathText, { HighlightedMathText } from './math-text.tsx';
import { ArtifactView } from './presentation/ArtifactView.tsx';
import { Chip } from './ui';
import './iqdb.css';

const DOUBLED_TEX_ESCAPE = /\\\\(?=[A-Za-z()[\]])/g;
const RICH_TEXT = /[$\\`*_~[\]<>#|\n]|^\s*(?:[-+•]|\d+\.)\s|https?:\/\//;
const REF_LABELS = { citation: '出处', work: '作品', question: '关联题目' } as const;

export const foldTexEscapes = (text: string): string => text.replace(DOUBLED_TEX_ESCAPE, '\\');

export type StructuredParagraphWire = {
  readonly number: number;
  readonly text: string;
  readonly anchor: string;
  readonly sentences?: readonly { readonly anchor: string; readonly text: string }[];
};
export type StructuredBlockWire =
  | { readonly kind: 'text'; readonly id: string; readonly text: string }
  | { readonly kind: 'formula'; readonly id: string; readonly latex: string }
  | { readonly kind: 'table'; readonly id: string; readonly rows: readonly (readonly string[])[] }
  | {
      readonly kind: 'image';
      readonly id: string;
      readonly alt: string;
      readonly question?: { readonly id: string; readonly rev: number };
      readonly workbook?: { readonly id: string; readonly rev: number; readonly itemId: string };
    }
  | { readonly kind: 'mkx'; readonly id: string; readonly source: string; readonly fallback: string; readonly title?: string }
  | { readonly kind: 'interaction'; readonly id: string; readonly view: unknown }
  | { readonly kind: 'list'; readonly id: string; readonly order: 'bullet' | 'number'; readonly items: readonly StructuredBlockWire[] }
  | { readonly kind: 'reference'; readonly id: string; readonly role: 'question' | 'work' | 'citation' };
export type StructuredPartWire = {
  readonly id: string;
  readonly rev: number;
  readonly label: string;
  readonly order: number;
  readonly title: string;
  readonly prompt: string;
  readonly blocks: readonly StructuredBlockWire[];
  readonly status?: string;
};
export type PassageLink = { readonly itemId: string; readonly anchor: string; readonly label: string; readonly criterionRef: string };
export type SharedMaterialWire = {
  readonly kind: 'sharedMaterial';
  readonly id: string;
  readonly title: string | null;
  readonly paragraphs: readonly StructuredParagraphWire[];
  readonly source: { readonly id: string; readonly rev: number; readonly type: string } | null;
  readonly blocks?: readonly StructuredBlockWire[] | undefined;
  readonly links?: readonly PassageLink[] | undefined;
};
export type QuestionStructureWire = {
  readonly version: string;
  readonly summary: string;
  readonly prompt: string;
  readonly material: SharedMaterialWire | null;
  readonly blocks: readonly StructuredBlockWire[];
  readonly parts: readonly StructuredPartWire[];
};
export type PassageHighlight = { readonly anchor: string; readonly span: readonly [number, number] | null };

function TableBlock({ rows }: { readonly rows: readonly (readonly string[])[] }) {
  if (!rows.length) return null;
  const cols = Math.max(...rows.map(r => r.length));
  return (
    <div className="iqdb-table-wrap" role="region" aria-label="表格">
      <table className="iqdb-table">
        <tbody>
          {rows.map((row, ri) => (
            <tr key={ri}>
              {Array.from({ length: cols }, (_, ci) =>
                ri === 0 ? (
                  <th key={ci} scope="col">
                    {row[ci] ?? ''}
                  </th>
                ) : (
                  <td key={ci}>{row[ci] ?? ''}</td>
                ),
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function InteractionBlock({ view }: { readonly view: unknown }) {
  const result = useMemo(() => validateArtifact(answerControlView(view)), [view]);
  if (!result.ok)
    return (
      <p className="iqdb-block-note" role="status">
        互动题面暂时无法读取。
      </p>
    );
  const unavailable = Object.fromEntries(
    result.view.sections
      .flatMap(s => s.nodes)
      .filter(n => n.kind === 'action')
      .map(n => [n.id, '开始练习后可记录作答。']),
  );
  return (
    <div className="iqdb-interaction" aria-label="交互题面">
      <ArtifactView view={result.view} mount={{ mountId: 'iqdb-structure', stateRev: 0 }} unavailable={unavailable} onAction={() => {}} />
    </div>
  );
}

function QuestionDiagram({ block, capture }: { block: Extract<StructuredBlockWire, { kind: 'mkx' }>; capture: CaptureProps }) {
  const visualMode = useVisualMode();
  return <MkxBlock {...block} {...capture} mode="assessment" visualMode={visualMode} />;
}

export function StructuredBlocks({ blocks, className, capture }: {
  readonly blocks: readonly StructuredBlockWire[];
  readonly className?: string;
  readonly capture?: CaptureProps | undefined;
}) {
  if (!blocks.length) return null;
  return (
    <div className={className ?? 'iqdb-blocks'}>
      {blocks.map(block => {
        switch (block.kind) {
          case 'text':
            return (
              <div key={block.id} className="iqdb-text">
                <MathText text={foldTexEscapes(block.text)} />
              </div>
            );
          case 'formula':
            return (
              <div key={block.id} className="iqdb-formula">
                <MathText text={`$${foldTexEscapes(block.latex)}$`} />
              </div>
            );
          case 'table':
            return <TableBlock key={block.id} rows={block.rows} />;
          case 'image': {
            const source = block.workbook ?? block.question;
            const selection = block.workbook
              ? `itemId=${encodeURIComponent(block.workbook.itemId)}`
              : `blockId=${encodeURIComponent(block.id)}`;
            return (
              <figure key={block.id} className="iqdb-image">
                {source && (
                  <img alt={block.alt} src={`/api/iqdb/questions/${encodeURIComponent(source.id)}/image?rev=${source.rev}&${selection}`} />
                )}
                {block.alt && <figcaption>{block.alt}</figcaption>}
              </figure>
            );
          }
          case 'mkx':
            return capture ? <QuestionDiagram key={block.id} block={block} capture={capture} />
              : <p key={block.id}>{stripMkxToFallback(block.fallback)}</p>;
          case 'interaction':
            return <InteractionBlock key={block.id} view={block.view} />;
          case 'list':
            return (
              <ol key={block.id} className={`iqdb-list iqdb-list--${block.order}`}>
                {block.items.map((item, idx) => (
                  <li key={item.id ?? idx}>
                    <StructuredBlocks capture={capture} blocks={[item]} className="iqdb-list-item" />
                  </li>
                ))}
              </ol>
            );
          case 'reference':
            return (
              <p key={block.id} className="iqdb-reference">
                引用：{REF_LABELS[block.role]}
              </p>
            );
          default:
            return null;
        }
      })}
    </div>
  );
}

function PassageBody({ text, span }: { readonly text: string; readonly span: readonly [number, number] | null }) {
  if (!span)
    return (
      <span className="iqdb-passage-text">
        <MathText text={foldTexEscapes(text)} />
      </span>
    );
  const [start, end] = span;
  if (RICH_TEXT.test(text)) {
    return (
      <div className="iqdb-passage-text">
        <HighlightedMathText
          text={foldTexEscapes(text)}
          start={foldTexEscapes(text.slice(0, start)).length}
          end={foldTexEscapes(text.slice(0, end)).length}
        />
      </div>
    );
  }
  const [before, hit, after] = [text.slice(0, start), text.slice(start, end), text.slice(end)].map(foldTexEscapes);
  return (
    <span className="iqdb-passage-text">
      {before}
      <mark className="iqdb-passage-mark">{hit}</mark>
      {after}
    </span>
  );
}

export function ReadingPassage({
  material,
  dense,
  bare,
  highlight,
  onOpenQuestion,
  currentItemId,
}: {
  readonly material: SharedMaterialWire;
  readonly dense?: boolean;
  readonly bare?: boolean;
  readonly highlight?: PassageHighlight | null | undefined;
  readonly onOpenQuestion?: ((itemId: string) => void) | undefined;
  readonly currentItemId?: string | undefined;
}) {
  const linksByAnchor = new Map<string, PassageLink[]>();
  for (const link of material.links ?? []) linksByAnchor.set(link.anchor, [...(linksByAnchor.get(link.anchor) ?? []), link]);
  return (
    <div className={dense ? 'iqdb-passage is-dense' : 'iqdb-passage'} data-material-id={material.id}>
      {!bare && material.title && <p className="iqdb-passage-title">{material.title}</p>}
      {!bare && material.source && (
        <p className="iqdb-passage-source">
          出处 · {material.source.type === 'content.asset' ? '题库材料' : '来源原件'} · 第 {material.source.rev} 版
        </p>
      )}
      <StructuredBlocks blocks={material.blocks ?? []} className="iqdb-passage-blocks" />
      <ol className="iqdb-passage-paragraphs">
        {material.paragraphs.map(p => {
          const active = highlight?.anchor === p.anchor;
          const span = active ? highlight.span : null;
          const valid = span && span[0] >= 0 && span[1] > span[0] && span[1] <= p.text.length;
          const links = linksByAnchor.get(p.anchor) ?? [];
          return (
            <li
              key={p.anchor}
              id={bare ? undefined : p.anchor}
              data-anchor={p.anchor}
              className={active ? 'iqdb-passage-paragraph is-flash' : 'iqdb-passage-paragraph'}
              data-highlight={active && valid ? 'span' : active ? 'paragraph' : undefined}
              data-linked={links.length ? links.map(l => l.itemId).join(' ') : undefined}
            >
              <span className="iqdb-passage-number" aria-hidden="true">
                {String(p.number).padStart(2, '0')}
              </span>
              <div className="iqdb-passage-cell">
                <PassageBody text={p.text} span={valid ? span : null} />
                {links.length > 0 && (
                  <nav className="iqdb-passage-links" aria-label="引用本段的题目">
                    {links.map(l => (
                      <button
                        key={`${l.itemId}:${l.criterionRef}`}
                        type="button"
                        className="iqdb-passage-link"
                        data-open-question={l.itemId}
                        aria-current={l.itemId === currentItemId ? 'true' : undefined}
                        disabled={!onOpenQuestion || l.itemId === currentItemId}
                        onClick={() => onOpenQuestion?.(l.itemId)}
                      >
                        <Icon name="arrow" />
                        {l.label}
                      </button>
                    ))}
                  </nav>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

export function QuestionStructureView({
  structure,
  showParts = true,
}: {
  readonly structure: QuestionStructureWire;
  readonly showParts?: boolean;
}) {
  return (
    <div className="iqdb-structure">
      {structure.prompt && (
        <div className="iqdb-prompt">
          <MathText text={foldTexEscapes(structure.prompt)} />
        </div>
      )}
      {structure.material && <ReadingPassage material={structure.material} />}
      <StructuredBlocks blocks={structure.blocks} />
      {showParts && structure.parts.length > 0 && (
        <ol className="iqdb-parts">
          {structure.parts.map(part => (
            <li key={part.id} id={`part-${part.id}`} className="iqdb-part">
              <div className="iqdb-part-head">
                <Chip tone={part.status === 'release_ready' ? 'sage' : 'neutral'}>{part.label}</Chip>
                {part.title && part.title !== part.label && <span className="iqdb-part-title">{part.title}</span>}
              </div>
              <div className="iqdb-part-prompt">
                <MathText text={foldTexEscapes(part.prompt)} />
              </div>
              <StructuredBlocks blocks={part.blocks} className="iqdb-part-blocks" />
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

export function isQuestionStructure(value: unknown): value is QuestionStructureWire {
  if (!isRecord(value)) return false;
  const row = value as Record<string, unknown>;
  return Array.isArray(row.parts) && Array.isArray(row.blocks) && typeof row.prompt === 'string';
}

export const structuredBlocksFromUnknown = (value: unknown): readonly StructuredBlockWire[] =>
  Array.isArray(value) ? value.filter(isRecord).map(block => block as unknown as StructuredBlockWire) : [];
