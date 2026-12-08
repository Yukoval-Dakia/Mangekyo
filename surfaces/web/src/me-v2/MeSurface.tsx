import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Icon, type IconName } from '../icons';
import { CarePauseHiddenContext } from '../research';
import { Button, ConnectedGroup, SurfaceCard } from '../ui';
import { CampaignModeCard } from './CampaignModeCard';
import { CompanionPersonaCard } from './CompanionPersonaCard';
import { DataSovereigntyPanel } from './DataSovereigntyPanel';
import { GoalsPanel } from './GoalsPanel';
import { ME_SECTIONS, sectionFromSearch, type MeSection, type MeSurfaceProps } from './types';

const StrategicDirectorPanel = lazy(() =>
  import('./StrategicDirectorPanel').then(m => ({ default: m.StrategicDirectorPanel })));
const SECTION_ICONS: Record<MeSection, IconName> = { memory: 'book', goals: 'today', privacy: 'lock' };
const sectionHref = (section: MeSection) => (section === 'memory' ? '/me/memory' : `/me?section=${section}`);

export function MeSurface(props: MeSurfaceProps) {
  const [internal, setInternal] = useState<MeSection>(() => sectionFromSearch(location.search));
  const headRef = useRef<HTMLElement>(null);
  const search = typeof location !== 'undefined' ? location.search : '';

  useEffect(() => { setInternal(sectionFromSearch(location.search)); }, [search]);
  useEffect(() => {
    const sync = () => setInternal(sectionFromSearch(location.search));
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);

  const section = props.section ?? internal;
  const active = ME_SECTIONS.find(item => item.id === section) ?? ME_SECTIONS[0]!;

  useEffect(() => {
    const current = headRef.current?.querySelector<HTMLElement>('.me-v2-tabs [aria-current="page"]');
    if (typeof current?.scrollIntoView === 'function') {
      current.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    }
  }, [section]);

  return (
    <div className="me-v2">
      <header className="me-v2-head" ref={headRef}>
        <div>
          <h1>我</h1>
          <p className="me-v2-hint">{active.hint}</p>
        </div>
        <ConnectedGroup
          role="group" fill
          className="me-v2-tabs"
          ariaLabel="个人空间分区" value={section}
          onChange={next => { setInternal(next); props.onSectionChange?.(next); }}
          onNavigate={props.onSectionChange ? undefined : props.onNavigate}
          options={ME_SECTIONS.map(item => ({
            value: item.id, label: item.label, icon: <Icon name={SECTION_ICONS[item.id]} />, href: sectionHref(item.id),
          }))}
        />
      </header>

      <div className="me-v2-content">
        {section === 'memory' && (
          <div className="me-v2-stack" aria-label="学情与对账">
            <CompanionPersonaCard />
            {props.renderMemoryOverview
              ? props.renderMemoryOverview()
              : <p className="me-v2-empty-inline">暂时无法打开学情与记忆概览。</p>}
            <SurfaceCard as="section" className="me-v2-card" aria-label="长文打磨与随手灵感">
              <div className="me-v2-card-head">
                <div>
                  <h2>长文打磨与随手灵感</h2>
                  <p className="me-v2-card-sub">反复修改作文或代码草稿，或随手记下不计入复习计划的问题与灵感。</p>
                </div>
                <Button variant="tonal" href="/studio-critique" onNavigate={props.onNavigate}>打开</Button>
              </div>
            </SurfaceCard>
          </div>
        )}

        {section === 'goals' && (
          <div className="me-v2-stack">
            <GoalsPanel library={props.library} onOpenGoalEditor={props.onOpenGoalEditor} />
            <CampaignModeCard recommendation={props.campaignRecommendation} onCampaignChange={props.onCampaignChange} />
            <Suspense fallback={null}><StrategicDirectorPanel /></Suspense>
            <SurfaceCard as="section" className="me-v2-card">
              <div className="me-v2-card-head">
                <div>
                  <h2>学习背景</h2>
                  <p className="me-v2-card-sub">补充学段、考试日程和已有基础，随时可微调。</p>
                </div>
                <Button variant="tonal" href="/onboarding" onNavigate={props.onNavigate}>更新学习背景</Button>
              </div>
            </SurfaceCard>
          </div>
        )}

        {section === 'privacy' && (
          <CarePauseHiddenContext.Provider value={true}>
            <DataSovereigntyPanel
            settings={props.settings} onOpenSettings={props.onOpenSettings}
            renderNotionSettings={props.renderNotionSettings} renderErasure={props.renderErasure} onNavigate={props.onNavigate}
          />
          </CarePauseHiddenContext.Provider>
        )}
      </div>
    </div>
  );
}
