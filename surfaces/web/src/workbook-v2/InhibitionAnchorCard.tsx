import { useState } from 'react';
import { Button, Chip } from '../ui';
import type { FaultPatternWire } from './api.ts';

export type InhibitionAnchorCardProps = {
  readonly pattern: FaultPatternWire;
  readonly compact?: boolean;
};

const LOAD_STATUS_META: Readonly<
  Record<FaultPatternWire['competition']['loadStatus'], { readonly label: string; readonly tone: 'sage' | 'amber' | 'neutral' } | null>
> = {
  unknown: null,
  suppressed_low_load: { label: '常规已按住 · 综合留意', tone: 'neutral' },
  relapsed_under_load: { label: '高负荷偶有回潮', tone: 'amber' },
  inhibited_under_load: { label: '高负荷已稳住', tone: 'sage' },
};

export function InhibitionAnchorCard({ pattern, compact = false }: InhibitionAnchorCardProps) {
  const [genesisOpen, setGenesisOpen] = useState(false);
  const loadBadge = LOAD_STATUS_META[pattern.competition.loadStatus];
  const { anchor, genesis } = pattern;

  return (
    <aside className={`wbv2-inhibition-anchor${compact ? ' is-compact' : ''}`} aria-label={`抑制锚：${pattern.conceptTitle}`}>
      <div className="wbv2-code-head">
        <div className="wbv2-code-meta">
          <Chip tone="neutral">抑制锚</Chip>
          <strong>{pattern.conceptTitle}</strong>
          {loadBadge && <Chip tone={loadBadge.tone}>{loadBadge.label}</Chip>}
        </div>
        {genesis && (
          <Button variant="text" size="sm" onClick={() => setGenesisOpen(prev => !prev)} aria-expanded={genesisOpen}>
            {genesisOpen ? '收起发明现场' : `发明现场 · ${genesis.title}`}
          </Button>
        )}
      </div>
      <p className="wbv2-inhibition-text">{anchor.formatted}</p>
      {!compact && pattern.competition.state === 'observed' && (
        <p className="wbv2-confirm-text">{pattern.competition.quietNotice}</p>
      )}
      {genesis && genesisOpen && (
        <div role="region" aria-label={`发明现场：${genesis.title}`} className="wbv2-inhibition-genesis">
          <p><strong>绝境：</strong>{genesis.impasse}</p>
          <p><strong>旧说：</strong>{genesis.oldModel}</p>
          <p><strong>突破反例：</strong>{genesis.breakthroughCounterexample}</p>
        </div>
      )}
    </aside>
  );
}
