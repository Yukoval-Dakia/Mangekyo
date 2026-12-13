import type { ModelTaskKey, Settings } from './api';
export type McpGrant = { id: string; url: string; allowedTools: string[] };
export type Route = { accountRevision?: string; providerId: string; model: string; protocol: string; baseUrl: string; reasoningEffort: string };

export function selectedRoute(settings?: Settings): Route | undefined {
  return settings && {
    providerId: settings.activeProviderId,
    model: settings.model,
    protocol: settings.protocol,
    baseUrl: settings.baseUrl,
    reasoningEffort: settings.reasoningEffort,
  };
}

export const taskLabels: Record<ModelTaskKey, string> = {
  companion: '同伴对话',
  preparation: '材料备课',
  diagnostic: '诊断教学',
  assessment: '试卷批改',
  vision: '拍卷识图',
  authoring: '出题与活教材',
  onboarding: '初次学习计划',
  background: '后台整理',
};

export const taskDescriptions: Record<ModelTaskKey, string> = {
  companion: '日常答疑、概念讲解与互动课堂',
  preparation: '读懂讲义并生成配套讲义与小练',
  diagnostic: '错因定位与针对性追问',
  assessment: '主观题 Rubric 评分与作答诊断',
  vision: '拍照/PDF 试卷视觉识别与公式录入',
  authoring: 'AI 补缺出题、变式题与活教材撰写',
  onboarding: '学情画像分析、考历核查与初始方案',
  background: '后台记忆提取与知识库巡检维护',
};

export type ModelTask = ModelTaskKey;

export function forTask(settings: Settings, task: ModelTask): Settings {
  const id = settings.routes?.[task];
  const profile = id && settings.providers.find(item => item.id === id);
  const effort = settings.routeEfforts?.[task];
  if (profile) {
    return {
      ...settings,
      ...profile,
      activeProviderId: profile.id,
      localZeroCost: profile.localZeroCost === true,
      ...(effort ? { reasoningEffort: effort } : {}),
    };
  }
  return effort ? { ...settings, reasoningEffort: effort } : settings;
}

export function chatRoute(settings: Settings, task: 'preparation' | 'companion'): Route | undefined {
  const assigned = settings.routes?.[task];
  const profile = assigned ? settings.providers.find(item => item.id === assigned) : settings;
  if (!profile) return;
  const { protocol, baseUrl, model, accountRevision } = profile;
  const reasoningEffort = settings.routeEfforts?.[task] ?? profile.reasoningEffort;
  const providerId = assigned || settings.activeProviderId;
  if (![providerId, protocol, baseUrl, model, reasoningEffort].every(value => typeof value === 'string' && value.trim())) return;
  const route = { providerId, protocol, baseUrl, model, reasoningEffort };
  if (accountRevision === undefined) {
    if (settings.accountRevision === undefined && settings.providers.every(item => item.accountRevision === undefined)) return route;
    return;
  }
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(accountRevision)) return;
  return { ...route, accountRevision };
}
