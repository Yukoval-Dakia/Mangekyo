export const modelTasks = [
  'companion',
  'preparation',
  'diagnostic',
  'assessment',
  'vision',
  'authoring',
  'onboarding',
  'background',
  'tts',
] as const;

export type ModelTask = typeof modelTasks[number];
export type ModelRoutes = Partial<Record<ModelTask, string>>;
export type ModelRouteEfforts = Partial<Record<ModelTask, string>>;

const effortPattern = /^[a-z][a-z0-9._-]{0,31}$/i;

export function readModelRoutes(value: unknown, providers: readonly { id: string }[]): ModelRoutes {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('任务模型配置无效。');
  const result: ModelRoutes = {};
  for (const [task, id] of Object.entries(value)) {
    if (!modelTasks.some(item => item === task) || typeof id !== 'string' || !providers.some(p => p.id === id)) {
      throw new Error('任务使用的模型配置不存在。');
    }
    result[task as ModelTask] = id;
  }
  return result;
}

export function readModelRouteEfforts(value: unknown): ModelRouteEfforts {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('任务思考等级配置无效。');
  const result: ModelRouteEfforts = {};
  for (const [task, effort] of Object.entries(value)) {
    if (!modelTasks.some(item => item === task)) throw new Error('任务思考等级配置无效。');
    if (typeof effort !== 'string' || !effortPattern.test(effort)) throw new Error('任务思考等级格式无效。');
    result[task as ModelTask] = effort;
  }
  return result;
}

/**
 * Learner-authorized fallback chains per task. Each entry is an ordered list of
 * saved ProviderProfile ids (max 2 hops) consulted only when the primary route
 * fails; an absent chain forbids any silent model switch.
 */
export type ModelFallbackRoutes = Partial<Record<ModelTask, readonly string[]>>;

export function readModelFallbackRoutes(value: unknown, providers: readonly { id: string }[]): ModelFallbackRoutes {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('备用模型配置无效。');
  const result: ModelFallbackRoutes = {};
  for (const [task, chain] of Object.entries(value)) {
    if (!modelTasks.some(item => item === task) || !Array.isArray(chain) || chain.length > 2) {
      throw new Error('任务备用模型配置无效。');
    }
    const ids: string[] = [];
    for (const id of chain) {
      if (typeof id !== 'string' || !providers.some(p => p.id === id) || ids.includes(id)) {
        throw new Error('任务备用模型配置引用的模型配置不存在。');
      }
      ids.push(id);
    }
    if (ids.length) result[task as ModelTask] = ids;
  }
  return result;
}

export function turnTask(caseId: string, preparation: boolean): ModelTask {
  if (caseId !== 'companion' && caseId !== 'riding') return 'diagnostic';
  return preparation ? 'preparation' : 'companion';
}
