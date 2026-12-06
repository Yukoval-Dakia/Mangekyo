import { memo, useId, useState } from 'react';
import { Icon } from '../icons';
import { Button, Chip, EmptyState, SurfaceCard, type ChipTone } from '../ui';
import { formatMasterySummary, MASTERY_META } from './archetype-adapter';
import { CiteIcon, ViewProvenanceLink } from './ProvenanceWidgets';
import type { CompanionCitationPayload, NormalizedArchetypeCluster } from './types';

const BAR_KEYS = ['steady', 'due', 'weak', 'unknown'] as const;

function MasteryBar({ cluster }: { readonly cluster: NormalizedArchetypeCluster }) {
  const total = Math.max(cluster.members.length, 1);
  return (
    <div className="mv2-mastery-bar" role="img" aria-label={formatMasterySummary(cluster)}>
      {BAR_KEYS.map(key => {
        const pct = (cluster.counts[key] / total) * 100;
        return pct > 0 ? <span key={key} className={`mv2-bar-seg mv2-bar-${key}`} style={{ width: `${pct}%` }} /> : null;
      })}
    </div>
  );
}

const ArchetypeClusterCard = memo(function ArchetypeClusterCard({
  cluster, mistakesOnly, citedKey, onCite, onNavigate,
}: {
  readonly cluster: NormalizedArchetypeCluster;
  readonly mistakesOnly: boolean;
  readonly citedKey: string | null;
  readonly onCite?: ((citeKey: string, payload: CompanionCitationPayload) => void) | undefined;
  readonly onNavigate?: ((href: string) => void) | undefined;
}) {
  const [expanded, setExpanded] = useState(false);
  const [showAllInMistakes, setShowAllInMistakes] = useState(false);
  const panelId = useId();
  const clusterCiteKey = `cite-cluster:${cluster.key}`;
  const focused = cluster.members.filter(m => m.mastery === 'weak' || m.mastery === 'due');
  const filteredMembers = mistakesOnly && !showAllInMistakes && focused.length ? focused : cluster.members;
  const statusChip: { tone: ChipTone; label: string } =
    cluster.counts.weak > 0 ? { tone: 'danger', label: `未稳 ${cluster.counts.weak}` }
      : cluster.counts.due > 0 ? { tone: 'amber', label: `待固 ${cluster.counts.due}` }
        : cluster.counts.steady === cluster.members.length && cluster.members.length > 0
          ? { tone: 'sage', label: '已稳' }
          : { tone: 'neutral', label: '待核对' };

  return (
    <SurfaceCard as="article" tone="low" pad="none" className="mv2-cluster-card" data-expanded={expanded ? 'true' : 'false'}>
      <div className="mv2-cluster-top">
        <div className="mv2-cluster-head">
          <h3 className="mv2-cluster-title">{cluster.title}</h3>
          <div className="mv2-cluster-signals">
            <Chip tone={statusChip.tone}>{statusChip.label}</Chip>
            <button
              type="button" className="mv2-expand-indicator" aria-expanded={expanded}
              aria-controls={panelId} onClick={() => setExpanded(prev => !prev)}
            >
              <span>{expanded ? '收起' : `${cluster.members.length} 题`}</span>
              <span className="mv2-chevron" aria-hidden="true"><Icon name="chevron" /></span>
            </button>
          </div>
        </div>

        <div className="mv2-cluster-progress">
          <MasteryBar cluster={cluster} />
          <span className="mv2-count-inline tnum">
            覆盖 {cluster.members.length} 题 · 已稳 {cluster.counts.steady} / 待固 {cluster.counts.unsteady}
            {cluster.variationDimensions.length > 0 ? ` · ${cluster.variationDimensions.length} 项变形` : ''}
          </span>
        </div>

        {onCite && (
          <Button variant="text" size="sm" icon={<CiteIcon />} onClick={() => onCite(clusterCiteKey, {
            kind: 'archetype', title: cluster.title, archetypeTitle: cluster.title, sourceLabel: formatMasterySummary(cluster),
          })}>
            {citedKey === clusterCiteKey ? '已引用' : '引用到同伴'}
          </Button>
        )}
      </div>

      {expanded && (
        <div id={panelId} className="mv2-cluster-panel">
          {cluster.variationDimensions.length > 0 && (
            <div className="mv2-chip-row" aria-label="变形维度">
              {cluster.variationDimensions.map(d => <Chip key={d}>{d}</Chip>)}
            </div>
          )}
          <div className="mv2-panel-header">
            <span>
              {mistakesOnly && !showAllInMistakes && filteredMembers.length < cluster.members.length
                ? `待固题（${filteredMembers.length} / ${cluster.members.length} 题）`
                : `簇内题目（原卷 ${cluster.originalCount} · 非卷 ${cluster.members.length - cluster.originalCount}）`}
            </span>
            {mistakesOnly && (filteredMembers.length < cluster.members.length || showAllInMistakes) && (
              <Button variant="text" size="sm" onClick={() => setShowAllInMistakes(prev => !prev)}>
                {showAllInMistakes ? '仅看待固题' : `查看全部 ${cluster.members.length} 题`}
              </Button>
            )}
          </div>

          <ul className="mv2-member-list">
            {filteredMembers.map(member => {
              const memberCiteKey = `cite-member:${cluster.key}:${member.id}`;
              return (
                <li key={member.id} className="mv2-member-item">
                  <div className="mv2-card-meta">
                    <span className="mv2-anchor-source">{member.sourceLabel}</span>
                    <Chip tone={MASTERY_META[member.mastery].chipTone}>{MASTERY_META[member.mastery].label}</Chip>
                  </div>
                  <p className="mv2-member-title">{member.title}</p>
                  <div className="mv2-item-actions">
                    {onCite && (
                      <Button variant="text" size="sm" icon={<CiteIcon />} onClick={() => onCite(memberCiteKey, {
                        kind: 'question', title: member.title, archetypeTitle: cluster.title,
                        sourceLabel: member.sourceLabel, mastery: member.mastery,
                      })}>
                        {citedKey === memberCiteKey ? '已引用' : '引用到同伴'}
                      </Button>
                    )}
                    <ViewProvenanceLink id={member.id} onNavigate={onNavigate} />
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </SurfaceCard>
  );
});

export function ArchetypeClustersPanel({
  clusters, mistakesOnly, citedKey, onCite, onNavigate, emptyTitle, emptyDescription,
}: {
  clusters: readonly NormalizedArchetypeCluster[];
  mistakesOnly: boolean;
  citedKey: string | null;
  onCite: (key: string, payload: CompanionCitationPayload) => void;
  onNavigate?: ((href: string) => void) | undefined;
  emptyTitle: string;
  emptyDescription: string;
}) {
  if (!clusters.length) return <EmptyState title={emptyTitle} description={emptyDescription} />;
  return (
    <div className="mv2-stack">
      <p className="mv2-coverage-line tnum" role="status">
        共 {clusters.length} 个母题簇 · 覆盖 {clusters.reduce((total, c) => total + c.members.length, 0)} 题
      </p>
      <div className="mv2-stack">
        {clusters.map(cluster => (
          <ArchetypeClusterCard key={cluster.key} cluster={cluster} mistakesOnly={mistakesOnly}
            citedKey={citedKey} onCite={onCite} onNavigate={onNavigate} />
        ))}
      </div>
    </div>
  );
}
