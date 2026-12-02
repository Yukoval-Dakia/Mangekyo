import { memo, useId, useMemo, useState } from 'react';
import { Icon } from '../icons';
import { Banner, Button, Chip, EmptyState, SurfaceCard, type ChipTone } from '../ui';
import { formatMasterySummary, MASTERY_META, normalizeArchetypeFolding } from './archetype-adapter';
import { CiteIcon, PromptDisclosure, ViewProvenanceLink } from './ProvenanceWidgets';
import type {
  ArchetypeClustersPanelProps,
  CompanionCitationPayload,
  NormalizedArchetypeCluster,
  NormalizedArchetypeConflict,
  NormalizedMasteryState,
  PracticeQuestionPayload,
  RepresentativeStatus,
} from './types';

const REPRESENTATIVE_DISABLED_NOTE: Readonly<Record<Exclude<RepresentativeStatus, 'actionable'>, string>> = {
  all_steady: '本母题下题目均已稳',
  unknown_only: '掌握度尚待核对，暂不指派代表题',
  no_handle: '暂无可开练的未稳代表题',
};

const MASTERY_CHIP_TONE: Readonly<Record<NormalizedMasteryState, ChipTone>> = {
  steady: 'sage',
  due: 'amber',
  weak: 'danger',
  unknown: 'neutral',
};

function MasteryBar({ cluster }: { readonly cluster: NormalizedArchetypeCluster }) {
  const total = Math.max(cluster.coveredQuestionCount, 1);
  const steadyWidth = (cluster.counts.steady / total) * 100;
  const dueWidth = (cluster.counts.due / total) * 100;
  const weakWidth = (cluster.counts.weak / total) * 100;
  const unknownWidth = (cluster.counts.unknown / total) * 100;
  const summary = formatMasterySummary(cluster);
  const barLabel = summary.unknownNote ? `${summary.primary}，${summary.unknownNote}` : summary.primary;
  return (
    <div className="mv2-mastery-bar" role="img" aria-label={barLabel}>
      {steadyWidth > 0 && <span className="mv2-bar-seg mv2-bar-steady" style={{ width: `${steadyWidth}%` }} />}
      {dueWidth > 0 && <span className="mv2-bar-seg mv2-bar-due" style={{ width: `${dueWidth}%` }} />}
      {weakWidth > 0 && <span className="mv2-bar-seg mv2-bar-weak" style={{ width: `${weakWidth}%` }} />}
      {unknownWidth > 0 && <span className="mv2-bar-seg mv2-bar-unknown" style={{ width: `${unknownWidth}%` }} />}
    </div>
  );
}

const ArchetypeClusterCoverageCard = memo(function ArchetypeClusterCoverageCard({
  cluster,
  mistakesOnly,
  busyActionKey,
  citedKey,
  onPractice,
  onCite,
  onNavigate,
}: {
  readonly cluster: NormalizedArchetypeCluster;
  readonly mistakesOnly: boolean;
  readonly busyActionKey: string | null;
  readonly citedKey: string | null;
  readonly onPractice?: ((actionKey: string, payload: PracticeQuestionPayload) => void) | undefined;
  readonly onCite?: ((citeKey: string, payload: CompanionCitationPayload) => void) | undefined;
  readonly onNavigate?: ((href: string) => void) | undefined;
}) {
  const [expanded, setExpanded] = useState(false);
  const [showAllInMistakes, setShowAllInMistakes] = useState(false);
  const panelId = useId();
  const summary = formatMasterySummary(cluster);
  const actionableRep = cluster.actionableRepresentative;
  const displayRep = actionableRep ?? cluster.representativeMember ?? cluster.members[0];
  const repActionKey = `rep:${cluster.key}`;
  const clusterCiteKey = `cite-cluster:${cluster.key}`;

  const filteredMembers = useMemo(() => {
    if (!mistakesOnly || showAllInMistakes) return cluster.members;
    const focused = cluster.members.filter(
      member => member.isMistake || member.mastery === 'weak' || member.mastery === 'due',
    );
    return focused.length > 0 ? focused : cluster.members;
  }, [cluster.members, mistakesOnly, showAllInMistakes]);

  const representativeHint = actionableRep
    ? [actionableRep.sourceLabel, actionableRep.positionLabel].filter(Boolean).join(' · ')
    : null;
  const coveredCount = cluster.originalCount > 0 ? cluster.originalCount : cluster.coveredQuestionCount;

  // 折叠态最多 2 枚胶囊：错题优先 + 掌握态摘要
  const statusChip =
    cluster.counts.weak > 0
      ? { tone: 'danger' as ChipTone, label: `未稳 ${cluster.counts.weak}` }
      : cluster.counts.due > 0
        ? { tone: 'amber' as ChipTone, label: `待固 ${cluster.counts.due}` }
        : cluster.counts.steady === cluster.coveredQuestionCount && cluster.coveredQuestionCount > 0
          ? { tone: 'sage' as ChipTone, label: '已稳' }
          : { tone: 'neutral' as ChipTone, label: '待核对' };

  return (
    <SurfaceCard as="article" tone="low" pad="none" className="mv2-cluster-card" data-expanded={expanded ? 'true' : 'false'}>
      <div className="mv2-cluster-top">
        {/* Layer 1: 标题 + ≤2 枚胶囊 + 展开控制 */}
        <div className="mv2-cluster-head">
          <h3 className="mv2-cluster-title">{cluster.title}</h3>
          <div className="mv2-cluster-signals">
            {cluster.hasMistake && <Chip tone="danger">含错题</Chip>}
            <Chip tone={statusChip.tone}>{statusChip.label}</Chip>
            <button
              type="button"
              className="mv2-expand-indicator"
              aria-expanded={expanded}
              aria-controls={panelId}
              onClick={() => setExpanded(previous => !previous)}
            >
              <span>{expanded ? '收起' : `${cluster.coveredQuestionCount} 题`}</span>
              <span className="mv2-chevron" aria-hidden="true">
                <Icon name="chevron" />
              </span>
            </button>
          </div>
        </div>

        {/* Layer 2: 紧凑进度条 + 一行覆盖数字 */}
        <div className="mv2-cluster-progress">
          <MasteryBar cluster={cluster} />
          <span className="mv2-count-inline tnum">
            覆盖 {coveredCount} 题 · 已稳 {cluster.counts.steady} / 待固 {cluster.counts.unsteady}
            {cluster.variationDimensionCounts.length > 0 ? ` · ${cluster.variationDimensionCounts.length} 项变形` : ''}
          </span>
        </div>

        {/* Layer 3: 主 CTA + 轻量次级动作 */}
        <div className="mv2-cluster-actions">
          <div className="mv2-practice-slot">
            <Button
              variant="filled"
              size="sm"
              loading={busyActionKey === repActionKey}
              disabled={!actionableRep || (busyActionKey !== null && busyActionKey !== repActionKey) || !onPractice}
              onClick={() => {
                if (!actionableRep || !onPractice) return;
                onPractice(repActionKey, {
                  kind: 'archetype-representative',
                  title: actionableRep.title,
                  archetypeTitle: cluster.title,
                  mastery: actionableRep.mastery,
                  ...(actionableRep.prompt ? { prompt: actionableRep.prompt } : {}),
                  ...(actionableRep.practice ? { practice: actionableRep.practice } : {}),
                  ...(actionableRep.questionRef ? { sourceRef: actionableRep.questionRef } : {}),
                  ...(representativeHint ? { anchorLabel: representativeHint } : {}),
                });
              }}
            >
              {busyActionKey === repActionKey ? '正在开练…' : '练代表题'}
            </Button>
            <span className="mv2-action-hint">
              {actionableRep && representativeHint
                ? representativeHint
                : cluster.representativeStatus !== 'actionable'
                  ? REPRESENTATIVE_DISABLED_NOTE[cluster.representativeStatus]
                  : null}
            </span>
          </div>

          <div className="mv2-cluster-secondary-actions">
            {onCite && (
              <Button
                variant="text"
                size="sm"
                icon={<CiteIcon />}
                onClick={() =>
                  onCite(clusterCiteKey, {
                    kind: 'archetype',
                    title: cluster.title,
                    archetypeTitle: cluster.title,
                    sourceLabel: `${summary.primary}${summary.unknownNote ? ` · ${summary.unknownNote}` : ''}`,
                    ...(displayRep?.prompt ? { prompt: displayRep.prompt } : {}),
                    ...(displayRep?.mastery ? { mastery: displayRep.mastery } : {}),
                    ...(displayRep?.questionRef ? { questionRef: displayRep.questionRef } : {}),
                  })
                }
              >
                {citedKey === clusterCiteKey ? '已引用' : '引用到同伴'}
              </Button>
            )}
            {displayRep?.questionRef && <ViewProvenanceLink id={displayRep.questionRef.id} onNavigate={onNavigate} />}
          </div>
        </div>
      </div>

      {expanded && (
        <div id={panelId} className="mv2-cluster-panel">
          {(cluster.variationDimensionCounts.length > 0 || cluster.variants.length > 0) && (
            <div className="mv2-variant-edges" aria-label="变形维度与连边">
              {cluster.variationDimensionCounts.length > 0 && (
                <div className="mv2-dimension-row">
                  {cluster.variationDimensionCounts.map(({ dimension, evidenceCount }) => (
                    <span key={dimension} className="mv2-dimension-chip">
                      {dimension}
                      {evidenceCount > 0 ? <strong className="tnum"> ×{evidenceCount}</strong> : null}
                    </span>
                  ))}
                </div>
              )}
              {cluster.variants.length > 0 && (
                <ul className="mv2-variant-edge-list">
                  {cluster.variants.map(edge => (
                    <li key={edge.key} className="mv2-variant-edge-item">
                      <span className="mv2-variant-edge-path">{edge.fromLabel} → {edge.toLabel}</span>
                      <span className="mv2-muted">{edge.changed.join(' · ')}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <div className="mv2-panel-header">
            <span>
              {mistakesOnly && !showAllInMistakes && filteredMembers.length < cluster.members.length
                ? `待固与错题（${filteredMembers.length} / ${cluster.members.length} 题）`
                : `簇内题目（原卷 ${cluster.originalCount} · 非卷 ${cluster.nonPaperCount}）`}
            </span>
            {mistakesOnly && filteredMembers.length < cluster.members.length && (
              <Button variant="text" size="sm" onClick={() => setShowAllInMistakes(true)}>
                查看全部 {cluster.members.length} 题
              </Button>
            )}
            {mistakesOnly && showAllInMistakes && (
              <Button variant="text" size="sm" onClick={() => setShowAllInMistakes(false)}>
                仅看待固与错题
              </Button>
            )}
          </div>

          <ul className="mv2-member-list">
            {filteredMembers.map(member => {
              const memberPracticeKey = `member:${cluster.key}:${member.key}`;
              const memberCiteKey = `cite-member:${cluster.key}:${member.key}`;
              const masteryMeta = MASTERY_META[member.mastery];
              const anchorParts = [member.sourceLabel, member.positionLabel].filter(Boolean).join(' · ');
              const canPracticeMember =
                Boolean(onPractice) && member.practiceEligible && Boolean(member.practice || member.questionRef);
              return (
                <li key={member.key} className="mv2-member-item">
                  <div className="mv2-member-meta">
                    <span className="mv2-anchor-source">
                      {member.dateLabel ? `${member.dateLabel} · ` : ''}{anchorParts}
                    </span>
                    <Chip tone={MASTERY_CHIP_TONE[member.mastery]}>{masteryMeta.label}</Chip>
                    {member.isMistake && <Chip tone="danger">错题</Chip>}
                  </div>
                  {member.title !== anchorParts && <p className="mv2-member-title">{member.title}</p>}
                  <PromptDisclosure prompt={member.prompt} />
                  <div className="mv2-item-actions">
                    {canPracticeMember && onPractice && (
                      <Button
                        variant="tonal"
                        size="sm"
                        loading={busyActionKey === memberPracticeKey}
                        disabled={busyActionKey !== null && busyActionKey !== memberPracticeKey}
                        onClick={() =>
                          onPractice(memberPracticeKey, {
                            kind: 'cluster-member',
                            title: member.title,
                            archetypeTitle: cluster.title,
                            mastery: member.mastery,
                            anchorLabel: anchorParts,
                            ...(member.prompt ? { prompt: member.prompt } : {}),
                            ...(member.practice ? { practice: member.practice } : {}),
                            ...(member.questionRef ? { sourceRef: member.questionRef } : {}),
                          })
                        }
                      >
                        {busyActionKey === memberPracticeKey ? '正在开练…' : '练这道题'}
                      </Button>
                    )}
                    {onCite && (
                      <Button
                        variant="text"
                        size="sm"
                        icon={<CiteIcon />}
                        onClick={() =>
                          onCite(memberCiteKey, {
                            kind: member.isMistake ? 'mistake' : 'question',
                            title: member.title,
                            archetypeTitle: cluster.title,
                            sourceLabel: anchorParts,
                            mastery: member.mastery,
                            ...(member.prompt ? { prompt: member.prompt } : {}),
                            ...(member.questionRef ? { questionRef: member.questionRef } : {}),
                            ...(member.mistakeEntry
                              ? {
                                  lastAnswer: member.mistakeEntry.answer,
                                  expected: member.mistakeEntry.expected,
                                  paperId: member.mistakeEntry.paperId,
                                }
                              : {}),
                          })
                        }
                      >
                        {citedKey === memberCiteKey ? '已引用' : '引用到同伴'}
                      </Button>
                    )}
                    <ViewProvenanceLink id={member.questionRef?.id} onNavigate={onNavigate} />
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

function ArchetypeConflictsAlert({ conflicts }: { readonly conflicts: readonly NormalizedArchetypeConflict[] }) {
  if (conflicts.length === 0) return null;
  return (
    <Banner tone="amber">
      <strong>发现 {conflicts.length} 道题目存在多母题归属冲突</strong>，已暂停自动折叠归并：
      {conflicts.map(c => c.questionLabel).join('、')}
    </Banner>
  );
}

export function ArchetypeClustersPanel({
  clusters: providedClusters,
  projection,
  conflicts: providedConflicts,
  catalogQuestions,
  mistakes,
  mistakesOnly = false,
  busyActionKey = null,
  citedKey = null,
  onPractice,
  onCite,
  onNavigate,
  showSummaryHeader = true,
  emptyMode = 'hidden',
  emptyTitle = '还没有母题归簇',
  emptyDescription = '导入更多练习卷后，同源变式会自动收束到母题卡片中。',
}: ArchetypeClustersPanelProps) {
  const normalizedProjection = useMemo(
    () => (projection ? normalizeArchetypeFolding(projection, catalogQuestions, mistakes) : null),
    [catalogQuestions, mistakes, projection],
  );
  const clusters = providedClusters ?? normalizedProjection?.clusters ?? [];
  const conflicts = providedConflicts ?? normalizedProjection?.conflicts ?? [];

  const totals = useMemo(() => {
    let original = 0;
    let nonPaper = 0;
    for (const cluster of clusters) {
      original += cluster.originalCount;
      nonPaper += cluster.nonPaperCount;
    }
    return { original, nonPaper };
  }, [clusters]);

  if (clusters.length === 0 && conflicts.length === 0) {
    if (emptyMode === 'hidden') return null;
    return <EmptyState title={emptyTitle} description={emptyDescription} />;
  }

  return (
    <div className="mv2-archetype-panel">
      {showSummaryHeader && clusters.length > 0 && (
        <p className="mv2-coverage-line tnum" role="status">
          共 {clusters.length} 个母题簇 · 覆盖 {totals.original} 道原卷题
          {totals.nonPaper > 0 ? ` + ${totals.nonPaper} 道非卷题` : ''}
        </p>
      )}
      <ArchetypeConflictsAlert conflicts={conflicts} />
      {clusters.length > 0 ? (
        <div className="mv2-cluster-list">
          {clusters.map(cluster => (
            <ArchetypeClusterCoverageCard
              key={cluster.key}
              cluster={cluster}
              mistakesOnly={mistakesOnly}
              busyActionKey={busyActionKey}
              citedKey={citedKey}
              onPractice={onPractice}
              onCite={onCite}
              onNavigate={onNavigate}
            />
          ))}
        </div>
      ) : emptyMode === 'card' ? (
        <EmptyState title={emptyTitle} description={emptyDescription} />
      ) : null}
    </div>
  );
}
