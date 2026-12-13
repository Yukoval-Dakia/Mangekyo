import { expect, it, vi } from 'vitest';
import type { Db, ReadTransaction } from '@mangekyo/kernel/host-api';
import { intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { materialType } from '@mangekyo/module-content/views/text-material';
import { assetType, textbookPageType } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { triagePolicyType } from '@mangekyo/module-plan/views/triage-policy';
import { studioLearner } from '../../core/identity.ts';
import { openStrategicAlignment } from '../strategic-alignment.ts';

const now = '2026-12-11T00:00:00Z';
const board = (materialId: string) => ({
  id: 'photo-' + materialId, type: intakeFactType, data: {
    materialId, original: { mediaType: 'image/jpeg' }, extraction: { drafts: { schoolScene: 'blackboard', chapterId: '本章' } },
  },
});
const rows = [
  board('old'), board('new'),
  { id: 't2', type: triagePolicyType, data: { entries: [{ scopeId: '光学', tier: 'parked' }] } },
  { id: 'p2', type: textbookPageType, data: { title: '下章' } },
  { id: 'new', type: materialType, data: { title: '较新名称', savedAt: now } },
  { id: 'p1', type: textbookPageType, data: { title: '本章' } },
  { id: 't1', type: triagePolicyType, data: { entries: [{ scopeId: '力学', tier: 'capped' }] } },
  { id: 'old', type: materialType, data: { title: '较旧名称', savedAt: now } },
  { id: 'current', type: assetType, data: { title: '本章' } },
  { id: 'next', type: assetType, data: { title: '下章' } },
  { id: 'extra', type: assetType, data: { title: '额外先修' } },
  { id: 'edge', type: knowledgeEdgeType, data: { kind: 'prerequisite', fromId: 'extra', to: { id: 'next' } } },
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
  readCurrentValueDerivations: async (_tx: unknown, slot: string) => {
    const value = slot === 'learner.cognition'
      ? { beliefs_v2: [{ kc_id: 'current', state: 'observed', r_now: 0.6 }, { kc_id: 'next', state: 'observed', r_now: 0.1 }] }
      : { estimate: { kind: 'probabilistic', bucket: { kcId: 'extra' }, probability: 0.3 } };
    return [{ value: { value } }];
  },
  listLiveFactRows: async (...args: Parameters<typeof readRows>) => readRows(...args),
}));

it('校园脉冲保留授权读取的章节和材料各自顺序，教材页不重复计入交入量', async () => {
  reads.length = 0;
  const service = openStrategicAlignment({} as Db);
  const snapshot = await service.getAlignmentInTx({ learner: studioLearner } as ReadTransaction, undefined, now);
  expect(snapshot.schoolPulse).toMatchObject({
    activeChapterId: '本章', nextChapterId: '下章',
    relievedChapters: [{ chapterId: '本章', hitsLast5d: 2, label: '较新名称' }],
    lookaheadPaving: [
      { conceptId: 'extra', label: '额外先修', upcomingChapterId: '下章' },
      { conceptId: 'current', label: '本章', upcomingChapterId: '下章' },
    ],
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
