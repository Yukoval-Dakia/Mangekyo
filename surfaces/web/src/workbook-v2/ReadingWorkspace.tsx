import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ReadingPassage, structuredBlocksFromUnknown, type PassageLink, type SharedMaterialWire, type StructuredBlockWire } from '../iqdb';
import { locateAnchor as locateAnchorIn, numberPassages, type MaterialTarget } from './reading-passage.ts';
import { Button, Chip, SideSheet } from '../ui';
import type { FocusedQuestion, WorkbookFormalCriterion } from './types.ts';

export type ReadingGroup = {
  readonly key: string;
  readonly anchorIds: ReadonlyMap<MaterialTarget, string>;
  readonly material: SharedMaterialWire;
  readonly members: readonly { readonly question: FocusedQuestion; readonly order: number }[];
};

export type { MaterialTarget };

/** What the workspace should scroll to and light up: the grading target plus its nonce and, for repeated text, its ordinal. */
export type MaterialFocus = MaterialTarget & {
  readonly nonce: number;
  readonly sameExcerptIndex?: number | undefined;
  readonly sameExcerptCount?: number | undefined;
};

export type PassageHighlight = { readonly anchor: string; readonly span: readonly [number, number] | null };

function materialSource(question: FocusedQuestion): { id: string; rev: number; type: string } | null {
  for (const entry of question.sharedMaterials ?? []) {
    if (!entry || typeof entry !== 'object') continue;
    const source = (entry as { source?: { id?: unknown; rev?: unknown; type?: unknown } }).source;
    if (source && typeof source.id === 'string' && typeof source.rev === 'number' && typeof source.type === 'string') {
      return { id: source.id, rev: source.rev, type: source.type };
    }
  }
  return null;
}

const leadingLabel = /^\s*[（(]\d{1,2}[)）]\s*/;

function excerpt(prompt: string, max = 72): string {
  const compact = prompt.replace(leadingLabel, '').replace(/\s+/g, ' ').trim();
  return compact.length > max ? `${compact.slice(0, max)}…` : compact;
}

function questionLabel(question: FocusedQuestion | undefined, order: number): string {
  const text = excerpt(question?.prompt ?? '', 28);
  return text ? `(${order + 1}) ${text}` : `第 ${order + 1} 题`;
}

/**
 * Reverse links: one per formal criterion anchor, pointing from the cited paragraph to the subquestion whose
 * criterion cited it. Ordinals are counted across every criterion of the attempt, so the same sentence cited by
 * two subquestions links each citation to its own paragraph instead of both to the first hit.
 */
export function passageLinksOf(
  paragraphs: readonly SharedMaterialWire['paragraphs'][number][],
  members: readonly ReadingGroup['members'][number][],
  criteria: readonly WorkbookFormalCriterion[] | undefined,
  anchorIds = new Map<MaterialTarget, string>(),
): PassageLink[] {
  if (!criteria?.length) return [];
  const memberOf = new Map(members.map(member => [member.question.id, member]));
  const anchors = criteria.filter(criterion => memberOf.has(criterion.itemId)).flatMap(criterion => (criterion.materialAnchors ?? []).map(anchor => ({ criterion, anchor })));
  const byExcerpt = new Map<string, number>();
  for (const { anchor } of anchors) byExcerpt.set(anchor.excerpt, (byExcerpt.get(anchor.excerpt) ?? 0) + 1);
  const seen = new Map<string, number>();
  const links: PassageLink[] = [];
  for (const { criterion, anchor } of anchors) {
    const member = memberOf.get(criterion.itemId);
    if (!member) continue;
    const ordinal = seen.get(anchor.excerpt) ?? 0;
    seen.set(anchor.excerpt, ordinal + 1);
    const found = locateAnchorIn(paragraphs, anchor, { sameExcerptIndex: ordinal, sameExcerptCount: byExcerpt.get(anchor.excerpt) ?? 1 });
    if (!found) continue;
    anchorIds.set(anchor, found.paragraph.anchor);
    links.push({ itemId: criterion.itemId, anchor: found.paragraph.anchor, label: questionLabel(member.question, member.order), criterionRef: anchor.criterionRef });
  }
  return links;
}

export function readingGroupOf(
  questions: readonly FocusedQuestion[],
  currentId: string | undefined,
  criteria?: readonly WorkbookFormalCriterion[] | undefined,
): ReadingGroup | null {
  if (!currentId) return null;
  const index = questions.findIndex((question) => question.id === currentId);
  if (index < 0) return null;
  const source = materialSource(questions[index]!);
  if (!source) return null;
  const members: ReadingGroup['members'][number][] = [];
  const pieces: string[] = [];
  const blocks: StructuredBlockWire[] = [];
  const seenPieces = new Set<string>();
  const seenBlocks = new Set<string>();
  let title: string | null = null;
  for (const [order, question] of questions.entries()) {
    const questionSource = materialSource(question);
    if (!questionSource || questionSource.id !== source.id || questionSource.rev !== source.rev) continue;
    members.push({ question, order });
    for (const entry of question.sharedMaterials ?? []) {
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as { blockId?: unknown; title?: unknown; pieces?: unknown; blocks?: unknown };
      if (!title && typeof record.title === 'string' && record.title.trim()) title = record.title.trim();
      for (const block of structuredBlocksFromUnknown(record.blocks)) {
        const key = `${block.kind}:${block.id ?? ''}:${'text' in block ? block.text : 'latex' in block ? block.latex : ''}`;
        if (seenBlocks.has(key)) continue;
        seenBlocks.add(key);
        blocks.push(block);
      }
      if (!Array.isArray(record.pieces)) continue;
      for (const piece of record.pieces) {
        const row = (piece ?? null) as { blockId?: unknown; text?: unknown } | null;
        const text = row?.text;
        if (typeof text !== 'string' || !text.trim()) continue;
        const key = `${String(row?.blockId ?? record.blockId ?? '')}:${text}`;
        if (seenPieces.has(key)) continue;
        seenPieces.add(key);
        pieces.push(text);
      }
    }
  }
  const paragraphs = numberPassages(pieces, `${source.id}:${source.rev}:`);
  if (!paragraphs.length && !blocks.length) return null;
  const anchorIds = new Map<MaterialTarget, string>();
  return {
    anchorIds,
    key: `${source.id}:${source.rev}`,
    material: { kind: 'sharedMaterial', id: source.id, title, paragraphs, source, blocks, links: passageLinksOf(paragraphs, members, criteria, anchorIds) },
    members,
  };
}

export { locateAnchorIn as locateAnchor };

export function ReadingWorkspace({
  group,
  currentId,
  submitted,
  verdictOf,
  answered,
  onJump,
  onOpenQuestion,
  focus,
  children,
}: {
  readonly group: ReadingGroup;
  readonly focus: MaterialFocus | null;
  readonly currentId: string;
  readonly submitted: boolean;
  readonly verdictOf: (questionId: string) => 'correct' | 'partial' | 'incorrect' | 'pending' | undefined;
  readonly answered: ReadonlySet<string>;
  readonly onJump: (questionId: string) => void;
  readonly onOpenQuestion?: ((questionId: string) => void) | undefined;
  readonly children: ReactNode;
}) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [highlight, setHighlight] = useState<PassageHighlight | null>(null);
  const passageRef = useRef<HTMLDivElement | null>(null);
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const pendingJump = useRef<string | null>(null);
  const others = useMemo(() => group.members.filter((member) => member.question.id !== currentId), [group.members, currentId]);
  const hasLinks = (group.material.links?.length ?? 0) > 0;
  useEffect(() => {
    if (!focus) { setHighlight(null); return; }
    const found = locateAnchorIn(group.material.paragraphs, focus, {
      ...(focus.sameExcerptIndex !== undefined ? { sameExcerptIndex: focus.sameExcerptIndex } : {}),
      ...(focus.sameExcerptCount !== undefined ? { sameExcerptCount: focus.sameExcerptCount } : {}),
    });
    if (!found) { setHighlight(null); return; }
    const narrow = window.matchMedia('(max-width: 839px)').matches;
    if (narrow) setDrawerOpen(true);
    const next = { anchor: found.paragraph.anchor, span: found.span };
    setHighlight(next);
    const timer = window.setTimeout(() => setHighlight(null), 3600);
    const scroll = () => (narrow ? drawerRef.current : passageRef.current)?.querySelector<HTMLElement>(`[data-anchor="${next.anchor}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    if (narrow) window.setTimeout(scroll, 160);
    else scroll();
    return () => window.clearTimeout(timer);
  }, [focus, group.material.paragraphs]);
  // The jump is deferred until the sheet has closed so the question card is scrolled into a viewport without the drawer.
  useEffect(() => {
    if (!drawerOpen && pendingJump.current) {
      const itemId = pendingJump.current;
      pendingJump.current = null;
      window.setTimeout(() => onJump(itemId), 0);
    }
  }, [drawerOpen, onJump]);
  const openQuestion = (itemId: string) => {
    if (drawerOpen) { pendingJump.current = itemId; setDrawerOpen(false); return; }
    onJump(itemId);
  };
  const renderPassage = (dense = false, bare = false) => (
    <ReadingPassage
      material={group.material}
      {...(dense ? { dense } : {})}
      {...(bare ? { bare } : {})}
      highlight={highlight}
      onOpenQuestion={hasLinks ? openQuestion : undefined}
      currentItemId={currentId}
    />
  );

  return (
    <div className="wbv2-reading" data-reading-group={group.key}>
      <div className="wbv2-reading-passage" aria-label="共用阅读材料" tabIndex={-1} ref={passageRef}>
        {renderPassage()}
      </div>
      <div className="wbv2-reading-work">
        <div className="wbv2-reading-head">
          <Chip tone="info">阅读大题 · 共 {group.members.length} 小问</Chip>
          <Button variant="tonal" size="sm" className="wbv2-reading-open" onClick={() => setDrawerOpen(true)} aria-haspopup="dialog">
            查看原文
          </Button>
        </div>
        {children}
        {others.length > 0 && (
          <nav className="wbv2-reading-nav" aria-label="同篇其他小问">
            <span className="wbv2-reading-nav-title">同篇小问</span>
            <ul>
              {others.map(({ question, order }) => {
                const verdict = verdictOf(question.id);
                return (
                  <li key={question.id}>
                    <button
                      type="button"
                      className={[
                        'wbv2-reading-jump',
                        answered.has(question.id) ? 'is-answered' : '',
                        verdict === 'correct' ? 'is-correct' : verdict === 'incorrect' ? 'is-incorrect' : verdict === 'partial' ? 'is-partial' : '',
                      ].filter(Boolean).join(' ')}
                      onClick={() => onJump(question.id)}
                    >
                      <span className="wbv2-reading-jump-label">({order + 1})</span>
                      <span className="wbv2-reading-jump-text">{excerpt(question.prompt)}</span>
                      <Chip>{verdict ? { correct: '正确', partial: '部分正确', incorrect: '有误', pending: '待评阅' }[verdict]
                        : answered.has(question.id) ? '已答' : '未答'}</Chip>
                    </button>
                  </li>
                );
              })}
            </ul>
          </nav>
        )}
      </div>
      <SideSheet
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        title={group.material.title ?? '共用阅读材料'}
        subtitle={group.material.source ? `出处 · 第 ${group.material.source.rev} 版` : undefined}
        mobileMode="bottom-sheet"
        className="wbv2-reading-drawer"
      >
        <div ref={drawerRef} className="wbv2-reading-drawer-body">
          {renderPassage(true, true)}
        </div>
      </SideSheet>
    </div>
  );
}
