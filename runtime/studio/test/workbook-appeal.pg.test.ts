import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { commandId, derivationId, factId, storeSettledValue, type Revision, type Tick } from '../../../kernel/src/index.ts';
import { applyFactWrites } from '../../../kernel/src/commands/writes.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../kernel/test/learner-database.ts';
import { workbookPaperType, workbookRubricAssessmentVersion, workbookRubricVersion } from '../../../modules/activity/workbook-values.ts';
import { serve } from '../http.ts';
import { stableId, studioHost, studioLearner } from '../identity.ts';
import { loadRecordFlowSnapshot } from '../record-flow.ts';
import { saveLearnerSettings } from '../settings.ts';
import { w5RoutePack } from '../w5-routes.ts';
import { workbookAssessmentSlot } from '../workbook-assessment.ts';
import { openWorkbook } from '../workbook.ts';
import { loadStudioTestModule } from './modules.ts';

const listen = (server: Server) => new Promise<number>((resolve, reject) => {
  server.once('error', reject).listen(0, '127.0.0.1', () => {
    const address = server.address();
    if (!address || typeof address === 'string') reject(new Error('Missing listening address'));
    else resolve(address.port);
  });
});
const close = (server: Server) => new Promise<void>(resolve => server.close(() => resolve()));

it.skipIf(!testDatabaseUrl)('persists three separate review actions through real Studio HTTP and PostgreSQL', { timeout: 30_000 }, () =>
  withLearnerDatabase(studioLearner, async db => {
    const activity = await loadStudioTestModule('activity');
    const workbook = openWorkbook(db, activity);
    const host = studioHost(db);
    const path = await mkdtemp(join(process.cwd(), '.wave-g3-test-'));
    vi.stubEnv('MANGEKYO_SETTINGS_FILE', join(path, 'settings.json'));
    vi.stubEnv('MANGEKYO_WORKSPACE_ACCESS_FILE', join(path, 'access.json'));
    vi.stubEnv('MANGEKYO_LLM_BASE_URL', '');
    vi.stubEnv('MANGEKYO_LLM_API_KEY', '');

    const prompts: { question: string; answer: string; rubric: string; appeal: unknown }[] = [];
    const provider = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const input = JSON.parse(body.messages.find((message: { role: string }) => message.role === 'user').content);
      prompts.push(input);
      const verdict = input.question.includes('分步') ? 'partial' : 'correct';
      const content = JSON.stringify({ verdict, checks: [{ criterion: '原卷要求', status: verdict, reference: '核过实际步骤',
        quote: input.answer, earned: verdict === 'partial' ? 2 : 4, possible: 4 }] });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ model: 'appeal-fixture', choices: [{ delta: { content }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
    });
    let studio: Server | undefined;
    try {
      const providerPort = await listen(provider);
      const probe = createServer();
      const port = await listen(probe);
      await close(probe);
      const pack = w5RoutePack(db, { assessmentSlotType: workbookAssessmentSlot, retentionComparison: { get: async () => ({ state: 'missing' }) } });
      studio = serve(db, {} as never, {} as never, {} as never, { workbook, routePacks: [pack] } as never, port);
      const server = studio;
      await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
      const paperId = factId(stableId('workbook-paper', 'wave-g3-paper'));
      const attemptId = factId(stableId('workbook-attempt', 'wave-g3-attempt'));
      const base = '/api/papers/' + paperId + '/attempts/' + attemptId;
      const call = async (resource: string, body?: object, status = 200) => {
        const response = await fetch('http://127.0.0.1:' + port + base + resource, body ? {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        } : {});
        const data = await response.json();
        expect(response.status, JSON.stringify(data)).toBe(status);
        return data;
      };

      const handle = host.boundHandler([activity], { onFactsChanged: async () => {} });
      const grant = (id: ReturnType<typeof factId>, rev: number, teaching: boolean) => host.lockedTx(tx =>
        tx.withLearnerWrite(tick => applyFactWrites(tx, tick, [
          { kind: 'set_purpose', id, expectedRev: rev as Revision, purpose: teaching ? ['storage', 'teaching'] : ['storage'] },
        ], {
          actor: 'learner', purpose: 'storage', commandId: commandId(stableId('appeal-grant', id, String(rev))),
        }, type => activity.facts.get(type))));
      const now = new Date().toISOString();
      const rubric = '根据实际步骤核对结论。总分 4 分。';
      const sourceId = factId(stableId('workbook-paper', 'wave-g3-material'));
      const example = { id: 'q1', kind: 'numeric', prompt: '1 + 1 = ?', answer: 2, tolerance: 0, unit: null, explanation: '原卷答案为二' };
      await handle({ type: 'activity.saveWorkbookPaper', purpose: 'storage', requestId: 'wave-g3-material',
        input: { id: sourceId, data: { title: '共享材料源卷', materialId: null, savedAt: now, questions: [example] } } });
      await grant(sourceId, 1, true);
      const originalGradeBasis = factId(stableId('workbook-paper', 'wave-g3-grade-basis'));
      await handle({ type: 'activity.saveWorkbookPaper', purpose: 'storage', requestId: 'wave-g3-grade-basis',
        input: { id: originalGradeBasis, data: { title: '原判依据', materialId: null, savedAt: now, questions: [example] } } });
      await grant(originalGradeBasis, 1, true);
      const sharedMaterials = [{ title: '题组共用材料', source: { id: sourceId, rev: 2, epoch: '1', type: workbookPaperType },
        pieces: [{ text: '固定材料中的必要条件' }] }];
      const questions = [
        example,
        { id: 'q2', kind: 'rubric', prompt: '分步推导', rubricVersion: workbookRubricVersion, rubric, sharedMaterials, explanation: null },
        { id: 'q3', kind: 'rubric', prompt: '证明结论', rubricVersion: workbookRubricVersion, rubric, explanation: null },
        ...['q4', 'q5', 'q6', 'q7'].map(id => ({ id, kind: 'rubric', prompt: '权限回归', rubricVersion: workbookRubricVersion,
          rubric, explanation: null, ...(id === 'q4' ? { sharedMaterials } : {}) })),
      ];
      await handle({ type: 'activity.saveWorkbookPaper', purpose: 'storage', requestId: 'wave-g3-paper',
        input: { id: paperId, data: { title: '复核卷', materialId: null, savedAt: now, questions } } });
      await grant(paperId, 1, true);
      await handle({ type: 'activity.submitWorkbookAttempt', purpose: 'storage', requestId: 'wave-g3-attempt',
        input: { id: attemptId, data: { paperId, requestId: 'wave-g3-attempt', submittedAt: now, paperRev: 2,
          answers: { q1: '9', q2: '我的分步答案', q3: '我的完整证明', q4: '复核答案', q5: '复核答案', q6: '复核答案', q7: '复核答案' } } } });
      await grant(attemptId, 1, true);
      await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
        for (const questionId of ['q2', 'q3', 'q5']) {
          const id = derivationId(stableId('original-rubric', questionId));
          await storeSettledValue(tx, tick, {
            kind: 'publish', id, previous: null, key: id, slotType: 'activity.workbookRubricAssessment',
            deriver: workbookRubricAssessmentVersion, scope: { paperId, attemptId },
            value: { paperId, attemptId, questionId, requestId: 'wave-g3-original', assessedAt: now,
              assessmentVersion: workbookRubricAssessmentVersion, rubricVersion: workbookRubricVersion, rubric,
              providerBaseUrl: 'fixture', verdict: 'incorrect', score: { earned: 0, maximum: 4 },
              feedback: '原判零分', evidence: [questionId === 'q2' ? '我的分步答案' : questionId === 'q3' ? '我的完整证明' : '复核答案'], trace: [] },
            manifest: { version: 1, learner: studioLearner, purpose: 'storage', gatherTick: tick,
              inputs: [paperId, attemptId, ...(questionId === 'q5' ? [originalGradeBasis] : [])]
                .map(id => ({ kind: 'fact', id, rev: 2, mode: 'following', accessEpoch: '1' as Tick })) },
          }, { onSlotChanged: async () => {} });
        }
      }));
      const before = (await workbook.get(paperId)).attempts[0];
      const evidence = await host.snapshot(loadRecordFlowSnapshot);
      await call('/self-evaluations', { requestId: 'invalid-self', itemId: 'no-such-item', verdict: 'mastered' }, 404);
      await call('/self-evaluations', { requestId: 'saved-self', itemId: 'q2', verdict: 'mastered', note: '私人自评' });
      const revised = { requestId: 'revise-self', itemId: 'q2', verdict: 'need_help', note: '更新的私人自评' };
      await call('/self-evaluations', revised);
      await call('/self-evaluations', revised);
      const { rows: [saved] } = await host.snapshot(tx => tx.query(
        "SELECT current_rev, sticky FROM facts WHERE learner_id=$1 AND type='learner.workbookSelfEvaluation'", [studioLearner]));
      expect(saved).toMatchObject({ current_rev: 2, sticky: true });
      await call('/self-evaluations', { ...revised, verdict: 'mastered' }, 409);
      expect(await call('/review-actions')).toMatchObject({ selfEvaluations: { q2: { verdict: 'need_help', note: revised.note, attemptRef: { id: attemptId, rev: 2 } } } });
      expect((await workbook.get(paperId)).attempts[0]).toEqual(before);
      expect(await host.snapshot(loadRecordFlowSnapshot)).toEqual(evidence);

      const appeal = (itemId: string) => ({ requestId: 'appeal-' + itemId, itemId, reason: '请核原作答和得分规则' });
      await call('/appeals', { ...appeal('q1'), reason: '   ' }, 400);
      expect(await call('/appeals', appeal('q1'))).toMatchObject({ status: 'pending', priorAssessmentSnapshot: { verdict: 'incorrect' } });
      expect(await call('/review-actions')).not.toHaveProperty('appeals.q1.resolution');
      await saveLearnerSettings(db, { baseUrl: 'http://127.0.0.1:' + providerPort + '/v1', apiKey: 'fixture-key', model: 'appeal-fixture', protocol: 'openai' });
      expect(await call('/appeals/q1/reevaluate', { requestId: 'recheck-q1' })).toMatchObject({ status: 'resolved', resolution: { outcome: 'upheld', verdict: 'incorrect' } });
      for (const [item, outcome, earned] of [['q2', 'partially_upheld', 2], ['q3', 'overturned', 4]] as const) {
        const result = item === 'q2'
          ? await call('/appeals', { ...appeal(item), evaluateNow: false })
          : await call('/appeals', appeal(item));
        if (item === 'q2') expect(result).toMatchObject({ status: 'pending' });
        expect(item === 'q2' ? await call('/appeals/q2/reevaluate', { requestId: 'recheck-q2' }) : result).toMatchObject({ status: 'resolved',
          priorAssessmentSnapshot: { verdict: 'incorrect', score: { earned: 0, maximum: 4 }, feedback: '原判零分' },
          resolution: { outcome, score: { earned, maximum: 4 }, model: 'appeal-fixture' } });
        await call('/appeals', appeal(item));
      }
      expect(prompts).toHaveLength(2);
      expect(prompts[0]).toMatchObject({ question: '【共用材料：题组共用材料】\n固定材料中的必要条件\n\n【本题设问】\n分步推导', answer: '我的分步答案', rubric: expect.stringContaining(rubric),
        appeal: { reason: appeal('q2').reason, prior: { feedback: '原判零分' } } });
      expect(JSON.stringify(prompts)).not.toContain('私人自评');
      await call('/corrections', { requestId: 'correct-q1', itemId: 'q1', attemptRev: 2 });
      expect((await workbook.get(paperId)).attempts[0]).toMatchObject({ correctedItemIds: ['q1'] });
      expect(await call('/review-actions')).toMatchObject({ appeals: { q3: {
        priorAssessmentSnapshot: { attemptRef: { id: attemptId, rev: 2 }, feedback: '原判零分' },
        resolution: { outcome: 'overturned', verdict: 'correct' },
        history: [{ priorAssessmentSnapshot: { feedback: '原判零分' }, resolution: { outcome: 'overturned' } }],
      } } });

      const denied = [
        ['q4', sourceId], ['q5', originalGradeBasis], ['q6', paperId], ['q7', attemptId],
      ] as const;
      for (const [itemId, basisId] of denied) {
        const pending = await call('/appeals', { ...appeal(itemId), evaluateNow: false });
        if (itemId === 'q5') expect(pending).toMatchObject({ priorAssessmentSnapshot: { source: 'rubric', feedback: '原判零分' } });
        await grant(basisId, 2, false);
        const result = await call('/appeals/' + itemId + '/reevaluate', { requestId: 'denied-' + itemId });
        expect(result).toMatchObject({ status: 'pending', message: expect.stringContaining('教学用途') });
        expect(result).not.toHaveProperty('resolution');
        expect(prompts).toHaveLength(2);
        expect(await call('/review-actions')).toMatchObject({ appeals: { [itemId]: { status: 'pending' } } });
        if (basisId === paperId) await grant(paperId, 3, true);
      }
    } finally {
      if (studio) await close(studio);
      await close(provider);
      vi.unstubAllEnvs();
      await rm(path, { recursive: true, force: true });
    }
  }));
