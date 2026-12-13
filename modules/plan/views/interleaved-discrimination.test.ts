import { expect, it } from 'vitest';
import {
  buildInterleavedDiscriminationPack, interleavedQuiet,
  type InterleavedContext, type InterleavedConcept, type InterleavedQuestion,
} from './interleaved-discrimination.ts';

const purpose = ['storage', 'teaching'];
const context: InterleavedContext = {
  day: '2026-12-11', now: '2026-12-11T12:00:00Z', rules: [], mode: null, daysToExam: null,
  carePaused: false, lightDay: false, restDay: false, returned: false, activityDays: [],
};
const concept: InterleavedConcept = {
  id: 'a', subject: '数学', beliefState: 'observed', purpose, stabilityDays: 5, lastAttemptAt: null,
};
const other = { ...concept, id: 'b', stabilityDays: 1, lastAttemptAt: '2026-12-06T12:00:00Z' };
const edge = { kind: 'confusable', from: 'a', to: 'b', purpose, scope: '比较相邻两项' };
const question: InterleavedQuestion = {
  conceptId: 'a', questionId: 'first', chapterTitle: '等差数列', prompt: '相邻项差为 2', strategy: '作差', purpose,
  discriminator: { term: '差', before: '差恒定', change: '换成比', after: ['恒定', '变化'] },
};
const second = {
  ...question, conceptId: 'b', questionId: 'second', chapterTitle: '等比数列', prompt: '相邻项比为 2', strategy: '作商',
  discriminator: { ...question.discriminator, term: '比', before: '比恒定', change: '换成差' },
};
const base = { context, concepts: [concept, other], edges: [edge], questions: [question, second] };
const pack = (change: Partial<Parameters<typeof buildInterleavedDiscriminationPack>[0]>) =>
  buildInterleavedDiscriminationPack({ ...base, ...change });

it('两侧各自跨周，恰好五天可选，大题库仍只出一对', () => {
  const extras = Array.from({ length: 20 }, (_, i) => ({ ...question, questionId: String(i) }));
  expect(pack({ questions: [...base.questions, ...extras] })).toMatchObject({
    focus: 'strategy_selection', minutes: 3, items: [question, second],
  });
  for (const change of [{ subject: '物理' }, { subject: '' }, { stabilityDays: 4.99 }, { beliefState: 'prior_belief' as const }])
    expect(pack({ concepts: [{ ...concept, ...change }, other] })).toBeNull();
  expect(pack({ concepts: [concept, { ...other, lastAttemptAt: '2026-12-06T12:00:01Z' }] })).toBeNull();
  expect(pack({ concepts: [concept] })).toBeNull();
});

it('无边、对比边、自环、重复题和无有效辨别条件的题均不拼包', () => {
  expect(pack({ edges: [] })).toBeNull();
  for (const change of [{ kind: 'contrasts_with' }, { kind: 'confuses_with' }, { to: 'a' }])
    expect(pack({ edges: [{ ...edge, ...change }] })).toBeNull();
  expect(pack({ questions: [second] })).toBeNull();
  for (const change of [{ chapterTitle: '' }, { strategy: second.strategy }, { questionId: second.questionId },
    { discriminator: { ...question.discriminator, term: ' ' } }, { discriminator: { ...question.discriminator, after: ['a', 'a'] } }])
    expect(pack({ questions: [{ ...question, ...change }, second] })).toBeNull();
});

it('冷却按连续七天计算，跨日和换学科都不能提前放行', () => {
  expect(pack({ context: { ...context, lastInterleavedAt: '2026-12-04T12:00:01Z' } })).toBeNull();
  expect(pack({ context: { ...context, lastInterleavedAt: '2026-12-04T12:00:00Z' } })).not.toBeNull();
});

it('考试、轻托、漫游、休息、关怀暂停和长假后整个首周静默', () => {
  const cases: Partial<InterleavedContext>[] = [
    { daysToExam: 2 }, { daysToExam: 0 }, { lightDay: true }, { mode: 'roam' }, { carePaused: true },
    { returned: true }, { restDay: true }, { activityDays: ['2026-11-25', '2026-12-05', '2026-12-10'] },
    { rules: [{ kind: 'session', date: context.day, minutes: 10, condition: 'tired', expiresAt: '2026-12-11T13:00:00Z' }] },
    { rules: [{ kind: 'rest', date: context.day }] }, { rules: [{ kind: 'roam', date: context.day }] },
  ];
  for (const change of cases) expect(pack({ context: { ...context, ...change } })).toBeNull();
  expect(interleavedQuiet({ ...context, daysToExam: 3, activityDays: ['2026-11-25', '2026-12-04'] })).toBe(false);
});

it('D06 拒绝无授权、撤权和混入私密用途的任一侧事实或边', () => {
  for (const purpose of [[], ['storage'], ...['save_only', 'turn_only', 'ephemeral_24h'].map(p => ['teaching', p])]) {
    expect(pack({ concepts: [concept, { ...other, purpose }] })).toBeNull();
    expect(pack({ edges: [{ ...edge, purpose }] })).toBeNull();
    expect(pack({ questions: [{ ...question, purpose }, second] })).toBeNull();
  }
});
