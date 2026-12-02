import { useEffect, useState } from 'react';
import { Icon, type IconName } from '../icons';
import { handleSpaNavigation } from '../today-v2/shared';
import { CampaignModeCard } from './CampaignModeCard';
import { CalibrationAndPlaybooksCard } from './CalibrationAndPlaybooksCard';
import { GoalsPanel } from './GoalsPanel';
import { DataSovereigntyPanel } from './DataSovereigntyPanel';
import { ModelBudgetPanel } from './ModelBudgetPanel';
import { AboutUpdatesPanel } from './AboutUpdatesPanel';
import {
  ME_SECTIONS,
  sectionFromSearch,
  type MeSection,
  type MeSurfaceProps,
} from './types';

const sectionIcons: Record<MeSection, IconName> = {
  memory: 'book', goals: 'today', privacy: 'lock', models: 'activity', about: 'settings',
};

function sectionHref(section: MeSection) {
  return section === 'memory' ? '/me/memory' : `/me?section=${section}`;
}

function useSectionState(props: MeSurfaceProps) {
  const [internal, setInternal] = useState<MeSection>(() => sectionFromSearch(location.search));
  useEffect(() => {
    const sync = () => setInternal(sectionFromSearch(location.search));
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);
  return props.section ?? internal;
}

function MemoryPanel({ render }: { render?: (() => React.ReactNode) | undefined }) {
  return (
    <>
      {render ? render() : <p className="me-v2-empty-inline">暂时无法打开记忆网络。</p>}
    </>
  );
}

export function MeSurface(props: MeSurfaceProps) {
  const section = useSectionState(props);
  const active = ME_SECTIONS.find(item => item.id === section) ?? ME_SECTIONS[0]!;

  return (
    <div className="me-v2">
      {section !== 'memory' && <header className="me-v2-head">
        <h1>我</h1>
      </header>}
      <div className="me-v2-layout">
        <nav className="me-v2-tabs" aria-label="个人空间">
          {ME_SECTIONS.map(item => (
            <a key={item.id} href={sectionHref(item.id)} aria-current={item.id === section ? 'page' : undefined}
              onClick={event => handleSpaNavigation(event, sectionHref(item.id),
                props.onSectionChange ? () => props.onSectionChange?.(item.id) : props.onNavigate)}>
              <Icon name={sectionIcons[item.id]} />
              <span>{item.label}</span>
            </a>
          ))}
        </nav>
        <div className="me-v2-content">
          {section !== 'memory' && <p className="me-v2-hint">{active.hint}</p>}
          {section === 'memory' && (
            <div className="me-v2-stack">
              <MemoryPanel render={props.renderMemoryOverview} />
              <CalibrationAndPlaybooksCard />
            </div>
          )}
          {section === 'goals' && (
            <div className="me-v2-stack">
              <GoalsPanel library={props.library} onOpenGoalEditor={props.onOpenGoalEditor} />
              <CampaignModeCard
                recommendation={props.campaignRecommendation}
                onCampaignChange={props.onCampaignChange}
              />
              <section className="me-v2-card">
                <div className="me-v2-card-head">
                  <div>
                    <h2>学习背景</h2>
                    <p className="me-v2-card-sub">补充学段、考试节点和已有基础。</p>
                  </div>
                  <a className="me-v2-pill-button" href="/onboarding"
                    onClick={event => handleSpaNavigation(event, '/onboarding', props.onNavigate)}>更新学习背景</a>
                </div>
              </section>
            </div>
          )}
          {section === 'privacy' && (
            <DataSovereigntyPanel
              renderNotionSettings={props.renderNotionSettings}
              renderErasure={props.renderErasure}
              onNavigate={props.onNavigate}
            />
          )}
          {section === 'models' && (
            <ModelBudgetPanel
              settings={props.settings}
              onOpenSettings={props.onOpenSettings}
              onNavigate={props.onNavigate}
            />
          )}
          {section === 'about' && <AboutUpdatesPanel />}
        </div>
      </div>
    </div>
  );
}
