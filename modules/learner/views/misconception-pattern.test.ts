import { expect, it } from 'vitest';
import {
  FactNotFoundError, FactReadDeniedError, factId, stableId, type FactId, type Revision, type Tick,
} from '@mangekyo/kernel';
import { assetHistory } from '../../content/samples/fixtures/history.ts';
import { effectiveMisconceptionPatternPurposes, isMisconceptionFactHeld } from './misconception-pattern.ts';

const id = (key: string) => factId(stableId('test-misconception-purpose', key));
it('MAN-644 用途计算受父作答、turnUses 与暂缓约束且读取拒绝 fail-closed', async () => {
  const conceptId = id('concept'), attemptId = id('attempt'), correctionId = id('correction'), turnId = id('turn');
  const teaching = ['storage', 'teaching'];
  const row = (type: string, value: object, purpose = [...teaching, 'background-research']) =>
    ({ type, value, purpose });
  const attempt = (kc: FactId) =>
    row('activity.workbookAttempt', { paper: { questions: [{ id: 'q1', conceptIds: [kc] }] } }, teaching);
  const corrected = (id: FactId) => row('activity.workbookCorrection', { attempt: { id }, itemId: 'q1' });
  const invalidCorrectionId = id('invalid-correction');
  const facts = {
    [conceptId]: row('content.asset', { kind: 'concept', merged_into: null }),
    [attemptId]: attempt(conceptId), [correctionId]: corrected(attemptId),
    [turnId]: row('activity.studyTurn', { currentObject: { id: attemptId, itemId: 'q1' } }),
    [id('invalid-attempt')]: attempt(id('another-concept')),
    [invalidCorrectionId]: corrected(id('invalid-attempt')),
  };
  const reader = (held: boolean) => assetHistory(held ? { ...facts, [stableId('memory-hold', attemptId)]:
    row('companion.memoryHold', { target: attemptId, held: true }, ['storage']) } : facts);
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
