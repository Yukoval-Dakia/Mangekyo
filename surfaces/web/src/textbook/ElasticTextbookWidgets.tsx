import { createContext, useContext, useState, type ReactNode } from 'react';
import type { ElasticBlockProjection as ElasticBlockView, ElasticDepthState } from '@mangekyo/contracts/wire';
import { openDeskLens } from '../shell/desk-lens-events';
import './textbook-elastic.css';

export type { ElasticBlockView };
export type TextbookZoomLevel = 0 | 1 | 2 | 3;

export const TEXTBOOK_ZOOM_LEVELS = [
  { level: 3 as const, code: 'Z3', label: 'Z3 雷区', title: '5秒极速鸟瞰 / 雷区' },
  { level: 2 as const, code: 'Z2', label: 'Z2 骨架', title: '骨架与锚点' },
  { level: 1 as const, code: 'Z1', label: 'Z1 弹性', title: '弹性默认阅读' },
  { level: 0 as const, code: 'Z0', label: 'Z0 深究', title: '全展开深究' },
] as const;

export type BlockZoomMode =
  | 'minefield_only' | 'skeleton_collapsed' | 'skeleton_anchor' | 'elastic_collapsed' | 'elastic_expanded' | 'deep_expanded';

export interface BlockZoomPresentation {
  readonly zoomLevel: TextbookZoomLevel;
  readonly mode: BlockZoomMode;
  readonly showBody: boolean;
  readonly showCollapsedInvariant: boolean;
  readonly showAnchorsAndPins: boolean;
  readonly showProvenanceAndDiffs: boolean;
  readonly enableInlineDeepPractice: boolean;
}

const SKELETON_ANCHOR_KINDS = new Set(['heading', 'formula', 'table', 'interaction']);

export function resolveBlockZoomPresentation(
  level: TextbookZoomLevel, elasticDepth: ElasticDepthState, blockKind: string,
): BlockZoomPresentation {
  if (level === 3) {
    return {
      zoomLevel: 3, mode: 'minefield_only', showBody: false, showCollapsedInvariant: true,
      showAnchorsAndPins: true, showProvenanceAndDiffs: false, enableInlineDeepPractice: false,
    };
  }
  if (level === 2) {
    const isAnchor = SKELETON_ANCHOR_KINDS.has(blockKind);
    return {
      zoomLevel: 2, mode: isAnchor ? 'skeleton_anchor' : 'skeleton_collapsed', showBody: isAnchor,
      showCollapsedInvariant: !isAnchor, showAnchorsAndPins: true, showProvenanceAndDiffs: false, enableInlineDeepPractice: false,
    };
  }
  if (level === 0) {
    return {
      zoomLevel: 0, mode: 'deep_expanded', showBody: true, showCollapsedInvariant: false,
      showAnchorsAndPins: true, showProvenanceAndDiffs: true, enableInlineDeepPractice: true,
    };
  }
  const collapsed = elasticDepth === 'collapsed';
  return {
    zoomLevel: 1, mode: collapsed ? 'elastic_collapsed' : 'elastic_expanded', showBody: !collapsed,
    showCollapsedInvariant: collapsed, showAnchorsAndPins: true, showProvenanceAndDiffs: false, enableInlineDeepPractice: false,
  };
}

export interface TextbookZoomContextValue {
  readonly zoomLevel: TextbookZoomLevel;
  readonly pageId?: string | undefined;
  readonly pageTitle?: string | undefined;
  readonly blockMeta?: ReadonlyMap<string, { readonly kind: string; readonly summary: string }> | undefined;
}

const TextbookZoomContext = createContext<TextbookZoomContextValue | null>(null);

export function TextbookZoomProvider({ value, children }: { readonly value: TextbookZoomContextValue; readonly children: ReactNode }) {
  return <TextbookZoomContext.Provider value={value}>{children}</TextbookZoomContext.Provider>;
}

export function TextbookZoomRail({
  zoomLevel, onZoomChange, compact = false,
}: {
  readonly zoomLevel: TextbookZoomLevel;
  readonly onZoomChange: (level: TextbookZoomLevel) => void;
  readonly compact?: boolean | undefined;
}) {
  const active = TEXTBOOK_ZOOM_LEVELS.find(item => item.level === zoomLevel) ?? TEXTBOOK_ZOOM_LEVELS[2];
  return (
    <div className={`tb-zoom-rail${compact ? ' is-compact' : ''}`} role="group" aria-label="活教材连续变焦 Z3 到 Z0">
      <div className="tb-zoom-head">
        <span className="tb-zoom-caption">{active.code} · {active.title}</span>
        {!compact && <span className="tb-zoom-kbd">Alt+3/2/1/0</span>}
      </div>
      <input
        type="range" className="tb-zoom-slider" min={0} max={3} step={1} value={3 - zoomLevel}
        aria-label="连续变焦滑块 Z3 雷区到 Z0 深究" aria-valuetext={`${active.label}：${active.title}`}
        onChange={e => onZoomChange((3 - Number(e.target.value)) as TextbookZoomLevel)}
      />
      <div className="tb-zoom-detents">
        {TEXTBOOK_ZOOM_LEVELS.map(item => (
          <button
            key={item.level} type="button" className="m3-chip m3-chip--interactive tb-zoom-chip"
            aria-pressed={zoomLevel === item.level} title={`${item.title} (Alt+${item.level})`}
            onClick={() => onZoomChange(item.level)}
          >
            {compact ? item.code : item.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function ElasticBlockChrome({ block, expandAll = false, children }: {
  readonly block?: ElasticBlockView | undefined; readonly expandAll?: boolean; readonly children: ReactNode;
}) {
  const [opened, setOpened] = useState(false);
  const ctx = useContext(TextbookZoomContext);
  if (!block) return <>{children}</>;

  const effectiveZoom: TextbookZoomLevel = ctx ? ctx.zoomLevel : expandAll ? 0 : 1;
  const meta = ctx?.blockMeta?.get(block.blockId);
  const presentation = resolveBlockZoomPresentation(effectiveZoom, block.depth, meta?.kind ?? 'text');
  const { inlineMeta: m } = block;

  if (!presentation.showBody && !expandAll && !opened) {
    return (
      <div
        className="m3-card tb-elastic-collapsed"
        data-elastic-state={presentation.mode} data-zoom-level={`Z${effectiveZoom}`} data-block-id={block.blockId}
      >
        <span className="tb-elastic-invariant">{block.collapsedInvariantLine ?? meta?.summary ?? '已稳不变量锚点'}</span>
        {block.derivationBadgeLabel && <span className="m3-chip">{block.derivationBadgeLabel}</span>}
        {m.physicalPageRef && <span className="m3-chip">{m.physicalPageRef.formatted}</span>}
        {m.thoughtPin && <span className="tb-elastic-pin">📌 {m.thoughtPin}</span>}
        <button type="button" className="m3-btn m3-btn--outlined m3-btn--sm" onClick={() => setOpened(true)}>展开细看</button>
        {m.faultInhibitionAnchor && (
          <div className="tb-elastic-anchor" aria-label="易错抑制锚">
            <span>触发：{m.faultInhibitionAnchor.trigger}</span>
            <span>陷阱：{m.faultInhibitionAnchor.trap}</span>
            <span>核对：{m.faultInhibitionAnchor.check}</span>
          </div>
        )}
      </div>
    );
  }

  const hasMeta = block.depth === 'rethickening' || m.thoughtPin || m.physicalPageRef || block.derivationBadgeLabel;
  return (
    <div className="tb-elastic-block" data-elastic-state={block.depth} data-zoom-mode={presentation.mode} data-layer={block.layer}>
      {hasMeta && (
        <div className="tb-elastic-meta">
          {block.depth === 'rethickening' && <span className="m3-chip" data-tone="sage">临近遗忘阈值 · 已返厚</span>}
          {block.derivationBadgeLabel && <span className="m3-chip">{block.derivationBadgeLabel}</span>}
          {m.physicalPageRef && <span className="m3-chip">{m.physicalPageRef.formatted}</span>}
          {m.thoughtPin && <span className="tb-elastic-pin">📌 {m.thoughtPin}</span>}
        </div>
      )}
      {m.faultInhibitionAnchor && (
        <div className="tb-elastic-anchor" aria-label="易错抑制锚">
          <span>触发：{m.faultInhibitionAnchor.trigger}</span>
          <span>陷阱：{m.faultInhibitionAnchor.trap}</span>
          <span>核对：{m.faultInhibitionAnchor.check}</span>
        </div>
      )}
      {children}
      {presentation.showProvenanceAndDiffs && (
        <div className="tb-deep-provenance" aria-label="深究溯源与反链">
          {block.crossingAt && <span className="m3-chip">遗忘拐点 {block.crossingAt.slice(0, 10)}</span>}
          {ctx?.pageId && (
            <a
              className="text-button"
              href={`/materials/records/${encodeURIComponent(ctx.pageId)}?block=${encodeURIComponent(block.blockId)}`}
            >
              查看出处与反链
            </a>
          )}
          <button
            type="button" className="m3-btn m3-btn--outlined m3-btn--sm"
            onClick={() => openDeskLens('backtrace', {
              title: ctx?.pageTitle ?? '活教材深究溯源',
              conceptId: ctx?.pageId,
              conceptTitle: ctx?.pageTitle,
              summary: block.collapsedInvariantLine ?? meta?.summary ?? '活教材 Z0 深究块',
              anchorText: m.thoughtPin ?? block.collapsedInvariantLine ?? meta?.summary,
            })}
          >
            透镜溯源
          </button>
        </div>
      )}
      {!presentation.showBody && opened && !expandAll && (
        <button type="button" className="m3-btn m3-btn--outlined m3-btn--sm tb-elastic-fold" onClick={() => setOpened(false)}>
          收折为不变量
        </button>
      )}
    </div>
  );
}
