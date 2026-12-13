import { expect, it } from 'vitest';
import {
  assertCuriosityWildernessPure, filterOutCuriosityFacts, isCuriosityIsolated, selectCuriosityEcho,
} from './curiosity-isolation.ts';

const createdAt = '2026-03-01T00:00:00.000Z';
const question = { id: 'a', createdAt, rev: 3, question: '为什么复数乘法能表示向量旋转？', status: 'active' as const };
const context = { keywords: ['第一章复数乘法的几何意义', '其他主题', '微积分'], nowIso: '2026-03-08T00:00:00.000Z' };
const note = assertCuriosityWildernessPure({ id: 'b', createdAt, topic: '微积分基本定理', excerpt: 'Definite integral' });

it('matches embedded Chinese concepts and English words, retaining only an isolated question or legacy note', () => {
  const echo = selectCuriosityEcho([note, question], context)!;
  expect(echo).toMatchObject({ noteId: 'a', rev: 3, sourceKind: 'open_question', ageDays: 7 });
  expect(echo.prompt.split('\n')).toHaveLength(2);
  expect(isCuriosityIsolated(echo)).toBe(true);
  expect(filterOutCuriosityFacts([echo])).toEqual([]);
  const old = { ...question, status: 'open' as const };
  const withoutStatus = { id: question.id, createdAt, question: question.question };
  expect(selectCuriosityEcho([withoutStatus], context)?.noteId).toBe('a');
  expect(selectCuriosityEcho([{ ...withoutStatus, archivedAt: createdAt }], context)).toBeNull();
  expect(selectCuriosityEcho([old], { ...context, keywords: ['向量旋转'] })?.noteId).toBe('a');
  for (const keywords of [['重访微积分基本定理'], ['INTEGRAL']]) {
    const candidate = selectCuriosityEcho([note], { ...context, keywords });
    expect(candidate).toMatchObject({ sourceKind: 'legacy_note', noteId: 'b' });
    expect(candidate).not.toHaveProperty('rev');
  }
  expect(selectCuriosityEcho([note], { ...context, keywords: ['finite'] })).toBeNull();
  const english = { ...question, question: 'Why use Euler angles?' };
  expect(selectCuriosityEcho([english], { ...context, keywords: ['Euler'] })?.noteId).toBe('a');
});

it('mutes young, archived, unrelated and contaminated entries, and respects exact quiet-period boundaries', () => {
  for (const guard of [
    { nowIso: '2026-03-07T23:59:59.999Z' }, { hoursToNearestExam: 48 }, { hoursToNearestExam: 0 },
    { lastEchoAtIso: '2026-02-22T00:00:00.001Z' }, { carePaused: true }, { keywords: [] }, { keywords: ['牛顿力学'] },
    { keywords: ['为什么光会折射'] },
  ]) expect(selectCuriosityEcho([question], { ...context, ...guard })).toBeNull();
  expect(selectCuriosityEcho([question], {
    ...context, lastEchoAtIso: '2026-02-22T00:00:00.000Z', hoursToNearestExam: 48.01,
  })).not.toBeNull();
  expect(selectCuriosityEcho([{ ...question, status: 'archived' }], context)).toBeNull();
  expect(selectCuriosityEcho([{ ...question, purpose: ['teaching'] }], context)).toBeNull();
  for (const field of ['score', 'grade', 'mastery', 'dueAt', 'overdue', 'drill', 'quiz', 'retentionScore']) {
    const dirty = { ...question, [field]: 0 };
    expect(selectCuriosityEcho([dirty], context)).toBeNull();
  }
});
