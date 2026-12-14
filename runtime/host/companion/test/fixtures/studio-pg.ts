import { it, type TestOptions } from 'vitest';
import { derivationId, storeSettledValue, type Db, type DbTransaction, type FactId, type Tick } from '@mangekyo/kernel/host-api';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../../kernel/test/learner-database.ts';
import {
  workbookRubricAssessmentVersion,
  workbookRubricVersion,
  type WorkbookErrorStage,
} from '@mangekyo/module-activity/views/workbook-values';
import { stableId, studioLearner } from '../../../core/identity.ts';

export function studioPgTest(name: string, run: (db: Db) => Promise<void>, options: TestOptions = {}) {
  return it.skipIf(!testDatabaseUrl)(name, options, () => withLearnerDatabase(studioLearner, run));
}

export async function seedStudioFact(
  tx: DbTransaction,
  tick: Tick,
  id: string,
  type: string,
  data: unknown,
  purpose = ['teaching'],
  { sticky = false, author = 'learner', commandId = id } = {},
) {
  const scope = { learner_id: tx.learner, purpose, sticky };
  await tx.insert('facts', { ...scope, id, type, current_rev: 1, created_tick: tick, changed_tick: tick });
  await tx.insert('fact_revs', {
    ...scope,
    fact_id: id,
    rev: 1,
    kind: 'value',
    author,
    command_id: commandId,
    tick,
    data: JSON.stringify(data),
  });
}

export async function seedRubricAssessment(
  db: Db,
  {
    id,
    paperId,
    paperRev = 1,
    attemptId,
    attemptRev = 1,
    questionId,
    requestId = 'rubric-req',
    verdict = 'correct',
    score,
    errorStage,
    feedback = '正确',
    evidence = [],
    rubric = '请独立完成并结合题目思路核对。',
    assessedAt = new Date().toISOString(),
    purpose = 'storage',
    mode = 'pinned',
    accessEpoch = '0',
    extraInputs = [],
  }: {
    id?: string;
    paperId: FactId;
    paperRev?: number;
    attemptId: FactId;
    attemptRev?: number;
    questionId: string;
    requestId?: string;
    verdict?: 'correct' | 'partial' | 'incorrect';
    score?: { earned: number; maximum: number };
    feedback?: string;
    evidence?: string[];
    rubric?: string;
    assessedAt?: string;
    purpose?: string;
    errorStage?: WorkbookErrorStage;
    mode?: 'pinned' | 'following';
    accessEpoch?: string;
    extraInputs?: readonly { id: FactId; rev: number; accessEpoch: string; mode?: 'pinned' | 'following' }[];
  },
) {
  const gradeId = derivationId(id ?? stableId('rubric-grade', attemptId, questionId));
  await db.tx({ learner: studioLearner }, tx =>
    tx.withLearnerWrite(async tick => {
      const inputs = [
        { kind: 'fact' as const, id: attemptId, rev: attemptRev, mode, accessEpoch: accessEpoch as Tick },
        { kind: 'fact' as const, id: paperId, rev: paperRev, mode, accessEpoch: accessEpoch as Tick },
        ...extraInputs.map(row => ({
          kind: 'fact' as const,
          id: row.id,
          rev: row.rev,
          mode: row.mode ?? mode,
          accessEpoch: row.accessEpoch as Tick,
        })),
      ];
      await storeSettledValue(
        tx,
        tick,
        {
          kind: 'publish',
          id: gradeId,
          previous: null,
          key: gradeId,
          slotType: 'activity.workbookRubricAssessment',
          deriver: workbookRubricAssessmentVersion,
          scope: { paperId, attemptId },
          value: {
            paperId,
            attemptId,
            questionId,
            requestId,
            assessedAt,
            assessmentVersion: workbookRubricAssessmentVersion,
            rubricVersion: workbookRubricVersion,
            rubric,
            providerBaseUrl: 'fixture',
            verdict,
            ...(score ? { score } : {}),
            ...(errorStage && { errorStage }),
            feedback,
            evidence,
            trace: [],
          },
          manifest: { version: 1, learner: studioLearner, purpose, gatherTick: tick, inputs },
        },
        { onSlotChanged: async () => {} },
      );
    }),
  );
  return gradeId;
}

export function mutateFactAccess(
  db: Db,
  id: string | readonly string[],
  { purpose, retract = false, bumpEpoch = false }: { purpose?: readonly string[]; retract?: boolean; bumpEpoch?: boolean },
) {
  const ids = typeof id === 'string' ? [id] : id;
  return db.tx({ learner: studioLearner }, tx =>
    tx.withLearnerWrite(async tick => {
      const sets = ['changed_tick=$2'];
      const params: (string | readonly string[])[] = [studioLearner, tick, ids];
      if (purpose) {
        params.push(purpose);
        sets.push(`purpose=$${params.length}`);
      }
      if (retract) sets.push('retracted_rev=current_rev');
      if (bumpEpoch) sets.push('access_epoch=access_epoch+1');
      await tx.query(`UPDATE facts SET ${sets.join(', ')} WHERE learner_id=$1 AND id=ANY($3::text[])`, params);
    }),
  );
}

export async function displayPaperItems(
  workbook: { recordPresentation: (paperId: FactId, input: unknown) => Promise<unknown> },
  paperId: FactId,
  rev: number,
  items: readonly string[],
) {
  const display = { paper: { id: paperId, rev }, kind: 'question', items };
  const { permit } = (await workbook.recordPresentation(paperId, { ...display, phase: 'permit' })) as { permit: string };
  await workbook.recordPresentation(paperId, { ...display, phase: 'displayed', permit });
}

export function simpleQuestionAsset(title: string, prompt = title) {
  return {
    kind: 'question',
    title,
    promptBlockId: 'p',
    blocks: [{ id: 'p', parentId: null, body: { kind: 'text', text: prompt } }],
  };
}
export function questionAssessmentContract(answer: unknown) {
  return {
    response_schema: [{ slotId: 'answer', schemaVersion: '1', fields: [{ kind: 'text', path: '' }] }],
    assessment_contract: [
      {
        criterionId: 'result',
        inputs: [{ slotId: 'answer', path: '' }],
        maximum: 1,
        missingEvidence: 'insufficient-evidence',
        evaluator: { id: 'frozen-value-match', version: '1' },
        parameters: { value: answer },
      },
    ],
  };
}
