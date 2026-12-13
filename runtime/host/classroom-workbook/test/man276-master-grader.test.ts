import { expect, it } from 'vitest';
import {
  acknowledgeStartedWork, factId, readEffectReceipt, readWork, relayPending, type Revision, type WorkRef,
} from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { readVerificationContext, readyVerification, seedVerification } from '../../companion/test/fixtures/question-verification.ts';
import { mockProviderSettings, openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { startMockServer, startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { simpleQuestionAsset } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { loadSettings, providerAccount, saveLearnerSettings, writeWorkspaceAccess } from '../../core/settings.ts';
import { createDefaultWorkbookAssessmentHost, openWorkbookAssessment, workbookAssessmentSlot } from '../workbook-assessment.ts';
import { openWorkbook, workbookRubricAssessmentSlot } from '../workbook.ts';
import { workbookRubricVersion } from '@mangekyo/module-activity/views/workbook-values';

const fixtures = [
  {
    prompt: '浙江高二生物。验证性实验：验证光能促进光合作用，请写预期结论。',
    rubric: '要求另写两组无差异的反面假设。', sample: '有光组的光合作用比无光组强。',
    solution: '有光组强于无光组。', issue: { kind: 'conflicting-criterion', detail: '去掉验证性实验的无差异反面假设。' },
  },
  {
    prompt: '浙江高二化学。禁用计算器。已知氢离子浓度为 1.34 × 10⁻³ mol/L，求 pH。',
    rubric: '必须写出两位小数。', sample: '题目没给 lg 1.34；pH＝3 − lg 1.34。',
    solution: '3 − lg 1.34', issue: { kind: 'missing-given', detail: '补给 lg 1.34 或接受精确表达式。' },
  },
  {
    prompt: '请分三步推导动能，接着用能量守恒列式。', rubric: '每步一分。',
    sample: 'F = ma\nv = 3 × 2 = 5\nE = 1/2 × m × 5²', solution: '先列牛顿第二定律，再求速度，最后代入能量式。',
  },
  {
    prompt: '令 u = x + 1，写出 u² 展开后再还原为 x 的表达式。', rubric: '等价表达式得满分。',
    sample: '\\left ( x + 1 \\right)^{2}', solution: 'x^2 + 2*x + 1',
  },
];

it('MAN-276 从交卷到正式回执，公平给分、核验等价式、保留带错后续分并记录题库修补', { timeout: 45_000 }, async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const [activity, content] = await loadStudioTestModules('activity', 'content');
    const { send } = studioTestCommands(db, [activity, content], 'man276', 'teaching');
    const refs = [];
    for (const [index, fixture] of fixtures.entries()) {
      const ref = { id: factId(stableId('man276-question', String(index))), rev: 1 as Revision, accessEpoch: '0' };
      const base = simpleQuestionAsset(fixture.prompt);
      const symbolic = index === 3;
      await send('content.saveQuestion', ref.id, {
        id: ref.id, purpose: 'teaching',
        asset: {
          ...base,
          blocks: [...base.blocks, { id: 'solution', parentId: null, body: { kind: 'text', text: fixture.solution } }],
          response_schema: [{ slotId: 'answer', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }],
          assessment_contract: [{
            criterionId: 'process', evaluator: { id: symbolic ? 'symbolic-equivalence' : 'workbook-text-rubric', version: '1' },
            maximum: index === 2 ? 3 : 1, missingEvidence: 'insufficient-evidence', inputs: [{ slotId: 'answer', path: '' }],
            parameters: symbolic
              ? { expected: fixture.solution, variables: { x: { min: -4, max: 4 } } }
              : { rubric: fixture.rubric, routeId: 'review' },
          }],
        },
      });
      const { tick, recheck } = await readVerificationContext(db, studioLearner, ref.id);
      await seedVerification(db, studioLearner, { ...ref, recheck }, tick, 'content/question-verification',
        readyVerification({ ...ref, recheck }, fixture.solution), true);
      refs.push({ sourceQuestionRef: ref });
    }
    const config = openStudioTestConfig('man276-', { MANGEKYO_LLM_BASE_URL: '', MANGEKYO_LLM_API_KEY: '' });
    const requests: { input: Record<string, unknown>; tool?: string }[] = [];
    const provider = await startMockServer((_req, res, raw) => {
      const { messages } = JSON.parse(raw) as { messages: { role: string; content: string }[] };
      const input = JSON.parse(messages.find(m => m.role === 'user')!.content);
      const tool = messages.find(m => m.role === 'tool')?.content;
      requests.push({ input, ...(tool && { tool }) });
      const index = fixtures.findIndex(f => f.prompt === input.question);
      const fixture = fixtures[index]!;
      const usesPython = (index === 2 || index === 3) && tool === undefined;
      const checked = (criterion: string, quote: string, reference: string, earned = 1, step?: number) => ({
        criterion, quote, reference, status: earned ? 'correct' : 'incorrect', earned, possible: 1,
        ...(step && { stepRef: `step-${step}` }), ...(!earned && { errorStage: 'execution' }),
      });
      const checks = index === 2 ? [
        checked('基本定律', 'F＝ma', '列出力与加速度关系', 1, 1),
        checked('速度计算', 'v=3×2=5', '按加速度和时间正确运算', 0, 2),
        checked('能量关系', 'E=1/2×m×5²', '用上一步得到的速度应用能量关系', 1, 3),
      ] : [checked('本题要求', index === 3 ? '\\left(x+1\\right)^{2}' : fixture.sample, '符合题干中的要求')];
      const expression = index === 2 ? '3 * 2 != 5 and 0.5 * 2 * 5**2 == 25'
        : 'all((x + 1)**2 == x**2 + 2*x + 1 for x in range(-4, 5))';
      const delta = usesPython ? { tool_calls: [{ index: 0, id: 'verify', type: 'function',
        function: { name: 'python_check', arguments: JSON.stringify({ expression }) } }] }
        : { content: JSON.stringify({
            verdict: index === 2 ? 'partial' : 'correct', checks, ...(fixture.issue && { qualitySignals: [fixture.issue] }),
          }) };
      const payload = { model: 'review-fixture', choices: [{ delta, finish_reason: usesPython ? 'tool_calls' : 'stop' }] };
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + JSON.stringify(payload) + '\n\ndata: [DONE]\n\n');
    });
    const assessment = openWorkbookAssessment(db, createDefaultWorkbookAssessmentHost());
    const workbook = openWorkbook(db, activity, { assessment });
    const studio = await startStudioHttp(db, { workbook });
    try {
      const { id } = await workbook.save({ requestId: 'man276-paper', title: '高二练习', questions: refs });
      const answers = Object.fromEntries(fixtures.map((f, index) => [`q${index + 1}`, f.sample]));
      const execute = async () => {
        const work: WorkRef[] = [];
        await relayPending(db, async (_, intent) => {
          const ref = await acknowledgeStartedWork(db, intent);
          if (ref && (await readWork(db, ref))?.slotType === workbookAssessmentSlot) work.push(ref);
        });
        expect(work).toHaveLength(1);
        await assessment.execute(work[0]!);
      };
      const api = studioJsonApi<Awaited<ReturnType<typeof workbook.get>>>(studio.origin, { strict: true });
      const submit = async (label: string, approval = {}) => {
        await workbook.submit(id, { requestId: `man276-${label}`, paperRev: 1, answers, ...approval });
        await execute();
        const { body } = await api('GET', `/api/papers/${id}`);
        return body.attempts.find(a => a.requestId === `man276-${label}`)!;
      };

      config.writeSettings(mockProviderSettings({ baseUrl: '', apiKey: '' }));
      const noModel = await submit('missing');
      expect(noModel.formalAssessment).toMatchObject({
        score: null, result: { outcomes: expect.arrayContaining([{
          itemId: 'q4', criterionId: 'process', state: 'pending', reason: '暂无可用且已获准的批改模型。',
          escalation: { reason: 'fast-pass-miss' },
        }]) },
      });
      expect(requests).toHaveLength(0);

      config.writeSettings(mockProviderSettings({ baseUrl: `${provider.origin}/v1`, apiKey: '', model: 'review-fixture' }));
      const local = await submit('local');
      expect(local.feedback.map(f => f.result)).toEqual(['correct', 'correct', 'partial', 'correct']);
      expect(local.stepVerdicts?.q3?.map(step => step.status)).toEqual(['valid', 'first_divergence', 'carried_forward_valid']);
      const formal = local.formalAssessment!;
      if (!('derivationId' in formal)) throw new Error('批改未结算');
      expect(formal.receipts.find(r => r.itemId === 'q3')?.checks).toMatchObject([
        { criterion: '基本定律', status: 'met', earned: 1, possible: 1, stepRef: 'step-1', reference: '列出力与加速度关系', quote: 'F = ma' },
        { criterion: '速度计算', status: 'unmet', earned: 0, possible: 1, stepRef: 'step-2', errorStage: 'execution', quote: 'v = 3 × 2 = 5' },
        { criterion: '能量关系', status: 'met', earned: 1, possible: 1, stepRef: 'step-3', quote: 'E = 1/2 × m × 5²' },
      ]);
      for (const [index, issue] of fixtures.slice(0, 2).entries()) {
        const receipt = await db.snapshot({ learner: studioLearner }, tx => readEffectReceipt(tx, {
          ownerKind: 'derivation', ownerId: formal.derivationId, label: 'workbook-assessment', stepKey: JSON.stringify([`q${index + 1}`, 'process']),
        }));
        expect(receipt?.result).toMatchObject({ questionQuality: { source: { id: refs[index]!.sourceQuestionRef.id, rev: 1 }, signals: [issue.issue] } });
      }
      expect(JSON.stringify(local)).not.toContain('questionQuality');
      expect(requests.filter(r => r.tool).map(r => JSON.parse(r.tool!))).toMatchObject([
        { ran: true, passed: true }, { ran: true, passed: true },
      ]);
      expect(requests.find(r => r.input.question === fixtures[3]!.prompt)?.input).toMatchObject({
        answer: fixtures[3]!.sample, context: { referenceSolution: fixtures[3]!.solution, escalation: { reason: 'fast-pass-miss' } },
      });

      await saveLearnerSettings(db, { baseUrl: `${provider.origin}/v1`, apiKey: 'fixture-paid-key', model: 'review-fixture' });
      const paid = await loadSettings('assessment');
      const account = providerAccount(paid)!;
      expect((await submit('workspace-grant')).formalAssessment?.score).toEqual({ earned: 5, maximum: 6 });
      await writeWorkspaceAccess({ version: 1, routes: {} });
      const before = requests.length;
      expect((await submit('paid-awaiting-consent')).formalAssessment?.score).toBeNull();
      expect(requests).toHaveLength(before);
      const approve = {
        assessmentConsent: Object.keys(answers),
        assessmentDestination: { ...account, model: paid.model, baseUrl: paid.baseUrl, protocol: paid.protocol },
      };
      expect((await submit('paid-approved', approve)).formalAssessment?.score).toEqual({ earned: 5, maximum: 6 });
      const settled = requests.length;
      await workbook.submit(id, { requestId: 'man276-paid-approved', paperRev: 1, answers, ...approve });
      expect(requests).toHaveLength(settled);
    } finally {
      await studio.close();
      await provider.close();
      config.close();
    }
  }, { postgres: false });
});

it('MAN-276 旧式 rubric 题交卷在提交事务内登记耐久作业，重启后可由 worker 恢复批改并按终止标志落账', { timeout: 30_000 }, async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const [activity] = await loadStudioTestModules('activity');
    const config = openStudioTestConfig('man276-legacy-', { MANGEKYO_LLM_BASE_URL: '', MANGEKYO_LLM_API_KEY: '' });
    let failProvider = false;
    let calls = 0;
    const provider = await startMockServer((_req, res) => {
      calls++;
      if (failProvider) {
        res.writeHead(401).end('temporarily unavailable');
        return;
      }
      const payload = {
        model: 'review-fixture',
        choices: [{
          delta: {
            content: JSON.stringify({
              verdict: 'correct',
              checks: [{ criterion: '物理规律', status: 'correct', reference: '动量守恒', quote: '合外力为零，总动量守恒', earned: 2, possible: 2 }],
            }),
          },
          finish_reason: 'stop',
        }],
      };
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + JSON.stringify(payload) + '\n\ndata: [DONE]\n\n');
    });
    try {
      config.writeSettings(mockProviderSettings({ baseUrl: `${provider.origin}/v1`, apiKey: '', model: 'review-fixture' }));
      const workbook = openWorkbook(db, activity);
      const paper = await workbook.save({
        requestId: 'man276-legacy-paper',
        title: '旧式主观练习',
        questions: [{
          id: 'q1', kind: 'rubric', prompt: '简述动量守恒条件。',
          rubric: '总分2分。写出合外力为零。', rubricVersion: workbookRubricVersion,
        }],
      });

      const submitted = await workbook.submit(paper.id, {
        requestId: 'man276-legacy-att-1',
        answers: { q1: '合外力为零，总动量守恒' },
      });
      expect(calls).toBe(0);
      expect(submitted.attempts[0]?.assessments).toEqual([]);
      expect(submitted.attempts[0]?.legacyAssessmentQueued).toBe(true);

      const queued: WorkRef[] = [];
      await relayPending(db, async (_, intent) => {
        const ref = await acknowledgeStartedWork(db, intent);
        if (ref && (await readWork(db, ref))?.slotType === workbookRubricAssessmentSlot) queued.push(ref);
      });
      expect(queued).toHaveLength(1);
      await workbook.executeLegacyRubricWork(queued[0]!);
      expect(calls).toBe(1);
      expect(await readWork(db, queued[0]!)).toBeNull();
      const graded = (await workbook.get(paper.id)).attempts.find(a => a.requestId === 'man276-legacy-att-1');
      expect(graded?.legacyAssessmentQueued).toBeUndefined();
      expect(graded?.assessments[0]).toMatchObject({
        questionId: 'q1', verdict: 'correct', score: { earned: 2, maximum: 2 },
        checks: [{ criterion: '物理规律', status: 'met', quote: '合外力为零，总动量守恒' }],
      });

      failProvider = true;
      await workbook.submit(paper.id, {
        requestId: 'man276-legacy-att-2',
        answers: { q1: '系统不受外力' },
      });
      const retryWork: WorkRef[] = [];
      await relayPending(db, async (_, intent) => {
        const ref = await acknowledgeStartedWork(db, intent);
        if (ref && (await readWork(db, ref))?.slotType === workbookRubricAssessmentSlot) retryWork.push(ref);
      });
      expect(retryWork).toHaveLength(1);
      await expect(workbook.executeLegacyRubricWork(retryWork[0]!, false)).rejects.toThrow();
      expect(await readWork(db, retryWork[0]!)).not.toBeNull();
      await workbook.executeLegacyRubricWork(retryWork[0]!, true);
      expect(await readWork(db, retryWork[0]!)).toBeNull();
    } finally {
      await provider.close();
      config.close();
    }
  }, { postgres: false });
});
