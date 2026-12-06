import { useState, type ReactNode } from 'react';
import type { ElasticBlockProjection as ElasticBlockView } from '@mangekyo/contracts/wire';
import './textbook-elastic.css';

export type { ElasticBlockView };

export function ElasticBlockChrome({ block, expandAll = false, children }: {
  readonly block?: ElasticBlockView | undefined; readonly expandAll?: boolean; readonly children: ReactNode;
}) {
  const [opened, setOpened] = useState(false);
  if (!block) return <>{children}</>;
  const { inlineMeta: m } = block;
  if (block.depth === 'collapsed' && !expandAll && !opened) {
    return (
      <div className="m3-card tb-elastic-collapsed" data-elastic-state="collapsed" data-block-id={block.blockId}>
        <span className="tb-elastic-invariant">{block.collapsedInvariantLine ?? '已稳不变量锚点'}</span>
        {block.derivationBadgeLabel && <span className="m3-chip">{block.derivationBadgeLabel}</span>}
        {m.physicalPageRef && <span className="m3-chip">{m.physicalPageRef.formatted}</span>}
        <button type="button" className="m3-btn m3-btn--outlined m3-btn--sm" onClick={() => setOpened(true)}>展开细看</button>
      </div>
    );
  }
  const hasMeta = block.depth === 'rethickening' || m.thoughtPin || m.physicalPageRef;
  return (
    <div className="tb-elastic-block" data-elastic-state={block.depth} data-layer={block.layer}>
      {hasMeta && (
        <div className="tb-elastic-meta">
          {block.depth === 'rethickening' && <span className="m3-chip" data-tone="sage">临近遗忘阈值 · 已返厚</span>}
          {block.derivationBadgeLabel && <span className="m3-chip">{block.derivationBadgeLabel}</span>}
          {m.physicalPageRef && <span className="m3-chip">{m.physicalPageRef.formatted}</span>}
          {m.thoughtPin && <span className="tb-elastic-pin">{m.thoughtPin}</span>}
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
      {block.depth === 'collapsed' && opened && !expandAll && (
        <button type="button" className="m3-btn m3-btn--outlined m3-btn--sm tb-elastic-fold" onClick={() => setOpened(false)}>收折为不变量</button>
      )}
    </div>
  );
}
