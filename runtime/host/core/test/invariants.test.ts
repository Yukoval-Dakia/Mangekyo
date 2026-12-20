import { IntakeCorrectionConflict } from '@mangekyo/module-capture/views/intake-document';
import { AssetBasisError } from '@mangekyo/module-content/views/asset-contract';
import { openPendingTextbookProposal } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { contentConflict, contentInvalid } from '@mangekyo/module-content/views/parse';
import { classifyConfirmIntakeError, translateIntakeCorrectionError } from '../intake.ts';
import { classifySetQuestionTeachingError } from '../../knowledge/iqdb.ts';
import { classifyGardeningError } from '../../knowledge/kb-gardening.ts';
import { classifyTextbookWriteError } from '../../knowledge/textbook.ts';
import { listScopedUnderstandingIds } from '../../knowledge/context-regions.ts';
import { expect, it } from 'vitest';
import { invariants } from '../../../../kernel/test/invariants.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { parseRefusalClaim } from '@mangekyo/module-companion/views/claim';
import { listPinnedTeachingMetadata } from '@mangekyo/module-companion/views/teaching-metadata';
import { assertCuriosityFields, isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { parseTurnPacingCue, resolveTurnPacing, type TurnPacingInput } from '../dialogue-pacing.ts';
import { listResearchDeltas, listResearchReviewAttempts } from '../../research/research-reads.ts';
import {
  ExternalSourceUncheckedError, factId, FactReadDeniedError, learnerId, listActiveFactsByTypes, listFactIds,
  ProtectedDraftError, snapshotFactReaders, type Tick,
} from '../../../../kernel/src/index.ts';
invariants();
it('enforces following requirePurpose cache isolation and revision purpose guards', () => {
  const learner = learnerId('01KFS4AAA00000000000000000'),
    [f1, f2, f3] = [11, 12, 13].map(n => factId(`01KFS4AAA000000000000000${n}`));
  return withLearnerDatabase(
    learner,
    async db => {
      await db.tx({ learner }, tx =>
        tx.withLearnerWrite(async tick => {
          const f = (id: string, type: string, purpose: string[]) => ({
            learner_id: learner,
            id,
            type,
            current_rev: 1,
            purpose,
            created_tick: tick,
            changed_tick: tick,
          });
          const r = (fact_id: string, data: string, purpose: string[]) => ({
            learner_id: learner,
            fact_id,
            rev: 1,
            data,
            purpose,
            sticky: false,
            kind: 'value',
            author: 'learner',
            command_id: fact_id,
            tick,
          });
          await tx.insert('facts', [
            f(f1!, 'note.entry', ['storage']),
            f(f2!, 'activity.workbookAttempt', ['teaching']),
            f(f3!, 'activity.workbookAttempt', ['all']),
          ]);
          const understanding = JSON.stringify({ version: 2, scope: { kind: 'general' } });
          await tx.insert('fact_revs', [r(f1!, '{}', ['storage']), r(f2!, understanding, ['storage']), r(f3!, understanding, ['all'])]);
        }),
      );
      await db.snapshot({ learner }, async tx => {
        const reader = snapshotFactReaders(tx)('storage', () => true),
          ids = <T extends { id: string }>(r: { rows: readonly T[] }) => r.rows.map(x => x.id);
        expect((await reader.fact(f1!, { mode: 'following' })).ref.id).toBe(f1);
        await expect(reader.fact(f1!, { mode: 'following', requirePurpose: 'teaching' })).rejects.toMatchObject({ reason: 'purpose' });
        expect([
          ids(await listPinnedTeachingMetadata(tx, [f2!, f3!], [1, 1])),
          ids(await listActiveFactsByTypes(tx, { types: ['activity.workbookAttempt'], purpose: 'teaching' })),
          await listFactIds(tx, { types: ['activity.workbookAttempt'], purpose: 'teaching' }),
          ids(await listScopedUnderstandingIds(tx, 'activity.workbookAttempt', null)),
          ids(await listResearchDeltas(tx, '0' as Tick, 'x', 'activity.workbookAttempt', 'w', 'g', 't', 'teaching', 10, 'p')),
          ids(await listResearchReviewAttempts(tx, 'activity.workbookAttempt', 'teaching', 10, false, 'p')),
        ]).toEqual(Array(6).fill([f3]));
      });
    },
    { postgres: false },
  );
});

it('MAN-619 pacing separates entry/type/frustration and isolates curiosity', () => {
  const base: TurnPacingInput = {
    nowMs: Date.parse('2026-12-18T12:00:00Z'), timeZone: 'UTC', hoursToExam: null,
    consecutiveFailures: 0, carePaused: false, sameProblemStuckRounds: 0, overriddenByLearner: false,
  };
  const modeOf = (patch: Partial<TurnPacingInput>) => resolveTurnPacing({ ...base, ...patch }).mode;
  expect(modeOf({ explorationEntry: 'curiosity_drawer' })).toBe('free_coexplore');
  expect(modeOf({ explorationEntry: 'standard', questionType: 'standard' })).toBe('gentle_probe');
  expect(modeOf({ questionType: 'hypothesis_boundary' })).toBe('free_coexplore');
  for (const guard of [
    { questionType: 'not_understood' }, { frustrationSignal: 'explicit' }, { carePaused: true },
    { nowMs: Date.parse('2026-12-18T22:00:00Z') }, { hoursToExam: 12 },
    { consecutiveFailures: 2 }, { sameProblemStuckRounds: 2 }, { overriddenByLearner: true },
  ] as const) expect(modeOf({ explorationEntry: 'curiosity_drawer', ...guard })).toBe('stop_grilling_anchor');
  expect(parseTurnPacingCue({ explorationEntry: 'curiosity_drawer', questionType: 'hypothesis_boundary' }))
    .toBeUndefined();
  expect(parseTurnPacingCue({ questionType: 'not_understood', frustrationSignal: 'explicit' }))
    .toMatchObject({ questionType: 'not_understood', frustrationSignal: 'explicit' });
  expect(isCuriosityIsolated({ type: 'learner.openQuestion' })).toBe(true);
  expect(() => assertCuriosityFields({ score: 90 })).toThrow();
  const nowMs = Date.parse('2026-12-18T12:00:00Z'), cId = '01KFS4AAA00000000000000001';
  const bad = { version: 1, category: 'refusal', authority: 'directive', action: 'remember', scope: { kind: 'general' },
    refusal: { target_ids: [cId], reopen_condition: { kind: 'at', at: '2020-01-01T00:00:00.000Z' } } };
  expect(parseRefusalClaim(bad, nowMs)).toMatchObject({ active: true, targetIds: [], unscoped: true });
  expect(parseRefusalClaim({ category: 'refusal', action: 'forget' }, nowMs))
    .toMatchObject({ active: true, targetIds: [], unscoped: true });
  expect(parseRefusalClaim({ ...bad, valid_until: '2020-01-01T00:00:00.000Z' }, nowMs))
    .toMatchObject({ active: false, targetIds: [], unscoped: false });
});

it('MAN-622 · 园艺/教材/交入/图谱/题库错误分类按稳定原因码区分同码异文、同文异码与未知错误', async () => {
  const id = '01KFS4AAA00000000000000001';
  const noise = new Error('教材差异的目标已变更 冲突 无效 题目来源未授权教学用途 原文版本已经变更。 材料版本已变化');
  expect([
    classifyGardeningError(noise), classifyTextbookWriteError(noise), classifyConfirmIntakeError(noise),
    translateIntakeCorrectionError(noise), classifySetQuestionTeachingError(noise),
  ]).toEqual([null, null, noise, noise, noise]);
  const basisErr = new AssetBasisError('异文', 'basis_stale');
  expect([
    classifyGardeningError(contentConflict('异文'))?.status, classifyGardeningError(contentInvalid('异文'))?.status,
    classifyGardeningError(new ExternalSourceUncheckedError('异文'))?.status,
    classifyGardeningError(new FactReadDeniedError('purpose', '异文'))?.status,
    classifyTextbookWriteError(new ProtectedDraftError('异文'))?.status,
    classifyTextbookWriteError(basisErr)?.status,
    (translateIntakeCorrectionError(new IntakeCorrectionConflict('异文')) as { status?: number }).status,
    (classifySetQuestionTeachingError(basisErr) as { responseCode?: string }).responseCode,
  ]).toEqual([409, 400, 503, 403, 409, 403, 409, 'source_teaching_required']);
  const failRead = { fact: async () => { throw noise; } };
  const rev = { id, expectedRev: 1, clientEditSeq: 1, edits: [{ kind: 'delete_block', blockId: 'b1' }] };
  await expect(openPendingTextbookProposal(failRead, rev, () => false)).rejects.toBe(noise);
  expect(await openPendingTextbookProposal(failRead, { bad: true }, () => false)).toBeUndefined();
});
