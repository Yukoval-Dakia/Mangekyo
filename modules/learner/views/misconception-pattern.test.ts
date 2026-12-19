import { expect, it } from 'vitest';
import {
  FactNotFoundError, FactReadDeniedError, factId, stableId, type FactId, type FactSnapshot, type ReadContext,
  type Revision, type Tick,
} from '@mangekyo/kernel';
import { effectiveMisconceptionPatternPurposes, isMisconceptionFactHeld } from './misconception-pattern.ts';

const id = (key: string) => factId(stableId('test-misconception-purpose', key));
const snapshot = (
  snapshotId: ReturnType<typeof factId>, type: string, value: unknown, purpose: string[],
): FactSnapshot => ({
  ref: { learner: id('learner') as never, id: snapshotId, rev: 1 as never },
  type, accessEpoch: '0' as never, value, purpose,
} as FactSnapshot);

it('MAN-644 用途计算受父作答、turnUses 与暂缓约束且读取拒绝 fail-closed', async () => {
  const conceptId = id('concept');
  const attemptId = id('attempt');
  const correctionId = id('correction');
  const turnId = id('turn');
  const allUses = ['storage', 'teaching', 'background-research'];
  const facts = new Map([
    [conceptId, snapshot(conceptId, 'content.asset', { kind: 'concept', merged_into: null }, allUses)],
    [attemptId, snapshot(attemptId, 'activity.workbookAttempt', {
      paper: { questions: [{ id: 'q1', conceptIds: [conceptId] }] },
    }, ['storage', 'teaching'])],
    [correctionId, snapshot(correctionId, 'activity.workbookCorrection', {
      attempt: { id: attemptId }, itemId: 'q1',
    }, allUses)],
    [turnId, snapshot(turnId, 'activity.studyTurn', {
      currentObject: { id: attemptId, itemId: 'q1' },
    }, allUses)],
  ]);
  const reader = (held: boolean) => ({
    fact: async (target: FactId) => {
      if (held && target === factId(stableId('memory-hold', attemptId))) {
        return snapshot(target, 'companion.memoryHold', { target: attemptId, held: true }, ['storage']);
      }
      const fact = facts.get(target);
      if (!fact) throw new FactNotFoundError(target);
      return fact;
    },
  }) as Pick<ReadContext, 'fact'>;
  const source = (id: FactId, origin = 'activity.workbookCorrection') =>
    ({ id, rev: 1 as Revision, accessEpoch: '0' as Tick, origin, itemId: 'q1' });
  const correction = source(correctionId);
  const turn = { ...source(turnId, 'activity.studyTurn'), turnUses: ['teaching'] };
  const purposes = (held: boolean, ...sources: ReturnType<typeof source>[]) =>
    effectiveMisconceptionPatternPurposes(reader(held), conceptId, sources);
  expect(await purposes(false, correction)).toEqual(['storage', 'teaching']);
  expect(await purposes(false, turn)).toEqual(['storage', 'teaching']);
  expect(await purposes(true, correction)).toEqual(['storage']);
  expect(await purposes(false, correction, source(id('missing-correction')))).toEqual(['storage']);
  const invalidAttemptId = id('invalid-attempt');
  const invalidCorrectionId = id('invalid-correction');
  facts.set(invalidAttemptId, snapshot(invalidAttemptId, 'activity.workbookAttempt', {
    paper: { questions: [{ id: 'q1', conceptIds: [id('another-concept')] }] },
  }, ['storage', 'teaching']));
  facts.set(invalidCorrectionId, snapshot(invalidCorrectionId, 'activity.workbookCorrection', {
    attempt: { id: invalidAttemptId }, itemId: 'q1',
  }, allUses));
  expect(await purposes(false, source(invalidCorrectionId))).toEqual(['storage']);
});

it.each([
  [new FactReadDeniedError('purpose', 'denied'), true],
  [new Error('unexpected'), true],
  [new FactNotFoundError('missing'), false],
] as const)('MAN-644 暂缓核验遇到 %s 时 held=%s', async (error, held) => {
  const fact = async () => { throw error; };
  expect(await isMisconceptionFactHeld({ fact }, id('target'))).toBe(held);
});
