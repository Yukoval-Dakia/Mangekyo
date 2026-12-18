import { expect, it } from 'vitest';
import {
  FactNotFoundError, FactReadDeniedError, factId, stableId, type FactSnapshot, type ReadContext,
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
  const read = {
    fact: async (factIdValue: string) => {
      const fact = facts.get(factIdValue as never);
      if (!fact) throw new FactNotFoundError(factIdValue as never);
      return fact;
    },
  } as Pick<ReadContext, 'fact'>;
  expect(await effectiveMisconceptionPatternPurposes(read, conceptId, [{
    id: correctionId, rev: 1, accessEpoch: '0', origin: 'activity.workbookCorrection', itemId: 'q1',
  } as never])).toEqual(['storage', 'teaching']);
  expect(await effectiveMisconceptionPatternPurposes(read, conceptId, [{
    id: turnId, rev: 1, accessEpoch: '0', origin: 'activity.studyTurn', itemId: 'q1', turnUses: ['teaching'],
  } as never])).toEqual(['storage', 'teaching']);
  const heldRead = {
    fact: async (factIdValue: string) => {
      if (factIdValue === factId(stableId('memory-hold', attemptId))) {
        return snapshot(factIdValue as never, 'companion.memoryHold', { target: attemptId, held: true }, ['storage']);
      }
      const fact = facts.get(factIdValue as never);
      if (!fact) throw new FactNotFoundError(factIdValue as never);
      return fact;
    },
  } as Pick<ReadContext, 'fact'>;
  expect(await effectiveMisconceptionPatternPurposes(heldRead, conceptId, [{
    id: correctionId, rev: 1, accessEpoch: '0', origin: 'activity.workbookCorrection', itemId: 'q1',
  } as never])).toEqual(['storage']);
  expect(await effectiveMisconceptionPatternPurposes(read, conceptId, [{
    id: correctionId, rev: 1, accessEpoch: '0', origin: 'activity.workbookCorrection', itemId: 'q1',
  } as never, {
    id: id('missing-correction'), rev: 1, accessEpoch: '0',
    origin: 'activity.workbookCorrection', itemId: 'q1',
  } as never])).toEqual(['storage']);
  const invalidAttemptId = id('invalid-attempt');
  const invalidCorrectionId = id('invalid-correction');
  facts.set(invalidAttemptId, snapshot(invalidAttemptId, 'activity.workbookAttempt', {
    paper: { questions: [{ id: 'q1', conceptIds: [id('another-concept')] }] },
  }, ['storage', 'teaching']));
  facts.set(invalidCorrectionId, snapshot(invalidCorrectionId, 'activity.workbookCorrection', {
    attempt: { id: invalidAttemptId }, itemId: 'q1',
  }, allUses));
  expect(await effectiveMisconceptionPatternPurposes(read, conceptId, [{
    id: invalidCorrectionId, rev: 1, accessEpoch: '0',
    origin: 'activity.workbookCorrection', itemId: 'q1',
  } as never])).toEqual(['storage']);
  const denied = {
    fact: async () => {
      throw new FactReadDeniedError('purpose', 'denied');
    },
  };
  expect(await isMisconceptionFactHeld(denied, id('target'))).toBe(true);
  const failed = {
    fact: async () => {
      throw new Error('unexpected');
    },
  };
  expect(await isMisconceptionFactHeld(failed, id('target'))).toBe(true);
  const missing = {
    fact: async () => {
      throw new FactNotFoundError('missing');
    },
  };
  expect(await isMisconceptionFactHeld(missing, id('target'))).toBe(false);
});
