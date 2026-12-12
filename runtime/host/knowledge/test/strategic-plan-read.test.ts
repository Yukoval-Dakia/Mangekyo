import { expect, it, vi } from 'vitest';
import type { Db, ReadTransaction } from '@mangekyo/kernel/host-api';
import { materialType } from '@mangekyo/module-content/views/text-material';
import { textbookPageType } from '@mangekyo/module-content/views/asset-contract';
import { studioLearner } from '../../core/identity.ts';
import { openStrategicAlignment } from '../strategic-alignment.ts';

const now = '2026-12-11T00:00:00Z';
const rows = [
  { id: 'p2', type: textbookPageType, data: { title: '下章' } },
  { id: 'new', type: materialType, data: { title: '较新名称', chapterId: '本章', savedAt: now } },
  { id: 'p1', type: textbookPageType, data: { title: '本章' } },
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
  listFactIds: async (...args: Parameters<typeof readRows>) => readRows(...args).map(r => r.id),
  listLiveFactRows: async (...args: Parameters<typeof readRows>) => readRows(...args),
}));

it('校园脉冲保留授权读取的章节和材料各自顺序，教材页不重复计入交入量', async () => {
  const service = openStrategicAlignment({} as Db);
  const snapshot = await service.getAlignmentInTx({ learner: studioLearner } as ReadTransaction, undefined, now);
  expect(snapshot.schoolPulse).toMatchObject({
    activeChapterId: '本章', nextChapterId: '下章',
    relievedChapters: [{ chapterId: '本章', hitsLast5d: 2, label: '较新名称' }],
  });
  expect(reads).toHaveLength(1);
  expect(reads.flat()).toEqual(expect.arrayContaining([materialType, textbookPageType]));
});
