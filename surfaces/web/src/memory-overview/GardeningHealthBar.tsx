import { useState } from 'react';
import { CalmGardeningPanel } from '../materials-v2/CalmGardeningPanel';
import { Button } from '../ui';
import type { GardeningHealth } from './types';

/** One quiet line about how tidy the knowledge base is; never exposes internal tiers or journals. */
export function GardeningHealthBar({
  health,
  onOpenLog,
}: {
  health: GardeningHealth | undefined;
  onOpenLog: () => void;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  const [showSuggestions, setShowSuggestions] = useState(false);
  if (!health) return null;
  const summary = health.pendingConflicts > 0
    ? `有 ${health.pendingConflicts} 处整理建议等你确认 · ${health.hotCount} 条常用要点`
    : health.weeklyCount > 0
      ? `知识库已自动整理 ${health.weeklyCount} 处重复与过期记录 · ${health.hotCount} 条常用要点`
      : `知识库状态清爽 · ${health.hotCount} 条常用要点 · 本周无需额外整理`;

  return (
    <div className="mn-health-wrap">
      <div className={`mn-health-bar${health.pendingConflicts > 0 ? ' is-attention' : ''}`} role="status">
        <span className="mn-health-summary">{summary}</span>
        <span className="mn-health-actions">
          <Button
            variant="text"
            size="sm"
            aria-expanded={showSuggestions}
            onClick={() => setShowSuggestions((current) => !current)}
          >
            {showSuggestions ? '收起整理建议' : health.pendingConflicts > 0 ? `查看 ${health.pendingConflicts} 处整理建议` : '知识库整理建议'}
          </Button>
          {health.recent.length > 0 && (
            <Button variant="text" size="sm" onClick={onOpenLog}>查看整理记录 ›</Button>
          )}
        </span>
      </div>
      {showSuggestions && <CalmGardeningPanel />}
    </div>
  );
}
