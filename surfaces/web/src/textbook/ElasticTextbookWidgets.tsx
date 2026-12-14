import { createContext, useContext, useState, type ReactNode } from 'react';
import type { ElasticBlockProjection, ElasticDepthState } from '@mangekyo/contracts/wire';
import type { ReadingMicroPatch } from '../api';
import MathText from '../math-text';
import { textbookRecordPath } from '../math-blocks';
import { openDeskLens } from '../shell/desk-lens-events';
import './textbook-elastic.css';

export type PersonalSediment = {
  readonly kind: 'mistake' | 'correction' | 'ink_ask' | 'voice_ask' | 'own_words';
  readonly sourceLabel: string; readonly date: string; readonly text: string;
  readonly anchor?: { readonly id: string; readonly rev: number; readonly sessionId?: string };
};
export type ElasticBlockView = ElasticBlockProjection & {
  readonly personalSediments?: readonly PersonalSediment[];
  readonly dogEared?: boolean;
};
export type TextbookZoomLevel = 0 | 1 | 2 | 3;
export const TEXTBOOK_ZOOM_LEVELS = [
  { level: 3 as const, code: 'scan', label: '考前速览', title: '一屏看懂核心结论与个人易错点' },
  { level: 2 as const, code: 'outline', label: '脉络骨架', title: '只保留标题、核心公式与交互图解' },
  { level: 1 as const, code: 'guided', label: '顺手精读', title: '按你的掌握情况自动展开重点' },
  { level: 0 as const, code: 'full', label: '全部展开', title: '展开全部推导、出处与深度演算' },
] as const;

export type ReadingModeCode = (typeof TEXTBOOK_ZOOM_LEVELS)[number]['code'];
export const readingModeCode = (level: TextbookZoomLevel): ReadingModeCode =>
  (TEXTBOOK_ZOOM_LEVELS.find(item => item.level === level) ?? TEXTBOOK_ZOOM_LEVELS[2]).code;

export type BlockZoomMode =
  | 'minefield_only' | 'skeleton_collapsed' | 'skeleton_anchor' | 'elastic_collapsed' | 'elastic_expanded' | 'deep_expanded';
export interface BlockZoomPresentation {
  readonly zoomLevel: TextbookZoomLevel; readonly mode: BlockZoomMode; readonly showBody: boolean;
  readonly showCollapsedInvariant: boolean; readonly showAnchorsAndPins: boolean;
  readonly showProvenanceAndDiffs: boolean; readonly enableInlineDeepPractice: boolean;
}
export interface TextbookZoomContextValue {
  readonly conceptTitles?: ReadonlyMap<string, string>;
  readonly zoomLevel: TextbookZoomLevel; readonly pageId?: string | undefined; readonly pageTitle?: string | undefined;
  readonly prereqMicroPatches?: readonly ReadingMicroPatch[] | undefined;
  readonly blockMeta?: ReadonlyMap<string, { readonly kind: string; readonly summary: string }> | undefined;
}

const SKELETON_ANCHORS = new Set(['heading', 'formula', 'table', 'interaction', 'mkx']);
const makePres = (zoomLevel: TextbookZoomLevel, mode: BlockZoomMode, showBody: boolean, deep = false): BlockZoomPresentation => ({
  zoomLevel, mode, showBody, showCollapsedInvariant: !showBody, showAnchorsAndPins: true,
  showProvenanceAndDiffs: deep, enableInlineDeepPractice: deep,
});

export function resolveBlockZoomPresentation(
  level: TextbookZoomLevel, elasticDepth: ElasticDepthState, blockKind: string,
): BlockZoomPresentation {
  if (level === 3) return makePres(3, 'minefield_only', false);
  if (level === 2) {
    const ok = SKELETON_ANCHORS.has(blockKind);
    return makePres(2, ok ? 'skeleton_anchor' : 'skeleton_collapsed', ok);
  }
  if (level === 0) return makePres(0, 'deep_expanded', true, true);
  const collapsed = elasticDepth === 'collapsed';
  return makePres(1, collapsed ? 'elastic_collapsed' : 'elastic_expanded', !collapsed);
}

export const TextbookZoomContext = createContext<TextbookZoomContextValue | null>(null);
export function TextbookZoomProvider({ value, children }: { readonly value: TextbookZoomContextValue; readonly children: ReactNode }) {
  return <TextbookZoomContext.Provider value={value}>{children}</TextbookZoomContext.Provider>;
}

export function TextbookZoomRail({ zoomLevel, onZoomChange, compact = false }: {
  readonly zoomLevel: TextbookZoomLevel; readonly onZoomChange: (level: TextbookZoomLevel) => void;
  readonly compact?: boolean | undefined;
}) {
  return (
    <div className={`tb-mode-pill${compact ? ' is-compact' : ''}`} role="group" aria-label="阅读模式">
      {TEXTBOOK_ZOOM_LEVELS.map(item => (
        <button key={item.level} type="button" className="tb-mode-btn" aria-pressed={zoomLevel === item.level}
          aria-label={item.label} title={item.title} onClick={() => onZoomChange(item.level)}>
          <span className="tb-long-label">{item.label.slice(0, 2)}</span>{item.label.slice(2)}
        </button>
      ))}
    </div>
  );
}

export function MarginNotes({ blocks, children }: {
  readonly blocks: readonly ElasticBlockView[];
  readonly children?: ReactNode;
}) {
  const notes = blocks.filter(({ inlineMeta: m }) => m.thoughtPin || m.physicalPageRef || m.faultInhibitionAnchor);
  if (!notes.length && !children) return null;
  return (
    <aside className="tb-margin-notes" aria-label="页边批注">
      {notes.map(({ blockId, inlineMeta: m }) => (
        <div key={blockId} className="tb-elastic-meta">
          {m.physicalPageRef && <span className="m3-chip">{m.physicalPageRef.formatted}</span>}
          {m.thoughtPin && <span className="tb-elastic-pin">📌 {m.thoughtPin}</span>}
          <FaultInhibitionAnchorStrip anchor={m.faultInhibitionAnchor} />
        </div>
      ))}
      {children}
    </aside>
  );
}

export function FaultInhibitionAnchorStrip({ anchor }: {
  readonly anchor: ElasticBlockView['inlineMeta']['faultInhibitionAnchor'];
}) {
  if (!anchor) return null;
  return (
    <div className="tb-elastic-anchor" aria-label="易错提醒">
      <span>触发：{anchor.trigger}</span><span>陷阱：{anchor.trap}</span><span>核对：{anchor.check}</span>
    </div>
  );
}

/** Additive personal-trace strip: dates and sources sit beside the original sticky text, never over it. */
export function PersonalSedimentStrip({ items }: { readonly items: readonly PersonalSediment[] }) {
  if (!items.length) return null;
  return (
    <ul className="tb-sediments" aria-label="个人真迹">
      {items.map((s, index) => s.kind === 'own_words' ? (
        <li key={index} data-sediment-kind={s.kind}>
          <span className="tb-sediment-label">{s.sourceLabel}</span>
          <span className="tb-sediment-text">你上次给自己留的话：“{s.text}”</span>
        </li>
      ) : (
        <li key={index} data-sediment-kind={s.kind}>
          <span className="tb-sediment-label">{[s.date, s.sourceLabel].filter(Boolean).join(' · ')}</span>
          <span className="tb-sediment-text">{s.text}</span>
          {s.anchor && <a className="text-button" href={s.anchor.sessionId
            ? `/companion?session=${encodeURIComponent(s.anchor.sessionId)}`
            : `/materials/records/${encodeURIComponent(s.anchor.id)}`}>查看原记录</a>}
        </li>
      ))}
    </ul>
  );
}

function ReadingPatchNote({ patch }: { readonly patch: ReadingMicroPatch }) {
  const [open, setOpen] = useState(false);
  return (
    <aside className="reading-patch">
      <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        30 秒垫一下前置 · 《{patch.label}》
      </button>
      {open && (
        <div className="reading-patch-body">
          <MathText text={patch.definition} />
          {patch.boundary && <MathText text={patch.boundary} />}
          {patch.href && <a href={patch.href}>完整看旧页</a>}
        </div>
      )}
    </aside>
  );
}

export function ReadingPatchMargin({ blockId, patches, children }: {
  readonly blockId: string; readonly patches?: readonly ReadingMicroPatch[] | undefined; readonly children: ReactNode;
}) {
  const notes = patches?.filter(p => p.blockId === blockId);
  return (
    <div className="reading-patch-layout">
      <div className="reading-patch-content">{children}</div>
      {!!notes?.length && (
        <div className="reading-patch-margin">
          {notes.map(patch => <ReadingPatchNote key={patch.prereqId} patch={patch} />)}
        </div>
      )}
    </div>
  );
}

export function ElasticBlockChrome({ block, sourceLink, expandAll = false, bundleOpen, dogEars, open, onOpenChange, children }: {
  readonly sourceLink?: ReactNode;
  readonly bundleOpen?: boolean;
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly dogEars?: { pending: boolean; toggle: (blockId: string) => void } | undefined;
  readonly block?: ElasticBlockView | undefined; readonly expandAll?: boolean; readonly children: ReactNode;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const opened = open ?? localOpen;
  const setOpened = onOpenChange ?? setLocalOpen;
  const ctx = useContext(TextbookZoomContext);
  if (!block) return <>{children}{sourceLink}</>;
  const effectiveZoom: TextbookZoomLevel = ctx ? ctx.zoomLevel : expandAll ? 0 : 1;
  const modeCode = readingModeCode(effectiveZoom);
  const meta = ctx?.blockMeta?.get(block.blockId);
  const pres = resolveBlockZoomPresentation(effectiveZoom, block.depth, meta?.kind ?? 'text');
  const { inlineMeta: m } = block;
  const sediments = block.personalSediments ?? [];
  const inBundle = effectiveZoom === 1 && bundleOpen;
  if (!pres.showBody && !expandAll && !opened && !inBundle) {
    return (
      <ReadingPatchMargin blockId={block.blockId} patches={ctx?.prereqMicroPatches}>
        <div className="m3-card tb-elastic-collapsed" data-elastic-state={pres.mode}
          data-reading-mode={modeCode} data-block-id={block.blockId}>
          <div className="tb-collapsed-summary">
            <PersonalSedimentStrip items={sediments} />
            <span className="tb-elastic-invariant">
              {(block.collapsedInvariantLine ?? meta?.summary ?? '已掌握的核心要点').replace(textbookRecordPath, '关联材料')}
            </span>
            <button type="button" className="m3-btn m3-btn--outlined m3-btn--sm" onClick={() => setOpened(true)}>展开细看</button>
          </div>
          <MarginNotes blocks={[block]} />
        </div>
      </ReadingPatchMargin>
    );
  }
  return (
    <div className="tb-elastic-block" data-elastic-state={inBundle ? 'expanded' : block.depth}
      data-reading-mode={modeCode} data-layer={block.layer}>
      <div className="tb-elastic-main">
        <PersonalSedimentStrip items={sediments} />
        {block.depth === 'rethickening' && <span className="m3-chip" data-tone="sage">近期易忘 · 已展开细节</span>}
        <ReadingPatchMargin blockId={block.blockId} patches={ctx?.prereqMicroPatches}>{children}</ReadingPatchMargin>
        {dogEars && (block.dogEared || (effectiveZoom === 1 && block.depth === 'collapsed')) && (
          <button type="button" className="m3-btn m3-btn--text m3-btn--sm tb-dogear"
            disabled={dogEars.pending} aria-pressed={Boolean(block.dogEared)} onClick={() => dogEars.toggle(block.blockId)}>
            {block.dogEared ? '已折角 · 抚平' : '折角留展'}
          </button>
        )}
        {!pres.showBody && opened && !expandAll && !inBundle && (
          <button type="button" className="m3-btn m3-btn--outlined m3-btn--sm tb-elastic-fold"
            onClick={() => setOpened(false)}>收起细节</button>
        )}
      </div>
      <MarginNotes blocks={[block]}>
        {sourceLink || pres.showProvenanceAndDiffs ? (
          <div className="tb-deep-provenance" aria-label="查看来源">
            {sourceLink}
            {pres.showProvenanceAndDiffs && <>
              {block.derivationBadgeLabel && <span className="m3-chip">{block.derivationBadgeLabel}</span>}
              {block.crossingAt && <span className="m3-chip">建议复看 {block.crossingAt.slice(0, 10)}</span>}
              {ctx?.pageId && (
                <a className="text-button"
                  href={`/materials/records/${encodeURIComponent(ctx.pageId)}?block=${encodeURIComponent(block.blockId)}`}>查看来源</a>
              )}
              <button type="button" className="m3-btn m3-btn--text m3-btn--sm" onClick={() => openDeskLens('backtrace', {
                title: ctx?.pageTitle ?? '教材来源对照', conceptId: ctx?.pageId, conceptTitle: ctx?.pageTitle,
                summary: '教材来源对照', anchorText: m.thoughtPin ?? block.collapsedInvariantLine ?? meta?.summary,
              })}>侧栏对读</button>
            </>}
          </div>
        ) : null}
      </MarginNotes>
    </div>
  );
}
