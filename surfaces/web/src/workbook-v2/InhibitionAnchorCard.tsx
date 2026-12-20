import { useState } from 'react';
import { Button, Chip } from '../ui';
import type { FaultPatternWire } from './api.ts';

export type InhibitionAnchorCardProps = {
  readonly pattern: FaultPatternWire;
  readonly compact?: boolean;
};

type LoadStatus = FaultPatternWire['competition']['loadStatus'];
type LoadMeta = { readonly label: string; readonly tone: 'sage' | 'amber' | 'neutral' } | null;

const LOAD_STATUS_META: Readonly<Record<LoadStatus, LoadMeta>> = {
  unknown: null,
  suppressed_low_load: { label: '常规已稳 · 综合留意', tone: 'neutral' },
  relapsed_under_load: { label: '综合题偶有回潮', tone: 'amber' },
  inhibited_under_load: { label: '综合题已稳住', tone: 'sage' },
};

const LEGACY_ARROW_RE = /\s*→\s*/;

function cleanReminderText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const text = raw.replace(/\s+/g, ' ').trim();
  if (!text || text.includes('→') || /^\[.*\]$/.test(text) || /(?:…|\.{3})$/.test(text)) {
    return '';
  }
  return text;
}

function legacyTailCheck(raw: unknown): string {
  if (typeof raw !== 'string' || !LEGACY_ARROW_RE.test(raw)) return '';
  const parts = raw.split(LEGACY_ARROW_RE).map(p => p.replace(/^\[|\]$/g, '').trim());
  return parts.length >= 3 ? cleanReminderText(parts[parts.length - 1]) : '';
}

export function resolveAnchorReminderText(
  anchor: Partial<FaultPatternWire['anchor']> | null | undefined,
  compact: boolean,
): string | null {
  if (!anchor) return null;
  const check = cleanReminderText(anchor.tenSecondCheck);
  const formatted = cleanReminderText(anchor.formatted);
  if (compact) return check || formatted || legacyTailCheck(anchor.formatted) || null;
  if (formatted) return formatted;
  const lure = cleanReminderText(anchor.lureCue);
  const hold = cleanReminderText(anchor.holdOldIntuition);
  if (lure && hold && check) {
    const cue = /^(?:遇到|看到)/u.test(lure) ? `${lure}时` : `遇到「${lure}」时`;
    return hold === check ? `${cue}，${check}。` : `${cue}，${hold}；${check}。`;
  }
  return check || legacyTailCheck(anchor.formatted) || null;
}

export function InhibitionAnchorCard({ pattern, compact = false }: InhibitionAnchorCardProps) {
  const [genesisOpen, setGenesisOpen] = useState(false);
  const conceptTitle = typeof pattern.conceptTitle === 'string' ? pattern.conceptTitle.trim() : '';
  const reminderText = resolveAnchorReminderText(pattern.anchor, compact);
  if (!conceptTitle || !reminderText) return null;
  const loadBadge = LOAD_STATUS_META[pattern.competition.loadStatus];
  const { genesis } = pattern;

  return (
    <aside
      className={`wbv2-inhibition-anchor${compact ? ' is-compact' : ''}`}
      aria-label={`核对提醒：${conceptTitle}`}
    >
      <div className="wbv2-code-head">
        <div className="wbv2-code-meta">
          <Chip tone="neutral">核对提醒</Chip>
          <strong>{conceptTitle}</strong>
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
      <p className="wbv2-inhibition-text">{reminderText}</p>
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
