import { expect, it } from 'vitest';
import { runCodeSandbox } from '@mangekyo/executor-code-sandbox';
import {
  acknowledgeStartedWork, factId, readWork, relayPending, type Revision, type WorkRef,
} from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { mutateFactAccess, simpleQuestionAsset } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { openIqdb } from '../../knowledge/iqdb.ts';
import { openWorkbookAssessment, workbookAssessmentSlot } from '../workbook-assessment.ts';
import { openWorkbook } from '../workbook.ts';

const id = (key: string) => factId(stableId('man156', key));
const conceptId = id('concept');
const conceptUse = (fact: string) => ({ id: fact, rev: 1, accessEpoch: '0' });
const graphPath = `/api/knowledge/graph/${conceptId}/quick-paper`;
const cases = [
  {
    ref: { id: id('code'), rev: 1 as Revision },
    prompt: '读入一个整数并输出它的两倍。',
    slots: [{ slotId: 'code', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }],
    evaluator: { id: 'code-test-suite', version: '1' },
    parameters: {
      language: 'python',
      limits: { timeoutMs: 3000, memoryMb: 128, maxOutputBytes: 4096 },
      cases: [
        { caseId: 'example', input: '3\n', expectedOutput: '6', weight: 1 },
        { caseId: 'hidden', input: '5\n', expectedOutput: '10', weight: 1, hidden: true },
      ],
    },
    answer: 'n = int(input())\nprint(n + 5)',
  },
  {
    ref: { id: id('numeric'), rev: 1 as Revision },
    prompt: '将这段长度换算成米，允许 0.01 米的误差。',
    slots: [{ slotId: 'number', schemaVersion: '1', fields: [{ path: '', kind: 'numeric' }] }],
    evaluator: { id: 'numeric-tolerance', version: '1' },
    parameters: { expected: 2.5, tolerance: 0.01, unit: 'm', significantFigures: 4 },
    answer: JSON.stringify([{ slotId: 'number', path: '', value: { kind: 'numeric', value: '2.506', unit: 'm' } }]),
  },
] as const;

async function seedQuestions(
  db: Parameters<typeof openWorkbook>[0],
  activity: Parameters<typeof openWorkbook>[1],
  content: Parameters<typeof openWorkbook>[1],
) {
  const { send } = studioTestCommands(db, [activity, content], 'man156-bank', 'teaching');
  await send('activity.saveWorkspaceEntry', 'note', {
    id: id('note'), basis: [],
    entry: { kind: 'page', title: '编程与换算笔记', body: '数值倍乘和单位换算。', tags: [], links: [] },
  });
  await send('content.createKnowledgeEntity', 'concept', {
    id: conceptId, purpose: 'teaching',
    entity: { kind: 'concept', canonicalName: '数值倍乘和单位换算', aliases: [], merged_into: null },
    resolution: { decision: 'no-match', reason: '新概念', candidates: [], sourceUses: [conceptUse(id('note'))] },
  });
  for (const [index, { ref, prompt, slots, evaluator, parameters }] of cases.entries()) {
    await send('content.saveQuestion', ref.id, {
      id: ref.id, purpose: 'teaching',
      asset: {
        ...simpleQuestionAsset(prompt),
        basis: [{ id: id('note'), rev: 1, epoch: '0', type: 'activity.workspaceEntry' }],
        response_schema: slots,
        assessment_contract: [{
          criterionId: 'result', inputs: [{ slotId: slots[0].slotId, path: '' }], maximum: 2, evaluator, parameters,
          missingEvidence: 'insufficient-evidence',
          ...(index === 0 ? { kcLinks: [{ kcId: conceptId, weight: 1, role: 'target', source: 'authored' }] } : {}),
        }],
      },
    });
  }
  const numeric = conceptUse(cases[1].ref.id);
  const concept = conceptUse(conceptId);
  await send('content.createKnowledgeEdge', 'numeric-edge', {
    id: id('numeric-edge'), purpose: 'teaching',
    edge: {
      kind: 'targets_concept', scope: 'man156',
      from: { kind: 'question', sourceUse: numeric }, to: { kind: 'concept', sourceUse: concept }, sourceUses: [numeric, concept],
    },
  });
}

type JsonApi = ReturnType<typeof studioJsonApi<Record<string, unknown>>>;

async function assertPaperAndSubmit(
  api: JsonApi,
  db: Parameters<typeof openWorkbook>[0],
  workbook: ReturnType<typeof openWorkbook>,
  paperId: string,
) {
  const path = `/api/papers/${paperId}`;
  const detail = await api('GET', path);
  expect(detail.status).toBe(200);
  expect(JSON.stringify(detail.body)).not.toContain('expectedOutput');
  const frozen = await studioHost(db).snapshot(tx => workbook.readPaperSnapshot(tx, factId(paperId)));
  const questions = detail.body.questions as readonly { id: string; sourceQuestionRef: { id: string } }[];
  expect(questions).toHaveLength(cases.length);
  const answers: Record<string, string> = {};
  const itemIds: Record<string, string> = {};
  for (const { ref, slots, evaluator, parameters, answer } of cases) {
    const item = questions.find(q => q.sourceQuestionRef.id === ref.id)!;
    expect(item).toMatchObject({
      kind: 'bank', sourceQuestionRef: ref, conceptIds: [conceptId], responseSchema: slots, verificationStatus: 'unverified_ai',
    });
    expect(frozen.paper.questions.find(q => q.id === item.id)).toMatchObject({
      kind: 'bank', verification: { status: 'unverified_ai' }, conceptIds: [conceptId],
    });
    expect(frozen.paper.questions.find(q => q.id === item.id)).not.toHaveProperty('verification.derivationId');
    expect(frozen.paper.assessmentRelease?.items.find(i => i.itemId === item.id)).toMatchObject({
      slots, criteria: [{ evaluator, parameters }],
    });
    if (evaluator.id === 'code-test-suite') expect(item).toMatchObject({ codeSandbox: true, codeLanguage: 'python' });
    answers[item.id] = answer;
    itemIds[evaluator.id] = item.id;
  }
  const submit = await api('POST', `${path}/attempts`, { requestId: 'man156-submit', answers });
  expect(submit.status).toBe(200);
  return { path, itemIds };
}

it('无 WASM 时通过 IQDB 和图谱快卷保留固定题版，提交后执行代码和数值判分', { timeout: 45_000 }, async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const [activity, content] = await loadStudioTestModules('activity', 'content');
    await seedQuestions(db, activity, content);
    const assessment = openWorkbookAssessment(db, {
      runCodeSandbox: input => runCodeSandbox({ ...input, allowUnsafeProcessMode: true }),
    });
    const workbook = openWorkbook(db, activity, { assessment });
    const iqdb = openIqdb(db, false, workbook.issueBank);
    const studio = await startStudioHttp(db, { workbook, iqdb });
    const api = studioJsonApi<Record<string, unknown>>(studio.origin, { strict: true });
    try {
      expect(await api('POST', '/api/papers', {
        requestId: 'man156-direct-save', title: '直接发卷', questions: [{ sourceQuestionRef: cases[0].ref }],
        allowUnverifiedPractice: true,
      })).toMatchObject({ status: 409 });
      const quickInput = { requestId: 'man156-graph', count: 2 };
      const quick = await api('POST', graphPath, quickInput);
      expect(quick).toMatchObject({ status: 201, body: { questionCount: 2, verificationStatus: 'unverified_ai' } });
      expect(await api('POST', graphPath, quickInput)).toMatchObject({
        status: 201, body: { paperId: quick.body.paperId, verificationStatus: 'unverified_ai' },
      });
      const proposal = await api('POST', '/api/iqdb/proposals', {
        requestId: 'man156-proposal', need: '数值练习', durationMinutes: 10, questionRefs: cases.map(q => q.ref),
      });
      expect(proposal).toMatchObject({ status: 201, body: { next: 'issue', gaps: expect.arrayContaining(['unverified_ai_question']) } });
      const iqdbInput = { requestId: 'man156-issue', proposalId: proposal.body.proposalId };
      const issued = await api('POST', '/api/iqdb/papers', iqdbInput);
      expect(issued).toMatchObject({ status: 201, body: { verificationStatus: 'unverified_ai' } });
      expect(await api('POST', '/api/iqdb/papers', iqdbInput)).toMatchObject({
        status: 201, body: { id: issued.body.id, verificationStatus: 'unverified_ai' },
      });
      const papers = [
        await assertPaperAndSubmit(api, db, workbook, String(quick.body.paperId)),
        await assertPaperAndSubmit(api, db, workbook, String(issued.body.id)),
      ];
      const work: WorkRef[] = [];
      await relayPending(db, async (_, intent) => {
        const started = await acknowledgeStartedWork(db, intent);
        if (started && (await readWork(db, started))?.slotType === workbookAssessmentSlot) work.push(started);
      });
      expect(work).toHaveLength(2);
      for (const ref of work) await assessment.execute(ref);
      for (const { path, itemIds } of papers) {
        const detail = await api('GET', path);
        expect(detail.body.attempts).toMatchObject([{
          formalAssessment: {
            state: 'complete', score: { earned: 3, maximum: 4 },
            result: { outcomes: expect.arrayContaining([
              expect.objectContaining({
                itemId: itemIds['numeric-tolerance'], state: 'scored', earned: 2,
                grader_audit: { matched: true, proportion: 1, earned: 2, precisionMismatches: [] },
              }),
              expect.objectContaining({
                itemId: itemIds['code-test-suite'], state: 'scored', earned: 1,
                sandboxResult: expect.objectContaining({
                  minimalFailingCaseId: 'example',
                  traceFrames: expect.arrayContaining([expect.objectContaining({ caseId: 'example', event: 'line' })]),
                }),
              }),
            ]) },
          },
        }]);
      }
      await mutateFactAccess(db, id('note'), { purpose: ['storage'], bumpEpoch: true });
      expect(await api('GET', papers[0]!.path)).toMatchObject({ status: 403 });
    } finally {
      await studio.close();
    }
  }, { postgres: false });
});

it('已配置核验器时拒绝从 IQDB、图谱或直接发放入口发放未核验的结构化题', { timeout: 30_000 }, async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const [activity, content] = await loadStudioTestModules('activity', 'content');
    await seedQuestions(db, activity, content);
    const workbook = openWorkbook(db, activity, { verificationConfigured: true });
    const iqdb = openIqdb(db, true, workbook.issueBank);
    const studio = await startStudioHttp(db, { workbook, iqdb });
    const api = studioJsonApi<Record<string, unknown>>(studio.origin, { strict: true });
    try {
      const refs = cases.map(q => q.ref);
      const proposal = await api('POST', '/api/iqdb/proposals', {
        requestId: 'man156-strict-proposal', need: '数值练习', durationMinutes: 10, questionRefs: refs,
      });
      expect(proposal).toMatchObject({ status: 201, body: { next: 'review_questions' } });
      expect(await api('POST', '/api/iqdb/papers', {
        requestId: 'man156-strict-issue', proposalId: proposal.body.proposalId,
      })).toMatchObject({ status: 409 });
      expect(await api('POST', graphPath, { requestId: 'man156-strict-graph', count: 2 })).toMatchObject({
        status: 200, body: { kind: 'empty' },
      });
      await expect(studioHost(db).lockedTx(tx => workbook.issueBank(tx, {
        requestId: 'man156-strict-bank', questionRefs: refs, allowUnverifiedPractice: true,
      }))).rejects.toMatchObject({ status: 409 });
      expect(await workbook.list()).toEqual([]);
    } finally {
      await studio.close();
    }
  }, { postgres: false });
});
