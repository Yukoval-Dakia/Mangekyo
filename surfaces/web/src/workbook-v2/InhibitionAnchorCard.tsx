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

/**
 * Quiet, non-interrupting ternary inhibition anchor card:
 * `[诱饵线索] → [按住旧直觉] → [10 秒自检]` (<= 90 chars) + optional dignified
 * 3-sentence history-of-thought Genesis card. Zero popups, zero shaming.
 */
export function InhibitionAnchorCard({ pattern, compact = false }: InhibitionAnchorCardProps) {
  const [genesisOpen, setGenesisOpen] = useState(false);
  const loadBadge = LOAD_STATUS_META[pattern.competition.loadStatus];
  const { anchor, genesis } = pattern;

  return (
    <aside
      className={`wbv2-inhibition-anchor${compact ? ' is-compact' : ''}`}
      aria-label={`抑制锚：${pattern.conceptTitle}`}
      style={{
        border: '1px solid var(--md-sys-color-outline-variant, rgba(128,128,128,0.24))',
        borderRadius: '12px',
        padding: compact ? '10px 12px' : '12px 14px',
        background: 'var(--md-sys-color-surface-container-low, rgba(128,128,128,0.05))',
        display: 'grid',
        gap: '8px',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
          <Chip tone="neutral">抑制锚</Chip>
          <strong style={{ fontSize: '0.88rem', fontWeight: 600 }}>{pattern.conceptTitle}</strong>
          {loadBadge && <Chip tone={loadBadge.tone}>{loadBadge.label}</Chip>}
        </div>
        {genesis && (
          <Button
            variant="text"
            size="sm"
            onClick={() => setGenesisOpen(prev => !prev)}
            aria-expanded={genesisOpen}
          >
            {genesisOpen ? '收起发明现场' : `发明现场 · ${genesis.title}`}
          </Button>
        )}
      </div>

      <p
        style={{
          margin: 0,
          fontSize: '0.9rem',
          lineHeight: 1.55,
          color: 'var(--md-sys-color-on-surface, inherit)',
          fontWeight: 500,
        }}
      >
        {anchor.formatted}
      </p>

      {!compact && pattern.competition.state === 'observed' && (
        <p
          style={{
            margin: 0,
            fontSize: '0.8rem',
            lineHeight: 1.45,
            color: 'var(--md-sys-color-on-surface-variant, #666)',
          }}
        >
          {pattern.competition.quietNotice}
        </p>
      )}

      {genesis && genesisOpen && (
        <div
          role="region"
          aria-label={`发明现场：${genesis.title}`}
          style={{
            borderTop: '1px dashed var(--md-sys-color-outline-variant, rgba(128,128,128,0.28))',
            paddingTop: '8px',
            display: 'grid',
            gap: '6px',
            fontSize: '0.84rem',
            lineHeight: 1.55,
          }}
        >
          <p style={{ margin: 0 }}>
            <strong>绝境：</strong>
            {genesis.impasse}
          </p>
          <p style={{ margin: 0 }}>
            <strong>旧说：</strong>
            {genesis.oldModel}
          </p>
          <p style={{ margin: 0 }}>
            <strong>突破反例：</strong>
            {genesis.breakthroughCounterexample}
          </p>
        </div>
      )}
    </aside>
  );
}
