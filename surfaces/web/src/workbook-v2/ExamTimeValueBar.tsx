import { useEffect, useMemo, useRef } from 'react';
import { formatDurationZh } from '../shared/format-time.ts';
import type { ExamTimeValueState, ExamTimeValueView } from './types.ts';

const STATE_LABELS: Record<ExamTimeValueState, string> = {
  steady: '稳健', 'fast-slip': '快错', 'time-sink': '耗时卡壳', 'recovered-skip': '先跳后攻', unknown: '待定',
};

function formatSharePct(pct: number): string {
  if (pct <= 0) return '0%';
  if (pct >= 100) return '100%';
  if (pct < 0.1) return '<0.1%';
  if (pct > 99.9) return '>99.9%';
  const rounded = Math.round(pct * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}%`;
}

export function ExamTimeValueBar({ value, focusedItemId, onJump }: {
  value: ExamTimeValueView | undefined;
  focusedItemId: string | undefined;
  onJump: (itemId: string) => void;
}) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const items = useMemo(
    () => (value?.kind === 'observed' ? [...value.items].sort((a, b) => a.position - b.position) : []),
    [value],
  );
  const attemptKey = value?.kind === 'observed'
    ? `${value.paper.id}@${value.paper.rev}:${value.attempt_ref.id}@${value.attempt_ref.rev}`
    : '';

  useEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    const current = track.querySelector<HTMLElement>('[aria-current="true"]');
    if (current) current.scrollIntoView?.({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    else track.scrollLeft = 0;
  }, [focusedItemId, attemptKey]);

  const validItems = items.every(i => Number.isFinite(i.effective_duration_ms) && i.effective_duration_ms >= 0);
  const recordedMs = validItems ? items.reduce((sum, i) => sum + i.effective_duration_ms, 0) : 0;
  if (
    value?.kind !== 'observed' || !items.length || !Number.isFinite(value.total_duration_ms) ||
    value.total_duration_ms <= 0 || !validItems || recordedMs <= 0 || recordedMs > value.total_duration_ms
  ) return null;

  const totalMs = value.total_duration_ms;
  let elapsedMs = 0;
  const segments = items.map(item => {
    const startPct = Math.min(100, (elapsedMs / totalMs) * 100);
    elapsedMs += item.effective_duration_ms;
    const endPct = Math.min(100, (elapsedMs / totalMs) * 100);
    const ratioPct = (item.effective_duration_ms / totalMs) * 100;
    const pctLabel = formatSharePct(ratioPct);
    const durationLabel = formatDurationZh(item.effective_duration_ms);
    const label = `第 ${item.position} 题 · ${STATE_LABELS[item.state]} · ${durationLabel} · 占比 ${pctLabel}`;
    return { item, startPct, widthPct: Math.max(0, endPct - startPct), pctLabel, durationLabel, label };
  });
  const legendStates = [...new Set(items.map(i => i.state))];
  const focusedEntry = segments.find(s => s.item.item_id === focusedItemId) ?? segments[0];

  return (
    <section className="wbv2-time-value" aria-label="答题节奏分布">
      <header className="wbv2-time-value-head">
        <p className="wbv2-time-value-summary">{value.summary}</p>
        <span className="wbv2-time-value-total tnum">有效用时 {formatDurationZh(totalMs)}</span>
      </header>
      <div className="wbv2-time-ratio-bar" aria-hidden="true">
        {segments.map(({ item, startPct, widthPct }) => (
          <span
            key={item.item_id}
            data-item-id={item.item_id}
            data-state={item.state}
            className={`wbv2-time-ratio-seg is-${item.state}${focusedItemId === item.item_id ? ' is-focused' : ''}`}
            style={{ insetInlineStart: `${startPct}%`, width: `${widthPct}%` }}
          />
        ))}
      </div>
      <div className="wbv2-time-value-track" role="group" aria-label="逐题用时导航" ref={trackRef}>
        {segments.map(({ item, label }) => {
          const focused = focusedItemId === item.item_id;
          return (
            <button
              key={item.item_id}
              type="button"
              className={`wbv2-time-segment is-${item.state}${focused ? ' is-focused' : ''}`}
              aria-current={focused ? 'true' : undefined}
              aria-label={label}
              title={label}
              onClick={() => onJump(item.item_id)}
            >
              <span aria-hidden="true">{item.position}</span>
            </button>
          );
        })}
      </div>
      <div className="wbv2-time-value-foot">
        {focusedEntry && (
          <p className="wbv2-time-focus-readout" aria-live="polite">
            第 {focusedEntry.item.position} 题 · <strong>{STATE_LABELS[focusedEntry.item.state]}</strong> ·{' '}
            <span className="tnum">{focusedEntry.durationLabel} · {focusedEntry.pctLabel}</span>
          </p>
        )}
        <ul className="wbv2-time-value-legend" aria-label="答题节奏图例">
          {legendStates.map(state => (
            <li key={state} className={`wbv2-time-legend is-${state}`}>
              <i aria-hidden="true" />{STATE_LABELS[state]}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
