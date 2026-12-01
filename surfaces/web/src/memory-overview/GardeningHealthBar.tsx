import type { GardeningHealth } from './types';

/** One quiet line about how tidy the knowledge base is; it never names internal tiers, indexes or journals. */
export function GardeningHealthBar({ health, onOpenLog }: {
  health: GardeningHealth | undefined;
  onOpenLog: () => void;
}) {
  if (!health) return null;
  const tidy = health.weeklyCount === 0 && health.pendingConflicts === 0;
  const summary = tidy
    ? `知识库井然有序 · ${health.hotCount} 条常用要点 · 本周没有需要整理的地方`
    : `知识库井然有序 · ${health.hotCount} 条常用要点 · 本周自动整理 ${health.weeklyCount} 处重复与过期记录`;
  return (
    <div className="mn-health-bar" role="status">
      <span className="mn-health-summary">{summary}</span>
      <span className="mn-health-actions">
        {health.recent.length > 0 && (
          <button type="button" className="text-button" onClick={onOpenLog}>查看整理记录 ›</button>
        )}
        {health.pendingConflicts > 0 && <a className="text-button" href="/inbox">{health.pendingConflicts} 处待确认 ›</a>}
      </span>
    </div>
  );
}
