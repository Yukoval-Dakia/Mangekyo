import { useState } from 'react';
import { Chip, Disclosure } from '../ui';
import './motif-contrast.css';

export type ContrastPairView = {
  readonly archetypeId: string; readonly archetypeTitle: string;
  readonly leftQuestionId: string; readonly leftTitle: string; readonly leftSourcePaperTitle?: string; readonly leftConclusion?: string;
  readonly rightQuestionId: string; readonly rightTitle: string; readonly rightSourcePaperTitle?: string; readonly rightConclusion?: string;
  readonly preservedInvariants: readonly string[]; readonly changedCondition: string; readonly conclusionSplitSummary: string;
};
export type ShellStripLinkView = { readonly id: string; readonly title: string; readonly href: string };
export type ShellStripView = {
  readonly questionId: string; readonly title: string; readonly preservedInvariants: readonly string[];
  readonly segments: readonly { readonly id: string; readonly text: string; readonly role: 'surface_shell' | 'core_skeleton' | 'neutral'; readonly reason?: string }[];
  readonly archetypeRef: ShellStripLinkView | null; readonly archivedClassroomRef: ShellStripLinkView | null;
};
export type MotifCardView = {
  readonly motifKey: string; readonly sharedSkeleton: string; readonly analogyBreakdown: string; readonly disciplines: readonly string[];
  readonly members: readonly { readonly nodeId: string; readonly title: string; readonly discipline: string; readonly evidenceSummary: string }[];
};

export function PastWorkContrastCard({
  pairs, defaultOpen = false, onSelectQuestion,
}: { readonly pairs: readonly ContrastPairView[]; readonly defaultOpen?: boolean; readonly onSelectQuestion?: (questionId: string) => void }) {
  if (pairs.length === 0) return null;
  return (
    <Disclosure variant="card" lazy defaultOpen={defaultOpen} className="mc-contrast" summary={`同母题旧作对照（${pairs.length} 组 · 静默阅读）`}>
      <div className="mc-contrast-list">
        {pairs.map(p => (
          <section key={`${p.leftQuestionId}:${p.rightQuestionId}:${p.changedCondition}`} className="mc-contrast-item">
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
                <div key={side.id} className="mc-work-box">
                  <button type="button" className="mc-link-btn" onClick={() => onSelectQuestion?.(side.id)}>{side.title}</button>
                  {side.paper && <small className="mc-muted">{side.paper}</small>}
                  {side.conc && <p className="mc-conclusion">{side.conc}</p>}
                </div>
              ))}
            </div>
            <p className="mc-split-note">结论分化：{p.conclusionSplitSummary}</p>
          </section>
        ))}
      </div>
    </Disclosure>
  );
}

export function MonsterShellStripOverlay({
  strip, onNavigate,
}: { readonly strip: ShellStripView | null | undefined; readonly onNavigate?: (href: string) => void }) {
  const [stripped, setStripped] = useState(false);
  if (!strip || strip.segments.length === 0) return null;
  return (
    <section className={`mc-shell-card${stripped ? ' is-stripped' : ''}`}>
      <header className="mc-row-head">
        <span className="mc-label">怪物题剥壳归宗</span>
        <button type="button" className="mc-toggle-btn" aria-pressed={stripped} onClick={() => setStripped(v => !v)}>
          {stripped ? '还原原题情境' : '剥壳看骨'}
        </button>
      </header>
      <p className="mc-stem">
        {strip.segments.map(seg => (
          <span key={seg.id} className={`mc-seg mc-seg--${seg.role}`} title={stripped ? seg.reason : undefined}>{seg.text}</span>
        ))}
      </p>
      {stripped && (
        <footer className="mc-shell-footer">
          {strip.preservedInvariants.length > 0 && (
            <div className="mc-chip-row">{strip.preservedInvariants.map(inv => <Chip key={inv} tone="sage">{inv}</Chip>)}</div>
          )}
            <div className="mc-link-row">
              {strip.archetypeRef && <button type="button" className="mc-trace-link" onClick={() => onNavigate?.(strip.archetypeRef!.href)}>归宗母题：{strip.archetypeRef.title}</button>}
              {strip.archivedClassroomRef && <button type="button" className="mc-trace-link" onClick={() => onNavigate?.(strip.archivedClassroomRef!.href)}>归档课堂：{strip.archivedClassroomRef.title}</button>}
            </div>
        </footer>
      )}
    </section>
  );
}

export function MotifConstellationPanel({ motifs, onSelectNode }: {
  readonly motifs: readonly MotifCardView[]; readonly onSelectNode?: (nodeId: string) => void;
}) {
  const grounded = motifs.filter(m =>
    m.sharedSkeleton.trim() && m.analogyBreakdown.trim() && new Set(m.disciplines.map(d => d.trim()).filter(Boolean)).size >= 2);
  if (grounded.length === 0) {
    return <section className="mc-empty"><p>跨域母题仅在你于 ≥2 个学科留下真实理解与笔记后自然浮现，绝不预灌通用模型大全。</p></section>;
  }
  return (
    <section className="mc-motif-grid" aria-label="跨域母题星图">
      {grounded.map(m => (
        <article key={m.motifKey} className="mc-motif-card">
          <div className="mc-chip-row">{m.disciplines.map(d => <Chip key={d} tone="neutral">{d}</Chip>)}</div>
          <div className="mc-two-col">
            <div className="mc-motif-col mc-motif-col--bone"><h4>共享骨架</h4><p>{m.sharedSkeleton}</p></div>
            <div className="mc-motif-col mc-motif-col--break"><h4>类比失效断裂点</h4><p>{m.analogyBreakdown}</p></div>
          </div>
          <ul className="mc-member-list">
            {m.members.map(mem => (
              <li key={mem.nodeId}>
                <button type="button" className="mc-link-btn" onClick={() => onSelectNode?.(mem.nodeId)}>[{mem.discipline}] {mem.title}</button>
                <span className="mc-muted">{mem.evidenceSummary}</span>
              </li>
            ))}
          </ul>
        </article>
      ))}
    </section>
  );
}

export function ExamDecayTimelineBar({
  dayOffset, maxDays = 30, targetDateLabel, calmShieldActive, calmShieldNotice,
  crossingCount, fireEdgeCount = 0, dimStrategicBlanks = true, onDayOffsetChange, onToggleDimStrategicBlanks,
}: {
  readonly dayOffset: number; readonly maxDays?: number; readonly targetDateLabel?: string;
  readonly calmShieldActive: boolean; readonly calmShieldNotice?: string | null;
  readonly crossingCount: number; readonly fireEdgeCount?: number; readonly dimStrategicBlanks?: boolean;
  readonly onDayOffsetChange: (days: number) => void;
  readonly onToggleDimStrategicBlanks?: (dim: boolean) => void;
}) {
  return (
    <section className={`mc-decay-bar${calmShieldActive ? ' is-calm-shield' : ''}`} aria-label="考日衰减时间轴预览">
      <div className="mc-row-head">
        <label className="mc-slider-label">
          <span>考日衰减预览：+{dayOffset} 天{targetDateLabel ? `（${targetDateLabel}）` : ''}</span>
          <input type="range" min={0} max={maxDays} step={1} value={dayOffset} onChange={e => onDayOffsetChange(Number(e.target.value))} />
        </label>
        <div className="mc-chip-row">
          {calmShieldActive
            ? <Chip tone="sage">考前 48h 冷静护盾</Chip>
            : <Chip tone={crossingCount > 0 ? 'amber' : 'sage'}>预计跌破线：{crossingCount} 项</Chip>}
          {fireEdgeCount > 0 && <Chip tone="sage">FIRe 隐式保鲜边：{fireEdgeCount}</Chip>}
          {onToggleDimStrategicBlanks && (
            <button type="button" className="mc-toggle-btn" aria-pressed={dimStrategicBlanks} onClick={() => onToggleDimStrategicBlanks(!dimStrategicBlanks)}>
              {dimStrategicBlanks ? '战略留白：已淡显' : '战略留白：原样显示'}
            </button>
          )}
        </div>
      </div>
      {calmShieldActive && calmShieldNotice && <p className="mc-muted">{calmShieldNotice}</p>}
    </section>
  );
}
