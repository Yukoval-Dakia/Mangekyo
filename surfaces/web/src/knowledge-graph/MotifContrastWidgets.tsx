import { useState } from 'react';
import { Button, Chip, Disclosure, EmptyState, SurfaceCard } from '../ui';
import { MotifBoundary, useMotifBreakdown } from './MotifBreakdown';
import './motif-contrast.css';

export type ContrastPairView = {
  readonly archetypeId: string;
  readonly archetypeTitle: string;
  readonly leftQuestionId: string;
  readonly leftTitle: string;
  readonly leftSourcePaperTitle?: string;
  readonly leftConclusion?: string;
  readonly rightQuestionId: string;
  readonly rightTitle: string;
  readonly rightSourcePaperTitle?: string;
  readonly rightConclusion?: string;
  readonly preservedInvariants: readonly string[];
  readonly changedCondition: string;
  readonly conclusionSplitSummary: string;
};
export type ShellStripLinkView = { readonly id: string; readonly title: string; readonly href: string };
export type ShellStripView = {
  readonly questionId: string;
  readonly title: string;
  readonly preservedInvariants: readonly string[];
  readonly segments: readonly { readonly id: string; readonly text: string; readonly role: 'surface_shell' | 'core_skeleton' | 'neutral'; readonly reason?: string }[];
  readonly archetypeRef: ShellStripLinkView | null;
  readonly archivedClassroomRef: ShellStripLinkView | null;
};
export type MotifCardView = {
  readonly motifKey: string;
  readonly edgeIds?: readonly string[];
  readonly sharedSkeleton: string;
  readonly analogyBreakdown: string;
  readonly disciplines: readonly string[];
  readonly members: readonly { readonly nodeId: string; readonly title: string; readonly discipline: string; readonly evidenceSummary: string }[];
};

export function PastWorkContrastCard({ pairs, defaultOpen = false, onSelectQuestion }: {
  readonly pairs: readonly ContrastPairView[];
  readonly defaultOpen?: boolean;
  readonly onSelectQuestion?: (questionId: string) => void;
}) {
  if (pairs.length === 0) return null;
  return (
    <Disclosure variant="card" lazy defaultOpen={defaultOpen} summary={`同母题旧作对照（${pairs.length} 组 · 静默阅读）`}>
      <div className="mc-stack">
        {pairs.map(p => (
          <SurfaceCard key={`${p.leftQuestionId}:${p.rightQuestionId}:${p.changedCondition}`} tone="low" pad="compact" className="mc-card">
            <header className="mc-row-head">
              <strong>{p.archetypeTitle}</strong>
              <Chip tone="amber">单条件变化：{p.changedCondition}</Chip>
            </header>
            <div className="mc-chip-row">
              <span className="mc-label">保留不变条件</span>
              {p.preservedInvariants.map(inv => <Chip key={inv} tone="sage">{inv}</Chip>)}
            </div>
            <div className="mc-two-col">
              {[
                { id: p.leftQuestionId, title: p.leftTitle, paper: p.leftSourcePaperTitle, conc: p.leftConclusion },
                { id: p.rightQuestionId, title: p.rightTitle, paper: p.rightSourcePaperTitle, conc: p.rightConclusion },
              ].map(side => (
                <div key={side.id} className="mc-box">
                  <button type="button" className="mc-link-btn" onClick={() => onSelectQuestion?.(side.id)}>{side.title}</button>
                  {side.paper && <small className="mc-muted">{side.paper}</small>}
                  {side.conc && <p className="mc-text">{side.conc}</p>}
                </div>
              ))}
            </div>
            <p className="mc-text">结论分化：{p.conclusionSplitSummary}</p>
          </SurfaceCard>
        ))}
      </div>
    </Disclosure>
  );
}

export function MonsterShellStripOverlay({ strip, onNavigate }: {
  readonly strip: ShellStripView | null | undefined;
  readonly onNavigate?: (href: string) => void;
}) {
  const [stripped, setStripped] = useState(false);
  if (!strip || strip.segments.length === 0) return null;
  return (
    <SurfaceCard tone="low" pad="compact" className={`mc-card mc-shell-card${stripped ? ' is-stripped' : ''}`}>
      <header className="mc-row-head">
        <span className="mc-label">怪物题剥壳归宗</span>
        <Button variant={stripped ? 'tonal' : 'outlined'} size="sm" aria-pressed={stripped} onClick={() => setStripped(v => !v)}>
          {stripped ? '还原原题情境' : '剥壳看骨'}
        </Button>
      </header>
      <p className="mc-text">
        {strip.segments.map(seg => (
          <span key={seg.id} className={`mc-seg--${seg.role}`} title={stripped ? seg.reason : undefined}>{seg.text}</span>
        ))}
      </p>
      {stripped && (
        <footer className="mc-shell-footer">
          {strip.preservedInvariants.length > 0 && (
            <div className="mc-chip-row">{strip.preservedInvariants.map(inv => <Chip key={inv} tone="sage">{inv}</Chip>)}</div>
          )}
          <div className="mc-chip-row">
            {strip.archetypeRef && <Button variant="outlined" size="sm" onClick={() => onNavigate?.(strip.archetypeRef!.href)}>归宗母题：{strip.archetypeRef.title}</Button>}
            {strip.archivedClassroomRef && <Button variant="outlined" size="sm" onClick={() => onNavigate?.(strip.archivedClassroomRef!.href)}>归档课堂：{strip.archivedClassroomRef.title}</Button>}
          </div>
        </footer>
      )}
    </SurfaceCard>
  );
}

export function MotifConstellationPanel({ motifs, onSelectNode, allowInvite = true }: {
  readonly allowInvite?: boolean;
  readonly motifs: readonly MotifCardView[];
  readonly onSelectNode?: (nodeId: string) => void;
}) {
  const state = useMotifBreakdown(true);
  const seen = new Set(motifs.flatMap(card => card.edgeIds ?? []));
  const supplemental = state.pairs.filter(pair => !seen.has(pair.edgeId));
  const grounded = [...motifs, ...supplemental].filter(
    m => m.sharedSkeleton.trim() && m.analogyBreakdown.trim() && new Set(m.disciplines.map(d => d.trim()).filter(Boolean)).size >= 2,
  );
  if (grounded.length === 0) {
    return <EmptyState compact title="跨域母题尚未浮现" description="在不同章节或学科都留下笔记或独立作答后，相关的共同结构会出现在这里。" />;
  }
  return (
    <section className="mc-stack" aria-label="跨域母题星图">
      {grounded.map(m => (
        <SurfaceCard key={m.motifKey} tone="low" pad="compact" className="mc-card">
          <div className="mc-chip-row">{m.disciplines.map(d => <Chip key={d} tone="neutral">{d}</Chip>)}</div>
          <div className="mc-two-col">
            <div className="mc-box mc-box--bone"><h4>共享骨架</h4><p className="mc-text">{m.sharedSkeleton}</p></div>
            <div className="mc-box mc-box--break"><h4>类比失效断裂点</h4><p className="mc-text">{m.analogyBreakdown}</p></div>
          </div>
          {m.edgeIds && <MotifBoundary state={{ ...state, canOffer: allowInvite && state.canOffer }} edgeIds={m.edgeIds} />}
          <ul className="mc-member-list">
            {m.members.map(mem => (
              <li key={mem.nodeId}>
                <button type="button" className="mc-link-btn" onClick={() => onSelectNode?.(mem.nodeId)}>[{mem.discipline}] {mem.title}</button>
                <span className="mc-muted">{mem.evidenceSummary}</span>
              </li>
            ))}
          </ul>
        </SurfaceCard>
      ))}
    </section>
  );
}

export function ExamDecayTimelineBar({
  dayOffset, maxDays = 30, targetDateLabel, calmShieldActive, calmShieldNotice,
  crossingCount, unknownCount, onReset, fireEdgeCount = 0, dimStrategicBlanks = true, onDayOffsetChange, onToggleDimStrategicBlanks,
}: {
  readonly dayOffset: number;
  readonly maxDays?: number;
  readonly targetDateLabel?: string;
  readonly calmShieldActive: boolean;
  readonly calmShieldNotice?: string | null;
  readonly crossingCount: number | null;
  readonly unknownCount: number;
  readonly onReset?: (() => void) | undefined;
  readonly fireEdgeCount?: number;
  readonly dimStrategicBlanks?: boolean;
  readonly onDayOffsetChange: (days: number) => void;
  readonly onToggleDimStrategicBlanks?: (dim: boolean) => void;
}) {
  return (
    <SurfaceCard tone="low" pad="compact" className={`mc-card${calmShieldActive ? ' mc-decay-calm' : ''}`} aria-label="考日衰减时间轴预览">
      <div className="mc-row-head">
        <label className="mc-slider-label">
          <span>保持率预览 · {targetDateLabel ?? (dayOffset ? `${dayOffset} 天后` : '今天')}</span>
          <input type="range" disabled={maxDays === 0} min={0} max={maxDays} step={1} value={dayOffset}
            onChange={e => onDayOffsetChange(Number(e.target.value))} />
        </label>
        <div className="mc-chip-row">
          {calmShieldActive
            ? <Chip tone="sage">考前 48h 冷静护盾</Chip>
            : crossingCount === null ? <Chip>保持率预测未知</Chip>
              : <Chip tone={crossingCount > 0 ? 'amber' : 'sage'}>预计降至 60% 或以下 {crossingCount} 项</Chip>}
          {!calmShieldActive && crossingCount !== null && unknownCount > 0 && <Chip>另有 {unknownCount} 项未知</Chip>}
          {onReset && <Button variant="outlined" size="sm" onClick={onReset}>回到目标日</Button>}
          {fireEdgeCount > 0 && <Chip tone="sage">练大题自动保鲜基础：{fireEdgeCount}</Chip>}
          {onToggleDimStrategicBlanks && (
            <Button variant={dimStrategicBlanks ? 'tonal' : 'outlined'} size="sm" aria-pressed={dimStrategicBlanks} onClick={() => onToggleDimStrategicBlanks(!dimStrategicBlanks)}>
              {dimStrategicBlanks ? '战略留白：已淡显' : '战略留白：原样显示'}
            </Button>
          )}
        </div>
      </div>
      {calmShieldActive && calmShieldNotice && <p className="mc-muted">{calmShieldNotice}</p>}
    </SurfaceCard>
  );
}
