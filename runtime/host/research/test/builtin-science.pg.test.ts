import { vi } from 'vitest';
import { exercisePack } from './fixtures/builtin-pack.ts';

vi.hoisted(() => {
  vi.stubEnv('MANGEKYO_PACK_DIR', undefined);
  vi.stubEnv('MANGEKYO_PACK_DISCIPLINE', '物理');
});

exercisePack({
  id: 'zj-gaokao-physics-chem-bio', skill: 'model-check', template: 'ray-probe', slotId: 'axis', answer: { kind: 'selection', ids: ['b'] },
  preset: 'force', prompt: '写出大小为两牛顿的力，保留三位有效数字。', unit: 'N', miss: '3.00',
  event: 'attempt.submitted', check: '受力图', calculator: false,
});
