import type { ReactNode } from 'react';
import type { Settings } from '../api';
import type { Resource, Workspace } from '../workspace';

export type MeSection = 'memory' | 'goals' | 'privacy' | 'models' | 'about';

/** 宏观战役态 3 态枚举，精确对齐域 3 `modules/plan/campaign-and-micro.ts`。 */
export type CampaignMode = 'steady' | 'sprint' | 'decompress';

export type CampaignRecommendation = {
  readonly active?: CampaignMode | undefined;
  readonly recommended?: CampaignMode | undefined;
  readonly reason?: string | undefined;
  readonly daysToExam?: number | null | undefined;
  readonly manualOverride?: boolean | undefined;
};

export const ME_SECTIONS: readonly { id: MeSection; label: string; hint: string }[] = [
  { id: 'memory', label: '记忆网络', hint: '同伴记住的内容、来源和你可以改写的判断。' },
  { id: 'goals', label: '目标', hint: '你想学什么，以及用什么节奏继续。' },
  { id: 'privacy', label: '连接与隐私', hint: '决定材料如何使用，查看授权和删除进度。' },
  { id: 'models', label: '模型与能力', hint: '选择同伴模型，管理自动整理与备课。' },
  { id: 'about', label: '关于与更新', hint: '当前版本、更新进度与安全回退。' },
];

export function isMeSection(value: string | null | undefined): value is MeSection {
  return ME_SECTIONS.some(section => section.id === value);
}

export function sectionFromSearch(search: string): MeSection {
  const parsed = new URLSearchParams(search).get('section');
  // `/me?section=data` 是材料页「去授权用于学习」的深链，落到隐私页的学习记录授权。
  if (parsed === 'data') return 'privacy';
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

export type GoalsPanelProps = {
  library: Resource<Workspace>;
  onOpenGoalEditor?: (() => void) | undefined;
};

export type CampaignModeCardProps = {
  recommendation?: CampaignRecommendation | undefined;
  onCampaignChange?: ((mode: CampaignMode) => void) | undefined;
};

export type DataSovereigntyPanelProps = {
  onNavigate?: ((href: string) => void) | undefined;
  renderNotionSettings?: (() => ReactNode) | undefined;
  renderErasure?: (() => ReactNode) | undefined;
};

export type ModelBudgetPanelProps = {
  settings?: Settings | undefined;
  onOpenSettings?: (() => void) | undefined;
  onNavigate?: ((href: string) => void) | undefined;
};
