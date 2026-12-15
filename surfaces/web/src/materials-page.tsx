import { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import type { Settings } from './api';
import { subscribeMaterialAccess } from './deletion-watermark';
import { MaterialsSurface } from './materials-v2/MaterialsSurface';
import { VocabLibraryPanel } from './materials-v2/VocabLibraryPanel';
import { VocabCueListHint } from './materials-v2/VocabCuePanel';
import type { VocabCueReading } from './materials-v2/vocab-cue';
import { RefreshIcon } from './materials-v2/ProvenanceWidgets';
import { MASTERY_META } from './materials-v2/archetype-adapter';
import type { CompanionCitationPayload, PracticeQuestionPayload } from './materials-v2/types';
import { KnowledgeGraphView } from './knowledge-graph/KnowledgeGraphView';
import { masteryLabel } from './knowledge-graph/layout';
import type { KnowledgeGraphNode } from './knowledge-graph/types';
import { PaperList } from './workbook-v2/PaperList';
import { Organizer } from './organizer';
import { materialPath, useResource, type Material, type Resource } from './workspace';
import type { CompanionCitation } from './today-v2';
import { Icon } from './icons';
import { Button, Disclosure, EmptyState, LoadingIndicator, SegmentedItem, SegmentedList, SurfaceCard } from './ui';
import './materials-page.css';

const StudioTextbooks = lazy(() => import('./textbook/StudioTextbooks'));

export type CiteToCompanion = (citation: CompanionCitation) => void;

function formatGraphCitation(node: KnowledgeGraphNode, context?: 'homed'): CompanionCitation {
  if (context === 'homed' && node.recentHomedFragments) {
    const fragments = node.recentHomedFragments.items.map(item => `《${item.title}》${item.excerpt}`);
    const text = [`请围绕「${node.title}」串讲近三天交入的学习碎片。`, ...fragments].join('\n');
    return { title: node.title, text: text.slice(0, 3000), topic: '碎片串讲' };
  }
  const { mastery, questions, textbooks, sources } = node;
  const lines = [
    `概念：${node.title}`,
    `掌握状态：${masteryLabel(mastery.status)}；独立作答 ${mastery.independentCount} 次`,
    `关联题 ${questions.length}、活教材 ${textbooks.length}、原件与笔记 ${sources.length}`,
    ...(mastery.retrievability !== null ? [`可提取性估计：${Math.round(mastery.retrievability * 100)}%`] : []),
  ];
  return { title: node.title, text: lines.join('\n'), topic: '概念中心' };
}

function formatBankCitation(payload: CompanionCitationPayload): CompanionCitation {
  const kindLabel = payload.kind === 'archetype' ? '母题' : payload.kind === 'mistake' ? '错题' : '题目';
  const lines = [
    `${kindLabel}：${payload.title}`,
    payload.archetypeTitle && `所属母题：${payload.archetypeTitle}`,
    payload.sourceLabel && `出处：${payload.sourceLabel}`,
    payload.mastery && `掌握状态：${MASTERY_META[payload.mastery].label}`,
    payload.prompt && `题干：${payload.prompt.slice(0, 600)}`,
    payload.lastAnswer && `上次作答：${payload.lastAnswer.slice(0, 300)}`,
    payload.expected && `参考结果：${payload.expected.slice(0, 300)}`,
  ].filter(Boolean) as string[];
  return { title: payload.title, text: lines.join('\n'), topic: kindLabel };
}

export function OriginalsOverview({ materials, onNavigate, onRefreshMaterials, vocabCues,
}: {
  readonly materials: readonly Material[];
  readonly onNavigate: (href: string) => void;
  readonly onRefreshMaterials?: (() => void) | undefined;
  readonly vocabCues: Resource<{ cues: Record<string, VocabCueReading> }> | undefined;
}) {
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [query, setQuery] = useState('');
  const term = query.trim().toLocaleLowerCase();
  const matches = term ? materials.filter(item => item.title.toLocaleLowerCase().includes(term)) : materials;
  return (
    <section className="mv2-originals" aria-label="原件与笔记">
      <SurfaceCard as="section" tone="low" pad="comfortable" className="mv2-originals-list" aria-label="已交入原件">
        <div className="mv2-originals-list-head">
          <h3>已交入原件</h3>
          <Button variant="text" size="sm" icon={<RefreshIcon />} onClick={() => {
            onRefreshMaterials?.();
            setRefreshSignal(v => v + 1);
          }}>
            刷新
          </Button>
        </div>
        {materials.length > 0 && <label className="mv2-search">
          <Icon name="search" />
          <input type="search" aria-label="搜索原件标题" placeholder="搜索原件标题" value={query} onChange={e => setQuery(e.target.value)} />
        </label>}
        {matches.length ? (
          <SegmentedList ariaLabel="已交入原件列表">
            {matches.map(m => {
              const href = materialPath(m.id, m.blockId);
              return (
                <SegmentedItem key={m.id} className="mv2-original-row">
                  <a href={href} onClick={e => { e.preventDefault(); onNavigate(href); }}>
                    <strong>{m.title || '未命名原件'}</strong>
                    {m.kind && <small>{m.kind === 'url' ? '公开链接' : '口述'}</small>}
                    <span>已借用 {m.borrowedSliceCount ?? 0} 处 · 上次翻阅 {m.lastOpenedAt
                      ? <time dateTime={m.lastOpenedAt}>{new Date(m.lastOpenedAt).toLocaleString('zh-CN')}</time>
                      : '暂无记录'}</span>
                    {m.text.length < 1200 && <VocabCueListHint reading={vocabCues?.data?.cues[m.id]} />}
                  </a>
                </SegmentedItem>
              );
            })}
          </SegmentedList>
        ) : materials.length ? <p className="field-help">没有匹配的原件，试试其他标题。</p> : (
          <EmptyState
            compact title="还没有交入原件" description="导入 PDF、纸卷照片或一段文字后，这里会直接列出可打开的原件。"
          />
        )}
      </SurfaceCard>
      <section aria-label="个人笔记">
        <Organizer section="notes" materials={materials} embedded refreshSignal={refreshSignal} />
      </section>
      <div className="mv2-item-actions">
        <Button variant="outlined" size="sm" href="/materials/workspace" onNavigate={onNavigate}>查看外部来源与同伴保存的记录</Button>
      </div>
    </section>
  );
}

function TextbooksAndNotesPanel({
  materials, onNavigate, onOpenTextbookAccess, onRefreshMaterials, expandOriginals,
}: {
  readonly materials: readonly Material[]; readonly onNavigate: (href: string) => void;
  readonly onOpenTextbookAccess?: (() => void) | undefined; readonly onRefreshMaterials?: (() => void) | undefined;
  readonly expandOriginals: boolean;
}) {
  const vocabCues = useResource<{ cues: Record<string, VocabCueReading> }>(
    materials.length ? `/materials/vocab-cues?ids=${materials.map(m => encodeURIComponent(m.id)).join(',')}` : null,
  );
  return (
    <div className="mv2-stack">
      <section aria-label="活教材架">
        <Suspense fallback={<LoadingIndicator label="正在打开教材…" />}>
          <StudioTextbooks editor={false} embedded
            openAccess={() => (onOpenTextbookAccess ? onOpenTextbookAccess() : onNavigate('/textbooks/page'))} />
        </Suspense>
      </section>
      <Disclosure key={expandOriginals ? 'originals-open' : 'originals-fold'} variant="card" defaultOpen={expandOriginals}
        summary={`原件与笔记（${materials.length} 份原件）`}>
        <OriginalsOverview materials={materials} onNavigate={onNavigate} onRefreshMaterials={onRefreshMaterials} vocabCues={vocabCues} />
      </Disclosure>
    </div>
  );
}

export function MaterialsPage({
  materials, onNavigate, onCaptureMaterial, onOpenTextbookAccess, onRefreshMaterials, onCiteToCompanion, onPracticeQuestion, settings,
}: {
  materials: readonly Material[];
  onNavigate: (href: string) => void;
  onCaptureMaterial: () => void;
  onOpenTextbookAccess?: (() => void) | undefined;
  onRefreshMaterials?: (() => void) | undefined;
  onCiteToCompanion?: CiteToCompanion;
  onPracticeQuestion?: (payload: PracticeQuestionPayload) => void | Promise<void>;
  settings?: Settings | undefined;
}) {
  useEffect(() => onRefreshMaterials && subscribeMaterialAccess(onRefreshMaterials), [onRefreshMaterials]);
  const handleGraphCite = useCallback((node: KnowledgeGraphNode, context?: 'homed') =>
    onCiteToCompanion?.(formatGraphCitation(node, context)), [onCiteToCompanion]);
  const handleBankCite = useCallback(async (payload: CompanionCitationPayload) => {
    onCiteToCompanion?.(formatBankCitation(payload));
  }, [onCiteToCompanion]);
  const handleSelectQuestion = (id: string) => onNavigate(`/materials/records/${encodeURIComponent(id)}`);
  const [search, setSearch] = useState(() => new URLSearchParams(typeof location === 'undefined' ? '' : location.search));
  const tab = search.get('tab');
  const expandOriginals = tab === 'originals' || tab === 'intake';

  useEffect(() => {
    const syncSearch = () => setSearch(new URLSearchParams(window.location.search));
    window.addEventListener('popstate', syncSearch);
    return () => window.removeEventListener('popstate', syncSearch);
  }, []);

  return (
    <MaterialsSurface
      syncUrl historyMode="push" onNavigate={onNavigate} onCaptureMaterial={onCaptureMaterial}
      bankProps={{ onCiteToCompanion: handleBankCite, ...(onPracticeQuestion ? { onPracticeQuestion } : {}), onNavigate }}
      renderGraph={() => (
        <KnowledgeGraphView settings={settings} materials={materials} onNavigate={onNavigate} onCaptureMaterial={onCaptureMaterial}
          onSelectQuestion={handleSelectQuestion} {...(onCiteToCompanion && { onCiteToCompanion: handleGraphCite })}
          initialMode={(tab ?? search.get('view')) === 'graph' ? 'graph' : 'list'}
          focusNodeId={search.get('focus') ?? search.get('concept')} />
      )}
      renderTextbooks={() => (
        <TextbooksAndNotesPanel
          materials={materials} onNavigate={onNavigate} onOpenTextbookAccess={onOpenTextbookAccess}
          onRefreshMaterials={onRefreshMaterials} expandOriginals={expandOriginals}
        />
      )}
      renderPapers={() => <section className="mv2-stack" aria-label="我的试卷"><PaperList embedded /></section>}
      renderMemorize={() => <VocabLibraryPanel onNavigate={onNavigate} />}
    />
  );
}
