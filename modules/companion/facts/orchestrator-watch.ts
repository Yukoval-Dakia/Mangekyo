import { defineFact } from '@mangekyo/kernel';
import { parseWatchCore } from './research/watch.ts';
import { requireObj } from './shared/values.ts';

function orchestratorWatch(value: unknown) {
  const raw = requireObj(value, '观察登记格式无效。');
  if (raw.status !== 'pending' && raw.status !== 'fired' && raw.status !== 'cancelled') throw new Error('观察登记状态无效。');
  return { ...parseWatchCore(raw), status: raw.status, watchVersion: 1 } as const;
}

export default defineFact({ type: 'companion.orchestratorWatch', schema: { parse: orchestratorWatch } });
