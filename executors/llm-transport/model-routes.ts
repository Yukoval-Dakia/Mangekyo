export const modelTasks = [
  'companion',
  'preparation',
  'diagnostic',
  'assessment',
  'vision',
  'authoring',
  'onboarding',
  'background',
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

export function turnTask(caseId: string, preparation: boolean): ModelTask {
  if (caseId !== 'companion' && caseId !== 'riding') return 'diagnostic';
  return preparation ? 'preparation' : 'companion';
}
