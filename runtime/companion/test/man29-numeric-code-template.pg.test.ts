import { expect } from 'vitest';
import { acknowledgeStartedWork, readWork, relayPending, type WorkRef } from '../../../kernel/src/work/index.ts';
import { factId, type Revision } from '../../../kernel/src/declarations/ids.ts';
import { runCodeSandbox } from '../../../executors/code-sandbox/runner.ts';
import { workbookAssessmentPurpose, workbookPaperType } from '../../../modules/activity/workbook-values.ts';
import { assetType } from '../../../modules/content/asset.ts';
import { stableId, studioLearner } from '../../host-core/identity.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { openWorkbookAssessment, workbookAssessmentSlot } from '../../classroom-workbook/workbook-assessment.ts';
import { loadStudioTestModule } from './modules.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import { seedStudioFact, simpleQuestionAsset, studioPgTest } from './fixtures/studio-pg.ts';

const templateCode = 'n = int(input())\ntotal = ①\nfor i in ②:\n    total += ③\nprint(total)';
const slotAnswers = { '①': '0', '②': 'range(1, n + 1)', '③': 'i' };
const codeSlots = [{ slotId: 'code', schemaVersion: '1', fields: [{ path: '', kind: 'structured' as const }] }];
const numericSlots = [{ slotId: 'answer', schemaVersion: '1', fields: [{ path: '', kind: 'numeric' as const }] }];

type Outcome = {
  itemId: string; state: string; earned?: number; grader_audit?: { matched: boolean; earned: number };
  sandboxResult?: { traceFrames?: readonly { caseId: string; line: number; event: string; variables: Record<string, unknown> }[];
    caseOutcomes?: readonly { caseId: string; hidden: boolean; passed: boolean; stderr?: string; diagnostic?: string }[] };
};

studioPgTest('grades written numeric answers and Python template slots through the real workbook and sandbox', async db => {
  const activity = await loadStudioTestModule('activity');
  const id = (tag: string) => factId(stableId('man29-' + tag));
  const codeAssetId = id('code-question'), numericAssetId = id('numeric-question'), paperId = id('paper');
  const codeItem = {
    itemId: 'q1', slots: codeSlots,
    criteria: [{
      criterionId: 'result', inputs: [{ slotId: 'code', path: '' }], maximum: 4, missingEvidence: 'insufficient-evidence',
      evaluator: { id: 'code-test-suite', version: '1' }, source: { kind: 'product-rubric', ref: { id: codeAssetId, rev: 1 } },
      parameters: {
        language: 'python', templateCode, limits: { timeoutMs: 3000, memoryMb: 128, maxOutputBytes: 4096 },
        cases: [{ caseId: 't1', input: '3\n', expectedOutput: '6', weight: 1 }, { caseId: 't2', input: '5\n', expectedOutput: '15', weight: 1, hidden: true }],
      },
    }],
  };
  const numericItem = {
    itemId: 'q3', slots: numericSlots,
    criteria: [{
      criterionId: 'result', inputs: [{ slotId: 'answer', path: '' }], maximum: 2, missingEvidence: 'insufficient-evidence',
      evaluator: { id: 'numeric-equivalence', version: '1' }, source: { kind: 'product-rubric', ref: { id: numericAssetId, rev: 1 } },
      parameters: { expected: '0.024', tolerance: 0, significantFigures: 3 },
    }],
  };
  const contract = (slots: unknown, criterion: Record<string, unknown>) => ({
    response_schema: slots,
    assessment_contract: [{ criterionId: 'result', inputs: criterion.inputs, maximum: criterion.maximum,
      missingEvidence: 'insufficient-evidence', evaluator: criterion.evaluator, parameters: criterion.parameters }],
  });
  const bank = (assetId: ReturnType<typeof factId>, prompt: string) => ({
    id: '', kind: 'bank', prompt, sourceQuestionRef: { id: assetId, rev: 1 }, sourceAccessEpoch: '0', sourceBasis: [], verification: {}, sharedMaterials: [],
  });
  const paper = {
    title: '数字原文与代码模板卷', materialId: null, savedAt: new Date().toISOString(),
    questions: [
      { ...bank(codeAssetId, '读入 n，输出 1 到 n 的和'), id: 'q1' },
      { id: 'q2', kind: 'numeric', prompt: '写出 1.5', answer: 1.5, tolerance: 0, unit: null, explanation: null },
      { ...bank(numericAssetId, '写出 2.40×10^-2'), id: 'q3' },
    ],
    assessmentRelease: { releaseRef: { id: paperId, rev: 1 as Revision }, items: [codeItem, numericItem] },
  };
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, codeAssetId, assetType,
      { ...simpleQuestionAsset('求和', '读入 n，输出 1 到 n 的和'), ...contract(codeSlots, codeItem.criteria[0]!) }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, numericAssetId, assetType,
      { ...simpleQuestionAsset('科学计数', '写出 2.40×10^-2'), ...contract(numericSlots, numericItem.criteria[0]!) }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, paperId, workbookPaperType, paper, ['storage', 'teaching', workbookAssessmentPurpose]);
  }));

  const assessment = openWorkbookAssessment(db, { runCodeSandbox });
  const studio = await startStudioHttp(db, { workbook: openWorkbook(db, activity, { assessment }) });
  const api = studioJsonApi<Record<string, unknown>>(studio.origin, { strict: true });
  try {
    const sheet = await api('GET', `/api/papers/${paperId}`);
    expect(sheet.status).toBe(200);
    const questions = sheet.body.questions as readonly { id: string; codeSandbox?: unknown }[];
    expect(questions[0]).toMatchObject({ id: 'q1', codeSandbox: { slotId: 'code', path: '', templateCode, slotIds: ['①', '②', '③'] } });
    expect(JSON.stringify(sheet.body)).not.toContain('expectedOutput');

    const submitted = await api('POST', `/api/papers/${paperId}/attempts`, {
      requestId: 'man29-attempt',
      answers: {
        q1: JSON.stringify([{ slotId: 'code', path: '', value: { kind: 'structured', value: { slotAnswers } } }]),
        q2: '1.500',
        q3: JSON.stringify([{ slotId: 'answer', path: '', value: { kind: 'numeric', value: '2.40×10^-2', unit: null } }]),
      },
    });
    expect(submitted.status).toBe(200);
    const attempt = (submitted.body.attempts as { answers: Record<string, unknown>; feedback: { result: string }[] }[])[0]!;
    expect(attempt.answers.q2).toBe('1.500');
    expect(attempt.answers.q3).toContain('2.40×10^-2');
    expect(attempt.feedback.map(item => item.result)).toEqual(['pending', 'correct', 'pending']);

    const work: WorkRef[] = [];
    await relayPending(db, async (_, intent) => {
      const started = await acknowledgeStartedWork(db, intent);
      if (started && (await readWork(db, started))?.slotType === workbookAssessmentSlot) work.push(started);
    });
    expect(work).toHaveLength(1);
    await assessment.execute(work[0]!);

    const graded = await api('GET', `/api/papers/${paperId}`);
    const formal = (graded.body.attempts as { formalAssessment: { state: string; score: { earned: number; maximum: number };
      result: { outcomes: Outcome[] } } }[])[0]!.formalAssessment;
    expect(formal).toMatchObject({ state: 'complete', score: { earned: 6, maximum: 6 } });
    expect(formal).toMatchObject({ criteria: expect.arrayContaining([expect.objectContaining({ itemId: 'q3', grader_audit: expect.objectContaining({ earned: 2 }) })]) });
    const outcomes = formal.result.outcomes;
    expect(outcomes.find(outcome => outcome.itemId === 'q3')).toMatchObject({ state: 'scored', earned: 2, grader_audit: { matched: true, earned: 2 } });
    const code = outcomes.find(outcome => outcome.itemId === 'q1')!;
    expect(code).toMatchObject({ state: 'scored', earned: 4 });
    expect(code.sandboxResult?.traceFrames?.length).toBeGreaterThan(0);
    expect(code.sandboxResult?.traceFrames?.[0]).toMatchObject({ caseId: 't1', event: expect.any(String) });
    const hidden = code.sandboxResult?.caseOutcomes?.find(item => item.caseId === 't2');
    expect(hidden).toMatchObject({ caseId: 't2', hidden: true, passed: true });
    expect(hidden).not.toHaveProperty('stderr');
    expect(hidden).not.toHaveProperty('diagnostic');
    expect(JSON.stringify(graded.body)).not.toContain('expectedOutput');
  } finally {
    await studio.close();
  }
});
