import { lazy, Suspense, useEffect, useState } from 'react';
import { Icon, type IconName } from '../icons';
import { Button, ConnectedGroup, SurfaceCard } from '../ui';
import { CampaignModeCard } from './CampaignModeCard';
import { CompanionPersonaCard } from './CompanionPersonaCard';
import { GoalsPanel } from './GoalsPanel';
import { DataSovereigntyPanel } from './DataSovereigntyPanel';
import { ME_SECTIONS, sectionFromSearch, type MeSection, type MeSurfaceProps } from './types';

const StrategicDirectorPanel = lazy(() =>
  import('./StrategicDirectorPanel').then(m => ({ default: m.StrategicDirectorPanel })),
);

const sectionIcons: Record<MeSection, IconName> = {
  memory: 'book',
  goals: 'today',
  privacy: 'lock',
};

function sectionHref(section: MeSection) {
  return section === 'memory' ? '/me/memory' : `/me?section=${section}`;
}

export function MeSurface(props: MeSurfaceProps) {
  const [internal, setInternal] = useState<MeSection>(() => sectionFromSearch(location.search));
  const search = typeof location !== 'undefined' ? location.search : '';

  useEffect(() => {
    setInternal(sectionFromSearch(location.search));
  }, [search]);

  useEffect(() => {
    const sync = () => setInternal(sectionFromSearch(location.search));
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);

  const section = props.section ?? internal;
  const active = ME_SECTIONS.find(item => item.id === section) ?? ME_SECTIONS[0]!;

  function selectSection(next: MeSection) {
    setInternal(next);
    props.onSectionChange?.(next);
  }

  return (
    <div className="me-v2">
      <header className="me-v2-head">
        <div>
          <h1>我</h1>
          <p className="me-v2-hint">{active.hint}</p>
        </div>
        <ConnectedGroup
          role="group"
          fill
          ariaLabel="个人空间分区"
          value={section}
          onChange={selectSection}
          onNavigate={props.onSectionChange ? undefined : props.onNavigate}
          options={ME_SECTIONS.map(item => ({
            value: item.id,
            label: item.label,
            icon: <Icon name={sectionIcons[item.id]} />,
            href: sectionHref(item.id),
          }))}
        />
      </header>

      <div className="me-v2-content">
        {section === 'memory' && (
          <div className="me-v2-stack">
            <CompanionPersonaCard />
            {props.renderMemoryOverview
              ? props.renderMemoryOverview()
              : <p className="me-v2-empty-inline">暂时无法打开学情与记忆概览。</p>}
            <SurfaceCard as="section" className="me-v2-card" aria-label="作品精修与好奇心旷野">
              <div className="me-v2-card-head">
                <div>
                  <h2>作品精修与好奇心旷野</h2>
                  <p className="me-v2-card-sub">写作与代码多稿打磨、零评分探索与未竟问题抽屉，与考核账本隔离。</p>
                </div>
                <Button variant="tonal" href="/studio-critique" onNavigate={props.onNavigate}>进入精修与旷野</Button>
              </div>
            </SurfaceCard>
          </div>
        )}

        {section === 'goals' && (
          <div className="me-v2-stack">
            <GoalsPanel library={props.library} onOpenGoalEditor={props.onOpenGoalEditor} />
            <CampaignModeCard
              recommendation={props.campaignRecommendation}
              onCampaignChange={props.onCampaignChange}
            />
            <Suspense fallback={null}><StrategicDirectorPanel /></Suspense>
            <SurfaceCard as="section" className="me-v2-card">
              <div className="me-v2-card-head">
                <div>
                  <h2>学习背景</h2>
                  <p className="me-v2-card-sub">补充学段、考试日程和已有基础，随时可微调。</p>
                </div>
                <Button variant="tonal" href="/onboarding" onNavigate={props.onNavigate}>
                  更新学习背景
                </Button>
              </div>
            </SurfaceCard>
          </div>
        )}

        {section === 'privacy' && (
          <DataSovereigntyPanel
            settings={props.settings}
            onOpenSettings={props.onOpenSettings}
            renderNotionSettings={props.renderNotionSettings}
            renderErasure={props.renderErasure}
            onNavigate={props.onNavigate}
          />
        )}
      </div>
    </div>
  );
}
