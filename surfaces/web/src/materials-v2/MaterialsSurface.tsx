import { lazy, Suspense, useCallback, useEffect, useState, type ReactNode } from 'react';
import { Icon } from '../icons';
import { Button, ConnectedGroup, Disclosure, EmptyState, LoadingIndicator, type ConnectedOption } from '../ui';
import { useListNavigationMemory } from '../ui/DeepWorkKit';
import { QuestionBankTab } from './QuestionBankTab';
import type { MaterialsSurfaceProps, MaterialsTabId, MaterialsTabMeta } from './types';
import './materials-v2.css';

const PacketTriageView = lazy(() => import('./PacketTriageView'));

type CanonicalTabId = 'papers' | 'textbooks' | 'memorize' | 'graph';

export const MATERIALS_TABS: readonly MaterialsTabMeta[] = [
  { id: 'papers', label: '题与卷', description: '试卷练习、错题本与按母题折叠的题库' },
  { id: 'textbooks', label: '教材与笔记', description: '个人活教材、已交入原件与学习笔记' },
  { id: 'memorize', label: '词与背诵', description: '个人标词复习、内置词书与词书导入' },
  { id: 'graph', label: '知识图谱', description: '概念掌握态、先修关系与易混邻居' },
];

const CANONICAL_IDS = new Set<string>(MATERIALS_TABS.map(tab => tab.id));

function toCanonicalTab(tab: MaterialsTabId | null | undefined): CanonicalTabId {
  if (tab === 'textbooks' || tab === 'memorize' || tab === 'graph' || tab === 'papers') return tab;
  if (tab === 'originals') return 'textbooks';
  return 'papers';
}

export function isMaterialsTabId(value: string | null | undefined): value is MaterialsTabId {
  return typeof value === 'string' && (CANONICAL_IDS.has(value) || value === 'originals');
}

export function readMaterialsTabFromSearch(search: string): MaterialsTabId | null {
  const params = new URLSearchParams(search);
  const tabParam = params.get('tab');
  if (tabParam === 'originals') return 'textbooks';
  if (isMaterialsTabId(tabParam)) return tabParam;
  if (tabParam === 'bank') return 'papers';
  const viewParam = params.get('view');
  if (viewParam === 'iqdb' || viewParam === 'bank') return 'papers';
  if (viewParam === 'graph') return 'graph';
  return null;
}

export function writeMaterialsTabToUrl(tab: MaterialsTabId, mode: 'replace' | 'push' = 'replace'): void {
  if (typeof window === 'undefined' || !window.history) return;
  const canonical = toCanonicalTab(tab);
  const current = new URL(window.location.href);
  current.searchParams.set('tab', canonical);
  const view = current.searchParams.get('view');
  const viewTab = view === 'iqdb' || view === 'bank' ? 'papers' : view === 'graph' ? 'graph' : null;
  if (viewTab !== null && viewTab !== canonical) current.searchParams.delete('view');
  const nextUrl = `${current.pathname}${current.search}${current.hash}`;
  const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (nextUrl === currentUrl) return;
  if (mode === 'push') window.history.pushState(window.history.state, '', nextUrl);
  else window.history.replaceState(window.history.state, '', nextUrl);
}

function TabIcon({ tab }: { readonly tab: CanonicalTabId }) {
  if (tab === 'graph') {
    return (
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="6" cy="12" r="2.5" />
        <circle cx="18" cy="6.5" r="2.5" />
        <circle cx="18" cy="17.5" r="2.5" />
        <path d="M8.3 10.9 15.7 7.6M8.3 13.1l7.4 3.3" />
      </svg>
    );
  }
  if (tab === 'textbooks') return <Icon name="book" />;
  if (tab === 'papers') return <Icon name="practice" />;
  return <Icon name="today" />;
}

const TAB_OPTIONS: readonly ConnectedOption<CanonicalTabId>[] = MATERIALS_TABS.map(tab => ({
  value: tab.id as CanonicalTabId,
  label: tab.label,
  icon: <TabIcon tab={tab.id as CanonicalTabId} />,
}));

export function MaterialsSurface({
  activeTab: controlledTab,
  defaultTab = 'papers',
  onTabChange,
  syncUrl = true,
  historyMode = 'replace',
  title = '材料',
  subtitle,
  headerAction,
  theme,
  renderGraph,
  renderBank,
  renderTextbooks,
  renderPapers,
  renderOriginals,
  renderMemorize,
  bankProps,
  onCaptureMaterial,
  onNavigate,
}: MaterialsSurfaceProps) {
  const isControlled = controlledTab !== undefined;
  const [internalTab, setInternalTab] = useState<CanonicalTabId>(() => {
    if (controlledTab) return toCanonicalTab(controlledTab);
    if (syncUrl && typeof window !== 'undefined') {
      const fromUrl = readMaterialsTabFromSearch(window.location.search);
      if (fromUrl) return toCanonicalTab(fromUrl);
    }
    return toCanonicalTab(defaultTab);
  });
  const currentTab: CanonicalTabId = isControlled ? toCanonicalTab(controlledTab) : internalTab;
  const navMem = useListNavigationMemory('materials', { triage: '' });
  const activeTriageId = navMem.filters.triage || undefined;
  const [visited, setVisited] = useState<ReadonlySet<CanonicalTabId>>(() => new Set([currentTab]));

  useEffect(() => {
    setVisited(prev => (prev.has(currentTab) ? prev : new Set([...prev, currentTab])));
  }, [currentTab]);

  useEffect(() => {
    if (isControlled) return;
    const fromUrl = syncUrl ? readMaterialsTabFromSearch(window.location.search) : null;
    setInternalTab(toCanonicalTab(fromUrl ?? defaultTab));
  }, [defaultTab, isControlled, syncUrl]);

  useEffect(() => {
    if (!syncUrl || typeof window === 'undefined') return;
    const onPopState = () => {
      const fromUrl = readMaterialsTabFromSearch(window.location.search);
      if (!fromUrl) return;
      const next = toCanonicalTab(fromUrl);
      setInternalTab(next);
      onTabChange?.(next);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [onTabChange, syncUrl]);

  const selectTab = useCallback(
    (nextTab: CanonicalTabId) => {
      if (!isControlled) setInternalTab(nextTab);
      if (syncUrl) writeMaterialsTabToUrl(nextTab, historyMode);
      onTabChange?.(nextTab);
    },
    [historyMode, isControlled, onTabChange, syncUrl],
  );

  const renderPanelContent = (tab: CanonicalTabId): ReactNode => {
    if (tab === 'graph') {
      return renderGraph ? (
        renderGraph()
      ) : (
        <EmptyState
          icon={<TabIcon tab="graph" />}
          title="知识图谱视图待挂载"
          description="按掌握状态查看概念与先修、易混关系。"
        />
      );
    }
    if (tab === 'textbooks') {
      return (
        <div className="mv2-stack">
          {renderTextbooks ? renderTextbooks() : null}
          {renderOriginals ? renderOriginals() : null}
        </div>
      );
    }
    if (tab === 'memorize') {
      return <div className="mv2-slot-section">{renderMemorize?.()}</div>;
    }
    const mergedBankProps = { ...(onNavigate ? { onNavigate } : {}), ...bankProps };
    const defaultBankNode = <QuestionBankTab {...mergedBankProps} />;
    const bankNode = renderBank ? renderBank(defaultBankNode) : defaultBankNode;
    return (
      <div className="mv2-papers-stack">
        {renderPapers ? renderPapers() : null}
        <Disclosure variant="card" lazy defaultOpen={Boolean(activeTriageId)} summary="大包资料瘦身划题与排雷">
          <Suspense fallback={<LoadingIndicator label="正在加载大包划题…" />}>
            <PacketTriageView triageId={activeTriageId} />
          </Suspense>
        </Disclosure>
        <div className="mv2-bank-section">
          <div className="mv2-slot-header">
            <div className="mv2-slot-copy">
              <h2>错题与题库</h2>
              <p>错题回看与按母题折叠的题库，一处找齐。</p>
            </div>
          </div>
          {bankNode}
        </div>
      </div>
    );
  };

  return (
    <div className="mv2-root" {...(theme ? { 'data-theme': theme } : {})}>
      <header className="mv2-hero">
        <div className="mv2-hero-copy">
          <h1>{title}</h1>
          {subtitle && <p className="mv2-hero-subtitle">{subtitle}</p>}
        </div>
        <div className="mv2-hero-action">
          {headerAction ??
            (onCaptureMaterial ? (
              <Button variant="tonal" icon={<Icon name="plus" />} onClick={onCaptureMaterial}>
                交入材料
              </Button>
            ) : (
              <Button variant="tonal" icon={<Icon name="plus" />} href="/intake" onNavigate={onNavigate}>
                导入文件
              </Button>
            ))}
        </div>
      </header>

      <div className="mv2-tabs-shell">
        <ConnectedGroup
          options={TAB_OPTIONS}
          value={currentTab}
          onChange={selectTab}
          role="tablist"
          ariaLabel="材料分区"
          className="mv2-tabs-group"
        />
      </div>

      {MATERIALS_TABS.map(tab => {
        const id = tab.id as CanonicalTabId;
        if (!visited.has(id)) return null;
        const active = currentTab === id;
        return (
          <section
            key={id}
            role="tabpanel"
            id={`mv2-panel-${id}`}
            aria-label={tab.label}
            className="mv2-tabpanel"
            hidden={!active}
          >
            {renderPanelContent(id)}
          </section>
        );
      })}
    </div>
  );
}
