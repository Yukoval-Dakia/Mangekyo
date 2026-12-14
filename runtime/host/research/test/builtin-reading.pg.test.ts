import { vi } from 'vitest';
import { exercisePack } from './fixtures/builtin-pack.ts';

vi.hoisted(() => {
  vi.stubEnv('MANGEKYO_PACK_DIR', undefined);
  vi.stubEnv('MANGEKYO_PACK_DISCIPLINE', 'research-reading');
});

exercisePack({
  id: 'academic-paper-reading', skill: 'three-passes', template: 'claim-probe', slotId: 'claim', answer: '乙',
  preset: 'sample-count', prompt: '访谈三人，一人退出。最终分析了几人？', unit: null, miss: '3',
  event: 'source.ingested', check: '核心主张', calculator: true,
});
