import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from '../icons';
import { Button, ConnectedGroup, Disclosure, EmptyState, LoadingIndicator, type ConnectedOption } from '../ui';
import { useListNavigationMemory } from '../ui/DeepWorkKit';
import { QuestionBankTab } from './QuestionBankTab';
import type { MaterialsSurfaceProps, MaterialsTabId } from './types';
import './materials-v2.css';

const PacketTriageView = lazy(() => import('./PacketTriageView'));

export type CanonicalTabId = 'bundle' | 'papers' | 'textbooks' | 'memorize' | 'graph';
export type MaterialsAnyTabId = MaterialsTabId | 'bundle';
export interface MaterialsSurfaceTabMeta {
  readonly id: CanonicalTabId;
  readonly label: string;
  readonly description: string;
}
export type MaterialsSurfaceExtendedProps = Omit<MaterialsSurfaceProps, 'activeTab' | 'defaultTab' | 'onTabChange'> & {
  readonly activeTab?: MaterialsAnyTabId;
  readonly defaultTab?: MaterialsAnyTabId;
  readonly onTabChange?: (tab: CanonicalTabId) => void;
  readonly renderBundle?: () => ReactNode;
};

export const MATERIALS_TABS: readonly MaterialsSurfaceTabMeta[] = [
  { id: 'bundle', label: '概念打包', description: '按概念聚合活教材、母题错题与原件笔记，一屏直达' },
  { id: 'papers', label: '题与卷', description: '试卷练习、错题本与按母题折叠的题库' },
  { id: 'textbooks', label: '教材与笔记', description: '个人活教材、已交入原件与学习笔记' },
  { id: 'memorize', label: '词与背诵', description: '个人标词复习、内置词书与词书导入' },
  { id: 'graph', label: '知识图谱', description: '概念掌握态、先修关系与易混邻居' },
];

const TAB_ALIASES: Readonly<Record<string, CanonicalTabId>> = {
  bundle: 'bundle', concepts: 'bundle',
  papers: 'papers', bank: 'papers', iqdb: 'papers',
  textbooks: 'textbooks', originals: 'textbooks',
  memorize: 'memorize', graph: 'graph',
};

const toCanonicalTab = (tab: string | null | undefined): CanonicalTabId =>
  (tab && TAB_ALIASES[tab]) || 'bundle';

export function readMaterialsTabFromSearch(search: string): CanonicalTabId | null {
  const params = new URLSearchParams(search);
  const raw = params.get('tab') ?? params.get('view');
  return raw ? (TAB_ALIASES[raw] ?? null) : null;
}

export function writeMaterialsTabToUrl(tab: MaterialsAnyTabId, mode: 'replace' | 'push' = 'replace'): void {
  if (typeof window === 'undefined' || !window.history) return;
  const canonical = toCanonicalTab(tab);
  const current = new URL(window.location.href);
  current.searchParams.set('tab', canonical);
  const view = current.searchParams.get('view');
  if (view && TAB_ALIASES[view] && TAB_ALIASES[view] !== canonical) current.searchParams.delete('view');
  const nextUrl = `${current.pathname}${current.search}${current.hash}`;
  if (nextUrl === `${window.location.pathname}${window.location.search}${window.location.hash}`) return;
  window.history[mode === 'push' ? 'pushState' : 'replaceState'](window.history.state, '', nextUrl);
}

function TabIcon({ tab }: { readonly tab: CanonicalTabId }) {
  if (tab === 'graph') {
    return (
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="6" cy="12" r="2.5" /><circle cx="18" cy="6.5" r="2.5" /><circle cx="18" cy="17.5" r="2.5" />
        <path d="M8.3 10.9 15.7 7.6M8.3 13.1l7.4 3.3" />
      </svg>
    );
  }
  if (tab === 'bundle') return <Icon name="inbox" />;
  return <Icon name={tab === 'textbooks' ? 'book' : tab === 'papers' ? 'practice' : 'today'} />;
}

const TAB_OPTIONS: readonly ConnectedOption<CanonicalTabId>[] = MATERIALS_TABS.map(tab => ({
  value: tab.id,
  label: tab.label,
  icon: <TabIcon tab={tab.id} />,
}));

export function MaterialsSurface({
  activeTab: controlledTab, defaultTab = 'bundle', onTabChange, syncUrl = true, historyMode = 'replace',
  title = '材料', subtitle, headerAction, theme,
  renderBundle, renderGraph, renderTextbooks, renderPapers, renderOriginals, renderMemorize,
  bankProps, onCaptureMaterial, onNavigate,
}: MaterialsSurfaceExtendedProps) {
  const isControlled = controlledTab !== undefined;
  const resolveInitial = useCallback((): CanonicalTabId => {
    if (controlledTab) return toCanonicalTab(controlledTab);
    const fromUrl = syncUrl && typeof window !== 'undefined' ? readMaterialsTabFromSearch(window.location.search) : null;
    return toCanonicalTab(fromUrl ?? defaultTab);
  }, [controlledTab, defaultTab, syncUrl]);

  const [internalTab, setInternalTab] = useState<CanonicalTabId>(resolveInitial);
  const currentTab: CanonicalTabId = isControlled ? toCanonicalTab(controlledTab) : internalTab;
  const activeTriageId = useListNavigationMemory('materials', { triage: '' }).filters.triage || undefined;
  const [visited, setVisited] = useState<ReadonlySet<CanonicalTabId>>(() => new Set([currentTab]));
  const tabsShellRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setVisited(prev => (prev.has(currentTab) ? prev : new Set([...prev, currentTab])));
    const activeEl = tabsShellRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    activeEl?.scrollIntoView?.({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
  }, [currentTab]);

  useEffect(() => {
    if (!isControlled) setInternalTab(resolveInitial());
  }, [isControlled, resolveInitial]);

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

  const selectTab = useCallback((nextTab: CanonicalTabId) => {
    if (!isControlled) setInternalTab(nextTab);
    if (syncUrl) writeMaterialsTabToUrl(nextTab, historyMode);
    onTabChange?.(nextTab);
  }, [historyMode, isControlled, onTabChange, syncUrl],
  );

  const renderPanelContent = (tab: CanonicalTabId): ReactNode => {
    if (tab === 'bundle') {
      return renderBundle?.() ?? (
        <EmptyState icon={<TabIcon tab="bundle" />} title="概念打包视图待挂载" description="按概念一屏汇总活教材、母题与错题。" />
      );
    }
    if (tab === 'graph') {
      return (
        renderGraph?.() ?? (
          <EmptyState icon={<TabIcon tab="graph" />} title="知识图谱视图待挂载" description="按掌握状态查看概念与先修、易混关系。" />
        )
      );
    }
    if (tab === 'textbooks') return (
        <div className="mv2-stack">{renderTextbooks?.()}{renderOriginals?.()}</div>
      );
    if (tab === 'memorize') return <div className="mv2-stack">{renderMemorize?.()}</div>;
    return (
      <div className="mv2-papers-stack">
        {renderPapers?.()}
        <Disclosure variant="card" lazy defaultOpen={Boolean(activeTriageId)} summary="大包资料瘦身划题与排雷">
          <Suspense fallback={<LoadingIndicator label="正在加载大包划题…" />}><PacketTriageView triageId={activeTriageId} /></Suspense>
        </Disclosure>
        <div className="mv2-bank-section">
          <div className="mv2-slot-copy">
            <h2>错题与题库</h2>
            <p>错题回看与按母题折叠的题库，一处找齐。</p>
          </div>
          <QuestionBankTab {...(onNavigate ? { onNavigate } : {})} {...bankProps} />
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
          {headerAction ?? (onCaptureMaterial
            ? (
              <Button variant="tonal" icon={<Icon name="plus" />} onClick={onCaptureMaterial}>交入材料</Button>
            ) : (
              <Button variant="tonal" icon={<Icon name="plus" />} href="/intake" onNavigate={onNavigate}>导入文件</Button>))}
        </div>
      </header>

      <div className="mv2-tabs-shell" ref={tabsShellRef}>
        <ConnectedGroup options={TAB_OPTIONS} value={currentTab} onChange={selectTab} role="tablist" ariaLabel="材料分区" className="mv2-tabs-group" />
      </div>

      {MATERIALS_TABS.map(tab => {
        const id = tab.id as CanonicalTabId;
        if (!visited.has(id)) return null;
        return (
          <section key={id} role="tabpanel" id={`mv2-panel-${id}`} aria-label={tab.label} className="mv2-tabpanel" hidden={currentTab !== id}>
            {renderPanelContent(id)}
          </section>
        );
      })}
    </div>
  );
}
