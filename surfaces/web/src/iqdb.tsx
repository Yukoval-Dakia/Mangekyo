import { useMemo, useState, type ReactNode } from 'react';
import { ArtifactView } from './presentation/ArtifactView.tsx';
import { validateArtifact } from '../../shared/presentation';
import { answerControlView } from '../../../kernel/src/answer-control-view.ts';
import { isRecord } from '../../shared/presentation/schema';
import MathText, { HighlightedMathText } from './math-text.tsx';
import { Icon } from './icons.tsx';

const doubledTexEscape = /\\\\(?=[A-Za-z()\[\]])/g;

export function foldTexEscapes(text: string): string {
  return text.replace(doubledTexEscape, '\\');
}

import { Chip, Disclosure } from './ui';
import './iqdb.css';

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
  | { readonly kind: 'image'; readonly id: string; readonly alt: string; readonly question?: { readonly id: string; readonly rev: number };
      readonly workbook?: { readonly id: string; readonly rev: number; readonly itemId: string } }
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
export type PassageLink = {
  readonly itemId: string;
  readonly anchor: string;
  readonly label: string;
  readonly criterionRef: string;
};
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
export type ProjectedBankQuestionWire = {
  readonly id: string;
  readonly rev: number;
  readonly title: string;
  readonly prompt: string;
  readonly status: string;
  readonly teachingAuthorized?: boolean;
  readonly compound: { readonly key: string; readonly partCount: number } | null;
  readonly structure: QuestionStructureWire | null;
  readonly partOf: { readonly id: string; readonly rev: number; readonly order: number } | null;
};

function TableBlock({ rows }: { readonly rows: readonly (readonly string[])[] }) {
  if (!rows.length) return null;
  const columns = Math.max(...rows.map(row => row.length));
  return (
    <div className="iqdb-table-wrap" role="region" aria-label="表格">
      <table className="iqdb-table">
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {Array.from({ length: columns }, (_, column) => (
                rowIndex === 0 ? <th key={column} scope="col">{row[column] ?? ''}</th> : <td key={column}>{row[column] ?? ''}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function InteractionBlock({ view }: { readonly view: unknown }) {
  const result = useMemo(() => validateArtifact(answerControlView(view)), [view]);
  if (result.ok) {
    const unavailable = Object.fromEntries(result.view.sections.flatMap(section => section.nodes)
      .filter(node => node.kind === 'action').map(node => [node.id, '开始练习后可记录作答。']));
    return (
      <div className="iqdb-interaction" aria-label="交互题面">
        <ArtifactView view={result.view} mount={{ mountId: 'iqdb-structure', stateRev: 0 }} unavailable={unavailable} onAction={() => {}} />
      </div>
    );
  }
  return <p className="iqdb-block-note" role="status">互动题面暂时无法读取。</p>;
}

export function StructuredBlocks({ blocks, className }: { readonly blocks: readonly StructuredBlockWire[]; readonly className?: string }) {
  if (!blocks.length) return null;
  return (
    <div className={className ?? 'iqdb-blocks'}>
      {blocks.map(block => {
        switch (block.kind) {
          case 'text': return <div key={block.id} className="iqdb-text"><MathText text={foldTexEscapes(block.text)} /></div>;
          case 'formula': return <div key={block.id} className="iqdb-formula"><MathText text={`$${foldTexEscapes(block.latex)}$`} /></div>;
          case 'table': return <TableBlock key={block.id} rows={block.rows} />;
          case 'image': {
            const source = block.workbook ?? block.question;
            const selection = block.workbook ? `itemId=${encodeURIComponent(block.workbook.itemId)}` : `blockId=${encodeURIComponent(block.id)}`;
            return (
              <figure key={block.id} className="iqdb-image">
                {source && <img alt={block.alt} src={`/api/iqdb/questions/${encodeURIComponent(source.id)}/image?rev=${source.rev}&${selection}`} />}
                {block.alt && <figcaption>{block.alt}</figcaption>}
              </figure>
            );
          }
          case 'interaction': return <InteractionBlock key={block.id} view={block.view} />;
          case 'list': return (
            <ol key={block.id} className={`iqdb-list iqdb-list--${block.order}`}>
              {block.items.map((item, index) => <li key={item.id ?? index}><StructuredBlocks blocks={[item]} className="iqdb-list-item" /></li>)}
            </ol>
          );
          case 'reference': return <p key={block.id} className="iqdb-reference">引用：{block.role === 'citation' ? '出处' : block.role === 'work' ? '作品' : '关联题目'}</p>;
          default: return null;
        }
      })}
    </div>
  );
}

const richText = /[$\\`*_~[\]<>#|\n]|^\s*(?:[-+•]|\d+\.)\s|https?:\/\//;

function PassageBody({ text, span }: { readonly text: string; readonly span: readonly [number, number] | null }) {
  if (!span) return <span className="iqdb-passage-text"><MathText text={foldTexEscapes(text)} /></span>;
  const [start, end] = span;
  const parts = [text.slice(0, start), text.slice(start, end), text.slice(end)].map(foldTexEscapes);
  if (richText.test(text)) return (
    <div className="iqdb-passage-text">
      <HighlightedMathText text={foldTexEscapes(text)} start={foldTexEscapes(text.slice(0, start)).length}
        end={foldTexEscapes(text.slice(0, end)).length} />
    </div>
  );
  return (
    <span className="iqdb-passage-text">
      {parts[0]}
      <mark className="iqdb-passage-mark">{parts[1]}</mark>
      {parts[2]}
    </span>
  );
}

export type PassageHighlight = { readonly anchor: string; readonly span: readonly [number, number] | null };

export function ReadingPassage({ material, dense, bare, highlight, onOpenQuestion, currentItemId }: {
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
        {material.paragraphs.map(paragraph => {
          const active = highlight?.anchor === paragraph.anchor;
          const span = active ? highlight.span : null;
          const valid = span && span[0] >= 0 && span[1] > span[0] && span[1] <= paragraph.text.length;
          const links = linksByAnchor.get(paragraph.anchor) ?? [];
          return (
            <li
              key={paragraph.anchor}
              id={bare ? undefined : paragraph.anchor}
              data-anchor={paragraph.anchor}
              className={active ? 'iqdb-passage-paragraph is-flash' : 'iqdb-passage-paragraph'}
              data-highlight={active && valid ? 'span' : active ? 'paragraph' : undefined}
              data-linked={links.length ? links.map(link => link.itemId).join(' ') : undefined}
            >
              <span className="iqdb-passage-number" aria-hidden="true">{String(paragraph.number).padStart(2, '0')}</span>
              <div className="iqdb-passage-cell">
                <PassageBody text={paragraph.text} span={valid ? span : null} />
                {links.length > 0 && (
                  <nav className="iqdb-passage-links" aria-label="引用本段的题目">
                    {links.map(link => (
                      <button
                        key={`${link.itemId}:${link.criterionRef}`}
                        type="button"
                        className="iqdb-passage-link"
                        data-open-question={link.itemId}
                        aria-current={link.itemId === currentItemId ? 'true' : undefined}
                        disabled={!onOpenQuestion || link.itemId === currentItemId}
                        onClick={() => onOpenQuestion?.(link.itemId)}
                      >
                        <Icon name="arrow" />
                        {link.label}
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

export function QuestionStructureView({ structure, showParts = true }: { readonly structure: QuestionStructureWire; readonly showParts?: boolean }) {
  return (
    <div className="iqdb-structure">
      {structure.prompt && <div className="iqdb-prompt"><MathText text={foldTexEscapes(structure.prompt)} /></div>}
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
              <div className="iqdb-part-prompt"><MathText text={foldTexEscapes(part.prompt)} /></div>
              <StructuredBlocks blocks={part.blocks} className="iqdb-part-blocks" />
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

export function CompoundQuestionCard({
  structure,
  summary,
  children,
}: {
  readonly structure: QuestionStructureWire;
  readonly summary?: string | undefined;
  readonly children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const material = structure.material;
  return (
    <div className="iqdb-compound" data-compound-open={open || undefined}>
      <Disclosure
        variant="card"
        lazy
        open={open}
        onOpenChange={setOpen}
        className="iqdb-compound-disclosure"
        summary={
          <span className="iqdb-compound-summary">
            <span className="iqdb-compound-title">{material?.title ?? '复合大题'}</span>
            <Chip tone="info">{structure.parts.length} 小问</Chip>
          </span>
        }
      >
        <div className="iqdb-compound-body">
          <QuestionStructureView structure={structure} />
          {children}
        </div>
      </Disclosure>
    </div>
  );
}

export function isQuestionStructure(value: unknown): value is QuestionStructureWire {
  if (!isRecord(value)) return false;
  const row = value as Record<string, unknown>;
  return Array.isArray(row.parts) && Array.isArray(row.blocks) && typeof row.prompt === 'string';
}

export function structuredBlocksFromUnknown(value: unknown): readonly StructuredBlockWire[] {
  return Array.isArray(value) ? value.filter(isRecord).map(block => block as unknown as StructuredBlockWire) : [];
}
