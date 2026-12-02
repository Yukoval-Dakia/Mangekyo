import { handleInternalLinkClick } from '../shared/safe-navigation';
import { Button } from '../ui';
import type { GardeningHealth } from './types';

/** One quiet line about how tidy the knowledge base is; never exposes internal tiers or journals. */
export function GardeningHealthBar({
  health,
  onOpenLog,
  onNavigate,
}: {
  health: GardeningHealth | undefined;
  onOpenLog: () => void;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  if (!health) return null;
  const summary = health.pendingConflicts > 0
    ? `有 ${health.pendingConflicts} 处整理建议等你确认 · ${health.hotCount} 条常用要点`
    : health.weeklyCount > 0
      ? `知识库已自动整理 ${health.weeklyCount} 处重复与过期记录 · ${health.hotCount} 条常用要点`
      : `知识库状态清爽 · ${health.hotCount} 条常用要点 · 本周无需额外整理`;

  return (
    <div className={`mn-health-bar${health.pendingConflicts > 0 ? ' is-attention' : ''}`} role="status">
      <span className="mn-health-summary">{summary}</span>
      <span className="mn-health-actions">
        {health.recent.length > 0 && (
          <Button variant="text" size="sm" onClick={onOpenLog}>查看整理记录 ›</Button>
        )}
        {health.pendingConflicts > 0 && (
          <a
            className="m3-btn m3-btn--text m3-btn--sm"
            href="/inbox"
            onClick={e => { if (onNavigate) handleInternalLinkClick(e, '/inbox', onNavigate, false); }}
          >
            {health.pendingConflicts} 处待确认 ›
          </a>
        )}
      </span>
    </div>
  );
}
