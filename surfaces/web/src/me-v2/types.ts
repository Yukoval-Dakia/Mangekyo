import type { ReactNode } from 'react';
import type { Settings } from '../api';
import type { Resource, Workspace } from '../workspace';

export type MeSection = 'memory' | 'goals' | 'privacy';
export type CampaignMode = 'steady' | 'sprint' | 'decompress';

export type CampaignRecommendation = {
  readonly active?: CampaignMode | undefined;
  readonly recommended?: CampaignMode | undefined;
  readonly reason?: string | undefined;
  readonly daysToExam?: number | null | undefined;
  readonly manualOverride?: boolean | undefined;
};

export const ME_SECTIONS: readonly { id: MeSection; label: string; hint: string }[] = [
  { id: 'memory', label: '学情与对账', hint: 'AI 预测校准成绩单、实测/推估脉络原位反驳、静默成长镜与有效教法。' },
  { id: 'goals', label: '目标与节奏', hint: '当前学习目标、备考节奏与学习背景。' },
  { id: 'privacy', label: '控制与隐私', hint: '安心暂停、数据用途、模型配置、外部连接器与版本更新。' },
];

export const isMeSection = (value: string | null | undefined): value is MeSection =>
  ME_SECTIONS.some(section => section.id === value);

export function sectionFromSearch(search: string): MeSection {
  const params = new URLSearchParams(search);
  const parsed = params.get('section');
  if (params.has('connector') || params.has('notion') || ['data', 'models', 'settings', 'about'].includes(parsed ?? '')) {
    return 'privacy';
  }
  return isMeSection(parsed) ? parsed : 'memory';
}

export type MeSurfaceProps = {
  section?: MeSection;
  onSectionChange?: (section: MeSection) => void;
  library: Resource<Workspace>;
  settings?: Settings | undefined;
  onNavigate?: ((href: string) => void) | undefined;
  onOpenGoalEditor?: (() => void) | undefined;
  onOpenSettings?: (() => void) | undefined;
  renderMemoryOverview?: (() => ReactNode) | undefined;
  renderNotionSettings?: (() => ReactNode) | undefined;
  renderErasure?: (() => ReactNode) | undefined;
  campaignRecommendation?: CampaignRecommendation | undefined;
  onCampaignChange?: ((mode: CampaignMode) => void) | undefined;
};

export type GoalsPanelProps = Pick<MeSurfaceProps, 'library' | 'onOpenGoalEditor'>;
export type CampaignModeCardProps = {
  recommendation?: CampaignRecommendation | undefined;
  onCampaignChange?: ((mode: CampaignMode) => void) | undefined;
};
export type DataSovereigntyPanelProps = Pick<
  MeSurfaceProps,
  'settings' | 'onOpenSettings' | 'onNavigate' | 'renderNotionSettings' | 'renderErasure'
>;
export type ModelBudgetPanelProps = Pick<MeSurfaceProps, 'settings' | 'onOpenSettings' | 'onNavigate'>;
