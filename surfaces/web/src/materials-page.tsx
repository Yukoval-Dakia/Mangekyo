import { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import type { Settings } from './api';
import { MaterialsSurface } from './materials-v2/MaterialsSurface';
import { VocabLibraryPanel } from './materials-v2/VocabLibraryPanel';
import { VocabCueListHint } from './materials-v2/VocabCuePanel';
import type { VocabCueReading } from './materials-v2/vocab-cue';
import { RefreshIcon } from './materials-v2/ProvenanceWidgets';
import type { CompanionCitationPayload, NormalizedMasteryState, PracticeQuestionPayload } from './materials-v2/types';
import { KnowledgeGraphView } from './knowledge-graph/KnowledgeGraphView';
import type { KnowledgeGraphNode } from './knowledge-graph/types';
import { PaperList } from './workbook-v2/PaperList';
import { Organizer } from './organizer';
import { useResource, type Material, type Resource } from './workspace';
import type { CompanionCitation } from './today-v2';
import { Icon } from './icons';
import { Button, ConnectedGroup, EmptyState, LoadingIndicator, SegmentedItem, SegmentedList, SurfaceCard } from './ui';
import { latestKey } from './deletion-watermark';

const StudioTextbooks = lazy(() => import('./textbook/StudioTextbooks'));

export type CiteToCompanion = (citation: CompanionCitation) => void;

function masteryStatusLabel(status: KnowledgeGraphNode['mastery']['status'] | NormalizedMasteryState | 'solid' | 'fading'): string {
  switch (status) {
    case 'steady': case 'solid': return '已稳';
    case 'fading': case 'due': return '待固';
    case 'fragile': case 'weak': return '薄弱';
    default: return '尚待核对';
  }
}

function formatGraphCitation(node: KnowledgeGraphNode): CompanionCitation {
  const mastery = node.mastery;
  const lines = [
    `知识图谱节点：${node.title}`,
    `掌握状态：${masteryStatusLabel(mastery.status)}；独立作答 ${mastery.independentCount} 次；关联题 ${node.counts.questions}、教材 ${node.counts.textbooks}、笔记 ${node.counts.notes}`,
  ];
  if (mastery.retrievability !== null) lines.push(`可提取性估计：${Math.round(mastery.retrievability * 100)}%`);
  return { title: node.title, text: lines.join('\n'), topic: '知识图谱' };
}

function formatBankCitation(payload: CompanionCitationPayload): CompanionCitation {
  const kindLabel = payload.kind === 'archetype' ? '母题' : payload.kind === 'mistake' ? '错题' : '题目';
  const lines = [`${kindLabel}：${payload.title}`];
  if (payload.archetypeTitle) lines.push(`所属母题：${payload.archetypeTitle}`);
  if (payload.sourceLabel) lines.push(`出处：${payload.sourceLabel}`);
  if (payload.mastery) lines.push(`掌握状态：${masteryStatusLabel(payload.mastery)}`);
  if (payload.prompt) lines.push(`题干：${payload.prompt.slice(0, 600)}`);
  if (payload.lastAnswer) lines.push(`上次作答：${payload.lastAnswer.slice(0, 300)}`);
  if (payload.expected) lines.push(`参考结果：${payload.expected.slice(0, 300)}`);
  return { title: payload.title, text: lines.join('\n'), topic: kindLabel };
}

function OriginalsOverview({
  materials,
  onNavigate,
  vocabCues,
}: {
  readonly materials: readonly Material[];
  readonly onNavigate: (href: string) => void;
  readonly vocabCues: Resource<{ cues: Record<string, VocabCueReading> }> | undefined;
}) {
  const [refreshSignal, setRefreshSignal] = useState(0);

  return (
    <section className="mv2-originals" aria-label="原件与笔记">
      <SurfaceCard as="section" tone="low" pad="comfortable" className="mv2-originals-list" aria-label="已交入原件">
        <div className="mv2-originals-list-head">
          <h3>已交入原件</h3>
          <Button
            variant="text"
            size="sm"
            icon={<RefreshIcon />}
            onClick={() => {
              window.dispatchEvent(new Event(latestKey));
              setRefreshSignal(value => value + 1);
            }}
          >
            刷新
          </Button>
        </div>
        {materials.length ? (
          <SegmentedList ariaLabel="已交入原件列表">
            {materials.map(material => (
              <SegmentedItem key={material.id} className="mv2-original-row">
                <a
                  href={`/materials/saved/${encodeURIComponent(material.id)}`}
                  onClick={event => {
                    event.preventDefault();
                    onNavigate(`/materials/saved/${encodeURIComponent(material.id)}`);
                  }}
                >
                  <strong>{material.title || '未命名原件'}</strong>
                  <span>{material.text ? material.text.slice(0, 80) : '打开查看原件内容与出处。'}</span>
                  <VocabCueListHint reading={vocabCues?.data?.cues[material.id]} />
                </a>
              </SegmentedItem>
            ))}
          </SegmentedList>
        ) : (
          <EmptyState
            compact
            title="还没有交入原件"
            description="导入 PDF、纸卷照片或一段文字后，这里会直接列出可打开的原件。"
            action={
              <Button variant="tonal" size="sm" icon={<Icon name="plus" />} onClick={() => onNavigate('/intake')}>
                交入材料
              </Button>
            }
          />
        )}
      </SurfaceCard>

      <section className="mv2-originals-notes" aria-label="个人笔记">
        <Organizer section="notes" materials={materials} embedded refreshSignal={refreshSignal} />
      </section>
      <div className="mv2-item-actions">
        <Button variant="outlined" size="sm" href="/materials/workspace" onNavigate={onNavigate}>
          查看外部来源与同伴保存的记录
        </Button>
      </div>
    </section>
  );
}

function TextbooksAndNotesPanel({
  materials,
  onNavigate,
  onOpenTextbookAccess,
  initialSub,
}: {
  readonly materials: readonly Material[];
  readonly onNavigate: (href: string) => void;
  readonly onOpenTextbookAccess?: (() => void) | undefined;
  readonly initialSub: 'textbooks' | 'originals';
}) {
  const [sub, setSub] = useState<'textbooks' | 'originals'>(initialSub);
  useEffect(() => { setSub(initialSub); }, [initialSub]);
  const vocabCues = useResource<{ cues: Record<string, VocabCueReading> }>(
    sub === 'originals' && materials.length
      ? `/materials/vocab-cues?ids=${materials.map(material => encodeURIComponent(material.id)).join(',')}`
      : null,
  );

  return (
    <div className="mv2-stack">
      <ConnectedGroup
        size="sm"
        ariaLabel="教材与笔记子视图"
        value={sub}
        onChange={setSub}
        options={[
          { value: 'textbooks', label: '个人活教材' },
          { value: 'originals', label: '原件与笔记', badge: materials.length || undefined },
        ]}
      />
      <div hidden={sub !== 'textbooks'}>
        <Suspense fallback={<LoadingIndicator label="正在打开教材…" />}>
          <StudioTextbooks
            editor={false}
            openAccess={() => (onOpenTextbookAccess ? onOpenTextbookAccess() : onNavigate('/textbooks/page'))}
            embedded
          />
        </Suspense>
      </div>
      {sub === 'originals' && (
        <OriginalsOverview materials={materials} onNavigate={onNavigate} vocabCues={vocabCues} />
      )}
    </div>
  );
}

export function MaterialsPage({
  materials,
  onNavigate,
  onCaptureMaterial,
  onOpenTextbookAccess,
  onCiteToCompanion,
  onPracticeQuestion,
  settings,
}: {
  materials: readonly Material[];
  onNavigate: (href: string) => void;
  onCaptureMaterial: () => void;
  onOpenTextbookAccess?: (() => void) | undefined;
  onCiteToCompanion?: CiteToCompanion;
  onPracticeQuestion?: (payload: PracticeQuestionPayload) => void | Promise<void>;
  settings?: Settings | undefined;
}) {
  const citeToCompanion = useCallback(
    (citation: CompanionCitation) => onCiteToCompanion?.(citation),
    [onCiteToCompanion],
  );
  const handleGraphCite = useCallback(
    (node: KnowledgeGraphNode) => citeToCompanion(formatGraphCitation(node)),
    [citeToCompanion],
  );
  const handleBankCite = useCallback(
    async (payload: CompanionCitationPayload) => { citeToCompanion(formatBankCitation(payload)); },
    [citeToCompanion],
  );
  const handleSelectQuestion = useCallback(() => { onNavigate('/materials?tab=papers'); }, [onNavigate]);

  const [focusNodeId, setFocusNodeId] = useState<string | null>(() =>
    typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('focus'),
  );
  const [textbookSub, setTextbookSub] = useState<'textbooks' | 'originals'>(() =>
    typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('tab') === 'originals'
      ? 'originals'
      : 'textbooks',
  );

  useEffect(() => {
    const syncSearch = () => {
      const params = new URLSearchParams(window.location.search);
      setFocusNodeId(params.get('focus'));
      if (params.get('tab') === 'originals') setTextbookSub('originals');
    };
    window.addEventListener('popstate', syncSearch);
    return () => window.removeEventListener('popstate', syncSearch);
  }, []);

  return (
    <MaterialsSurface
      syncUrl
      historyMode="push"
      onNavigate={onNavigate}
      onCaptureMaterial={onCaptureMaterial}
      bankProps={{
        onCiteToCompanion: handleBankCite,
        ...(onPracticeQuestion ? { onPracticeQuestion } : {}),
        onNavigate,
      }}
      renderGraph={() => (
        <KnowledgeGraphView
          settings={settings}
          onNavigate={onNavigate}
          onCaptureMaterial={onCaptureMaterial}
          onSelectQuestion={handleSelectQuestion}
          onCiteToCompanion={handleGraphCite}
          focusNodeId={focusNodeId}
        />
      )}
      renderTextbooks={() => (
        <TextbooksAndNotesPanel
          materials={materials}
          onNavigate={onNavigate}
          onOpenTextbookAccess={onOpenTextbookAccess}
          initialSub={textbookSub}
        />
      )}
      renderPapers={() => (
        <section className="mv2-stack" aria-label="我的试卷">
          <PaperList embedded />
        </section>
      )}
      renderMemorize={() => <VocabLibraryPanel onNavigate={onNavigate} />}
    />
  );
}
