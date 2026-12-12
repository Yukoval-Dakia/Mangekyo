import { expect, it } from 'vitest';
import manage from './commands/manage-open-question.ts';
import { openQuestionType } from './views/open-question-values.ts';

it('keeps question content on archive and changes only requested fields on revision', async () => {
  const id = '01J00000000000000000000001';
  const createdAt = '2026-01-01T00:00:00.000Z';
  const now = '2026-01-02T00:00:00.000Z';
  const existing = { question: '为什么？', domain: '数学', notes: '旧', status: 'active', createdAt, updatedAt: createdAt };
  const current = { type: openQuestionType, value: existing, ref: { id, rev: 3 } };
  const ctx = { read: { fact: async () => current } } as unknown as Parameters<typeof manage.write>[0];
  const write = async (action: string, expectedRev = 3) => manage.write(ctx, manage.schema.parse({
    action, id, expectedRev, now, notes: '新', extra: 'ignored',
  }), undefined);
  const correct = { kind: 'correct', id, expectedRev: 3 };
  expect(await write('archive')).toEqual([{ ...correct, data: { ...existing, status: 'archived', updatedAt: now } }]);
  expect(await write('update')).toEqual([{ ...correct, data: { ...existing, notes: '新', updatedAt: now } }]);
  await expect(write('archive', 2)).rejects.toThrow('常伴问题版本已变化。');
  await expect(write('update', 2)).rejects.toThrow('常伴问题版本已变化。');
});
