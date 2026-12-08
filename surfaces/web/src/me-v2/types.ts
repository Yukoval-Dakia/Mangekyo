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
  { id: 'memory', label: '学情进展', hint: '掌握度总览、真实成长镜与经实证对你有效的讲法。' },
  { id: 'goals', label: '目标与教研团', hint: '学习目标、备考节奏、教研团待审提议与 AI 透明度。' },
  { id: 'privacy', label: '偏好与隐私', hint: '同伴表达风格、数据主权、永久删除与模型配置。' },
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
  'settings' | 'onOpenSettings' | 'onNavigate' | 'renderErasure'
>;
export type ModelBudgetPanelProps = Pick<MeSurfaceProps, 'settings' | 'onOpenSettings' | 'onNavigate'>;
export type RhythmPanelProps = Pick<MeSurfaceProps, 'campaignRecommendation' | 'onCampaignChange'>;
