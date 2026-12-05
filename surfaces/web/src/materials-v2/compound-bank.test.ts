import { expect, it } from 'vitest';
import { normalizeBankQuestions } from './archetype-adapter.ts';

it('carries ordered ready practice refs onto the normalized compound and drops malformed ones', () => {
  const malformed = { id: 'bad', rev: 4 };
  Reflect.deleteProperty(malformed, 'rev');
  const [compound, flat] = normalizeBankQuestions([
    { id: '01KFS4AAA00000000000000009', rev: 1, title: '秋夜', prompt: '阅读下面的文字。', status: 'draft', teachingAuthorized: true,
      compound: { key: 'p:1', partCount: 3, readyCount: 2, practiceRefs: [{ id: '01KFS4AAA00000000000000001', rev: 4 }, malformed, { id: '01KFS4AAA00000000000000002', rev: 4 }] },
      structure: { version: 'question-structure@1', summary: '两株树', prompt: '阅读下面的文字。', material: null, blocks: [], parts: [] } },
    { id: '01KFS4AAA00000000000000003', rev: 1, title: '单题', prompt: '求值', status: 'release_ready', teachingAuthorized: true },
  ]);
  expect(compound!.compound).toEqual({
    key: 'p:1', partCount: 3, readyCount: 2,
    practiceRefs: [{ id: '01KFS4AAA00000000000000001', rev: 4 }, { id: '01KFS4AAA00000000000000002', rev: 4 }],
  });
  expect(compound!.summary).toBe('两株树');
  expect(compound!.structure?.parts).toEqual([]);
  expect(flat!.compound).toBeUndefined();
});

it('keeps a compound with zero ready parts so the card can say the children are pending', () => {
  const [row] = normalizeBankQuestions([
    { id: '01KFS4AAA00000000000000009', rev: 1, title: '秋夜', prompt: '', status: 'draft',
      compound: { key: 'p:1', partCount: 2 }, structure: null },
  ]);
  expect(row!.compound).toEqual({ key: 'p:1', partCount: 2, readyCount: 0, practiceRefs: [] });
  expect(row!.structure).toBeUndefined();
});
