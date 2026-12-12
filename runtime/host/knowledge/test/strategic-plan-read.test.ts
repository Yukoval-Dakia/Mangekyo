import { expect, it, vi } from 'vitest';
import type { Db, ReadTransaction } from '@mangekyo/kernel/host-api';
import { materialType } from '@mangekyo/module-content/views/text-material';
import { textbookPageType } from '@mangekyo/module-content/views/asset-contract';
import { triagePolicyType } from '@mangekyo/module-plan/views/triage-policy';
import { studioLearner } from '../../core/identity.ts';
import { openStrategicAlignment } from '../strategic-alignment.ts';

const now = '2026-12-11T00:00:00Z';
const rows = [
  { id: 't2', type: triagePolicyType, data: { entries: [{ scopeId: '光学', tier: 'parked' }] } },
  { id: 'p2', type: textbookPageType, data: { title: '下章' } },
  { id: 'new', type: materialType, data: { title: '较新名称', chapterId: '本章', savedAt: now } },
  { id: 'p1', type: textbookPageType, data: { title: '本章' } },
  { id: 't1', type: triagePolicyType, data: { entries: [{ scopeId: '力学', tier: 'capped' }] } },
  { id: 'old', type: materialType, data: { title: '较旧名称', chapterId: '本章', savedAt: now } },
];
const reads: string[][] = [];
function readRows(_tx: unknown, query: { types: string[]; purpose?: string; order: string }) {
  expect(query.order).toBe('changed_desc');
  const matches = rows.filter(row => query.types.includes(row.type));
  if (matches.length) {
    expect(query.purpose).toBe('storage');
    reads.push(query.types);
  }
  return matches;
}
vi.mock('@mangekyo/kernel/host-api', async importOriginal => ({
  ...await importOriginal<typeof import('@mangekyo/kernel/host-api')>(),
  readCurrentValueDerivations: async () => [],
  listLiveFactRows: async (...args: Parameters<typeof readRows>) => readRows(...args),
}));

it('校园脉冲保留授权读取的章节和材料各自顺序，教材页不重复计入交入量', async () => {
  reads.length = 0;
  const service = openStrategicAlignment({} as Db);
  const snapshot = await service.getAlignmentInTx({ learner: studioLearner } as ReadTransaction, undefined, now);
  expect(snapshot.schoolPulse).toMatchObject({
    activeChapterId: '本章', nextChapterId: '下章',
    relievedChapters: [{ chapterId: '本章', hitsLast5d: 2, label: '较新名称' }],
  });
  expect(snapshot.strategicBlankScopeIds).toEqual(['光学']);
  expect(reads).toHaveLength(1);
  expect(reads.flat()).toEqual(expect.arrayContaining([materialType, textbookPageType, triagePolicyType]));
});

it('只查战略留白时只读当前授权的分层规则，保留最近修订优先级', async () => {
  reads.length = 0;
  const service = openStrategicAlignment({} as Db);
  const scopes = await service.readStrategicBlankScopes({ learner: studioLearner } as ReadTransaction);
  expect([...scopes]).toEqual(['光学']);
  expect(reads).toEqual([[triagePolicyType]]);
});
