import { useEffect, useMemo, useRef } from 'react';
import { formatDurationZh } from '../shared/format-time.ts';
import type { ExamTimeValueState, ExamTimeValueView } from './types.ts';

const STATE_LABELS: Record<ExamTimeValueState, string> = {
  steady: '稳健',
  'fast-slip': '快错',
  'time-sink': '耗时卡壳',
  'recovered-skip': '先跳后攻',
  unknown: '待定',
};

export function ExamTimeValueBar({
  value,
  focusedItemId,
  onJump,
}: {
  value: ExamTimeValueView | undefined;
  focusedItemId: string | undefined;
  onJump: (itemId: string) => void;
}) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const items = useMemo(
    () => (value?.kind === 'observed' ? [...value.items].sort((left, right) => left.position - right.position) : []),
    [value],
  );

  useEffect(() => {
    if (!focusedItemId || !trackRef.current) return;
    trackRef.current.querySelector<HTMLElement>('[aria-current="true"]')?.scrollIntoView({
      behavior: 'smooth',
      inline: 'center',
      block: 'nearest',
    });
  }, [focusedItemId]);

  if (value?.kind !== 'observed' || items.length === 0) return null;
  const totalDurationMs = Math.max(1, value.total_duration_ms);
  const legendStates = [...new Set(items.map((item) => item.state))];
  const focusedItem = items.find((item) => item.item_id === focusedItemId) ?? items[0];

  return (
    <section className="wbv2-time-value" aria-label="答题节奏分布">
      <header className="wbv2-time-value-head">
        <p className="wbv2-time-value-summary">{value.summary}</p>
        <span className="wbv2-time-value-total tnum">有效用时 {formatDurationZh(value.total_duration_ms)}</span>
      </header>
      <div className="wbv2-time-value-track" ref={trackRef}>
        {items.map((item) => {
          const label = `第 ${item.position} 题 · ${STATE_LABELS[item.state]} · ${formatDurationZh(item.effective_duration_ms)}`;
          const focused = focusedItemId === item.item_id;
          return (
            <button
              key={item.item_id}
              type="button"
              className={`wbv2-time-segment is-${item.state}${focused ? ' is-focused' : ''}`}
              style={{ flexBasis: `${Math.max(4, (item.effective_duration_ms / totalDurationMs) * 100)}%` }}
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
        {focusedItem && (
          <p className="wbv2-time-focus-readout" aria-live="polite">
            第 {focusedItem.position} 题 · <strong>{STATE_LABELS[focusedItem.state]}</strong> ·{' '}
            <span className="tnum">{formatDurationZh(focusedItem.effective_duration_ms)}</span>
          </p>
        )}
        <ul className="wbv2-time-value-legend" aria-label="答题节奏图例">
          {legendStates.map((state) => (
            <li key={state} className={`wbv2-time-legend is-${state}`}>
              <i aria-hidden="true" />
              {STATE_LABELS[state]}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
