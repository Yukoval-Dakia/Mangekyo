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
  const [conceptId, attemptId, correctionId, turnId] = ['concept', 'attempt', 'correction', 'turn'].map(id) as [
    FactId, FactId, FactId, FactId,
  ];
  const allUses = ['storage', 'teaching', 'background-research'], teaching = ['storage', 'teaching'];
  const attemptSnap = (aid: FactId, cid: FactId) =>
    snapshot(aid, 'activity.workbookAttempt', { paper: { questions: [{ id: 'q1', conceptIds: [cid] }] } }, teaching);
  const corrSnap = (cid: FactId, aid: FactId) =>
    snapshot(cid, 'activity.workbookCorrection', { attempt: { id: aid }, itemId: 'q1' }, allUses);
  const [invalidAttemptId, invalidCorrectionId] = [id('invalid-attempt'), id('invalid-correction')];
  const facts = new Map([
    [conceptId, snapshot(conceptId, 'content.asset', { kind: 'concept', merged_into: null }, allUses)],
    [attemptId, attemptSnap(attemptId, conceptId)],
    [correctionId, corrSnap(correctionId, attemptId)],
    [turnId, snapshot(turnId, 'activity.studyTurn', { currentObject: { id: attemptId, itemId: 'q1' } }, allUses)],
    [invalidAttemptId, attemptSnap(invalidAttemptId, id('another-concept'))],
    [invalidCorrectionId, corrSnap(invalidCorrectionId, invalidAttemptId)],
  ]);
  const reader = (held: boolean) => ({
    fact: async (target: FactId) => held && target === factId(stableId('memory-hold', attemptId))
      ? snapshot(target, 'companion.memoryHold', { target: attemptId, held: true }, ['storage'])
      : facts.get(target) ?? Promise.reject(new FactNotFoundError(target)),
  }) as Pick<ReadContext, 'fact'>;
  const source = (sid: FactId, origin = 'activity.workbookCorrection') =>
    ({ id: sid, rev: 1 as Revision, accessEpoch: '0' as Tick, origin, itemId: 'q1' });
  const correction = source(correctionId);
  const turn = { ...source(turnId, 'activity.studyTurn'), turnUses: ['teaching'] };
  const purposes = (held: boolean, ...sources: ReturnType<typeof source>[]) =>
    effectiveMisconceptionPatternPurposes(reader(held), conceptId, sources);
  expect(await Promise.all([
    purposes(false, correction), purposes(false, turn), purposes(true, correction),
    purposes(false, correction, source(id('missing-correction'))), purposes(false, source(invalidCorrectionId)),
  ])).toEqual([teaching, teaching, ['storage'], ['storage'], ['storage']]);
});

it.each([
  [new FactReadDeniedError('purpose', 'denied'), true],
  [new Error('unexpected'), true],
  [new FactNotFoundError('missing'), false],
] as const)('MAN-644 暂缓核验遇到 %s 时 held=%s', async (error, held) => {
  const fact = async () => { throw error; };
  expect(await isMisconceptionFactHeld({ fact }, id('target'))).toBe(held);
});
